"use strict";

/**
 * Where a Review Center item or a Generator draft came from, read only from recorded evidence.
 * Presentation metadata: it never decides a review, a binding or a publish. When the recorded
 * evidence does not say, the answer is "unknown" — absence of a marker is not treated as "manual".
 *
 * Review items (recruitment_review_queue):
 *   processor_output.origin = "template_builder"                     → Manual · Template Builder
 *     (raw_notice.origin = "template_builder" only when processor_output has no origin)
 *   processor_output.origin = "manual"                               → Manual · Manual Update
 *   update_id set (rows in `updates` are written only by monitoring)  → Monitoring / Automation
 *   a manual marker AND update_id (conflicting evidence)              → unknown
 *   otherwise                                                         → unknown
 * raw_notice of a monitoring row holds the fetched notice, so it never outranks update_id.
 *
 * Drafts (generator_drafts.payload):
 *   templateExtraction (server-owned)                → Manual · Template Builder
 *   origin = "manual_update"                         → Manual · Manual Update
 *   updateId, or an automation-only draftSource      → Monitoring / Automation
 *   draftSource = unverified_legacy_convert          → Manual · Generator (AI convert)
 *   creationOrigin.channel = "gemini_api"            → Manual · Gemini API
 *   creationOrigin.channel = "gemini_app"            → Manual · Gemini App / External
 *   creationOrigin.channel = "generator" (server-owned, written when the Generator saved it) → Manual · Generator
 *   otherwise                                        → unknown
 */

const { AUTOMATION_DRAFT_SOURCES, MANUAL_ONLY_DRAFT_SOURCES } = require("./documentIntelligence/draftSources");

const ORIGIN_GROUPS = Object.freeze({ MANUAL: "manual", AUTOMATION: "automation", UNKNOWN: "unknown" });
const ORIGIN_FILTER_VALUES = Object.freeze([ORIGIN_GROUPS.MANUAL, ORIGIN_GROUPS.AUTOMATION, ORIGIN_GROUPS.UNKNOWN]);

function objectOf(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function positiveId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function origin(group, kind, label, evidence) {
  return { group, kind, label, evidence };
}

const UNKNOWN = Object.freeze(origin(ORIGIN_GROUPS.UNKNOWN, "unknown", "Unknown origin", null));

/** @param {object} row a mapped review row (repository mapRow shape) */
function manualReviewMarker(processor, raw) {
  const p = processor.origin == null ? "" : String(processor.origin);
  if (p === "template_builder") return origin(ORIGIN_GROUPS.MANUAL, "template_builder", "Template Builder", "processor_output.origin");
  if (p === "manual") return origin(ORIGIN_GROUPS.MANUAL, "manual_update", "Manual Update", "processor_output.origin");
  if (p === "" && raw.origin === "template_builder")
    return origin(ORIGIN_GROUPS.MANUAL, "template_builder", "Template Builder", "raw_notice.origin");
  return null;
}

function classifyReviewOrigin(row) {
  const r = objectOf(row);
  const processor = objectOf(r.processor_output);
  const raw = objectOf(r.raw_notice);
  const manual = manualReviewMarker(processor, raw);
  const monitoring = positiveId(r.update_id) != null;
  if (manual && monitoring) return { ...UNKNOWN, evidence: "conflicting" };
  if (manual) return manual;
  if (monitoring) {
    return processor.origin === "manual_open_review"
      ? origin(ORIGIN_GROUPS.AUTOMATION, "monitoring_admin_review", "Monitoring · review opened by admin", "update_id")
      : origin(ORIGIN_GROUPS.AUTOMATION, "monitoring", "Monitoring", "update_id");
  }
  return { ...UNKNOWN };
}

/** @param {object} payload a draft payload */
function classifyDraftOrigin(payload) {
  const p = objectOf(payload);
  if (p.templateExtraction && typeof p.templateExtraction === "object") {
    return origin(ORIGIN_GROUPS.MANUAL, "template_builder", "Template Builder", "templateExtraction");
  }
  if (p.origin === "manual_update") {
    return origin(ORIGIN_GROUPS.MANUAL, "manual_update", "Manual Update", "origin");
  }
  if (positiveId(p.updateId != null ? p.updateId : p.update_id) != null) {
    return origin(ORIGIN_GROUPS.AUTOMATION, "monitoring", "Monitoring", "updateId");
  }
  if (AUTOMATION_DRAFT_SOURCES.has(p.draftSource)) {
    return origin(ORIGIN_GROUPS.AUTOMATION, "monitoring", "Monitoring", "draftSource");
  }
  if (MANUAL_ONLY_DRAFT_SOURCES.has(p.draftSource)) {
    return origin(ORIGIN_GROUPS.MANUAL, "generator", "Generator (AI convert)", "draftSource");
  }
  const channel = objectOf(p.creationOrigin).channel;
  if (channel === "gemini_api") return origin(ORIGIN_GROUPS.MANUAL, "gemini_api", "Gemini API", "creationOrigin");
  if (channel === "gemini_app") return origin(ORIGIN_GROUPS.MANUAL, "gemini_app", "Gemini App / External", "creationOrigin");
  if (channel === "generator") {
    return origin(ORIGIN_GROUPS.MANUAL, "generator", "Generator", "creationOrigin");
  }
  return { ...UNKNOWN };
}

/**
 * SQL twin of classifyReviewOrigin for the Review Center list filter. `processorExpr` / `rawExpr`
 * must yield the stored processor_output.origin / raw_notice.origin (NULL when absent).
 * @param {"manual"|"automation"|"unknown"} group
 * @returns {string|null} a WHERE fragment with no bound parameters, or null for an unknown group
 */
function reviewOriginWhereSql(group, { processorExpr, rawExpr }) {
  const manual = `(COALESCE(${processorExpr}, '') IN ('template_builder', 'manual') OR (COALESCE(${processorExpr}, '') = '' AND COALESCE(${rawExpr}, '') = 'template_builder'))`;
  const monitoring = "(update_id IS NOT NULL AND update_id > 0)";
  if (group === ORIGIN_GROUPS.MANUAL) return `(${manual} AND NOT ${monitoring})`;
  if (group === ORIGIN_GROUPS.AUTOMATION) return `(NOT ${manual} AND ${monitoring})`;
  if (group === ORIGIN_GROUPS.UNKNOWN) return `((${manual} AND ${monitoring}) OR (NOT ${manual} AND NOT ${monitoring}))`;
  return null;
}

/**
 * Trusted automation provenance of a review row for workflow decisions: the `update_id` column,
 * which only the monitoring pipeline (and opening a detected change for review) writes. Payload
 * fields such as processor_output.origin are not consulted.
 */
function isMonitoringReviewRow(row) {
  return positiveId(objectOf(row).update_id) != null;
}

module.exports = {
  ORIGIN_GROUPS,
  ORIGIN_FILTER_VALUES,
  classifyReviewOrigin,
  classifyDraftOrigin,
  reviewOriginWhereSql,
  isMonitoringReviewRow
};
