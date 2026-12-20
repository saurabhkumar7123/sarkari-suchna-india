"use strict";

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");

const ACC_PAGES = [
  "private/admin-automation-control-center.html",
  "private/admin-automation-flow-status.html",
  "private/admin-automation-pipeline.html",
  "private/admin-automation-gemini-api.html",
  "private/admin-automation-openai-draft.html",
  "private/admin-automation-controls.html",
  "private/admin-automation-advanced-settings.html",
  "private/admin-automation-health.html",
  "private/admin-automation-queue.html",
  "private/admin-automation-logs.html",
  "private/admin-automation-insights.html",
  "private/admin-automation-bot-health.html",
  "private/admin-automation-recruitments.html",
  "private/admin-automation-reviews.html",
  "private/admin-automation-drafts.html"
];

const REQUIRED_LABELS = [
  "Overview",
  "Flow Status",
  "Pipeline",
  "Health",
  "Bot Health",
  "Gemini API",
  "OpenAI Draft",
  "Controls",
  "Advanced",
  "Queue",
  "Logs",
  "Insights",
  "Recruitments",
  "Reviews",
  "Drafts"
];

const FORBIDDEN_NAV_LABELS = [
  "Control overview",
  "Recruitment snapshot",
  "Review snapshot",
  "Draft snapshot",
  "Queue snapshot",
  "Health snapshot",
  "Automation logs",
  "Control flags"
];

describe("ACC navigation + header cleanup", () => {
  test("all ACC pages share the same 15 navigation labels", () => {
    for (const file of ACC_PAGES) {
      const html = read(file);
      expect(html).toContain("data-acc-switcher");
      const menu = html.match(/id="accSwitcherMenu"[\s\S]*?<\/nav>/);
      expect(menu).toBeTruthy();
      const labels = [...menu[0].matchAll(/acc-switcher__option[^>]*>([^<]+)</g)].map((m) => m[1].trim());
      expect(labels).toEqual(REQUIRED_LABELS);
      expect(menu[0]).toContain('aria-current="page"');
      for (const bad of FORBIDDEN_NAV_LABELS) {
        expect(menu[0]).not.toContain(`>${bad}<`);
      }
    }
  });

  test("duplicate top-level section links are not repeated outside the ACC switcher", () => {
    const outsideSwitcher = (html) => html.replace(/<nav class="acc-switcher[\s\S]*?<\/nav>/, "");
    for (const file of ACC_PAGES) {
      const outside = outsideSwitcher(read(file));
      expect(outside).not.toContain("Website flow");
      expect(outside).not.toContain('class="acc-place"');
      expect(outside).not.toContain(">Advanced Settings</a>");
      expect(outside).not.toContain(">Back to Controls</a>");
    }
    expect(read("public/assets/js/admin-automation-controls-detail.js")).not.toContain("Open websites");
  });

  test("OpenAI Draft and Gemini API keep their existing form hooks", () => {
    const openai = read("private/admin-automation-openai-draft.html");
    expect(openai).toContain('id="openaiDraftKeyForm"');
    expect(openai).toContain('id="openaiDraftConfigForm"');
    expect(openai).toContain('id="openaiDraftTest"');
    expect(openai).toContain('id="openaiDraftRefresh"');
    const gemini = read("private/admin-automation-gemini-api.html");
    expect(gemini).not.toContain('href="/admin/gemini"');
    expect(gemini).not.toContain(">Gemini Workspace<");
    expect(gemini).not.toContain(">Gemini App / Web<");
    expect(gemini).toContain('id="geminiApiKey"');
    expect(gemini).toContain('id="geminiApiTest"');
    expect(gemini).toContain('id="geminiApiRefresh"');
    expect(gemini).toContain('src="/js/admin-gemini-api.js');
    const nav = read("public/assets/js/admin-nav.js");
    expect(nav).not.toContain('navLink("/admin/automation-control-center/openai-draft"');
    expect(nav).not.toContain('navLink("/admin/automation-control-center/gemini-api"');
    expect(openai).toContain('href="/admin/automation-control-center/openai-draft"');
    expect(gemini).toContain('href="/admin/automation-control-center/gemini-api"');
    const workspace = read("private/admin-gemini.html");
    expect(workspace).toContain("Gemini App Prompt");
    expect(workspace).toContain('href="https://gemini.google.com/"');
    expect(workspace).not.toContain("data-acc-switcher");
  });

  test("common Runtime / Activation strip is removed from ACC headers", () => {
    for (const file of ACC_PAGES) {
      const html = read(file);
      expect(html).not.toContain('id="accRuntimeModeLabel"');
      expect(html).not.toContain('id="accActivationDecision"');
      expect(html).not.toContain("Runtime: Dormant");
      expect(html).not.toContain("Activation: NO-GO");
    }
  });

  test("ACC-internal Open * shortcuts are not duplicated on overview", () => {
    const overview = read("private/admin-automation-control-center.html");
    expect(overview).toContain("Open Monitoring");
    expect(overview).not.toContain("Open Queue");
    expect(overview).not.toContain("Open Insights");
    expect(overview).not.toContain("Open Controls");
    expect(overview).not.toContain("Open Health");
    expect(overview).not.toContain("Control flags — View details");
    expect(overview).not.toContain('href="/admin/automation-control-center/reviews">Reviews — View details');
  });

  test("page destinations and content markers remain", () => {
    expect(read("private/admin-automation-control-center.html")).toContain('id="accSystemStatus"');
    expect(read("private/admin-automation-recruitments.html")).toContain("Recruitment Explorer");
    expect(read("private/admin-automation-reviews.html")).toContain("Open Review Queue");
    expect(read("private/admin-automation-drafts.html")).toContain("Draft Viewer");
    expect(read("private/admin-automation-queue.html")).toContain("Workflow Queue");
    expect(read("private/admin-automation-insights.html")).toContain("AI Insights");
    expect(read("private/admin-automation-health.html")).toContain("System health");
    expect(read("private/admin-automation-logs.html")).toContain("Audit Center");
    expect(read("private/admin-automation-controls.html")).toContain('id="accOperatorControls"');
  });

  test("compact spacing styles reduce header/nav gap", () => {
    const css = read("public/assets/css/admin/automation-control-center.css");
    expect(css).toMatch(/\.acc-workspace-head\s*\{[\s\S]*?margin:\s*0\s+0\s+6px/);
    expect(css).toMatch(/\.acc-switcher\s*\{[\s\S]*?margin-bottom:\s*6px/);
  });

  test("overview omits website and step readiness; master and emergency controls stay", () => {
    const overview = read("private/admin-automation-control-center.html");
    const client = read("public/assets/js/admin-automation-control-center.js");
    expect(overview).not.toContain('id="accReadiness"');
    expect(overview).not.toContain('id="accSiteReadiness"');
    expect(overview).not.toContain('id="accStepReadiness"');
    expect(overview).not.toContain("Loading website and step readiness");
    expect(client).not.toContain("loadOperatorReadiness");
    expect(client).not.toContain("renderOperatorReadiness");
    expect(overview).toContain('id="accBtnMasterToggle"');
    expect(overview).toContain('id="accBtnEmergencyStop"');
    expect(overview).toContain('id="accAutoPublishStatusBadge">LOCKED OFF');
    expect(overview).not.toMatch(/[\u0900-\u097F]/);
    const steps = read("public/assets/js/admin-automation-pipeline.js");
    expect(steps).toContain("<strong>Problem:</strong>");
    expect(steps).toContain("<strong>Solution:</strong>");
    expect(steps).toContain('id="acc-step-');
    expect(steps).not.toContain("gemini-api");
    const sites = read("public/assets/js/admin-automation-flow-status.js");
    expect(sites).toContain("Edit and save");
    expect(sites).toContain("Advanced settings");
    expect(sites).toContain(">History<");
    expect(sites).toContain("/monitoring-permission");
  });

  test("automation flags remain unchanged / dormant", () => {
    const flags = require("../server/config/automationFlags");
    const current = flags.getAutomationFlags();
    expect(current.AUTO_PUBLISH_ENABLED).toBe(false);
    expect(current.PRODUCTION_MONITORING_ENABLED).toBe(false);
    expect(flags.isAutoPublishBlocked()).toBe(true);
    expect(flags.isAutomationDormant()).toBe(true);
  });
});
