"use strict";

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");

describe("Dashboard + Monitoring duplicate UI consolidation", () => {
  const dashboard = read("private/admin-dashboard.html");
  const monitoring = read("private/admin-monitoring.html");

  test("Dashboard no longer hosts Automation / Quick access / legacy ops duplicates", () => {
    expect(dashboard).not.toContain('id="dashboardAutoStatus"');
    expect(dashboard).not.toContain("Open Automation Control Center");
    expect(dashboard).not.toContain('aria-label="Quick access"');
    expect(dashboard).not.toContain("Quick access");
    expect(dashboard).not.toContain("Needs Attention (legacy)");
    expect(dashboard).not.toContain("Quick Actions");
    expect(dashboard).not.toContain("Average Processing Time");
    expect(dashboard).not.toContain("Recent Trend");
    expect(dashboard).not.toContain('id="quickRunCheckBtn"');
    expect(dashboard).not.toContain('id="dashboardQuickAccess"');
  });

  test("Dashboard keeps Admin Home content", () => {
    expect(dashboard).toContain('id="needsAttentionTitle"');
    expect(dashboard).toContain("Source Health");
    expect(dashboard).toContain("Open Monitoring");
    expect(dashboard).toContain("Last date watch");
    expect(dashboard).toContain("Top traffic");
  });

  test("Monitoring keeps Official Source Manager and drops shortcut cards", () => {
    expect(monitoring).toContain("Official Source Manager");
    expect(monitoring).toContain('id="accSourceRows"');
    expect(monitoring).toContain('id="accAddSourceBtn"');
    expect(monitoring).toContain("Monitoring status");
    expect(monitoring).not.toContain("Recent monitoring updates");
    expect(monitoring).not.toContain("Open Detected Updates");
    expect(monitoring).not.toContain("Monitoring activity / errors");
    expect(monitoring).not.toContain("Open Activity & failed jobs");
    expect(monitoring).not.toContain("Automation controls");
    expect(monitoring).not.toContain("ON/OFF flags stay in Controls");
    expect(monitoring).not.toContain('id="monRelatedHeading"');
  });

  test("Monitoring section routes and ACC controls remain available in the system", () => {
    expect(fs.existsSync(path.join(root, "private/admin-monitoring-updates.html"))).toBe(true);
    expect(fs.existsSync(path.join(root, "private/admin-monitoring-activity.html"))).toBe(true);
    expect(read("private/admin-automation-controls.html")).toContain('id="accOperatorControls"');
    expect(read("public/assets/js/admin-nav.js")).toContain("/admin/monitoring");
  });

  test("automation flags remain dormant / Auto Publish locked", () => {
    const flags = require("../server/config/automationFlags");
    const current = flags.getAutomationFlags();
    expect(current.AUTO_PUBLISH_ENABLED).toBe(false);
    expect(current.PRODUCTION_MONITORING_ENABLED).toBe(false);
    expect(flags.isAutoPublishBlocked()).toBe(true);
    expect(flags.isAutomationDormant()).toBe(true);
  });
});
