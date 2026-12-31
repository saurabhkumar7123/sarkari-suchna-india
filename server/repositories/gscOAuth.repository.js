"use strict";

const db = require("../config/db");

async function tablesReady(conn = db) {
  try {
    const [rows] = await conn.query(
      `SELECT COUNT(*) AS n
       FROM information_schema.tables
       WHERE table_schema = DATABASE()
         AND table_name IN ('seo_gsc_oauth', 'seo_gsc_oauth_state')`
    );
    return Number(rows && rows[0] && rows[0].n) === 2;
  } catch {
    return false;
  }
}

async function getConnection(conn = db) {
  if (!(await tablesReady(conn))) return null;
  const [rows] = await conn.query(
    `SELECT id, google_account, refresh_token_encrypted, scope, token_type,
            connected_at, updated_at, last_refresh_at, last_refresh_error
     FROM seo_gsc_oauth
     WHERE id = 1
     LIMIT 1`
  );
  return rows && rows[0] ? rows[0] : null;
}

async function saveConnection(row, conn = db) {
  if (!(await tablesReady(conn))) return false;
  await conn.query(
    `INSERT INTO seo_gsc_oauth (
        id, google_account, refresh_token_encrypted, scope, token_type,
        connected_at, last_refresh_at, last_refresh_error
     ) VALUES (1, ?, ?, ?, ?, CURRENT_TIMESTAMP, NULL, NULL)
     ON DUPLICATE KEY UPDATE
        google_account = VALUES(google_account),
        refresh_token_encrypted = VALUES(refresh_token_encrypted),
        scope = VALUES(scope),
        token_type = VALUES(token_type),
        connected_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP,
        last_refresh_at = NULL,
        last_refresh_error = NULL`,
    [
      row.googleAccount ? String(row.googleAccount).slice(0, 255) : null,
      String(row.refreshTokenEncrypted || ""),
      String(row.scope || "").slice(0, 255),
      row.tokenType ? String(row.tokenType).slice(0, 32) : null
    ]
  );
  return true;
}

async function markRefresh(ok, errorMessage, conn = db) {
  if (!(await tablesReady(conn))) return false;
  await conn.query(
    `UPDATE seo_gsc_oauth
     SET last_refresh_at = CURRENT_TIMESTAMP,
         last_refresh_error = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = 1`,
    [ok ? null : errorMessage ? String(errorMessage).slice(0, 512) : "Refresh failed"]
  );
  return true;
}

async function deleteConnection(conn = db) {
  if (!(await tablesReady(conn))) return false;
  await conn.query("DELETE FROM seo_gsc_oauth WHERE id = 1");
  return true;
}

async function saveState(row, conn = db) {
  if (!(await tablesReady(conn))) return false;
  await conn.query("DELETE FROM seo_gsc_oauth_state WHERE expires_at < CURRENT_TIMESTAMP");
  await conn.query(
    `INSERT INTO seo_gsc_oauth_state (state_hash, session_id, code_verifier_encrypted, expires_at)
     VALUES (?, ?, ?, DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ? MINUTE))`,
    [
      String(row.stateHash || ""),
      String(row.sessionId || "").slice(0, 128),
      String(row.codeVerifierEncrypted || ""),
      Math.min(30, Math.max(5, Number(row.ttlMinutes) || 10))
    ]
  );
  return true;
}

async function consumeState(stateHash, conn = db) {
  if (!(await tablesReady(conn))) return null;
  const [rows] = await conn.query(
    `SELECT state_hash, session_id, code_verifier_encrypted, expires_at
     FROM seo_gsc_oauth_state
     WHERE state_hash = ?
     LIMIT 1`,
    [String(stateHash || "")]
  );
  await conn.query("DELETE FROM seo_gsc_oauth_state WHERE state_hash = ?", [String(stateHash || "")]);
  const row = rows && rows[0] ? rows[0] : null;
  if (!row) return null;
  const expiresAt = row.expires_at instanceof Date ? row.expires_at.getTime() : Date.parse(row.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
  return row;
}

module.exports = {
  tablesReady,
  getConnection,
  saveConnection,
  markRefresh,
  deleteConnection,
  saveState,
  consumeState
};
