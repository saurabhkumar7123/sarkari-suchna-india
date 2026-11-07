"use strict";

/**
 * Retired Admin pages (Recruitment Testing, Runtime Preview, Alerts, CSV Upload)
 * and the Dashboard-only "Updated HH:MM:SS" toolbar label.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const request = require("supertest");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const RETIRED_PATHS = [
  "/admin/recruitment-testing",
  "/admin/recruitment-runtime-preview",
  "/admin/alerts",
  "/admin/csv-upload"
];

const RETIRED_API = /\/api\/admin\/(recruitment-testing|recruitment-runtime-preview|content-imports|upload-csv)/;

function listFiles(dir, exts) {
  return fs
    .readdirSync(path.join(ROOT, dir))
    .filter((name) => exts.some((ext) => name.endsWith(ext)))
    .map((name) => `${dir}/${name}`);
}

describe("retired Admin pages", () => {
  let app;
  beforeAll(() => {
    app = require("../server/app");
  });

  test.each(RETIRED_PATHS)("%s falls through to the standard 404", async (route) => {
    for (const variant of [route, `${route}/`, `${route}.html`]) {
      const res = await request(app).get(variant);
      expect(res.status).toBe(404);
    }
  });

  test("legacy /notification alias is gone", async () => {
    const res = await request(app).get("/notification");
    expect(res.status).toBe(404);
  });

  test("Media Library remains routed", () => {
    expect(read("server/app.js")).toMatch(/"\/admin\/media"/);
  });

  test("retired API routers are not mounted", () => {
    const protectedRoutes = read("server/api/admin/protected.routes.js");
    for (const mod of ["recruitmentTesting.routes", "recruitmentRuntimePreview.routes", "contentImport.routes", "upload.routes"]) {
      expect(protectedRoutes).not.toContain(mod);
    }
  });

  test("no Admin page, admin script, or server module links to a retired path or API", () => {
    const files = [
      ...listFiles("private", [".html"]),
      ...listFiles("public/assets/js", [".js"]),
      "server/app.js",
      "server/controllers/admin/page.controller.js",
      "server/lib/project/program5/lifecycleDashboard.js",
      "server/lib/project/program5/pipelineHealthDashboard.js"
    ];
    const offenders = [];
    for (const rel of files) {
      const src = read(rel);
      for (const p of RETIRED_PATHS) if (src.includes(p)) offenders.push(`${rel} -> ${p}`);
      if (RETIRED_API.test(src)) offenders.push(`${rel} -> ${src.match(RETIRED_API)[0]}`);
    }
    expect(offenders).toEqual([]);
  });

  test("sidebar and command palette keep required destinations", () => {
    const nav = read("public/assets/js/admin-nav.js");
    for (const p of ["/admin/dashboard", "/admin/media", "/admin/recruitment-review-queue", "/admin/recruitments", "/admin/activity", "/admin/sessions"]) {
      expect(nav).toContain(`navLink("${p}", "${p}"`);
    }
    const palette = read("public/assets/js/admin-command-palette.js");
    expect(palette).toContain('{ label: "Open Shared Preview", href: "/admin/recruitments"');
    expect(palette).toContain('href: "/admin/media"');
  });

  test("dashboard PDF action item points to Media Library", () => {
    const controller = read("server/controllers/admin/page.controller.js");
    expect(controller).toContain('href: "/admin/media"');
    expect(controller).not.toContain("content_imports");
  });

  test("generator no longer loads CSV imports by importId", () => {
    const gen = read("public/assets/js/generator.js");
    expect(gen).not.toContain("importId");
    expect(gen).not.toContain("loadContentImportFromURL");
  });

  test("shared services used elsewhere are preserved", () => {
    for (const rel of [
      "server/services/recruitmentCandidateLookup.service.js",
      "server/services/recruitmentReview.service.js",
      "server/services/recruitmentRuntimePreview.service.js",
      "server/lib/recruitment/runtimePreviewBuffer.js",
      "server/services/sharedPreview.service.js",
      "public/assets/js/admin-shared-preview.js",
      "public/assets/js/admin-media.js",
      "server/controllers/public/notification.controller.js"
    ]) {
      expect(fs.existsSync(path.join(ROOT, rel))).toBe(true);
    }
  });
});

describe("Updated HH:MM:SS label is Dashboard-only", () => {
  function fakeElement(tag) {
    const el = {
      tagName: tag,
      id: "",
      className: "",
      textContent: "",
      children: [],
      dataset: {},
      setAttribute() {},
      addEventListener() {},
      insertBefore(child) {
        this.children.unshift(child);
        return child;
      }
    };
    return el;
  }

  function runToolbar({ optIn }) {
    const host = fakeElement("div");
    const body = fakeElement("body");
    if (optIn) body.dataset.adminLastUpdated = "1";
    const byId = () => host.children.find((c) => c.id === "adminLastUpdated") || null;
    const document = {
      readyState: "complete",
      body,
      getElementById: (id) => (id === "adminLastUpdated" ? byId() : null),
      querySelector: (sel) => (sel === ".admin-header-actions" ? host : null),
      querySelectorAll: () => [],
      createElement: fakeElement,
      addEventListener() {}
    };
    const window = { AdminEnhancements: { isEnabled: () => true }, adminPageRefreshHandler() {} };
    vm.runInNewContext(read("public/assets/js/admin-page-toolbar.js"), { window, document, setTimeout });
    window.AdminPageToolbar.markUpdated();
    return byId();
  }

  test("Dashboard (opted in) renders the Updated timestamp", () => {
    const el = runToolbar({ optIn: true });
    expect(el).not.toBeNull();
    expect(el.textContent).toMatch(/^Updated \d{1,2}:\d{2}:\d{2}/);
  });

  test("other Admin pages do not render it", () => {
    expect(runToolbar({ optIn: false })).toBeNull();
  });

  test("only admin-dashboard.html opts in", () => {
    const optedIn = listFiles("private", [".html"]).filter((rel) => read(rel).includes('data-admin-last-updated="1"'));
    expect(optedIn).toEqual(["private/admin-dashboard.html"]);
  });

  test("Dashboard live strip keeps its Updated label", () => {
    expect(read("public/assets/js/admin-dashboard.js")).toMatch(/Updated \$\{new Date\(\)\.toLocaleTimeString\(\)\}/);
  });

  test("ACC Controls meta strip no longer shows a refresh-time label", () => {
    const src = read("public/assets/js/admin-automation-controls-detail.js");
    expect(src).not.toMatch(/<span>Updated <strong>/);
  });
});
