"use strict";

/**
 * Legacy /api/admin/sites mutations apply the same activation checks as the Official Source
 * Manager (ACC): a source that becomes active, or an active source whose URL / selector changes,
 * must pass verification first. Nothing is written when a check fails. No route was removed.
 */

jest.mock("../server/services/updates/updates.repository", () => ({
  fetchSites: jest.fn(),
  createSite: jest.fn(),
  getSiteById: jest.fn(),
  updateSite: jest.fn(),
  fetchRecentUpdates: jest.fn(),
  restoreSite: jest.fn(),
  disableSite: jest.fn()
}));
jest.mock("../server/services/updates/monitoringSiteWriteGuard", () => ({ assertMonitoringSiteWritable: jest.fn() }));
jest.mock("../server/services/updates/monitoringSourceVerify", () => ({ assertSafeToActivateMonitoringSource: jest.fn() }));
jest.mock("../server/services/updates/updateScheduler", () => ({ triggerManualUpdateCheck: jest.fn() }));
jest.mock("../server/services/updates/telegramNotifier", () => ({
  sendTelegramMessage: jest.fn(),
  canSendTelegram: jest.fn().mockReturnValue(false)
}));
jest.mock("../server/services/queue/siteQueue", () => ({ siteCheckQueue: {} }));
jest.mock("../server/config/redis", () => ({ isOpen: false }));
jest.mock("../server/services/updates/schedulerLeadership", () => ({
  isCurrentNodeSchedulerLeader: jest.fn(),
  getCurrentSchedulerLockOwner: jest.fn()
}));
jest.mock("../server/services/adminActivity.service", () => ({ recordActivity: jest.fn().mockResolvedValue(undefined) }));

const fs = require("fs");
const path = require("path");
const repo = require("../server/services/updates/updates.repository");
const { assertMonitoringSiteWritable } = require("../server/services/updates/monitoringSiteWriteGuard");
const { assertSafeToActivateMonitoringSource } = require("../server/services/updates/monitoringSourceVerify");
const { sendTelegramMessage } = require("../server/services/updates/telegramNotifier");
const { recordActivity } = require("../server/services/adminActivity.service");
const controller = require("../server/controllers/admin/updates.controller");

const URL_A = "https://ssc.gov.in/notices";
const SITE = { id: 5, name: "SSC", url: URL_A, selector: ".notice-list a", active: 0 };

function res() {
  const r = {};
  r.status = jest.fn().mockReturnValue(r);
  r.json = jest.fn().mockReturnValue(r);
  return r;
}

function verifyFails() {
  const err = new Error("Verification failed.");
  err.statusCode = 400;
  err.code = "MONITORING_VERIFY_FAILED";
  assertSafeToActivateMonitoringSource.mockRejectedValue(err);
}

/** asyncHandler does not return its promise: resolve when the handler responds or calls next. */
const call = (handler, req) =>
  new Promise((resolve, reject) => {
    const r = res();
    r.json = jest.fn(() => {
      resolve(r);
      return r;
    });
    handler({ user: { username: "admin" }, headers: {}, ip: "127.0.0.1", params: {}, body: {}, ...req }, r, (err) => (err ? reject(err) : resolve(r)));
  });

beforeEach(() => {
  jest.clearAllMocks();
  assertMonitoringSiteWritable.mockResolvedValue(undefined);
  assertSafeToActivateMonitoringSource.mockResolvedValue({ safeToActivate: true });
  repo.getSiteById.mockResolvedValue({ ...SITE });
  repo.createSite.mockResolvedValue(5);
});

describe("PATCH /sites/:id/restore", () => {
  test("re-activating an inactive source runs the ACC activation verification on the stored URL and selector", async () => {
    const r = await call(controller.restoreSiteHandler, { params: { id: "5" } });
    expect(assertSafeToActivateMonitoringSource).toHaveBeenCalledWith({ url: URL_A, selector: SITE.selector, excludeId: 5, checkDuplicates: false });
    expect(repo.restoreSite).toHaveBeenCalledWith(5);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(recordActivity).toHaveBeenCalledWith(expect.objectContaining({ action: "site_restore", status: "success" }));
  });

  test("a failed verification refuses the restore and writes nothing", async () => {
    verifyFails();
    const r = await call(controller.restoreSiteHandler, { params: { id: "5" } });
    expect(r.status).toHaveBeenCalledWith(400);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: "MONITORING_VERIFY_FAILED" }));
    expect(repo.restoreSite).not.toHaveBeenCalled();
    expect(sendTelegramMessage).not.toHaveBeenCalled();
  });

  test("selector 'body' is refused for activation, as in the ACC", async () => {
    repo.getSiteById.mockResolvedValue({ ...SITE, selector: "body" });
    const r = await call(controller.restoreSiteHandler, { params: { id: "5" } });
    expect(r.status).toHaveBeenCalledWith(400);
    expect(repo.restoreSite).not.toHaveBeenCalled();
    expect(assertSafeToActivateMonitoringSource).not.toHaveBeenCalled();
  });

  test("an already active source (reset of failure counters) keeps the existing write guard only", async () => {
    repo.getSiteById.mockResolvedValue({ ...SITE, active: 1 });
    await call(controller.restoreSiteHandler, { params: { id: "5" } });
    expect(assertMonitoringSiteWritable).toHaveBeenCalledWith(expect.objectContaining({ requireRobotsAllow: true, checkDuplicates: true }));
    expect(assertSafeToActivateMonitoringSource).not.toHaveBeenCalled();
    expect(repo.restoreSite).toHaveBeenCalledWith(5);
  });

  test("the official-host / robots write guard still runs first and still refuses", async () => {
    const err = new Error("not official");
    err.statusCode = 400;
    err.code = "MONITORING_URL_NOT_OFFICIAL";
    assertMonitoringSiteWritable.mockRejectedValue(err);
    const r = await call(controller.restoreSiteHandler, { params: { id: "5" } });
    expect(r.status).toHaveBeenCalledWith(400);
    expect(assertSafeToActivateMonitoringSource).not.toHaveBeenCalled();
    expect(repo.restoreSite).not.toHaveBeenCalled();
  });
});

describe("POST /sites (creates an active source)", () => {
  const body = { name: "SSC", url: URL_A, selector: ".notice-list a" };

  test("runs write guard + activation verification before inserting", async () => {
    const r = await call(controller.createSiteHandler, { body });
    expect(assertMonitoringSiteWritable).toHaveBeenCalledWith({ url: URL_A, requireRobotsAllow: true });
    expect(assertSafeToActivateMonitoringSource).toHaveBeenCalledWith({ url: URL_A, selector: ".notice-list a", excludeId: null, checkDuplicates: false });
    expect(repo.createSite).toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(201);
  });

  test("failed verification → nothing is created", async () => {
    verifyFails();
    const r = await call(controller.createSiteHandler, { body });
    expect(r.status).toHaveBeenCalledWith(400);
    expect(repo.createSite).not.toHaveBeenCalled();
  });
});

describe("PUT /sites/:id", () => {
  test("active source with a changed URL is re-verified; failure writes nothing", async () => {
    repo.getSiteById.mockResolvedValue({ ...SITE, active: 1 });
    verifyFails();
    const r = await call(controller.updateSiteHandler, { params: { id: "5" }, body: { name: "SSC", url: "https://ssc.gov.in/other", selector: SITE.selector } });
    expect(assertSafeToActivateMonitoringSource).toHaveBeenCalledWith(expect.objectContaining({ url: "https://ssc.gov.in/other", excludeId: 5 }));
    expect(r.status).toHaveBeenCalledWith(400);
    expect(repo.updateSite).not.toHaveBeenCalled();
  });

  test("active source with unchanged URL and selector (rename) is not re-verified", async () => {
    repo.getSiteById.mockResolvedValue({ ...SITE, active: 1 });
    await call(controller.updateSiteHandler, { params: { id: "5" }, body: { name: "SSC renamed", url: URL_A, selector: SITE.selector } });
    expect(assertSafeToActivateMonitoringSource).not.toHaveBeenCalled();
    expect(repo.updateSite).toHaveBeenCalled();
  });

  test("inactive source edits stay inactive and need no activation verification", async () => {
    await call(controller.updateSiteHandler, { params: { id: "5" }, body: { name: "SSC", url: "https://ssc.gov.in/other", selector: ".x" } });
    expect(assertSafeToActivateMonitoringSource).not.toHaveBeenCalled();
    expect(repo.updateSite).toHaveBeenCalled();
    expect(repo.restoreSite).not.toHaveBeenCalled();
  });
});

describe("legacy route table is unchanged; delete stays retired", () => {
  test("same routes, same methods (mutations share the Source Manager's sensitive rate limit)", () => {
    const routes = fs.readFileSync(path.join(__dirname, "..", "server/api/admin/updates.routes.js"), "utf8");
    for (const line of [
      'router.get("/sites", listSites);',
      'router.post("/sites", adminSensitiveLimiter, createSiteHandler);',
      'router.put("/sites/:id", adminSensitiveLimiter, updateSiteHandler);',
      'router.delete("/sites/:id", adminSensitiveLimiter, deleteSiteHandler);',
      'router.patch("/sites/:id/restore", adminSensitiveLimiter, restoreSiteHandler);',
      'router.post("/sites/:id/disable", adminSensitiveLimiter, disableSiteHandler);'
    ]) {
      expect(routes).toContain(line);
    }
  });

  test("DELETE still answers 410 and deletes nothing", async () => {
    const r = await call(controller.deleteSiteHandler, { params: { id: "5" } });
    expect(r.status).toHaveBeenCalledWith(410);
    expect(repo.disableSite).not.toHaveBeenCalled();
  });

  test("disable needs no verification (it only turns a source off)", async () => {
    repo.getSiteById.mockResolvedValue({ ...SITE, active: 1 });
    await call(controller.disableSiteHandler, { params: { id: "5" } });
    expect(repo.disableSite).toHaveBeenCalledWith(5);
    expect(assertSafeToActivateMonitoringSource).not.toHaveBeenCalled();
  });
});
