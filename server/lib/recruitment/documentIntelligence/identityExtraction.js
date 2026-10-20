"use strict";

/**
 * Deterministic, evidence-carrying recruitment identity extraction.
 *
 * Rules enforced here (title alone is never authoritative):
 * - Advertisement / notification numbers are extracted ONLY after an explicit
 *   label (Advertisement No, Advt. No, Notification No, CEN No, विज्ञापन संख्या,
 *   अधिसूचना संख्या, …). Dates, "Tier 2 2025", page numbers and bare slash
 *   numbers are never identity numbers.
 * - The recruitment year is resolved from context (recruitment / exam /
 *   advertisement / exam-code adjacency). Years inside dates never count.
 * - Every field is `{ value, page, evidence, confidence, source }` or null.
 */

const { normalizeUnicodeText, toAsciiDigits, nfc } = require("./unicodeText");
const { findDates } = require("./dates");
const {
  findOrganizationMentions,
  getOrganizationDisplayName
} = require("./organizationRegistry");
const { splitFirstPage, isNoiseLine, isDisclaimerLine, isBrowserChromeLine } = require("./documentClassifier");

const IDENTITY_FIELDS = Object.freeze([
  "organization",
  "recruitment_title",
  "exam_name",
  "post_name",
  "advertisement_no",
  "notification_no",
  "recruitment_year",
  "vacancy_count",
  "official_url",
  "apply_url"
]);

const CONFIDENCE = Object.freeze({ HIGH: "high", MEDIUM: "medium", LOW: "low" });

/* ------------------------------------------------------------------ */
/* Labelled advertisement / notification numbers                       */
/* ------------------------------------------------------------------ */

const NO_TOKEN = "(?:no\\b\\.?|nos\\b\\.?|number\\b|num\\b\\.?|#)";

const LABEL_DEFS = [
  { kind: "advertisement", confidence: CONFIDENCE.HIGH, re: `advertisement\\s*${NO_TOKEN}` },
  { kind: "advertisement", confidence: CONFIDENCE.HIGH, re: `advt\\b\\.?\\s*${NO_TOKEN}` },
  { kind: "advertisement", confidence: CONFIDENCE.HIGH, re: `adv\\b\\.?\\s*no\\b\\.?` },
  {
    kind: "advertisement",
    confidence: CONFIDENCE.HIGH,
    re: `(?:centrali[sz]ed\\s+employment\\s+notic(?:e|ation)\\s*(?:\\(\\s*cen\\s*\\))?|\\(\\s*cen\\s*\\)|\\bcen)\\s*${NO_TOKEN}`
  },
  { kind: "advertisement", confidence: CONFIDENCE.HIGH, re: "विज्ञापन\\s*(?:संख्या|सं\\.?|क्रमांक)" },
  { kind: "advertisement", confidence: CONFIDENCE.HIGH, re: "विज्ञप्ति\\s*(?:संख्या|सं\\.?|क्रमांक)" },
  { kind: "notification", confidence: CONFIDENCE.HIGH, re: `notification\\s*${NO_TOKEN}` },
  { kind: "notification", confidence: CONFIDENCE.HIGH, re: "अधिसूचना\\s*(?:संख्या|सं\\.?|क्रमांक)" },
  { kind: "notification", confidence: CONFIDENCE.MEDIUM, re: "(?<![\\p{L}\\p{M}])क्रमांक" }
];

const LABEL_RE = new RegExp(
  LABEL_DEFS.map((d, i) => `(?<L${i}>${d.re})`).join("|"),
  "giu"
);

const VALUE_STOP_RE =
  /(?:,|;|\(|\)|\s+dated\b|\s+dt\b\.?|\s+date\b|\s+for\b|\s+to\b|\s+of\b|\s+[-–—]\s+|\s{2,}|\s+दिनांक|\s+के\b|\s+हेतु)/iu;

const DATE_ONLY_RE = /^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/;
const YEAR_ONLY_RE = /^(?:19|20)\d{2}$/;
/** Structural tokens that follow a label in running text but are never identity numbers. */
const NON_IDENTITY_VALUE_RE =
  /^(?:page|pg|tier|paper|shift|day|part|phase|annexure|annex|appendix|table|para|paragraph|section|clause|s\.?\s?no|sl|serial|item|point|stage|round|batch|पृष्ठ|पेज|टियर|चरण|प्रश्नपत्र)\b/iu;
const TOKEN_RE = /^[\p{L}\p{M}\d][\p{L}\p{M}\d/\\\-.]*$/u;

function cleanLabelledValue(rest) {
  let s = toAsciiDigits(nfc(String(rest || "")))
    .replace(/^[\s:：.\-–—#=]+/u, "")
    .slice(0, 80);
  const stop = s.search(VALUE_STOP_RE);
  if (stop >= 0) s = s.slice(0, stop);
  const tokens = s.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length || !TOKEN_RE.test(tokens[0])) return null;
  let value = tokens[0];
  if (/^\p{L}{1,12}$/u.test(tokens[0]) && tokens[1] && /^\d[\d/\\\-.]*$/u.test(tokens[1])) {
    value = `${tokens[0]} ${tokens[1]}`;
  } else if (/^\d{1,4}$/.test(tokens[0]) && tokens[1] && /^[/\\-]/.test(tokens[1])) {
    value = `${tokens[0]}${tokens[1]}${tokens[2] && /^\d/.test(tokens[2]) ? tokens[2] : ""}`;
  }
  value = value.replace(/[.\-/\\]+$/g, "").trim();
  if (!/\d/.test(value)) return null;
  if (NON_IDENTITY_VALUE_RE.test(value) && !value.includes("/")) return null;
  if (value.length > 40) return null;
  if (DATE_ONLY_RE.test(value)) return null;
  if (YEAR_ONLY_RE.test(value)) return null;
  return value;
}

/**
 * All labelled identity numbers in a text.
 * @param {string} text
 * @returns {{ kind: "advertisement"|"notification", value: string, label: string, index: number, confidence: string, evidence: string }[]}
 */
function extractLabelledNumbers(text) {
  const src = String(text || "");
  const out = [];
  LABEL_RE.lastIndex = 0;
  let m;
  while ((m = LABEL_RE.exec(src))) {
    const groups = m.groups || {};
    const idx = LABEL_DEFS.findIndex((_, i) => groups[`L${i}`] != null);
    if (idx < 0) continue;
    const def = LABEL_DEFS[idx];
    const after = src.slice(m.index + m[0].length, m.index + m[0].length + 80);
    const value = cleanLabelledValue(after);
    if (!value) continue;
    const lineStart = src.lastIndexOf("\n", m.index) + 1;
    const lineEndIdx = src.indexOf("\n", m.index);
    const evidence = src.slice(lineStart, lineEndIdx < 0 ? undefined : lineEndIdx).trim().slice(0, 240);
    const trailing = toAsciiDigits(after.slice(0, 60)).match(/(?<!\d)((?:19|20)\d{2})(?!\d)/);
    out.push({
      kind: def.kind,
      value,
      label: m[0],
      index: m.index,
      confidence: def.confidence,
      evidence,
      trailingYear: trailing ? Number(trailing[1]) : null
    });
  }
  return out;
}

/** Normalized display form: "CGL 01/2026" → "cgl-01/2026". */
function normalizeAdvertisementNumber(value) {
  if (value == null) return null;
  let s = toAsciiDigits(nfc(String(value)))
    .toLowerCase()
    .trim();
  if (!s) return null;
  const labelled = extractLabelledNumbers(s);
  if (labelled.length) s = labelled[0].value.toLowerCase();
  else if (s.length > 40 || s.split(/\s+/).length > 3) return null;
  s = s
    .replace(/\\/g, "/")
    .replace(/\s*([/\-.])\s*/g, "$1")
    .replace(/^([\p{L}\p{M}]{1,12})\s+(?=\d)/u, "$1-")
    .replace(/\s+/g, "-")
    .replace(/[.\-/]+$/g, "");
  if (!/\d/.test(s)) return null;
  if (DATE_ONLY_RE.test(s) || YEAR_ONLY_RE.test(s)) return null;
  return s || null;
}

/** Comparison key: leading zeros dropped per numeric segment ("01/2026" ≡ "1/2026"). */
function advertisementCompareKey(value) {
  const n = normalizeAdvertisementNumber(value);
  if (!n) return null;
  return n
    .split(/([/\-.])/)
    .map((seg) => (/^\d+$/.test(seg) ? String(Number(seg)) : seg))
    .join("");
}

/* ------------------------------------------------------------------ */
/* Contextual year                                                      */
/* ------------------------------------------------------------------ */

const YEAR_CONTEXT_BEFORE_RE =
  /(?<![\p{L}\p{M}])(recruitment|recruitments|examination|exam|notification|advertisement|advt|vacancy|vacancies|bharti|cycle|batch|session|भर्ती|परीक्षा|विज्ञापन|अधिसूचना|cgl|chsl|mts|ntpc|je|gd|alp|cpo|steno|pcs|ro|aro|net|cet|pet|neet|jee|cuet|tier\s*(?:i{1,3}|\d)|group\s*[a-d])\W{0,4}$/iu;
const YEAR_CONTEXT_AFTER_RE =
  /^\W{0,4}(recruitment|examination|exam|notification|advertisement|vacancy|vacancies|bharti|भर्ती|परीक्षा|cycle|batch)/iu;
const NON_RECRUITMENT_BEFORE_RE =
  /(?:(?<![\p{L}\p{M}])(?:dated|date|dt|on|upto|up to|till|from|published|issued|दिनांक|तिथि|copyright)|©)\W{0,4}$/iu;

/**
 * Resolve the recruitment / exam year from context.
 * @param {string} text
 * @param {{ labelledNumbers?: Array<{value:string}> }} [options]
 * @returns {{ value: number|null, confidence: string|null, evidence: string|null, candidates: Array<{year:number, score:number, context:string}> }}
 */
function resolveContextualYear(text, options = {}) {
  const src = toAsciiDigits(nfc(String(text || "")));
  if (!src.trim()) return { value: null, confidence: null, evidence: null, candidates: [] };

  const dateSpans = findDates(src);
  const uploadPathRe = /\/(?:19|20)\d{2}\/\d{1,2}\//g;
  const uploadSpans = [];
  let um;
  while ((um = uploadPathRe.exec(src))) uploadSpans.push({ index: um.index, end: um.index + um[0].length });

  const labelledYears = new Set();
  for (const n of options.labelledNumbers || extractLabelledNumbers(src)) {
    const y = String(n.value).match(/(?:19|20)\d{2}/);
    if (y) labelledYears.add(Number(y[0]));
  }

  const yearRe = /(?<!\d)((?:19|20)\d{2})(?!\d)/g;
  const candidates = [];
  let m;
  while ((m = yearRe.exec(src))) {
    const index = m.index;
    const end = index + 4;
    if (dateSpans.some((d) => index >= d.index && end <= d.end)) continue;
    if (uploadSpans.some((d) => index >= d.index && end <= d.end)) continue;
    const year = Number(m[1]);
    const before = src.slice(Math.max(0, index - 40), index);
    const after = src.slice(end, end + 30);
    if (/\d{1,2}\s*[./-]\s*$/.test(before) && !/[A-Za-z]{2,}[-\s]?\d{1,4}\s*[/]\s*$/.test(before)) {
      // "…/01/2026"-style tails that are not labelled codes behave like dates
      if (!labelledYears.has(year)) continue;
    }
    let score = 0;
    if (YEAR_CONTEXT_BEFORE_RE.test(before)) score += 2;
    if (YEAR_CONTEXT_AFTER_RE.test(after)) score += 2;
    if (/^\s*[-–]\s*(?:\d{2}|\d{4})(?!\d)/.test(after)) score += 1;
    if (labelledYears.has(year)) score += 1;
    if (NON_RECRUITMENT_BEFORE_RE.test(before)) score -= 2;
    const context = src
      .slice(Math.max(0, index - 30), Math.min(src.length, end + 20))
      .replace(/\s+/g, " ")
      .trim();
    candidates.push({ year, score, context, index });
  }

  if (!candidates.length) return { value: null, confidence: null, evidence: null, candidates: [] };

  const positive = candidates.filter((c) => c.score > 0);
  const distinctAll = [...new Set(candidates.filter((c) => c.score >= 0).map((c) => c.year))];

  if (positive.length) {
    const top = Math.max(...positive.map((c) => c.score));
    const topYears = [...new Set(positive.filter((c) => c.score === top).map((c) => c.year))];
    if (topYears.length === 1) {
      const pick = positive.find((c) => c.score === top);
      return {
        value: pick.year,
        confidence: top >= 2 ? CONFIDENCE.HIGH : CONFIDENCE.MEDIUM,
        evidence: pick.context,
        candidates: candidates.map(({ year, score, context }) => ({ year, score, context }))
      };
    }
    return {
      value: null,
      confidence: null,
      evidence: null,
      candidates: candidates.map(({ year, score, context }) => ({ year, score, context }))
    };
  }

  if (distinctAll.length === 1) {
    const pick = candidates.find((c) => c.year === distinctAll[0] && c.score >= 0);
    return {
      value: pick.year,
      confidence: CONFIDENCE.LOW,
      evidence: pick.context,
      candidates: candidates.map(({ year, score, context }) => ({ year, score, context }))
    };
  }
  return {
    value: null,
    confidence: null,
    evidence: null,
    candidates: candidates.map(({ year, score, context }) => ({ year, score, context }))
  };
}

/* ------------------------------------------------------------------ */
/* Exams / posts / stage                                               */
/* ------------------------------------------------------------------ */

const EXAM_REGISTRY = Object.freeze([
  { key: "cgl", aliases: ["cgl", "combined graduate level", "संयुक्त स्नातक स्तर"] },
  {
    key: "chsl",
    aliases: ["chsl", "combined higher secondary level", "ldc", "udc", "lower division clerk", "upper division clerk", "संयुक्त उच्चतर माध्यमिक स्तर"]
  },
  { key: "mts", aliases: ["mts", "multi tasking staff", "multitasking staff", "multi tasking non technical staff", "मल्टी टास्किंग"] },
  { key: "je", aliases: ["je", "junior engineer", "junior engineers", "कनिष्ठ अभियंता"] },
  { key: "gd", aliases: ["gd", "general duty"] },
  { key: "cpo", aliases: ["cpo", "central police organisation", "central police organization"] },
  { key: "selection post", aliases: ["selection post", "selection posts"] },
  {
    key: "cht",
    aliases: ["cht", "jht", "combined hindi translators", "combined hindi translator", "junior hindi translator", "junior hindi translators", "हिंदी अनुवादक", "हिन्दी अनुवादक"]
  },
  { key: "stenographer", aliases: ["stenographer", "steno"] },
  { key: "ntpc", aliases: ["ntpc", "non technical popular categories", "non technical popular category"] },
  { key: "alp", aliases: ["alp", "assistant loco pilot", "assistant loco pilots"] },
  { key: "group d", aliases: ["group d", "level 1"] },
  { key: "pcs", aliases: ["pcs", "combined state upper subordinate services", "सम्मिलित राज्य अवर अधीनस्थ सेवा"] },
  { key: "ro aro", aliases: ["ro aro", "ro/aro", "review officer"] },
  { key: "pet", aliases: ["pet", "preliminary eligibility test"] },
  { key: "cuet", aliases: ["cuet", "common university entrance test"] },
  { key: "neet", aliases: ["neet"] },
  { key: "ugc net", aliases: ["ugc net", "ugc-net"] }
]);

const EXAM_PATTERNS = EXAM_REGISTRY.map((entry) => ({
  key: entry.key,
  patterns: entry.aliases.map((alias) => {
    const body = normalizeUnicodeText(alias)
      .split(" ")
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s+");
    return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${body}(?![\\p{L}\\p{M}\\p{N}])`, "u");
  })
}));

/** Canonical exam key of a text/value (first registry hit), else null. */
function detectExam(text) {
  const normalized = normalizeUnicodeText(text);
  if (!normalized) return null;
  let best = null;
  for (const { key, patterns } of EXAM_PATTERNS) {
    for (const p of patterns) {
      const m = normalized.match(p);
      if (m && (best === null || m.index < best.index)) best = { key, index: m.index };
    }
  }
  return best ? best.key : null;
}

/** Every registry exam named in a text, in order of first appearance. */
function detectAllExams(text) {
  const normalized = normalizeUnicodeText(text);
  if (!normalized) return [];
  const hits = [];
  for (const { key, patterns } of EXAM_PATTERNS) {
    let first = null;
    for (const p of patterns) {
      const m = normalized.match(p);
      if (m && (first === null || m.index < first)) first = m.index;
    }
    if (first !== null) hits.push({ key, index: first });
  }
  return hits.sort((a, b) => a.index - b.index).map((h) => h.key);
}

function canonicalizeExam(value) {
  if (value == null) return null;
  const normalized = normalizeUnicodeText(value);
  if (!normalized) return null;
  return detectExam(normalized) || normalized;
}

const TIER_RE = /\btier[\s-]*(i{1,3}|iv|[1-4])\b|\bटियर[\s-]*([1-4])/iu;

function detectTier(text) {
  const m = String(text || "").match(TIER_RE);
  if (!m) return null;
  const raw = (m[1] || m[2] || "").toLowerCase();
  const roman = { i: 1, ii: 2, iii: 3, iv: 4 };
  return roman[raw] || Number(raw) || null;
}

const POST_LABEL_RE =
  /(?:name\s+of\s+(?:the\s+)?posts?|post\s+name|posts?\s+name|पद\s+का\s+नाम|पदनाम)\s*[:：\-–]\s*(.{3,120})/iu;
const POST_PHRASE_RE =
  /recruitment\s+(?:for|of|to)\s+(?:the\s+)?(?:posts?\s+of\s+)?([A-Za-z][A-Za-z ./&()-]{2,80}?)(?:\s+(?:posts?|in|under|for|through|-|–)|[,.(]|$)/iu;

const POST_STOPWORDS = new Set(["the", "of", "for", "and", "to", "in", "a", "an", "post", "posts", "various", "following", "said", "above", "below", "such", "this", "that", "these", "all"]);

/** A post name must carry at least one meaningful word (never "the", "posts", "various"). */
function isMeaningfulPostName(value) {
  const words = String(value || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  return words.some((w) => w.length >= 3 && !POST_STOPWORDS.has(w));
}

function extractPostName(line) {
  const src = String(line || "");
  const m = src.match(POST_LABEL_RE);
  if (m) {
    const v = m[1].replace(/\s{2,}.*$/, "").replace(/[|].*$/, "").trim();
    return isMeaningfulPostName(v) ? v : null;
  }
  const p = src.match(POST_PHRASE_RE);
  if (p && isMeaningfulPostName(p[1])) return p[1].trim();
  return null;
}

/* ------------------------------------------------------------------ */
/* Head-zone exam phrase / title                                        */
/* ------------------------------------------------------------------ */

const EXAM_YEAR_RE = /(examination|exam|परीक्षा)\s*[,:\-–]?\s*\(?((?:19|20)\d{2})(?!\d)/iu;
const TYPE_PREFIX_SPLIT_RE = /\b(?:for|of|regarding|reg\.?|in respect of|notice|subject)\b|[:;—]|\s[–-]\s|(?<![\p{L}\p{M}])(?:के|हेतु|संबंध में)(?![\p{L}\p{M}])/iu;
/** A line ending in "… for <up to 6 words>" / "Subject: <…>": the name starts after the marker. */
const PURPOSE_TAIL_RE = /(?:\b(?:for|regarding|subject)\b|:)\s+(?:\S+\s+){0,5}\S+\s*$/iu;
const TERMINAL_PUNCT_RE = /[.:;!?।]\s*$/u;
const HEADING_ONLY_RE = /^(?:notice|notification|important notice|corrigendum|addendum|press note|सूचना|विज्ञप्ति|अधिसूचना|सूचना\s*\/\s*विज्ञप्ति)\s*[.:]?$/iu;
const CONTINUES_RE = /(?:\b(?:for|of|and|in|to|the|regarding|on)|[,&–-])\s*$/iu;
/** Running body prose, not a heading/title. */
const SENTENCE_BODY_RE = /\b(?:are|is)\s+hereby\b|\bhereby\s+(?:informed|notified)\b|\bcandidates\s+are\s+(?:informed|advised|requested)\b|\b(?:shall|will|may)\s+(?:be|remain|not|also|take|have)\b/iu;

/** Issuer / address lines of the letterhead ("Ministry of Personnel, Public Grievances and"). */
const ISSUER_LINE_RE = /\b(?:government|ministry|department|commission|board|directorate|secretariat)\b|सरकार|मंत्रालय|विभाग|आयोग/iu;

function startsLowercase(line) {
  return /^[a-z]/.test(String(line || "").trim());
}

function canPrefix(prev) {
  const s = String(prev || "").trim();
  return s.length >= 12 && !TERMINAL_PUNCT_RE.test(s) && !HEADING_ONLY_RE.test(s);
}

/**
 * "…Combined Hindi Translators Examination, 2026" from the document head.
 * @param {Array<{ text: string, page: number }>} headLines
 */
function examPhrasesInLine(headLines, i) {
  const out = [];
  const line = headLines[i].text;
  const re = new RegExp(EXAM_YEAR_RE.source, "giu");
  let m;
  let segmentStart = 0;
  while ((m = re.exec(line))) {
    let before = line.slice(segmentStart, m.index);
    let evidence = line;
    const prev = i > 0 ? headLines[i - 1].text : null;
    if (
      segmentStart === 0 &&
      prev &&
      canPrefix(prev) &&
      (startsLowercase(before) || CONTINUES_RE.test(prev) || before.trim().split(/\s+/).filter(Boolean).length < 2)
    ) {
      before = `${prev} ${before}`;
      evidence = `${prev}\n${line}`;
      // The name can start one line further up, after "… for" / "Subject:" on that line
      // ("…: The aspirants for Constable (GD) in Central\nArmed Police Forces … in Assam Rifles\nExamination, 2026").
      const prev2 = i > 1 ? headLines[i - 2].text : null;
      if (!TYPE_PREFIX_SPLIT_RE.test(before) && prev2 && canPrefix(prev2) && PURPOSE_TAIL_RE.test(prev2)) {
        before = `${prev2} ${before}`;
        evidence = `${prev2}\n${evidence}`;
      }
    }
    const segs = before.split(TYPE_PREFIX_SPLIT_RE).map((s) => (s || "").trim()).filter(Boolean);
    let name = segs.length ? segs[segs.length - 1] : "";
    name = name.replace(/^(?:and|&|the)\s+/i, "").replace(/^[(\s]*tier[\s-]*[ivx\d]+\)?\s*(?:and|&)?\s*/i, "");
    segmentStart = m.index + m[0].length;
    if (!isMeaningfulPostName(name)) continue;
    const phrase = `${name} ${m[1]}`.replace(/\s+/g, " ").replace(/\s+([,)])/g, "$1").trim();
    out.push({ phrase, year: Number(m[2]), page: headLines[i].page, evidence });
  }
  return out;
}

/** All "<name> Examination, <year>" phrases in the head (first = primary). */
function extractExamPhrases(headLines) {
  const out = [];
  for (let i = 0; i < headLines.length; i += 1) out.push(...examPhrasesInLine(headLines, i));
  return out;
}

function extractExamPhrase(headLines) {
  return extractExamPhrases(headLines)[0] || null;
}

/** Document title from head lines: first hinted line, joined with wrapped neighbours. */
function extractHeadTitle(headLines) {
  for (let i = 0; i < headLines.length; i += 1) {
    const line = headLines[i].text;
    if (line.length < 12 || line.length > 220 || /^https?:/i.test(line) || HEADING_ONLY_RE.test(line)) continue;
    if (!RECRUITMENT_TITLE_HINT_RE.test(line)) continue;
    // A running sentence ("right to divert candidates … examination.") is not a title.
    if (startsLowercase(line) && !(i > 0 && canPrefix(headLines[i - 1].text))) continue;
    if (/^\d{1,2}(?:\.\d{1,2})*\.?\s+\S/.test(line) && !/^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}/.test(line)) continue;
    if (SENTENCE_BODY_RE.test(line) || (line.length > 30 && /[.।]\s*$/u.test(line) && !/\b(?:no|dt|dated)\.\s*$/i.test(line))) continue;
    // An organization name alone ("Railway Recruitment Boards") is not the document title.
    const norm = normalizeUnicodeText(line);
    const mentions = findOrganizationMentions(line);
    if (mentions.length) {
      let orgless = norm;
      for (const m of [...mentions].sort((a, b) => b.start - a.start)) orgless = orgless.slice(0, m.start) + orgless.slice(m.end);
      if (orgless.replace(/\s+/g, "").length < 6) continue;
    }
    let title = line;
    const prev = i > 0 ? headLines[i - 1].text : null;
    if (
      prev &&
      canPrefix(prev) &&
      !RECRUITMENT_TITLE_HINT_RE.test(prev) &&
      (startsLowercase(line) ||
        (CONTINUES_RE.test(prev) && !SENTENCE_BODY_RE.test(prev) && !ISSUER_LINE_RE.test(prev) && prev.length <= 120))
    ) {
      title = `${prev} ${title}`;
    }
    // A title wrapped over several lines ("…Admission Certificate and\nScribe Entry Pass … Staff and\nHavaldar … Examination, 2025").
    for (let k = i + 1; k <= i + 3 && headLines[k] && CONTINUES_RE.test(title); k += 1) {
      const next = headLines[k].text;
      if (next.length > 120 || HEADING_ONLY_RE.test(next) || SENTENCE_BODY_RE.test(next) || `${title} ${next}`.length > 240) break;
      title = `${title} ${next}`;
    }
    if (startsLowercase(title) || SENTENCE_BODY_RE.test(title)) continue;
    return { value: title.replace(/\s+/g, " ").replace(/\s+([,)])/g, "$1").trim().slice(0, 240), page: headLines[i].page, evidence: title.slice(0, 300) };
  }
  return null;
}

const FOOTER_IDENTITY_RE =
  /(?:copyright|©|all rights reserved|website (?:is )?(?:designed|developed|hosted|maintained)|designed (?:and|&) developed|powered by|hosted by|maintained by|content (?:owned|provided|managed) by|printed (?:at|by)|page \d+ of \d+)/iu;

/** Lines repeated on most pages (running headers / footers that survived extraction). */
function repeatedLineKeys(pages) {
  if (pages.length < 3) return new Set();
  const counts = new Map();
  for (const p of pages) {
    const seen = new Set();
    for (const line of pageLines(p)) {
      const k = normalizeUnicodeText(line).replace(/\d+/g, "#");
      if (k.length < 6 || seen.has(k)) continue;
      seen.add(k);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  const min = Math.max(3, Math.ceil(pages.length * 0.5));
  return new Set([...counts.entries()].filter(([, c]) => c >= min).map(([k]) => k));
}

function isTableLikeLine(line) {
  const s = String(line || "");
  if (s.includes("|")) return true;
  const tokens = s.trim().split(/\s+/);
  const numeric = tokens.filter((t) => /^\d+$/.test(t)).length;
  return tokens.length >= 6 && numeric / tokens.length >= 0.4;
}

/* ------------------------------------------------------------------ */
/* Vacancy count                                                       */
/* ------------------------------------------------------------------ */

const VACANCY_LABELLED_RES = [
  /total\s+(?:no\.?\s+of\s+|number\s+of\s+)?(?:posts?|vacanc(?:y|ies))\s*[:：\-–=]?\s*(\d[\d,]*)/iu,
  /(?:no\.?|number)\s+of\s+(?:posts?|vacanc(?:y|ies))\s*[:：\-–=]\s*(\d[\d,]*)/iu,
  /कुल\s+(?:पदों\s+की\s+संख्या|पद|रिक्तियां|रिक्तियाँ)\s*[:：\-–=]?\s*(\d[\d,]*)/u
];
const VACANCY_PHRASE_RE = /(?<![\d/.-])([1-9]\d{0,2}(?:,\d{2,3})+|[1-9]\d{0,5})\s+(?:posts|vacancies|पदों|पद)(?![\p{L}])(?!\s*[:：])/iu;

function extractVacancyCount(line) {
  const src = toAsciiDigits(String(line || ""));
  for (const re of VACANCY_LABELLED_RES) {
    const m = src.match(re);
    if (m) {
      const n = Number(m[1].replace(/,/g, ""));
      if (n > 0) return { value: n, confidence: CONFIDENCE.HIGH, raw: m[0] };
    }
  }
  const p = src.match(VACANCY_PHRASE_RE);
  if (p) {
    const n = Number(p[1].replace(/,/g, ""));
    if (n > 0 && !/^(?:19|20)\d{2}$/.test(p[1])) return { value: n, confidence: CONFIDENCE.MEDIUM, raw: p[0] };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* URLs                                                                */
/* ------------------------------------------------------------------ */

const APPLY_HINT_RE = /\b(apply|application|registration|register|online\s+form|login|portal)\b|आवेदन|पंजीकरण/iu;

function hostOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function registrableTail(host) {
  if (!host) return null;
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const tail2 = parts.slice(-2).join(".");
  if (/^(gov|nic|ac|co|org|edu|res)\.in$/.test(tail2) && parts.length >= 3) return parts.slice(-3).join(".");
  return tail2;
}

function sameOfficialSite(a, b) {
  const ha = hostOf(a);
  const hb = hostOf(b);
  if (!ha || !hb) return false;
  return ha === hb || registrableTail(ha) === registrableTail(hb);
}

/* ------------------------------------------------------------------ */
/* Page-level identity                                                 */
/* ------------------------------------------------------------------ */

function field(value, page, evidence, confidence, source) {
  if (value == null || value === "") return null;
  return {
    value,
    page: page == null ? null : Number(page),
    evidence: evidence ? String(evidence).trim().slice(0, 300) : null,
    confidence,
    source
  };
}

function pageLines(page) {
  return String((page && page.text) || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

const RECRUITMENT_TITLE_HINT_RE =
  /(recruitment|notification|advertisement|examination|exam|vacanc|result|answer\s+key|admit\s+card|admission\s+certificate|corrigendum|syllabus|employment\s+notice|भर्ती|परीक्षा|विज्ञापन|अधिसूचना|परिणाम|शुद्धि)/iu;

/**
 * Extract identity from page-tagged document text plus title/url.
 * PDF evidence wins; title/url values are only used as LOW-confidence
 * fallbacks and are tagged `source: "title"|"url"`.
 *
 * @param {{ title?: string, url?: string, pages?: Array<{page_number:number, text:string, headings?: string[]}>, links?: Array<{page_number:number, url:string, anchor?:string}>, officialSourceUrl?: string }} input
 */
function extractIdentity(input = {}) {
  const pages = Array.isArray(input.pages) ? input.pages : [];
  const links = Array.isArray(input.links) ? input.links : [];
  const title = String(input.title || "");
  const url = String(input.url || "");
  const identity = {};
  for (const key of IDENTITY_FIELDS) identity[key] = null;

  // Labelled numbers — collected now, assigned after the recruitment year is known
  // (numbers of much older referenced rules / notifications are not this recruitment's identity).
  const labelledCandidates = [];
  for (const page of pages) {
    for (const n of extractLabelledNumbers(page.text || "")) labelledCandidates.push({ ...n, page: page.page_number });
  }

  const repeated = repeatedLineKeys(pages);
  const isFooterish = (line) =>
    FOOTER_IDENTITY_RE.test(line) || isBrowserChromeLine(line) || repeated.has(normalizeUnicodeText(line).replace(/\d+/g, "#"));
  const headLines = pages.length ? splitFirstPage(pages[0]).head.map((h) => ({ text: h.text, page: pages[0].page_number })) : [];

  // Organization — count mentions across pages; evidence = first line mentioning the winner.
  // Footers / running lines never count; disclaimers count half.
  const orgCounts = new Map();
  const orgEvidence = new Map();
  for (const page of pages) {
    for (const line of pageLines(page)) {
      if (isFooterish(line)) continue;
      for (const mention of findOrganizationMentions(line)) {
        const weight = (page.page_number <= 2 ? 2 : 1) * (isDisclaimerLine(line) ? 0.5 : 1);
        orgCounts.set(mention.key, (orgCounts.get(mention.key) || 0) + weight);
        if (!orgEvidence.has(mention.key)) orgEvidence.set(mention.key, { page: page.page_number, line });
      }
    }
  }
  if (orgCounts.size) {
    const [bestKey, bestCount] = [...orgCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    const ev = orgEvidence.get(bestKey);
    const contested = [...orgCounts.values()].filter((c) => c === bestCount).length > 1;
    identity.organization = field(
      bestKey,
      ev.page,
      ev.line,
      contested ? CONFIDENCE.MEDIUM : CONFIDENCE.HIGH,
      "pdf"
    );
    identity.organization.displayName = getOrganizationDisplayName(bestKey);
  } else {
    const fromTitle = findOrganizationMentions(`${title} ${url}`);
    if (fromTitle.length) {
      identity.organization = field(fromTitle[0].key, null, title || url, CONFIDENCE.LOW, title ? "title" : "url");
      identity.organization.displayName = getOrganizationDisplayName(fromTitle[0].key);
    }
  }

  // Exam — head-zone "<name> Examination, <year>" phrase first (registry key when known),
  // then registry hits in head lines, then non-table lines with exam context on pages 1–2.
  const examPhrases = extractExamPhrases(headLines);
  const examPhrase = examPhrases[0] || null;
  if (examPhrase) {
    const key = detectExam(examPhrase.phrase);
    const examKeys = [...new Set(examPhrases.flatMap((p) => detectAllExams(p.phrase)))];
    const others = examKeys.filter((k) => k !== key);
    // One notice covering several registry exams cannot identify a single recruitment on its own.
    identity.exam_name = field(key || examPhrase.phrase, examPhrase.page, examPhrase.evidence, others.length && key ? CONFIDENCE.MEDIUM : CONFIDENCE.HIGH, "pdf");
    identity.exam_name.display = examPhrase.phrase;
    if (others.length && key) identity.exam_name.otherExams = others;
  }
  if (!identity.exam_name) {
    for (const h of headLines) {
      const exam = detectExam(h.text);
      if (exam && !isTableLikeLine(h.text)) {
        identity.exam_name = field(exam, h.page, h.text, CONFIDENCE.HIGH, "pdf");
        break;
      }
    }
  }
  if (!identity.exam_name) {
    outer: for (const page of pages.slice(0, 2)) {
      for (const line of pageLines(page)) {
        if (isTableLikeLine(line) || isNoiseLine(line) || isFooterish(line)) continue;
        if (!/(?:exam|recruitment|परीक्षा|भर्ती)/iu.test(line)) continue;
        const exam = detectExam(line);
        if (exam) {
          identity.exam_name = field(exam, page.page_number, line, CONFIDENCE.MEDIUM, "pdf");
          break outer;
        }
      }
    }
  }

  // Title — head zone only (disclaimers, letterhead and stamps are filtered out there).
  const headTitle = extractHeadTitle(headLines.filter((h) => !isFooterish(h.text)));
  if (headTitle) identity.recruitment_title = field(headTitle.value, headTitle.page, headTitle.evidence, CONFIDENCE.MEDIUM, "pdf");

  // Post / vacancy — scan pages in order.
  for (const page of pages) {
    const headings = Array.isArray(page.headings) ? page.headings : [];
    const lines = [...headings, ...pageLines(page)];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (isFooterish(line)) continue;
      if (!identity.post_name && !isTableLikeLine(line)) {
        let post = extractPostName(line);
        let evidence = line;
        if (!post && CONTINUES_RE.test(line) && lines[i + 1]) {
          post = extractPostName(`${line} ${lines[i + 1]}`);
          evidence = `${line}\n${lines[i + 1]}`;
        }
        if (post) identity.post_name = field(post, page.page_number, evidence, CONFIDENCE.MEDIUM, "pdf");
      }
      const vac = extractVacancyCount(line);
      if (vac && (!identity.vacancy_count || (vac.confidence === CONFIDENCE.HIGH && identity.vacancy_count.confidence !== CONFIDENCE.HIGH))) {
        identity.vacancy_count = field(vac.value, page.page_number, line, vac.confidence, "pdf");
      }
    }
  }
  if (!identity.exam_name) {
    const exam = detectExam(`${title} ${url}`);
    if (exam) identity.exam_name = field(exam, null, title || url, CONFIDENCE.LOW, title ? "title" : "url");
  }
  if (!identity.recruitment_title && title) {
    identity.recruitment_title = field(title, null, title, CONFIDENCE.LOW, "title");
  }

  // Year — contextual over the first pages; title/url only as fallback.
  const firstPagesText = pages
    .slice(0, 3)
    .map((p) => p.text || "")
    .join("\n");
  const year = resolveContextualYear(firstPagesText);
  if (examPhrase && examPhrase.year) {
    identity.recruitment_year = field(examPhrase.year, examPhrase.page, examPhrase.evidence, CONFIDENCE.HIGH, "pdf");
    identity.recruitment_year.candidates = year.candidates;
  } else if (year.value) {
    const page = pages.slice(0, 3).find((p) => year.evidence && String(p.text || "").replace(/\s+/g, " ").includes(year.evidence));
    identity.recruitment_year = field(year.value, page ? page.page_number : pages[0] && pages[0].page_number, year.evidence, year.confidence, "pdf");
    identity.recruitment_year.candidates = year.candidates;
  } else {
    const fallback = resolveContextualYear(`${title}\n${url}`);
    if (fallback.value) {
      identity.recruitment_year = field(fallback.value, null, fallback.evidence, CONFIDENCE.LOW, "title");
      identity.recruitment_year.candidates = fallback.candidates;
    } else if (year.candidates.length) {
      identity.recruitment_year_candidates = year.candidates;
    }
  }

  const recYear = identity.recruitment_year && identity.recruitment_year.source === "pdf" ? Number(identity.recruitment_year.value) : null;
  for (const n of labelledCandidates) {
    const key = n.kind === "advertisement" ? "advertisement_no" : "notification_no";
    if (identity[key]) continue;
    const valueYear = (String(n.value).match(/(?:19|20)\d{2}/) || [])[0];
    const refYear = valueYear ? Number(valueYear) : n.trailingYear;
    if (recYear && refYear && refYear < recYear - 3) continue;
    identity[key] = field(n.value, n.page, n.evidence, n.confidence, "pdf");
  }
  if (!identity.advertisement_no || !identity.notification_no) {
    for (const n of extractLabelledNumbers(title)) {
      const key = n.kind === "advertisement" ? "advertisement_no" : "notification_no";
      if (!identity[key]) identity[key] = field(n.value, null, title, CONFIDENCE.LOW, "title");
    }
  }

  // URLs — only harvested document links or the supplied official source.
  const official = input.officialSourceUrl || url || null;
  const applyLink = links.find((l) => l && l.url && APPLY_HINT_RE.test(`${l.anchor || ""} ${l.context || ""} ${l.url}`));
  if (applyLink) {
    identity.apply_url = field(applyLink.url, applyLink.page_number, applyLink.anchor || applyLink.url, CONFIDENCE.MEDIUM, "pdf");
  }
  const officialLink = links.find((l) => l && l.url && official && sameOfficialSite(l.url, official));
  if (officialLink) {
    identity.official_url = field(officialLink.url, officialLink.page_number, officialLink.anchor || officialLink.url, CONFIDENCE.HIGH, "pdf");
  } else if (official && /^https?:\/\//i.test(official)) {
    identity.official_url = field(official, null, official, CONFIDENCE.MEDIUM, "source_url");
  }

  const tier = pages.map((p) => detectTier(p.text)).find(Boolean) || detectTier(title);
  return { identity, stage: { tier: tier || null } };
}

/** Flatten an evidence identity into the matcher's notice-shaped object. */
function identityToMatcherNotice(identity = {}, extra = {}) {
  const v = (k) => (identity[k] && identity[k].value != null ? identity[k].value : null);
  return {
    title: extra.title || v("recruitment_title") || "",
    url: extra.url || null,
    organization: v("organization"),
    exam_name: v("exam_name"),
    post_name: v("post_name"),
    advertisement_no: v("advertisement_no") || v("notification_no"),
    recruitment_year: v("recruitment_year"),
    official_url: v("official_url"),
    apply_url: v("apply_url")
  };
}

module.exports = {
  IDENTITY_FIELDS,
  CONFIDENCE,
  EXAM_REGISTRY,
  extractLabelledNumbers,
  normalizeAdvertisementNumber,
  advertisementCompareKey,
  resolveContextualYear,
  detectExam,
  canonicalizeExam,
  detectTier,
  extractPostName,
  extractVacancyCount,
  extractIdentity,
  identityToMatcherNotice,
  hostOf,
  sameOfficialSite
};
