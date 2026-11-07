"use strict";

/**
 * recruitment_update_workspaces: the temporary Combined Update Draft record of a recruitment.
 * At most one open (editing / ready_for_review) row per recruitment — enforced by the UNIQUE key on
 * the generated `open_recruitment_id` column. Closed rows (published / discarded) are history and
 * are never reopened or deleted here.
 */

const db = require("../config/db");

const TABLE = "recruitment_update_workspaces";
const OPEN_STATUSES = Object.freeze(["editing", "ready_for_review"]);
const STATUSES = Object.freeze(["editing", "ready_for_review", "published", "discarded"]);

const COLUMNS =
  "id, recruitment_id, recruitment_event_id, draft_id, event_type, mode, source, status, base_page_id, base_page_slug, base_content_sha256, created_by, status_changed_by, published_page_id, published_page_version_id, published_at, discarded_at, discard_reason, created_at, updated_at";

/** Uncached: the table may be created while the server runs. False on any error. */
async function tableExists(executor = db) {
  try {
    const [rows] = await executor.query(
      `SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1`,
      [TABLE]
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

function mapRow(row) {
  if (!row) return null;
  const id = (v) => (v == null ? null : Number(v));
  return {
    id: Number(row.id),
    recruitmentId: id(row.recruitment_id),
    recruitmentEventId: id(row.recruitment_event_id),
    draftId: id(row.draft_id),
    eventType: row.event_type,
    mode: row.mode,
    source: row.source,
    status: row.status,
    open: OPEN_STATUSES.includes(row.status),
    basePageId: id(row.base_page_id),
    basePageSlug: row.base_page_slug || null,
    baseContentSha256: row.base_content_sha256 || null,
    createdBy: row.created_by || null,
    statusChangedBy: row.status_changed_by || null,
    publishedPageId: id(row.published_page_id),
    publishedPageVersionId: id(row.published_page_version_id),
    publishedAt: row.published_at || null,
    discardedAt: row.discarded_at || null,
    discardReason: row.discard_reason || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null
  };
}

function lockClause(forUpdate) {
  return forUpdate ? " FOR UPDATE" : "";
}

async function findById(id, { executor = db, forUpdate = false } = {}) {
  const [rows] = await executor.query(`SELECT ${COLUMNS} FROM ${TABLE} WHERE id = ? LIMIT 1${lockClause(forUpdate)}`, [id]);
  return mapRow(Array.isArray(rows) ? rows[0] : null);
}

/** A recruitment's draft holds one workspace per stage: the open one, otherwise the latest (history). */
async function findByDraftId(draftId, { executor = db, forUpdate = false } = {}) {
  const [rows] = await executor.query(
    `SELECT ${COLUMNS} FROM ${TABLE} WHERE draft_id = ? ORDER BY (open_recruitment_id IS NULL) ASC, id DESC LIMIT 1${lockClause(forUpdate)}`,
    [draftId]
  );
  return mapRow(Array.isArray(rows) ? rows[0] : null);
}

/**
 * True once db/migrations/2026-11-07-recruitment-single-draft.sql replaced the per-draft unique keys,
 * so one draft can hold several stage updates and page versions. False on any error (fail closed).
 */
async function singleDraftSchemaReady(executor = db) {
  try {
    const [rows] = await executor.query(
      `SELECT index_name AS name FROM information_schema.statistics
       WHERE table_schema = DATABASE()
         AND ((table_name = 'recruitment_update_workspaces' AND index_name = 'uq_rec_update_ws_draft')
           OR (table_name = 'page_versions' AND index_name IN ('uq_page_versions_page_draft', 'uq_page_versions_page_workspace')))`
    );
    const names = new Set((rows || []).map((r) => r.name || r.NAME || r.INDEX_NAME || r.index_name));
    return !names.has("uq_rec_update_ws_draft") && !names.has("uq_page_versions_page_draft") && names.has("uq_page_versions_page_workspace");
  } catch {
    return false;
  }
}

/** Workspace (open or history) recording a stage event; events are never shared between workspaces. */
async function findByEventId(eventId, { executor = db, forUpdate = false } = {}) {
  const [rows] = await executor.query(`SELECT ${COLUMNS} FROM ${TABLE} WHERE recruitment_event_id = ? ORDER BY id DESC LIMIT 1${lockClause(forUpdate)}`, [eventId]);
  return mapRow(Array.isArray(rows) ? rows[0] : null);
}

async function findOpenByRecruitmentId(recruitmentId, { executor = db, forUpdate = false } = {}) {
  const [rows] = await executor.query(
    `SELECT ${COLUMNS} FROM ${TABLE} WHERE open_recruitment_id = ? LIMIT 1${lockClause(forUpdate)}`,
    [recruitmentId]
  );
  return mapRow(Array.isArray(rows) ? rows[0] : null);
}

async function listByRecruitmentId(recruitmentId, { limit = 50 } = {}) {
  const n = Math.min(200, Math.max(1, parseInt(String(limit), 10) || 50));
  const [rows] = await db.query(`SELECT ${COLUMNS} FROM ${TABLE} WHERE recruitment_id = ? ORDER BY id DESC LIMIT ?`, [recruitmentId, n]);
  return (rows || []).map(mapRow);
}

async function listOpen({ limit = 200 } = {}) {
  const n = Math.min(500, Math.max(1, parseInt(String(limit), 10) || 200));
  const [rows] = await db.query(`SELECT ${COLUMNS} FROM ${TABLE} WHERE open_recruitment_id IS NOT NULL ORDER BY id DESC LIMIT ?`, [n]);
  return (rows || []).map(mapRow);
}

function duplicateOpenError() {
  const err = new Error("This recruitment already has a pending update. Continue or discard it first.");
  err.statusCode = 409;
  err.code = "pending_update_exists";
  return err;
}

/** Inside the caller's transaction. A second open workspace for the recruitment is refused by MySQL. */
async function insertWorkspace(conn, row) {
  try {
    const [result] = await conn.query(
      `INSERT INTO ${TABLE}
         (recruitment_id, recruitment_event_id, draft_id, event_type, mode, source, status, base_page_id, base_page_slug, base_content_sha256, created_by, status_changed_by)
       VALUES (?, ?, ?, ?, ?, ?, 'editing', ?, ?, ?, ?, ?)`,
      [
        row.recruitmentId,
        row.recruitmentEventId ?? null,
        row.draftId ?? null,
        String(row.eventType).slice(0, 32),
        row.mode === "delta" ? "delta" : "combined",
        String(row.source || "recruitment_detail").slice(0, 48),
        row.basePageId ?? null,
        row.basePageSlug ? String(row.basePageSlug).slice(0, 255) : null,
        row.baseContentSha256 || null,
        row.actor ? String(row.actor).slice(0, 128) : null,
        row.actor ? String(row.actor).slice(0, 128) : null
      ]
    );
    return result && result.insertId != null ? Number(result.insertId) : null;
  } catch (err) {
    if (err && (err.code === "ER_DUP_ENTRY" || err.errno === 1062)) throw duplicateOpenError();
    throw err;
  }
}

/** Status change guarded by the expected current status; false when the row was not in `from`. */
async function updateStatus(conn, id, { from, to, actor = null, discardReason = null }) {
  if (!STATUSES.includes(to)) throw new Error(`Unknown workspace status ${to}`);
  const fromList = (Array.isArray(from) ? from : [from]).filter((s) => STATUSES.includes(s));
  if (!fromList.length) return false;
  const sets = ["status = ?", "status_changed_by = ?"];
  const params = [to, actor ? String(actor).slice(0, 128) : null];
  if (to === "discarded") {
    sets.push("discarded_at = NOW()", "discard_reason = ?");
    params.push(discardReason ? String(discardReason).slice(0, 500) : null);
  }
  const [result] = await conn.query(
    `UPDATE ${TABLE} SET ${sets.join(", ")} WHERE id = ? AND status IN (${fromList.map(() => "?").join(", ")})`,
    [...params, id, ...fromList]
  );
  return Boolean(result && result.affectedRows > 0);
}

async function markPublished(conn, id, { pageId, pageVersionId = null, actor = null }) {
  const [result] = await conn.query(
    `UPDATE ${TABLE}
     SET status = 'published', status_changed_by = ?, published_page_id = ?, published_page_version_id = ?, published_at = NOW()
     WHERE id = ? AND status IN ('editing', 'ready_for_review')`,
    [actor ? String(actor).slice(0, 128) : null, pageId ?? null, pageVersionId ?? null, id]
  );
  return result && typeof result.affectedRows === "number" ? result.affectedRows > 0 : null;
}

module.exports = {
  TABLE,
  OPEN_STATUSES,
  STATUSES,
  tableExists,
  mapRow,
  findById,
  findByDraftId,
  singleDraftSchemaReady,
  findByEventId,
  findOpenByRecruitmentId,
  listByRecruitmentId,
  listOpen,
  insertWorkspace,
  updateStatus,
  markPublished
};
