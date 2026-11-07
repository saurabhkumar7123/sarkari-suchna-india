/**
 * Phase PI-1 — Smart Generator Experience: backward-compatibility contract.
 *
 * PI-1 is a UI-only upgrade. These tests guard the promises made in the phase
 * brief: no Generator logic changes, no production workflow changes, no
 * publishing changes, no AUTO_PUBLISH changes, no monitoring changes.
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), "utf8");

const GENERATOR_HTML = read("private/generator.html");
const GENERATOR_JS = read("public/assets/js/generator.js");
const WORKSPACE_JS = read("public/assets/js/generator-workspace.js");
const WORKSPACE_CORE_JS = read("public/assets/js/generator-workspace-core.js");

describe("PI-1 publishing and automation flags are untouched", () => {
  test("AUTO_PUBLISH stays disabled by default", () => {
    const flags = require("../server/config/automationFlags");
    expect(flags.FLAG_DEFAULTS.AUTO_PUBLISH_ENABLED).toBe(false);
    expect(flags.getAutomationFlags().AUTO_PUBLISH_ENABLED).toBe(false);
    expect(flags.isAutoPublishBlocked()).toBe(true);
  });

  test("publishing policy still hard-disables auto publish", () => {
    const { PUBLISHING_POLICY } = require("../server/lib/productionWorkflow/publishingPolicy");
    expect(PUBLISHING_POLICY.AUTO_PUBLISH_ENABLED).toBe(false);
  });

  test("PI-1 files never reference publish endpoints or automation flags", () => {
    for (const source of [WORKSPACE_JS, WORKSPACE_CORE_JS]) {
      expect(source).not.toContain("/api/admin/pages");
      expect(source).not.toContain("AUTO_PUBLISH");
      expect(source).not.toContain("mark-published");
    }
  });
});

describe("PI-1 workspace is strictly read-only", () => {
  test("the workspace never issues network requests of its own", () => {
    for (const source of [WORKSPACE_JS, WORKSPACE_CORE_JS]) {
      expect(source).not.toMatch(/\bfetch\s*\(/);
      expect(source).not.toMatch(/XMLHttpRequest/);
      expect(source).not.toMatch(/navigator\.sendBeacon/);
    }
  });

  test("the workspace never writes editor or form content", () => {
    // Assigning .value / .textContent on #data is the one thing PI-1 must not do.
    expect(WORKSPACE_JS).not.toMatch(/\bta\.value\s*=/);
    expect(WORKSPACE_JS).not.toMatch(/getElementById\(["']data["']\)\.value\s*=/);
    expect(WORKSPACE_JS).not.toMatch(/setDataFromServer/);
    expect(WORKSPACE_CORE_JS).not.toMatch(/document\./);
  });

  test("keyboard shortcuts delegate to existing buttons instead of reimplementing actions", () => {
    // Every shortcut target must be an existing control already present in the page.
    const targets = ["savePageBtn", "saveDraftBtn", "previewBtn"];
    for (const id of targets) {
      expect(WORKSPACE_JS).toContain(id);
      expect(GENERATOR_HTML).toContain(`id="${id}"`);
    }
    expect(WORKSPACE_JS).toContain("clickIfPresent");
  });

  test("the retired AI Conversion shortcut and PDF pane are gone from the workspace", () => {
    expect(WORKSPACE_JS).not.toContain("aiConvertBtn");
    expect(WORKSPACE_JS).not.toContain("Convert with AI");
    expect(WORKSPACE_JS).not.toMatch(/createObjectURL|pdfFile|renderPdfPane/);
  });

  test("suggestions are advisory: no auto-apply path exists in the core", () => {
    expect(WORKSPACE_CORE_JS).not.toMatch(/function\s+apply(Suggestion|Fix|Patch)/);
    expect(WORKSPACE_JS).not.toMatch(/data-gw-action=["']apply/);
  });
});

describe("PI-1 leaves the existing Generator markup intact", () => {
  const REQUIRED_CONTROLS = [
    "data",
    "title",
    "pageUrl",
    "pageId",
    "oldSlug",
    "status",
    "customStatus",
    "lastDate",
    "eventTime",
    "category",
    "badgesJson",
    "smallBoxSlot",
    "breaking",
    "breakingOrder",
    "post_name",
    "total_posts",
    "advertisement_no",
    "savePageBtn",
    "saveDraftBtn",
    "previewBtn",
    "deleteBtn",
    "previewFrame",
    "sectionEditorRoot",
    "generatorDraftId"
  ];

  test.each(REQUIRED_CONTROLS)("control #%s still exists", (id) => {
    expect(GENERATOR_HTML).toContain(`id="${id}"`);
  });

  const RETIRED_CONTROLS = [
    "pdfExtractSection",
    "pdfExtractToggle",
    "pdfExtractPopover",
    "pdfExtractForm",
    "pdfFile",
    "pdfDropZone",
    "pdfUploadBtn",
    "pdfUploadStatus",
    "aiConvertBtn"
  ];

  test.each(RETIRED_CONTROLS)("retired PDF Extract / AI Conversion control #%s is absent", (id) => {
    expect(GENERATOR_HTML).not.toContain(`id="${id}"`);
  });

  test("the original script pipeline still loads in order", () => {
    const order = [
      "/js/jobSectionStructure.js",
      "/js/sectionEditorModel.js",
      "/js/sectionEditor.js",
      "/js/generator.js"
    ];
    let cursor = -1;
    for (const src of order) {
      const at = GENERATOR_HTML.indexOf(src);
      expect(at).toBeGreaterThan(cursor);
      cursor = at;
    }
  });

  test("workspace assets load after the generator itself", () => {
    expect(GENERATOR_HTML.indexOf("/js/generator-workspace-core.js")).toBeGreaterThan(
      GENERATOR_HTML.indexOf("/js/generator.js")
    );
    expect(GENERATOR_HTML.indexOf("/js/generator-workspace.js")).toBeGreaterThan(
      GENERATOR_HTML.indexOf("/js/generator-workspace-core.js")
    );
  });
});

describe("PI-1 generator.js changes are additive only", () => {
  test("the publish, preview and draft entry points still exist", () => {
    for (const fn of ["async function generatePage()", "function updatePreview()", "async function saveGeneratorDraftToServer()"]) {
      expect(GENERATOR_JS).toContain(fn);
    }
  });

  test("the retired PDF extraction and AI Conversion entry points are gone", () => {
    for (const fn of ["function aiConvert", "function extractPDF", "function setupPdfUploadUi", "function syncAiConvertButton", "window.aiConvert"]) {
      expect([fn, GENERATOR_JS.includes(fn)]).toEqual([fn, false]);
    }
  });

  test("lifecycle events are emitted through a single guarded helper", () => {
    expect(GENERATOR_JS).toContain("function emitGeneratorEvent(name, detail)");
    // The helper must swallow its own errors so a listener can never break publishing.
    const helper = GENERATOR_JS.slice(
      GENERATOR_JS.indexOf("function emitGeneratorEvent"),
      GENERATOR_JS.indexOf("function getActionBtnLabel")
    );
    expect(helper).toContain("try {");
    expect(helper).toContain("catch");
  });

  test("the content-change lifecycle event is dispatched and consumed", () => {
    expect(GENERATOR_JS).toContain("generator:content-change");
    expect(WORKSPACE_JS).toContain("generator:content-change");
  });

  test("the retired extraction / AI lifecycle events are neither dispatched nor consumed", () => {
    for (const name of [
      "generator:pdf-selected",
      "generator:extract-start",
      "generator:extract-success",
      "generator:extract-error",
      "generator:ai-start",
      "generator:ai-success",
      "generator:ai-error"
    ]) {
      expect([name, GENERATOR_JS.includes(name)]).toEqual([name, false]);
      expect([name, WORKSPACE_JS.includes(name)]).toEqual([name, false]);
    }
  });

  test("the Generator no longer calls the retired AI parse or PDF extract endpoints", () => {
    for (const source of [GENERATOR_JS, WORKSPACE_JS]) {
      expect(source).not.toContain("/api/ai-parse");
      expect(source).not.toContain("/api/admin/pdf/extract");
      expect(source).not.toContain("aiReceipt");
    }
    expect(GENERATOR_JS).not.toContain('formData.append("pdf"');
  });
});

describe("PI-1 does not change the published HTML pipeline", () => {
  test("generated job HTML contains no workspace markup", async () => {
    const { buildJobHtml } = require("../generator/pipeline/generatePage");
    const html = await buildJobHtml({
      title: "SSC CGL Online Form 2026",
      text: [
        "[Section: ShortInfo]",
        "SSC Combined Graduate Level notification.",
        "",
        "[Section: ImportantDates]",
        "Online Apply Last Date: 22 June 2026",
        "",
        "[Section: ImportantLinks]",
        "Apply Online=https://example.com/apply"
      ].join("\n"),
      slug: "pi1-compat-check",
      category: "ssc cgl",
      normalizedStatus: "latest job",
      postName: "SSC CGL",
      totalPosts: "12256"
    });

    expect(html).toContain("Apply Online");
    for (const marker of ["gw-", "generatorWorkspace", "generator-workspace", "Smart workspace"]) {
      expect(html).not.toContain(marker);
    }
  });
});

describe("PI-1 workspace markup was removed from Generator UI", () => {
  const cheerio = require("cheerio");
  const $ = cheerio.load(GENERATOR_HTML);

  test("Smart workspace shell is no longer present", () => {
    expect($("#generatorWorkspace")).toHaveLength(0);
    expect($("#gwTimeline")).toHaveLength(0);
    expect($("#gwShortcuts")).toHaveLength(0);
    expect(GENERATOR_HTML).not.toContain("Smart workspace");
    expect(GENERATOR_HTML).not.toContain("Show workspace");
  });

  test("the toolbar has no PDF Extract tool, file input or AI Conversion button", () => {
    expect($("#editorPanel")).toHaveLength(1);
    expect($("#generatorToolbar .gen-tool")).toHaveLength(1);
    expect($("#generatorToolbar #pageSearchPanel")).toHaveLength(1);
    expect($('input[type="file"]')).toHaveLength(0);
    expect($("form")).toHaveLength(0);
    expect(GENERATOR_HTML).not.toMatch(/PDF Extract|Extract text|Convert with AI|AI Conversion/);
    expect($(".action-bar button").map((_i, el) => $(el).attr("id")).get()).toEqual(["previewBtn", "saveDraftBtn", "deleteBtn", "savePageBtn"]);
  });

  test("Live Preview starts collapsed in markup", () => {
    const preview = $("#gen-step-preview");
    expect(preview).toHaveLength(1);
    expect(preview.hasClass("is-preview-collapsed")).toBe(true);
    expect(preview.attr("aria-hidden")).toBe("true");
  });

  test("redundant ops-flow pipeline and Content Analysis UI are removed", () => {
    expect($(".admin-ops-flow")).toHaveLength(0);
    expect($("#contentAnalysisPanel")).toHaveLength(0);
    expect(GENERATOR_HTML).not.toContain("Source / Input");
    expect(GENERATOR_HTML).not.toContain("Extracted Data");
  });

  test("old hero step nav is removed; Search is a collapsed toolbar popover", () => {
    expect($("#generatorHero")).toHaveLength(0);
    expect($(".generator-step")).toHaveLength(0);
    expect($("#pageSearchPanel").parent().attr("id")).toBe("generatorToolbar");
    expect($("#pageSearchToggle").attr("aria-controls")).toBe("pageSearchBody");
    expect($("#pageSearchBody").attr("hidden")).toBeDefined();
    expect($("#pageSearchClose")).toHaveLength(1);
    expect($("#titleError")).toHaveLength(1);
    expect($("#pageUrlError")).toHaveLength(1);
  });

  test("workspace scripts remain loaded but are additive no-ops without markup", () => {
    expect(GENERATOR_HTML).toContain("/js/generator-workspace-core.js");
    expect(GENERATOR_HTML).toContain("/js/generator-workspace.js");
  });
});

describe("PI-1 CSP change is narrowly scoped", () => {
  const APP_JS = read("server/app.js");

  test("frame-src allows only same-origin frames (no blob: since the Generator PDF preview is retired)", () => {
    expect(APP_JS).toContain('frameSrc: ["\'self\'"]');
    expect(APP_JS).not.toContain('frameSrc: ["\'self\'", "blob:"]');
  });

  test("clickjacking and object protections are unchanged", () => {
    expect(APP_JS).toContain('frameAncestors: ["\'none\'"]');
    expect(APP_JS).toContain('objectSrc: ["\'none\'"]');
    expect(APP_JS).toContain('defaultSrc: ["\'self\'"]');
  });
});
