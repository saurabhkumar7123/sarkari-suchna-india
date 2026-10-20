"use strict";

/**
 * Document-identity matcher for the PDF pipeline (lifecycleMatching and the
 * identity candidate lookup). Admin lifecycle, review comparison, generator and
 * detection keep using ../recruitmentMatcher, whose behavior is unchanged.
 * Pure library: no DB, no network.
 *
 * Identity numbers are only taken from labelled text ("Advertisement No.",
 * "Advt. No.", "Notification No.", "विज्ञापन संख्या", …) or explicit fields;
 * years come from context (never from a date); normalization is Unicode-aware
 * so Devanagari survives; organizations resolve through the alias registry.
 */

const { normalizeUnicodeText } = require("./unicodeText");
const {
  canonicalizeOrganization,
  detectOrganization
} = require("./organizationRegistry");
const {
  extractLabelledNumbers,
  normalizeAdvertisementNumber: normalizeLabelledAdvertisementNumber,
  advertisementCompareKey,
  resolveContextualYear,
  detectExam
} = require("./identityExtraction");

const MATCH_CONFIDENCE_LEVELS = Object.freeze(["high", "medium", "low", "none"]);

const UNKNOWN_MATCH = "unknown";

const RECRUITMENT_MATCH_SIGNALS = Object.freeze({
  ADVERTISEMENT_NUMBER: "ADVERTISEMENT_NUMBER",
  ORGANIZATION: "ORGANIZATION",
  POST: "POST",
  EXAM: "EXAM",
  YEAR: "YEAR"
});

const TEXT_ABBREVIATION_REPLACEMENTS = [
  [/\badvt\.?\b/g, " advertisement "],
  [/\badvert\.?\b/g, " advertisement "],
  [/\bntf\.?\b/g, " notification "],
  [/\bnotif\.?\b/g, " notification "],
  [/\bno\.?\b/g, " number "]
];

const POST_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "for",
  "of",
  "and",
  "or",
  "to",
  "in",
  "on",
  "post",
  "posts",
  "vacancy",
  "vacancies",
  "recruitment",
  "notification",
  "advertisement",
  "online",
  "form",
  "apply",
  "level",
  "combined",
  "higher",
  "secondary",
  "graduate",
  "junior",
  "engineer",
  "general",
  "duty",
  "staff",
  "selection",
  "commission",
  "railway",
  "board",
  "examination",
  "exam"
]);

/**
 * @typedef {Object} RecruitmentMatcherInput
 * @property {string} [title]
 * @property {string} [content]
 * @property {string} [url]
 * @property {string} [organization]
 * @property {string} [board]
 * @property {string} [department]
 * @property {string} [post_name]
 * @property {string} [advertisement_no]
 * @property {number|string} [recruitment_year]
 * @property {number|string} [cycle_year]
 * @property {string} [exam_name]
 */

/**
 * @typedef {Object} RecruitmentIdentity
 * @property {string|null} organization
 * @property {string|null} postName
 * @property {string|null} advertisementNo
 * @property {number|null} recruitmentYear
 * @property {string|null} examName
 * @property {string|null} department
 * @property {string[]} keywords
 * @property {string} normalizedText
 */

/**
 * @typedef {Object} RecruitmentAttributes
 * @property {string|null} organization
 * @property {string|null} postName
 * @property {string|null} advertisementNo
 * @property {number|null} recruitmentYear
 * @property {string|null} examName
 * @property {string|null} department
 * @property {string[]} keywords
 * @property {string} normalizedText
 * @property {Object} sources
 */

/**
 * @typedef {Object} RecruitmentMatchResult
 * @property {boolean|string} match
 * @property {'high'|'medium'|'low'|'none'} confidence
 * @property {string[]} matchedSignals
 * @property {string[]} conflictingSignals
 */

function collapseWhitespace(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripPunctuationToSpaces(value) {
  return normalizeUnicodeText(String(value ?? "").replace(/_+/g, " "));
}

function applyTextAbbreviationExpansions(value) {
  let text = ` ${value} `;
  for (const [pattern, replacement] of TEXT_ABBREVIATION_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }
  return collapseWhitespace(text);
}

function buildUrlExtractionParts(urlValue) {
  try {
    const parsed = new URL(String(urlValue).trim(), "https://example.com");
    const hostname = parsed.hostname
      .replace(/^www\./i, "")
      .replace(/\./g, " ");
    const path = collapseWhitespace(`${parsed.pathname} ${parsed.search}`);
    return [hostname, path];
  } catch {
    return [collapseWhitespace(String(urlValue))];
  }
}

function buildRawExtractionText(input = {}) {
  const title = collapseWhitespace(input.title);
  const content = collapseWhitespace(input.content);
  const urlParts = input.url ? buildUrlExtractionParts(input.url) : [];
  return collapseWhitespace([title, content, ...urlParts].filter(Boolean).join(" "));
}

function buildNormalizedText(input = {}) {
  const raw = buildRawExtractionText(input);
  const lowered = raw.toLowerCase();
  const depunctuated = stripPunctuationToSpaces(lowered);
  return applyTextAbbreviationExpansions(depunctuated);
}

function normalizeScalarField(value) {
  const text = collapseWhitespace(value);
  if (!text) return null;
  return stripPunctuationToSpaces(text.toLowerCase());
}

function findExamAlias(text) {
  if (!text) return null;
  return detectExam(text);
}

function normalizeOrganization(value) {
  const text = normalizeScalarField(value);
  if (!text) return null;
  return canonicalizeOrganization(value) ?? text;
}

function normalizeExamName(value) {
  const text = normalizeScalarField(value);
  if (!text) return null;
  return findExamAlias(text) ?? text;
}

function normalizePostName(value) {
  const text = normalizeScalarField(value);
  if (!text) return null;
  const examFromPost = findExamAlias(text);
  if (examFromPost) return examFromPost;
  return text;
}

/** Explicit field value → normalized advertisement number (labels stripped). */
function normalizeAdvertisementNumber(value) {
  const raw = collapseWhitespace(value);
  if (!raw) return null;
  return normalizeLabelledAdvertisementNumber(raw);
}

/**
 * Same advertisement when the comparison keys are equal, or one is the other
 * plus an organization/exam prefix ("cgl-01/2026" vs "01/2026").
 */
function advertisementNumbersEquivalent(a, b) {
  const ka = advertisementCompareKey(a);
  const kb = advertisementCompareKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const [shorter, longer] = ka.length <= kb.length ? [ka, kb] : [kb, ka];
  if (!/[/-]/.test(shorter) || shorter.length < 4) return false;
  if (!longer.endsWith(shorter)) return false;
  const prefix = longer.slice(0, longer.length - shorter.length);
  return /^[\p{L}\p{M}]{1,12}[-/]$/u.test(prefix);
}

function parseRecruitmentYear(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const year = parseInt(String(value), 10);
  if (!Number.isInteger(year) || year < 1900 || year > 9999) {
    return null;
  }
  return year;
}

/** Contextual year (recruitment / exam / advertisement); dates never count. */
function extractYearFromText(text) {
  if (!text) return null;
  return resolveContextualYear(text).value;
}

/** Labelled advertisement / notification number only. */
function extractAdvertisementNumberFromText(text) {
  if (!text) return null;
  const labelled = extractLabelledNumbers(text);
  const pick = labelled.find((n) => n.kind === "advertisement") || labelled[0];
  return pick ? normalizeLabelledAdvertisementNumber(pick.value) : null;
}

function extractOrganizationFromText(text) {
  return detectOrganization(text);
}

function extractExamNameFromText(text) {
  return findExamAlias(text);
}

function tokenizePostName(postName) {
  if (!postName) return [];
  return postName
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 1 && !POST_STOPWORDS.has(token));
}

function postsClearlyDifferent(postA, postB) {
  if (!postA || !postB) return false;
  if (postA === postB) return false;

  const examA = findExamAlias(postA);
  const examB = findExamAlias(postB);
  if (examA && examB) {
    return examA !== examB;
  }
  if (examA && examB === null && postB.includes(examA)) return false;
  if (examB && examA === null && postA.includes(examB)) return false;

  const tokensA = new Set(tokenizePostName(postA));
  const tokensB = new Set(tokenizePostName(postB));
  if (tokensA.size === 0 || tokensB.size === 0) {
    return postA !== postB;
  }

  let overlap = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) overlap += 1;
  }

  return overlap === 0;
}

function buildKeywords(identity) {
  const keywords = new Set();
  for (const value of [
    identity.organization,
    identity.postName,
    identity.examName,
    identity.department,
    identity.advertisementNo
  ]) {
    if (value) keywords.add(value);
  }
  if (identity.recruitmentYear) {
    keywords.add(String(identity.recruitmentYear));
  }
  return [...keywords].sort((a, b) => a.localeCompare(b));
}

function pickFieldValue(input, keys) {
  for (const key of keys) {
    const value = input[key];
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      return String(value).trim();
    }
  }
  return null;
}

function resolveOrganization(input, normalizedText, rawExtractionText = normalizedText) {
  const raw = pickFieldValue(input, ["organization", "board", "department"]);
  if (raw) {
    return { value: normalizeOrganization(raw), source: "field" };
  }
  const extracted =
    extractOrganizationFromText(rawExtractionText) || extractOrganizationFromText(normalizedText);
  if (extracted) {
    return { value: extracted, source: "extracted" };
  }
  return { value: null, source: null };
}

function resolveExamName(input, normalizedText) {
  const raw = pickFieldValue(input, ["exam_name", "examName"]);
  if (raw) {
    return { value: normalizeExamName(raw), source: "field" };
  }
  const extracted = extractExamNameFromText(normalizedText);
  if (extracted) {
    return { value: extracted, source: "extracted" };
  }
  return { value: null, source: null };
}

function resolvePostName(input, normalizedText) {
  const raw = pickFieldValue(input, ["post_name", "postName"]);
  if (raw) {
    return { value: normalizePostName(raw), source: "field" };
  }
  return { value: null, source: null };
}

function resolveAdvertisementNumber(input, normalizedText) {
  const raw = pickFieldValue(input, ["advertisement_no", "advertisementNo"]);
  if (raw) {
    return { value: normalizeAdvertisementNumber(raw), source: "field" };
  }
  const extracted = extractAdvertisementNumberFromText(normalizedText);
  if (extracted) {
    return { value: extracted, source: "extracted" };
  }
  return { value: null, source: null };
}

function resolveRecruitmentYear(input, normalizedText) {
  const rawYear = pickFieldValue(input, [
    "recruitment_year",
    "cycle_year",
    "recruitmentYear",
    "cycleYear"
  ]);
  if (rawYear) {
    return { value: parseRecruitmentYear(rawYear), source: "field" };
  }
  const extracted = extractYearFromText(normalizedText);
  if (extracted) {
    return { value: extracted, source: "extracted" };
  }
  return { value: null, source: null };
}

function resolveDepartment(input) {
  const raw = pickFieldValue(input, ["department"]);
  if (!raw) return { value: null, source: null };
  return { value: normalizeScalarField(raw), source: "field" };
}

/**
 * @param {RecruitmentMatcherInput} input
 * @returns {RecruitmentAttributes}
 */
function extractRecruitmentAttributes(input = {}) {
  const rawExtractionText = buildRawExtractionText(input);
  const normalizedText = buildNormalizedText(input);
  const organization = resolveOrganization(input, normalizedText, rawExtractionText);
  const examName = resolveExamName(input, normalizedText);
  const postName = resolvePostName(input, normalizedText);
  const advertisementNo = resolveAdvertisementNumber(input, rawExtractionText);
  const recruitmentYear = resolveRecruitmentYear(input, rawExtractionText);
  const department = resolveDepartment(input);

  const identity = {
    organization: organization.value,
    postName: postName.value,
    advertisementNo: advertisementNo.value,
    recruitmentYear: recruitmentYear.value,
    examName: examName.value,
    department: department.value,
    keywords: [],
    normalizedText
  };
  identity.keywords = buildKeywords(identity);

  return {
    ...identity,
    sources: {
      organization: organization.source,
      postName: postName.source,
      advertisementNo: advertisementNo.source,
      recruitmentYear: recruitmentYear.source,
      examName: examName.source,
      department: department.source
    }
  };
}

/**
 * @param {RecruitmentMatcherInput} input
 * @returns {RecruitmentIdentity}
 */
function normalizeRecruitmentIdentity(input = {}) {
  const attributes = extractRecruitmentAttributes(input);
  return {
    organization: attributes.organization,
    postName: attributes.postName,
    advertisementNo: attributes.advertisementNo,
    recruitmentYear: attributes.recruitmentYear,
    examName: attributes.examName,
    department: attributes.department,
    keywords: attributes.keywords,
    normalizedText: attributes.normalizedText
  };
}

function finalizeMatchResult(match, confidence, matchedSignals, conflictingSignals) {
  return {
    match,
    confidence,
    matchedSignals: [...new Set(matchedSignals)].sort(),
    conflictingSignals: [...new Set(conflictingSignals)].sort()
  };
}

function comparableExamName(identity) {
  if (identity.examName) return identity.examName;
  if (identity.postName && findExamAlias(identity.postName)) {
    return identity.postName;
  }
  return null;
}

function comparablePostName(identity) {
  if (identity.postName) return identity.postName;
  if (identity.examName && findExamAlias(identity.examName)) {
    return identity.examName;
  }
  return null;
}

function collectAlignedSignals(identityA, identityB) {
  const matchedSignals = [];

  if (
    identityA.organization &&
    identityB.organization &&
    identityA.organization === identityB.organization
  ) {
    matchedSignals.push(RECRUITMENT_MATCH_SIGNALS.ORGANIZATION);
  }

  const examA = comparableExamName(identityA);
  const examB = comparableExamName(identityB);
  if (examA && examB && examA === examB) {
    matchedSignals.push(RECRUITMENT_MATCH_SIGNALS.EXAM);
  }

  const postA = comparablePostName(identityA);
  const postB = comparablePostName(identityB);
  if (postA && postB && !postsClearlyDifferent(postA, postB)) {
    matchedSignals.push(RECRUITMENT_MATCH_SIGNALS.POST);
  }
  if (
    identityA.recruitmentYear &&
    identityB.recruitmentYear &&
    identityA.recruitmentYear === identityB.recruitmentYear
  ) {
    matchedSignals.push(RECRUITMENT_MATCH_SIGNALS.YEAR);
  }

  return matchedSignals;
}

/**
 * @param {RecruitmentMatcherInput} a
 * @param {RecruitmentMatcherInput} b
 * @returns {RecruitmentMatchResult}
 */
function isSameRecruitment(a = {}, b = {}) {
  const identityA = normalizeRecruitmentIdentity(a);
  const identityB = normalizeRecruitmentIdentity(b);
  const matchedSignals = [];
  const conflictingSignals = [];

  if (
    identityA.organization &&
    identityB.organization &&
    identityA.organization !== identityB.organization
  ) {
    conflictingSignals.push(RECRUITMENT_MATCH_SIGNALS.ORGANIZATION);
    return finalizeMatchResult(false, "high", matchedSignals, conflictingSignals);
  }

  if (identityA.advertisementNo && identityB.advertisementNo) {
    if (advertisementNumbersEquivalent(identityA.advertisementNo, identityB.advertisementNo)) {
      matchedSignals.push(RECRUITMENT_MATCH_SIGNALS.ADVERTISEMENT_NUMBER);
      // Short numbers ("01/2026", "CEN 02/2026") are reused across organizations and
      // exams, so an equal number is HIGH only when organization or exam corroborates it
      // and year / exam do not conflict. One advertisement may list several posts, so a
      // different post name only lowers the match to MEDIUM (human review).
      if (identityA.recruitmentYear && identityB.recruitmentYear && identityA.recruitmentYear !== identityB.recruitmentYear) {
        conflictingSignals.push(RECRUITMENT_MATCH_SIGNALS.YEAR);
        return finalizeMatchResult(false, "high", matchedSignals, conflictingSignals);
      }
      // Only explicitly stated exams conflict here; exam codes derived from post names
      // ("Lower Division Clerk" → chsl) differ between posts of one advertisement.
      if (identityA.examName && identityB.examName && identityA.examName !== identityB.examName) {
        conflictingSignals.push(RECRUITMENT_MATCH_SIGNALS.EXAM);
        return finalizeMatchResult(false, "high", matchedSignals, conflictingSignals);
      }
      matchedSignals.push(...collectAlignedSignals(identityA, identityB));
      const advPostA = comparablePostName(identityA);
      const advPostB = comparablePostName(identityB);
      if (advPostA && advPostB && postsClearlyDifferent(advPostA, advPostB)) {
        conflictingSignals.push(RECRUITMENT_MATCH_SIGNALS.POST);
        return finalizeMatchResult(true, "medium", matchedSignals, conflictingSignals);
      }
      const corroborated =
        matchedSignals.includes(RECRUITMENT_MATCH_SIGNALS.ORGANIZATION) || matchedSignals.includes(RECRUITMENT_MATCH_SIGNALS.EXAM);
      return finalizeMatchResult(true, corroborated ? "high" : "medium", matchedSignals, conflictingSignals);
    }
    conflictingSignals.push(RECRUITMENT_MATCH_SIGNALS.ADVERTISEMENT_NUMBER);
    return finalizeMatchResult(false, "high", matchedSignals, conflictingSignals);
  }

  if (
    identityA.recruitmentYear &&
    identityB.recruitmentYear &&
    identityA.recruitmentYear !== identityB.recruitmentYear
  ) {
    conflictingSignals.push(RECRUITMENT_MATCH_SIGNALS.YEAR);
    return finalizeMatchResult(false, "high", matchedSignals, conflictingSignals);
  }

  const examA = comparableExamName(identityA);
  const examB = comparableExamName(identityB);
  if (examA && examB && examA !== examB) {
    conflictingSignals.push(RECRUITMENT_MATCH_SIGNALS.EXAM);
    return finalizeMatchResult(false, "high", matchedSignals, conflictingSignals);
  }

  const postA = comparablePostName(identityA);
  const postB = comparablePostName(identityB);
  if (postA && postB && postsClearlyDifferent(postA, postB)) {
    conflictingSignals.push(RECRUITMENT_MATCH_SIGNALS.POST);
    return finalizeMatchResult(false, "high", matchedSignals, conflictingSignals);
  }

  const alignedSignals = collectAlignedSignals(identityA, identityB);
  matchedSignals.push(...alignedSignals);

  const hasOrganization = matchedSignals.includes(RECRUITMENT_MATCH_SIGNALS.ORGANIZATION);
  const hasExam = matchedSignals.includes(RECRUITMENT_MATCH_SIGNALS.EXAM);
  const hasPost = matchedSignals.includes(RECRUITMENT_MATCH_SIGNALS.POST);
  const hasYear = matchedSignals.includes(RECRUITMENT_MATCH_SIGNALS.YEAR);

  if (hasOrganization && hasExam && hasYear) {
    return finalizeMatchResult(true, "high", matchedSignals, conflictingSignals);
  }

  if (hasOrganization && hasPost && hasYear) {
    return finalizeMatchResult(true, "high", matchedSignals, conflictingSignals);
  }

  if (hasOrganization && hasExam) {
    return finalizeMatchResult(true, "medium", matchedSignals, conflictingSignals);
  }

  if (hasOrganization && hasPost) {
    return finalizeMatchResult(true, "medium", matchedSignals, conflictingSignals);
  }

  if (hasOrganization && hasYear) {
    return finalizeMatchResult(UNKNOWN_MATCH, "low", matchedSignals, conflictingSignals);
  }

  return finalizeMatchResult(UNKNOWN_MATCH, "none", matchedSignals, conflictingSignals);
}

module.exports = {
  MATCH_CONFIDENCE_LEVELS,
  UNKNOWN_MATCH,
  RECRUITMENT_MATCH_SIGNALS,
  normalizeRecruitmentIdentity,
  extractRecruitmentAttributes,
  isSameRecruitment,
  advertisementNumbersEquivalent
};
