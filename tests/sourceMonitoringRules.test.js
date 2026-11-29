"use strict";

/**
 * Source Monitoring Rules: change evaluator (listing vs file content), capability reporting, rule
 * validation, deduplicated check history, and the document-source branch of checkSite with a mocked
 * fetch layer (no network). Plus static checks that the new admin features reuse existing routing,
 * add no migration, and leave automation / Auto-Publish / Telegram / AI locked.
 */

const fs = require("fs");
const path = require("path");
const rules = require("../server/services/updates/sourceMonitoringRules");
const history = require("../server/services/updates/sourceCheckHistory");

const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

describe("change evaluator", () => {
  test("a title-only change is a listing change, never a content comparison", () => {
    const r = rules.evaluateSourceChange({ method: "listing_title_link", previous: { title: "CGL 2026 Notice", link: "https://ssc.gov.in/a.pdf" }, current: { title: "CGL 2026 Notice (revised)", link: "https://ssc.gov.in/a.pdf" } });
    expect(r).toMatchObject({ status: "changed", changeKind: "listing_title_changed", contentCompared: false });
    expect(r.reason).toMatch(/content was not compared/);
    expect(r.checks.find((c) => c.check === "content").status).toBe("unavailable");
  });

  test("same listing item → no change; first check → baseline", () => {
    const item = { title: "CGL 2026", link: "https://ssc.gov.in/a.pdf" };
    expect(rules.evaluateSourceChange({ method: "listing_title_link", previous: item, current: item }).status).toBe("no_change");
    expect(rules.evaluateSourceChange({ method: "listing_title_link", previous: null, current: item }).status).toBe("baseline");
  });

  test("file fingerprint: metadata-only changes are not changes; a new hash is", () => {
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    const same = rules.evaluateSourceChange({ method: "file_hash", previous: { contentHash: a, metadata: { etag: "1" } }, current: { contentHash: a, metadata: { etag: "2" } } });
    expect(same).toMatchObject({ status: "no_change", changeKind: "metadata_changed_only", contentCompared: true });
    const changed = rules.evaluateSourceChange({ method: "file_hash", previous: { contentHash: a }, current: { contentHash: b } });
    expect(changed).toMatchObject({ status: "changed", changeKind: "file_content_changed", contentCompared: true });
    expect(changed.dedupeKey).toBe(`file_hash:${b.slice(0, 32)}`);
  });

  test("capabilities say what is and is not compared", () => {
    const listing = rules.capabilities(rules.resolveMonitoringRule(null));
    expect(listing.find((c) => c.check === "page_content_hash").status).toBe("unavailable");
    expect(listing.find((c) => c.check === "pdf_text").status).toBe("unavailable");
    const pdf = rules.capabilities(rules.resolveMonitoringRule({ sourceType: "pdf_document", detectionMethod: "file_hash" }));
    expect(pdf.find((c) => c.check === "file_hash")).toMatchObject({ status: "used" });
    expect(pdf.find((c) => c.check === "file_hash").note).toMatch(/before any text extraction or OCR/);
  });

  test("rule validation: method must fit the source type; limits can only be lowered", () => {
    expect(rules.validateMonitoringRule({ sourceType: "pdf_document", detectionMethod: "listing_title_link" }).ok).toBe(false);
    expect(rules.validateMonitoringRule({ sourceType: "html_listing", detectionMethod: "listing_title_link", maxResponseKb: 999999 }).ok).toBe(false);
    expect(rules.validateMonitoringRule({ sourceType: "html_listing", detectionMethod: "listing_title_link", timeoutSeconds: 120 }).ok).toBe(false);
    const limits = rules.effectiveLimits({ maxResponseKb: 512, timeoutSeconds: 10 }, 2 * 1024 * 1024);
    expect(limits).toEqual({ maxBytes: 512 * 1024, timeoutMs: 10000 });
    expect(rules.effectiveLimits({ maxResponseKb: 20000, timeoutSeconds: null }, 2 * 1024 * 1024).maxBytes).toBe(2 * 1024 * 1024);
  });
});

describe("check history", () => {
  afterEach(() => {
    try {
      fs.unlinkSync(history.storePath());
    } catch {
      /* none */
    }
  });

  test("the same change seen again is one event with a detection count", () => {
    expect(history.storePath()).not.toMatch(/server[\\/]data/);
    const change = { status: "changed", changeKind: "file_content_changed", reason: "new hash", method: "file_hash", dedupeKey: "file_hash:abc", current: { contentHash: "c".repeat(64) } };
    const first = history.recordCheck(4, change, new Date("2026-10-24T06:00:00Z"));
    const second = history.recordCheck(4, change, new Date("2026-10-24T07:00:00Z"));
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    const list = history.listHistory(4);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ detections: 2, firstDetectedAt: "2026-10-24T06:00:00.000Z", lastDetectedAt: "2026-10-24T07:00:00.000Z" });
  });

  test("repeated no-change checks fold into one row; errors are kept", () => {
    history.recordCheck(5, { status: "no_change", reason: "same", method: "listing_title_link", current: { title: "A", link: "x" } });
    history.recordCheck(5, { status: "no_change", reason: "same", method: "listing_title_link", current: { title: "A", link: "x" } });
    history.recordCheck(5, { status: "error", reason: "timeout", method: "listing_title_link", error: "timeout" });
    const list = history.listHistory(5);
    expect(list.map((e) => e.status)).toEqual(["error", "no_change"]);
    expect(list[1].repeats).toBe(2);
    expect(history.lastObservation(5)).toEqual({ title: "A", link: "x" });
  });
});

describe("checkSite — PDF source by file fingerprint (mocked fetch, no network)", () => {
  let checkSite;
  let fetchMock;
  const site = () => ({ id: 41, name: "SSC notices", url: "https://ssc.gov.in/notices/cgl-2026.pdf", selector: "a", lastContent: "", active: 1 });

  beforeEach(() => {
    jest.resetModules();
    fetchMock = jest.fn();
    jest.doMock("../server/services/updates/robotsAccessPolicy", () => ({ evaluateRobotsAccessPolicy: jest.fn(async () => ({ allowed: true, crawlDelayMs: 0 })), MONITORING_BOT_UA: "test-bot" }));
    jest.doMock("../server/services/updates/hostPoliteness", () => ({ withHostPoliteness: (url, fn) => fn(), noteHostRateLimited: jest.fn(), noteHostCrawlDelay: jest.fn() }));
    jest.doMock("../server/services/updates/monitoringSecurityAudit", () => ({ recordBlockedSecurityEvent: jest.fn(async () => null), SECURITY_EVENT_TYPES: {} }));
    jest.doMock("../server/services/updates/monitoringHttpSafety", () => {
      class MonitoringHttpSafetyError extends Error {}
      return { monitoringSafeGet: fetchMock, MonitoringHttpSafetyError, MONITORING_BOT_UA: "test-bot", getMaxHtmlBytes: () => 2 * 1024 * 1024 };
    });
    const gov = require("../server/services/updates/sourceGovernancePolicy");
    gov.writeMonitoringRule(41, { sourceType: "pdf_document", detectionMethod: "file_hash", maxResponseKb: 512, timeoutSeconds: 10 }, { actor: "admin" });
    ({ checkSite } = require("../server/services/updates/siteChecker"));
  });
  afterEach(() => {
    for (const m of ["robotsAccessPolicy", "hostPoliteness", "monitoringSecurityAudit", "monitoringHttpSafety"]) jest.dontMock(`../server/services/updates/${m}`);
    for (const f of [require("../server/services/updates/sourceCheckHistory").storePath(), process.env.AUTOMATION_SOURCE_POLICIES_PATH]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* none */
      }
    }
  });

  const pdf = (body, etag) => ({ status: 200, data: Buffer.from(`%PDF-1.4\n${body}`), headers: { etag, "content-type": "application/pdf" }, finalUrl: "https://ssc.gov.in/notices/cgl-2026.pdf" });

  test("baseline → metadata-only → content change; retries are one history event; limits applied", async () => {
    fetchMock.mockResolvedValue(pdf("version one", '"e1"'));
    const first = await checkSite(site(), { allowWhenAutomationDormant: true });
    expect(first).toMatchObject({ changed: false, establishBaseline: true, reason: "baseline_established" });
    expect(first.baselineFingerprint).toMatch(/^doc:v1:[a-f0-9]{64}$/);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ responseType: "arraybuffer", maxBytes: 512 * 1024, timeout: 10000 });

    const baseline = first.baselineFingerprint;
    fetchMock.mockResolvedValue(pdf("version one", '"e2"'));
    const same = await checkSite({ ...site(), lastContent: baseline }, { allowWhenAutomationDormant: true });
    expect(same).toMatchObject({ changed: false, reason: "no_change" });
    expect(same.monitoring.explain.changeKind).toBe("metadata_changed_only");

    fetchMock.mockResolvedValue(pdf("version two", '"e3"'));
    const changed = await checkSite({ ...site(), lastContent: baseline }, { allowWhenAutomationDormant: true });
    expect(changed).toMatchObject({ changed: true, shouldNotify: true });
    expect(changed.items[0].documentHash).toMatch(/^[a-f0-9]{64}$/);
    await checkSite({ ...site(), lastContent: baseline }, { allowWhenAutomationDormant: true });

    const hist = require("../server/services/updates/sourceCheckHistory").listHistory(41);
    const events = hist.filter((e) => e.status === "changed");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ changeKind: "file_content_changed", contentCompared: true, detections: 2 });
    expect(events[0].previous).toBeTruthy();
    expect(hist.some((e) => e.status === "baseline")).toBe(true);
  });

  test("a non-PDF response is refused, not fingerprinted", async () => {
    fetchMock.mockResolvedValue({ status: 200, data: Buffer.from("<html>login</html>"), headers: {}, finalUrl: "https://ssc.gov.in/notices/cgl-2026.pdf" });
    const r = await checkSite(site(), { allowWhenAutomationDormant: true });
    expect(r).toMatchObject({ invalid: true, reason: "not_a_pdf" });
    expect(require("../server/services/updates/sourceCheckHistory").listHistory(41)[0]).toMatchObject({ status: "error", error: "not_a_pdf" });
  });
});

describe("hash before extraction", () => {
  test("the PDF bridge fingerprints the file before extraction and can skip a known document", () => {
    const src = read("server/lib/recruitment/productionRuntime/downloadOfficialPdfForGeneratorExtraction.js");
    const hashAt = src.indexOf('const documentHash = require("crypto")');
    const extractAt = src.indexOf("await extractGeneratorPdfText(buffer)");
    expect(hashAt).toBeGreaterThan(0);
    expect(hashAt).toBeLessThan(extractAt);
    expect(src).toMatch(/BRIDGE_CODES\.KNOWN_DOCUMENT/);
  });
});

describe("reuse, no duplicates, no migration, safety locks", () => {
  test("source details use separate, scroll-safe tabs for information, rule, and capabilities", () => {
    const page = read("private/admin-monitoring.html");
    const ruleScript = read("public/assets/js/admin-source-monitoring-rule.js");
    const ruleStyles = read("public/assets/css/admin/source-monitoring-rule.css");
    const workspaceStyles = read("public/assets/css/admin/admin-workspace-polish.css");

    expect(page).toContain('role="tablist" aria-label="Site details sections"');
    expect(page).toContain('id="accSourceInfoPanel"');
    expect(page).toContain('id="accSourceRulePanel"');
    expect(page).toContain('id="accSourceComparePanel"');
    expect(ruleScript).toContain("data-source-detail-tab");
    expect(ruleScript).toContain("smr-capability");
    expect(ruleStyles).toContain(".smr-capability__note");
    expect(workspaceStyles).toMatch(/\.mon-dialog--view \.mon-dialog__body\s*\{[^}]*overflow:\s*visible/s);
    expect(workspaceStyles).toMatch(/\.mon-dialog--view\s*\{[^}]*overflow-y:\s*auto/s);
  });

  test("new admin APIs are mounted once inside the protected admin router", () => {
    const routes = read("server/api/admin/protected.routes.js");
    expect(routes.match(/automationRules\.routes/g)).toHaveLength(1);
    expect(routes.match(/sourceMonitoringRules\.routes/g)).toHaveLength(1);
    expect(routes.indexOf("router.use(verifyToken)")).toBeLessThan(routes.indexOf("automationRules.routes"));
    const app = read("server/app.js");
    expect(app.match(/"\/admin\/automation-rules"/g)).toHaveLength(1);
    expect(app).toMatch(/"\/admin\/automation-rules"[^\n]*verifyToken/);
    expect(read("public/assets/js/admin-nav.js").match(/navLink\("\/admin\/automation-rules"/g)).toHaveLength(1);
  });

  test("the Review Center, Source Manager and Template Builder are extended, not duplicated", () => {
    const rrq = read("private/admin-recruitment-review-queue.html");
    expect(rrq).toContain('id="rrqDecisionPanel"');
    expect(rrq.indexOf("/js/admin-review-decision.js")).toBeLessThan(rrq.indexOf("/js/admin-recruitment-review-queue.js"));
    expect(read("private/admin-monitoring.html")).toContain('id="accSourceRuleSection"');
    const privatePages = fs.readdirSync(path.join(__dirname, "..", "private"));
    expect(privatePages.filter((p) => /review|source|template-builder/i.test(p)).sort()).toEqual(
      ["admin-automation-reviews.html", "admin-automation-sources.html", "admin-editorial-review.html", "admin-recruitment-review-queue.html", "admin-template-builder.html"].sort()
    );
  });

  test("no migration was added for the rule stores or check history", () => {
    const dir = path.join(__dirname, "..", "db", "migrations");
    for (const f of fs.readdirSync(dir)) {
      expect(fs.readFileSync(path.join(dir, f), "utf8")).not.toMatch(/automation_rules|source_check_history|monitoring_rule/i);
    }
  });

  test("automation stays dormant, Auto-Publish locked, Telegram off, AI locked", () => {
    const { automationSafetyStatus } = require("../server/lib/recruitment/automationRules/safetyStatus");
    expect(automationSafetyStatus()).toMatchObject({ automationDormant: true, autoPublishLocked: true, telegramEnabled: false, aiAvailable: false, rulesNeverPublish: true });
    const flags = require("../server/config/automationFlags");
    expect(flags.isAutoPublishBlocked()).toBe(true);
    expect(flags.canDeliverTelegram()).toBe(false);
  });

  test("rule modules make no network or AI calls", () => {
    for (const f of [
      "server/lib/recruitment/automationRules/identityRules.js",
      "server/lib/recruitment/automationRules/stageRules.js",
      "server/lib/recruitment/automationRules/ruleStore.js",
      "server/services/updates/sourceMonitoringRules.js",
      "server/services/reviewDecision.service.js",
      "server/lib/recruitment/templateBuilder/criticalChecks.js"
    ]) {
      const src = read(f);
      expect(src).not.toMatch(/require\("axios"\)|openai|ollama|fetch\(/i);
    }
  });
});
