"use strict";

/**
 * Package 4E — Bulk recruitment operations.
 *
 * Manual, confirmation-gated batch actions only.
 * No automation, workers, schedulers, or publishing.
 */

const recruitmentRepository = require("../repositories/recruitment.repository");
const recruitmentEventRepository = require("../repositories/recruitmentEvent.repository");
const recruitmentPageLinkRepository = require("../repositories/recruitmentPageLink.repository");
const recruitmentOpsMetadataRepository = require("../repositories/recruitmentOpsMetadata.repository");
const editorialReviewRepository = require("../repositories/editorialReview.repository");
const sharedPreviewRepository = require("../repositories/sharedPreview.repository");
const { LIFECYCLE_STATES, normalizeLifecycleState } = require("./recruitment.service");

const BULK_ACTIONS = Object.freeze([
  "archive",
  "restore",
  "category_update",
  "assignment",
  "delete"
]);

const MAX_BULK_IDS = 50;

function assertTable() {
  return recruitmentRepository.tableExists().then((ok) => {
    if (!ok) {
      const err = new Error(
        "recruitments table is missing. Run db/migrations/2026-07-13-recruitments.sql"
      );
      err.statusCode = 503;
      throw err;
    }
  });
}

function normalizeIds(ids) {
  const unique = [
    ...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((id) => parseInt(String(id), 10))
        .filter((id) => Number.isInteger(id) && id > 0)
    )
  ];
  if (!unique.length) {
    const err = new Error("ids must include at least one valid recruitment id");
    err.statusCode = 400;
    throw err;
  }
  if (unique.length > MAX_BULK_IDS) {
    const err = new Error(`ids cannot exceed ${MAX_BULK_IDS} items`);
    err.statusCode = 400;
    throw err;
  }
  return unique;
}

function normalizeAction(action) {
  const value = String(action || "")
    .trim()
    .toLowerCase();
  if (!BULK_ACTIONS.includes(value)) {
    const err = new Error("Invalid bulk action");
    err.statusCode = 400;
    throw err;
  }
  return value;
}

function requireConfirmation(confirmed) {
  if (confirmed !== true) {
    const err = new Error("Explicit confirmation is required (confirm: true)");
    err.statusCode = 400;
    throw err;
  }
}

function trimCategory(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed.slice(0, 128) : null;
}

function trimAssignee(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) {
    const err = new Error("assignee is required for assignment");
    err.statusCode = 400;
    throw err;
  }
  return trimmed.slice(0, 128);
}

const MAX_AUDITED_IDS = 200;

function auditIdList(ids) {
  return { count: ids.length, ids: ids.slice(0, MAX_AUDITED_IDS), truncated: ids.length > MAX_AUDITED_IDS };
}

const DELETE_REASON_MIN_LENGTH = 10;
const OPEN_REVIEW_STATUSES = new Set(["pending", "under_review", "approved", "frozen", "needs_matching", "new_recruitment_required"]);

function deleteRefusal(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/** Ids typed by the person (array or "12, 15"), compared as a set with the requested ids. */
function parseTypedIds(value) {
  const parts = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,;]+/) : [];
  const ids = [];
  for (const part of parts) {
    const s = String(part ?? "").trim().replace(/^#/, "");
    if (!s) continue;
    if (!/^\d{1,12}$/.test(s) || Number(s) <= 0) return null;
    ids.push(Number(s));
  }
  return [...new Set(ids)];
}

/** Permanent delete needs the ids typed again and a written reason; returns the cleaned reason. */
function requireDeleteConfirmation(input, ids) {
  const typed = parseTypedIds(input.confirm_ids);
  const same = typed && typed.length === ids.length && ids.every((id) => typed.includes(id));
  if (!same) {
    throw deleteRefusal(
      400,
      "recruitment_delete_ids_mismatch",
      `Permanent delete needs the recruitment ids typed in confirm_ids exactly as selected (${ids.join(", ")}). Nothing was deleted.`
    );
  }
  const { normalizeReason } = require("./associationAudit.service");
  const reason = normalizeReason(input.reason);
  if (!reason || reason.length < DELETE_REASON_MIN_LENGTH) {
    throw deleteRefusal(
      400,
      "recruitment_delete_reason_required",
      `Permanent delete needs a reason of at least ${DELETE_REASON_MIN_LENGTH} characters (recorded in the audit log). Nothing was deleted.`
    );
  }
  return reason;
}

/**
 * Pure: what keeps history of a recruitment and therefore refuses a hard delete. Unpublished drafts
 * and closed (rejected / dismissed / resolved) review items do not block: their link is cleared by
 * the foreign key and their ids are kept in the delete audit row.
 */
function classifyDeleteBlockers(rows) {
  const r = rows || {};
  const ids = (list) => (list || []).map((x) => Number(x.id));
  const pages = r.pages || [];
  const drafts = r.drafts || [];
  const reviews = r.reviews || [];
  const livePages = pages.filter((p) => Number(p.deleted) !== 1);
  const trashedPages = pages.filter((p) => Number(p.deleted) === 1);
  const publishedDrafts = drafts.filter((d) => String(d.status) === "published");
  const publishedReviews = reviews.filter((v) => v.logical_status === "published");
  const openReviews = reviews.filter((v) => v.logical_status !== "published" && OPEN_REVIEW_STATUSES.has(String(v.status)));
  const blockers = [];
  if (livePages.length) blockers.push({ code: "live_page", label: "live page", ids: ids(livePages) });
  if (trashedPages.length || publishedDrafts.length || publishedReviews.length)
    blockers.push({
      code: "published_history",
      label: "published history",
      pages: ids(trashedPages),
      drafts: ids(publishedDrafts),
      reviewItems: ids(publishedReviews)
    });
  if (openReviews.length) blockers.push({ code: "open_review", label: "open review item", ids: ids(openReviews) });
  if ((r.events || []).length) blockers.push({ code: "linked_events", label: "lifecycle event", ids: ids(r.events) });
  if ((r.updates || []).length) blockers.push({ code: "linked_update_history", label: "monitored update", ids: ids(r.updates) });
  return blockers;
}

function describeBlockers(id, blockers) {
  const parts = blockers.map((b) => {
    const list = b.ids || [...(b.pages || []).map((x) => `page #${x}`), ...(b.drafts || []).map((x) => `draft #${x}`), ...(b.reviewItems || []).map((x) => `review #${x}`)];
    const shown = list.slice(0, 5).map((x) => (typeof x === "number" ? `#${x}` : x)).join(", ");
    return `${b.label}${list.length > 1 ? "s" : ""} ${shown}${list.length > 5 ? "…" : ""}`;
  });
  return `Recruitment #${id}: ${parts.join("; ")}`;
}

function blockedError(blocked) {
  return deleteRefusal(
    409,
    "recruitment_delete_blocked",
    `Permanent delete refused — ${blocked.map((b) => describeBlockers(b.id, b.blockers)).join(". ")}. ` +
      "Use Bulk Archive instead: it keeps the pages, history and review items. Nothing was deleted.",
    { blocked }
  );
}

/**
 * Hard delete (the established "delete" bulk action) in one transaction with its audit row:
 * lock the recruitment and every row linked to it, refuse (409) if any of them is history (see
 * classifyDeleteBlockers), delete its events, clear page and monitored-update links, delete the
 * recruitment (unpublished drafts and closed review items are detached by their ON DELETE SET NULL
 * foreign keys). Any failure — including the audit insert — rolls everything back. The file-based
 * side stores (assignment, editorial review, shared preview) are cleaned only after the commit.
 */
async function deleteRecruitmentAudited(id, audit) {
  const associationAudit = require("./associationAudit.service");
  const recruitmentUpdateLinkRepository = require("../repositories/recruitmentUpdateLink.repository");
  if (!audit || !audit.actor) {
    const err = new Error("Recruitment delete has no authenticated actor");
    err.statusCode = 500;
    err.code = "association_audit_actor_missing";
    throw err;
  }
  const deleted = await associationAudit.runAuditedAssociationChange(
    { entityType: "recruitment", entityId: id, action: "recruitment.delete", context: audit },
    async (conn) => {
      const locked = await recruitmentRepository.findRecruitmentByIdForUpdate(conn, id);
      if (!locked) return null;
      const linked = await recruitmentRepository.lockDependentLinkIds(conn, id);
      // History linked after the preflight (a publish, a new review item) still refuses the delete.
      const blockers = classifyDeleteBlockers(await recruitmentRepository.findDeleteBlockerRows(conn, id, { lock: true }));
      if (blockers.length) throw blockedError([{ id, blockers }]);
      const eventsDeleted = await recruitmentEventRepository.deleteEventsByRecruitmentId(id, conn);
      const pagesCleared = await recruitmentPageLinkRepository.clearLinkagesByRecruitmentId(id, conn);
      const updatesCleared = await recruitmentUpdateLinkRepository.clearLinkagesByRecruitmentId(id, linked.events, conn);
      const row = await recruitmentRepository.deleteRecruitmentById(id, conn);
      if (!row) {
        const err = new Error("Recruitment could not be deleted");
        err.statusCode = 409;
        err.code = "recruitment_delete_failed";
        throw err;
      }
      await associationAudit.recordAssociationChange(conn, {
        entityType: "recruitment",
        entityId: id,
        action: "recruitment.delete",
        previous: {
          recruitmentId: id,
          events: auditIdList(linked.events),
          pages: auditIdList(linked.pages),
          drafts: auditIdList(linked.drafts),
          reviewItems: auditIdList(linked.reviews),
          monitoredUpdates: auditIdList(linked.updates)
        },
        next: null,
        reason: associationAudit.normalizeReason(audit.reason),
        context: audit,
        extra: {
          effects: {
            eventsDeleted,
            pageLinksCleared: pagesCleared,
            updateLinksCleared: updatesCleared,
            draftLinksDetachedByForeignKey: linked.drafts.length,
            reviewLinksDetachedByForeignKey: linked.reviews.length
          }
        }
      });
      return row;
    }
  );
  if (deleted) {
    recruitmentOpsMetadataRepository.removeAssignment(id);
    editorialReviewRepository.deleteReview(id);
    sharedPreviewRepository.deletePreviewRecord(id);
  }
  return deleted;
}

async function applyOne(action, row, payload, operator, audit) {
  const id = row.id;
  switch (action) {
    case "archive": {
      if (row.lifecycle_state === "closed") {
        return { id, status: "skipped", reason: "already_archived" };
      }
      const updated = await recruitmentRepository.patchRecruitment(id, {
        lifecycle_state: "closed"
      });
      return { id, status: "ok", data: updated };
    }
    case "restore": {
      if (row.lifecycle_state !== "closed") {
        return { id, status: "skipped", reason: "not_archived" };
      }
      const restoredState = normalizeLifecycleState(payload.lifecycle_state || "open", {
        required: true
      });
      if (restoredState === "closed") {
        const err = new Error("restore lifecycle_state cannot be closed");
        err.statusCode = 400;
        throw err;
      }
      const updated = await recruitmentRepository.patchRecruitment(id, {
        lifecycle_state: restoredState
      });
      return { id, status: "ok", data: updated };
    }
    case "category_update": {
      const department = trimCategory(payload.category ?? payload.department);
      const updated = await recruitmentRepository.patchRecruitment(id, { department });
      return { id, status: "ok", data: updated };
    }
    case "assignment": {
      const assignee = trimAssignee(payload.assignee);
      const assignment = recruitmentOpsMetadataRepository.setAssignment(id, assignee, operator);
      return { id, status: "ok", data: { ...row, assignment } };
    }
    case "delete": {
      const deleted = await deleteRecruitmentAudited(id, audit);
      if (!deleted) {
        return { id, status: "failed", reason: "not_found" };
      }
      return { id, status: "ok", data: deleted };
    }
    default: {
      const err = new Error("Unsupported bulk action");
      err.statusCode = 400;
      throw err;
    }
  }
}

/**
 * @param {{
 *   action: string,
 *   ids: number[],
 *   confirm: boolean,
 *   lifecycle_state?: string,
 *   category?: string,
 *   department?: string,
 *   assignee?: string
 * }} input
 * @param {string|null} operator
 */
async function executeBulk(input = {}, operator = null, audit = null) {
  requireConfirmation(input.confirm);
  const action = normalizeAction(input.action);
  const ids = normalizeIds(input.ids);
  if (action === "delete" && (!audit || !audit.actor)) {
    const err = new Error("Bulk delete has no authenticated actor");
    err.statusCode = 500;
    err.code = "association_audit_actor_missing";
    throw err;
  }
  const deleteReason = action === "delete" ? requireDeleteConfirmation(input, ids) : null;
  await assertTable();

  if (action === "category_update" && input.category == null && input.department == null) {
    const err = new Error("category (or department) is required for category_update");
    err.statusCode = 400;
    throw err;
  }
  if (action === "assignment" && !String(input.assignee || "").trim()) {
    const err = new Error("assignee is required for assignment");
    err.statusCode = 400;
    throw err;
  }

  const rows = await recruitmentRepository.getRecruitmentsByIds(ids);
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  const results = [];

  if (action === "delete") {
    // Preflight: one recruitment with history refuses the whole batch before anything is deleted.
    const blocked = [];
    for (const id of ids) {
      if (!byId.has(id)) continue;
      const blockers = classifyDeleteBlockers(await recruitmentRepository.findDeleteBlockerRows(require("../config/db"), id, { lock: false }));
      if (blockers.length) blocked.push({ id, blockers });
    }
    if (blocked.length) throw blockedError(blocked);
  }
  const itemAudit = action === "delete" ? { ...audit, reason: deleteReason } : audit;

  for (const id of ids) {
    const row = byId.get(id);
    if (!row) {
      results.push({ id, status: "failed", reason: "not_found" });
      continue;
    }
    try {
      results.push(await applyOne(action, row, input, operator, itemAudit));
    } catch (err) {
      // Only deliberate refusals carry their message; database / file errors stay in the server log.
      results.push({
        id,
        status: "failed",
        reason: err && Number.isInteger(err.statusCode) && err.message ? err.message : "failed",
        ...(err && typeof err.code === "string" && /^[a-z][a-z0-9_]{2,63}$/.test(err.code) ? { code: err.code } : {})
      });
    }
  }

  const summary = {
    action,
    requested: ids.length,
    ok: results.filter((r) => r.status === "ok").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    failed: results.filter((r) => r.status === "failed").length
  };

  return { summary, results };
}

module.exports = {
  BULK_ACTIONS,
  MAX_BULK_IDS,
  LIFECYCLE_STATES,
  classifyDeleteBlockers,
  executeBulk
};
