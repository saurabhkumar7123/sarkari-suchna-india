"use strict";

/**
 * Document-intelligence orchestration for one downloaded official document.
 *
 *   per-page extraction → deterministic pre-pass → AI call 1 (classification + identity)
 *   → grounding of identity → PDF-identity candidate lookup + deterministic matching
 *   → persistence decision (strict, evidence-based) → AI call 2 (stage facts)
 *   → grounding of facts → diff vs stored facts (HIGH match only) → verified draft render
 *   → validation summary
 *
 * Pure with respect to persistence: lookups / stored-fact loading / AI chat are injected.
 */

const logger = require("../../../utils/logger");
const { assessExtractionConfidence } = require("../preparationPipeline/extractionQualityGate");
const { evaluateLifecycleMatch } = require("../lifecycleMatching");
const { resolvePersistenceDecision, MATCH_LEVELS, PERSISTENCE_DECISIONS } = require("../lifecycleSafety");
const { DOCUMENT_TYPES } = require("./documentClassifier");
const { runDeterministicPrepass } = require("./prepass");
const {
  PROMPT_VERSION,
  ANALYSIS_VERSION,
  runCall1,
  runCall2,
  runSummaryCall,
  resolveChat,
  reconcileClassification,
  reconcileIdentity,
  deterministicStageFacts,
  SIGNAL_TO_STAGE
} = require("./structuredAi");
const { groundFacts, groundIdentity, crossCheckWithPrepass, mergeGroundedFacts } = require("./grounding");
const { diffVerifiedFacts } = require("./factDiff");
const { renderVerifiedDraft } = require("./draftRenderer");
const { detectNoticeStatus } = require("./noticeStatus");
const { CRITICAL_FIELDS, STAGE_SCHEMA_BY_TYPE, filterToStageSchema } = require("./aiSchemas");
const { templateForDocumentType, TEMPLATE_VERSION } = require("./publicTemplates");
const { canonicalizeOrganization } = require("./organizationRegistry");
const { getDefaultAnalysisCache } = require("./analysisCache");
const { callDecision } = require("./durableAnalysisCache");
const { buildReviewEvidence } = require("./reviewEvidence");
const { evaluateIdentityRules, DEFAULT_IDENTITY_RULES } = require("../automationRules/identityRules");
const { evaluateStageRules, compareWithClassifier, DEFAULT_STAGE_RULES } = require("../automationRules/stageRules");
const ruleStore = require("../automationRules/ruleStore");

const { RECRUITMENT_LIFECYCLE_STATES, getTypicalRecruitmentLifecycleState } = require("../recruitmentDomainModel");

const DOCUMENT_SOURCES = new Set(["pdf", "pdf_ai"]);

/**
 * A document whose stage is well behind the matched recruitment's current state
 * (a re-detected old notification for a recruitment already at results) is flagged
 * for the reviewer. The authoritative stage never regresses (sequence-ordered events),
 * so this is a warning, not a block: late corrigenda are legitimate.
 */
function stageOrderCheck(eventType, candidate) {
  const current = candidate && candidate.lifecycle_state ? String(candidate.lifecycle_state) : null;
  const docState = eventType ? getTypicalRecruitmentLifecycleState(eventType) : null;
  const ci = current ? RECRUITMENT_LIFECYCLE_STATES.indexOf(current) : -1;
  const di = docState ? RECRUITMENT_LIFECYCLE_STATES.indexOf(docState) : -1;
  if (ci < 0 || di < 0 || ci - di < 2) return null;
  return { documentState: docState, recruitmentState: current, recruitmentId: candidate.id };
}

const REQUIRED_BY_TYPE = Object.freeze({
  [DOCUMENT_TYPES.NEW_RECRUITMENT]: [["application_last_date"], ["vacancy_count", "posts", "category_vacancy"], ["application_fee", "category_fee"], ["age_minimum", "age_maximum"]],
  [DOCUMENT_TYPES.ADMIT_CARD]: [["exam_date", "admit_card_url", "release_date"]],
  [DOCUMENT_TYPES.ANSWER_KEY]: [["answer_key_url", "release_date", "objection_last_date"]],
  [DOCUMENT_TYPES.RESULT]: [["result_url", "result_date"]],
  [DOCUMENT_TYPES.FINAL_RESULT]: [["final_result_url", "final_result_date"]],
  [DOCUMENT_TYPES.CORRIGENDUM]: [["corrections"]]
});

/** Normalize extractor output (or a legacy text-only payload) into a page model. */
function toDocumentModel(extraction = {}) {
  const pages = Array.isArray(extraction.pages) && extraction.pages.length
    ? extraction.pages.map((p) => ({
        page_number: Number(p.page_number),
        text: String(p.text || ""),
        headings: Array.isArray(p.headings) ? p.headings : [],
        tables: Array.isArray(p.tables) ? p.tables : [],
        links: Array.isArray(p.links) ? p.links : [],
        quality: p.quality || null
      }))
    : String(extraction.text || "").trim()
      ? [{ page_number: 1, text: String(extraction.text), headings: [], tables: [], links: [], quality: null }]
      : [];
  const links = Array.isArray(extraction.links)
    ? extraction.links
    : pages.flatMap((p) => p.links.map((l) => ({ ...l, page_number: l.page_number || p.page_number })));
  return {
    pages,
    links,
    pagesSynthetic: !(Array.isArray(extraction.pages) && extraction.pages.length),
    documentKind: extraction.documentKind || null,
    quality: extraction.extractionQuality || null,
    pageCount: extraction.pageCount || pages.length || null,
    ocrUsed: Boolean(extraction.ocrUsed)
  };
}

function assessReliability(document) {
  const text = document.pages.map((p) => p.text).join("\n");
  const quality =
    document.quality ||
    assessExtractionConfidence({ text, pageCount: document.pageCount, ocrUsed: document.ocrUsed });
  const status = String(quality.status || "").toUpperCase();
  const legacyFont = Boolean(quality.legacyHindiFont || (quality.codes || []).includes("LEGACY_HINDI_FONT"));
  const reliable = status !== "BLOCKED" && !quality.lowConfidence && !legacyFont && text.trim().length > 0;
  const reasons = [];
  if (status === "BLOCKED") reasons.push(`extraction_blocked:${quality.code || "unknown"}`);
  if (quality.lowConfidence) reasons.push(`extraction_low_confidence:${quality.code || "unknown"}`);
  if (legacyFont) reasons.push("legacy_hindi_font_encoding");
  if (!text.trim()) reasons.push("no_text");
  return { reliable, status: status || null, code: quality.code || null, reasons, quality };
}

function documentSourced(field) {
  return Boolean(field && field.value != null && DOCUMENT_SOURCES.has(field.source) && field.confidence !== "low");
}

/** Matcher notice built ONLY from document-sourced identity (no listing title). */
function documentIdentityNotice(identity) {
  const pick = (k) => (documentSourced(identity[k]) ? identity[k].value : null);
  const notice = {
    organization: pick("organization"),
    department: pick("organization"),
    exam_name: pick("exam_name"),
    post_name: pick("post_name"),
    advertisement_no: pick("advertisement_no") || pick("notification_no"),
    recruitment_year: pick("recruitment_year"),
    cycle_year: pick("recruitment_year"),
    official_url: pick("official_url"),
    apply_url: pick("apply_url")
  };
  return notice;
}

function flatIdentity(identity) {
  const v = (k) => (identity[k] && identity[k].value != null ? identity[k].value : null);
  return {
    organization: v("organization"),
    examName: v("exam_name"),
    postName: v("post_name"),
    advertisementNo: v("advertisement_no"),
    notificationNo: v("notification_no"),
    recruitmentYear: v("recruitment_year") != null ? Number(v("recruitment_year")) : null,
    cycleYear: v("recruitment_year") != null ? Number(v("recruitment_year")) : null,
    vacancyCount: v("vacancy_count"),
    officialUrl: v("official_url"),
    applyUrl: v("apply_url")
  };
}

function dedupeCandidates(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    if (!row || row.id == null) continue;
    const id = Number(row.id);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

function hasAny(facts, names) {
  return names.some((n) => {
    const f = facts[n];
    if (Array.isArray(f)) return f.length > 0;
    return f && f.value != null;
  });
}

function hasStageDisagreement(classification) {
  return (classification.warnings || []).some((w) => String(w).startsWith("classification_disagreement"));
}

/**
 * Labelled values the source states more than once with different values (post-wise ages,
 * per-region dates). They are withheld from the draft, so they must reach the reviewer
 * as ambiguous — not as "not mentioned".
 */
function ambiguousSignals(signals, documentType) {
  const map = SIGNAL_TO_STAGE[STAGE_SCHEMA_BY_TYPE[documentType]] || {};
  const out = [];
  for (const [from, to] of Object.entries(map)) {
    const s = signals && signals[from];
    if (!s || Array.isArray(s) || !s.ambiguous) continue;
    out.push({ field: to, alternatives: s.alternatives || [], page: s.page, evidence: s.evidence });
  }
  return out;
}

function tableValidation(signals, verified) {
  const problems = [];
  const warnings = [];
  for (const t of (signals && signals.vacancy_tables) || []) {
    for (const x of t.issues || []) {
      const entry = { code: x.severity === "problem" ? "VACANCY_TABLE_CHECK_FAILED" : "VACANCY_TABLE_WARNING", check: x.code, page: x.page, message: `Vacancy table (p${t.page}): ${x.message}` };
      if (x.severity === "problem") problems.push(entry);
      else if (x.severity === "warning") warnings.push(entry);
    }
    const vac = verified && verified.vacancy_count;
    const stated = vac && vac.value != null ? Number(String(vac.value).replace(/[^\d]/g, "")) : null;
    if (t.ok && t.grandTotal != null && Number.isFinite(stated) && stated !== t.grandTotal) {
      problems.push({
        code: "VACANCY_TOTAL_MISMATCH",
        page: vac.page,
        message: `Total posts ${vac.value} (p${vac.page}) differs from the vacancy table grand total ${t.grandTotal} (p${t.page})`
      });
    }
  }
  return { problems, warnings };
}

/** Table facts that OCR can silently corrupt (a dropped row, "2.7.1992" read as "27.1992"). */
const OCR_TABLE_FIELDS = Object.freeze(["age_relaxation", "category_vacancy", "posts"]);

function ocrPageNumbers(document) {
  return document.pages.filter((p) => p.quality && p.quality.ocrUsed).map((p) => p.page_number);
}

/** Withholds (whole field) any table fact with a row or continuation on an OCR page. */
function withholdOcrTableFacts(verified, ocrPages) {
  const withheld = [];
  if (!ocrPages.length) return withheld;
  const onOcr = (f) => Boolean(f && (ocrPages.includes(Number(f.page)) || (f.continuation && ocrPages.includes(Number(f.continuation.page)))));
  for (const name of OCR_TABLE_FIELDS) {
    const v = verified[name];
    const rows = Array.isArray(v) ? v : v && v.value != null ? [v] : [];
    const hit = rows.filter(onOcr);
    if (!hit.length) continue;
    verified[name] = Array.isArray(v) ? [] : null;
    withheld.push({ field: name, pages: [...new Set(hit.map((f) => Number(f.page)))] });
  }
  return withheld;
}

function buildValidation({ reliability, classification, persistence, grounding, missing, identityConflicts, diff, call1, call2, droppedFields, signals, stageOrder, draftNotes, documentExams, ocr, tableReview, existingFactsError, identityRulesReview, stageRulesReview }) {
  const problems = [];
  const warnings = [];
  if (identityRulesReview) {
    problems.push({ code: "IDENTITY_RULES_REVIEW", message: `Identity rules sent this match to review: ${identityRulesReview}` });
  }
  if (stageRulesReview) {
    problems.push({ code: "STAGE_RULES_REVIEW", message: `Stage rules sent this document to review: ${stageRulesReview}` });
  }
  if (existingFactsError) {
    problems.push({
      code: "EXISTING_FACTS_UNAVAILABLE",
      message: "The stored facts of the matched recruitment could not be read, so old and new values were not compared. Compare them by hand before publishing"
    });
  }
  const total = signals && signals.vacancy_total;
  if (total && total.warning === "total_row_does_not_equal_category_sum") {
    problems.push({
      code: "VACANCY_TOTAL_MISMATCH",
      field: "vacancy_count",
      page: total.page,
      message: `Vacancy total row (p${total.page}) does not equal the sum of its category columns; check the table before publishing`
    });
  }
  for (const t of tableReview || []) {
    problems.push({
      code: "TABLE_DATES_UNATTACHED",
      page: t.page,
      message:
        t.kind === "split_row"
          ? `Page ${t.page}: labels and dates are printed on separate lines and stacked (“${t.evidence}”), so which date belongs to which label cannot be told. Those dates are not in the draft; enter them from the PDF.`
          : `Page ${t.page}: a dates table row with several date columns and no Start / End header (“${t.evidence}”); which date belongs to which event cannot be told. Those dates are not in the draft; enter them from the PDF.`
    });
  }
  if (ocr && ocr.pages.length) {
    const withheld = ocr.withheld.length
      ? `; table values withheld from the draft: ${ocr.withheld.map((w) => `${w.field} (p${w.pages.join(", p")})`).join(", ")}`
      : "";
    problems.push({
      code: "OCR_TEXT_UNVERIFIED",
      page: ocr.pages[0],
      message: `Text on page(s) ${ocr.pages.join(", ")} was read by OCR from a scanned image; OCR can drop table rows and misread digits. Check every value against the page image before publishing${withheld}`
    });
  }
  if (documentExams) {
    problems.push({
      code: "EXAM_IDENTITY_AMBIGUOUS",
      field: "identity.exam_name",
      message: `This notice covers more than one exam (${documentExams.join(", ")}), but the automatic identity holds only "${documentExams[0]}". A human must decide which recruitment(s) it belongs to; keep each exam's dates with that exam`
    });
  }
  if (stageOrder) {
    warnings.push({
      code: "STAGE_OLDER_THAN_RECRUITMENT",
      message: `Document stage (${stageOrder.documentState}) is behind recruitment #${stageOrder.recruitmentId} (${stageOrder.recruitmentState}); confirm it is a new update, not an old notice re-detected`
    });
  }
  const ambiguous = ambiguousSignals(signals, classification.documentType).filter((a) => !(grounding.verified[a.field] && grounding.verified[a.field].value != null));
  for (const a of ambiguous) {
    problems.push({
      code: "AMBIGUOUS_VALUE",
      field: a.field,
      page: a.page,
      message: `${a.field}: the source states different values (${a.alternatives.join(" / ")}); a human must choose — not filled in the draft`
    });
  }
  const tables = tableValidation(signals, grounding.verified);
  problems.push(...tables.problems);
  warnings.push(...tables.warnings);
  const relaxation = signals && signals.age_relaxation;
  if (relaxation && relaxation.possiblyIncomplete && grounding.verified.age_relaxation) {
    warnings.push({
      code: "AGE_RELAXATION_MAYBE_INCOMPLETE",
      field: "age_relaxation",
      page: relaxation.page,
      message: `Age relaxation (p${relaxation.page}): the numbered table reaches the end of the page and no continuation was found; check the next page for more rows`
    });
  }
  const ambiguousFields = new Set(ambiguous.map((a) => a.field));
  missing = missing.filter((group) => !group.some((f) => ambiguousFields.has(f)));
  if (!reliability.reliable) problems.push({ code: "EXTRACTION_UNRELIABLE", message: `Extraction unreliable: ${reliability.reasons.join(", ")}` });
  if (hasStageDisagreement(classification)) {
    problems.push({ code: "STAGE_DISAGREEMENT", message: "AI and deterministic classification disagree on the document stage; a human must confirm the stage" });
  }
  if (droppedFields && droppedFields.length) {
    warnings.push({ code: "FIELDS_OUTSIDE_TEMPLATE", message: `Dropped fields outside the template: ${droppedFields.join(", ")}` });
  }
  if (diff && diff.requiresHumanApproval) {
    warnings.push({ code: "HUMAN_APPROVED_VALUE_CHANGE", message: `${diff.requiresHumanApproval} correction(s) would change human-approved values; apply only through human review` });
  }
  if (classification.confidence === "low") warnings.push({ code: "LOW_CLASSIFICATION_CONFIDENCE", message: `Document type ${classification.documentType} has low confidence` });
  for (const w of classification.warnings || []) warnings.push({ code: "CLASSIFICATION_WARNING", message: w });
  if (classification.documentType === DOCUMENT_TYPES.IRRELEVANT) warnings.push({ code: "IRRELEVANT_DOCUMENT", message: "Document does not appear to be recruitment-related" });
  const criticalFailures = grounding.unverified.filter((u) => CRITICAL_FIELDS.includes(String(u.field).split("[")[0]));
  for (const u of criticalFailures) problems.push({ code: "GROUNDING_FAILED", field: u.field, message: `${u.field} rejected: ${u.reason}` });
  for (const u of grounding.unverified.filter((x) => !criticalFailures.includes(x))) {
    warnings.push({ code: "GROUNDING_FAILED", field: u.field, message: `${u.field} rejected: ${u.reason}` });
  }
  for (const c of grounding.conflicts) problems.push({ code: "FACT_CONFLICT", message: c.message, fields: c.fields });
  for (const c of identityConflicts) warnings.push({ code: "IDENTITY_CONFLICT", message: `${c.field}: deterministic "${c.deterministic}" vs AI "${c.ai}"` });
  // Extraction is positive-only, so a missing value is "not found", never "absent from the source".
  for (const m of missing) warnings.push({ code: "MISSING_FIELD", message: `Not found by automatic extraction (check the source document): ${m.join(" / ")}` });
  for (const n of draftNotes || []) warnings.push({ ...n });
  if (diff && diff.hasConflicts) problems.push({ code: "DIFF_CONFLICT", message: `${diff.summary.CONFLICT} field(s) conflict with the stored recruitment` });
  if (persistence.decision === PERSISTENCE_DECISIONS.NEEDS_MATCHING) warnings.push({ code: "NEEDS_MATCHING", message: persistence.reason });
  if (call1 && call1.error) warnings.push({ code: "AI_CALL1_FAILED", message: call1.error });
  if (call2 && call2.error) warnings.push({ code: "AI_CALL2_FAILED", message: call2.error });
  const status = problems.length ? "NEEDS_REVIEW" : warnings.length ? "WARNING" : "OK";
  return { status, problems, warnings, humanReviewRequired: true, autoPublishAllowed: false };
}

/**
 * @param {{
 *   notice?: { title?: string, url?: string },
 *   extraction: object,
 *   sourcePdfUrl?: string|null,
 *   documentHash?: string|null,
 *   monitoredSite?: object|null,
 *   candidateRecruitments?: object[],
 *   pageCandidates?: object[],
 *   chat?: Function,
 *   lookupCandidates?: (notice: object) => Promise<object[]>,
 *   loadExistingFacts?: (recruitmentId: number) => Promise<object|null>,
 *   referenceYear?: number,
 *   model?: string,
 *   analysisCache?: object|null,   durable cache (default: getDefaultAnalysisCache(); null disables)
 *   useCache?: boolean
 * }} input
 */
async function analyzeOfficialDocument(input = {}) {
  const notice = input.notice || {};
  const document = toDocumentModel(input.extraction || {});
  const reliability = assessReliability(document);
  const officialUrls = [input.sourcePdfUrl, notice.url, notice.pdfUrl, input.monitoredSite && input.monitoredSite.url].filter(Boolean);

  // Free / local AI only. An injected chat (tests / harness) wins; otherwise the local provider.
  const aiResolved = resolveChat({ chat: input.chat, provider: input.aiProvider });
  const aiOpts = { chat: input.chat, provider: input.aiProvider };
  const prepass = runDeterministicPrepass(
    {
      title: notice.title,
      url: notice.url,
      officialSourceUrl: input.sourcePdfUrl || notice.url,
      document
    },
    aiResolved.provider && aiResolved.chat ? { maxInputChars: aiResolved.maxInputChars } : {}
  );
  const groundCtx = {
    pages: document.pages,
    links: prepass.links,
    officialUrls,
    sourceUrl: input.sourcePdfUrl || notice.url || null,
    referenceYear: input.referenceYear
  };

  const hasText = document.pages.some((p) => p.text.trim());
  const model = input.model || aiResolved.model;
  const cacheVersions = { analysisVersion: ANALYSIS_VERSION, promptVersion: PROMPT_VERSION, model };
  const cache =
    input.useCache === false || !input.documentHash
      ? null
      : input.analysisCache !== undefined
        ? input.analysisCache
        : getDefaultAnalysisCache();
  let cachedAi = null;
  if (cache) {
    try {
      cachedAi = await cache.lookup({ documentHash: input.documentHash, versions: cacheVersions });
    } catch (err) {
      logger.warn("document-intelligence: analysis cache lookup failed", { message: err.message });
    }
  }
  const decide = (entry) => (cache && typeof cache.callDecision === "function" ? cache.callDecision(entry) : callDecision(entry));
  const fromCache = (entry, extra = {}) => ({ ok: true, cached: true, data: entry.data, model: entry.model || null, usage: null, ...extra });
  const blockedByCache = (entry, extra = {}) => ({
    ok: false,
    cached: true,
    skipped: `cached_${String(entry.status).toLowerCase()}`,
    error: entry.error || null,
    data: null,
    model: entry.model || null,
    ...extra
  });
  const freshCalls = {};

  let call1;
  const call1Decision = cachedAi ? decide(cachedAi.call1) : "miss";
  if (call1Decision === "reuse") {
    call1 = fromCache(cachedAi.call1);
  } else if (call1Decision === "blocked") {
    call1 = blockedByCache(cachedAi.call1);
  } else {
    call1 = hasText
      ? await runCall1({ title: notice.title, sourceUrl: notice.url, pdfUrl: input.sourcePdfUrl, prepass, ...aiOpts, model }).catch((err) => ({ ok: false, error: err.message, data: null }))
      : { ok: false, skipped: "no_text", data: null };
    if (hasText) freshCalls.call1 = call1;
  }

  const identityGrounding = call1.ok && call1.data && call1.data.identity ? groundIdentity(call1.data.identity, groundCtx) : null;
  if (identityGrounding && identityGrounding.verified.organization) {
    const canonical = canonicalizeOrganization(identityGrounding.verified.organization.value);
    identityGrounding.verified.organization = { ...identityGrounding.verified.organization, value: canonical };
  }
  const classification = reconcileClassification(prepass.classification, call1.ok ? call1.data : null);
  if (!reliability.reliable) {
    classification.confidence = "low";
    classification.warnings = [...(classification.warnings || []), "extraction_unreliable"];
  }
  const { identity, conflicts: identityConflicts } = reconcileIdentity(prepass.identity, identityGrounding ? identityGrounding.verified : null);
  const documentExams =
    prepass.identity.exam_name && Array.isArray(prepass.identity.exam_name.otherExams) && prepass.identity.exam_name.otherExams.length
      ? [prepass.identity.exam_name.value, ...prepass.identity.exam_name.otherExams]
      : null;
  if (documentExams) {
    classification.warnings = [...(classification.warnings || []), `multiple_exams_in_document: ${documentExams.join(", ")}`];
  }

  // Matching — PDF-derived identity only.
  const matchNotice = documentIdentityNotice(identity);
  let lookedUp = [];
  if (typeof input.lookupCandidates === "function" && Object.values(matchNotice).some((v) => v != null)) {
    try {
      lookedUp = (await input.lookupCandidates(matchNotice)) || [];
    } catch (err) {
      logger.warn("document-intelligence: identity candidate lookup failed", { message: err.message });
    }
  }
  const recruitmentCandidates = dedupeCandidates([...(input.candidateRecruitments || []), ...lookedUp]);
  const match = evaluateLifecycleMatch({
    notice: matchNotice,
    recruitmentCandidates,
    pageCandidates: input.pageCandidates || []
  });

  const unresolved = (match.candidates || []).filter((c) => c.level === MATCH_LEVELS.MEDIUM || c.level === MATCH_LEVELS.AMBIGUOUS || c.level === MATCH_LEVELS.LOW).length;
  const documentEvidence = {
    documentType: classification.documentType,
    classificationConfidence: classification.confidence,
    isRecruitmentRelated: classification.isRecruitmentRelated,
    extractionReliable: reliability.reliable,
    identityFromDocument: {
      organization: documentSourced(identity.organization),
      examOrPost: documentSourced(identity.exam_name) || documentSourced(identity.post_name),
      year: documentSourced(identity.recruitment_year),
      advertisementNo: documentSourced(identity.advertisement_no) || documentSourced(identity.notification_no)
    },
    unresolvedCandidates: unresolved,
    hardNegative: match.matchLevel === MATCH_LEVELS.HARD_NEGATIVE
  };
  let persistence = resolvePersistenceDecision({
    eventType: classification.eventType,
    matchLevel: match.matchLevel,
    identity: flatIdentity(identity),
    documentEvidence
  });
  // An unconfirmed stage must not be auto-attached to a recruitment, even on a HIGH identity match.
  if (hasStageDisagreement(classification) && persistence.decision === PERSISTENCE_DECISIONS.ATTACH) {
    persistence = Object.freeze({ ...persistence, decision: PERSISTENCE_DECISIONS.NEEDS_MATCHING, reason: "stage_disagreement_requires_human" });
  }
  // The identity model holds one exam; a multi-exam notice matched on one of them would carry the other exam's dates along.
  if (documentExams && persistence.decision === PERSISTENCE_DECISIONS.ATTACH) {
    persistence = Object.freeze({ ...persistence, decision: PERSISTENCE_DECISIONS.NEEDS_MATCHING, reason: "multiple_exams_requires_human" });
  }
  // Admin Identity Rules can only withhold an automatic attach, never create one.
  const ruleDefs = activeAutomationRules(input.automationRules);
  const identityRules = evaluateIdentityRules({ rules: ruleDefs.identity, incoming: matchNotice, candidates: recruitmentCandidates });
  let identityRulesReview = null;
  if (
    identityRules.enabled &&
    persistence.decision === PERSISTENCE_DECISIONS.ATTACH &&
    !(identityRules.proposedDecision === "existing" && Number(identityRules.proposedRecruitmentId) === Number(match.selectedRecruitmentId))
  ) {
    identityRulesReview = identityRules.reasons[0] || "Identity rules do not confirm the automatic match";
    persistence = Object.freeze({ ...persistence, decision: PERSISTENCE_DECISIONS.NEEDS_MATCHING, reason: "identity_rules_require_review" });
  }

  // Call 2 — only for recruitment-related documents with usable text.
  let call2 = { ok: false, skipped: "not_needed", data: null, schemaKey: null };
  const cachedCall2 = cachedAi && cachedAi.call2 && cachedAi.call2.documentType === classification.documentType ? cachedAi.call2 : null;
  const call2Decision = decide(cachedCall2);
  if (call2Decision === "reuse") {
    call2 = fromCache(cachedCall2, { schemaKey: cachedCall2.schemaKey || null, documentType: classification.documentType });
  } else if (call2Decision === "blocked") {
    call2 = blockedByCache(cachedCall2, { schemaKey: cachedCall2.schemaKey || null, documentType: classification.documentType });
  } else if (hasText && classification.documentType !== DOCUMENT_TYPES.IRRELEVANT) {
    call2 = await runCall2({ documentType: classification.documentType, identity, prepass, title: notice.title, ...aiOpts, model }).catch((err) => ({ ok: false, error: err.message, data: null }));
    call2.documentType = classification.documentType;
    if (call2.skipped !== "no_stage_schema") freshCalls.call2 = call2;
  }
  const det = deterministicStageFacts(classification.documentType, prepass, input.referenceYear);
  // The lifecycle template is the allowlist: nothing outside it reaches grounding or the draft.
  const schemaKey = STAGE_SCHEMA_BY_TYPE[classification.documentType] || null;
  const aiAllowed = call2.ok && call2.data ? filterToStageSchema(schemaKey, call2.data) : null;
  const detAllowed = filterToStageSchema(schemaKey, det.facts);
  const droppedFields = [...new Set([...((aiAllowed && aiAllowed.dropped) || []).map((k) => `ai:${k}`), ...detAllowed.dropped.map((k) => `deterministic:${k}`)])];
  const aiFacts = aiAllowed ? aiAllowed.facts : null;
  const rawFacts = aiFacts || detAllowed.facts;
  const factsSource = aiFacts ? "ai" : "deterministic";
  const grounding = mergeGroundedFacts(aiFacts ? groundFacts(aiFacts, groundCtx) : null, groundFacts(detAllowed.facts, groundCtx));
  grounding.conflicts.push(...crossCheckWithPrepass(grounding.verified, prepass));
  if (identityGrounding) {
    grounding.unverified.push(...identityGrounding.unverified.map((u) => ({ ...u, field: `identity.${u.field}` })));
  }
  const ocrPages = ocrPageNumbers(document);
  const ocrWithheld = withholdOcrTableFacts(grounding.verified, ocrPages);

  let diff = null;
  let existingFacts = null;
  let existingFactsError = null;
  if (match.matchLevel === MATCH_LEVELS.HIGH && match.selectedRecruitmentId && typeof input.loadExistingFacts === "function") {
    try {
      existingFacts = await input.loadExistingFacts(match.selectedRecruitmentId);
    } catch (err) {
      existingFactsError = err && err.message ? err.message : String(err);
      logger.warn("document-intelligence: stored fact load failed", { message: existingFactsError });
    }
    if (existingFacts) {
      diff = diffVerifiedFacts({ existing: existingFacts, incoming: grounding.verified, documentType: classification.documentType });
    }
  }
  // Admin Stage Rules: an ambiguous stage, or one that disagrees with the classifier, goes to a person.
  const stageRules = evaluateStageRules({
    rules: ruleDefs.stage,
    title: notice.title,
    url: input.sourcePdfUrl || notice.url || "",
    text: document.pages.map((p) => p.text).join("\n"),
    fields: grounding.verified
  });
  const stageComparison = compareWithClassifier(stageRules, classification.eventType, classification.confidence);
  let stageRulesReview = null;
  if (stageRules.enabled && stageComparison.needsReview && persistence.decision === PERSISTENCE_DECISIONS.ATTACH) {
    stageRulesReview = stageComparison.reason;
    persistence = Object.freeze({ ...persistence, decision: PERSISTENCE_DECISIONS.NEEDS_MATCHING, reason: "stage_rules_require_review" });
  }
  // Facts that contradict the stored recruitment (or could not be compared) are never merged automatically.
  if (persistence.decision === PERSISTENCE_DECISIONS.ATTACH && (existingFactsError || (diff && diff.hasConflicts))) {
    persistence = Object.freeze({
      ...persistence,
      decision: PERSISTENCE_DECISIONS.NEEDS_MATCHING,
      reason: existingFactsError ? "stored_facts_unavailable_requires_human" : "fact_conflict_with_stored_recruitment"
    });
  }

  const required = REQUIRED_BY_TYPE[classification.documentType] || [];
  const ocrWithheldFields = new Set(ocrWithheld.map((w) => w.field));
  const missing = required.filter((group) => !hasAny(grounding.verified, group) && !group.some((f) => ocrWithheldFields.has(f)));

  if (cache && (freshCalls.call1 || freshCalls.call2)) {
    try {
      await cache.record({
        documentHash: input.documentHash,
        versions: cacheVersions,
        previous: cachedAi,
        call1: freshCalls.call1 || null,
        call2: freshCalls.call2 || null,
        documentType: classification.documentType,
        grounding: {
          factsSource: call2.ok && call2.data ? "ai" : "deterministic",
          verifiedFields: Object.keys(grounding.verified).filter((k) => hasAny(grounding.verified, [k])),
          rejected: grounding.unverified.map((u) => ({ field: u.field, reason: u.reason })),
          conflictCount: grounding.conflicts.length
        }
      });
    } catch (err) {
      logger.warn("document-intelligence: analysis cache write failed", { message: err.message });
    }
  }
  // Optional call 3 — introduction from verified facts only (guarded; never adds values).
  let call3 = { ok: false, skipped: "not_requested", summary: null };
  if (input.generateSummary === true && classification.isRecruitmentRelated && hasText) {
    call3 = await runSummaryCall({ documentType: classification.documentType, identity, verifiedFacts: grounding.verified, ...aiOpts, model }).catch((err) => ({
      ok: false,
      error: err.message,
      summary: null
    }));
  }
  const noticeStatus = detectNoticeStatus(document.pages);
  const draft = renderVerifiedDraft({
    documentType: classification.documentType,
    subtype: classification.subtype,
    identity,
    verifiedFacts: grounding.verified,
    title: notice.title,
    sourcePdfUrl: input.sourcePdfUrl || null,
    summary: call3.summary || null,
    noticeStatus
  });
  const selectedCandidate = match.selectedRecruitmentId ? recruitmentCandidates.find((c) => Number(c.id) === Number(match.selectedRecruitmentId)) : null;
  const stageOrder = stageOrderCheck(classification.eventType, selectedCandidate);
  const validation = buildValidation({
    reliability,
    classification,
    persistence,
    grounding,
    missing,
    identityConflicts,
    diff,
    call1,
    call2,
    droppedFields,
    signals: prepass.signals,
    stageOrder,
    draftNotes: draft.reviewNotes,
    documentExams,
    ocr: { pages: ocrPages, withheld: ocrWithheld },
    tableReview: prepass.tableReview,
    existingFactsError,
    identityRulesReview,
    stageRulesReview
  });
  const template = templateForDocumentType(classification.documentType);

  return {
    versions: { analysisVersion: ANALYSIS_VERSION, promptVersion: PROMPT_VERSION, templateVersion: TEMPLATE_VERSION, model: call2.model || call1.model || null, cacheModel: model },
    template: template ? { key: template.key, version: template.version, schemaKey: template.schemaKey, createsRecruitment: template.createsRecruitment } : null,
    documentHash: input.documentHash || null,
    sourcePdfUrl: input.sourcePdfUrl || null,
    extraction: {
      pageCount: document.pageCount,
      pagesSynthetic: document.pagesSynthetic,
      documentKind: document.documentKind,
      ocrUsed: document.ocrUsed,
      reliable: reliability.reliable,
      status: reliability.status,
      code: reliability.code,
      reasons: reliability.reasons
    },
    classification: {
      documentType: classification.documentType,
      subtype: classification.subtype || null,
      eventType: classification.eventType,
      isRecruitmentRelated: classification.isRecruitmentRelated,
      confidence: classification.confidence,
      source: classification.source || "deterministic",
      evidence: (classification.evidence || []).slice(0, 12),
      warnings: classification.warnings || []
    },
    identity,
    identityConflicts,
    matching: {
      matchLevel: match.matchLevel,
      selectedRecruitmentId: match.selectedRecruitmentId || null,
      highCount: match.highCount || 0,
      mediumCount: match.mediumCount || 0,
      candidates: (match.candidates || []).slice(0, 10).map((c) => ({
        kind: c.kind,
        id: c.id,
        recruitmentId: c.recruitmentId,
        title: c.title,
        slug: c.slug,
        level: c.level,
        score: c.score,
        matchedSignals: c.matchedSignals || (c.matchResult && c.matchResult.matchedSignals) || [],
        conflictingSignals: c.conflictingSignals || (c.matchResult && c.matchResult.conflictingSignals) || []
      })),
      identityNotice: matchNotice,
      lookedUpCount: lookedUp.length
    },
    matchEvaluation: match,
    identityRules,
    stageRules: { ...stageRules, classifierComparison: stageComparison },
    documentEvidence,
    persistence,
    facts: {
      source: factsSource,
      sources: grounding.sources || {},
      schemaKey: call2.schemaKey || det.schemaKey,
      verified: grounding.verified,
      unverified: grounding.unverified,
      conflicts: grounding.conflicts,
      warnings: [...(grounding.warnings || []), ...((rawFacts && rawFacts.warnings) || [])],
      droppedFields,
      requiredGroups: required,
      missingRequired: missing
    },
    diff,
    noticeStatus,
    draft: {
      text: draft.text,
      sectionCount: draft.sections.length,
      renderedFrom: factsSource === "ai" ? "verified_ai_facts" : "verified_deterministic_facts",
      recruitmentTitle: draft.recruitmentTitle,
      templateKey: draft.templateKey,
      templateVersion: draft.templateVersion
    },
    validation,
    ai: {
      call1: { ok: call1.ok, cached: Boolean(call1.cached), skipped: call1.skipped || null, error: call1.error || null, model: call1.model || null, usage: call1.usage || null, pages: prepass.selection.call1Pages },
      call2: { ok: call2.ok, cached: Boolean(call2.cached), skipped: call2.skipped || null, error: call2.error || null, model: call2.model || null, usage: call2.usage || null, schemaKey: call2.schemaKey || null, pages: prepass.selection.call2Pages },
      call3: { ok: Boolean(call3.ok), skipped: call3.skipped || null, error: call3.error || null, violations: call3.violations || null },
      provider: {
        available: Boolean(aiResolved.chat),
        reason: aiResolved.reason,
        model: aiResolved.model,
        paid: false
      }
    },
    sourceUrls: officialUrls,
    prepass: {
      signals: prepass.signals,
      pages: prepass.pages,
      stage: prepass.stage,
      totalChars: prepass.selection.totalChars,
      linkCount: prepass.links.length
    }
  };
}

/** Compact, JSON-safe summary for Review Queue / draft payloads. */
function summarizeAnalysis(analysis) {
  if (!analysis) return null;
  const identity = {};
  for (const [k, f] of Object.entries(analysis.identity || {})) {
    if (f && f.value != null) identity[k] = { value: f.value, page: f.page, evidence: f.evidence, confidence: f.confidence, source: f.source };
  }
  return {
    versions: analysis.versions,
    documentHash: analysis.documentHash,
    documentType: analysis.classification.documentType,
    documentSubtype: analysis.classification.subtype,
    eventType: analysis.classification.eventType,
    classificationConfidence: analysis.classification.confidence,
    matchLevel: analysis.matching.matchLevel,
    selectedRecruitmentId: analysis.matching.selectedRecruitmentId,
    persistenceDecision: analysis.persistence.decision,
    persistenceReason: analysis.persistence.reason,
    extraction: analysis.extraction,
    identity,
    facts: analysis.facts.verified,
    factsSource: analysis.facts.source,
    groundingFailures: analysis.facts.unverified,
    conflicts: analysis.facts.conflicts,
    diff: analysis.diff,
    validation: analysis.validation,
    draftRenderedFrom: analysis.draft.renderedFrom,
    template: analysis.template || null,
    recruitmentTitle: analysis.draft.recruitmentTitle || null,
    factSources: analysis.facts.sources || {},
    classificationWarnings: analysis.classification.warnings || [],
    sourceUrls: analysis.sourceUrls || [],
    aiProvider: analysis.ai && analysis.ai.provider ? analysis.ai.provider : null,
    identityRules: compactIdentityRules(analysis.identityRules),
    stageRules: compactStageRules(analysis.stageRules),
    reviewEvidence: buildReviewEvidence(analysis)
  };
}

function compactIdentityRules(r) {
  if (!r) return null;
  return {
    proposedDecision: r.proposedDecision,
    proposedRecruitmentId: r.proposedRecruitmentId,
    reasons: r.reasons,
    incoming: r.incoming,
    candidates: (r.candidates || []).slice(0, 5).map((c) => ({
      recruitmentId: c.recruitmentId,
      title: c.title,
      score: c.score,
      outcome: c.outcome,
      matched: c.matched,
      conflicts: c.conflicts,
      missing: c.missing,
      reasons: c.reasons,
      signals: c.signals
    }))
  };
}

function compactStageRules(r) {
  if (!r) return null;
  return {
    status: r.status,
    detectedStage: r.detectedStage,
    eventType: r.eventType,
    reason: r.reason,
    candidates: r.candidates,
    matches: (r.matches || []).slice(0, 8),
    classifierComparison: r.classifierComparison || null
  };
}

/** Rules from the admin store unless injected (tests / harness). */
function activeAutomationRules(injected) {
  if (injected && typeof injected === "object") {
    return { identity: injected.identity || DEFAULT_IDENTITY_RULES, stage: injected.stage || DEFAULT_STAGE_RULES };
  }
  return { identity: ruleStore.getActiveDefinition("identity"), stage: ruleStore.getActiveDefinition("stage") };
}

module.exports = {
  analyzeOfficialDocument,
  summarizeAnalysis,
  toDocumentModel,
  assessReliability,
  documentIdentityNotice,
  flatIdentity,
  ambiguousSignals,
  tableValidation,
  stageOrderCheck
};
