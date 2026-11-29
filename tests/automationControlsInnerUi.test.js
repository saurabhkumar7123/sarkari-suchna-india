"use strict";

/**
 * Controls page per-component inner UI:
 * GET /api/admin/automation-control-center/controls/components (read-only) + client renderer.
 * Fixtures mirror production: LIVE, master ON, allowlist [23], 13 monitored sources.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");

const FAKE_TOKEN = "7712345678:AAHfakeTokenValueForLeakTest_abcdefghijk";
const FAKE_CHAT_ID = "-1009876543210";

const mockFetchSites = jest.fn();
const mockFetchRecentUpdates = jest.fn();
const mockListEvents = jest.fn();
const mockListDrafts = jest.fn();
const mockListReviewItems = jest.fn();
const mockGetQueueCompatibility = jest.fn();
const mockRedis = { isOpen: true, get: jest.fn(), ttl: jest.fn() };
const mockQueueConnection = { status: "ready" };
const mockSiteQueue = {
  getJobCounts: jest.fn(),
  getJobs: jest.fn(),
  getRepeatableJobs: jest.fn(),
  getWorkers: jest.fn()
};
const mockHeavyQueue = { getJobCounts: jest.fn(), getWorkers: jest.fn() };
const mockSendTelegram = jest.fn();
const mockWriteSite = jest.fn();

jest.mock("../server/config/db", () => ({ query: jest.fn(), getConnection: jest.fn() }));
jest.mock("../server/config/redis", () => mockRedis);
jest.mock("../server/services/queue/siteQueue", () => ({
  siteCheckQueue: mockSiteQueue,
  heavyTaskQueue: mockHeavyQueue,
  queueConnection: mockQueueConnection,
  getQueueCompatibility: mockGetQueueCompatibility,
  getQueueConnectionError: jest.fn(() => null)
}));
jest.mock("../server/services/updates/updates.repository", () => ({
  fetchSites: mockFetchSites,
  fetchRecentUpdates: mockFetchRecentUpdates,
  getSiteById: jest.fn(),
  createSite: mockWriteSite,
  updateSite: mockWriteSite,
  deleteSite: mockWriteSite,
  restoreSite: mockWriteSite,
  disableSite: mockWriteSite,
  markSiteChecked: mockWriteSite,
  saveSiteBaseline: mockWriteSite
}));
jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({
  recordEvent: jest.fn().mockResolvedValue({ id: 1 }),
  isReady: jest.fn().mockResolvedValue(true),
  listEvents: mockListEvents
}));
jest.mock("../server/services/generatorDraft.service", () => ({ listDrafts: mockListDrafts }));
jest.mock("../server/services/recruitmentReview.service", () => ({ listReviewItems: mockListReviewItems }));
jest.mock("../server/services/recruitment.service", () => ({ listRecruitments: jest.fn().mockResolvedValue({ data: [] }) }));
jest.mock("../server/services/updates/telegramNotifier", () => ({
  isTelegramConfigured: jest.fn(() => Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID)),
  getTelegramConfigStatus: jest.fn(() => {
    const configured = Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
    const valid =
      configured &&
      /^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(String(process.env.TELEGRAM_BOT_TOKEN || "")) &&
      (/^-?\d+$/.test(String(process.env.TELEGRAM_CHAT_ID || "")) ||
        /^@[A-Za-z][A-Za-z0-9_]{4,}$/.test(String(process.env.TELEGRAM_CHAT_ID || "")));
    return {
      configured,
      valid,
      reason: !configured ? "configuration_missing" : valid ? null : "configuration_format_invalid"
    };
  }),
  canSendTelegram: jest.fn(() => false),
  sendTelegramMessage: mockSendTelegram
}));

const root = path.join(__dirname, "..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");
const sha1 = (file) => crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex");
function loadRenderer() {
  const context = { window: {}, Date, console };
  vm.createContext(context);
  vm.runInContext(read("public/assets/js/admin-automation-controls-detail.js"), context);
  return context.window.AccControlsDetail;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-controls-inner-"));
const planePath = path.join(tmpDir, "automation-control-plane.json");
const masterPath = path.join(tmpDir, "automation-master-control.json");
const policiesPath = path.join(tmpDir, "source-policies.json");

const ALL_CAPABILITIES_ON = {
  PRODUCTION_MONITORING_ENABLED: true,
  LIVE_CRAWLER_ENABLED: true,
  SCHEDULER_ACTIVATION_ENABLED: true,
  WORKER_ACTIVATION_ENABLED: true,
  AUTO_DRAFT_ENABLED: true,
  NOTIFICATION_GATEWAY_ENABLED: true,
  TELEGRAM_DELIVERY_ENABLED: true,
  RECRUITMENT_PIPELINE_ENABLED: true,
  CRON_ACTIVATION_ENABLED: false,
  AUTO_PUBLISH_ENABLED: false
};

function writePlane({ mode = "LIVE", capabilities = ALL_CAPABILITIES_ON, master = true } = {}) {
  fs.writeFileSync(planePath, JSON.stringify({ version: 1, mode, capabilities, updatedAt: "2026-09-27T15:14:55.000Z", updatedBy: "test" }));
  fs.writeFileSync(masterPath, JSON.stringify({ masterEnabled: master, emergencyStop: false, updatedAt: "2026-09-27T15:14:55.000Z" }));
  require("../server/config/automationControlPlane").invalidateCache();
}

function site(id, overrides = {}) {
  return {
    id,
    name: `Source ${id}`,
    url: id === 23 ? "https://upsc.gov.in/whats-new" : `https://ssc.gov.in/notice-${id}`,
    selector: "table a",
    purpose: "recruitment",
    lastContent: id === 23 ? "sigset:v2:abc" : "",
    lastAlertAt: null,
    failCount: 0,
    broken: 0,
    priority: 1,
    active: [1, 20, 21, 22, 23].includes(id) ? 1 : 0,
    nextRetryAt: null,
    lastCheckedAt: id === 23 ? new Date(Date.now() - 4 * 60000) : null,
    ...overrides
  };
}

const SITE_IDS = [1, 2, 3, 4, 5, 6, 7, 8, 20, 21, 22, 23, 24];

function job(overrides = {}) {
  const finishedOn = Date.now() - 4 * 60000;
  return {
    id: "site-check-23",
    name: "check-site",
    data: { siteId: 23, name: "Source 23", url: "https://upsc.gov.in/whats-new", selector: "table a" },
    timestamp: finishedOn - 2000,
    processedOn: finishedOn - 1500,
    finishedOn,
    attemptsMade: 1,
    returnvalue: { changed: false, reason: "no_change" },
    failedReason: null,
    ...overrides
  };
}

function setHealthyInfra() {
  mockQueueConnection.status = "ready";
  mockGetQueueCompatibility.mockResolvedValue({ supported: true, version: "7.2.0" });
  mockRedis.isOpen = true;
  mockRedis.get.mockResolvedValue(`droplet-host-secret:3610766:${Date.now() - 7200000}`);
  mockRedis.ttl.mockResolvedValue(521);
  mockSiteQueue.getJobCounts.mockResolvedValue({ waiting: 0, active: 0, delayed: 0, prioritized: 0, completed: 8, failed: 0, paused: 0 });
  mockHeavyQueue.getJobCounts.mockResolvedValue({ waiting: 0, active: 0, delayed: 0, prioritized: 0, completed: 0, failed: 0, paused: 0 });
  mockSiteQueue.getRepeatableJobs.mockResolvedValue([]);
  mockSiteQueue.getWorkers.mockResolvedValue([{ name: "bull:x", addr: "10.0.0.5:4242", age: "7400", idle: "3" }]);
  mockHeavyQueue.getWorkers.mockResolvedValue([{ name: "bull:y", addr: "10.0.0.5:4243", age: "7400", idle: "9" }]);
  mockSiteQueue.getJobs.mockImplementation(async (types) => {
    if (types[0] === "completed") {
      return [
        job(),
        job({
          id: "old",
          finishedOn: Date.now() - 30 * 60000,
          processedOn: Date.now() - 30 * 60000 - 900,
          timestamp: Date.now() - 30 * 60000 - 1200,
          returnvalue: { changed: true, savedCount: 1, telegramSent: true, productionOutcomeCount: 1 }
        })
      ];
    }
    return [];
  });
}

function setPipelineRows() {
  mockFetchRecentUpdates.mockResolvedValue([{ id: 1, createdAt: "2026-09-27 16:00:00" }]);
  mockListDrafts.mockResolvedValue({ drafts: [{ id: 5, status: "draft", created_at: "2026-09-27 16:01:00" }], published: [] });
  mockListReviewItems.mockResolvedValue({ data: [{ id: 9, status: "pending", created_at: "2026-09-27 16:01:30" }] });
  mockListEvents.mockResolvedValue({ data: [] });
}

let savedEnv;

beforeAll(() => {
  savedEnv = { ...process.env };
  process.env.AUTOMATION_CONTROL_PLANE_PATH = planePath;
  process.env.AUTOMATION_MASTER_CONTROL_PATH = masterPath;
  process.env.AUTOMATION_SOURCE_POLICIES_PATH = policiesPath;
  delete process.env.AUTOMATION_MASTER_ENABLED;
  delete process.env.AUTOMATION_EMERGENCY_STOP;
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("AUTOMATION_FORCE_DISABLE_")) delete process.env[key];
  }
  process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
  process.env.TELEGRAM_CHAT_ID = FAKE_CHAT_ID;
  fs.writeFileSync(
    policiesPath,
    JSON.stringify({ liveMonitoring: { allowedSourceIds: [23] }, sources: { 23: { noticeMonitoring: { baselineMode: "multi" } } } })
  );
});

afterAll(() => {
  process.env = savedEnv;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
  process.env.TELEGRAM_CHAT_ID = FAKE_CHAT_ID;
  writePlane();
  mockFetchSites.mockResolvedValue(SITE_IDS.map((id) => site(id)));
  setHealthyInfra();
  setPipelineRows();
});

function service() {
  return require("../server/services/automationControlsDetail.service");
}

describe("controls component detail service (production-like LIVE state)", () => {
  test("returns controls and their status, config, activity, dependencies, issues and explanation", async () => {
    const data = await service().getControlsComponentDetails();
    const ids = ["monitoring", "crawler", "aiDraft", "recruitmentPipeline", "scheduler", "notificationGateway", "telegram", "worker", "autoPublish"];
    expect(Object.keys(data.components).sort()).toEqual([...ids].sort());
    for (const id of ids.filter((x) => x !== "autoPublish")) {
      const c = data.components[id];
      expect(c.name).toBeTruthy();
      expect(["ON", "OFF", "BLOCKED", "DORMANT"]).toContain(c.status);
      expect(c.health && c.health.level).toBeTruthy();
      expect(Array.isArray(c.config) && c.config.length).toBeTruthy();
      expect(Array.isArray(c.activity) && c.activity.length).toBeTruthy();
      expect(Array.isArray(c.dependencies)).toBe(true);
      expect(Array.isArray(c.issues)).toBe(true);
      expect(c.explanation.ifEnabled).toBeTruthy();
      expect(c.inputKey).toBeTruthy();
    }
    expect(data.mode).toBe("LIVE");
    expect(data.masterEnabled).toBe(true);
    expect(Object.values(data.collection).every((v) => v === "ok")).toBe(true);
  });

  test("ON statuses and health come from backend state", async () => {
    const { components: c } = await service().getControlsComponentDetails();
    for (const id of ["monitoring", "crawler", "aiDraft", "recruitmentPipeline", "scheduler", "notificationGateway", "telegram", "worker"]) {
      expect(c[id].status).toBe("ON");
      expect(c[id].enabled).toBe(true);
    }
    expect(c.scheduler.health.level).toBe("HEALTHY");
    expect(c.worker.health.level).toBe("HEALTHY");
    expect(c.telegram.health.level).toBe("HEALTHY");
    expect(c.scheduler.summary.find((s) => s.label === "Lock").value).toBe("HELD");
  });

  test("allowlist [23] is reported accurately and only source 23 is LIVE-eligible", async () => {
    const data = await service().getControlsComponentDetails();
    expect(data.allowlist).toEqual({ valid: true, reason: null, sourceIds: [23] });
    expect(data.sources.filter((s) => s.liveEligible).map((s) => s.id)).toEqual([23]);
    const blockedActive = data.sources.filter((s) => s.active && !s.liveEligible).map((s) => s.id).sort((a, b) => a - b);
    expect(blockedActive).toEqual([1, 20, 21, 22]);
    const monitoring = data.components.monitoring;
    expect(monitoring.summary.find((s) => s.label === "Sources eligible").value).toBe("1 / 13");
    expect(monitoring.summary.find((s) => s.label === "LIVE allowlist").value).toBe("[23]");
    expect(monitoring.focusSources.map((s) => s.id)).toEqual([23]);
    expect(monitoring.focusSources[0].baselineMode).toBe("multi");
    const scheduler = data.components.scheduler;
    expect(scheduler.config.find((r) => r.label.startsWith("Eligible")).value).toBe("#23");
    expect(scheduler.config.find((r) => r.label.startsWith("Blocked")).value).toBe("#1, #20, #21, #22");
    expect(data.components.crawler.policyNote).toBe("Only allowlisted active sources are eligible for LIVE monitoring.");
  });

  test("reading details never modifies the allowlist, control plane or master files", async () => {
    const before = [sha1(policiesPath), sha1(planePath), sha1(masterPath)];
    await service().getControlsComponentDetails();
    await service().getControlsComponentDetails();
    expect([sha1(policiesPath), sha1(planePath), sha1(masterPath)]).toEqual(before);
    expect(JSON.parse(fs.readFileSync(policiesPath, "utf8")).liveMonitoring.allowedSourceIds).toEqual([23]);
    expect(mockWriteSite).not.toHaveBeenCalled();
    expect(mockSendTelegram).not.toHaveBeenCalled();
  });

  test("Auto-Publish is LOCKED / OFF / human approval REQUIRED with no toggle", async () => {
    const { components, flags, autoPublishLocked } = await service().getControlsComponentDetails();
    const ap = components.autoPublish;
    expect(ap.status).toBe("LOCKED");
    expect(ap.currentState).toBe("OFF");
    expect(ap.humanApproval).toBe("REQUIRED");
    expect(ap.locked).toBe(true);
    expect(ap.inputKey).toBeNull();
    expect(ap.actions).toEqual([]);
    expect(ap.message).toBe(
      "Automatic publishing is permanently blocked by the current automation safety policy. Detected updates can proceed through Recruitment Match → AI Draft → Human Review, but publishing requires manual admin approval."
    );
    expect(flags.AUTO_PUBLISH_ENABLED).toBe(false);
    expect(autoPublishLocked).toBe(true);
  });

  test("AI Draft is BLOCKED with a clear reason when Recruitment Pipeline is OFF", async () => {
    writePlane({ capabilities: { ...ALL_CAPABILITIES_ON, RECRUITMENT_PIPELINE_ENABLED: false } });
    const { components } = await service().getControlsComponentDetails();
    const ai = components.aiDraft;
    expect(ai.status).toBe("BLOCKED");
    expect(ai.health).toEqual({ level: "BLOCKED", reason: "Recruitment Pipeline is OFF" });
    expect(ai.blockedBy).toContain("Recruitment Pipeline");
    expect(ai.dependencies.find((d) => d.id === "recruitmentPipeline").on).toBe(false);
  });

  test("AI Draft OFF with pipeline ON has no blocking dependency", async () => {
    writePlane({ capabilities: { ...ALL_CAPABILITIES_ON, AUTO_DRAFT_ENABLED: false } });
    const { components } = await service().getControlsComponentDetails();
    expect(components.aiDraft.status).toBe("OFF");
    expect(components.aiDraft.blockedBy).toEqual([]);
    expect(components.aiDraft.summary.find((s) => s.label === "Recruitment Pipeline").value).toBe("ON");
  });

  test("Telegram is BLOCKED when Notification Gateway is OFF", async () => {
    writePlane({ capabilities: { ...ALL_CAPABILITIES_ON, NOTIFICATION_GATEWAY_ENABLED: false } });
    const { components } = await service().getControlsComponentDetails();
    expect(components.telegram.status).toBe("BLOCKED");
    expect(components.telegram.blockedBy).toContain("Notification Gateway");
    expect(components.notificationGateway.status).toBe("OFF");
  });

  test("dormant plane renders everything OFF", async () => {
    const off = Object.fromEntries(Object.keys(ALL_CAPABILITIES_ON).map((k) => [k, false]));
    writePlane({ mode: "DORMANT", capabilities: off, master: false });
    const data = await service().getControlsComponentDetails();
    for (const id of ["monitoring", "crawler", "aiDraft", "recruitmentPipeline", "scheduler", "notificationGateway", "telegram", "worker"]) {
      expect(data.components[id].status).toBe("OFF");
      expect(data.components[id].health.level).toBe("OFF");
    }
    expect(data.pipeline.find((p) => p.id === "publish").state).toBe("MANUAL");
    expect(data.pipeline.find((p) => p.id === "review").state).toBe("REQUIRED");
    expect(data.components.crawler.blockedBy).toContain("Monitoring Bot");
  });

  test("each operator control has six practical steps and exposes Master execution permission", async () => {
    writePlane({ master: false });
    const data = await service().getControlsComponentDetails();
    const renderer = loadRenderer();
    const host = { innerHTML: "" };
    renderer.renderComponents(host, data, new Set());
    for (const id of ["monitoring", "scheduler", "crawler", "worker", "recruitmentPipeline", "aiDraft", "notificationGateway", "telegram"]) {
      expect(data.components[id].instructions).toHaveLength(6);
      expect(data.components[id].instructions.every(Boolean)).toBe(true);
    }
    expect(host.innerHTML).toContain("सरल Step-by-Step निर्देश");
    const meta = { innerHTML: "" };
    renderer.renderMeta(meta, data);
    expect(meta.innerHTML).toContain("Step 1 · Master Control");
    expect(meta.innerHTML).toContain('data-control-key="masterEnabled"');
    expect(meta.innerHTML).toContain("Turning Master ON promotes mode to LIVE and may activate them.");
  });

  test("Scheduler can be armed before Crawler, so the activation order has no circular dependency", async () => {
    writePlane({
      capabilities: {
        ...ALL_CAPABILITIES_ON,
        LIVE_CRAWLER_ENABLED: false,
        SCHEDULER_ACTIVATION_ENABLED: false
      }
    });
    const { components } = await service().getControlsComponentDetails();
    expect(components.scheduler.blockedBy).not.toContain("LIVE Crawler");
    expect(components.crawler.blockedBy).toContain("Scheduler");
  });

  test("environment force-OFF is visible and prevents the ON action", async () => {
    process.env.AUTOMATION_FORCE_DISABLE_LIVE_CRAWLER_ENABLED = "1";
    try {
      const details = await service().getControlsComponentDetails();
      expect(details.forceDisabledCapabilities).toContain("LIVE_CRAWLER_ENABLED");
      expect(details.components.crawler.environmentForceDisabled).toBe(true);
      const host = { innerHTML: "" };
      loadRenderer().renderComponents(host, details, new Set());
      const card = host.innerHTML.split('<article class="acc-comp"').find((chunk) => chunk.includes('data-control-id="crawler"'));
      expect(card).toContain("Forced OFF");
      expect(card).toContain("AUTOMATION_FORCE_DISABLE_LIVE_CRAWLER_ENABLED");
      expect(card).not.toContain('data-control-key="liveCrawlerEnabled"');
    } finally {
      delete process.env.AUTOMATION_FORCE_DISABLE_LIVE_CRAWLER_ENABLED;
    }
  });

  test("no secret leakage: token, chat id, hostname and worker addresses never appear", async () => {
    mockSiteQueue.getJobs.mockImplementation(async (types) =>
      types[0] === "failed"
        ? [job({ id: "f1", returnvalue: null, failedReason: `connect failed https://api.telegram.org/bot${FAKE_TOKEN}/sendMessage chat=${FAKE_CHAT_ID}` })]
        : []
    );
    mockListEvents.mockResolvedValue({
      data: [
        {
          id: 3,
          event_type: "SELECTOR_MISS",
          category: "errors",
          status: "blocked",
          created_at: "2026-09-27 16:00:00",
          detail_json: { reason: `token=${FAKE_TOKEN}`, siteId: 23, process: { hostname: os.hostname(), pid: 1 } }
        }
      ]
    });
    const data = await service().getControlsComponentDetails();
    const json = JSON.stringify(data);
    expect(json).not.toContain(FAKE_TOKEN);
    expect(json).not.toContain(FAKE_CHAT_ID);
    expect(json).not.toContain("AAHfakeToken");
    expect(json).not.toContain("droplet-host-secret");
    expect(json).not.toContain("10.0.0.5");
    expect(json).not.toContain(os.hostname());
    expect(data.components.telegram.summary.find((s) => s.label === "Destination").value).toBe("Channel / supergroup");
    expect(data.components.telegram.config.find((r) => r.label === "Bot token").value).toBe("Present (hidden)");
  });

  test("Redis / queue unavailable degrades gracefully without inventing values", async () => {
    mockQueueConnection.status = "reconnecting";
    mockRedis.isOpen = false;
    const data = await service().getControlsComponentDetails();
    expect(data.collection.queue).toBe("ok");
    expect(data.components.worker.health.level).toBe("BLOCKED");
    expect(data.components.scheduler.health.level).toBe("BLOCKED");
    expect(data.components.worker.summary.find((s) => s.label === "Connected workers").value).toBe("Not available");
    expect(mockSiteQueue.getJobCounts).not.toHaveBeenCalled();
  });

  test("database failure is reported per collector, other components still render", async () => {
    mockFetchSites.mockRejectedValue(new Error("ECONNREFUSED"));
    const data = await service().getControlsComponentDetails();
    expect(data.collection.sites).toContain("ECONNREFUSED");
    expect(data.components.monitoring.health.level).toBe("BLOCKED");
    expect(data.components.telegram.status).toBe("ON");
    expect(data.sources).toEqual([]);
  });

  test("worker with no connected process is DEGRADED", async () => {
    mockSiteQueue.getWorkers.mockResolvedValue([]);
    const { components } = await service().getControlsComponentDetails();
    expect(components.worker.health.level).toBe("DEGRADED");
    expect(components.worker.status).toBe("NOT RUNNING");
    expect(components.worker.config.find((row) => row.label === "Process status").value).toBe("NOT RUNNING");
    expect(components.worker.issues.some((i) => i.level === "error")).toBe(true);
  });

  test("old Redis versions are reported as a missing BullMQ prerequisite", async () => {
    mockGetQueueCompatibility.mockResolvedValue({ supported: false, version: "3.0.504" });
    mockSiteQueue.getJobCounts.mockClear();
    const { components } = await service().getControlsComponentDetails();
    expect(components.worker.status).toBe("MISSING PREREQUISITE");
    expect(components.worker.dependencies.find((row) => row.id === "redis").status).toBe("Missing prerequisite");
    expect(components.worker.dependencies.find((row) => row.id === "redis").note).toContain("Redis 3.0.504");
    expect(components.worker.config.find((row) => row.label === "Process status").value).toContain("Unknown");
    expect(mockSiteQueue.getJobCounts).not.toHaveBeenCalled();
  });

  test("Telegram configuration format is checked without a remote probe", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "invalid-token";
    writePlane({ capabilities: { ...ALL_CAPABILITIES_ON } });
    const { components } = await service().getControlsComponentDetails();
    expect(components.telegram.status).toBe("CONFIGURATION INVALID");
    expect(components.telegram.dependencies.find((row) => row.id === "credentials").status).toBe("Configuration invalid");
    expect(components.telegram.config.find((row) => row.label === "Credential validation").value).toContain("no Telegram API call made");
    expect(mockSendTelegram).not.toHaveBeenCalled();
  });

  test("enabled Telegram stays degraded until a successful delivery is recorded", async () => {
    mockSiteQueue.getJobs.mockImplementation(async () => []);
    const { components } = await service().getControlsComponentDetails();

    expect(components.notificationGateway.health.level).toBe("DEGRADED");
    expect(components.telegram.health.level).toBe("DEGRADED");
    expect(components.telegram.status).toBe("ON");
    expect(components.telegram.dependencies.find((row) => row.id === "deliveryVerification").on).toBe(false);
    expect(components.telegram.summary.find((row) => row.label === "Bot status").value).toContain("delivery unverified");
    expect(components.notificationGateway.channels.find((row) => row.channel === "telegram")).toMatchObject({
      configurationValid: true,
      deliveryVerified: false,
      infrastructureReady: true
    });
  });

  test("job outcomes are described from worker return values", () => {
    const { describeJobOutcome } = service();
    expect(describeJobOutcome({ returnvalue: { skipped: true, reason: "live_allowlist_blocked", detail: "not_in_live_allowlist" } }, "completed").label).toBe("SKIPPED");
    expect(describeJobOutcome({ returnvalue: { invalid: true, policySkip: true, reason: "robots_denied" } }, "completed").label).toBe("POLICY SKIP");
    expect(describeJobOutcome({ returnvalue: { baseline: true } }, "completed").label).toBe("BASELINE STORED");
    expect(describeJobOutcome({ failedReason: "boom" }, "failed")).toEqual({ label: "FAILED", tone: "error", detail: "boom" });
  });
});

describe("controls component endpoint", () => {
  test("GET handler responds with success + no-store", async () => {
    const controller = require("../server/controllers/admin/automationControlCenter.controller");
    const res = { headers: {}, set(k, v) { this.headers[k] = v; }, json: jest.fn() };
    await controller.getControlsComponentsHandler({}, res);
    expect(res.headers["Cache-Control"]).toBe("no-store");
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data.components.autoPublish.status).toBe("LOCKED");
  });

  test("route is GET-only and registered before PATCH /controls", () => {
    const routes = read("server/api/admin/automationControlCenter.routes.js");
    expect(routes).toMatch(/router\.get\(\s*"\/automation-control-center\/controls\/components"/);
    expect(routes).not.toMatch(/router\.(post|put|patch|delete)\(\s*"\/automation-control-center\/controls\/components"/);
  });

  test("detail service source performs no writes or external sends", () => {
    const src = read("server/services/automationControlsDetail.service.js");
    for (const forbidden of [
      "writeControlPlane",
      "setMasterEnabled",
      "updatePublishingControls",
      "sendTelegramMessage",
      "sendNotification",
      "markSiteChecked",
      "saveSiteBaseline",
      "updateSite",
      "recordEvent(",
      ".add(",
      "writeFileSync",
      "child_process"
    ]) {
      expect(src).not.toContain(forbidden);
    }
  });
});

describe("controls client renderer", () => {
  test("renders every component card with toggle, sections and dependency info", async () => {
    const details = await service().getControlsComponentDetails();
    const r = loadRenderer();
    const host = { innerHTML: "" };
    r.renderComponents(host, details, new Set());
    const html = host.innerHTML;
    for (const name of ["Monitoring Bot", "Scheduler", "LIVE Crawler", "Worker", "Recruitment Pipeline", "AI Draft / Processing", "Notification Gateway", "Telegram Delivery"]) {
      expect(html).toContain(name);
    }
    expect((html.match(/class="acc-comp"/g) || []).length).toBe(8);
    expect((html.match(/data-control-key=/g) || []).length).toBe(8);
    const expectedOrder = ["monitoring", "scheduler", "crawler", "worker", "recruitmentPipeline", "aiDraft", "notificationGateway", "telegram"];
    let previousCard = -1;
    for (const [index, id] of expectedOrder.entries()) {
      const cardIndex = html.indexOf(`data-control-id="${id}"`);
      expect(cardIndex).toBeGreaterThan(previousCard);
      const nextCardIndex = html.indexOf('<article class="acc-comp"', cardIndex + 1);
      const card = html.slice(cardIndex, nextCardIndex < 0 ? undefined : nextCardIndex);
      expect(card).toContain(`data-step="${index + 2}"`);
      expect(card).toContain(`Step ${index + 2}`);
      expect(card).toContain("Prerequisites:");
      previousCard = cardIndex;
    }
    const schedulerCard = html.split('<article class="acc-comp"').find((chunk) => chunk.includes('data-control-id="scheduler"'));
    const recruitmentCard = html.split('<article class="acc-comp"').find((chunk) => chunk.includes('data-control-id="recruitmentPipeline"'));
    const workerCard = html.split('<article class="acc-comp"').find((chunk) => chunk.includes('data-control-id="worker"'));
    const telegramCard = html.split('<article class="acc-comp"').find((chunk) => chunk.includes('data-control-id="telegram"'));
    expect(schedulerCard).toContain("Monitoring Bot (Ready)");
    expect(schedulerCard).not.toContain("LIVE Crawler (ON)");
    expect(recruitmentCard).toContain("Worker authorization (Ready)");
    expect(workerCard).toContain("does not start or restart that process");
    expect(telegramCard).toContain("Notification Gateway (Ready)");
    expect(telegramCard).toContain("Telegram configuration format");
    expect(html).toContain("Turn OFF");
    expect(html).toContain("Configuration");
    expect(html).toContain("Recent activity");
    expect(html).toContain("Dependencies");
    expect(html).toContain("Errors &amp; warnings");
    expect(html).toContain("View monitored sources (13)");
    expect(html).toContain("Only allowlisted active sources are eligible for LIVE monitoring.");
    expect(html).not.toContain("autoPublish");
    expect(html).not.toMatch(/data-control-key="[^"]*[Pp]ublish/);
  });

  test("blocked component shows disabled Turn ON with dependency reason", async () => {
    writePlane({ capabilities: { ...ALL_CAPABILITIES_ON, RECRUITMENT_PIPELINE_ENABLED: false, AUTO_DRAFT_ENABLED: false } });
    const details = await service().getControlsComponentDetails();
    const host = { innerHTML: "" };
    loadRenderer().renderComponents(host, details, new Set());
    const card = host.innerHTML.split('<article class="acc-comp"').find((chunk) => chunk.includes('data-control-id="aiDraft"'));
    expect(card).toContain("disabled");
    expect(card).toContain("Requires: Recruitment Pipeline");
    expect(card).toContain("Prerequisite issue: Recruitment Pipeline");
    expect(card).not.toContain("data-control-key");
  });

  test("OFF component without blockers offers Turn ON via existing control key", async () => {
    writePlane({ capabilities: { ...ALL_CAPABILITIES_ON, AUTO_DRAFT_ENABLED: false } });
    const details = await service().getControlsComponentDetails();
    const host = { innerHTML: "" };
    loadRenderer().renderComponents(host, details, new Set());
    const card = host.innerHTML.split('<article class="acc-comp"').find((chunk) => chunk.includes('data-control-id="aiDraft"'));
    expect(card).toContain('data-control-key="autoDraftEnabled"');
    expect(card).toContain('data-control-next="true"');
    expect(card).toContain("Turn ON");
  });

  test("auto-publish panel and flow are rendered without any control key", async () => {
    const details = await service().getControlsComponentDetails();
    const r = loadRenderer();
    const ap = { innerHTML: "" };
    const flow = { innerHTML: "" };
    r.renderAutoPublish(ap, details);
    r.renderFlow(flow, details);
    expect(ap.innerHTML).toContain("LOCKED");
    expect(ap.innerHTML).toContain("REQUIRED");
    expect(ap.innerHTML).toContain("publishing requires manual admin approval");
    expect(ap.innerHTML).not.toContain("data-control-key");
    expect(ap.innerHTML).not.toContain("<button");
    const labels = ["Monitoring Bot", "LIVE Crawler", "Scheduler / Worker", "Update Detection", "Recruitment Match", "AI Draft", "Human Review", "Telegram Notification", "Manual Publish"];
    let last = -1;
    for (const label of labels) {
      const idx = flow.innerHTML.indexOf(label);
      expect(idx).toBeGreaterThan(last);
      last = idx;
    }
  });

  test("renderer escapes backend strings", () => {
    const r = loadRenderer();
    const host = { innerHTML: "" };
    r.renderComponents(
      host,
      {
        components: {
          monitoring: {
            name: "<img src=x onerror=alert(1)>",
            status: "ON",
            enabled: true,
            inputKey: "productionMonitoringEnabled",
            health: { level: "HEALTHY" },
            explanation: {},
            summary: [],
            config: [],
            activity: [],
            dependencies: [],
            issues: [],
            actions: []
          }
        },
        sources: []
      },
      new Set()
    );
    expect(host.innerHTML).not.toContain("<img src=x");
    expect(host.innerHTML).toContain("&lt;img");
  });
});

describe("controls page wiring", () => {
  const html = read("private/admin-automation-controls.html");
  const client = read("public/assets/js/admin-automation-control-center.js");
  const renderer = read("public/assets/js/admin-automation-controls-detail.js");

  test("page loads renderer before main script and exposes new hosts", () => {
    expect(html.indexOf("admin-automation-controls-detail.js")).toBeGreaterThan(-1);
    expect(html.indexOf("admin-automation-controls-detail.js")).toBeLessThan(html.indexOf("admin-automation-control-center.js"));
    expect(html).toContain('id="accDependencyFlow"');
    expect(html).toContain('id="accAutoPublishDetail"');
    expect(html).toContain('id="accControlsMeta"');
    expect(html).not.toMatch(/id=["']accAutoPublishToggle["']/);
  });

  test("controls page stays context-aware (no generator / recruitment / page manager controls)", () => {
    for (const forbidden of ["Page Manager", "Generator", "Publish now", "accSourceForm", "accAddSourceBtn"]) {
      expect(html).not.toContain(forbidden);
    }
    expect(renderer).not.toMatch(/publish now|test send|allowlist edit/i);
  });

  test("client loads the read-only endpoint and keeps the existing PATCH toggle path", () => {
    expect(client).toContain("/api/admin/automation-control-center/controls/components");
    expect(client).toContain("loadControlDetails");
    expect(client).toContain("renderOperatorControlCards");
    expect(client).toContain("CONTROL_GROUPS");
    expect(client).not.toContain("autoPublishEnabled");
    expect(renderer).not.toContain("fetch(");
    expect(renderer).not.toContain("adminSafeFetch");
  });
});
