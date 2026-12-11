"use strict";

/**
 * Manual Publish guard for the draft named by `generatorDraftId`.
 *
 * The draft must exist, be readable, be an open draft and pass the Template Builder gate.
 * Its stored linkage columns are the only recruitment binding: a request may repeat them but never
 * override them, and draft content (mergeContext) never supplies a missing one. Ordinary drafts
 * whose content names a different or an unbound recruitment / event are held for review.
 * Every failure is a non-success result — callers must not publish.
 */

const {
  evaluateTemplateDraftPublishGate,
  isTemplateBuilderDraftPayload
} = require("./templateBuilder/publishGate");
const { normalizeEventType, isDownstreamEvent } = require("./lifecycleSafety");
const { evaluateStageMergeGate, evaluatePlaceholderGate } = require("./draftTemplates/publishGate");

const INVALID = Symbol("invalid");

/** undefined = not supplied; INVALID = supplied but not a positive integer. */
function parseRequestedId(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const s = String(value).trim();
  if (!/^\d{1,12}$/.test(s)) return INVALID;
  const id = Number(s);
  return id > 0 ? id : INVALID;
}

function positiveOrNull(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** The linkage column only, for every draft (payload hints are never authoritative). */
function canonicalRecruitmentId(draftRow) {
  return positiveOrNull(draftRow && draftRow.recruitment_id);
}

function fail(httpStatus, code, message, extra = {}) {
  return { ok: false, httpStatus, code, message, ...extra };
}

/** undefined = no hint; INVALID = present but not a positive integer. */
function hintId(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" && typeof value !== "string") return INVALID;
  return parseRequestedId(value);
}

/** Recruitment / event references in the draft content (written by Combined Preview / manual update). */
function draftAssociationHints(payload) {
  const mc = payload && payload.mergeContext;
  if (mc === undefined || mc === null) return { recruitmentId: undefined, eventId: undefined, eventType: null };
  if (typeof mc !== "object" || Array.isArray(mc)) return { recruitmentId: INVALID, eventId: undefined, eventType: null };
  const rec = mc.recruitment;
  const evt = mc.event;
  const isRecord = (v) => typeof v === "object" && !Array.isArray(v);
  const recruitmentId = rec === undefined || rec === null ? undefined : isRecord(rec) ? hintId(rec.id) : INVALID;
  const eventId = evt === undefined || evt === null ? undefined : isRecord(evt) ? hintId(evt.id) : INVALID;
  const rawType = evt && isRecord(evt) && evt.type ? normalizeEventType(evt.type) : null;
  return { recruitmentId, eventId, eventType: rawType && rawType !== "unknown" ? rawType : null };
}

/**
 * Stored association vs. the draft's own references. Template Builder drafts ignore payload hints
 * (their association is set only by the audited Template Builder match workflow).
 */
function checkDraftAssociation(draftRow, draftId) {
  const recruitmentId = canonicalRecruitmentId(draftRow);
  const recruitmentEventId = positiveOrNull(draftRow.recruitment_event_id);
  const ids = { draftRecruitmentId: recruitmentId, draftRecruitmentEventId: recruitmentEventId };
  if (recruitmentEventId != null && recruitmentId == null)
    return fail(
      409,
      "draft_association_conflict",
      `Draft #${draftId} names recruitment event #${recruitmentEventId} but no recruitment. Choose the recruitment in the Generator or in Draft Review. Nothing was published.`,
      ids
    );
  if (isTemplateBuilderDraftPayload(draftRow.payload)) return { ok: true, recruitmentId, recruitmentEventId, eventTypeHint: null };

  const hints = draftAssociationHints(draftRow.payload);
  if (hints.recruitmentId === INVALID || hints.eventId === INVALID)
    return fail(
      409,
      "draft_association_ambiguous",
      `Draft #${draftId} has an unreadable recruitment reference in its content. It is held for review; bind it explicitly before publishing. Nothing was published.`,
      ids
    );
  if (hints.recruitmentId !== undefined && recruitmentId == null)
    return fail(
      409,
      "draft_association_ambiguous",
      `Draft #${draftId} is not bound to a recruitment, but its content refers to recruitment #${hints.recruitmentId}. It was not bound automatically — choose the recruitment in the Generator or in Draft Review, then publish. Nothing was published.`,
      { ...ids, contentRecruitmentId: hints.recruitmentId }
    );
  if (hints.recruitmentId !== undefined && hints.recruitmentId !== recruitmentId)
    return fail(
      409,
      "draft_association_conflict",
      `Draft #${draftId} is bound to recruitment #${recruitmentId}, but its content refers to recruitment #${hints.recruitmentId}. Resolve the conflict before publishing. Nothing was published.`,
      { ...ids, contentRecruitmentId: hints.recruitmentId }
    );
  if (hints.eventId !== undefined && recruitmentEventId == null)
    return fail(
      409,
      "draft_association_ambiguous",
      `Draft #${draftId} has no stored recruitment event, but its content refers to event #${hints.eventId}. Bind the event explicitly before publishing. Nothing was published.`,
      { ...ids, contentRecruitmentEventId: hints.eventId }
    );
  if (hints.eventId !== undefined && hints.eventId !== recruitmentEventId)
    return fail(
      409,
      "draft_association_conflict",
      `Draft #${draftId} is bound to event #${recruitmentEventId}, but its content refers to event #${hints.eventId}. Resolve the conflict before publishing. Nothing was published.`,
      { ...ids, contentRecruitmentEventId: hints.eventId }
    );
  if (hints.eventType && isDownstreamEvent(hints.eventType) && recruitmentId == null)
    return fail(
      409,
      "draft_association_ambiguous",
      `Draft #${draftId} is a ${hints.eventType.replace(/_/g, " ")} update but is not bound to a recruitment. Bind it before publishing; a stage update never creates a new recruitment. Nothing was published.`,
      ids
    );
  return { ok: true, recruitmentId, recruitmentEventId, eventTypeHint: hints.eventType };
}

/**
 * @param {{ draftRow: object|null, draftId: number, requestRecruitmentId?: any, requestRecruitmentEventId?: any, publishText?: string|null }} input
 */
function evaluateDraftForPublish({ draftRow, draftId, requestRecruitmentId, requestRecruitmentEventId, publishText = null }) {
  if (!draftRow)
    return fail(404, "draft_not_found", `Draft #${draftId} was not found. Nothing was published.`);
  if (draftRow.payloadInvalid === true || !draftRow.payload || typeof draftRow.payload !== "object")
    return fail(
      422,
      "draft_payload_unreadable",
      `Draft #${draftId} has unreadable stored content and cannot be published. Nothing was published.`
    );
  if (String(draftRow.status) === "published")
    return fail(
      409,
      "draft_already_published",
      "This draft is already published history. Open the live page or create a new draft for further updates."
    );
  if (String(draftRow.status) !== "draft")
    return fail(409, "draft_not_open", `Draft #${draftId} is not an open draft. Nothing was published.`);

  let gate;
  try {
    gate = evaluateTemplateDraftPublishGate(draftRow);
  } catch (err) {
    return fail(
      500,
      "draft_validation_failed",
      "The draft's publication checks could not be evaluated. Nothing was published.",
      { cause: err }
    );
  }
  if (!gate || typeof gate !== "object" || (gate.applies && gate.allowed !== true)) {
    const blocks = (gate && Array.isArray(gate.blocks) && gate.blocks) || [];
    return fail(
      409,
      "template_validation_blocks_publish",
      "Publishing is blocked until the Template Builder checks are resolved: " +
        (blocks.map((b) => b.message).join(" · ") || "checks unavailable"),
      {
        blocks,
        templateBuilderHref: require("./generatorDraftReviewHref").generatorDraftReviewHref(
          draftId,
          draftRow && (draftRow.recruitment_id != null ? draftRow.recruitment_id : draftRow.recruitmentId)
        )
      }
    );
  }

  let stageGate;
  let placeholderGate;
  try {
    stageGate = evaluateStageMergeGate(draftRow, publishText);
    placeholderGate = evaluatePlaceholderGate(draftRow, publishText);
  } catch (err) {
    return fail(500, "draft_validation_failed", "The draft's publication checks could not be evaluated. Nothing was published.", { cause: err });
  }
  if (stageGate.applies && !stageGate.allowed) {
    return fail(
      409,
      "stage_update_date_conflict",
      "Publishing is blocked: a stage update left two different values for the same date. " + stageGate.blocks.map((b) => b.message).join(" · "),
      { blocks: stageGate.blocks }
    );
  }
  if (placeholderGate.applies && !placeholderGate.allowed) {
    return fail(
      409,
      "draft_template_placeholders",
      "Publishing is blocked: the draft still has empty template rows or links without a URL. " + placeholderGate.blocks.map((b) => b.message).join(" · "),
      { blocks: placeholderGate.blocks }
    );
  }

  const association = checkDraftAssociation(draftRow, draftId);
  if (!association.ok) return association;
  const { recruitmentId, recruitmentEventId } = association;
  const reqRid = parseRequestedId(requestRecruitmentId);
  const reqEid = parseRequestedId(requestRecruitmentEventId);
  if (reqRid === INVALID || reqEid === INVALID)
    return fail(400, "invalid_recruitment_id", "recruitment_id / recruitment_event_id must be positive integers");
  if (reqRid !== undefined && reqRid !== recruitmentId)
    return fail(
      409,
      "recruitment_binding_mismatch",
      recruitmentId == null
        ? `Draft #${draftId} is not bound to a recruitment, but the request names recruitment #${reqRid}. Choose the recruitment in the Generator or in Draft Review and save the draft first. Nothing was published.`
        : `Draft #${draftId} is bound to recruitment #${recruitmentId}, but the request names recruitment #${reqRid}. A publish request cannot change the binding. Nothing was published.`,
      { draftRecruitmentId: recruitmentId, requestedRecruitmentId: reqRid }
    );
  if (reqEid !== undefined && reqEid !== recruitmentEventId)
    return fail(
      409,
      "recruitment_event_binding_mismatch",
      `The request names recruitment event #${reqEid}, but draft #${draftId} is bound to ${recruitmentEventId == null ? "no event" : `event #${recruitmentEventId}`}. Save the draft first. Nothing was published.`,
      { draftRecruitmentEventId: recruitmentEventId, requestedRecruitmentEventId: reqEid }
    );

  return {
    ok: true,
    recruitmentId,
    recruitmentEventId,
    eventTypeHint: association.eventTypeHint,
    templateGate: gate,
    isTemplateDraft: gate.applies === true
  };
}

/**
 * Manual Publish without `generatorDraftId`: accepted only as a direct edit of a live page that
 * names both its slug (oldSlug) and its page id. A new page without a draft is refused.
 * @param {{ oldSlug?: any, pageId?: any }} input
 */
function evaluateDirectPublishRequest({ oldSlug, pageId } = {}) {
  const slug = typeof oldSlug === "string" ? oldSlug.trim() : "";
  if (!slug)
    return fail(
      409,
      "draft_required_for_new_page",
      "A new public page is published only from a saved Generator draft, so the draft, Review Center and template checks run. Save the draft, then publish it. Nothing was published."
    );
  const id = parseRequestedId(pageId);
  if (id === undefined || id === INVALID)
    return fail(
      409,
      "page_id_required",
      "Editing a live page without a draft needs the id of the page that was opened, so a stale or replaced page is never overwritten. Reload the page in the Generator. Nothing was published."
    );
  return { ok: true, pageId: id };
}

/**
 * A draft published onto an existing page must belong to that page: the page its update was
 * prepared for (mergeContext.canonicalPage), and — when the page has a recruitment — the same
 * recruitment binding. Template Builder drafts carry no page hint; their binding check still applies.
 * @param {{ draftRow: object, draftId: number, draftRecruitmentId: number|null, pageRow: object }} input
 */
function evaluateDraftTargetPage({ draftRow, draftId, draftRecruitmentId, pageRow }) {
  const pageId = positiveOrNull(pageRow && pageRow.id);
  const slug = pageRow && pageRow.slug ? String(pageRow.slug) : "";
  const payload = draftRow && draftRow.payload && typeof draftRow.payload === "object" ? draftRow.payload : {};
  const mc = !isTemplateBuilderDraftPayload(payload) && payload.mergeContext && typeof payload.mergeContext === "object" ? payload.mergeContext : null;
  const expectedPageId = positiveOrNull(mc && mc.canonicalPage && mc.canonicalPage.pageId);
  if (expectedPageId != null && pageId != null && expectedPageId !== pageId)
    return fail(
      409,
      "draft_target_page_mismatch",
      `Draft #${draftId} was prepared for page #${expectedPageId}, not for /${slug} (page #${pageId}). Open the draft from its own page, or prepare a new update. Nothing was published.`,
      { pageId, expectedPageId }
    );
  const pageRecruitmentId = positiveOrNull(pageRow && pageRow.recruitment_id);
  if (pageRecruitmentId != null && draftRecruitmentId == null)
    return fail(
      409,
      "draft_page_recruitment_mismatch",
      `Page /${slug} belongs to recruitment #${pageRecruitmentId}, but draft #${draftId} is not bound to any recruitment. Choose that recruitment for the draft in the Generator or in Draft Review first. Nothing was published.`,
      { pageId, pageRecruitmentId }
    );
  return { ok: true };
}

module.exports = {
  evaluateDraftForPublish,
  evaluateDirectPublishRequest,
  evaluateDraftTargetPage,
  canonicalRecruitmentId,
  checkDraftAssociation,
  draftAssociationHints,
  parseRequestedId,
  INVALID_ID: INVALID
};
