"use strict";

/**
 * Template Builder: archive route guards, archive-aware repository SQL, and the admin UI
 * wiring for template list actions, template-specific testing and the Process page's
 * automatic selection display. No MySQL, no network.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("archive route guards", () => {
  jest.resetModules();
  jest.doMock("../server/config/rateLimits", () => ({
    adminSensitiveLimiter: (_req, _res, next) => next()
  }));
  const calls = [];
  const stub = (name) => (req, res) => {
    calls.push({ name, id: req.params.id, body: req.body });
    res.json({ success: true });
  };
  jest.doMock("../server/controllers/admin/templateBuilder.controller", () =>
    new Proxy({}, { get: (_t, name) => stub(String(name)) })
  );
  const express = require("express");
  const request = require("supertest");
  const app = express();
  app.use(express.json());
  app.use("/api/admin", require("../server/api/admin/templateBuilder.routes"));

  beforeEach(() => (calls.length = 0));

  test("built-in templates can't be archived: system refs never reach the controller", async () => {
    for (const ref of ["system:NEW_RECRUITMENT", "system%3ANEW_RECRUITMENT", "abc"]) {
      const res = await request(app)
        .post(`/api/admin/template-builder/templates/${ref}/archive`)
        .send({ confirm: true });
      expect(res.status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  test("archive needs explicit confirm: true", async () => {
    for (const body of [{}, { confirm: false }, { confirm: "yes" }]) {
      const res = await request(app).post("/api/admin/template-builder/templates/5/archive").send(body);
      expect(res.status).toBe(400);
    }
    expect(calls).toEqual([]);
    const ok = await request(app)
      .post("/api/admin/template-builder/templates/5/archive")
      .send({ confirm: true, note: "duplicate by mistake" });
    expect(ok.status).toBe(200);
    expect(calls).toEqual([
      { name: "archive", id: "5", body: { confirm: true, note: "duplicate by mistake" } }
    ]);
  });

  test("there is no DELETE route", async () => {
    const res = await request(app).delete("/api/admin/template-builder/templates/5");
    expect(res.status).toBe(404);
    expect(calls).toEqual([]);
  });

  test("selection preview only accepts an http(s) official URL", async () => {
    const bad = await request(app)
      .get("/api/admin/template-builder/selection-preview")
      .query({ sourceUrl: "javascript:alert(1)" });
    expect(bad.status).toBe(400);
    const ok = await request(app)
      .get("/api/admin/template-builder/selection-preview")
      .query({ sourceUrl: "https://ssc.gov.in/notice.pdf" });
    expect(ok.status).toBe(200);
    expect(calls.map((c) => c.name)).toEqual(["selectionPreview"]);
  });
});

describe("archive-aware repository SQL", () => {
  let repo;
  let db;
  let archiveTable;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock("../server/config/db", () => ({ query: jest.fn(), getConnection: jest.fn() }));
    db = require("../server/config/db");
    repo = require("../server/repositories/templateBuilder.repository");
    archiveTable = true;
    db.query.mockImplementation(async (sql) => {
      if (/information_schema\.tables/.test(sql)) return [archiveTable ? [{ 1: 1 }] : []];
      if (/COUNT\(\*\)/.test(sql)) return [[{ total: 0 }]];
      return [[]];
    });
  });

  const listSql = () => db.query.mock.calls.map((c) => c[0]).filter((s) => /FROM extraction_templates t/.test(s));

  test("the default list hides archived templates; status=archived shows only them", async () => {
    await repo.listTemplates({});
    for (const s of listSql()) expect(s).toMatch(/ta\.template_id IS NULL/);
    db.query.mockClear();
    await repo.listTemplates({ status: "archived" });
    const sql = listSql();
    expect(sql.length).toBe(2);
    for (const s of sql) {
      expect(s).toMatch(/ta\.template_id IS NOT NULL/);
      expect(s).not.toMatch(/t\.status = \?/);
    }
  });

  test("before the archive migration the list works as before and 'archived' is empty", async () => {
    archiveTable = false;
    await repo.listTemplates({ status: "draft" });
    for (const s of listSql()) {
      expect(s).not.toMatch(/extraction_template_archive/);
      expect(s).toMatch(/t\.status = \?/);
    }
    db.query.mockClear();
    const out = await repo.listTemplates({ status: "archived" });
    expect(out.data).toEqual([]);
    expect(listSql()).toEqual([]);
  });

  test("archiving inserts one marker row and never deletes or rewrites the template", async () => {
    const conn = { query: jest.fn(async () => [{ affectedRows: 1 }]) };
    expect(await repo.archiveTemplate(conn, 7, { actor: "admin", note: "x" })).toBe(true);
    const [sql, params] = conn.query.mock.calls[0];
    expect(sql).toMatch(/^INSERT IGNORE INTO extraction_template_archive/);
    expect(params).toEqual([7, "admin", "x"]);
    conn.query.mockResolvedValueOnce([{ affectedRows: 0 }]);
    expect(await repo.archiveTemplate(conn, 7, { actor: "admin" })).toBe(false);
    const src = read("server/repositories/templateBuilder.repository.js");
    // Run history delete/restore are the only DELETE statements; templates, versions and the
    // template archive marker are never deleted.
    const deleted = new Set([...src.matchAll(/DELETE\s+FROM\s+([^\s]+)/gi)].map((m) => m[1]));
    expect([...deleted].sort()).toEqual(["${RUN_ARCHIVE_TABLE}", "extraction_template_runs"]);
    expect(src).not.toMatch(/DELETE\s+FROM\s+\$\{ARCHIVE_TABLE\}/);
  });
});

describe("admin UI wiring", () => {
  const js = read("public/assets/js/admin-template-builder.js");
  const fn = (name) => {
    const start = js.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const next = js.indexOf("\n  function ", start + 10);
    const nextAsync = js.indexOf("\n  async function ", start + 10);
    const end = Math.min(...[next, nextAsync].filter((i) => i > -1));
    return js.slice(start, end);
  };

  test("built-in rows: read-only badge, View and Customise, never Delete or Archive", () => {
    expect(fn("ownerBadge")).toContain('badge("Built-in · System (read-only)"');
    const rows = fn("rowActions");
    const system = rows.slice(rows.indexOf("if (t.system)"), rows.indexOf("const key"));
    expect(system).toContain('linkButton("View", href)');
    expect(system).toContain('button("Customise (make a copy)"');
    expect(system).toContain("System template, can't be deleted");
    expect(system).not.toMatch(/Archive|Delete|"Test"/);
    // Templates never get a Delete action; the only Delete button is on run history rows.
    for (const name of ["rowActions", "archiveMenuItem", "templateRow"])
      expect(fn(name)).not.toMatch(/(?:button|menuItem|linkButton)\("Delete/);
    expect(js.match(/(?:button|menuItem|linkButton)\("Delete/g)).toHaveLength(1);
    expect(fn("runHistoryActions")).toContain('button("Delete…"');
    expect(js).not.toMatch(/"View \/ test"/);
  });

  test("admin rows: My template, Copied from, Edit + Test + Duplicate in the overflow menu", () => {
    expect(fn("ownerBadge")).toContain('badge("My template"');
    expect(fn("templateRow")).toMatch(/"Copied from: ", originNode\(t\.duplicatedFrom\)/);
    const rows = fn("rowActions");
    expect(rows).toContain('linkButton("Edit", href, "primary")');
    expect(rows).toContain('linkButton("Test", `${href}/test`)');
    expect(rows).toMatch(/const more = \[menuItem\("Duplicate"/);
    expect(rows).toContain("moreMenu(more)");
  });

  test("Archive is offered only for draft/disabled; active shows a disabled item with Disable first", () => {
    const item = fn("archiveMenuItem");
    expect(item).toMatch(/if \(t\.status === "active"\) return menuItem\("Archive", \{ disabled: true, note: "Disable first"/);
    expect(item).toContain("onClick: () => archiveTemplate(t, after)");
    expect(fn("archiveTemplate")).toContain("/templates/${t.id}/archive`, { confirm: true }");
    expect(js).not.toMatch(/[\u0900-\u097F]/);
  });

  test("#template=<ref>/test opens that template's Test step", () => {
    const route = fn("route");
    expect(route).toMatch(/const \[ref, step\] = value\.split\("\/"\);/);
    expect(route).toMatch(/if \(step === "test"\) state\.editorStep\[ref\] = "test";/);
    expect(route).toContain("return openTemplate(ref);");
    expect(js).toMatch(/const stepKey = String\(template\.id != null \? template\.id : template\.ref\);/);
    expect(fn("editorSteps")).toContain('{ key: "test", label: "Test with a PDF" }');
  });

  test("the editor links back to Process", () => {
    expect(js).toContain('linkButton("Process official PDF →", "#process", "ghost", { size: "md" })');
    expect(fn("processLinkCallout")).toContain('linkButton("Process official PDF →", "#process")');
  });

  test("Process shows the current selection without the explanatory paragraph", () => {
    const preview = fn("selectionPreview");
    expect(preview).not.toContain("Which template is used?");
    expect(preview).toContain("${API}/selection-preview");
    expect(preview).toContain('text: "Templates → Test"');
    expect(preview).toContain('docType.addEventListener("change", render)');
    const line = fn("selectionLine");
    expect(line).toContain("This PDF will use: ");
    expect(line).toContain("LEVEL_TEXT[f.level]");
    expect(line).toContain('{ attrs: { href: `${href}/test` }, text: "Test this template →" }');
  });

  test("Process accepts an explicit extraction template choice (Auto-detect stays the default)", () => {
    const { processBody } = require("../server/validations/templateBuilder.validation");
    const keys = Object.keys(processBody.describe().keys);
    expect(keys.sort()).toEqual(["confirm", "documentTypeOverride", "sourceName", "sourceUrl", "templateRef", "templateVersionId"]);
    for (const ok of ["auto", "", "system:NEW_RECRUITMENT", "12", "db:12"]) expect(processBody.validate({ confirm: "true", templateRef: ok }).error).toBeUndefined();
    for (const bad of ["system:x", "../12", "db:abc", "12; DROP"]) expect(processBody.validate({ confirm: "true", templateRef: bad }).error).toBeDefined();
    const process = fn("openProcess");
    expect(process).toContain("const chooser = templateChooser(docType);");
    expect(process).toContain('fd.append("templateRef", chosen.ref);');
    expect(process).toContain("chooser.validate()");
    expect(process).not.toMatch(/fd\.append\("(?:templateId|versionId)"/);
    const chooser = fn("templateChooser");
    expect(chooser).toContain('fieldBox("Extraction template"');
    expect(chooser).toContain("Auto-detect (default)");
    expect(chooser).toContain('chosen: () => (select.value === AUTO ? null : current())');
  });
});
