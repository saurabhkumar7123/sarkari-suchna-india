"use strict";

/**
 * Permanent delete of one recruitment, inside the caller's transaction.
 *
 * Exclusive pages, drafts, events, workspaces and reviews that belong only to
 * this recruitment are deleted, including events with published or superseded
 * history. Updates stay: they are monitoring records and are unlinked.
 * Shared rows owned by another recruitment abort the transaction.
 * Source documents are kept for retention and unlinked from this recruitment.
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
  "recruitment_trash",
  "recruitment_source_documents"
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

function ownerId(row) {
  const owner = Number(row && row.recruitment_id);
  return Number.isInteger(owner) && owner > 0 ? owner : 0;
}

async function loadGraph(conn, recruitmentId, { lock = false } = {}) {
  const id = Number(recruitmentId);
  const lockSql = lock ? " FOR UPDATE" : "";
  const events = await selectAll(conn, `SELECT id FROM recruitment_events WHERE recruitment_id = ? ORDER BY id${lockSql}`, [id]);
  const eventIds = idsOf(events);
  const eventClause = eventIds.length ? ` OR recruitment_event_id IN (${eventIds.map(() => "?").join(", ")})` : "";
  const eventParams = eventIds.length ? [id, ...eventIds] : [id];

  const pages = await selectAll(
    conn,
    `SELECT id, slug, recruitment_id, recruitment_event_id FROM pages WHERE recruitment_id = ?${eventClause} ORDER BY id${lockSql}`,
    eventParams
  );
  const drafts = await selectAll(
    conn,
    `SELECT id, recruitment_id, recruitment_event_id, published_page_id FROM generator_drafts WHERE recruitment_id = ?${eventClause} ORDER BY id${lockSql}`,
    eventParams
  );
  const updates = await selectAll(
    conn,
    `SELECT id, recruitment_id, recruitment_event_id FROM updates WHERE recruitment_id = ?${eventClause} ORDER BY id${lockSql}`,
    eventParams
  );
  const reviews = await selectAll(
    conn,
    `SELECT id, recruitment_id, recruitment_event_id FROM recruitment_review_queue WHERE recruitment_id = ?${eventClause} ORDER BY id${lockSql}`,
    eventParams
  );
  const workspaces = await selectAll(
    conn,
    `SELECT id, recruitment_id, recruitment_event_id, base_page_id, draft_id FROM recruitment_update_workspaces WHERE recruitment_id = ?${eventClause} ORDER BY id${lockSql}`,
    eventParams
  );
  const sourceDocuments = (await tableExists(conn, "recruitment_source_documents"))
    ? await selectAll(
        conn,
        `SELECT id, recruitment_id, recruitment_event_id, update_id, review_id FROM recruitment_source_documents WHERE recruitment_id = ?${eventClause} ORDER BY id${lockSql}`,
        eventParams
      )
    : [];

  return { events, eventIds, pages, drafts, updates, reviews, workspaces, sourceDocuments };
}

function classifyGraph(id, graph) {
  const shared = [];
  const note = (code, rowId) => shared.push({ code, id: Number(rowId) });
  for (const page of graph.pages) {
    const owner = ownerId(page);
    if (owner && owner !== id) note("page", page.id);
  }
  const ownedPageIds = new Set(idsOf(graph.pages.filter((page) => ownerId(page) === id)));
  const draftsToUnlink = [];
  for (const draft of graph.drafts) {
    const owner = ownerId(draft);
    if (owner && owner !== id) {
      note("draft", draft.id);
      continue;
    }
    const publishedPageId = Number(draft.published_page_id);
    if (owner === id && Number.isInteger(publishedPageId) && publishedPageId > 0 && !ownedPageIds.has(publishedPageId)) {
      draftsToUnlink.push(draft);
    }
  }
  for (const update of graph.updates) {
    const owner = ownerId(update);
    if (owner && owner !== id) note("update", update.id);
  }
  for (const review of graph.reviews) {
    const owner = ownerId(review);
    if (owner && owner !== id) note("review", review.id);
  }
  for (const workspace of graph.workspaces) {
    const owner = ownerId(workspace);
    if (owner && owner !== id) note("workspace", workspace.id);
  }
  for (const doc of graph.sourceDocuments) {
    const owner = ownerId(doc);
    if (owner && owner !== id) note("source_document", doc.id);
  }
  return { shared, ownedPageIds, draftsToUnlink };
}

async function inspectShared(executor, recruitmentId) {
  const id = Number(recruitmentId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, "invalid_id", "recruitment_id must be a positive integer");
  const graph = await loadGraph(executor, id, { lock: false });
  const classified = classifyGraph(id, graph);
  if (classified.ownedPageIds.size) {
    const pageIdList = [...classified.ownedPageIds];
    const outsideDrafts = await selectAll(
      executor,
      `SELECT id, recruitment_id FROM generator_drafts
       WHERE published_page_id IN (${pageIdList.map(() => "?").join(", ")})
         AND (recruitment_id IS NULL OR recruitment_id <> ?)`,
      [...pageIdList, id]
    );
    outsideDrafts.forEach((draft) => classified.shared.push({ code: "draft", id: Number(draft.id) }));
  }
  return classified.shared;
}

/**
 * @returns {Promise<{ effects: object, deletedPageSlugs: string[] }>}
 */
async function apply(conn, recruitmentId) {
  const id = Number(recruitmentId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, "invalid_id", "recruitment_id must be a positive integer");

  await assertNoForeignParentRows(conn, id);

  const graph = await loadGraph(conn, id, { lock: true });
  const classified = classifyGraph(id, graph);
  const shared = classified.shared;
  if (classified.ownedPageIds.size) {
    const pageIdList = [...classified.ownedPageIds];
    const outsideDrafts = await selectAll(
      conn,
      `SELECT id, recruitment_id FROM generator_drafts
       WHERE published_page_id IN (${pageIdList.map(() => "?").join(", ")})
         AND (recruitment_id IS NULL OR recruitment_id <> ?)`,
      [...pageIdList, id]
    );
    outsideDrafts.forEach((draft) => shared.push({ code: "draft", id: Number(draft.id) }));
  }
  if (shared.length) {
    throw httpError(
      409,
      "shared_record",
      `Recruitment #${id} shares ${shared.map((item) => `${item.code} #${item.id}`).join(", ")} with another record. Nothing was deleted.`,
      { blockers: [{ code: "shared_record", label: "shared record", ids: shared.map((item) => item.id), count: shared.length, reason: "Shared records were not deleted." }] }
    );
  }

  const ownedPages = graph.pages.filter((page) => ownerId(page) === id);
  const keptPages = graph.pages.filter((page) => ownerId(page) !== id);
  const unlinkDraftIds = new Set(idsOf(classified.draftsToUnlink));
  const ownedDrafts = graph.drafts.filter((draft) => ownerId(draft) === id && !unlinkDraftIds.has(Number(draft.id)));
  const keptDrafts = graph.drafts.filter((draft) => ownerId(draft) !== id);
  const unlinkUpdates = graph.updates.filter((update) => ownerId(update) === id || update.recruitment_id == null);
  const exclusiveReviews = graph.reviews.filter((review) => ownerId(review) === id || review.recruitment_id == null);
  const ownedWorkspaces = graph.workspaces.filter((workspace) => ownerId(workspace) === id);
  const unlinkSourceDocuments = graph.sourceDocuments.filter((doc) => ownerId(doc) === id || doc.recruitment_id == null);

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
    classified.draftsToUnlink.length,
    classified.draftsToUnlink.length
      ? `UPDATE generator_drafts SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id IN (${classified.draftsToUnlink.map(() => "?").join(", ")}) AND recruitment_id = ?`
      : null,
    [...idsOf(classified.draftsToUnlink), id],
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
    unlinkSourceDocuments.length,
    unlinkSourceDocuments.length
      ? `UPDATE recruitment_source_documents SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id IN (${unlinkSourceDocuments.map(() => "?").join(", ")}) AND (recruitment_id = ? OR recruitment_id IS NULL)`
      : null,
    [...idsOf(unlinkSourceDocuments), id],
    "source_document_unlink_mismatch"
  );
  await runCount(
    conn,
    exclusiveReviews.length,
    exclusiveReviews.length
      ? `DELETE FROM recruitment_review_queue WHERE id IN (${exclusiveReviews.map(() => "?").join(", ")}) AND (recruitment_id = ? OR recruitment_id IS NULL)`
      : null,
    [...idsOf(exclusiveReviews), id],
    "review_delete_mismatch"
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

  let eventsDeleted = 0;
  if (graph.eventIds.length) {
    eventsDeleted = Number(await eventRepo.cascadeDeleteOwnedEventsByRecruitmentId(id, conn)) || 0;
    if (eventsDeleted !== graph.eventIds.length) {
      throw httpError(409, "event_delete_mismatch", "A dependent row changed while the delete was running. Nothing was deleted.");
    }
  }

  return {
    deletedPageSlugs: ownedPages.map((page) => String(page.slug || "")).filter(Boolean),
    effects: {
      pagesDeleted: ownedPages.length,
      draftsDeleted: ownedDrafts.length,
      draftsUnlinked: classified.draftsToUnlink.length,
      eventsDeleted,
      workspacesDeleted: ownedWorkspaces.length,
      updatesUnlinked: unlinkUpdates.length,
      reviewsUnlinked: 0,
      reviewsDeleted: exclusiveReviews.length,
      sourceDocumentsUnlinked: unlinkSourceDocuments.length,
      sourceDocumentsDeleted: 0,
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
  inspectShared,
  findTrashMarker,
  tableExists
};
