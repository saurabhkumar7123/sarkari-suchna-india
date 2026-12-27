"use strict";

/**
 * Required scenarios of the unified recruitment publish workflow, at the Manual Publish controller
 * (POST /api/admin/pages → generatePage) with every side effect mocked. Numbers match the
 * acceptance list. DB-level behaviour (transactions, unique keys, triggers, concurrency) is
 * covered against a real isolated MySQL in recruitmentUnifiedPublish.isolatedDb.local.js.
 */

const fs = require("fs");
const path = require("path");
const { loadManualPublish, unloadManualPublish, plainDraft, BODY_TEXT } = require("./helpers/manualPublishHarness");
const { getAutomationFlags, isAutoPublishBlocked, isAutomationDormant, canDeliverTelegram } = require("../server/config/automationFlags");

const SLUG = "ssc-chsl-2026";
const PAGE = { id: 600, slug: SLUG, status: "latest job", recruitment_id: 41, recruitment_event_id: 80, raw_text: BODY_TEXT };
const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

let h;
beforeEach(() => {
  h = loadManualPublish();
  h.addEvent({ id: 80, recruitment_id: 41, event_type: "notification", status: "active", sequence_order: 10 });
  h.addEvent({ id: 90, recruitment_id: 41, event_type: "admit_card", status: "pending", sequence_order: 40 });
  h.addEvent({ id: 95, recruitment_id: 77, event_type: "admit_card", status: "pending", sequence_order: 40 });
  h.pageLink.resolveCanonicalPublicPage.mockResolvedValue({ status: "unique", page: { id: 600, slug: SLUG, recruitment_id: 41 }, pages: [{ id: 600, slug: SLUG }] });
  h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
  h.pageRepository.findPublicRowBySlug.mockResolvedValue({ ...PAGE });
});
afterAll(() => unloadManualPublish());

const admitDraft = (extra = {}) => plainDraft({ recruitment_id: 41, recruitment_event_id: 90, ...extra });
// An Admit Card update carries its (mandatory) Admit Card date row.
const ADMIT_TEXT = `${BODY_TEXT}\nAdmit Card : 20/11/2026`;
const updateBody = (extra = {}) => ({ generatorDraftId: 77, oldSlug: SLUG, id: 600, status: "admit card", text: ADMIT_TEXT, content: ADMIT_TEXT, ...extra });

describe("1–2. direct edit", () => {
  test("1. API: a recruitment-bound live page cannot be edited without its linked draft", async () => {
    const res = await h.publish({ oldSlug: SLUG, id: 600 });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "recruitment_page_direct_edit_blocked", recruitmentDetailHref: "/admin/recruitments?recruitment_id=41" });
    h.expectNoSideEffects();
  });

  test("1. API: linked after the pre-check → the locked row refuses inside the transaction (rollback)", async () => {
    h.pageRepository.findPublicRowBySlug.mockResolvedValueOnce({ ...PAGE, recruitment_id: null }).mockResolvedValue({ ...PAGE });
    const res = await h.publish({ oldSlug: SLUG, id: 600 });
    expect(res.body.code).toBe("recruitment_page_direct_edit_blocked");
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
  });

  test("1. UI: the Generator refuses to load a recruitment page for direct edit and links Recruitment Detail", () => {
    const js = read("public/assets/js/generator.js");
    expect(js).toMatch(/function showRecruitmentPageDirectEditBlocked/);
    expect(js).toMatch(/page\.recruitment_id != null[\s\S]{0,200}showRecruitmentPageDirectEditBlocked\(page\)/);
  });

  test("2. a non-recruitment page keeps the direct-edit workflow (snapshot best-effort, no lifecycle)", async () => {
    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ ...PAGE, recruitment_id: null, recruitment_event_id: null });
    const res = await h.publish({ oldSlug: SLUG, id: 600 });
    expect(res.statusCode).toBe(200);
    expect(h.pageRepository.updatePageBySlug).toHaveBeenCalledTimes(1);
    expect(h.publishTx.snapshotPageBeforeUpdate).toHaveBeenCalledWith(h.conn, expect.objectContaining({ required: false }));
    expect(h.publishTx.applyLifecycleInTransaction).not.toHaveBeenCalled();
  });
});

describe("3–9. linked draft + event validation", () => {
  test("3. a valid linked Admit Card draft publishes onto the canonical page with snapshot + in-transaction lifecycle", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft());
    const res = await h.publish(updateBody());
    expect(res.statusCode).toBe(200);
    expect(h.publishTx.snapshotPageBeforeUpdate).toHaveBeenCalledWith(h.conn, expect.objectContaining({ required: true, draftId: 77, eventId: 90, eventType: "admit_card" }));
    expect(h.publishTx.applyLifecycleInTransaction).toHaveBeenCalledWith(
      h.conn,
      expect.objectContaining({ recruitmentId: 41, recruitmentEventId: 90, eventType: "admit_card", pageId: 600, previousLinkage: { recruitmentId: 41, recruitmentEventId: 80 }, pageVersionId: 900 })
    );
    const snapshotOrder = h.publishTx.snapshotPageBeforeUpdate.mock.invocationCallOrder[0];
    expect(snapshotOrder).toBeLessThan(h.pageRepository.updatePageBySlug.mock.invocationCallOrder[0]);
    expect(h.publishTx.applyLifecycleInTransaction.mock.invocationCallOrder[0]).toBeLessThan(h.conn.commit.mock.invocationCallOrder[0]);
    expect(h.finalize).toHaveBeenCalledWith(expect.objectContaining({ lifecycleAppliedInTransaction: true }));
    expect(res.body.data.pageVersion).toMatchObject({ id: 900, versionNo: 1 });
  });

  test.each([["admit card"], ["result"]])("4–5. a recruitment-bound %s draft without a stage event is refused", async (status) => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 41, recruitment_event_id: null }));
    const res = await h.publish(updateBody({ status }));
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "recruitment_event_required", recruitmentDetailHref: "/admin/recruitments?recruitment_id=41" });
    h.expectNoSideEffects();
  });

  test("5. a Result draft without recruitment and without event cannot create a status page", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ payload: { title: "Result", data: BODY_TEXT, mergeContext: { event: { type: "result" } } } }));
    const res = await h.publish({ generatorDraftId: 77, pageUrl: "ssc-chsl-result" });
    expect(res.statusCode).toBe(409);
    h.expectNoSideEffects();
  });

  test("6. a request naming another recruitment is refused", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft());
    const res = await h.publish(updateBody({ recruitment_id: 77 }));
    expect(res.body.code).toBe("recruitment_binding_mismatch");
    h.expectNoSideEffects();
  });

  test("7. a draft bound to an event of another recruitment, or a forged event id, is refused", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft({ recruitment_event_id: 95 }));
    expect((await h.publish(updateBody())).body.code).toBe("recruitment_event_binding_conflict");
    h.drafts.getDraftById.mockResolvedValue(admitDraft());
    expect((await h.publish(updateBody({ recruitment_event_id: 95 }))).body.code).toBe("recruitment_event_binding_mismatch");
    h.expectNoSideEffects();
  });

  test("8. a missing, malformed or published draft id is refused", async () => {
    h.drafts.getDraftById.mockRejectedValue(Object.assign(new Error("Draft not found"), { statusCode: 404 }));
    expect((await h.publish(updateBody({ generatorDraftId: 404 }))).body.code).toBe("draft_not_found");
    expect((await h.publish(updateBody({ generatorDraftId: "77 OR 1=1" }))).body.code).toBe("invalid_draft_id");
    h.drafts.getDraftById.mockResolvedValue(admitDraft({ status: "published" }));
    expect((await h.publish(updateBody())).body.code).toBe("draft_already_published");
    h.expectNoSideEffects();
  });

  test("8. a draft whose update workspace was discarded (or belongs to another stage) is refused", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft());
    h.publishTx.evaluateWorkspaceForPublish.mockResolvedValueOnce({ ok: false, httpStatus: 409, code: "update_workspace_closed", message: "closed", pendingUpdate: { id: 5 } });
    const res = await h.publish(updateBody());
    expect(res.body).toMatchObject({ code: "update_workspace_closed", pendingUpdate: { id: 5 } });
    h.expectNoSideEffects();
  });

  test("9. publishing onto another recruitment's page is refused", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft());
    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ ...PAGE, recruitment_id: 77 });
    h.pageLink.resolveCanonicalPublicPage.mockResolvedValue({ status: "unique", page: { id: 601, slug: "other-page", recruitment_id: 41 }, pages: [{ id: 601 }] });
    const res = await h.publish(updateBody());
    expect(res.statusCode).toBe(409);
    expect(["slug_mismatch", "page_owned_by_other_recruitment"]).toContain(res.body.code);
    h.expectNoSideEffects();
  });

  test("a stage section status that the bound event does not announce is refused", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft());
    const res = await h.publish(updateBody({ status: "result" }));
    expect(res.body.code).toBe("page_status_stage_mismatch");
    h.expectNoSideEffects();
  });

  test.each([["dv"], ["medical"], ["joining"]])("a %s update writes the Result homepage section even if the form still says Document", async (eventType) => {
    h.addEvent({ id: 96, recruitment_id: 41, event_type: eventType, status: "pending", sequence_order: 80 });
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 41, recruitment_event_id: 96 }));
    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ ...PAGE, status: "document" });
    const text = `${BODY_TEXT}\n${eventType === "dv" ? "Document Verification schedule" : eventType === "medical" ? "Medical examination schedule" : "Joining instructions"}`;
    const res = await h.publish(updateBody({ status: "document", text, content: text }));
    expect(res.statusCode).toBe(200);
    expect(h.pageRepository.updatePageBySlug).toHaveBeenCalledWith(expect.objectContaining({ normalizedStatus: "result" }), h.conn);
  });
});

describe("10–11. template routes cannot bypass the event guard", () => {
  const te = (family) => ({
    runId: 9,
    rules: [{ key: "x", label: "X", requirement: "required", requiredGroup: null, enabled: true }],
    fields: [{ key: "x", label: "X", type: "text", requirement: "required", requiredGroup: null, enabled: true, state: "verified", value: "v", page: 1, evidence: "v", typeErrors: [], correction: { action: "verify", by: "r", at: "2026-10-18T05:00:00.000Z" } }],
    classification: { family },
    matching: { status: "resolved_by_human", blocksPublication: false },
    extraction: { reliable: true }
  });

  test("10. a Template Builder admit-card draft bound only to the recruitment is refused", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 41, payload: { title: "T", data: BODY_TEXT, origin: "template_builder", templateExtraction: te("ADMIT_CARD") } }));
    const res = await h.publish(updateBody());
    expect(res.body.code).toBe("recruitment_event_required");
    h.expectNoSideEffects();
  });

  test("10. a Template Builder draft whose document family contradicts the bound event is refused", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft({ payload: { title: "T", data: BODY_TEXT, origin: "template_builder", templateExtraction: te("RESULT") } }));
    const res = await h.publish(updateBody());
    expect(res.body).toMatchObject({ code: "document_family_event_mismatch", family: "RESULT" });
    h.expectNoSideEffects();
  });

  test("11. a Draft Templates stage update for another stage than the bound event is refused at publish", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft({ payload: { title: "T", data: BODY_TEXT, draftTemplateStageUpdates: [{ stage: "RESULT" }] } }));
    const res = await h.publish(updateBody());
    expect(res.body).toMatchObject({ code: "template_stage_event_mismatch", templateStage: "RESULT", declaredBy: "draftTemplateStageUpdates" });
    h.expectNoSideEffects();
  });

  test("11. the stage-update endpoint itself refuses drafts without the matching stage event (service guard present)", () => {
    const src = read("server/services/draftTemplate.service.js");
    expect(src).toMatch(/STAGE_UPDATE_NEEDS_EVENT/);
    expect(src).toMatch(/STAGE_UPDATE_EVENT_MISMATCH/);
  });
});

describe("14–18. Combined Update Draft at publish", () => {
  test("14. empty optional stage rows are not refused; an empty non-stage row is refused before any write", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft());
    h.publishTx.evaluateWorkspaceForPublish.mockResolvedValue({ ok: true, workspace: { id: 5, mode: "combined" }, storeReady: true });
    const stageEmpty = `${BODY_TEXT}\n\n[Section: Important Dates]\nAdmit Card :\n\n[Section: Important Links]\nAdmit Card =`;
    const allowed = await h.publish(updateBody({ text: stageEmpty, content: stageEmpty }));
    expect(allowed.body.code).not.toBe("combined_update_placeholders");
    const bad = `${BODY_TEXT}\n\n[Section: Important Dates]\nCentre :`;
    const refused = await h.publish(updateBody({ text: bad, content: bad }));
    expect(refused.body).toMatchObject({ code: "combined_update_placeholders" });
  });

  test("15. a failure inside the transaction rolls back: no commit, no file, no finalize", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft());
    h.publishTx.applyLifecycleInTransaction.mockRejectedValueOnce(
      Object.assign(new Error("Stage event #90 changed while publishing. Nothing was published."), { publishStep: true, statusCode: 409, code: "lifecycle_changed_during_publish" })
    );
    const res = await h.publish(updateBody());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("lifecycle_changed_during_publish");
    expect(h.conn.rollback).toHaveBeenCalled();
    expect(h.conn.commit).not.toHaveBeenCalled();
    expect(h.pipeline.stageJobHtmlFile).not.toHaveBeenCalled();
    expect(h.finalize).not.toHaveBeenCalled();
  });

  test("15. a missing version store refuses the recruitment publish (previous page kept)", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft());
    h.publishTx.snapshotPageBeforeUpdate.mockRejectedValueOnce(
      Object.assign(new Error("not applied. Nothing was published."), { publishStep: true, statusCode: 503, code: "page_version_store_unavailable" })
    );
    const res = await h.publish(updateBody());
    expect(res.statusCode).toBe(503);
    expect(h.pageRepository.updatePageBySlug).not.toHaveBeenCalled();
    expect(h.conn.commit).not.toHaveBeenCalled();
  });

  test("17. a replayed publish of the same draft is refused (no second version / event change)", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft({ status: "published" }));
    const res = await h.publish(updateBody());
    expect(res.body.code).toBe("draft_already_published");
    h.expectNoSideEffects();
  });

  test("18. the page changed since the update started → explicit conflict, nothing written", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft());
    h.publishTx.lockWorkspaceForPublish.mockRejectedValueOnce(
      Object.assign(new Error("changed by another publish"), { publishStep: true, statusCode: 409, code: "canonical_page_changed_since_update_started", pendingUpdate: { id: 5 } })
    );
    const res = await h.publish(updateBody());
    expect(res.body).toMatchObject({ code: "canonical_page_changed_since_update_started", pendingUpdate: { id: 5 } });
    expect(h.pageRepository.updatePageBySlug).not.toHaveBeenCalled();
    expect(h.conn.rollback).toHaveBeenCalled();
  });

  test("18. another open update of the same recruitment blocks a second draft's publish", async () => {
    h.drafts.getDraftById.mockResolvedValue(admitDraft());
    h.publishTx.evaluateWorkspaceForPublish.mockResolvedValueOnce({ ok: false, httpStatus: 409, code: "other_pending_update_exists", message: "pending", pendingUpdate: { id: 6 } });
    expect((await h.publish(updateBody())).body.code).toBe("other_pending_update_exists");
    h.expectNoSideEffects();
  });
});

describe("22. safety locks unchanged", () => {
  test("automation dormant, Auto-Publish locked, Telegram off", () => {
    expect(getAutomationFlags().AUTO_PUBLISH_ENABLED).toBe(false);
    expect(isAutoPublishBlocked()).toBe(true);
    expect(isAutomationDormant()).toBe(true);
    expect(canDeliverTelegram()).toBe(false);
  });
});
