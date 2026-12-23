"use strict";

const db = require("../config/db");

const SELECT_COLUMNS =
  "id, recruitment_id, event_type, sequence_order, status, created_at, updated_at";

/**
 * Event number within its recruitment (1, 2, 3 … in creation order), independent of the global id.
 * Computed, not stored: deleting an event without history renumbers the later events.
 */
const EVENT_NO_SQL =
  "(SELECT COUNT(*) FROM recruitment_events en WHERE en.recruitment_id = recruitment_events.recruitment_id AND en.id <= recruitment_events.id) AS event_no";

async function tableExists() {
  try {
    const [rows] = await db.query(
      `SELECT 1 AS ok FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name = 'recruitment_events' LIMIT 1`
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

/**
 * @param {{
 *   recruitment_id: number,
 *   event_type: string,
 *   sequence_order: number,
 *   status: string
 * }} row
 */
async function createRecruitmentEvent(row, conn = null) {
  const [result] = await (conn || db).query(
    `INSERT INTO recruitment_events (recruitment_id, event_type, sequence_order, status)
     VALUES (?, ?, ?, ?)`,
    [row.recruitment_id, row.event_type, row.sequence_order, row.status]
  );
  return getRecruitmentEventById(result.insertId, conn);
}

async function getRecruitmentEventById(id, conn = null) {
  const [rows] = await (conn || db).query(
    `SELECT ${SELECT_COLUMNS}, ${EVENT_NO_SQL} FROM recruitment_events WHERE id = ? LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

/** Map of event id → event number within the recruitment (see EVENT_NO_SQL). */
async function eventNumbersByRecruitmentId(recruitmentId, executor = db) {
  const [rows] = await executor.query("SELECT id FROM recruitment_events WHERE recruitment_id = ? ORDER BY id ASC", [recruitmentId]);
  return new Map((Array.isArray(rows) ? rows : []).map((row, index) => [Number(row.id), index + 1]));
}

/** Locked read inside the caller's transaction. */
async function findRecruitmentEventByIdForUpdate(conn, id) {
  const [rows] = await conn.query(
    `SELECT ${SELECT_COLUMNS} FROM recruitment_events WHERE id = ? LIMIT 1 FOR UPDATE`,
    [id]
  );
  return (rows && rows[0]) || null;
}

/**
 * @param {{ recruitment_id: number, status?: string, page?: number, limit?: number }} opts
 */
async function listRecruitmentEventsByRecruitmentId(opts = {}) {
  const page = Math.max(1, parseInt(String(opts.page || 1), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(opts.limit || 20), 10) || 20));
  const offset = (page - 1) * limit;
  const params = [opts.recruitment_id];
  let where = "WHERE recruitment_id = ?";

  if (opts.status) {
    where += " AND status = ?";
    params.push(opts.status);
  }

  const [[countRow]] = await db.query(
    `SELECT COUNT(*) AS total FROM recruitment_events ${where}`,
    params
  );
  const [rows] = await db.query(
    `SELECT ${SELECT_COLUMNS}, ${EVENT_NO_SQL}
     FROM recruitment_events ${where}
     ORDER BY sequence_order ASC, id ASC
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
 * @param {number} id
 * @param {{
 *   recruitment_id: number,
 *   event_type: string,
 *   sequence_order: number,
 *   status: string
 * }} row
 */
/**
 * An event never moves to another recruitment: `recruitment_id` is a condition, not a SET column
 * (which also keeps the parent-key check, and its lock on `recruitments`, out of this statement).
 */
async function updateRecruitmentEvent(id, row, conn = null) {
  const [result] = await (conn || db).query(
    `UPDATE recruitment_events
     SET event_type = ?, sequence_order = ?, status = ?
     WHERE id = ? AND recruitment_id = ?`,
    [row.event_type, row.sequence_order, row.status, id, row.recruitment_id]
  );
  if (result.affectedRows === 0) {
    return null;
  }
  return getRecruitmentEventById(id, conn);
}

/**
 * SQL condition that holds while a `recruitment_events` row has no lifecycle history: it was never
 * published as a stage (active / superseded) and no page, published draft, recruitment update or
 * page version refers to it. Tables / columns that do not exist yet add no clause.
 */
async function noHistoryCondition() {
  const parts = ["recruitment_events.status NOT IN ('active', 'superseded')"];
  if (await require("./recruitmentPageLink.repository").linkageColumnsExist())
    parts.push("NOT EXISTS (SELECT 1 FROM pages h_p WHERE h_p.recruitment_event_id = recruitment_events.id)");
  if (await require("./generatorDraft.repository").linkageColumnsExist())
    parts.push("NOT EXISTS (SELECT 1 FROM generator_drafts h_d WHERE h_d.recruitment_event_id = recruitment_events.id AND h_d.status = 'published')");
  if (await require("./recruitmentUpdateWorkspace.repository").tableExists())
    parts.push("NOT EXISTS (SELECT 1 FROM recruitment_update_workspaces h_w WHERE h_w.recruitment_event_id = recruitment_events.id)");
  if (await require("./pageVersion.repository").tableExists())
    parts.push(
      "NOT EXISTS (SELECT 1 FROM page_versions h_v WHERE h_v.previous_event_id = recruitment_events.id OR h_v.replaced_by_event_id = recruitment_events.id)"
    );
  return parts.join(" AND ");
}

function eventHistoryKeptError(message) {
  const err = new Error(message);
  err.statusCode = 409;
  err.code = "recruitment_event_has_history";
  return err;
}

/** Deletes only an event without lifecycle history (checked in the DELETE statement itself). */
async function deleteRecruitmentEvent(id, conn = null) {
  const existing = conn ? await findRecruitmentEventByIdForUpdate(conn, id) : await getRecruitmentEventById(id);
  if (!existing) return null;
  const [result] = await (conn || db).query(
    `DELETE FROM recruitment_events WHERE id = ? AND status = 'pending' AND ${await noHistoryCondition()}`,
    [id]
  );
  if (result.affectedRows > 0) return existing;
  if (await getRecruitmentEventById(id, conn))
    throw eventHistoryKeptError(`Lifecycle event #${id} has published history and is kept. Nothing was deleted.`);
  return null;
}

/** Callers run in a transaction: an event with history left behind makes the caller roll back. */
async function deleteEventsByRecruitmentId(recruitmentId, conn = null) {
  const ok = await tableExists();
  if (!ok) return 0;
  const executor = conn || db;
  const [result] = await executor.query(
    `DELETE FROM recruitment_events WHERE recruitment_id = ? AND ${await noHistoryCondition()}`,
    [recruitmentId]
  );
  const [[left]] = await executor.query("SELECT COUNT(*) AS n FROM recruitment_events WHERE recruitment_id = ?", [recruitmentId]);
  if (left && Number(left.n) > 0)
    throw eventHistoryKeptError(`Recruitment #${recruitmentId} has ${Number(left.n)} lifecycle event(s) with published history; they are kept. Nothing was deleted.`);
  return Number(result.affectedRows) || 0;
}

/**
 * Parent recruitment permanent delete only. Removes every event owned by this
 * recruitment, including active and superseded stages. Individual event delete
 * still uses deleteRecruitmentEvent / deleteEventsByRecruitmentId and keeps history.
 */
async function cascadeDeleteOwnedEventsByRecruitmentId(recruitmentId, conn = null) {
  const ok = await tableExists();
  if (!ok) return 0;
  const executor = conn || db;
  const [result] = await executor.query("DELETE FROM recruitment_events WHERE recruitment_id = ?", [recruitmentId]);
  const [[left]] = await executor.query("SELECT COUNT(*) AS n FROM recruitment_events WHERE recruitment_id = ?", [recruitmentId]);
  if (left && Number(left.n) > 0) {
    const err = new Error(`Recruitment #${recruitmentId} still has lifecycle events after cascade. Nothing was deleted.`);
    err.statusCode = 409;
    err.code = "event_delete_mismatch";
    throw err;
  }
  return Number(result.affectedRows) || 0;
}

module.exports = {
  tableExists,
  createRecruitmentEvent,
  getRecruitmentEventById,
  eventNumbersByRecruitmentId,
  findRecruitmentEventByIdForUpdate,
  listRecruitmentEventsByRecruitmentId,
  updateRecruitmentEvent,
  deleteRecruitmentEvent,
  deleteEventsByRecruitmentId,
  cascadeDeleteOwnedEventsByRecruitmentId
};
