"use strict";

const fs = require("fs");
const path = require("path");
const request = require("supertest");
const app = require("../server/app");
const { buildBotHealthReport, readBotHealthEnvironment } = require("../server/services/botHealth.service");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

function baseSnapshot(overrides = {}) {
  return {
    collectedAt: "2026-12-15T00:00:00.000Z",
    database: { available: true, ok: true },
    redis: { available: true, ready: true },
    sites: {
      available: true,
      rows: [
        {
          id: 1,
          name: "SSC",
          url: "https://ssc.gov.in/",
          enabled: true,
          healthStatus: "HEALTHY",
          healthReason: null,
          liveEligible: true,
          lastCheckedAt: "2026-12-15T00:00:00.000Z",
          pollIntervalMinutes: 10
        }
      ]
    },
    allowlist: { valid: true, reason: null },
    history: {
      available: true,
      entries: [
        {
          siteId: 1,
          status: "no_change",
          error: null,
          reason: "No change",
          checkedAt: "2026-12-15T00:00:00.000Z",
          lastCheckedAt: "2026-12-15T00:00:00.000Z",
          trigger: "scheduled_check"
        }
      ]
    },
    queue: {
      available: true,
      counts: { waiting: 0, active: 0, completed: 2, failed: 0, delayed: 0 },
      workerCount: 1,
      lastFinishedOn: "2026-12-15T00:00:00.000Z",
      lastJob: { summary: "No change", finishedOn: "2026-12-15T00:00:00.000Z", success: true, website: "SSC" },
      lastFailed: null,
      recentJobs: [
        {
          state: "completed",
          queuedAt: "2026-12-14T23:59:00.000Z",
          finishedOn: "2026-12-15T00:00:00.000Z",
          website: "SSC",
          websiteUrl: "https://ssc.gov.in/",
          summary: "No change",
          success: true,
          telegramSent: false,
          notificationError: false
        }
      ]
    },
    scheduler: {
      flagOn: true,
      effective: true,
      processActive: true,
      intervalMinutes: 10,
      lock: { available: true, held: true, ttlSeconds: 90, ownerStartedAt: "2026-12-14T23:00:00.000Z" }
    },
    flags: {
      dormant: false,
      monitoringEnabled: true,
      monitoringPermitted: true,
      workerEnabled: true,
      workerExpected: true,
      schedulerExpected: true,
      crawlerEffective: true
    },
    notification: {
      available: true,
      gatewayEnabled: false,
      telegramEnabled: false,
      configValid: false,
      configReason: "configuration_missing"
    },
    audit: { available: true, rows: [] },
    activityLog: { available: true, rows: [] },
    server: {
      ram: { totalMb: 8000, freeMb: 4000, usedPct: 50 },
      disk: { totalMb: 100000, freeMb: 50000, usedPct: 50 },
      processRssMb: 120,
      processUptimeSec: 100,
      osUptimeSec: 1000,
      cpuReason: "not sampled"
    },
    ...overrides
  };
}

function card(report, section, id) {
  return report.sections[section].cards.find((item) => item.id === id);
}

describe("Bot Health report", () => {
  test("does not invent capacity and does not treat a bare check time as success", () => {
    const report = buildBotHealthReport(baseSnapshot({
      history: { available: true, entries: [] },
      queue: {
        available: true,
        counts: { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 },
        workerCount: 1,
        lastFinishedOn: null,
        lastJob: null,
        recentJobs: []
      }
    }));
    for (const id of ["testedCapacity", "safeCapacity", "capacityUtilization", "capacityStatus"]) {
      expect(card(report, "websites", id).display).toBe("Not Measured");
      expect(card(report, "websites", id).value).toBeNull();
    }
    expect(card(report, "websites", "lastSuccessfulCheck").display).toBe("Not Available");
    expect(card(report, "worker", "stalled").display).toBe("Not Available");
    expect(card(report, "overall", "processing").display).toBe("Idle");
    expect(card(report, "overall", "processing").state).toBe("idle");
    expect(card(report, "scheduler", "schedulerNext").display).toBe("Not Available");
    expect(report.automationChanged).toBe(false);
    expect(report.readOnly).toBe(true);
  });

  test("missing website data is not shown as zero and overall is not healthy", () => {
    const report = buildBotHealthReport(baseSnapshot({
      database: { available: false },
      sites: { available: false, rows: null }
    }));
    expect(card(report, "websites", "registered").display).toBe("Not Available");
    expect(card(report, "websites", "registered").value).toBeNull();
    expect(card(report, "websites", "currentlyMonitored").display).toBe("Not Available");
    expect(report.headline.state).toBe("unknown");
    expect(report.headline.state).not.toBe("healthy");
  });

  test("a turned-off bot is offline, and redis loss is critical", () => {
    const off = buildBotHealthReport(baseSnapshot({
      flags: {
        dormant: true,
        monitoringEnabled: false,
        monitoringPermitted: false,
        workerEnabled: false,
        workerExpected: false,
        schedulerExpected: false,
        crawlerEffective: false
      },
      scheduler: {
        flagOn: false,
        effective: false,
        processActive: false,
        intervalMinutes: 10,
        lock: { available: true, held: false }
      },
      queue: {
        available: true,
        counts: { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 },
        workerCount: 0,
        recentJobs: []
      }
    }));
    expect(off.headline.state).toBe("offline");
    expect(card(off, "websites", "currentlyMonitored").display).toBe("0");
    expect(card(off, "websites", "currentlyMonitored").note).toMatch(/not running/i);

    const redisDown = buildBotHealthReport(baseSnapshot({
      redis: { available: true, ready: false },
      queue: { available: false, reason: "Queue connection is not ready" }
    }));
    expect(redisDown.headline.state).toBe("critical");
  });

  test("a skipped check is not labeled as monitoring started", () => {
    const report = buildBotHealthReport(baseSnapshot({
      activityLog: { available: true, rows: [{ action: "run_check_skipped", timestamp: "2026-12-15T00:00:00.000Z" }] }
    }));
    const skipped = report.sections.activity.items.find((item) => item.detail && item.detail.includes("skipped"));
    expect(skipped && skipped.label).toBe("Check skipped");
  });

  test("response-too-large history names the website and is not counted as success", () => {
    const report = buildBotHealthReport(baseSnapshot({
      history: {
        available: true,
        entries: [
          {
            siteId: 1,
            status: "error",
            error: "RESPONSE_TOO_LARGE",
            reason: "Response too large",
            checkedAt: "2026-12-15T00:00:00.000Z",
            lastCheckedAt: "2026-12-15T00:05:00.000Z",
            trigger: "scheduled_check"
          }
        ]
      }
    }));
    expect(card(report, "monitoring", "tooLarge").value).toBe(1);
    expect(card(report, "monitoring", "successfulChecks").value).toBe(0);
    expect(card(report, "monitoring", "affectedWebsite").display).toBe("SSC");
    expect(report.sections.problems.items.some((item) => item.name === "Response too large" && item.website === "SSC")).toBe(true);
    expect(report.headline.state).not.toBe("healthy");
  });

  test("the page and API are read-only and admin-protected", async () => {
    const page = await request(app).get("/admin/automation-control-center/bot-health");
    expect(page.status).toBe(302);
    expect(page.headers.location).toMatch(/^\/login/);

    const api = await request(app).get("/api/admin/automation-control-center/bot-health");
    expect(api.status).toBe(401);

    const source = read("server/services/botHealth.service.js");
    expect(source).not.toMatch(/simulateGovernedScale|runOnce\(|recordCheck\(|ALTER TABLE|run-check/);
    const client = read("public/assets/js/admin-bot-health.js");
    expect(client).toContain("/api/admin/automation-control-center/bot-health");
    expect(client).toContain("adminSafeFetch");
    expect(client).toContain("__httpError");
    expect(client).not.toContain(".json(");
    expect(client).not.toMatch(/method:\s*"POST"/);
    const pageHtml = read("private/admin-automation-bot-health.html");
    expect(pageHtml).toContain('id="bhEnv"');
    expect(pageHtml).not.toContain(">LOCAL<");
    expect(client).toContain("data.environment");
    expect(client).toContain("environment.label");
    expect(client).not.toContain(">LOCAL<");
    const nav = read("public/assets/js/admin-nav.js");
    expect(nav).not.toContain('navLink("/admin/automation-control-center/bot-health"');
    expect(nav).not.toContain('navLink("/admin/automation-control-center/controls"');
    expect(pageHtml).toContain('href="/admin/automation-control-center/bot-health"');
  });

  test("the environment badge follows NODE_ENV and does not change the health report", () => {
    const before = buildBotHealthReport(baseSnapshot());
    expect(readBotHealthEnvironment({ NODE_ENV: "development" })).toEqual({
      nodeEnv: "development",
      label: "LOCAL",
      local: true
    });
    expect(readBotHealthEnvironment({ NODE_ENV: "production" })).toEqual({
      nodeEnv: "production",
      label: "PRODUCTION",
      local: false
    });
    expect(readBotHealthEnvironment({ NODE_ENV: "test" }).label).toBe("TEST");
    const after = buildBotHealthReport(baseSnapshot());
    expect(after.headline).toEqual(before.headline);
    expect(after.sections.overall.cards.map((item) => item.id)).toEqual(before.sections.overall.cards.map((item) => item.id));
  });
});
