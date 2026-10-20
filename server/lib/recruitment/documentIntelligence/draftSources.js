"use strict";

/**
 * Draft provenance labels.
 *
 * Automation (productionRuntime) may only produce AUTOMATION_DRAFT_SOURCES.
 * UNVERIFIED_LEGACY_CONVERT is the free-text AI conversion used by the Manual
 * Generator workflow; automation must never emit it.
 */

const DRAFT_SOURCES = Object.freeze({
  STRUCTURED_VERIFIED: "structured_verified",
  DETERMINISTIC_VERIFIED_FALLBACK: "deterministic_verified_fallback",
  // Grounded deterministic facts only; the stage's required fields are absent from the document.
  DETERMINISTIC_PARTIAL: "deterministic_partial",
  SPARSE_SEED: "sparse_seed",
  UNVERIFIED_LEGACY_CONVERT: "unverified_legacy_convert"
});

const AUTOMATION_DRAFT_SOURCES = Object.freeze(
  new Set([
    DRAFT_SOURCES.STRUCTURED_VERIFIED,
    DRAFT_SOURCES.DETERMINISTIC_VERIFIED_FALLBACK,
    DRAFT_SOURCES.DETERMINISTIC_PARTIAL,
    DRAFT_SOURCES.SPARSE_SEED
  ])
);

const MANUAL_ONLY_DRAFT_SOURCES = Object.freeze(new Set([DRAFT_SOURCES.UNVERIFIED_LEGACY_CONVERT]));

const AUTOMATION_REASONS = Object.freeze({
  STRUCTURED_AI_FAILED: "structured_ai_failed",
  STRUCTURED_AI_UNAVAILABLE: "structured_ai_unavailable",
  DETERMINISTIC_FALLBACK_USED: "deterministic_fallback_used",
  INSUFFICIENT_VERIFIED_FACTS: "insufficient_verified_facts",
  REQUIRED_FIELDS_MISSING: "required_fields_missing",
  EXTRACTION_UNRELIABLE: "extraction_unreliable",
  DOCUMENT_ANALYSIS_UNAVAILABLE: "document_analysis_unavailable",
  REVIEW_REQUIRED: "review_required"
});

function assertAutomationDraftSource(source) {
  if (!AUTOMATION_DRAFT_SOURCES.has(source)) {
    const err = new Error(`draftSource "${source}" is not permitted on the automation path`);
    err.code = "AUTOMATION_DRAFT_SOURCE_FORBIDDEN";
    throw err;
  }
  return source;
}

module.exports = {
  DRAFT_SOURCES,
  AUTOMATION_DRAFT_SOURCES,
  MANUAL_ONLY_DRAFT_SOURCES,
  AUTOMATION_REASONS,
  assertAutomationDraftSource
};
