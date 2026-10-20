"use strict";

/**
 * Manual Publish lifecycle decision, made on the server from the canonical event model.
 *
 * Authority (authoritativeRecruitmentStage.js): recruitment_events rows; the latest active event is
 * the recruitment's stage; superseded / cancelled events never are. A publish may only act on the
 * event bound to the canonical association, and only when that event belongs to the canonical
 * recruitment and is still current. A request `event_type` is intent only: it must name a known
 * event type and equal the bound event's type, otherwise the publish is refused.
 */

const {
  ANNOUNCEMENT_EVENT_TYPES,
  DOWNSTREAM_EVENT_TYPES,
  normalizeEventType,
  isDownstreamEvent
} = require("./lifecycleSafety");
const { mapEventStageToRecruitmentLifecycleState } = require("./productionRuntime/mapEventStageToLifecycleState");
const { EXCLUDED_EVENT_STATUSES, PREFERRED_EVENT_STATUSES, compareEventsNewestFirst } = require("./authoritativeRecruitmentStage");

const KNOWN_EVENT_TYPES = Object.freeze([...ANNOUNCEMENT_EVENT_TYPES, ...DOWNSTREAM_EVENT_TYPES]);
/** Amendments may follow a later stage: published as page updates, without moving the stage back. */
const OUT_OF_ORDER_PAGE_UPDATE_TYPES = Object.freeze(["correction"]);

const INVALID = Symbol("invalid");

function isLifecycleUpdateType(type) {
  return isDownstreamEvent(type) || type === "correction" || type === "exam_date";
}

/** undefined = not supplied; INVALID = not a known event type. */
function parseRequestedEventType(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return INVALID;
  const type = normalizeEventType(value);
  return KNOWN_EVENT_TYPES.includes(type) ? type : INVALID;
}

function positiveOrNull(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function fail(httpStatus, code, message, extra = {}) {
  return { ok: false, httpStatus, code, message, ...extra };
}

function mappable(type) {
  try {
    mapEventStageToRecruitmentLifecycleState(type);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure decision.
 * @param {{
 *   recruitmentId: number|null, recruitmentEventId: number|null,
 *   event?: object|null, events?: object[]|null,
 *   requestEventType?: any, draftEventTypeHint?: string|null
 * }} input
 * @returns {{ ok: true, eventType: string|null, lifecycleUpdate: boolean, projectStage: boolean, stageNote: string|null }
 *   | { ok: false, httpStatus: number, code: string, message: string }}
 */
function evaluatePublishLifecycle({
  recruitmentId = null,
  recruitmentEventId = null,
  event = null,
  events = null,
  requestEventType,
  draftEventTypeHint = null
} = {}) {
  const rid = positiveOrNull(recruitmentId);
  const eid = positiveOrNull(recruitmentEventId);
  const requested = parseRequestedEventType(requestEventType);
  if (requested === INVALID)
    return fail(400, "invalid_event_type", `event_type must be one of: ${KNOWN_EVENT_TYPES.join(", ")}. Nothing was published.`);

  if (eid == null) {
    if (requested !== undefined) {
      if (rid == null && isLifecycleUpdateType(requested))
        return fail(
          409,
          "recruitment_required_for_lifecycle_update",
          "Admit Card / Answer Key / Result / Correction updates require a bound Recruitment so the existing canonical page can be updated. Bind Recruitment first — do not create a dedicated status page."
        );
      return fail(
        409,
        "event_type_not_verifiable",
        `event_type "${requested}" cannot be accepted: this publish has no bound recruitment event, so the stage is not changed by a request field. Bind the event (Manual Update / Review Center) first. Nothing was published.`
      );
    }
    if (draftEventTypeHint && isDownstreamEvent(draftEventTypeHint))
      return fail(
        409,
        "stage_update_event_missing",
        `This draft is a ${draftEventTypeHint.replace(/_/g, " ")} update but has no bound recruitment event. Create the update through Manual Update / Review Center so the stage can be verified. Nothing was published.`
      );
    return { ok: true, eventType: null, lifecycleUpdate: false, projectStage: false, stageNote: null };
  }

  if (rid == null)
    return fail(409, "recruitment_event_binding_conflict", `Recruitment event #${eid} is named without a recruitment. Nothing was published.`);
  if (!event)
    return fail(409, "recruitment_event_not_found", `Recruitment event #${eid} does not exist. Nothing was published.`);
  if (positiveOrNull(event.recruitment_id) !== rid)
    return fail(
      409,
      "recruitment_event_binding_conflict",
      `Recruitment event #${eid} belongs to recruitment #${event.recruitment_id}, not #${rid}. Nothing was published.`,
      { eventRecruitmentId: positiveOrNull(event.recruitment_id), recruitmentId: rid }
    );

  const type = normalizeEventType(event.event_type);
  if (!KNOWN_EVENT_TYPES.includes(type) || !mappable(type))
    return fail(409, "unsupported_event_type", `Recruitment event #${eid} has an unsupported type "${type}". Nothing was published.`);

  const status = String(event.status || "").trim().toLowerCase();
  if (EXCLUDED_EVENT_STATUSES.has(status))
    return fail(
      409,
      "lifecycle_event_stale",
      `Recruitment event #${eid} (${type.replace(/_/g, " ")}) is ${status}; a newer event replaced it. Reload and use the current event. Nothing was published.`
    );
  if (!PREFERRED_EVENT_STATUSES.includes(status))
    return fail(409, "lifecycle_event_state_invalid", `Recruitment event #${eid} has an unknown status. Nothing was published.`);

  if (requested !== undefined && requested !== type)
    return fail(
      409,
      "event_type_mismatch",
      `The request says "${requested}" but the bound recruitment event #${eid} is "${type}". The server decides the stage from the bound event. Nothing was published.`,
      { requestedEventType: requested, boundEventType: type }
    );
  if (draftEventTypeHint && draftEventTypeHint !== type)
    return fail(
      409,
      "draft_event_type_conflict",
      `The draft content describes a "${draftEventTypeHint}" update but it is bound to a "${type}" event (#${eid}). Resolve the binding before publishing. Nothing was published.`
    );

  if (!Array.isArray(events))
    return fail(503, "lifecycle_state_unavailable", "The recruitment's lifecycle events could not be read. Nothing was published.");
  const laterActive = events
    .filter((e) => e && positiveOrNull(e.id) !== eid && positiveOrNull(e.recruitment_id) === rid)
    .filter((e) => String(e.status || "").trim().toLowerCase() === "active")
    .filter((e) => compareEventsNewestFirst(e, event) < 0)
    .sort(compareEventsNewestFirst)[0];

  if (laterActive) {
    const laterType = normalizeEventType(laterActive.event_type);
    if (!OUT_OF_ORDER_PAGE_UPDATE_TYPES.includes(type))
      return fail(
        409,
        "lifecycle_transition_not_allowed",
        `Recruitment #${rid} is already at "${laterType}" (event #${laterActive.id}). Publishing the older "${type}" event #${eid} would move the stage back. Nothing was published.`,
        { currentEventId: positiveOrNull(laterActive.id), currentEventType: laterType }
      );
    return {
      ok: true,
      eventType: type,
      lifecycleUpdate: isLifecycleUpdateType(type),
      projectStage: false,
      stageNote: `Stage stays "${laterType}" (event #${laterActive.id}); the ${type} is published as a page update.`
    };
  }

  return { ok: true, eventType: type, lifecycleUpdate: isLifecycleUpdateType(type), projectStage: true, stageNote: null };
}

/**
 * Load the bound event and the recruitment's events, then decide. Load failures (other than a
 * missing event) are thrown to the caller, which must refuse the publish.
 */
async function resolvePublishLifecycle(input, { getRecruitmentEvent, listRecruitmentEvents }) {
  const eid = positiveOrNull(input.recruitmentEventId);
  const rid = positiveOrNull(input.recruitmentId);
  let event = null;
  let events = null;
  if (eid != null && rid != null) {
    try {
      event = await getRecruitmentEvent(eid);
    } catch (err) {
      if (!(err && err.statusCode === 404)) throw err;
      event = null;
    }
    if (event && positiveOrNull(event.recruitment_id) === rid) {
      const listed = await listRecruitmentEvents({ recruitment_id: rid, page: 1, limit: 100 });
      events = listed && Array.isArray(listed.data) ? listed.data : Array.isArray(listed) ? listed : null;
    }
  }
  return evaluatePublishLifecycle({ ...input, event, events });
}

module.exports = {
  KNOWN_EVENT_TYPES,
  parseRequestedEventType,
  evaluatePublishLifecycle,
  resolvePublishLifecycle,
  isLifecycleUpdateType,
  INVALID_EVENT_TYPE: INVALID
};
