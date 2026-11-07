"use strict";

/**
 * html-status / html-consistency / html-recovery: real router mounting and middleware chain.
 * Unauthenticated requests only (no credentials, no session, no token is minted); the recovery
 * service is spied so any call that slipped past authentication would be detected.
 */

const request = require("supertest");

const recoveryService = require("../server/services/pageHtmlRecovery.service");
const spies = {
  inspect: jest.spyOn(recoveryService, "inspectPageHtml"),
  scan: jest.spyOn(recoveryService, "scanPagesHtmlConsistency"),
  recover: jest.spyOn(recoveryService, "recoverPageHtml")
};
const app = require("../server/app");
const verifyToken = require("../server/middleware/auth.middleware");
const protectedRouter = require("../server/api/admin/protected.routes");
const pageRouter = require("../server/api/admin/page.routes");

const ENDPOINTS = [
  ["get", "/api/admin/pages/html-consistency", null],
  ["get", "/api/admin/pages/ssc-cgl-2026/html-status", null],
  ["post", "/api/admin/pages/ssc-cgl-2026/html-recovery", { confirm: true }],
  // A read-only method must never reach recovery either.
  ["get", "/api/admin/pages/ssc-cgl-2026/html-recovery", null],
  ["head", "/api/admin/pages/ssc-cgl-2026/html-recovery", null]
];

describe("authentication happens before any of the HTML endpoints", () => {
  test.each(ENDPOINTS)("%s %s without a session → 401, service never called", async (method, url, body) => {
    let req = request(app)[method](url);
    if (body) req = req.send(body);
    const res = await req;
    expect(res.status).toBe(401);
    if (method !== "head") expect(res.body).toMatchObject({ success: false, message: "Unauthorized" });
    expect(JSON.stringify(res.body || {})).not.toMatch(/[A-Z]:\\|\/generated\/|at .*\.js:\d+/);
  });

  test("a forged / garbage access token is rejected the same way", async () => {
    const res = await request(app)
      .post("/api/admin/pages/ssc-cgl-2026/html-recovery")
      .set("Cookie", ["access_token=not-a-real-token"])
      .send({ confirm: true });
    expect(res.status).toBe(401);
  });

  test("no recovery service function ran", () => {
    expect(spies.inspect).not.toHaveBeenCalled();
    expect(spies.scan).not.toHaveBeenCalled();
    expect(spies.recover).not.toHaveBeenCalled();
  });
});

describe("router mounting and method conventions", () => {
  const layerIndex = (router, predicate) => router.stack.findIndex(predicate);

  test("protected admin router: verifyToken, then CSRF, then the page routes", () => {
    const auth = layerIndex(protectedRouter, (l) => l.handle === verifyToken);
    const csrf = layerIndex(protectedRouter, (l) => l.handle && l.handle.name === "csrfProtection");
    const pages = layerIndex(protectedRouter, (l) => l.handle === pageRouter);
    expect(auth).toBe(0);
    expect(csrf).toBeGreaterThan(auth);
    expect(pages).toBeGreaterThan(csrf);
  });

  test("status / consistency are GET only; recovery is POST only, rate-limited and validated", () => {
    const routes = pageRouter.stack
      .filter((l) => l.route && /html-(status|consistency|recovery)/.test(l.route.path))
      .map((l) => ({ path: l.route.path, methods: Object.keys(l.route.methods).sort(), handlers: l.route.stack.map((s) => s.name) }));
    expect(routes.map((r) => [r.path, r.methods])).toEqual([
      ["/pages/html-consistency", ["get"]],
      ["/pages/:slug/html-status", ["get"]],
      ["/pages/:slug/html-recovery", ["post"]]
    ]);
    const recovery = routes.find((r) => r.path === "/pages/:slug/html-recovery");
    expect(recovery.handlers.length).toBeGreaterThanOrEqual(4); // limiter, slug check, Joi body, handler
  });

  test("the consistency route is registered before /pages/:slug so it is never read as a slug", () => {
    const paths = pageRouter.stack.filter((l) => l.route).map((l) => l.route.path);
    expect(paths.indexOf("/pages/html-consistency")).toBeLessThan(paths.indexOf("/pages/:slug"));
  });

  test("the recovery body accepts only confirm:true and an optional SHA-256 pin", () => {
    const { pageHtmlRecoverySchema } = require("../server/validations/pageHtmlRecovery.validation");
    expect(pageHtmlRecoverySchema.validate({}).error).toBeTruthy();
    expect(pageHtmlRecoverySchema.validate({ confirm: false }).error).toBeTruthy();
    expect(pageHtmlRecoverySchema.validate({ confirm: true, expectedContentSha256: "../../etc" }).error).toBeTruthy();
    // Same options as validateJoi: an explicit .unknown(false) schema refuses client path / filename / dir keys.
    const opts = { abortEarly: false, stripUnknown: true, convert: true };
    const forged = pageHtmlRecoverySchema.validate(
      { confirm: true, path: "../../server/app.js", filename: "x.html", dir: "C:\\", slug: "other" },
      opts
    );
    expect(forged.error.details.map((d) => d.path[0]).sort()).toEqual(["dir", "filename", "path", "slug"]);
    expect(pageHtmlRecoverySchema.validate({ confirm: true }, opts).value).toEqual({ confirm: true });
  });
});
