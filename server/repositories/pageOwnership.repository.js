"use strict";

/**
 * Read-only evidence of who owns a page, plus the human "Confirm as Standalone" decisions.
 *
 * pages.recruitment_id is the live ownership link. An unbound page can still carry recruitment
 * history (published versions, published drafts, update workspaces, association audit rows); that
 * history is what separates a "Former recruitment" page from a legacy page that never belonged to
 * one. Nothing here guesses from titles or slugs.
 */

const db = require("../config/db");

const CLASSIFICATION_TABLE = "page_management_classifications";
const SCHEMA_TTL_MS = 30000;
/** Audit actions that bind / unbind a page: Recruitment Details, Manual Publish and the backfill (apply + rollback). */
const ASSOCIATION_AUDIT_ACTIONS_SQL = "(action LIKE 'page.recruitment.%' OR action LIKE 'backfill.%')";
const schemaCache = new Map();

function cached(key, load) {
  const hit = schemaCache.get(key);
  if (hit && Date.now() - hit.at < SCHEMA_TTL_MS) return hit.value;
  const value = load().catch((err) => {
    schemaCache.delete(key);
    throw err;
  });
  schemaCache.set(key, { at: Date.now(), value });
  return value;
}

/** Table existence (short TTL so a migration applied while the server runs is picked up). */
function tableExists(table, executor = db) {
  return cached(`t:${table}`, async () => {
    const [rows] = await executor.query(
      "SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1",
      [table]
    );
    return Array.isArray(rows) && rows.length > 0;
  });
}

function columnsOf(table, executor = db) {
  return cached(`c:${table}`, async () => {
    const [rows] = await executor.query(
      "SELECT column_name AS columnName FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?",
      [table]
    );
    return new Set((rows || []).map((r) => r.columnName || r.COLUMN_NAME));
  });
}

function resetSchemaCache() {
  schemaCache.clear();
}

function ids(list) {
  return [...new Set((list || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
}

async function findRecruitmentsByIds(recruitmentIds, executor = db) {
  const list = ids(recruitmentIds);
  const out = new Map();
  if (!list.length) return out;
  const [rows] = await executor.query("SELECT id, title FROM recruitments WHERE id IN (?)", [list]);
  for (const r of rows || []) out.set(Number(r.id), { id: Number(r.id), title: r.title || null });
  return out;
}

function pushEvidence(map, pageId, item) {
  const pid = Number(pageId);
  const rid = Number(item.recruitmentId);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(rid) || rid <= 0) return;
  if (!map.has(pid)) map.set(pid, []);
  map.get(pid).push({ source: item.source, recruitmentId: rid, count: Number(item.count) || 1 });
}

function parseJson(text) {
  if (text == null || text === "") return null;
  if (typeof text === "object") return text;
  try {
    return JSON.parse(String(text));
  } catch {
    return null;
  }
}

/**
 * Recruitment history recorded for each page id. `unavailable` lists the evidence sources that exist
 * but could not be read — callers treat those pages as unresolved, never as clean.
 *
 * `forWrite` (inside the caller's transaction, after the page row is locked FOR UPDATE): every source
 * is a locking read (LOCK IN SHARE MODE), so history committed by another transaction is seen and a
 * history row inserted concurrently for these pages waits until the caller commits; a source table
 * that is missing counts as unavailable instead of "no history".
 */
async function findRecruitmentHistoryEvidence(pageIds, executor = db, { forWrite = false } = {}) {
  const list = ids(pageIds);
  const byPage = new Map();
  const unavailable = [];
  if (!list.length) return { byPage, unavailable };
  const lock = forWrite ? " LOCK IN SHARE MODE" : "";

  const sources = [
    {
      name: "page_versions",
      ready: () => tableExists("page_versions", executor),
      run: async () => {
        const [rows] = await executor.query(
          `SELECT page_id, recruitment_id, COUNT(*) AS n FROM page_versions WHERE page_id IN (?) AND recruitment_id IS NOT NULL GROUP BY page_id, recruitment_id${lock}`,
          [list]
        );
        for (const r of rows || []) pushEvidence(byPage, r.page_id, { source: "page_version", recruitmentId: r.recruitment_id, count: r.n });
      }
    },
    {
      name: "generator_drafts",
      ready: async () => {
        if (!(await tableExists("generator_drafts", executor))) return false;
        const cols = await columnsOf("generator_drafts", executor);
        return cols.has("recruitment_id") && cols.has("published_page_id");
      },
      run: async () => {
        const [rows] = await executor.query(
          `SELECT published_page_id AS page_id, recruitment_id, COUNT(*) AS n FROM generator_drafts WHERE published_page_id IN (?) AND recruitment_id IS NOT NULL GROUP BY published_page_id, recruitment_id${lock}`,
          [list]
        );
        for (const r of rows || []) pushEvidence(byPage, r.page_id, { source: "published_draft", recruitmentId: r.recruitment_id, count: r.n });
      }
    },
    {
      name: "recruitment_update_workspaces",
      ready: () => tableExists("recruitment_update_workspaces", executor),
      run: async () => {
        // One read per page column, so each can use its own index (2026-11-05 lookup indexes).
        const byId = new Map();
        for (const column of ["base_page_id", "published_page_id"]) {
          const [found] = await executor.query(
            `SELECT id, base_page_id, published_page_id, recruitment_id FROM recruitment_update_workspaces WHERE ${column} IN (?)${lock}`,
            [list]
          );
          for (const r of found || []) byId.set(Number(r.id), r);
        }
        for (const r of byId.values()) {
          const pages = new Set([Number(r.base_page_id), Number(r.published_page_id)].filter((n) => list.includes(n)));
          for (const pid of pages) pushEvidence(byPage, pid, { source: "update_workspace", recruitmentId: r.recruitment_id });
        }
      }
    },
    {
      name: "automation_audit_log",
      ready: () => tableExists("automation_audit_log", executor),
      run: async () => {
        // A locking read covers every matching row (no LIMIT), so no audit row is left unlocked.
        const [rows] = await executor.query(
          `SELECT entity_id, detail_json FROM automation_audit_log WHERE entity_type = 'page' AND entity_id IN (?) AND ${ASSOCIATION_AUDIT_ACTIONS_SQL} AND status = 'success' ORDER BY id DESC${forWrite ? lock : " LIMIT 2000"}`,
          [list]
        );
        for (const r of rows || []) {
          const detail = parseJson(r.detail_json) || {};
          for (const side of [detail.previous, detail.next]) {
            if (side && side.recruitmentId != null) pushEvidence(byPage, r.entity_id, { source: "association_audit", recruitmentId: side.recruitmentId });
          }
        }
      }
    }
  ];

  for (const source of sources) {
    try {
      if (!(await source.ready())) {
        if (forWrite) unavailable.push(source.name);
        continue;
      }
      await source.run();
    } catch {
      unavailable.push(source.name);
    }
  }
  return { byPage, unavailable };
}

/** SQL fragment (for list filters) that is true when page `alias` has recorded recruitment history. */
async function recruitmentHistoryExistsSql(alias = "pages", executor = db) {
  const parts = [];
  if (await tableExists("page_versions", executor).catch(() => false))
    parts.push(`EXISTS (SELECT 1 FROM page_versions pv WHERE pv.page_id = ${alias}.id AND pv.recruitment_id IS NOT NULL)`);
  const draftCols = (await tableExists("generator_drafts", executor).catch(() => false))
    ? await columnsOf("generator_drafts", executor).catch(() => new Set())
    : new Set();
  if (draftCols.has("recruitment_id") && draftCols.has("published_page_id"))
    parts.push(`EXISTS (SELECT 1 FROM generator_drafts gd WHERE gd.published_page_id = ${alias}.id AND gd.recruitment_id IS NOT NULL)`);
  if (await tableExists("recruitment_update_workspaces", executor).catch(() => false))
    parts.push(`EXISTS (SELECT 1 FROM recruitment_update_workspaces uw WHERE uw.base_page_id = ${alias}.id OR uw.published_page_id = ${alias}.id)`);
  if (await tableExists("automation_audit_log", executor).catch(() => false))
    parts.push(
      `EXISTS (SELECT 1 FROM automation_audit_log al WHERE al.entity_type = 'page' AND al.entity_id = ${alias}.id AND (al.action LIKE 'page.recruitment.%' OR al.action LIKE 'backfill.%') AND al.status = 'success')`
    );
  return parts.length ? `(${parts.join(" OR ")})` : "(1 = 0)";
}

async function classificationStoreReady(executor = db) {
  try {
    return await tableExists(CLASSIFICATION_TABLE, executor);
  } catch {
    return false;
  }
}

/**
 * { ready, byPage: Map(pageId → decision) }; a read failure throws (callers fail closed). `forWrite`
 * makes it a locking read, so the decision cannot change until the caller's transaction ends.
 */
async function findStandaloneDecisions(pageIds, executor = db, { forWrite = false } = {}) {
  const list = ids(pageIds);
  const byPage = new Map();
  const ready = await classificationStoreReady(executor);
  if (!ready || !list.length) return { ready, byPage };
  const [rows] = await executor.query(
    `SELECT page_id, classification, slug_at_decision, reason, evidence_json, decided_by, decided_at FROM ${CLASSIFICATION_TABLE} WHERE page_id IN (?)${forWrite ? " LOCK IN SHARE MODE" : ""}`,
    [list]
  );
  for (const r of rows || []) {
    const evidence = parseJson(r.evidence_json);
    byPage.set(Number(r.page_id), {
      classification: r.classification,
      slugAtDecision: r.slug_at_decision,
      reason: r.reason,
      decidedBy: r.decided_by,
      decidedAt: r.decided_at || null,
      // Recruitment history counted when the decision was taken; more history later supersedes it.
      historyWatermark: evidence && evidence.historySources && typeof evidence.historySources === "object" ? evidence.historySources : {}
    });
  }
  return { ready, byPage };
}

/**
 * SQL fragment (list filters only) for a Standalone decision that no later bind / unbind superseded.
 * The authoritative check compares the decision's history watermark (pageOwnership.service); this
 * approximation errs towards "needs review" (an association row in the same second counts as later).
 */
async function standaloneDecisionSql(alias = "pages", executor = db) {
  if (!(await classificationStoreReady(executor))) return null;
  const superseded = (await tableExists("automation_audit_log", executor).catch(() => false))
    ? ` AND NOT EXISTS (SELECT 1 FROM automation_audit_log sal WHERE sal.entity_type = 'page' AND sal.entity_id = ${alias}.id AND (sal.action LIKE 'page.recruitment.%' OR sal.action LIKE 'backfill.%') AND sal.status = 'success' AND sal.created_at >= pmc.decided_at)`
    : "";
  return `EXISTS (SELECT 1 FROM ${CLASSIFICATION_TABLE} pmc WHERE pmc.page_id = ${alias}.id AND pmc.classification = 'standalone'${superseded})`;
}

/** Inside the caller's transaction; a duplicate decision is a 409 for the caller. */
async function insertStandaloneDecision(conn, { pageId, slug, reason, evidence, actor }) {
  const [result] = await conn.query(
    `INSERT INTO ${CLASSIFICATION_TABLE} (page_id, classification, slug_at_decision, reason, evidence_json, decided_by)
     VALUES (?, 'standalone', ?, ?, ?, ?)`,
    [pageId, String(slug).slice(0, 255), String(reason).slice(0, 500), evidence ? JSON.stringify(evidence) : null, String(actor).slice(0, 128)]
  );
  return Boolean(result && result.affectedRows > 0);
}

/**
 * A new decision for a page whose previous decision was superseded by a later bind / unbind. The
 * previous decision stays in its audit row (page.management.confirm_standalone) and is copied into
 * the audit row of this one by the caller.
 */
async function replaceStandaloneDecision(conn, { pageId, slug, reason, evidence, actor }) {
  const [result] = await conn.query(
    `UPDATE ${CLASSIFICATION_TABLE}
     SET classification = 'standalone', slug_at_decision = ?, reason = ?, evidence_json = ?, decided_by = ?, decided_at = NOW()
     WHERE page_id = ?`,
    [String(slug).slice(0, 255), String(reason).slice(0, 500), evidence ? JSON.stringify(evidence) : null, String(actor).slice(0, 128), pageId]
  );
  return Boolean(result && result.affectedRows > 0);
}

/** Page row locked for an ownership-sensitive change (live or in Trash). */
async function lockPageById(conn, pageId) {
  const [rows] = await conn.query("SELECT * FROM pages WHERE id = ? LIMIT 1 FOR UPDATE", [pageId]);
  return Array.isArray(rows) ? rows[0] || null : null;
}

module.exports = {
  CLASSIFICATION_TABLE,
  tableExists,
  resetSchemaCache,
  findRecruitmentsByIds,
  findRecruitmentHistoryEvidence,
  recruitmentHistoryExistsSql,
  classificationStoreReady,
  findStandaloneDecisions,
  standaloneDecisionSql,
  insertStandaloneDecision,
  replaceStandaloneDecision,
  lockPageById
};
