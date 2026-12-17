"use strict";

/**
 * Permanent delete of one recruitment, inside the caller's transaction.
 *
 * Owned canonical pages, drafts and workspaces are deleted.
 * Events are deleted only by recruitmentEvent.repository after those owned rows
 * are gone. The repository still refuses an active or superseded event, and any
 * event a page version names. That refusal rolls this transaction back.
 * Updates and reviews are unlinked and left in place, so they can be
 * permanently deleted later when nothing else protects them.
 * Rows that belong to another recruitment, and standalone pages, are not deleted.
 * A shared link aborts the transaction before any row is changed.
 * page_versions are immutable history and are not deleted or rewritten.
 */

const eventRepo = require("../repositories/recruitmentEvent.repository");

const SAFE_TABLE = /^[a-z0-9_]+$/;
const HANDLED_PARENT_TABLES = new Set([
  "pages",
  "generator_drafts",
  "updates",
  "recruitment_review_queue",
  "recruitment_events",
  "recruitment_update_workspaces",
  "recruitment_trash"
]);

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function missingRelation(err) {
  return Boolean(err) && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146 || err.code === "ER_BAD_FIELD_ERROR" || err.errno === 1054);
}

async function tableExists(executor, name) {
  if (!SAFE_TABLE.test(name)) return false;
  try {
    const [rows] = await executor.query(
      `SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1`,
      [name]
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch (err) {
    if (missingRelation(err)) return false;
    throw err;
  }
}

async function selectAll(executor, sql, params) {
  try {
    const [rows] = await executor.query(sql, params);
    return rows || [];
  } catch (err) {
    if (missingRelation(err)) return [];
    throw err;
  }
}

function idsOf(rows) {
  return (rows || []).map((row) => Number(row.id)).filter((id) => Number.isInteger(id) && id > 0);
}

function sameCount(result, expected) {
  return Number(result && result.affectedRows) === expected;
}

/**
 * @returns {Promise<{ effects: object, deletedPageSlugs: string[] }>}
 */
async function apply(conn, recruitmentId) {
  const id = Number(recruitmentId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, "invalid_id", "recruitment_id must be a positive integer");

  await assertNoForeignParentRows(conn, id);

  const events = await selectAll(conn, "SELECT id FROM recruitment_events WHERE recruitment_id = ? ORDER BY id FOR UPDATE", [id]);
  const eventIds = idsOf(events);
  const eventClause = eventIds.length ? ` OR recruitment_event_id IN (${eventIds.map(() => "?").join(", ")})` : "";
  const eventParams = eventIds.length ? [id, ...eventIds] : [id];

  const pages = await selectAll(
    conn,
    `SELECT id, slug, recruitment_id, recruitment_event_id FROM pages WHERE recruitment_id = ?${eventClause} ORDER BY id FOR UPDATE`,
    eventParams
  );
  const drafts = await selectAll(
    conn,
    `SELECT id, recruitment_id, recruitment_event_id, published_page_id FROM generator_drafts WHERE recruitment_id = ?${eventClause} ORDER BY id FOR UPDATE`,
    eventParams
  );
  const updates = await selectAll(
    conn,
    `SELECT id, recruitment_id, recruitment_event_id FROM updates WHERE recruitment_id = ?${eventClause} ORDER BY id FOR UPDATE`,
    eventParams
  );
  const reviews = await selectAll(
    conn,
    `SELECT id, recruitment_id, recruitment_event_id FROM recruitment_review_queue WHERE recruitment_id = ?${eventClause} ORDER BY id FOR UPDATE`,
    eventParams
  );
  const workspaces = await selectAll(
    conn,
    `SELECT id, recruitment_id, recruitment_event_id, base_page_id, draft_id FROM recruitment_update_workspaces WHERE recruitment_id = ?${eventClause} ORDER BY id FOR UPDATE`,
    eventParams
  );

  const shared = [];
  const note = (code, rowId) => shared.push({ code, id: Number(rowId) });
  for (const page of pages) {
    const owner = Number(page.recruitment_id);
    if (Number.isInteger(owner) && owner > 0 && owner !== id) note("page", page.id);
  }
  const ownedPageIds = new Set(idsOf(pages.filter((page) => Number(page.recruitment_id) === id)));
  const draftsToUnlink = [];
  for (const draft of drafts) {
    const owner = Number(draft.recruitment_id);
    if (Number.isInteger(owner) && owner > 0 && owner !== id) {
      note("draft", draft.id);
      continue;
    }
    const publishedPageId = Number(draft.published_page_id);
    if (owner === id && Number.isInteger(publishedPageId) && publishedPageId > 0 && !ownedPageIds.has(publishedPageId)) {
      draftsToUnlink.push(draft);
    }
  }
  for (const update of updates) {
    const owner = Number(update.recruitment_id);
    if (Number.isInteger(owner) && owner > 0 && owner !== id) note("update", update.id);
  }
  for (const review of reviews) {
    const owner = Number(review.recruitment_id);
    if (Number.isInteger(owner) && owner > 0 && owner !== id) note("review", review.id);
  }
  for (const workspace of workspaces) {
    const owner = Number(workspace.recruitment_id);
    if (Number.isInteger(owner) && owner > 0 && owner !== id) note("workspace", workspace.id);
  }
  if (ownedPageIds.size) {
    const pageIdList = [...ownedPageIds];
    const outsideDrafts = await selectAll(
      conn,
      `SELECT id, recruitment_id FROM generator_drafts
       WHERE published_page_id IN (${pageIdList.map(() => "?").join(", ")})
         AND (recruitment_id IS NULL OR recruitment_id <> ?)`,
      [...pageIdList, id]
    );
    outsideDrafts.forEach((draft) => note("draft", draft.id));
  }
  if (shared.length) {
    throw httpError(
      409,
      "shared_record",
      `Recruitment #${id} shares ${shared.map((item) => `${item.code} #${item.id}`).join(", ")} with another record. Nothing was deleted.`,
      { blockers: [{ code: "shared_record", label: "shared record", ids: shared.map((item) => item.id), count: shared.length, reason: "Shared records were not deleted." }] }
    );
  }

  const ownedPages = pages.filter((page) => Number(page.recruitment_id) === id);
  const keptPages = pages.filter((page) => Number(page.recruitment_id) !== id);
  const unlinkDraftIds = new Set(idsOf(draftsToUnlink));
  const ownedDrafts = drafts.filter((draft) => Number(draft.recruitment_id) === id && !unlinkDraftIds.has(Number(draft.id)));
  const keptDrafts = drafts.filter((draft) => Number(draft.recruitment_id) !== id);
  const unlinkUpdates = updates.filter((update) => Number(update.recruitment_id) === id || update.recruitment_id == null);
  const unlinkReviews = reviews.filter((review) => Number(review.recruitment_id) === id || review.recruitment_id == null);
  const ownedWorkspaces = workspaces.filter((workspace) => Number(workspace.recruitment_id) === id);

  await runCount(
    conn,
    keptPages.length,
    keptPages.length
      ? `UPDATE pages SET recruitment_event_id = NULL WHERE id IN (${keptPages.map(() => "?").join(", ")}) AND recruitment_id IS NULL`
      : null,
    idsOf(keptPages),
    "page_unlink_mismatch"
  );
  await runCount(
    conn,
    draftsToUnlink.length,
    draftsToUnlink.length
      ? `UPDATE generator_drafts SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id IN (${draftsToUnlink.map(() => "?").join(", ")}) AND recruitment_id = ?`
      : null,
    [...idsOf(draftsToUnlink), id],
    "draft_unlink_mismatch"
  );
  await runCount(
    conn,
    keptDrafts.length,
    keptDrafts.length
      ? `UPDATE generator_drafts SET recruitment_event_id = NULL WHERE id IN (${keptDrafts.map(() => "?").join(", ")}) AND recruitment_id IS NULL`
      : null,
    idsOf(keptDrafts),
    "draft_unlink_mismatch"
  );
  await runCount(
    conn,
    unlinkUpdates.length,
    unlinkUpdates.length
      ? `UPDATE updates SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id IN (${unlinkUpdates.map(() => "?").join(", ")}) AND (recruitment_id = ? OR recruitment_id IS NULL)`
      : null,
    [...idsOf(unlinkUpdates), id],
    "update_unlink_mismatch"
  );
  await runCount(
    conn,
    unlinkReviews.length,
    unlinkReviews.length
      ? `UPDATE recruitment_review_queue SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id IN (${unlinkReviews.map(() => "?").join(", ")}) AND (recruitment_id = ? OR recruitment_id IS NULL)`
      : null,
    [...idsOf(unlinkReviews), id],
    "review_unlink_mismatch"
  );
  await runCount(
    conn,
    ownedWorkspaces.length,
    ownedWorkspaces.length
      ? `DELETE FROM recruitment_update_workspaces WHERE id IN (${ownedWorkspaces.map(() => "?").join(", ")}) AND recruitment_id = ?`
      : null,
    [...idsOf(ownedWorkspaces), id],
    "workspace_delete_mismatch"
  );
  await runCount(
    conn,
    ownedDrafts.length,
    ownedDrafts.length
      ? `DELETE FROM generator_drafts WHERE id IN (${ownedDrafts.map(() => "?").join(", ")}) AND recruitment_id = ?`
      : null,
    [...idsOf(ownedDrafts), id],
    "draft_delete_mismatch"
  );
  await runCount(
    conn,
    ownedPages.length,
    ownedPages.length
      ? `DELETE FROM pages WHERE id IN (${ownedPages.map(() => "?").join(", ")}) AND recruitment_id = ?`
      : null,
    [...idsOf(ownedPages), id],
    "page_delete_mismatch"
  );
  // Owned pages, drafts and workspaces are already removed above. The repository
  // guard still keeps active, superseded, and page-version history, and throws
  // so the caller rolls this transaction back.
  let eventsDeleted = 0;
  if (eventIds.length) {
    eventsDeleted = Number(await eventRepo.deleteEventsByRecruitmentId(id, conn)) || 0;
    if (eventsDeleted !== eventIds.length) {
      throw httpError(409, "event_delete_mismatch", "A dependent row changed while the delete was running. Nothing was deleted.");
    }
  }

  return {
    deletedPageSlugs: ownedPages.map((page) => String(page.slug || "")).filter(Boolean),
    effects: {
      pagesDeleted: ownedPages.length,
      draftsDeleted: ownedDrafts.length,
      draftsUnlinked: draftsToUnlink.length,
      eventsDeleted,
      workspacesDeleted: ownedWorkspaces.length,
      updatesUnlinked: unlinkUpdates.length,
      reviewsUnlinked: unlinkReviews.length,
      reviewsDeleted: 0,
      pageVersionsDeleted: 0
    }
  };
}

async function runCount(conn, expected, sql, params, code) {
  if (!expected || !sql) return;
  let result;
  try {
    const [res] = await conn.query(sql, params);
    result = res;
  } catch (err) {
    if (missingRelation(err)) {
      throw httpError(503, "delete_schema_unavailable", "A dependent table changed while the delete was running. Nothing was deleted.");
    }
    throw err;
  }
  if (!sameCount(result, expected)) {
    throw httpError(409, code, "A dependent row changed while the delete was running. Nothing was deleted.");
  }
}

async function assertNoForeignParentRows(conn, recruitmentId) {
  let rules = [];
  try {
    const [rows] = await conn.query(
      `SELECT k.TABLE_NAME AS tableName
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
        AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        AND r.TABLE_NAME = k.TABLE_NAME
       WHERE k.TABLE_SCHEMA = DATABASE()
         AND k.REFERENCED_TABLE_NAME = 'recruitments'
         AND k.REFERENCED_COLUMN_NAME = 'id'
         AND r.DELETE_RULE = 'RESTRICT'`
    );
    rules = rows || [];
  } catch (err) {
    if (missingRelation(err)) return;
    throw err;
  }
  for (const rule of rules) {
    const table = String(rule.tableName || rule.TABLE_NAME || "");
    if (!SAFE_TABLE.test(table) || HANDLED_PARENT_TABLES.has(table)) continue;
    const [countRows] = await conn.query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE recruitment_id = ?`, [recruitmentId]);
    const count = Number(countRows && countRows[0] && countRows[0].n) || 0;
    if (count > 0) {
      throw httpError(
        409,
        "shared_record",
        `Recruitment #${recruitmentId} is still referenced by ${table}. Those rows were not deleted.`,
        { blockers: [{ code: "shared_record", label: table, ids: [], count, reason: `${table} still references this recruitment.` }] }
      );
    }
  }
}

async function findTrashMarker(executor, recruitmentId) {
  if (!(await tableExists(executor, "recruitment_trash"))) return null;
  const rows = await selectAll(
    executor,
    "SELECT recruitment_id, trashed_at, trashed_by FROM recruitment_trash WHERE recruitment_id = ? LIMIT 1",
    [recruitmentId]
  );
  return rows[0] || null;
}

module.exports = {
  apply,
  findTrashMarker,
  tableExists
};
