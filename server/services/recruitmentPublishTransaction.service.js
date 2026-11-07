"use strict";

/**
 * Recruitment-bound Manual Publish steps that run INSIDE the page transaction of generatePage, so
 * the page write, the previous-content snapshot, the stage change, the page ↔ recruitment linkage,
 * the recruitment lifecycle projection and the update workspace commit or roll back together.
 *
 * Every refusal is thrown as a `publishStep` error (statusCode + code); the caller rolls back and
 * answers with it. Nothing here commits, publishes HTML or touches files.
 */

const workspaceRepo = require("../repositories/recruitmentUpdateWorkspace.repository");
const pageVersionRepo = require("../repositories/pageVersion.repository");
const recruitmentPageLinkRepository = require("../repositories/recruitmentPageLink.repository");
const associationAudit = require("./associationAudit.service");
const { contentSha256 } = require("../lib/recruitment/combinedUpdateDraft");
const { eventTypeLabel } = require("../lib/recruitment/stageCompatibility");
const { normalizeEventType } = require("../lib/recruitment/lifecycleSafety");

function stepError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.publishStep = true;
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function fail(httpStatus, code, message, extra = {}) {
  return { ok: false, httpStatus, code, message, ...extra };
}

function idOrNull(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function affected(result) {
  return result && typeof result.affectedRows === "number" ? result.affectedRows : null;
}

function workspaceSummary(ws) {
  return ws
    ? {
        id: ws.id,
        status: ws.status,
        eventType: ws.eventType,
        draftId: ws.draftId,
        recruitmentHref: `/admin/recruitments?recruitment_id=${ws.recruitmentId}`,
        generatorHref: ws.draftId ? `/generator?draftId=${ws.draftId}` : null
      }
    : null;
}

function checkWorkspace(ws, { draftId, recruitmentId, recruitmentEventId }) {
  if (draftId != null && ws.draftId !== idOrNull(draftId))
    return fail(
      409,
      "update_workspace_draft_mismatch",
      `Update #${ws.id} belongs to draft #${ws.draftId ?? "none"}, not to draft #${draftId}. Nothing was published.`,
      { pendingUpdate: workspaceSummary(ws) }
    );
  if (!ws.open)
    return fail(
      409,
      "update_workspace_closed",
      `Draft #${draftId} belongs to update #${ws.id}, which was ${ws.status}. It cannot be published. Start a new stage update from Recruitment Detail. Nothing was published.`,
      { pendingUpdate: workspaceSummary(ws) }
    );
  if (ws.recruitmentId !== idOrNull(recruitmentId) || (ws.recruitmentEventId || null) !== (idOrNull(recruitmentEventId) || null))
    return fail(
      409,
      "update_workspace_binding_mismatch",
      `Draft #${draftId} no longer matches its update #${ws.id} (recruitment #${ws.recruitmentId}, stage event #${ws.recruitmentEventId}). Nothing was published.`,
      { pendingUpdate: workspaceSummary(ws) }
    );
  return { ok: true };
}

function storeUnavailable() {
  return fail(
    503,
    "update_workspace_store_unavailable",
    "Recruitment updates are published only from a Combined Update Draft, and the update store (db/migrations/2026-11-04-recruitment-unified-publish.sql) is not applied. Nothing was published."
  );
}

function workspaceRequired(draftId, rid) {
  return fail(
    409,
    "update_workspace_required",
    `Draft #${draftId} is bound to recruitment #${rid} but is not a recruitment update (it has no update workspace). Binding a draft to a recruitment or a stage event does not make it publishable: start the stage from Recruitment Detail → Add Stage, or use “Bind stage” / “Register as recruitment update” in the Generator. Nothing was published.`,
    { recruitmentDetailHref: `/admin/recruitments?recruitment_id=${rid}` }
  );
}

/** undefined = not sent; null = invalid; number otherwise. */
function requestedId(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const s = String(value).trim();
  return /^\d{1,12}$/.test(s) && Number(s) > 0 ? Number(s) : null;
}

/**
 * Before the transaction. Every recruitment-bound publish needs the draft's own update workspace,
 * open and matching the draft's stored binding; the workspace is found from the draft on the
 * server, a workspace id sent by the client is only compared with it. A draft without a recruitment
 * publishes without a workspace (non-recruitment pages) unless it belongs to one.
 */
async function evaluateWorkspaceForPublish({ draftId = null, recruitmentId = null, recruitmentEventId = null, requestedWorkspaceId } = {}) {
  const rid = idOrNull(recruitmentId);
  const requested = requestedId(requestedWorkspaceId);
  if (requested === null) return fail(400, "invalid_update_workspace_id", "updateWorkspaceId must be a positive integer. Nothing was published.");
  if (!(await workspaceRepo.tableExists())) {
    if (rid || requested !== undefined) return storeUnavailable();
    return { ok: true, workspace: null, storeReady: false };
  }
  const ws = draftId ? await workspaceRepo.findByDraftId(draftId) : null;
  if (requested !== undefined && (!ws || ws.id !== requested))
    return fail(
      409,
      "update_workspace_mismatch",
      `The request names update #${requested}, but draft #${draftId} ${ws ? `belongs to update #${ws.id}` : "belongs to no update"}. The update is taken from the draft on the server. Nothing was published.`,
      ws ? { pendingUpdate: workspaceSummary(ws) } : {}
    );
  if (ws) {
    const check = checkWorkspace(ws, { draftId, recruitmentId, recruitmentEventId });
    return check.ok ? { ok: true, workspace: ws, storeReady: true } : check;
  }
  if (rid) {
    const eid = idOrNull(recruitmentEventId);
    const owner = eid ? await workspaceRepo.findByEventId(eid) : null;
    if (owner)
      return fail(
        409,
        "update_workspace_draft_mismatch",
        `Stage event #${eid} belongs to update #${owner.id} (draft #${owner.draftId ?? "none"}, ${owner.status}), not to draft #${draftId}. Nothing was published.`,
        { pendingUpdate: workspaceSummary(owner) }
      );
    const open = await workspaceRepo.findOpenByRecruitmentId(rid);
    if (open)
      return fail(
        409,
        "other_pending_update_exists",
        `Recruitment #${rid} has a pending ${eventTypeLabel(open.eventType)} update (#${open.id}, draft #${open.draftId}). Publish or discard that update first, so two updates never overwrite each other. Nothing was published.`,
        { pendingUpdate: workspaceSummary(open) }
      );
    return workspaceRequired(draftId, rid);
  }
  return { ok: true, workspace: null, storeReady: true };
}

/**
 * Inside the transaction (page row and stage event already locked by the caller): lock the
 * workspace and re-check it — still open, still this draft's, same recruitment / event / page, the
 * event still pending and of the workspace's stage, and the live page unchanged since the update
 * started (otherwise publishing would overwrite someone else's published change). A
 * recruitment-bound publish without a workspace is refused here as well (fail closed).
 */
async function lockWorkspaceForPublish(conn, { workspace, storeReady = true, draftId = null, recruitmentId = null, recruitmentEventId = null, pageRow = null, lockedEvent } = {}) {
  if (!workspace) {
    const rid = idOrNull(recruitmentId);
    if (rid && !storeReady) {
      const err = storeUnavailable();
      throw stepError(err.httpStatus, err.code, err.message);
    }
    if (storeReady && rid) {
      const open = await workspaceRepo.findOpenByRecruitmentId(rid, { executor: conn, forUpdate: true });
      if (open && open.draftId !== idOrNull(draftId))
        throw stepError(409, "other_pending_update_exists", `Recruitment #${rid} has a pending update (#${open.id}). Nothing was published.`, {
          pendingUpdate: workspaceSummary(open)
        });
      const err = workspaceRequired(draftId, rid);
      throw stepError(err.httpStatus, err.code, err.message);
    }
    return { workspace: null };
  }
  const ws = await workspaceRepo.findById(workspace.id, { executor: conn, forUpdate: true });
  if (!ws) throw stepError(409, "update_workspace_closed", `Update #${workspace.id} no longer exists. Nothing was published.`);
  const check = checkWorkspace(ws, { draftId, recruitmentId, recruitmentEventId });
  if (!check.ok) throw stepError(check.httpStatus, check.code, check.message, { pendingUpdate: check.pendingUpdate });
  if (lockedEvent !== undefined) {
    if (!lockedEvent || idOrNull(lockedEvent.id) !== ws.recruitmentEventId)
      throw stepError(409, "update_workspace_binding_mismatch", `Update #${ws.id}'s stage event #${ws.recruitmentEventId} could not be locked. Nothing was published.`);
    if (normalizeEventType(lockedEvent.event_type) !== normalizeEventType(ws.eventType))
      throw stepError(
        409,
        "update_workspace_event_mismatch",
        `Update #${ws.id} is a ${eventTypeLabel(ws.eventType)} update, but its stage event #${ws.recruitmentEventId} is now ${eventTypeLabel(lockedEvent.event_type)}. Nothing was published.`
      );
    if (String(lockedEvent.status || "").toLowerCase() !== "pending")
      throw stepError(
        409,
        "update_workspace_event_not_pending",
        `Stage event #${ws.recruitmentEventId} of update #${ws.id} is ${lockedEvent.status}, not pending. A stage becomes active only through this publish. Discard the update and start the stage again. Nothing was published.`,
        { pendingUpdate: workspaceSummary(ws) }
      );
  }
  const pageId = idOrNull(pageRow && pageRow.id);
  if (ws.basePageId != null && pageId !== ws.basePageId)
    throw stepError(
      409,
      "update_workspace_page_mismatch",
      `Update #${ws.id} was prepared for page #${ws.basePageId}${ws.basePageSlug ? ` (/${ws.basePageSlug})` : ""}, not for ${pageId ? `page #${pageId}` : "a new page"}. Nothing was published.`
    );
  if (ws.basePageId == null && pageId != null)
    throw stepError(409, "update_workspace_page_mismatch", `Update #${ws.id} was prepared before the recruitment had a page. Discard it and start again. Nothing was published.`);
  if (ws.basePageId != null && !ws.baseContentSha256)
    throw stepError(409, "update_workspace_base_unknown", `Update #${ws.id} has no recorded base version of page #${ws.basePageId}. Discard it and start the stage again. Nothing was published.`);
  if (ws.baseContentSha256 && pageRow && contentSha256(pageRow.raw_text || "") !== ws.baseContentSha256)
    throw stepError(
      409,
      "canonical_page_changed_since_update_started",
      `The live page /${pageRow.slug} was changed by another publish after update #${ws.id} was started. Publishing this ${ws.mode === "combined" ? "full-page draft" : "update"} would build on an outdated page. Discard this update and start the stage again (it loads the current page). Nothing was published.`,
      { pendingUpdate: workspaceSummary(ws) }
    );
  return { workspace: ws };
}

function snapshotFields(row) {
  const keys = [
    "status",
    "category",
    "qualification",
    "state",
    "department",
    "post_name",
    "total_posts",
    "advertisement_no",
    "last_date",
    "badges",
    "position",
    "small_box_slot",
    "breaking",
    "breaking_order",
    "event_time"
  ];
  const out = {};
  for (const k of keys) if (row[k] !== undefined) out[k] = row[k] instanceof Date ? row[k].toISOString() : row[k];
  return out;
}

/**
 * Immutable snapshot of the page content this publish is about to replace. Required for
 * recruitment-bound publishes (fails closed when the version store is missing); best-effort
 * otherwise. Idempotent per (page, stage update); without an update per (page, draft). A
 * recruitment's draft is published once per stage, so a version of an earlier stage is never reused.
 */
async function snapshotPageBeforeUpdate(conn, { previousRow, required = false, reason = "pre_publish_update", recruitmentId = null, draftId = null, workspaceId = null, eventId = null, eventType = null, actor = null, changeSummary = null } = {}) {
  if (!previousRow || !idOrNull(previousRow.id)) return { skipped: true, reason: "no_previous_page" };
  if (!(await pageVersionRepo.tableExists(conn))) {
    if (required)
      throw stepError(
        503,
        "page_version_store_unavailable",
        "The previous page content cannot be saved as a version (db/migrations/2026-11-04-recruitment-unified-publish.sql is not applied), so this recruitment update was not published. Nothing was published."
      );
    return { skipped: true, reason: "store_unavailable" };
  }
  const pageId = Number(previousRow.id);
  const existing = idOrNull(workspaceId)
    ? await pageVersionRepo.findByPageAndWorkspace(conn, pageId, workspaceId)
    : idOrNull(draftId)
      ? await pageVersionRepo.findByPageAndDraft(conn, pageId, draftId)
      : null;
  if (existing) return { skipped: false, reused: true, versionId: existing.id, versionNo: existing.versionNo };
  const previousEventId = idOrNull(previousRow.recruitment_event_id);
  let previousEventType = previousRow.recruitment_event_type || null;
  if (!previousEventType && previousEventId) {
    const [evRows] = await conn.query("SELECT event_type FROM recruitment_events WHERE id = ? LIMIT 1", [previousEventId]);
    const ev = Array.isArray(evRows) ? evRows[0] : null;
    previousEventType = ev && ev.event_type ? normalizeEventType(ev.event_type) : null;
  }
  const inserted = await pageVersionRepo.insertSnapshot(conn, {
    pageId,
    recruitmentId: idOrNull(previousRow.recruitment_id) || idOrNull(recruitmentId),
    reason,
    slug: previousRow.slug,
    title: previousRow.title,
    pageStatus: previousRow.status,
    rawText: previousRow.raw_text,
    html: previousRow.content,
    fields: snapshotFields(previousRow),
    contentSha256: contentSha256(previousRow.raw_text || ""),
    previousEventId,
    previousEventType,
    replacedByEventId: idOrNull(eventId),
    replacedByEventType: eventType ? normalizeEventType(eventType) : null,
    replacedByDraftId: idOrNull(draftId),
    replacedByWorkspaceId: idOrNull(workspaceId),
    contentPublishedAt: previousRow.content_updated_at || previousRow.updated_at || previousRow.created_at || null,
    actor,
    changeSummary
  });
  if (!inserted) {
    if (required) throw stepError(500, "page_version_snapshot_failed", "The previous page content could not be saved as a version. Nothing was published.");
    return { skipped: true, reason: "insert_unconfirmed" };
  }
  return { skipped: false, reused: false, versionId: inserted.id, versionNo: inserted.versionNo };
}

/**
 * Stage, linkage, projection and workspace for a recruitment-bound publish (bound event required).
 *   1. bound event pending → active
 *   2. older active events of the same type → superseded
 *   3. page ↔ recruitment / event linkage (+ association audit row)
 *   4. recruitments.lifecycle_state projection (when the stage moves forward)
 *   5. workspace → published (with the page version that preserved the old content)
 */
async function applyLifecycleInTransaction(conn, { recruitmentId, recruitmentEventId, eventType, lockedEvent = null, projectStage = true, pageId, previousLinkage = null, workspace = null, pageVersionId = null, audit = null } = {}) {
  const rid = idOrNull(recruitmentId);
  const eid = idOrNull(recruitmentEventId);
  const pid = idOrNull(pageId);
  const summary = { applied: false, eventActivated: false, supersededEventIds: [], linkage: null, lifecycleState: null, workspacePublished: false };
  if (!rid || !eid || !pid) return summary;
  const type = normalizeEventType(eventType || (lockedEvent && lockedEvent.event_type));
  summary.applied = true;

  if (lockedEvent && String(lockedEvent.status).toLowerCase() === "pending") {
    if (idOrNull(lockedEvent.recruitment_id) !== rid)
      throw stepError(409, "lifecycle_changed_during_publish", `Stage event #${eid} does not belong to recruitment #${rid}. Nothing was published.`);
    const [res] = await conn.query("UPDATE recruitment_events SET status = 'active' WHERE id = ? AND status = 'pending'", [eid]);
    const n = affected(res);
    if (n !== null && n !== 1) throw stepError(409, "lifecycle_changed_during_publish", `Stage event #${eid} changed while publishing. Nothing was published.`);
    summary.eventActivated = true;
  }

  const [olderRows] = await conn.query(
    "SELECT id FROM recruitment_events WHERE recruitment_id = ? AND event_type = ? AND status = 'active' AND id < ? FOR UPDATE",
    [rid, type, eid]
  );
  const olderIds = (Array.isArray(olderRows) ? olderRows : []).map((r) => idOrNull(r && r.id)).filter(Boolean);
  if (olderIds.length) {
    await conn.query(`UPDATE recruitment_events SET status = 'superseded' WHERE status = 'active' AND id IN (${olderIds.map(() => "?").join(", ")})`, olderIds);
    summary.supersededEventIds = olderIds;
  }

  const previous = previousLinkage || { recruitmentId: null, recruitmentEventId: null };
  const next = { recruitmentId: rid, recruitmentEventId: eid };
  if (previous.recruitmentId != null && previous.recruitmentId !== rid)
    throw stepError(409, "page_owned_by_other_recruitment", `Page #${pid} belongs to recruitment #${previous.recruitmentId}. Nothing was published.`);
  if (!associationAudit.sameAssociation(previous, next)) {
    const n = await recruitmentPageLinkRepository.setPageLinkageGuarded(conn, pid, next, previous.recruitmentId);
    if (n !== null && n !== 1) throw stepError(409, "page_linkage_failed", `Page #${pid} could not be linked to recruitment #${rid} / stage event #${eid}. Nothing was published.`);
    try {
      await associationAudit.recordAssociationChange(conn, {
        entityType: "page",
        entityId: pid,
        action: previous.recruitmentId == null ? "page.recruitment.link" : "page.recruitment.event_change",
        previous,
        next,
        reason: null,
        context: { ...(audit || {}), actor: (audit && audit.actor) || "generator", workflow: "manual_publish.transaction" },
        extra: { eventType: type }
      });
    } catch (err) {
      if (err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146))
        throw stepError(503, "association_audit_unavailable", "The association audit table is missing, so the page linkage cannot be recorded. Nothing was published.");
      throw err;
    }
    summary.linkage = { changed: true, previous, next };
  } else {
    summary.linkage = { changed: false, previous, next };
  }

  if (projectStage) {
    let state;
    try {
      state = require("../lib/recruitment/productionRuntime/mapEventStageToLifecycleState").mapEventStageToRecruitmentLifecycleState(type);
    } catch {
      state = null;
    }
    if (state) {
      await conn.query("UPDATE recruitments SET lifecycle_state = ? WHERE id = ?", [state, rid]);
      summary.lifecycleState = state;
    }
  }

  if (workspace) {
    const marked = await workspaceRepo.markPublished(conn, workspace.id, { pageId: pid, pageVersionId, actor: audit && audit.actor });
    if (marked === false) throw stepError(409, "update_workspace_closed", `Update #${workspace.id} was closed while publishing. Nothing was published.`);
    summary.workspacePublished = true;
  }
  return summary;
}

module.exports = {
  stepError,
  evaluateWorkspaceForPublish,
  lockWorkspaceForPublish,
  snapshotPageBeforeUpdate,
  applyLifecycleInTransaction
};
