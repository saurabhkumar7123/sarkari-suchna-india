"use strict";

const fs = require("fs");
const path = require("path");
const request = require("supertest");
const app = require("../server/app");
const { evaluateSourceFlow } = require("../server/services/sourceFlowStatus.service");

const root = path.join(__dirname, "..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");

const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const CHECKED = "2026-12-08T11:55:00.000Z";
const URL = "https://ssc.gov.in/notice";

function liveFlags(overrides = {}) {
  return {
    PRODUCTION_MONITORING_ENABLED: true,
    SCHEDULER_ACTIVATION_ENABLED: true,
    LIVE_CRAWLER_ENABLED: true,
    WORKER_ACTIVATION_ENABLED: true,
    RECRUITMENT_PIPELINE_ENABLED: true,
    AUTO_DRAFT_ENABLED: true,
    ...overrides
  };
}

function baseFacts(overrides = {}) {
  const job = {
    id: "job-1",
    state: "completed",
    siteId: 7,
    queuedAt: CHECKED,
    finishedOn: CHECKED,
    outcome: { label: "NO CHANGE", tone: "ok", detail: null },
    productionOutcomeCount: 0
  };
  return {
    now: NOW,
    site: {
      id: 7,
      name: "SSC",
      url: URL,
      selector: ".notice",
      active: true,
      priority: 2,
      broken: 0,
      failCount: 0,
      lastCheckedAt: CHECKED
    },
    policy: {
      pollIntervalMinutes: 10,
      approvedUrl: URL,
      hostApproved: true,
      approvedFetchUrls: [URL],
      enabled: true
    },
    flags: liveFlags(),
    master: { executionPermitted: true, emergencyStop: false },
    dryRun: false,
    allowlist: { valid: true, reason: null, sourceIds: [7] },
    gates: {
      canEnqueueLiveCrawlerJobs: true,
      canRunAutomationWorkers: true,
      recruitmentPipelineEnabled: true
    },
    lock: { available: true, held: true, ownerStartedAt: CHECKED },
    queue: { available: true, reason: null, workerCount: 1 },
    jobs: [job],
    history: {
      status: "unchanged",
      reason: "no change",
      trigger: "scheduled_check",
      checkedAt: CHECKED,
      lastCheckedAt: CHECKED
    },
    update: null,
    review: null,
    draft: null,
    reviewReadable: true,
    draftReadable: true,
    ...overrides
  };
}

function stage(row, id) {
  return row.stages.find((item) => item.id === id);
}

describe("source-wise flow status", () => {
  test("a source with every recorded stage successful is a complete flow", () => {
    const row = evaluateSourceFlow(baseFacts({
      update: { id: 4, title: "SSC notice", createdAt: CHECKED, recruitmentId: 9 },
      review: {
        id: 3,
        updateId: 4,
        reviewStatus: "published",
        payloadJson: { logical_status: "published" },
        updatedAt: CHECKED,
        matchedUpdate: true
      },
      draft: { id: 8, status: "published", updatedAt: CHECKED, updateId: 4 }
    }));
    expect(row.stages.map((item) => item.status)).toEqual(["OK", "OK", "OK", "OK", "OK", "OK", "OK"]);
    expect(row.overall.status).toBe("COMPLETE");
    expect(row.overall.stuckAt).toBeNull();
    expect(row.lastCheckedAt).toBe(CHECKED);
    expect(row.nextCheckAt).toBe("2026-12-08T12:05:00.000Z");
  });

  test("an inactive source is stuck at monitoring eligibility", () => {
    const row = evaluateSourceFlow(baseFacts({
      site: {
        id: 7,
        name: "SSC",
        url: URL,
        selector: ".notice",
        active: false,
        priority: 2,
        lastCheckedAt: CHECKED
      }
    }));
    expect(stage(row, "registry").status).toBe("OK");
    expect(stage(row, "eligibility").status).toBe("BLOCKED");
    expect(stage(row, "eligibility").reason).toBe("source_inactive");
    expect(stage(row, "scheduler").status).toBe("SKIPPED");
    expect(stage(row, "crawler").status).toBe("SKIPPED");
    expect(stage(row, "worker").status).toBe("SKIPPED");
    expect(row.overall.status).toBe("BLOCKED");
    expect(row.overall.stuckAt).toBe("eligibility");
    expect(row.nextCheckAt).toBeNull();
  });

  test("scheduler off is the stuck point, with the flag named", () => {
    const row = evaluateSourceFlow(baseFacts({
      flags: liveFlags({ SCHEDULER_ACTIVATION_ENABLED: false }),
      gates: { canEnqueueLiveCrawlerJobs: false, canRunAutomationWorkers: false, recruitmentPipelineEnabled: true }
    }));
    expect(stage(row, "scheduler").status).toBe("BLOCKED");
    expect(stage(row, "scheduler").reason).toBe("SCHEDULER_ACTIVATION_ENABLED is false");
    expect(row.overall.stuckAt).toBe("scheduler");
    expect(row.overall.summary).toContain("SCHEDULER_ACTIVATION_ENABLED is false");
  });

  test("a checked source with no saved notice is blocked at the pipeline when that flag is off", () => {
    const row = evaluateSourceFlow(baseFacts({
      flags: liveFlags({ RECRUITMENT_PIPELINE_ENABLED: false }),
      gates: { canEnqueueLiveCrawlerJobs: true, canRunAutomationWorkers: true, recruitmentPipelineEnabled: false }
    }));
    expect(stage(row, "worker").status).toBe("OK");
    expect(stage(row, "pipeline").status).toBe("BLOCKED");
    expect(stage(row, "pipeline").reason).toContain("RECRUITMENT_PIPELINE_ENABLED is false");
    expect(row.overall.status).toBe("BLOCKED");
    expect(row.overall.stuckAt).toBe("pipeline");
  });

  test("a checked source with pipeline on and no new notice is working, not complete", () => {
    const row = evaluateSourceFlow(baseFacts());
    expect(stage(row, "pipeline").status).toBe("SKIPPED");
    expect(stage(row, "pipeline").reason).toContain("no change");
    expect(stage(row, "review").status).toBe("SKIPPED");
    expect(row.overall.status).toBe("WORKING");
    expect(row.overall.stuckAt).toBeNull();
  });

  test("an open review is waiting, and the draft status is included", () => {
    const row = evaluateSourceFlow(baseFacts({
      update: { id: 4, title: "SSC notice", createdAt: CHECKED, recruitmentId: null },
      review: {
        id: 3,
        updateId: 4,
        reviewStatus: "pending",
        payloadJson: { logical_status: "needs_matching" },
        updatedAt: CHECKED,
        matchedUpdate: true
      },
      draft: { id: 8, status: "draft", updatedAt: CHECKED, updateId: 4 }
    }));
    expect(stage(row, "pipeline").status).toBe("OK");
    expect(stage(row, "review").status).toBe("PENDING");
    expect(stage(row, "review").reason).toContain("needs_matching");
    expect(stage(row, "review").reason).toContain("Draft #8 status=draft");
    expect(row.overall.status).toBe("WAITING");
    expect(row.overall.stuckAt).toBe("review");
  });

  test("a failed worker job is the stuck point and keeps the failure text", () => {
    const row = evaluateSourceFlow(baseFacts({
      jobs: [{
        id: "job-9",
        state: "failed",
        siteId: 7,
        finishedOn: CHECKED,
        failedReason: "selector missing",
        outcome: { label: "FAILED", tone: "error", detail: "selector missing" }
      }]
    }));
    expect(stage(row, "worker").status).toBe("FAILED");
    expect(stage(row, "worker").reason).toContain("selector missing");
    expect(row.overall.status).toBe("FAILED");
    expect(row.overall.stuckAt).toBe("worker");
  });

  test("a row with no URL fails in the source registry", () => {
    const row = evaluateSourceFlow(baseFacts({
      site: { id: 7, name: "SSC", url: "", selector: ".notice", active: true }
    }));
    expect(stage(row, "registry").status).toBe("FAILED");
    expect(stage(row, "registry").reason).toBe("monitored_sites.url is empty");
    expect(row.overall.stuckAt).toBe("registry");
  });

  test("the page and API are read-only and authenticated", async () => {
    const page = await request(app).get("/admin/automation-control-center/flow-status");
    expect(page.status).toBe(302);
    expect(page.headers.location).toMatch(/^\/login/);

    const api = await request(app).get("/api/admin/automation-control-center/flow-status");
    expect(api.status).toBe(401);

    const routes = read("server/api/admin/automationControlCenter.routes.js");
    expect(routes).toMatch(/router\.get\(\s*"\/automation-control-center\/flow-status"/);
    expect(routes).not.toMatch(/router\.(post|put|patch|delete)\(\s*"\/automation-control-center\/flow-status"/);
    const html = read("private/admin-automation-flow-status.html");
    expect(html).toContain("Source-wise Flow Status");
    expect(html).toContain("Admin Review / Draft");
    expect(html).not.toMatch(/<form/i);
    const flowJs = read("public/assets/js/admin-automation-flow-status.js");
    expect(flowJs).toContain('method: "GET"');
    expect(flowJs).toContain("permission.canGrant === true");
    expect(flowJs).toContain("permission.canRevoke === true");
    expect(flowJs).not.toContain('data-permission="revoke">Remove permission</button>\' +');
    expect(read("server/app.js")).toContain('"flow-status": "admin-automation-flow-status.html"');
  });
});
