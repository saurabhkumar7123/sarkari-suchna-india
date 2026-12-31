"use strict";

const db = require("../config/db");

async function tablesReady(conn = db) {
  try {
    const [rows] = await conn.query(
      `SELECT COUNT(*) AS n
       FROM information_schema.tables
       WHERE table_schema = DATABASE()
         AND table_name IN ('seo_runtime_state', 'seo_url_events', 'seo_url_monitor', 'seo_google_api_log')`
    );
    return Number(rows && rows[0] && rows[0].n) === 4;
  } catch {
    return false;
  }
}

async function getState(key, conn = db) {
  if (!(await tablesReady(conn))) return null;
  const [rows] = await conn.query("SELECT state_value FROM seo_runtime_state WHERE state_key = ? LIMIT 1", [key]);
  if (!rows || !rows[0]) return null;
  const value = rows[0].state_value;
  if (value == null) return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

async function setState(key, value, conn = db) {
  if (!(await tablesReady(conn))) return false;
  await conn.query(
    `INSERT INTO seo_runtime_state (state_key, state_value)
     VALUES (?, CAST(? AS JSON))
     ON DUPLICATE KEY UPDATE state_value = VALUES(state_value), updated_at = CURRENT_TIMESTAMP`,
    [key, JSON.stringify(value == null ? null : value)]
  );
  return true;
}

async function insertEvent(event, conn = db) {
  if (!(await tablesReady(conn))) return false;
  await conn.query(
    `INSERT INTO seo_url_events (event_type, slug, url, page_kind, reason, meaningful)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      String(event.eventType || "unknown").slice(0, 32),
      event.slug ? String(event.slug).slice(0, 255) : null,
      event.url ? String(event.url).slice(0, 768) : null,
      event.pageKind ? String(event.pageKind).slice(0, 32) : null,
      event.reason ? String(event.reason).slice(0, 255) : null,
      event.meaningful === false ? 0 : 1
    ]
  );
  return true;
}

async function listRecentEvents(limit = 20, conn = db) {
  if (!(await tablesReady(conn))) return [];
  const take = Math.min(100, Math.max(1, Number(limit) || 20));
  const [rows] = await conn.query(
    `SELECT id, event_type, slug, url, page_kind, reason, meaningful, created_at
     FROM seo_url_events
     ORDER BY id DESC
     LIMIT ?`,
    [take]
  );
  return rows || [];
}

async function upsertMonitorRow(row, conn = db) {
  if (!(await tablesReady(conn))) return false;
  await conn.query(
    `INSERT INTO seo_url_monitor (
        url, slug, page_kind, in_sitemap, sitemap_lastmod,
        indexing_api_type, indexing_api_status, indexing_api_at,
        inspection_status, inspection_category, inspection_coverage, inspection_verdict,
        inspection_last_crawl, inspection_reason, inspection_at, google_indexed
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
        slug = VALUES(slug),
        page_kind = VALUES(page_kind),
        in_sitemap = VALUES(in_sitemap),
        sitemap_lastmod = VALUES(sitemap_lastmod),
        indexing_api_type = COALESCE(VALUES(indexing_api_type), indexing_api_type),
        indexing_api_status = COALESCE(VALUES(indexing_api_status), indexing_api_status),
        indexing_api_at = COALESCE(VALUES(indexing_api_at), indexing_api_at),
        inspection_status = IF(VALUES(inspection_at) IS NULL, inspection_status, VALUES(inspection_status)),
        inspection_category = IF(VALUES(inspection_at) IS NULL, inspection_category, VALUES(inspection_category)),
        inspection_coverage = IF(VALUES(inspection_at) IS NULL, inspection_coverage, VALUES(inspection_coverage)),
        inspection_verdict = IF(VALUES(inspection_at) IS NULL, inspection_verdict, VALUES(inspection_verdict)),
        inspection_last_crawl = IF(VALUES(inspection_at) IS NULL, inspection_last_crawl, VALUES(inspection_last_crawl)),
        inspection_reason = IF(VALUES(inspection_at) IS NULL, inspection_reason, VALUES(inspection_reason)),
        inspection_at = IF(VALUES(inspection_at) IS NULL, inspection_at, VALUES(inspection_at)),
        google_indexed = IF(VALUES(inspection_at) IS NULL, google_indexed, VALUES(google_indexed)),
        updated_at = CURRENT_TIMESTAMP`,
    [
      String(row.url).slice(0, 768),
      row.slug ? String(row.slug).slice(0, 255) : null,
      row.pageKind ? String(row.pageKind).slice(0, 32) : null,
      row.inSitemap ? 1 : 0,
      row.sitemapLastmod || null,
      row.indexingApiType || null,
      row.indexingApiStatus || null,
      row.indexingApiAt || null,
      row.inspectionStatus || null,
      row.inspectionCategory || "unknown_not_inspected",
      row.inspectionCoverage || null,
      row.inspectionVerdict || null,
      row.inspectionLastCrawl || null,
      row.inspectionReason ? String(row.inspectionReason).slice(0, 512) : null,
      row.inspectionAt || null,
      row.googleIndexed == null ? null : row.googleIndexed ? 1 : 0
    ]
  );
  return true;
}

async function markSitemapMembership(urlsInSitemap, conn = db) {
  if (!(await tablesReady(conn))) return false;
  await conn.query("UPDATE seo_url_monitor SET in_sitemap = 0");
  for (const item of urlsInSitemap || []) {
    await upsertMonitorRow({
      url: item.url,
      slug: item.slug || null,
      pageKind: item.pageKind || null,
      inSitemap: true,
      sitemapLastmod: item.lastmod || null
    }, conn);
  }
  return true;
}

async function listMonitorRows({ category, limit = 100, offset = 0 } = {}, conn = db) {
  if (!(await tablesReady(conn))) return { rows: [], total: 0 };
  const take = Math.min(200, Math.max(1, Number(limit) || 100));
  const skip = Math.max(0, Number(offset) || 0);
  const params = [];
  let where = "1=1";
  if (category) {
    where += " AND inspection_category = ?";
    params.push(String(category));
  }
  const [countRows] = await conn.query(`SELECT COUNT(*) AS n FROM seo_url_monitor WHERE ${where}`, params);
  const [rows] = await conn.query(
    `SELECT * FROM seo_url_monitor WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
    [...params, take, skip]
  );
  return { rows: rows || [], total: Number(countRows && countRows[0] && countRows[0].n) || 0 };
}

async function categoryCounts(conn = db) {
  if (!(await tablesReady(conn))) return {};
  const [rows] = await conn.query(
    `SELECT inspection_category AS category, COUNT(*) AS n
     FROM seo_url_monitor
     GROUP BY inspection_category`
  );
  const out = {};
  for (const row of rows || []) out[row.category] = Number(row.n) || 0;
  return out;
}

async function urlsNeedingInspection(limit = 10, minAgeHours = 72, conn = db) {
  if (!(await tablesReady(conn))) return [];
  const take = Math.min(25, Math.max(1, Number(limit) || 10));
  const hours = Math.max(24, Number(minAgeHours) || 72);
  const [rows] = await conn.query(
    `SELECT url, slug, inspection_at
     FROM seo_url_monitor
     WHERE in_sitemap = 1
       AND (inspection_at IS NULL OR inspection_at < DATE_SUB(NOW(), INTERVAL ? HOUR))
     ORDER BY inspection_at IS NULL DESC, inspection_at ASC
     LIMIT ?`,
    [hours, take]
  );
  return rows || [];
}

async function insertApiLog(entry, conn = db) {
  if (!(await tablesReady(conn))) return false;
  await conn.query(
    `INSERT INTO seo_google_api_log (api_name, operation, url, http_status, ok, error_message)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      String(entry.apiName || "google").slice(0, 64),
      String(entry.operation || "request").slice(0, 64),
      entry.url ? String(entry.url).slice(0, 768) : null,
      entry.httpStatus == null ? null : Number(entry.httpStatus),
      entry.ok ? 1 : 0,
      entry.errorMessage ? String(entry.errorMessage).slice(0, 512) : null
    ]
  );
  return true;
}

async function listApiLogs(limit = 20, conn = db) {
  if (!(await tablesReady(conn))) return [];
  const take = Math.min(100, Math.max(1, Number(limit) || 20));
  const [rows] = await conn.query(
    `SELECT id, api_name, operation, url, http_status, ok, error_message, created_at
     FROM seo_google_api_log
     ORDER BY id DESC
     LIMIT ?`,
    [take]
  );
  return rows || [];
}

module.exports = {
  tablesReady,
  getState,
  setState,
  insertEvent,
  listRecentEvents,
  upsertMonitorRow,
  markSitemapMembership,
  listMonitorRows,
  categoryCounts,
  urlsNeedingInspection,
  insertApiLog,
  listApiLogs
};
