"use strict";

/**
 * HTML recovery / publish file writes: the file name always comes from the stored page row, stays
 * inside the jobs directory, never follows a symlink, and errors never echo paths or SQL.
 * Real file system in a per-test temp directory only (never generated/); MySQL is never used.
 */

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");

const pipeline = jest.requireActual("../generator/pipeline/generatePage");
const recovery = require("../server/services/pageHtmlRecovery.service");
const { validateSlugParam } = require("../server/validations/page.validation");

let dir;
let outside;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-html-path-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-html-outside-"));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const repoOf = (row) => ({ findRowBySlug: jest.fn(async () => (row ? { ...row } : null)) });
const PAGE = { id: 7, slug: "ssc-cgl-2026", deleted: 0, content: "<html>v1 committed</html>" };

describe("request slug validation (route + service)", () => {
  const routeAccepts = (slug) => {
    let ok = false;
    const res = { status: () => ({ json: () => {} }) };
    validateSlugParam({ params: { slug } }, res, () => (ok = true));
    return ok;
  };

  test.each([
    "../server/app",
    "..",
    "a/../b",
    "a\\b",
    "a/b",
    ".hidden",
    "%2e%2e%2fapp",
    "x%00y",
    "x\u0000y",
    "with space",
    ""
  ])("route rejects %j (Express has already URL-decoded the parameter)", (slug) => {
    expect(routeAccepts(slug)).toBe(false);
  });

  test.each(["../server/app", "a/b", "a\\b", ".hidden", "con", "CON.html", "nul", "com1", "lpt9.txt", "x\u0000y"])(
    "recovery service rejects %j before any lookup or file access",
    async (slug) => {
      const repo = repoOf(PAGE);
      await expect(recovery.recoverPageHtml(slug, {}, { jobsDir: dir, repo })).rejects.toMatchObject({ statusCode: 400, code: "invalid_slug" });
      await expect(recovery.inspectPageHtml(slug, { jobsDir: dir, repo })).rejects.toMatchObject({ statusCode: 400 });
      expect(repo.findRowBySlug).not.toHaveBeenCalled();
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  );
});

describe("the stored row, not the request, decides the file", () => {
  test("a differently-cased request slug (case-insensitive DB match) writes the stored slug's file only", async () => {
    const out = await recovery.recoverPageHtml("SSC-CGL-2026", {}, { jobsDir: dir, repo: repoOf(PAGE) });
    expect(out).toMatchObject({ recovered: true, page: { slug: "ssc-cgl-2026" }, state: "in_sync" });
    expect(fs.readdirSync(dir)).toEqual(["ssc-cgl-2026.html"]);
    expect(fs.readFileSync(path.join(dir, "ssc-cgl-2026.html"), "utf8")).toBe(PAGE.content);
  });

  test("status for a differently-cased request reads the stored slug's file", async () => {
    fs.writeFileSync(path.join(dir, "ssc-cgl-2026.html"), PAGE.content);
    const out = await recovery.inspectPageHtml("Ssc-Cgl-2026", { jobsDir: dir, repo: repoOf(PAGE) });
    expect(out).toMatchObject({ state: "in_sync", page: { slug: "ssc-cgl-2026" } });
  });

  test.each(["../escape", "a/b", "sub\\file", "con", ".dot", ""])("an unsafe stored slug %j is refused (409) and nothing is read or written", async (stored) => {
    const repo = repoOf({ ...PAGE, slug: stored });
    await expect(recovery.recoverPageHtml("ssc-cgl-2026", {}, { jobsDir: dir, repo })).rejects.toMatchObject({ statusCode: 409, code: "page_slug_unsafe" });
    await expect(recovery.inspectPageHtml("ssc-cgl-2026", { jobsDir: dir, repo })).rejects.toMatchObject({ code: "page_slug_unsafe" });
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.existsSync(path.join(path.dirname(dir), "escape.html"))).toBe(false);
  });

  test("consistency scan counts unsafe stored slugs instead of touching them", async () => {
    const query = jest.fn(async () => [[{ id: 1, slug: "../escape", content: "<html/>", deleted: 0 }, { id: 2, slug: "ok-page", content: "<html/>", deleted: 0 }]]);
    const out = await recovery.scanPagesHtmlConsistency({ limit: 5 }, { jobsDir: dir, query });
    expect(out).toMatchObject({ checked: 1, problems: 1, unsafeSlugs: 1 });
    expect(out.items.map((i) => i.page.slug)).toEqual(["ok-page"]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("a symlink (or any non-file) at the target is never followed for reading", async () => {
    const realLstat = fsp.lstat;
    jest.spyOn(fsp, "lstat").mockImplementation(async (p) => {
      if (String(p).endsWith(`${PAGE.slug}.html`)) return { isFile: () => false, isSymbolicLink: () => true };
      return realLstat(p);
    });
    const readSpy = jest.spyOn(fsp, "readFile");
    const out = await recovery.inspectPageHtml(PAGE.slug, { jobsDir: dir, repo: repoOf(PAGE) });
    expect(out).toMatchObject({ state: "html_stale", fileSha256: "not_a_file", recoveryNeeded: true });
    expect(readSpy).not.toHaveBeenCalled();
  });
});

describe("failure injection and retry", () => {
  test("temp-file write failure: 500, live file unchanged, no temp left, retry succeeds", async () => {
    const live = path.join(dir, `${PAGE.slug}.html`);
    fs.writeFileSync(live, "<html>stale live</html>");
    const realWrite = fsp.writeFile;
    jest.spyOn(fsp, "writeFile").mockImplementationOnce(async () => {
      throw Object.assign(new Error(`ENOSPC: no space left on device, open '${path.join(dir, ".x.tmp")}'`), { code: "ENOSPC" });
    });
    const err = await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo: repoOf(PAGE) }).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 500, code: "page_html_recovery_failed", status: { state: "html_stale" } });
    expect(err.message).not.toContain(dir);
    expect(fs.readFileSync(live, "utf8")).toBe("<html>stale live</html>");
    expect(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    fsp.writeFile.mockImplementation(realWrite);
    const ok = await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo: repoOf(PAGE) });
    expect(ok).toMatchObject({ recovered: true, state: "in_sync" });
  });

  test("rename failure: 500, old target intact, temp removed; repeated recovery is idempotent after the fix", async () => {
    const target = path.join(dir, `${PAGE.slug}.html`);
    fs.mkdirSync(target);
    await expect(recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo: repoOf(PAGE) })).rejects.toMatchObject({ statusCode: 500 });
    expect(fs.statSync(target).isDirectory()).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([`${PAGE.slug}.html`]);
    fs.rmdirSync(target);
    await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo: repoOf(PAGE) });
    const again = await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo: repoOf(PAGE) });
    expect(again).toMatchObject({ recovered: false, state: "in_sync" });
    expect(fs.readdirSync(dir)).toEqual([`${PAGE.slug}.html`]);
  });

  test("missing page and malformed SHA pin", async () => {
    await expect(recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo: repoOf(null) })).rejects.toMatchObject({ statusCode: 404, code: "page_not_found" });
    await expect(recovery.recoverPageHtml(PAGE.slug, { expectedContentSha256: "abc" }, { jobsDir: dir, repo: repoOf(PAGE) })).rejects.toMatchObject({
      statusCode: 400,
      code: "invalid_content_sha256"
    });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("recovery depends only on the page row reader and the atomic file helpers (no publish / lifecycle modules)", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "server", "services", "pageHtmlRecovery.service.js"), "utf8");
    const requires = [...src.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]).sort();
    expect(requires).toEqual(["../../generator/pipeline/generatePage", "../config/db", "../lib/safeFilesystemPath", "../repositories/page.repository", "fs/promises", "path"]);
    expect(src).not.toMatch(/generatePage\s*\(|finalizeLifecyclePublish|recruitment_events|markDraftPublished|insertPage|updatePageBySlug/);
  });
});

describe("controller error responses never leak paths, SQL or stack traces", () => {
  function controllerWith(impl) {
    jest.resetModules();
    jest.doMock("../server/services/pageHtmlRecovery.service", () => impl);
    jest.doMock("../server/lib/generatorActivity", () => ({ logGeneratorActivity: jest.fn(async () => {}) }));
    jest.doMock("../server/utils/logger", () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
    const ctrl = require("../server/controllers/admin/pageHtmlRecovery.controller");
    for (const p of ["../server/services/pageHtmlRecovery.service", "../server/lib/generatorActivity", "../server/utils/logger"]) jest.dontMock(p);
    return ctrl;
  }
  const resOf = () => {
    const res = { statusCode: 0, body: null };
    res.status = (c) => ((res.statusCode = c), res);
    res.json = (b) => ((res.body = b), res);
    return res;
  };

  test("file-system error during a status check", async () => {
    const ctrl = controllerWith({
      inspectPageHtml: jest.fn(async () => {
        throw Object.assign(new Error("EACCES: permission denied, open 'D:\\sarkari-suchna-india\\generated\\jobs\\x.html'"), { code: "EACCES" });
      })
    });
    const res = resOf();
    await ctrl.getPageHtmlStatus({ params: { slug: "x" } }, res);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ success: false, code: "page_html_status_failed", message: "The HTML check could not be completed. See the server log." });
  });

  test("database error during a scan", async () => {
    const ctrl = controllerWith({
      scanPagesHtmlConsistency: jest.fn(async () => {
        throw Object.assign(new Error("ER_NO_SUCH_TABLE: Table 'jobportal.pages' doesn't exist; SELECT id, slug FROM pages"), { code: "ER_NO_SUCH_TABLE" });
      })
    });
    const res = resOf();
    await ctrl.scanPageHtmlConsistency({ query: {} }, res);
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/ER_|jobportal|SELECT/);
  });

  test("deliberate refusals keep their safe code and message", async () => {
    const ctrl = controllerWith({
      recoverPageHtml: jest.fn(async () => {
        throw Object.assign(new Error("The page is in Trash. Its HTML is not restored by recovery."), { statusCode: 409, code: "page_deleted" });
      })
    });
    const res = resOf();
    await ctrl.recoverPageHtml({ params: { slug: "x" }, body: { confirm: true } }, res);
    expect(res).toMatchObject({ statusCode: 409, body: { code: "page_deleted" } });
  });
});

describe("publish file helpers: defence in depth", () => {
  test.each(["../x", "a/b", "a\\b", "", ".hidden"])("stageJobHtmlFile refuses %j and creates nothing", async (slug) => {
    await expect(pipeline.stageJobHtmlFile(slug, "<html/>", { dir })).rejects.toMatchObject({ code: "JOB_HTML_STAGE_FAILED" });
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.readdirSync(path.dirname(dir)).some((n) => n === "x.html")).toBe(false);
  });

  test("removeOldJobFile never deletes a differently-cased or unsafe old slug", async () => {
    const unlink = jest.spyOn(fsp, "unlink").mockResolvedValue(undefined);
    await pipeline.removeOldJobFile("SSC-CGL-2026", "ssc-cgl-2026");
    await pipeline.removeOldJobFile("../server/app", "ssc-cgl-2026");
    await pipeline.removeOldJobFile("a/b", "ssc-cgl-2026");
    expect(unlink).not.toHaveBeenCalled();
    await pipeline.removeOldJobFile("old-slug", "new-slug");
    expect(unlink).toHaveBeenCalledWith(path.join(pipeline.JOBS_DIR, "old-slug.html"));
  });
});

describe("Manual Publish with an existing page: file names use the stored slug", () => {
  const { loadManualPublish, unloadManualPublish } = require("./helpers/manualPublishHarness");
  afterEach(() => unloadManualPublish());

  test("a differently-cased oldSlug stages and keeps the stored slug's file (no old-file removal)", async () => {
    const m = loadManualPublish();
    m.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
    m.pageRepository.findPublicRowBySlug.mockResolvedValue({ id: 600, slug: "ssc-cgl-2026", deleted: 0, recruitment_id: null, content: "<html>old</html>" });
    const res = await m.publish({ oldSlug: "SSC-CGL-2026", id: 600, pageUrl: "" });
    expect(m.pipeline.stageJobHtmlFile).toHaveBeenCalledWith("ssc-cgl-2026", expect.any(String));
    expect(m.pageRepository.updatePageBySlug.mock.calls.every((c) => JSON.stringify(c).includes("ssc-cgl-2026") && !JSON.stringify(c).includes("SSC-CGL-2026"))).toBe(true);
    expect(m.pipeline.commitStagedJobHtmlFile).toHaveBeenCalledWith(expect.objectContaining({ slug: "ssc-cgl-2026" }));
    expect(m.pipeline.removeOldJobFile).toHaveBeenCalledWith("ssc-cgl-2026", "ssc-cgl-2026");
    expect(res.statusCode).toBeLessThan(500);
  });
});
