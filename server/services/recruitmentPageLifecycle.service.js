"use strict";

/**
 * Recruitment Details → Canonical Page: the one public page of a recruitment, including while it is
 * in Trash. This is the only place a recruitment page is taken offline, restored or has its HTML
 * file recovered; Standalone Pages refuse those actions for recruitment pages on the server.
 *
 * Take Offline and Restore never change the page content, slug, recruitment / event binding or
 * page_versions history — they flip pages.deleted under the recruitment and page row locks (the same
 * locks a stage start takes), refuse while a pending update could be published onto the page, and
 * commit with an audit row (automation_audit_log) that records the content hash.
 */

const path = require("path");
const pageRepository = require("../repositories/page.repository");
const recruitmentRepository = require("../repositories/recruitment.repository");
const recruitmentPageLinkRepository = require("../repositories/recruitmentPageLink.repository");
const workspaceRepo = require("../repositories/recruitmentUpdateWorkspace.repository");
const pageVersionRepo = require("../repositories/pageVersion.repository");
const ownershipRepo = require("../repositories/pageOwnership.repository");
const associationAudit = require("./associationAudit.service");
const pageHtmlRecovery = require("./pageHtmlRecovery.service");
const pipeline = require("../../generator/pipeline/generatePage");
const { contentSha256 } = require("../lib/recruitment/combinedUpdateDraft");

const STATUS = Object.freeze({
  LIVE: "live",
  IN_TRASH: "in_trash",
  NONE: "none",
  AMBIGUOUS: "ambiguous"
});

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function positiveId(value, field) {
  const n = Number(String(value ?? "").trim());
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, `invalid_${field}`, `${field} must be a positive integer`);
  return n;
}

function pageSummary(row) {
  if (!row) return null;
  const slug = String(row.slug);
  return {
    id: Number(row.id),
    slug,
    title: row.title || null,
    status: row.status || null,
    inTrash: Number(row.deleted) === 1,
    recruitmentId: row.recruitment_id != null ? Number(row.recruitment_id) : null,
    recruitmentEventId: row.recruitment_event_id != null ? Number(row.recruitment_event_id) : null,
    publicUrl: `/${slug}`,
    updatedAt: row.content_updated_at || row.updated_at || row.created_at || null
  };
}

function workspaceSummary(ws) {
  if (!ws) return null;
  return {
    id: Number(ws.id),
    status: ws.status,
    eventType: ws.eventType,
    draftId: ws.draftId != null ? Number(ws.draftId) : null,
    basePageId: ws.basePageId != null ? Number(ws.basePageId) : null,
    generatorHref: ws.draftId ? `/generator?draftId=${encodeURIComponent(ws.draftId)}` : null
  };
}

async function openUpdateOf(recruitmentId, { executor, forUpdate = false } = {}) {
  if (!(await workspaceRepo.tableExists(executor))) return null;
  return workspaceRepo.findOpenByRecruitmentId(recruitmentId, { ...(executor ? { executor } : {}), forUpdate });
}

/** Read-only state of the recruitment's canonical page, with what may be done to it now. */
async function getCanonicalPageState(recruitmentId) {
  const rid = positiveId(recruitmentId, "recruitment_id");
  const recruitment = await recruitmentRepository.getRecruitmentById(rid);
  if (!recruitment) throw httpError(404, "recruitment_not_found", "Recruitment not found");

  const pages = await recruitmentPageLinkRepository.listAllPagesByRecruitmentId(rid);
  const live = pages.filter((p) => Number(p.deleted) !== 1);
  const trashed = pages.filter((p) => Number(p.deleted) === 1);
  let status = STATUS.NONE;
  let page = null;
  if (live.length > 1 || (!live.length && trashed.length > 1)) status = STATUS.AMBIGUOUS;
  else if (live.length === 1) {
    status = STATUS.LIVE;
    page = live[0];
  } else if (trashed.length === 1) {
    status = STATUS.IN_TRASH;
    page = trashed[0];
  }

  const open = workspaceSummary(await openUpdateOf(rid));
  const versionStoreReady = await pageVersionRepo.tableExists();
  let versions = { count: 0, latest: null };
  if (page && versionStoreReady) {
    const list = await pageVersionRepo.listByPageId(Number(page.id), { limit: 200 });
    versions = { count: list.length, latest: list[0] || null };
  }

  let html = null;
  if (status === STATUS.LIVE) {
    try {
      const inspected = await pageHtmlRecovery.inspectPageHtml(page.slug);
      html = { state: inspected.state, recoveryNeeded: inspected.recoveryNeeded, expectedContentSha256: inspected.expectedContentSha256 };
    } catch (err) {
      html = { state: "unknown", recoveryNeeded: false, error: err && err.code ? err.code : "html_status_unavailable" };
    }
  }

  const recruitmentClosed = !recruitment.lifecycle_state || String(recruitment.lifecycle_state).toLowerCase() === "closed";
  const takeOffline =
    status !== STATUS.LIVE
      ? { allowed: false, reason: "The page is not live." }
      : !recruitmentClosed
        ? { allowed: false, reason: "Close the recruitment before taking its canonical page offline." }
        : open
          ? { allowed: false, reason: `Pending update #${open.id} (${open.eventType}) would publish onto this page. Publish or discard it first.` }
          : { allowed: true };
  const restore =
    status !== STATUS.IN_TRASH
      ? { allowed: false, reason: status === STATUS.LIVE ? "The page is live." : "No page of this recruitment is in Trash." }
      : open && open.basePageId !== Number(page.id)
        ? { allowed: false, reason: `Pending update #${open.id} was started for ${open.basePageId ? `page #${open.basePageId}` : "a new page"}. Discard it first.` }
        : { allowed: true };

  return {
    recruitmentId: rid,
    recruitmentTitle: recruitment.title || null,
    status,
    page: pageSummary(page),
    livePages: live.map(pageSummary),
    trashedPages: trashed.map(pageSummary),
    openUpdate: open,
    versionStoreReady,
    versions,
    html,
    actions: {
      takeOffline,
      restore,
      permanentDelete: require("./deleteDependency.service").inspectCanonicalPage(page && page.id),
      htmlRecovery: { allowed: Boolean(html && html.recoveryNeeded) }
    }
  };
}

function requireConfirmedReason({ confirm, reason }) {
  if (confirm !== true) throw httpError(400, "confirmation_required", "Explicit confirmation is required (confirm: true).");
  return associationAudit.normalizeReason(reason, { required: true });
}

function requireActorContext(audit, workflow) {
  const context = { ...(audit || {}), workflow };
  if (!context.actor) throw httpError(401, "actor_required", "An authenticated admin is required.");
  return context;
}

async function lockCanonicalPage(conn, rid, pid) {
  if (!(await recruitmentRepository.findRecruitmentByIdForUpdate(conn, rid))) throw httpError(404, "recruitment_not_found", "Recruitment not found");
  const page = await ownershipRepo.lockPageById(conn, pid);
  if (!page || page.recruitment_id == null || Number(page.recruitment_id) !== rid)
    throw httpError(409, "page_not_recruitment_canonical", `Page #${pid} is not the canonical page of recruitment #${rid}. Reload Recruitment Details. Nothing was changed.`);
  return page;
}

function jobsFilePath(slug) {
  return path.join(pipeline.JOBS_DIR || path.join(process.cwd(), "generated", "jobs"), `${slug}.html`);
}

async function afterVisibilityChange(slug, reason) {
  const { invalidatePageCaches } = require("./cache.services");
  await invalidatePageCaches([slug]).catch(() => {});
  const eventType = /offline|trash|unpublish/i.test(String(reason || "")) ? "unpublished" : "published";
  require("./sitemapRefresh.service").requestSitemapRefresh(reason, {
    eventType,
    slug,
    pageKind: "recruitment",
    notifyGoogle: true
  });
  return reason;
}

/** Take the live canonical page off the public site (to Trash) — content, slug, binding and history are kept. */
async function takeOffline(recruitmentId, { pageId, reason, confirm, audit } = {}) {
  const rid = positiveId(recruitmentId, "recruitment_id");
  const pid = positiveId(pageId, "page_id");
  const text = requireConfirmedReason({ confirm, reason });
  const context = requireActorContext(audit, "recruitment_detail.take_offline");

  let fileRemovedFrom = null;
  let page;
  try {
    page = await associationAudit.runAuditedAssociationChange(
      { entityType: "page", entityId: pid, action: "page.recruitment.take_offline", context },
      async (conn) => {
        const lockedRecruitment = await recruitmentRepository.findRecruitmentByIdForUpdate(conn, rid);
        if (!lockedRecruitment) throw httpError(404, "recruitment_not_found", "Recruitment not found");
        if (lockedRecruitment.lifecycle_state && String(lockedRecruitment.lifecycle_state).toLowerCase() !== "closed") {
          throw httpError(409, "recruitment_not_closed", "Close the recruitment before taking its canonical page offline. Nothing was changed.");
        }
        const locked = await lockCanonicalPage(conn, rid, pid);
        if (Number(locked.deleted) === 1) throw httpError(409, "page_already_in_trash", `/${locked.slug} is already offline (in Trash).`);
        const open = await openUpdateOf(rid, { executor: conn, forUpdate: true });
        if (open)
          throw httpError(
            409,
            "pending_update_open",
            `Pending update #${open.id} (${open.eventType}) would publish onto /${locked.slug}. Publish or discard it before taking the page offline. Nothing was changed.`,
            { pendingUpdate: workspaceSummary(open) }
          );
        if (!(await pageRepository.takeRecruitmentPageOffline(conn, pid, rid)))
          throw httpError(409, "page_state_changed", "The page changed meanwhile. Reload; nothing was changed.");
        const association = associationAudit.associationOf(locked);
        await associationAudit.recordAssociationChange(conn, {
          entityType: "page",
          entityId: pid,
          action: "page.recruitment.take_offline",
          previous: association,
          next: association,
          reason: text,
          context,
          extra: { slug: locked.slug, htmlSha256: locked.content ? pipeline.htmlSha256(String(locked.content)) : null, rawTextSha256: contentSha256(locked.raw_text || "") }
        });
        // The public file goes while the locks are held (nginx and /:slug serve it straight from
        // disk), so a Restore waiting for the row can never have its file removed afterwards.
        await removeJobsFile(String(locked.slug));
        fileRemovedFrom = locked;
        return locked;
      }
    );
  } catch (err) {
    // Only the commit can fail after the file was removed: the page is still live, put it back.
    if (fileRemovedFrom && fileRemovedFrom.content != null && String(fileRemovedFrom.content).trim())
      await pipeline.writeJobHtmlFileAtomic(String(fileRemovedFrom.slug), String(fileRemovedFrom.content)).catch(() => {});
    throw err;
  }

  await afterVisibilityChange(String(page.slug), "take offline");
  return getCanonicalPageState(rid);
}

async function removeJobsFile(slug) {
  const fileService = require("./file.service");
  try {
    await fileService.unlink(jobsFilePath(slug));
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw httpError(500, "page_html_file_failed", `The public file of /${slug} could not be removed, so the page stays live. Nothing was changed.`);
  }
}

/**
 * Bring the canonical page back from Trash with exactly the HTML it had (pages.content). Refused when
 * another live page is bound to the recruitment, when its stage event no longer belongs to the
 * recruitment, when it has no stored HTML, or while a pending update targets a different page.
 */
async function restore(recruitmentId, { pageId, reason, confirm, audit } = {}) {
  const rid = positiveId(recruitmentId, "recruitment_id");
  const pid = positiveId(pageId, "page_id");
  const text = requireConfirmedReason({ confirm, reason });
  const context = requireActorContext(audit, "recruitment_detail.restore");

  let fileWrittenFor = null;
  let page;
  try {
    page = await associationAudit.runAuditedAssociationChange(
      { entityType: "page", entityId: pid, action: "page.recruitment.restore", context },
      async (conn) => {
        const locked = await lockCanonicalPage(conn, rid, pid);
        if (Number(locked.deleted) !== 1) throw httpError(409, "page_not_in_trash", `/${locked.slug} is live; only a page in Trash can be restored.`);
        if (locked.content == null || !String(locked.content).trim())
          throw httpError(
            409,
            "page_content_missing",
            `/${locked.slug} has no stored published HTML, so it is not restored as-is. Republish it through Add Stage (Combined Update Draft). Nothing was changed.`
          );
        const others = (await recruitmentPageLinkRepository.findOtherRecruitmentPagesForUpdate(conn, rid, pid)).filter((p) => Number(p.deleted) !== 1);
        if (others.length)
          throw httpError(
            409,
            "canonical_page_conflict",
            `Recruitment #${rid} already has the live page /${others[0].slug}. Restoring /${locked.slug} would create a second public page. Nothing was changed.`
          );
        if (locked.recruitment_event_id != null) {
          const [evRows] = await conn.query("SELECT id, recruitment_id FROM recruitment_events WHERE id = ? LIMIT 1 FOR UPDATE", [locked.recruitment_event_id]);
          const ev = Array.isArray(evRows) ? evRows[0] : null;
          if (!ev || Number(ev.recruitment_id) !== rid)
            throw httpError(
              409,
              "page_event_binding_invalid",
              `/${locked.slug} is bound to stage event #${locked.recruitment_event_id}, which does not belong to recruitment #${rid}. Repair the binding first. Nothing was changed.`
            );
        }
        const open = await openUpdateOf(rid, { executor: conn, forUpdate: true });
        if (open && Number(open.basePageId) !== pid)
          throw httpError(
            409,
            "pending_update_conflict",
            `Pending update #${open.id} was started for ${open.basePageId ? `page #${open.basePageId}` : "a new page"}. Discard it before restoring /${locked.slug}. Nothing was changed.`,
            { pendingUpdate: workspaceSummary(open) }
          );
        if (!(await pageRepository.restoreRecruitmentPage(conn, pid, rid)))
          throw httpError(409, "page_state_changed", "The page changed meanwhile. Reload; nothing was changed.");
        const association = associationAudit.associationOf(locked);
        await associationAudit.recordAssociationChange(conn, {
          entityType: "page",
          entityId: pid,
          action: "page.recruitment.restore",
          previous: association,
          next: association,
          reason: text,
          context,
          extra: { slug: locked.slug, htmlSha256: pipeline.htmlSha256(String(locked.content)), rawTextSha256: contentSha256(locked.raw_text || ""), contentChanged: false }
        });
        // The stored HTML goes back on disk while the locks are held; if it cannot be written the
        // page stays in Trash (a live row without its public file is never committed).
        try {
          await pipeline.writeJobHtmlFileAtomic(String(locked.slug), String(locked.content));
        } catch {
          throw httpError(500, "page_html_write_failed", `The public file of /${locked.slug} could not be written, so the page stays in Trash. Nothing was changed.`);
        }
        fileWrittenFor = locked;
        return locked;
      }
    );
  } catch (err) {
    // Only the commit can fail after the file was written: the page is still in Trash, remove it.
    if (fileWrittenFor) await removeJobsFile(String(fileWrittenFor.slug)).catch(() => {});
    throw err;
  }

  await afterVisibilityChange(String(page.slug), "restore");
  const state = await getCanonicalPageState(rid);
  return { ...state, restore: { htmlWritten: true } };
}

/** Rewrite the generated file of the live canonical page from its committed row (never the DB). */
async function recoverHtml(recruitmentId, { pageId, expectedContentSha256 } = {}) {
  const rid = positiveId(recruitmentId, "recruitment_id");
  const pid = positiveId(pageId, "page_id");
  const pages = await recruitmentPageLinkRepository.listAllPagesByRecruitmentId(rid);
  const page = pages.find((p) => Number(p.id) === pid);
  if (!page) throw httpError(409, "page_not_recruitment_canonical", `Page #${pid} is not the canonical page of recruitment #${rid}.`);
  if (Number(page.deleted) === 1) throw httpError(409, "page_deleted", "The page is in Trash. Restore it first; recovery does not publish an offline page.");
  const recovered = await pageHtmlRecovery.recoverPageHtml(page.slug, { expectedContentSha256 });
  require("./sitemapRefresh.service").requestSitemapRefresh("recruitment_html_recovery", {
    eventType: "updated",
    slug: page.slug,
    pageKind: "recruitment",
    notifyGoogle: true
  });
  return recovered;
}

module.exports = {
  STATUS,
  getCanonicalPageState,
  takeOffline,
  restore,
  recoverHtml
};
