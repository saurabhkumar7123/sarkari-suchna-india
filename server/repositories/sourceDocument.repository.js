"use strict";

const db = require("../config/db");

const COLUMNS = `id, recruitment_id, update_id, review_id, recruitment_event_id, stage,
  original_filename, storage_key, mime_type, file_size, checksum, source_url, uploaded_by,
  processing_status, processing_started_at, created_at, deleted_at, deleted_by`;

async function tableExists(executor = db) {
  try {
    const [rows] = await executor.query(
      `SELECT 1 AS ok FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name = 'recruitment_source_documents' LIMIT 1`
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

async function findActiveDuplicate(conn, { checksum, recruitmentId, stage }) {
  const [rows] = await conn.query(
    `SELECT ${COLUMNS}
     FROM recruitment_source_documents
     WHERE checksum = ? AND deleted_at IS NULL
     FOR UPDATE`,
    [checksum]
  );
  const wantRecruitment = recruitmentId == null ? null : Number(recruitmentId);
  const wantStage = stage == null || stage === "" ? null : String(stage);
  return (
    (rows || []).find((row) => {
      const rowRecruitment = row.recruitment_id == null ? null : Number(row.recruitment_id);
      const rowStage = row.stage == null || row.stage === "" ? null : String(row.stage);
      return rowRecruitment === wantRecruitment && rowStage === wantStage;
    }) || null
  );
}

async function insertDocument(conn, row) {
  const [result] = await conn.query(
    `INSERT INTO recruitment_source_documents
      (recruitment_id, update_id, review_id, recruitment_event_id, stage, original_filename,
       storage_key, mime_type, file_size, checksum, source_url, uploaded_by, processing_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'stored')`,
    [
      row.recruitmentId,
      row.updateId,
      row.reviewId,
      row.recruitmentEventId,
      row.stage,
      row.originalFilename,
      row.storageKey,
      row.mimeType,
      row.fileSize,
      row.checksum,
      row.sourceUrl,
      row.uploadedBy
    ]
  );
  return Number(result.insertId);
}

async function getById(id, executor = db) {
  const [rows] = await executor.query(
    `SELECT ${COLUMNS} FROM recruitment_source_documents WHERE id = ? LIMIT 1`,
    [id]
  );
  return (rows && rows[0]) || null;
}

async function getByIdForUpdate(conn, id) {
  const [rows] = await conn.query(
    `SELECT ${COLUMNS} FROM recruitment_source_documents WHERE id = ? LIMIT 1 FOR UPDATE`,
    [id]
  );
  return (rows && rows[0]) || null;
}

async function setStorageKey(id, storageKey, executor = db) {
  await executor.query(
    `UPDATE recruitment_source_documents
     SET storage_key = ?
     WHERE id = ? AND processing_status <> 'deleted'`,
    [storageKey, id]
  );
}

async function listActive({ recruitmentId = null, reviewId = null } = {}, executor = db) {
  const where = ["deleted_at IS NULL"];
  const params = [];
  if (recruitmentId != null) {
    where.push("recruitment_id = ?");
    params.push(recruitmentId);
  }
  if (reviewId != null) {
    where.push("review_id = ?");
    params.push(reviewId);
  }
  const [rows] = await executor.query(
    `SELECT ${COLUMNS} FROM recruitment_source_documents
     WHERE ${where.join(" AND ")}
     ORDER BY id ASC`,
    params
  );
  return rows || [];
}

async function setProcessing(conn, id, status, startedAt) {
  const [result] = await conn.query(
    `UPDATE recruitment_source_documents
     SET processing_status = ?, processing_started_at = ?
     WHERE id = ? AND deleted_at IS NULL`,
    [status, startedAt, id]
  );
  return result.affectedRows > 0;
}

async function markDeleted(conn, id, actor) {
  const [result] = await conn.query(
    `UPDATE recruitment_source_documents
     SET processing_status = 'deleted', deleted_at = CURRENT_TIMESTAMP, deleted_by = ?,
         processing_started_at = NULL
     WHERE id = ? AND deleted_at IS NULL`,
    [actor, id]
  );
  return result.affectedRows > 0;
}

async function bindReview(conn, { reviewId, recruitmentId, recruitmentEventId, stage }) {
  const [result] = await conn.query(
    `UPDATE recruitment_source_documents
     SET recruitment_id = ?,
         recruitment_event_id = COALESCE(recruitment_event_id, ?),
         stage = CASE WHEN stage IS NULL OR stage = '' THEN ? ELSE stage END
     WHERE review_id = ?
       AND deleted_at IS NULL
       AND (recruitment_id IS NULL OR recruitment_id = ?)`,
    [recruitmentId, recruitmentEventId, stage, reviewId, recruitmentId]
  );
  return result.affectedRows || 0;
}

async function associateStage(conn, { id, recruitmentId, stage, recruitmentEventId }) {
  const [result] = await conn.query(
    `UPDATE recruitment_source_documents
     SET stage = CASE
           WHEN stage IS NULL OR TRIM(stage) = '' OR LOWER(TRIM(stage)) = 'unknown' THEN ?
           ELSE stage
         END,
         recruitment_event_id = COALESCE(recruitment_event_id, ?)
     WHERE id = ?
       AND recruitment_id = ?
       AND deleted_at IS NULL`,
    [stage, recruitmentEventId, id, recruitmentId]
  );
  return result.affectedRows > 0;
}

async function removeFailedInsert(id) {
  await db.query(`DELETE FROM recruitment_source_documents WHERE id = ? AND storage_key LIKE 'pending/%'`, [id]);
}

module.exports = {
  tableExists,
  findActiveDuplicate,
  insertDocument,
  getById,
  getByIdForUpdate,
  setStorageKey,
  listActive,
  setProcessing,
  markDeleted,
  bindReview,
  associateStage,
  removeFailedInsert
};
