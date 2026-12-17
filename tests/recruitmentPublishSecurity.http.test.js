"use strict";

/**
 * Manual Publish through the real HTTP route chain — POST /api/admin/pages with
 * normalizeGeneratorBody → Joi (adminPagePayloadSchema) → validatePage → generatePage — so the
 * Generator body normalizer runs exactly as in production. DB, files and lifecycle side effects are
 * the manual-publish harness mocks. Real MySQL + the full admin middleware (auth, CSRF) are covered
 * by tests/recruitmentPublishSecurity.httpIsolatedDb.local.js against an isolated server.
 */

const request = require("supertest");
const { loadManualPublish, unloadManualPublish, plainDraft } = require("./helpers/manualPublishHarness");
const { buildCombinedStageDraftText } = require("../server/lib/recruitment/combinedUpdateDraft");
const { normalizeGeneratorPageContent } = require("../generator/lib/normalizeGeneratorInput");

const SLUG = "ssc-cgl-2026";
const PAGE_TITLE = "SSC CGL 2026 Notification for Group B and C posts";
const PAGE_TEXT = `[Section: Short Information]
SSC CGL 2026 notification for 17727 Group B and C posts (PwD candidates eligible).

[Section: Important Dates]
Application Start : 01/09/2026
Last Date : 30/09/2026

[Section: Application Fee]
General / OBC : 100/-

[Section: Important Links]
Apply Online=https://ssc.gov.in/apply
Notification=https://ssc.gov.in/cgl.pdf`;
const PAGE = { id: 600, slug: SLUG, title: PAGE_TITLE, status: "latest job", recruitment_id: 41, recruitment_event_id: 80, raw_text: PAGE_TEXT };
const COMBINED = buildCombinedStageDraftText({ existingText: PAGE_TEXT, eventType: "admit_card" }).text;
const WS = { id: 5, mode: "combined", status: "editing", open: true, draftId: 77, recruitmentId: 41, recruitmentEventId: 90, eventType: "admit_card" };
const VALID = PAGE_TEXT.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nAdmit Card : 20/11/2026").replace(
  "Notification=https://ssc.gov.in/cgl.pdf",
  "Notification=https://ssc.gov.in/cgl.pdf\nAdmit Card=https://ssc.gov.in/admit"
);
const EMPTY_STAGE = PAGE_TEXT.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nAdmit Card :").replace(
  "Notification=https://ssc.gov.in/cgl.pdf",
  "Notification=https://ssc.gov.in/cgl.pdf\nAdmit Card="
);

let h;
let app;
let logSpy;
let warnSpy;

function buildApp() {
  // admin.validation reads the event type list from the (mocked) event service.
  Object.assign(h.events, {
    EVENT_TYPES: ["notification", "short_notification", "correction", "exam_date", "city_intimation", "admit_card", "answer_key", "objection", "result", "final_result", "dv", "medical", "joining"],
    EVENT_STATUSES: ["pending", "active", "superseded", "cancelled"]
  });
  const express = require("express");
  const router = require("../server/api/admin/generator.routes");
  const a = express();
  a.use(express.json({ limit: "2mb" }));
  a.use((req, _res, next) => {
    req.user = { username: "editor", id: 1 };
    next();
  });
  a.use("/api/admin", router);
  return a;
}

beforeEach(() => {
  logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  h = loadManualPublish();
  h.addEvent({ id: 80, recruitment_id: 41, event_type: "notification", status: "active", sequence_order: 10 });
  h.addEvent({ id: 90, recruitment_id: 41, event_type: "admit_card", status: "pending", sequence_order: 40 });
  h.pageLink.resolveCanonicalPublicPage.mockResolvedValue({ status: "unique", page: { id: 600, slug: SLUG, recruitment_id: 41 }, pages: [{ id: 600, slug: SLUG }] });
  h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
  h.pageRepository.findPublicRowBySlug.mockResolvedValue({ ...PAGE });
  h.drafts.getDraftById.mockResolvedValue(
    plainDraft({ recruitment_id: 41, recruitment_event_id: 90, payload: { title: PAGE_TITLE, data: COMBINED, mergeApplied: true } })
  );
  h.publishTx.evaluateWorkspaceForPublish.mockResolvedValue({ ok: true, workspace: { ...WS }, storeReady: true });
  app = buildApp();
});
afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  delete process.env.RECRUITMENT_STAGE_CONTENT_RULES;
});
afterAll(() => unloadManualPublish());

const post = (text, extra = {}) =>
  request(app)
    .post("/api/admin/pages")
    .set("Content-Type", "application/json")
    .send({ title: PAGE_TITLE, status: "admit card", content: text, text, pageUrl: SLUG, oldSlug: SLUG, id: "600", generatorDraftId: 77, ...extra });
const blockCodes = (res) => (res.body.blocks || []).map((b) => `${b.code}:${b.label}`).sort();

describe("P0-1 empty optional stage fields do not block publish (HTTP route + normalizer)", () => {
  test("Add Stage text has no empty Admit Card rows", () => {
    expect(COMBINED).not.toMatch(/^Admit Card :$/m);
    expect(COMBINED).not.toMatch(/^Admit Card =$/m);
  });

  test("empty Admit Card date and link → published", async () => {
    const res = await post(EMPTY_STAGE);
    expect(res.status).toBe(200);
    expect(h.pageRepository.updatePageBySlug.mock.calls[0][0].text).toBe(EMPTY_STAGE);
  });

  test("Admit Card without a date or a link row → published", async () => {
    const res = await post(PAGE_TEXT);
    expect(res.status).toBe(200);
  });

  test("a required link override still refuses a missing Admit Card link", async () => {
    process.env.RECRUITMENT_STAGE_CONTENT_RULES = JSON.stringify({ admit_card: { link: "required" } });
    const strict = await post(VALID.replace("\nAdmit Card=https://ssc.gov.in/admit", ""));
    expect(strict.status).toBe(409);
    expect(strict.body.code).toBe("stage_required_field_missing");
    expect(blockCodes(strict)).toEqual(["stage_link_missing:Admit Card"]);
    h.expectNoSideEffects();
  });

  test("an empty non-stage row still blocks, and nothing is written", async () => {
    const text = PAGE_TEXT.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nCentre :");
    const res = await post(text);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("combined_update_placeholders");
    expect(blockCodes(res)).toEqual(["placeholder_row:Centre"]);
    h.expectNoSideEffects();
  });

  test("an invalid stage date still blocks", async () => {
    const text = PAGE_TEXT.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nAdmit Card : not a date");
    const res = await post(text);
    expect(res.status).toBe(409);
    expect(blockCodes(res)).toEqual(["stage_date_invalid:Admit Card"]);
    h.expectNoSideEffects();
  });

  test("valid date + valid link → 200; the page gets the submitted text unchanged (no title-case / label rewrite)", async () => {
    const res = await post(VALID);
    expect(res.status).toBe(200);
    const saved = h.pageRepository.updatePageBySlug.mock.calls[0][0];
    expect(saved.text).toBe(VALID);
    expect(saved.text).toContain("Group B and C posts (PwD candidates eligible)");
    expect(saved.text).toContain("General / OBC : 100/-");
    expect(normalizeGeneratorPageContent(VALID)).not.toBe(VALID);
    expect(saved.title).toBe(PAGE_TITLE);
  });

  test("identical result whether the client sends the raw or the already-normalized text", async () => {
    const invalid = PAGE_TEXT.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nAdmit Card : not a date");
    const nonStage = PAGE_TEXT.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nCentre :");
    for (const text of [invalid, nonStage]) {
      const raw = await post(text);
      const normalized = await post(normalizeGeneratorPageContent(text));
      expect(normalized.status).toBe(raw.status);
      expect(normalized.body.code).toBe(raw.body.code);
      expect(blockCodes(normalized)).toEqual(blockCodes(raw));
    }
    h.expectNoSideEffects();
  });

  test("delta update: the final page is re-validated inside the transaction (required date override → 409, rolled back)", async () => {
    process.env.RECRUITMENT_STAGE_CONTENT_RULES = JSON.stringify({ admit_card: { date: "required" } });
    h.publishTx.evaluateWorkspaceForPublish.mockResolvedValue({ ok: true, workspace: { ...WS, mode: "delta" }, storeReady: true });
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 41, recruitment_event_id: 90, payload: { title: "Workbench delta", data: "[Section: Admit Card Details]\nAdmit card released." } }));
    const res = await post("[Section: Admit Card Details]\nAdmit card released for the exam.", { title: "Workbench delta draft" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("stage_required_field_missing");
    expect(h.conn.rollback).toHaveBeenCalled();
    expect(h.pageRepository.updatePageBySlug).not.toHaveBeenCalled();
    expect(h.conn.commit).not.toHaveBeenCalled();
  });

  test("a readiness PASS does not authorize: invalid content after it is validated again and refused", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 41, recruitment_event_id: 90, payload: { title: PAGE_TITLE, data: VALID, mergeApplied: true } }));
    const res = await post(PAGE_TEXT.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nAdmit Card : not a date"));
    expect(res.status).toBe(409);
    h.expectNoSideEffects();
  });
});

describe("P1 canonical title of a recruitment page", () => {
  test("a delta / draft title never renames the canonical page without an explicit, reasoned title change", async () => {
    const res = await post(VALID, { title: "Iso-test CGL Final Result (Workbench Delta)" });
    expect(res.status).toBe(200);
    expect(h.pageRepository.updatePageBySlug.mock.calls[0][0].title).toBe(PAGE_TITLE);
    expect(res.body.data.canonicalTitle).toMatchObject({ changed: false, preserved: true, title: PAGE_TITLE });
  });

  test("confirmTitleChange + reason renames it and the version records the change", async () => {
    const res = await post(VALID, { title: "SSC CGL 2026 Admit Card Out", confirmTitleChange: true, titleChangeReason: "Official title changed by SSC" });
    expect(res.status).toBe(200);
    expect(h.pageRepository.updatePageBySlug.mock.calls[0][0].title).toBe("SSC CGL 2026 Admit Card Out");
    expect(h.publishTx.snapshotPageBeforeUpdate.mock.calls[0][1].changeSummary).toMatch(/title changed \(Official title changed by SSC\)/);
    const short = await post(VALID, { title: "Another Title Here", confirmTitleChange: true, titleChangeReason: "short" });
    expect(h.pageRepository.updatePageBySlug.mock.calls[1][0].title).toBe(PAGE_TITLE);
    expect(short.body.data.canonicalTitle.changed).toBe(false);
  });
});

describe("P0-2 a recruitment-bound publish needs its update workspace (controller defence)", () => {
  test("binding ids alone (no workspace) → 409 update_workspace_required, nothing written", async () => {
    h.publishTx.evaluateWorkspaceForPublish.mockResolvedValue({ ok: true, workspace: null, storeReady: true });
    const res = await post(VALID);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("update_workspace_required");
    h.expectNoSideEffects();
  });

  test("workspace store missing → 503, nothing written", async () => {
    h.publishTx.evaluateWorkspaceForPublish.mockResolvedValue({ ok: true, workspace: null, storeReady: false });
    const res = await post(VALID);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("update_workspace_store_unavailable");
    h.expectNoSideEffects();
  });

  test("workspace lost under the lock → 409, rolled back", async () => {
    h.publishTx.lockWorkspaceForPublish.mockResolvedValueOnce({ workspace: null });
    const res = await post(VALID);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("update_workspace_required");
    expect(h.conn.rollback).toHaveBeenCalled();
    expect(h.pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  });

  test("a client workspace id is only compared on the server; the locked event is passed to the workspace lock", async () => {
    await post(VALID, { updateWorkspaceId: 99 });
    expect(h.publishTx.evaluateWorkspaceForPublish).toHaveBeenCalledWith(expect.objectContaining({ draftId: 77, recruitmentId: 41, recruitmentEventId: 90, requestedWorkspaceId: 99 }));
    expect(h.publishTx.lockWorkspaceForPublish.mock.calls[0][1].lockedEvent).toMatchObject({ id: 90, status: "pending", event_type: "admit_card" });
  });

  test("non-recruitment draft publish keeps working without a workspace", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ payload: { title: "Syllabus", data: "[Section: Short Information]\nCGL syllabus page body text." } }));
    h.publishTx.evaluateWorkspaceForPublish.mockResolvedValue({ ok: true, workspace: null, storeReady: true });
    h.pageRepository.findPublicRowBySlug.mockResolvedValue(null);
    const res = await request(app)
      .post("/api/admin/pages")
      .send({ title: "CGL Syllabus 2026", status: "syllabus", content: "[Section: Short Information]\nCGL syllabus page body text.", pageUrl: "cgl-syllabus-2026", generatorDraftId: 77 });
    expect(res.status).toBe(200);
    expect(h.pageRepository.insertPage).toHaveBeenCalledTimes(1);
  });
});

describe("P1 normalizer: untouched text of a live page is kept as published", () => {
  test("direct edit of a non-recruitment page: unchanged lines stay exactly as stored, new lines are normalized", async () => {
    const live = { id: 700, slug: "cgl-syllabus", title: "CGL syllabus and pattern", status: "syllabus", recruitment_id: null, recruitment_event_id: null, raw_text: "[Section: Short Information]\nSyllabus for group b and c posts.\nPaper : objective type" };
    h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 700 });
    h.pageRepository.findPublicRowBySlug.mockResolvedValue(live);
    const text = `${live.raw_text}\nnew line about the exam pattern`;
    const res = await request(app).post("/api/admin/pages").send({ title: live.title, status: "syllabus", content: text, pageUrl: "cgl-syllabus", oldSlug: "cgl-syllabus", id: "700" });
    expect(res.status).toBe(200);
    const saved = h.pageRepository.updatePageBySlug.mock.calls[0][0];
    expect(saved.title).toBe("CGL syllabus and pattern");
    expect(saved.text.split("\n").slice(0, 3).join("\n")).toBe(live.raw_text);
    expect(saved.text.split("\n")[3]).toBe(normalizeGeneratorPageContent("new line about the exam pattern"));
  });
});
