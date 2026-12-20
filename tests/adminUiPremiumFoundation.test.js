"use strict";

/**
 * Phase 12 — Admin premium visual foundation.
 * Icon system, shared component primitives, and cache versions. Presentation only.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

describe("Admin premium design foundation", () => {
  test("shared icon system is an inline SVG module with a 24px stroke set", () => {
    const js = read("public/assets/js/admin-icons.js");
    expect(js).toContain("window.AdminIcons");
    expect(js).toContain('viewBox="0 0 24 24"');
    expect(js).toContain("STROKE: STROKE");
    expect(js).toContain("layout-dashboard");
    expect(js).toContain("alert-triangle");
    expect(js).not.toContain("lucide");
    expect(js).not.toContain("font-awesome");
  });

  test("admin pages load the icon system before the sidebar", () => {
    const pages = [
      "private/admin-dashboard.html",
      "private/admin-recruitments.html",
      "private/admin-published-pages.html",
      "private/admin-monitoring.html",
      "private/admin-automation-control-center.html",
      "private/generator.html"
    ];
    pages.forEach((rel) => {
      const html = read(rel);
      expect(html).toContain('/js/admin-icons.js?v=1');
      expect(html.indexOf("/js/admin-icons.js")).toBeLessThan(html.indexOf("/js/admin-nav.js"));
      expect(html).toContain("admin-design-system.css?v=41");
      expect(html).toContain("admin-nav.js?v=43");
    });
  });

  test("dashboard and monitoring no longer use letter or punctuation KPI icons", () => {
    const dash = read("private/admin-dashboard.html");
    expect(dash).toContain('data-admin-icon="newspaper"');
    expect(dash).toContain('data-admin-icon="briefcase"');
    expect(dash).toContain('data-admin-icon="alert-triangle"');
    expect(dash).not.toContain('overview-card__icon">P<');
    expect(dash).not.toContain('overview-card__icon">R<');
    expect(dash).not.toContain('watch-icon">T<');
    expect(dash).not.toContain('aria-hidden="true">☰<');

    const monitoring = read("private/admin-monitoring.html");
    expect(monitoring).toContain('data-admin-icon="globe"');
    expect(monitoring).toContain('data-admin-icon="check-circle"');
    expect(monitoring).not.toContain('card-icon">•<');
    expect(monitoring).not.toContain('card-icon">✓<');
    expect(monitoring).not.toContain('card-icon">×<');
  });

  test("sidebar navigation renders the shared SVG icons", () => {
    const sandbox = { window: {}, document: {}, CustomEvent: function () {} };
    vm.createContext(sandbox);
    vm.runInContext(read("public/assets/js/admin-icons.js"), sandbox);
    vm.runInContext(read("public/assets/js/admin-nav.js"), sandbox);
    const html = sandbox.window.AdminNav.getNavBodyHtml();
    expect(html).toContain("<svg");
    expect(html).toContain('viewBox="0 0 24 24"');
    expect(html).toContain("Dashboard");
    expect(sandbox.window.AdminIcons.svg("search")).toContain("<svg");
  });

  test("design system defines shared icon, header, empty and loading primitives", () => {
    const css = read("public/assets/css/admin/admin-design-system.css");
    expect(css).toContain("--admin-icon-stroke: 1.75");
    expect(css).toContain("Phase 12: premium visual foundation");
    expect(css).toContain(".admin-ds-loading::before");
    expect(css).toContain("@keyframes admin-spin");
    expect(css).toContain("--admin-page-pad-x");
    expect(css).toMatch(/body\.admin-saas-v2 \.admin-title[\s\S]*font-weight:\s*750/);
  });

  test("confirm dialogs use SVG icons instead of emoji", () => {
    const ui = read("public/assets/js/admin-ui.js");
    expect(ui).toContain('icon: "trash"');
    expect(ui).toContain("dialogIcon");
    expect(ui).not.toContain("🗑️");
    expect(ui).not.toContain("ℹ️");
  });

  test("Auto-Publish remains locked off on the control center", () => {
    const acc = read("private/admin-automation-control-center.html");
    expect(acc).toContain('id="accAutoPublishStatusBadge">LOCKED OFF');
    expect(acc).toContain("LOCKED");
  });
});
