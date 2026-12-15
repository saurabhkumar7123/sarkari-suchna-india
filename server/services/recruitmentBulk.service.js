"use strict";

/**
 * Package 4E — Bulk recruitment operations.
 *
 * Manual, confirmation-gated batch actions only.
 * No automation, workers, schedulers, or publishing.
 */

const recruitmentRepository = require("../repositories/recruitment.repository");
const recruitmentOpsMetadataRepository = require("../repositories/recruitmentOpsMetadata.repository");
const deleteDependency = require("./deleteDependency.service");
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
 * Pure: any remaining child refuses a hard delete. Unpublished drafts, closed reviews,
 * workspaces and page versions are dependencies. Archive keeps them. Nothing is detached.
 */
function classifyDeleteBlockers(rows, recruitment) {
  return deleteDependency.recruitmentBlockersFromRows(rows, {
    lifecycleState: recruitment && recruitment.lifecycle_state,
    trashed_at: recruitment && (recruitment.trashed_at || (recruitment.inTrash ? new Date() : null))
  });
}

async function trashMarkerFor(executor, id) {
  if (typeof recruitmentRepository.findTrashMarker === "function") {
    return recruitmentRepository.findTrashMarker(executor, id);
  }
  return require("./recruitmentOwnedDelete.service").findTrashMarker(executor, id);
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
 * Permanent delete of a closed, trashed recruitment in one transaction with its audit row.
 * Owned pages, drafts, events and workspaces are deleted. Updates and reviews are unlinked.
 * A live page, an open recruitment, or a missing trash marker refuses the delete and rolls back.
 */
async function deleteRecruitmentAudited(id, audit) {
  const associationAudit = require("./associationAudit.service");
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
      const marker = await trashMarkerFor(conn, id);
      const blockers = classifyDeleteBlockers(await recruitmentRepository.findDeleteBlockerRows(conn, id, { lock: true }), {
        ...locked,
        trashed_at: marker && marker.trashed_at
      });
      if (blockers.length) throw blockedError([{ id, blockers }]);
      const purged = await require("./recruitmentOwnedDelete.service").apply(conn, id);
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
            ...(purged && purged.effects),
            reviewsDeleted: 0,
            pageVersionsDeleted: 0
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
      const marker = await trashMarkerFor(require("../config/db"), id);
      const blockers = classifyDeleteBlockers(await recruitmentRepository.findDeleteBlockerRows(require("../config/db"), id, { lock: false }), {
        ...byId.get(id),
        trashed_at: marker && marker.trashed_at
      });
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
