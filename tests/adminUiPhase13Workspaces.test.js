"use strict";

/**
 * Phase 13 — Admin workspace visual transformation.
 * Presentation contracts only. Safety gates and workflows stay unchanged.
 */
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const MODULE_PAGES = [
  "private/admin-recruitments.html",
  "private/admin-published-pages.html",
  "private/admin-recruitment-review-queue.html",
  "private/admin-editorial-review.html",
  "private/generator.html",
  "private/admin-monitoring.html",
  "private/admin-monitoring-updates.html",
  "private/admin-monitoring-activity.html",
  "private/admin-automation-control-center.html",
  "private/admin-seo-diagnostics.html"
];

describe("Phase 13 admin workspace redesign", () => {
  test("module pages load the shared workspace stylesheet and presentation script", () => {
    MODULE_PAGES.forEach((rel) => {
      const html = read(rel);
      expect(html).toMatch(/admin-workspaces\.css\?v=\d+/);
      expect(html).toMatch(/admin-phase13-ui\.js\?v=\d+/);
      expect(html).toContain("admin-design-system.css?v=41");
    });
  });

  test("recruitments workspace has summary KPIs and keeps list/detail hooks", () => {
    const html = read("private/admin-recruitments.html");
    const js = read("public/assets/js/admin-recruitment-operations.js");
    expect(html).toContain('id="wsRecruitmentKpis"');
    expect(html).toContain("Upcoming");
    expect(html).toContain('id="recruitmentRows"');
    expect(html).toContain('id="eventTimeline"');
    expect(html).toContain("Manual Publish");
    expect(js).toContain("ws-badge--");
    expect(js).toContain("colCount");
  });

  test("published pages keep live views and contextual action menus", () => {
    const html = read("private/admin-published-pages.html");
    const js = read("public/assets/js/admin-standalone-pages.js");
    expect(html).toContain('id="wsPublishedKpis"');
    expect(html).toContain('data-sp-view="live"');
    expect(html).not.toContain('data-sp-view="trash"');
    expect(html).not.toContain("Move to Trash");
    expect(js).toContain("ws-action-menu");
    expect(js).toContain('link("Edit in Generator"');
    expect(js).toContain('button("Trash"');
    const menus = read("public/assets/js/admin-phase13-ui.js");
    expect(menus).toContain("document.body.appendChild(panel)");
    expect(menus).toContain('event.key === "Escape"');
    expect(menus).toContain("openUp");
  });

  test("review center keeps YES/NO decisions and adds summary cards", () => {
    const html = read("private/admin-recruitment-review-queue.html");
    expect(html).toContain('id="wsReviewKpis"');
    expect(html).toContain('id="rrqGeminiYes"');
    expect(html).toContain('id="rrqGeminiNo"');
    expect(html).toContain('data-rrq-status="needs_matching"');
    expect(html).toContain('id="rrqComparison"');
  });

  test("generator keeps Manual Publish, preview, drafts, and parser fields", () => {
    const html = read("private/generator.html");
    expect(html).toContain('id="savePageBtn"');
    expect(html).toContain('data-label-desktop="Manual Publish"');
    expect(html).toContain('id="previewBtn"');
    expect(html).toContain('id="saveDraftBtn"');
    expect(html).toContain('id="sectionEditorRoot"');
    expect(html).toContain('id="title"');
    expect(html).toContain("Saved Draft Management");
    expect(html).not.toContain("AUTO_PUBLISH_ENABLED = true");
  });

  test("monitoring pages keep source manager hooks and do not add scan triggers", () => {
    const html = read("private/admin-monitoring.html");
    const js = read("public/assets/js/admin-phase13-ui.js");
    expect(html).toContain("Official Source Manager");
    expect(html).toContain('id="accSourceRows"');
    expect(html).toContain('id="runCheckBtn"');
    expect(js).not.toContain("runCheckBtn");
    expect(js).not.toMatch(/\/api\/admin\/.*check/);
  });

  test("ACC navigation covers every operations page and Auto-Publish stays locked", () => {
    const js = read("public/assets/js/admin-phase13-ui.js");
    const overview = read("private/admin-automation-control-center.html");
    const controls = read("private/admin-automation-controls.html");
    [
      "/admin/automation-control-center/flow-status",
      "/admin/automation-control-center/pipeline",
      "/admin/automation-control-center/gemini-api",
      "/admin/automation-control-center/openai-draft",
      "/admin/automation-control-center/controls",
      "/admin/automation-control-center/advanced",
      "/admin/automation-control-center/health",
      "/admin/automation-control-center/queue",
      "/admin/automation-control-center/logs",
      "/admin/automation-control-center/insights",
      "/admin/automation-control-center/bot-health",
      "/admin/automation-control-center/recruitments",
      "/admin/automation-control-center/reviews",
      "/admin/automation-control-center/drafts"
    ].forEach((href) => expect(js).toContain(href));
    expect(overview).toContain('id="accAutoPublishStatusBadge">LOCKED OFF');
    expect(controls).toContain('id="accAutoPublishStatusBadge">LOCKED OFF');
    expect(js).not.toMatch(/AUTO_PUBLISH_ENABLED\s*=\s*true/);
  });

  test("SEO diagnostics keeps 12 tabs and does not start a scan from the presentation script", () => {
    const html = read("private/admin-seo-diagnostics.html");
    const js = read("public/assets/js/admin-phase13-ui.js");
    expect((html.match(/data-seo-tab="/g) || []).length).toBe(12);
    expect(html).toContain('id="seoScoreRing"');
    expect(html).toContain("Pipeline validation signals");
    expect(js).not.toContain("seoFullScan");
  });

  test("workspace CSS contains rebuilt layouts and overflow-safe table wrappers", () => {
    const css = read("public/assets/css/admin/admin-workspaces.css");
    expect(css).toContain("Phase 13");
    expect(css).toContain(".ws-kpi-grid");
    expect(css).toContain(".ws-action-menu");
    expect(css).toContain("body.generator-page:not([data-admin-hash=\"drafts\"]) .form-grid");
    expect(css).toContain("grid-template-columns: minmax(0, 1fr) minmax(0, 1fr)");
    expect(css).toContain("ws-kpi--tone-orange");
    expect(css).toContain("overflow-x: auto");
    expect(css).toContain("@media (max-width: 390px)");
  });
});
