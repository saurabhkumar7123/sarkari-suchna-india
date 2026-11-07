"use strict";

/**
 * Structured AI calls (JSON Schema, temperature 0) for document intelligence.
 *
 * Call 1 → classification + identity; Call 2 → stage-specific facts;
 * Call 3 (optional) → summary written only from verified facts.
 *
 * Only the free / local provider (aiProvider.js) is ever used; paid AI is hard locked.
 * The chat function is injectable (tests). With no local provider every call returns
 * `{ ok:false, skipped:"local_ai_unavailable" }` and the deterministic pre-pass
 * remains the source of truth.
 */

const { DOCUMENT_TYPES, LIFECYCLE_EVENT_BY_TYPE } = require("./documentClassifier");
const {
  CALL1_SCHEMA,
  STAGE_SCHEMAS,
  STAGE_SCHEMA_BY_TYPE,
  STAGE_SCHEMA_FIELDS,
  IDENTITY_SCHEMA_FIELDS,
  SUMMARY_SCHEMA
} = require("./aiSchemas");
const { resolveAiProvider, providerModelLabel, UNAVAILABLE_SKIP, DEFAULT_MAX_INPUT_CHARS } = require("./aiProvider");
const { isPlausibleNoticeDate } = require("./dates");
const { LIFECYCLE_TEMPLATES, FIELD_GUIDE, TEMPLATE_VERSION } = require("./publicTemplates");

const PROMPT_VERSION = "di-prompt-2026.10.9-local-templates";
const ANALYSIS_VERSION = "document-intelligence-v1";

const NULL_RULE = "If the source does not contain the information, return null. Never guess, infer, compute or translate values.";

/** Extraction rules shared by every stage-facts prompt (call 2). */
const TEMPLATE_RULES = `Template rules:
1. Extract ONLY the fields listed under FIELDS. Anything else in the document is out of scope.
2. Ignore general instructions, boilerplate, repeated page headers/footers, disclaimers, tables of contents and content unrelated to the listed fields.
3. Return null when a value is not present or cannot be reliably interpreted. Return [] for a list with no rows.
4. Never invent dates, fees, vacancy counts, age limits, eligibility, salaries or URLs. Copy them exactly as written; do not total, convert, translate or reformat.
5. Never turn a date, page number, Tier/Phase/Paper number, exam year or file/reference number into advertisement_no or notification_no. Use them only when the value is explicitly labelled as that number.
6. Keep Hindi (Devanagari) text exactly as written, and keep the meaningful English/Hindi label of each list row.
7. Keep similar dates separate: application start, application last date, fee-payment last date, correction window, exam date, admit-card release date, answer-key date, objection dates, result date and notice/corrigendum publication date are different fields. Never put one into another.
8. An official website or homepage URL is not an application, admit-card, answer-key or result URL unless the source says that URL is for that purpose.
9. vacancy_count is only an explicitly labelled total. Category rows (UR/OBC/SC/ST/EWS/PwBD/ESM …) belong in category_vacancy and are never summed.
10. Do not write generic filler ("visit the official website", "will be updated soon", "as per rules") to fill a field — return null instead.
11. Do not write FAQs, summaries or advice.
12. Every non-null value needs "page", verbatim "evidence" and "confidence". Values whose evidence does not contain them are discarded by a verifier.
13. Matching this document to an existing recruitment and publishing are decided by humans elsewhere; do not speculate about them.`;

const TYPE_GUIDE = `Document types:
NEW_RECRUITMENT = advertisement/notification inviting applications (dates, fee, eligibility, vacancies).
APPLICATION_UPDATE = extension/re-opening/correction window of an existing application process.
CORRIGENDUM = corrigendum/errata/addendum/revised notification changing earlier published details.
ADMIT_CARD = admit card / hall ticket / call letter release.
EXAM_NOTICE = exam date / schedule / postponement notice.
CITY_INTIMATION = exam city intimation slip.
ANSWER_KEY = tentative/provisional/final answer key (final answer key is ANSWER_KEY with subtype "final").
ANSWER_KEY_OBJECTION = objection/challenge window against an answer key.
RESULT = (provisional/stage) result or qualified list.
SCORECARD = marks/score card release.  CUTOFF = cut-off marks.  MERIT_LIST = merit/select list.
FINAL_RESULT = final result / final selection list.
DOCUMENT_VERIFICATION = DV schedule.  JOINING = joining/appointment.
VACANCY_UPDATE = tentative / revised / increased vacancy position of an existing recruitment.
SYLLABUS = syllabus / scheme of examination / exam pattern.
IMPORTANT_NOTICE = an important notice about a recruitment that fits no other type.
OTHER_RECRUITMENT_UPDATE = any other notice about a recruitment.  IRRELEVANT = not about a recruitment (tenders, holidays, RTI…).
UNKNOWN = cannot be determined from the text.
A "Final Answer Key" is ANSWER_KEY (subtype "final"), never FINAL_RESULT. "Answer Keys" / "Tentative Answer Keys" are ANSWER_KEY.
A notice about an existing recruitment (admit card, answer key, result, corrigendum, extension) is never NEW_RECRUITMENT.
A document that is not about a recruitment is IRRELEVANT with is_recruitment_related=false.
A disclaimer, letterhead, page header or footer is never the document's title or purpose.
Keep Hindi (Devanagari) names and titles exactly as written.`;

const EVIDENCE_RULES = `Evidence rules:
- "page" is the number from the "=== PAGE n ===" marker where the evidence appears.
- "evidence" must be copied verbatim from that page (max 200 characters).
- Advertisement / notification numbers only when explicitly labelled (Advertisement No., Advt. No., Notification No., CEN No., विज्ञापन संख्या, अधिसूचना संख्या). Never use a date, a Tier number or a page number.
- recruitment_year is the year of the recruitment / exam / advertisement — not the year of a date.
- URLs only when they appear verbatim in the page text or LINK lines.
- Confidence: high = explicit and unambiguous; medium = explicit but partially ambiguous; low = weak.`;

function call1Messages({ title, sourceUrl, pdfUrl, prepass }) {
  const system = `You classify official Indian government recruitment documents and extract recruitment identity.
Use ONLY the supplied document text and links. ${NULL_RULE}
${TYPE_GUIDE}
${EVIDENCE_RULES}`;
  const user = [
    `SOURCE TITLE: ${title || "(none)"}`,
    `SOURCE URL: ${sourceUrl || "(none)"}`,
    `PDF URL: ${pdfUrl || "(none)"}`,
    `PAGES SENT: ${prepass.selection.call1Pages.join(", ")} of ${prepass.pages.length}`,
    "",
    prepass.selection.call1Text
  ].join("\n");
  return { system, user };
}

function templateForSchema(schemaKey) {
  return Object.values(LIFECYCLE_TEMPLATES).find((t) => t.schemaKey === schemaKey) || null;
}

/** One line per requested field: what it means (keeps similar fields apart). */
function fieldGuideLines(fieldList) {
  const names = [...fieldList.scalar, ...fieldList.lists];
  return names.map((n) => `- ${n}${fieldList.lists.includes(n) ? " (list of {label,value,page,evidence,confidence})" : ""}: ${FIELD_GUIDE[n] || "as written in the document"}`);
}

function call2Messages({ documentType, schemaKey, identity, prepass, title }) {
  const fieldList = STAGE_SCHEMA_FIELDS[schemaKey];
  const template = templateForSchema(schemaKey);
  const correctionNote = fieldList.corrections
    ? "\nList every explicitly corrected/changed item in `corrections` with the old and new value exactly as written (old_value null when the notice does not state it). Do not list unchanged items."
    : "";
  const system = `You extract facts for the "${template ? template.label : schemaKey}" template (${TEMPLATE_VERSION}) from an official ${documentType} document.
Use ONLY the supplied document text and links. ${NULL_RULE}
${TEMPLATE_RULES}${correctionNote}
${EVIDENCE_RULES}
FIELD GUIDE:
${fieldGuideLines(fieldList).join("\n")}`;
  const identityLines = IDENTITY_SCHEMA_FIELDS.map((k) => {
    const f = identity && identity[k];
    return f && f.value != null ? `${k}: ${f.value}` : null;
  }).filter(Boolean);
  const user = [
    `SOURCE TITLE: ${title || "(none)"}`,
    `KNOWN IDENTITY (already verified): ${identityLines.join(" | ") || "(none)"}`,
    `FIELDS: ${[...fieldList.scalar, ...fieldList.lists].join(", ")}`,
    `PAGES SENT: ${prepass.selection.call2Pages.join(", ")} of ${prepass.pages.length}`,
    "",
    prepass.selection.call2Text
  ].join("\n");
  return { system, user };
}

/**
 * Resolve the chat function for a call: an injected `chat` (tests) or the local provider.
 * Never resolves a paid provider.
 * @returns {{ chat: Function|null, provider: object|null, reason: string|null, maxInputChars: number, model: string }}
 */
function resolveChat(input = {}) {
  if (typeof input.chat === "function") {
    return { chat: input.chat, provider: null, reason: null, maxInputChars: input.maxInputChars || DEFAULT_MAX_INPUT_CHARS, model: input.model || "injected" };
  }
  const provider = input.provider || resolveAiProvider();
  if (!provider || provider.kind !== "local" || provider.paid) {
    const status = provider && typeof provider.status === "function" ? provider.status() : { reason: "no_local_provider_configured" };
    return { chat: null, provider, reason: status.reason || "no_local_provider_configured", maxInputChars: DEFAULT_MAX_INPUT_CHARS, model: "none" };
  }
  return {
    chat: (req) => provider.structuredJson(req),
    provider,
    reason: null,
    maxInputChars: provider.maxInputChars || DEFAULT_MAX_INPUT_CHARS,
    model: providerModelLabel(provider)
  };
}

function unavailable(resolved, extra = {}) {
  return { ok: false, skipped: UNAVAILABLE_SKIP, reason: resolved.reason, data: null, model: null, ...extra };
}

/** Keep the prompt inside the local model's input budget (page markers are preserved up to the cut). */
function fitBudget(user, maxChars) {
  if (!maxChars || user.length <= maxChars) return { user, truncated: false };
  return { user: `${user.slice(0, maxChars)}\n[TRUNCATED — remaining pages not sent]`, truncated: true };
}

function callResult(out, resolved, system, user, truncated, extra = {}) {
  return {
    ok: Boolean(out && out.ok && out.data),
    data: out && out.ok ? out.data : null,
    model: (out && out.model) || resolved.model,
    usage: (out && out.usage) || null,
    error: out && !out.ok ? out.error || "call_failed" : null,
    httpStatus: (out && out.httpStatus) || null,
    skipped: out && !out.ok && out.skipped ? out.skipped : undefined,
    promptChars: system.length + user.length,
    inputTruncated: truncated,
    ...extra
  };
}

/**
 * @param {{ title?: string, sourceUrl?: string, pdfUrl?: string, prepass: object, chat?: Function, provider?: object }} input
 */
async function runCall1(input) {
  const resolved = resolveChat(input);
  if (!resolved.chat) return unavailable(resolved);
  const { system, user: fullUser } = call1Messages(input);
  const { user, truncated } = fitBudget(fullUser, resolved.maxInputChars);
  const out = await resolved.chat({ name: "document_classification_identity", schema: CALL1_SCHEMA, system, user, model: input.model });
  return callResult(out, resolved, system, user, truncated);
}

/**
 * @param {{ documentType: string, identity: object, prepass: object, title?: string, chat?: Function, provider?: object }} input
 */
async function runCall2(input) {
  const schemaKey = STAGE_SCHEMA_BY_TYPE[input.documentType];
  if (!schemaKey) return { ok: false, skipped: "no_stage_schema", schemaKey: null, data: null, model: null };
  const resolved = resolveChat(input);
  if (!resolved.chat) return unavailable(resolved, { schemaKey });
  const { system, user: fullUser } = call2Messages({ ...input, schemaKey });
  const { user, truncated } = fitBudget(fullUser, resolved.maxInputChars);
  const out = await resolved.chat({ name: `stage_facts_${schemaKey.toLowerCase()}`, schema: STAGE_SCHEMAS[schemaKey], system, user, model: input.model });
  return callResult(out, resolved, system, user, truncated, { schemaKey });
}

/* ------------------------------------------------------------------ */
/* Call 3 — summary from verified facts only                           */
/* ------------------------------------------------------------------ */

function factLines(verifiedFacts) {
  const lines = [];
  for (const [key, f] of Object.entries(verifiedFacts || {})) {
    if (Array.isArray(f)) {
      for (const item of f) {
        if (!item) continue;
        if (key === "corrections") lines.push(`${key}: ${item.label || item.field}: ${item.old_value || "?"} -> ${item.new_value || "?"}`);
        else if (item.value != null) lines.push(`${key}: ${item.label ? `${item.label}: ` : ""}${item.value}`);
      }
    } else if (f && f.value != null) {
      lines.push(`${key}: ${f.value}`);
    }
  }
  return lines;
}

const SUMMARY_NUMBER_RE = /\d[\d,./-]*\d|\d/g;
const SUMMARY_URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;

/**
 * A summary may only restate verified facts: every number / date / URL it contains
 * must already appear in the verified fact values. Returns the list of violations.
 */
function summaryViolations(summary, allowedText) {
  const allowedDigits = String(allowedText || "");
  const compact = allowedDigits.replace(/[\s,]/g, "");
  const violations = [];
  for (const url of String(summary || "").match(SUMMARY_URL_RE) || []) {
    const clean = url.replace(/[.,;:)\]]+$/, "");
    if (!allowedDigits.includes(clean)) violations.push({ kind: "url", value: clean });
  }
  const withoutUrls = String(summary || "").replace(SUMMARY_URL_RE, " ");
  for (const n of withoutUrls.match(SUMMARY_NUMBER_RE) || []) {
    if (!compact.includes(n.replace(/[\s,]/g, ""))) violations.push({ kind: "number", value: n });
  }
  return violations;
}

/**
 * @param {{ documentType: string, identity: object, verifiedFacts: object, chat?: Function, provider?: object }} input
 */
async function runSummaryCall(input) {
  const lines = factLines(input.verifiedFacts);
  const identityLines = IDENTITY_SCHEMA_FIELDS.map((k) => {
    const f = input.identity && input.identity[k];
    return f && f.value != null ? `${k}: ${f.value}` : null;
  }).filter(Boolean);
  if (!lines.length && !identityLines.length) return { ok: false, skipped: "no_verified_facts", data: null, model: null };
  const resolved = resolveChat(input);
  if (!resolved.chat) return unavailable(resolved);
  const system = `Write a short neutral introduction (2–3 sentences, English) for a ${input.documentType} update on an Indian government jobs website.
Use ONLY the verified facts provided. Do not add any date, fee, vacancy count, age, eligibility, URL or selection detail that is not listed.
If the facts are insufficient, return null.`;
  const user = ["VERIFIED IDENTITY:", ...identityLines, "", "VERIFIED FACTS:", ...lines].join("\n");
  const out = await resolved.chat({ name: "verified_summary", schema: SUMMARY_SCHEMA, system, user, model: input.model });
  const result = callResult(out, resolved, system, user, false);
  if (!result.ok || !result.data || !result.data.summary) return { ...result, summary: null };
  const violations = summaryViolations(result.data.summary, user);
  if (violations.length) {
    return { ...result, ok: false, summary: null, error: "summary_introduced_unverified_values", violations };
  }
  return { ...result, summary: String(result.data.summary).trim() };
}

/**
 * Operation facade over the free/local provider. classifyDocument and extractIdentity
 * share one AI call (call 1) per document.
 * @param {{ provider?: object, chat?: Function }} [options]
 */
function createDocumentAi(options = {}) {
  const base = { provider: options.provider, chat: options.chat };
  const call1Cache = new WeakMap();
  const call1For = (input) => {
    const key = input.prepass || input;
    if (!call1Cache.has(key)) call1Cache.set(key, runCall1({ ...base, ...input }));
    return call1Cache.get(key);
  };
  return Object.freeze({
    status() {
      const resolved = resolveChat(base);
      return { available: Boolean(resolved.chat), reason: resolved.reason, model: resolved.model, paid: false };
    },
    async classifyDocument(input) {
      const out = await call1For(input);
      return { ...out, data: out.data ? { document_type: out.data.document_type, document_subtype: out.data.document_subtype, is_recruitment_related: out.data.is_recruitment_related, classification_confidence: out.data.classification_confidence, classification_evidence: out.data.classification_evidence } : null };
    },
    async extractIdentity(input) {
      const out = await call1For(input);
      return { ...out, data: out.data ? out.data.identity || null : null };
    },
    extractStageFacts: (input) => runCall2({ ...base, ...input }),
    generateSummary: (input) => runSummaryCall({ ...base, ...input })
  });
}

const CONF_RANK = { high: 3, medium: 2, low: 1 };

/**
 * Combine deterministic and AI classification. Disagreement lowers confidence
 * and is surfaced as a warning; it never raises confidence.
 */
function reconcileClassification(deterministic, aiData) {
  const warnings = [...(deterministic.warnings || [])];
  if (!aiData || !aiData.document_type) {
    return { ...deterministic, source: "deterministic", warnings };
  }
  const aiType = aiData.document_type;
  const aiConf = aiData.classification_confidence || "low";
  if (aiType === deterministic.documentType) {
    const confidence =
      deterministic.pdfDriven || CONF_RANK[deterministic.confidence] >= CONF_RANK.medium
        ? CONF_RANK[aiConf] >= CONF_RANK[deterministic.confidence]
          ? aiConf
          : deterministic.confidence
        : "medium";
    return {
      ...deterministic,
      subtype: deterministic.subtype || aiData.document_subtype || null,
      confidence,
      isRecruitmentRelated: aiType !== DOCUMENT_TYPES.IRRELEVANT && aiData.is_recruitment_related !== false,
      source: "ai+deterministic",
      warnings
    };
  }
  warnings.push(`classification_disagreement: deterministic=${deterministic.documentType} ai=${aiType}`);
  const preferAi = aiConf === "high" && CONF_RANK[deterministic.confidence] <= CONF_RANK.medium;
  const documentType = preferAi ? aiType : deterministic.documentType;
  let eventType = LIFECYCLE_EVENT_BY_TYPE[documentType] || "unknown";
  if (documentType === deterministic.documentType) eventType = deterministic.eventType;
  return {
    ...deterministic,
    documentType,
    eventType,
    subtype: preferAi ? aiData.document_subtype || null : deterministic.subtype,
    confidence: "low",
    isRecruitmentRelated: documentType !== DOCUMENT_TYPES.IRRELEVANT,
    source: preferAi ? "ai" : "deterministic",
    warnings
  };
}

/**
 * Merge deterministic identity (labelled, PDF-sourced) with grounded AI identity.
 * Deterministic labelled numbers win; AI fills gaps only with verified fields.
 * @param {object} deterministic identity map
 * @param {object} groundedAi map of verified AI fields (already grounded)
 */
function reconcileIdentity(deterministic, groundedAi) {
  const merged = {};
  const conflicts = [];
  for (const key of IDENTITY_SCHEMA_FIELDS) {
    const det = deterministic ? deterministic[key] : null;
    const ai = groundedAi ? groundedAi[key] : null;
    const detFromPdf = det && det.source === "pdf";
    if (detFromPdf) {
      merged[key] = det;
      if (ai && ai.value != null && String(ai.value).toLowerCase() !== String(det.value).toLowerCase()) {
        if (!(key === "organization")) conflicts.push({ field: key, deterministic: det.value, ai: ai.value });
      }
    } else if (ai && ai.value != null) {
      merged[key] = { ...ai, source: "pdf_ai" };
    } else {
      merged[key] = det || null;
    }
  }
  return { identity: merged, conflicts };
}

/** Labelled-date patterns that identify a stage scalar date field. */
const SCALAR_DATE_LABELS = Object.freeze({
  application_start_date: /(?:start|commencement|opening|begin)\w*\b.*\b(?:appl|online|registration)|\bappl\w*\b.*\b(?:start|begin|commence|open)|आवेदन.*(?:प्रारंभ|प्रारम्भ|आरंभ|शुरू)/iu,
  application_last_date: /\b(?:last|closing)\s+date|\bappl\w*\b.*\b(?:last|closing|end)\b|आवेदन.*(?:अंतिम|अन्तिम)|अंतिम\s+(?:तिथि|तारीख|दिनांक)/iu,
  fee_payment_last_date: /\b(?:last|closing)\s+date\b.*\b(?:fee|payment)\b|\b(?:fee|payment)\b.*\b(?:last|closing)\s+date|शुल्क.*(?:अंतिम|अन्तिम)/iu,
  notification_date: /\bdate\s+of\s+(?:publication|notification|advertisement)\b|\bnotification\s+date\b|प्रकाशन\s+(?:की\s+)?(?:तिथि|तारीख|दिनांक)/iu,
  age_as_on_date: /\bage\b.*\bas\s+on\b|आयु.*(?:की\s+गणना|के\s+अनुसार)/iu,
  exam_date: /\bexam(?:ination)?\s+dates?\b(?!\s*d)|\bdate\s+of\s+(?:the\s+)?exam(?:ination)?|परीक्षा\s+(?:की\s+)?(?:तिथि|तारीख|दिनांक)/iu,
  objection_start_date: /\b(?:objection|representation|challenge)s?\b.*\b(?:from|start|begin|commence)\w*\b/iu,
  objection_last_date: /\b(?:objection|representation|challenge)s?\b.*\b(?:till|last|upto|up\s+to|end|closing)\b/iu
});

/** Range-valued labelled dates ("14.10.2026 to 16.10.2026"). */
const RANGE_DATE_LABELS = Object.freeze({
  correction_window: /\bcorrection\b|\bedit\w*\b.*\bapplication|सुधार|संशोधन\s+विंडो/iu
});

/** A label for one date type must not also name a neighbouring date type. */
const SCALAR_DATE_EXCLUDE = Object.freeze({
  application_last_date:
    /\bfee\b|\bpayment\b|\bcorrection\b|शुल्क|सुधार|objection|आपत्ति|representation|challeng|admit\s*card|admission\s+certificate|hall\s*ticket|call\s*letter|answer\s*keys?|\bresult|प्रवेश\s*पत्र|उत्तर\s*कुंजी|परिणाम/iu,
  application_start_date: /\bcorrection\b|सुधार|objection|आपत्ति/iu
});

/** Fill a scalar date only when exactly one distinct labelled date matches it. */
function labelledScalarDates(schemaKey, allDates) {
  const def = STAGE_SCHEMA_FIELDS[schemaKey];
  const out = {};
  if (!def) return out;
  // Scribe deadlines and reference dates are never an application / exam date; nor is a table
  // date whose column or row label could not be established.
  const dates = allDates.filter((d) => !d.kind && !d.reference && !d.tableAmbiguous && !d.splitAmbiguous);
  for (const [field, re] of Object.entries(RANGE_DATE_LABELS)) {
    if (!def.scalar.includes(field)) continue;
    const hits = dates.filter((d) => d.valid && d.range && d.label && re.test(d.label));
    if (new Set(hits.map((d) => `${d.iso}|${d.isoEnd}`)).size !== 1) continue;
    out[field] = { value: hits[0].raw, page: hits[0].page, evidence: hits[0].evidence, confidence: "medium" };
  }
  for (const [field, re] of Object.entries(SCALAR_DATE_LABELS)) {
    if (!def.scalar.includes(field)) continue;
    const exclude = SCALAR_DATE_EXCLUDE[field];
    const hits = dates.filter((d) => d.valid && !d.range && d.label && re.test(d.label) && !(exclude && exclude.test(d.label)));
    const distinct = new Set(hits.map((d) => d.iso));
    if (distinct.size !== 1) continue;
    const d = hits[0];
    out[field] = { value: d.raw, page: d.page, evidence: d.evidence, confidence: "medium" };
  }
  return out;
}

/**
 * Deterministic stage facts from the pre-pass (used when AI is unavailable,
 * and as a cross-check). Every value is a verbatim source span.
 */
/** Signal field → stage-schema field, per schema. */
const SIGNAL_TO_STAGE = Object.freeze({
  NEW_RECRUITMENT: {
    advertisement_no: "advertisement_no",
    notification_no: "notification_no",
    application_start_date: "application_start_date",
    application_last_date: "application_last_date",
    application_fee: "application_fee",
    age_minimum: "age_minimum",
    age_maximum: "age_maximum",
    age_relaxation: "age_relaxation",
    educational_qualification: "educational_qualification",
    selection_process: "selection_process",
    salary: "salary",
    apply_url: "apply_online_url",
    notification_url: "notification_url"
  },
  ADMIT_CARD: { exam_date: "exam_date", admit_card_date: "release_date", admit_card_url: "admit_card_url" },
  ANSWER_KEY: { answer_key_date: "release_date", answer_key_url: "answer_key_url" },
  RESULT: { result_date: "result_date", result_url: "result_url" },
  FINAL_RESULT: { final_result_date: "final_result_date", result_url: "final_result_url" },
  VACANCY_UPDATE: { vacancy_total: "vacancy_count" }
});

/** Labels of reference dates ("OM No. … dated", "letter no. … दिनांक") and page chrome — not schedule dates. */
const REFERENCE_DATE_LABEL_RE = /(?:\bdated|\bdt\.?)\s*[:：]?\s*$|(?:संख्या|पत्र|विज्ञप्ति|अधिसूचना|आदेश|शासनादेश)[^\n]*दिनांक(?:ित)?\s*[:：]?\s*$|दिनांकित\s*[:：]?\s*$/iu;
const NOISE_DATE_LABEL_RE = /\bO\.?M\.?\s*No|all rights reserved|last updated|visitors?|copyright|©|printed on/iu;

/** "23.04.2026 and" — a label made only of dates and joining words names nothing. */
const CONNECTIVE_WORDS_RE = /\b(?:and|or|to|till|by|from|on|upto|up|before|after|respectively)\b/giu;

function labelHasWords(label) {
  return String(label).replace(/[\d./-]+/g, " ").replace(CONNECTIVE_WORDS_RE, " ").replace(/[^\p{L}\p{M}]+/gu, "").length >= 3;
}

function isScheduleDate(d) {
  if (!d.label || d.reference || d.tableAmbiguous || d.splitAmbiguous) return false;
  if (REFERENCE_DATE_LABEL_RE.test(d.label) || NOISE_DATE_LABEL_RE.test(d.label) || !labelHasWords(d.label)) return false;
  return d.label.length <= 120;
}

/** A clean display label for a harvested link (anchors only; text fragments are not labels). */
function linkLabel(l) {
  const a = String(l.anchor || "").replace(/\s+/g, " ").trim();
  if (a && a.length <= 48 && /\p{L}{3}/u.test(a) && !/[()[\]|]/.test(a) && !/https?:|www\./i.test(a)) return a;
  return null;
}

/** Real top-level domains only — a host cut by a line wrap ("www.ssc", "kar.nic") is not a link. */
const TLD_RE = /\.(?:[a-z]{2}|com|org|net|gov|edu|info|int|mil|biz)$/i;

function usableLink(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && TLD_RE.test(u.hostname) && !/[()]/.test(url);
  } catch {
    return false;
  }
}

function linkKey(url) {
  return String(url).toLowerCase().replace(/^https?:\/\/(?:www\.)?/, "").replace(/\/+$/, "");
}

function envelope(f) {
  if (!f) return null;
  const env = { value: f.value, page: f.page, evidence: f.evidence, confidence: f.confidence };
  if (f.continuation) env.continuation = f.continuation;
  if (f.warning) env.warning = f.warning;
  if (f.consistency) env.consistency = f.consistency;
  return env;
}

/**
 * Table rows become facts only when exactly one vacancy table validated cleanly
 * (several tables could be per-post or per-cycle; a reviewer picks, not the parser).
 */
function singleValidatedTable(tables) {
  const ok = (tables || []).filter((t) => t && t.ok && (t.posts.length || t.categories.length));
  return ok.length === 1 ? ok[0] : null;
}

/**
 * Deterministic stage facts from the pre-pass (used when AI is unavailable,
 * and merged field-by-field with AI facts). Every value is a verbatim source span;
 * ambiguous labelled values (several different dates under one label) are skipped.
 */
function deterministicStageFacts(documentType, prepass, referenceYear = new Date().getUTCFullYear()) {
  const schemaKey = STAGE_SCHEMA_BY_TYPE[documentType];
  if (!schemaKey) return { schemaKey: null, facts: {} };
  const signals = prepass.signals || {};
  const facts = { ...labelledScalarDates(schemaKey, prepass.dates || []) };
  for (const [from, to] of Object.entries(SIGNAL_TO_STAGE[schemaKey] || {})) {
    const s = signals[from];
    if (!s || s.ambiguous || s.value == null) continue;
    facts[to] = envelope(s);
  }
  // Dates far from the notice period (rule references, birth-date cut-offs) are not schedule dates.
  const seenDates = new Set();
  facts.important_dates = (prepass.dates || [])
    .filter((d) => d.valid && isScheduleDate(d) && isPlausibleNoticeDate(d.iso, referenceYear))
    .filter((d) => {
      const k = `${d.iso}|${d.isoEnd || ""}`;
      if (seenDates.has(k)) return false;
      seenDates.add(k);
      return true;
    })
    .slice(0, 25)
    .map((d) => ({ label: d.label, value: d.raw, page: d.page, evidence: d.evidence, confidence: "medium" }));
  const seenLinks = new Set();
  facts.other_links = (prepass.links || [])
    .filter((l) => usableLink(l.url))
    .filter((l) => {
      const k = linkKey(l.url);
      if (seenLinks.has(k)) return false;
      seenLinks.add(k);
      return true;
    })
    .slice(0, 12)
    .map((l) => ({ label: linkLabel(l), value: l.url, page: l.page_number, evidence: l.context || l.anchor || l.url, confidence: "medium" }));
  if (schemaKey === "NEW_RECRUITMENT") {
    const total = signals.vacancy_total;
    const phrase = (prepass.vacancies || []).find((v) => v.confidence === "high") || (prepass.vacancies || [])[0];
    if (total && total.confidence === "high") facts.vacancy_count = envelope(total);
    else if (phrase) facts.vacancy_count = { value: String(phrase.value), page: phrase.page, evidence: phrase.evidence, confidence: phrase.confidence };
    else if (total) facts.vacancy_count = envelope(total);
    // One fee for everyone → application_fee; category-specific amounts, Nil / exempted rows → category_fee rows.
    facts.category_fee = signals.application_fee ? [] : (signals.category_fee || []).map((f) => ({ label: f.label || null, ...envelope(f) }));
    const table = singleValidatedTable(signals.vacancy_tables);
    if (table) {
      facts.posts = table.posts.map((r) => ({ label: r.label, ...envelope(r) }));
      facts.category_vacancy = table.categories.map((r) => ({ label: r.label, ...envelope(r) }));
    }
  }
  if (schemaKey === "VACANCY_UPDATE") {
    const table = singleValidatedTable(signals.vacancy_tables);
    if (table) {
      facts.post_vacancy = table.posts.map((r) => ({ label: r.label, ...envelope(r) }));
      facts.category_vacancy = table.categories.map((r) => ({ label: r.label, ...envelope(r) }));
    }
    const asOn = (prepass.dates || []).find((d) => d.valid && /as\s+on/i.test(d.label || "") && /vacanc|रिक्ति/iu.test(d.evidence || ""));
    if (asOn) facts.vacancy_as_on_date = { value: asOn.raw, page: asOn.page, evidence: asOn.evidence, confidence: "medium" };
  }
  if (schemaKey === "CORRIGENDUM" || schemaKey === "APPLICATION_UPDATE") {
    facts.corrections = (signals.changes || [])
      .filter((c) => c.new_value != null)
      .map((c) => ({ field: c.field || "other", label: c.label, old_value: c.old_value, new_value: c.new_value, page: c.page, evidence: c.evidence, confidence: c.confidence }));
  }
  return { schemaKey, facts };
}

module.exports = {
  PROMPT_VERSION,
  ANALYSIS_VERSION,
  NULL_RULE,
  call1Messages,
  call2Messages,
  runCall1,
  runCall2,
  runSummaryCall,
  summaryViolations,
  resolveChat,
  createDocumentAi,
  reconcileClassification,
  reconcileIdentity,
  deterministicStageFacts,
  SIGNAL_TO_STAGE
};
