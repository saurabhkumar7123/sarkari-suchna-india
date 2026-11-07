"use strict";

/**
 * Risk B — the publish lifecycle decision comes from the canonical event model
 * (recruitment_events: type, status, sequence_order; latest active event = stage), never from a
 * request `event_type`. Pure decision tests + mocked controller tests; nothing is published.
 */

const {
  evaluatePublishLifecycle,
  parseRequestedEventType,
  KNOWN_EVENT_TYPES,
  INVALID_EVENT_TYPE
} = require("../server/lib/recruitment/publishLifecycleGuard");
const { loadManualPublish, unloadManualPublish, plainDraft } = require("./helpers/manualPublishHarness");

const SEQ = { notification: 10, correction: 20, exam_date: 30, admit_card: 40, answer_key: 50, result: 60, final_result: 70 };
let nextId = 100;
function ev(type, status = "active", extra = {}) {
  nextId += 1;
  return { id: nextId, recruitment_id: 41, event_type: type, status, sequence_order: SEQ[type] || 0, ...extra };
}
function decide(event, others = [], extra = {}) {
  return evaluatePublishLifecycle({
    recruitmentId: 41,
    recruitmentEventId: event.id,
    event,
    events: [event, ...others],
    ...extra
  });
}

describe("request event_type is validated against the canonical vocabulary", () => {
  test("every type of the event model is accepted as a request value", () => {
    expect(KNOWN_EVENT_TYPES).toHaveLength(13);
    for (const t of KNOWN_EVENT_TYPES) expect(parseRequestedEventType(` ${t.toUpperCase()} `)).toBe(t);
  });

  test.each([["admitcard"], ["publish_now"], [5], [{ type: "result" }], [["result"]]])("unsupported / malformed value %p → 400", (value) => {
    expect(parseRequestedEventType(value)).toBe(INVALID_EVENT_TYPE);
    expect(decide(ev("admit_card"), [], { requestEventType: value })).toMatchObject({ ok: false, httpStatus: 400, code: "invalid_event_type" });
  });
});

describe("supported transitions (representative) stay backward compatible", () => {
  test("first notification of a recruitment", () => {
    expect(decide(ev("notification", "pending"))).toEqual({
      ok: true,
      eventType: "notification",
      lifecycleUpdate: false,
      projectStage: true,
      stageNote: null
    });
  });

  test.each([
    ["admit_card", "notification"],
    ["answer_key", "admit_card"],
    ["result", "answer_key"],
    ["final_result", "result"],
    ["exam_date", "notification"]
  ])("%s after active %s → allowed, stage projected", (type, before) => {
    expect(decide(ev(type, "pending"), [ev(before)])).toMatchObject({ ok: true, eventType: type, lifecycleUpdate: true, projectStage: true });
  });

  test("correction after a later active stage is published as a page update without moving the stage back", () => {
    const admit = ev("admit_card");
    const out = decide(ev("correction", "pending"), [admit]);
    expect(out).toMatchObject({ ok: true, eventType: "correction", projectStage: false });
    expect(out.stageNote).toMatch(/admit_card/);
  });

  test("request may repeat the bound type (intent only)", () => {
    expect(decide(ev("admit_card", "pending"), [ev("notification")], { requestEventType: "ADMIT_CARD" })).toMatchObject({ ok: true });
  });

  test("replayed publish of the current active event is idempotent (no stage regression, no new event)", () => {
    const current = ev("admit_card", "active");
    expect(decide(current, [ev("notification")])).toMatchObject({ ok: true, projectStage: true });
  });

  test("no bound event and no request type → plain publish, no stage change", () => {
    expect(evaluatePublishLifecycle({ recruitmentId: 41, recruitmentEventId: null })).toMatchObject({
      ok: true,
      eventType: null,
      projectStage: false
    });
  });
});

describe("invalid, stale, forged or conflicting lifecycle input fails closed", () => {
  test("forged request type differing from the bound event → 409 event_type_mismatch", () => {
    expect(decide(ev("admit_card", "pending"), [], { requestEventType: "result" })).toMatchObject({
      ok: false,
      code: "event_type_mismatch",
      requestedEventType: "result",
      boundEventType: "admit_card"
    });
  });

  test("request type without a bound event cannot set a stage", () => {
    expect(evaluatePublishLifecycle({ recruitmentId: 41, recruitmentEventId: null, requestEventType: "result" })).toMatchObject({
      ok: false,
      code: "event_type_not_verifiable"
    });
    expect(evaluatePublishLifecycle({ recruitmentId: null, recruitmentEventId: null, requestEventType: "admit_card" })).toMatchObject({
      ok: false,
      code: "recruitment_required_for_lifecycle_update"
    });
    expect(evaluatePublishLifecycle({ recruitmentId: null, recruitmentEventId: null, requestEventType: "notification" })).toMatchObject({
      ok: false,
      code: "event_type_not_verifiable"
    });
  });

  test("event of recruitment B used for recruitment A → 409 conflict", () => {
    const foreign = ev("result", "pending", { recruitment_id: 77 });
    expect(decide(foreign)).toMatchObject({ ok: false, code: "recruitment_event_binding_conflict", eventRecruitmentId: 77, recruitmentId: 41 });
  });

  test("missing event / event without recruitment → 409", () => {
    expect(evaluatePublishLifecycle({ recruitmentId: 41, recruitmentEventId: 999, event: null, events: [] })).toMatchObject({
      ok: false,
      code: "recruitment_event_not_found"
    });
    expect(evaluatePublishLifecycle({ recruitmentId: null, recruitmentEventId: 999 })).toMatchObject({
      ok: false,
      code: "recruitment_event_binding_conflict"
    });
  });

  test.each(["superseded", "cancelled"])("stale event (%s) → 409 lifecycle_event_stale", (status) => {
    expect(decide(ev("admit_card", status))).toMatchObject({ ok: false, code: "lifecycle_event_stale" });
  });

  test("unknown status or unsupported type → 409", () => {
    expect(decide(ev("admit_card", "draft"))).toMatchObject({ ok: false, code: "lifecycle_event_state_invalid" });
    expect(decide(ev("press_release", "pending"))).toMatchObject({ ok: false, code: "unsupported_event_type" });
  });

  test("older stage after a later active stage would move the stage back → 409", () => {
    const result = ev("result");
    expect(decide(ev("admit_card", "pending"), [result])).toMatchObject({
      ok: false,
      code: "lifecycle_transition_not_allowed",
      currentEventId: result.id,
      currentEventType: "result"
    });
  });

  test("an older same-type event after a newer active revision → 409 (newer id wins at equal sequence)", () => {
    const older = ev("admit_card", "pending");
    const newer = ev("admit_card", "active");
    expect(decide(older, [newer])).toMatchObject({ ok: false, code: "lifecycle_transition_not_allowed" });
  });

  test("later events of OTHER recruitments or pending later events do not block", () => {
    expect(decide(ev("admit_card", "pending"), [ev("result", "active", { recruitment_id: 77 }), ev("result", "pending")])).toMatchObject({ ok: true });
  });

  test("draft content describing another stage than the bound event → 409; stage update without event → 409", () => {
    expect(decide(ev("admit_card", "pending"), [], { draftEventTypeHint: "result" })).toMatchObject({ ok: false, code: "draft_event_type_conflict" });
    expect(
      evaluatePublishLifecycle({ recruitmentId: 41, recruitmentEventId: null, draftEventTypeHint: "answer_key" })
    ).toMatchObject({ ok: false, code: "stage_update_event_missing" });
  });

  test("events list unreadable → 503", () => {
    const e = ev("admit_card", "pending");
    expect(evaluatePublishLifecycle({ recruitmentId: 41, recruitmentEventId: e.id, event: e, events: null })).toMatchObject({
      ok: false,
      httpStatus: 503,
      code: "lifecycle_state_unavailable"
    });
  });
});

describe("Manual Publish controller uses only the server decision", () => {
  let h;
  beforeEach(() => {
    h = loadManualPublish();
  });
  afterAll(() => unloadManualPublish());

  const bound = (eventId = 90) => plainDraft({ recruitment_id: 41, recruitment_event_id: eventId });

  test("forged event_type on a bound draft → 409, no side effects", async () => {
    h.addEvent({ id: 90, recruitment_id: 41, event_type: "admit_card", status: "pending", sequence_order: 40 });
    h.drafts.getDraftById.mockResolvedValue(bound());
    const res = await h.publish({ generatorDraftId: 77, event_type: "final_result" });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "event_type_mismatch", requestedEventType: "final_result", boundEventType: "admit_card" });
    h.expectNoSideEffects();
  });

  test("draft bound to an event of an unrelated recruitment → 409 conflict", async () => {
    h.addEvent({ id: 90, recruitment_id: 77, event_type: "result", status: "pending", sequence_order: 60 });
    h.drafts.getDraftById.mockResolvedValue(bound());
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.body.code).toBe("recruitment_event_binding_conflict");
    h.expectNoSideEffects();
  });

  test("stale lifecycle state (event superseded) → 409", async () => {
    h.addEvent({ id: 90, recruitment_id: 41, event_type: "admit_card", status: "superseded", sequence_order: 40 });
    h.drafts.getDraftById.mockResolvedValue(bound());
    expect((await h.publish({ generatorDraftId: 77 })).body.code).toBe("lifecycle_event_stale");
    h.expectNoSideEffects();
  });

  test("event lookup failure (not 404) → 503, nothing published", async () => {
    h.events.getRecruitmentEvent.mockRejectedValueOnce(new Error("ECONNRESET"));
    h.drafts.getDraftById.mockResolvedValue(bound());
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe("lifecycle_state_unavailable");
    expect(JSON.stringify(res.body)).not.toMatch(/ECONNRESET/);
    h.expectNoSideEffects();
  });

  test("event replaced between the check and the page transaction → 409 and rollback", async () => {
    h.addEvent({ id: 90, recruitment_id: 41, event_type: "admit_card", status: "pending", sequence_order: 40 });
    h.drafts.getDraftById.mockResolvedValue(bound());
    h.pageLink.resolveCanonicalPublicPage.mockResolvedValue({ status: "unique", page: { id: 600, slug: "ssc-chsl-2026" }, pages: [{ id: 600 }] });
    h.conn.query.mockImplementation(async (sql) =>
      /FROM recruitment_events/.test(sql) ? [[{ id: 90, recruitment_id: 41, event_type: "admit_card", status: "superseded" }]] : [[]]
    );
    const res = await h.publish({ generatorDraftId: 77, oldSlug: "ssc-chsl-2026" });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("lifecycle_changed_during_publish");
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
  });

  test("request event_type cannot turn a plain publish into a stage update or create a recruitment", async () => {
    h = loadManualPublish({ editorialAttachment: true });
    h.drafts.getDraftById.mockResolvedValue(plainDraft());
    const res = await h.publish({ generatorDraftId: 77, event_type: "admit_card", confirmRecruitmentIdentity: true });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("recruitment_required_for_lifecycle_update");
    h.expectNoSideEffects();
  });

  test("stage-update draft never falls back to creating a recruitment (flag on, confirm requested)", async () => {
    h = loadManualPublish({ editorialAttachment: true });
    h.drafts.getDraftById.mockResolvedValue(
      plainDraft({ payload: { title: "Admit", data: "x".repeat(40), mergeContext: { event: { type: "admit_card" } } } })
    );
    const res = await h.publish({ generatorDraftId: 77, confirmRecruitmentIdentity: true });
    expect(res.statusCode).toBe(409);
    expect(h.lifecycle.createHumanApprovedRecruitment).not.toHaveBeenCalled();
  });

  test("valid stage update: finalize gets the server event type; correction after a later stage keeps the stage", async () => {
    h.addEvent({ id: 80, recruitment_id: 41, event_type: "admit_card", status: "active", sequence_order: 40 });
    h.addEvent({ id: 90, recruitment_id: 41, event_type: "correction", status: "pending", sequence_order: 20 });
    h.drafts.getDraftById.mockResolvedValue(bound(90));
    h.pageLink.resolveCanonicalPublicPage.mockResolvedValue({ status: "unique", page: { id: 600, slug: "ssc-chsl-2026" }, pages: [{ id: 600 }] });
    h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ id: 600, slug: "ssc-chsl-2026", recruitment_id: 41, raw_text: "[Section: A]\nold" });
    const res = await h.publish({ generatorDraftId: 77, oldSlug: "ssc-chsl-2026" });
    expect(res.statusCode).toBe(200);
    expect(h.finalize).toHaveBeenCalledWith(expect.objectContaining({ eventType: "correction", projectStage: false, recruitmentEventId: 90 }));
    expect(res.body.data.lifecycleNote).toMatch(/Stage stays "admit_card"/);
  });

  test("repeated publish of the same draft is refused (already published)", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ status: "published" }));
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_already_published");
    h.expectNoSideEffects();
  });
});

describe("finalize respects the server stage decision", () => {
  test("projectStage:false never writes the recruitment stage", async () => {
    jest.resetModules();
    const patchRecruitment = jest.fn();
    jest.doMock("../server/services/generatorDraft.service", () => ({ getDraftById: jest.fn(async () => ({ id: 77, status: "published", payload: {} })) }));
    jest.doMock("../server/services/recruitmentReview.service", () => ({ markReviewItemsPublishedForDraft: jest.fn(async () => ({ matched: 0, updated: [] })) }));
    jest.doMock("../server/services/recruitmentPageLink.service", () => ({ linkPage: jest.fn(async () => ({})) }));
    jest.doMock("../server/services/recruitmentEvent.service", () => ({
      getRecruitmentEvent: jest.fn(async () => ({ id: 90, status: "pending", event_type: "correction" })),
      updateRecruitmentEvent: jest.fn(async () => ({}))
    }));
    jest.doMock("../server/repositories/recruitment.repository", () => ({ patchRecruitment }));
    const { finalizeLifecyclePublish } = require("../server/lib/recruitment/lifecycleAtomicPublish");
    const out = await finalizeLifecyclePublish({
      savedPageId: 600,
      publishedSlug: "p",
      generatorDraftId: 77,
      draftMarkedInTransaction: true,
      recruitmentId: 41,
      recruitmentEventId: 90,
      eventType: "correction",
      projectStage: false,
      author: "editor"
    });
    expect(out.stage).toEqual({ skipped: true, reason: "later_stage_active", eventType: "correction" });
    expect(patchRecruitment).not.toHaveBeenCalled();
    for (const p of [
      "../server/services/generatorDraft.service",
      "../server/services/recruitmentReview.service",
      "../server/services/recruitmentPageLink.service",
      "../server/services/recruitmentEvent.service",
      "../server/repositories/recruitment.repository"
    ])
      jest.dontMock(p);
  });
});
