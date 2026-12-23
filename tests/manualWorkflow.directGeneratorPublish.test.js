"use strict";

/**
 * Manual PDF workflow without the Review Center, end to end through the real guards:
 *   Template Builder (selected extraction template) → verify → draft → Generator → Manual Publish
 * (real generatePage controller, real publish / review / rejected-content guards, I/O mocked).
 *
 * Also pins what must not change: monitoring-origin review items still need Approve, a manual
 * draft's own template checks still block, legacy Review Center items still guard their drafts,
 * and the automation / auto-publish / Telegram / AI switches stay off.
 */

const { loadManualPublish, unloadManualPublish, plainDraft, BODY_TEXT } = require("./helpers/manualPublishHarness");
const { buildService, pdfFile, chsl, clone } = require("./fixtures/templates/templateBuilderTransactionalFakes");

const REVIEW_REPO = "../server/repositories/recruitmentReview.repository";
const SCHEMA_GUARD = "../server/lib/enterprise/base/schemaGuard";
const AUDIT_REPO = "../server/repositories/enterprise/auditEnterprise.repository";
const LOCAL_MOCKS = [REVIEW_REPO, SCHEMA_GUARD, AUDIT_REPO];
const admin = { username: "admin" };

/** Manual Template Builder draft with every required value verified against the PDF (built-in template chosen). */
async function verifiedManualDraft({ verify = true } = {}) {
  const tb = buildService();
  let run = await tb.svc.processPdf(
    { file: pdfFile("CHSL", `direct-${Math.random()}`), sourceUrl: chsl.NOTIFICATION_PDF_URL, templateRef: "system:NEW_RECRUITMENT" },
    admin
  );
  expect(run.result.selection).toMatchObject({ mode: "admin_selected" });
  if (verify) {
    const seen = new Set();
    for (const f of run.result.fields.filter((x) => x.requirement === "required" && x.enabled)) {
      const group = f.requiredGroup || f.key;
      if (seen.has(group) || f.state !== "extracted") continue;
      seen.add(group);
      run = await tb.svc.correctRunField(run.id, f.key, { revision: run.revision, action: "verify" }, admin);
    }
  }
  const out = await tb.svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
  return { tb, run, out, draft: clone(tb.db.drafts.get(out.draftId)) };
}

describe("Manual PDF → selected template → draft → Generator → Manual Publish (no Review Center)", () => {
  let h;
  let store;

  beforeEach(() => {
    store = { drafts: new Map(), reviews: new Map() };
    const reviewRepo = {
      tableExists: jest.fn(async () => true),
      findById: jest.fn(async (id) => clone(store.reviews.get(Number(id)) || null)),
      findByDraftId: jest.fn(async (draftId) =>
        [...store.reviews.values()].filter((r) => Number(r.processor_output && r.processor_output.draftId) === Number(draftId)).map(clone)
      ),
      findRejectedWithDraftPayload: jest.fn(async () => []),
      markPublished: jest.fn(async () => null)
    };
    jest.doMock(REVIEW_REPO, () => reviewRepo);
    jest.doMock(SCHEMA_GUARD, () => ({ tableExists: jest.fn(async () => true) }));
    jest.doMock(AUDIT_REPO, () => ({ recordEvent: jest.fn(async () => ({})) }));
    h = loadManualPublish();
    jest.dontMock("../server/services/recruitmentReview.service");
    h.drafts.getDraftById.mockImplementation(async (id) => clone(store.drafts.get(Number(id)) || null));
    h.drafts.markDraftPublishedInTransaction.mockImplementation(async (_conn, id) => {
      store.drafts.get(Number(id)).status = "published";
      return true;
    });
  });

  afterEach(() => {
    for (const p of LOCAL_MOCKS) jest.dontMock(p);
  });
  afterAll(() => unloadManualPublish());

  test("the verified manual draft publishes directly from the Generator; every gate ran and the publish is logged", async () => {
    const { tb, out, draft } = await verifiedManualDraft();
    expect(out).toMatchObject({ created: true, reviewId: null, generatorHref: `/generator?draftId=${out.draftId}` });
    expect(tb.reviewService.saveReviewItem).not.toHaveBeenCalled();
    expect(draft.payload.templateExtraction.selection).toMatchObject({ mode: "admin_selected" });
    const state = await tb.svc.getDraftState(out.draftId);
    expect(state.workflow).toMatchObject({ review: "not_required", publish: "ready" });

    store.drafts.set(out.draftId, draft);
    const res = await h.publish({ generatorDraftId: out.draftId });
    expect(res.statusCode).toBe(200);
    expect(h.conn.commit).toHaveBeenCalledTimes(1);
    expect(h.drafts.markDraftPublishedInTransaction).toHaveBeenCalledWith(h.conn, out.draftId, expect.anything());
    expect(store.drafts.get(out.draftId).status).toBe("published");
    expect(h.activity.logGeneratorActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "page_publish", status: "success" }));
    // A person published it: the request carried the admin session, not an automation context.
    expect(h.activity.logGeneratorActivity.mock.calls[0][0].user).toEqual({ username: "editor" });
  });

  test("no bypass: an unverified manual draft is still refused by its own Template Builder checks", async () => {
    const { out, draft } = await verifiedManualDraft({ verify: false });
    store.drafts.set(out.draftId, draft);
    const res = await h.publish({ generatorDraftId: out.draftId });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("template_validation_blocks_publish");
    expect(res.body.blocks.map((b) => b.code)).toContain("REQUIRED_FIELD_UNRESOLVED");
    expect(res.body.templateBuilderHref).toBe(`/generator?draftId=${out.draftId}&review=draft`);
    h.expectNoSideEffects();
  });

  test("no bypass: tampering with the stored template state of a manual draft is refused", async () => {
    const { out, draft } = await verifiedManualDraft();
    draft.payload.templateExtraction.fields = draft.payload.templateExtraction.fields.map((f) => (f.requirement === "required" ? { ...f, state: "verified", correction: null } : f));
    store.drafts.set(out.draftId, draft);
    const res = await h.publish({ generatorDraftId: out.draftId });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("template_validation_blocks_publish");
    h.expectNoSideEffects();
  });

  test("legacy record: a manual draft whose older Review Center item still needs matching stays blocked", async () => {
    const { out, draft } = await verifiedManualDraft();
    store.drafts.set(out.draftId, draft);
    store.reviews.set(950, { id: 950, update_id: null, status: "needs_matching", processor_output: { origin: "template_builder", draftId: out.draftId }, payload: {} });
    const res = await h.publish({ generatorDraftId: out.draftId });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "review_item_needs_matching", reviewIds: [950] });
    h.expectNoSideEffects();
    // A legacy pending manual item needs no Approve.
    store.reviews.get(950).status = "pending";
    const ok = await h.publish({ generatorDraftId: out.draftId });
    expect(ok.statusCode).toBe(200);
  });

  test("automation: a monitoring-origin item still needs Approve before Manual Publish (Approve does not publish)", async () => {
    store.drafts.set(77, plainDraft({ payload: { title: "Detected", data: BODY_TEXT, updateId: 5 } }));
    store.reviews.set(90, { id: 90, update_id: 5, status: "pending", processor_output: { draftId: 77 }, payload: {} });
    const refused = await h.publish({ generatorDraftId: 77 });
    expect(refused.statusCode).toBe(409);
    expect(refused.body).toMatchObject({ code: "review_item_not_approved", reviewIds: [90] });
    h.expectNoSideEffects();
    expect(store.drafts.get(77).status).toBe("draft");

    store.reviews.get(90).status = "approved";
    const published = await h.publish({ generatorDraftId: 77 });
    expect(published.statusCode).toBe(200);
  });

  test("automation provenance wins over a manual marker: an item with update_id is never treated as manual", async () => {
    const { out, draft } = await verifiedManualDraft();
    store.drafts.set(out.draftId, draft);
    store.reviews.set(91, { id: 91, update_id: 12, status: "pending", processor_output: { origin: "template_builder", draftId: out.draftId }, payload: {} });
    const res = await h.publish({ generatorDraftId: out.draftId });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("review_item_not_approved");
    h.expectNoSideEffects();
    const { classifyReviewOrigin, isMonitoringReviewRow } = require("../server/lib/recruitment/contentOrigin");
    expect(isMonitoringReviewRow(store.reviews.get(91))).toBe(true);
    expect(classifyReviewOrigin(store.reviews.get(91)).group).not.toBe("manual");
  });
});

describe("switches stay off", () => {
  test("automation dormant, auto-publish blocked, Telegram and AI assist off", () => {
    const flags = require("../server/config/automationFlags");
    expect(flags.isAutomationDormant()).toBe(true);
    expect(flags.isAutoPublishBlocked()).toBe(true);
    expect(flags.canDeliverTelegram()).toBe(false);
    const tbLib = require("../server/lib/recruitment/templateBuilder");
    expect(tbLib.templateBuilderAi().status).toMatchObject({ available: false, optedIn: false, providerId: "none" });
  });
});
