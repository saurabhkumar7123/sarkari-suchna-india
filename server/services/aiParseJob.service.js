/**
 * POST /api/ai-parse — hybrid quality pipeline (Phase AI-1):
 * soft clean → Generator Intelligence (sections/tables/links/validate) →
 * optional OpenAI refine → validate → finalize publisher [Section:] text.
 *
 * Returns { result } for Generator compatibility; also structured + validation
 * for quality inspection (UI may ignore them).
 */
"use strict";

const logger = require("../utils/logger");
const { smartCleanJobText } = require("../utils/smartClean");
const {
  detectSections,
  formatBucketsForPrompt,
  bucketsToPublisherDocument
} = require("../utils/sectionDetector");
const { finalizeStructuredJobOutput } = require("../utils/jobSectionStructure");
const { tryPreserveStructuredInput, prepareInputForStructuring } = require("../utils/publisherSections");
const {
  runGeneratorIntelligencePipeline
} = require("../lib/generatorIntelligence/pipeline");
const { softCleanForStructuring } = require("../lib/generatorIntelligence/textNormalization");
const { isOpenAiConfigured, createChatCompletion } = require("./openAiChat.service");
const { findVacancyTables } = require("../lib/recruitment/documentIntelligence/vacancyTables");

const MIN_CHARS_REJECT = 20;
const MIN_CHARS_FORCE_OUTPUT = 50;
const OPENAI_MAX_INPUT = 120000;
const FALLBACK_SLICE = 500;

const SYSTEM_REFINE_PROMPT = `You are a structured job data extractor for Indian government recruitment pages.

INPUT: PRE-CLASSIFIED lines (DATES, QUALIFICATION, AGE, VACANCY, STATE, SELECTION, LINKS, FEE, OTHER_HINTS). Noise is already reduced.

GOAL: VALUE-ONLY extraction into PUBLISHER sections. Use ONLY values present in the input. If the source does not contain the information, do not guess: write "Not mentioned in the source document" (or omit the section). Never invent dates, fees, vacancy counts, ages or URLs.

FORMATTING (strict):
- Each [Section: …] on its own line; blank line between sections optional
- Short Information = 1–3 short paragraph lines (organization, post name, total posts)
- Important Dates = one date per line as "Label : value" (e.g. Online Apply Start Date : 04 September 2025)
- Application Fee = fee rows like "For General / OBC / EWS : ₹ 125/-"
- Important Links = Label=https://… one per line (prefer labels: Apply Online, Official Website, Notification PDF, Login, Registration, Correction, Admit Card, Result, Answer Key, Syllabus)
- Vacancy = if comma-grid (header + data rows), keep as CSV lines under [Section: Vacancy | table]
- Preserve How To Apply / Salary / Helpline / Important Instructions when present
- Unknown section titles from input should be kept, not discarded

SECTIONS (use these exact titles when applicable):

[Section: Short Information]

[Section: Eligibility]

[Section: Important Dates]

[Section: Application Fee]

[Section: Selection Process]

[Section: Vacancy]
(or [Section: Vacancy | table] when body is comma-separated grid)

[Section: How To Apply]

[Section: Salary]

[Section: Important Links]

[Section: Helpline]

[Section: Important Questions]
Only when input has Q:/A: lines — copy exact wording and language from input. Do not translate. Do not invent questions.

RULES:
- Fee lines (₹, Rs, General/OBC/EWS amounts) → Application Fee, NOT Vacancy
- URLs → Important Links only
- Dates with labels → Important Dates (preserve label text)
- Never output {{TEXT}} or placeholders. No JSON.`;

const JOB_LINE_HINT =
  /(vacancy|vacancies|भर्ती|नौकरी|recruit|recruitment|exam|परीक्षा|admit|admit\s*card|result|आयु|age|qualification|शिक्षा|fee|शुल्क|salary|वेतन|last\s*date|closing|opening|apply|आवेदन|notification|विज्ञापन|post|पद|posts|department|मंत्रालय|commission|आयोग|ssc|upsc|railway|bank|police|teacher|lecturer|सहायक|क्लर्क|officer|grade|कुल\s*पद|total\s*post)/i;

function cleanText(inputText) {
  if (!inputText || typeof inputText !== "string") return "";
  return softCleanForStructuring(inputText);
}

function cleanedImportantLines(text) {
  const n = cleanText(text);
  const lines = n
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 1);
  const seen = new Set();
  const out = [];
  for (const line of lines) {
    const key = line.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out.join("\n");
}

function fallbackExtractJobLike(text) {
  const n = cleanedImportantLines(text);
  const base = n || cleanText(text);
  const lines = base
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (!lines.length) return null;

  const scored = lines.map((line, idx) => {
    let score = 0;
    if (JOB_LINE_HINT.test(line)) score += 4;
    if (/\d/.test(line)) score += 1;
    if (/(http|www\.|@)/i.test(line)) score += 2;
    if (line.length >= 12 && line.length <= 500) score += 1;
    return { line, score, idx };
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const picked = [];
  for (const { line, score } of scored) {
    if (score > 0 && picked.length < 80) {
      picked.push(line);
    }
  }
  if (picked.length >= 3) return picked.join("\n");
  return lines.length ? lines.slice(0, Math.min(45, lines.length)).join("\n") : null;
}

/**
 * @param {string | null} s
 */
function isStrongAiOutput(s) {
  if (!s || typeof s !== "string") return false;
  const t = s.trim();
  if (t.length < 100) return false;
  if (!/\[Section:\s*(Short\s*Information|ShortInfo)\]/i.test(t)) return false;
  if (
    !/\[Section:\s*(Eligibility|Important\s*Dates|ImportantDates|Application\s*Fee|Vacancy|Important\s*Links)\]/i.test(
      t
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Prefer quality-pipeline document when AI output is weak or empties key sections.
 * @param {string} aiText
 * @param {string} qualityText
 */
function pickBestPublisherDoc(aiText, qualityText) {
  if (isStrongAiOutput(aiText)) return String(aiText).trim();
  if (qualityText && String(qualityText).trim().length >= 40) return String(qualityText).trim();
  if (aiText && String(aiText).trim()) return String(aiText).trim();
  return String(qualityText || "").trim();
}

/**
 * @param {string} classifiedOrFallback
 */
async function callOpenAiChat(classifiedOrFallback) {
  if (!isOpenAiConfigured()) {
    return null;
  }

  const injected = String(classifiedOrFallback || "")
    .replace(/\{\{TEXT\}\}/gi, "")
    .replace(/\$\{text\}/gi, "")
    .trim();
  const out = await createChatCompletion({
    temperature: 0,
    timeoutMs: 120000,
    messages: [
      { role: "system", content: SYSTEM_REFINE_PROMPT },
      {
        role: "user",
        content: `CLASSIFIED INPUT (refine into template):\n\n${injected.slice(0, OPENAI_MAX_INPUT)}`
      }
    ]
  });
  if (!out.ok) {
    if (out.error !== "openai_not_configured") {
      logger.warn("aiParseJob: OpenAI refine unavailable", { error: out.error, status: out.status });
    }
    return null;
  }
  return out.content;
}

/**
 * @param {string} rawText
 * @returns {Promise<{ result: string, structured?: object, validation?: object, meta?: object }>}
 */
async function processJobParse(rawText) {
  let inputText = typeof rawText === "string" ? rawText : "";
  inputText = inputText.replace(/\{\{TEXT\}\}/gi, "").replace(/\$\{text\}/gi, "").trim();
  const inputLen = inputText.length;

  logger.info("ai-parse extractedText length", { inputLen });

  const preparedInput = prepareInputForStructuring(inputText);
  const preserved = tryPreserveStructuredInput(inputText);
  if (preserved) {
    const result = finalizeStructuredJobOutput(preserved, inputText);
    logger.info("ai-parse preserved existing sections", { resultLen: result.length });
    return { result };
  }

  if (!inputText || inputLen < MIN_CHARS_REJECT) {
    return { result: "No usable data found" };
  }

  // Phase AI-1 quality pipeline — use raw notification text (not prepareInputForStructuring),
  // because expanding plain headings into [Section:] and normalizing drops preamble short-info lines.
  let quality = null;
  try {
    quality = runGeneratorIntelligencePipeline(inputText);
  } catch (e) {
    logger.warn("aiParseJob: generatorIntelligence pipeline failed", { message: e.message });
  }

  // Soft-clean RAW text only — never feed expanded [Section:] markers into finalize preserve.
  let cleanedText = softCleanForStructuring(inputText);
  if (cleanedText.length < 40) {
    cleanedText = smartCleanJobText(inputText);
  }
  if (cleanedText.length < 40) {
    cleanedText = cleanText(inputText);
  }

  // Legacy bucket path still benefits from implicit heading expansion for classification.
  const forBuckets = softCleanForStructuring(preparedInput || inputText);
  const buckets = detectSections(forBuckets.length >= 40 ? forBuckets : cleanedText);
  const classifiedBlock = formatBucketsForPrompt(buckets);
  const classifiedLen = classifiedBlock.length;

  logger.info("ai-parse payloadText (classified) length", {
    smartCleanLen: cleanedText.length,
    classifiedLen,
    qualitySections: quality?.meta?.sectionCount || 0,
    qualityConfidence: quality?.meta?.overallConfidence || 0,
    bucketCounts: {
      dates: buckets.dates.length,
      qualification: buckets.qualification.length,
      age: buckets.age.length,
      vacancy: buckets.vacancy.length,
      state: buckets.state.length,
      selection: buckets.selection.length,
      links: buckets.links.length,
      fee: buckets.fee.length,
      other: buckets.other.length
    }
  });

  const nonWs = classifiedBlock.replace(/\s+/g, "").length;
  const forAi =
    nonWs >= 24 ? classifiedBlock : cleanedText.slice(0, Math.min(OPENAI_MAX_INPUT, cleanedText.length));

  const legacyRuleDoc = bucketsToPublisherDocument(buckets);
  const qualityDoc = quality?.result || "";
  const ruleDoc =
    qualityDoc && qualityDoc.length >= Math.min(60, legacyRuleDoc.length || 60)
      ? qualityDoc
      : legacyRuleDoc || qualityDoc;

  let aiRaw = null;
  if (isOpenAiConfigured()) {
    try {
      aiRaw = await callOpenAiChat(forAi);
    } catch (e) {
      logger.warn("aiParseJob: OpenAI call failed", { message: e.message });
    }
  }

  logger.info("ai-parse AI response length", {
    length: aiRaw ? aiRaw.length : 0,
    openaiConfigured: isOpenAiConfigured()
  });

  let result = pickBestPublisherDoc(aiRaw, ruleDoc);

  if (!result) {
    const fb = fallbackExtractJobLike(cleanedText.length ? cleanedText : inputText);
    if (fb && String(fb).trim()) result = String(fb).trim();
  }

  if (!result) result = cleanedText.slice(0, FALLBACK_SLICE).trim();
  if (!result) result = inputText.slice(0, FALLBACK_SLICE).trim();

  if (inputLen > MIN_CHARS_FORCE_OUTPUT && !String(result).trim()) {
    result =
      cleanedText.slice(0, FALLBACK_SLICE).trim() ||
      inputText.slice(0, FALLBACK_SLICE).trim();
  }

  if (!result || result.trim().length === 0) {
    result =
      cleanedText?.slice(0, FALLBACK_SLICE) ||
      inputText?.slice(0, FALLBACK_SLICE) ||
      "No usable data found";
  }

  if (!String(result).trim()) {
    result = "No usable data found";
  }

  result = finalizeStructuredJobOutput(result, cleanedText.length ? cleanedText : inputText);

  logger.info("ai-parse FINAL RESULT LENGTH", {
    length: result?.length,
    qualityUsed: Boolean(qualityDoc),
    overallConfidence: quality?.meta?.overallConfidence
  });

  const out = { result };
  if (quality?.structured) out.structured = quality.structured;
  if (quality?.validation) out.validation = quality.validation;
  if (quality?.meta) out.meta = quality.meta;
  const reviewFlags = vacancyTableReviewFlags(inputText);
  if (reviewFlags.length) out.reviewFlags = reviewFlags;
  return out;
}

/**
 * Category-wise vacancy-table checks on the pasted / extracted text (shifted columns,
 * TOTAL ≠ row sums, conflicting rows). Advisory only: the text is not changed. The
 * manual text carries no page markers, so flags have no page number.
 */
function vacancyTableReviewFlags(text) {
  try {
    return findVacancyTables([{ page_number: 1, text }])
      .flatMap((t) => t.issues)
      .filter((x) => x.severity !== "info")
      .slice(0, 20)
      .map((x) => ({ severity: x.severity, code: x.code, message: x.message, evidence: x.evidence || null }));
  } catch (e) {
    logger.warn("aiParseJob: vacancy table check failed", { message: e.message });
    return [];
  }
}

module.exports = {
  processJobParse,
  isStrongAiOutput,
  pickBestPublisherDoc
};
