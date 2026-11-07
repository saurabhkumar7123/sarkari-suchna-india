"use strict";

/**
 * AUTOMATION_SOURCE_MUTATIONS_ENABLED is enforced at the source write boundary (repository,
 * deletion service, monitoring-rule writer) and at every route handler before any fetch. Disable
 * stays allowed. Default (unset) keeps today's behaviour.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const FLAG = "AUTOMATION_SOURCE_MUTATIONS_ENABLED";
const ORIGINAL = process.env[FLAG];

function setFlag(value) {
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
}

afterEach(() => {
  setFlag(ORIGINAL);
  jest.resetModules();
});

describe("guard value matches automationFlags.getFlag", () => {
  test.each([
    [undefined, true],
    ["true", true],
    ["1", true],
    ["on", true],
    ["false", false],
    ["0", false],
    ["off", false],
    ["", false],
    ["maybe", true]
  ])("env %p → enabled %p", (value, expected) => {
    setFlag(value);
    const guard = require("../server/services/updates/sourceMutationGuard");
    const { getFlag } = require("../server/config/automationFlags");
    expect(guard.sourceMutationsEnabled()).toBe(expected);
    expect(getFlag(FLAG)).toBe(expected);
  });

  test("locked → 403 source_mutations_locked", () => {
    setFlag("false");
    const guard = require("../server/services/updates/sourceMutationGuard");
    expect(() => guard.assertSourceMutationsEnabled("create source")).toThrow(expect.objectContaining({ statusCode: 403, code: "source_mutations_locked" }));
  });
});

describe("repository writes refuse while locked; disable is allowed", () => {
  function loadRepo() {
    const query = jest.fn(async () => [{ insertId: 9, affectedRows: 1 }]);
    jest.doMock("../server/config/db", () => ({ query }));
    return { repo: require("../server/services/updates/updates.repository"), query };
  }

  test("create / update / restore write nothing when locked", async () => {
    setFlag("false");
    const { repo, query } = loadRepo();
    await expect(repo.createSite({ name: "SSC", url: "https://ssc.gov.in/x", selector: "a" })).rejects.toMatchObject({ code: "source_mutations_locked" });
    await expect(repo.updateSite(3, { name: "SSC", url: "https://ssc.gov.in/x", selector: "a", priority: 1 })).rejects.toMatchObject({ code: "source_mutations_locked" });
    await expect(repo.restoreSite(3)).rejects.toMatchObject({ code: "source_mutations_locked" });
    expect(query).not.toHaveBeenCalled();
    await repo.disableSite(3);
    expect(query).toHaveBeenCalledWith("UPDATE monitored_sites SET is_active=0 WHERE id=?", [3]);
  });

  test("createSite can insert a source inactive in the same INSERT", async () => {
    setFlag(undefined);
    const { repo, query } = loadRepo();
    await repo.createSite({ name: "SSC", url: "https://ssc.gov.in/x", selector: "a", active: false });
    const insert = query.mock.calls.find((c) => /INSERT INTO monitored_sites/.test(c[0]));
    expect(insert[1][5]).toBe(0);
    await repo.createSite({ name: "SSC", url: "https://ssc.gov.in/x", selector: "a" });
    expect(query.mock.calls.filter((c) => /INSERT INTO monitored_sites/.test(c[0]))[1][1][5]).toBe(1);
  });
});

describe("Official Source Manager service", () => {
  function loadService() {
    const repo = {
      fetchSites: jest.fn(async () => []),
      getSiteById: jest.fn(async () => ({ id: 7, name: "SSC", url: "https://ssc.gov.in/x", selector: "a", purpose: null, priority: 2, active: 1 })),
      createSite: jest.fn(async () => 7),
      updateSite: jest.fn(),
      fetchRecentUpdates: jest.fn(async () => []),
      restoreSite: jest.fn(),
      disableSite: jest.fn(),
      markSiteChecked: jest.fn(),
      saveSiteBaseline: jest.fn()
    };
    const writeGuard = { assertMonitoringSiteWritable: jest.fn() };
    jest.doMock("../server/services/updates/updates.repository", () => repo);
    jest.doMock("../server/services/updates/monitoringSiteWriteGuard", () => writeGuard);
    return { svc: require("../server/services/automationControlCenter.service"), repo, writeGuard };
  }

  test("create and edit are refused before any robots / verification fetch", async () => {
    setFlag("false");
    const { svc, repo, writeGuard } = loadService();
    await expect(svc.createSource({ name: "SSC", monitoringUrl: "https://ssc.gov.in/x", selector: "a" })).rejects.toMatchObject({ code: "source_mutations_locked" });
    await expect(svc.updateSource(7, { name: "SSC Notices" })).rejects.toMatchObject({ code: "source_mutations_locked" });
    expect(writeGuard.assertMonitoringSiteWritable).not.toHaveBeenCalled();
    expect(repo.createSite).not.toHaveBeenCalled();
    expect(repo.updateSite).not.toHaveBeenCalled();
  });

  test("enabling an inactive source is refused while locked", async () => {
    setFlag("false");
    const { svc, repo } = loadService();
    repo.getSiteById.mockResolvedValue({ id: 7, name: "SSC", url: "https://ssc.gov.in/x", selector: "a", purpose: null, priority: 2, active: 0 });
    await expect(svc.setSourceEnabled(7, true)).rejects.toMatchObject({ code: "source_mutations_locked" });
    expect(repo.restoreSite).not.toHaveBeenCalled();
  });

  test("disable works while locked and does not rewrite the source", async () => {
    setFlag("false");
    const { svc, repo, writeGuard } = loadService();
    await svc.setSourceEnabled(7, false);
    expect(repo.disableSite).toHaveBeenCalledWith(7);
    expect(repo.updateSite).not.toHaveBeenCalled();
    expect(writeGuard.assertMonitoringSiteWritable).not.toHaveBeenCalled();
  });
});

describe("deletion and monitoring rules", () => {
  test("permanent source delete is refused while locked", async () => {
    setFlag("false");
    jest.doMock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => ({})) }));
    const getConnection = jest.fn();
    jest.doMock("../server/config/db", () => ({ getConnection, query: jest.fn(async () => [[]]) }));
    const { deleteSourcePermanently } = require("../server/services/updates/sourceDeletion.service");
    await expect(deleteSourcePermanently(5, { actor: { actor: "admin" }, confirm: true, confirmSourceId: 5 })).rejects.toMatchObject({ code: "source_mutations_locked" });
    expect(getConnection).not.toHaveBeenCalled();
  });

  test("a monitoring rule is not written while locked", () => {
    setFlag("false");
    const { writeMonitoringRule } = require("../server/services/updates/sourceGovernancePolicy");
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ssi-rule-")), "source-policies.json");
    expect(() => writeMonitoringRule(5, { sourceType: "html_page", detectionMethod: "content_hash" }, { actor: "admin" }, file)).toThrow(
      expect.objectContaining({ code: "source_mutations_locked" })
    );
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("legacy /api/admin/sites handlers", () => {
  function loadController() {
    const repo = {
      fetchSites: jest.fn(),
      createSite: jest.fn(async () => 5),
      getSiteById: jest.fn(async () => ({ id: 5, name: "SSC", url: "https://ssc.gov.in/x", selector: ".a", active: 0 })),
      updateSite: jest.fn(),
      fetchRecentUpdates: jest.fn(),
      restoreSite: jest.fn(),
      disableSite: jest.fn()
    };
    const activity = { recordActivity: jest.fn(async () => undefined) };
    const writeGuard = { assertMonitoringSiteWritable: jest.fn() };
    jest.doMock("../server/services/updates/updates.repository", () => repo);
    jest.doMock("../server/services/updates/monitoringSiteWriteGuard", () => writeGuard);
    jest.doMock("../server/services/updates/monitoringSourceVerify", () => ({ assertSafeToActivateMonitoringSource: jest.fn() }));
    jest.doMock("../server/services/updates/updateScheduler", () => ({ triggerManualUpdateCheck: jest.fn(async () => ({ success: true, skipped: true, reason: "flag_disabled" })) }));
    jest.doMock("../server/services/updates/telegramNotifier", () => ({ sendTelegramMessage: jest.fn(), canSendTelegram: jest.fn(() => false) }));
    jest.doMock("../server/services/queue/siteQueue", () => ({ siteCheckQueue: {} }));
    jest.doMock("../server/config/redis", () => ({ isOpen: false }));
    jest.doMock("../server/services/updates/schedulerLeadership", () => ({ isCurrentNodeSchedulerLeader: jest.fn(async () => true), getCurrentSchedulerLockOwner: jest.fn() }));
    jest.doMock("../server/services/adminActivity.service", () => activity);
    return { controller: require("../server/controllers/admin/updates.controller"), repo, activity, writeGuard };
  }

  const call = (handler, req) =>
    new Promise((resolve, reject) => {
      const r = {};
      r.status = jest.fn(() => r);
      r.json = jest.fn(() => {
        resolve(r);
        return r;
      });
      handler({ user: { username: "admin" }, headers: {}, ip: "127.0.0.1", params: {}, body: {}, ...req }, r, (err) => (err ? reject(err) : resolve(r)));
    });

  test.each([
    ["createSiteHandler", { body: { name: "SSC", url: "https://ssc.gov.in/x", selector: ".a" } }],
    ["updateSiteHandler", { params: { id: "5" }, body: { name: "SSC", url: "https://ssc.gov.in/x", selector: ".a" } }],
    ["restoreSiteHandler", { params: { id: "5" } }]
  ])("%s answers 403 while locked, records the refusal and writes nothing", async (name, req) => {
    setFlag("false");
    const { controller, repo, activity, writeGuard } = loadController();
    const r = await call(controller[name], req);
    expect(r.status).toHaveBeenCalledWith(403);
    expect(r.json.mock.calls[0][0]).toMatchObject({ success: false, code: "source_mutations_locked" });
    expect(writeGuard.assertMonitoringSiteWritable).not.toHaveBeenCalled();
    for (const fn of ["createSite", "updateSite", "restoreSite"]) expect(repo[fn]).not.toHaveBeenCalled();
    expect(activity.recordActivity).toHaveBeenCalledWith(expect.objectContaining({ status: "fail" }));
  });

  test("disable still works while locked", async () => {
    setFlag("false");
    const { controller, repo } = loadController();
    const r = await call(controller.disableSiteHandler, { params: { id: "5" } });
    expect(repo.disableSite).toHaveBeenCalledWith(5);
    expect(r.json.mock.calls[0][0]).toMatchObject({ success: true });
  });

  test("create and update are audited, and over-long fields are refused like the Source Manager", async () => {
    setFlag(undefined);
    const { controller, activity, repo } = loadController();
    await call(controller.createSiteHandler, { body: { name: "SSC", url: "https://ssc.gov.in/x", selector: ".a" } });
    expect(activity.recordActivity).toHaveBeenCalledWith(expect.objectContaining({ action: "site_create", status: "success" }));
    const long = await call(controller.createSiteHandler, { body: { name: "x".repeat(161), url: "https://ssc.gov.in/x", selector: ".a" } });
    expect(long.status).toHaveBeenCalledWith(400);
    expect(repo.createSite).toHaveBeenCalledTimes(1);
  });

  test("run-check reports a dormant skip instead of claiming a check ran", async () => {
    setFlag(undefined);
    const { controller } = loadController();
    const r = await call(controller.runCheckHandler, {});
    expect(r.json.mock.calls[0][0]).toMatchObject({ success: true, skipped: true });
    expect(r.json.mock.calls[0][0].message).toMatch(/No check ran/);
  });
});
