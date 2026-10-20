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
  isAnnouncementEvent,
  evaluateRecruitmentCreation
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

function isSparseSystemDraft(draft) {
  if (!draft || String(draft.status) !== "draft") return false;
  const payload = draft.payload && typeof draft.payload === "object" ? draft.payload : {};
  const data = String(payload.data || payload.content || "").trim();
  const title = String(payload.title || draft.title || "").trim();
  if (payload.revisesDraftId) return false;
  // Treat short auto-seeded section text as sparse/system.
  if (data.length <= 180 && /\[Section:\s*Short Information\]/i.test(data)) return true;
  if (!data && title.length < 80) return true;
  return false;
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
 * - First occurrence of a stage → create active event
 * - Same stage correction (revision=true) → supersede prior active, create new
 * - Default attach without revision → reuse active same-type event when present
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
  const newestSame = sameType[0] || null;

  if (newestSame && newestSame.status === "active" && reuseIfActive && revision !== true) {
    return { skipped: false, reused: true, revised: false, event: newestSame };
  }

  if (newestSame && newestSame.status === "active" && revision === true) {
    try {
      await recruitmentEventService.updateRecruitmentEvent(newestSame.id, {
        status: "superseded"
      });
    } catch (err) {
      logger.warn("lifecycle: supersede event failed", {
        eventId: newestSame.id,
        message: err && err.message ? err.message : String(err)
      });
      return { skipped: true, reason: "supersede_failed" };
    }
  }

  const sequence = EVENT_SEQUENCE[type] != null ? EVENT_SEQUENCE[type] : 0;
  try {
    const created = await recruitmentEventService.createRecruitmentEvent({
      recruitment_id: recruitmentId,
      event_type: type,
      sequence_order: sequence,
      status: "active"
    });
    return {
      skipped: false,
      reused: false,
      revised: Boolean(newestSame && revision === true),
      supersededEventId: newestSame && revision === true ? newestSame.id : null,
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

/**
 * Automation strong-match linkage (dormant while automation is OFF). Every link it writes is
 * audited under `audit` (a named system workflow); without one each step fails closed and is
 * logged. It never moves a draft, review item or update that is bound to another recruitment
 * (no reason is supplied, so those rebinds are refused).
 */
async function persistStrongMatchLinkage({
  updateId,
  recruitmentId,
  eventType,
  draftId,
  reviewId,
  revision = false,
  audit = null
}) {
  if (!recruitmentId) {
    return { recruitmentEventId: null, updateLinked: false };
  }
  const context = audit ? { ...audit, reason: undefined } : null;

  const eventResult = await persistTypedEvent({
    recruitmentId,
    eventType,
    revision: revision === true,
    reuseIfActive: revision !== true
  });
  const recruitmentEventId =
    eventResult && eventResult.event && eventResult.event.id ? eventResult.event.id : null;

  const updateLink = await persistUpdateLinkage({
    updateId,
    recruitmentId,
    recruitmentEventId,
    audit: context
  });

  if (draftId) {
    await applyParentToDraftAndReview({
      recruitmentId,
      recruitmentEventId,
      updateId: null,
      draftId,
      reviewId: null,
      audit: context
    });
  }

  if (reviewId && typeof recruitmentReviewService.bindReviewItemRecruitment === "function") {
    try {
      await recruitmentReviewService.bindReviewItemRecruitment(
        reviewId,
        recruitmentId,
        recruitmentEventId,
        context
      );
    } catch (err) {
      logger.warn("lifecycle: review bind failed", { message: err && err.message, code: err && err.code });
    }
  }

  return {
    recruitmentEventId,
    updateLinked: updateLink.skipped !== true,
    event: eventResult.event || null
  };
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
 * Creates a recruitment only from strict official-document evidence
 * (`documentEvidence` is mandatory — a listing title can never create one).
 */
async function createAnnouncementRecruitment({ notice, eventType, matchLevel, identity, documentEvidence, title: documentTitle }) {
  if (!documentEvidence || typeof documentEvidence !== "object") {
    return { created: false, reason: "document_evidence_required", recruitment: null };
  }
  if (!identity || typeof identity !== "object") {
    return { created: false, reason: "document_identity_required", recruitment: null };
  }
  const creation = evaluateRecruitmentCreation({ eventType, matchLevel, identity, documentEvidence });
  if (!creation.allowed) {
    return { created: false, reason: creation.reason, recruitment: null };
  }

  const attrs = identity;
  const title = String(documentTitle || (notice && notice.title) || attrs.examName || "Recruitment").trim();
  const slugBase = slugFromTitle(
    [attrs.organization, attrs.examName || attrs.postName, attrs.recruitmentYear, title]
      .filter(Boolean)
      .join(" ")
  );

  try {
    const recruitment = await recruitmentService.createRecruitment({
      title,
      slug: `${slugBase}-${Date.now().toString(36).slice(-4)}`,
      department: attrs.organization || attrs.department || null,
      post_name: attrs.examName || attrs.postName || null,
      advertisement_no: attrs.advertisementNo || null,
      cycle_year: attrs.recruitmentYear || null,
      lifecycle_state: "announced"
    });
    return { created: true, reason: creation.reason, recruitment };
  } catch (err) {
    logger.warn("lifecycle: announcement recruitment create failed", {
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
  if (draftId && recruitmentId) {
    try {
      // Use linkage-only bind so ATTACH works even when
      // RECRUITMENT_LIFECYCLE_EDITORIAL_ATTACHMENT_ENABLED is false.
      if (typeof generatorDraftService.bindDraftRecruitmentLinkage === "function") {
        const linkage = { recruitmentId, recruitmentEventId };
        if (audit) await generatorDraftService.bindDraftRecruitmentLinkage(draftId, linkage, audit);
        else await generatorDraftService.bindDraftRecruitmentLinkage(draftId, linkage);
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
      if (failOnError) throw err;
      logger.warn("lifecycle: draft rebind failed", { message: err && err.message, code: err && err.code });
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

async function resolveNeedsMatching({
  reviewId,
  action,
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
  const updateId = review.update_id;
  const processor = review.processor_output && typeof review.processor_output === "object"
    ? review.processor_output
    : {};
  const draftId = processor.draftId || null;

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

  if (chosen === "attach" || chosen === "create_parent") {
    await assertAttachAllowed({
      review,
      draftId,
      updateId,
      parentId: chosen === "attach" ? parentId : null,
      notes
    });
  }

  if (chosen === "create_parent") {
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
  }

  if (chosen === "attach" || chosen === "create_parent") {
    if (!parentId) {
      const err = new Error("recruitment_id is required to attach");
      err.statusCode = 400;
      throw err;
    }
    const eventResult = await persistTypedEvent({
      recruitmentId: parentId,
      eventType: eventType || review.event_type
    });
    const recruitmentEventId =
      eventResult && eventResult.event && eventResult.event.id ? eventResult.event.id : null;
    await applyParentToDraftAndReview({
      recruitmentId: parentId,
      recruitmentEventId,
      updateId,
      draftId,
      reviewId,
      audit: audit
        ? { ...audit, workflow: `review_center.needs_matching_${chosen}`, reason: notes ? String(notes).slice(0, 500) : undefined }
        : null,
      failOnError: Boolean(audit)
    });
    await recruitmentReviewService.updateReviewDecision(reviewId, {
      decision: "skip",
      notes: notes || `Attached to recruitment ${parentId}`
    });
    return { ok: true, action: chosen, recruitmentId: parentId, recruitmentEventId };
  }

  const err = new Error("Invalid needs-matching action");
  err.statusCode = 400;
  throw err;
}

/** Update-only section per event type; never "Short Information" (would overwrite the canonical page). */
const MANUAL_UPDATE_SECTION_TITLE = Object.freeze({
  admit_card: "Admit Card Details",
  city_intimation: "Admit Card Details",
  answer_key: "Answer Key Details",
  objection: "Answer Key Details",
  result: "Result Details",
  final_result: "Result Details",
  exam_date: "Exam Date Update",
  correction: "Correction Notice"
});

const MANUAL_UPDATE_DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

function buildManualUpdateStub(type, title) {
  const heading =
    MANUAL_UPDATE_SECTION_TITLE[type] ||
    `${String(type || "update")
      .split("_")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ")} Update`;
  return `[Section: ${heading}]\n${String(title || heading).trim()}`;
}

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

  const eventResult = await persistTypedEvent({
    recruitmentId: parent,
    eventType: type,
    revision: true,
    reuseIfActive: false
  });
  const recruitmentEventId =
    eventResult && eventResult.event && eventResult.event.id ? eventResult.event.id : null;

  // One active unpublished draft per recruitment+event occurrence:
  // reuse empty/system draft only; never overwrite human-edited content silently.
  let existingUnpublished = null;
  if (
    recruitmentEventId &&
    typeof generatorDraftService.findUnpublishedDraftForEventOccurrence === "function"
  ) {
    try {
      existingUnpublished = await generatorDraftService.findUnpublishedDraftForEventOccurrence({
        recruitmentId: parent,
        recruitmentEventId
      });
    } catch {
      existingUnpublished = null;
    }
  }

  // The draft's recruitment / event come from this request's parent + event only, never from the
  // client payload (the publish guard treats content references as conflicts).
  const clientPayload = payload && typeof payload === "object" ? { ...payload } : null;
  if (clientPayload) {
    for (const key of ["mergeContext", "recruitment_id", "recruitmentId", "recruitment_event_id", "recruitmentEventId", "event_id", "eventId", "event_type", "eventType"]) {
      delete clientPayload[key];
    }
  }
  const draftPayload =
    clientPayload
      ? { ...clientPayload, title: clientPayload.title || title }
      : {
          title: title || `${type} update`,
          data: buildManualUpdateStub(type, title)
        };
  draftPayload.origin = "manual_update";

  // UPDATE drafts hold ONLY the update. The canonical page stays the merge base:
  // Combined Preview and Manual Publish both compute existing page + draft
  // (resolveCombinedPreviewText / resolveCombinedPublishContent), so the draft
  // must never carry a copy of the existing page (mergeApplied stays false).
  try {
    const recruitmentPageLinkService = require("./recruitmentPageLink.service");
    const {
      buildUpdateMergeContext,
      buildEventDraftTitle
    } = require("../lib/recruitment/preparationPipeline/updateMergeContext");

    const canonical = await recruitmentPageLinkService.resolveCanonicalPublicPage(parent);
    if (canonical && canonical.status === "unique" && canonical.page && canonical.page.slug) {
      const parentRec = await recruitmentService.getRecruitment(parent).catch(() => null);
      draftPayload.mergeApplied = false;
      draftPayload.generatorMode = "UPDATE";
      draftPayload.mergeContext = buildUpdateMergeContext({
        recruitment: parentRec || { id: parent },
        eventType: type,
        event:
          eventResult && eventResult.event
            ? eventResult.event
            : { id: recruitmentEventId, event_type: type },
        linkedPages: canonical.pages || [canonical.page],
        existingPageContent: null,
        draft: null
      });
      if (!draftPayload.title || draftPayload.title === `${type} update`) {
        draftPayload.title =
          buildEventDraftTitle(
            (parentRec && (parentRec.title || parentRec.recruitment_name)) || title,
            type
          ) || draftPayload.title;
      }
    }
  } catch (err) {
    logger.warn("manual update context skipped", {
      recruitmentId: parent,
      message: err && err.message ? err.message : String(err)
    });
  }

  let draft;
  if (
    existingUnpublished &&
    existingUnpublished.id &&
    isSparseSystemDraft(existingUnpublished)
  ) {
    draft = await generatorDraftService.saveDraft({
      id: existingUnpublished.id,
      payload: draftPayload,
      recruitmentId: parent,
      recruitmentEventId,
      ...(audit ? { audit } : {})
    });
  } else if (existingUnpublished && existingUnpublished.id) {
    // Preserve human-edited draft; create a revision draft instead.
    draft = await generatorDraftService.saveDraft({
      payload: {
        ...draftPayload,
        title: `${draftPayload.title || type} (revision)`,
        revisesDraftId: existingUnpublished.id
      },
      recruitmentId: parent,
      recruitmentEventId,
      ...(audit ? { audit } : {})
    });
  } else {
    draft = await generatorDraftService.saveDraft({
      payload: draftPayload,
      recruitmentId: parent,
      recruitmentEventId,
      ...(audit ? { audit } : {})
    });
  }

  // Lifecycle manual updates must always bind recruitment linkage (editorial flag may be off).
  if (draft && draft.id && typeof generatorDraftService.bindDraftRecruitmentLinkage === "function") {
    try {
      const linkage = { recruitmentId: parent, recruitmentEventId };
      draft = audit
        ? await generatorDraftService.bindDraftRecruitmentLinkage(draft.id, linkage, audit)
        : await generatorDraftService.bindDraftRecruitmentLinkage(draft.id, linkage);
    } catch (err) {
      logger.warn("manual update draft linkage bind skipped", {
        draftId: draft.id,
        message: err && err.message ? err.message : String(err)
      });
    }
  }

  const review = await recruitmentReviewService.saveReviewItem({
    ...(audit ? { audit: { ...audit, reason: undefined } } : {}),
    recruitmentEventId,
    reviewItem: {
      recruitmentId: parent,
      eventType: type === "unknown" ? "unknown" : type,
      confidence: "high",
      sourceUrl: draftPayload.pageUrl || null,
      title: draft.title
    },
    processorOutput: {
      draftId: draft.id,
      origin: "manual",
      manualTitle: String(title || "").trim() || null,
      clientRequestId: requestKey,
      publishPolicy: resolvePublishPolicy(type)
    }
  });

  return {
    recruitmentId: parent,
    recruitmentEventId,
    draft,
    review,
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
