"use strict";

/**
 * /admin/monitoring Official Source Manager — action UX separation:
 * View (read-only) · Edit (form) · Verify (result screen) · Enable/Disable (confirm + result) · Run Check (live result).
 * Safety: no force-activate / ignore-robots / skip-host controls; blocked enable surfaces the backend reason.
 */

jest.mock("../server/services/updates/updates.repository", () => ({
  fetchSites: jest.fn(),
  getSiteById: jest.fn(),
  createSite: jest.fn(),
  updateSite: jest.fn(),
  deleteSite: jest.fn(),
  restoreSite: jest.fn(),
  disableSite: jest.fn(),
  fetchRecentUpdates: jest.fn(),
  markSiteChecked: jest.fn(),
  saveSiteBaseline: jest.fn()
}));

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function loadUi() {
  const window = {};
  vm.runInNewContext(read("public/assets/js/admin-monitoring-sources-ui.js"), { window, Date, Number, String, Array, Object });
  return window.MonSourceUI;
}

const ui = loadUi();

const SOURCE = {
  id: 23,
  name: "UPPSC",
  officialHost: "uppsc.up.nic.in",
  officialDomain: "uppsc.up.nic.in",
  monitoringUrl: "https://uppsc.up.nic.in/notifications",
  purpose: "recruitment",
  purposeLabel: "Recruitment / Vacancy",
  selector: "table.notice a",
  priority: "P1",
  pollIntervalMinutes: 30,
  enabled: true,
  operationalState: "ACTIVE",
  qualityGrade: "GREEN",
  governanceHealthStatus: "HEALTHY",
  healthStatus: "healthy",
  failCount: 0,
  health: { consecutiveFailures: 0 },
  lastCheckedAt: "2026-09-29T05:00:00.000Z",
  nextEligibleCheck: null
};

function passCheck(detail) {
  return { status: "PASS", detail };
}
function failCheck(detail) {
  return { status: "FAIL", detail };
}

const GREEN_REPORT = {
  safeToActivate: true,
  qualityGrade: "GREEN",
  verifiedAt: "2026-09-29T05:10:00.000Z",
  exactUrl: SOURCE.monitoringUrl,
  httpStatus: 200,
  checks: {
    urlSyntax: passCheck("Valid http(s) URL."),
    officialHost: passCheck("Approved official host: uppsc.up.nic.in"),
    privateHost: passCheck("Not a private/internal destination."),
    duplicate: passCheck("No duplicate monitoring URL."),
    robots: passCheck("robots_allow"),
    reachable: passCheck("URL reachable."),
    httpStatus: passCheck("HTTP 200"),
    redirect: passCheck("No unapproved redirect."),
    selector: passCheck("Matched 12 node(s)."),
    relevantContent: passCheck("Relevant recruitment/notice content detected in preview.")
  },
  reasons: [],
  preview: "Advt 01/2026 Assistant Engineer"
};

const HOST_BLOCKED_REPORT = {
  safeToActivate: false,
  qualityGrade: "YELLOW",
  verifiedAt: "2026-09-29T05:12:00.000Z",
  exactUrl: "https://example.com/jobs",
  httpStatus: null,
  checks: {
    urlSyntax: passCheck("URL parsed."),
    officialHost: failCheck("Host is not an approved official source."),
    privateHost: passCheck("Not private/internal."),
    duplicate: passCheck("Not checked"),
    robots: failCheck("Not checked"),
    reachable: failCheck("Not checked"),
    httpStatus: failCheck("Not checked"),
    redirect: passCheck("Not checked"),
    selector: failCheck("Not checked"),
    relevantContent: failCheck("Not checked")
  },
  reasons: ["Host is not an approved official source."],
  preview: ""
};

const FORBIDDEN_CONTROL_RE = /force[\s-]?activat|ignore[\s-]?robots|skip[\s-]?official|bypass/i;

function controlsIn(html) {
  const out = [];
  const re = /<(button|input|select|a)\b[^>]*>([\s\S]*?)<\/\1>|<input\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) out.push(m[0]);
  return out;
}

describe("View action — read-only details", () => {
  const html = ui.renderSourceView(SOURCE, {});

  test("renders identity, configuration, verification, and check sections", () => {
    expect(html).toContain("Source identity");
    expect(html).toContain("Monitoring configuration");
    expect(html).toContain("Latest verification");
    expect(html).toContain("Latest check");
    expect(html).toContain("https://uppsc.up.nic.in/notifications");
    expect(html).toContain("table.notice a");
    expect(html).toContain("30 min");
    expect(html).toContain("Recruitment / Vacancy");
    expect(html).not.toContain("Organization");
    expect(html).not.toContain("Site ID");
    expect(html).not.toContain("Official host");
    expect(html).not.toContain("<dt>Last checked</dt>");
  });

  test("shows compact State / Grade / Health badges", () => {
    expect(html).toMatch(/mon-badge--success[^>]*>ACTIVE</);
    expect(html).toMatch(/mon-badge--success[^>]*>GREEN</);
    expect(html).toMatch(/mon-badge--success[^>]*>HEALTHY</);
  });

  test("contains no edit form or action toolbar", () => {
    expect(html).not.toMatch(/<input|<select|<textarea|<form/i);
    expect(html).not.toContain("Save Source");
    expect(html).not.toMatch(/data-action="(edit|verify|enable|disable|run-check)"/);
  });

  test("latest verification summary is compact with a details link", () => {
    const withReport = ui.renderSourceView(SOURCE, { verification: { report: GREEN_REPORT, scope: "saved" } });
    expect(withReport).toContain("Last verification");
    expect(withReport).toContain("View verification details");
    expect(withReport).not.toContain("mon-checklist");
  });

  test("escapes source values", () => {
    const out = ui.renderSourceView({ ...SOURCE, purposeLabel: '<img src=x onerror="alert(1)">' }, {});
    expect(out).not.toContain("<img src=x");
    expect(out).toContain("&lt;img");
  });
});

describe("Verify action — dedicated verification result", () => {
  test("GREEN report: SAFE TO ACTIVATE YES and all checks PASS", () => {
    const html = ui.renderVerifyResult(GREEN_REPORT);
    expect(html).toContain("Safe to activate");
    expect(html).toMatch(/mon-verify-hero__value">YES</);
    expect(html).toMatch(/>GREEN</);
    expect((html.match(/mon-check--pass/g) || []).length).toBe(10);
    expect(html).not.toContain("mon-block-reasons");
    ui.CHECK_ORDER.forEach(([, label]) => expect(html).toContain(label));
  });

  test("blocked report: NO, FAIL/NOT CHECKED rows, and separate BLOCKED panel", () => {
    const html = ui.renderVerifyResult(HOST_BLOCKED_REPORT);
    expect(html).toMatch(/mon-verify-hero__value">NO</);
    expect(html).toMatch(/data-check="officialHost"[\s\S]*?FAIL[\s\S]*?Host is not an approved official source\./);
    expect(html).toMatch(/mon-check mon-check--neutral" data-check="robots"[\s\S]*?NOT CHECKED/);
    expect(html).toMatch(/mon-check mon-check--neutral" data-check="duplicate"/);
    expect(html).toMatch(/mon-block-reasons[\s\S]*BLOCKED[\s\S]*Host is not an approved official source\./);
  });

  test("keeps safety text and never offers a bypass control", () => {
    for (const report of [GREEN_REPORT, HOST_BLOCKED_REPORT]) {
      const html = ui.renderVerifyResult(report);
      expect(html).toContain("No force-activate / ignore-robots control.");
      controlsIn(html).forEach((control) => expect(control).not.toMatch(FORBIDDEN_CONTROL_RE));
      expect(html).not.toMatch(/<form|<input|<select/i);
    }
  });

  test("classifyCheck maps statuses", () => {
    expect(ui.classifyCheck({ status: "PASS", detail: "ok" })).toBe("PASS");
    expect(ui.classifyCheck({ status: "FAIL", detail: "bad" })).toBe("FAIL");
    expect(ui.classifyCheck({ status: "BLOCKED", detail: "robots" })).toBe("BLOCKED");
    expect(ui.classifyCheck({ status: "PASS", detail: "Not checked" })).toBe("NOT_CHECKED");
    expect(ui.classifyCheck(undefined)).toBe("NOT_CHECKED");
  });

  test("verification feedback messages", () => {
    expect(ui.verifyToast(GREEN_REPORT)).toEqual({
      variant: "success",
      message: "Source verified successfully — GREEN, safe to activate."
    });
    const warn = ui.verifyToast(HOST_BLOCKED_REPORT);
    expect(warn.variant).toBe("warning");
    expect(warn.message).toContain("not safe to activate");
    expect(warn.message).toContain("Host is not an approved official source.");
  });

  test("running state is a single honest message (no fake stages)", () => {
    const html = ui.renderVerifyRunning(SOURCE.monitoringUrl);
    expect(html).toContain("Verifying source…");
    expect(html).toContain('role="status"');
  });
});

describe("Enable / Disable — confirmation and result", () => {
  test("enable confirmation shows source, URL, state, and verification status", () => {
    const html = ui.renderStateConfirm({ ...SOURCE, enabled: false, operationalState: "DISABLED" }, true, {
      report: GREEN_REPORT
    });
    expect(html).toContain("UPPSC (#23)");
    expect(html).toContain(SOURCE.monitoringUrl);
    expect(html).toMatch(/>INACTIVE</);
    expect(html).toContain("GREEN · safe to activate");
    expect(html).toContain("there is no override");
    controlsIn(html).forEach((control) => expect(control).not.toMatch(FORBIDDEN_CONTROL_RE));
  });

  test("enable confirmation without a session verification says so", () => {
    expect(ui.renderStateConfirm({ ...SOURCE, enabled: false }, true, null)).toContain("Not verified in this session.");
  });

  test("disable confirmation explains effect", () => {
    expect(ui.renderStateConfirm(SOURCE, false, null)).toContain("The scheduler stops checking this URL.");
  });

  test("blocked enable: 'Cannot enable this source.' with the backend reason", () => {
    const html = ui.renderStateError("enable", "Monitoring URL host is not an approved official source.", true);
    expect(html).toContain("Cannot enable this source.");
    expect(html).toContain("Monitoring URL host is not an approved official source.");
    expect(html).toContain("The source remains inactive.");
  });

  test("non-validation enable failure: 'Monitoring could not be enabled.'", () => {
    const html = ui.renderStateError("enable", "Network error — the server could not be reached.", false);
    expect(html).toContain("Monitoring could not be enabled.");
    expect(html).not.toContain("Cannot enable this source.");
  });

  test("disable failure copy", () => {
    expect(ui.renderStateError("disable", "boom", false)).toContain("Monitoring could not be disabled.");
  });

  test("delete confirmation is marked permanent", () => {
    expect(ui.renderDeleteConfirm(SOURCE)).toContain("Permanent action");
  });
});

describe("Run Check — running / completed / failed feedback", () => {
  const refreshed = { ...SOURCE, lastCheckedAt: "2026-09-29T05:30:00.000Z", failCount: 0 };

  test("running state shows 'Running check…' without fabricated stages", () => {
    const html = ui.renderCheckRunning(SOURCE);
    expect(html).toContain("Running check…");
    expect(html).not.toMatch(/Validating selector|Analyzing content|Fetching official page/);
  });

  test("no change", () => {
    const outcome = { data: { result: { changed: false, reason: "no_change" } }, source: refreshed, checkedAt: "x" };
    expect(ui.classifyRunCheck(outcome)).toBe("NO_CHANGE");
    const html = ui.renderCheckResult(outcome);
    expect(html).toContain("NO CHANGE DETECTED");
    expect(html).toContain("Checked at");
    expect(html).toContain("Failure count");
    expect(ui.runCheckToast(outcome)).toEqual({
      variant: "success",
      message: "Source check completed — no change detected."
    });
  });

  test("change detected never implies publishing", () => {
    const outcome = { data: { result: { changed: true, reason: "ok", shouldNotify: true } }, source: refreshed };
    const html = ui.renderCheckResult(outcome);
    expect(html).toContain("CHANGE DETECTED");
    expect(html).toContain("Nothing was published");
    expect(html.replace("Nothing was published", "")).not.toMatch(/published/i);
    expect(ui.runCheckToast(outcome).message).toContain("not published");
  });

  test("baseline recorded on first check", () => {
    const outcome = { data: { result: { establishBaseline: true, reason: "baseline_established" } }, source: refreshed };
    expect(ui.classifyRunCheck(outcome)).toBe("BASELINE");
    expect(ui.renderCheckResult(outcome)).toContain("BASELINE RECORDED");
  });

  test("selector miss is a failed check with a readable reason", () => {
    const outcome = { data: { result: { invalid: true, reason: "selector_miss" } }, source: { ...refreshed, failCount: 1 } };
    expect(ui.classifyRunCheck(outcome)).toBe("FAILED");
    const html = ui.renderCheckResult(outcome);
    expect(html).toContain("CHECK FAILED");
    expect(html).toContain("Selector not found on the page.");
    expect(ui.runCheckToast(outcome)).toEqual({
      variant: "error",
      message: "Source check failed — Selector not found on the page."
    });
  });

  test("request error shows the exact safe message", () => {
    const outcome = { error: "Disabled source is not eligible for monitoring.", source: refreshed };
    const html = ui.renderCheckResult(outcome);
    expect(html).toContain("CHECK FAILED");
    expect(html).toContain("Disabled source is not eligible for monitoring.");
  });

  test("robots policy skip is reported as blocked", () => {
    const outcome = { data: { result: { invalid: true, policySkip: true, reason: "robots_denied" } }, source: refreshed };
    expect(ui.classifyRunCheck(outcome)).toBe("BLOCKED");
    expect(ui.renderCheckResult(outcome)).toContain("Blocked by robots/policy");
  });
});

describe("Verification-finding polish", () => {
  test("blocked result: activation-blocked status and official-host policy, grade kept but neutral", () => {
    const html = ui.renderVerifyResult(HOST_BLOCKED_REPORT);
    expect(html).toContain("Activation is blocked by the official-host policy");
    expect(html).toMatch(/mon-badge--danger[^>]*>ACTIVATION BLOCKED</);
    expect(html).toMatch(/mon-badge--neutral[^>]*>Grade YELLOW</);
    expect(html).not.toMatch(/mon-badge--warning[^>]*>YELLOW</);
    expect(ui.verificationSummary({ report: HOST_BLOCKED_REPORT })).not.toMatch(/mon-badge--warning/);
    expect(ui.verifyToast(HOST_BLOCKED_REPORT).message).not.toContain("YELLOW");
  });

  test("GREEN result keeps the coloured quality badge and no blocked text", () => {
    const html = ui.renderVerifyResult(GREEN_REPORT);
    expect(html).toMatch(/mon-badge--success[^>]*>GREEN</);
    expect(html).not.toContain("Activation is blocked");
  });

  test("officialHostFailed drives the Open Official Site visibility", () => {
    expect(ui.officialHostFailed(HOST_BLOCKED_REPORT)).toBe(true);
    expect(ui.officialHostFailed(GREEN_REPORT)).toBe(false);
    const acc = read("public/assets/js/admin-automation-control-center.js");
    expect(acc).toMatch(/function syncVerifyOpenSite[\s\S]*?officialHostFailed/);
  });

  test("robots machine codes become readable text; raw code only in the tooltip", () => {
    const report = { ...GREEN_REPORT, checks: { ...GREEN_REPORT.checks, robots: passCheck("robots_not_found") } };
    const html = ui.renderVerifyResult(report);
    expect(html).toContain("No robots.txt published (HTTP 404) — monitoring is allowed by default.");
    expect(html).toContain('data-code="robots_not_found"');
    expect(html).not.toMatch(/>robots_not_found</);
    expect(ui.checkDetail("robots", passCheck("robots_allow")).text).toBe("robots.txt allows monitoring this page.");
    expect(ui.checkDetail("robots", passCheck("robots_unexpected_status")).text).toBe("robots.txt: unexpected status.");
    expect(ui.checkDetail("selector", passCheck("Matched 3 node(s).")).code).toBe("");
  });

  test("run check failure shows the reason once and explains Next check", () => {
    const outcome = { error: "Selector matched no elements.", source: { ...SOURCE, nextEligibleCheck: null } };
    const html = ui.renderCheckResult(outcome);
    expect(html.split("Selector matched no elements.").length - 1).toBe(1);
    expect(html).not.toContain("<dt>Error</dt>");
    expect(html).toContain("Next scheduler cycle (every 30 min)");
    expect(ui.nextCheckLabel({ ...SOURCE, enabled: false })).toBe("Not scheduled — monitoring disabled");
  });

  test("successful check keeps the Error row", () => {
    const outcome = { data: { result: { changed: false, reason: "no_change" } }, source: SOURCE };
    expect(ui.renderCheckResult(outcome)).toContain("<dt>Error</dt>");
  });

  test("dialog close handlers ignore a stale close event after reopen", () => {
    const acc = read("public/assets/js/admin-automation-control-center.js");
    expect(acc).toMatch(/addEventListener\("close", \(\) => \{\s*if \(!dialog\.open\) handler\(\);/);
  });
});

describe("Monitoring page wiring (static)", () => {
  const html = read("private/admin-monitoring.html");
  const acc = read("public/assets/js/admin-automation-control-center.js");

  function dialog(id) {
    const m = html.match(new RegExp(`<dialog id="${id}"[\\s\\S]*?</dialog>`));
    return m ? m[0] : "";
  }

  test("separate dialogs for view, edit, verify, state change, and run check", () => {
    ["accSourceDetailDialog", "accSourceDialog", "accSourceVerifyDialog", "accSourceStateDialog", "accSourceCheckDialog"].forEach(
      (id) => expect(dialog(id)).not.toBe("")
    );
  });

  test("view dialog has no form fields and a clear back action", () => {
    const view = dialog("accSourceDetailDialog");
    expect(view).not.toMatch(/<input|<select|<form/i);
    expect(view).toContain("Back to Monitoring");
  });

  test("edit dialog: sectioned form, Cancel / Verify URL / Save Source, separate Delete, no full report", () => {
    const edit = dialog("accSourceDialog");
    expect(edit).toContain("Source details");
    expect(edit).toContain("Monitoring configuration");
    expect(edit).toContain('id="accCancelSourceDialog"');
    expect(edit).toContain(">Verify URL<");
    expect(edit).toContain(">Save Source<");
    expect(edit).toContain("Open official site");
    expect(edit).toMatch(/id="accDeleteSourceBtn"[^>]*>Delete source</);
    expect(edit).not.toContain("accVerifyReport");
    expect(edit).toContain('id="accEditVerifySummary"');
  });

  test("verify dialog offers Back / Edit Source / Open Official Site / Verify Again — no save form", () => {
    const verify = dialog("accSourceVerifyDialog");
    ["Back", "Edit Source", "Open Official Site", "Verify Again"].forEach((label) => expect(verify).toContain(`>${label}<`));
    expect(verify).not.toMatch(/<input|<select|Save Source/);
  });

  test("no bypass controls anywhere on the page", () => {
    controlsIn(html).forEach((control) => expect(control).not.toMatch(FORBIDDEN_CONTROL_RE));
  });

  test("renderer loads before the ACC client", () => {
    expect(html.indexOf("admin-monitoring-sources-ui.js")).toBeGreaterThan(-1);
    expect(html.indexOf("admin-monitoring-sources-ui.js")).toBeLessThan(html.indexOf("admin-automation-control-center.js"));
  });

  test("verify no longer opens the edit form", () => {
    const fn = acc.match(/async function verifySourceById\([\s\S]*?\r?\n {2}\}\r?\n/);
    expect(fn).not.toBeNull();
    expect(fn[0]).not.toContain("openSourceDialog");
    expect(fn[0]).toContain("openVerifyDialog");
  });

  test("enable/disable go through the confirmation dialog with explicit success copy", () => {
    expect(acc).toContain('openSourceStateDialog(id, "enable")');
    expect(acc).toContain('openSourceStateDialog(id, "disable")');
    expect(acc).toContain("Monitoring enabled successfully.");
    expect(acc).toContain("Monitoring disabled successfully.");
  });

  test("source actions surface backend error messages and guard duplicate clicks", () => {
    expect(acc).toMatch(/body && body\.message/);
    expect(acc).toContain("isSourceBusy(id)");
    expect(acc).toContain("aria-busy");
  });

  test("list keeps View primary and all other per-source actions in a compact menu", () => {
    expect(acc).toContain('data-action="view"');
    expect(acc).toContain('data-action="edit"');
    expect(acc).toContain('data-action="verify"');
    expect(acc).toContain('data-action="run-check"');
    expect(acc).toContain('data-action="enable"');
    expect(acc).toContain('data-action="disable"');
    expect(acc).toContain('<details class="mon-source-actions">');
    expect(acc).toContain('aria-label="Additional source actions"');
    expect(acc).toContain("mon-action-group--primary");
    expect(acc).toContain("mon-action-group--state");
    expect(acc).toContain('button.closest("details.mon-source-actions")?.removeAttribute("open")');
  });
});

describe("Safety behavior preserved (backend)", () => {
  const { getSiteById, restoreSite, updateSite } = require("../server/services/updates/updates.repository");
  const service = require("../server/services/automationControlCenter.service");
  const errorHandler = require("../server/middleware/errorHandler.middleware");

  beforeEach(() => jest.clearAllMocks());

  test("enabling a non-official source is rejected fail-closed with a 400 reason", async () => {
    getSiteById.mockResolvedValue({
      id: 99,
      name: "Not official",
      url: "https://example.com/jobs",
      selector: "table a",
      active: 0,
      priority: 2
    });
    const err = await service.setSourceEnabled(99, true).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.statusCode).toBe(400);
    expect(String(err.message)).toMatch(/official/i);
    expect(restoreSite).not.toHaveBeenCalled();
    expect(updateSite).not.toHaveBeenCalled();
  });

  test("API error body carries the validation message the UI displays", () => {
    const res = {
      statusCode: 0,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      }
    };
    const err = new Error("Monitoring URL host is not an approved official source.");
    err.statusCode = 400;
    errorHandler(err, { originalUrl: "/api/admin/automation-control-center/sources/99/enable", method: "POST" }, res, () => {});
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ success: false, message: "Monitoring URL host is not an approved official source." });
  });

  test("run check refuses disabled sources", async () => {
    getSiteById.mockResolvedValue({ id: 5, url: "https://ssc.gov.in/notices", selector: "a", active: 0 });
    await expect(service.runSourceCheck(5)).rejects.toMatchObject({ code: "MONITORING_SOURCE_DISABLED" });
  });
});
