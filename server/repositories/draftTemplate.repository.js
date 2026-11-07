"use strict";

/**
 * Draft Template persistence (db/migrations/2026-10-20-draft-templates.sql).
 * Parameterized queries only. Writes that must be atomic take the caller's connection.
 */

const db = require("../config/db");

const TABLES = Object.freeze(["draft_templates", "draft_template_versions", "draft_template_audit"]);

let tablesReadyCache = null;

async function tablesReady() {
  if (tablesReadyCache === true) return true;
  try {
    const [rows] = await db.query(
      `SELECT table_name AS name FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name IN (${TABLES.map(() => "?").join(", ")})`,
      TABLES
    );
    const names = new Set(rows.map((r) => String(r.name || r.TABLE_NAME)));
    tablesReadyCache = TABLES.every((t) => names.has(t)) ? true : null;
    return tablesReadyCache === true;
  } catch {
    return false;
  }
}

function resetCache() {
  tablesReadyCache = null;
}

function parseJson(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

function iso(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function q(conn) {
  return conn || db;
}

const TEMPLATE_SELECT = `
  SELECT t.*, v.version_no AS current_version_no, v.definition_sha AS current_sha, v.definition_json AS current_definition_json,
    (SELECT COUNT(*) FROM draft_template_versions c WHERE c.template_id = t.id) AS version_count
  FROM draft_templates t
  LEFT JOIN draft_template_versions v ON v.id = t.current_version_id`;

function mapTemplate(row, { withDefinition = false } = {}) {
  if (!row) return null;
  return {
    id: Number(row.id),
    ref: String(row.id),
    templateKey: row.template_key,
    name: row.name,
    description: row.description || "",
    stage: row.stage,
    status: row.status,
    isDefault: row.default_stage_key != null,
    currentVersionId: row.current_version_id != null ? Number(row.current_version_id) : null,
    currentVersionNo: row.current_version_no != null ? Number(row.current_version_no) : null,
    sha: row.current_sha || null,
    versionCount: Number(row.version_count || 0),
    basedOn: row.based_on || null,
    rowVersion: Number(row.row_version || 1),
    createdBy: row.created_by || null,
    updatedBy: row.updated_by || null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(withDefinition ? { definition: parseJson(row.current_definition_json) } : {})
  };
}

function mapVersion(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    templateId: Number(row.template_id),
    versionNo: Number(row.version_no),
    sha: row.definition_sha,
    changeNote: row.change_note || null,
    createdBy: row.created_by || null,
    createdAt: iso(row.created_at),
    ...(row.definition_json !== undefined ? { definition: parseJson(row.definition_json) } : {})
  };
}

async function listTemplates(opts = {}) {
  const where = [];
  const params = [];
  if (opts.stage) {
    where.push("t.stage = ?");
    params.push(opts.stage);
  }
  if (opts.status) {
    where.push("t.status = ?");
    params.push(opts.status);
  }
  const [rows] = await db.query(
    `${TEMPLATE_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY t.stage ASC, t.updated_at DESC, t.id DESC LIMIT 200`,
    params
  );
  return rows.map((r) => mapTemplate(r));
}

async function getTemplate(id, conn) {
  const [rows] = await q(conn).query(`${TEMPLATE_SELECT} WHERE t.id = ? LIMIT 1`, [id]);
  return mapTemplate(rows[0], { withDefinition: true });
}

/** Row lock on the template inside the caller's transaction. */
async function lockTemplate(conn, id) {
  const [rows] = await conn.query("SELECT id FROM draft_templates WHERE id = ? FOR UPDATE", [id]);
  if (!rows.length) return null;
  return getTemplate(id, conn);
}

async function getDefaultForStage(stage, conn) {
  const [rows] = await q(conn).query(`${TEMPLATE_SELECT} WHERE t.default_stage_key = ? AND t.status = 'available' LIMIT 1`, [stage]);
  return mapTemplate(rows[0], { withDefinition: true });
}

async function insertTemplate(conn, t) {
  const [res] = await conn.query(
    `INSERT INTO draft_templates (template_key, name, description, stage, status, based_on, created_by, updated_by)
     VALUES (?, ?, ?, ?, 'available', ?, ?, ?)`,
    [t.templateKey, t.name, t.description || null, t.stage, t.basedOn || null, t.actor || null, t.actor || null]
  );
  return Number(res.insertId);
}

async function nextVersionNo(conn, templateId) {
  const [[row]] = await conn.query("SELECT COALESCE(MAX(version_no), 0) + 1 AS next FROM draft_template_versions WHERE template_id = ?", [templateId]);
  return Number(row.next);
}

async function insertVersion(conn, v) {
  const [res] = await conn.query(
    `INSERT INTO draft_template_versions (template_id, version_no, definition_json, definition_sha, change_note, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [v.templateId, v.versionNo, JSON.stringify(v.definition), v.sha, v.changeNote || null, v.actor || null]
  );
  return Number(res.insertId);
}

/** Optimistic update: false when `expectedRowVersion` is stale. */
async function updateTemplate(conn, id, { expectedRowVersion, name, description, currentVersionId, actor }) {
  const sets = ["row_version = row_version + 1", "updated_by = ?"];
  const params = [actor || null];
  if (name !== undefined) {
    sets.push("name = ?");
    params.push(name);
  }
  if (description !== undefined) {
    sets.push("description = ?");
    params.push(description || null);
  }
  if (currentVersionId !== undefined) {
    sets.push("current_version_id = ?");
    params.push(currentVersionId);
  }
  const [res] = await conn.query(`UPDATE draft_templates SET ${sets.join(", ")} WHERE id = ? AND row_version = ?`, [...params, id, expectedRowVersion]);
  return res.affectedRows > 0;
}

async function clearDefaultForStage(conn, stage, actor) {
  const [res] = await conn.query(
    "UPDATE draft_templates SET default_stage_key = NULL, row_version = row_version + 1, updated_by = ? WHERE default_stage_key = ?",
    [actor || null, stage]
  );
  return res.affectedRows;
}

async function setDefault(conn, id, { stage, expectedRowVersion, actor }) {
  const [res] = await conn.query(
    "UPDATE draft_templates SET default_stage_key = ?, row_version = row_version + 1, updated_by = ? WHERE id = ? AND row_version = ? AND status = 'available'",
    [stage, actor || null, id, expectedRowVersion]
  );
  return res.affectedRows > 0;
}

async function clearDefault(conn, id, { expectedRowVersion, actor }) {
  const [res] = await conn.query(
    "UPDATE draft_templates SET default_stage_key = NULL, row_version = row_version + 1, updated_by = ? WHERE id = ? AND row_version = ?",
    [actor || null, id, expectedRowVersion]
  );
  return res.affectedRows > 0;
}

async function setStatus(conn, id, { status, expectedRowVersion, actor }) {
  const [res] = await conn.query(
    "UPDATE draft_templates SET status = ?, row_version = row_version + 1, updated_by = ? WHERE id = ? AND row_version = ? AND default_stage_key IS NULL",
    [status, actor || null, id, expectedRowVersion]
  );
  return res.affectedRows > 0;
}

async function listVersions(templateId, conn) {
  const [rows] = await q(conn).query(
    `SELECT id, template_id, version_no, definition_sha, change_note, created_by, created_at
     FROM draft_template_versions WHERE template_id = ? ORDER BY version_no DESC LIMIT 200`,
    [templateId]
  );
  return rows.map(mapVersion);
}

async function getVersion(versionId, conn) {
  const [rows] = await q(conn).query("SELECT * FROM draft_template_versions WHERE id = ? LIMIT 1", [versionId]);
  return mapVersion(rows[0]);
}

/** Row lock on one version inside the caller's transaction (definition not loaded). */
async function lockVersion(conn, versionId) {
  const [rows] = await conn.query(
    "SELECT id, template_id, version_no, definition_sha, change_note, created_by, created_at FROM draft_template_versions WHERE id = ? FOR UPDATE",
    [versionId]
  );
  return mapVersion(rows[0]);
}

/**
 * Generator drafts (any status) whose payload may pin this template: `payload.draftTemplate` or
 * `payload.draftTemplateStageUpdates`. The LIKE filters only narrow the scan (payloads are
 * JSON.stringify output); the caller decides from the parsed payload. Rows are share-locked so
 * a concurrent draft write waits until the caller's transaction ends.
 */
async function findDraftsMentioningTemplate(conn, templateId) {
  try {
    const [rows] = await conn.query(
      `SELECT id, title, status, payload FROM generator_drafts
       WHERE payload LIKE ? AND payload LIKE ?
       ORDER BY id ASC LOCK IN SHARE MODE`,
      ['%"draftTemplate%', `%"ref":"${Number(templateId)}"%`]
    );
    return rows.map((r) => ({ id: Number(r.id), title: r.title || "", status: r.status, payload: parseJson(r.payload, null) }));
  } catch (err) {
    if (err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146)) return [];
    throw err;
  }
}

/** Deletes one version row of `templateId`; returns the number of rows removed (0 or 1). */
async function deleteVersion(conn, { templateId, versionId }) {
  const [res] = await conn.query("DELETE FROM draft_template_versions WHERE id = ? AND template_id = ?", [versionId, templateId]);
  return Number(res.affectedRows || 0);
}

/**
 * Deletes a template and its versions (the version FK is ON DELETE RESTRICT, so versions go
 * first). The template row is removed only at `expectedRowVersion` and while it is not a stage
 * default; `deleted` is false otherwise and the caller must roll back.
 */
async function deleteTemplate(conn, { id, expectedRowVersion }) {
  const [vres] = await conn.query("DELETE FROM draft_template_versions WHERE template_id = ?", [id]);
  const [tres] = await conn.query("DELETE FROM draft_templates WHERE id = ? AND row_version = ? AND default_stage_key IS NULL", [id, expectedRowVersion]);
  return { deleted: Number(tres.affectedRows || 0) === 1, versionsDeleted: Number(vres.affectedRows || 0) };
}

async function insertAudit(conn, entry) {
  await q(conn).query(
    `INSERT INTO draft_template_audit (template_id, version_id, draft_id, action, actor, details_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      entry.templateId ?? null,
      entry.versionId ?? null,
      entry.draftId ?? null,
      String(entry.action).slice(0, 64),
      entry.actor ? String(entry.actor).slice(0, 120) : null,
      entry.details ? JSON.stringify(entry.details).slice(0, 60000) : null
    ]
  );
}

async function listAudit(opts = {}) {
  const where = [];
  const params = [];
  if (opts.templateId) {
    where.push("template_id = ?");
    params.push(opts.templateId);
  }
  if (opts.draftId) {
    where.push("draft_id = ?");
    params.push(opts.draftId);
  }
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 50, 1), 200);
  const [rows] = await db.query(`SELECT * FROM draft_template_audit ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`, [...params, limit]);
  return rows.map((r) => ({
    id: Number(r.id),
    templateId: r.template_id != null ? Number(r.template_id) : null,
    versionId: r.version_id != null ? Number(r.version_id) : null,
    draftId: r.draft_id != null ? Number(r.draft_id) : null,
    action: r.action,
    actor: r.actor || null,
    details: parseJson(r.details_json),
    createdAt: iso(r.created_at)
  }));
}

async function getConnection() {
  return db.getConnection();
}

module.exports = {
  TABLES,
  tablesReady,
  resetCache,
  getConnection,
  listTemplates,
  getTemplate,
  lockTemplate,
  getDefaultForStage,
  insertTemplate,
  nextVersionNo,
  insertVersion,
  updateTemplate,
  clearDefaultForStage,
  setDefault,
  clearDefault,
  setStatus,
  listVersions,
  getVersion,
  lockVersion,
  findDraftsMentioningTemplate,
  deleteVersion,
  deleteTemplate,
  insertAudit,
  listAudit
};
