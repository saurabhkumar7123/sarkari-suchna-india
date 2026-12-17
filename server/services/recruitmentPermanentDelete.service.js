"use strict";

/**
 * Recruitment Manager → Permanent Delete.
 *
 * Allowed only after Close → Take Offline → Move to Trash.
 * The transaction deletes the canonical page, drafts and workspaces that
 * belong only to this recruitment, and unlinks updates and reviews instead of
 * deleting them. Events are removed only through the history guard. An event
 * with lifecycle history aborts the whole transaction. Page versions and audit
 * logs stay. A shared row aborts the whole transaction.
 */

const db = require("../config/db");
const recruitmentRepository = require("../repositories/recruitment.repository");
const associationAudit = require("./associationAudit.service");
const SoftDeleteService = require("../lib/enterprise/softDelete/SoftDeleteService");
const path = require("path");
const deleteDependency = require("./deleteDependency.service");
const ownedDelete = require("./recruitmentOwnedDelete.service");
const fileService = require("./file.service");
const pipeline = require("../../generator/pipeline/generatePage");

const DELETE_REASON_MIN = 10;

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function positiveId(value, field) {
  const id = parseInt(String(value), 10);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, "invalid_id", `${field} must be a positive integer`);
  return id;
}

async function tableExists(executor, name) {
  try {
    const [rows] = await executor.query(
      `SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1`,
      [name]
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

async function countLinked(executor, table, recruitmentId, eventIds = []) {
  if (!(await tableExists(executor, table))) return 0;
  const [cols] = await executor.query(
    `SELECT column_name AS c FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name IN ('recruitment_id', 'recruitment_event_id')`,
    [table]
  );
  const names = new Set((cols || []).map((r) => r.c || r.COLUMN_NAME));
  const where = [];
  const params = [];
  if (names.has("recruitment_id")) {
    where.push("recruitment_id = ?");
    params.push(recruitmentId);
  }
  if (names.has("recruitment_event_id") && eventIds.length) {
    where.push(`recruitment_event_id IN (${eventIds.map(() => "?").join(", ")})`);
    params.push(...eventIds);
  }
  if (!where.length) return 0;
  const [[row]] = await executor.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where.join(" OR ")}`, params);
  return Number(row && row.n) || 0;
}

async function eventIdsOf(executor, recruitmentId) {
  if (!(await tableExists(executor, "recruitment_events"))) return [];
  const [rows] = await executor.query(`SELECT id FROM recruitment_events WHERE recruitment_id = ? ORDER BY id`, [recruitmentId]);
  return (rows || []).map((r) => Number(r.id));
}

async function collectImpact(executor, recruitmentId) {
  const eventIds = await eventIdsOf(executor, recruitmentId);
  const pagesLive = await countLinkedPages(executor, recruitmentId, eventIds, { deleted: 0 });
  const pagesTrash = await countLinkedPages(executor, recruitmentId, eventIds, { deleted: 1 });
  const drafts = await countLinked(executor, "generator_drafts", recruitmentId, eventIds);
  const events = eventIds.length;
  const workspaces = await countLinked(executor, "recruitment_update_workspaces", recruitmentId, eventIds);
  const reviews = await countLinked(executor, "recruitment_review_queue", recruitmentId, eventIds);
  const updates = await countLinked(executor, "updates", recruitmentId, eventIds);
  const pageVersions = await countPageVersions(executor, recruitmentId, eventIds);
  return {
    events,
    drafts,
    pages: pagesLive + pagesTrash,
    pagesLive,
    pagesTrash,
    pageVersions,
    workspaces,
    reviews,
    updates
  };
}

async function countLinkedPages(executor, recruitmentId, eventIds, { deleted }) {
  if (!(await tableExists(executor, "pages"))) return 0;
  const where = ["(recruitment_id = ?"];
  const params = [recruitmentId];
  if (eventIds.length) {
    where[0] += ` OR recruitment_event_id IN (${eventIds.map(() => "?").join(", ")})`;
    params.push(...eventIds);
  }
  where[0] += ")";
  where.push("deleted = ?");
  params.push(deleted);
  const [[row]] = await executor.query(`SELECT COUNT(*) AS n FROM pages WHERE ${where.join(" AND ")}`, params);
  return Number(row && row.n) || 0;
}

async function countPageVersions(executor, recruitmentId, eventIds) {
  if (!(await tableExists(executor, "page_versions"))) return 0;
  const where = ["recruitment_id = ?"];
  const params = [recruitmentId];
  if (eventIds.length) {
    where.push(`previous_event_id IN (${eventIds.map(() => "?").join(", ")})`);
    where.push(`replaced_by_event_id IN (${eventIds.map(() => "?").join(", ")})`);
    params.push(...eventIds, ...eventIds);
  }
  if (await tableExists(executor, "pages")) {
    where.push("page_id IN (SELECT id FROM pages WHERE recruitment_id = ?)");
    params.push(recruitmentId);
  }
  const [[row]] = await executor.query(`SELECT COUNT(*) AS n FROM page_versions WHERE ${where.join(" OR ")}`, params);
  return Number(row && row.n) || 0;
}

/**
 * Read-only confirmation payload for the Recruitment Manager delete dialog.
 */
async function getDeleteCheck(recruitmentId) {
  const id = positiveId(recruitmentId, "recruitment_id");
  if (!(await recruitmentRepository.tableExists())) {
    throw httpError(503, "recruitments_unavailable", "recruitments table is missing.");
  }
  const row = await recruitmentRepository.getRecruitmentById(id);
  if (!row) throw httpError(404, "recruitment_not_found", `Recruitment #${id} was not found.`);
  const dependents = await collectImpact(db, id);
  const marker = await ownedDelete.findTrashMarker(db, id);
  const decision = deleteDependency.decisionFromRecruitmentImpact(id, {
    ...dependents,
    lifecycleState: row.lifecycle_state || null,
    trashed: Boolean(marker)
  });
  return {
    recruitmentId: id,
    title: row.title || null,
    slug: row.slug || null,
    lifecycleState: row.lifecycle_state || null,
    inTrash: Boolean(marker),
    dependents,
    canDelete: decision.allowed,
    canArchive: String(row.lifecycle_state || "") !== "closed",
    recommendedAction: decision.recommendedAction,
    blockers: decision.blockers,
    message: decision.message,
    preserves: decision.preserves
  };
}

async function permanentDelete(recruitmentId, input = {}, audit = null) {
  const id = positiveId(recruitmentId, "recruitment_id");
  if (!audit || !audit.actor) throw httpError(401, "actor_required", "An authenticated admin is required.");
  if (input.confirm !== true) throw httpError(400, "confirmation_required", "Permanent delete needs confirm: true.");
  if (Number(input.confirmRecruitmentId) !== id) {
    throw httpError(
      400,
      "confirmation_mismatch",
      `Type recruitment ID ${id} to confirm. Nothing was deleted.`
    );
  }
  const reason = associationAudit.normalizeReason(input.reason);
  if (!reason || reason.length < DELETE_REASON_MIN) {
    throw httpError(
      400,
      "reason_required",
      `Permanent delete needs a reason of at least ${DELETE_REASON_MIN} characters (kept in the audit log). Nothing was deleted.`
    );
  }

  const context = { ...audit, reason, workflow: "recruitment_manager.permanent_delete" };

  const deleted = await associationAudit.runAuditedAssociationChange(
    { entityType: "recruitment", entityId: id, action: "recruitment.permanent_delete", context },
    async (conn) => {
      const locked = await recruitmentRepository.findRecruitmentByIdForUpdate(conn, id);
      if (!locked) return null;

      const impactSnapshot = await collectImpact(conn, id);
      const marker = await ownedDelete.findTrashMarker(conn, id);
      const decision = deleteDependency.decisionFromRecruitmentImpact(id, {
        ...impactSnapshot,
        lifecycleState: locked.lifecycle_state || null,
        trashed: Boolean(marker)
      });
      if (!decision.allowed) {
        throw httpError(409, "recruitment_delete_blocked", decision.message, {
          blockers: decision.blockers,
          recommendedAction: decision.recommendedAction
        });
      }

      const purged = await ownedDelete.apply(conn, id);

      let row;
      try {
        row = await recruitmentRepository.deleteRecruitmentById(id, conn);
      } catch (err) {
        if (err && (err.errno === 1451 || err.code === "ER_ROW_IS_REFERENCED_2" || err.code === "ER_ROW_IS_REFERENCED")) {
          throw httpError(
            409,
            "recruitment_delete_blocked",
            `Recruitment #${id} is still referenced, so the delete was rolled back. Archive it instead. Nothing was deleted.`,
            { recommendedAction: "archive" }
          );
        }
        throw err;
      }
      if (!row) throw httpError(409, "recruitment_delete_failed", "Recruitment could not be deleted. Nothing was deleted.");

      await SoftDeleteService.recordSoftDelete({
        entityType: "recruitment",
        entityId: id,
        reason,
        deletedBy: context.actor,
        connection: conn
      });

      await associationAudit.recordAssociationChange(conn, {
        entityType: "recruitment",
        entityId: id,
        action: "recruitment.permanent_delete",
        previous: {
          recruitmentId: id,
          title: locked.title || null,
          slug: locked.slug || null,
          dependents: impactSnapshot
        },
        next: null,
        reason,
        context,
        extra: {
          effects: {
            ...purged.effects,
            pageVersionsDeleted: 0,
            reviewsDeleted: 0
          }
        }
      });

      return { row, impact: impactSnapshot, purged };
    }
  );

  if (!deleted) throw httpError(404, "recruitment_not_found", `Recruitment #${id} was not found.`);

  const slugs = (deleted.purged && deleted.purged.deletedPageSlugs) || [];
  for (const slug of slugs) {
    await fileService.unlink(path.join(pipeline.JOBS_DIR || path.join(process.cwd(), "generated", "jobs"), `${slug}.html`)).catch(() => {});
  }

  await SoftDeleteService.recordPermanentDelete({
    entityType: "recruitment",
    entityId: id,
    deletedBy: context.actor
  }).catch(() => {});

  try {
    require("../repositories/recruitmentOpsMetadata.repository").removeAssignment(id);
  } catch {
    /* optional */
  }
  try {
    require("../repositories/editorialReview.repository").deleteReview(id);
  } catch {
    /* optional file store for an empty recruitment */
  }
  try {
    require("../repositories/sharedPreview.repository").deletePreviewRecord(id);
  } catch {
    /* optional */
  }

  const effects = {
    ...((deleted.purged && deleted.purged.effects) || {}),
    pageVersionsDeleted: 0,
    reviewsDeleted: 0,
    htmlFilesRemoved: slugs.length
  };
  return {
    recruitmentId: id,
    title: deleted.row.title || null,
    dependentsRemoved: deleted.impact,
    effects
  };
}

module.exports = {
  getDeleteCheck,
  permanentDelete,
  DELETE_REASON_MIN
};
