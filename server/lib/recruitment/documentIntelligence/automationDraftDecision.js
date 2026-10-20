"use strict";

/**
 * Decides which verified draft (if any) the automation path may persist for a
 * document analysis. Never falls back to free-text AI conversion.
 *
 *   structured AI call 2 ok              → structured_verified
 *   call 2 failed/unavailable, enough
 *   grounded deterministic facts         → deterministic_verified_fallback
 *   grounded facts, required fields
 *   absent from the document             → deterministic_partial + review required
 *   otherwise                            → sparse_seed + review required
 *
 * Every outcome is human-review-only.
 */

const { DOCUMENT_TYPES } = require("./documentClassifier");
const { fieldKind } = require("./aiSchemas");
const { DRAFT_SOURCES, AUTOMATION_REASONS } = require("./draftSources");
const { UNAVAILABLE_SKIP } = require("./aiProvider");

const MIN_REQUIRED_GROUPS = Object.freeze({ [DOCUMENT_TYPES.NEW_RECRUITMENT]: 2 });

function present(f) {
  return Boolean(f && f.value != null && String(f.value).trim());
}

/** Count verified non-link data points (links alone never make a draft). */
function countVerifiedData(verified) {
  let count = 0;
  for (const [name, v] of Object.entries(verified || {})) {
    if (name === "warnings") continue;
    if (Array.isArray(v)) {
      if (name === "other_links") continue;
      count += v.filter((item) => present(item) || (item && item.new_value != null)).length;
      continue;
    }
    if (fieldKind(name) === "url") continue;
    if (present(v)) count += 1;
  }
  return count;
}

function structuredAiFailureReason(call2) {
  if (!call2) return AUTOMATION_REASONS.STRUCTURED_AI_FAILED;
  if (call2.skipped === UNAVAILABLE_SKIP || call2.skipped === "openai_not_configured" || call2.skipped === "paid_ai_locked") {
    return AUTOMATION_REASONS.STRUCTURED_AI_UNAVAILABLE;
  }
  return AUTOMATION_REASONS.STRUCTURED_AI_FAILED;
}

/**
 * @param {object|null} analysis result of analyzeOfficialDocument()
 * @returns {{ draftSource: string, usable: boolean, text: string|null, reasons: string[], humanReviewRequired: true, autoPublishAllowed: false, sufficiency?: object }}
 */
function decideAutomationDraft(analysis) {
  const base = { humanReviewRequired: true, autoPublishAllowed: false };
  if (!analysis) {
    return {
      ...base,
      draftSource: DRAFT_SOURCES.SPARSE_SEED,
      usable: false,
      text: null,
      reasons: [AUTOMATION_REASONS.DOCUMENT_ANALYSIS_UNAVAILABLE, AUTOMATION_REASONS.REVIEW_REQUIRED]
    };
  }

  const reliable = Boolean(analysis.extraction && analysis.extraction.reliable === true);
  const draftText = analysis.draft && String(analysis.draft.text || "").trim() ? analysis.draft.text : null;
  const hasSections = Boolean(analysis.draft && analysis.draft.sectionCount > 0 && draftText);
  const call2 = analysis.ai && analysis.ai.call2;

  if (call2 && call2.ok === true && reliable && hasSections && analysis.facts && analysis.facts.source === "ai") {
    return { ...base, draftSource: DRAFT_SOURCES.STRUCTURED_VERIFIED, usable: true, text: draftText, reasons: [] };
  }

  const reasons = [structuredAiFailureReason(call2)];
  const documentType = analysis.classification && analysis.classification.documentType;
  const relevant =
    documentType !== DOCUMENT_TYPES.IRRELEVANT && !(analysis.classification && analysis.classification.isRecruitmentRelated === false);
  const verified = (analysis.facts && analysis.facts.verified) || {};
  const conflicts = (analysis.facts && analysis.facts.conflicts) || [];
  const requiredGroups = (analysis.facts && analysis.facts.requiredGroups) || [];
  const missingRequired = (analysis.facts && analysis.facts.missingRequired) || [];
  const satisfiedGroups = requiredGroups.length - missingRequired.length;
  const minGroups = requiredGroups.length ? Math.min(requiredGroups.length, MIN_REQUIRED_GROUPS[documentType] || 1) : 0;
  const dataCount = countVerifiedData(verified);
  const sufficiency = {
    reliable,
    relevant,
    hasSections,
    conflictCount: conflicts.length,
    verifiedDataCount: dataCount,
    requiredGroups: requiredGroups.length,
    satisfiedGroups,
    minGroups
  };
  const sufficient =
    reliable && relevant && hasSections && conflicts.length === 0 && dataCount >= 1 && satisfiedGroups >= minGroups;

  if (sufficient && analysis.facts && analysis.facts.source === "deterministic") {
    reasons.push(AUTOMATION_REASONS.DETERMINISTIC_FALLBACK_USED);
    return {
      ...base,
      draftSource: DRAFT_SOURCES.DETERMINISTIC_VERIFIED_FALLBACK,
      usable: true,
      text: draftText,
      reasons,
      sufficiency
    };
  }

  // Only the stage's required fields are missing (e.g. a city-intimation notice states no exam
  // date): keep the grounded facts instead of an empty seed. Missing fields stay missing.
  const partial =
    reliable &&
    relevant &&
    hasSections &&
    conflicts.length === 0 &&
    dataCount >= 1 &&
    satisfiedGroups < minGroups &&
    analysis.facts &&
    analysis.facts.source === "deterministic";
  if (partial) {
    reasons.push(
      AUTOMATION_REASONS.DETERMINISTIC_FALLBACK_USED,
      AUTOMATION_REASONS.REQUIRED_FIELDS_MISSING,
      AUTOMATION_REASONS.REVIEW_REQUIRED
    );
    return {
      ...base,
      draftSource: DRAFT_SOURCES.DETERMINISTIC_PARTIAL,
      usable: true,
      text: draftText,
      reasons,
      sufficiency
    };
  }

  if (!reliable) reasons.push(AUTOMATION_REASONS.EXTRACTION_UNRELIABLE);
  reasons.push(AUTOMATION_REASONS.INSUFFICIENT_VERIFIED_FACTS, AUTOMATION_REASONS.REVIEW_REQUIRED);
  return { ...base, draftSource: DRAFT_SOURCES.SPARSE_SEED, usable: false, text: null, reasons, sufficiency };
}

module.exports = {
  MIN_REQUIRED_GROUPS,
  countVerifiedData,
  decideAutomationDraft
};
