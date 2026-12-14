"use strict";

/**
 * Recruitment Manager → Standalone Pages: Move to Trash, Restore and Delete permanently.
 *
 * Each action is one transaction under the page row lock with the full, strict ownership
 * classification (pageOwnership.lockStandaloneMutable: binding, recruitment history and Standalone
 * decision as locking reads), so a bind, unbind, publish or history row that commits after the
 * pre-check is either seen or waits until this action has committed. Recruitment, orphan, former
 * recruitment and unresolved pages are refused; the SQL keeps `recruitment_id IS NULL` as well.
 *
 * The public HTML file (served straight from disk by nginx and /:slug) is changed while the lock is
 * held, right before commit, so row and file agree for whoever takes the lock next. A deadlock is
 * retried; a lock wait timeout answers "busy". Nothing is changed when any step fails.
 */

const path = require("path");
const db = require("../config/db");
const pageRepository = require("../repositories/page.repository");
const pageOwnership = require("./pageOwnership.service");
const publishTransaction = require("./recruitmentPublishTransaction.service");
const associationAudit = require("./associationAudit.service");
const pipeline = require("../../generator/pipeline/generatePage");
const fileService = require("./file.service");
const { isValidFilesystemSlug } = require("../lib/safeFilesystemPath");

const MAX_ATTEMPTS = 3;
const DEADLOCK = "ER_LOCK_DEADLOCK";
const LOCK_WAIT = "ER_LOCK_WAIT_TIMEOUT";

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function jobsFilePath(slug) {
  return path.join(pipeline.JOBS_DIR || path.join(process.cwd(), "generated", "jobs"), `${slug}.html`);
}

async function removeJobsFile(slug) {
  try {
    await fileService.unlink(jobsFilePath(slug));
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * steps.write(conn, locked) → plan (DB statements only; may be retried on deadlock)
 * steps.file(locked, plan)   → the file change, before commit (a failure rolls the row back)
 * steps.undoFile(locked, plan) → best effort when the commit itself fails after the file change
 */
async function runLocked(slug, action, steps) {
  const requested = String(slug || "").trim();
  const row = requested ? await pageRepository.findRowBySlug(requested) : null;
  if (!row) throw httpError(404, "page_not_found", "Page not found");
  const storedSlug = String(row.slug || "");
  if (!isValidFilesystemSlug(storedSlug)) throw httpError(409, "page_slug_unsafe", "This page's slug is not a safe file name. Nothing was changed.");
  // Cheap pre-check (no locks) so refused pages never open a write transaction.
  if (steps.precheck) await steps.precheck(row);
  await pageOwnership.assertStandaloneMutable(row, action);

  for (let attempt = 1; ; attempt += 1) {
    const conn = await db.getConnection();
    let phase = "db";
    let locked = null;
    let plan = null;
    try {
      await conn.beginTransaction();
      ({ row: locked } = await pageOwnership.lockStandaloneMutable(conn, row.id, action));
      if (String(locked.slug || "") !== storedSlug)
        throw httpError(409, "page_state_changed", "The page was renamed meanwhile. Reload; nothing was changed.");
      plan = await steps.write(conn, locked);
      phase = "file";
      await steps.file(locked, plan);
      phase = "commit";
      await conn.commit();
      return { row: locked, plan };
    } catch (err) {
      await conn.rollback().catch(() => {});
      if (phase === "commit" && steps.undoFile) await steps.undoFile(locked, plan).catch(() => {});
      const code = err && err.code;
      if (phase === "db" && code === DEADLOCK && attempt < MAX_ATTEMPTS) {
        await sleep(15 * attempt + Math.floor(Math.random() * 25));
        continue;
      }
      if (code === DEADLOCK || code === LOCK_WAIT)
        throw httpError(409, "page_busy", "The page is being changed by another action. Retry in a moment; nothing was changed.");
      if (phase === "file" && !(err && err.statusCode))
        throw httpError(500, "page_html_file_failed", "The public HTML file could not be updated, so the change was rolled back. Nothing was changed.");
      if (phase === "commit") throw httpError(500, "page_commit_failed", "The change could not be committed; the public HTML file was put back. Nothing was changed.");
      throw err;
    } finally {
      conn.release();
    }
  }
}

/** Live standalone page → Trash: row flag and public file change together under the row lock. */
async function moveToTrash(slug) {
  const out = await runLocked(slug, "trash", {
    precheck(row) {
      if (Number(row.deleted) === 1) throw httpError(409, "page_already_in_trash", "This page is already in Trash.");
    },
    async write(conn, locked) {
      if (Number(locked.deleted) === 1) throw httpError(409, "page_already_in_trash", "This page is already in Trash.");
      const result = await pageRepository.softDeleteStandaloneById(locked.id, conn);
      if (!result || !result.affectedRows) throw httpError(409, "page_state_changed", "The page changed meanwhile. Reload; nothing was changed.");
      return {};
    },
    file: (locked) => removeJobsFile(String(locked.slug)),
    undoFile: (locked) =>
      locked && locked.content != null && String(locked.content).trim() ? pipeline.writeJobHtmlFileAtomic(String(locked.slug), String(locked.content)) : null
  });
  return { slug: String(out.row.slug) };
}

const REBUILD_SOURCE_COLUMNS = ["title", "raw_text", "status", "category", "post_name", "total_posts", "advertisement_no"];

function storedHtmlOf(row) {
  return row && row.content != null && String(row.content).trim() ? String(row.content) : null;
}

/**
 * Trash → live with exactly the stored HTML (pages.content). Only a row without stored HTML is
 * rebuilt from its source text (`rebuild(row)`, before the lock), and only if the source columns
 * are still the ones it was built from.
 */
async function restore(slug, { rebuild } = {}) {
  let rebuiltHtml = null;
  let sourceRow = null;
  const out = await runLocked(slug, "restore", {
    async precheck(row) {
      if (Number(row.deleted) !== 1) throw httpError(409, "page_not_in_trash", "This page is live; only pages in Trash can be restored.");
      sourceRow = row;
      if (!storedHtmlOf(row)) {
        if (typeof rebuild !== "function") throw httpError(409, "page_content_missing", "This page has no stored HTML. Nothing was changed.");
        rebuiltHtml = await rebuild(row);
      }
    },
    async write(conn, locked) {
      if (Number(locked.deleted) !== 1) throw httpError(409, "page_not_in_trash", "This page is live; only pages in Trash can be restored.");
      const stored = storedHtmlOf(locked);
      let content = null;
      if (!stored) {
        const sameSource = rebuiltHtml != null && REBUILD_SOURCE_COLUMNS.every((c) => String(locked[c] ?? "") === String(sourceRow[c] ?? ""));
        if (!sameSource) throw httpError(409, "page_state_changed", "The page changed meanwhile. Reload; nothing was changed.");
        content = rebuiltHtml;
      }
      const result = await pageRepository.restoreStandalonePageById(locked.id, { content }, conn);
      if (!result || !result.affectedRows) throw httpError(409, "page_state_changed", "The page changed meanwhile. Reload; nothing was changed.");
      return { html: content || stored, rebuilt: content != null };
    },
    file: (locked, plan) => pipeline.writeJobHtmlFileAtomic(String(locked.slug), plan.html),
    undoFile: (locked) => removeJobsFile(String(locked.slug))
  });
  return { slug: String(out.row.slug), htmlSource: out.plan.rebuilt ? "rebuilt_from_source_text" : "stored_published_html", htmlWritten: true };
}

/**
 * Trash → gone. The row's last HTML and source text are kept first as an immutable page version
 * (pre_permanent_delete) and the delete is audited in the same transaction; without the version
 * store or the audit table nothing is deleted. page_versions, audit rows and the Standalone
 * decision have no foreign key to pages, so the page's history outlives the row.
 */
async function permanentDelete(slug, { audit } = {}) {
  const context = { ...(audit || {}), workflow: "standalone_pages.permanent_delete" };
  if (!context.actor) throw httpError(401, "actor_required", "An authenticated admin is required.");
  const out = await runLocked(slug, "permanent_delete", {
    precheck(row) {
      if (Number(row.deleted) !== 1)
        throw httpError(409, "page_not_in_trash", "This page is live. Move it to Trash first; only pages in Trash can be deleted permanently.");
    },
    async write(conn, locked) {
      const decision = require("./deleteDependency.service").inspectStandalonePage(locked);
      if (!decision.allowed) {
        const first = decision.blockers[0];
        throw httpError(409, first.code || "page_not_in_trash", decision.message, {
          blockers: decision.blockers,
          recommendedAction: decision.recommendedAction
        });
      }
      if (Number(locked.deleted) !== 1)
        throw httpError(409, "page_not_in_trash", "This page is live. Move it to Trash first; only pages in Trash can be deleted permanently.");
      let snapshot;
      try {
        snapshot = await publishTransaction.snapshotPageBeforeUpdate(conn, {
          previousRow: locked,
          required: true,
          reason: "pre_permanent_delete",
          actor: context.actor,
          changeSummary: "Standalone Pages → Trash → Delete permanently (last HTML kept)"
        });
      } catch (err) {
        if (err && err.code === "page_version_store_unavailable")
          throw httpError(503, "version_store_unavailable", "The page's last HTML cannot be kept as a version (db/migrations/2026-11-04-recruitment-unified-publish.sql is not applied), so it is not deleted. Nothing was changed.");
        throw err;
      }
      try {
        await associationAudit.recordAssociationChange(conn, {
          entityType: "page",
          entityId: Number(locked.id),
          action: "page.standalone.permanent_delete",
          previous: { recruitmentId: null, recruitmentEventId: null },
          next: { recruitmentId: null, recruitmentEventId: null },
          reason: null,
          context,
          extra: {
            slug: locked.slug,
            title: locked.title || null,
            htmlSha256: locked.content ? pipeline.htmlSha256(String(locked.content)) : null,
            pageVersionId: snapshot && snapshot.versionId ? snapshot.versionId : null
          }
        });
      } catch (err) {
        if (err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146))
          throw httpError(503, "association_audit_unavailable", "The audit table is missing, so the permanent delete cannot be recorded. Nothing was changed.");
        throw err;
      }
      const result = await pageRepository.hardDeleteStandaloneById(locked.id, conn);
      if (!result || !result.affectedRows) throw httpError(409, "page_state_changed", "The page changed meanwhile. Reload; nothing was changed.");
      return { versionId: snapshot && snapshot.versionId ? snapshot.versionId : null };
    },
    file: (locked) => removeJobsFile(String(locked.slug))
  });
  return { slug: String(out.row.slug), versionId: out.plan.versionId };
}

module.exports = {
  MAX_ATTEMPTS,
  moveToTrash,
  restore,
  permanentDelete
};
