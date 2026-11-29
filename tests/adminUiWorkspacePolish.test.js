"use strict";

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");

describe("Admin UI visual polish — Monitoring / Editorial / Detected Updates", () => {
  const monitoring = read("private/admin-monitoring.html");
  const updates = read("private/admin-monitoring-updates.html");
  const editorial = read("private/admin-editorial-review.html");
  const monitoringJs = read("public/assets/js/admin-monitoring.js");
  const polishCss = read("public/assets/css/admin/admin-workspace-polish.css");

  test("Monitoring removes Runtime/Activation/refresh-ops strip and keeps Source Manager", () => {
    expect(monitoring).not.toContain("Runtime: Dormant");
    expect(monitoring).not.toContain("Activation: NO-GO");
    expect(monitoring).not.toContain('id="accRuntimeModeLabel"');
    expect(monitoring).not.toContain('id="accActivationDecision"');
    expect(monitoring).not.toContain("Refresh ops");
    expect(monitoring).toContain("Official Source Manager");
    expect(monitoring).toContain('id="accSourceRows"');
    expect(monitoring).toContain('class="monitoring-grid mon-kpi-grid"');
    expect(monitoring).toContain('id="totalSites"');
    expect(monitoring).toContain('id="activeSites"');
    expect(monitoring).toContain('id="brokenSites"');
    expect(monitoring).toContain('id="queueWaiting"');
    expect(monitoring).toContain('id="queueActive"');
    expect(monitoring).toContain('id="queueFailed"');
    expect(monitoring).not.toContain("mon-source-kpis");
    expect(polishCss).toContain("grid-template-columns: repeat(6, minmax(0, 1fr))");
    expect(polishCss).toContain("grid-template-columns: repeat(2, minmax(0, 1fr)) !important");
    expect(monitoring).toContain("/css/admin/admin-workspace-polish.css?v=7");
  });

  test("Editorial Review links polish CSS and keeps workflow copy", () => {
    expect(editorial).toContain("admin-workspace-polish.css");
    expect(editorial).toContain("er-layout");
    expect(editorial).not.toContain("er-intro-hint");
    expect(editorial).toContain('id="erInboxList"');
    expect(editorial).toContain('id="erDecisions"');
    expect(polishCss).toMatch(/\.er-layout/);
  });

  test("Detected Updates keeps filters and action link contracts", () => {
    expect(updates).toContain("Detected Updates");
    expect(updates).toContain('data-update-filter="needs-matching"');
    expect(updates).toContain("admin-workspace-polish.css");
    expect(monitoringJs).toContain(">Site</a>");
    expect(monitoringJs).toMatch(/\? "PDF" : "Notice"/);
    expect(monitoringJs).toContain("Draft + PDF");
    expect(monitoringJs).toContain("Open Review");
    expect(monitoringJs).toContain("Update ID:");
    expect(monitoringJs).toContain("Source ID:");
    expect(monitoringJs).toContain("Not linked");
    expect(monitoringJs).not.toMatch(/Update #\$\{/);
    expect(monitoringJs).not.toContain("Open Official Site");
    expect(monitoringJs).toContain("draftId=");
    expect(monitoringJs).toContain("pdfUrl=");
    expect(monitoringJs).toContain("update_id");
    expect(monitoringJs).not.toMatch(/Recruitment #/);
  });

  test("automation flags remain dormant", () => {
    const flags = require("../server/config/automationFlags");
    const current = flags.getAutomationFlags();
    expect(current.AUTO_PUBLISH_ENABLED).toBe(false);
    expect(flags.isAutoPublishBlocked()).toBe(true);
    expect(flags.isAutomationDormant()).toBe(true);
  });
});
