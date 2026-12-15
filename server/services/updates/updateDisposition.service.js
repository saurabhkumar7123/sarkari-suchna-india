"use strict";

/**
 * Operator disposition for a detected update (monitoring Updates page).
 *
 * Ignore / Restore flip `updates.operator_status` only. The update row, its review item and
 * that item's review_status stay in place, so Review Queue visibility follows this flag and
 * Approve / Reject / Manual Publish / Auto-Publish are unchanged.
 *
 * Permanent delete is allowed when the update is not linked to a recruitment, draft,
 * publish page, or standalone page. A review linked only to that update is deleted
 * in the same transaction. Any other dependency is refused under the row lock, and
 * the transaction rolls back. Ignore does not alter the schema.
 */

const db = require("../../config/db");
const logger = require("../../utils/logger");
const { tableExists } = require("../../lib/enterprise/base/schemaGuard");
const deleteDependency = require("../deleteDependency.service");

const AUDIT_TABLE = "automation_audit_log";

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function positiveId(value) {
  const s = String(value == null ? "" : value).trim();
  if (!/^\d{1,10}$/.test(s)) return null;
  const n = Number(s);
  return n > 0 ? n : null;
}

async function columnExists(executor, columnName) {
  try {
    const [rows] = await executor.query(
      `SELECT 1 AS ok FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'updates' AND column_name = ? LIMIT 1`,
      [columnName]
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

async function operatorStatusColumnExists(executor = db) {
  return columnExists(executor, "operator_status");
}

async function linkageColumnsExist(executor) {
  try {
    const [rows] = await executor.query(
      `SELECT column_name AS columnName FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'updates'
         AND column_name IN ('recruitment_id', 'recruitment_event_id')`
    );
    const names = new Set((rows || []).map((row) => row.columnName || row.COLUMN_NAME));
    return names.has("recruitment_id") && names.has("recruitment_event_id");
  } catch {
    return false;
  }
}

function actorName(actor) {
  return actor && actor.actor ? String(actor.actor).slice(0, 128) : "";
}

function assertActor(actor) {
  if (!actorName(actor)) {
    throw httpError(401, "actor_required", "This action needs a signed-in administrator");
  }
}

async function recordAudit(executor, { eventType, action, updateId, actor, status = "success", detail }) {
  await executor.query(
    `INSERT INTO ${AUDIT_TABLE}
     (event_type, category, actor, entity_type, entity_id, action, status, detail_json, ip, user_agent, request_id, created_at)
     VALUES (?, 'monitoring', ?, 'update', ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [
      eventType,
      actorName(actor),
      updateId,
      action,
      status,
      JSON.stringify(detail || {}),
      actor && actor.ip ? String(actor.ip).slice(0, 64) : null,
      actor && actor.userAgent ? String(actor.userAgent).slice(0, 512) : null,
      actor && actor.requestId ? String(actor.requestId).slice(0, 128) : null
    ]
  );
}

async function recordRefusal(updateId, actor, err) {
  try {
    await require("../../repositories/enterprise/auditEnterprise.repository").recordEvent({
      category: "monitoring",
      eventType: "update_delete_refused",
      entityType: "update",
      entityId: positiveId(updateId),
      action: "update.delete_permanent",
      actor: actorName(actor) || "unknown",
      status: "rejected",
      detail: { code: err.code || null, blockers: err.blockers || null },
      ip: (actor && actor.ip) || null,
      userAgent: (actor && actor.userAgent) || null,
      requestId: (actor && actor.requestId) || null
    });
  } catch (auditErr) {
    logger.warn("update-disposition: refusal not audited", { updateId, code: err.code, message: auditErr.message });
  }
}

async function loadLockedUpdate(conn, id) {
  const linked = await linkageColumnsExist(conn);
  const hasStatus = await columnExists(conn, "operator_status");
  const [rows] = await conn.query(
    `SELECT id, title,
            ${linked ? "recruitment_id" : "NULL"} AS recruitment_id,
            ${linked ? "recruitment_event_id" : "NULL"} AS recruitment_event_id,
            ${hasStatus ? "operator_status" : "'active'"} AS operator_status
     FROM updates WHERE id = ? LIMIT 1 FOR UPDATE`,
    [id]
  );
  return { row: rows && rows[0] ? rows[0] : null, linked };
}

async function reviewColumnExists(executor, columnName) {
  try {
    const [rows] = await executor.query(
      `SELECT 1 AS ok FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'recruitment_review_queue' AND column_name = ? LIMIT 1`,
      [columnName]
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

async function setOperatorStatus(updateId, nextStatus, actor) {
  assertActor(actor);
  const id = positiveId(updateId);
  if (!id) throw httpError(400, "invalid_update_id", "Invalid update id");
  if (!(await tableExists(AUDIT_TABLE))) {
    throw httpError(503, "audit_unavailable", "The audit table is missing, so this update was not changed.");
  }
  if (!(await operatorStatusColumnExists())) {
    throw httpError(
      503,
      "operator_status_unavailable",
      "Ignore needs db/migrations/2026-12-12-updates-operator-status.sql. Nothing was changed."
    );
  }
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const { row } = await loadLockedUpdate(conn, id);
    if (!row) throw httpError(404, "update_not_found", "Detected update not found");
    const current = String(row.operator_status || "active").toLowerCase() === "ignored" ? "ignored" : "active";
    if (current === nextStatus) {
      await conn.commit();
      return { updateId: id, operator_status: nextStatus, already: true };
    }
    const [res] = await conn.query(
      `UPDATE updates
       SET operator_status = ?, operator_status_at = NOW(), operator_status_by = ?
       WHERE id = ?`,
      [nextStatus, actorName(actor), id]
    );
    if (!res || res.affectedRows !== 1) {
      throw httpError(409, "update_changed", "The update changed while it was being updated. Nothing was changed. Reload and try again.");
    }
    await recordAudit(conn, {
      eventType: nextStatus === "ignored" ? "update_ignored" : "update_restored",
      action: nextStatus === "ignored" ? "update.ignore" : "update.restore",
      updateId: id,
      actor,
      detail: { from: current, to: nextStatus, title: row.title || null }
    });
    await conn.commit();
    return { updateId: id, operator_status: nextStatus, already: false };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

async function ignoreDetectedUpdate(updateId, input = {}) {
  return setOperatorStatus(updateId, "ignored", input.actor);
}

async function restoreDetectedUpdate(updateId, input = {}) {
  return setOperatorStatus(updateId, "active", input.actor);
}

async function getUpdateDeleteCheck(updateId) {
  const id = positiveId(updateId);
  if (!id) throw httpError(400, "invalid_update_id", "Invalid update id");
  const linked = await linkageColumnsExist(db);
  const [rows] = await db.query(
    `SELECT id, title,
            ${linked ? "recruitment_id" : "NULL"} AS recruitment_id,
            ${linked ? "recruitment_event_id" : "NULL"} AS recruitment_event_id
     FROM updates WHERE id = ? LIMIT 1`,
    [id]
  );
  const row = rows && rows[0] ? rows[0] : null;
  if (!row) throw httpError(404, "update_not_found", "Detected update not found");
  const decision = await deleteDependency.inspectUpdate(db, id, row);
  return {
    updateId: id,
    title: row.title || null,
    recruitmentId: row.recruitment_id != null ? Number(row.recruitment_id) : null,
    canDelete: decision.allowed === true,
    pairedReviewIds: decision.pairedReviewIds || [],
    recommendedAction: decision.recommendedAction,
    blockers: decision.blockers,
    message: decision.message,
    preserves: decision.preserves
  };
}

async function deleteUpdatePermanently(updateId, input = {}) {
  try {
    return await deleteInTransaction(updateId, input);
  } catch (err) {
    if (err && err.statusCode >= 400 && err.statusCode < 500) await recordRefusal(updateId, input.actor, err);
    throw err;
  }
}

async function deleteInTransaction(updateId, { actor, confirm, confirmUpdateId } = {}) {
  assertActor(actor);
  const id = positiveId(updateId);
  if (!id) throw httpError(400, "invalid_update_id", "Invalid update id");
  if (confirm !== true || positiveId(confirmUpdateId) !== id) {
    throw httpError(
      400,
      "confirmation_required",
      `Type the update id (${id}) to confirm. A permanent delete cannot be undone. Ignore keeps the update restorable.`
    );
  }
  if (!(await tableExists(AUDIT_TABLE))) {
    throw httpError(503, "audit_unavailable", "The audit table is missing, so this update was not deleted.");
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const { row, linked } = await loadLockedUpdate(conn, id);
    if (!row) throw httpError(404, "update_not_found", "Detected update not found");
    const decision = await deleteDependency.inspectUpdate(conn, id, row);
    if (!decision.allowed) {
      throw httpError(409, "update_linked", decision.message, {
        blockers: decision.blockers,
        recommendedAction: decision.recommendedAction
      });
    }

    const paired = decision.pairedReviewIds || [];
    if (paired.length) {
      const [removed] = await conn.query(
        `DELETE FROM recruitment_review_queue
         WHERE update_id = ?
           AND id IN (${paired.map(() => "?").join(", ")})
           AND recruitment_id IS NULL
           AND recruitment_event_id IS NULL`,
        [id, ...paired]
      );
      if (!removed || removed.affectedRows !== paired.length) {
        throw httpError(409, "update_changed", "A linked review changed while the update was being deleted. Nothing was deleted.");
      }
    }

    const guards = ["id = ?"];
    const params = [id];
    if (linked) {
      guards.push("recruitment_id IS NULL", "recruitment_event_id IS NULL");
    }
    if (await tableExists("recruitment_review_queue")) {
      const duplicateGuard = (await reviewColumnExists(conn, "duplicate_of_update_id"))
        ? " OR q.duplicate_of_update_id = updates.id"
        : "";
      guards.push(
        `NOT EXISTS (SELECT 1 FROM recruitment_review_queue q WHERE q.update_id = updates.id${duplicateGuard})`
      );
    }
    if (await tableExists("generator_drafts")) {
      guards.push(
        `NOT EXISTS (
          SELECT 1 FROM generator_drafts gd
          WHERE ${deleteDependency.updatePayloadReferenceSql("gd.payload", "?")}
        )`
      );
      params.push(...deleteDependency.UPDATE_PAYLOAD_ID_PATHS.map(() => String(id)));
    }
    if (await columnExists(conn, "supersedes_update_id")) {
      guards.push(
        `NOT EXISTS (SELECT 1 FROM (SELECT supersedes_update_id AS sid FROM updates WHERE supersedes_update_id = ?) successor_guard)`
      );
      params.push(id);
    }
    const [res] = await conn.query(`DELETE FROM updates WHERE ${guards.join(" AND ")}`, params);
    if (!res || res.affectedRows !== 1) {
      throw httpError(409, "update_changed", "The update became linked while it was being deleted. Nothing was deleted.");
    }
    await recordAudit(conn, {
      eventType: "update_deleted",
      action: "update.delete_permanent",
      updateId: id,
      actor,
      detail: { title: row.title || null, blockers: decision.blockers }
    });
    await conn.commit();
    return { deleted: true, updateId: id, reviewsDeleted: paired.length };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

function collectIds(rowOrRows, field) {
  const list = Array.isArray(rowOrRows) ? rowOrRows : rowOrRows ? [rowOrRows] : [];
  return [...new Set(list.map((row) => Number(row && row[field])).filter((n) => Number.isInteger(n) && n > 0))];
}

async function markIgnored(rowOrRows, field) {
  if (rowOrRows == null) return rowOrRows;
  const ids = collectIds(rowOrRows, field);
  if (!ids.length || !(await operatorStatusColumnExists())) return rowOrRows;
  const [found] = await db.query(
    "SELECT id FROM updates WHERE operator_status = 'ignored' AND id IN (?)",
    [ids]
  );
  const ignored = new Set((found || []).map((row) => Number(row.id)));
  if (!ignored.size) return rowOrRows;
  const mark = (row) => {
    const key = Number(row && row[field]);
    return row && ignored.has(key) ? { ...row, operator_status: "ignored" } : row;
  };
  return Array.isArray(rowOrRows) ? rowOrRows.map(mark) : mark(rowOrRows);
}

/** Monitoring update rows: flag only the ignored ones. Active rows are left unchanged. */
function flagIgnoredUpdates(rows) {
  return markIgnored(rows, "id");
}

/** Review Center rows: flag from the linked update id. Review status is not rewritten. */
function annotateIgnoredReviews(rowOrRows) {
  return markIgnored(rowOrRows, "update_id");
}

module.exports = {
  operatorStatusColumnExists,
  ignoreDetectedUpdate,
  restoreDetectedUpdate,
  getUpdateDeleteCheck,
  deleteUpdatePermanently,
  flagIgnoredUpdates,
  annotateIgnoredReviews
};
