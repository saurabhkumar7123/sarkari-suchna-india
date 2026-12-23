"use strict";

/**
 * Risk D — the HTML file is not part of the MySQL transaction.
 *
 * Part 1 drives the real staging / atomic-replace helpers and the real recovery service against a
 * per-test temp directory (never generated/jobs; repository writes are blocked by the test guard).
 * Part 2 drives generatePage with mocked DB / services to check the publish ordering and the
 * responses for each failure point. Nothing is published, no MySQL, no network.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const pipeline = jest.requireActual("../generator/pipeline/generatePage");
const recovery = require("../server/services/pageHtmlRecovery.service");

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-html-recovery-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const listTemps = () => fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"));
const fileOf = (slug) => path.join(dir, `${slug}.html`);

function fakePageRepo(rows) {
  const state = { rows: Array.isArray(rows) ? rows : [rows], calls: 0 };
  return {
    state,
    // Recovery may only ever read the page row; any other repository method would be a write.
    findRowBySlug: jest.fn(async () => {
      const row = state.rows[Math.min(state.calls, state.rows.length - 1)];
      state.calls += 1;
      return row ? { ...row } : null;
    })
  };
}
const PAGE = { id: 7, slug: "ssc-cgl-2026", deleted: 0, content: "<html>v1 committed</html>" };

describe("staging and atomic replace (real file system, temp dir)", () => {
  test("1. failure before any HTML write leaves no file and no temp", async () => {
    const blocked = path.join(dir, "not-a-dir");
    fs.writeFileSync(blocked, "x");
    await expect(pipeline.stageJobHtmlFile("p", "<html/>", { dir: path.join(blocked, "jobs") })).rejects.toMatchObject({
      code: "JOB_HTML_STAGE_FAILED"
    });
    expect(fs.readdirSync(dir)).toEqual(["not-a-dir"]);
  });

  test("2. temp-file write failure keeps the live file unchanged", async () => {
    fs.writeFileSync(fileOf("p"), "<html>live</html>");
    const spy = jest.spyOn(require("fs/promises"), "writeFile").mockRejectedValueOnce(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
    await expect(pipeline.stageJobHtmlFile("p", "<html>new</html>", { dir })).rejects.toMatchObject({ code: "JOB_HTML_STAGE_FAILED" });
    spy.mockRestore();
    expect(fs.readFileSync(fileOf("p"), "utf8")).toBe("<html>live</html>");
    expect(listTemps()).toEqual([]);
  });

  test("staged file is not served (no .html name) until it is committed", async () => {
    fs.writeFileSync(fileOf("p"), "<html>live</html>");
    const staged = await pipeline.stageJobHtmlFile("p", "<html>new</html>", { dir });
    expect(path.basename(staged.tempPath)).not.toMatch(/\.html$/);
    expect(fs.readFileSync(fileOf("p"), "utf8")).toBe("<html>live</html>");
    expect(staged.sha256).toBe(pipeline.htmlSha256("<html>new</html>"));
    await pipeline.commitStagedJobHtmlFile(staged);
    expect(fs.readFileSync(fileOf("p"), "utf8")).toBe("<html>new</html>");
    expect(listTemps()).toEqual([]);
  });

  test("3. atomic replace failure keeps the old file and removes the temp", async () => {
    fs.mkdirSync(fileOf("p")); // a directory where the file should go: rename must fail
    await expect(pipeline.writeJobHtmlFileAtomic("p", "<html>new</html>", { dir })).rejects.toMatchObject({
      code: "JOB_HTML_REPLACE_FAILED"
    });
    expect(fs.statSync(fileOf("p")).isDirectory()).toBe(true);
    expect(listTemps()).toEqual([]);
  });

  test("discard only removes the staged temp file", async () => {
    fs.writeFileSync(fileOf("p"), "<html>live</html>");
    const staged = await pipeline.stageJobHtmlFile("p", "<html>new</html>", { dir });
    await pipeline.discardStagedJobHtmlFile(staged);
    await pipeline.discardStagedJobHtmlFile(staged);
    expect(fs.readFileSync(fileOf("p"), "utf8")).toBe("<html>live</html>");
    expect(listTemps()).toEqual([]);
  });
});

describe("detection and recovery from the committed page row", () => {
  test("7. page row present, HTML missing → html_missing; stale HTML → html_stale; equal → in_sync", async () => {
    const repo = fakePageRepo(PAGE);
    expect(await recovery.inspectPageHtml(PAGE.slug, { jobsDir: dir, repo })).toMatchObject({
      state: "html_missing",
      recoveryNeeded: true,
      expectedContentSha256: pipeline.htmlSha256(PAGE.content),
      fileSha256: null
    });
    fs.writeFileSync(fileOf(PAGE.slug), "<html>older version</html>");
    expect(await recovery.inspectPageHtml(PAGE.slug, { jobsDir: dir, repo })).toMatchObject({ state: "html_stale", recoveryNeeded: true });
    fs.writeFileSync(fileOf(PAGE.slug), PAGE.content);
    expect(await recovery.inspectPageHtml(PAGE.slug, { jobsDir: dir, repo })).toMatchObject({ state: "in_sync", recoveryNeeded: false });
  });

  test("5. recovery writes the committed content atomically", async () => {
    const repo = fakePageRepo(PAGE);
    const out = await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo });
    expect(out).toMatchObject({ recovered: true, previousState: "html_missing", state: "in_sync", page: { id: 7, slug: PAGE.slug } });
    expect(fs.readFileSync(fileOf(PAGE.slug), "utf8")).toBe(PAGE.content);
    expect(listTemps()).toEqual([]);
  });

  test("6. running the same recovery again is a no-op (idempotent)", async () => {
    const repo = fakePageRepo(PAGE);
    await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo });
    const before = fs.statSync(fileOf(PAGE.slug)).mtimeMs;
    const spy = jest.spyOn(pipeline, "writeJobHtmlFileAtomic");
    const again = await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo });
    expect(again).toMatchObject({ recovered: false, previousState: "in_sync", state: "in_sync" });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(fs.statSync(fileOf(PAGE.slug)).mtimeMs).toBe(before);
  });

  test("8. version mismatch: a pinned hash that is no longer the committed one is refused, file untouched", async () => {
    fs.writeFileSync(fileOf(PAGE.slug), "<html>older version</html>");
    const repo = fakePageRepo(PAGE);
    await expect(
      recovery.recoverPageHtml(PAGE.slug, { expectedContentSha256: pipeline.htmlSha256("<html>v0</html>") }, { jobsDir: dir, repo })
    ).rejects.toMatchObject({ statusCode: 409, code: "page_version_changed" });
    expect(fs.readFileSync(fileOf(PAGE.slug), "utf8")).toBe("<html>older version</html>");
    const ok = await recovery.recoverPageHtml(PAGE.slug, { expectedContentSha256: pipeline.htmlSha256(PAGE.content) }, { jobsDir: dir, repo });
    expect(ok.recovered).toBe(true);
  });

  test("9. recovery never writes the database (no page, event or draft is created)", async () => {
    const repo = fakePageRepo(PAGE);
    await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo });
    await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo });
    expect(Object.keys(repo).filter((k) => typeof repo[k] === "function")).toEqual(["findRowBySlug"]);
    expect(fs.readdirSync(dir)).toEqual([`${PAGE.slug}.html`]);
  });

  test("10. recovery failure reports an operational error and leaves a retryable state", async () => {
    fs.mkdirSync(fileOf(PAGE.slug));
    const repo = fakePageRepo(PAGE);
    const err = await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo }).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 500, code: "page_html_recovery_failed", status: { state: "html_stale", recoveryNeeded: true } });
    expect(listTemps()).toEqual([]);
    fs.rmdirSync(fileOf(PAGE.slug));
    expect((await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo })).recovered).toBe(true);
  });

  test("a publish committed during recovery: recovery converges on the latest committed row", async () => {
    const v2 = { ...PAGE, content: "<html>v2 committed later</html>" };
    // First read: v1. A publish commits v2 before recovery re-checks its write.
    const repo = fakePageRepo([PAGE, v2]);
    const out = await recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo });
    expect(out).toMatchObject({ recovered: true, attempts: 2, state: "in_sync", expectedContentSha256: pipeline.htmlSha256(v2.content) });
    expect(fs.readFileSync(fileOf(PAGE.slug), "utf8")).toBe(v2.content);
  });

  test("trashed page, page without stored HTML and unsafe slugs are refused", async () => {
    await expect(recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo: fakePageRepo({ ...PAGE, deleted: 1 }) })).rejects.toMatchObject({
      statusCode: 409,
      code: "page_deleted"
    });
    await expect(recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo: fakePageRepo({ ...PAGE, content: "" }) })).rejects.toMatchObject({
      statusCode: 409,
      code: "page_content_missing"
    });
    await expect(recovery.recoverPageHtml("../server/app", {}, { jobsDir: dir, repo: fakePageRepo(PAGE) })).rejects.toMatchObject({
      statusCode: 400,
      code: "invalid_slug"
    });
    await expect(recovery.recoverPageHtml(PAGE.slug, {}, { jobsDir: dir, repo: fakePageRepo(null) })).rejects.toMatchObject({ statusCode: 404 });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("consistency scan lists only drifted active pages (read-only)", async () => {
    fs.writeFileSync(fileOf("in-sync"), "<html>a</html>");
    fs.writeFileSync(fileOf("stale"), "<html>old</html>");
    const query = jest.fn(async () => [
      [
        { id: 1, slug: "in-sync", content: "<html>a</html>", deleted: 0 },
        { id: 2, slug: "stale", content: "<html>new</html>", deleted: 0 },
        { id: 3, slug: "missing", content: "<html>m</html>", deleted: 0 }
      ]
    ]);
    const out = await recovery.scanPagesHtmlConsistency({ limit: 10 }, { jobsDir: dir, query });
    expect(out.checked).toBe(3);
    expect(out.items.map((i) => [i.page.slug, i.state])).toEqual([
      ["stale", "html_stale"],
      ["missing", "html_missing"]
    ]);
    expect(query.mock.calls[0][0]).toMatch(/^SELECT /);
  });
});

/* ------------------------------------------------------------------ */
/* Part 2 — generatePage ordering and responses (mocked)                */
/* ------------------------------------------------------------------ */

describe("Manual Publish: DB commit vs HTML file", () => {
  let ctl;
  let mocks;
  let conn;

  function loadController() {
    jest.resetModules();
    mocks = {
      db: { getConnection: jest.fn(), query: jest.fn() },
      pageRepository: {
        findActiveIdBySlug: jest.fn(),
        findPublicRowBySlug: jest.fn(),
        getUniqueSlug: jest.fn(async (s) => s),
        updatePageBySlug: jest.fn(async () => ({ affectedRows: 1 })),
        selectIdBySlug: jest.fn(),
        insertPage: jest.fn(async () => 501)
      },
      pipeline: {
        createSlug: jest.fn((t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-")),
        buildJobHtml: jest.fn(async ({ text }) => `<html>${text}</html>`),
        writeJobHtmlFile: jest.fn(async () => {}),
        stageJobHtmlFile: jest.fn(async (slug, html) => ({ slug, tempPath: `.${slug}.tmp`, finalPath: `${slug}.html`, sha256: pipeline.htmlSha256(html) })),
        commitStagedJobHtmlFile: jest.fn(async () => {}),
        discardStagedJobHtmlFile: jest.fn(async () => {}),
        removeOldJobFile: jest.fn(async () => {})
      },
      activity: { logGeneratorActivity: jest.fn(async () => {}), formatPageTarget: jest.fn((s) => s) },
      finalize: jest.fn(async () => ({ ok: true, draft: { skipped: false } }))
    };
    jest.doMock("../server/config/db", () => mocks.db);
    jest.doMock("../server/repositories/page.repository", () => mocks.pageRepository);
    jest.doMock("../generator/pipeline/generatePage", () => mocks.pipeline);
    jest.doMock("../server/services/cache.services", () => ({ invalidatePageCaches: jest.fn(async () => {}) }));
    jest.doMock("../server/lib/sitemapGenerator", () => ({ writeSitemapFile: jest.fn(async () => {}) }));
    jest.doMock("../server/lib/generatorActivity", () => mocks.activity);
    jest.doMock("../server/lib/relatedJobsEmbed", () => ({ embedRelatedJobsInJobHtml: jest.fn((h) => h) }));
    jest.doMock("../server/services/relatedPages.service", () => ({ getRelatedPagesForSlug: jest.fn(async () => []) }));
    jest.doMock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
    jest.doMock("../server/config/recruitmentLifecycle", () => ({ isRecruitmentEditorialAttachmentEnabled: () => false }));
    jest.doMock("../server/services/generatorDraft.service", () => ({
      getDraftById: jest.fn(),
      lockDraftForUpdate: jest.fn(),
      markDraftPublishedInTransaction: jest.fn(async () => true)
    }));
    jest.doMock("../server/services/recruitmentPageLink.service", () => ({ resolveCanonicalPublicPage: jest.fn(), linkPage: jest.fn() }));
    jest.doMock("../server/lib/postPublishRecruitmentLink", () => ({ runPostPublishRecruitmentLink: jest.fn(async () => ({ linked: false })) }));
    jest.doMock("../server/services/recruitmentLifecycle.service", () => ({ createHumanApprovedRecruitment: jest.fn() }));
    jest.doMock("../server/services/recruitmentEvent.service", () => ({ getRecruitmentEvent: jest.fn(), listRecruitmentEvents: jest.fn() }));
    jest.doMock("../server/services/recruitmentReview.service", () => ({
      listReviewItemsForDraft: jest.fn(async () => []),
      listReviewItemsForPage: jest.fn(async () => []),
      listRejectedReviewEvidence: jest.fn(async () => [])
    }));
    jest.doMock("../server/services/smallBox.service", () => ({
      parseSmallBoxSlot: jest.fn(() => ({ ok: true, value: null })),
      assignSmallBoxSlot: jest.fn(async () => {})
    }));
    jest.doMock("../server/lib/recruitment/lifecycleAtomicPublish", () => ({
      ...jest.requireActual("../server/lib/recruitment/lifecycleAtomicPublish"),
      finalizeLifecyclePublish: mocks.finalize
    }));
    conn = {
      beginTransaction: jest.fn(async () => {}),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
      release: jest.fn(),
      query: jest.fn(async () => [[]])
    };
    mocks.db.getConnection.mockResolvedValue(conn);
    // A new page is published from a saved draft: an open, unbound plain draft.
    const draftsMock = require("../server/services/generatorDraft.service");
    const openDraft = { id: 77, status: "draft", recruitment_id: null, recruitment_event_id: null, payload: { title: "Plain page title", data: BODY } };
    draftsMock.getDraftById.mockResolvedValue(openDraft);
    draftsMock.lockDraftForUpdate.mockResolvedValue(openDraft);
    ctl = require("../server/controllers/admin/generator.controller");
  }

  const BODY = "[Section: Short Information]\nA plain notification body long enough to publish.";
  async function publish(extra = {}) {
    const res = { statusCode: 200, body: null };
    res.status = jest.fn((c) => ((res.statusCode = c), res));
    res.json = jest.fn((b) => ((res.body = b), res));
    await ctl.generatePage(
      {
        body: { title: "Plain page title", status: "latest job", content: BODY, text: BODY, pageUrl: "plain-page", smallBoxSlot: null, badges: [], generatorDraftId: 77, ...extra },
        headers: { "content-type": "application/json" },
        user: { username: "editor" },
        id: "req-9"
      },
      res
    );
    return res;
  }

  beforeEach(() => loadController());
  afterAll(() => jest.resetModules());

  test("1. failure before the HTML write (build) → rollback, nothing staged or committed", async () => {
    mocks.pipeline.buildJobHtml.mockRejectedValueOnce(new Error("TEMPLATE_READ_FAILED"));
    const res = await publish();
    expect(res.statusCode).toBe(500);
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
    expect(mocks.pipeline.stageJobHtmlFile).not.toHaveBeenCalled();
    expect(mocks.finalize).not.toHaveBeenCalled();
  });

  test("2. temp-file write failure → rollback before COMMIT, live file untouched, not reported as success", async () => {
    mocks.pipeline.stageJobHtmlFile.mockRejectedValueOnce(Object.assign(new Error("JOB_HTML_STAGE_FAILED"), { code: "JOB_HTML_STAGE_FAILED" }));
    const res = await publish();
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ status: "error", code: "page_html_stage_failed" });
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
    expect(mocks.pipeline.commitStagedJobHtmlFile).not.toHaveBeenCalled();
    expect(mocks.finalize).not.toHaveBeenCalled();
  });

  test("COMMIT failure after staging → temp discarded, live file never replaced", async () => {
    conn.commit.mockRejectedValueOnce(new Error("Deadlock found"));
    const res = await publish();
    expect(res.statusCode).toBe(500);
    expect(mocks.pipeline.discardStagedJobHtmlFile).toHaveBeenCalledTimes(1);
    expect(mocks.pipeline.commitStagedJobHtmlFile).not.toHaveBeenCalled();
    expect(mocks.finalize).not.toHaveBeenCalled();
  });

  test("4. HTML replace fails after COMMIT → explicit recovery-required error, never success", async () => {
    mocks.pipeline.commitStagedJobHtmlFile.mockRejectedValueOnce(Object.assign(new Error("JOB_HTML_REPLACE_FAILED"), { code: "JOB_HTML_REPLACE_FAILED" }));
    const res = await publish({ oldSlug: "", pageUrl: "plain-page" });
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({
      success: false,
      status: "error",
      code: "page_html_write_failed_after_commit",
      committed: true,
      recoveryRequired: true,
      data: {
        id: 501,
        slug: "plain-page",
        expectedContentSha256: pipeline.htmlSha256(`<html>${BODY}</html>`),
        recovery: { statusUrl: "/api/admin/pages/plain-page/html-status", recoverUrl: "/api/admin/pages/plain-page/html-recovery" }
      }
    });
    expect(res.body.success).not.toBe(true);
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(conn.rollback).not.toHaveBeenCalled();
    expect(mocks.pipeline.discardStagedJobHtmlFile).toHaveBeenCalledTimes(1);
    expect(mocks.pipeline.removeOldJobFile).not.toHaveBeenCalled();
    // DB lifecycle steps run once against the committed page; recovery only rewrites the file.
    expect(mocks.finalize).toHaveBeenCalledTimes(1);
    expect(mocks.pageRepository.insertPage).toHaveBeenCalledTimes(1);
    expect(mocks.activity.logGeneratorActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "page_html_write_failed_after_commit", status: "fail" })
    );
    expect(mocks.activity.logGeneratorActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "page_publish", status: "fail" })
    );
  });

  test("successful publish stages before COMMIT and replaces the live file after it", async () => {
    const res = await publish();
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    const order = (fn) => fn.mock.invocationCallOrder[0];
    expect(order(mocks.pipeline.stageJobHtmlFile)).toBeLessThan(order(conn.commit));
    expect(order(conn.commit)).toBeLessThan(order(mocks.pipeline.commitStagedJobHtmlFile));
    expect(order(mocks.pipeline.commitStagedJobHtmlFile)).toBeLessThan(order(mocks.pipeline.removeOldJobFile));
  });

  test("an error after COMMIT is reported as committed (no false 'nothing was saved')", async () => {
    const cache = require("../server/services/cache.services");
    cache.invalidatePageCaches.mockRejectedValueOnce(new Error("redis down"));
    const res = await publish();
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ code: "publish_post_commit_error", committed: true });
    expect(conn.rollback).not.toHaveBeenCalled();
  });
});
