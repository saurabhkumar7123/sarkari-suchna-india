"use strict";

/**
 * Generic HTML recovery (POST /api/admin/pages/:slug/html-recovery) on a Recruitment Page:
 *   - the request body cannot carry HTML / content / a Combined Update: only confirm + a SHA-256 pin
 *     reach the service, and the file is rewritten from the stored pages.content only
 *   - an open Combined Update draft is never read or published by recovery
 *   - a page taken offline (Trash), renamed or replaced while recovery writes its file does not keep
 *     the copy recovery wrote (the public site serves generated/jobs/{slug}.html without a DB check)
 *   - a newer committed publish is never removed or overwritten with older content
 * Real recovery service against a per-test temp directory; the page repository is a read-only fake.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

jest.mock("../server/lib/generatorActivity", () => ({ logGeneratorActivity: jest.fn(async () => {}) }));

const pipeline = jest.requireActual("../generator/pipeline/generatePage");
const recovery = require("../server/services/pageHtmlRecovery.service");
const controller = require("../server/controllers/admin/pageHtmlRecovery.controller");
const validateJoi = require("../server/middleware/validateJoi.middleware");
const { pageHtmlRecoverySchema } = require("../server/validations/pageHtmlRecovery.validation");

const RECRUITMENT_PAGE = { id: 21, slug: "ssc-cgl-2026", recruitment_id: 7, recruitment_event_id: 70, deleted: 0, content: "<html>combined v3 (committed)</html>" };

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-recovery-rp-"));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const fileOf = (slug) => path.join(dir, `${slug}.html`);

function sequenceRepo(rows, { onRead } = {}) {
  let calls = 0;
  return {
    findRowBySlug: jest.fn(async () => {
      const r = rows[Math.min(calls, rows.length - 1)];
      calls += 1;
      if (onRead) await onRead(calls);
      return r ? { ...r } : null;
    })
  };
}

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => ((res.statusCode = c), res));
  res.json = jest.fn((b) => ((res.body = b), res));
  return res;
}

describe("request: only confirm + SHA-256 pin reach the recovery service", () => {
  const smuggled = {
    confirm: true,
    content: "<html>attacker</html>",
    html: "<html>attacker</html>",
    finalHTML: "<html>attacker</html>",
    combinedUpdate: { draftId: 9, sections: ["x"] },
    draftId: 9,
    recruitment_id: 8
  };

  test("extra body fields are rejected or stripped before the controller runs", () => {
    const req = { body: { ...smuggled } };
    const res = mockRes();
    const next = jest.fn();
    jest.spyOn(console, "log").mockImplementation(() => {});
    validateJoi(pageHtmlRecoverySchema, "body")(req, res, next);
    if (next.mock.calls.length) expect(Object.keys(req.body).sort()).toEqual(["confirm"]);
    else expect(res.statusCode).toBe(400);
  });

  test("the controller forwards only the slug and the pin, whatever the body holds", async () => {
    const spy = jest.spyOn(recovery, "recoverPageHtml").mockResolvedValue({ recovered: true, page: { id: 21, slug: RECRUITMENT_PAGE.slug } });
    const sha = "a".repeat(64);
    const res = mockRes();
    await controller.recoverPageHtml({ params: { slug: RECRUITMENT_PAGE.slug }, body: { ...smuggled, expectedContentSha256: sha }, headers: {}, user: { username: "admin" } }, res);
    expect(spy).toHaveBeenCalledWith(RECRUITMENT_PAGE.slug, { expectedContentSha256: sha });
    expect(res.body).toMatchObject({ success: true });
  });

  test("the confirmation is mandatory", () => {
    const res = mockRes();
    const next = jest.fn();
    jest.spyOn(console, "log").mockImplementation(() => {});
    validateJoi(pageHtmlRecoverySchema, "body")({ body: {} }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });
});

describe("recovery of a recruitment page writes only the stored, committed HTML", () => {
  test("stale file is replaced with pages.content (never draft / request content)", async () => {
    fs.writeFileSync(fileOf(RECRUITMENT_PAGE.slug), "<html>combined v2</html>");
    const repo = sequenceRepo([RECRUITMENT_PAGE]);
    const out = await recovery.recoverPageHtml(RECRUITMENT_PAGE.slug, { expectedContentSha256: pipeline.htmlSha256(RECRUITMENT_PAGE.content) }, { jobsDir: dir, repo });
    expect(out).toMatchObject({ recovered: true, state: "in_sync", page: { id: 21 } });
    expect(fs.readFileSync(fileOf(RECRUITMENT_PAGE.slug), "utf8")).toBe(RECRUITMENT_PAGE.content);
    expect(Object.keys(repo)).toEqual(["findRowBySlug"]);
  });

  test("a pin from before a Combined Update publish is refused; the newer file is untouched", async () => {
    fs.writeFileSync(fileOf(RECRUITMENT_PAGE.slug), "<html>stale</html>");
    const repo = sequenceRepo([RECRUITMENT_PAGE]);
    await expect(
      recovery.recoverPageHtml(RECRUITMENT_PAGE.slug, { expectedContentSha256: pipeline.htmlSha256("<html>combined v2</html>") }, { jobsDir: dir, repo })
    ).rejects.toMatchObject({ statusCode: 409, code: "page_version_changed" });
    expect(fs.readFileSync(fileOf(RECRUITMENT_PAGE.slug), "utf8")).toBe("<html>stale</html>");
  });

  test("the recovery service has no path to drafts, workspaces, publish or lifecycle code", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "server", "services", "pageHtmlRecovery.service.js"), "utf8");
    expect(src).not.toMatch(/generator_drafts|recruitment_update_workspaces|combinedUpdate|combinedPublish|draft\.repository|Workspace|applyLifecycle/i);
  });
});

describe("races: the public copy never outlives the page it belongs to", () => {
  test("page taken offline (Trash) while recovery wrote its file → the copy is withdrawn", async () => {
    const repo = sequenceRepo([RECRUITMENT_PAGE, { ...RECRUITMENT_PAGE, deleted: 1 }]);
    await expect(recovery.recoverPageHtml(RECRUITMENT_PAGE.slug, {}, { jobsDir: dir, repo })).rejects.toMatchObject({ statusCode: 409, code: "page_deleted" });
    expect(fs.existsSync(fileOf(RECRUITMENT_PAGE.slug))).toBe(false);
  });

  test("page renamed / removed meanwhile → the copy is withdrawn", async () => {
    const repo = sequenceRepo([RECRUITMENT_PAGE, null]);
    await expect(recovery.recoverPageHtml(RECRUITMENT_PAGE.slug, {}, { jobsDir: dir, repo })).rejects.toMatchObject({ statusCode: 404 });
    expect(fs.existsSync(fileOf(RECRUITMENT_PAGE.slug))).toBe(false);
  });

  test("slug now held by a different page → the copy is withdrawn and nothing is reported as recovered", async () => {
    const repo = sequenceRepo([RECRUITMENT_PAGE, { ...RECRUITMENT_PAGE, id: 99, content: "<html>other page</html>" }]);
    await expect(recovery.recoverPageHtml(RECRUITMENT_PAGE.slug, {}, { jobsDir: dir, repo })).rejects.toMatchObject({ statusCode: 409, code: "page_changed_during_recovery" });
    expect(fs.existsSync(fileOf(RECRUITMENT_PAGE.slug))).toBe(false);
  });

  test("a file replaced by someone else before the withdrawal is left alone", async () => {
    const repo = sequenceRepo([RECRUITMENT_PAGE, { ...RECRUITMENT_PAGE, deleted: 1 }], {
      onRead: async (n) => {
        if (n === 2) fs.writeFileSync(fileOf(RECRUITMENT_PAGE.slug), "<html>written by another path</html>");
      }
    });
    await expect(recovery.recoverPageHtml(RECRUITMENT_PAGE.slug, {}, { jobsDir: dir, repo })).rejects.toMatchObject({ code: "page_deleted" });
    expect(fs.readFileSync(fileOf(RECRUITMENT_PAGE.slug), "utf8")).toBe("<html>written by another path</html>");
  });

  test("a Combined Update published during recovery wins: recovery converges on it", async () => {
    const v4 = { ...RECRUITMENT_PAGE, content: "<html>combined v4 (published meanwhile)</html>" };
    const repo = sequenceRepo([RECRUITMENT_PAGE, v4]);
    const out = await recovery.recoverPageHtml(RECRUITMENT_PAGE.slug, {}, { jobsDir: dir, repo });
    expect(out).toMatchObject({ recovered: true, attempts: 2, expectedContentSha256: pipeline.htmlSha256(v4.content) });
    expect(fs.readFileSync(fileOf(RECRUITMENT_PAGE.slug), "utf8")).toBe(v4.content);
  });
});
