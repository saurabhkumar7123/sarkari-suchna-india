"use strict";

const db = require("../config/db");
const { normalizeBinding, eventBelongsCondition, assertEventBelongs } = require("./recruitmentBindingGuard");
const workspaceRepository = require("./recruitmentUpdateWorkspace.repository");

/**
 * The draft of an open update workspace keeps exactly the workspace's recruitment + event and is
 * never deleted (enforced in the same statement). No clause before the workspace table exists.
 */
async function openWorkspaceGuard({ binding = null } = {}) {
  if (!(await workspaceRepository.tableExists())) return { sql: "", params: [] };
  if (!binding)
    return {
      sql: " AND NOT EXISTS (SELECT 1 FROM recruitment_update_workspaces w WHERE w.draft_id = generator_drafts.id AND w.open_recruitment_id IS NOT NULL)",
      params: []
    };
  return {
    sql: " AND NOT EXISTS (SELECT 1 FROM recruitment_update_workspaces w WHERE w.draft_id = generator_drafts.id AND w.open_recruitment_id IS NOT NULL AND NOT (w.recruitment_id <=> ? AND w.recruitment_event_id <=> ?))",
    params: [binding.recruitmentId, binding.recruitmentEventId]
  };
}

async function assertNotInOpenWorkspace(executor, draftId) {
  if (!(await workspaceRepository.tableExists())) return;
  const [rows] = await executor.query(
    "SELECT id, recruitment_id, recruitment_event_id FROM recruitment_update_workspaces WHERE draft_id = ? AND open_recruitment_id IS NOT NULL LIMIT 1",
    [draftId]
  );
  const ws = Array.isArray(rows) ? rows[0] : null;
  if (ws)
    throw Object.assign(
      new Error(
        `Draft #${draftId} belongs to pending update #${ws.id} (recruitment #${ws.recruitment_id}, stage event #${ws.recruitment_event_id}). Its binding changes only through that update (publish or discard it in Recruitment Detail). Nothing was changed.`
      ),
      { statusCode: 409, code: "draft_in_pending_update", workspaceId: Number(ws.id) }
    );
}

const LIST_COLUMNS_BASE =
  "id, title, slug_hint, payload, status, published_slug, published_page_id, created_at, updated_at, published_at";

async function tableExists() {
  try {
    const [rows] = await db.query(
      `SELECT 1 AS ok FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name = 'generator_drafts' LIMIT 1`
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

async function linkageColumnsExist() {
  try {
    const [rows] = await db.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'generator_drafts'
         AND column_name IN ('recruitment_id', 'recruitment_event_id')`
    );
    const names = new Set(rows.map((row) => row.COLUMN_NAME || row.column_name));
    return names.has("recruitment_id") && names.has("recruitment_event_id");
  } catch {
    return false;
  }
}

/**
 * `excludeDiscardedUpdates`: the draft-limit count — open drafts of a discarded recruitment update
 * are archived history (never publishable again) and do not use a slot.
 */
async function countByStatus(status = "draft", { excludeDiscardedUpdates = false } = {}) {
  const [[row]] = await db.query(
    `SELECT COUNT(*) AS n FROM generator_drafts WHERE status = ?`,
    [status]
  );
  const n = row && row.n != null ? Number(row.n) : 0;
  if (!excludeDiscardedUpdates || status !== "draft") return n;
  return Math.max(0, n - (await countDiscardedUpdateDrafts()));
}

/**
 * Open drafts whose latest recruitment update was discarded: kept as history, not counted in the
 * quota. A recruitment's draft holds one update per stage, so only its latest update decides.
 */
async function countDiscardedUpdateDrafts(executor = db) {
  if (!(await workspaceRepository.tableExists())) return 0;
  const [[row]] = await executor.query(
    `SELECT COUNT(*) AS n FROM generator_drafts d
     JOIN recruitment_update_workspaces w ON w.id = (SELECT MAX(w2.id) FROM recruitment_update_workspaces w2 WHERE w2.draft_id = d.id)
     WHERE d.status = 'draft' AND w.status = 'discarded'`
  );
  return row && row.n != null ? Number(row.n) : 0;
}

/**
 * The recruitment's draft (one recruitment = one draft). Recruitments with several drafts from
 * before this rule keep them all and continue in the oldest one that was ever published, otherwise
 * in the oldest. Null when none.
 */
async function findRecruitmentDraftId(recruitmentId, { executor = db, excludeDraftId = null, forUpdate = false } = {}) {
  const [rows] = await executor.query(
    `SELECT id FROM generator_drafts WHERE recruitment_id = ? AND id <> ? ORDER BY (published_at IS NOT NULL) DESC, id ASC LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
    [recruitmentId, excludeDraftId || 0]
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  return row && row.id != null ? Number(row.id) : null;
}

function recruitmentDraftExistsError(recruitmentId, existingDraftId) {
  return Object.assign(
    new Error(
      `Recruitment #${recruitmentId} already has draft #${existingDraftId}. One recruitment keeps one draft: every stage (Admit Card, Answer Key, Result …) is added to draft #${existingDraftId} from Recruitment Detail → Add Stage. Nothing was changed.`
    ),
    {
      statusCode: 409,
      code: "recruitment_draft_exists",
      recruitmentDraftId: existingDraftId,
      generatorHref: `/generator?draftId=${existingDraftId}`
    }
  );
}

/**
 * Before a row gets `recruitment_id` = rid (insert or rebind): refuse when the recruitment already
 * has another draft. Inside a transaction the recruitment row lock and the locking read serialize
 * concurrent creators, so two drafts can never both pass for the same recruitment.
 */
async function assertRecruitmentDraftSlot(executor, recruitmentId, draftId = null) {
  if (recruitmentId == null) return;
  if (draftId) {
    const [rows] = await executor.query("SELECT recruitment_id FROM generator_drafts WHERE id = ? LIMIT 1", [draftId]);
    const current = Array.isArray(rows) && rows[0] && rows[0].recruitment_id != null ? Number(rows[0].recruitment_id) : null;
    if (current === Number(recruitmentId)) return;
  }
  await executor.query("SELECT id FROM recruitments WHERE id = ? LIMIT 1 FOR UPDATE", [recruitmentId]);
  const existing = await findRecruitmentDraftId(recruitmentId, { executor, excludeDraftId: draftId, forUpdate: true });
  if (existing) throw recruitmentDraftExistsError(recruitmentId, existing);
}

/**
 * Next stage of a recruitment on its own draft (caller's transaction, rows locked): the draft is an
 * open draft again with the new stage's content and event. The earlier stages stay as history in
 * their update workspaces, page versions and `payload.stageHistory`; `published_*` keep the last
 * publication. Never changes the recruitment.
 */
async function reopenDraftForStage(conn, id, { title, slugHint, payload, recruitmentId, recruitmentEventId }) {
  let result;
  try {
    [result] = await conn.query(
      `UPDATE generator_drafts
       SET status = 'draft', title = ?, slug_hint = ?, payload = ?, recruitment_event_id = ?, updated_at = NOW()
       WHERE id = ? AND recruitment_id = ?`,
      [title || "", slugHint || null, JSON.stringify(payload || {}), recruitmentEventId ?? null, id, recruitmentId]
    );
  } catch (err) {
    // SIGNAL of the optional 2026-11-04 trigger that freezes every published draft row.
    if (err && (err.errno === 1644 || err.sqlState === "45000"))
      throw Object.assign(
        new Error(
          `Draft #${id} is published and the database trigger trg_generator_drafts_published_no_update refuses reopening it for the next stage. Apply db/migrations/2026-11-07-recruitment-single-draft-triggers.optional.sql (operator approval). A second draft is never created. Nothing was created.`
        ),
        { statusCode: 503, code: "published_draft_trigger_blocks_reuse" }
      );
    throw err;
  }
  return Boolean(result && result.affectedRows > 0);
}

/**
 * Inside the transaction that just inserted a draft: lock every open draft row (a concurrent
 * insert's uncommitted row blocks the locking read, so two creators cannot both pass) and refuse
 * when the quota is now exceeded. The caller rolls back on the thrown error.
 */
async function assertDraftQuotaInTransaction(conn, max) {
  let rows;
  try {
    [rows] = await conn.query(`SELECT id FROM generator_drafts WHERE status = 'draft' FOR UPDATE`);
  } catch (err) {
    if (err && (err.code === "ER_LOCK_DEADLOCK" || err.errno === 1213 || err.code === "ER_LOCK_WAIT_TIMEOUT" || err.errno === 1205))
      throw Object.assign(new Error("Another draft was being created at the same time. Try again. Nothing was created."), { statusCode: 409, code: "draft_quota_busy" });
    throw err;
  }
  const counted = (Array.isArray(rows) ? rows.length : 0) - (await countDiscardedUpdateDrafts(conn));
  if (counted > max)
    throw Object.assign(new Error(`Draft limit reached (${max}). Publish or delete an old draft first. Nothing was created.`), {
      statusCode: 409,
      code: "draft_limit_reached"
    });
  return counted;
}

/**
 * `quota`: maximum open drafts — re-checked under row locks in the inserting transaction (the
 * caller's `conn`, or a transaction opened here), so concurrent creators never pass the limit.
 */
async function insertDraft(input) {
  const { quota = null, conn = null } = input || {};
  if (quota == null) return insertDraftRow(input);
  if (conn) {
    const id = await insertDraftRow(input);
    await assertDraftQuotaInTransaction(conn, quota);
    return id;
  }
  const own = await db.getConnection();
  try {
    await own.beginTransaction();
    const id = await insertDraftRow({ ...input, conn: own });
    await assertDraftQuotaInTransaction(own, quota);
    await own.commit();
    return id;
  } catch (err) {
    await own.rollback();
    throw err;
  } finally {
    own.release();
  }
}

async function insertDraftRow({
  title,
  slugHint,
  payload,
  recruitmentId = null,
  recruitmentEventId = null,
  withRecruitmentLinkage = false,
  conn = null
}) {
  const payloadJson = JSON.stringify(payload || {});
  if (withRecruitmentLinkage && (await linkageColumnsExist())) {
    const binding = normalizeBinding(recruitmentId, recruitmentEventId);
    const eventOk = eventBelongsCondition(binding);
    const executor = conn || db;
    await assertRecruitmentDraftSlot(executor, binding.recruitmentId);
    const [result] = await executor.query(
      `INSERT INTO generator_drafts (title, slug_hint, payload, status, recruitment_id, recruitment_event_id)
       SELECT ?, ?, ?, 'draft', ?, ? FROM DUAL WHERE ${eventOk.sql}`,
      [title || "", slugHint || null, payloadJson, binding.recruitmentId, binding.recruitmentEventId, ...eventOk.params]
    );
    if (result && result.affectedRows === 0) {
      await assertEventBelongs(executor, binding);
      throw Object.assign(new Error("Draft could not be created"), { statusCode: 409 });
    }
    return result.insertId;
  }

  const [result] = await (conn || db).query(
    `INSERT INTO generator_drafts (title, slug_hint, payload, status)
     VALUES (?, ?, ?, 'draft')`,
    [title || "", slugHint || null, payloadJson]
  );
  return result.insertId;
}

async function updateDraft(
  id,
  {
    title,
    slugHint,
    payload,
    recruitmentId = null,
    recruitmentEventId = null,
    withRecruitmentLinkage = false,
    conn = null
  }
) {
  const q = conn || db;
  const payloadJson = JSON.stringify(payload || {});
  if (withRecruitmentLinkage && (await linkageColumnsExist())) {
    const binding = normalizeBinding(recruitmentId, recruitmentEventId);
    const eventOk = eventBelongsCondition(binding);
    const guard = await openWorkspaceGuard({ binding });
    await assertRecruitmentDraftSlot(q, binding.recruitmentId, id);
    const [result] = await q.query(
      `UPDATE generator_drafts
       SET title = ?, slug_hint = ?, payload = ?, recruitment_id = ?, recruitment_event_id = ?, updated_at = NOW()
       WHERE id = ? AND status = 'draft' AND ${eventOk.sql}${guard.sql}`,
      [
        title || "",
        slugHint || null,
        payloadJson,
        binding.recruitmentId,
        binding.recruitmentEventId,
        id,
        ...eventOk.params,
        ...guard.params
      ]
    );
    if (result.affectedRows > 0) return true;
    await assertEventBelongs(q, binding);
    if (guard.sql) await assertNotInOpenWorkspace(q, id);
    return false;
  }

  const [result] = await q.query(
    `UPDATE generator_drafts
     SET title = ?, slug_hint = ?, payload = ?, updated_at = NOW()
     WHERE id = ? AND status = 'draft'`,
    [title || "", slugHint || null, JSON.stringify(payload || {}), id]
  );
  return result.affectedRows > 0;
}

/**
 * Parse the stored payload. An unreadable or non-object payload stays `{}` for listing code,
 * but `payloadInvalid` is set so publish / validation paths can refuse the draft.
 */
function parseDraftRow(row) {
  if (!row) return null;
  if (row.payload && typeof row.payload === "string") {
    try {
      row.payload = JSON.parse(row.payload);
    } catch {
      row.payload = {};
      row.payloadInvalid = true;
    }
  }
  if (!row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)) {
    row.payload = {};
    row.payloadInvalid = true;
  }
  return row;
}

async function findIdsByPublishedPage({ pageId, slug } = {}) {
  if (!(await tableExists())) {
    const err = new Error("generator_drafts table is unavailable");
    err.statusCode = 503;
    err.code = "review_state_unavailable";
    throw err;
  }
  const id = parseInt(String(pageId), 10);
  const cleanSlug = String(slug || "")
    .trim()
    .replace(/^\/+/, "")
    .replace(/\.html$/i, "");
  if ((!Number.isInteger(id) || id <= 0) && !cleanSlug) return [];
  const clauses = [];
  const params = [];
  if (Number.isInteger(id) && id > 0) {
    clauses.push("published_page_id = ?");
    params.push(id);
  }
  if (cleanSlug) {
    clauses.push("published_slug = ?");
    params.push(cleanSlug);
  }
  const [rows] = await db.query(
    `SELECT id FROM generator_drafts WHERE ${clauses.join(" OR ")} ORDER BY id ASC`,
    params
  );
  return Array.isArray(rows) ? rows.map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0) : [];
}

async function findById(id) {
  const hasLinkage = await linkageColumnsExist();
  const linkageSelect = hasLinkage ? ", recruitment_id, recruitment_event_id" : "";
  const [rows] = await db.query(
    `SELECT id, title, slug_hint, payload, status, published_slug, published_page_id,
            created_at, updated_at, published_at${linkageSelect}
     FROM generator_drafts WHERE id = ? LIMIT 1`,
    [id]
  );
  return parseDraftRow(rows[0]);
}

/** Locked read inside the caller's transaction (InnoDB row lock until commit / rollback). */
async function findByIdForUpdate(conn, id) {
  const hasLinkage = await linkageColumnsExist();
  const linkageSelect = hasLinkage ? ", recruitment_id, recruitment_event_id" : "";
  const [rows] = await conn.query(
    `SELECT id, title, slug_hint, payload, status, published_slug, published_page_id,
            created_at, updated_at, published_at${linkageSelect}
     FROM generator_drafts WHERE id = ? LIMIT 1 FOR UPDATE`,
    [id]
  );
  return parseDraftRow(rows[0]);
}

/** Run `fn(conn, lockedRow)` in a transaction holding the draft row lock; rolls back on any error. */
async function withLockedDraft(id, fn) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn, await findByIdForUpdate(conn, id));
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Active unpublished list: exclude drafts whose latest recruitment update was discarded.
 * Those rows stay for single-draft reuse / history but are not active Generator drafts
 * (same rule as `excludeDiscardedUpdates` on the quota count).
 */
async function discardedUpdateExclusionSql() {
  if (!(await workspaceRepository.tableExists())) return { sql: "", params: [] };
  return {
    sql: ` AND NOT EXISTS (
      SELECT 1 FROM recruitment_update_workspaces w
      WHERE w.id = (SELECT MAX(w2.id) FROM recruitment_update_workspaces w2 WHERE w2.draft_id = generator_drafts.id)
        AND w.status = 'discarded'
    )`,
    params: []
  };
}

async function listDrafts(opts = {}) {
  const limit = Math.min(50, Math.max(1, parseInt(String(opts.limit || 30), 10) || 30));
  const params = [];
  let where = "WHERE 1=1";
  const status = opts.status ? String(opts.status).trim().toLowerCase() : "";
  if (status && ["draft", "published"].includes(status)) {
    where += " AND status = ?";
    params.push(status);
  }
  const excludeDiscarded = Boolean(opts.excludeDiscardedUpdates) && status === "draft";
  if (excludeDiscarded) {
    const discarded = await discardedUpdateExclusionSql();
    where += discarded.sql;
    params.push(...discarded.params);
  }
  const hasLinkage = await linkageColumnsExist();
  const listColumns = hasLinkage
    ? `${LIST_COLUMNS_BASE}, recruitment_id, recruitment_event_id`
    : LIST_COLUMNS_BASE;
  const workspaceSelect =
    (await workspaceRepository.tableExists())
      ? `,
     (SELECT w.status FROM recruitment_update_workspaces w
      WHERE w.draft_id = generator_drafts.id
      ORDER BY (w.open_recruitment_id IS NULL) ASC, w.id DESC LIMIT 1) AS latest_workspace_status,
     EXISTS (
       SELECT 1 FROM recruitment_update_workspaces w
       WHERE w.draft_id = generator_drafts.id AND w.open_recruitment_id IS NOT NULL
     ) AS in_open_workspace`
      : ", NULL AS latest_workspace_status, 0 AS in_open_workspace";
  const [rows] = await db.query(
    `SELECT ${listColumns}${workspaceSelect}
     FROM generator_drafts ${where}
     ORDER BY COALESCE(updated_at, created_at) DESC, id DESC
     LIMIT ?`,
    [...params, limit]
  );
  return (rows || []).map((row) => {
    if (!row) return row;
    const parsed = parseDraftRow(row);
    parsed.in_open_workspace = Boolean(Number(parsed.in_open_workspace));
    parsed.latest_workspace_status = parsed.latest_workspace_status
      ? String(parsed.latest_workspace_status)
      : null;
    return parsed;
  });
}

async function findUnpublishedDraftByUpdateId(updateId) {
  const id = parseInt(String(updateId), 10);
  if (!Number.isInteger(id) || id <= 0) return null;
  const needle = String(id);
  try {
    const [rows] = await db.query(
      `SELECT id FROM generator_drafts
       WHERE status = 'draft'
         AND (
           JSON_UNQUOTE(JSON_EXTRACT(CAST(payload AS JSON), '$.updateId')) = ?
           OR JSON_UNQUOTE(JSON_EXTRACT(CAST(payload AS JSON), '$.update_id')) = ?
         )
       ORDER BY id DESC
       LIMIT 1`,
      [needle, needle]
    );
    const row = rows && rows[0];
    if (!row || row.id == null) return null;
    return findById(row.id);
  } catch {
    return null;
  }
}

/**
 * @param {{ recruitment_id: number, limit?: number }} opts
 */
async function listDraftsByRecruitmentId(opts = {}) {
  const recruitmentId = parseInt(String(opts.recruitment_id), 10);
  if (!Number.isInteger(recruitmentId) || recruitmentId <= 0) {
    return [];
  }
  if (!(await linkageColumnsExist())) {
    return [];
  }

  const limit = Math.min(50, Math.max(1, parseInt(String(opts.limit || 30), 10) || 30));
  const [rows] = await db.query(
    `SELECT ${LIST_COLUMNS_BASE}, recruitment_id, recruitment_event_id
     FROM generator_drafts
     WHERE recruitment_id = ?
     ORDER BY COALESCE(updated_at, created_at) DESC, id DESC
     LIMIT ?`,
    [recruitmentId, limit]
  );
  return rows;
}

/**
 * Active unpublished draft for a recruitment + event occurrence.
 * Application-level uniqueness helper (no destructive unique constraint).
 */
async function findUnpublishedDraftForEventOccurrence({
  recruitmentId,
  recruitmentEventId
} = {}) {
  const rid = parseInt(String(recruitmentId), 10);
  const eid = parseInt(String(recruitmentEventId), 10);
  if (!Number.isInteger(rid) || rid <= 0 || !Number.isInteger(eid) || eid <= 0) {
    return null;
  }
  if (!(await linkageColumnsExist())) return null;
  const [rows] = await db.query(
    `SELECT id FROM generator_drafts
     WHERE status = 'draft'
       AND recruitment_id = ?
       AND recruitment_event_id = ?
     ORDER BY id DESC
     LIMIT 1`,
    [rid, eid]
  );
  const row = rows && rows[0];
  if (!row || row.id == null) return null;
  return findById(row.id);
}

/** `payload` (optional) replaces the stored payload in the same statement (caller holds the row lock). */
async function markPublished(id, { publishedSlug, publishedPageId, payload }, conn = null) {
  const withPayload = payload && typeof payload === "object";
  const [result] = await (conn || db).query(
    `UPDATE generator_drafts
     SET status = 'published',
         published_slug = ?,
         published_page_id = ?,${withPayload ? "\n         payload = ?," : ""}
         published_at = NOW(),
         updated_at = NOW()
     WHERE id = ? AND status = 'draft'`,
    [
      publishedSlug || null,
      publishedPageId != null ? publishedPageId : null,
      ...(withPayload ? [JSON.stringify(payload)] : []),
      id
    ]
  );
  return result.affectedRows > 0;
}

/**
 * Hard-delete an unpublished draft that was never published.
 * Refuses: published / reopened stage-history rows (`published_at`), drafts in an open update,
 * and drafts whose latest update was discarded (kept for single-draft reuse — not active list).
 */
async function deleteDraft(id, conn = null) {
  const guard = await openWorkspaceGuard();
  const discarded = await discardedUpdateExclusionSql();
  const executor = conn || db;
  const [result] = await executor.query(
    `DELETE FROM generator_drafts WHERE id = ? AND status = 'draft' AND published_at IS NULL${guard.sql}${discarded.sql} LIMIT 1`,
    [id, ...guard.params, ...discarded.params]
  );
  if (result.affectedRows > 0) return true;
  if (guard.sql) await assertNotInOpenWorkspace(executor, id);
  return false;
}

/**
 * Package 4C — update recruitment linkage only (does not rewrite payload).
 */
async function updateDraftLinkage(id, { recruitmentId = null, recruitmentEventId = null } = {}, conn = null) {
  if (!(await linkageColumnsExist())) {
    return false;
  }
  const binding = normalizeBinding(recruitmentId, recruitmentEventId);
  const eventOk = eventBelongsCondition(binding);
  const guard = await openWorkspaceGuard({ binding });
  const executor = conn || db;
  await assertRecruitmentDraftSlot(executor, binding.recruitmentId, id);
  const [result] = await executor.query(
    `UPDATE generator_drafts
     SET recruitment_id = ?, recruitment_event_id = ?, updated_at = NOW()
     WHERE id = ? AND status = 'draft' AND ${eventOk.sql}${guard.sql}`,
    [binding.recruitmentId, binding.recruitmentEventId, id, ...eventOk.params, ...guard.params]
  );
  if (result.affectedRows > 0) return true;
  await assertEventBelongs(executor, binding);
  if (guard.sql) await assertNotInOpenWorkspace(executor, id);
  return false;
}

/**
 * List unpublished drafts that are not bound to any recruitment.
 */
async function listUnboundDrafts(opts = {}) {
  if (!(await linkageColumnsExist())) {
    return [];
  }
  const limit = Math.min(50, Math.max(1, parseInt(String(opts.limit || 30), 10) || 30));
  const [rows] = await db.query(
    `SELECT ${LIST_COLUMNS_BASE}, recruitment_id, recruitment_event_id
     FROM generator_drafts
     WHERE status = 'draft' AND recruitment_id IS NULL
     ORDER BY COALESCE(updated_at, created_at) DESC, id DESC
     LIMIT ?`,
    [limit]
  );
  return rows;
}

module.exports = {
  tableExists,
  linkageColumnsExist,
  countByStatus,
  countDiscardedUpdateDrafts,
  findRecruitmentDraftId,
  assertRecruitmentDraftSlot,
  reopenDraftForStage,
  assertDraftQuotaInTransaction,
  insertDraft,
  updateDraft,
  findById,
  findIdsByPublishedPage,
  findByIdForUpdate,
  withLockedDraft,
  parseDraftRow,
  listDrafts,
  findUnpublishedDraftByUpdateId,
  listDraftsByRecruitmentId,
  findUnpublishedDraftForEventOccurrence,
  markPublished,
  deleteDraft,
  updateDraftLinkage,
  listUnboundDrafts
};
