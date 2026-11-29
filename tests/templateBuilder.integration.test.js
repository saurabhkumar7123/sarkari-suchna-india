"use strict";

/**
 * Template Builder integration: admin auth on routes, Review Center detail carries the
 * template checks and never reports "publish allowed" while they block, admin navigation,
 * and static safety checks (no Ollama, no paid/cloud AI, no automation wiring, no
 * innerHTML with PDF data, Auto-Publish locked).
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const NEW_SERVER_FILES = [
  "server/lib/recruitment/templateBuilder/index.js",
  "server/lib/recruitment/templateBuilder/fieldRegistry.js",
  "server/lib/recruitment/templateBuilder/templateDefinition.js",
  "server/lib/recruitment/templateBuilder/fieldValidation.js",
  "server/lib/recruitment/templateBuilder/aliasExtraction.js",
  "server/lib/recruitment/templateBuilder/layoutFingerprint.js",
  "server/lib/recruitment/templateBuilder/templateSelection.js",
  "server/lib/recruitment/templateBuilder/recruitmentMatch.js",
  "server/lib/recruitment/templateBuilder/aiAssist.js",
  "server/lib/recruitment/templateBuilder/templateExtraction.js",
  "server/lib/recruitment/templateBuilder/publishGate.js",
  "server/lib/recruitment/templateBuilder/profileSuggestions.js",
  "server/services/templateBuilder.service.js",
  "server/repositories/templateBuilder.repository.js",
  "server/controllers/admin/templateBuilder.controller.js",
  "server/api/admin/templateBuilder.routes.js",
  "server/validations/templateBuilder.validation.js",
  "scripts/apply-template-builder-migration.js"
];
const NEW_PUBLIC_FILES = [
  "public/assets/js/admin-template-builder.js",
  "public/assets/js/admin-template-review.js"
];

describe("routes require an admin session", () => {
  const request = require("supertest");
  const app = require("../server/app");

  test.each([
    ["get", "/api/admin/template-builder/meta"],
    ["get", "/api/admin/template-builder/templates"],
    ["post", "/api/admin/template-builder/templates"],
    ["post", "/api/admin/template-builder/runs"],
    ["post", "/api/admin/template-builder/runs/1/create-draft"],
    ["post", "/api/admin/template-builder/templates/1/activate"],
    ["post", "/api/admin/template-builder/templates/1/archive"],
    ["get", "/api/admin/template-builder/templates/1/delete-check"],
    ["post", "/api/admin/template-builder/templates/1/delete"],
    ["get", "/api/admin/template-builder/selection-preview"],
    ["get", "/api/admin/template-builder/runs/1/sample.pdf"]
  ])("%s %s → 401", async (method, url) => {
    const res = await request(app)[method](url).send({});
    expect(res.status).toBe(401);
  });

  test("the admin page requires authentication", async () => {
    const res = await request(app).get("/admin/template-builder");
    expect([302, 401]).toContain(res.status);
  });
});

describe("Review Center detail with a Template Builder item", () => {
  beforeEach(() => jest.resetModules());

  test("template_extraction is attached and blocks the publish guidance", async () => {
    jest.doMock("../server/services/recruitmentReview.service", () => ({
      getReviewItemById: jest.fn(async () => ({
        id: 9,
        status: "needs_matching",
        update_id: null,
        recruitment_id: null,
        event_type: "admit_card",
        processor_output: { origin: "template_builder", draftId: 77 },
        payload: {}
      }))
    }));
    jest.doMock("../server/services/generatorDraft.service", () => ({
      getDraftById: jest.fn(async () => ({
        id: 77,
        status: "draft",
        recruitment_id: null,
        payload: {
          templateExtraction: {
            reviewState: "unresolved_recruitment_association",
            rules: [{ key: "release_date", requirement: "required", enabled: true }],
            fields: [
              {
                key: "release_date",
                label: "Release",
                requirement: "required",
                enabled: true,
                state: "extracted",
                value: "10.01.2027",
                page: 1,
                evidence: "x"
              }
            ],
            classification: { family: "ADMIT_CARD", documentType: "ADMIT_CARD" },
            matching: {
              status: "unresolved",
              blocksPublication: true,
              message: "uncertain",
              candidates: [{ recruitmentId: 41, level: "MEDIUM" }]
            },
            extraction: { reliable: true }
          }
        }
      }))
    }));
    const {
      getRecruitmentReviewQueueHandler
    } = require("../server/controllers/admin/recruitmentReviewQueue.controller");
    const res = {
      statusCode: 200,
      body: null,
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(b) {
        this.body = b;
        return this;
      }
    };
    await getRecruitmentReviewQueueHandler({ params: { id: "9" } }, res);
    expect(res.statusCode).toBe(200);
    const d = res.body.data;
    expect(d.template_extraction).toMatchObject({
      draftId: 77,
      reviewState: "unresolved_recruitment_association",
      recruitmentId: null
    });
    expect(d.template_extraction.gate.allowed).toBe(false);
    expect(d.template_extraction.gate.blocks.map((b) => b.code)).toEqual(
      expect.arrayContaining(["REQUIRED_FIELD_UNRESOLVED", "RECRUITMENT_MATCH_UNRESOLVED"])
    );
    expect(d.workflow.publishAllowed).toBe(false);
    expect(d.workflow.templateBlocks.length).toBe(2);
  });
});

describe("admin integration", () => {
  test("sidebar links the Template Builder; the page shell and RRQ panel are wired", () => {
    const nav = read("public/assets/js/admin-nav.js");
    expect(nav).toContain('navLink("/admin/template-builder", "/admin/template-builder"');
    const page = read("private/admin-template-builder.html");
    expect(page).toContain("/js/admin-template-builder.js");
    expect(page).toContain("/js/admin-csrf.js");
    expect(page).toContain('id="tbViewRun"');
    const rrq = read("private/admin-recruitment-review-queue.html");
    expect(rrq).toContain('id="rrqTemplatePanel"');
    expect(read("public/assets/js/admin-recruitment-review-queue.js")).toContain(
      "renderTemplatePanel(item)"
    );
    expect(read("server/app.js")).toContain('sendPrivatePage(res, "admin-template-builder.html")');
    expect(read("server/api/admin/protected.routes.js")).toContain(
      'require("./templateBuilder.routes")'
    );
    expect(nav).toContain('"New Extraction"');
    expect(nav).toContain('"My Drafts"');
    expect(nav).toContain('"Preview & Publish"');
    expect(nav).toContain('"Draft Templates"');
  });
});

describe("static safety", () => {
  test("no Ollama, no paid or cloud AI endpoint, no automation wiring in new code", () => {
    for (const rel of [...NEW_SERVER_FILES, ...NEW_PUBLIC_FILES]) {
      const src = read(rel);
      expect(src).not.toMatch(/ollama|qwen/i);
      expect(src).not.toMatch(/api\.openai\.com|anthropic\.com|generativelanguage|openrouter/i);
      expect(src).not.toMatch(
        /require\([^)]*(?:siteQueue|updateScheduler|siteWorker|telegram|notificationGateway)[^)]*\)/i
      );
      expect(src).not.toMatch(/\baxios\b|https?\.request\(|\bfetch\(\s*["'`]https?:/);
    }
  });

  test("browser code never writes PDF-derived text with innerHTML", () => {
    for (const rel of NEW_PUBLIC_FILES)
      expect(read(rel)).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/);
  });

  test("Auto-Publish stays locked and automation dormant", () => {
    const flags = require("../server/config/automationFlags");
    expect(flags.isAutoPublishBlocked()).toBe(true);
    expect(flags.getAutomationFlags().AUTO_PUBLISH_ENABLED).toBe(false);
    expect(flags.isAutomationDormant()).toBe(true);
    expect(flags.canDeliverTelegram()).toBe(false);
  });

  test("the migration is additive only", () => {
    const sql = read("db/migrations/2026-10-18-template-builder.sql")
      .split("\n")
      .filter((l) => !/^\s*--/.test(l))
      .join("\n");
    expect(sql).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bALTER\s+TABLE\b|\bDELETE\s+FROM\b/i);
    expect((sql.match(/CREATE TABLE IF NOT EXISTS/g) || []).length).toBe(5);
  });

  test("the archive migration is additive and template deletes retain audit and reject dependencies", () => {
    const sql = read("db/migrations/2026-10-26-template-builder-archive.sql")
      .split("\n")
      .filter((l) => !/^\s*--/.test(l))
      .join("\n");
    expect(sql).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bALTER\s+TABLE\b|\bDELETE\s+FROM\b/i);
    expect((sql.match(/CREATE TABLE IF NOT EXISTS/g) || []).length).toBe(1);
    const repository = read("server/repositories/templateBuilder.repository.js");
    expect(repository).toContain("async function lockTemplateDeleteReferences(conn, id)");
    expect(repository).toContain("if (refs.runIds.length || refs.versionIds.length > 1 || refs.suggestionIds.length) return false;");
    expect(repository).toContain("DELETE FROM extraction_template_versions");
    expect(repository).toContain("DELETE FROM extraction_templates WHERE id = ? AND status <> 'active'");
    expect(repository).not.toMatch(/DELETE\s+FROM\s+extraction_template_audit/i);
    expect(read("server/api/admin/templateBuilder.routes.js")).not.toMatch(/router\.delete\(/);
  });
});
