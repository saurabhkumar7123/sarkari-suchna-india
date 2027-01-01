"use strict";

const db = require("../config/db");
const logger = require("../utils/logger");
const { pageContentFieldsChanged } = require("../lib/contentFreshness");
const { topicSearchTokens } = require("../lib/topicTags");
const { normalizeStateSlug, normalizeDepartmentSlug } = require("../lib/structuredFields");
const IS_NON_PROD = process.env.NODE_ENV !== "production";

function stripInvisible(s) {
  return String(s).replace(/[\u200B-\u200D\uFEFF]/g, "");
}

/**
 * Optional VARCHAR bind: coerces primitives (e.g. JSON numbers) to string.
 * mysql2 must not receive `undefined`.
 * null/undefined → SQL NULL; present but trim-empty → SQL '' (matches controller empty-string semantics).
 * @param {unknown} value
 * @param {number} maxLen
 * @returns {string | null}
 */
function toOptionalDbVarchar(value, maxLen) {
  if (value === undefined || value === null) return null;
  const s = stripInvisible(String(value)).trim();
  if (!s) return "";
  return s.slice(0, maxLen);
}

/** Avoid huge log lines for longtext fields */
function summarizeBindValue(value, maxLen = 120) {
  if (value == null) return value;
  const s = String(value);
  if (s.length <= maxLen) return s;
  return { length: s.length, preview: `${s.slice(0, maxLen)}…` };
}

/** @param {unknown} value */
function normalizeStructuredColumn(value) {
  if (value == null) return null;
  const s = stripInvisible(String(value))
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return s || null;
}

function normalizeStateColumn(value) {
  return normalizeStateSlug(value);
}

function normalizeDepartmentColumn(value) {
  return normalizeDepartmentSlug(value);
}

/**
 * mysql2 must never receive `undefined` for bound params. Only non-empty strings become SQL values.
 * @param {unknown} normalized from {@link normalizeStructuredColumn} (string | null)
 */
function bindStructuredForMysql(normalized) {
  if (typeof normalized === "string" && normalized.length > 0) {
    return normalized;
  }
  return null;
}

function normalizeFilterValue(value) {
  return stripInvisible(String(value || ""))
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Manual badge codes coming in from the validated admin payload are stored as
 * a JSON array string. Anything non-array or empty becomes NULL so existing
 * rows stay byte-identical to pre-migration state.
 */
function badgesToDbValue(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function buildNormalizedColumnSql(columnName) {
  return `LOWER(TRIM(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${columnName}, '\r', ' '), '\n', ' '), '\t', ' '), '  ', ' '), '  ', ' ')))`;
}

/**
 * Same connection as INSERT/UPDATE — confirms DATABASE() + expected columns exist.
 * @param {import("mysql2/promise").PoolConnection} conn
 * @param {string} operation
 */
/** @param {import("mysql2/promise").PoolConnection} conn */
async function logDatabaseName(conn, tag) {
  try {
    const [[row]] = await conn.query("SELECT DATABASE() AS db");
    logger.info(`DATABASE() [${tag}]`, { db: row && row.db });
  } catch (e) {
    logger.warn(`DATABASE() failed [${tag}]`, { message: e && e.message ? e.message : String(e) });
  }
}

async function logStructuredFieldsDbContext(conn, operation) {
  try {
    const [[dbRow]] = await conn.query("SELECT DATABASE() AS currentDb");
    const currentDb = dbRow && dbRow.currentDb;

    const [colRows] = await conn.query(
      `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'pages'
         AND COLUMN_NAME IN ('qualification','state','department')
       ORDER BY COLUMN_NAME`
    );

    logger.info(`pages structured DB context (${operation})`, {
      currentDb,
      table: "pages",
      expectedColumns: ["qualification", "state", "department"],
      foundColumns: colRows
    });

    if (!colRows || colRows.length < 3) {
      logger.error("pages table: structured columns missing or wrong schema on current connection", {
        currentDb,
        foundCount: colRows ? colRows.length : 0,
        foundColumns: colRows
      });
    }
  } catch (e) {
    logger.warn("structured fields DB context check failed", { message: e && e.message ? e.message : String(e) });
  }
}

/**
 * Maps public section slug → DB status values (lowercased in SQL).
 * @type {Record<string, string[]>}
 */
const SECTION_STATUS_GROUPS = {
  "latest-job": ["latest job", "new form", "new", "form"],
  admission: ["admission"],
  result: ["result"],
  "admit-card": ["admit card", "admit"],
  "answer-key": ["answer key", "answer"],
  syllabus: ["syllabus"],
  document: ["document"]
};

/**
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} executor
 */
function buildPublicListWhere(section, status) {
  let baseQuery = `FROM pages WHERE deleted=0`;
  const params = [];

  if (section) {
    const key = String(section).toLowerCase().trim();
    const group = SECTION_STATUS_GROUPS[key];
    if (group && group.length) {
      const ph = group.map(() => "?").join(",");
      baseQuery += ` AND LOWER(TRIM(status)) IN (${ph})`;
      params.push(...group.map((s) => s.toLowerCase()));
    }
  } else if (status) {
    baseQuery += ` AND LOWER(TRIM(status))=?`;
    params.push(String(status).toLowerCase());
  }

  return { baseQuery, params };
}

/**
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 */
async function countPublicList(section, status, executor = db) {
  const { baseQuery, params } = buildPublicListWhere(section, status);
  const [countRows] = await executor.query(`SELECT COUNT(*) as total ${baseQuery}`, params);
  return countRows[0].total;
}

/**
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 * @param {boolean} [includeRawText] When false (default), omits `raw_text` for smaller rows + less DB I/O.
 */
async function selectPublicListPage(
  section,
  status,
  limit,
  offset,
  executor = db,
  includeRawText = false,
  freshnessSort = false
) {
  const { baseQuery, params } = buildPublicListWhere(section, status);
  const rawSql = includeRawText ? ", raw_text" : "";
  const orderBySql = freshnessSort
    ? "ORDER BY COALESCE(content_updated_at, created_at) DESC, id DESC"
    : "ORDER BY created_at DESC";
  const [rows] = await executor.query(
    `SELECT id, title, slug, status, badges, category, created_at, content_updated_at${rawSql}, last_date, breaking, position, event_time ${baseQuery} ${orderBySql} LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return rows;
}

let featuredColumnsReady = false;

function isMissingSchemaError(err) {
  return Boolean(
    err &&
      (err.code === "ER_BAD_FIELD_ERROR" ||
        err.errno === 1054 ||
        err.code === "ER_NO_SUCH_TABLE" ||
        err.errno === 1146)
  );
}

async function pagesHaveFeaturedColumns(executor = db) {
  if (featuredColumnsReady) return true;
  try {
    const [rows] = await executor.query(
      `SELECT COLUMN_NAME AS columnName
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'pages'
         AND COLUMN_NAME IN ('featured', 'featured_order')`
    );
    featuredColumnsReady = Array.isArray(rows) && rows.length >= 2;
    return featuredColumnsReady;
  } catch (err) {
    if (isMissingSchemaError(err)) return false;
    throw err;
  }
}

function publicListOrderSql(freshnessSort) {
  return freshnessSort
    ? "ORDER BY COALESCE(content_updated_at, created_at) DESC, id DESC"
    : "ORDER BY created_at DESC";
}

function publicListSelectSql(includeRawText) {
  const rawSql = includeRawText ? ", raw_text" : "";
  return `SELECT id, title, slug, status, badges, category, created_at, content_updated_at${rawSql}, last_date, breaking, position, event_time`;
}

/** Featured published pages for a homepage section, admin display order. */
async function selectFeaturedPublicList(section, status, executor = db, includeRawText = false) {
  const { baseQuery, params } = buildPublicListWhere(section, status);
  const [rows] = await executor.query(
    `${publicListSelectSql(includeRawText)} ${baseQuery} AND featured = 1 ORDER BY featured_order ASC, id ASC`,
    params
  );
  return rows;
}

/** Non-featured published pages for a homepage section, latest-first. */
async function selectNonFeaturedPublicListPage(
  section,
  status,
  limit,
  offset,
  executor = db,
  includeRawText = false,
  freshnessSort = false
) {
  const { baseQuery, params } = buildPublicListWhere(section, status);
  const [rows] = await executor.query(
    `${publicListSelectSql(includeRawText)} ${baseQuery} AND featured = 0 ${publicListOrderSql(freshnessSort)} LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return rows;
}

/** Admin: featured published pages in display order. Recruitment and general pages both included. */
async function selectFeaturedPagesAdmin(executor = db) {
  const [rows] = await executor.query(
    `SELECT title, slug, status, featured_order AS featuredOrder, recruitment_id AS recruitmentId, created_at AS createdAt
     FROM pages
     WHERE deleted = 0 AND featured = 1
     ORDER BY featured_order ASC, id ASC`
  );
  return rows;
}

async function lockPublishedPageBySlug(slug, conn) {
  const [rows] = await conn.query(
    `SELECT id, slug, featured, featured_order AS featuredOrder, recruitment_id AS recruitmentId
     FROM pages
     WHERE slug = ? AND deleted = 0
     LIMIT 1
     FOR UPDATE`,
    [slug]
  );
  return rows[0] || null;
}

async function selectMaxFeaturedOrder(executor = db) {
  const [[row]] = await executor.query(
    `SELECT COALESCE(MAX(featured_order), 0) AS maxOrder
     FROM pages
     WHERE deleted = 0 AND featured = 1`
  );
  return Number(row && row.maxOrder) || 0;
}

async function selectFeaturedSlugsAdmin(executor = db) {
  const [rows] = await executor.query(
    `SELECT slug
     FROM pages
     WHERE deleted = 0 AND featured = 1
     ORDER BY featured_order ASC, id ASC`
  );
  return rows.map((row) => String(row.slug));
}

/** Placement-only update — does not touch content, status, recruitment linkage, or freshness. */
async function updateFeaturedBySlug(slug, featured, featuredOrder, executor = db) {
  const [result] = await executor.query(
    `UPDATE pages
     SET featured = ?, featured_order = ?
     WHERE slug = ? AND deleted = 0`,
    [featured ? 1 : 0, featured ? featuredOrder ?? 0 : 0, slug]
  );
  return result;
}

async function updateFeaturedOrderBySlug(slug, featuredOrder, executor = db) {
  const [result] = await executor.query(
    `UPDATE pages
     SET featured_order = ?
     WHERE slug = ? AND deleted = 0 AND featured = 1`,
    [featuredOrder, slug]
  );
  return result;
}

function buildPublicListWhereDepartment(department) {
  const normalizedDepartmentColumn = buildNormalizedColumnSql("department");
  const dept = normalizeDepartmentSlug(normalizeFilterValue(department));
  if (dept === "army") {
    return {
      baseQuery: `FROM pages WHERE deleted=0 AND department IS NOT NULL AND TRIM(department) <> '' AND ${normalizedDepartmentColumn} IN (?, ?)`,
      params: ["army", "defence"]
    };
  }
  return {
    baseQuery: `FROM pages WHERE deleted=0 AND department IS NOT NULL AND TRIM(department) <> '' AND ${normalizedDepartmentColumn} = ?`,
    params: [dept]
  };
}

function buildPublicListWhereTopic(topicSlug) {
  const tokens = topicSearchTokens(topicSlug);
  if (!tokens.length) {
    return { baseQuery: "FROM pages WHERE 1=0", params: [] };
  }
  let baseQuery = "FROM pages WHERE deleted=0 AND category IS NOT NULL AND TRIM(category) <> ''";
  const params = [];
  for (const token of tokens) {
    baseQuery += " AND LOWER(category) LIKE ?";
    params.push(`%${token}%`);
  }
  return { baseQuery, params };
}

/**
 * Board hub listings — filter by pages.department (not category / page_tags).
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 */
async function countPublicListByDepartment(department, executor = db) {
  const { baseQuery, params } = buildPublicListWhereDepartment(department);
  const [countRows] = await executor.query(`SELECT COUNT(*) as total ${baseQuery}`, params);
  return countRows[0].total;
}

/**
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 * @param {boolean} [includeRawText]
 */
async function selectPublicListByDepartment(department, limit, offset, executor = db, includeRawText = false) {
  const { baseQuery, params } = buildPublicListWhereDepartment(department);
  const rawSql = includeRawText ? ", raw_text" : "";
  const [rows] = await executor.query(
    `SELECT id, title, slug, status, badges, category, created_at${rawSql}, last_date, breaking, position, event_time ${baseQuery} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return rows;
}

/**
 * Topic hub listings — match pages.category (comma-separated tags), not department.
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 */
async function countPublicListByTopicSlug(topicSlug, executor = db) {
  const { baseQuery, params } = buildPublicListWhereTopic(topicSlug);
  const [countRows] = await executor.query(`SELECT COUNT(*) as total ${baseQuery}`, params);
  return countRows[0].total;
}

/**
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 */
async function selectPublicListByTopicSlug(topicSlug, limit, offset, executor = db) {
  const { baseQuery, params } = buildPublicListWhereTopic(topicSlug);
  const [rows] = await executor.query(
    `SELECT id, title, slug, status, category, created_at ${baseQuery} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return rows;
}

/**
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 */
async function findRowBySlug(slug, executor = db) {
  const [rows] = await executor.query("SELECT * FROM pages WHERE slug=?", [slug]);
  return rows[0] || null;
}

/**
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 * @param {{ forUpdate?: boolean }} [opts] forUpdate: row lock in the caller's transaction
 */
async function findPublicRowBySlug(slug, executor = db, { forUpdate = false } = {}) {
  const [rows] = await executor.query(`SELECT * FROM pages WHERE slug=? AND deleted=0 LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`, [slug]);
  return rows[0] || null;
}

/**
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 */
/**
 * Top viewed pages. When `recentDays` is set, prefers pages from that window (views > 0).
 * @param {number} limit
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 * @param {{ recentDays?: number }} [opts]
 */
async function selectTopViews(limit, executor = db, opts = {}) {
  const recentDays = Number(opts.recentDays) || 0;
  const params = [];
  let recencySql = "";
  if (recentDays > 0) {
    recencySql = " AND views > 0 AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)";
    params.push(recentDays);
  }
  params.push(limit);
  const [rows] = await executor.query(
    `SELECT id, title, slug, status, badges, category, views, created_at
     FROM pages WHERE deleted = 0${recencySql}
     ORDER BY views DESC, created_at DESC LIMIT ?`,
    params
  );
  return rows;
}

/**
 * Active-page counts per normalized department slug (board hub taxonomy).
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 */
async function selectDepartmentCounts(executor = db) {
  const normalizedDepartmentColumn = buildNormalizedColumnSql("department");
  const [rows] = await executor.query(
    `SELECT ${normalizedDepartmentColumn} AS slug, COUNT(*) AS page_count
     FROM pages
     WHERE deleted = 0
       AND department IS NOT NULL
       AND TRIM(department) <> ''
     GROUP BY ${normalizedDepartmentColumn}`
  );
  return rows;
}

/**
 * Active-page counts per normalized qualification slug.
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 */
async function selectQualificationCounts(executor = db) {
  const normalizedQualificationColumn = buildNormalizedColumnSql("qualification");
  const [rows] = await executor.query(
    `SELECT ${normalizedQualificationColumn} AS slug, COUNT(*) AS page_count
     FROM pages
     WHERE deleted = 0
       AND qualification IS NOT NULL
       AND TRIM(qualification) <> ''
     GROUP BY ${normalizedQualificationColumn}`
  );
  return rows;
}

/**
 * Active-page counts per normalized state slug.
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 */
async function selectStateCounts(executor = db) {
  const normalizedStateColumn = buildNormalizedColumnSql("state");
  const [rows] = await executor.query(
    `SELECT ${normalizedStateColumn} AS slug, COUNT(*) AS page_count
     FROM pages
     WHERE deleted = 0
       AND state IS NOT NULL
       AND TRIM(state) <> ''
     GROUP BY ${normalizedStateColumn}`
  );
  return rows;
}

/**
 * Increment view counter for a public job page (non-deleted).
 * @param {string} slug
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 * @returns {Promise<number>} affected rows
 */
async function incrementViewsBySlug(slug, executor = db) {
  const [result] = await executor.query(
    `UPDATE pages SET views = IFNULL(views, 0) + 1 WHERE slug = ? AND deleted = 0 LIMIT 1`,
    [slug]
  );
  return Number(result && result.affectedRows ? result.affectedRows : 0);
}

async function searchByLike(likeQuery, executor = db) {
  const [rows] = await executor.query(
    `SELECT title, slug, status, category, post_name
     FROM pages 
     WHERE deleted=0 
     AND (
       title LIKE ?
       OR category LIKE ?
       OR post_name LIKE ?
       OR slug LIKE ?
     )
     ORDER BY created_at DESC
     LIMIT 20`,
    [likeQuery, likeQuery, likeQuery, likeQuery]
  );
  return rows;
}

let fullTextEnsured = false;

async function ensurePagesSearchFullTextIndex(executor = db) {
  // Runtime schema changes are disabled for production safety.
  if (fullTextEnsured) return;
  fullTextEnsured = true;
  logger.warn("fulltext runtime index ensure disabled; use migration-managed indexes");
}

async function searchByFullText(query, executor = db) {
  const q = String(query || "").trim();
  if (!q) return [];
  await ensurePagesSearchFullTextIndex(executor);
  try {
    const [rows] = await executor.query(
      `SELECT title, slug, status, category, post_name
       FROM pages
       WHERE deleted = 0
         AND MATCH(title, category, post_name) AGAINST (? IN NATURAL LANGUAGE MODE)
       ORDER BY created_at DESC
       LIMIT 20`,
      [q]
    );
    return rows;
  } catch (err) {
    const message = err && err.message ? String(err.message) : "";
    logger.warn("searchByFullText fallback to LIKE", { message });
    const likeQuery = `%${q}%`;
    return searchByLike(likeQuery, executor);
  }
}

async function suggestByTitlePrefix(prefix, executor = db) {
  const [rows] = await executor.query(
    `SELECT title, slug, status 
     FROM pages 
     WHERE deleted=0 
     AND title LIKE ?
     ORDER BY created_at DESC
     LIMIT 10`,
    [`${prefix}%`]
  );
  return rows;
}

async function selectSmallBoxes(executor = db) {
  const [rows] = await executor.query(
    `SELECT title, slug, small_box_slot AS smallBoxSlot
     FROM pages
     WHERE deleted = 0
       AND (
         small_box_slot IS NOT NULL
         OR (small_box_slot IS NULL AND position = 'small')
       )
     ORDER BY
       CASE WHEN small_box_slot IS NOT NULL THEN small_box_slot ELSE 100 END ASC,
       created_at DESC,
       id DESC
     LIMIT 8`
  );
  return rows;
}

async function selectSmallBoxSlotMap(executor = db) {
  const [rows] = await executor.query(
    `SELECT small_box_slot AS slot, title, slug
     FROM pages
     WHERE deleted = 0 AND small_box_slot IS NOT NULL
     ORDER BY small_box_slot ASC`
  );
  return rows;
}

/**
 * Remove slot N from other active pages (displacement). Does not delete rows.
 * @returns {Promise<Array<{ slug: string, title: string }>>}
 */
async function displaceSmallBoxSlot(slot, excludePageId, executor = db) {
  const [result] = await executor.query(
    `UPDATE pages
     SET small_box_slot = NULL, position = 'normal'
     WHERE small_box_slot = ? AND deleted = 0 AND id <> ?`,
    [slot, excludePageId]
  );
  if (!result || !result.affectedRows) {
    return [];
  }
  return [];
}

async function lockSmallBoxSlotOccupants(slot, excludePageId, executor = db) {
  const [rows] = await executor.query(
    `SELECT id
     FROM pages
     WHERE small_box_slot = ? AND deleted = 0 AND id <> ?
     ORDER BY id
     FOR UPDATE`,
    [slot, excludePageId]
  );
  return Array.isArray(rows) ? rows : [];
}

async function setSmallBoxSlotForPage(pageId, slot, executor = db) {
  await executor.query(
    `UPDATE pages
     SET small_box_slot = ?, position = 'small'
     WHERE id = ? AND deleted = 0`,
    [slot, pageId]
  );
}

async function clearSmallBoxSlotForPage(pageId, executor = db) {
  await executor.query(
    `UPDATE pages
     SET small_box_slot = NULL, position = 'normal'
     WHERE id = ? AND deleted = 0`,
    [pageId]
  );
}

async function selectBreakingNews(executor = db) {
  const [rows] = await executor.query(
    `SELECT title, slug, status, badges, event_time AS eventTime, created_at AS date
     FROM pages
     WHERE breaking=1 AND deleted=0
     ORDER BY breaking_order DESC
     LIMIT 10`
  );
  return rows;
}

/** Homepage countdown — future events + live window (1h after event_time; cleared when admin removes event_time). */
async function selectUpcomingCountdownPages(limit = 16, executor = db) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 16));
  const [rows] = await executor.query(
    `SELECT title, slug, status, event_time AS eventTime, created_at AS date
     FROM pages
     WHERE deleted = 0
       AND event_time IS NOT NULL
       AND (
         event_time > NOW()
         OR event_time >= DATE_SUB(NOW(), INTERVAL 1 HOUR)
       )
     ORDER BY event_time ASC
     LIMIT ?`,
    [safeLimit]
  );
  return rows;
}

/** Admin read-only: all active breaking rows (includes order; homepage ticker caps at 10). */
async function selectHomepageBreakingAdmin(executor = db) {
  const [rows] = await executor.query(
    `SELECT title, slug, status, badges, breaking_order AS breakingOrder, event_time AS eventTime, created_at AS createdAt
     FROM pages
     WHERE breaking = 1 AND deleted = 0
     ORDER BY breaking_order DESC, id DESC`
  );
  return rows;
}

/** Admin read-only: pages with manual homepage badges stored. */
async function selectPagesWithBadges(executor = db) {
  const [rows] = await executor.query(
    `SELECT title, slug, status, badges, created_at AS createdAt
     FROM pages
     WHERE deleted = 0
       AND badges IS NOT NULL
       AND TRIM(CAST(badges AS CHAR)) <> ''
       AND TRIM(CAST(badges AS CHAR)) NOT IN ('[]', 'null')
     ORDER BY created_at DESC, id DESC
     LIMIT 200`
  );
  return rows;
}

/** Placement-only update — does not touch updated_at, content_updated_at, or content fields. */
async function updateBreakingFieldsBySlug(slug, breaking, breakingOrder, executor = db) {
  const [result] = await executor.query(
    `UPDATE pages
     SET breaking = ?, breaking_order = ?
     WHERE slug = ? AND deleted = 0`,
    [breaking ? 1 : 0, breakingOrder ?? 0, slug]
  );
  return result;
}

/** Placement-only update — does not touch updated_at, content_updated_at, or content fields. */
async function updateBadgesBySlug(slug, badges, executor = db) {
  const badgesSql = badgesToDbValue(badges);
  const [result] = await executor.query(
    `UPDATE pages SET badges = ? WHERE slug = ? AND deleted = 0`,
    [badgesSql, slug]
  );
  return result;
}

async function selectByCategory(tag, executor = db) {
  const [rows] = await executor.query(
    "SELECT title, slug FROM pages WHERE deleted=0 AND category=?",
    [tag]
  );
  return rows;
}

async function selectAllSlugsPublic(executor = db) {
  const [rows] = await executor.query("SELECT slug FROM pages WHERE deleted=0");
  return rows;
}

/**
 * @typedef {{
 *   id?: number,
 *   title: string,
 *   slug: string,
 *   status?: string | null,
 *   category?: string | null,
 *   views?: number | null,
 *   created_at?: Date | string | null,
 *   department?: string | null,
 *   qualification?: string | null,
 *   state?: string | null,
 *   post_name?: string | null
 * }} RelatedPageRow
 */

const RELATED_CANDIDATE_COLUMNS =
  "id, title, slug, status, category, views, created_at, department, qualification, state, post_name";

/**
 * @param {string} slug
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 * @returns {Promise<RelatedPageRow | null>}
 */
async function findRelatedAnchorBySlug(slug, executor = db) {
  const [rows] = await executor.query(
    `SELECT ${RELATED_CANDIDATE_COLUMNS} FROM pages WHERE slug=? AND deleted=0 LIMIT 1`,
    [slug]
  );
  return rows[0] || null;
}

/**
 * Recent public pages for related scoring (single query, no N+1).
 * @param {string} excludeSlug
 * @param {number} poolLimit
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 * @returns {Promise<RelatedPageRow[]>}
 */
async function selectRelatedCandidates(excludeSlug, poolLimit = 150, executor = db) {
  const lim = Math.min(300, Math.max(20, parseInt(poolLimit, 10) || 150));
  const [rows] = await executor.query(
    `SELECT ${RELATED_CANDIDATE_COLUMNS}
     FROM pages
     WHERE deleted=0 AND slug != ?
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
    [excludeSlug, lim]
  );
  return rows;
}

/**
 * Recent pages plus same-department pages so related scoring is not limited to the newest pool.
 * @param {string} excludeSlug
 * @param {number} poolLimit
 * @param {string | null | undefined} department
 * @param {import("mysql2/promise").Pool | import("mysql2/promise").PoolConnection} [executor]
 * @returns {Promise<RelatedPageRow[]>}
 */
async function selectRelatedCandidatePool(excludeSlug, poolLimit = 150, department = null, executor = db) {
  const recent = await selectRelatedCandidates(excludeSlug, poolLimit, executor);
  const dept = normalizeDepartmentSlug(department);
  if (!dept) return recent;

  const lim = Math.min(120, Math.max(20, parseInt(poolLimit, 10) || 150));
  const [deptRows] = await executor.query(
    `SELECT ${RELATED_CANDIDATE_COLUMNS}
     FROM pages
     WHERE deleted=0 AND slug != ? AND LOWER(TRIM(department)) = ?
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
    [excludeSlug, dept, lim]
  );

  const seen = new Set(recent.map((row) => row && row.slug).filter(Boolean));
  const merged = recent.slice();
  for (const row of deptRows) {
    if (!row || !row.slug || seen.has(row.slug)) continue;
    seen.add(row.slug);
    merged.push(row);
  }
  return merged;
}

/** @deprecated Legacy random related list — use selectRelatedSmart via misc.service */
async function selectRelated(slug, limit, executor = db) {
  const [rows] = await executor.query(
    "SELECT title, slug FROM pages WHERE slug != ? AND deleted=0 LIMIT ?",
    [slug, limit]
  );
  return rows;
}

async function selectDistinctStatuses(executor = db) {
  const [rows] = await executor.query(
    `SELECT DISTINCT LOWER(TRIM(status)) AS status
     FROM pages
     WHERE deleted = 0 AND status IS NOT NULL AND TRIM(status) <> ''`
  );
  return rows;
}

function buildJobsWhere({ qualification, state, department, jobType, status }) {
  let where = `FROM pages WHERE deleted = 0`;
  const params = [];
  const normalizedStatusColumn = buildNormalizedColumnSql("status");
  const normalizedQualificationColumn = buildNormalizedColumnSql("qualification");
  const normalizedStateColumn = buildNormalizedColumnSql("state");
  const normalizedDepartmentColumn = buildNormalizedColumnSql("department");

  if (status) {
    where += ` AND status IS NOT NULL AND TRIM(status) <> '' AND ${normalizedStatusColumn} = ?`;
    params.push(normalizeFilterValue(status));
  }
  // Qualification filter: single-value equality today. Future multi-qual: see structuredFields.qualificationSetMatchesFilter.
  if (qualification) {
    where += ` AND qualification IS NOT NULL AND TRIM(qualification) <> '' AND ${normalizedQualificationColumn} = ?`;
    params.push(normalizeFilterValue(qualification));
  }
  // State filter: exact match. Central also matches legacy rows stored as "all india".
  if (state) {
    const normalizedState = normalizeStateSlug(normalizeFilterValue(state));
    if (normalizedState === "central") {
      where += ` AND state IS NOT NULL AND TRIM(state) <> '' AND ${normalizedStateColumn} IN (?, ?)`;
      params.push("central", "all india");
    } else if (normalizedState) {
      where += ` AND state IS NOT NULL AND TRIM(state) <> '' AND ${normalizedStateColumn} = ?`;
      params.push(normalizedState);
    }
  }
  if (department) {
    const normalizedDepartment = normalizeDepartmentSlug(normalizeFilterValue(department));
    if (normalizedDepartment === "army") {
      where += ` AND department IS NOT NULL AND TRIM(department) <> '' AND ${normalizedDepartmentColumn} IN (?, ?)`;
      params.push("army", "defence");
    } else if (normalizedDepartment) {
      where += ` AND department IS NOT NULL AND TRIM(department) <> '' AND ${normalizedDepartmentColumn} = ?`;
      params.push(normalizedDepartment);
    }
  }
  return { where, params };
}

async function countJobsFiltered(filters, executor = db) {
  const { where, params } = buildJobsWhere(filters);
  const [rows] = await executor.query(`SELECT COUNT(*) AS total ${where}`, params);
  return Number(rows[0]?.total || 0);
}

async function selectJobsFiltered({ qualification, state, department, jobType, status, limit, offset }, executor = db) {
  const { where, params } = buildJobsWhere({ qualification, state, department, jobType, status });
  const query = `
    SELECT id, title, slug, status, category, created_at, raw_text, last_date, qualification, state, department
    ${where}
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `;
  if (IS_NON_PROD) {
    logger.info("Jobs SQL query", {
      selectedValues: {
        qualification: normalizeFilterValue(qualification),
        state: normalizeFilterValue(state),
        department: normalizeFilterValue(department)
      },
      fieldNamesChecked: ["qualification", "state", "department"],
      query: query.replace(/\s+/g, " ").trim(),
      params: [...params, limit, offset]
    });
  }
  const [rows] = await executor.query(query, [...params, limit, offset]);
  if (IS_NON_PROD) {
    rows.slice(0, 3).forEach((row) => {
      logger.info("Jobs query sample row", {
        id: row.id,
        status: row.status,
        lastDate: row.last_date
      });
    });
  }
  return rows;
}

async function findJobById(id, executor = db) {
  const numericId = String(id).startsWith("job_") ? String(id).slice(4) : String(id);
  const safeId = parseInt(numericId, 10);
  if (!Number.isInteger(safeId) || safeId < 1) return null;

  const [rows] = await executor.query(
    `SELECT id, title, slug, status, category, created_at, raw_text, last_date, qualification, state, department
     FROM pages
     WHERE deleted = 0 AND id = ?
     LIMIT 1`,
    [safeId]
  );
  return rows[0] || null;
}

// --- Admin ---

async function countAdminPages(where, params, executor = db) {
  const [countRows] = await executor.query(`SELECT COUNT(*) as total FROM pages ${where}`, params);
  return countRows[0].total;
}

async function selectAdminPageList(where, params, orderDir, limit, offset, executor = db) {
  const dir = String(orderDir || "DESC").toUpperCase() === "ASC" ? "ASC" : "DESC";
  const [rows] = await executor.query(
    `SELECT id, title, slug, category, status, created_at, updated_at, content_updated_at, views,
            last_date, qualification, state, department, post_name,
            recruitment_id, recruitment_event_id
     FROM pages
     ${where}
     ORDER BY COALESCE(content_updated_at, updated_at, created_at) ${dir}, id ${dir}
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return rows;
}

async function selectExpirySummary(executor = db) {
  const jobStatusSql = `LOWER(status) IN ('latest job', 'new form', 'new', 'form')`;
  const [countRows] = await executor.query(
    `SELECT
      SUM(CASE WHEN last_date IS NOT NULL AND last_date >= CURDATE()
        AND last_date <= DATE_ADD(CURDATE(), INTERVAL 3 DAY) AND ${jobStatusSql} THEN 1 ELSE 0 END) AS closingSoon,
      SUM(CASE WHEN last_date IS NOT NULL AND last_date < CURDATE() AND ${jobStatusSql} THEN 1 ELSE 0 END) AS expiredLive,
      SUM(CASE WHEN last_date IS NULL
        AND ${jobStatusSql} THEN 1 ELSE 0 END) AS missingLastDate
     FROM pages WHERE deleted = 0`
  );
  const [closingSoon] = await executor.query(
    `SELECT id, title, slug, status, last_date
     FROM pages
     WHERE deleted = 0 AND ${jobStatusSql}
       AND last_date IS NOT NULL
       AND last_date >= CURDATE()
       AND last_date <= DATE_ADD(CURDATE(), INTERVAL 3 DAY)
     ORDER BY last_date ASC
     LIMIT 8`
  );
  const [expiredLive] = await executor.query(
    `SELECT id, title, slug, status, last_date
     FROM pages
     WHERE deleted = 0 AND ${jobStatusSql}
       AND last_date IS NOT NULL
       AND last_date < CURDATE()
     ORDER BY last_date DESC
     LIMIT 8`
  );
  const counts = countRows[0] || {};
  return {
    counts: {
      closingSoon: Number(counts.closingSoon) || 0,
      expiredLive: Number(counts.expiredLive) || 0,
      missingLastDate: Number(counts.missingLastDate) || 0
    },
    closingSoon: closingSoon || [],
    expiredLive: expiredLive || []
  };
}

async function findSimilarPages({ title, slug, department, state, limit = 5 }, executor = db) {
  const titleTrim = String(title || "").trim();
  if (!titleTrim) return [];

  const slugTrim = String(slug || "")
    .trim()
    .replace(/^\/+|\.html$/gi, "");
  const like = `%${titleTrim.slice(0, 64)}%`;
  const params = [like, like];
  let where = "WHERE deleted = 0 AND (title LIKE ? OR slug LIKE ?)";
  if (slugTrim) {
    where += " AND slug <> ?";
    params.push(slugTrim);
  }

  const [rows] = await executor.query(
    `SELECT id, title, slug, status, department, state, last_date
     FROM pages
     ${where}
     ORDER BY updated_at DESC, id DESC
     LIMIT ?`,
    [...params, Math.min(Math.max(Number(limit) || 5, 1), 10)]
  );

  const dept = String(department || "").trim().toLowerCase();
  const st = String(state || "").trim().toLowerCase();
  return (rows || []).filter((row) => {
    if (dept && String(row.department || "").trim().toLowerCase() === dept) return true;
    if (st && String(row.state || "").trim().toLowerCase() === st) return true;
    const a = titleTrim.toLowerCase();
    const b = String(row.title || "").toLowerCase();
    return a.includes(b.slice(0, 20)) || b.includes(a.slice(0, 20));
  });
}

async function selectDistinctCategories(executor = db) {
  const [rows] = await executor.query(
    `SELECT DISTINCT category FROM pages 
     WHERE deleted=0 AND category IS NOT NULL AND TRIM(category) <> '' 
     ORDER BY category ASC`
  );
  return rows.map((r) => r.category);
}

async function selectDistinctStatusesAll(executor = db) {
  const [rows] = await executor.query(
    `SELECT DISTINCT status FROM pages WHERE deleted=0 AND status IS NOT NULL ORDER BY status ASC`
  );
  return rows.map((r) => r.status);
}

async function selectTrashPages(executor = db) {
  const [rows] = await executor.query(
    `SELECT title, slug, category, created_at 
     FROM pages 
     WHERE deleted=1 
     ORDER BY created_at DESC`
  );
  return rows;
}

async function countTrashPages(executor = db) {
  const [[row]] = await executor.query(`SELECT COUNT(*) AS n FROM pages WHERE deleted=1`);
  return Number(row && row.n) || 0;
}

async function countTrashPagesFiltered(q, executor = db) {
  const qTrim = String(q || "").trim();
  if (!qTrim) return countTrashPages(executor);
  const like = `%${qTrim}%`;
  const [[row]] = await executor.query(
    `SELECT COUNT(*) AS n FROM pages WHERE deleted=1 AND (title LIKE ? OR slug LIKE ?)`,
    [like, like]
  );
  return Number(row && row.n) || 0;
}

async function selectTrashPagesPaginated(limit, offset, executor = db) {
  const [rows] = await executor.query(
    `SELECT title, slug, category, created_at 
     FROM pages 
     WHERE deleted=1 
     ORDER BY created_at DESC
     LIMIT ? OFFSET ?`,
    [limit, offset]
  );
  return rows;
}

async function selectTrashPagesPaginatedFiltered(limit, offset, q, executor = db) {
  const qTrim = String(q || "").trim();
  if (!qTrim) return selectTrashPagesPaginated(limit, offset, executor);
  const like = `%${qTrim}%`;
  const [rows] = await executor.query(
    `SELECT title, slug, category, created_at 
     FROM pages 
     WHERE deleted=1 AND (title LIKE ? OR slug LIKE ?)
     ORDER BY created_at DESC
     LIMIT ? OFFSET ?`,
    [like, like, limit, offset]
  );
  return rows;
}

/*
 * Standalone Pages (Recruitment Manager): called under the page row lock after the strict ownership
 * check (standalonePageActions / pageBulkRegenerate). The ownership condition is still part of every
 * statement, so no caller can change a recruitment-bound row through these. There is deliberately no
 * unconditional Trash / restore / delete / content writer for pages.
 */
async function softDeleteStandaloneById(pageId, executor = db) {
  const [result] = await executor.query(
    `UPDATE pages
     SET deleted = 1, small_box_slot = NULL, position = 'normal'
     WHERE id = ? AND deleted = 0 AND recruitment_id IS NULL`,
    [pageId]
  );
  return result;
}

async function restoreStandalonePageById(pageId, { content = null } = {}, executor = db) {
  const [result] =
    content == null
      ? await executor.query("UPDATE pages SET deleted = 0 WHERE id = ? AND deleted = 1 AND recruitment_id IS NULL", [pageId])
      : await executor.query(
          "UPDATE pages SET deleted = 0, content = ?, content_updated_at = NOW() WHERE id = ? AND deleted = 1 AND recruitment_id IS NULL",
          [content, pageId]
        );
  return result;
}

async function hardDeleteStandaloneById(pageId, executor = db) {
  const [result] = await executor.query("DELETE FROM pages WHERE id = ? AND deleted = 1 AND recruitment_id IS NULL", [pageId]);
  return result;
}

/** Bulk regenerate of a standalone page: compare-and-swap that also refuses recruitment-bound rows. */
async function replaceStandalonePageContentIfUnchanged(pageId, expectedContent, contentHtml, executor = db) {
  const [result] = await executor.query(
    `UPDATE pages SET content = ?, content_updated_at = NOW()
     WHERE id = ? AND deleted = 0 AND recruitment_id IS NULL AND content <=> ?`,
    [contentHtml, pageId, expectedContent == null ? null : String(expectedContent)]
  );
  return Boolean(result && result.affectedRows > 0);
}

/* Recruitment Details: Take Offline / Restore of the recruitment's canonical page (caller's transaction). */
async function takeRecruitmentPageOffline(conn, pageId, recruitmentId) {
  const [result] = await conn.query(
    `UPDATE pages
     SET deleted = 1, small_box_slot = NULL, position = 'normal'
     WHERE id = ? AND recruitment_id = ? AND deleted = 0`,
    [pageId, recruitmentId]
  );
  return Boolean(result && result.affectedRows > 0);
}

async function restoreRecruitmentPage(conn, pageId, recruitmentId) {
  const [result] = await conn.query("UPDATE pages SET deleted = 0 WHERE id = ? AND recruitment_id = ? AND deleted = 1", [
    pageId,
    recruitmentId
  ]);
  return Boolean(result && result.affectedRows > 0);
}

function buildTrashAdminWhere({ q = "", scope = "" } = {}) {
  let where = "WHERE deleted = 1";
  const params = [];
  const qTrim = String(q || "").trim();
  if (qTrim) {
    where += " AND (title LIKE ? OR slug LIKE ?)";
    const like = `%${qTrim}%`;
    params.push(like, like);
  }
  if (scope === "standalone") where += " AND recruitment_id IS NULL";
  else if (scope === "recruitment") where += " AND recruitment_id IS NOT NULL";
  return { where, params };
}

async function countTrashPagesAdmin(filters = {}, executor = db) {
  const { where, params } = buildTrashAdminWhere(filters);
  const [[row]] = await executor.query(`SELECT COUNT(*) AS n FROM pages ${where}`, params);
  return Number(row && row.n) || 0;
}

/** Trash list with the ownership columns Recruitment Manager needs (newest change first). */
async function selectTrashPagesAdmin({ limit, offset, ...filters } = {}, executor = db) {
  const { where, params } = buildTrashAdminWhere(filters);
  const [rows] = await executor.query(
    `SELECT id, title, slug, category, status, created_at, updated_at, recruitment_id, recruitment_event_id
     FROM pages
     ${where}
     ORDER BY COALESCE(updated_at, created_at) DESC, id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return rows;
}

/** id / slug / Trash flag of pages, looked up by id and by slug (read-only, batched). */
async function selectPageStates({ ids = [], slugs = [] } = {}, executor = db) {
  const idList = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200);
  const slugList = [...new Set(slugs.map((s) => String(s || "").trim()).filter(Boolean))].slice(0, 200);
  const where = [];
  const params = [];
  if (idList.length) {
    where.push(`id IN (${idList.map(() => "?").join(", ")})`);
    params.push(...idList);
  }
  if (slugList.length) {
    where.push(`slug IN (${slugList.map(() => "?").join(", ")})`);
    params.push(...slugList);
  }
  if (!where.length) return [];
  const [rows] = await executor.query(`SELECT id, slug, deleted, created_at, recruitment_id FROM pages WHERE ${where.join(" OR ")}`, params);
  return rows.map((r) => ({
    id: Number(r.id),
    slug: r.slug,
    deleted: Number(r.deleted) === 1,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
    recruitmentId: r.recruitment_id != null ? Number(r.recruitment_id) : null
  }));
}

async function selectDashboardAggregate(executor = db) {
  const [[agg]] = await executor.query(
    `SELECT 
      SUM(deleted = 0) AS totalPages,
      SUM(deleted = 0 AND small_box_slot IS NOT NULL) AS smallPages,
      SUM(deleted = 1) AS trashPages,
      IFNULL(SUM(CASE WHEN deleted = 0 THEN views ELSE 0 END), 0) AS totalViews
     FROM pages`
  );
  const [[catRow]] = await executor.query(
    `SELECT COUNT(DISTINCT NULLIF(TRIM(category), '')) AS totalCategories
     FROM pages WHERE deleted = 0`
  );
  return { agg, catRow };
}

async function findAdminPageBySlug(slug, executor = db) {
  const [rows] = await executor.query("SELECT * FROM pages WHERE slug = ? AND deleted = 0 LIMIT 1", [slug]);
  return rows[0] || null;
}

/**
 * Read-only lifecycle candidate search. Uses only existing page columns.
 * Never attaches; callers must evaluate HIGH vs MEDIUM vs AMBIGUOUS.
 *
 * @param {{
 *   advertisementNo?: string|null,
 *   department?: string|null,
 *   postName?: string|null,
 *   postTokens?: string[],
 *   title?: string|null,
 *   slug?: string|null,
 *   limit?: number
 * }} filters
 */
async function findLifecycleCandidates(filters = {}) {
  const limit = Math.min(20, Math.max(1, parseInt(String(filters.limit || 20), 10) || 20));
  const params = [];
  const clauses = ["deleted = 0"];

  if (filters.advertisementNo) {
    const advt = String(filters.advertisementNo).trim();
    if (advt) {
      clauses.push("LOWER(TRIM(advertisement_no)) = LOWER(?)");
      params.push(advt);
    }
  }

  if (filters.department) {
    const dept = String(filters.department).trim();
    if (dept) {
      clauses.push("LOWER(TRIM(department)) = LOWER(?)");
      params.push(dept);
    }
  }

  if (filters.slug) {
    const slug = String(filters.slug)
      .trim()
      .replace(/^\/+|\.html$/gi, "");
    if (slug) {
      clauses.push("slug = ?");
      params.push(slug);
    }
  }

  if (filters.postName) {
    const post = String(filters.postName).trim();
    if (post) {
      clauses.push(
        "(LOWER(TRIM(post_name)) = LOWER(?) OR LOWER(TRIM(post_name)) LIKE LOWER(?) OR LOWER(title) LIKE LOWER(?))"
      );
      params.push(post, `%${post}%`, `%${post}%`);
    }
  } else if (Array.isArray(filters.postTokens) && filters.postTokens.length > 0) {
    const tokenClauses = [];
    for (const token of filters.postTokens) {
      const trimmed = String(token || "").trim();
      if (!trimmed) continue;
      tokenClauses.push(
        "(LOWER(TRIM(post_name)) LIKE LOWER(?) OR LOWER(title) LIKE LOWER(?))"
      );
      params.push(`%${trimmed}%`, `%${trimmed}%`);
    }
    if (tokenClauses.length > 0) {
      clauses.push(`(${tokenClauses.join(" OR ")})`);
    }
  }

  if (params.length === 0 && !filters.advertisementNo && !filters.department && !filters.slug && !filters.postName) {
    return [];
  }

  const [rows] = await db.query(
    `SELECT id, title, slug, status, department, post_name, advertisement_no, recruitment_id, recruitment_event_id
     FROM pages
     WHERE ${clauses.join(" AND ")}
     ORDER BY id DESC
     LIMIT ?`,
    [...params, limit]
  );

  return Array.isArray(rows) ? rows : [];
}

// --- Generator (transaction connection) ---

async function findActiveIdBySlug(slug, conn) {
  const [rows] = await conn.query("SELECT id FROM pages WHERE slug=? AND deleted=0 LIMIT 1", [slug]);
  return rows[0] || null;
}

/** Row lock for homepage placement-only writes (badges, small boxes). */
async function lockActiveIdBySlug(slug, conn) {
  const [rows] = await conn.query(
    "SELECT id FROM pages WHERE slug=? AND deleted=0 LIMIT 1 FOR UPDATE",
    [slug]
  );
  return rows[0] || null;
}

/** Any row holding the slug, live or in Trash (pages.slug is unique across both). */
async function findSlugHolder(slug, conn) {
  const [rows] = await conn.query("SELECT id, deleted FROM pages WHERE slug=? LIMIT 1", [slug]);
  return rows[0] ? { id: Number(rows[0].id), deleted: Number(rows[0].deleted) === 1 } : null;
}

/**
 * First free slug for a new page. A page in Trash keeps its slug (Restore brings it back under the
 * same URL), so it is skipped like a live page. With `explicit` (a URL the editor typed) a slug
 * held by a trashed page is refused instead of silently suffixed.
 */
async function getUniqueSlug(baseSlug, conn, { explicit = false } = {}) {
  let slug = baseSlug;
  let counter = 1;
  while (true) {
    const holder = await findSlugHolder(slug, conn);
    if (!holder) return slug;
    if (explicit && holder.deleted && slug === baseSlug) {
      const err = new Error(
        `The URL /${baseSlug} belongs to a page in Trash (page #${holder.id}). Restore that page, delete it permanently from Trash, or choose another URL. Nothing was published.`
      );
      err.statusCode = 409;
      err.code = "slug_in_trash";
      err.trashedPageId = holder.id;
      throw err;
    }
    slug = `${baseSlug}-${counter++}`;
  }
}

async function insertPage(
  {
    title,
    slug,
    finalHTML,
    text,
    normalizedStatus,
    category,
    qualification,
    state,
    department,
    postName,
    totalPosts,
    advertisementNo,
    lastDate,
    position,
    breaking,
    breakingOrder,
    eventTime,
    badges
  },
  conn
) {
  const badgesSql = badgesToDbValue(badges);
  const qVal = normalizeStructuredColumn(qualification);
  const sVal = normalizeStateColumn(state);
  const dVal = normalizeDepartmentColumn(department);
  const qSql = bindStructuredForMysql(qVal);
  const sSql = bindStructuredForMysql(sVal);
  const dSql = bindStructuredForMysql(dVal);

  logger.info("insertPage structured from controller (typeof must not be undefined after normalize)", {
    received: {
      qualification: { value: qualification, typeof: typeof qualification },
      state: { value: state, typeof: typeof state },
      department: { value: department, typeof: typeof department }
    },
    normalized: {
      qualification: { value: qVal, typeof: typeof qVal },
      state: { value: sVal, typeof: typeof sVal },
      department: { value: dVal, typeof: typeof dVal }
    },
    boundForMysql: {
      qualification: { value: qSql, typeof: typeof qSql },
      state: { value: sSql, typeof: typeof sSql },
      department: { value: dSql, typeof: typeof dSql }
    }
  });

  /**
   * Column order MUST match VALUES (?) order exactly — 16 placeholders + NOW() for created_at.
   * title, slug, status, category, then structured fields, then content, …
   */
  if (IS_NON_PROD) {
    console.log("REPO INPUT:", { postName, totalPosts, advertisementNo });
  }

  const postNameSql = toOptionalDbVarchar(postName, 512);
  const totalPostsSql = toOptionalDbVarchar(totalPosts, 64);
  const advertisementNoSql = toOptionalDbVarchar(advertisementNo, 128);

  const insertParams = [
    title,
    slug,
    normalizedStatus,
    badgesSql,
    category,
    qSql,
    sSql,
    dSql,
    postNameSql,
    totalPostsSql,
    advertisementNoSql,
    lastDate ?? null,
    finalHTML,
    text,
    position ?? null,
    breaking ? 1 : 0,
    breakingOrder ?? 0,
    eventTime ?? null
  ].map((v) => (v === undefined ? null : v));

  if (IS_NON_PROD) {
    console.log("SQL PARAMS:", insertParams.map((v, i) => (i === 10 || i === 11 ? summarizeBindValue(v) : v)));
    console.log("SQL PARAMS post_name/total_posts/advertisement_no [7],[8],[9]:", insertParams[7], insertParams[8], insertParams[9]);
  }

  logger.info("structured fields pipeline [4 repo args → 5 SQL params]", {
    slug,
    stage4_receivedFromController: { qualification, state, department },
    stage5_boundToQuery: { qualification: qSql, state: sSql, department: dSql },
    paramCount: insertParams.length
  });

  await logStructuredFieldsDbContext(conn, "before INSERT pages");
  await logDatabaseName(conn, "same conn, immediately before INSERT pages");

  const insertColumnOrder =
    "title, slug, status, badges, category, qualification, state, department, post_name, total_posts, advertisement_no, last_date, content, raw_text, position, breaking, breaking_order, event_time, created_at=NOW()";
  logger.info("insertPage full bind array pre-EXECUTE (order matches columns)", {
    insertColumnOrder,
    insertParamsFull: insertParams.map((v, i) =>
      i === 10 || i === 11 ? summarizeBindValue(v) : v
    ),
    valuesOrdered: [
      ["title", title],
      ["slug", slug],
      ["status", normalizedStatus],
      ["badges", badgesSql],
      ["category", category],
      ["qualification", qSql],
      ["state", sSql],
      ["department", dSql],
      ["post_name", postNameSql],
      ["total_posts", totalPostsSql],
      ["advertisement_no", advertisementNoSql],
      ["last_date", lastDate ?? null],
      ["content", summarizeBindValue(finalHTML)],
      ["raw_text", summarizeBindValue(text)],
      ["position", position ?? null],
      ["breaking", breaking ? 1 : 0],
      ["breaking_order", breakingOrder ?? 0],
      ["event_time", eventTime ?? null]
    ],
    placeholderCount: 18
  });

  if (IS_NON_PROD) {
    console.log("Saving last_date (insert):", lastDate ?? null);
  }
  logger.info("insertPage saving last_date", { slug, last_date: lastDate ?? null });

  const [insResult] = await conn.query(
    `INSERT INTO \`pages\` 
     (title, slug, status, \`badges\`, category, \`qualification\`, \`state\`, \`department\`, post_name, total_posts, advertisement_no, last_date, content, raw_text, position, breaking, breaking_order, event_time, created_at, updated_at, content_updated_at) 
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), NOW())`,
    insertParams
  );

  const newId = insResult && insResult.insertId != null ? insResult.insertId : null;
  logger.info("insertPage insert result", {
    insertId: newId,
    affectedRows: insResult && insResult.affectedRows
  });

  if (newId != null && newId !== 0) {
    await logDatabaseName(conn, "same conn, immediately before SELECT verify after INSERT");
    const [[verifyRow]] = await conn.query(
      "SELECT `id`, `status`, `position`, `post_name`, `total_posts`, `qualification`, `state`, `department` FROM `pages` WHERE `id` = ? LIMIT 1",
      [newId]
    );
    if (IS_NON_PROD) {
      console.warn("STATUS FLOW [db insert verify]:", {
        id: newId,
        status: verifyRow ? verifyRow.status : null
      });
    }
    logger.warn("STATUS FLOW [db insert verify]", {
      id: newId,
      status: verifyRow ? verifyRow.status : null
    });
    if (IS_NON_PROD) {
      console.warn("POSITION FLOW [db insert verify]:", {
        id: newId,
        position: verifyRow ? verifyRow.position : null
      });
    }
    logger.warn("POSITION FLOW [db insert verify]", {
      id: newId,
      position: verifyRow ? verifyRow.position : null
    });
    if (IS_NON_PROD) {
      console.log("DB VERIFY after INSERT (post_name, total_posts):", {
        id: newId,
        post_name: verifyRow ? verifyRow.post_name : null,
        total_posts: verifyRow ? verifyRow.total_posts : null
      });
    }
    const expected = { qualification: qSql, state: sSql, department: dSql };
    const got = {
      qualification: verifyRow ? verifyRow.qualification : null,
      state: verifyRow ? verifyRow.state : null,
      department: verifyRow ? verifyRow.department : null
    };
    const mismatch =
      String(expected.qualification ?? "") !== String(got.qualification ?? "") ||
      String(expected.state ?? "") !== String(got.state ?? "") ||
      String(expected.department ?? "") !== String(got.department ?? "");

    logger.info("structured fields pipeline [6 stored row after INSERT]", {
      id: newId,
      stage6_db: got,
      matchesBoundParams: !mismatch,
      expectedBound: expected
    });

    if (mismatch) {
      logger.error("structured fields mismatch: bound params vs row read after INSERT (check triggers / generated columns)", {
        id: newId,
        expectedBound: expected,
        stage6_db: got
      });
    }
  } else {
    logger.error("insertPage missing insertId — cannot verify row; check trigger/DB engine", {
      insResult
    });
  }

  return newId;
}

async function updatePageBySlug(
  {
    title,
    slug,
    finalHTML,
    text,
    normalizedStatus,
    category,
    qualification,
    state,
    department,
    postName,
    totalPosts,
    advertisementNo,
    lastDate,
    position,
    breaking,
    breakingOrder,
    eventTime,
    badges
  },
  conn
) {
  const badgesSql = badgesToDbValue(badges);
  const qVal = normalizeStructuredColumn(qualification);
  const sVal = normalizeStateColumn(state);
  const dVal = normalizeDepartmentColumn(department);
  const qSql = bindStructuredForMysql(qVal);
  const sSql = bindStructuredForMysql(sVal);
  const dSql = bindStructuredForMysql(dVal);

  logger.info("updatePageBySlug structured from controller (typeof)", {
    slug,
    received: {
      qualification: { value: qualification, typeof: typeof qualification },
      state: { value: state, typeof: typeof state },
      department: { value: department, typeof: typeof department }
    },
    normalized: {
      qualification: { value: qVal, typeof: typeof qVal },
      state: { value: sVal, typeof: typeof sVal },
      department: { value: dVal, typeof: typeof dVal }
    },
    boundForMysql: {
      qualification: { value: qSql, typeof: typeof qSql },
      state: { value: sSql, typeof: typeof sSql },
      department: { value: dSql, typeof: typeof dSql }
    }
  });

  /**
   * SET clause order MUST match updateParams order exactly.
   */
  if (IS_NON_PROD) {
    console.log("REPO INPUT:", { postName, totalPosts, advertisementNo });
  }

  const postNameSql = toOptionalDbVarchar(postName, 512);
  const totalPostsSql = toOptionalDbVarchar(totalPosts, 64);
  const advertisementNoSql = toOptionalDbVarchar(advertisementNo, 128);

  const updateParams = [
    title,
    normalizedStatus,
    badgesSql,
    category,
    qSql,
    sSql,
    dSql,
    postNameSql,
    totalPostsSql,
    advertisementNoSql,
    lastDate ?? null,
    finalHTML,
    text,
    position ?? null,
    breaking ? 1 : 0,
    breakingOrder ?? 0,
    eventTime ?? null,
    slug
  ].map((v) => (v === undefined ? null : v));

  if (IS_NON_PROD) {
    console.log("SQL PARAMS:", updateParams.map((v, i) => (i === 9 || i === 10 ? summarizeBindValue(v) : v)));
    console.log("SQL PARAMS post_name/total_posts/advertisement_no [7],[8],[9]:", updateParams[7], updateParams[8], updateParams[9]);
  }

  logger.info("structured fields pipeline [4 repo args → 5 SQL params] UPDATE", {
    slug,
    stage4_receivedFromController: { qualification, state, department },
    stage5_boundToQuery: { qualification: qSql, state: sSql, department: dSql },
    paramCount: updateParams.length
  });

  await logStructuredFieldsDbContext(conn, "before UPDATE pages");
  await logDatabaseName(conn, "same conn, immediately before UPDATE pages");

  const updateSetOrder =
    "title, status, badges, category, qualification, state, department, post_name, total_posts, advertisement_no, last_date, content, raw_text, position, breaking, breaking_order, event_time, WHERE slug";
  logger.info("updatePageBySlug full bind array pre-EXECUTE (order matches SET)", {
    updateSetOrder,
    updateParamsFull: updateParams.map((v, i) =>
      i === 8 || i === 9 ? summarizeBindValue(v) : v
    ),
    valuesOrdered: [
      ["title", title],
      ["status", normalizedStatus],
      ["badges", badgesSql],
      ["category", category],
      ["qualification", qSql],
      ["state", sSql],
      ["department", dSql],
      ["post_name", postNameSql],
      ["total_posts", totalPostsSql],
      ["advertisement_no", advertisementNoSql],
      ["last_date", lastDate ?? null],
      ["content", summarizeBindValue(finalHTML)],
      ["raw_text", summarizeBindValue(text)],
      ["position", position ?? null],
      ["breaking", breaking ? 1 : 0],
      ["breaking_order", breakingOrder ?? 0],
      ["event_time", eventTime ?? null],
      ["WHERE slug", slug]
    ],
    placeholderCount: updateParams.length
  });

  if (IS_NON_PROD) {
    console.log("Saving last_date (update):", lastDate ?? null);
  }
  logger.info("updatePageBySlug saving last_date", { slug, last_date: lastDate ?? null });

  const [[existingRow]] = await conn.query(
    `SELECT title, status, category, qualification, state, department, post_name, total_posts, advertisement_no, last_date, content, raw_text
     FROM \`pages\` WHERE slug = ? AND deleted = 0 LIMIT 1`,
    [slug]
  );
  const contentChanged = pageContentFieldsChanged(existingRow, {
    title,
    normalizedStatus,
    category,
    qualification,
    state,
    department,
    postName,
    totalPosts,
    advertisementNo,
    lastDate,
    finalHTML,
    text
  });
  const contentUpdatedAtSql = contentChanged ? ", content_updated_at = NOW()" : "";

  logger.info("updatePageBySlug content freshness", {
    slug,
    contentChanged,
    bumpsContentUpdatedAt: contentChanged
  });

  const [result] = await conn.query(
    `UPDATE \`pages\`
     SET title = ?, status = ?, \`badges\` = ?, category = ?, \`qualification\` = ?, \`state\` = ?, \`department\` = ?, post_name = ?, total_posts = ?, advertisement_no = ?, last_date = ?, content = ?, raw_text = ?, position = ?, 
         breaking = ?, breaking_order = ?, event_time = ?, updated_at = NOW()${contentUpdatedAtSql}
     WHERE slug = ? AND deleted = 0`,
    updateParams
  );

  if (result && result.affectedRows) {
    await logDatabaseName(conn, "same conn, immediately before SELECT verify after UPDATE");
    const [[verifyRow]] = await conn.query(
      "SELECT `id`, `slug`, `status`, `position`, `post_name`, `total_posts`, `qualification`, `state`, `department` FROM `pages` WHERE `slug` = ? AND deleted = 0 LIMIT 1",
      [slug]
    );
    if (IS_NON_PROD) {
      console.warn("STATUS FLOW [db update verify]:", {
        slug,
        status: verifyRow ? verifyRow.status : null
      });
    }
    logger.warn("STATUS FLOW [db update verify]", {
      slug,
      status: verifyRow ? verifyRow.status : null
    });
    if (IS_NON_PROD) {
      console.warn("POSITION FLOW [db update verify]:", {
        slug,
        position: verifyRow ? verifyRow.position : null
      });
    }
    logger.warn("POSITION FLOW [db update verify]", {
      slug,
      position: verifyRow ? verifyRow.position : null
    });
    if (IS_NON_PROD) {
      console.log("DB VERIFY after UPDATE (post_name, total_posts):", {
        slug,
        post_name: verifyRow ? verifyRow.post_name : null,
        total_posts: verifyRow ? verifyRow.total_posts : null
      });
    }
    const expected = { qualification: qSql, state: sSql, department: dSql };
    const got = {
      qualification: verifyRow ? verifyRow.qualification : null,
      state: verifyRow ? verifyRow.state : null,
      department: verifyRow ? verifyRow.department : null
    };
    const mismatch =
      String(expected.qualification ?? "") !== String(got.qualification ?? "") ||
      String(expected.state ?? "") !== String(got.state ?? "") ||
      String(expected.department ?? "") !== String(got.department ?? "");

    logger.info("structured fields pipeline [6 stored row after UPDATE]", {
      slug,
      id: verifyRow?.id,
      stage6_db: got,
      matchesBoundParams: !mismatch,
      expectedBound: expected
    });

    if (mismatch) {
      logger.error("structured fields mismatch: bound params vs row read after UPDATE (check triggers / generated columns)", {
        slug,
        expectedBound: expected,
        stage6_db: got
      });
    }
  }

  return result;
}

async function selectIdBySlug(slug, conn) {
  const [[idRow]] = await conn.query("SELECT id FROM pages WHERE slug=? AND deleted=0 LIMIT 1", [slug]);
  return idRow && idRow.id;
}

module.exports = {
  SECTION_STATUS_GROUPS,
  countPublicList,
  selectPublicListPage,
  pagesHaveFeaturedColumns,
  selectFeaturedPublicList,
  selectNonFeaturedPublicListPage,
  selectFeaturedPagesAdmin,
  lockPublishedPageBySlug,
  selectMaxFeaturedOrder,
  selectFeaturedSlugsAdmin,
  updateFeaturedBySlug,
  updateFeaturedOrderBySlug,
  countPublicListByDepartment,
  selectPublicListByDepartment,
  countPublicListByTopicSlug,
  selectPublicListByTopicSlug,
  findRowBySlug,
  findPublicRowBySlug,
  selectTopViews,
  selectDepartmentCounts,
  selectQualificationCounts,
  selectStateCounts,
  incrementViewsBySlug,
  searchByFullText,
  searchByLike,
  suggestByTitlePrefix,
  selectSmallBoxes,
  selectSmallBoxSlotMap,
  displaceSmallBoxSlot,
  setSmallBoxSlotForPage,
  clearSmallBoxSlotForPage,
  selectBreakingNews,
  selectUpcomingCountdownPages,
  selectHomepageBreakingAdmin,
  selectPagesWithBadges,
  updateBreakingFieldsBySlug,
  updateBadgesBySlug,
  lockSmallBoxSlotOccupants,
  selectByCategory,
  selectAllSlugsPublic,
  findRelatedAnchorBySlug,
  selectRelatedCandidates,
  selectRelatedCandidatePool,
  selectRelated,
  selectDistinctStatuses,
  countJobsFiltered,
  selectJobsFiltered,
  findJobById,
  countAdminPages,
  selectAdminPageList,
  selectExpirySummary,
  findSimilarPages,
  selectDistinctCategories,
  selectDistinctStatusesAll,
  selectTrashPages,
  countTrashPages,
  countTrashPagesFiltered,
  selectTrashPagesPaginatedFiltered,
  selectTrashPagesPaginated,
  softDeleteStandaloneById,
  restoreStandalonePageById,
  hardDeleteStandaloneById,
  replaceStandalonePageContentIfUnchanged,
  takeRecruitmentPageOffline,
  restoreRecruitmentPage,
  countTrashPagesAdmin,
  selectTrashPagesAdmin,
  selectPageStates,
  selectDashboardAggregate,
  findAdminPageBySlug,
  findActiveIdBySlug,
  lockActiveIdBySlug,
  getUniqueSlug,
  insertPage,
  updatePageBySlug,
  selectIdBySlug,
  findLifecycleCandidates
};
