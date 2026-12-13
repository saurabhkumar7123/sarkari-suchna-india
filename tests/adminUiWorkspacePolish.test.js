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
    expect(monitoring).toContain('id="accPageKpiActive"');
    expect(monitoring).toContain("admin-workspace-polish.css");
  });

  test("Editorial Review links polish CSS and keeps workflow copy", () => {
    expect(editorial).toContain("admin-workspace-polish.css");
    expect(editorial).toContain("er-layout");
    expect(editorial).not.toContain("er-intro-hint");
    expect(editorial).toContain('id="erInboxList"');
    expect(editorial).toContain('id="erDecisions"');
    expect(polishCss).toMatch(/\.er-layout/);
  });

  test("Detected Updates keeps All Updates, history, and Open Review", () => {
    expect(updates).toContain("Detected Updates");
    expect(updates).toContain('data-update-filter="all"');
    expect(updates).toContain("All Updates");
    expect(updates).not.toContain('data-update-filter="needs-draft"');
    expect(updates).not.toContain('data-update-filter="drafted"');
    expect(updates).not.toContain('data-update-filter="reviewed"');
    expect(updates).not.toContain('data-update-filter="needs-matching"');
    expect(updates).not.toContain('data-update-filter="ignored"');
    expect(updates).toContain("admin-workspace-polish.css");
    expect(monitoringJs).toContain(">Site</a>");
    expect(monitoringJs).toMatch(/\? "PDF" : "Notice"/);
    expect(monitoringJs).not.toContain("Draft + PDF");
    expect(monitoringJs).not.toContain(">Draft</a>");
    expect(monitoringJs).toContain("Open Review");
    expect(monitoringJs).toContain("Update ID:");
    expect(monitoringJs).toContain("Source ID:");
    expect(monitoringJs).toContain("Not linked");
    expect(monitoringJs).not.toMatch(/Update #\$\{/);
    expect(monitoringJs).not.toContain("Open Official Site");
    expect(monitoringJs).toContain('linkCell("Draft"');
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
