"use strict";

/**
 * Bulk regenerate rewrites public output outside the publish gate, so it must: accept only safe
 * slugs, regenerate standalone pages only (recruitment pages and unbound pages with recruitment
 * history are refused on the server, again under the row lock right before the write), keep the
 * replaced HTML as a page version first, never overwrite a page published in between
 * (compare-and-swap on pages.content under the row lock), write the file atomically while the row
 * lock is held (before commit), and report every page it did not regenerate.
 */

jest.mock("../server/repositories/page.repository", () => ({
  findRowBySlug: jest.fn(),
  replaceStandalonePageContentIfUnchanged: jest.fn()
}));
jest.mock("../generator/pipeline/generatePage", () => ({
  buildJobHtml: jest.fn(async ({ slug }) => `<html>${slug}</html>`),
  writeJobHtmlFileAtomic: jest.fn(async () => ({}))
}));
jest.mock("../server/services/cache.services", () => ({ invalidatePageCaches: jest.fn(async () => {}) }));
jest.mock("../server/services/relatedPages.service", () => ({ getRelatedPagesForSlug: jest.fn(async () => []) }));
jest.mock("../server/lib/relatedJobsEmbed", () => ({ embedRelatedJobsInJobHtml: (html) => html }));
jest.mock("../server/services/pageOwnership.service", () => ({ assertStandaloneMutable: jest.fn(), lockStandaloneMutable: jest.fn() }));
jest.mock("../server/services/recruitmentPublishTransaction.service", () => ({ snapshotPageBeforeUpdate: jest.fn() }));
jest.mock("../server/config/db", () => ({ getConnection: jest.fn(), query: jest.fn() }));

const db = require("../server/config/db");
const pageRepository = require("../server/repositories/page.repository");
const pipeline = require("../generator/pipeline/generatePage");
const { invalidatePageCaches } = require("../server/services/cache.services");
const ownership = require("../server/services/pageOwnership.service");
const publishTransaction = require("../server/services/recruitmentPublishTransaction.service");
const service = require("../server/services/pageBulkRegenerate.service");

const PAGE = { id: 3, slug: "ssc-cgl-2026", title: "SSC CGL", raw_text: "text", content: "<old/>", deleted: 0, status: "latest job", recruitment_id: null };

let conn;
let lockedRow;

beforeEach(() => {
  jest.clearAllMocks();
  lockedRow = { ...PAGE };
  conn = {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    query: jest.fn(async (sql) => (/FOR UPDATE/.test(sql) ? [[lockedRow].filter(Boolean)] : [[]]))
  };
  db.getConnection.mockResolvedValue(conn);
  pageRepository.findRowBySlug.mockResolvedValue({ ...PAGE });
  pageRepository.replaceStandalonePageContentIfUnchanged.mockResolvedValue(true);
  ownership.assertStandaloneMutable.mockResolvedValue({ classification: "legacy_unclassified", standaloneMutable: true });
  ownership.lockStandaloneMutable.mockImplementation(async (c) => {
    const [[row]] = await c.query("SELECT * FROM pages WHERE id = ? LIMIT 1 FOR UPDATE", [PAGE.id]);
    if (row && row.recruitment_id != null)
      throw Object.assign(new Error("bound meanwhile"), { statusCode: 409, code: "recruitment_page_managed_in_recruitment", recruitmentId: row.recruitment_id });
    return { row, ownership: { classification: "legacy_unclassified", standaloneMutable: true } };
  });
  publishTransaction.snapshotPageBeforeUpdate.mockResolvedValue({ skipped: false, versionId: 77, versionNo: 2 });
});

const refuseUnderLock = (code, extra = {}) =>
  ownership.lockStandaloneMutable.mockRejectedValue(Object.assign(new Error(code), { code, ...extra }));

const run = (slugs) => service.regeneratePages({ slugs, confirm: true }, { actor: "admin" });

test("unsafe slugs are refused before anything is read", async () => {
  for (const slug of ["../etc/passwd", "a/b", ".hidden", "x y"]) {
    await expect(run([slug])).rejects.toMatchObject({ statusCode: 400, code: "invalid_slug" });
  }
  expect(pageRepository.findRowBySlug).not.toHaveBeenCalled();
});

test("success: locked ownership re-check, version snapshot, compare-and-swap and the atomic file write in one transaction", async () => {
  const out = await run(["/ssc-cgl-2026.html"]);
  expect(out.summary).toEqual({ requested: 1, ok: 1, failed: 0 });
  expect(out.results[0]).toMatchObject({ slug: "ssc-cgl-2026", status: "ok", versionId: 77 });
  expect(ownership.assertStandaloneMutable).toHaveBeenCalledWith(expect.objectContaining({ id: 3 }), "regenerate");
  expect(ownership.lockStandaloneMutable).toHaveBeenCalledWith(conn, 3, "regenerate");
  expect(conn.beginTransaction.mock.invocationCallOrder[0]).toBeLessThan(ownership.lockStandaloneMutable.mock.invocationCallOrder[0]);
  expect(ownership.lockStandaloneMutable.mock.invocationCallOrder[0]).toBeLessThan(publishTransaction.snapshotPageBeforeUpdate.mock.invocationCallOrder[0]);
  expect(publishTransaction.snapshotPageBeforeUpdate).toHaveBeenCalledWith(
    conn,
    expect.objectContaining({ previousRow: expect.objectContaining({ id: 3, content: "<old/>" }), required: true, reason: "pre_regenerate", actor: "admin" })
  );
  expect(pageRepository.replaceStandalonePageContentIfUnchanged).toHaveBeenCalledWith(3, "<old/>", "<html>ssc-cgl-2026</html>", conn);
  expect(publishTransaction.snapshotPageBeforeUpdate.mock.invocationCallOrder[0]).toBeLessThan(
    pageRepository.replaceStandalonePageContentIfUnchanged.mock.invocationCallOrder[0]
  );
  expect(pageRepository.replaceStandalonePageContentIfUnchanged.mock.invocationCallOrder[0]).toBeLessThan(pipeline.writeJobHtmlFileAtomic.mock.invocationCallOrder[0]);
  expect(pipeline.writeJobHtmlFileAtomic.mock.invocationCallOrder[0]).toBeLessThan(conn.commit.mock.invocationCallOrder[0]);
  expect(pipeline.writeJobHtmlFileAtomic).toHaveBeenCalledWith("ssc-cgl-2026", "<html>ssc-cgl-2026</html>");
  expect(conn.release).toHaveBeenCalledTimes(1);
  expect(invalidatePageCaches).toHaveBeenCalledWith(["ssc-cgl-2026"]);
});

test("a recruitment page is refused by the ownership check: nothing is built, snapshotted or written", async () => {
  ownership.assertStandaloneMutable.mockRejectedValue(
    Object.assign(new Error("managed in Recruitment Details"), {
      statusCode: 409,
      code: "recruitment_page_managed_in_recruitment",
      recruitmentId: 7,
      recruitmentDetailHref: "/admin/recruitments?recruitment_id=7#canonicalPageLifecycle"
    })
  );
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "failed", reason: "recruitment_page", recruitmentId: 7 });
  expect(pipeline.buildJobHtml).not.toHaveBeenCalled();
  expect(db.getConnection).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
});

test("an unbound page with recruitment history waits for review", async () => {
  ownership.assertStandaloneMutable.mockRejectedValue(Object.assign(new Error("review"), { statusCode: 409, code: "page_classification_review_required" }));
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "failed", reason: "classification_review_required" });
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
});

test("a page bound to a recruitment after the check is refused under the row lock (rolled back)", async () => {
  lockedRow = { ...PAGE, recruitment_id: 7 };
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "failed", reason: "recruitment_page", recruitmentId: 7 });
  expect(conn.rollback).toHaveBeenCalled();
  expect(conn.commit).not.toHaveBeenCalled();
  expect(publishTransaction.snapshotPageBeforeUpdate).not.toHaveBeenCalled();
  expect(pageRepository.replaceStandalonePageContentIfUnchanged).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
});

test.each([
  ["recruitment history recorded meanwhile (former recruitment)", "page_classification_review_required", "classification_review_required"],
  ["history unreadable / classification uncertain under the lock", "page_ownership_unavailable", "ownership_unavailable"],
  ["page deleted meanwhile", "page_not_found", "not_found"],
  ["an unknown refusal", "something_else", "ownership_unavailable"]
])("%s → refused under the row lock, nothing snapshotted, swapped or written", async (_label, code, reason) => {
  refuseUnderLock(code);
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "failed", reason });
  expect(conn.rollback).toHaveBeenCalled();
  expect(conn.commit).not.toHaveBeenCalled();
  expect(publishTransaction.snapshotPageBeforeUpdate).not.toHaveBeenCalled();
  expect(pageRepository.replaceStandalonePageContentIfUnchanged).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
  expect(conn.release).toHaveBeenCalledTimes(1);
});

test("a deadlock / lock wait timeout while taking the ownership locks → page_busy, nothing written", async () => {
  for (const code of ["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"]) {
    jest.clearAllMocks();
    db.getConnection.mockResolvedValue(conn);
    refuseUnderLock(code);
    const out = await run(["ssc-cgl-2026"]);
    expect(out.results[0]).toMatchObject({ status: "failed", reason: "page_busy" });
    expect(out.results[0]).not.toHaveProperty("retryable");
    expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
    // A deadlock is retried a bounded number of times (fresh transaction each); a lock wait timeout is not.
    expect(conn.beginTransaction).toHaveBeenCalledTimes(code === "ER_LOCK_DEADLOCK" ? 3 : 1);
  }
});

test("a deadlock followed by a clean attempt regenerates the page once", async () => {
  ownership.lockStandaloneMutable.mockRejectedValueOnce(Object.assign(new Error("deadlock"), { code: "ER_LOCK_DEADLOCK" }));
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "ok" });
  expect(conn.beginTransaction).toHaveBeenCalledTimes(2);
  expect(conn.commit).toHaveBeenCalledTimes(1);
  expect(pipeline.writeJobHtmlFileAtomic).toHaveBeenCalledTimes(1);
});

test("a renamed or trashed row under the lock is not regenerated", async () => {
  lockedRow = { ...PAGE, slug: "renamed-meanwhile" };
  expect((await run(["ssc-cgl-2026"])).results[0]).toMatchObject({ status: "failed", reason: "page_changed" });
  lockedRow = { ...PAGE, deleted: 1 };
  expect((await run(["ssc-cgl-2026"])).results[0]).toMatchObject({ status: "failed", reason: "not_found" });
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
  expect(conn.commit).not.toHaveBeenCalled();
});

test("a page published meanwhile is reported, and neither row nor file is overwritten", async () => {
  lockedRow = { ...PAGE, content: "<published-meanwhile/>" };
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "failed", reason: "page_changed" });
  expect(publishTransaction.snapshotPageBeforeUpdate).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
});

test("a compare-and-swap miss rolls the snapshot back and reports the page as changed", async () => {
  pageRepository.replaceStandalonePageContentIfUnchanged.mockResolvedValue(false);
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "failed", reason: "page_changed" });
  expect(conn.rollback).toHaveBeenCalled();
  expect(conn.commit).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
});

test("without the page version store nothing is overwritten", async () => {
  publishTransaction.snapshotPageBeforeUpdate.mockRejectedValue(Object.assign(new Error("store missing"), { statusCode: 503, code: "page_version_store_unavailable" }));
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "failed", reason: "version_store_unavailable" });
  expect(conn.rollback).toHaveBeenCalled();
  expect(pageRepository.replaceStandalonePageContentIfUnchanged).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
});

test("a failed file write rolls the row back (row and file keep the old HTML) and is reported", async () => {
  pipeline.writeJobHtmlFileAtomic.mockRejectedValueOnce(new Error("EACCES"));
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "failed", reason: "html_write_failed", recovery: "html-recovery" });
  expect(out.summary.failed).toBe(1);
  expect(conn.rollback).toHaveBeenCalled();
  expect(conn.commit).not.toHaveBeenCalled();
});

test("a commit failure after the file write puts the file back to the HTML the row still holds", async () => {
  conn.commit.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "PROTOCOL_CONNECTION_LOST" }));
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "failed", reason: "commit_failed", recovery: "html-recovery" });
  expect(pipeline.writeJobHtmlFileAtomic.mock.calls).toEqual([
    ["ssc-cgl-2026", "<html>ssc-cgl-2026</html>"],
    ["ssc-cgl-2026", "<old/>"]
  ]);
  expect(invalidatePageCaches).not.toHaveBeenCalled();
});

test("unchanged HTML is not snapshotted or swapped, but the file is rewritten only under the locked ownership re-check", async () => {
  pageRepository.findRowBySlug.mockResolvedValue({ ...PAGE, content: "<html>ssc-cgl-2026</html>" });
  lockedRow = { ...PAGE, content: "<html>ssc-cgl-2026</html>" };
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "ok" });
  expect(ownership.lockStandaloneMutable).toHaveBeenCalledWith(conn, 3, "regenerate");
  expect(publishTransaction.snapshotPageBeforeUpdate).not.toHaveBeenCalled();
  expect(pageRepository.replaceStandalonePageContentIfUnchanged).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).toHaveBeenCalledTimes(1);
  expect(pipeline.writeJobHtmlFileAtomic.mock.invocationCallOrder[0]).toBeLessThan(conn.commit.mock.invocationCallOrder[0]);
});

test("unchanged HTML on a page that lost its standalone status under the lock → the file is not rewritten", async () => {
  pageRepository.findRowBySlug.mockResolvedValue({ ...PAGE, content: "<html>ssc-cgl-2026</html>" });
  refuseUnderLock("page_classification_review_required");
  const out = await run(["ssc-cgl-2026"]);
  expect(out.results[0]).toMatchObject({ status: "failed", reason: "classification_review_required" });
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
});

test("trashed pages and unsafe stored slugs are not regenerated", async () => {
  pageRepository.findRowBySlug.mockResolvedValueOnce({ ...PAGE, deleted: 1 });
  pageRepository.findRowBySlug.mockResolvedValueOnce({ ...PAGE, slug: "../bad" });
  const out = await run(["a-page", "b-page"]);
  expect(out.results.map((r) => r.reason)).toEqual(["not_found", "page_slug_unsafe"]);
  expect(pageRepository.replaceStandalonePageContentIfUnchanged).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
});

test("compare-and-swap SQL only touches a live standalone row that still holds the content that was read", async () => {
  const query = jest.fn(async () => [{ affectedRows: 0 }]);
  const real = jest.requireActual("../server/repositories/page.repository");
  // The unconditional variant (no ownership condition) is gone; only the standalone CAS exists.
  expect(real.replaceLivePageContentIfUnchanged).toBeUndefined();
  expect(await real.replaceStandalonePageContentIfUnchanged(3, "<old/>", "<new/>", { query })).toBe(false);
  expect(query.mock.calls[0][0]).toMatch(/WHERE id = \? AND deleted = 0 AND recruitment_id IS NULL AND content <=> \?/);
  expect(query.mock.calls[0][1]).toEqual(["<new/>", 3, "<old/>"]);
});
