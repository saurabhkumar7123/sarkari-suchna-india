"use strict";

/**
 * Permanent delete of an official source (monitored_sites row).
 *
 * `updates` rows cascade with their source (FK ON DELETE CASCADE) and Review Center items would
 * lose their update link, so a source that has any monitoring history is never hard-deleted — it
 * is disabled instead (restorable). Delete needs an authenticated actor and the source id typed
 * back as confirmation; the dependency check is repeated under the row lock, the DELETE repeats it
 * in SQL, and the audit row commits in the same transaction. The per-source policy / monitoring
 * rule file and the check-history file are shared stores and are never modified here.
 */

const db = require("../../config/db");
const logger = require("../../utils/logger");
const { tableExists } = require("../../lib/enterprise/base/schemaGuard");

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

/** Monitoring history recorded for a source; any of it blocks a permanent delete. */
async function countSourceDependents(executor, siteId) {
  const [[updates]] = await executor.query("SELECT COUNT(*) AS n FROM updates WHERE site_id = ?", [siteId]);
  const [[reviews]] = await executor.query(
    "SELECT COUNT(*) AS n FROM recruitment_review_queue q JOIN updates u ON u.id = q.update_id WHERE u.site_id = ?",
    [siteId]
  );
  return { updates: Number(updates && updates.n) || 0, reviewItems: Number(reviews && reviews.n) || 0 };
}

function blockingMessage(siteId, deps) {
  const parts = [`${deps.updates} detected update(s)`];
  if (deps.reviewItems) parts.push(`${deps.reviewItems} Review Center item(s) linked to them`);
  return `Source #${siteId} has monitoring history (${parts.join(", ")}). Deleting it would also delete that history, so it can only be disabled. Use Disable instead.`;
}

/** Best-effort record of a refused delete (outside the rolled-back transaction; never throws). */
async function recordRefusal(siteId, actor, err, via) {
  try {
    await require("../../repositories/enterprise/auditEnterprise.repository").recordEvent({
      category: "monitoring",
      eventType: "source_delete_refused",
      entityType: "monitored_site",
      entityId: positiveId(siteId),
      action: "source.delete_permanent",
      actor: (actor && actor.actor) || "unknown",
      status: "rejected",
      detail: { via, code: err.code || null, dependents: err.dependents || null },
      ip: (actor && actor.ip) || null,
      userAgent: (actor && actor.userAgent) || null,
      requestId: (actor && actor.requestId) || null
    });
  } catch (auditErr) {
    logger.warn("source-delete: refusal not audited", { sourceId: siteId, code: err.code, message: auditErr.message });
  }
}

/**
 * @param {number|string} siteId
 * @param {{ actor: { actor?: string|null, actorId?: string|null, ip?: string|null, userAgent?: string|null, requestId?: string|null }, confirm?: any, confirmSourceId?: any, reason?: any, via?: string }} input
 */
async function deleteSourcePermanently(siteId, input = {}) {
  try {
    return await deleteInTransaction(siteId, input);
  } catch (err) {
    if (err && err.statusCode >= 400 && err.statusCode < 500) await recordRefusal(siteId, input.actor, err, input.via || "api");
    throw err;
  }
}

async function deleteInTransaction(siteId, { actor, confirm, confirmSourceId, reason = null, via = "api" } = {}) {
  require("./sourceMutationGuard").assertSourceMutationsEnabled("delete source");
  const id = positiveId(siteId);
  if (!id) throw httpError(400, "invalid_source_id", "Invalid source id");
  if (!actor || !actor.actor) throw httpError(401, "actor_required", "Deleting a source needs a signed-in administrator");
  if (confirm !== true || positiveId(confirmSourceId) !== id) {
    throw httpError(
      400,
      "confirmation_required",
      `Type the source id (${id}) to confirm. A permanent delete cannot be undone; Disable keeps the source restorable.`
    );
  }
  if (!(await tableExists(AUDIT_TABLE))) {
    throw httpError(503, "audit_unavailable", "The audit table is missing, so sources cannot be deleted. Nothing was deleted.");
  }
  const note = reason == null ? null : String(reason).replace(/\p{Cc}+/gu, " ").trim().slice(0, 500) || null;

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[site]] = await conn.query(
      "SELECT id, name, url, is_active FROM monitored_sites WHERE id = ? LIMIT 1 FOR UPDATE",
      [id]
    );
    if (!site) throw httpError(404, "source_not_found", "Source not found");
    const deps = await countSourceDependents(conn, id);
    if (deps.updates || deps.reviewItems) {
      throw httpError(409, "source_has_history", blockingMessage(id, deps), { dependents: deps });
    }
    const [res] = await conn.query(
      "DELETE FROM monitored_sites WHERE id = ? AND NOT EXISTS (SELECT 1 FROM updates WHERE site_id = ?)",
      [id, id]
    );
    if (!res || res.affectedRows !== 1) {
      throw httpError(409, "source_changed", "The source gained monitoring history while it was being deleted. Nothing was deleted.");
    }
    await conn.query(
      `INSERT INTO ${AUDIT_TABLE}
       (event_type, category, actor, entity_type, entity_id, action, status, detail_json, ip, user_agent, request_id, created_at)
       VALUES ('source_deleted', 'monitoring', ?, 'monitored_site', ?, 'source.delete_permanent', 'success', ?, ?, ?, ?, NOW())`,
      [
        String(actor.actor).slice(0, 128),
        id,
        JSON.stringify({
          via,
          actorId: actor.actorId || null,
          reason: note,
          source: { id, name: site.name, url: site.url, active: Number(site.is_active) === 1 },
          dependents: deps,
          kept: ["source policy / monitoring rule overrides", "source check history"]
        }),
        actor.ip ? String(actor.ip).slice(0, 64) : null,
        actor.userAgent ? String(actor.userAgent).slice(0, 512) : null,
        actor.requestId ? String(actor.requestId).slice(0, 128) : null
      ]
    );
    await conn.commit();
    return { deleted: true, sourceId: id, source: { id, name: site.name, url: site.url } };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = {
  countSourceDependents,
  deleteSourcePermanently
};
