"use strict";

const fs = require("fs");
const path = require("path");
const request = require("supertest");

const geminiDir = path.join(process.env.SSI_TEST_RUN_ROOT, "adv-gemini");
fs.mkdirSync(geminiDir, { recursive: true });
const previousGeminiDir = process.env.GEMINI_INTEGRATION_DIR;
process.env.GEMINI_INTEGRATION_DIR = geminiDir;

const advancedSettings = require("../server/services/advancedSettings.service");
const {
  getControlPlaneSnapshot,
  writeControlPlane,
  writeOperationalLimits,
  resolveMonitoringTimeoutMs,
  resolveMonitoringMaxBytes,
  resolveQueueJobOptions,
  resolveNotificationRetryAttempts,
  CAPABILITY_KEYS
} = require("../server/config/automationControlPlane");
const {
  getIntervalMinutes,
  startUpdateScheduler,
  stopUpdateScheduler,
  syncSchedulerInterval,
  getSchedulerRuntimeState
} = require("../server/services/updates/updateScheduler");
const logger = require("../server/utils/logger");
const { writeMasterControlState } = require("../server/config/automationKillSwitch");
const { getAutomationFlags, isAutoPublishBlocked, isAutomationDormant } = require("../server/config/automationFlags");

const root = path.join(__dirname, "..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");

const ENV_KEYS = [
  "AUTOMATION_MODE",
  "AUTO_PUBLISH_ENABLED",
  "AUTOMATION_MASTER_ENABLED",
  "AUTOMATION_EMERGENCY_STOP",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
  "UPDATE_CHECK_INTERVAL_MINUTES",
  "UPDATE_MAX_HTML_BYTES",
  ...CAPABILITY_KEYS
];

function snapshotEnv() {
  const snap = {};
  for (const key of ENV_KEYS) snap[key] = process.env[key];
  return snap;
}

function restoreEnv(snap) {
  for (const key of ENV_KEYS) {
    if (snap[key] === undefined) delete process.env[key];
    else process.env[key] = snap[key];
  }
}

function fieldById(catalog, id) {
  return catalog.fields.find((row) => row.id === id);
}

describe("ACC Advanced Settings", () => {
  const envSnap = snapshotEnv();

  afterEach(() => {
    stopUpdateScheduler("advanced-settings-test");
    jest.useRealTimers();
    writeMasterControlState({ masterEnabled: false, emergencyStop: false, updatedBy: "advanced-settings-test" });
    writeControlPlane({
      mode: "DORMANT",
      operational: {},
      productionMonitoringEnabled: false,
      liveCrawlerEnabled: false,
      schedulerEnabled: false,
      workerEnabled: false,
      autoDraftEnabled: false,
      recruitmentPipelineEnabled: false,
      notificationGatewayEnabled: false,
      telegramEnabled: false,
      updatedBy: "advanced-settings-test"
    });
    restoreEnv(envSnap);
  });

  afterAll(() => {
    if (previousGeminiDir === undefined) delete process.env.GEMINI_INTEGRATION_DIR;
    else process.env.GEMINI_INTEGRATION_DIR = previousGeminiDir;
  });

  test("catalog covers all eight sections and keeps safety locks", async () => {
    const catalog = await advancedSettings.getCatalog();
    expect(catalog.sections.map((section) => section.id)).toEqual([
      "master",
      "monitoring",
      "approval",
      "gemini",
      "recruitment",
      "notification",
      "health",
      "system"
    ]);
    expect(catalog.sections.map((section) => section.title)).toEqual([
      "Master Automation",
      "Monitoring Settings",
      "Approval Settings",
      "AI / Gemini Settings",
      "Recruitment Settings",
      "Notification Settings",
      "Advanced / System Health",
      "System & Backend Health"
    ]);
    expect(fieldById(catalog, "security.master").section).toBe("master");
    expect(fieldById(catalog, "security.emergencyStop").section).toBe("master");
    expect(fieldById(catalog, "security.dryRun").section).toBe("master");
    expect(fieldById(catalog, "monitoring.requestTimeout").section).toBe("monitoring");
    expect(fieldById(catalog, "monitoring.maxResponse").section).toBe("monitoring");
    expect(fieldById(catalog, "limits.queueAttempts").section).toBe("monitoring");
    expect(fieldById(catalog, "limits.queueBackoff").section).toBe("monitoring");
    expect(fieldById(catalog, "monitoring.checkInterval").section).toBe("monitoring");
    expect(fieldById(catalog, "monitoring.checkInterval").mirrorOf).toBe("backend.scheduler.interval");
    expect(fieldById(catalog, "monitoring.checkInterval").visible).toBe(true);
    expect(fieldById(catalog, "monitoring.retryAttempts").visible).toBe(false);
    expect(fieldById(catalog, "limits.monitoringResponse").visible).toBe(false);
    expect(fieldById(catalog, "security.manualApproval").section).toBe("approval");
    expect(fieldById(catalog, "security.autoPublish").section).toBe("approval");
    expect(fieldById(catalog, "gemini.apiEnabled").section).toBe("gemini");
    expect(fieldById(catalog, "gemini.model").section).toBe("gemini");
    expect(fieldById(catalog, "gemini.temperature").section).toBe("gemini");
    expect(fieldById(catalog, "recruitment.aiDraft").section).toBe("gemini");
    expect(fieldById(catalog, "recruitment.pipeline").section).toBe("recruitment");
    expect(fieldById(catalog, "recruitment.duplicateDetection").section).toBe("recruitment");
    expect(fieldById(catalog, "limits.queueAttempts").section).not.toBe("recruitment");
    expect(fieldById(catalog, "notification.telegram").section).toBe("notification");
    expect(fieldById(catalog, "notification.gateway").section).toBe("notification");
    expect(fieldById(catalog, "notification.deliveryRetry").section).toBe("notification");
    expect(fieldById(catalog, "notification.botToken").section).toBe("notification");
    expect(fieldById(catalog, "backend.scheduler.interval").section).toBe("health");
    expect(fieldById(catalog, "backend.scheduler.activation").section).toBe("health");
    expect(fieldById(catalog, "monitoring.liveCrawler").section).toBe("health");
    expect(fieldById(catalog, "backend.worker.activation").section).toBe("health");
    expect(fieldById(catalog, "backend.queues.paused").section).toBe("health");
    expect(fieldById(catalog, "backend.redis.status").section).toBe("system");
    expect(fieldById(catalog, "limits.concurrency").section).toBe("system");
    expect(fieldById(catalog, "logs.diagnostic").section).toBe("system");
    expect(catalog.fields.filter((row) => !row.group).map((row) => row.id)).toEqual([]);
    expect(catalog.fields.filter((row) => !row.relatedControl || !row.effect || !row.restart || !row.savedDisplay).map((row) => row.id)).toEqual([]);
    const editableOperational = ["monitoring.requestTimeout", "monitoring.maxResponse", "limits.queueAttempts", "limits.queueBackoff", "backend.scheduler.interval", "notification.deliveryRetry"];
    for (const id of editableOperational) {
      expect(fieldById(catalog, id).access).toBe("EDITABLE");
      expect(fieldById(catalog, id).visible).not.toBe(false);
    }
    expect(fieldById(catalog, "monitoring.requestTimeout").restart).toContain("No");
    expect(fieldById(catalog, "limits.concurrency").restart).toContain("Yes");
    expect(fieldById(catalog, "backend.scheduler.interval").description).toContain("मिनट");
    expect(catalog.safety.autoPublishLocked).toBe(true);
    expect(catalog.safety.manualApprovalRequired).toBe(true);
    expect(catalog.safety.automationMaster).toBe(false);
    expect(catalog.safety.livePromotionFromThisPage).toBe(false);
    expect(fieldById(catalog, "security.autoPublish").access).toBe("LOCKED");
    expect(fieldById(catalog, "security.autoPublish").displayValue).toBe("LOCKED OFF");
    expect(fieldById(catalog, "security.manualApproval").access).toBe("LOCKED");
    expect(fieldById(catalog, "security.domainRestriction").access).toBe("LOCKED");
    expect(fieldById(catalog, "security.getOnly").displayValue).toBe("GET only");
    expect(fieldById(catalog, "backend.redis.host").access).toBe("READ ONLY");
    expect(fieldById(catalog, "backend.worker.restart").access).toBe("UNAVAILABLE");
    expect(fieldById(catalog, "notification.testMessage").access).toBe("UNAVAILABLE");
    expect(fieldById(catalog, "monitoring.failedRetry").access).toBe("UNAVAILABLE");
    expect(fieldById(catalog, "recruitment.duplicateDetection").access).toBe("LOCKED");
    const json = JSON.stringify(catalog);
    expect(json).not.toMatch(/\d{5,}:[A-Za-z0-9_-]{20,}/);
    expect(json).not.toMatch(/"secret"\s*:/);
  });

  test("rejects out-of-range, missing, read-only, and locked values without writing", async () => {
    const before = getControlPlaneSnapshot();
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "gemini.temperature", value: 1.5 }]
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("यह value allowed range में नहीं है.")
    });
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "gemini.apiKey", value: "   " }]
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("यह field भरना जरूरी है.")
    });
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "backend.redis.host", value: "10.0.0.8" }]
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "security.autoPublish", value: true }]
      })
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "monitoring.liveCrawler", value: true }]
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("इस setting को ON करने से पहले")
    });
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "backend.queues.paused", value: true }]
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("इस setting को ON करने से पहले Redis connection आवश्यक है.")
    });
    const after = getControlPlaneSnapshot();
    expect(after.mode).toBe(before.mode);
    expect(after.masterEnabled).toBe(false);
    expect(after.capabilities.LIVE_CRAWLER_ENABLED).toBe(false);
    expect(after.capabilities.AUTO_PUBLISH_ENABLED).toBe(false);
  });

  test("confirmation is required before a real save, and the save uses Gemini config", async () => {
    await expect(
      advancedSettings.saveChanges({
        confirm: false,
        actor: "advanced-settings-test",
        changes: [{ id: "gemini.temperature", value: 0.2 }]
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "confirmation_required"
    });
    const saved = await advancedSettings.saveChanges({
      confirm: true,
      actor: "advanced-settings-test",
      changes: [{ id: "gemini.temperature", value: 0.2 }]
    });
    expect(saved.saved).toBe(true);
    expect(saved.message).toContain("Configuration save हो गई.");
    expect(fieldById(saved.catalog, "gemini.temperature").currentValue).toBe(0.2);
    expect(saved.catalog.safety.automationMaster).toBe(false);
    expect(saved.catalog.safety.autoPublishLocked).toBe(true);
  });

  test("confirmed dry-run uses the control plane and does not enable master or auto-publish", async () => {
    const preview = await advancedSettings.saveChanges({
      confirm: false,
      actor: "advanced-settings-test",
      changes: [{ id: "security.dryRun", value: true }]
    }).catch((err) => err);
    expect(preview.statusCode).toBe(409);
    expect(preview.confirmation[0].oldDisplay).toBe("OFF");
    expect(preview.confirmation[0].newDisplay).toBe("ON");
    expect(preview.confirmation[0].impact).toContain("Dry Run");
    const saved = await advancedSettings.saveChanges({
      confirm: true,
      actor: "advanced-settings-test",
      changes: [{ id: "security.dryRun", value: true }]
    });
    expect(saved.catalog.safety.mode).toBe("DRY_RUN");
    expect(saved.catalog.safety.automationMaster).toBe(false);
    expect(saved.catalog.safety.autoPublishLocked).toBe(true);
    expect(isAutoPublishBlocked()).toBe(true);
  });

  test("telegram secrets are masked and a test message is not sent", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12";
    process.env.TELEGRAM_CHAT_ID = "9988776655";
    const catalog = await advancedSettings.getCatalog();
    const json = JSON.stringify(catalog);
    expect(json).not.toContain(process.env.TELEGRAM_BOT_TOKEN);
    expect(json).not.toContain(process.env.TELEGRAM_CHAT_ID);
    expect(fieldById(catalog, "notification.botToken").displayValue).toBe("••••YZ12");
    expect(fieldById(catalog, "notification.botToken").access).toBe("READ ONLY");
    expect(fieldById(catalog, "notification.chatId").displayValue).toBe("••••6655");
    expect(fieldById(catalog, "notification.testMessage").access).toBe("UNAVAILABLE");
    const redis = await advancedSettings.testRedisConnection();
    expect(redis.changed).toBe(false);
    expect(redis.ok).toBe(false);
  });

  test("page and API stay authenticated, and the UI keeps the guard copy", async () => {
    const app = require("../server/app");
    const page = await request(app).get("/admin/automation-control-center/advanced");
    expect(page.status).toBe(302);
    expect(page.headers.location).toMatch(/^\/login/);
    const api = await request(app).get("/api/admin/automation-control-center/advanced-settings");
    expect(api.status).toBe(401);
    const html = read("private/admin-automation-advanced-settings.html");
    const client = read("public/assets/js/admin-advanced-settings.js");
    expect(html).toContain("Advanced Settings");
    expect(html).toContain('id="advFields"');
    expect(html).toContain("Auto-Publish stays locked");
    expect(html).not.toContain('href="/admin/automation-control-center/controls">Back to Controls');
    expect(html).toContain('href="/admin/automation-control-center/controls">Settings');
    expect(client).toContain("Related control:");
    expect(client).toContain("Saved value");
    expect(client).toContain("Back to Controls");
    expect(client).toContain("यह value allowed range में नहीं है.");
    expect(client).toContain("यह field भरना जरूरी है.");
    expect(client).toContain("Configuration valid है.");
    expect(client).toContain("कृपया सही numeric value भरें.");
    expect(client).toContain("/api/admin/automation-control-center/advanced-settings");
    expect(client).toContain("/api/admin/gemini/test");
    expect(read("private/admin-automation-controls.html")).toContain('href="/admin/automation-control-center/advanced"');
    const controls = read("public/assets/js/admin-automation-controls-detail.js");
    expect(controls).toContain("Configure Advanced Settings");
    expect(controls).toContain('"/admin/automation-control-center/advanced#master"');
    expect(controls).toContain('"/admin/automation-control-center/advanced#monitoring"');
    expect(controls).toContain('"/admin/automation-control-center/advanced#approval"');
    expect(controls).toContain('"/admin/automation-control-center/advanced#gemini"');
    expect(controls).toContain('"/admin/automation-control-center/advanced#recruitment"');
    expect(controls).toContain('"/admin/automation-control-center/advanced#notification"');
    expect(controls).toContain('"/admin/automation-control-center/advanced#health"');
    expect(getAutomationFlags().AUTO_PUBLISH_ENABLED).toBe(false);
    expect(isAutomationDormant()).toBe(true);
  });

  test("cycle interval accepts only 10, 15, and 30 and the scheduler reads the saved value", async () => {
    process.env.UPDATE_CHECK_INTERVAL_MINUTES = "30";
    expect(getIntervalMinutes()).toBe(10);
    process.env.UPDATE_CHECK_INTERVAL_MINUTES = "4";
    expect(getIntervalMinutes()).toBe(5);

    const before = getIntervalMinutes();
    await expect(
      advancedSettings.saveChanges({
        confirm: false,
        actor: "advanced-settings-test",
        changes: [{ id: "backend.scheduler.interval", value: 15 }]
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "confirmation_required",
      confirmation: [
        expect.objectContaining({
          oldDisplay: `${before} minutes`,
          newDisplay: "15 minutes"
        })
      ]
    });
    expect(getIntervalMinutes()).toBe(before);

    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "backend.scheduler.interval", value: 20 }]
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("यह value allowed range में नहीं है.")
    });
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "backend.scheduler.interval", value: "15" }]
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("कृपया सही numeric value भरें.")
    });
    expect(getIntervalMinutes()).toBe(before);

    const saved = await advancedSettings.saveChanges({
      confirm: true,
      actor: "advanced-settings-test",
      changes: [{ id: "backend.scheduler.interval", value: 15 }]
    });
    expect(saved.saved).toBe(true);
    expect(saved.message).toContain("दूसरा scheduler start नहीं हुआ");
    expect(saved.scheduler.appliedNow).toBe(false);
    expect(getIntervalMinutes()).toBe(15);
    expect(fieldById(saved.catalog, "backend.scheduler.interval").currentValue).toBe(15);
    expect(fieldById(saved.catalog, "backend.scheduler.interval").access).toBe("EDITABLE");
    expect(fieldById(saved.catalog, "monitoring.checkInterval").currentValue).toBe(15);
    expect(fieldById(saved.catalog, "monitoring.checkInterval").access).toBe("READ ONLY");
    expect(getSchedulerRuntimeState().active).toBe(false);
    expect(saved.catalog.safety.automationMaster).toBe(false);
    expect(saved.catalog.safety.autoPublishLocked).toBe(true);
    expect(getAutomationFlags().AUTO_PUBLISH_ENABLED).toBe(false);

    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "backend.scheduler.interval", value: 12 }]
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(getIntervalMinutes()).toBe(15);
    expect(fieldById(await advancedSettings.getCatalog(), "backend.scheduler.interval").currentValue).toBe(15);
  });

  test("saved numeric limits are rejected outside range and used by the runtime readers", async () => {
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "monitoring.requestTimeout", value: 25001 }]
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("यह value allowed range में नहीं है.")
    });
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "monitoring.maxResponse", value: 12.5 }]
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("कृपया सही numeric value भरें.")
    });
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "limits.concurrency", value: 2 }]
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "limits.apiRate", value: 10 }]
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "limits.jobTimeout", value: 1000 }]
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "limits.logRetention", value: 7 }]
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(resolveMonitoringTimeoutMs()).toBe(25000);

    const saved = await advancedSettings.saveChanges({
      confirm: true,
      actor: "advanced-settings-test",
      changes: [
        { id: "monitoring.requestTimeout", value: 15000 },
        { id: "monitoring.maxResponse", value: 65536 },
        { id: "limits.queueAttempts", value: 4 },
        { id: "limits.queueBackoff", value: 2000 },
        { id: "notification.deliveryRetry", value: 1 }
      ]
    });
    expect(saved.saved).toBe(true);
    expect(resolveMonitoringTimeoutMs()).toBe(15000);
    expect(resolveMonitoringMaxBytes()).toBe(65536);
    expect(resolveQueueJobOptions()).toEqual({ attempts: 4, backoffMs: 2000 });
    expect(resolveNotificationRetryAttempts()).toBe(1);
    expect(fieldById(saved.catalog, "monitoring.retryAttempts").currentValue).toBe(4);
    expect(fieldById(saved.catalog, "monitoring.retryAttempts").access).toBe("READ ONLY");
    expect(fieldById(saved.catalog, "limits.queueAttempts").currentValue).toBe(4);
    expect(saved.catalog.safety.automationMaster).toBe(false);
    expect(saved.catalog.safety.autoPublishLocked).toBe(true);

    await expect(
      advancedSettings.saveChanges({
        confirm: true,
        actor: "advanced-settings-test",
        changes: [{ id: "notification.deliveryRetry", value: 4 }]
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(resolveNotificationRetryAttempts()).toBe(1);
    expect(resolveMonitoringMaxBytes()).toBe(65536);
  });

  test("a saved interval replaces the running timer without a second scheduler or an extra cycle", async () => {
    writeControlPlane({
      mode: "DRY_RUN",
      operational: {},
      updatedBy: "advanced-settings-test"
    });
    writeOperationalLimits({ schedulerIntervalMinutes: 10 }, { updatedBy: "advanced-settings-test" });
    const info = jest.spyOn(logger, "info");
    const cycles = () => info.mock.calls.filter((call) => call[0] === "updates: cycle started").length;
    jest.useFakeTimers();
    try {
      const started = await startUpdateScheduler();
      expect(started.isActive()).toBe(true);
      expect(getSchedulerRuntimeState()).toMatchObject({
        active: true,
        timerInstalled: true,
        activeIntervalMs: 10 * 60 * 1000,
        intervalMinutes: 10
      });
      expect(cycles()).toBe(1);

      await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(cycles()).toBe(2);

      writeOperationalLimits({ schedulerIntervalMinutes: 30 }, { updatedBy: "advanced-settings-test" });
      const synced = syncSchedulerInterval();
      expect(synced).toMatchObject({ appliedNow: true, unchanged: false, minutes: 30 });
      expect(getSchedulerRuntimeState()).toMatchObject({
        active: true,
        timerInstalled: true,
        activeIntervalMs: 30 * 60 * 1000
      });

      await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(cycles()).toBe(2);
      await jest.advanceTimersByTimeAsync(20 * 60 * 1000);
      expect(cycles()).toBe(3);

      const beforeDuplicate = cycles();
      const duplicate = await startUpdateScheduler();
      expect(duplicate.isActive()).toBe(true);
      expect(cycles()).toBe(beforeDuplicate);
      expect(getSchedulerRuntimeState().timerInstalled).toBe(true);

      stopUpdateScheduler("advanced-settings-test");
      expect(getSchedulerRuntimeState().active).toBe(false);
      expect(getSchedulerRuntimeState().timerInstalled).toBe(false);
      const afterStop = cycles();
      await jest.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(cycles()).toBe(afterStop);
      expect(getAutomationFlags().AUTO_PUBLISH_ENABLED).toBe(false);
    } finally {
      info.mockRestore();
      stopUpdateScheduler("advanced-settings-test");
      jest.useRealTimers();
    }
  });
});
