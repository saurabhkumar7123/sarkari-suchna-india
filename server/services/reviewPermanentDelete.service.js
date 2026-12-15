"use strict";

/**
 * Review Center permanent delete.
 * A review is removed only when it is not linked to a recruitment, draft, publish page,
 * or standalone page. When its only link is one update that has no other dependency,
 * that update is deleted in the same transaction. Any refusal rolls the transaction back.
 */

const db = require("../config/db");
const { tableExists } = require("../lib/enterprise/base/schemaGuard");
const deleteDependency = require("./deleteDependency.service");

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

function actorName(actor) {
  return actor && actor.actor ? String(actor.actor).slice(0, 128) : "";
}

async function loadReview(executor, id, lock) {
  const [rows] = await executor.query(
    `SELECT id, update_id, recruitment_id, recruitment_event_id
     FROM recruitment_review_queue WHERE id = ? LIMIT 1${lock ? " FOR UPDATE" : ""}`,
    [id]
  );
  return rows && rows[0] ? rows[0] : null;
}

async function getDeleteCheck(reviewId) {
  const id = positiveId(reviewId);
  if (!id) throw httpError(400, "invalid_review_id", "Invalid review id");
  const row = await loadReview(db, id, false);
  if (!row) throw httpError(404, "review_not_found", "Review item not found");
  const decision = await deleteDependency.inspectReview(db, id, row);
  return {
    reviewId: id,
    updateId: row.update_id != null ? Number(row.update_id) : null,
    recruitmentId: row.recruitment_id != null ? Number(row.recruitment_id) : null,
    canDelete: decision.allowed,
    pairedUpdateId: decision.pairedUpdateId || null,
    recommendedAction: decision.recommendedAction,
    blockers: decision.blockers,
    message: decision.message,
    preserves: decision.preserves
  };
}

async function permanentDelete(reviewId, input = {}) {
  const actor = input.actor;
  if (!actorName(actor)) throw httpError(401, "actor_required", "This action needs a signed-in administrator");
  const id = positiveId(reviewId);
  if (!id) throw httpError(400, "invalid_review_id", "Invalid review id");
  if (input.confirm !== true || positiveId(input.confirmReviewId) !== id) {
    throw httpError(400, "confirmation_required", `Type the review id (${id}) to confirm. Nothing was deleted.`);
  }
  if (!(await tableExists(AUDIT_TABLE))) {
    throw httpError(503, "audit_unavailable", "The audit table is missing, so this review was not deleted.");
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const row = await loadReview(conn, id, true);
    if (!row) throw httpError(404, "review_not_found", "Review item not found");
    const decision = await deleteDependency.inspectReview(conn, id, row);
    if (!decision.allowed) {
      throw httpError(409, "review_delete_blocked", decision.message, {
        blockers: decision.blockers,
        recommendedAction: decision.recommendedAction
      });
    }
    const [removed] = await conn.query(
      `DELETE FROM recruitment_review_queue
       WHERE id = ? AND recruitment_id IS NULL AND recruitment_event_id IS NULL`,
      [id]
    );
    if (!removed || removed.affectedRows !== 1) {
      throw httpError(409, "review_changed", "The review became linked while it was being deleted. Nothing was deleted.");
    }
    let updateDeleted = false;
    const updateId = decision.pairedUpdateId;
    if (updateId) {
      const [updateRows] = await conn.query(
        "SELECT id, title, recruitment_id, recruitment_event_id FROM updates WHERE id = ? LIMIT 1 FOR UPDATE",
        [updateId]
      );
      const update = updateRows && updateRows[0];
      if (!update) {
        throw httpError(409, "review_changed", "The linked update changed while the review was being deleted. Nothing was deleted.");
      }
      const updateDecision = await deleteDependency.inspectUpdate(conn, updateId, update);
      if (!updateDecision.allowed || (updateDecision.pairedReviewIds || []).length) {
        throw httpError(409, "review_delete_blocked", "The linked update still has a dependency. Nothing was deleted.", {
          blockers: updateDecision.blockers,
          recommendedAction: updateDecision.recommendedAction
        });
      }
      const [updateDelete] = await conn.query(
        "DELETE FROM updates WHERE id = ? AND recruitment_id IS NULL AND recruitment_event_id IS NULL",
        [updateId]
      );
      if (!updateDelete || updateDelete.affectedRows !== 1) {
        throw httpError(409, "review_changed", "The linked update changed while the review was being deleted. Nothing was deleted.");
      }
      updateDeleted = true;
    }
    await conn.query(
      `INSERT INTO ${AUDIT_TABLE}
       (event_type, category, actor, entity_type, entity_id, action, status, detail_json, ip, user_agent, request_id, created_at)
       VALUES ('review_deleted', 'monitoring', ?, 'review', ?, 'review.delete_permanent', 'success', ?, ?, ?, ?, NOW())`,
      [
        actorName(actor),
        id,
        JSON.stringify({ pairedUpdateId: updateId || null, updateDeleted }),
        actor.ip ? String(actor.ip).slice(0, 64) : null,
        actor.userAgent ? String(actor.userAgent).slice(0, 512) : null,
        actor.requestId ? String(actor.requestId).slice(0, 128) : null
      ]
    );
    await conn.commit();
    return { deleted: true, reviewId: id, updateDeleted, updateId: updateId || null };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = {
  getDeleteCheck,
  permanentDelete
};
