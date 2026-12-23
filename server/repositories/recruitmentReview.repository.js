"use strict";

/**
 * Recruitment review queue repository.
 * Schema-adaptive for local jobportal:
 *   - Rich (Phase 27) columns when present
 *   - Lean baseline columns: id, update_id, recruitment_id, recruitment_event_id,
 *     review_status, confidence_level, payload_json, created_at, updated_at
 *
 * Does not author or run migrations. Extended fields are stored in payload_json
 * when rich columns are absent.
 */

const db = require("../config/db");
const { reviewOriginWhereSql } = require("../lib/recruitment/contentOrigin");
const { normalizeBinding, eventBelongsCondition, assertEventBelongs } = require("./recruitmentBindingGuard");

const RICH_COLUMNS = [
  "event_type",
  "match_result_json",
  "confidence",
  "source_url",
  "title",
  "raw_notice_json",
  "normalized_notice_json",
  "processor_output_json",
  "decision",
  "notes"
];

const LEAN_STATUS_MAP = Object.freeze({
  pending: "pending",
  under_review: "pending",
  approved: "resolved",
  rejected: "dismissed",
  frozen: "pending",
  needs_matching: "pending",
  published: "resolved",
  resolved: "resolved",
  dismissed: "dismissed",
  // Kept distinct once the enum includes them. Unknown values must not collapse to pending.
  new_recruitment_required: "new_recruitment_required",
  duplicate: "duplicate"
});

/** Logical status persisted in payload_json.logical_status; both schemas store 'resolved'. */
const PUBLISHED_LOGICAL_STATUS = "published";

let schemaCache = null;
let draftsTableCache = null;

async function generatorDraftsTableExists() {
  if (draftsTableCache !== null) return draftsTableCache;
  try {
    const [rows] = await db.query(
      `SELECT 1 AS ok FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name = 'generator_drafts' LIMIT 1`
    );
    draftsTableCache = Array.isArray(rows) && rows.length > 0;
  } catch {
    draftsTableCache = false;
  }
  return draftsTableCache;
}

/**
 * SQL twin of the list/detail "effective published" rule: the item's own published marker,
 * or its linked Generator draft (processor_output.draftId) is published.
 */
async function effectivePublishedSql(schema) {
  const marker = `COALESCE(JSON_UNQUOTE(JSON_EXTRACT(recruitment_review_queue.payload_json, '$.logical_status')), '') = '${PUBLISHED_LOGICAL_STATUS}'`;
  if (!(await generatorDraftsTableExists())) return `(${marker})`;
  const payloadDraftId =
    "JSON_UNQUOTE(JSON_EXTRACT(recruitment_review_queue.payload_json, '$.processor_output.draftId'))";
  const draftIdExpr = schema && schema.rich
    ? `COALESCE(JSON_UNQUOTE(JSON_EXTRACT(recruitment_review_queue.processor_output_json, '$.draftId')), ${payloadDraftId})`
    : payloadDraftId;
  return `(${marker} OR EXISTS (SELECT 1 FROM generator_drafts gd WHERE gd.status = 'published' AND gd.id = CAST(${draftIdExpr} AS UNSIGNED)))`;
}

/** Stored processor_output.origin / raw_notice.origin, preferring the rich column as mapRow does. */
function originExpressions(schema) {
  const fromPayload = (key) => `JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.${key}.origin'))`;
  if (!schema || !schema.rich) return { processorExpr: fromPayload("processor_output"), rawExpr: fromPayload("raw_notice") };
  const preferColumn = (column, key) =>
    `(CASE WHEN ${column} IS NULL THEN ${fromPayload(key)} ELSE JSON_UNQUOTE(JSON_EXTRACT(${column}, '$.origin')) END)`;
  return {
    processorExpr: preferColumn("processor_output_json", "processor_output"),
    rawExpr: preferColumn("raw_notice_json", "raw_notice")
  };
}

async function tableExists() {
  try {
    const [rows] = await db.query(
      `SELECT 1 AS ok FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name = 'recruitment_review_queue' LIMIT 1`
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

async function detectSchema() {
  if (schemaCache) return schemaCache;
  const [rows] = await db.query(
    `SELECT column_name AS columnName
     FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'recruitment_review_queue'`
  );
  const columns = new Set(rows.map((r) => r.columnName || r.COLUMN_NAME));
  const rich = RICH_COLUMNS.every((c) => columns.has(c));
  schemaCache = { columns, rich, mode: rich ? "rich" : "lean" };
  return schemaCache;
}

function invalidateSchemaCache() {
  schemaCache = null;
  draftsTableCache = null;
}

function parseJsonColumn(value) {
  if (value == null) return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

function toJsonValue(value) {
  // Bind JSON columns as strings (or SQL NULL). Avoid CAST(? AS JSON) — MariaDB rejects it.
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

function confidenceToLevel(confidence) {
  switch (String(confidence || "").toLowerCase()) {
    case "high":
      return 3;
    case "medium":
      return 2;
    case "low":
      return 1;
    case "none":
      return 0;
    default:
      return null;
  }
}

function toStorageStatus(logicalStatus, rich) {
  const status = String(logicalStatus || "pending").toLowerCase();
  if (status === PUBLISHED_LOGICAL_STATUS) return "resolved";
  if (rich) return status;
  return LEAN_STATUS_MAP[status] || "pending";
}

function mapRow(row, schema) {
  if (!row) return null;
  const payload = parseJsonColumn(row.payload_json) || {};
  const embedded = payload.reviewItem && typeof payload.reviewItem === "object"
    ? payload.reviewItem
    : payload;

  const logicalStatus =
    payload.logical_status === PUBLISHED_LOGICAL_STATUS
      ? PUBLISHED_LOGICAL_STATUS
      : (schema && schema.rich
          ? row.review_status
          : payload.logical_status || embedded.status || row.review_status) ?? null;

  return {
    id: row.id,
    update_id: row.update_id ?? null,
    recruitment_id: row.recruitment_id ?? null,
    recruitment_event_id: row.recruitment_event_id ?? null,
    event_type:
      row.event_type ??
      embedded.eventType ??
      embedded.event_type ??
      payload.event_type ??
      null,
    match_result:
      parseJsonColumn(row.match_result_json) ??
      embedded.matchResult ??
      embedded.match_result ??
      null,
    confidence:
      row.confidence ??
      embedded.confidence ??
      payload.confidence ??
      null,
    confidence_level: row.confidence_level ?? null,
    source_url:
      row.source_url ??
      embedded.sourceUrl ??
      embedded.source_url ??
      payload.source_url ??
      null,
    title:
      row.title ??
      embedded.title ??
      payload.title ??
      null,
    raw_notice:
      parseJsonColumn(row.raw_notice_json) ??
      payload.raw_notice ??
      null,
    normalized_notice:
      parseJsonColumn(row.normalized_notice_json) ??
      payload.normalized_notice ??
      null,
    processor_output:
      parseJsonColumn(row.processor_output_json) ??
      payload.processor_output ??
      null,
    payload,
    status: logicalStatus,
    decision:
      row.decision ??
      embedded.decision ??
      payload.decision ??
      "none",
    notes: row.notes ?? embedded.notes ?? payload.notes ?? null,
    duplicate_of_update_id:
      row.duplicate_of_update_id != null
        ? Number(row.duplicate_of_update_id)
        : payload.duplicate_of_update_id != null
          ? Number(payload.duplicate_of_update_id)
          : null,
    frozen_from_status: row.frozen_from_status ?? payload.frozen_from_status ?? null,
    frozen_from_decision: row.frozen_from_decision ?? payload.frozen_from_decision ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
    _schemaMode: schema ? schema.mode : null
  };
}

function optionalReviewColumns(schema) {
  const names = ["duplicate_of_update_id", "frozen_from_status", "frozen_from_decision"];
  return names.filter((name) => schema && schema.columns && schema.columns.has(name));
}

function buildSelectColumns(schema) {
  const base = [
    "id",
    "update_id",
    "recruitment_id",
    "recruitment_event_id",
    "review_status",
    "confidence_level",
    "payload_json",
    "created_at",
    "updated_at"
  ];
  const extra = optionalReviewColumns(schema);
  if (schema.rich) {
    return [
      ...base.slice(0, 4),
      "event_type",
      "match_result_json",
      "confidence",
      "source_url",
      "title",
      "raw_notice_json",
      "normalized_notice_json",
      "processor_output_json",
      "review_status",
      "decision",
      "notes",
      "confidence_level",
      "payload_json",
      "created_at",
      "updated_at",
      ...extra
    ].join(", ");
  }
  return [...base, ...extra].join(", ");
}

/** Snapshot / duplicate-link columns. No-op until the Phase 1 migration has added them. */
function appendSnapshotColumns(fields, params, patch, schema) {
  const has = (name) => schema && schema.columns && schema.columns.has(name);
  if (patch.duplicateOfUpdateId !== undefined && has("duplicate_of_update_id")) {
    fields.push("duplicate_of_update_id = ?");
    params.push(patch.duplicateOfUpdateId);
  }
  if (patch.clearFrozenFrom === true && has("frozen_from_status") && has("frozen_from_decision")) {
    fields.push("frozen_from_status = NULL", "frozen_from_decision = NULL");
  } else if (patch.frozenFromStatus !== undefined && has("frozen_from_status") && has("frozen_from_decision")) {
    fields.push("frozen_from_status = ?", "frozen_from_decision = ?");
    params.push(patch.frozenFromStatus, patch.frozenFromDecision ?? null);
  }
}

function applySnapshotToPayload(payload, patch) {
  const next = payload && typeof payload === "object" ? { ...payload } : {};
  if (patch.duplicateOfUpdateId !== undefined) next.duplicate_of_update_id = patch.duplicateOfUpdateId;
  if (patch.clearFrozenFrom === true) {
    delete next.frozen_from_status;
    delete next.frozen_from_decision;
  } else if (patch.frozenFromStatus !== undefined) {
    next.frozen_from_status = patch.frozenFromStatus;
    next.frozen_from_decision = patch.frozenFromDecision ?? null;
  }
  return next;
}

/**
 * @param {{
 *   recruitment_id?: number | null,
 *   update_id?: number | null,
 *   recruitment_event_id?: number | null,
 *   event_type: string,
 *   match_result?: Object | null,
 *   confidence?: string | null,
 *   source_url?: string | null,
 *   title: string,
 *   raw_notice?: Object | null,
 *   normalized_notice?: Object | string | null,
 *   processor_output?: Object | null,
 *   status?: string,
 *   decision?: string,
 *   notes?: string | null,
 *   payload?: Object | null
 * }} row
 */
async function create(row, conn = null) {
  const executor = conn || db;
  const schema = await detectSchema();
  const logicalStatus = row.status || "pending";
  const decision = row.decision || "none";
  const confidence = row.confidence ?? null;
  const storageStatus = toStorageStatus(logicalStatus, schema.rich);

  const payloadObject = {
    ...(row.payload && typeof row.payload === "object" ? row.payload : {}),
    title: row.title ?? null,
    event_type: row.event_type ?? null,
    source_url: row.source_url ?? null,
    confidence,
    decision,
    notes: row.notes ?? null,
    logical_status: logicalStatus,
    match_result: row.match_result ?? null,
    raw_notice: row.raw_notice ?? null,
    normalized_notice:
      typeof row.normalized_notice === "string"
        ? { text: row.normalized_notice }
        : row.normalized_notice ?? null,
    processor_output: row.processor_output ?? null
  };

  if (schema.rich) {
    try {
      const [result] = await executor.query(
        `INSERT INTO recruitment_review_queue (
           update_id,
           recruitment_id,
           recruitment_event_id,
           event_type,
           match_result_json,
           confidence,
           confidence_level,
           source_url,
           title,
           raw_notice_json,
           normalized_notice_json,
           processor_output_json,
           payload_json,
           review_status,
           decision,
           notes
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.update_id ?? null,
          row.recruitment_id ?? null,
          row.recruitment_event_id ?? null,
          row.event_type,
          toJsonValue(row.match_result),
          confidence,
          confidenceToLevel(confidence),
          row.source_url ?? null,
          row.title,
          toJsonValue(row.raw_notice),
          toJsonValue(payloadObject.normalized_notice),
          toJsonValue(row.processor_output),
          toJsonValue(payloadObject),
          storageStatus,
          decision,
          row.notes ?? null
        ]
      );
      return findById(result.insertId, executor);
    } catch (err) {
      if (logicalStatus !== "needs_matching") throw err;
      payloadObject.logical_status = "needs_matching";
      const [result] = await executor.query(
        `INSERT INTO recruitment_review_queue (
           update_id,
           recruitment_id,
           recruitment_event_id,
           event_type,
           match_result_json,
           confidence,
           confidence_level,
           source_url,
           title,
           raw_notice_json,
           normalized_notice_json,
           processor_output_json,
           payload_json,
           review_status,
           decision,
           notes
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.update_id ?? null,
          row.recruitment_id ?? null,
          row.recruitment_event_id ?? null,
          row.event_type,
          toJsonValue(row.match_result),
          confidence,
          confidenceToLevel(confidence),
          row.source_url ?? null,
          row.title,
          toJsonValue(row.raw_notice),
          toJsonValue(payloadObject.normalized_notice),
          toJsonValue(row.processor_output),
          toJsonValue(payloadObject),
          "pending",
          decision,
          row.notes ?? null
        ]
      );
      return findById(result.insertId, executor);
    }
  }

  const [result] = await executor.query(
    `INSERT INTO recruitment_review_queue (
       update_id,
       recruitment_id,
       recruitment_event_id,
       review_status,
       confidence_level,
       payload_json
     ) VALUES (?, ?, ?, ?, ?, ?)`,
    [
      row.update_id ?? null,
      row.recruitment_id ?? null,
      row.recruitment_event_id ?? null,
      storageStatus,
      confidenceToLevel(confidence),
      toJsonValue(payloadObject)
    ]
  );
  return findById(result.insertId, executor);
}

async function findById(id, executor = db) {
  const schema = await detectSchema();
  const [rows] = await executor.query(
    `SELECT ${buildSelectColumns(schema)} FROM recruitment_review_queue WHERE id = ? LIMIT 1`,
    [id]
  );
  return mapRow(rows[0] || null, schema);
}

/** Locked read inside the caller's transaction. */
async function findByIdForUpdate(conn, id) {
  const schema = await detectSchema();
  const [rows] = await conn.query(
    `SELECT ${buildSelectColumns(schema)} FROM recruitment_review_queue WHERE id = ? LIMIT 1 FOR UPDATE`,
    [id]
  );
  return mapRow(rows[0] || null, schema);
}

/**
 * @param {{ limit?: number, offset?: number }} opts
 */
async function findByUpdateId(updateId) {
  const id = parseInt(String(updateId), 10);
  if (!Number.isInteger(id) || id <= 0) return null;
  const schema = await detectSchema();
  const [rows] = await db.query(
    `SELECT ${buildSelectColumns(schema)}
     FROM recruitment_review_queue
     WHERE update_id = ?
     ORDER BY id DESC
     LIMIT 1`,
    [id]
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  return row ? mapRow(row, schema) : null;
}

async function findPending(opts = {}) {
  const schema = await detectSchema();
  const limit = Math.min(100, Math.max(1, parseInt(String(opts.limit || 50), 10) || 50));
  const offset = Math.max(0, parseInt(String(opts.offset || 0), 10) || 0);
  const [rows] = await db.query(
    `SELECT ${buildSelectColumns(schema)}
     FROM recruitment_review_queue
     WHERE review_status = 'pending'
     ORDER BY created_at ASC, id ASC
     LIMIT ? OFFSET ?`,
    [limit, offset]
  );
  return Array.isArray(rows) ? rows.map((r) => mapRow(r, schema)) : [];
}

/**
 * Admin list with optional filters + pagination.
 */
async function list(opts = {}) {
  const schema = await detectSchema();
  const page = Math.max(1, parseInt(String(opts.page || 1), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(opts.limit || 20), 10) || 20));
  const offset = (page - 1) * limit;
  const params = [];
  let where = "WHERE 1=1";

  if (opts.status) {
    const logical = String(opts.status).toLowerCase();
    const publishedSql = await effectivePublishedSql(schema);
    if (logical === PUBLISHED_LOGICAL_STATUS) {
      where += ` AND ${publishedSql}`;
    } else if (schema.rich) {
      where += ` AND review_status = ? AND NOT ${publishedSql}`;
      params.push(logical);
    } else if (logical === "needs_matching") {
      where += ` AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.logical_status')) = ? AND NOT ${publishedSql}`;
      params.push("needs_matching");
    } else {
      const storage = toStorageStatus(logical, false);
      where += ` AND review_status = ? AND NOT ${publishedSql}`;
      params.push(storage);
    }
  }

  // Ignored detected updates stay in this table (review_status unchanged) but leave the active queue.
  // Applied only when the caller asks, so lists stay unchanged until that column is in use.
  if (opts.operatorStatus === "ignored") {
    where += ` AND EXISTS (
      SELECT 1 FROM updates u_op
      WHERE u_op.id = recruitment_review_queue.update_id
        AND u_op.operator_status = 'ignored'
    )`;
  } else if (opts.excludeIgnored) {
    where += ` AND (
      recruitment_review_queue.update_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM updates u_op
        WHERE u_op.id = recruitment_review_queue.update_id
          AND u_op.operator_status = 'ignored'
      )
    )`;
  }

  if (opts.decision) {
    const decision = String(opts.decision).toLowerCase();
    if (schema.rich) {
      where += " AND decision = ?";
    } else {
      where += " AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.decision')) = ?";
    }
    params.push(decision);
  }

  if (opts.event_type) {
    if (schema.rich) {
      where += " AND event_type = ?";
      params.push(String(opts.event_type).toLowerCase());
    } else {
      where += " AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.event_type')) = ?";
      params.push(String(opts.event_type).toLowerCase());
    }
  }

  if (opts.recruitment_id !== undefined && opts.recruitment_id !== null && opts.recruitment_id !== "") {
    const recruitmentId = parseInt(String(opts.recruitment_id), 10);
    if (Number.isInteger(recruitmentId) && recruitmentId > 0) {
      where += " AND recruitment_id = ?";
      params.push(recruitmentId);
    }
  }

  if (opts.update_id !== undefined && opts.update_id !== null && opts.update_id !== "") {
    const updateId = parseInt(String(opts.update_id), 10);
    if (Number.isInteger(updateId) && updateId > 0) {
      where += " AND update_id = ?";
      params.push(updateId);
    }
  }

  if (opts.origin) {
    const originSql = reviewOriginWhereSql(String(opts.origin).toLowerCase(), originExpressions(schema));
    if (originSql) where += ` AND ${originSql}`;
  }

  const search = String(opts.search || "").trim();
  if (search) {
    const like = `%${search}%`;
    const searchId = parseInt(search, 10);
    if (schema.rich) {
      if (Number.isInteger(searchId) && searchId > 0 && String(searchId) === search) {
        where += " AND (id = ? OR title LIKE ? OR source_url LIKE ? OR CAST(recruitment_id AS CHAR) LIKE ?)";
        params.push(searchId, like, like, like);
      } else {
        where += " AND (title LIKE ? OR source_url LIKE ? OR CAST(recruitment_id AS CHAR) LIKE ?)";
        params.push(like, like, like);
      }
    } else if (Number.isInteger(searchId) && searchId > 0 && String(searchId) === search) {
      where += " AND (id = ? OR CAST(recruitment_id AS CHAR) LIKE ? OR CAST(payload_json AS CHAR) LIKE ?)";
      params.push(searchId, like, like);
    } else {
      where += " AND (CAST(recruitment_id AS CHAR) LIKE ? OR CAST(payload_json AS CHAR) LIKE ?)";
      params.push(like, like);
    }
  }

  const [[countRow]] = await db.query(
    `SELECT COUNT(*) AS total FROM recruitment_review_queue ${where}`,
    params
  );
  const [rows] = await db.query(
    `SELECT ${buildSelectColumns(schema)}
     FROM recruitment_review_queue
     ${where}
     ORDER BY created_at DESC, id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return {
    data: Array.isArray(rows) ? rows.map((r) => mapRow(r, schema)) : [],
    pagination: {
      page,
      limit,
      total: countRow && countRow.total != null ? Number(countRow.total) : 0
    }
  };
}

/**
 * @param {number} id
 * @param {{ decision: string, status?: string, notes?: string | null }} patch
 * @param {object} [executor] transaction connection; defaults to the pool (autocommit)
 */
async function updateDecision(id, patch = {}, executor = db) {
  const schema = await detectSchema();
  const existing = await findById(id, executor);
  if (!existing) return null;

  const logicalStatus = patch.status !== undefined ? patch.status : existing.status;
  const decision = patch.decision !== undefined ? patch.decision : existing.decision;
  const notes = patch.notes !== undefined ? patch.notes : existing.notes;
  const storageStatus = toStorageStatus(logicalStatus, schema.rich);

  const snapshotTouched =
    patch.duplicateOfUpdateId !== undefined ||
    patch.frozenFromStatus !== undefined ||
    patch.clearFrozenFrom === true;

  if (schema.rich) {
    const fields = [];
    const params = [];
    if (patch.decision !== undefined) {
      fields.push("decision = ?");
      params.push(patch.decision);
    }
    if (patch.status !== undefined) {
      fields.push("review_status = ?");
      params.push(storageStatus);
    }
    if (patch.notes !== undefined) {
      fields.push("notes = ?");
      params.push(patch.notes);
    }
    appendSnapshotColumns(fields, params, patch, schema);
    if (snapshotTouched) {
      fields.push("payload_json = ?");
      params.push(toJsonValue(applySnapshotToPayload(existing.payload, patch)));
    }
    if (fields.length === 0) return existing;
    params.push(id);
    const [result] = await executor.query(
      `UPDATE recruitment_review_queue SET ${fields.join(", ")} WHERE id = ?`,
      params
    );
    if (result.affectedRows === 0) return null;
    return findById(id, executor);
  }

  const nextPayload = applySnapshotToPayload(
    {
      ...(existing.payload && typeof existing.payload === "object" ? existing.payload : {}),
      decision,
      notes,
      logical_status: logicalStatus,
      title: existing.title,
      event_type: existing.event_type,
      source_url: existing.source_url,
      confidence: existing.confidence
    },
    patch
  );

  const leanFields = ["review_status = ?", "payload_json = ?"];
  const leanParams = [storageStatus, toJsonValue(nextPayload)];
  appendSnapshotColumns(leanFields, leanParams, patch, schema);
  leanParams.push(id);
  const [result] = await executor.query(
    `UPDATE recruitment_review_queue
     SET ${leanFields.join(", ")}
     WHERE id = ?`,
    leanParams
  );
  if (result.affectedRows === 0) return null;
  return findById(id, executor);
}

async function bindRecruitmentId(id, recruitmentId, recruitmentEventId = undefined, conn = null) {
  const executor = conn || db;
  const rid = parseInt(String(recruitmentId), 10);
  if (!Number.isInteger(rid) || rid <= 0) {
    return null;
  }

  // Keep event linkage optional so older callers remain valid; an event of another recruitment is cleared.
  if (recruitmentEventId === undefined) {
    const [result] = await executor.query(
      `UPDATE recruitment_review_queue
       SET recruitment_id = ?,
           recruitment_event_id = CASE
             WHEN recruitment_event_id IS NULL THEN NULL
             WHEN EXISTS (SELECT 1 FROM recruitment_events rbg_e WHERE rbg_e.id = recruitment_review_queue.recruitment_event_id AND rbg_e.recruitment_id = ?) THEN recruitment_event_id
             ELSE NULL
           END
       WHERE id = ?`,
      [rid, rid, id]
    );
    if (result.affectedRows === 0) return null;
    return findById(id, executor);
  }

  const eventId =
    recruitmentEventId === null || recruitmentEventId === ""
      ? null
      : parseInt(String(recruitmentEventId), 10);
  if (eventId !== null && (!Number.isInteger(eventId) || eventId <= 0)) {
    return null;
  }

  const binding = normalizeBinding(rid, eventId);
  const eventOk = eventBelongsCondition(binding);
  const [result] = await executor.query(
    `UPDATE recruitment_review_queue
     SET recruitment_id = ?, recruitment_event_id = ?
     WHERE id = ? AND ${eventOk.sql}`,
    [rid, eventId, id, ...eventOk.params]
  );
  if (result.affectedRows === 0) {
    await assertEventBelongs(executor, binding);
    return null;
  }
  return findById(id, executor);
}

function geminiDecisionHistoryList(processor) {
  if (!processor || typeof processor !== "object" || Array.isArray(processor)) return [];
  const value = processor.geminiApiDecisionHistory;
  return Array.isArray(value) ? value.filter((row) => row && typeof row === "object" && !Array.isArray(row)) : [];
}

function geminiHistoryKey(row) {
  return JSON.stringify([row.previous || null, row.decision || null, row.at || null, row.by || null]);
}

/**
 * A later processor write must not drop Gemini YES/NO history. A longer incoming list is the
 * new record. A shorter one keeps every stored entry and appends only transitions it adds.
 */
function preserveGeminiDecisionHistory(existingProcessor, nextProcessor) {
  if (!nextProcessor || typeof nextProcessor !== "object" || Array.isArray(nextProcessor)) return nextProcessor;
  const previous = geminiDecisionHistoryList(existingProcessor);
  const incoming = geminiDecisionHistoryList(nextProcessor);
  if (previous.length <= incoming.length) return nextProcessor;
  const seen = new Set(previous.map(geminiHistoryKey));
  const extra = incoming.filter((row) => !seen.has(geminiHistoryKey(row)));
  return {
    ...nextProcessor,
    geminiApiDecisionHistory: [...previous, ...extra].slice(-50)
  };
}

/**
 * Replace processor output (rich column and the payload_json copy read by findByDraftId), optionally
 * the payload lifecycle copy and the logical status. Decision and notes are untouched.
 * Gemini decision history already stored on the row is kept when the incoming processor omits it.
 * @param {number} id
 * @param {Object} processorOutput
 * @param {{ status?: string, lifecycle?: Object, conn?: Object }} [opts]
 */
async function updateProcessorOutput(id, processorOutput, opts = {}) {
  const executor = opts.conn || db;
  const schema = await detectSchema();
  const existing = await findById(id, executor);
  if (!existing) return null;
  const storedProcessor = preserveGeminiDecisionHistory(existing.processor_output, processorOutput);

  const nextPayload = {
    ...(existing.payload && typeof existing.payload === "object" ? existing.payload : {}),
    processor_output: storedProcessor ?? null
  };
  if (opts.lifecycle !== undefined) nextPayload.lifecycle = opts.lifecycle;
  if (opts.status !== undefined) nextPayload.logical_status = opts.status;
  const fields = ["payload_json = ?"];
  const params = [toJsonValue(nextPayload)];
  if (opts.status !== undefined) {
    fields.push("review_status = ?");
    params.push(toStorageStatus(opts.status, schema.rich));
  }
  if (schema.rich) {
    fields.push("processor_output_json = ?");
    params.push(toJsonValue(storedProcessor));
  }
  params.push(id);
  const [result] = await executor.query(
    `UPDATE recruitment_review_queue SET ${fields.join(", ")} WHERE id = ?`,
    params
  );
  if (result.affectedRows === 0) return null;
  return findById(id, executor);
}

/** Review items whose processor output points at this Generator draft (payload_json copy, both schemas). */
async function findByDraftId(draftId) {
  const id = parseInt(String(draftId), 10);
  if (!Number.isInteger(id) || id <= 0) return [];
  return findByDraftIds([id]);
}

async function findByDraftIds(draftIds) {
  const ids = (Array.isArray(draftIds) ? draftIds : [])
    .map((value) => parseInt(String(value), 10))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (!ids.length) return [];
  const schema = await detectSchema();
  const placeholders = ids.map(() => "?").join(", ");
  const [rows] = await db.query(
    `SELECT ${buildSelectColumns(schema)}
     FROM recruitment_review_queue
     WHERE JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.processor_output.draftId')) IN (${placeholders})
     ORDER BY id ASC`,
    ids.map((id) => String(id))
  );
  return Array.isArray(rows) ? rows.map((r) => mapRow(r, schema)) : [];
}

/**
 * Rejected review items (newest first) with the payload of their linked Generator draft
 * (`draft_payload`, null when the draft no longer exists), for the Manual Publish rejected-content
 * gate. Read-only.
 */
async function findRejectedWithDraftPayload({ limit = 2000 } = {}) {
  const schema = await detectSchema();
  const max = Math.min(5000, Math.max(1, parseInt(String(limit), 10) || 2000));
  const rejectedSql = schema.rich
    ? "q.review_status = 'rejected'"
    : "q.review_status = 'dismissed' AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(q.payload_json, '$.logical_status')), '') = 'rejected'";
  const payloadDraftId = "JSON_UNQUOTE(JSON_EXTRACT(q.payload_json, '$.processor_output.draftId'))";
  const draftIdExpr = schema.rich
    ? `COALESCE(JSON_UNQUOTE(JSON_EXTRACT(q.processor_output_json, '$.draftId')), ${payloadDraftId})`
    : payloadDraftId;
  const columns = buildSelectColumns(schema)
    .split(", ")
    .map((c) => `q.${c}`)
    .join(", ");
  const hasDrafts = await generatorDraftsTableExists();
  const [rows] = await db.query(
    hasDrafts
      ? `SELECT ${columns}, gd.payload AS draft_payload
         FROM recruitment_review_queue q
         LEFT JOIN generator_drafts gd ON gd.id = CAST(${draftIdExpr} AS UNSIGNED)
         WHERE ${rejectedSql}
         ORDER BY q.id DESC
         LIMIT ?`
      : `SELECT ${columns}, NULL AS draft_payload
         FROM recruitment_review_queue q
         WHERE ${rejectedSql}
         ORDER BY q.id DESC
         LIMIT ?`,
    [max]
  );
  return (Array.isArray(rows) ? rows : []).map((r) => ({ ...mapRow(r, schema), draft_payload: parseJsonColumn(r.draft_payload) }));
}

/**
 * Terminal transition after a successful Manual Publish. Keeps decision/notes;
 * records publication evidence in payload_json.publication.
 */
async function markPublished(id, publication = {}) {
  const existing = await findById(id);
  if (!existing) return null;
  const nextPayload = {
    ...(existing.payload && typeof existing.payload === "object" ? existing.payload : {}),
    logical_status: PUBLISHED_LOGICAL_STATUS,
    status_before_publish:
      existing.status && existing.status !== PUBLISHED_LOGICAL_STATUS
        ? existing.status
        : (existing.payload && existing.payload.status_before_publish) || null,
    publication: {
      draftId: publication.draftId != null ? Number(publication.draftId) : null,
      publishedSlug: publication.publishedSlug || null,
      publishedPageId: publication.publishedPageId != null ? Number(publication.publishedPageId) : null,
      publishedAt: publication.publishedAt || new Date().toISOString()
    }
  };
  const [result] = await db.query(
    `UPDATE recruitment_review_queue SET review_status = 'resolved', payload_json = ? WHERE id = ?`,
    [toJsonValue(nextPayload), id]
  );
  if (result.affectedRows === 0) return null;
  return findById(id);
}

module.exports = {
  tableExists,
  detectSchema,
  invalidateSchemaCache,
  create,
  findById,
  findByIdForUpdate,
  findByUpdateId,
  findByDraftId,
  findByDraftIds,
  findRejectedWithDraftPayload,
  findPending,
  list,
  updateDecision,
  markPublished,
  bindRecruitmentId,
  updateProcessorOutput,
  preserveGeminiDecisionHistory
};
