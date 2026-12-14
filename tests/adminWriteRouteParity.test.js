"use strict";

/**
 * Smaller write-path parity fixes: media deletes are audited, homepage breaking / badge changes
 * invalidate caches like small-box changes, and the enterprise-persistence recruitment writes take
 * the sensitive limiter, a numeric id and a JSON-object body.
 */

const fs = require("fs");
const path = require("path");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

function res() {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
}

afterEach(() => jest.resetModules());

describe("media delete is audited", () => {
  function load(usage) {
    const activity = { recordActivity: jest.fn(async () => undefined) };
    jest.doMock("../server/services/adminActivity.service", () => activity);
    jest.doMock("../server/services/file.service", () => ({ unlink: jest.fn(async () => {}), exists: jest.fn(async () => true) }));
    jest.doMock("../server/services/media.service", () => ({ findMediaUsage: jest.fn(async () => usage), deleteMeta: jest.fn(async () => {}) }));
    return { controller: require("../server/controllers/admin/file.controller"), activity };
  }
  const req = (q) => ({ query: q, user: { username: "editor" }, headers: {}, ip: "127.0.0.1" });

  test("an in-use file is refused (409) and the refusal is recorded", async () => {
    const { controller, activity } = load([{ slug: "a" }]);
    const r = res();
    await controller.deleteFile(req({ file: "image/x.png" }), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(activity.recordActivity).toHaveBeenCalledWith(expect.objectContaining({ action: "media_delete_refused_in_use", status: "fail" }));
  });

  test("a force flag does not delete an in-use file", async () => {
    const { controller, activity } = load([{ kind: "page", id: 1, title: "Demo" }]);
    const r = res();
    await controller.deleteFile(req({ file: "image/x.png", force: "1" }), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(activity.recordActivity).toHaveBeenCalledWith(expect.objectContaining({ action: "media_delete_refused_in_use", status: "fail" }));
    expect(activity.recordActivity).not.toHaveBeenCalledWith(expect.objectContaining({ action: "media_delete_forced" }));
  });

  test("an incomplete usage scan deletes nothing", async () => {
    const activity = { recordActivity: jest.fn(async () => undefined) };
    const unlink = jest.fn(async () => {});
    jest.doMock("../server/services/adminActivity.service", () => activity);
    jest.doMock("../server/services/file.service", () => ({ unlink, exists: jest.fn(async () => true) }));
    jest.doMock("../server/services/media.service", () => ({
      findMediaUsage: jest.fn(async () => {
        const err = new Error("Media references could not be fully scanned. Nothing was deleted.");
        err.statusCode = 503;
        err.code = "media_usage_scan_failed";
        throw err;
      }),
      deleteMeta: jest.fn(async () => {})
    }));
    const controller = require("../server/controllers/admin/file.controller");
    const r = res();
    await controller.deleteFile(req({ file: "image/x.png", force: "1" }), r);
    expect(r.status).toHaveBeenCalledWith(503);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: "media_usage_scan_failed" }));
    expect(unlink).not.toHaveBeenCalled();
    expect(activity.recordActivity).toHaveBeenCalledWith(expect.objectContaining({ action: "media_delete_refused_scan", status: "fail" }));
  });

  test("delete routes share the sensitive limiter", () => {
    const routes = read("server/api/admin/file.routes.js");
    expect(routes).toContain('router.delete("/media", adminSensitiveLimiter,');
    expect(routes).toContain('router.delete("/files", adminSensitiveLimiter,');
  });
});

describe("homepage placement changes invalidate caches", () => {
  test.each([
    ["patchHomepageBreaking", "updateBreakingPlacement", { breaking: true, breakingOrder: 1 }],
    ["patchHomepageBadges", "updateBadgePlacement", { badges: ["NEW"] }]
  ])("%s invalidates the page caches", async (handler, serviceFn, body) => {
    const cache = { invalidatePageCaches: jest.fn(async () => {}) };
    jest.doMock("../server/services/cache.services", () => cache);
    jest.doMock("../server/services/adminActivity.service", () => ({ recordActivity: jest.fn(async () => undefined) }));
    jest.doMock("../server/services/homepagePlacement.service", () => ({ [serviceFn]: jest.fn(async () => ({ slug: "ssc-cgl" })) }));
    const controller = require("../server/controllers/admin/homepageManagement.controller");
    const r = res();
    await controller[handler]({ params: { slug: "ssc-cgl" }, body, user: { username: "editor" }, headers: {}, ip: "127.0.0.1" }, r);
    expect(cache.invalidatePageCaches).toHaveBeenCalledWith(["ssc-cgl"]);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test("recruitment ownership refusals return conflict instead of an internal error", async () => {
    jest.doMock("../server/services/homepagePlacement.service", () => ({
      updateBreakingPlacement: jest.fn(async () => {
        throw Object.assign(new Error("Recruitment-owned page"), {
          statusCode: 409,
          code: "recruitment_page_managed_in_recruitment"
        });
      })
    }));
    jest.doMock("../server/services/cache.services", () => ({ invalidatePageCaches: jest.fn() }));
    jest.doMock("../server/services/adminActivity.service", () => ({ recordActivity: jest.fn(async () => undefined) }));

    const controller = require("../server/controllers/admin/homepageManagement.controller");
    const response = res();
    await controller.patchHomepageBreaking(
      { params: { slug: "recruitment-page" }, body: { breaking: true }, user: { username: "editor" }, headers: {}, ip: "127.0.0.1" },
      response
    );

    expect(response.status).toHaveBeenCalledWith(409);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, code: "recruitment_page_managed_in_recruitment" })
    );
  });
});

describe("enterprise-persistence recruitment writes", () => {
  function app() {
    const express = require("express");
    const controller = {};
    for (const name of Object.keys(jest.requireActual("../server/controllers/admin/enterprisePersistence.controller"))) {
      controller[name] = jest.fn((req, r) => r.json({ success: true }));
    }
    jest.doMock("../server/controllers/admin/enterprisePersistence.controller", () => controller);
    jest.doMock("../server/config/rateLimits", () => ({ adminSensitiveLimiter: (req, r, next) => next() }));
    const a = express();
    a.use(express.json());
    a.use("/ep", require("../server/api/admin/enterprisePersistence.routes"));
    return { a, controller };
  }

  test("a non-numeric id or a non-object body is refused before the controller runs", async () => {
    const request = require("supertest");
    const { a, controller } = app();
    expect((await request(a).put("/ep/recruitments/abc").send({})).status).toBe(400);
    expect((await request(a).post("/ep/recruitments/5/soft-delete").send([1, 2])).status).toBe(400);
    expect(controller.updateRecruitment).not.toHaveBeenCalled();
    expect(controller.softDeleteRecruitment).not.toHaveBeenCalled();
    expect((await request(a).put("/ep/recruitments/5").send({ metadata: {} })).status).toBe(200);
    expect(controller.updateRecruitment).toHaveBeenCalledTimes(1);
  });

  test("the three write routes use the sensitive limiter", () => {
    const routes = read("server/api/admin/enterprisePersistence.routes.js");
    for (const route of ['router.put("/recruitments/:id", adminSensitiveLimiter', 'router.post("/recruitments/:id/soft-delete", adminSensitiveLimiter', 'router.post("/recruitments/:id/restore", adminSensitiveLimiter']) {
      expect(routes).toContain(route);
    }
  });
});
