"use strict";

/**
 * Per-source LIVE monitoring allowlist (`liveMonitoring.allowedSourceIds` in source-policies.json).
 * Scheduler (pre-enqueue) and queue worker (pre-fetch) are gated; dry-run runner is not.
 * Fixtures mirror the production monitored_sites set: active 1, 20, 21, 22, 23; inactive 2, 24.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const mockQueueAdd = jest.fn().mockResolvedValue(undefined);
const mockGetJob = jest.fn().mockResolvedValue(null);
const mockFetchSites = jest.fn();
const mockGetSiteById = jest.fn();
const mockCheckSite = jest.fn();

jest.mock("../server/config/db", () => ({ query: jest.fn(), getConnection: jest.fn() }));

jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({
  recordEvent: jest.fn().mockResolvedValue({ id: 1 }),
  isReady: jest.fn().mockResolvedValue(false),
  listEvents: jest.fn()
}));

jest.mock("../server/services/updates/updates.repository", () => ({
  ensureTables: jest.fn().mockResolvedValue(undefined),
  fetchSites: mockFetchSites,
  cleanupOldUpdates: jest.fn().mockResolvedValue(0),
  getSiteById: mockGetSiteById,
  insertDetectedUpdate: jest.fn(),
  saveSiteBaseline: jest.fn().mockResolvedValue(undefined),
  markSiteChecked: jest.fn().mockResolvedValue(undefined),
  hasRecentDuplicate: jest.fn().mockResolvedValue(false),
  findDuplicateUpdate: jest.fn().mockResolvedValue(null),
  markAlertSent: jest.fn(),
  isInCooldown: jest.fn().mockResolvedValue(false),
  incrementSiteFailure: jest.fn(),
  resetSiteFailure: jest.fn().mockResolvedValue(undefined)
}));

jest.mock("../server/services/updates/siteChecker", () => ({ checkSite: mockCheckSite }));

jest.mock("../server/services/queue/siteQueue", () => ({
  siteCheckQueue: { getJob: mockGetJob, add: mockQueueAdd },
  queueConnection: {}
}));

jest.mock("../server/services/updates/telegramNotifier", () => ({
  canSendTelegram: jest.fn(() => false),
  sendTelegramMessage: jest.fn(),
  buildHeartbeatMessage: jest.fn(),
  buildDailySummaryMessage: jest.fn(),
  buildUpdateMessage: jest.fn(),
  buildBatchUpdateMessage: jest.fn(),
  buildSelectorIssueMessage: jest.fn(),
  buildPreDisableWarningMessage: jest.fn()
}));

jest.mock("bullmq", () => ({ Worker: jest.fn().mockImplementation(() => ({ on: jest.fn() })) }));
jest.mock("../server/lib/recruitment/productionRuntime", () => ({
  runProductionDetectionPipeline: jest.fn(),
  isProductionRuntimeEnabled: jest.fn(() => false)
}));
jest.mock("../server/services/recruitmentCandidateLookup.service", () => ({
  lookupRecruitmentCandidatesForRuntime: jest.fn()
}));
jest.mock("../server/services/pdfGeneratorExtract.service", () => ({ extractGeneratorPdfText: jest.fn() }));
jest.mock("../server/services/file.service", () => ({ readFile: jest.fn(), unlink: jest.fn() }));

const PROD_SITES = [
  { id: 1, name: "SSC", url: "https://ssc.gov.in/", active: 1 },
  { id: 2, name: "UPSC", url: "https://www.upsc.gov.in/", active: 0 },
  { id: 20, name: "IP India recruitment links", url: "https://ipindia.gov.in/", active: 1 },
  { id: 21, name: "India Post recruitment entry", url: "https://www.indiapost.gov.in/", active: 1 },
  { id: 22, name: "NCS national career hub", url: "https://www.ncs.gov.in/", active: 1 },
  { id: 23, name: "UPPSC notice marquee", url: "https://uppsc.up.nic.in/", active: 1, purpose: "admit_card" },
  { id: 24, name: "Kerala PSC", url: "https://www.keralapsc.gov.in/", active: 0 }
].map((s) => ({ selector: "marquee a", priority: 2, broken: 0, failCount: 0, lastCheckedAt: null, ...s }));

const FINAL_POLICY = {
  liveMonitoring: { allowedSourceIds: [23] },
  sources: { "23": { noticeMonitoring: { baselineMode: "multi" } } }
};

const FLAG_ENV = [
  "PRODUCTION_MONITORING_ENABLED",
  "SCHEDULER_ACTIVATION_ENABLED",
  "LIVE_CRAWLER_ENABLED",
  "WORKER_ACTIVATION_ENABLED",
  "RECRUITMENT_PIPELINE_ENABLED",
  "AUTO_DRAFT_ENABLED",
  "AUTO_PUBLISH_ENABLED",
  "TELEGRAM_DELIVERY_ENABLED",
  "NOTIFICATION_GATEWAY_ENABLED",
  "CRON_ACTIVATION_ENABLED",
  "AUTOMATION_MASTER_ENABLED",
  "AUTOMATION_EMERGENCY_STOP",
  "AUTOMATION_MODE"
];
const tmpDirs = [];
let activeHandle = null;

/** Fresh modules + isolated control plane + policy file. policy: object | string (raw) | null (missing). */
function setup({ policy = FINAL_POLICY, live = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-allowlist-"));
  tmpDirs.push(dir);
  const policyPath = path.join(dir, "source-policies.json");
  if (policy !== null) {
    fs.writeFileSync(policyPath, typeof policy === "string" ? policy : JSON.stringify(policy));
  }
  process.env.AUTOMATION_SOURCE_POLICIES_PATH = policyPath;
  process.env.AUTOMATION_MASTER_CONTROL_PATH = path.join(dir, "master.json");
  process.env.AUTOMATION_CONTROL_PLANE_PATH = path.join(dir, "plane.json");
  for (const k of FLAG_ENV) delete process.env[k];
  if (live) {
    process.env.AUTOMATION_MASTER_ENABLED = "true";
    process.env.AUTOMATION_MODE = "LIVE";
    process.env.PRODUCTION_MONITORING_ENABLED = "true";
    process.env.SCHEDULER_ACTIVATION_ENABLED = "true";
    process.env.LIVE_CRAWLER_ENABLED = "true";
    process.env.WORKER_ACTIVATION_ENABLED = "true";
  }
  process.env.AUTO_PUBLISH_ENABLED = "false";
  process.env.TELEGRAM_DELIVERY_ENABLED = "false";
  process.env.NOTIFICATION_GATEWAY_ENABLED = "false";
  process.env.AUTO_DRAFT_ENABLED = "false";
  process.env.RECRUITMENT_PIPELINE_ENABLED = "false";
  jest.resetModules();
  return {
    gov: require("../server/services/updates/sourceGovernancePolicy"),
    flags: require("../server/config/automationFlags")
  };
}

async function runSchedulerCycle(sites) {
  mockFetchSites.mockResolvedValue(sites);
  const scheduler = require("../server/services/updates/updateScheduler");
  activeHandle = await scheduler.startUpdateScheduler();
  const ids = mockQueueAdd.mock.calls.map((call) => call[1].siteId);
  activeHandle.stop("test_done");
  return ids;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCheckSite.mockResolvedValue({ changed: false, reason: "no_change" });
});

afterEach(() => {
  if (activeHandle && typeof activeHandle.stop === "function") activeHandle.stop("test_cleanup");
  activeHandle = null;
});

afterAll(() => {
  for (const k of [...FLAG_ENV, "AUTOMATION_SOURCE_POLICIES_PATH", "AUTOMATION_MASTER_CONTROL_PATH", "AUTOMATION_CONTROL_PLANE_PATH"]) {
    delete process.env[k];
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const byId = (id) => PROD_SITES.find((s) => s.id === id);

describe("LIVE allowlist eligibility (governance policy)", () => {
  test("source 23 is allowed", () => {
    const { gov } = setup();
    expect(gov.readLiveAllowlist()).toEqual({ valid: true, reason: null, sourceIds: [23] });
    expect(gov.evaluateLiveEligibility(byId(23))).toEqual({ allowed: true, reason: null });
  });

  test("manually registered public domain remains bound to its exact URL", () => {
    const { gov } = setup();
    const url = "https://example.com/jobs";
    const policy = gov.buildSourcePolicy({ ...byId(23), url });
    expect(policy.hostApproved).toBe(true);
    expect(gov.assertExactUrlBinding(policy, url).allowed).toBe(true);
    expect(gov.assertExactUrlBinding(policy, "https://example.com/other").allowed).toBe(false);
  });

  test.each([1, 20, 21, 22])("active source %i is blocked", (id) => {
    const { gov } = setup();
    expect(byId(id).active).toBe(1);
    expect(gov.evaluateLiveEligibility(byId(id))).toEqual({ allowed: false, reason: "not_in_live_allowlist" });
  });

  test("an inactive source in the allowlist is still not eligible", () => {
    const { gov } = setup({ policy: { liveMonitoring: { allowedSourceIds: [23, 24] } } });
    expect(gov.evaluateLiveEligibility(byId(24))).toEqual({ allowed: false, reason: "source_inactive" });
    expect(gov.evaluateLiveEligibility({ id: 23, is_active: 0 })).toEqual({ allowed: false, reason: "source_inactive" });
    expect(gov.evaluateLiveEligibility({ id: 23, is_active: 1 })).toEqual({ allowed: true, reason: null });
  });

  test.each([
    ["missing policy file", null, "policy_file_missing"],
    ["malformed JSON", "{not json", "policy_file_unreadable"],
    ["no liveMonitoring key", { sources: {} }, "allowlist_missing"],
    ["allowlist not an array", { liveMonitoring: { allowedSourceIds: 23 } }, "allowlist_missing"],
    ["empty allowlist", { liveMonitoring: { allowedSourceIds: [] } }, "allowlist_empty"],
    ["string id", { liveMonitoring: { allowedSourceIds: ["23"] } }, "allowlist_invalid"],
    ["mixed valid/invalid ids", { liveMonitoring: { allowedSourceIds: [23, 0] } }, "allowlist_invalid"],
    ["negative / fractional ids", { liveMonitoring: { allowedSourceIds: [-1, 1.5] } }, "allowlist_invalid"]
  ])("%s fails closed: no active source is eligible", (_label, policy, reason) => {
    const { gov } = setup({ policy });
    expect(gov.readLiveAllowlist()).toEqual({ valid: false, reason, sourceIds: [] });
    for (const site of PROD_SITES) {
      expect(gov.evaluateLiveEligibility(site)).toEqual({ allowed: false, reason });
    }
  });

  test("allowlist does not disturb source 23 noticeMonitoring or other overrides", () => {
    const { gov } = setup();
    expect(gov.readOverrides()).toEqual({ sources: FINAL_POLICY.sources });
    const { resolveNoticeMonitoring } = jest.requireActual("../server/services/updates/siteChecker");
    const nm = resolveNoticeMonitoring(byId(23));
    expect(nm.baselineMode).toBe("multi");
    expect(nm.includeKeywords).toContain("admit card");
    expect(nm.excludePortalLinks).toBe(true);
    for (const id of [1, 20, 21, 22]) expect(resolveNoticeMonitoring(byId(id))).toBeNull();
    expect(gov.buildSourcePolicy(byId(23)).approvedFetchUrls).toEqual(["https://uppsc.up.nic.in/"]);
  });
});

describe("LIVE scheduler cycle (pre-enqueue enforcement)", () => {
  test("production source set resolves to source 23 only", async () => {
    const { flags } = setup();
    expect(flags.canEnqueueLiveCrawlerJobs()).toBe(true);
    expect(flags.isAutoPublishBlocked()).toBe(true);
    const ids = await runSchedulerCycle(PROD_SITES);
    expect(ids).toEqual([23]);
    expect(mockCheckSite).not.toHaveBeenCalled();
  });

  test("allowlisted but inactive source is not enqueued", async () => {
    setup({ policy: { liveMonitoring: { allowedSourceIds: [23, 24] } } });
    expect(await runSchedulerCycle(PROD_SITES)).toEqual([23]);
  });

  test.each([
    ["missing policy file", null],
    ["no liveMonitoring key", { sources: FINAL_POLICY.sources }],
    ["empty allowlist", { liveMonitoring: { allowedSourceIds: [] } }],
    ["invalid allowlist", { liveMonitoring: { allowedSourceIds: ["23"] } }]
  ])("%s: nothing is enqueued (no fall-through to all active sources)", async (_label, policy) => {
    setup({ policy });
    expect(await runSchedulerCycle(PROD_SITES)).toEqual([]);
  });

  test("scheduler still does not enqueue anything when LIVE flags are off", async () => {
    const { flags } = setup({ live: false });
    expect(flags.canEnqueueLiveCrawlerJobs()).toBe(false);
    expect(await runSchedulerCycle(PROD_SITES)).toEqual([]);
    expect(mockFetchSites).not.toHaveBeenCalled();
  });
});

describe("queue worker (pre-fetch enforcement)", () => {
  const runJob = async (id) => {
    mockGetSiteById.mockResolvedValue(byId(id));
    const { processSiteJob } = require("../server/services/workers/siteWorker");
    return processSiteJob({ id: `site-check-${id}`, data: { siteId: id } });
  };

  test.each([1, 20, 21, 22])("queued job for active source %i is skipped before any fetch", async (id) => {
    const { flags } = setup();
    expect(flags.canRunAutomationWorkers()).toBe(true);
    const result = await runJob(id);
    expect(result).toEqual({ skipped: true, reason: "live_allowlist_blocked", detail: "not_in_live_allowlist" });
    expect(mockCheckSite).not.toHaveBeenCalled();
  });

  test("queued job for source 23 proceeds to checkSite", async () => {
    setup();
    await runJob(23);
    expect(mockCheckSite).toHaveBeenCalledTimes(1);
    expect(mockCheckSite.mock.calls[0][0]).toMatchObject({ id: 23, url: "https://uppsc.up.nic.in/" });
  });

  test("manually allowlisted public-domain source reaches the exact-URL checker", async () => {
    const site = { ...byId(23), id: 30, name: "Manual job source", url: "https://example.com/jobs" };
    setup({ policy: { liveMonitoring: { allowedSourceIds: [30] } } });
    mockGetSiteById.mockResolvedValue(site);
    const { processSiteJob } = require("../server/services/workers/siteWorker");
    await processSiteJob({ id: "site-check-30", data: { siteId: 30 } });
    expect(mockCheckSite).toHaveBeenCalledTimes(1);
    expect(mockCheckSite.mock.calls[0][0]).toMatchObject({ id: 30, url: site.url });
  });

  test("invalid allowlist blocks even source 23 at the worker", async () => {
    setup({ policy: { liveMonitoring: { allowedSourceIds: [] } } });
    const result = await runJob(23);
    expect(result).toMatchObject({ skipped: true, reason: "live_allowlist_blocked", detail: "allowlist_empty" });
    expect(mockCheckSite).not.toHaveBeenCalled();
  });
});

describe("dry-run runner is not gated by the LIVE allowlist", () => {
  test("single-source dry-run works for a non-allowlisted source", async () => {
    setup({ live: false });
    const controlPlane = require("../server/config/automationControlPlane");
    const dryRun = require("../server/services/updates/monitoringDryRun");
    controlPlane.setDryRunMode(true);
    mockGetSiteById.mockResolvedValue(byId(1));
    mockCheckSite.mockResolvedValue({ changed: false, invalid: false, reason: "no_change" });
    const result = await dryRun.runSourceDryRun(1);
    expect(result.dryRun).toBe(true);
    expect(result.blocked).toBeUndefined();
    expect(result.published).toBe(false);
    expect(result.telegramSent).toBe(false);
    expect(mockCheckSite).toHaveBeenCalledTimes(1);
    controlPlane.setDryRunMode(false);
  });
});
