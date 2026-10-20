"use strict";

/**
 * AMP-4B — Unified Production Runtime.
 *
 * Official notice → download PDF once → SHA-256 revision check →
 * per-page extraction → document intelligence (deterministic pre-pass, PDF-identity
 * matching, grounding, diff, verified draft, validation; no AI call) → persistence
 * decision from PDF evidence only → Draft + Review Queue → Human Review → Human Publish.
 *
 * A listing title alone never attaches or creates a recruitment.
 * Publishing remains manual. AUTO_PUBLISH_ENABLED must stay false.
 */

const logger = require("../../../utils/logger");
const { getAutomationFlags } = require("../../../config/automationFlags");
const { isRecruitmentPipelineEnabled } = require("../../../config/recruitmentPipeline");
const { runRecruitmentPipeline } = require("../runRecruitmentPipeline");
const { runProductionAutomationWorkflow } = require("../automationWorkflow");
const { defaultService } = require("../../../services/enterprise/enterprisePersistence.service");
const recruitmentReviewService = require("../../../services/recruitmentReview.service");
const generatorDraftService = require("../../../services/generatorDraft.service");
const { systemAuditContext } = require("../../../services/associationAudit.service");
const notificationGateway = require("../../enterprise/notificationGateway");
const { METRIC_TYPES } = require("../../../repositories/enterprise/metricsEnterprise.repository");
const { isLifecycleEventType } = require("../recruitmentDomainModel");
const {
  evaluateLifecycleMatch
} = require("../lifecycleMatching");
const {
  MATCH_LEVELS,
  PERSISTENCE_DECISIONS,
  resolvePersistenceDecision,
  guardPersistenceCreateDecision,
  canAutoAttach
} = require("../lifecycleSafety");
const { resolvePublishPolicy } = require("../lifecyclePublishPolicy");
const { evaluateDocumentRevision } = require("../lifecycleDocumentIdentity");
const {
  mapEventStageToRecruitmentLifecycleState
} = require("./mapEventStageToLifecycleState");
const {
  downloadOfficialPdfForGeneratorExtraction
} = require("./downloadOfficialPdfForGeneratorExtraction");
const { withConvertedPublisherData } = require("./applyGeneratorAiConvert");
const { decideAutomationDraft } = require("../documentIntelligence/automationDraftDecision");
const { assertAutomationDraftSource, DRAFT_SOURCES, AUTOMATION_REASONS } = require("../documentIntelligence/draftSources");
const { validatePublisherDraftContent } = require("../publisherDraftValidation");
const {
  assessExtractionConfidence,
  validatePreparationDraft,
  buildUpdateMergeContext,
  buildEventDraftTitle,
  classifyLifecycleDocument,
  mergePublisherSectionText
} = require("../preparationPipeline");
const {
  analyzeOfficialDocument,
  summarizeAnalysis,
  flatIdentity
} = require("../documentIntelligence/documentPipeline");

function collapseWhitespace(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function resolveEventStageForPersistence(detection, recruitmentObject) {
  const candidates = [
    detection && detection.eventType,
    recruitmentObject && recruitmentObject.currentStage,
    detection && detection.reviewItem && detection.reviewItem.eventType
  ];
  const classifiedEvent = candidates.find((value) => isLifecycleEventType(value));
  if (classifiedEvent) {
    return classifiedEvent;
  }
  const first = candidates.find((value) => value != null && String(value).trim() !== "");
  return first || null;
}

function isProductionRuntimeEnabled() {
  const flags = getAutomationFlags();
  return (
    isRecruitmentPipelineEnabled() &&
    flags.RECRUITMENT_PIPELINE_ENABLED === true &&
    flags.PRODUCTION_MONITORING_ENABLED === true
  );
}

/**
 * Persistence decision for the update.
 * - `documentAnalysis` present: matching + decision come from PDF-derived identity
 *   and the strict document-evidence gate (authoritative).
 * - `documentUnavailable` set: no official document could be read → NEEDS_MATCHING
 *   (a listing title alone never attaches or creates).
 * - neither: legacy advisory evaluation (direct callers).
 */
async function resolveRecruitmentRecord({
  pipelineOutcome,
  workflowResult,
  notice,
  candidateRecruitments,
  candidatePages = [],
  matchEvaluation = null,
  documentAnalysis = null,
  documentUnavailable = null
}) {
  const detection = pipelineOutcome.skipped || pipelineOutcome.failed ? null : pipelineOutcome.result;
  const recruitmentObject = workflowResult?.recruitmentObject || {};
  const legacyEventType = resolveEventStageForPersistence(detection, recruitmentObject);
  const eventType =
    (documentAnalysis && documentAnalysis.classification && documentAnalysis.classification.eventType) ||
    legacyEventType;
  const createGuard = guardPersistenceCreateDecision(
    workflowResult?.approvalWorkflow?.decision ||
      (workflowResult && workflowResult.updateDecision && workflowResult.updateDecision.decision),
    eventType
  );

  let evaluation;
  let persistence;
  if (documentAnalysis) {
    evaluation = documentAnalysis.matchEvaluation;
    persistence = documentAnalysis.persistence;
  } else {
    evaluation =
      matchEvaluation ||
      evaluateLifecycleMatch({
        notice,
        recruitmentCandidates: candidateRecruitments,
        pageCandidates: candidatePages
      });
    persistence = documentUnavailable
      ? Object.freeze({
          decision: PERSISTENCE_DECISIONS.NEEDS_MATCHING,
          reason: `official_document_unavailable:${
            typeof documentUnavailable === "object" ? documentUnavailable.reason : documentUnavailable
          }`,
          createGuard
        })
      : resolvePersistenceDecision({
          eventType,
          matchLevel: evaluation.matchLevel,
          identity: evaluation.identity,
          advisoryDecision: workflowResult?.approvalWorkflow?.decision
        });
  }

  if (
    canAutoAttach(evaluation.matchLevel) &&
    evaluation.selectedRecruitmentId &&
    persistence.decision === PERSISTENCE_DECISIONS.ATTACH
  ) {
    const matched =
      evaluation.selected && evaluation.selected.kind === "recruitment"
        ? evaluation.selected.record
        : candidateRecruitments.find(
            (row) => Number(row && row.id) === Number(evaluation.selectedRecruitmentId)
          ) || { id: evaluation.selectedRecruitmentId };

    let existingMetadata = {};
    if (typeof defaultService.recruitment.getByRecruitmentId === "function") {
      try {
        const current = await defaultService.recruitment.getByRecruitmentId(matched.id);
        if (current && current.metadata && typeof current.metadata === "object") existingMetadata = current.metadata;
      } catch {
        existingMetadata = {};
      }
    }
    await defaultService.recruitment.upsertExtended(matched.id, {
      timeline: workflowResult?.intelligenceResult?.timeline?.timeline || [],
      confidence: workflowResult?.intelligenceResult?.confidence || {},
      validation: workflowResult?.validation || {},
      missing_information: workflowResult?.intelligenceResult?.missingResult?.missingInformation || { items: [] },
      history_recovery: workflowResult?.historyRecovery || {},
      current_stage: recruitmentObject.currentStage || eventType || detection?.eventType || null,
      metadata: {
        ...existingMetadata,
        updateId: pipelineOutcome.updateId,
        sourceUrl: notice?.url || null,
        matchLevel: evaluation.matchLevel,
        lastDocumentHash: documentAnalysis ? documentAnalysis.documentHash : existingMetadata.lastDocumentHash || null
      }
    }).catch(() => null);
    return {
      recruitmentId: matched.id,
      created: false,
      row: matched,
      matchLevel: evaluation.matchLevel,
      persistence,
      evaluation
    };
  }

  if (persistence.decision === PERSISTENCE_DECISIONS.CREATE_ELIGIBLE && documentAnalysis) {
    const recruitmentLifecycleService = require("../../../services/recruitmentLifecycle.service");
    const docIdentity = documentAnalysis.identity || {};
    const created = await recruitmentLifecycleService.createAnnouncementRecruitment({
      notice,
      eventType,
      matchLevel: evaluation.matchLevel,
      identity: flatIdentity(docIdentity),
      documentEvidence: documentAnalysis.documentEvidence,
      title:
        docIdentity.recruitment_title && docIdentity.recruitment_title.value
          ? docIdentity.recruitment_title.value
          : null
    });
    if (created && created.created && created.recruitment && created.recruitment.id) {
      return {
        recruitmentId: created.recruitment.id,
        created: true,
        row: created.recruitment,
        matchLevel: MATCH_LEVELS.NO_MATCH,
        persistence,
        evaluation
      };
    }
  }

  logger.info("production-runtime: no matched recruitment; continuing without fabricating one", {
    updateId: pipelineOutcome.updateId || null,
    title: notice && notice.title ? notice.title : null,
    matchLevel: evaluation.matchLevel,
    persistenceDecision: persistence.decision,
    persistenceReason: persistence.reason
  });
  return {
    recruitmentId: null,
    created: false,
    row: null,
    matchLevel: evaluation.matchLevel,
    persistence,
    evaluation,
    eventType
  };
}

/**
 * Download + per-page extraction of the official document, exactly once per update.
 * @returns {Promise<{ ok: true, extracted: object } | { ok: false, reason: string, message: string, extractionQuality?: object }>}
 */
async function prefetchOfficialDocument({ notice, updateId, monitoredSite }) {
  try {
    const extracted = await downloadOfficialPdfForGeneratorExtraction({
      notice,
      payload: seedPublisherDraftPayload({ workflowResult: {}, notice, updateId }),
      monitoredSite
    });
    return { ok: true, extracted: extracted || {} };
  } catch (err) {
    return {
      ok: false,
      reason: err && err.code ? err.code : "EXTRACT_FAILED",
      message: err && err.message ? err.message : String(err),
      extractionQuality: err && err.extractionQuality ? err.extractionQuality : null
    };
  }
}

async function loadExistingVerifiedFacts(recruitmentId) {
  if (typeof defaultService.recruitment.getByRecruitmentId !== "function") return null;
  const row = await defaultService.recruitment.getByRecruitmentId(recruitmentId);
  const facts = row && row.metadata && row.metadata.verifiedFacts;
  return facts && typeof facts === "object" ? facts : null;
}

async function lookupCandidatesByDocumentIdentity(identityNotice) {
  const { lookupRecruitmentCandidatesByIdentity } = require("../../../services/recruitmentCandidateLookup.service");
  if (typeof lookupRecruitmentCandidatesByIdentity !== "function") return [];
  return lookupRecruitmentCandidatesByIdentity(identityNotice);
}

/** Canonical merge-base pages: only for a HIGH match, only pages of the matched recruitment. */
function canonicalPagesForMerge(linkedPages, matchEvaluation, recruitmentId) {
  if (!Array.isArray(linkedPages) || !linkedPages.length) return [];
  if (!matchEvaluation || matchEvaluation.matchLevel !== MATCH_LEVELS.HIGH) return [];
  const targetId =
    recruitmentId != null ? Number(recruitmentId) : Number(matchEvaluation.selectedRecruitmentId);
  if (!Number.isFinite(targetId)) return [];
  return linkedPages.filter((page) => page && page.recruitment_id != null && Number(page.recruitment_id) === targetId);
}

function seedPublisherDraftPayload({ workflowResult, notice, updateId } = {}) {
  const raw =
    workflowResult?.generatorPayload ||
    workflowResult?.draftPackage?.generatorPayload ||
    workflowResult?.draftCoordination?.draftPackage?.generatorPayload ||
    null;
  const base = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  const title =
    collapseWhitespace(base.title) ||
    collapseWhitespace(notice && notice.title) ||
    "Official update";
  const pageUrl =
    collapseWhitespace(base.pageUrl) ||
    collapseWhitespace(notice && (notice.pdfUrl || notice.url)) ||
    "";
  const data =
    typeof base.data === "string" && String(base.data).trim()
      ? base.data
      : `[Section: Short Information]\n${title}${pageUrl ? `\nOfficial URL: ${pageUrl}` : ""}`;
  const payload = {
    ...base,
    title,
    pageUrl,
    data
  };
  const numericUpdateId = Number(updateId);
  if (Number.isFinite(numericUpdateId) && numericUpdateId > 0) {
    payload.updateId = numericUpdateId;
  }
  return payload;
}

const CONVERSION_STATUS = Object.freeze({
  CONVERTED: "CONVERTED",
  PARTIAL: "PARTIAL",
  FAILED: "FAILED"
});

/**
 * Reviewer-only conversion outcome stored as draft/review metadata, never in public draft fields.
 * It records the automated result at `assessedAt`; later human edits do not change `status`.
 * FAILED: no verified draft could be rendered, only the sparse seed was kept.
 * PARTIAL: a verified draft exists but required field groups are missing or the conversion gate tripped.
 * `verified` is always false here: only a human reviewer verifies a draft.
 */
function buildConversionReview({
  conversionRequired,
  draftSource,
  pdfExtraction,
  aiConvert,
  documentAnalysis,
  automationReasons,
  contentValidation = null,
  prepReadiness = null
}) {
  const facts = documentAnalysis && documentAnalysis.facts;
  const missingFields = ((facts && facts.missingRequired) || []).map((group) =>
    Array.isArray(group) ? group.join(" / ") : String(group)
  );
  const failed = draftSource === DRAFT_SOURCES.SPARSE_SEED;
  const status = failed
    ? CONVERSION_STATUS.FAILED
    : conversionRequired || missingFields.length
      ? CONVERSION_STATUS.PARTIAL
      : CONVERSION_STATUS.CONVERTED;
  const reasons = [];
  if (!pdfExtraction.ok) reasons.push(`extraction_failed:${String(pdfExtraction.reason || "unknown").toLowerCase()}`);
  else if (aiConvert && aiConvert.ok !== true && aiConvert.reason) reasons.push(String(aiConvert.reason));
  for (const reason of automationReasons || []) {
    if (reason !== AUTOMATION_REASONS.REVIEW_REQUIRED && !reasons.includes(reason)) reasons.push(reason);
  }
  if (contentValidation && contentValidation.unsafeAutoPublishPrep === true) {
    reasons.push(
      ...(contentValidation.problems || []).map((p) => `content_validation:${p.code}`),
      ...(contentValidation.problems && contentValidation.problems.length ? [] : ["content_validation_blocked"])
    );
  }
  if (prepReadiness && prepReadiness.publishReady === false) {
    reasons.push(...((prepReadiness.reasons || []).length ? prepReadiness.reasons.map((r) => `publish_prep:${r}`) : ["publish_prep_not_ready"]));
  }
  if (status === CONVERSION_STATUS.PARTIAL && conversionRequired && !reasons.length) reasons.push("conversion_gate_not_passed");
  const missingNote = missingFields.length ? ` Not extracted: ${missingFields.join("; ")}.` : "";
  const message =
    status === CONVERSION_STATUS.FAILED
      ? `Automatic conversion failed. No details from the official document were filled in.${missingNote} Complete the draft from the official notification before publishing.`
      : status === CONVERSION_STATUS.PARTIAL
        ? `Automatic conversion is incomplete.${missingNote} Check every field against the official notification before publishing.`
        : "Automatic conversion completed. Check every field against the official notification before publishing.";
  return {
    status,
    requiredFieldsExtracted: status === CONVERSION_STATUS.CONVERTED,
    verified: false,
    missingFields,
    reasons,
    message,
    humanReviewRequired: true,
    autoPublishAllowed: false,
    assessedAt: new Date().toISOString()
  };
}

/** Reviewer-only conversion outcome for an update whose draft could not be saved at all. */
function buildMissingDraftConversionReview(draftFailure) {
  const reason = (draftFailure && draftFailure.reason) || "draft_missing";
  const detail = draftFailure && draftFailure.error ? ` (${draftFailure.error})` : "";
  return {
    status: CONVERSION_STATUS.FAILED,
    draftMissing: true,
    requiredFieldsExtracted: false,
    verified: false,
    missingFields: [],
    reasons: [reason],
    message: `No draft was created automatically: ${reason}${detail}. Create the draft from the official notification before publishing.`,
    humanReviewRequired: true,
    autoPublishAllowed: false,
    assessedAt: new Date().toISOString()
  };
}

async function persistDraft({
  flags,
  workflowResult,
  recruitmentId,
  recruitmentEventId,
  notice = null,
  monitoredSite = null,
  updateId = null,
  requireAcceptedConvert = false,
  eventType = null,
  matchEvaluation = null,
  linkedPages = null,
  recruitmentRow = null,
  documentAnalysis = null,
  prefetchedExtraction = null
}) {
  if (flags.AUTO_DRAFT_ENABLED !== true) {
    return { skipped: true, reason: "auto_draft_disabled" };
  }

  const payload = seedPublisherDraftPayload({ workflowResult, notice, updateId });
  if (!payload.title && !payload.pageUrl) {
    return { skipped: true, reason: "no_draft_payload" };
  }

  const resolvedEventType =
    eventType ||
    resolveEventStageForPersistence(
      workflowResult?.detection || null,
      workflowResult?.recruitmentObject || {}
    ) ||
    (notice && notice.eventType) ||
    null;

  const classification = classifyLifecycleDocument({
    title: payload.title || (notice && notice.title),
    content: notice && (notice.content || notice.text),
    url: (notice && (notice.pdfUrl || notice.url)) || payload.pageUrl,
    sourceDocumentRef: updateId != null ? `update:${updateId}` : null
  });

  let pdfExtraction = { ok: false, reason: "not_attempted" };
  let extractionQuality = null;
  try {
    if (prefetchedExtraction && prefetchedExtraction.ok === false) {
      const prefetchErr = new Error(prefetchedExtraction.message || "Official document unavailable");
      prefetchErr.code = prefetchedExtraction.reason || "EXTRACT_FAILED";
      if (prefetchedExtraction.extractionQuality) prefetchErr.extractionQuality = prefetchedExtraction.extractionQuality;
      throw prefetchErr;
    }
    const extracted =
      prefetchedExtraction && prefetchedExtraction.ok === true
        ? prefetchedExtraction.extracted
        : await downloadOfficialPdfForGeneratorExtraction({
            notice,
            payload,
            monitoredSite
          });
    extractionQuality =
      extracted.extractionQuality ||
      assessExtractionConfidence({
        text: extracted.text,
        pageCount: extracted.pageCount,
        ocrUsed: extracted.ocrUsed,
        extractionNote: extracted.extractionNote || null
      });
    pdfExtraction = {
      ok: true,
      text: extracted.text,
      extractionNote: extracted.extractionNote || undefined,
      sourceUrl: extracted.sourceUrl,
      documentHash: extracted.documentHash || null,
      pageCount: extracted.pageCount || null,
      ocrUsed: Boolean(extracted.ocrUsed),
      extractionQuality
    };
    logger.info("production-runtime: official PDF extracted (draft payload unchanged)", {
      textLen: String(extracted.text || "").length,
      sourceUrl: extracted.sourceUrl,
      extractionCode: extractionQuality && extractionQuality.code
    });
  } catch (err) {
    extractionQuality =
      (err && err.extractionQuality) ||
      assessExtractionConfidence({
        text: "",
        errorCode: err && err.code ? err.code : "EXTRACT_FAILED"
      });
    pdfExtraction = {
      ok: false,
      reason: err && err.code ? err.code : "EXTRACT_FAILED",
      message: err && err.message ? err.message : String(err),
      extractionQuality
    };
    logger.warn("production-runtime: official PDF extraction skipped; retaining sparse draft", {
      reason: pdfExtraction.reason,
      message: pdfExtraction.message,
      extractionCode: extractionQuality && extractionQuality.code
    });
  }

  // Automation drafts come only from grounded facts (structured AI, else deterministic).
  // The free-text legacy converter is Manual Generator only and is never called here.
  let payloadForSave = payload;
  const automationDraft = decideAutomationDraft(pdfExtraction.ok ? documentAnalysis : null);
  const draftSource = assertAutomationDraftSource(automationDraft.draftSource);
  let aiConvert;
  const partialDraft = draftSource === DRAFT_SOURCES.DETERMINISTIC_PARTIAL;
  if (automationDraft.usable) {
    payloadForSave = withConvertedPublisherData(payload, automationDraft.text);
    aiConvert = partialDraft
      ? { ok: false, reason: AUTOMATION_REASONS.REQUIRED_FIELDS_MISSING, message: documentAnalysis.draft.renderedFrom }
      : { ok: true, reason: draftSource, message: documentAnalysis.draft.renderedFrom };
  } else if (!pdfExtraction.ok) {
    aiConvert = { ok: false, reason: "not_attempted", message: automationDraft.reasons.join(",") };
  } else {
    aiConvert = { ok: false, reason: automationDraft.reasons[0], message: automationDraft.reasons.join(",") };
  }
  if (automationDraft.reasons.length) {
    logger.warn("production-runtime: verified draft fallback", { draftSource, reasons: automationDraft.reasons });
  }
  const automationReview = {
    draftSource,
    reasons: automationDraft.reasons,
    sufficiency: automationDraft.sufficiency || null,
    humanReviewRequired: true,
    autoPublishAllowed: false
  };
  const automationWarnings = automationDraft.reasons
    .filter((r) => r !== "review_required")
    .map((r) => ({ code: r.toUpperCase(), message: `Automation draft: ${r.replace(/_/g, " ")}` }));

  // Soft conversion gate: never drop the update. Persist sparse draft + validation
  // so Review Center still receives the item when extraction/AI convert fails.
  let conversionRequired = partialDraft;
  let contentValidation = null;
  if (requireAcceptedConvert && (!pdfExtraction.ok || aiConvert.ok !== true)) {
    conversionRequired = true;
    logger.warn("production-runtime: conversion not accepted; persisting sparse draft for human review", {
      pdfOk: pdfExtraction.ok,
      aiOk: aiConvert.ok,
      reason: pdfExtraction.ok
        ? aiConvert.reason || "conversion_not_accepted"
        : pdfExtraction.reason || "extraction_failed"
    });
  }

  // BLOCKED extraction must never be treated as publish-ready,
  // even when AI convert returns an accepted-looking publisher document.
  if (extractionQuality && String(extractionQuality.status || "").toUpperCase() === "BLOCKED") {
    conversionRequired = true;
  }

  if (pdfExtraction.documentHash) {
    payloadForSave.documentHash = pdfExtraction.documentHash;
  }

  // Prefer event-aware draft titles when a recruitment parent title is known.
  const recruitmentTitle =
    (recruitmentRow && (recruitmentRow.title || recruitmentRow.recruitment_name)) ||
    (workflowResult &&
      workflowResult.recruitmentObject &&
      (workflowResult.recruitmentObject.recruitmentName || workflowResult.recruitmentObject.title)) ||
    null;
  if (recruitmentTitle && resolvedEventType) {
    payloadForSave.title = buildEventDraftTitle(recruitmentTitle, resolvedEventType);
  }

  contentValidation = validatePreparationDraft({
    text: payloadForSave.data,
    title: payloadForSave.title,
    eventType: resolvedEventType || classification.event_type,
    identity: (matchEvaluation && matchEvaluation.identity) || {},
    extractedText: pdfExtraction.ok ? pdfExtraction.text : null,
    extractionStatus: extractionQuality && extractionQuality.status
  });

  if (contentValidation && contentValidation.unsafeAutoPublishPrep === true) {
    conversionRequired = true;
  }

  // Keep legacy publisher shape for older Review UI readers.
  const legacyValidation = validatePublisherDraftContent({
    text: payloadForSave.data,
    title: payloadForSave.title,
    eventType: resolvedEventType || classification.event_type
  });

  // A fuzzy page candidate never becomes the merge base: HIGH match + same recruitment only.
  const pagesForCanonical = canonicalPagesForMerge(linkedPages, matchEvaluation, recruitmentId);
  const mergeContext = buildUpdateMergeContext({
    recruitment: recruitmentRow || (recruitmentId ? { id: recruitmentId, title: recruitmentTitle } : null),
    eventType: resolvedEventType || classification.event_type,
    linkedPages: pagesForCanonical,
    sourceDocument: {
      url: pdfExtraction.sourceUrl || (notice && notice.url) || null,
      hash: pdfExtraction.documentHash || null
    },
    extraction: extractionQuality,
    validation: contentValidation
  });

  const {
    normalizePublisherDocument,
    assessPublishPrepReadiness,
    buildRawSourceEnvelope
  } = require("../preparationPipeline/structuredNormalizeMerge");

  // Preserve raw extraction separately — never treat as published page body.
  if (pdfExtraction.ok && pdfExtraction.text) {
    payloadForSave.rawSource = buildRawSourceEnvelope({
      url: pdfExtraction.sourceUrl || (notice && (notice.pdfUrl || notice.url)) || null,
      documentHash: pdfExtraction.documentHash || null,
      extractedText: pdfExtraction.text
    });
  } else if (payloadForSave.pageUrl || (notice && notice.url)) {
    payloadForSave.rawSource = buildRawSourceEnvelope({
      url: payloadForSave.pageUrl || (notice && (notice.pdfUrl || notice.url)) || null,
      documentHash: pdfExtraction.documentHash || null,
      extractedText: null
    });
  }

  // Load existing canonical page as merge base when UPDATE mode.
  if (
    !payloadForSave.existingPageData &&
    mergeContext.generatorMode === "UPDATE" &&
    mergeContext.canonicalPage &&
    mergeContext.canonicalPage.slug
  ) {
    try {
      const pageRepository = require("../../../repositories/page.repository");
      const page = await pageRepository.findAdminPageBySlug(mergeContext.canonicalPage.slug);
      if (page && page.raw_text != null && String(page.raw_text).trim()) {
        payloadForSave.existingPageData = String(page.raw_text);
      }
    } catch (err) {
      logger.warn("production-runtime: existing page load for merge skipped", {
        slug: mergeContext.canonicalPage.slug,
        message: err && err.message ? err.message : String(err)
      });
    }
  }

  // Normalize AI/manual publisher text into fixed Generator section format.
  // Raw unstructured extract is rejected as publish content.
  if (payloadForSave.data) {
    const eventForNorm = resolvedEventType || classification.event_type;
    const normalized = normalizePublisherDocument(payloadForSave.data, {
      eventType: eventForNorm,
      filterByEvent: mergeContext.generatorMode === "UPDATE"
    });
    if (normalized.publishContent) {
      payloadForSave.data = normalized.text;
      payloadForSave.normalization = {
        sectionCount: normalized.sectionCount,
        identities: normalized.identities,
        filteredOut: normalized.filteredOut,
        eventType: eventForNorm || null
      };
    } else if (aiConvert.ok) {
      // Convert claimed success but format invalid — soft gate for human review.
      conversionRequired = true;
      payloadForSave.normalization = {
        sectionCount: 0,
        reason: normalized.reason || "publisher_text_not_structured"
      };
    }
  }

  const prepReadiness = assessPublishPrepReadiness({
    extractedText: pdfExtraction.ok ? pdfExtraction.text : null,
    publisherText: payloadForSave.data,
    extractionQuality,
    conversionAccepted: aiConvert.ok === true
  });
  payloadForSave.publishPrep = prepReadiness;
  if (!prepReadiness.publishReady) {
    conversionRequired = true;
  }

  // Structured field-level merge onto existing recruitment page (never blind replace).
  if (
    mergeContext.generatorMode === "UPDATE" &&
    payloadForSave.existingPageData &&
    payloadForSave.data
  ) {
    const classifications = [];
    payloadForSave.data = mergePublisherSectionText(
      payloadForSave.existingPageData,
      payloadForSave.data,
      {
        eventType: resolvedEventType || classification.event_type,
        collectClassifications: classifications
      }
    );
    payloadForSave.mergeApplied = true;
    payloadForSave.mergeClassifications = classifications;
  }

  const conversionReview = buildConversionReview({
    conversionRequired,
    draftSource,
    pdfExtraction,
    aiConvert,
    documentAnalysis: pdfExtraction.ok ? documentAnalysis : null,
    automationReasons: automationDraft.reasons,
    contentValidation,
    prepReadiness
  });
  if (conversionReview.status === CONVERSION_STATUS.FAILED) {
    conversionRequired = true;
  }
  if (conversionReview.status !== CONVERSION_STATUS.CONVERTED) {
    automationWarnings.push({
      code: `CONVERSION_${conversionReview.status}`,
      message: conversionReview.message,
      missingFields: conversionReview.missingFields
    });
  }
  payloadForSave.conversionReview = conversionReview;

  payloadForSave.conversionRequired = conversionRequired;
  payloadForSave.validation = {
    ...legacyValidation,
    status: contentValidation.status,
    unsafeAutoBind: contentValidation.unsafeAutoBind,
    problems: contentValidation.problems,
    warnings: contentValidation.warnings
  };
  payloadForSave.extractionQuality = extractionQuality;
  payloadForSave.classification = classification;
  payloadForSave.draftSource = draftSource;
  payloadForSave.automationReview = automationReview;
  if (documentAnalysis) {
    payloadForSave.documentIntelligence = summarizeAnalysis(documentAnalysis);
  }
  payloadForSave.mergeContext = mergeContext;
  payloadForSave.generatorMode = mergeContext.generatorMode;
  payloadForSave.canonicalPage = mergeContext.canonicalPage;
  if (conversionRequired) {
    payloadForSave.conversionError = {
      pdfExtraction: {
        ok: pdfExtraction.ok,
        reason: pdfExtraction.reason,
        message: pdfExtraction.message,
        extractionQuality
      },
      aiConvert,
      automation: { draftSource, reasons: automationDraft.reasons }
    };
  }

  let existingDraftId;
  const numericUpdateId = Number(updateId != null ? updateId : payload.updateId);
  if (
    Number.isFinite(numericUpdateId) &&
    numericUpdateId > 0 &&
    typeof generatorDraftService.findUnpublishedDraftByUpdateId === "function"
  ) {
    try {
      const existingByUpdate = await generatorDraftService.findUnpublishedDraftByUpdateId(numericUpdateId);
      if (existingByUpdate && existingByUpdate.id && String(existingByUpdate.status) === "draft") {
        existingDraftId = existingByUpdate.id;
      }
    } catch (err) {
      logger.warn("production-runtime: update-keyed draft lookup failed; continuing", {
        message: err && err.message ? err.message : String(err)
      });
    }
  }

  // One active unpublished draft per recruitment + event occurrence when updateId reuse misses.
  if (
    !existingDraftId &&
    recruitmentId &&
    recruitmentEventId &&
    typeof generatorDraftService.findUnpublishedDraftForEventOccurrence === "function"
  ) {
    try {
      const existingByEvent = await generatorDraftService.findUnpublishedDraftForEventOccurrence({
        recruitmentId,
        recruitmentEventId
      });
      if (existingByEvent && existingByEvent.id && String(existingByEvent.status) === "draft") {
        existingDraftId = existingByEvent.id;
      }
    } catch (err) {
      logger.warn("production-runtime: event-occurrence draft lookup failed; continuing", {
        message: err && err.message ? err.message : String(err)
      });
    }
  }

  let draft = await generatorDraftService.saveDraft({
    id: existingDraftId,
    payload: payloadForSave,
    recruitmentId,
    recruitmentEventId
  });

  // Audited bind under a system actor; a draft bound to another recruitment is never moved
  // (no reason is supplied, so the rebind is refused and recorded).
  if (
    recruitmentId &&
    (draft.recruitment_id == null || Number(draft.recruitment_id) !== Number(recruitmentId))
  ) {
    try {
      if (typeof generatorDraftService.bindDraftRecruitmentLinkage !== "function") {
        throw new Error("audited draft binding is unavailable");
      }
      await generatorDraftService.bindDraftRecruitmentLinkage(
        draft.id,
        { recruitmentId, recruitmentEventId },
        systemAuditContext("production_runtime.draft_binding")
      );
      const rebound = await generatorDraftService.getDraftById(draft.id);
      if (rebound) draft = rebound;
    } catch (err) {
      logger.warn("production-runtime: draft recruitment binding failed", {
        draftId: draft.id,
        code: err && err.code,
        message: err.message
      });
    }
  }

  const analysisStorage = documentAnalysis
    ? {
        versions: documentAnalysis.versions,
        documentHash: documentAnalysis.documentHash,
        sourcePdfUrl: documentAnalysis.sourcePdfUrl,
        extraction: documentAnalysis.extraction,
        classification: documentAnalysis.classification,
        identity: documentAnalysis.identity,
        identityConflicts: documentAnalysis.identityConflicts,
        matching: documentAnalysis.matching,
        documentEvidence: documentAnalysis.documentEvidence,
        persistence: {
          decision: documentAnalysis.persistence.decision,
          reason: documentAnalysis.persistence.reason
        },
        facts: documentAnalysis.facts,
        validation: documentAnalysis.validation,
        ai: documentAnalysis.ai,
        prepass: documentAnalysis.prepass,
        draftRenderedFrom: documentAnalysis.draft.renderedFrom,
        draftSource
      }
    : null;
  await defaultService.draft.upsertExtended(draft.id, {
    generator_payload: payloadForSave,
    structured_output: analysisStorage
      ? { ...(workflowResult?.draftPreview || {}), documentIntelligence: analysisStorage }
      : workflowResult?.draftPreview || {},
    difference_report:
      documentAnalysis && documentAnalysis.diff
        ? { ...documentAnalysis.diff, source: "document_intelligence_fact_diff" }
        : workflowResult?.difference || { changes: [] },
    confidence: documentAnalysis
      ? {
          ...(workflowResult?.intelligenceResult?.confidence || {}),
          classification: documentAnalysis.classification.confidence,
          matchLevel: documentAnalysis.matching.matchLevel,
          extractionReliable: documentAnalysis.extraction.reliable
        }
      : workflowResult?.intelligenceResult?.confidence || {},
    validation: contentValidation || workflowResult?.validation || {},
    warnings: [
      ...(workflowResult?.intelligenceResult?.reviewFlags || []),
      ...(documentAnalysis ? documentAnalysis.validation.problems.concat(documentAnalysis.validation.warnings) : []),
      ...automationWarnings
    ]
  });

  return {
    skipped: false,
    draftId: draft.id,
    draft,
    pdfExtraction,
    aiConvert,
    conversionRequired,
    conversionReview,
    contentValidation,
    extractionQuality,
    mergeContext,
    classification,
    draftSource,
    automationReview,
    automationWarnings,
    reused: Boolean(existingDraftId)
  };
}

async function persistWorkflow({ workflowResult, recruitmentId, updateId }) {
  const recruitmentKey = recruitmentId != null ? recruitmentId : "none";
  const workflowKey = `recruitment:${recruitmentKey}:update:${updateId || "unknown"}`;
  const existing = await defaultService.workflow.getByKey(workflowKey);
  const currentState = workflowResult?.workflowState || "detected";
  const failureRecovery = workflowResult?.failureRecovery || {};

  if (!existing) {
    return defaultService.workflow.createWorkflow({
      workflow_key: workflowKey,
      workflow_version: 1,
      current_state: currentState,
      retry_count: failureRecovery.retryCount || 0,
      failure_reason: failureRecovery.reason || null,
      rollback_point: failureRecovery.rollbackState || null,
      state_json: {
        recruitmentId,
        updateId,
        workflowStateMachine: workflowResult?.workflowStateMachine || null
      },
      history_json: [
        {
          state: currentState,
          at: new Date().toISOString(),
          event: "workflow_created"
        }
      ],
      started_at: new Date().toISOString()
    });
  }

  return defaultService.workflow.updateWorkflow(
    workflowKey,
    {
      current_state: currentState,
      retry_count: failureRecovery.retryCount || existing.retry_count || 0,
      failure_reason: failureRecovery.reason || existing.failure_reason,
      rollback_point: failureRecovery.rollbackState || existing.rollback_point,
      state_json: {
        ...(existing.state_json || {}),
        recruitmentId,
        updateId,
        workflowStateMachine: workflowResult?.workflowStateMachine || null
      },
      history_entry: {
        state: currentState,
        at: new Date().toISOString(),
        event: "workflow_transition"
      },
      lock_version: existing.lock_version
    },
    { changeSummary: `Transition to ${currentState}` }
  );
}

function buildBoundReviewItem({ detection, workflowResult, recruitmentId, notice }) {
  const detectedItem =
    detection && detection.reviewItem && typeof detection.reviewItem === "object"
      ? detection.reviewItem
      : {};
  return {
    ...detectedItem,
    recruitmentId:
      detectedItem.recruitmentId ||
      detectedItem.recruitment_id ||
      recruitmentId ||
      null,
    eventType: detectedItem.eventType || detection?.eventType || "notification",
    matchResult:
      detectedItem.matchResult &&
      typeof detectedItem.matchResult === "object" &&
      !Array.isArray(detectedItem.matchResult)
        ? detectedItem.matchResult
        : null,
    confidence:
      detectedItem.confidence ||
      workflowResult?.intelligenceResult?.confidence?.level ||
      "medium",
    sourceUrl: detectedItem.sourceUrl || detectedItem.source_url || notice?.url || null,
    title: detectedItem.title || notice?.title || "Recruitment review"
  };
}

function buildReviewWarnings({ workflowResult, documentAnalysis, automationWarnings = [] }) {
  const docValidation = documentAnalysis && documentAnalysis.validation ? documentAnalysis.validation : null;
  return [
    ...(workflowResult?.intelligenceResult?.reviewFlags || []),
    ...(docValidation ? docValidation.problems.concat(docValidation.warnings) : []),
    ...automationWarnings
  ];
}

/** Draft-related review metadata that a later run for the same update may refresh. */
const REVIEW_DRAFT_STATE_KEYS = Object.freeze([
  "draftMissing",
  "draftFailure",
  "conversionRequired",
  "conversionError",
  "conversionReview",
  "draftSource",
  "automationReview",
  "contentValidation",
  "extractionQuality",
  "classification",
  "mergeContext",
  "generatorMode",
  "canonicalPage"
]);

/**
 * Reused review for the same update: when this run saved a draft, link it to the existing item and
 * replace stale draft/failure metadata. Matching fields and human decisions are left untouched.
 * Ownership checks live in recruitmentReviewService.linkReviewItemDraft; a refusal keeps the item as-is.
 */
async function refreshReusedReview({ existing, updateId, draftId, lifecycle, warnings }) {
  const unchanged = { ...existing, reused: true };
  const processor =
    existing.processor_output && typeof existing.processor_output === "object" ? existing.processor_output : {};
  const processorPatch = {};
  for (const key of REVIEW_DRAFT_STATE_KEYS) {
    if (lifecycle && lifecycle[key] !== undefined) processorPatch[key] = lifecycle[key];
  }
  if (!draftId && updateId && lifecycle && lifecycle.draftMissing === true) {
    return recordRepeatedDraftFailure({ existing, updateId, processor, processorPatch, warnings, unchanged });
  }
  if (!draftId || !updateId || typeof recruitmentReviewService.linkReviewItemDraft !== "function") {
    return unchanged;
  }
  processorPatch.draftMissing = false;
  processorPatch.draftFailure = null;
  const at = new Date().toISOString();
  const historyEntry = {
    at,
    event: processor.draftId ? "draft_metadata_refreshed" : "draft_linked_after_retry",
    draftId: Number(draftId),
    previousDraftMissing: processor.draftMissing === true,
    previousDraftFailure: processor.draftFailure || null,
    previousConversionStatus: (processor.conversionReview && processor.conversionReview.status) || null,
    conversionStatus: (processorPatch.conversionReview && processorPatch.conversionReview.status) || null
  };

  let linked;
  try {
    linked = await recruitmentReviewService.linkReviewItemDraft(existing.id, {
      updateId,
      draftId,
      processorPatch,
      historyEntry,
      releaseDraftMissingHold: !(lifecycle && lifecycle.needsMatching),
      audit: systemAuditContext("production_runtime.review_draft_link")
    });
  } catch (err) {
    logger.warn("production-runtime: draft link to existing review refused", {
      reviewId: existing.id,
      draftId,
      code: err && err.code ? err.code : null,
      message: err && err.message ? err.message : String(err)
    });
    return unchanged;
  }
  if (!linked) return unchanged;

  await defaultService.reviewQueue
    .upsertExtended(existing.id, { warnings, history_entry: { at, event: historyEntry.event, draftId: Number(draftId) } })
    .catch((err) => {
      logger.warn("production-runtime: review history refresh failed", { message: err && err.message ? err.message : String(err) });
    });

  return { ...linked, reused: true, draftLinked: !processor.draftId };
}

/**
 * Same update, again no draft: keep the one review item and record this attempt's failure in its
 * reviewer-only metadata (draftFailure, conversionReview, draftHistory). Refusals keep the item as-is.
 */
async function recordRepeatedDraftFailure({ existing, updateId, processor, processorPatch, warnings, unchanged }) {
  if (typeof recruitmentReviewService.recordReviewItemDraftFailure !== "function") return unchanged;
  const at = new Date().toISOString();
  const historyEntry = {
    at,
    event: "draft_retry_failed",
    previousDraftFailure: processor.draftFailure || null,
    draftFailure: processorPatch.draftFailure || null,
    conversionStatus: (processorPatch.conversionReview && processorPatch.conversionReview.status) || null
  };
  let recorded;
  try {
    recorded = await recruitmentReviewService.recordReviewItemDraftFailure(existing.id, { updateId, processorPatch, historyEntry });
  } catch (err) {
    logger.warn("production-runtime: repeated draft failure not recorded on existing review", {
      reviewId: existing.id,
      code: err && err.code ? err.code : null,
      message: err && err.message ? err.message : String(err)
    });
    return unchanged;
  }
  if (!recorded) return unchanged;
  await defaultService.reviewQueue
    .upsertExtended(existing.id, { warnings, history_entry: { at, event: historyEntry.event } })
    .catch((err) => {
      logger.warn("production-runtime: review history refresh failed", { message: err && err.message ? err.message : String(err) });
    });
  return { ...recorded, reused: true, failureRecorded: true };
}

async function persistReviewQueue({
  pipelineOutcome,
  workflowResult,
  recruitmentId,
  notice,
  updateId,
  draftId = null,
  lifecycle = null,
  documentAnalysis = null,
  automationWarnings = []
}) {
  const inputLifecycle = lifecycle && typeof lifecycle === "object" ? lifecycle : null;
  const detection = pipelineOutcome.skipped || pipelineOutcome.failed ? null : pipelineOutcome.result;
  const reviewItem = buildBoundReviewItem({
    detection,
    workflowResult,
    recruitmentId,
    notice
  });

  let existingReview = null;
  if (typeof recruitmentReviewService.getReviewItemByUpdateId === "function" && updateId) {
    try {
      const existingByUpdate = await recruitmentReviewService.getReviewItemByUpdateId(updateId);
      if (existingByUpdate && existingByUpdate.id) existingReview = existingByUpdate;
    } catch (err) {
      logger.warn("production-runtime: update-keyed review lookup failed; continuing", {
        message: err && err.message ? err.message : String(err)
      });
    }
  }

  // A review held as needs_matching (including a missing-draft hold) must be found too.
  if (!existingReview && typeof recruitmentReviewService.listReviewItems === "function" && updateId) {
    for (const status of ["pending", "needs_matching"]) {
      try {
        const listed = await recruitmentReviewService.listReviewItems({
          update_id: updateId,
          status,
          page: 1,
          limit: 50
        });
        const rows = listed && Array.isArray(listed.data) ? listed.data : [];
        const match = rows.find((row) => {
          if (!row) return false;
          const rowUpdate = row.update_id != null ? row.update_id : row.updateId;
          return rowUpdate != null && Number(rowUpdate) === Number(updateId);
        });
        if (match && match.id) {
          existingReview = match;
          break;
        }
      } catch (err) {
        logger.warn("production-runtime: existing review lookup failed; continuing", {
          status,
          message: err && err.message ? err.message : String(err)
        });
      }
    }
  }

  if (existingReview) {
    return refreshReusedReview({
      existing: existingReview,
      updateId,
      draftId,
      lifecycle: inputLifecycle,
      warnings: buildReviewWarnings({ workflowResult, documentAnalysis, automationWarnings })
    });
  }

  const draftMissing = Boolean(inputLifecycle && inputLifecycle.draftMissing === true);
  const saved = await recruitmentReviewService.saveReviewItem({
    audit: systemAuditContext("production_runtime.review_queue"),
    reviewItem,
    updateId,
    rawNotice: notice,
    processorOutput: {
      ...(draftId ? { draftId } : {}),
      ...(inputLifecycle || {})
    },
    status: (inputLifecycle && inputLifecycle.needsMatching) || draftMissing ? "needs_matching" : undefined,
    needsMatching: inputLifecycle && inputLifecycle.needsMatching ? inputLifecycle.needsMatching : null,
    lifecycle: inputLifecycle || null,
    matchResult: reviewItem.matchResult
  });

  const docValidation = documentAnalysis && documentAnalysis.validation ? documentAnalysis.validation : null;
  await defaultService.reviewQueue.upsertExtended(saved.id, {
    priority:
      docValidation && docValidation.problems.length
        ? "high"
        : workflowResult?.reviewQueue?.priority || "normal",
    confidence_detail: documentAnalysis
      ? {
          ...(workflowResult?.intelligenceResult?.confidence || {}),
          documentType: documentAnalysis.classification.documentType,
          classification: documentAnalysis.classification.confidence,
          matchLevel: documentAnalysis.matching.matchLevel,
          extractionReliable: documentAnalysis.extraction.reliable,
          factsSource: documentAnalysis.facts.source
        }
      : workflowResult?.intelligenceResult?.confidence || {},
    risk:
      docValidation && docValidation.problems.length
        ? { level: "high", score: Math.min(100, 40 + docValidation.problems.length * 10), reasons: docValidation.problems.map((p) => p.code) }
        : workflowResult?.reviewQueue?.risk || { level: "low", score: 0 },
    warnings: buildReviewWarnings({ workflowResult, documentAnalysis, automationWarnings }),
    recommendation: {
      action: "manual_review",
      rationale:
        (documentAnalysis && documentAnalysis.persistence && documentAnalysis.persistence.reason) ||
        workflowResult?.approvalWorkflow?.decision ||
        "MANUAL_REVIEW_REQUIRED"
    },
    history_entry: {
      at: new Date().toISOString(),
      event: "queued_for_review"
    }
  });

  return { ...saved, reused: false };
}

async function persistAuditAndMetrics({ workflowResult, recruitmentId, draftId, reviewId, workflowKey }) {
  await defaultService.audit.recordEvent({
    category: "workflow",
    eventType: "production_runtime",
    entityType: "recruitment",
    entityId: recruitmentId,
    action: "pipeline_completed",
    actor: "siteWorker",
    detail: {
      draftId,
      reviewId,
      workflowKey,
      workflowState: workflowResult?.workflowState || null
    }
  });

  const metricDate = new Date().toISOString().slice(0, 10);
  const department =
    workflowResult?.recruitmentObject?.department ||
    workflowResult?.intelligenceResult?.recruitmentObject?.department ||
    "UNKNOWN";

  await defaultService.metrics.upsertMetric({
    metricDate,
    metricType: METRIC_TYPES.WORKFLOW,
    dimension: "department",
    dimensionValue: department,
    value: workflowResult?.metrics || { processed: 1 }
  });

  await defaultService.metrics.upsertMetric({
    metricDate,
    metricType: METRIC_TYPES.REVIEW,
    dimension: "queue",
    dimensionValue: "pending",
    value: { count: 1, reviewId }
  });
}

function asPlainTelegramText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function formatTelegramReviewMessage({
  workflowResult,
  notice,
  recruitmentId,
  draftId,
  reviewId
} = {}) {
  const review = workflowResult?.telegramReview || {};
  const base =
    asPlainTelegramText(review.text) ||
    asPlainTelegramText(review.message) ||
    [
      "Recruitment automation review required",
      `Recruitment: ${workflowResult?.recruitmentObject?.recruitmentName || notice?.title || "Unknown"}`,
      `State: ${workflowResult?.workflowState || "detected"}`,
      "Manual review required — publishing remains disabled."
    ].join("\n");

  const extras = [
    notice?.title ? `Update: ${notice.title}` : "",
    recruitmentId ? `Recruitment id: ${recruitmentId}` : "",
    draftId ? `Draft id: ${draftId}` : "",
    reviewId ? `Review item id: ${reviewId}` : "",
    "AUTO_PUBLISH remains disabled."
  ].filter(Boolean);

  return `${base}\n${extras.join("\n")}`.trim();
}

async function deliverTelegramReview({
  flags,
  workflowResult,
  notice,
  recruitmentId,
  draftId,
  reviewId
}) {
  if (flags.NOTIFICATION_GATEWAY_ENABLED !== true || flags.TELEGRAM_DELIVERY_ENABLED !== true) {
    return { delivered: false, status: "disabled", reason: "notification_flags_off" };
  }

  const message = formatTelegramReviewMessage({
    workflowResult,
    notice,
    recruitmentId,
    draftId,
    reviewId
  });

  return notificationGateway.sendNotification({
    channel: notificationGateway.CHANNELS.TELEGRAM,
    payload: { message },
    meta: { source: "productionRuntime" }
  });
}

async function lookupPageCandidatesSafe(notice) {
  try {
    const { lookupPageCandidatesForRuntime } = require("../../../services/pageCandidateLookup.service");
    const pageLookup = await lookupPageCandidatesForRuntime({ notice });
    return Array.isArray(pageLookup && pageLookup.candidates) ? pageLookup.candidates : [];
  } catch (err) {
    logger.warn("production-runtime: page candidate lookup failed", {
      message: err && err.message ? err.message : String(err)
    });
    return [];
  }
}

async function storeIncomingDocumentHash(updateId, documentHash) {
  if (!updateId || !documentHash) return;
  try {
    const updatesRepository = require("../../../services/updates/updates.repository");
    if (typeof updatesRepository.storeDocumentHash === "function") {
      await updatesRepository.storeDocumentHash(updateId, documentHash);
    }
  } catch (err) {
    logger.warn("production-runtime: document hash store failed", {
      message: err && err.message ? err.message : String(err)
    });
  }
}

async function insertRevisionUpdateRow({ siteId, title, link, supersedesUpdateId, documentHash }) {
  const updatesRepository = require("../../../services/updates/updates.repository");
  if (typeof updatesRepository.insertDetectedUpdate !== "function") {
    return null;
  }
  return updatesRepository.insertDetectedUpdate({
    siteId,
    title,
    link,
    documentHash,
    supersedesUpdateId
  });
}

function buildLifecycleReviewPayload({
  notice,
  updateId,
  eventType,
  evaluation,
  persistence
}) {
  const needsMatching = persistence && persistence.decision === PERSISTENCE_DECISIONS.NEEDS_MATCHING;
  const candidates = (evaluation && Array.isArray(evaluation.candidates) ? evaluation.candidates : []).map(
    (entry) => ({
      kind: entry.kind,
      id: entry.id,
      recruitmentId: entry.recruitmentId,
      title: entry.title,
      slug: entry.slug,
      advertisement_no: entry.advertisement_no,
      department: entry.department,
      status: entry.status,
      level: entry.level,
      score: entry.score
    })
  );
  return {
    matchLevel: evaluation && evaluation.matchLevel,
    persistenceDecision: persistence && persistence.decision,
    persistenceReason: persistence && persistence.reason,
    publishPolicy: resolvePublishPolicy(eventType),
    candidates,
    needsMatching: needsMatching
      ? {
          updateId,
          title: notice && notice.title ? notice.title : null,
          source: notice && (notice.url || notice.sourceUrl) ? notice.url || notice.sourceUrl : null,
          eventType,
          candidateRecruitments: candidates.filter((row) => row.kind === "recruitment"),
          candidatePages: candidates.filter((row) => row.kind === "page"),
          confidence: evaluation && evaluation.matchLevel,
          reason: persistence && persistence.reason,
          recommendedAction: "human_match"
        }
      : null
  };
}

/**
 * Execute the full production detection pipeline for a monitored update.
 */
async function runProductionDetectionPipeline({
  notice,
  updateId = null,
  candidateRecruitments = [],
  candidatePages = null,
  monitoredSite = null,
  lookupSummary = null,
  revisionCheck = false,
  existingDocumentHash = null,
  existingSiteId = null,
  lookupCandidates = null
} = {}) {
  const flags = getAutomationFlags();

  if (!isProductionRuntimeEnabled()) {
    return {
      skipped: true,
      reason: "production_runtime_disabled",
      flags: {
        recruitmentPipeline: isRecruitmentPipelineEnabled(),
        recruitmentPipelineFlag: flags.RECRUITMENT_PIPELINE_ENABLED
      }
    };
  }

  const startedAt = Date.now();
  const pageCandidates = Array.isArray(candidatePages)
    ? candidatePages
    : await lookupPageCandidatesSafe(notice);
  // Title-only evaluation: legacy fallback only, never used when the official document was analysed.
  const matchEvaluation = evaluateLifecycleMatch({
    notice,
    recruitmentCandidates: candidateRecruitments,
    pageCandidates
  });

  // Official document is downloaded + extracted exactly once per run.
  const prefetched = await prefetchOfficialDocument({ notice, updateId, monitoredSite });
  const prefetchedHash =
    prefetched.ok && prefetched.extracted && prefetched.extracted.documentHash
      ? prefetched.extracted.documentHash
      : null;
  if (!prefetched.ok) {
    logger.warn("production-runtime: official document extraction failed", {
      updateId,
      reason: prefetched.reason,
      message: prefetched.message
    });
  }

  let workingUpdateId = updateId;
  let revision = null;
  if (revisionCheck && updateId) {
    const incomingHash = prefetchedHash;
    revision = evaluateDocumentRevision({
      existingHash: existingDocumentHash,
      incomingHash,
      existingUpdateId: updateId
    });

    if (revision.action === "reuse_duplicate") {
      let existingDraft = null;
      let existingReview = null;
      try {
        existingDraft = await generatorDraftService.findUnpublishedDraftByUpdateId(updateId);
      } catch {
        existingDraft = null;
      }
      try {
        existingReview = await recruitmentReviewService.getReviewItemByUpdateId(updateId);
      } catch {
        existingReview = null;
      }
      if (existingDraft && existingReview) {
        await storeIncomingDocumentHash(updateId, incomingHash);
        return {
          skipped: false,
          success: true,
          duplicate: true,
          revision,
          processingTimeMs: Date.now() - startedAt,
          recruitmentId: existingDraft.recruitment_id || existingReview.recruitment_id || null,
          recruitmentCreated: false,
          draft: { skipped: false, draftId: existingDraft.id, reused: true },
          review: { ...existingReview, reused: true },
          telegram: { delivered: false, status: "skipped_duplicate", reason: "same_document_hash" },
          publishingBlocked: flags.AUTO_PUBLISH_ENABLED !== true
        };
      }
    }

    if (revision.action === "store_hash_on_existing") {
      await storeIncomingDocumentHash(updateId, incomingHash);
    }

    if (revision.action === "revision_new_update") {
      try {
        const newUpdateId = await insertRevisionUpdateRow({
          siteId: existingSiteId || (monitoredSite && monitoredSite.id) || null,
          title: (notice && notice.title) || "Official update",
          link: (notice && (notice.url || notice.link)) || "",
          supersedesUpdateId: updateId,
          documentHash: incomingHash
        });
        if (newUpdateId) {
          workingUpdateId = newUpdateId;
        }
      } catch (err) {
        logger.warn("production-runtime: revision update insert failed", {
          message: err && err.message ? err.message : String(err)
        });
      }
    }
  }

  let documentAnalysis = null;
  let documentUnavailable = null;
  if (prefetched.ok) {
    try {
      documentAnalysis = await analyzeOfficialDocument({
        notice,
        extraction: prefetched.extracted,
        sourcePdfUrl: prefetched.extracted.sourceUrl || null,
        documentHash: prefetchedHash,
        monitoredSite,
        candidateRecruitments,
        pageCandidates,
        lookupCandidates: lookupCandidates || lookupCandidatesByDocumentIdentity,
        loadExistingFacts: loadExistingVerifiedFacts
      });
    } catch (analysisErr) {
      logger.warn("production-runtime: document analysis failed", {
        updateId: workingUpdateId,
        message: analysisErr && analysisErr.message ? analysisErr.message : String(analysisErr)
      });
      documentUnavailable = { reason: "analysis_failed" };
    }
  } else {
    documentUnavailable = { reason: String(prefetched.reason || "extract_failed").toLowerCase() };
  }

  const pipelineOutcome = runRecruitmentPipeline({
    notice,
    candidateRecruitments,
    isEnabled: true,
    updateId: workingUpdateId
  });

  if (pipelineOutcome.skipped) {
    return { skipped: true, reason: pipelineOutcome.reason || "pipeline_skipped", pipelineOutcome, revision };
  }

  if (pipelineOutcome.failed) {
    logger.warn("production-runtime: detection failed", {
      updateId: workingUpdateId,
      message: pipelineOutcome.error?.message
    });
    await defaultService.audit.recordEvent({
      category: "errors",
      eventType: "detection_failed",
      entityType: "update",
      entityId: workingUpdateId,
      action: "pipeline_detection_failed",
      actor: "siteWorker",
      status: "error",
      detail: { message: pipelineOutcome.error?.message || "unknown" }
    });
    return { skipped: false, failed: true, pipelineOutcome, revision };
  }

  const workflowResult = await runProductionAutomationWorkflow({
    notification: notice,
    existingRecruitments: candidateRecruitments,
    sourceSearchResults: lookupSummary ? [{ summary: lookupSummary }] : [],
    updateId: workingUpdateId,
    monitoredSite
  });

  let recruitmentRecord;
  try {
    recruitmentRecord = await resolveRecruitmentRecord({
      pipelineOutcome,
      workflowResult,
      notice,
      candidateRecruitments,
      candidatePages: pageCandidates,
      matchEvaluation,
      documentAnalysis,
      documentUnavailable
    });
  } catch (persistErr) {
    logger.error("production-runtime: recruitment persistence failed", {
      updateId: workingUpdateId,
      message: persistErr.message
    });
    return {
      skipped: false,
      failed: true,
      stage: "recruitment_persistence",
      error: persistErr,
      pipelineOutcome,
      revision
    };
  }

  const detection = pipelineOutcome.skipped || pipelineOutcome.failed ? null : pipelineOutcome.result;
  const eventType = documentAnalysis
    ? documentAnalysis.classification.eventType
    : resolveEventStageForPersistence(detection, workflowResult && workflowResult.recruitmentObject);

  const draftResult = await persistDraft({
    flags,
    workflowResult,
    recruitmentId: recruitmentRecord.recruitmentId,
    recruitmentEventId: null,
    notice,
    monitoredSite,
    updateId: workingUpdateId,
    requireAcceptedConvert: true,
    eventType,
    matchEvaluation: recruitmentRecord.evaluation || matchEvaluation,
    linkedPages: pageCandidates,
    recruitmentRow: recruitmentRecord.row || null,
    documentAnalysis,
    prefetchedExtraction: prefetched
  }).catch((err) => ({ skipped: true, reason: "draft_error", error: err.message }));

  const incomingHash =
    draftResult && draftResult.pdfExtraction && draftResult.pdfExtraction.documentHash
      ? draftResult.pdfExtraction.documentHash
      : prefetchedHash;
  await storeIncomingDocumentHash(workingUpdateId, incomingHash);

  const workflowRow = await persistWorkflow({
    workflowResult,
    recruitmentId: recruitmentRecord.recruitmentId,
    updateId: workingUpdateId
  }).catch((err) => {
    logger.warn("production-runtime: workflow persistence failed", { message: err.message });
    return null;
  });

  const lifecyclePayload = buildLifecycleReviewPayload({
    notice,
    updateId: workingUpdateId,
    eventType,
    evaluation: recruitmentRecord.evaluation || matchEvaluation,
    persistence: recruitmentRecord.persistence
  });

  let reviewRow = null;
  const draftReady = Boolean(draftResult && draftResult.skipped !== true && draftResult.draftId);
  const needsMatching =
    recruitmentRecord.persistence &&
    recruitmentRecord.persistence.decision === PERSISTENCE_DECISIONS.NEEDS_MATCHING;
  // Review Center must never disappear because AI conversion failed.
  const shouldEnqueueReview = draftReady || needsMatching || Boolean(workingUpdateId);
  if (!shouldEnqueueReview) {
    logger.warn("production-runtime: review skipped — no draft/update context", {
      updateId: workingUpdateId,
      draftReason:
        draftResult && (draftResult.reason || draftResult.error)
          ? draftResult.reason || draftResult.error
          : "draft_missing"
    });
  } else {
    try {
      const draftFailure = draftReady
        ? null
        : {
            reason: (draftResult && draftResult.reason) || "draft_missing",
            error: (draftResult && draftResult.error) || null
          };
      const conversionRequired = Boolean(draftResult && draftResult.conversionRequired) || !draftReady;
      const conversionReview =
        (draftResult && draftResult.conversionReview) ||
        (draftReady ? null : buildMissingDraftConversionReview(draftFailure));
      const enrichedLifecycle = {
        ...lifecyclePayload,
        conversionRequired,
        conversionError: conversionRequired
          ? {
              pdf: (draftResult && draftResult.pdfExtraction) || null,
              ai: (draftResult && draftResult.aiConvert) || null,
              ...(draftFailure ? { draft: draftFailure } : {})
            }
          : null,
        contentValidation: (draftResult && draftResult.contentValidation) || null,
        extractionQuality: (draftResult && draftResult.extractionQuality) || null,
        classification: (draftResult && draftResult.classification) || null,
        mergeContext: (draftResult && draftResult.mergeContext) || null,
        generatorMode:
          (draftResult && draftResult.mergeContext && draftResult.mergeContext.generatorMode) ||
          null,
        canonicalPage:
          (draftResult && draftResult.mergeContext && draftResult.mergeContext.canonicalPage) ||
          null,
        draftMissing: !draftReady,
        draftFailure,
        conversionReview,
        draftSource: (draftResult && draftResult.draftSource) || null,
        automationReview: (draftResult && draftResult.automationReview) || null,
        documentIntelligence: documentAnalysis ? summarizeAnalysis(documentAnalysis) : null,
        documentUnavailable
      };
      reviewRow = await persistReviewQueue({
        pipelineOutcome,
        workflowResult,
        recruitmentId: recruitmentRecord.recruitmentId,
        notice,
        updateId: workingUpdateId,
        draftId: draftResult && draftResult.draftId ? draftResult.draftId : null,
        lifecycle: enrichedLifecycle,
        documentAnalysis,
        automationWarnings: draftReady
          ? (draftResult && draftResult.automationWarnings) || []
          : [{ code: "DRAFT_MISSING", message: conversionReview.message, reason: draftFailure.reason }]
      });
    } catch (reviewErr) {
      logger.warn("production-runtime: review queue persistence failed", { message: reviewErr.message });
    }
  }

  if (
    recruitmentRecord.recruitmentId &&
    canAutoAttach(recruitmentRecord.matchLevel) &&
    recruitmentRecord.persistence &&
    recruitmentRecord.persistence.decision === PERSISTENCE_DECISIONS.ATTACH
  ) {
    try {
      const recruitmentLifecycleService = require("../../../services/recruitmentLifecycle.service");
      await recruitmentLifecycleService.persistStrongMatchLinkage({
        updateId: workingUpdateId,
        recruitmentId: recruitmentRecord.recruitmentId,
        eventType,
        draftId: draftResult && draftResult.draftId,
        reviewId: reviewRow && reviewRow.id,
        revision: Boolean(revision && revision.action === "revision_new_update"),
        audit: systemAuditContext("production_runtime.strong_match")
      });
    } catch (linkErr) {
      logger.warn("production-runtime: strong-match linkage failed", {
        message: linkErr && linkErr.message ? linkErr.message : String(linkErr)
      });
    }
  }

  await persistAuditAndMetrics({
    workflowResult,
    recruitmentId: recruitmentRecord.recruitmentId,
    draftId: draftResult.draftId || null,
    reviewId: reviewRow?.id || null,
    workflowKey: workflowRow?.workflow_key || null
  }).catch((err) => {
    logger.warn("production-runtime: audit/metrics persistence failed", { message: err.message });
  });

  const telegramResult = !reviewRow
    ? {
        delivered: false,
        status: "skipped",
        reason: draftReady ? "review_missing" : "review_not_created"
      }
    : reviewRow.reused
      ? {
          delivered: false,
          status: "skipped_duplicate",
          reason: "review_reused"
        }
      : await deliverTelegramReview({
          flags,
          workflowResult,
          notice,
          recruitmentId: recruitmentRecord.recruitmentId,
          draftId: draftResult.draftId || null,
          reviewId: reviewRow.id || null
        });

  return {
    skipped: false,
    success: true,
    processingTimeMs: Date.now() - startedAt,
    pipelineOutcome,
    workflowResult,
    recruitmentId: recruitmentRecord.recruitmentId,
    recruitmentCreated: recruitmentRecord.created,
    matchLevel: recruitmentRecord.matchLevel,
    persistenceDecision:
      recruitmentRecord.persistence && recruitmentRecord.persistence.decision
        ? recruitmentRecord.persistence.decision
        : null,
    documentIntelligence: documentAnalysis ? summarizeAnalysis(documentAnalysis) : null,
    documentUnavailable,
    revision,
    updateId: workingUpdateId,
    draft: draftResult,
    workflow: workflowRow,
    review: reviewRow,
    telegram: telegramResult,
    publishingBlocked: flags.AUTO_PUBLISH_ENABLED !== true
  };
}

module.exports = {
  isProductionRuntimeEnabled,
  runProductionDetectionPipeline,
  persistDraft,
  persistReviewQueue,
  seedPublisherDraftPayload,
  buildConversionReview,
  buildMissingDraftConversionReview,
  CONVERSION_STATUS,
  mapEventStageToRecruitmentLifecycleState,
  resolveEventStageForPersistence,
  buildBoundReviewItem,
  formatTelegramReviewMessage,
  deliverTelegramReview,
  canonicalPagesForMerge
};
