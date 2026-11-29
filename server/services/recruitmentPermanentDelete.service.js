"use strict";

/**
 * Recruitment Manager → Permanent Delete (cascade of operational dependents).
 *
 * Keeps automation_audit_log and soft_delete_log. Does not change Standalone Pages
 * Trash/Restore/ownership rules (only deletes pages WHERE recruitment_id = this id).
 */

const path = require("path");
const db = require("../config/db");
const recruitmentRepository = require("../repositories/recruitment.repository");
const associationAudit = require("./associationAudit.service");
const SoftDeleteService = require("../lib/enterprise/softDelete/SoftDeleteService");
const mediaService = require("./media.service");
const fileService = require("./file.service");
const pipeline = require("../../generator/pipeline/generatePage");

const DELETE_REASON_MIN = 10;
const PDF_URL_RE = /\/pdf\/[A-Za-z0-9._-]+/g;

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

function jobsFilePath(slug) {
  return path.join(pipeline.JOBS_DIR || path.join(process.cwd(), "generated", "jobs"), `${slug}.html`);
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
  const params = [recruitmentId];
  let sql = `SELECT COUNT(*) AS n FROM page_versions WHERE recruitment_id = ?`;
  if (eventIds.length) {
    sql += ` OR previous_event_id IN (${eventIds.map(() => "?").join(", ")}) OR replaced_by_event_id IN (${eventIds.map(() => "?").join(", ")})`;
    params.push(...eventIds, ...eventIds);
  }
  if (await tableExists(executor, "pages")) {
    sql = `SELECT COUNT(*) AS n FROM page_versions WHERE recruitment_id = ?
      OR page_id IN (SELECT id FROM pages WHERE recruitment_id = ?)`;
    params.length = 0;
    params.push(recruitmentId, recruitmentId);
  }
  const [[row]] = await executor.query(sql, params);
  return Number(row && row.n) || 0;
}

function extractPdfUrls(...texts) {
  const found = new Set();
  for (const text of texts) {
    const s = String(text || "");
    let m;
    PDF_URL_RE.lastIndex = 0;
    while ((m = PDF_URL_RE.exec(s))) found.add(m[0]);
  }
  return [...found];
}

async function gatherMediaCandidates(conn, recruitmentId, eventIds) {
  const urls = new Set();
  if (await tableExists(conn, "pages")) {
    const where = ["recruitment_id = ?"];
    const params = [recruitmentId];
    if (eventIds.length) {
      where.push(`recruitment_event_id IN (${eventIds.map(() => "?").join(", ")})`);
      params.push(...eventIds);
    }
    const [rows] = await conn.query(`SELECT content, raw_text FROM pages WHERE ${where.join(" OR ")}`, params);
    for (const row of rows || []) extractPdfUrls(row.content, row.raw_text).forEach((u) => urls.add(u));
  }
  if (await tableExists(conn, "generator_drafts")) {
    const where = ["recruitment_id = ?"];
    const params = [recruitmentId];
    if (eventIds.length) {
      where.push(`recruitment_event_id IN (${eventIds.map(() => "?").join(", ")})`);
      params.push(...eventIds);
    }
    const [rows] = await conn.query(`SELECT payload FROM generator_drafts WHERE ${where.join(" OR ")}`, params);
    for (const row of rows || []) extractPdfUrls(row.payload).forEach((u) => urls.add(u));
  }
  return [...urls];
}

async function lockAndListPages(conn, recruitmentId) {
  if (!(await tableExists(conn, "pages"))) return [];
  const [rows] = await conn.query(
    `SELECT id, slug, title, deleted, content, raw_text, recruitment_id
     FROM pages WHERE recruitment_id = ? ORDER BY id FOR UPDATE`,
    [recruitmentId]
  );
  return rows || [];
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
  return {
    recruitmentId: id,
    title: row.title || null,
    slug: row.slug || null,
    lifecycleState: row.lifecycle_state || null,
    dependents,
    canDelete: true,
    preserves: ["automation_audit_log", "soft_delete_log", "admin activity history"]
  };
}

async function deleteRowsByIds(conn, table, ids) {
  if (!ids.length) return 0;
  const [result] = await conn.query(`DELETE FROM ${table} WHERE id IN (${ids.map(() => "?").join(", ")})`, ids);
  return Number(result && result.affectedRows) || 0;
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
  const removedSlugs = [];
  let mediaCandidates = [];
  let impactSnapshot = null;

  const deleted = await associationAudit.runAuditedAssociationChange(
    { entityType: "recruitment", entityId: id, action: "recruitment.permanent_delete", context },
    async (conn) => {
      const locked = await recruitmentRepository.findRecruitmentByIdForUpdate(conn, id);
      if (!locked) return null;

      const [eventRows] = await conn.query(
        `SELECT id FROM recruitment_events WHERE recruitment_id = ? ORDER BY id FOR UPDATE`,
        [id]
      );
      const lockedEventIds = (eventRows || []).map((r) => Number(r.id));

      impactSnapshot = await collectImpact(conn, id);
      mediaCandidates = await gatherMediaCandidates(conn, id, lockedEventIds);
      const pages = await lockAndListPages(conn, id);

      // FK order: workspaces → page_versions → drafts → pages → reviews/updates unlink → events → recruitment
      let workspacesDeleted = 0;
      if (await tableExists(conn, "recruitment_update_workspaces")) {
        let wsSql = `SELECT id FROM recruitment_update_workspaces WHERE recruitment_id = ?`;
        const wsParams = [id];
        if (lockedEventIds.length) {
          wsSql += ` OR recruitment_event_id IN (${lockedEventIds.map(() => "?").join(", ")})`;
          wsParams.push(...lockedEventIds);
        }
        wsSql += " ORDER BY id FOR UPDATE";
        const [ws] = await conn.query(wsSql, wsParams);
        workspacesDeleted = await deleteRowsByIds(
          conn,
          "recruitment_update_workspaces",
          (ws || []).map((r) => Number(r.id))
        );
      }

      let pageVersionsDeleted = 0;
      if (await tableExists(conn, "page_versions")) {
        const pageIds = pages.map((p) => Number(p.id));
        try {
          if (pageIds.length) {
            const [result] = await conn.query(
              `DELETE FROM page_versions WHERE recruitment_id = ? OR page_id IN (${pageIds.map(() => "?").join(", ")})`,
              [id, ...pageIds]
            );
            pageVersionsDeleted = Number(result && result.affectedRows) || 0;
          } else {
            const [result] = await conn.query(`DELETE FROM page_versions WHERE recruitment_id = ?`, [id]);
            pageVersionsDeleted = Number(result && result.affectedRows) || 0;
          }
        } catch (err) {
          if (err && (String(err.message || "").includes("immutable") || err.sqlState === "45000")) {
            throw httpError(
              409,
              "page_versions_immutable",
              "Page version history is locked by an immutability trigger, so this recruitment cannot be permanently deleted here. Nothing was deleted."
            );
          }
          throw err;
        }
      }

      let draftsDeleted = 0;
      if (await tableExists(conn, "generator_drafts")) {
        const where = ["recruitment_id = ?"];
        const params = [id];
        if (lockedEventIds.length) {
          where.push(`recruitment_event_id IN (${lockedEventIds.map(() => "?").join(", ")})`);
          params.push(...lockedEventIds);
        }
        const [draftRows] = await conn.query(`SELECT id, status FROM generator_drafts WHERE ${where.join(" OR ")} ORDER BY id FOR UPDATE`, params);
        const draftIds = (draftRows || []).map((r) => Number(r.id));
        try {
          draftsDeleted = await deleteRowsByIds(conn, "generator_drafts", draftIds);
        } catch (err) {
          if (err && (String(err.message || "").includes("immutable") || String(err.message || "").includes("published") || err.sqlState === "45000")) {
            throw httpError(
              409,
              "published_draft_immutable",
              "A published Generator draft for this recruitment is locked by an immutability trigger, so permanent delete is refused. Nothing was deleted."
            );
          }
          throw err;
        }
      }

      let pagesDeleted = 0;
      for (const page of pages) {
        const [result] = await conn.query(`DELETE FROM pages WHERE id = ? AND recruitment_id = ?`, [page.id, id]);
        if (result && result.affectedRows) {
          pagesDeleted += 1;
          if (page.slug) removedSlugs.push(String(page.slug));
        }
      }
      // Also delete pages linked only by event id (orphan binding) that still have recruitment_id matching
      // — already covered. Event-only links with recruitment_id set to this id are in `pages`.

      if (await tableExists(conn, "recruitment_review_queue")) {
        const where = ["recruitment_id = ?"];
        const params = [id];
        if (lockedEventIds.length) {
          where.push(`recruitment_event_id IN (${lockedEventIds.map(() => "?").join(", ")})`);
          params.push(...lockedEventIds);
        }
        const [reviewRows] = await conn.query(`SELECT id FROM recruitment_review_queue WHERE ${where.join(" OR ")} ORDER BY id FOR UPDATE`, params);
        await deleteRowsByIds(
          conn,
          "recruitment_review_queue",
          (reviewRows || []).map((r) => Number(r.id))
        );
      }

      if (await tableExists(conn, "updates")) {
        const where = ["recruitment_id = ?"];
        const params = [id];
        if (lockedEventIds.length) {
          where.push(`recruitment_event_id IN (${lockedEventIds.map(() => "?").join(", ")})`);
          params.push(...lockedEventIds);
        }
        await conn.query(`UPDATE updates SET recruitment_id = NULL, recruitment_event_id = NULL WHERE ${where.join(" OR ")}`, params);
      }

      let eventsDeleted = 0;
      if (lockedEventIds.length) {
        const [result] = await conn.query(`DELETE FROM recruitment_events WHERE recruitment_id = ?`, [id]);
        eventsDeleted = Number(result && result.affectedRows) || 0;
      }

      const row = await recruitmentRepository.deleteRecruitmentById(id, conn);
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
            workspacesDeleted,
            pageVersionsDeleted,
            draftsDeleted,
            pagesDeleted,
            eventsDeleted,
            htmlFilesQueued: removedSlugs.length
          }
        }
      });

      // Remove public HTML while locks are held (same pattern as take-offline / standalone purge).
      for (const slug of removedSlugs) {
        try {
          await fileService.unlink(jobsFilePath(slug));
        } catch (err) {
          if (err && err.code !== "ENOENT") {
            throw httpError(500, "page_html_file_failed", `Public file /${slug} could not be removed, so the delete was rolled back.`);
          }
        }
      }

      return { row, impact: impactSnapshot, pagesDeleted, draftsDeleted, eventsDeleted, workspacesDeleted, pageVersionsDeleted };
    }
  );

  if (!deleted) throw httpError(404, "recruitment_not_found", `Recruitment #${id} was not found.`);

  await SoftDeleteService.recordPermanentDelete({
    entityType: "recruitment",
    entityId: id,
    deletedBy: context.actor
  }).catch(() => {});

  // Side stores only after commit (same as bulk delete).
  try {
    require("../repositories/recruitmentOpsMetadata.repository").removeAssignment(id);
  } catch {
    /* optional */
  }
  try {
    require("../repositories/editorialReview.repository").deleteReview(id);
  } catch {
    /* optional */
  }
  try {
    require("../repositories/sharedPreview.repository").deletePreviewRecord(id);
  } catch {
    /* optional */
  }

  await pruneUnreferencedPdfs(mediaCandidates);

  if (removedSlugs.length) {
    try {
      const { invalidatePageCaches } = require("./cache.services");
      await invalidatePageCaches(removedSlugs);
    } catch {
      /* non-blocking */
    }
    setImmediate(() => {
      require("../lib/sitemapGenerator")
        .writeSitemapFile(db)
        .catch(() => {});
    });
  }

  return {
    recruitmentId: id,
    title: deleted.row.title || null,
    dependentsRemoved: deleted.impact,
    effects: {
      pagesDeleted: deleted.pagesDeleted,
      draftsDeleted: deleted.draftsDeleted,
      eventsDeleted: deleted.eventsDeleted,
      workspacesDeleted: deleted.workspacesDeleted,
      pageVersionsDeleted: deleted.pageVersionsDeleted,
      htmlFilesRemoved: removedSlugs.length
    }
  };
}

async function pruneUnreferencedPdfs(urls) {
  for (const publicUrl of urls || []) {
    try {
      const usages = await mediaService.findMediaUsage(publicUrl, { includeTrash: true, includeVersions: true });
      if (usages.length) continue;
      const fileName = path.basename(publicUrl);
      const diskPath = path.join(mediaService.uploadsRoot, "pdf", fileName);
      await fileService.unlink(diskPath).catch((err) => {
        if (err && err.code !== "ENOENT") throw err;
      });
      await mediaService.deleteMeta("pdf", fileName).catch(() => {});
    } catch {
      /* never fail the delete because a shared file could not be pruned */
    }
  }
}

module.exports = {
  getDeleteCheck,
  permanentDelete,
  DELETE_REASON_MIN
};
