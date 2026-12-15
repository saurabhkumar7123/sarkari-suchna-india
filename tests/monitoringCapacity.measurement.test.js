"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  appendSample,
  readSamples,
  summarizeCapacity,
  classifyCheckOutcome,
  HOUR_MS,
  DAY_MS
} = require("../server/services/updates/monitoringCapacityLog");
const { cpuPercentBetween, memoryFromProc, readCpuJiffies, readMemorySample } = require("../server/services/updates/monitoringHostSample");
const { runMeasured, timeHttp, timeParse, readMeasurement } = require("../server/services/updates/checkMeasurement");
const { buildMeasuredCapacitySection } = require("../server/services/updates/monitoringCapacityReport");
const { buildBotHealthReport } = require("../server/services/botHealth.service");

const root = path.join(__dirname, "..");

function sample(partial) {
  return {
    v: 1,
    trigger: "scheduled_check",
    outcome: "success",
    httpMs: 100,
    parseMs: 20,
    jobMs: 400,
    queueWaitMs: 15,
    cpuPct: 12,
    availableRamMb: 420,
    swapUsedMb: 0,
    activeJobs: 1,
    waitingJobs: 0,
    workerConcurrency: 5,
    platform: "linux",
    ...partial
  };
}

function series(count, spanMs, mutate) {
  const start = Date.parse("2026-12-14T00:00:00.000Z");
  const step = count === 1 ? 0 : spanMs / (count - 1);
  return Array.from({ length: count }, (_, index) => {
    const row = sample({
      at: new Date(start + step * index).toISOString(),
      siteId: index % 2 === 0 ? 23 : 25
    });
    return mutate ? mutate(row, index) : row;
  });
}

describe("monitoring capacity measurement", () => {
  const previousPath = process.env.MONITORING_CAPACITY_LOG_PATH;
  const previousMax = process.env.MONITORING_CAPACITY_LOG_MAX;
  let file;

  beforeEach(() => {
    file = path.join(os.tmpdir(), `capacity-${process.pid}-${Date.now()}.jsonl`);
    process.env.MONITORING_CAPACITY_LOG_PATH = file;
    delete process.env.MONITORING_CAPACITY_LOG_MAX;
  });

  afterEach(() => {
    if (previousPath == null) delete process.env.MONITORING_CAPACITY_LOG_PATH;
    else process.env.MONITORING_CAPACITY_LOG_PATH = previousPath;
    if (previousMax == null) delete process.env.MONITORING_CAPACITY_LOG_MAX;
    else process.env.MONITORING_CAPACITY_LOG_MAX = previousMax;
    fs.rmSync(file, { force: true });
  });

  test("classifies existing check results without treating a skip flag as success", () => {
    expect(classifyCheckOutcome({ changed: false, reason: "no_change" })).toBe("success");
    expect(classifyCheckOutcome({ invalid: true, reason: "selector_miss" })).toBe("failed");
    expect(classifyCheckOutcome({ invalid: true, reason: "robots_denied", policySkip: true })).toBe("blocked");
    expect(classifyCheckOutcome({ blocked: true, skipped: true })).toBe("blocked");
  });

  test("records a scheduled sample and does not invent a rate from one check", () => {
    expect(appendSample({ siteId: 23, outcome: "success", jobMs: 466, queueWaitMs: 1, at: "2026-12-15T06:00:00.000Z" }).recorded).toBe(true);
    const stored = readSamples();
    expect(stored.available).toBe(true);
    expect(stored.samples).toHaveLength(1);
    expect(stored.samples[0].trigger).toBe("scheduled_check");
    const summary = summarizeCapacity(stored.samples, Date.parse("2026-12-15T06:30:00.000Z"));
    expect(summary.sampleCount).toBe(1);
    expect(summary.perHour).toBeNull();
    expect(summary.perDay).toBeNull();
    expect(summary.status).toBe("insufficient");
    expect(summary.p95JobMs).toBeNull();
    expect(summary.avgJobMs).toBe(466);
  });

  test("measures hourly throughput across a real span and does not extrapolate a day", () => {
    const rows = series(6, 2 * HOUR_MS);
    const summary = summarizeCapacity(rows, Date.parse("2026-12-15T00:00:00.000Z"));
    expect(summary.sampleCount).toBe(6);
    expect(summary.success).toBe(6);
    expect(summary.perHour).toBe(3);
    expect(summary.perDay).toBeNull();
    expect(summary.p95JobMs).toBe(400);
    expect(summary.status).toBe("healthy");
    expect(summary.spare).toBe("yes");
  });

  test("measures a daily rate only after a 24 hour span", () => {
    const rows = series(8, DAY_MS);
    const summary = summarizeCapacity(rows, Date.parse("2026-12-16T00:00:00.000Z"));
    expect(summary.perDay).toBe(8);
    expect(summary.perHour).toBeCloseTo(8 / 24, 2);
  });

  test("does not multiply an hourly rate into a daily rate", () => {
    const short = summarizeCapacity(series(6, 2 * HOUR_MS), Date.parse("2026-12-15T00:00:00.000Z"));
    expect(short.perHour).toBe(3);
    expect(short.perDay).toBeNull();
    expect(short.perDay).not.toBe(72);
  });

  test("labels queue pressure and keeps blocked checks out of the success count", () => {
    const rows = series(6, 2 * HOUR_MS, (row, index) => {
      row.queueWaitMs = 12000;
      if (index === 0) row.outcome = "blocked";
      if (index === 1) row.outcome = "failed";
      return row;
    });
    const summary = summarizeCapacity(rows, Date.parse("2026-12-15T00:00:00.000Z"));
    expect(summary.success).toBe(4);
    expect(summary.failed).toBe(1);
    expect(summary.blocked).toBe(1);
    expect(summary.status).toBe("under_pressure");
    expect(summary.spare).toBe("no");
  });

  test("ignores non-linux CPU when deciding capacity", () => {
    const rows = series(6, 2 * HOUR_MS, (row) => {
      row.platform = "win32";
      row.cpuPct = 1;
      row.availableRamMb = 8000;
      return row;
    });
    const summary = summarizeCapacity(rows, Date.parse("2026-12-15T00:00:00.000Z"));
    expect(summary.cpuSamples).toBe(0);
    expect(summary.cpuMedian).toBeNull();
    expect(summary.status).toBe("insufficient");
    expect(summary.avgJobMs).toBe(400);
  });

  test("trims the log to the configured sample cap", () => {
    process.env.MONITORING_CAPACITY_LOG_MAX = "3";
    for (let i = 1; i <= 5; i += 1) {
      appendSample({ siteId: i, outcome: "success", at: `2026-12-15T0${i}:00:00.000Z` });
    }
    const stored = readSamples();
    expect(stored.samples.map((row) => row.siteId)).toEqual([3, 4, 5]);
  });

  test("linux host parsers return null off Linux and compute from fixtures", () => {
    expect(process.platform === "win32" ? readCpuJiffies() : true).toBe(process.platform === "win32" ? null : true);
    expect(readMemorySample()).toEqual(
      process.platform === "linux"
        ? expect.objectContaining({ availableRamMb: expect.any(Number) })
        : { availableRamMb: null, swapUsedMb: null }
    );
    expect(cpuPercentBetween({ idle: 10, total: 100 }, { idle: 20, total: 200 })).toBe(90);
    expect(cpuPercentBetween(null, { idle: 1, total: 2 })).toBeNull();
    expect(memoryFromProc("MemAvailable:     204800 kB\nSwapTotal:       102400 kB\nSwapFree:         51200 kB\n")).toEqual({
      availableRamMb: 200,
      swapUsedMb: 50
    });
  });

  test("timing wrappers do not attach fields to the check result", async () => {
    const result = await runMeasured(async () => {
      await timeHttp(async () => "html");
      await timeParse(() => ({ items: [] }));
      const value = { changed: false, reason: "no_change" };
      return value;
    });
    expect(Object.keys(result)).toEqual(["changed", "reason"]);
    expect(readMeasurement(result)).toBeNull();
  });

  test("the bot health section shows insufficient data until scheduled samples exist", () => {
    const section = buildMeasuredCapacitySection({
      collectedAt: "2026-12-15T00:00:00.000Z",
      nodeEnv: "production",
      capacity: { available: true, samples: [], updatedAt: null },
      sites: { available: true, rows: [{ id: 23, name: "UPSC", url: "https://upsc.gov.in/", enabled: true }] }
    });
    const checks = section.groups[0].cards.find((card) => card.id === "measuredChecks");
    const perDay = section.groups[2].cards.find((card) => card.id === "measuredPerDay");
    expect(checks.display).toBe("Insufficient Data");
    expect(checks.value).toBeNull();
    expect(perDay.display).toBe("Insufficient Data");
    expect(section.sites.rows[0]).toMatchObject({
      siteId: 23,
      domain: "upsc.gov.in",
      lastDuration: "Insufficient Data",
      status: "Insufficient Data"
    });
    expect(section.intro).not.toMatch(/not production/i);
  });

  test("a local environment is not labeled as production evidence", () => {
    const section = buildMeasuredCapacitySection({
      collectedAt: "2026-12-15T00:00:00.000Z",
      nodeEnv: "development",
      capacity: { available: true, samples: series(6, 2 * HOUR_MS), updatedAt: "2026-12-14T02:00:00.000Z" },
      sites: {
        available: true,
        rows: [
          { id: 23, name: "UPSC", url: "https://upsc.gov.in/", enabled: true },
          { id: 25, name: "SSC", url: "https://ssc.gov.in/", enabled: true },
          { id: 9, name: "Off", url: "https://example.com/", enabled: false }
        ]
      }
    });
    expect(section.intro).toMatch(/not production evidence/i);
    expect(section.productionEvidence).toBe(false);
    expect(section.sites.rows).toHaveLength(2);
    expect(section.sites.rows.map((row) => row.siteId)).toEqual([23, 25]);
    expect(section.groups[2].cards.find((card) => card.id === "measuredPerHour").display).toBe("3");
    expect(section.groups[2].cards.find((card) => card.id === "measuredPerDay").display).toBe("Insufficient Data");
    expect(section.groups[2].cards.find((card) => card.id === "measuredCapacityStatus").display).toBe("Healthy");
  });

  test("the existing capacity cards stay unmeasured when real samples exist", () => {
    const report = buildBotHealthReport({
      collectedAt: "2026-12-15T00:00:00.000Z",
      nodeEnv: "production",
      database: { available: true, ok: true },
      redis: { available: true, ready: true },
      sites: { available: true, rows: [{ id: 23, name: "UPSC", url: "https://upsc.gov.in/", enabled: true, healthStatus: "HEALTHY", liveEligible: true, lastCheckedAt: "2026-12-14T00:00:00.000Z", pollIntervalMinutes: 10 }] },
      allowlist: { valid: true },
      history: { available: true, entries: [] },
      queue: { available: true, counts: { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 }, workerCount: 1, recentJobs: [] },
      scheduler: { flagOn: true, effective: true, processActive: true, intervalMinutes: 10, lock: { available: true, held: true, ttlSeconds: 30 } },
      flags: { dormant: false, monitoringEnabled: true, monitoringPermitted: true, workerEnabled: true, workerExpected: true, schedulerExpected: true, crawlerEffective: true },
      notification: { available: true },
      audit: { available: true, rows: [] },
      activityLog: { available: true, rows: [] },
      server: { ram: { totalMb: 1024, freeMb: 400, usedPct: 60 }, cpuReason: "not sampled" },
      capacity: { available: true, samples: series(6, 2 * HOUR_MS), updatedAt: "2026-12-14T02:00:00.000Z" }
    });
    for (const id of ["testedCapacity", "safeCapacity", "capacityUtilization", "capacityStatus"]) {
      const card = report.sections.websites.cards.find((item) => item.id === id);
      expect(card.display).toBe("Not Measured");
      expect(card.value).toBeNull();
    }
    expect(report.sections.measuredCapacity.groups[0].cards.find((card) => card.id === "measuredChecks").value).toBe(6);
    expect(report.readOnly).toBe(true);
    expect(report.automationChanged).toBe(false);
  });

  test("worker and checker instrumentation does not enqueue or retune the worker", () => {
    const worker = fs.readFileSync(path.join(root, "server/services/workers/siteWorker.js"), "utf8");
    const checker = fs.readFileSync(path.join(root, "server/services/updates/siteChecker.js"), "utf8");
    const log = fs.readFileSync(path.join(root, "server/services/updates/monitoringCapacityLog.js"), "utf8");
    expect(worker).not.toMatch(/\.add\(|removeRepeatable|UPDATE_WORKER_CONCURRENCY\s*=/);
    expect(worker).toMatch(/recordScheduledObservation/);
    expect(checker).not.toMatch(/appendSample|siteCheckQueue/);
    expect(log).not.toMatch(/siteCheckQueue|monitoringSafeGet|axios/);
    expect(fs.readFileSync(path.join(root, "public/assets/js/admin-bot-health.js"), "utf8")).not.toMatch(/method:\s*"POST"/);
  });
});
