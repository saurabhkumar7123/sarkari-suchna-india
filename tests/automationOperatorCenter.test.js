"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const request = require("supertest");
const app = require("../server/app");
const { buildOperatorCards, buildPipeline, buildReadiness } = require("../server/services/automationOperatorView.service");
const { evaluateSourceFlow } = require("../server/services/sourceFlowStatus.service");
const permission = require("../server/services/updates/monitoringPermission.service");
const history = require("../server/services/updates/verificationHistory.service");

function flowFixture(overrides) {
  const source = {
    id: 7,
    name: "SSC",
    active: true,
    lastCheckedAt: "2026-12-09T10:00:00.000Z",
    nextCheckAt: "2026-12-09T10:10:00.000Z",
    stages: [
      { id: "registry", status: "OK", reason: "registered" },
      { id: "eligibility", status: "BLOCKED", reason: "not_in_live_allowlist" },
      { id: "scheduler", status: "SKIPPED", reason: "skipped" },
      { id: "crawler", status: "BLOCKED", reason: "worker" },
      { id: "worker", status: "BLOCKED", reason: "worker" },
      { id: "review", status: "SKIPPED", reason: "not reached" }
    ]
  };
  return {
    flow: {
      counts: { sources: 1, blocked: 1 },
      sources: [source],
      runtime: {
        flags: {
          WORKER_ACTIVATION_ENABLED: true,
          SCHEDULER_ACTIVATION_ENABLED: true,
          TELEGRAM_DELIVERY_ENABLED: true,
          RECRUITMENT_PIPELINE_ENABLED: false
        },
        schedulerLock: { available: true, held: true },
        queue: { available: true, workerCount: 0, reason: null },
        allowlist: { valid: true, sourceIds: [99], missingSourceIds: [99] }
      }
    },
    telegram: { valid: false, configured: false, reason: "configuration_missing" },
    openai: { effectiveProcessing: false, statusLabel: "लॉक", reason: "Paid OpenAI is locked.", nextAction: "Leave it off." },
    ...overrides
  };
}

describe("operator status labels", () => {
  test("separates website activity, permission, scheduler, worker and telegram", () => {
    const status = buildOperatorCards(flowFixture());
    const byId = Object.fromEntries(status.cards.map((item) => [item.id, item]));
    expect(byId.websiteActive.value).toContain("1 चालू");
    expect(byId.monitoringAllowed.value).toBe("0 वेबसाइट");
    expect(byId.monitoringAllowed.reason).toContain("मेल नहीं खाता");
    expect(byId.schedulerRunning.value).toBe("चल रहा है");
    expect(byId.schedulerRunning.process).toBe("Running");
    expect(byId.workerProcess.value).toBe("Worker Not Running");
    expect(byId.workerProcess.flag).toBe("ON");
    expect(byId.telegram.value).toBe("Telegram Not Configured");
    expect(byId.telegram.value).not.toMatch(/ON|Healthy/);
    expect(status.lastCheck).toBe("2026-12-09T10:00:00.000Z");
    expect(status.nextCheck).toBe("2026-12-09T10:10:00.000Z");
  });

  test("pipeline names every blocked stage and readiness does not claim a live run", () => {
    const input = flowFixture();
    const pipeline = buildPipeline(input);
    expect(pipeline.stages.map((stage) => stage.label)).toEqual([
      "Website Registry",
      "Monitoring Permission",
      "Scheduler",
      "Queue",
      "Worker",
      "Live Website Check",
      "Update Detection",
      "Recruitment Pipeline",
      "OpenAI Draft Processing",
      "Admin Review",
      "Manual Publishing",
      "Telegram Notification"
    ]);
    const worker = pipeline.stages.find((stage) => stage.id === "worker");
    const telegram = pipeline.stages.find((stage) => stage.id === "telegram");
    expect(worker.statusLabel).toBe("Worker Not Running");
    expect(worker.reason).toBeTruthy();
    expect(telegram.statusLabel).toBe("Telegram Not Configured");
    const readiness = buildReadiness(input);
    expect(readiness.liveMonitoringTriggered).toBe(false);
    expect(readiness.draftsCreated).toBe(false);
    expect(readiness.notificationsSent).toBe(false);
    expect(readiness.notReady.some((item) => item.id === "worker")).toBe(true);
  });

  test("site journey distinguishes permission from a manual draft", () => {
    const row = evaluateSourceFlow({
      now: Date.parse("2026-12-09T12:00:00.000Z"),
      site: { id: 7, name: "SSC", url: "https://ssc.gov.in/notice", selector: ".notice", active: true, lastCheckedAt: "2026-12-09T11:00:00.000Z" },
      policy: { pollIntervalMinutes: 10, approvedUrl: "https://ssc.gov.in/notice", hostApproved: true, approvedFetchUrls: ["https://ssc.gov.in/notice"], enabled: true },
      flags: { PRODUCTION_MONITORING_ENABLED: false, SCHEDULER_ACTIVATION_ENABLED: false, LIVE_CRAWLER_ENABLED: false, WORKER_ACTIVATION_ENABLED: false, RECRUITMENT_PIPELINE_ENABLED: false, AUTO_DRAFT_ENABLED: false },
      master: { executionPermitted: false, emergencyStop: false },
      dryRun: false,
      allowlist: { valid: false, reason: "allowlist_empty", sourceIds: [] },
      gates: {},
      lock: { available: true, held: false },
      queue: { available: true, workerCount: 0 },
      jobs: [],
      history: null,
      update: null,
      review: null,
      draft: { id: 4, status: "draft", creationChannel: "generator" },
      reviewReadable: true,
      draftReadable: true,
      nowMs: Date.parse("2026-12-09T12:00:00.000Z")
    });
    expect(row.journey.steps.map((step) => step.id)).toEqual([
      "registered", "active", "monitoringAllowed", "liveMonitoring", "verification", "nextCheck", "updateDetected", "draftProcessing", "draftReady", "adminReview", "published"
    ]);
    expect(row.journey.steps.find((step) => step.id === "monitoringAllowed").state).toBe("blocked");
    expect(row.permission.canGrant).toBe(false);
    expect(row.permission.canRevoke).toBe(false);
    expect(row.permission.statusLabel).toBe("Monitoring Not Allowed");
    expect(row.journey.draft.kind).toBe("manual");
    expect(row.journey.nextAction).not.toContain("Allow Automatic Monitoring");
  });
});

describe("monitoring permission", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-permission-"));
  const policy = path.join(dir, "source-policies.json");
  const previousHistory = process.env.VERIFICATION_HISTORY_PATH;

  beforeAll(() => {
    process.env.VERIFICATION_HISTORY_PATH = path.join(dir, "verification-history.json");
  });

  afterAll(() => {
    if (previousHistory === undefined) delete process.env.VERIFICATION_HISTORY_PATH;
    else process.env.VERIFICATION_HISTORY_PATH = previousHistory;
  });

  function passed(url) {
    history.recordVerification(7, {
      safeToActivate: true,
      message: "Verification passed.",
      exactUrl: url,
      hostname: "ssc.gov.in",
      httpStatus: 200,
      qualityGrade: "GREEN",
      verifiedAt: "2026-12-09T09:00:00.000Z",
      robots: { allowed: true, reason: "allowed" },
      checks: { selector: { ok: true, detail: "found" } },
      reasons: []
    });
  }

  test("does not grant without verification, activity, a public host, or an exact URL match", () => {
    const site = { id: 7, active: 1, url: "https://ssc.gov.in/notice", selector: ".notice" };
    expect(permission.evaluateGrant({ ...site, active: 0 }, null).reason).toBe("source_inactive");
    expect(permission.evaluateGrant(site, null).reason).toBe("verification_missing");
    passed("https://ssc.gov.in/other");
    expect(permission.evaluateGrant(site, history.getLatest(7)).reason).toBe("url_mismatch");
    history.recordVerification(7, {
      safeToActivate: true,
      message: "passed",
      exactUrl: "https://example.com/notice",
      robots: { allowed: true },
      reasons: []
    });
    const privateCompany = permission.evaluateGrant({ ...site, url: "https://example.com/notice" }, history.getLatest(7));
    expect(privateCompany.ok).toBe(true);
    expect(privateCompany.reason).toBeNull();
    history.recordVerification(7, {
      safeToActivate: true,
      message: "passed",
      exactUrl: "http://127.0.0.1/secret",
      robots: { allowed: true },
      reasons: []
    });
    expect(permission.evaluateGrant(
      { id: 7, active: 1, url: "http://127.0.0.1/secret", selector: ".notice" },
      history.getLatest(7)
    ).reason).toBe("private_host");
  });

  test("grants only a confirmed verified official website and removes only phantom ids", () => {
    fs.writeFileSync(policy, JSON.stringify({ liveMonitoring: { allowedSourceIds: [99] }, sources: { "7": { keep: true } } }));
    passed("https://ssc.gov.in/notice");
    const site = { id: 7, active: 1, url: "https://ssc.gov.in/notice", selector: ".notice" };
    const refused = permission.setPermission(site, { allow: true, confirm: "NO" }, policy);
    expect(refused.ok).toBe(false);
    expect(JSON.parse(fs.readFileSync(policy, "utf8")).liveMonitoring.allowedSourceIds).toEqual([99]);
    const granted = permission.setPermission(site, { allow: true, confirm: permission.GRANT }, policy);
    expect(granted.ok).toBe(true);
    const saved = JSON.parse(fs.readFileSync(policy, "utf8"));
    expect(saved.liveMonitoring.allowedSourceIds).toEqual([99, 7]);
    expect(saved.sources["7"].keep).toBe(true);
    const removed = permission.removePhantomIds([99], [7], policy);
    expect(removed.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(policy, "utf8")).liveMonitoring.allowedSourceIds).toEqual([7]);
    const kept = permission.removePhantomIds([7], [7], policy);
    expect(kept.reason).toBe("not_phantom");
    expect(JSON.parse(fs.readFileSync(policy, "utf8")).liveMonitoring.allowedSourceIds).toEqual([7]);
  });

  test("a verified public company page can be granted only by explicit confirmation", () => {
    fs.writeFileSync(policy, JSON.stringify({ liveMonitoring: { allowedSourceIds: [99] } }));
    history.recordVerification(7, {
      safeToActivate: true,
      message: "passed",
      exactUrl: "https://example.com/careers",
      robots: { allowed: true },
      reasons: []
    });
    const site = { id: 7, active: 1, url: "https://example.com/careers", selector: ".jobs" };
    const decision = permission.evaluateGrant(site, history.getLatest(7));
    expect(decision.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(policy, "utf8")).liveMonitoring.allowedSourceIds).toEqual([99]);
    const view = permission.describeSourcePermission({
      site,
      verification: history.getLatest(7),
      allowlist: { valid: true, reason: null, sourceIds: [99] },
      recordedSourceIds: [99],
      eligibilityStatus: "BLOCKED",
      eligibilityReason: "not_in_live_allowlist"
    });
    expect(view.state).toBe("not_granted");
    expect(view.statusLabel).toBe("Monitoring Not Allowed");
    expect(view.canGrant).toBe(true);
    expect(view.canRevoke).toBe(false);
    expect(view.sourceClass.label).toBe("Private / Company");
    const refused = permission.setPermission(site, { allow: true, confirm: "NO" }, policy);
    expect(refused.ok).toBe(false);
    expect(JSON.parse(fs.readFileSync(policy, "utf8")).liveMonitoring.allowedSourceIds).toEqual([99]);
  });

  test("permission already on the live allowlist does not offer another grant", () => {
    const site = { id: 7, active: 1, url: "https://ssc.gov.in/notice", selector: ".notice" };
    const view = permission.describeSourcePermission({
      site,
      verification: null,
      allowlist: { valid: true, reason: null, sourceIds: [7] },
      eligibilityStatus: "OK",
      eligibilityReason: "Active and on the LIVE allowlist",
      nextCheckAt: "2026-12-09T10:10:00.000Z"
    });
    expect(view.state).toBe("active");
    expect(view.statusLabel).toBe("Monitoring Active / Allowed");
    expect(view.canGrant).toBe(false);
    expect(view.canRevoke).toBe(true);
    expect(view.nextCheckAt).toBe("2026-12-09T10:10:00.000Z");
    expect(view.sourceClass.label).toBe("Government");
  });

  test("a recorded id is not treated as live when the allowlist is invalid", () => {
    const site = { id: 7, active: 1, url: "https://ibps.in/notice", selector: ".notice" };
    const view = permission.describeSourcePermission({
      site,
      verification: { result: "passed", exactUrl: "https://ibps.in/notice", robots: { allowed: true } },
      allowlist: { valid: false, reason: "allowlist_invalid", sourceIds: [] },
      recordedSourceIds: [7],
      eligibilityStatus: "BLOCKED",
      eligibilityReason: "allowlist_invalid"
    });
    expect(view.granted).toBe(true);
    expect(view.inLiveAllowlist).toBe(false);
    expect(view.state).toBe("granted_not_live");
    expect(view.statusLabel).toBe("Permission Granted — Not Active");
    expect(view.explanation).toContain("not in the live allowlist");
    expect(view.canGrant).toBe(false);
    expect(view.canRevoke).toBe(true);
    expect(view.sourceClass.label).toBe("Other Official Public Source");
  });

  test("failed verification does not offer activation", () => {
    const site = { id: 7, active: 1, url: "https://example.com/jobs", selector: ".jobs" };
    const view = permission.describeSourcePermission({
      site,
      verification: { result: "failed", reason: "Selector returned no useful content.", exactUrl: "https://example.com/jobs", robots: { allowed: true } },
      allowlist: { valid: true, reason: null, sourceIds: [] },
      recordedSourceIds: [],
      eligibilityStatus: "BLOCKED",
      eligibilityReason: "not_in_live_allowlist"
    });
    expect(view.state).toBe("blocked");
    expect(view.statusLabel).toBe("Blocked / Verification Failed");
    expect(view.canGrant).toBe(false);
    expect(view.canRevoke).toBe(false);
  });
});

describe("operator routes stay authenticated", () => {
  test("new pages and read APIs do not run while logged out", async () => {
    const pipeline = await request(app).get("/admin/automation-control-center/pipeline");
    const openai = await request(app).get("/admin/automation-control-center/openai-draft");
    expect(pipeline.status).toBe(302);
    expect(openai.status).toBe(302);
    const status = await request(app).get("/api/admin/automation-control-center/operator");
    const activity = await request(app).get("/api/admin/automation-control-center/sources/7/activity");
    expect(status.status).toBe(401);
    expect(activity.status).toBe(401);
  });
});
