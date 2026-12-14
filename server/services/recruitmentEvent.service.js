"use strict";

const recruitmentRepository = require("../repositories/recruitment.repository");
const recruitmentEventRepository = require("../repositories/recruitmentEvent.repository");

const EVENT_TYPES = Object.freeze([
  "notification",
  "short_notification",
  "correction",
  "exam_date",
  "city_intimation",
  "admit_card",
  "answer_key",
  "objection",
  "result",
  "final_result",
  "dv",
  "medical",
  "joining"
]);

const EVENT_STATUSES = Object.freeze(["pending", "active", "superseded", "cancelled"]);

const DEFAULT_EVENT_STATUS = "pending";
const MAX_SEQUENCE_ORDER = 65535;

function assertTable() {
  return recruitmentEventRepository.tableExists().then((ok) => {
    if (!ok) {
      const err = new Error(
        "recruitment_events table is missing. Run db/migrations/2026-07-13-recruitment-events.sql"
      );
      err.statusCode = 503;
      throw err;
    }
  });
}

function parsePositiveId(value, fieldName) {
  const id = parseInt(String(value), 10);
  if (!Number.isInteger(id) || id <= 0) {
    const err = new Error(`Invalid ${fieldName}`);
    err.statusCode = 400;
    throw err;
  }
  return id;
}

function normalizeEventType(value, { existing = null, required = true } = {}) {
  const raw = value !== undefined ? value : existing?.event_type;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    if (required) {
      const err = new Error("event_type is required");
      err.statusCode = 400;
      throw err;
    }
    return existing?.event_type;
  }
  const eventType = String(raw).trim().toLowerCase();
  if (!EVENT_TYPES.includes(eventType)) {
    const err = new Error("Invalid event_type");
    err.statusCode = 400;
    throw err;
  }
  return eventType;
}

function normalizeEventStatus(value, { existing = null, required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) {
      const err = new Error("status is required");
      err.statusCode = 400;
      throw err;
    }
    return existing?.status ?? DEFAULT_EVENT_STATUS;
  }
  const status = String(value).trim().toLowerCase();
  if (!EVENT_STATUSES.includes(status)) {
    const err = new Error("Invalid status");
    err.statusCode = 400;
    throw err;
  }
  return status;
}

function normalizeSequenceOrder(value, { existing = null } = {}) {
  if (value === undefined || value === null || value === "") {
    return existing?.sequence_order ?? 0;
  }
  const order = parseInt(String(value), 10);
  if (!Number.isInteger(order) || order < 0 || order > MAX_SEQUENCE_ORDER) {
    const err = new Error("sequence_order must be an integer between 0 and 65535");
    err.statusCode = 400;
    throw err;
  }
  return order;
}

function normalizeRecruitmentEventInput(input = {}, { existing = null } = {}) {
  const recruitment_id =
    input.recruitment_id !== undefined
      ? parsePositiveId(input.recruitment_id, "recruitment_id")
      : parsePositiveId(existing?.recruitment_id, "recruitment_id");

  return {
    recruitment_id,
    event_type: normalizeEventType(input.event_type, { existing }),
    sequence_order: normalizeSequenceOrder(input.sequence_order, { existing }),
    status: normalizeEventStatus(input.status, { existing })
  };
}

async function assertRecruitmentExists(recruitmentId) {
  const parent = await recruitmentRepository.getRecruitmentById(recruitmentId);
  if (!parent) {
    const err = new Error("Recruitment not found");
    err.statusCode = 404;
    throw err;
  }
  return parent;
}

async function createRecruitmentEvent(input = {}) {
  await assertTable();
  const row = normalizeRecruitmentEventInput(input);
  await assertRecruitmentExists(row.recruitment_id);
  return recruitmentEventRepository.createRecruitmentEvent(row);
}

async function updateRecruitmentEvent(id, input = {}) {
  await assertTable();
  const eventId = parsePositiveId(id, "recruitment event id");

  const existing = await recruitmentEventRepository.getRecruitmentEventById(eventId);
  if (!existing) {
    const err = new Error("Recruitment event not found");
    err.statusCode = 404;
    throw err;
  }

  await require("./recruitmentUpdateWorkspace.service").assertEventNotInOpenUpdate(eventId);
  const row = normalizeRecruitmentEventInput(input, { existing });
  // Moving an event would silently carry its drafts, pages and review items to another recruitment.
  if (Number(row.recruitment_id) !== Number(existing.recruitment_id)) {
    const err = new Error("A lifecycle event cannot be moved to another recruitment");
    err.statusCode = 409;
    err.code = "recruitment_event_move_not_allowed";
    throw err;
  }
  if (Number(row.sequence_order) !== (Number(existing.sequence_order) || 0)) {
    const lifecycle = await eventLifecycleHistory(require("../config/db"), existing);
    if (lifecycle.kept)
      throw crudError(409, "recruitment_event_sequence_locked", `Event #${eventId} is part of the lifecycle history (${describeHistory(lifecycle)}); its position in the stage order is kept. Nothing was changed.`);
  }
  await assertRecruitmentExists(row.recruitment_id);

  const updated = await recruitmentEventRepository.updateRecruitmentEvent(eventId, row);
  if (!updated) {
    const err = new Error("Recruitment event not found");
    err.statusCode = 404;
    throw err;
  }
  return updated;
}

/* -------------------------- admin (raw) event CRUD -------------------------- */

/** Statuses only the publish transaction sets: a stage becomes active / superseded by publishing. */
const PUBLISH_OWNED_STATUSES = new Set(["active", "superseded"]);

function crudError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

async function countOrZero(conn, sql, params) {
  try {
    const [[row]] = await conn.query(sql, params);
    return row && row.n != null ? Number(row.n) : 0;
  } catch (err) {
    if (err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146 || err.code === "ER_BAD_FIELD_ERROR" || err.errno === 1054)) return 0;
    throw err;
  }
}

/** What refers to this event as published history (pages, published drafts, updates, page versions). */
async function eventPublishHistory(conn, eventId) {
  const history = {
    pages: await countOrZero(conn, "SELECT COUNT(*) AS n FROM pages WHERE recruitment_event_id = ?", [eventId]),
    publishedDrafts: await countOrZero(conn, "SELECT COUNT(*) AS n FROM generator_drafts WHERE recruitment_event_id = ? AND status = 'published'", [eventId]),
    updates: await countOrZero(conn, "SELECT COUNT(*) AS n FROM recruitment_update_workspaces WHERE recruitment_event_id = ?", [eventId]),
    pageVersions: await countOrZero(conn, "SELECT COUNT(*) AS n FROM page_versions WHERE previous_event_id = ? OR replaced_by_event_id = ?", [eventId, eventId])
  };
  history.any = Object.values(history).some((n) => n > 0);
  return history;
}

/**
 * Lifecycle history of a locked event row: its publish history, or a stage that was published
 * (active / superseded). Such an event is kept as it is: no delete, no new position in the order.
 */
async function eventLifecycleHistory(conn, row) {
  const history = await eventPublishHistory(conn, Number(row.id));
  history.stagePublished = PUBLISH_OWNED_STATUSES.has(String(row.status || "").toLowerCase());
  history.kept = history.any || history.stagePublished;
  return history;
}

function describeHistory(history) {
  return [
    history.stagePublished && "published stage",
    history.pages && `${history.pages} page(s)`,
    history.publishedDrafts && `${history.publishedDrafts} published draft(s)`,
    history.updates && `${history.updates} recruitment update(s)`,
    history.pageVersions && `${history.pageVersions} page version(s)`
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * Public fields for the stage timeline. `canDelete` is eventDeletePlan.allowed —
 * the same plan deleteRecruitmentEvent refuses on. This does not change that plan.
 */
function presentEventDeleteEligibility(event, lifecycle) {
  const deleteDependency = require("./deleteDependency.service");
  const plan = deleteDependency.eventDeletePlan(event && event.id, event, lifecycle);
  const allowed = plan.allowed === true;
  const first = allowed ? null : (plan.blockers && plan.blockers[0]) || null;
  return {
    canDelete: allowed,
    deleteBlockedCode: allowed ? null : (first && first.code) || null,
    deleteBlockedReason: allowed ? null : plan.message,
    deleteBlockers: allowed ? [] : plan.blockers || []
  };
}

/** Attach delete eligibility to timeline rows. A failed check stays not deletable. */
async function annotateEventsDeleteEligibility(events) {
  const list = Array.isArray(events) ? events : [];
  if (!list.length) return [];
  const db = require("../config/db");
  const results = await Promise.all(list.map(async (event) => {
    try {
      const lifecycle = await eventLifecycleHistory(db, event);
      return { ...event, ...presentEventDeleteEligibility(event, lifecycle) };
    } catch (err) {
      const logger = require("../utils/logger");
      logger.warn("event delete eligibility check failed", {
        eventId: event && event.id,
        message: err && err.message
      });
      return {
        ...event,
        canDelete: false,
        deleteBlockedCode: "event_not_pending",
        deleteBlockedReason: "Delete eligibility could not be confirmed. Nothing was deleted.",
        deleteBlockers: []
      };
    }
  }));
  return results;
}

function isLockConflict(err) {
  return Boolean(err) && (err.errno === 1213 || err.errno === 1205 || err.code === "ER_LOCK_DEADLOCK" || err.code === "ER_LOCK_WAIT_TIMEOUT");
}

/**
 * A deadlock victim (e.g. an edit racing an update adoption of the same event) was rolled back
 * completely; the change runs once more so its checks see the state that won.
 */
async function withLockConflictRetry(run) {
  try {
    return await run();
  } catch (err) {
    if (!isLockConflict(err)) throw err;
  }
  try {
    return await run();
  } catch (err) {
    if (isLockConflict(err))
      throw crudError(409, "recruitment_event_concurrent_change", "Another change to this stage event was committed at the same time. Nothing was changed; reload and try again.");
    throw err;
  }
}

function requireAdminAudit(audit) {
  if (!audit || !audit.actor) throw crudError(500, "association_audit_actor_missing", "Lifecycle event change has no authenticated actor");
}

function eventState(row) {
  return {
    recruitmentId: Number(row.recruitment_id),
    recruitmentEventId: Number(row.id),
    eventType: row.event_type,
    status: row.status,
    sequenceOrder: Number(row.sequence_order) || 0
  };
}

/** Event status belongs to the workflow (Manual Publish, discarded update); an admin edit never sets it. */
function withoutAdminStatus(input) {
  const rest = { ...(input || {}) };
  delete rest.status;
  return rest;
}

/**
 * Admin "add event" (Recruitment Detail → Stage history). Recorded with actor + reason in the
 * association audit, in one transaction. A new event is always pending: it becomes active only
 * through the validated Manual Publish of its recruitment update.
 */
async function createRecruitmentEventByAdmin(input = {}, audit = null) {
  await assertTable();
  requireAdminAudit(audit);
  const associationAudit = require("./associationAudit.service");
  // Refusals inside the audited change are recorded as rejected attempts.
  return associationAudit.runAuditedAssociationChange(
    { entityType: "recruitment_event", entityId: null, action: "recruitment_event.create", context: audit },
    async (conn) => {
      const row = normalizeRecruitmentEventInput(withoutAdminStatus(input));
      const reason = associationAudit.normalizeReason(audit.reason, { required: true });
      await assertRecruitmentExists(row.recruitment_id);
      const created = await recruitmentEventRepository.createRecruitmentEvent(row, conn);
      await associationAudit.recordAssociationChange(conn, {
        entityType: "recruitment_event",
        entityId: created.id,
        action: "recruitment_event.create",
        previous: null,
        next: eventState(created),
        reason,
        context: audit
      });
      return created;
    }
  );
}

/**
 * Admin event edit (type / order only; the status stays as the workflow set it). Never moves an
 * event, never changes the type of an event that published content refers to, and never touches an
 * event of an open update. Each change is audited with actor + reason in the same transaction.
 */
async function updateRecruitmentEventByAdmin(id, input = {}, audit = null) {
  await assertTable();
  requireAdminAudit(audit);
  const associationAudit = require("./associationAudit.service");
  const eventId = parsePositiveId(id, "recruitment event id");
  return withLockConflictRetry(() => associationAudit.runAuditedAssociationChange(
    { entityType: "recruitment_event", entityId: eventId, action: "recruitment_event.update", context: audit },
    async (conn) => {
      const reason = associationAudit.normalizeReason(audit.reason, { required: true });
      await require("./recruitmentUpdateWorkspace.service").assertEventNotInOpenUpdate(eventId);
      const existing = await recruitmentEventRepository.findRecruitmentEventByIdForUpdate(conn, eventId);
      if (!existing) throw crudError(404, "recruitment_event_not_found", "Recruitment event not found");
      // Re-read under the event lock: an update that adopted the event meanwhile is seen here.
      await require("./recruitmentUpdateWorkspace.service").assertEventNotInOpenUpdate(eventId, conn);
      const row = normalizeRecruitmentEventInput(withoutAdminStatus(input), { existing });
      if (Number(row.recruitment_id) !== Number(existing.recruitment_id))
        throw crudError(409, "recruitment_event_move_not_allowed", "A lifecycle event cannot be moved to another recruitment");
      const typeChanged = row.event_type !== existing.event_type;
      if (Number(row.sequence_order) !== (Number(existing.sequence_order) || 0)) {
        const lifecycle = await eventLifecycleHistory(conn, existing);
        if (lifecycle.kept)
          throw crudError(
            409,
            "recruitment_event_sequence_locked",
            `Event #${eventId} (${existing.event_type}, ${existing.status}) is part of the lifecycle history (${describeHistory(lifecycle)}). Its position in the stage order is kept so the stage history and the published page do not change. Nothing was changed.`
          );
      }
      if (typeChanged) {
        const history = await eventPublishHistory(conn, eventId);
        if (history.any)
          throw crudError(
            409,
            "recruitment_event_has_publish_history",
            `Event #${eventId} (${existing.event_type}, ${existing.status}) is part of the published history (${describeHistory(history)}). Its type and status are kept; publish a new stage update instead. Nothing was changed.`
          );
      }
      const updated = await recruitmentEventRepository.updateRecruitmentEvent(eventId, row, conn);
      if (!updated) throw crudError(404, "recruitment_event_not_found", "Recruitment event not found");
      await associationAudit.recordAssociationChange(conn, {
        entityType: "recruitment_event",
        entityId: eventId,
        action: "recruitment_event.update",
        previous: eventState(existing),
        next: eventState(updated),
        reason,
        context: audit
      });
      return updated;
    }
  ));
}

async function getRecruitmentEvent(id) {
  await assertTable();
  const eventId = parsePositiveId(id, "recruitment event id");

  const row = await recruitmentEventRepository.getRecruitmentEventById(eventId);
  if (!row) {
    const err = new Error("Recruitment event not found");
    err.statusCode = 404;
    throw err;
  }
  return row;
}

/** A stage event recorded in an update workspace (open or history) is kept: refuse the delete. */
async function assertEventHasNoUpdateHistory(conn, eventId) {
  let rows;
  try {
    [rows] = await conn.query("SELECT id, status FROM recruitment_update_workspaces WHERE recruitment_event_id = ? LIMIT 1", [eventId]);
  } catch (err) {
    if (err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146)) return;
    throw err;
  }
  const row = Array.isArray(rows) ? rows[0] : null;
  if (row) {
    const err = new Error(
      `This stage event belongs to recruitment update #${row.id} (${row.status}). Stage history is kept; discard an open update instead of deleting its event.`
    );
    err.statusCode = 409;
    err.code = "recruitment_event_has_update_history";
    throw err;
  }
}

/**
 * Delete one lifecycle event with its audit row in one transaction. Only an event without
 * lifecycle history (see eventLifecycleHistory) is deleted; the repository repeats that condition in
 * the DELETE itself. Unpublished drafts and review items are detached only after every matching
 * row is locked, counted and listed. Those ids are written to the audit in the same transaction
 * before the event row is removed, so the ON DELETE SET NULL foreign key has no remaining
 * draft or review association to clear. A scan that does not match the locked ids rolls back.
 * Monitored updates are cleared explicitly. The actor comes only from `audit` (fails closed).
 */
async function deleteRecruitmentEvent(id, audit = null) {
  await assertTable();
  const eventId = parsePositiveId(id, "recruitment event id");
  if (!audit || !audit.actor) {
    const err = new Error("Lifecycle event delete has no authenticated actor");
    err.statusCode = 500;
    err.code = "association_audit_actor_missing";
    throw err;
  }
  const associationAudit = require("./associationAudit.service");
  const recruitmentUpdateLinkRepository = require("../repositories/recruitmentUpdateLink.repository");
  const deleted = await withLockConflictRetry(() => associationAudit.runAuditedAssociationChange(
    { entityType: "recruitment_event", entityId: eventId, action: "recruitment_event.delete", context: audit },
    async (conn) => {
      const locked = await recruitmentEventRepository.findRecruitmentEventByIdForUpdate(conn, eventId);
      if (!locked) return null;
      await assertEventHasNoUpdateHistory(conn, eventId);
      const lifecycle = await eventLifecycleHistory(conn, locked);
      const deleteDependency = require("./deleteDependency.service");
      const eventPlan = deleteDependency.eventDeletePlan(eventId, locked, lifecycle);
      if (lifecycle.kept || !eventPlan.allowed) {
        const err = crudError(
          409,
          "recruitment_event_has_history",
          `Event #${eventId} (${locked.event_type}, ${locked.status}) is part of the lifecycle history (${describeHistory(lifecycle)}) and is kept. A published stage is replaced by publishing a newer stage update; only a pending event without history can be cancelled or deleted. Nothing was deleted. ${eventPlan.message}`
        );
        err.blockers = eventPlan.blockers;
        err.recommendedAction = eventPlan.recommendedAction;
        throw err;
      }
      const linked = await recruitmentRepository.lockEventDependentLinkIds(conn, eventId);
      const detached = await recruitmentRepository.detachEventDraftAndReviewLinks(conn, eventId, linked);
      const updatesCleared = await recruitmentUpdateLinkRepository.clearEventLinkage(eventId, conn);
      const row = await recruitmentEventRepository.deleteRecruitmentEvent(eventId, conn);
      if (!row) {
        const err = new Error("Recruitment event not found");
        err.statusCode = 404;
        err.code = "recruitment_event_not_found";
        throw err;
      }
      await associationAudit.recordAssociationChange(conn, {
        entityType: "recruitment_event",
        entityId: eventId,
        action: "recruitment_event.delete",
        previous: {
          recruitmentId: Number(locked.recruitment_id),
          recruitmentEventId: eventId,
          eventType: locked.event_type,
          status: locked.status,
          pages: linked.pages,
          drafts: linked.drafts,
          reviewItems: linked.reviews,
          monitoredUpdates: linked.updates
        },
        next: null,
        reason: associationAudit.normalizeReason(audit.reason),
        context: audit,
        extra: {
          effects: {
            updateLinksCleared: updatesCleared,
            detachedDrafts: detached.drafts,
            detachedReviews: detached.reviews
          }
        }
      });
      return row;
    }
  ));
  if (!deleted) {
    const err = new Error("Recruitment event not found");
    err.statusCode = 404;
    throw err;
  }
  return deleted;
}

async function listRecruitmentEvents(query = {}) {
  await assertTable();
  const recruitmentId = parsePositiveId(query.recruitment_id, "recruitment_id");
  await assertRecruitmentExists(recruitmentId);

  const status = query.status ? normalizeEventStatus(query.status, { required: true }) : undefined;

  return recruitmentEventRepository.listRecruitmentEventsByRecruitmentId({
    recruitment_id: recruitmentId,
    status,
    page: query.page,
    limit: query.limit
  });
}

module.exports = {
  EVENT_TYPES,
  EVENT_STATUSES,
  createRecruitmentEvent,
  updateRecruitmentEvent,
  createRecruitmentEventByAdmin,
  updateRecruitmentEventByAdmin,
  eventPublishHistory,
  eventLifecycleHistory,
  presentEventDeleteEligibility,
  annotateEventsDeleteEligibility,
  deleteRecruitmentEvent,
  getRecruitmentEvent,
  listRecruitmentEvents
};
