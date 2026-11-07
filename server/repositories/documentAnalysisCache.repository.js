"use strict";

/**
 * Durable store for document-intelligence AI analyses.
 *
 * Authoritative storage is the `document_analysis_cache` table when it exists
 * (db/migrations/2026-10-02-document-analysis-cache.sql). Until the migration is
 * applied, a JSON file store on the host is used instead; it is shared by every
 * process on the machine (PM2 web + worker) and survives restarts. File writes are
 * atomic (temp file + rename); concurrent writers may drop an entry, which only
 * costs one extra AI call — never a corrupt or wrong analysis.
 *
 * Rows hold structured AI output only (no API keys, headers or PDF bytes).
 */

const fs = require("fs");
const path = require("path");
const { parseJsonColumn, stringifyJson } = require("../lib/enterprise/base/jsonColumn");

// Loaded lazily: the file backend must work without creating a MySQL pool.
const db = () => require("../config/db");
const tableExists = (name) => require("../lib/enterprise/base/schemaGuard").tableExists(name);

const TABLE = "document_analysis_cache";
const FILE_NAME = "document-analysis-cache.json";
const MAX_FILE_ENTRIES = 300;
const DEFAULT_DIR = path.join(__dirname, "../data/enterprise");

function normalizeDbRow(row) {
  if (!row) return null;
  return {
    cache_key: row.cache_key,
    document_hash: row.document_hash,
    prompt_version: row.prompt_version,
    analysis_version: row.analysis_version,
    model: row.model,
    status: row.status,
    call1: parseJsonColumn(row.call1_json, null),
    call2: parseJsonColumn(row.call2_json, null),
    grounding: parseJsonColumn(row.grounding_json, null),
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
  };
}

function createFileBackend(dir) {
  const file = path.join(dir, FILE_NAME);
  const read = () => {
    try {
      if (!fs.existsSync(file)) return [];
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const write = (rows) => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rows), "utf8");
    fs.renameSync(tmp, file);
  };
  return {
    kind: "file",
    file,
    async get(cacheKey) {
      return read().find((r) => r.cache_key === cacheKey) || null;
    },
    async put(row) {
      const rows = read().filter((r) => r.cache_key !== row.cache_key);
      rows.push(row);
      rows.sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at)));
      write(rows.slice(-MAX_FILE_ENTRIES));
      return row;
    },
    async listByDocumentHash(hash) {
      return read().filter((r) => r.document_hash === String(hash).toLowerCase());
    }
  };
}

function createDbBackend() {
  return {
    kind: "db",
    async get(cacheKey) {
      const [rows] = await db().query(`SELECT * FROM ${TABLE} WHERE cache_key = ? LIMIT 1`, [cacheKey]);
      return normalizeDbRow(rows[0]);
    },
    async put(row) {
      await db().query(
        `INSERT INTO ${TABLE}
           (cache_key, document_hash, prompt_version, analysis_version, model, status, call1_json, call2_json, grounding_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           status = VALUES(status), call1_json = VALUES(call1_json), call2_json = VALUES(call2_json),
           grounding_json = VALUES(grounding_json), updated_at = CURRENT_TIMESTAMP`,
        [
          row.cache_key,
          row.document_hash,
          row.prompt_version,
          row.analysis_version,
          row.model,
          row.status,
          stringifyJson(row.call1),
          stringifyJson(row.call2),
          stringifyJson(row.grounding)
        ]
      );
      return row;
    },
    async listByDocumentHash(hash) {
      const [rows] = await db().query(`SELECT * FROM ${TABLE} WHERE document_hash = ? ORDER BY updated_at DESC LIMIT 20`, [
        String(hash).toLowerCase()
      ]);
      return rows.map(normalizeDbRow);
    }
  };
}

/**
 * @param {{ dir?: string, useDb?: boolean }} [options]
 *   useDb=false forces the file backend (isolated harnesses / tests).
 */
function createDocumentAnalysisStore(options = {}) {
  const dir =
    options.dir ||
    String(process.env.DOCUMENT_ANALYSIS_CACHE_DIR || "").trim() ||
    String(process.env.ENTERPRISE_DATA_DIR || "").trim() ||
    DEFAULT_DIR;
  const fileBackend = createFileBackend(dir);
  const dbBackend = options.useDb === false ? null : createDbBackend();
  let resolved = null;
  const backend = async () => {
    if (resolved) return resolved;
    resolved = dbBackend && (await tableExists(TABLE)) ? dbBackend : fileBackend;
    return resolved;
  };
  return {
    async kind() {
      return (await backend()).kind;
    },
    async get(cacheKey) {
      return (await backend()).get(cacheKey);
    },
    async put(row) {
      return (await backend()).put(row);
    },
    async listByDocumentHash(hash) {
      return (await backend()).listByDocumentHash(hash);
    }
  };
}

module.exports = {
  TABLE,
  FILE_NAME,
  MAX_FILE_ENTRIES,
  createDocumentAnalysisStore
};
