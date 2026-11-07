"use strict";

/**
 * page_versions: immutable snapshots of a page's previously published content. This repository
 * only inserts and reads — there is deliberately no update or delete.
 */

const db = require("../config/db");

const TABLE = "page_versions";
const LIST_COLUMNS =
  "id, page_id, version_no, recruitment_id, snapshot_reason, slug, title, page_status, content_sha256, previous_event_id, previous_event_type, replaced_by_event_id, replaced_by_event_type, replaced_by_draft_id, replaced_by_workspace_id, content_published_at, actor, change_summary, created_at";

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

function parseJson(text) {
  if (text == null || text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function mapRow(row, { withContent = false } = {}) {
  if (!row) return null;
  const id = (v) => (v == null ? null : Number(v));
  const out = {
    id: Number(row.id),
    pageId: id(row.page_id),
    versionNo: id(row.version_no),
    recruitmentId: id(row.recruitment_id),
    snapshotReason: row.snapshot_reason,
    slug: row.slug,
    title: row.title || null,
    pageStatus: row.page_status || null,
    contentSha256: row.content_sha256,
    previousEventId: id(row.previous_event_id),
    previousEventType: row.previous_event_type || null,
    replacedByEventId: id(row.replaced_by_event_id),
    replacedByEventType: row.replaced_by_event_type || null,
    replacedByDraftId: id(row.replaced_by_draft_id),
    replacedByWorkspaceId: id(row.replaced_by_workspace_id),
    contentPublishedAt: row.content_published_at || null,
    actor: row.actor || null,
    changeSummary: row.change_summary || null,
    createdAt: row.created_at || null
  };
  if (withContent) {
    out.rawText = row.raw_text != null ? String(row.raw_text) : "";
    out.html = row.html != null ? String(row.html) : null;
    out.fields = parseJson(row.fields_json);
  }
  return out;
}

/** Next version number of a page; the caller holds the page row lock, which serializes publishes. */
async function nextVersionNo(conn, pageId) {
  const [rows] = await conn.query(`SELECT COALESCE(MAX(version_no), 0) AS v FROM ${TABLE} WHERE page_id = ?`, [pageId]);
  const row = Array.isArray(rows) ? rows[0] : null;
  return (row && Number(row.v) >= 0 ? Number(row.v) : 0) + 1;
}

async function findByPageAndDraft(conn, pageId, draftId) {
  const [rows] = await conn.query(`SELECT ${LIST_COLUMNS} FROM ${TABLE} WHERE page_id = ? AND replaced_by_draft_id = ? LIMIT 1`, [
    pageId,
    draftId
  ]);
  return mapRow(Array.isArray(rows) ? rows[0] : null);
}

async function findByPageAndWorkspace(conn, pageId, workspaceId) {
  const [rows] = await conn.query(`SELECT ${LIST_COLUMNS} FROM ${TABLE} WHERE page_id = ? AND replaced_by_workspace_id = ? LIMIT 1`, [
    pageId,
    workspaceId
  ]);
  return mapRow(Array.isArray(rows) ? rows[0] : null);
}

/** Inside the caller's transaction. Returns { id, versionNo } or null when MySQL reported no insert. */
async function insertSnapshot(conn, row) {
  const versionNo = await nextVersionNo(conn, row.pageId);
  const [result] = await conn.query(
    `INSERT INTO ${TABLE}
       (page_id, version_no, recruitment_id, snapshot_reason, slug, title, page_status, raw_text, html, fields_json, content_sha256,
        previous_event_id, previous_event_type, replaced_by_event_id, replaced_by_event_type, replaced_by_draft_id,
        replaced_by_workspace_id, content_published_at, actor, change_summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.pageId,
      versionNo,
      row.recruitmentId ?? null,
      String(row.reason || "pre_publish_update").slice(0, 48),
      String(row.slug || "").slice(0, 255),
      row.title != null ? String(row.title).slice(0, 500) : null,
      row.pageStatus != null ? String(row.pageStatus).slice(0, 64) : null,
      row.rawText != null ? String(row.rawText) : null,
      row.html != null ? String(row.html) : null,
      row.fields ? JSON.stringify(row.fields) : null,
      row.contentSha256,
      row.previousEventId ?? null,
      row.previousEventType ? String(row.previousEventType).slice(0, 32) : null,
      row.replacedByEventId ?? null,
      row.replacedByEventType ? String(row.replacedByEventType).slice(0, 32) : null,
      row.replacedByDraftId ?? null,
      row.replacedByWorkspaceId ?? null,
      row.contentPublishedAt || null,
      row.actor ? String(row.actor).slice(0, 128) : null,
      row.changeSummary ? String(row.changeSummary).slice(0, 1000) : null
    ]
  );
  if (!result || result.insertId == null) return null;
  return { id: Number(result.insertId), versionNo };
}

async function listByPageId(pageId, { limit = 50 } = {}) {
  const n = Math.min(200, Math.max(1, parseInt(String(limit), 10) || 50));
  const [rows] = await db.query(`SELECT ${LIST_COLUMNS} FROM ${TABLE} WHERE page_id = ? ORDER BY version_no DESC LIMIT ?`, [pageId, n]);
  return (rows || []).map((r) => mapRow(r));
}

async function listByRecruitmentId(recruitmentId, { limit = 50 } = {}) {
  const n = Math.min(200, Math.max(1, parseInt(String(limit), 10) || 50));
  const [rows] = await db.query(`SELECT ${LIST_COLUMNS} FROM ${TABLE} WHERE recruitment_id = ? ORDER BY id DESC LIMIT ?`, [recruitmentId, n]);
  return (rows || []).map((r) => mapRow(r));
}

async function getById(id) {
  const [rows] = await db.query(`SELECT * FROM ${TABLE} WHERE id = ? LIMIT 1`, [id]);
  return mapRow(Array.isArray(rows) ? rows[0] : null, { withContent: true });
}

module.exports = {
  TABLE,
  tableExists,
  mapRow,
  nextVersionNo,
  findByPageAndDraft,
  findByPageAndWorkspace,
  insertSnapshot,
  listByPageId,
  listByRecruitmentId,
  getById
};
