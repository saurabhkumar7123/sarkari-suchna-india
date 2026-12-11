"use strict";

/**
 * Draft Review HTTP surface.
 * 1. Through the real app: no session (or a forged token) → 401 for every Draft Review endpoint.
 * 2. Through the draft router with services mocked: invalid ids, body validation (unknown keys are
 *    stripped, so no server-owned key can be sent), reviewer identity from the session only, and
 *    the listing / detail fields the two "open" actions use.
 */

const request = require("supertest");
const jwt = require("jsonwebtoken");

describe("Draft Review endpoints require an admin session", () => {
  const app = require("../server/app");
  const endpoints = [
    ["get", "/api/admin/generator-drafts/57/review"],
    ["post", "/api/admin/generator-drafts/57/review/content"],
    ["post", "/api/admin/generator-drafts/57/review/complete"],
    ["post", "/api/admin/generator-drafts/57/review/reopen"],
    ["get", "/api/admin/generator-drafts"],
    ["post", "/api/admin/generator-drafts"]
  ];

  test.each(endpoints)("%s %s without a session → 401", async (method, url) => {
    const res = await request(app)[method](url).send({ revision: "a".repeat(64), fields: { title: "x" }, by: "attacker" });
    expect(res.status).toBe(401);
  });

  test.each(endpoints)("%s %s with a forged token (no live session) → 401", async (method, url) => {
    const forged = jwt.sign({ type: "access", sid: "not-a-session", username: "attacker" }, "wrong-secret");
    const res = await request(app)[method](url).set("Cookie", `access_token=${forged}`).send({ revision: "a".repeat(64), fields: { title: "x" } });
    expect(res.status).toBe(401);
  });
});

describe("Draft Review routes (services mocked)", () => {
  const express = require("express");
  let app;
  let drafts;
  let review;
  let activity;

  beforeAll(() => {
    jest.resetModules();
    drafts = {
      listDrafts: jest.fn(),
      getDraftWithPublishContext: jest.fn(),
      saveDraft: jest.fn(),
      saveDraftContentEdit: jest.fn(),
      deleteDraftById: jest.fn()
    };
    review = {
      getDraftReview: jest.fn(async (id) => ({ draftId: Number(id), status: "draft" })),
      completeReview: jest.fn(),
      reopenReview: jest.fn(),
      listReviewStatus: jest.requireActual("../server/services/draftReview.service").listReviewStatus
    };
    activity = { recordActivity: jest.fn(async () => {}) };
    jest.doMock("../server/services/generatorDraft.service", () => ({ ...drafts, REVIEW_EDITABLE_FIELDS: ["title", "data", "lastDate", "post_name", "total_posts", "advertisement_no"] }));
    jest.doMock("../server/services/draftReview.service", () => review);
    jest.doMock("../server/services/adminActivity.service", () => activity);
    jest.doMock("../server/services/associationAudit.service", () => ({ auditContextFromRequest: (req, extra) => ({ actor: req.user && req.user.username, ...extra }) }));
    jest.doMock("../server/services/recruitmentUpdateWorkspace.service", () => ({ noteDraftEdited: jest.fn(async () => {}), findForDraft: jest.fn(async () => null), assertDraftDeletable: jest.fn() }));
    jest.doMock("../server/config/generatorDrafts", () => ({ isGeneratorDraftsEnabled: () => true, MAX_GENERATOR_DRAFTS: 20 }));
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { username: "editor" };
      next();
    });
    app.use("/api/admin", require("../server/api/admin/generatorDraft.routes"));
  });

  afterAll(() => {
    for (const m of [
      "../server/services/generatorDraft.service",
      "../server/services/draftReview.service",
      "../server/services/adminActivity.service",
      "../server/services/associationAudit.service",
      "../server/services/recruitmentUpdateWorkspace.service",
      "../server/config/generatorDrafts"
    ])
      jest.dontMock(m);
    jest.resetModules();
  });

  beforeEach(() => jest.clearAllMocks());

  test.each(["abc", "0x1", "1.5", "-3", "9999999999999"])("invalid draft id %s → 400 before any service call", async (id) => {
    for (const [m, path] of [
      ["get", `/api/admin/generator-drafts/${id}/review`],
      ["post", `/api/admin/generator-drafts/${id}/review/content`],
      ["post", `/api/admin/generator-drafts/${id}/review/complete`],
      ["post", `/api/admin/generator-drafts/${id}/review/reopen`]
    ]) {
      const res = await request(app)[m](path).send({ revision: "a".repeat(64), fields: { title: "x" }, reason: "long enough reason" });
      expect([path, res.status]).toEqual([path, 400]);
    }
    expect(review.getDraftReview).not.toHaveBeenCalled();
    expect(drafts.saveDraftContentEdit).not.toHaveBeenCalled();
  });

  test("a missing draft is 404 with the service message", async () => {
    review.getDraftReview.mockRejectedValueOnce(Object.assign(new Error("Draft not found"), { statusCode: 404, code: "draft_not_found" }));
    const res = await request(app).get("/api/admin/generator-drafts/404/review");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, code: "draft_not_found" });
  });

  test("content correction: only content fields reach the service; server-owned keys are stripped", async () => {
    drafts.saveDraftContentEdit.mockResolvedValueOnce({ id: 57 });
    const res = await request(app)
      .post("/api/admin/generator-drafts/57/review/content")
      .send({
        revision: "b".repeat(64),
        fields: { title: "Fixed title", data: "x".repeat(30), draftReview: { status: "complete" }, templateExtraction: {}, creationOrigin: { method: "manual" } },
        recruitment_id: 9
      });
    expect(res.status).toBe(200);
    expect(drafts.saveDraftContentEdit).toHaveBeenCalledWith({
      id: "57",
      fields: { title: "Fixed title", data: "x".repeat(30) },
      expectedRevision: "b".repeat(64),
      audit: expect.objectContaining({ actor: "editor", workflow: "draft_review.content_edit" })
    });
    expect(activity.recordActivity).toHaveBeenCalledWith(expect.objectContaining({ action: "draft_review_content_edit", status: "success", admin: "editor" }));
    expect(review.getDraftReview).toHaveBeenCalledWith(57);
  });

  test("content correction needs a revision and at least one field", async () => {
    for (const body of [{ fields: { title: "x" } }, { revision: "b".repeat(64) }, { revision: "b".repeat(64), fields: {} }, { revision: "zz", fields: { title: "x" } }]) {
      const res = await request(app).post("/api/admin/generator-drafts/57/review/content").send(body);
      expect(res.status).toBe(400);
    }
    expect(drafts.saveDraftContentEdit).not.toHaveBeenCalled();
  });

  test("a stale correction is 409 with its code and is logged as failed", async () => {
    drafts.saveDraftContentEdit.mockRejectedValueOnce(Object.assign(new Error("changed"), { statusCode: 409, code: "STALE_DRAFT_REVISION" }));
    const res = await request(app).post("/api/admin/generator-drafts/57/review/content").send({ revision: "b".repeat(64), fields: { title: "x" } });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("STALE_DRAFT_REVISION");
    expect(activity.recordActivity).toHaveBeenCalledWith(expect.objectContaining({ action: "draft_review_content_edit", status: "fail" }));
  });

  test("complete / reopen: the reviewer is the signed-in admin, never a body field; open checks come back as reasons", async () => {
    review.completeReview.mockResolvedValueOnce({ draftId: 57 });
    await request(app).post("/api/admin/generator-drafts/57/review/complete").send({ revision: "c".repeat(64), note: "ok", by: "someone-else", actor: "x" }).expect(200);
    expect(review.completeReview).toHaveBeenCalledWith("57", { note: "ok", revision: "c".repeat(64) }, "editor");

    review.completeReview.mockRejectedValueOnce(Object.assign(new Error("open"), { statusCode: 409, code: "review_checks_open", reasons: ["Draft checks: 2 open"] }));
    const refused = await request(app).post("/api/admin/generator-drafts/57/review/complete").send({ revision: "c".repeat(64) });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "review_checks_open", reasons: ["Draft checks: 2 open"] });

    const short = await request(app).post("/api/admin/generator-drafts/57/review/reopen").send({ revision: "c".repeat(64), reason: "short" });
    expect(short.status).toBe(400);
    review.reopenReview.mockResolvedValueOnce({ draftId: 57 });
    await request(app).post("/api/admin/generator-drafts/57/review/reopen").send({ revision: "c".repeat(64), reason: "Fee table was wrong" }).expect(200);
    expect(review.reopenReview).toHaveBeenCalledWith("57", { reason: "Fee table was wrong", revision: "c".repeat(64) }, "editor");
  });

  test("the drafts list gives each row its creation origin, review status and both open links", async () => {
    drafts.listDrafts.mockResolvedValueOnce({
      drafts: [
        { id: 57, title: "AI draft", status: "draft", created_at: "2026-11-05", updated_at: "2026-11-06", recruitment_id: 8, recruitment_event_id: 81, recruitmentTitle: "SSC CGL", eventLabel: "notification", payload: { creationOrigin: { method: "ai_generated", channel: "generator" } } },
        { id: 12, title: "Legacy", status: "draft", payload: {} }
      ],
      published: [],
      draftCount: 2,
      maxDrafts: 20
    });
    const res = await request(app).get("/api/admin/generator-drafts").expect(200);
    const [a, b] = res.body.data.drafts;
    expect(a).toMatchObject({ id: 57, reviewHref: "/generator?draftId=57&recruitmentId=8&review=draft", generatorHref: "/generator?draftId=57", creation: { method: "ai_generated", label: "AI Generated" }, review: { status: "not_reviewed" }, recruitmentTitle: "SSC CGL", eventLabel: "notification", recruitmentEventId: 81 });
    expect(a.createdAt).toBe("2026-11-05");
    expect(b).toMatchObject({ reviewHref: "/generator?draftId=12&review=draft", creation: { method: "unknown", label: "Unknown / Legacy" } });
  });

  test("a Generator save passes the editor's content-origin declaration to the service", async () => {
    drafts.saveDraft.mockResolvedValueOnce({ id: 70, title: "t", status: "draft", payload: {} });
    await request(app).post("/api/admin/generator-drafts").send({ payload: { title: "New draft", data: "x".repeat(30) }, contentOrigin: { aiConversions: [] } }).expect(200);
    expect(drafts.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ generatorContentOrigin: { aiConversions: [] }, rejectRecruitmentRebind: true }));
    drafts.saveDraft.mockResolvedValueOnce({ id: 71, title: "t", status: "draft", payload: {} });
    await request(app).post("/api/admin/generator-drafts").send({ payload: { title: "Old client", data: "x".repeat(30) } }).expect(200);
    expect(drafts.saveDraft).toHaveBeenLastCalledWith(expect.objectContaining({ generatorContentOrigin: null }));
  });

  test("marking a draft published outside Manual Publish stays refused", async () => {
    const res = await request(app).post("/api/admin/generator-drafts/57/mark-published").send({ publishedSlug: "x" });
    expect(res.status).toBe(410);
    expect(res.body.code).toBe("mark_published_retired");
  });
});
