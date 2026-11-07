"use strict";

/**
 * Risk A — an ordinary draft's recruitment binding comes only from its stored linkage columns.
 * Draft content (mergeContext) and request fields never create, replace or override it; drafts whose
 * content disagrees with the stored binding are held (fail closed), never auto-bound.
 * Controller tests are fully mocked (tests/helpers/manualPublishHarness.js); nothing is published.
 */

const { evaluateDraftForPublish, checkDraftAssociation } = require("../server/lib/recruitment/publishDraftGuard");
const { loadManualPublish, unloadManualPublish, plainDraft, BODY_TEXT } = require("./helpers/manualPublishHarness");

function withContext(mergeContext, extra = {}) {
  return plainDraft({ payload: { title: "Manual", data: BODY_TEXT, mergeContext }, ...extra });
}

describe("publish guard: stored linkage is the only binding", () => {
  test("ordinary unbound draft with a forged recruitment id in its content → held, not bound", () => {
    const row = withContext({ recruitment: { id: 41 } });
    const snapshot = JSON.stringify(row);
    const check = evaluateDraftForPublish({ draftRow: row, draftId: 77 });
    expect(check).toMatchObject({ ok: false, httpStatus: 409, code: "draft_association_ambiguous", contentRecruitmentId: 41, draftRecruitmentId: null });
    expect(JSON.stringify(row)).toBe(snapshot);
  });

  test("forged id in content + same id in the request still does not bind", () => {
    const check = evaluateDraftForPublish({ draftRow: withContext({ recruitment: { id: 41 } }), draftId: 77, requestRecruitmentId: 41 });
    expect(check).toMatchObject({ ok: false, code: "draft_association_ambiguous" });
  });

  test("stored binding and content disagree → conflict", () => {
    const check = evaluateDraftForPublish({ draftRow: withContext({ recruitment: { id: 42 } }, { recruitment_id: 41 }), draftId: 77 });
    expect(check).toMatchObject({ ok: false, code: "draft_association_conflict", draftRecruitmentId: 41, contentRecruitmentId: 42 });
  });

  test("event references: content event without stored event → ambiguous; different event → conflict", () => {
    expect(
      checkDraftAssociation(withContext({ recruitment: { id: 41 }, event: { id: 90 } }, { recruitment_id: 41 }), 77)
    ).toMatchObject({ ok: false, code: "draft_association_ambiguous", contentRecruitmentEventId: 90 });
    expect(
      checkDraftAssociation(withContext({ recruitment: { id: 41 }, event: { id: 91 } }, { recruitment_id: 41, recruitment_event_id: 90 }), 77)
    ).toMatchObject({ ok: false, code: "draft_association_conflict" });
  });

  test.each([
    ["mergeContext is a string", "recruitment 41"],
    ["recruitment id is text", { recruitment: { id: "41abc" } }],
    ["recruitment is an array", { recruitment: [41] }],
    ["event id is an object", { recruitment: { id: 41 }, event: { id: { $gt: 0 } } }]
  ])("malformed content reference (%s) → held", (_label, mc) => {
    expect(checkDraftAssociation(withContext(mc, { recruitment_id: 41 }), 77)).toMatchObject({ ok: false, code: "draft_association_ambiguous" });
  });

  test("stored event without a stored recruitment is malformed → conflict", () => {
    expect(checkDraftAssociation(plainDraft({ recruitment_event_id: 90 }), 77)).toMatchObject({ ok: false, code: "draft_association_conflict" });
  });

  test("stage-update content without any binding → held (never treated as a new recruitment)", () => {
    expect(checkDraftAssociation(withContext({ event: { type: "admit_card" } }), 77)).toMatchObject({
      ok: false,
      code: "draft_association_ambiguous"
    });
  });

  test("matching content and binding pass; the event type in content is returned as a hint only", () => {
    const check = evaluateDraftForPublish({
      draftRow: withContext({ recruitment: { id: 41 }, event: { id: 90, type: "ADMIT_CARD" } }, { recruitment_id: 41, recruitment_event_id: 90 }),
      draftId: 77,
      requestRecruitmentId: "41",
      requestRecruitmentEventId: 90
    });
    expect(check).toMatchObject({ ok: true, recruitmentId: 41, recruitmentEventId: 90, eventTypeHint: "admit_card" });
  });

  test("a draft without content references keeps the existing behaviour", () => {
    expect(evaluateDraftForPublish({ draftRow: plainDraft({ recruitment_id: 41 }), draftId: 77 })).toMatchObject({ ok: true, recruitmentId: 41 });
    expect(evaluateDraftForPublish({ draftRow: plainDraft(), draftId: 77 })).toMatchObject({ ok: true, recruitmentId: null });
  });
});

describe("Manual Publish request cannot bind or rebind", () => {
  let h;
  beforeEach(() => {
    h = loadManualPublish();
  });
  afterAll(() => unloadManualPublish());

  test("legacy ambiguous draft → 409, no side effects, draft not modified", async () => {
    const row = withContext({ recruitment: { id: 41 } });
    h.drafts.getDraftById.mockResolvedValue(row);
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "draft_association_ambiguous", contentRecruitmentId: 41, draftRecruitmentId: null });
    expect(h.db.getConnection).not.toHaveBeenCalled();
    h.expectNoSideEffects();
    // The refusal is logged with ids, actor and request id only (no draft content).
    const logged = h.logger.warn.mock.calls.find(([msg]) => msg === "generator: publish association check rejected");
    expect(logged[1]).toEqual({
      code: "draft_association_ambiguous",
      actor: "editor",
      requestId: "req-1",
      draftId: 77,
      draftRecruitmentId: null,
      draftRecruitmentEventId: null,
      contentRecruitmentId: 41
    });
  });

  test("bound draft A, request names recruitment B / event B → 409 mismatch", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 41, recruitment_event_id: 90 }));
    const a = await h.publish({ generatorDraftId: 77, recruitment_id: 42 });
    expect(a.body.code).toBe("recruitment_binding_mismatch");
    const b = await h.publish({ generatorDraftId: 77, recruitment_id: 41, recruitment_event_id: 99 });
    expect(b.body.code).toBe("recruitment_event_binding_mismatch");
    h.expectNoSideEffects();
  });

  test("no draft: a new page cannot be attached from the request", async () => {
    const res = await h.publish({ recruitment_id: 41 });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("recruitment_update_requires_linked_draft");
    h.expectNoSideEffects();
  });

  test("no draft: an unlinked existing page cannot be attached from the request (refused before any transaction)", async () => {
    h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ id: 600, slug: "ssc-chsl-2026", recruitment_id: null });
    const res = await h.publish({ recruitment_id: 41, oldSlug: "ssc-chsl-2026", id: 600 });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("recruitment_update_requires_linked_draft");
    expect(h.db.getConnection).not.toHaveBeenCalled();
    h.expectNoSideEffects();
  });

  test("no draft: event id without recruitment, or non-numeric ids, are refused", async () => {
    expect((await h.publish({ recruitment_event_id: 90 })).body.code).toBe("recruitment_event_binding_conflict");
    expect((await h.publish({ recruitment_id: "41; DROP" })).statusCode).toBe(400);
    h.expectNoSideEffects();
  });

  test("no draft: a recruitment-owned page cannot be edited directly, with or without its own recruitment id", async () => {
    h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ id: 600, slug: "ssc-chsl-2026", recruitment_id: 41, raw_text: BODY_TEXT });
    const repeated = await h.publish({ recruitment_id: 41, oldSlug: "ssc-chsl-2026", id: 600 });
    expect(repeated.statusCode).toBe(409);
    expect(repeated.body.code).toBe("recruitment_update_requires_linked_draft");
    const plain = await h.publish({ oldSlug: "ssc-chsl-2026", id: 600 });
    expect(plain.statusCode).toBe(409);
    expect(plain.body).toMatchObject({ code: "recruitment_page_direct_edit_blocked", recruitmentDetailHref: "/admin/recruitments?recruitment_id=41" });
    h.expectNoSideEffects();
  });

  test("valid explicitly bound draft follows the normal path with the stored ids (mock-only, completes)", async () => {
    h.addEvent({ id: 90, recruitment_id: 41, event_type: "notification", status: "pending", sequence_order: 10 });
    h.drafts.getDraftById.mockResolvedValue(
      withContext({ recruitment: { id: 41 }, event: { id: 90, type: "notification" } }, { recruitment_id: 41, recruitment_event_id: 90 })
    );
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(200);
    expect(h.finalize).toHaveBeenCalledWith(
      expect.objectContaining({ recruitmentId: 41, recruitmentEventId: 90, eventType: "notification", projectStage: true })
    );
    expect(h.postLink.runPostPublishRecruitmentLink.mock.calls[0][0]).toMatchObject({
      body: { generatorDraftId: 77, recruitment_id: 41, recruitment_event_id: 90 },
      audit: expect.objectContaining({ actor: "editor", allowRebind: false })
    });
  });
});

describe("generic draft save cannot plant or change association hints", () => {
  let service;
  let repo;
  const DATA = "z".repeat(40);
  beforeEach(() => {
    jest.resetModules();
    const rows = new Map();
    repo = {
      rows,
      tableExists: jest.fn(async () => true),
      linkageColumnsExist: jest.fn(async () => true),
      countByStatus: jest.fn(async () => 0),
      findById: jest.fn(async (id) => (rows.has(Number(id)) ? JSON.parse(JSON.stringify(rows.get(Number(id)))) : null)),
      insertDraft: jest.fn(async () => 900),
      updateDraft: jest.fn(async () => true)
    };
    jest.doMock("../server/repositories/generatorDraft.repository", () => repo);
    jest.doMock("../server/config/recruitmentLifecycle", () => ({ isRecruitmentEditorialAttachmentEnabled: () => false }));
    service = require("../server/services/generatorDraft.service");
  });

  const save = (args) => service.saveDraft({ rejectRecruitmentRebind: true, ...args });

  test.each(["recruitment_id", "recruitmentId", "recruitment_event_id", "event_id", "event_type", "eventType"])(
    "payload key %s is refused (new draft)",
    async (key) => {
      await expect(save({ payload: { title: "T", data: DATA, [key]: key.includes("type") ? "admit_card" : 41 } })).rejects.toMatchObject({
        statusCode: 409,
        code: "draft_recruitment_rebind_not_allowed"
      });
      expect(repo.insertDraft).not.toHaveBeenCalled();
    }
  );

  test("client mergeContext naming a recruitment is refused for a new and for an existing draft", async () => {
    await expect(save({ payload: { title: "T", data: DATA, mergeContext: { recruitment: { id: 41 } } } })).rejects.toMatchObject({ statusCode: 409 });
    repo.rows.set(8, { id: 8, status: "draft", recruitment_id: null, payload: { title: "T", data: DATA } });
    await expect(save({ id: 8, payload: { title: "T", data: DATA, mergeContext: { recruitment: { id: 41 } } } })).rejects.toMatchObject({ statusCode: 409 });
    expect(repo.updateDraft).not.toHaveBeenCalled();
  });

  test("changing the recruitment / event stored in an existing mergeContext is refused", async () => {
    const mc = { generatorMode: "UPDATE", recruitment: { id: 41, title: "R" }, event: { id: 90, type: "admit_card" } };
    repo.rows.set(8, { id: 8, status: "draft", recruitment_id: 41, recruitment_event_id: 90, payload: { title: "T", data: DATA, mergeContext: mc } });
    for (const forged of [
      { ...mc, recruitment: { id: 42 } },
      { ...mc, event: { id: 91, type: "admit_card" } },
      { ...mc, event: { id: 90, type: "result" } }
    ]) {
      await expect(save({ id: 8, payload: { title: "T", data: DATA, mergeContext: forged } })).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(repo.updateDraft).not.toHaveBeenCalled();
  });

  test("re-sending the unchanged stored mergeContext (older client) and omitting it both save normally", async () => {
    const mc = { generatorMode: "UPDATE", recruitment: { id: 41 }, event: { id: 90, type: "admit_card" } };
    repo.rows.set(8, { id: 8, status: "draft", recruitment_id: 41, recruitment_event_id: 90, payload: { title: "T", data: DATA, mergeContext: mc } });
    await save({ id: 8, payload: { title: "T2", data: DATA, mergeContext: JSON.parse(JSON.stringify(mc)) } });
    await save({ id: 8, payload: { title: "T3", data: DATA } });
    expect(repo.updateDraft).toHaveBeenCalledTimes(2);
    expect(repo.updateDraft.mock.calls[1][1].payload.mergeContext).toEqual(mc);
  });
});

describe("manual update drafts take their association only from the request parent", () => {
  test("client payload mergeContext / association keys are stripped before the Combined Update Draft starts", async () => {
    jest.resetModules();
    const startStageUpdate = jest.fn(async () => ({
      resumed: false,
      workspace: { id: 7 },
      draft: { id: 55, status: "draft", title: "R14", payload: {} },
      recruitmentEventId: 90
    }));
    jest.doMock("../server/services/recruitment.service", () => ({ getRecruitment: jest.fn(async () => ({ id: 14, title: "R14" })) }));
    jest.doMock("../server/services/recruitmentUpdateWorkspace.service", () => ({ startStageUpdate, discardWorkspace: jest.fn() }));
    jest.doMock("../server/services/recruitmentReview.service", () => ({
      listReviewItems: jest.fn(async () => ({ data: [] })),
      saveReviewItem: jest.fn(async () => ({ id: 1 }))
    }));
    const lifecycle = require("../server/services/recruitmentLifecycle.service");
    await lifecycle.createManualRecruitmentUpdate({
      recruitmentId: 14,
      eventType: "admit_card",
      title: "Admit card out",
      payload: { title: "Admit card out", data: BODY_TEXT, mergeContext: { recruitment: { id: 99 } }, recruitment_id: 99, eventType: "result" }
    });
    const args = startStageUpdate.mock.calls[0][0];
    expect(args).toMatchObject({ recruitmentId: 14, eventType: "admit_card", updateText: BODY_TEXT, source: "manual_update" });
    expect(args.extraPayload.mergeContext).toBeUndefined();
    expect(args.extraPayload.recruitment_id).toBeUndefined();
    expect(args.extraPayload.eventType).toBeUndefined();
    for (const p of ["../server/services/recruitment.service", "../server/services/recruitmentUpdateWorkspace.service", "../server/services/recruitmentReview.service"]) jest.dontMock(p);
  });
});
