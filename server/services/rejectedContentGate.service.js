"use strict";

/**
 * Manual Publish gate on previously rejected content (see lib/recruitment/rejectedContentGuard).
 *
 * The evidence is read fresh at publish time; if it cannot be read, publishing is refused.
 * A person may publish a match anyway only with a written reason: the override is an append-only
 * audit row inserted on the publish transaction, so it exists exactly when the publish committed.
 * Refused attempts are recorded best-effort (ids and codes only).
 */

const logger = require("../utils/logger");
const { tableExists } = require("../lib/enterprise/base/schemaGuard");
const { auditContextFromRequest } = require("./associationAudit.service");
const { candidateEvidence, evaluateRejectedContent } = require("../lib/recruitment/rejectedContentGuard");

const AUDIT_TABLE = "automation_audit_log";
const OVERRIDE_ACTION = "manual_publish.rejected_content_override";
const OVERRIDE_REASON_MIN_LENGTH = 15;
const OVERRIDE_REASON_MAX_LENGTH = 500;

function httpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * @param {{ draftRow?: object|null, draftId?: number|null, publishText?: string, existingPageText?: string|null }} input
 */
async function evaluateRejectedContentForPublish({ draftRow = null, draftId = null, publishText = "", existingPageText = null } = {}) {
  let rejectedRows;
  let ownReviewRows;
  try {
    const reviews = require("./recruitmentReview.service");
    rejectedRows = await reviews.listRejectedReviewEvidence();
    ownReviewRows = draftId ? await reviews.listReviewItemsForDraft(draftId) : [];
  } catch (err) {
    return {
      ok: false,
      statusCode: 503,
      code: "rejected_content_check_unavailable",
      message: "Previously rejected review items could not be checked, so publishing is refused. Try again shortly. Nothing was published.",
      cause: err && err.message ? err.message : String(err)
    };
  }
  const candidate = candidateEvidence({ draftRow, draftId, publishText, ownReviewRows });
  return evaluateRejectedContent({ candidate, rejectedRows, ownReviewRows, existingPageText });
}

/** { provided, valid, reason, message } for the request's override reason. */
function readOverrideReason(raw) {
  if (raw === undefined || raw === null || raw === "") return { provided: false, valid: false, reason: null };
  if (typeof raw !== "string") return { provided: true, valid: false, reason: null, message: "The override reason must be text." };
  const text = raw.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim();
  if (text.length < OVERRIDE_REASON_MIN_LENGTH || text.length > OVERRIDE_REASON_MAX_LENGTH) {
    return {
      provided: true,
      valid: false,
      reason: null,
      message: `The override reason must be ${OVERRIDE_REASON_MIN_LENGTH}–${OVERRIDE_REASON_MAX_LENGTH} characters. Nothing was published.`
    };
  }
  return { provided: true, valid: true, reason: text };
}

function auditMatches(evaluation) {
  return (evaluation.matches || []).map((m) => ({
    reviewId: m.reviewId,
    draftId: m.draftId || null,
    strength: m.strength,
    evidence: m.evidence.map((e) => e.kind)
  }));
}

/**
 * Insert the override audit row on the publish transaction connection. Throws (→ the caller rolls
 * the publish back) when the audit table is missing, the actor is unknown or the insert fails.
 */
async function recordRejectedContentOverride(conn, { req, draftId = null, pageSlug = null, evaluation, reason }) {
  if (!conn || typeof conn.query !== "function") throw httpError(500, "publish_override_audit_failed", "The override audit needs the publish transaction.");
  if (!(await tableExists(AUDIT_TABLE)))
    throw httpError(503, "publish_override_audit_unavailable", "The audit log is unavailable, so a rejected-content override cannot be recorded. Nothing was published.");
  const ctx = auditContextFromRequest(req, { workflow: "manual_publish" });
  if (!ctx.actor) throw httpError(500, "publish_override_actor_missing", "The override has no authenticated actor. Nothing was published.");
  const detail = {
    workflow: "manual_publish",
    reason,
    strength: evaluation.strength || null,
    matchCount: evaluation.matchCount || (evaluation.matches || []).length,
    matches: auditMatches(evaluation),
    missingEvidence: evaluation.missingEvidence || [],
    pageSlug: pageSlug ? String(pageSlug).slice(0, 255) : null,
    actorId: ctx.actorId || null,
    at: new Date().toISOString()
  };
  await conn.query(
    `INSERT INTO ${AUDIT_TABLE}
     (event_type, category, actor, entity_type, entity_id, action, status, detail_json, ip, user_agent, request_id, created_at)
     VALUES ('publish_override', 'workflow', ?, ?, ?, ?, 'success', ?, ?, ?, ?, NOW())`,
    [
      String(ctx.actor).slice(0, 128),
      draftId ? "generator_draft" : "page",
      draftId || null,
      OVERRIDE_ACTION,
      JSON.stringify(detail),
      ctx.ip ? String(ctx.ip).slice(0, 64) : null,
      ctx.userAgent ? String(ctx.userAgent).slice(0, 512) : null,
      ctx.requestId ? String(ctx.requestId).slice(0, 128) : null
    ]
  );
  return detail;
}

/** Best-effort record of a publish refused for rejected content (never throws). */
async function recordRejectedContentRefusal({ req, draftId = null, evaluation, code }) {
  const ctx = auditContextFromRequest(req, { workflow: "manual_publish" });
  try {
    const auditRepo = require("../repositories/enterprise/auditEnterprise.repository");
    await auditRepo.recordEvent({
      category: "workflow",
      eventType: "publish_refused",
      entityType: draftId ? "generator_draft" : "page",
      entityId: draftId || null,
      action: "manual_publish.rejected_content",
      actor: ctx.actor || "unknown",
      status: "rejected",
      detail: { workflow: "manual_publish", code: code || null, strength: evaluation.strength || null, matches: auditMatches(evaluation) },
      ip: ctx.ip || null,
      userAgent: ctx.userAgent || null,
      requestId: ctx.requestId || null
    });
  } catch (err) {
    logger.warn("rejected-content gate: refusal not recorded", { draftId, code, message: err && err.message ? err.message : String(err) });
  }
}

module.exports = {
  OVERRIDE_ACTION,
  OVERRIDE_REASON_MIN_LENGTH,
  evaluateRejectedContentForPublish,
  readOverrideReason,
  recordRejectedContentOverride,
  recordRejectedContentRefusal
};
