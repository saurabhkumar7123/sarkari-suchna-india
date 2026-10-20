"use strict";

const recruitmentRepository = require("../repositories/recruitment.repository");
const recruitmentEventRepository = require("../repositories/recruitmentEvent.repository");
const recruitmentUpdateLinkRepository = require("../repositories/recruitmentUpdateLink.repository");
const associationAudit = require("./associationAudit.service");

function assertLinkageReady() {
  return recruitmentUpdateLinkRepository.linkageColumnsExist().then((ok) => {
    if (!ok) {
      const err = new Error(
        "updates recruitment linkage columns are missing. Run db/migrations/2026-07-13-add-updates-recruitment-linkage.sql"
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

function parseOptionalPositiveId(value, fieldName) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  return parsePositiveId(value, fieldName);
}

async function resolveUpdateLinkage(input = {}) {
  const updateId = parsePositiveId(input.update_id, "update_id");
  const update = await recruitmentUpdateLinkRepository.findUpdateLinkageById(updateId);
  if (!update) {
    const err = new Error("Update not found");
    err.statusCode = 404;
    throw err;
  }
  return update;
}

async function assertRecruitmentExists(recruitmentId) {
  const recruitment = await recruitmentRepository.getRecruitmentById(recruitmentId);
  if (!recruitment) {
    const err = new Error("Recruitment not found");
    err.statusCode = 404;
    throw err;
  }
  return recruitment;
}

async function assertRecruitmentEventExists(recruitmentEventId, recruitmentId) {
  const event = await recruitmentEventRepository.getRecruitmentEventById(recruitmentEventId);
  if (!event) {
    const err = new Error("Recruitment event not found");
    err.statusCode = 404;
    throw err;
  }
  if (Number(event.recruitment_id) !== Number(recruitmentId)) {
    const err = new Error("recruitment_event_id does not belong to recruitment_id");
    err.statusCode = 400;
    throw err;
  }
  return event;
}

function updateNotFound() {
  const err = new Error("Update not found");
  err.statusCode = 404;
  return err;
}

function requireActor(audit) {
  if (!audit || !audit.actor) {
    const err = new Error("Update linkage change has no authenticated actor");
    err.statusCode = 500;
    err.code = "association_audit_actor_missing";
    throw err;
  }
  return audit;
}

/**
 * Link a monitored update to a recruitment (+ optional event). The UPDATE and its audit row commit
 * in one transaction; the actor comes only from `audit` and a missing actor fails closed. Moving an
 * update linked to another recruitment needs `audit.reason` (10+ characters).
 */
async function linkUpdate(input = {}, audit = null) {
  await assertLinkageReady();
  const update = await resolveUpdateLinkage(input);
  const recruitmentId = parsePositiveId(input.recruitment_id, "recruitment_id");
  const recruitmentEventId = parseOptionalPositiveId(
    input.recruitment_event_id,
    "recruitment_event_id"
  );

  await assertRecruitmentExists(recruitmentId);
  if (recruitmentEventId != null) {
    await assertRecruitmentEventExists(recruitmentEventId, recruitmentId);
  }

  const context = requireActor(audit);
  const next = { recruitmentId, recruitmentEventId };
  return associationAudit.runAuditedAssociationChange(
    { entityType: "monitoring_update", entityId: update.id, action: "update.recruitment.link", context, requested: next },
    async (conn) => {
      const locked = await recruitmentUpdateLinkRepository.findUpdateLinkageByIdForUpdate(conn, update.id);
      if (!locked) throw updateNotFound();
      const previous = associationAudit.associationOf(locked);
      if (associationAudit.sameAssociation(previous, next)) return locked;
      const rebind = previous.recruitmentId != null && previous.recruitmentId !== recruitmentId;
      const reason = associationAudit.normalizeReason(context.reason, { required: rebind });
      const linked = await recruitmentUpdateLinkRepository.setUpdateLinkage(
        update.id,
        { recruitment_id: recruitmentId, recruitment_event_id: recruitmentEventId },
        conn
      );
      if (!linked) throw updateNotFound();
      await associationAudit.recordAssociationChange(conn, {
        entityType: "monitoring_update",
        entityId: update.id,
        action: rebind
          ? "update.recruitment.rebind"
          : previous.recruitmentId === recruitmentId
            ? "update.recruitment.event_change"
            : "update.recruitment.link",
        previous,
        next,
        reason,
        context
      });
      return linked;
    }
  );
}

async function unlinkUpdate(input = {}, audit = null) {
  await assertLinkageReady();
  const update = await resolveUpdateLinkage(input);
  const context = requireActor(audit);
  return associationAudit.runAuditedAssociationChange(
    { entityType: "monitoring_update", entityId: update.id, action: "update.recruitment.unlink", context },
    async (conn) => {
      const locked = await recruitmentUpdateLinkRepository.findUpdateLinkageByIdForUpdate(conn, update.id);
      if (!locked) throw updateNotFound();
      const previous = associationAudit.associationOf(locked);
      if (previous.recruitmentId == null && previous.recruitmentEventId == null) return locked;
      const cleared = await recruitmentUpdateLinkRepository.clearUpdateLinkage(update.id, conn);
      if (!cleared) throw updateNotFound();
      await associationAudit.recordAssociationChange(conn, {
        entityType: "monitoring_update",
        entityId: update.id,
        action: "update.recruitment.unlink",
        previous,
        next: { recruitmentId: null, recruitmentEventId: null },
        reason: associationAudit.normalizeReason(context.reason),
        context
      });
      return cleared;
    }
  );
}

async function getUpdateLinkage(input = {}) {
  await assertLinkageReady();
  return resolveUpdateLinkage(input);
}

async function listLinkedUpdates(query = {}) {
  await assertLinkageReady();

  const hasRecruitmentId =
    query.recruitment_id !== undefined && query.recruitment_id !== null && query.recruitment_id !== "";
  const hasEventId =
    query.recruitment_event_id !== undefined &&
    query.recruitment_event_id !== null &&
    query.recruitment_event_id !== "";

  if (hasRecruitmentId === hasEventId) {
    const err = new Error("Provide exactly one of recruitment_id or recruitment_event_id");
    err.statusCode = 400;
    throw err;
  }

  if (hasRecruitmentId) {
    const recruitmentId = parsePositiveId(query.recruitment_id, "recruitment_id");
    await assertRecruitmentExists(recruitmentId);
    return recruitmentUpdateLinkRepository.listUpdateLinkagesByRecruitmentId({
      recruitment_id: recruitmentId,
      page: query.page,
      limit: query.limit
    });
  }

  const recruitmentEventId = parsePositiveId(query.recruitment_event_id, "recruitment_event_id");
  const event = await recruitmentEventRepository.getRecruitmentEventById(recruitmentEventId);
  if (!event) {
    const err = new Error("Recruitment event not found");
    err.statusCode = 404;
    throw err;
  }
  return recruitmentUpdateLinkRepository.listUpdateLinkagesByRecruitmentEventId({
    recruitment_event_id: recruitmentEventId,
    page: query.page,
    limit: query.limit
  });
}

module.exports = {
  linkUpdate,
  unlinkUpdate,
  getUpdateLinkage,
  listLinkedUpdates
};
