"use strict";

const { normalizeDepartmentSlug, normalizeStateSlug } = require("./structuredFields");

/** @typedef {"form"|"admit"|"result"|"answer"|"syllabus"|"admission"|"document"|"other"} StatusGroup */

const ORG_PHRASES = [
  "uttar pradesh police",
  "madhya pradesh police",
  "andhra pradesh police",
  "himachal pradesh police",
  "arunachal pradesh police",
  "up police",
  "delhi police",
  "bihar police",
  "rajasthan police",
  "mp police",
  "haryana police",
  "punjab police",
  "uttarakhand police",
  "jharkhand police",
  "odisha police",
  "gujarat police",
  "maharashtra police",
  "west bengal police",
  "kerala police",
  "tamil nadu police",
  "karnataka police",
  "telangana police",
  "assam police",
  "chhattisgarh police",
  "indian army",
  "indian navy",
  "air force",
  "home guard",
  "upsssc",
  "uppbpb",
  "ssc",
  "upsc",
  "rrb",
  "ibps",
  "sbi",
  "rbi",
  "crpf",
  "bsf",
  "cisf",
  "itbp",
  "ssb",
  "nda",
  "cds",
  "drdo",
  "isro",
  "nic",
  "dmrc",
  "uppsc",
  "bpsc",
  "mppsc",
  "hssc",
  "kvs",
  "nvs",
  "ctet",
  "ugc",
  "nta",
  "aicte",
  "afcat",
  "capf"
];

const BOARD_TOKENS = ["railway", "bank", "police", "teaching", "army", "health"];

const POST_TYPE_PHRASES = [
  "head constable",
  "sub inspector",
  "forest guard",
  "group d",
  "group-d",
  "groupd",
  "constable",
  "stenographer",
  "tradesman",
  "apprentice",
  "patwari",
  "teacher",
  "clerk",
  "chsl",
  "cgl",
  "mts",
  "cpo",
  "ntpc",
  "alp",
  "tet",
  "asi",
  "ldc",
  "udc",
  "je",
  "gd",
  "si",
  "po"
];

const POST_TYPE_FAMILIES = [
  ["constable", "gd"],
  ["head constable"],
  ["si", "sub inspector", "cpo"],
  ["asi"],
  ["cgl"],
  ["chsl"],
  ["mts"],
  ["ntpc"],
  ["alp"],
  ["group d", "group-d", "groupd"],
  ["je"],
  ["clerk"],
  ["po"],
  ["stenographer"],
  ["teacher", "tet"],
  ["patwari"],
  ["forest guard"],
  ["ldc"],
  ["udc"],
  ["tradesman"],
  ["apprentice"]
];

const GENERIC_TAGS = new Set([
  "job",
  "jobs",
  "govt",
  "government",
  "sarkari",
  "online",
  "form",
  "forms",
  "admit",
  "card",
  "result",
  "results",
  "answer",
  "key",
  "syllabus",
  "latest",
  "recruitment",
  "vacancy",
  "notification",
  "apply",
  "other",
  "central"
]);

const SERIES_STOP_WORDS = new Set([
  "online",
  "form",
  "forms",
  "admit",
  "card",
  "result",
  "results",
  "answer",
  "key",
  "syllabus",
  "recruitment",
  "notification",
  "apply",
  "latest",
  "job",
  "jobs",
  "posts",
  "post",
  "vacancy",
  "vacancies",
  "tier",
  "cbt",
  "final",
  "marks",
  "exam",
  "the",
  "and",
  "for",
  "of"
]);

function stripInvisible(s) {
  return String(s || "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\u00A0/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * @param {string} status
 * @returns {StatusGroup}
 */
function normalizeStatusGroup(status) {
  const s = stripInvisible(status);
  if (!s) return "other";
  if (s.includes("latest") && s.includes("job")) return "form";
  if (s.includes("new") && s.includes("form")) return "form";
  if (s === "form" || s.startsWith("form ")) return "form";
  if (s.includes("admit")) return "admit";
  if (s.includes("answer")) return "answer";
  if (s.includes("result")) return "result";
  if (s.includes("syllabus")) return "syllabus";
  if (s.includes("admission")) return "admission";
  if (s.includes("document")) return "document";
  return "other";
}

/**
 * @param {string} raw
 * @returns {string[]}
 */
function tokenizeText(raw) {
  const s = stripInvisible(raw).replace(/[_,/|]+/g, " ");
  if (!s) return [];
  const tokens = new Set();
  for (const part of s.split(/[^a-z0-9]+/)) {
    const t = part.trim();
    if (t.length >= 2) tokens.add(t);
  }
  return [...tokens];
}

/**
 * @param {string} haystack
 * @param {string[]} dictionary multi-word checked first
 * @returns {Set<string>}
 */
function detectDictionaryTokens(haystack, dictionary) {
  const text = ` ${stripInvisible(haystack)} `;
  const found = new Set();
  const sorted = [...dictionary].sort((a, b) => b.length - a.length);
  for (const phrase of sorted) {
    const p = stripInvisible(phrase);
    if (!p) continue;
    if (text.includes(` ${p} `) || text.startsWith(`${p} `) || text.endsWith(` ${p}`) || text === p) {
      found.add(p);
    }
  }
  for (const t of tokenizeText(haystack)) {
    if (dictionary.includes(t)) found.add(t);
  }
  return found;
}

/**
 * @param {string} category
 * @returns {string[]}
 */
function parseCategoryTags(category) {
  const raw = stripInvisible(category);
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(/[,;|]+/)
        .map((t) => stripInvisible(t))
        .filter((t) => t.length >= 2 && !GENERIC_TAGS.has(t) && !/^20\d{2}$/.test(t))
    )
  ];
}

/**
 * @param {Set<string>} a
 * @param {Set<string>} b
 */
function setOverlapSize(a, b) {
  let n = 0;
  for (const x of a) {
    if (b.has(x)) n += 1;
  }
  return n;
}

function normalizePostName(value) {
  return stripInvisible(value)
    .replace(/\b(online|form|recruitment|vacancy|posts?)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function detectPostTypes(corpus, postName) {
  const found = detectDictionaryTokens(`${corpus} ${postName || ""}`, POST_TYPE_PHRASES);
  const normalizedPost = normalizePostName(postName);
  if (normalizedPost) {
    for (const phrase of POST_TYPE_PHRASES) {
      if (normalizedPost === phrase || normalizedPost.includes(phrase)) found.add(phrase);
    }
  }
  return found;
}

function postTypeFamilies(postTypes, postName) {
  const families = new Set();
  const haystack = new Set(postTypes);
  const normalizedPost = normalizePostName(postName);
  if (normalizedPost) haystack.add(normalizedPost);
  for (const family of POST_TYPE_FAMILIES) {
    if (family.some((token) => haystack.has(token) || [...haystack].some((item) => item.includes(token)))) {
      families.add(family[0]);
    }
  }
  return families;
}

function seriesKeyFromRow(row) {
  const slug = stripInvisible(row?.slug).replace(/\.html$/i, "");
  const source = slug || stripInvisible(row?.title);
  const tokens = tokenizeText(source.replace(/\b20\d{2}\b/g, " ")).filter(
    (token) => !SERIES_STOP_WORDS.has(token) && !/^20\d{2}$/.test(token) && !/^\d+$/.test(token)
  );
  return tokens.join("-");
}

function seriesMatch(anchorKey, candidateKey) {
  if (!anchorKey || !candidateKey) return false;
  if (anchorKey === candidateKey) return true;
  const a = anchorKey.split("-").filter(Boolean);
  const b = candidateKey.split("-").filter(Boolean);
  if (a.length < 2 || b.length < 2) return false;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return shorter.every((token, idx) => longer[idx] === token);
}

/**
 * @param {import("../repositories/page.repository").RelatedPageRow | null | undefined} row
 */
function buildPageSignals(row) {
  const title = stripInvisible(row?.title);
  const slug = stripInvisible(row?.slug);
  const category = stripInvisible(row?.category);
  const department = normalizeDepartmentSlug(row?.department) || "";
  const postName = normalizePostName(row?.post_name);
  const qualification = stripInvisible(row?.qualification);
  const state = normalizeStateSlug(row?.state) || "";

  const corpus = [title, slug, category, department, postName].filter(Boolean).join(" ");
  const orgs = detectDictionaryTokens(corpus, ORG_PHRASES);
  const boards = detectDictionaryTokens(corpus, BOARD_TOKENS);
  if (department) boards.add(department);
  const exams = detectPostTypes(corpus, postName);
  const tags = parseCategoryTags(category);
  const slugTokens = new Set(tokenizeText(slug));

  for (const t of tags) {
    if (ORG_PHRASES.includes(t)) orgs.add(t);
    if (BOARD_TOKENS.includes(t)) boards.add(t);
    if (POST_TYPE_PHRASES.includes(t)) exams.add(t);
  }

  return {
    title,
    slug,
    statusGroup: normalizeStatusGroup(row?.status),
    orgs,
    boards,
    exams,
    postFamilies: postTypeFamilies(exams, postName),
    tags,
    department,
    postName,
    qualification,
    state,
    seriesKey: seriesKeyFromRow(row || {}),
    slugTokens,
    createdAt: row?.created_at ? new Date(row.created_at).getTime() : 0,
    views: Math.max(0, Number(row?.views) || 0)
  };
}

function similarPostType(anchor, candidate) {
  if (anchor.postName && candidate.postName && anchor.postName === candidate.postName) return true;
  if (setOverlapSize(anchor.postFamilies, candidate.postFamilies) > 0) return true;
  if (anchor.postName && candidate.exams.has(anchor.postName)) return true;
  if (candidate.postName && anchor.exams.has(candidate.postName)) return true;
  return false;
}

function sameOrganization(anchor, candidate) {
  if (setOverlapSize(anchor.orgs, candidate.orgs) > 0) return true;
  if (anchor.orgs.size === 0 && candidate.orgs.size === 0) {
    return setOverlapSize(anchor.boards, candidate.boards) > 0;
  }
  return false;
}

function tagOverlapCount(anchor, candidate) {
  if (!anchor.tags.length || !candidate.tags.length) return 0;
  return anchor.tags.filter((t) => candidate.tags.includes(t)).length;
}

/**
 * @param {ReturnType<typeof buildPageSignals>} anchor
 * @param {ReturnType<typeof buildPageSignals>} candidate
 */
function scorePair(anchor, candidate) {
  const sameDepartment = Boolean(anchor.department && candidate.department && anchor.department === candidate.department);
  const sameOrg = sameOrganization(anchor, candidate);
  const similarPost = similarPostType(anchor, candidate);
  const sameSeries = seriesMatch(anchor.seriesKey, candidate.seriesKey);
  const tagOverlap = tagOverlapCount(anchor, candidate);
  const sameState = Boolean(anchor.state && candidate.state && anchor.state === candidate.state);
  const sameQualification = Boolean(
    anchor.qualification && candidate.qualification && anchor.qualification === candidate.qualification
  );
  const orgOverlap = setOverlapSize(anchor.orgs, candidate.orgs) || (sameOrg ? 1 : 0);
  const examOverlap = setOverlapSize(anchor.exams, candidate.exams) || (similarPost ? 1 : 0);

  let score = 0;
  if (sameDepartment) score += 1000;
  if (similarPost) score += 800;
  if (sameOrg) score += 600;
  if (tagOverlap > 0) score += 400 + Math.min(80, (tagOverlap - 1) * 20);
  if (sameSeries) score += 350;
  if (sameState) score += 80;
  if (sameQualification) score += 40;

  return {
    score,
    orgOverlap,
    examOverlap,
    tagOverlap,
    sameStatus: anchor.statusGroup === candidate.statusGroup,
    sameDepartment,
    sameOrg,
    similarPost,
    sameSeries,
    sameState,
    sameQualification
  };
}

function isEligibleMatch(metrics) {
  if (metrics.sameSeries) return true;
  if (metrics.sameDepartment && metrics.similarPost) return true;
  if (metrics.sameOrg && metrics.similarPost) return true;
  if (metrics.sameDepartment) return true;
  if (metrics.tagOverlap > 0 && metrics.similarPost) return true;
  return false;
}

function classifyRelevance(metrics) {
  if (!isEligibleMatch(metrics)) return "none";
  if (metrics.sameSeries) return "strong";
  if (metrics.sameOrg && metrics.similarPost) return "strong";
  if (metrics.sameDepartment && metrics.similarPost) return "strong";
  if (metrics.sameDepartment) return "strong";
  if (metrics.tagOverlap > 0 && metrics.similarPost) return "relevant";
  return "relevant";
}

/**
 * Kept for compatibility with older callers. Status is not a related-jobs eligibility signal.
 * @returns {boolean}
 */
function isStatusBlockedAtTier() {
  return false;
}

/**
 * @param {ReturnType<typeof buildPageSignals>} anchor
 * @param {ReturnType<typeof buildPageSignals>} candidate
 * @param {{ score: number, orgOverlap: number, examOverlap: number, tagOverlap: number, sameStatus: boolean }} metrics
 */
function classifyTier(anchor, candidate, metrics) {
  const relevance = classifyRelevance(metrics);
  if (relevance === "strong") return 1;
  if (relevance === "relevant") return 2;
  return 5;
}

function compareRelated(a, b) {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (b.metrics.score !== a.metrics.score) return b.metrics.score - a.metrics.score;
  if ((b.signals.createdAt || 0) !== (a.signals.createdAt || 0)) {
    return (b.signals.createdAt || 0) - (a.signals.createdAt || 0);
  }
  return (b.signals.views || 0) - (a.signals.views || 0);
}

/**
 * @param {import("../repositories/page.repository").RelatedPageRow | null} anchorRow
 * @param {import("../repositories/page.repository").RelatedPageRow[]} candidates
 * @param {number} [limit]
 * @returns {{ title: string, slug: string }[]}
 */
function pickRelatedPages(anchorRow, candidates, limit = 6) {
  const lim = Math.min(6, Math.max(1, Number(limit) || 6));
  const anchor = buildPageSignals(anchorRow || {});

  const eligible = (candidates || [])
    .filter((row) => row && row.slug && stripInvisible(row.slug) !== anchor.slug)
    .map((row) => {
      const signals = buildPageSignals(row);
      const metrics = scorePair(anchor, signals);
      const relevance = classifyRelevance(metrics);
      return {
        row,
        signals,
        metrics,
        relevance,
        tier: relevance === "strong" ? 1 : relevance === "relevant" ? 2 : 9
      };
    })
    .filter((item) => item.relevance === "strong" || item.relevance === "relevant")
    .sort(compareRelated);

  return eligible.slice(0, lim).map(({ row }) => ({
    title: row.title,
    slug: row.slug
  }));
}

module.exports = {
  pickRelatedPages,
  buildPageSignals,
  normalizeStatusGroup,
  parseCategoryTags,
  scorePair,
  classifyTier,
  isStatusBlockedAtTier,
  isEligibleMatch
};
