"use strict";

/**
 * Recruitment Manager simplification:
 *   - the list has no Status filter; a recruitment is only Open / Closed;
 *   - Event Timeline has no separate event Status control (status is set by the workflow);
 *   - Recruitment Details has no Draft Linking / Page Linking; their APIs are gone (404 with a session);
 *   - a draft is linked only in the Generator or Draft Review; the read-only draft view stays.
 * Real app with a mocked session store and mocked services — no MySQL writes.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("Recruitment Manager UI (source)", () => {
  const html = read("private/admin-recruitments.html");
  const js = read("public/assets/js/admin-recruitment-operations.js");

  test("list: no Status filter, no Bulk Status Update; Open / Closed column and Bulk Close / Reopen", () => {
    expect(html).not.toContain('id="recruitmentStateFilter"');
    expect(html).not.toContain('value="status_update"');
    expect(html).toContain('<option value="archive">Bulk Close</option>');
    expect(html).toContain('<option value="restore">Bulk Reopen</option>');
    expect(js).not.toMatch(/lifecycle_state: byId\("recruitmentStateFilter"\)|params\.set\("lifecycle_state"/);
    expect(js).toContain("${openCloseHtml(row)}");
    expect(js).not.toContain("status_update");
  });

  test("detail: the only status control is Close / Reopen; the stage follows the Event Timeline", () => {
    expect(html).toContain('id="recruitmentOpenCloseBtn"');
    expect(html).not.toContain('id="archiveRecruitmentBtn"');
    expect(html).not.toContain('id="recruitmentLifecycle"');
    expect(js).toContain('lifecycle_state: closing ? "closed" : "open"');
    const payload = js.slice(js.indexOf("function recruitmentPayload"), js.indexOf("async function saveRecruitment"));
    expect(payload).not.toContain("lifecycle_state");
    expect(html).toContain('id="lifecycleCurrentStage"');
  });

  test("Event Timeline: no event Status field; history stays visible as a read-only note", () => {
    expect(html).not.toContain('id="eventStatus"');
    expect(js).not.toContain("eventStatus");
    const save = js.slice(js.indexOf("async function saveEvent"), js.indexOf("async function deleteEvent"));
    expect(save).not.toMatch(/\bstatus:/);
    expect(js).toContain('active: "Published (current stage)"');
    expect(js).toContain('superseded: "Published earlier"');
    expect(js).toContain("eventHistoryNote(event)");
  });

  test("Recruitment Details: no draft or page linking UI; the draft and canonical page stay visible read-only", () => {
    for (const id of ["draftBindForm", "draftBindSelect", "draftBindEventSelect", "attachDraftBtn", "replaceDraftBtn", "refreshDraftsBtn", "draftBindingRows", "pageLinkForm", "pageLinkSlug", "pageLinkEvent", "validatePageBtn", "pageLinkRows"]) {
      expect(html).not.toContain(`id="${id}"`);
    }
    expect(js).not.toMatch(/draft-binding\/(attach|detach|replace)|draft-bindings\/available-drafts|page-linkages|data-detach-draft|data-unlink-page/);
    expect(html).toContain('id="romBindingVisual"');
    expect(html).toContain('id="lifecyclePendingDrafts"');
    expect(html).toContain('id="lifecyclePublishedHistory"');
    expect(html).toContain('id="canonicalPageLifecycle"');
    expect(js).toContain("/draft-binding`");
  });

  test("operator guidance points to the Generator / Draft Review, never to the removed forms", () => {
    const sources = [
      "public/assets/js/admin-recruitment-operations.js",
      "public/assets/js/admin-recruitment-page-lifecycle.js",
      "public/assets/js/admin-editorial-review.js",
      "public/assets/js/generator-draft-template.js",
      "server/services/generatorDraft.service.js",
      "server/services/recruitmentUpdateWorkspace.service.js",
      "server/services/recruitmentIntegrity.service.js",
      "server/services/draftReview.service.js",
      "server/services/draftTemplate.service.js",
      "server/lib/recruitment/publishDraftGuard.js",
      "server/controllers/admin/generator.controller.js"
    ];
    for (const rel of sources) {
      expect([rel, /Recruitments → (Draft binding|Page linkage)|in (Draft binding|Page linkage)\b|\(Drafts tab\)/.test(read(rel))]).toEqual([rel, false]);
    }
  });
});

describe("validation: Open / Close only, no event status, no bulk status update", () => {
  const v = require("../server/validations/admin.validation");

  test("recruitment create / update accept only open or closed", () => {
    for (const state of ["open", "closed", "OPEN"]) expect(v.recruitmentUpdateSchema.validate({ lifecycle_state: state }).error).toBeFalsy();
    for (const state of ["announced", "exam_scheduled", "post_exam", "results"]) {
      expect(v.recruitmentUpdateSchema.validate({ lifecycle_state: state }).error).toBeTruthy();
      expect(v.recruitmentCreateSchema.validate({ title: "T", slug: "t", lifecycle_state: state }).error).toBeTruthy();
    }
    expect(v.recruitmentCreateSchema.validate({ title: "T", slug: "t" }).error).toBeFalsy();
  });

  test("bulk: status_update is gone; close / reopen remain", () => {
    const base = { ids: [1], confirm: true };
    expect(v.recruitmentBulkSchema.validate({ ...base, action: "status_update", lifecycle_state: "results" }).error).toBeTruthy();
    expect(v.recruitmentBulkSchema.validate({ ...base, action: "archive" }).error).toBeFalsy();
    expect(v.recruitmentBulkSchema.validate({ ...base, action: "restore", lifecycle_state: "open" }).error).toBeFalsy();
    expect(require("../server/services/recruitmentBulk.service").BULK_ACTIONS).not.toContain("status_update");
    expect(require("../server/services/recruitmentBulk.service").BULK_ACTIONS).not.toContain("delete");
    expect(v.recruitmentBulkSchema.validate({ ...base, action: "delete" }).error).toBeTruthy();
  });

  test("linking schemas are removed", () => {
    for (const name of ["pageLinkageLinkSchema", "pageLinkagePageRefSchema", "pageLinkageListQuerySchema", "recruitmentDraftAttachSchema", "recruitmentDraftDetachSchema", "recruitmentDraftReplaceSchema"]) {
      expect([name, v[name]]).toEqual([name, undefined]);
    }
  });
});

describe("real app: removed linking APIs answer 404 with a session; the read-only draft view stays", () => {
  let request;
  let app;
  let token;
  const getBinding = jest.fn(async (rid) => ({ recruitment: { id: Number(rid) }, drafts: [], primaryDraftId: null, bindingStatus: "no_draft" }));
  const linkPage = jest.fn();

  beforeAll(() => {
    jest.resetModules();
    jest.doMock("../server/controllers/admin/auth.controller", () => ({
      ...jest.requireActual("../server/controllers/admin/auth.controller"),
      isSessionActive: async (sid) => sid === "test-session",
      touchSessionActivity: async () => {}
    }));
    jest.doMock("../server/services/recruitmentDraftBinding.service", () => ({
      ...jest.requireActual("../server/services/recruitmentDraftBinding.service"),
      getBinding
    }));
    jest.doMock("../server/services/recruitmentPageLink.service", () => ({ ...jest.requireActual("../server/services/recruitmentPageLink.service"), linkPage }));
    jest.doMock("../server/services/adminActivity.service", () => ({ ...jest.requireActual("../server/services/adminActivity.service"), recordActivity: jest.fn(async () => {}) }));
    request = require("supertest");
    app = require("../server/app");
    token = require("jsonwebtoken").sign({ sid: "test-session", type: "access", username: "admin" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  });

  async function session() {
    const res = await request(app).get("/api/admin/csrf-token").set("Cookie", `access_token=${token}`);
    expect(res.status).toBe(200);
    const secret = (res.headers["set-cookie"] || []).map((c) => c.split(";")[0]).find((c) => c.startsWith("_csrf="));
    return { csrf: res.body.csrfToken, cookie: `access_token=${token}; ${secret}` };
  }

  test("without a session everything under /api/admin stays 401", async () => {
    expect((await request(app).get("/api/admin/recruitments/1/draft-binding")).status).toBe(401);
    expect((await request(app).post("/api/admin/page-linkages").send({ slug: "x", recruitment_id: 1 })).status).toBe(401);
  });

  test.each([
    ["POST", "/api/admin/recruitments/24/draft-binding/attach", { draft_id: 5 }],
    ["POST", "/api/admin/recruitments/24/draft-binding/detach", { draft_id: 5 }],
    ["POST", "/api/admin/recruitments/24/draft-binding/replace", { draft_id: 5, previous_draft_id: 4 }],
    ["GET", "/api/admin/draft-bindings/available-drafts?limit=30", null],
    ["GET", "/api/admin/page-linkages?recruitment_id=24", null],
    ["GET", "/api/admin/page-linkages/page?slug=ssc-cgl-2026", null],
    ["POST", "/api/admin/page-linkages", { slug: "ssc-cgl-2026", recruitment_id: 24 }],
    ["DELETE", "/api/admin/page-linkages?page_id=9", null]
  ])("%s %s → 404, nothing linked", async (method, url, body) => {
    const { csrf, cookie } = await session();
    let req = request(app)[method.toLowerCase()](url).set("Cookie", cookie).set("x-csrf-token", csrf);
    if (body) req = req.send(body);
    const res = await req;
    expect(res.status).toBe(404);
    expect(linkPage).not.toHaveBeenCalled();
  });

  test("GET /recruitments/:id/draft-binding (read only) is still served", async () => {
    const { cookie } = await session();
    const res = await request(app).get("/api/admin/recruitments/24/draft-binding").set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(getBinding).toHaveBeenCalledWith("24");
  });

  test("an event status in the request body is refused by validation", async () => {
    const { csrf, cookie } = await session();
    const res = await request(app)
      .post("/api/admin/recruitments/24/events")
      .set("Cookie", cookie)
      .set("x-csrf-token", csrf)
      .send({ event_type: "result", status: "active", reason: "Result notice released today" });
    expect(res.status).toBe(400);
  });

  test("a recruitment can only be set Open or Closed", async () => {
    const { csrf, cookie } = await session();
    const res = await request(app).put("/api/admin/recruitments/24").set("Cookie", cookie).set("x-csrf-token", csrf).send({ lifecycle_state: "results" });
    expect(res.status).toBe(400);
  });
});
