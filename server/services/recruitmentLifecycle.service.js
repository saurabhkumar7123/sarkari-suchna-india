"use strict";

/**
 * Production lifecycle operations: attach, events, needs-matching resolution,
 * manual updates, announcement recruitment create.
 *
 * Never publishes. AUTO_PUBLISH remains false.
 */

const logger = require("../utils/logger");
const recruitmentService = require("./recruitment.service");
const recruitmentEventService = require("./recruitmentEvent.service");
const recruitmentUpdateLinkService = require("./recruitmentUpdateLink.service");
const generatorDraftService = require("./generatorDraft.service");
const recruitmentReviewService = require("./recruitmentReview.service");
const { extractRecruitmentAttributes } = require("../lib/recruitment/recruitmentMatcher");
const {
  isLifecycleEventType
} = require("../lib/recruitment/recruitmentDomainModel");
const {
  normalizeEventType,
  isAnnouncementEvent
} = require("../lib/recruitment/lifecycleSafety");
const { resolvePublishPolicy } = require("../lib/recruitment/lifecyclePublishPolicy");
const { lookupPageCandidatesForRuntime } = require("./pageCandidateLookup.service");

const EVENT_SEQUENCE = Object.freeze({
  notification: 10,
  short_notification: 12,
  correction: 20,
  exam_date: 30,
  city_intimation: 35,
  admit_card: 40,
  answer_key: 50,
  objection: 55,
  result: 60,
  final_result: 70,
  dv: 80,
  medical: 85,
  joining: 90
});

function slugFromTitle(title) {
  return String(title || "recruitment")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "recruitment";
}

/**
 * Persist a typed lifecycle event.
 *
 * @param {{
 *   recruitmentId: number,
 *   eventType: string,
 *   revision?: boolean,
 *   reuseIfActive?: boolean
 * }} input
 *
 * - A new event is created `pending`: it becomes the stage (`active`) only when a draft bound to it
 *   is Manual Published, and that publish transaction supersedes the older same-type event.
 * - Same stage again (revision=true) → a new pending event; the current active one is untouched.
 * - Default attach without revision → reuse the active (or pending) same-type event when present
 */
async function persistTypedEvent({
  recruitmentId,
  eventType,
  revision = false,
  reuseIfActive = true
} = {}) {
  const type = normalizeEventType(eventType);
  if (!isLifecycleEventType(type)) {
    return { skipped: true, reason: "unclassified_event" };
  }
  if (!recruitmentId) {
    return { skipped: true, reason: "no_recruitment" };
  }

  let existingEvents = [];
  try {
    const listed = await recruitmentEventService.listRecruitmentEvents({
      recruitment_id: recruitmentId,
      page: 1,
      limit: 100
    });
    existingEvents = Array.isArray(listed.data) ? listed.data : [];
  } catch (err) {
    logger.warn("lifecycle: list events failed", { message: err && err.message });
    return { skipped: true, reason: "events_unavailable" };
  }

  const sameType = existingEvents.filter((row) => row && row.event_type === type);
  const newestSame = sameType.slice().sort((a, b) => Number(b.id) - Number(a.id))[0] || null;

  if (newestSame && ["active", "pending"].includes(newestSame.status) && reuseIfActive && revision !== true) {
    return { skipped: false, reused: true, revised: false, event: newestSame };
  }

  const sequence = EVENT_SEQUENCE[type] != null ? EVENT_SEQUENCE[type] : 0;
  try {
    const created = await recruitmentEventService.createRecruitmentEvent({
      recruitment_id: recruitmentId,
      event_type: type,
      sequence_order: sequence,
      status: "pending"
    });
    return {
      skipped: false,
      reused: false,
      revised: Boolean(newestSame && revision === true),
      supersededEventId: null,
      event: created
    };
  } catch (err) {
    logger.warn("lifecycle: create event failed", { message: err && err.message });
    return { skipped: true, reason: err && err.message ? err.message : "create_event_failed" };
  }
}

async function persistUpdateLinkage({ updateId, recruitmentId, recruitmentEventId, audit = null, failOnError = false }) {
  if (!updateId || !recruitmentId) {
    return { skipped: true, reason: "missing_ids" };
  }
  try {
    const linked = await recruitmentUpdateLinkService.linkUpdate(
      {
        update_id: updateId,
        recruitment_id: recruitmentId,
        recruitment_event_id: recruitmentEventId || null
      },
      audit
    );
    return { skipped: false, linked };
  } catch (err) {
    if (failOnError) throw err;
    logger.warn("lifecycle: update linkage failed", { message: err && err.message, code: err && err.code });
    return { skipped: true, reason: err && err.message ? err.message : "linkage_failed" };
  }
}

function automationRecruitmentWriteRefused(operation, details = {}) {
  logger.warn("lifecycle: automation recruitment write refused — human approval required", { operation, ...details });
  const err = new Error(
    "Automation cannot attach, create or merge a recruitment. Resolve the match in the Review Center (Needs Matching)."
  );
  err.statusCode = 403;
  err.code = "automation_recruitment_write_forbidden";
  return err;
}

/**
 * Former automation strong-match linkage. A HIGH match is only a proposal now, so this always
 * refuses and writes nothing; attaching is resolveNeedsMatching (a person, with audit).
 */
async function persistStrongMatchLinkage({ updateId = null, recruitmentId = null, draftId = null, reviewId = null } = {}) {
  throw automationRecruitmentWriteRefused("strong_match_linkage", { updateId, recruitmentId, draftId, reviewId });
}

async function createHumanApprovedRecruitment({ notice, eventType } = {}) {
  const attrs = extractRecruitmentAttributes(notice || {});
  const title = String((notice && notice.title) || attrs.examName || "Recruitment").trim();
  const slugBase = slugFromTitle(
    [attrs.organization, attrs.examName || attrs.postName, attrs.recruitmentYear, title]
      .filter(Boolean)
      .join(" ")
  );

  try {
    const recruitment = await recruitmentService.createRecruitment({
      title,
      slug: `${slugBase}-${Date.now().toString(36).slice(-4)}`,
      department: attrs.organization || attrs.department || (notice && notice.organization) || null,
      post_name: attrs.examName || attrs.postName || (notice && notice.postName) || null,
      advertisement_no: attrs.advertisementNo || (notice && notice.advertisementNo) || null,
      cycle_year: attrs.recruitmentYear || null,
      lifecycle_state: "announced"
    });
    return { created: true, reason: "human_approved_create", recruitment };
  } catch (err) {
    logger.warn("lifecycle: human-approved recruitment create failed", {
      message: err && err.message
    });
    return {
      created: false,
      reason: err && err.message ? err.message : "create_failed",
      recruitment: null
    };
  }
}

/**
 * Former automation announcement create. Even CREATE_ELIGIBLE evidence is only a proposal: this
 * never creates a row. A person creates the parent via Needs Matching → create_parent
 * (createHumanApprovedRecruitment).
 */
async function createAnnouncementRecruitment({ eventType = null, matchLevel = null } = {}) {
  automationRecruitmentWriteRefused("announcement_create", { eventType, matchLevel });
  return { created: false, reason: "human_approval_required", recruitment: null };
}

/**
 * Bind draft, review item and monitored update to the parent. Each binding is audited in its own
 * transaction under `audit`. With `failOnError` (human workflows) the first failure is thrown so the
 * caller never reports a resolution that did not happen; otherwise failures are logged.
 */
async function applyParentToDraftAndReview({
  recruitmentId,
  recruitmentEventId,
  updateId,
  draftId,
  reviewId,
  audit = null,
  failOnError = false
}) {
  let draftBinding = null;
  if (draftId && recruitmentId) {
    try {
      // Use linkage-only bind so ATTACH works even when
      // RECRUITMENT_LIFECYCLE_EDITORIAL_ATTACHMENT_ENABLED is false.
      if (typeof generatorDraftService.bindDraftRecruitmentLinkage === "function") {
        const linkage = { recruitmentId, recruitmentEventId };
        if (audit) await generatorDraftService.bindDraftRecruitmentLinkage(draftId, linkage, audit);
        else await generatorDraftService.bindDraftRecruitmentLinkage(draftId, linkage);
        draftBinding = { bound: true, draftId: Number(draftId) };
      } else {
        const existing = await generatorDraftService.getDraftById(draftId);
        if (existing && String(existing.status) === "draft") {
          await generatorDraftService.saveDraft({
            id: draftId,
            payload: existing.payload || { title: existing.title },
            recruitmentId,
            recruitmentEventId
          });
        }
      }
    } catch (err) {
      if (err && err.code === "recruitment_draft_exists") {
        // One recruitment = one draft: this draft stays unbound; its stage is added to the
        // recruitment's own draft (Recruitment Detail → Add Stage).
        draftBinding = { bound: false, draftId: Number(draftId), code: err.code, recruitmentDraftId: err.recruitmentDraftId || null, message: err.message };
        logger.info("lifecycle: draft left unbound, recruitment already has its draft", { draftId, recruitmentId, recruitmentDraftId: err.recruitmentDraftId || null });
      } else {
        if (failOnError) throw err;
        logger.warn("lifecycle: draft rebind failed", { message: err && err.message, code: err && err.code });
      }
    }
  }

  if (reviewId && recruitmentId) {
    try {
      if (audit) await recruitmentReviewService.bindReviewItemRecruitment(reviewId, recruitmentId, recruitmentEventId, audit);
      else await recruitmentReviewService.bindReviewItemRecruitment(reviewId, recruitmentId, recruitmentEventId);
    } catch (err) {
      if (failOnError) throw err;
      logger.warn("lifecycle: review rebind failed", { message: err && err.message, code: err && err.code });
    }
  }

  if (updateId && recruitmentId) {
    await persistUpdateLinkage({ updateId, recruitmentId, recruitmentEventId, audit, failOnError });
  }
  return { draftBinding };
}

/**
 * Human resolution for Needs Matching.
 * action: attach | create_parent | standalone | reject
 */
/**
 * Checked before anything is created or linked, so a refusal leaves every record untouched:
 * the review item must be bindable (not frozen / published), and moving the draft, the review item
 * or the monitored update away from another recruitment needs a written reason (notes, 10+ chars).
 * `parentId` null means a recruitment that is about to be created.
 */
async function assertAttachAllowed({ review, draftId, updateId, parentId, notes }) {
  if (typeof recruitmentReviewService.assertReviewItemBindable === "function") {
    await recruitmentReviewService.assertReviewItemBindable(review);
  }
  const parent = parentId != null ? Number(parentId) : null;
  const movedAway = (current) => current != null && Number(current) !== parent;
  const bound = [];
  if (movedAway(review && review.recruitment_id)) bound.push("review item");
  if (draftId && typeof generatorDraftService.getDraftById === "function") {
    const draft = await generatorDraftService.getDraftById(draftId).catch(() => null);
    if (draft && movedAway(draft.recruitment_id)) bound.push("draft");
  }
  if (updateId && typeof recruitmentUpdateLinkService.getUpdateLinkage === "function") {
    const update = await recruitmentUpdateLinkService.getUpdateLinkage({ update_id: updateId }).catch(() => null);
    if (update && movedAway(update.recruitment_id)) bound.push("monitored update");
  }
  if (!bound.length) return;
  const { normalizeReason } = require("./associationAudit.service");
  normalizeReason(notes == null || notes === "" ? undefined : String(notes).slice(0, 500), { required: true });
}

/** The recruitment an earlier create_parent recorded on this item, when it still exists. */
async function findRecordedParent(processor) {
  const id = Number(processor && processor.createdParentRecruitmentId);
  if (!Number.isInteger(id) || id <= 0) return null;
  try {
    const row = await require("../repositories/recruitment.repository").getRecruitmentById(id);
    return row ? id : null;
  } catch {
    return null;
  }
}

/**
 * create_parent failed after its recruitment was created. When nothing but its own lifecycle events
 * refers to that recruitment yet, delete it (events first) in one audited transaction and clear the
 * marker on the review item. Otherwise a bind already committed: keep it — the marker makes a retry
 * attach to it instead of creating a second recruitment. Never throws; the original error is what
 * the caller reports.
 */
async function compensateCreatedParent({ recruitmentId, reviewId, audit, cause }) {
  const failure = { recruitmentId, reviewId, cause: cause && (cause.code || cause.message) };
  if (!audit || !audit.actor) {
    logger.warn("lifecycle: create_parent failed; created recruitment kept (no actor for an audited rollback)", failure);
    return { rolledBack: false };
  }
  try {
    const associationAudit = require("./associationAudit.service");
    const recruitmentRepository = require("../repositories/recruitment.repository");
    const recruitmentEventRepository = require("../repositories/recruitmentEvent.repository");
    const rolledBack = await associationAudit.withAssociationTransaction(async (conn) => {
      const locked = await recruitmentRepository.findRecruitmentByIdForUpdate(conn, recruitmentId);
      if (!locked) return false;
      const linked = await recruitmentRepository.lockDependentLinkIds(conn, recruitmentId);
      if (linked.pages.length || linked.drafts.length || linked.reviews.length || linked.updates.length) return false;
      await recruitmentEventRepository.deleteEventsByRecruitmentId(recruitmentId, conn);
      if (!(await recruitmentRepository.deleteRecruitmentById(recruitmentId, conn))) return false;
      await associationAudit.recordAssociationChange(conn, {
        entityType: "recruitment",
        entityId: recruitmentId,
        action: "recruitment.create_parent_rolled_back",
        previous: { recruitmentId, events: linked.events },
        next: null,
        reason: "Needs Matching create_parent did not finish; the recruitment it had just created was removed.",
        context: { ...audit, reason: undefined },
        extra: { reviewId, cause: failure.cause || null }
      });
      return true;
    });
    if (rolledBack && typeof recruitmentReviewService.recordCreatedParent === "function") {
      await recruitmentReviewService.recordCreatedParent(reviewId, null).catch(() => {});
    }
    if (!rolledBack) logger.warn("lifecycle: create_parent failed after a bind; recruitment kept for retry", failure);
    return { rolledBack };
  } catch (err) {
    logger.error("lifecycle: create_parent rollback failed; recruitment kept for retry", {
      ...failure,
      message: err && err.message ? err.message : String(err)
    });
    return { rolledBack: false };
  }
}

async function resolveNeedsMatching({
  reviewId,
  action,
  decisionAction = null,
  recruitmentId,
  notice,
  eventType,
  notes,
  audit = null
} = {}) {
  const review = await recruitmentReviewService.getReviewItemById(reviewId);
  if (!review) {
    const err = new Error("Review item not found");
    err.statusCode = 404;
    throw err;
  }

  const chosen = String(action || "").toLowerCase();
  if (review.status === "rejected" && chosen !== "reject") {
    const err = new Error("This review item was rejected and is closed; it cannot be matched or reopened.");
    err.statusCode = 409;
    err.code = "review_rejected";
    throw err;
  }
  // A retry (or a second click) after a successful resolution must never create a second recruitment:
  // once the item has left Needs Matching and is linked, create_parent is refused.
  if (chosen === "create_parent" && review.recruitment_id != null && review.recruitment_id !== "" && review.status !== "needs_matching") {
    const err = new Error(`This review item is already linked to recruitment #${review.recruitment_id}; a new recruitment was not created.`);
    err.statusCode = 409;
    err.code = "review_already_linked";
    err.recruitmentId = Number(review.recruitment_id);
    throw err;
  }
  const updateId = review.update_id;
  const processor = review.processor_output && typeof review.processor_output === "object"
    ? review.processor_output
    : {};
  const draftId = processor.draftId || null;
  const documentType =
    (processor.documentIntelligence && processor.documentIntelligence.documentType) ||
    (processor.reviewContentProposal && processor.reviewContentProposal.documentType) ||
    null;
  if (documentType && chosen === "attach" && !["accept_match", "choose_match"].includes(decisionAction)) {
    const err = new Error("Automation Review matches must be confirmed through the decision workflow.");
    err.statusCode = 409;
    err.code = "review_decision_required";
    throw err;
  }
  if (documentType && chosen === "create_parent") {
    if (documentType !== "NEW_RECRUITMENT") {
      const err = new Error("Only a confirmed new-recruitment notification can create a Recruitment.");
      err.statusCode = 409;
      err.code = "new_recruitment_confirmation_required";
      throw err;
    }
    if (decisionAction !== "approve_new") {
      const err = new Error("Approve this new recruitment through the Automation Review decision workflow.");
      err.statusCode = 409;
      err.code = "review_decision_required";
      throw err;
    }
  }

  if (chosen === "standalone") {
    await recruitmentReviewService.updateReviewDecision(reviewId, {
      decision: "skip",
      notes: notes || "Human left update standalone"
    });
    return { ok: true, action: "standalone", recruitmentId: null };
  }

  if (chosen === "reject") {
    if (!notes || !String(notes).trim()) {
      const err = new Error("Reject requires a reason in notes");
      err.statusCode = 400;
      throw err;
    }
    await recruitmentReviewService.updateReviewDecision(reviewId, {
      decision: "reject",
      notes
    });
    return { ok: true, action: "reject", recruitmentId: null };
  }

  let parentId = recruitmentId ? Number(recruitmentId) : null;
  // Recruitment created for this item by an earlier create_parent whose attach did not finish.
  const recordedParent = chosen === "create_parent" ? await findRecordedParent(processor) : null;

  if (chosen === "attach" || chosen === "create_parent") {
    await assertAttachAllowed({
      review,
      draftId,
      updateId,
      parentId: chosen === "attach" ? parentId : recordedParent,
      notes
    });
  }

  let createdNow = null;
  if (chosen === "create_parent") {
    if (recordedParent) {
      parentId = recordedParent;
    } else {
      const created = await createHumanApprovedRecruitment({
        notice: notice || review.raw_notice || { title: review.title },
        eventType: eventType || review.event_type || "notification"
      });
      if (!created.created || !created.recruitment) {
        const err = new Error(created.reason || "Could not create parent recruitment");
        err.statusCode = 400;
        throw err;
      }
      parentId = created.recruitment.id;
      createdNow = parentId;
    }
  }

  if (chosen === "attach" || chosen === "create_parent") {
    if (!parentId) {
      const err = new Error("recruitment_id is required to attach");
      err.statusCode = 400;
      throw err;
    }
    const stepAudit = audit
      ? { ...audit, workflow: `review_center.needs_matching_${chosen}`, reason: notes ? String(notes).slice(0, 500) : undefined }
      : null;
    let recruitmentEventId;
    let applied;
    try {
      if (createdNow && typeof recruitmentReviewService.recordCreatedParent === "function") {
        await recruitmentReviewService.recordCreatedParent(reviewId, createdNow);
      }
      const eventResult = await persistTypedEvent({
        recruitmentId: parentId,
        eventType: eventType || review.event_type
      });
      recruitmentEventId = eventResult && eventResult.event && eventResult.event.id ? eventResult.event.id : null;
      applied = await applyParentToDraftAndReview({
        recruitmentId: parentId,
        recruitmentEventId,
        updateId,
        draftId,
        reviewId,
        audit: stepAudit,
        failOnError: Boolean(audit)
      });
      await recruitmentReviewService.updateReviewDecision(reviewId, {
        decision: "skip",
        notes: notes || `Attached to recruitment ${parentId}`
      });
    } catch (err) {
      if (createdNow) await compensateCreatedParent({ recruitmentId: createdNow, reviewId, audit: stepAudit, cause: err });
      throw err;
    }
    return {
      ok: true,
      action: chosen,
      recruitmentId: parentId,
      recruitmentEventId,
      ...(applied && applied.draftBinding && applied.draftBinding.bound === false ? { draftBinding: applied.draftBinding } : {})
    };
  }

  const err = new Error("Invalid needs-matching action");
  err.statusCode = 400;
  throw err;
}

const MANUAL_UPDATE_DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

/**
 * Accidental double-submit guard: same client request id, or same recruitment + event type
 * + title created moments ago whose draft is still open, returns the existing lifecycle item.
 */
async function findDuplicateManualUpdate({ recruitmentId, eventType, title, clientRequestId }) {
  let rows = [];
  try {
    const listed = await recruitmentReviewService.listReviewItems({
      recruitment_id: recruitmentId,
      page: 1,
      limit: 20
    });
    rows = Array.isArray(listed && listed.data) ? listed.data : [];
  } catch {
    return null;
  }
  const wantTitle = String(title || "").trim().toLowerCase();
  const now = Date.now();
  for (const row of rows) {
    const processor =
      row && row.processor_output && typeof row.processor_output === "object"
        ? row.processor_output
        : {};
    if (processor.origin !== "manual" || !processor.draftId) continue;
    const sameRequest =
      clientRequestId && processor.clientRequestId && processor.clientRequestId === clientRequestId;
    const createdAt = row.created_at ? new Date(row.created_at).getTime() : 0;
    const recentSame =
      !sameRequest &&
      String(row.event_type || "") === eventType &&
      String(processor.manualTitle || "").trim().toLowerCase() === wantTitle &&
      Number.isFinite(createdAt) &&
      now - createdAt >= 0 &&
      now - createdAt < MANUAL_UPDATE_DUPLICATE_WINDOW_MS;
    if (!sameRequest && !recentSame) continue;
    let draft = null;
    try {
      draft = await generatorDraftService.getDraftById(processor.draftId);
    } catch {
      draft = null;
    }
    if (!draft) continue;
    if (!sameRequest && String(draft.status) !== "draft") continue;
    return { review: row, draft };
  }
  return null;
}

async function createManualRecruitmentUpdate({
  recruitmentId,
  eventType,
  title,
  payload,
  clientRequestId,
  audit = null
} = {}) {
  const parent = Number(recruitmentId);
  if (!Number.isFinite(parent) || parent <= 0) {
    const err = new Error("recruitment_id is required");
    err.statusCode = 400;
    throw err;
  }
  await recruitmentService.getRecruitment(parent);

  const type = normalizeEventType(eventType);
  if (isAnnouncementEvent(type) === false && type === "unknown") {
    const err = new Error("event_type is required");
    err.statusCode = 400;
    throw err;
  }

  const requestKey = clientRequestId ? String(clientRequestId).trim().slice(0, 80) : null;
  const duplicate = await findDuplicateManualUpdate({
    recruitmentId: parent,
    eventType: type,
    title,
    clientRequestId: requestKey
  });
  if (duplicate) {
    return {
      recruitmentId: parent,
      recruitmentEventId:
        duplicate.draft.recruitment_event_id != null
          ? Number(duplicate.draft.recruitment_event_id)
          : duplicate.review.recruitment_event_id || null,
      draft: duplicate.draft,
      review: duplicate.review,
      publishPolicy: resolvePublishPolicy(type),
      duplicate: true
    };
  }

  // One Combined Update Draft per recruitment: a pending stage event + a draft holding the live page
  // and the new stage, created in one transaction (recruitmentUpdateWorkspace.service). The current
  // active stage and the live page change only when that draft is Manual Published.
  // The draft's recruitment / event come from this request's parent + new event only, never from
  // the client payload (the publish guard treats content references as conflicts).
  const clientPayload = payload && typeof payload === "object" ? { ...payload } : null;
  let updateText = null;
  if (clientPayload) {
    for (const key of ["mergeContext", "recruitment_id", "recruitmentId", "recruitment_event_id", "recruitmentEventId", "event_id", "eventId", "event_type", "eventType"]) {
      delete clientPayload[key];
    }
    updateText = String(clientPayload.data ?? clientPayload.content ?? clientPayload.text ?? "").trim() || null;
    delete clientPayload.data;
    delete clientPayload.content;
    delete clientPayload.text;
  }
  const workspaceService = require("./recruitmentUpdateWorkspace.service");
  const actorAudit = audit && audit.actor ? audit : require("./associationAudit.service").systemAuditContext("lifecycle.manual_update");
  const started = await workspaceService.startStageUpdate({
    recruitmentId: parent,
    eventType: type,
    title,
    updateText,
    extraPayload: clientPayload,
    source: "manual_update",
    audit: actorAudit,
    resume: true
  });
  if (started.resumed) {
    return {
      recruitmentId: parent,
      recruitmentEventId: started.recruitmentEventId,
      draft: started.draft,
      review: null,
      workspace: started.workspace,
      publishPolicy: resolvePublishPolicy(type),
      duplicate: true,
      resumed: true
    };
  }
  const draft = started.draft;
  const recruitmentEventId = started.recruitmentEventId;

  let review;
  try {
    review = await recruitmentReviewService.saveReviewItem({
      ...(audit ? { audit: { ...audit, reason: undefined } } : {}),
      recruitmentEventId,
      reviewItem: {
        recruitmentId: parent,
        eventType: type === "unknown" ? "unknown" : type,
        confidence: "high",
        sourceUrl: (draft.payload && draft.payload.pageUrl) || null,
        title: draft.title
      },
      processorOutput: {
        draftId: draft.id,
        origin: "manual",
        manualTitle: String(title || "").trim() || null,
        clientRequestId: requestKey,
        workspaceId: started.workspace.id,
        publishPolicy: resolvePublishPolicy(type)
      }
    });
  } catch (err) {
    // Compensation: close the just-started update (its pending event is cancelled); the live page
    // and the active stage were never touched.
    await workspaceService
      .discardWorkspace(started.workspace.id, {
        reason: "Manual Update could not create its Review Center item; the update was closed automatically.",
        audit: actorAudit
      })
      .catch((discardErr) =>
        logger.error("manual update: compensation discard failed", {
          workspaceId: started.workspace.id,
          message: discardErr && discardErr.message ? discardErr.message : String(discardErr)
        })
      );
    throw err;
  }

  return {
    recruitmentId: parent,
    recruitmentEventId,
    draft,
    review,
    workspace: started.workspace,
    publishPolicy: resolvePublishPolicy(type),
    duplicate: false
  };
}

module.exports = {
  lookupPageCandidatesForRuntime,
  persistTypedEvent,
  persistUpdateLinkage,
  persistStrongMatchLinkage,
  createAnnouncementRecruitment,
  createHumanApprovedRecruitment,
  resolveNeedsMatching,
  createManualRecruitmentUpdate,
  applyParentToDraftAndReview
};
