"use strict";

/**
 * Template Builder persistence (db/migrations/2026-10-18-template-builder.sql, plus the
 * template and run archive tables from 2026-10-26 / 2026-10-28).
 * Parameterized queries only. Mutations that must be atomic take a connection from
 * the service's transaction.
 */

const db = require("../config/db");

const TABLES = Object.freeze([
  "extraction_templates",
  "extraction_template_versions",
  "extraction_template_runs",
  "extraction_template_suggestions",
  "extraction_template_audit"
]);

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

const ARCHIVE_TABLE = "extraction_template_archive";
let archiveReadyCache = null;

/** db/migrations/2026-10-26-template-builder-archive.sql applied. */
async function archiveReady() {
  if (archiveReadyCache === true) return true;
  try {
    const [rows] = await db.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1",
      [ARCHIVE_TABLE]
    );
    archiveReadyCache = rows.length ? true : null;
    return archiveReadyCache === true;
  } catch {
    return false;
  }
}

const RUN_ARCHIVE_TABLE = "extraction_template_run_archive";
let runArchiveReadyCache = null;

/** db/migrations/2026-10-28-template-builder-run-archive.sql applied. */
async function runArchiveReady() {
  if (runArchiveReadyCache === true) return true;
  try {
    const [rows] = await db.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1",
      [RUN_ARCHIVE_TABLE]
    );
    runArchiveReadyCache = rows.length ? true : null;
    return runArchiveReadyCache === true;
  } catch {
    return false;
  }
}

function resetCache() {
  tablesReadyCache = null;
  archiveReadyCache = null;
  runArchiveReadyCache = null;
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

/* ------------------------------------------------------------------ */
/* Templates                                                           */
/* ------------------------------------------------------------------ */

function mapTemplate(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    ref: `db:${row.id}`,
    templateKey: row.template_key,
    name: row.name,
    documentFamily: row.document_family,
    scope: row.scope,
    sourceName: row.source_name || null,
    sourceUrl: row.source_url || null,
    sourceHost: row.source_host || null,
    monitoredSiteId: row.monitored_site_id != null ? Number(row.monitored_site_id) : null,
    status: row.status,
    activeVersionId: row.active_version_id != null ? Number(row.active_version_id) : null,
    duplicatedFrom: row.duplicated_from || null,
    archivedAt: iso(row.archived_at),
    archivedBy: row.archived_by || null,
    rowVersion: Number(row.row_version || 1),
    createdBy: row.created_by || null,
    updatedBy: row.updated_by || null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    activeVersionNo: row.active_version_no != null ? Number(row.active_version_no) : null,
    latestVersionNo: row.latest_version_no != null ? Number(row.latest_version_no) : null,
    lastTest: row.last_test_id
      ? {
          runId: Number(row.last_test_id),
          at: iso(row.last_test_at),
          eligible: Boolean(row.last_test_eligible),
          missingRequired: Number(row.last_test_missing || 0),
          blocks: Number(row.last_test_blocks || 0),
          evidenceCoverage: row.last_test_coverage != null ? Number(row.last_test_coverage) : null,
          versionId: row.last_test_version_id != null ? Number(row.last_test_version_id) : null
        }
      : null
  };
}

const ARCHIVE_JOIN = `LEFT JOIN ${ARCHIVE_TABLE} ta ON ta.template_id = t.id`;

function archiveCols(withArchive) {
  return withArchive
    ? "ta.archived_at AS archived_at, ta.archived_by AS archived_by"
    : "NULL AS archived_at, NULL AS archived_by";
}

function templateListSelect(withArchive) {
  return `
  SELECT t.*, ${archiveCols(withArchive)},
    av.version_no AS active_version_no,
    (SELECT MAX(v2.version_no) FROM extraction_template_versions v2 WHERE v2.template_id = t.id) AS latest_version_no,
    lr.id AS last_test_id, lr.created_at AS last_test_at, lr.activation_eligible AS last_test_eligible,
    lr.missing_required_count AS last_test_missing, lr.block_count AS last_test_blocks,
    lr.evidence_coverage AS last_test_coverage, lr.version_id AS last_test_version_id
  FROM extraction_templates t
  ${withArchive ? ARCHIVE_JOIN : ""}
  LEFT JOIN extraction_template_versions av ON av.id = t.active_version_id
  LEFT JOIN extraction_template_runs lr ON lr.id = (
    SELECT r.id FROM extraction_template_runs r
    WHERE r.template_id = t.id AND r.purpose = 'template_test'
    ORDER BY r.id DESC LIMIT 1
  )`;
}

/** Archived templates are hidden unless `status: "archived"` asks for them. */
async function listTemplates(opts = {}) {
  const withArchive = await archiveReady();
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 25, 1), 100);
  const page = Math.max(parseInt(opts.page, 10) || 1, 1);
  const archived = opts.status === "archived";
  if (archived && !withArchive) return { data: [], pagination: { page, limit, total: 0 } };
  const where = [];
  const params = [];
  if (withArchive) where.push(archived ? "ta.template_id IS NOT NULL" : "ta.template_id IS NULL");
  if (opts.search) {
    where.push(
      "(t.name LIKE ? OR t.template_key LIKE ? OR t.source_name LIKE ? OR t.source_host LIKE ?)"
    );
    const like = `%${String(opts.search).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    params.push(like, like, like, like);
  }
  if (opts.family) {
    where.push("t.document_family = ?");
    params.push(opts.family);
  }
  if (opts.scope) {
    where.push("t.scope = ?");
    params.push(opts.scope);
  }
  if (opts.status && !archived) {
    where.push("t.status = ?");
    params.push(opts.status);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [[countRow]] = await db.query(
    `SELECT COUNT(*) AS total FROM extraction_templates t ${withArchive ? ARCHIVE_JOIN : ""} ${whereSql}`,
    params
  );
  const [rows] = await db.query(
    `${templateListSelect(withArchive)} ${whereSql} ORDER BY t.updated_at DESC, t.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, (page - 1) * limit]
  );
  return {
    data: rows.map(mapTemplate),
    pagination: { page, limit, total: Number(countRow.total || 0) }
  };
}

async function getTemplate(id, conn) {
  const [rows] = await q(conn).query(
    `${templateListSelect(await archiveReady())} WHERE t.id = ? LIMIT 1`,
    [id]
  );
  return mapTemplate(rows[0]);
}

async function lockTemplate(conn, id) {
  const withArchive = await archiveReady();
  const [rows] = await conn.query(
    `SELECT t.*, ${archiveCols(withArchive)} FROM extraction_templates t ${withArchive ? ARCHIVE_JOIN : ""} WHERE t.id = ? FOR UPDATE`,
    [id]
  );
  return mapTemplate(rows[0]);
}

/** False when the template is already archived. */
async function archiveTemplate(conn, id, { actor, note }) {
  const [res] = await conn.query(
    `INSERT IGNORE INTO ${ARCHIVE_TABLE} (template_id, archived_by, note) VALUES (?, ?, ?)`,
    [id, actor || null, note || null]
  );
  return res.affectedRows === 1;
}

async function lockTemplateDeleteReferences(conn, id) {
  const [runs] = await conn.query(
    `SELECT r.id FROM extraction_template_runs r
     WHERE r.template_id = ? OR r.template_ref = ? OR r.template_ref LIKE ? OR r.version_id IN (
       SELECT v.id FROM extraction_template_versions v WHERE v.template_id = ?
     ) FOR UPDATE`,
    [id, `db:${id}`, `db:${id}@%`, id]
  );
  const [versions] = await conn.query(
    "SELECT id FROM extraction_template_versions WHERE template_id = ? FOR UPDATE",
    [id]
  );
  const [suggestions] = await conn.query(
    "SELECT id FROM extraction_template_suggestions WHERE created_template_id = ? FOR UPDATE",
    [id]
  );
  return {
    runIds: runs.map((r) => Number(r.id)),
    versionIds: versions.map((r) => Number(r.id)),
    suggestionIds: suggestions.map((r) => Number(r.id))
  };
}

/** Delete only an archived, unreferenced template with at most its initial version. */
async function deleteArchivedTemplate(conn, id) {
  const [archived] = await conn.query(
    `SELECT template_id FROM ${ARCHIVE_TABLE} WHERE template_id = ? FOR UPDATE`,
    [id]
  );
  if (!archived.length) return false;
  const refs = await lockTemplateDeleteReferences(conn, id);
  if (refs.runIds.length || refs.versionIds.length > 1 || refs.suggestionIds.length) return false;
  await conn.query("DELETE FROM extraction_template_versions WHERE template_id = ?", [id]);
  await conn.query(`DELETE FROM ${ARCHIVE_TABLE} WHERE template_id = ?`, [id]);
  const [res] = await conn.query(
    "DELETE FROM extraction_templates WHERE id = ? AND status <> 'active'",
    [id]
  );
  return res.affectedRows === 1;
}

async function insertTemplate(conn, t) {
  const [res] = await conn.query(
    `INSERT INTO extraction_templates
       (template_key, name, document_family, scope, source_name, source_url, source_host, monitored_site_id, status, duplicated_from, created_by, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
    [
      t.templateKey,
      t.name,
      t.documentFamily,
      t.scope,
      t.sourceName || null,
      t.sourceUrl || null,
      t.sourceHost || null,
      t.monitoredSiteId || null,
      t.duplicatedFrom || null,
      t.actor || null,
      t.actor || null
    ]
  );
  return Number(res.insertId);
}

async function updateTemplateMeta(conn, id, patch, expectedRowVersion) {
  const [res] = await conn.query(
    `UPDATE extraction_templates
       SET name = ?, source_name = ?, source_url = ?, source_host = ?, monitored_site_id = ?, updated_by = ?, row_version = row_version + 1
     WHERE id = ? AND row_version = ?`,
    [
      patch.name,
      patch.sourceName || null,
      patch.sourceUrl || null,
      patch.sourceHost || null,
      patch.monitoredSiteId || null,
      patch.actor || null,
      id,
      expectedRowVersion
    ]
  );
  return res.affectedRows === 1;
}

async function setTemplateActive(conn, id, { versionId, scopeKey, actor }) {
  const [res] = await conn.query(
    `UPDATE extraction_templates
       SET status = 'active', active_version_id = ?, active_scope_key = ?, updated_by = ?, row_version = row_version + 1
     WHERE id = ?`,
    [versionId, scopeKey, actor || null, id]
  );
  return res.affectedRows === 1;
}

async function setTemplateDisabled(conn, id, actor) {
  const [res] = await conn.query(
    `UPDATE extraction_templates
       SET status = 'disabled', active_version_id = NULL, active_scope_key = NULL, updated_by = ?, row_version = row_version + 1
     WHERE id = ? AND status = 'active'`,
    [actor || null, id]
  );
  return res.affectedRows === 1;
}

async function touchTemplate(conn, id, actor) {
  await conn.query(
    "UPDATE extraction_templates SET updated_by = ?, row_version = row_version + 1 WHERE id = ?",
    [actor || null, id]
  );
}

async function findActiveByScopeKey(conn, scopeKey) {
  const [rows] = await q(conn).query(
    "SELECT * FROM extraction_templates WHERE active_scope_key = ? LIMIT 1",
    [scopeKey]
  );
  return mapTemplate(rows[0]);
}

/** Active templates with their active version definition (template selection input). */
async function listActiveTemplatesWithVersions() {
  const [rows] = await db.query(
    `SELECT t.*, v.id AS v_id, v.version_no AS v_no, v.definition_json AS v_def, v.definition_sha AS v_sha, v.state AS v_state
     FROM extraction_templates t
     JOIN extraction_template_versions v ON v.id = t.active_version_id
     WHERE t.status = 'active'`
  );
  return rows.map((row) => ({
    ...mapTemplate(row),
    version: {
      id: Number(row.v_id),
      versionNo: Number(row.v_no),
      state: row.v_state,
      definition: parseJson(row.v_def),
      definitionSha: row.v_sha
    }
  }));
}

/* ------------------------------------------------------------------ */
/* Versions                                                            */
/* ------------------------------------------------------------------ */

function mapVersion(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    templateId: Number(row.template_id),
    versionNo: Number(row.version_no),
    state: row.state,
    definition: parseJson(row.definition_json),
    definitionSha: row.definition_sha,
    basedOn: row.based_on || null,
    changeNote: row.change_note || null,
    lastTestRunId: row.last_test_run_id != null ? Number(row.last_test_run_id) : null,
    createdBy: row.created_by || null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    activatedAt: iso(row.activated_at),
    activatedBy: row.activated_by || null
  };
}

async function listVersions(templateId) {
  const [rows] = await db.query(
    "SELECT * FROM extraction_template_versions WHERE template_id = ? ORDER BY version_no DESC",
    [templateId]
  );
  return rows.map(mapVersion);
}

async function getVersion(id, conn) {
  const [rows] = await q(conn).query(
    "SELECT * FROM extraction_template_versions WHERE id = ? LIMIT 1",
    [id]
  );
  return mapVersion(rows[0]);
}

async function lockVersion(conn, id) {
  const [rows] = await conn.query(
    "SELECT * FROM extraction_template_versions WHERE id = ? FOR UPDATE",
    [id]
  );
  return mapVersion(rows[0]);
}

async function findDraftVersion(conn, templateId) {
  const [rows] = await q(conn).query(
    "SELECT * FROM extraction_template_versions WHERE template_id = ? AND state = 'draft' ORDER BY version_no DESC LIMIT 1",
    [templateId]
  );
  return mapVersion(rows[0]);
}

async function nextVersionNo(conn, templateId) {
  const [[row]] = await conn.query(
    "SELECT COALESCE(MAX(version_no), 0) + 1 AS n FROM extraction_template_versions WHERE template_id = ?",
    [templateId]
  );
  return Number(row.n);
}

async function insertVersion(conn, v) {
  const [res] = await conn.query(
    `INSERT INTO extraction_template_versions (template_id, version_no, state, definition_json, definition_sha, based_on, change_note, created_by)
     VALUES (?, ?, 'draft', ?, ?, ?, ?, ?)`,
    [
      v.templateId,
      v.versionNo,
      JSON.stringify(v.definition),
      v.definitionSha,
      v.basedOn || null,
      v.changeNote || null,
      v.actor || null
    ]
  );
  return Number(res.insertId);
}

async function updateDraftVersion(conn, id, { definition, definitionSha, changeNote }) {
  const [res] = await conn.query(
    `UPDATE extraction_template_versions SET definition_json = ?, definition_sha = ?, change_note = ?, last_test_run_id = NULL
     WHERE id = ? AND state = 'draft'`,
    [JSON.stringify(definition), definitionSha, changeNote || null, id]
  );
  return res.affectedRows === 1;
}

async function setVersionState(conn, id, state, { actor, fromStates } = {}) {
  const params = [state];
  let extra = "";
  if (state === "active") {
    extra = ", activated_at = CURRENT_TIMESTAMP, activated_by = ?";
    params.push(actor || null);
  }
  params.push(id);
  let guard = "";
  if (fromStates && fromStates.length) {
    guard = ` AND state IN (${fromStates.map(() => "?").join(", ")})`;
    params.push(...fromStates);
  }
  const [res] = await conn.query(
    `UPDATE extraction_template_versions SET state = ?${extra} WHERE id = ?${guard}`,
    params
  );
  return res.affectedRows === 1;
}

async function setVersionLastTest(id, runId, definitionSha) {
  await db.query(
    "UPDATE extraction_template_versions SET last_test_run_id = ? WHERE id = ? AND definition_sha = ?",
    [runId, id, definitionSha]
  );
}

/* ------------------------------------------------------------------ */
/* Runs                                                                */
/* ------------------------------------------------------------------ */

function mapRun(row, { withPayload = true } = {}) {
  if (!row) return null;
  const out = {
    id: Number(row.id),
    purpose: row.purpose,
    status: row.status,
    templateRef: row.template_ref || null,
    templateId: row.template_id != null ? Number(row.template_id) : null,
    versionId: row.version_id != null ? Number(row.version_id) : null,
    definitionSha: row.definition_sha || null,
    selectionLevel: row.selection_level || null,
    sourceName: row.source_name || null,
    sourceUrl: row.source_url || null,
    sourceHost: row.source_host || null,
    sourceAuthorized: Boolean(row.source_authorized),
    monitoredSiteId: row.monitored_site_id != null ? Number(row.monitored_site_id) : null,
    sampleSha256: row.sample_sha256,
    sampleName: row.sample_name || null,
    sampleBytes: row.sample_bytes != null ? Number(row.sample_bytes) : null,
    pageCount: row.page_count != null ? Number(row.page_count) : null,
    documentType: row.document_type || null,
    documentFamily: row.document_family || null,
    documentTypeOverride: row.document_type_override || null,
    layoutFingerprint: row.layout_fingerprint || null,
    missingRequiredCount: Number(row.missing_required_count || 0),
    blockCount: Number(row.block_count || 0),
    evidenceCoverage: row.evidence_coverage != null ? Number(row.evidence_coverage) : null,
    activationEligible: Boolean(row.activation_eligible),
    draftId: row.draft_id != null ? Number(row.draft_id) : null,
    reviewId: row.review_id != null ? Number(row.review_id) : null,
    revision: Number(row.revision || 1),
    createdBy: row.created_by || null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    archivedAt: iso(row.run_archived_at),
    archivedBy: row.run_archived_by || null
  };
  if (withPayload) {
    out.extraction = parseJson(row.extraction_json);
    out.result = parseJson(row.result_json);
    out.corrections = parseJson(row.corrections_json, {}) || {};
    out.matchResolution = parseJson(row.match_resolution_json);
  }
  return out;
}

async function insertRun(r, conn) {
  const [res] = await q(conn).query(
    `INSERT INTO extraction_template_runs
       (purpose, status, template_ref, template_id, version_id, definition_sha, selection_level, source_name, source_url, source_host,
        source_authorized, monitored_site_id, sample_sha256, sample_name, sample_bytes, page_count, document_type, document_family,
        document_type_override, layout_fingerprint, missing_required_count, block_count, evidence_coverage, activation_eligible,
        extraction_json, result_json, corrections_json, match_resolution_json, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      r.purpose,
      r.status || "previewed",
      r.templateRef || null,
      r.templateId || null,
      r.versionId || null,
      r.definitionSha || null,
      r.selectionLevel || null,
      r.sourceName || null,
      r.sourceUrl || null,
      r.sourceHost || null,
      r.sourceAuthorized ? 1 : 0,
      r.monitoredSiteId || null,
      r.sampleSha256,
      r.sampleName || null,
      r.sampleBytes || null,
      r.pageCount || null,
      r.documentType || null,
      r.documentFamily || null,
      r.documentTypeOverride || null,
      r.layoutFingerprint || null,
      r.missingRequiredCount || 0,
      r.blockCount || 0,
      r.evidenceCoverage != null ? r.evidenceCoverage : null,
      r.activationEligible ? 1 : 0,
      r.extraction ? JSON.stringify(r.extraction) : null,
      r.result ? JSON.stringify(r.result) : null,
      JSON.stringify(r.corrections || {}),
      r.matchResolution ? JSON.stringify(r.matchResolution) : null,
      r.actor || null
    ]
  );
  return Number(res.insertId);
}

const RUN_ARCHIVE_JOIN = `LEFT JOIN ${RUN_ARCHIVE_TABLE} ra ON ra.run_id = r.id`;

function runArchiveCols(withArchive) {
  return withArchive
    ? "ra.archived_at AS run_archived_at, ra.archived_by AS run_archived_by"
    : "NULL AS run_archived_at, NULL AS run_archived_by";
}

async function getRun(id, opts) {
  const withArchive = await runArchiveReady();
  const [rows] = await db.query(
    `SELECT r.*, ${runArchiveCols(withArchive)} FROM extraction_template_runs r ${withArchive ? RUN_ARCHIVE_JOIN : ""} WHERE r.id = ? LIMIT 1`,
    [id]
  );
  return mapRun(rows[0], opts);
}

/** Locked read inside the caller's transaction (InnoDB row lock until commit / rollback). */
async function lockRun(conn, id) {
  const [rows] = await conn.query(
    "SELECT * FROM extraction_template_runs WHERE id = ? LIMIT 1 FOR UPDATE",
    [id]
  );
  return mapRun(rows[0]);
}

/**
 * Replace the computed result of a run; fails (false) on a stale revision or a status outside
 * `statuses` (default: open previews only; draft corrections also allow draft_created).
 */
async function updateRunResult(id, r, expectedRevision, statuses = ["previewed"], conn = null) {
  const [res] = await q(conn).query(
    `UPDATE extraction_template_runs
       SET template_ref = ?, template_id = ?, version_id = ?, definition_sha = ?, selection_level = ?,
           document_type = ?, document_family = ?, document_type_override = ?, layout_fingerprint = ?,
           missing_required_count = ?, block_count = ?, evidence_coverage = ?, activation_eligible = ?,
           page_count = ?, extraction_json = COALESCE(?, extraction_json), result_json = ?, corrections_json = ?, match_resolution_json = ?,
           revision = revision + 1
     WHERE id = ? AND revision = ? AND status IN (${statuses.map(() => "?").join(", ")})`,
    [
      r.templateRef || null,
      r.templateId || null,
      r.versionId || null,
      r.definitionSha || null,
      r.selectionLevel || null,
      r.documentType || null,
      r.documentFamily || null,
      r.documentTypeOverride || null,
      r.layoutFingerprint || null,
      r.missingRequiredCount || 0,
      r.blockCount || 0,
      r.evidenceCoverage != null ? r.evidenceCoverage : null,
      r.activationEligible ? 1 : 0,
      r.pageCount || null,
      r.extraction ? JSON.stringify(r.extraction) : null,
      JSON.stringify(r.result),
      JSON.stringify(r.corrections || {}),
      r.matchResolution ? JSON.stringify(r.matchResolution) : null,
      id,
      expectedRevision,
      ...statuses
    ]
  );
  return res.affectedRows === 1;
}

/** Atomic claim: only one request can move a previewed run to draft creation. */
async function claimRunForDraft(id, expectedRevision) {
  const [res] = await db.query(
    "UPDATE extraction_template_runs SET status = 'creating_draft', revision = revision + 1 WHERE id = ? AND status = 'previewed' AND revision = ? AND purpose = 'generator_preview'",
    [id, expectedRevision]
  );
  return res.affectedRows === 1;
}

async function releaseRunClaim(id) {
  await db.query(
    "UPDATE extraction_template_runs SET status = 'previewed', revision = revision + 1 WHERE id = ? AND status = 'creating_draft'",
    [id]
  );
}

async function finishRunDraft(id, { draftId, reviewId }) {
  await db.query(
    "UPDATE extraction_template_runs SET status = 'draft_created', draft_id = ?, review_id = ?, revision = revision + 1 WHERE id = ? AND status = 'creating_draft'",
    [draftId, reviewId || null, id]
  );
}

/**
 * A previewed run whose PDF already produced an open draft in the same document context is
 * linked to that draft instead of creating a second one (conditional: lost races return false).
 */
async function linkRunToExistingDraft(id, { draftId, reviewId }, expectedRevision) {
  const [res] = await db.query(
    "UPDATE extraction_template_runs SET status = 'draft_created', draft_id = ?, review_id = ?, revision = revision + 1 WHERE id = ? AND status = 'previewed' AND revision = ? AND purpose = 'generator_preview'",
    [draftId, reviewId || null, id, expectedRevision]
  );
  return res.affectedRows === 1;
}

const DRAFT_LOCK_TIMEOUT_SECONDS = 10;

/**
 * Serialize draft creation for one PDF (sha256) across requests and processes with a MySQL
 * named lock held on a dedicated connection. The lock is released when `fn` settles (or when
 * the connection closes). A lock that cannot be acquired is a 409, never a silent bypass.
 */
async function withDraftCreationLock(sampleSha256, fn) {
  const key = `ssi_tb_draft:${String(sampleSha256).slice(0, 48)}`;
  const conn = await db.getConnection();
  let acquired = false;
  try {
    const [[row]] = await conn.query("SELECT GET_LOCK(?, ?) AS ok", [key, DRAFT_LOCK_TIMEOUT_SECONDS]);
    acquired = row && Number(row.ok) === 1;
    if (!acquired) {
      const err = new Error("Another request is creating a draft from this PDF. Try again shortly.");
      err.statusCode = 409;
      err.code = "IN_PROGRESS";
      throw err;
    }
    return await fn();
  } finally {
    let released = !acquired;
    if (acquired) {
      try {
        await conn.query("SELECT RELEASE_LOCK(?)", [key]);
        released = true;
      } catch {
        /* closing the connection below frees the lock */
      }
    }
    if (released) conn.release();
    else conn.destroy();
  }
}

async function discardRun(id) {
  const [res] = await db.query(
    "UPDATE extraction_template_runs SET status = 'discarded', revision = revision + 1 WHERE id = ? AND status = 'previewed'",
    [id]
  );
  return res.affectedRows === 1;
}

/** Archived runs are hidden unless `archived: true` asks for only them. */
async function listRuns(opts = {}) {
  const withArchive = await runArchiveReady();
  const archived = opts.archived === true || opts.archived === "true";
  if (archived && !withArchive) return [];
  const where = [];
  const params = [];
  if (withArchive) where.push(archived ? "ra.run_id IS NOT NULL" : "ra.run_id IS NULL");
  if (opts.templateId) {
    where.push("r.template_id = ?");
    params.push(opts.templateId);
  }
  if (opts.purpose) {
    where.push("r.purpose = ?");
    params.push(opts.purpose);
  }
  if (opts.status) {
    where.push("r.status = ?");
    params.push(opts.status);
  }
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 25, 1), 100);
  const [rows] = await db.query(
    `SELECT r.id, r.purpose, r.status, r.template_ref, r.template_id, r.version_id, r.definition_sha, r.selection_level, r.source_name, r.source_url,
            r.source_host, r.source_authorized, r.monitored_site_id, r.sample_sha256, r.sample_name, r.sample_bytes, r.page_count, r.document_type,
            r.document_family, r.document_type_override, r.layout_fingerprint, r.missing_required_count, r.block_count, r.evidence_coverage,
            r.activation_eligible, r.draft_id, r.review_id, r.revision, r.created_by, r.created_at, r.updated_at, ${runArchiveCols(withArchive)}
     FROM extraction_template_runs r ${withArchive ? RUN_ARCHIVE_JOIN : ""}
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY ${archived ? "ra.archived_at DESC, r.id DESC" : "r.id DESC"} LIMIT ?`,
    [...params, limit]
  );
  return rows.map((r) => mapRun(r, { withPayload: false }));
}

/* ------------------------------------------------------------------ */
/* Run history: archive / restore / permanent delete                    */
/* ------------------------------------------------------------------ */

/** Run + archive marker, row-locked until the caller's transaction ends. */
async function lockRunForHistory(conn, id) {
  const withArchive = await runArchiveReady();
  const [rows] = await conn.query(
    `SELECT r.id, r.purpose, r.status, r.template_ref, r.template_id, r.version_id, r.sample_sha256, r.sample_name, r.document_type,
            r.draft_id, r.review_id, r.revision, r.created_by, r.created_at, r.updated_at, ${runArchiveCols(withArchive)}
     FROM extraction_template_runs r ${withArchive ? RUN_ARCHIVE_JOIN : ""} WHERE r.id = ? LIMIT 1 FOR UPDATE`,
    [id]
  );
  return mapRun(rows[0], { withPayload: false });
}

/** False when the run is already archived. */
async function archiveRun(conn, id, { actor, note }) {
  const [res] = await conn.query(
    `INSERT IGNORE INTO ${RUN_ARCHIVE_TABLE} (run_id, archived_by, note) VALUES (?, ?, ?)`,
    [id, actor || null, note || null]
  );
  return res.affectedRows === 1;
}

/** Removes the archive marker only; the run itself is untouched. False when it was not archived. */
async function restoreRun(conn, id) {
  const [res] = await conn.query(`DELETE FROM ${RUN_ARCHIVE_TABLE} WHERE run_id = ?`, [id]);
  return res.affectedRows === 1;
}

/** Template versions whose last test (activation evidence) is this run, locked. */
async function lockVersionsTestedByRun(conn, runId) {
  const [rows] = await conn.query(
    "SELECT id, template_id, version_no, state FROM extraction_template_versions WHERE last_test_run_id = ? FOR UPDATE",
    [runId]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    templateId: Number(r.template_id),
    versionNo: Number(r.version_no),
    state: r.state
  }));
}

/** A draft version whose test is deleted must be tested again before activation. */
async function clearDraftVersionTest(conn, versionId, runId) {
  const [res] = await conn.query(
    "UPDATE extraction_template_versions SET last_test_run_id = NULL WHERE id = ? AND last_test_run_id = ? AND state = 'draft'",
    [versionId, runId]
  );
  return res.affectedRows === 1;
}

/** Pending profile suggestions whose evidence lists this run. */
async function pendingSuggestionsCitingRun(conn, runId) {
  const [rows] = await q(conn).query(
    "SELECT id, evidence_json FROM extraction_template_suggestions WHERE status = 'pending' LIMIT 500"
  );
  return rows
    .filter((r) => {
      const ids = (parseJson(r.evidence_json, {}) || {}).runIds;
      return Array.isArray(ids) && ids.map(Number).includes(Number(runId));
    })
    .map((r) => Number(r.id));
}

/**
 * Permanent delete of one run row and its archive marker. The WHERE clause repeats the
 * service's dependency rules so a run whose Generator draft still exists, or that is creating
 * one, is never removed even if a caller skipped the checks. A `draft_id` naming a deleted
 * draft is a stale link, not a dependant. Review items only link to the run (they keep their
 * own copy of the evidence) and are never touched. Audit rows and the sha256-addressed sample
 * PDF are not touched either.
 */
async function deleteRun(conn, id) {
  if (await runArchiveReady())
    await conn.query(`DELETE FROM ${RUN_ARCHIVE_TABLE} WHERE run_id = ?`, [id]);
  const [res] = await conn.query(
    `DELETE FROM extraction_template_runs
     WHERE id = ? AND status <> 'creating_draft'
       AND (draft_id IS NULL OR NOT EXISTS (SELECT 1 FROM generator_drafts d WHERE d.id = extraction_template_runs.draft_id))
       AND NOT EXISTS (SELECT 1 FROM extraction_template_versions v WHERE v.last_test_run_id = ?)`,
    [id, id]
  );
  return res.affectedRows === 1;
}

/**
 * Which linked Generator drafts and Review Center items still exist (read-only, batched).
 * A missing id is absent from the returned maps: the record was deleted.
 */
async function linkedRecordStates({ draftIds = [], reviewIds = [] } = {}, conn = null) {
  const ids = (list) => [...new Set(list.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200);
  const dIds = ids(draftIds);
  const rIds = ids(reviewIds);
  const drafts = new Map();
  const reviews = new Map();
  if (dIds.length) {
    const [rows] = await q(conn).query(
      `SELECT id, status, published_slug, published_page_id FROM generator_drafts WHERE id IN (${dIds.map(() => "?").join(", ")})`,
      dIds
    );
    for (const r of rows)
      drafts.set(Number(r.id), {
        status: r.status,
        publishedSlug: r.published_slug || null,
        publishedPageId: r.published_page_id != null ? Number(r.published_page_id) : null
      });
  }
  if (rIds.length) {
    const [rows] = await q(conn).query(
      `SELECT id, review_status, JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.logical_status')) AS logical_status
       FROM recruitment_review_queue WHERE id IN (${rIds.map(() => "?").join(", ")})`,
      rIds
    );
    for (const r of rows)
      reviews.set(Number(r.id), { status: r.logical_status === "published" ? "published" : r.review_status || null });
  }
  return { drafts, reviews };
}

/** Earlier runs from the same authorized source + family (profile-suggestion evidence). */
async function listPriorRunsForSource({ sourceHost, documentFamily, excludeId, limit = 20 }) {
  const [rows] = await db.query(
    `SELECT id, layout_fingerprint, result_json, corrections_json FROM extraction_template_runs
     WHERE source_host = ? AND document_family = ? AND source_authorized = 1 AND id <> ? AND status <> 'discarded'
     ORDER BY id DESC LIMIT ?`,
    [sourceHost, documentFamily, excludeId || 0, limit]
  );
  return rows.map((r) => {
    const result = parseJson(r.result_json, {}) || {};
    const corrections = parseJson(r.corrections_json, {}) || {};
    return {
      id: Number(r.id),
      fingerprint: r.layout_fingerprint,
      features: (result.layout && result.layout.features) || {},
      missingRequired: ((result.summary && result.summary.missingRequired) || []).map(
        (g) => g.group
      ),
      corrections: corrections.fields || {},
      mappingHints: corrections.mappingHints || {}
    };
  });
}

/** Runs of the same PDF bytes that already produced a draft (with their document context). */
async function findDraftRunsBySample(sampleSha256, excludeId) {
  const [rows] = await db.query(
    `SELECT id, draft_id, review_id, document_type, document_type_override, document_family, source_host, source_authorized
     FROM extraction_template_runs WHERE sample_sha256 = ? AND draft_id IS NOT NULL AND id <> ? ORDER BY id DESC LIMIT 20`,
    [sampleSha256, excludeId || 0]
  );
  return rows.map((r) => ({
    runId: Number(r.id),
    draftId: Number(r.draft_id),
    reviewId: r.review_id != null ? Number(r.review_id) : null,
    documentType: r.document_type_override || r.document_type || null,
    documentFamily: r.document_family || null,
    sourceHost: r.source_host || null,
    sourceAuthorized: Boolean(r.source_authorized)
  }));
}

/** Monitoring updates that carry the same document hash (column optional). */
async function findUpdatesByDocumentHash(hash) {
  try {
    const [cols] = await db.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'updates' AND column_name = 'document_hash' LIMIT 1"
    );
    if (!cols.length) return [];
    const [rows] = await db.query(
      "SELECT id FROM updates WHERE document_hash = ? ORDER BY id DESC LIMIT 5",
      [hash]
    );
    return rows.map((r) => Number(r.id));
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* Suggestions                                                         */
/* ------------------------------------------------------------------ */

function mapSuggestion(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    sourceHost: row.source_host,
    documentFamily: row.document_family,
    layoutFingerprint: row.layout_fingerprint,
    status: row.status,
    evidence: parseJson(row.evidence_json, {}),
    decidedBy: row.decided_by || null,
    decidedAt: iso(row.decided_at),
    decisionNote: row.decision_note || null,
    createdTemplateId: row.created_template_id != null ? Number(row.created_template_id) : null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
}

/** Insert or refresh a pending suggestion; decided suggestions are never reopened. */
async function upsertSuggestion({ sourceHost, documentFamily, layoutFingerprint, evidence }) {
  await db.query(
    `INSERT INTO extraction_template_suggestions (source_host, document_family, layout_fingerprint, status, evidence_json)
     VALUES (?, ?, ?, 'pending', ?)
     ON DUPLICATE KEY UPDATE evidence_json = IF(status = 'pending', VALUES(evidence_json), evidence_json)`,
    [sourceHost, documentFamily, layoutFingerprint, JSON.stringify(evidence)]
  );
  const [rows] = await db.query(
    "SELECT * FROM extraction_template_suggestions WHERE source_host = ? AND document_family = ? AND layout_fingerprint = ? LIMIT 1",
    [sourceHost, documentFamily, layoutFingerprint]
  );
  return mapSuggestion(rows[0]);
}

async function listSuggestions(opts = {}) {
  const params = [];
  let where = "";
  if (opts.status) {
    where = "WHERE status = ?";
    params.push(opts.status);
  }
  const [rows] = await db.query(
    `SELECT * FROM extraction_template_suggestions ${where} ORDER BY updated_at DESC, id DESC LIMIT 100`,
    params
  );
  return rows.map(mapSuggestion);
}

async function lockSuggestion(conn, id) {
  const [rows] = await conn.query(
    "SELECT * FROM extraction_template_suggestions WHERE id = ? FOR UPDATE",
    [id]
  );
  return mapSuggestion(rows[0]);
}

async function decideSuggestion(conn, id, { status, actor, note, createdTemplateId }) {
  const [res] = await conn.query(
    `UPDATE extraction_template_suggestions
       SET status = ?, decided_by = ?, decided_at = CURRENT_TIMESTAMP, decision_note = ?, created_template_id = ?
     WHERE id = ? AND status = 'pending'`,
    [status, actor || null, note || null, createdTemplateId || null, id]
  );
  return res.affectedRows === 1;
}

/* ------------------------------------------------------------------ */
/* Audit                                                               */
/* ------------------------------------------------------------------ */

async function insertAudit(conn, a) {
  await q(conn).query(
    "INSERT INTO extraction_template_audit (entity, entity_id, template_id, action, actor, details_json) VALUES (?, ?, ?, ?, ?, ?)",
    [
      a.entity,
      a.entityId || null,
      a.templateId || null,
      a.action,
      a.actor || null,
      a.details ? JSON.stringify(a.details).slice(0, 60000) : null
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
  if (opts.entity) {
    where.push("entity = ?");
    params.push(opts.entity);
  }
  if (opts.entityId) {
    where.push("entity_id = ?");
    params.push(opts.entityId);
  }
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 50, 1), 200);
  const [rows] = await db.query(
    `SELECT * FROM extraction_template_audit ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
    [...params, limit]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    entity: r.entity,
    entityId: r.entity_id != null ? Number(r.entity_id) : null,
    templateId: r.template_id != null ? Number(r.template_id) : null,
    action: r.action,
    actor: r.actor || null,
    details: parseJson(r.details_json),
    createdAt: iso(r.created_at)
  }));
}

/** Configured official sources (read-only). Missing table → no authorized sources. */
async function listMonitoredSites() {
  try {
    const [rows] = await db.query(
      "SELECT id, name, url FROM monitored_sites ORDER BY id ASC LIMIT 2000"
    );
    return rows.map((r) => ({ id: Number(r.id), name: r.name || null, url: r.url || null }));
  } catch {
    return [];
  }
}

async function getConnection() {
  return db.getConnection();
}

module.exports = {
  TABLES,
  tablesReady,
  archiveReady,
  runArchiveReady,
  resetCache,
  getConnection,
  listMonitoredSites,
  listTemplates,
  getTemplate,
  lockTemplate,
  archiveTemplate,
  lockTemplateDeleteReferences,
  deleteArchivedTemplate,
  insertTemplate,
  updateTemplateMeta,
  setTemplateActive,
  setTemplateDisabled,
  touchTemplate,
  findActiveByScopeKey,
  listActiveTemplatesWithVersions,
  listVersions,
  getVersion,
  lockVersion,
  findDraftVersion,
  nextVersionNo,
  insertVersion,
  updateDraftVersion,
  setVersionState,
  setVersionLastTest,
  insertRun,
  getRun,
  lockRun,
  updateRunResult,
  claimRunForDraft,
  releaseRunClaim,
  finishRunDraft,
  linkRunToExistingDraft,
  withDraftCreationLock,
  discardRun,
  listRuns,
  lockRunForHistory,
  archiveRun,
  restoreRun,
  lockVersionsTestedByRun,
  clearDraftVersionTest,
  pendingSuggestionsCitingRun,
  deleteRun,
  linkedRecordStates,
  listPriorRunsForSource,
  findDraftRunsBySample,
  findUpdatesByDocumentHash,
  upsertSuggestion,
  listSuggestions,
  lockSuggestion,
  decideSuggestion,
  insertAudit,
  listAudit
};
