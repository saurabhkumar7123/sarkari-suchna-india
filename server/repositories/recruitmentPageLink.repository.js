"use strict";

const db = require("../config/db");

const LINKAGE_COLUMNS = "id, slug, recruitment_id, recruitment_event_id";

async function linkageColumnsExist() {
  try {
    const [rows] = await db.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'pages'
         AND column_name IN ('recruitment_id', 'recruitment_event_id')`
    );
    const names = new Set(rows.map((row) => row.COLUMN_NAME || row.column_name));
    return names.has("recruitment_id") && names.has("recruitment_event_id");
  } catch {
    return false;
  }
}

async function findPageLinkageById(pageId, executor = db) {
  const [rows] = await executor.query(
    `SELECT ${LINKAGE_COLUMNS} FROM pages WHERE id = ? AND deleted = 0 LIMIT 1`,
    [pageId]
  );
  return rows[0] || null;
}

/** Locked read inside the caller's transaction. */
async function findPageLinkageByIdForUpdate(conn, pageId) {
  const [rows] = await conn.query(
    `SELECT ${LINKAGE_COLUMNS} FROM pages WHERE id = ? AND deleted = 0 LIMIT 1 FOR UPDATE`,
    [pageId]
  );
  return rows[0] || null;
}

async function findPageLinkageBySlug(slug) {
  const [rows] = await db.query(
    `SELECT ${LINKAGE_COLUMNS} FROM pages WHERE slug = ? AND deleted = 0 LIMIT 1`,
    [slug]
  );
  return rows[0] || null;
}

/**
 * @param {number} pageId
 * @param {{ recruitment_id: number | null, recruitment_event_id: number | null }} linkage
 */
async function setPageLinkage(pageId, linkage, conn = null) {
  const executor = conn || db;
  const [result] = await executor.query(
    `UPDATE pages
     SET recruitment_id = ?, recruitment_event_id = ?
     WHERE id = ? AND deleted = 0`,
    [linkage.recruitment_id ?? null, linkage.recruitment_event_id ?? null, pageId]
  );
  if (result.affectedRows === 0) {
    return null;
  }
  return findPageLinkageById(pageId, executor);
}

/**
 * @param {{ recruitment_id: number, page?: number, limit?: number }} opts
 */
async function listPageLinkagesByRecruitmentId(opts = {}) {
  const page = Math.max(1, parseInt(String(opts.page || 1), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(opts.limit || 20), 10) || 20));
  const offset = (page - 1) * limit;
  const params = [opts.recruitment_id];
  const where = "WHERE deleted = 0 AND recruitment_id = ?";

  const [[countRow]] = await db.query(`SELECT COUNT(*) AS total FROM pages ${where}`, params);
  const [rows] = await db.query(
    `SELECT ${LINKAGE_COLUMNS}
     FROM pages ${where}
     ORDER BY id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return {
    data: rows,
    pagination: {
      page,
      limit,
      total: countRow && countRow.total != null ? Number(countRow.total) : 0
    }
  };
}

/**
 * @param {{ recruitment_event_id: number, page?: number, limit?: number }} opts
 */
async function listPageLinkagesByRecruitmentEventId(opts = {}) {
  const page = Math.max(1, parseInt(String(opts.page || 1), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(opts.limit || 20), 10) || 20));
  const offset = (page - 1) * limit;
  const params = [opts.recruitment_event_id];
  const where = "WHERE deleted = 0 AND recruitment_event_id = ?";

  const [[countRow]] = await db.query(`SELECT COUNT(*) AS total FROM pages ${where}`, params);
  const [rows] = await db.query(
    `SELECT ${LINKAGE_COLUMNS}
     FROM pages ${where}
     ORDER BY id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return {
    data: rows,
    pagination: {
      page,
      limit,
      total: countRow && countRow.total != null ? Number(countRow.total) : 0
    }
  };
}

async function clearLinkagesByRecruitmentId(recruitmentId, conn = null) {
  const ready = await linkageColumnsExist();
  if (!ready) return 0;
  const [result] = await (conn || db).query(
    `UPDATE pages
     SET recruitment_id = NULL, recruitment_event_id = NULL
     WHERE recruitment_id = ?`,
    [recruitmentId]
  );
  return Number(result.affectedRows) || 0;
}

/**
 * Pages linked to a recruitment_id that no longer exists (or orphaned event ids).
 */
async function countBrokenPageLinks() {
  const ready = await linkageColumnsExist();
  if (!ready) return 0;
  try {
    const [[row]] = await db.query(
      `SELECT COUNT(*) AS total
       FROM pages p
       WHERE p.deleted = 0
         AND p.recruitment_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM recruitments r WHERE r.id = p.recruitment_id
         )`
    );
    return Number(row && row.total) || 0;
  } catch {
    return 0;
  }
}

/**
 * Compare-and-set linkage inside the caller's transaction (the caller records the audit row):
 * written only while the page still has `expectedRecruitmentId` (NULL-safe) and the event belongs
 * to the new recruitment. Returns affectedRows, or null when the driver reported none.
 */
async function setPageLinkageGuarded(conn, pageId, { recruitmentId, recruitmentEventId }, expectedRecruitmentId) {
  const { normalizeBinding, eventBelongsCondition } = require("./recruitmentBindingGuard");
  const binding = normalizeBinding(recruitmentId, recruitmentEventId);
  const eventOk = eventBelongsCondition(binding);
  const [result] = await conn.query(
    `UPDATE pages SET recruitment_id = ?, recruitment_event_id = ?
     WHERE id = ? AND deleted = 0 AND recruitment_id <=> ? AND ${eventOk.sql}`,
    [binding.recruitmentId, binding.recruitmentEventId, pageId, expectedRecruitmentId ?? null, ...eventOk.params]
  );
  return result && typeof result.affectedRows === "number" ? result.affectedRows : null;
}

/** Every page bound to the recruitment — live and in Trash — so a trashed canonical page is never "missing". */
async function listAllPagesByRecruitmentId(recruitmentId, executor = db) {
  const [rows] = await executor.query(
    `SELECT id, slug, title, status, deleted, recruitment_id, recruitment_event_id, content_updated_at, updated_at, created_at
     FROM pages WHERE recruitment_id = ? ORDER BY id ASC LIMIT 50`,
    [recruitmentId]
  );
  return rows || [];
}

/** Locked inside the caller's transaction: other pages (live or in Trash) already bound to the recruitment. */
async function findOtherRecruitmentPagesForUpdate(conn, recruitmentId, excludePageId) {
  const [rows] = await conn.query("SELECT id, slug, deleted FROM pages WHERE recruitment_id = ? AND id <> ? FOR UPDATE", [
    recruitmentId,
    excludePageId
  ]);
  return rows || [];
}

module.exports = {
  linkageColumnsExist,
  listAllPagesByRecruitmentId,
  findOtherRecruitmentPagesForUpdate,
  findPageLinkageById,
  findPageLinkageByIdForUpdate,
  findPageLinkageBySlug,
  setPageLinkage,
  setPageLinkageGuarded,
  clearLinkagesByRecruitmentId,
  listPageLinkagesByRecruitmentId,
  listPageLinkagesByRecruitmentEventId,
  countBrokenPageLinks
};
