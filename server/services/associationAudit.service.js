"use strict";

/**
 * Durable audit for recruitment association changes (draft ↔ recruitment/event, page ↔ recruitment).
 *
 * Successful changes are written to the existing enterprise audit table (automation_audit_log,
 * category "workflow") through the caller's transaction connection, so the audit row and the
 * association UPDATE commit or roll back together. The actor always comes from the authenticated
 * server context (req.user) or a named system workflow — never from a request body.
 * Rejected attempts are recorded best-effort with ids and an error code only.
 */

const db = require("../config/db");
const logger = require("../utils/logger");
const { tableExists } = require("../lib/enterprise/base/schemaGuard");

const AUDIT_TABLE = "automation_audit_log";
const REASON_MIN_LENGTH = 10;
const REASON_MAX_LENGTH = 500;

function httpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function positiveOrNull(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** { recruitmentId, recruitmentEventId } of a draft or page row. */
function associationOf(row) {
  return {
    recruitmentId: positiveOrNull(row && row.recruitment_id),
    recruitmentEventId: positiveOrNull(row && row.recruitment_event_id)
  };
}

function sameAssociation(a, b) {
  return a.recruitmentId === b.recruitmentId && a.recruitmentEventId === b.recruitmentEventId;
}

function auditContextFromRequest(req, { workflow, reason } = {}) {
  const user = (req && req.user) || {};
  return {
    actor: user.username ? String(user.username) : null,
    actorId: user.id != null ? String(user.id) : null,
    requestId: req && req.id ? String(req.id) : null,
    ip: req && req.ip ? String(req.ip) : null,
    userAgent: req && req.headers ? String(req.headers["user-agent"] || "") : null,
    workflow: workflow || null,
    reason: reason === undefined ? undefined : reason
  };
}

function systemAuditContext(workflow, extra = {}) {
  return { actor: `system:${workflow}`, actorId: null, requestId: null, ip: null, userAgent: null, workflow, ...extra };
}

/**
 * Validate an optional / required human reason. Non-strings and over-long values are rejected
 * (400); a required reason shorter than 10 characters is a 409 the caller can fix.
 */
function normalizeReason(reason, { required = false } = {}) {
  if (reason === undefined || reason === null || reason === "") {
    if (required)
      throw httpError(
        409,
        "association_reason_required",
        `Changing an existing recruitment association needs a reason (at least ${REASON_MIN_LENGTH} characters).`
      );
    return null;
  }
  if (typeof reason !== "string") throw httpError(400, "association_reason_invalid", "reason must be text");
  const text = reason.replace(/\p{Cc}+/gu, " ").trim();
  if (text.length > REASON_MAX_LENGTH)
    throw httpError(400, "association_reason_invalid", `reason must be at most ${REASON_MAX_LENGTH} characters`);
  if (required && text.length < REASON_MIN_LENGTH)
    throw httpError(
      409,
      "association_reason_required",
      `Changing an existing recruitment association needs a reason (at least ${REASON_MIN_LENGTH} characters).`
    );
  return text || null;
}

async function assertAuditReady() {
  if (!(await tableExists(AUDIT_TABLE)))
    throw httpError(
      503,
      "association_audit_unavailable",
      "The audit table (automation_audit_log) is missing, so association changes are disabled. Apply db/migrations/2026-07-20-amp4a2-enterprise-persistence.sql."
    );
}

/**
 * Insert the audit row on the caller's transaction connection. Throws (→ caller rolls back)
 * when the actor is unknown or the insert fails.
 */
async function recordAssociationChange(conn, { entityType, entityId, action, previous, next, reason = null, context, extra = {} }) {
  if (!conn || typeof conn.query !== "function") throw httpError(500, "association_audit_failed", "Audit requires a transaction connection");
  const ctx = context || {};
  if (!ctx.actor) throw httpError(500, "association_audit_actor_missing", "Association change has no authenticated actor");
  const detail = {
    workflow: ctx.workflow || null,
    previous,
    next,
    reason,
    actorId: ctx.actorId || null,
    at: new Date().toISOString(),
    ...extra
  };
  await conn.query(
    `INSERT INTO ${AUDIT_TABLE}
     (event_type, category, actor, entity_type, entity_id, action, status, detail_json, ip, user_agent, request_id, created_at)
     VALUES ('association_change', 'workflow', ?, ?, ?, ?, 'success', ?, ?, ?, ?, NOW())`,
    [
      String(ctx.actor).slice(0, 128),
      String(entityType).slice(0, 64),
      positiveOrNull(entityId),
      String(action).slice(0, 128),
      JSON.stringify(detail),
      ctx.ip ? String(ctx.ip).slice(0, 64) : null,
      ctx.userAgent ? String(ctx.userAgent).slice(0, 512) : null,
      ctx.requestId ? String(ctx.requestId).slice(0, 128) : null
    ]
  );
  return detail;
}

/** Best-effort record of a refused association change (never throws, no payload content). */
async function recordRejectedAssociationChange({ entityType, entityId, action, context, code, requested = null }) {
  const ctx = context || {};
  try {
    const auditRepo = require("../repositories/enterprise/auditEnterprise.repository");
    await auditRepo.recordEvent({
      category: "workflow",
      eventType: "association_change_rejected",
      entityType,
      entityId: positiveOrNull(entityId),
      action,
      actor: ctx.actor || "unknown",
      status: "rejected",
      detail: { workflow: ctx.workflow || null, code: code || null, requested },
      ip: ctx.ip || null,
      userAgent: ctx.userAgent || null,
      requestId: ctx.requestId || null
    });
  } catch (err) {
    logger.warn("association-audit: rejected change not recorded", {
      action,
      entityType,
      entityId,
      code,
      message: err && err.message ? err.message : String(err)
    });
  }
}

async function withAssociationTransaction(work) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      /* connection already unusable; the original error is what matters */
    }
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Run an association mutation with its audit row in one transaction. A 4xx refusal is recorded
 * as rejected (outside the rolled-back transaction) and rethrown.
 */
async function runAuditedAssociationChange({ entityType, entityId, action, context, requested = null }, work) {
  try {
    await assertAuditReady();
    return await withAssociationTransaction(work);
  } catch (err) {
    if (err && err.statusCode >= 400 && err.statusCode < 500) {
      await recordRejectedAssociationChange({ entityType, entityId, action, context, code: err.code || null, requested });
    }
    throw err;
  }
}

module.exports = {
  AUDIT_TABLE,
  REASON_MIN_LENGTH,
  REASON_MAX_LENGTH,
  associationOf,
  sameAssociation,
  auditContextFromRequest,
  systemAuditContext,
  normalizeReason,
  assertAuditReady,
  recordAssociationChange,
  recordRejectedAssociationChange,
  withAssociationTransaction,
  runAuditedAssociationChange
};
