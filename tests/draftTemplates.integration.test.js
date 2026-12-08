"use strict";

/**
 * Draft Templates wiring: admin-only API and page, server-owned stage-update record on drafts,
 * Generator / nav integration, safe browser scripts. Repository mocked; no MySQL.
 */

jest.mock("../server/repositories/generatorDraft.repository", () => {
  const rows = new Map();
  let seq = 0;
  return {
    __rows: rows,
    tableExists: jest.fn(async () => true),
    linkageColumnsExist: jest.fn(async () => true),
    countByStatus: jest.fn(async () => 0),
    findById: jest.fn(async (id) => (rows.has(Number(id)) ? JSON.parse(JSON.stringify(rows.get(Number(id)))) : null)),
    insertDraft: jest.fn(async ({ title, payload }) => {
      const id = ++seq;
      rows.set(id, { id, title, status: "draft", payload: JSON.parse(JSON.stringify(payload)), recruitment_id: null });
      return id;
    }),
    updateDraft: jest.fn(async (id, { title, payload }) => {
      const row = rows.get(Number(id));
      Object.assign(row, { title, payload: JSON.parse(JSON.stringify(payload)) });
      return true;
    })
  };
});
jest.mock("../server/config/recruitmentLifecycle", () => ({
  isRecruitmentEditorialAttachmentEnabled: () => false
}));

const fs = require("fs");
const path = require("path");
const request = require("supertest");
const repo = require("../server/repositories/generatorDraft.repository");
const { saveDraft } = require("../server/services/generatorDraft.service");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

beforeEach(() => repo.__rows.clear());

describe("draft save keeps the stage-update record server-owned", () => {
  test("a client cannot plant draftTemplateStageUpdates (which decides the publish gate)", async () => {
    const row = await saveDraft({ payload: { title: "Forged", data: "x".repeat(30), draftTemplateStageUpdates: [{ stage: "ADMIT_CARD" }] } });
    expect(row.payload.draftTemplateStageUpdates).toBeUndefined();
  });

  test("a client save can neither drop nor replace a stored stage-update record", async () => {
    const first = await saveDraft({ payload: { title: "Draft", data: "x".repeat(30) }, serverOwnedMeta: { draftTemplateStageUpdates: [{ stage: "ADMIT_CARD", at: "t" }] } });
    const next = await saveDraft({ id: first.id, payload: { title: "Draft", data: "y".repeat(30), draftTemplateStageUpdates: [] } });
    expect(next.payload.draftTemplateStageUpdates).toEqual([{ stage: "ADMIT_CARD", at: "t" }]);
  });

  test("the template pin is sanitized and kept when an older client omits it", async () => {
    const first = await saveDraft({ payload: { title: "Draft", data: "x".repeat(30), draftTemplate: { ref: "builtin:ADMIT_CARD", stage: "ADMIT_CARD", html: "<b>" } } });
    expect(first.payload.draftTemplate).toEqual({ ref: "builtin:ADMIT_CARD", stage: "ADMIT_CARD" });
    const next = await saveDraft({ id: first.id, payload: { title: "Draft", data: "z".repeat(30) } });
    expect(next.payload.draftTemplate).toEqual({ ref: "builtin:ADMIT_CARD", stage: "ADMIT_CARD" });
    const bad = await saveDraft({ id: first.id, payload: { title: "Draft", data: "z".repeat(30), draftTemplate: { ref: "javascript:x" } } });
    expect(bad.payload.draftTemplate).toEqual({ ref: "builtin:ADMIT_CARD", stage: "ADMIT_CARD" });
  });
});

describe("admin-only API and page", () => {
  let app;
  beforeAll(() => {
    app = require("../server/app");
  });

  test.each([
    ["get", "/api/admin/draft-templates"],
    ["get", "/api/admin/draft-templates/meta"],
    ["get", "/api/admin/draft-templates/builtin:ADMIT_CARD"],
    ["post", "/api/admin/draft-templates"],
    ["put", "/api/admin/draft-templates/1"],
    ["post", "/api/admin/draft-templates/1/default"],
    ["post", "/api/admin/draft-templates/layout"],
    ["post", "/api/admin/draft-templates/stage-update"]
  ])("%s %s without a session → 401", async (method, url) => {
    const res = await request(app)[method](url).send({ draftId: 1, stage: "ADMIT_CARD" });
    expect(res.status).toBe(401);
  });

  test("the page is served only behind the admin session", async () => {
    const res = await request(app).get("/admin/draft-templates");
    expect([302, 401, 403]).toContain(res.status);
    expect(read("server/app.js")).toMatch(/"\/admin\/draft-templates".*verifyToken/);
  });
});

describe("UI wiring", () => {
  test("sidebar no longer links Draft Templates or Extraction Templates", () => {
    const nav = read("public/assets/js/admin-nav.js");
    expect(nav).not.toContain('navLink("/admin/draft-templates"');
    expect(nav).not.toContain('navLink("/admin/template-builder"');
    expect(nav).toContain('navLink("/generator", "/generator"');
  });

  test("Generator keeps the section editor and does not load the draft-template panel", () => {
    const gen = read("private/generator.html");
    expect(gen).not.toContain("generatorDraftTemplate");
    expect(gen).not.toContain("generator-draft-template.js");
    expect(gen).toContain("/js/sectionEditor.js");
    expect(gen.indexOf("/js/sectionEditor.js")).toBeLessThan(gen.indexOf("/js/generator.js"));
    const js = read("public/assets/js/generator.js");
    expect(js).toContain("draftTemplate: window.GeneratorDraftTemplate?.currentPin?.()");
  });

  test("the retired page does not load the draft-template editor", () => {
    const page = read("private/admin-draft-templates.html");
    expect(page).toContain("Draft templates are retired");
    expect(page).not.toContain("admin-draft-templates.js");
    expect(page).toContain('href="/generator"');
  });
});
