"use strict";

/**
 * Step 1 — PDF Extract, Extraction Templates and Draft Templates are retired
 * from the admin workflow. Draft Review, Generator Preview, Manual Publish,
 * historical rows and the shared PDF text extractor stay.
 */

const fs = require("fs");
const path = require("path");
const express = require("express");
const request = require("supertest");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function routesOf(router) {
  return router.stack
    .filter((layer) => layer.route)
    .flatMap((layer) => Object.keys(layer.route.methods).map((m) => `${m.toUpperCase()} ${layer.route.path}`));
}

describe("retired extraction and draft-template APIs", () => {
  const app = express();
  app.use(express.json());
  app.use("/api/admin", require("../server/api/admin/templateBuilder.routes"));
  app.use("/api/admin", require("../server/api/admin/draftTemplate.routes"));

  test.each([
    ["post", "/api/admin/template-builder/runs"],
    ["get", "/api/admin/template-builder/templates"],
    ["post", "/api/admin/template-builder/templates/1/activate"],
    ["get", "/api/admin/template-builder/meta"],
    ["get", "/api/admin/draft-templates"],
    ["post", "/api/admin/draft-templates"],
    ["post", "/api/admin/draft-templates/layout"],
    ["post", "/api/admin/draft-templates/stage-update"],
    ["post", "/api/admin/draft-templates/1/delete"]
  ])("%s %s → 410 and does not publish", async (method, url) => {
    const res = await request(app)[method](url).send({ confirm: true });
    expect(res.status).toBe(410);
    expect(res.body.retired).toBe(true);
    expect(res.body).not.toHaveProperty("text");
    expect(res.body).not.toHaveProperty("draftId");
  });

  test("Draft Review correction and the stored sample are still routed", () => {
    const routes = routesOf(require("../server/api/admin/templateBuilder.routes"));
    expect(routes).toEqual([
      "GET /template-builder/drafts/:draftId",
      "POST /template-builder/drafts/:draftId/corrections",
      "GET /template-builder/runs/:id/sample.pdf"
    ]);
  });

  test("draft-template routes are not registered", () => {
    expect(routesOf(require("../server/api/admin/draftTemplate.routes"))).toEqual([]);
  });
});

describe("retired admin pages and navigation", () => {
  const live = require("../server/app");

  test("bookmark URLs stay behind admin login", async () => {
    for (const url of ["/admin/template-builder", "/admin/draft-templates", "/admin/template-builder#process"]) {
      const res = await request(live).get(url.split("#")[0]);
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/^\/login/);
    }
  });

  test("the sidebar no longer offers the retired workflows", () => {
    const nav = read("public/assets/js/admin-nav.js");
    expect(nav).not.toContain("New Extraction");
    expect(nav).not.toContain("Extraction Templates");
    expect(nav).not.toContain(">Draft Templates<");
    expect(nav).toContain("My Drafts");
    expect(nav).toContain("Preview & Publish");
    expect(nav).toContain("Recruitment Manager");
  });

  test("Generator preview no longer mounts the draft-template panel", () => {
    const gen = read("private/generator.html");
    expect(gen).toContain('id="sectionEditorWrap"');
    expect(gen).toContain("Manual Publish");
    expect(gen).not.toContain("generator-draft-template.js");
    expect(gen).not.toContain("generatorDraftTemplate");
  });

  test("retired pages explain the close and point at Generator", () => {
    expect(read("private/admin-template-builder.html")).toContain("PDF extraction and extraction templates are retired");
    expect(read("private/admin-draft-templates.html")).toContain("Draft templates are retired");
    expect(read("private/admin-draft-templates.html")).not.toContain("admin-draft-templates.js");
  });
});

describe("shared behavior kept", () => {
  test("publish gates and the production PDF extractor still load", () => {
    expect(typeof require("../server/lib/recruitment/templateBuilder/publishGate").evaluateTemplateDraftPublishGate).toBe("function");
    expect(typeof require("../server/lib/recruitment/draftTemplates/publishGate").evaluatePlaceholderGate).toBe("function");
    expect(typeof require("../server/services/pdfGeneratorExtract.service").extractGeneratorPdfText).toBe("function");
  });

  test("Auto-Publish stays locked and no migration in this step drops tables", () => {
    const flags = require("../server/config/automationFlags");
    expect(flags.isAutoPublishBlocked()).toBe(true);
    expect(flags.canDeliverTelegram()).toBe(false);
    const added = ["server/api/admin/templateBuilder.routes.js", "server/api/admin/draftTemplate.routes.js"];
    for (const rel of added) expect(read(rel)).not.toMatch(/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
  });
});
