"use strict";

/**
 * Recruitment Manager — server-side page ownership.
 *   - classification: recruitment / orphan / former recruitment / standalone / legacy / unresolved
 *     (never "standalone" just because pages.recruitment_id IS NULL)
 *   - Standalone APIs (Trash, Restore, Permanent delete) refuse recruitment-managed pages
 *   - Standalone Restore returns the stored published HTML (no regeneration)
 * No MySQL, no files: repositories, pipeline and side effects are mocked.
 */

jest.mock("../server/repositories/pageOwnership.repository", () => ({
  findRecruitmentsByIds: jest.fn(),
  findRecruitmentHistoryEvidence: jest.fn(),
  findStandaloneDecisions: jest.fn(),
  classificationStoreReady: jest.fn(),
  recruitmentHistoryExistsSql: jest.fn(async () => "(1 = 0)"),
  standaloneDecisionSql: jest.fn(async () => null),
  insertStandaloneDecision: jest.fn(),
  lockPageById: jest.fn()
}));
jest.mock("../server/repositories/page.repository", () => ({
  findRowBySlug: jest.fn(),
  softDeleteStandaloneById: jest.fn(),
  restoreStandalonePageById: jest.fn(),
  hardDeleteStandaloneById: jest.fn(),
  countTrashPagesAdmin: jest.fn(async () => 0),
  selectTrashPagesAdmin: jest.fn(async () => [])
}));
jest.mock("../generator/pipeline/generatePage", () => ({
  buildJobHtml: jest.fn(async ({ slug }) => `<html>rebuilt ${slug}</html>`),
  writeJobHtmlFileAtomic: jest.fn(async () => ({})),
  htmlSha256: jest.fn(() => "sha"),
  JOBS_DIR: "/tmp/ssi-test-jobs"
}));
jest.mock("../server/services/recruitmentPublishTransaction.service", () => ({ snapshotPageBeforeUpdate: jest.fn(async () => ({ skipped: false, versionId: 501 })) }));
jest.mock("../server/services/file.service", () => ({ unlink: jest.fn(async () => {}), writeFile: jest.fn(async () => {}) }));
jest.mock("../server/services/cache.services", () => ({ invalidatePageCaches: jest.fn(async () => {}) }));
jest.mock("../server/services/adminActivity.service", () => ({
  recordActivity: jest.fn(async () => {}),
  listActivity: jest.fn(),
  countActivity: jest.fn()
}));
jest.mock("../server/services/relatedPages.service", () => ({ getRelatedPagesForSlug: jest.fn(async () => []) }));
jest.mock("../server/lib/relatedJobsEmbed", () => ({ embedRelatedJobsInJobHtml: (html) => html }));
jest.mock("../server/lib/sitemapGenerator", () => ({ writeSitemapFile: jest.fn(async () => {}) }));
jest.mock("../server/services/queue/siteQueue", () => ({ siteCheckQueue: { getJobCounts: jest.fn(async () => ({})) } }));
jest.mock("../server/services/updates/telegramNotifier", () => ({ canSendTelegram: () => false }));
jest.mock("../server/services/updates/updates.repository", () => ({ fetchSites: jest.fn(async () => []) }));
jest.mock("../server/config/db", () => ({ query: jest.fn(), getConnection: jest.fn() }));

const db = require("../server/config/db");
const ownershipRepo = require("../server/repositories/pageOwnership.repository");
const pageRepository = require("../server/repositories/page.repository");
const pipeline = require("../generator/pipeline/generatePage");
const fileService = require("../server/services/file.service");
const publishTransaction = require("../server/services/recruitmentPublishTransaction.service");
const ownership = require("../server/services/pageOwnership.service");
const controller = require("../server/controllers/admin/page.controller");

const LIVE_STANDALONE = { id: 11, slug: "board-exam-calendar", recruitment_id: null, recruitment_event_id: null, deleted: 0, content: "<html>stored</html>" };
const RECRUITMENT_PAGE = { id: 21, slug: "ssc-cgl-2026", recruitment_id: 7, recruitment_event_id: 70, deleted: 0, content: "<html>combined</html>" };

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => ((res.statusCode = c), res));
  res.json = jest.fn((b) => ((res.body = b), res));
  return res;
}

const req = (params, extra = {}) => ({ params, query: {}, body: {}, user: { username: "admin" }, headers: {}, ip: "127.0.0.1", id: "req-1", ...extra });

function evidence(byPage = {}, unavailable = []) {
  ownershipRepo.findRecruitmentHistoryEvidence.mockResolvedValue({ byPage: new Map(Object.entries(byPage).map(([k, v]) => [Number(k), v])), unavailable });
}

// Trash / Restore schedule a sitemap refresh with setImmediate; let it run while the mocks exist.
afterEach(() => new Promise((resolve) => setImmediate(resolve)));

let conn;
/** The row the page row lock returns (defaults to what the pre-check read). */
let lockedRow;

beforeEach(() => {
  jest.clearAllMocks();
  ownershipRepo.findRecruitmentsByIds.mockResolvedValue(new Map([[7, { id: 7, title: "SSC CGL 2026" }]]));
  evidence();
  ownershipRepo.findStandaloneDecisions.mockResolvedValue({ ready: false, byPage: new Map() });
  ownershipRepo.classificationStoreReady.mockResolvedValue(false);
  lockedRow = null;
  conn = {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    query: jest.fn(async () => [{ affectedRows: 1 }])
  };
  db.getConnection.mockResolvedValue(conn);
  ownershipRepo.lockPageById.mockImplementation(async () => (lockedRow ? { ...lockedRow } : null));
});

/** The page as the pre-check reads it and (unless `locked` differs) as the row lock returns it. */
function page(row, locked = row) {
  pageRepository.findRowBySlug.mockResolvedValue({ ...row });
  lockedRow = locked;
}

describe("classification — never standalone just because recruitment_id IS NULL", () => {
  test("bound to an existing recruitment → recruitment page, managed only in Recruitment Details", async () => {
    const own = await ownership.classifyPageRow(RECRUITMENT_PAGE);
    expect(own).toMatchObject({ classification: "recruitment", managedIn: "recruitment", standaloneMutable: false, recruitmentId: 7, recruitmentTitle: "SSC CGL 2026" });
    expect(own.recruitmentDetailHref).toBe("/admin/recruitments?recruitment_id=7#canonicalPageLifecycle");
  });

  test("bound to a recruitment that no longer exists → orphan, still recruitment-managed (locked)", async () => {
    ownershipRepo.findRecruitmentsByIds.mockResolvedValue(new Map());
    expect(await ownership.classifyPageRow(RECRUITMENT_PAGE)).toMatchObject({ classification: "recruitment_orphan", standaloneMutable: false });
  });

  test("an unreadable recruitments table keeps a bound page recruitment-managed", async () => {
    ownershipRepo.findRecruitmentsByIds.mockRejectedValue(new Error("db down"));
    expect(await ownership.classifyPageRow(RECRUITMENT_PAGE)).toMatchObject({ classification: "recruitment", standaloneMutable: false });
  });

  test("unbound with recruitment history (versions, drafts, workspaces, audit) → former recruitment (locked)", async () => {
    evidence({ 11: [{ source: "page_version", recruitmentId: 7, count: 2 }, { source: "association_audit", recruitmentId: 7 }] });
    const own = await ownership.classifyPageRow(LIVE_STANDALONE);
    expect(own).toMatchObject({ classification: "former_recruitment", managedIn: "review", standaloneMutable: false, formerRecruitmentIds: [7] });
    expect(own.historySources).toEqual({ page_version: 2, association_audit: 1 });
  });

  test("unbound without any history and without a decision → legacy (unclassified), not 'standalone'", async () => {
    const own = await ownership.classifyPageRow(LIVE_STANDALONE);
    expect(own).toMatchObject({ classification: "legacy_unclassified", managedIn: "standalone", standaloneMutable: true });
  });

  test("a recorded human decision makes it standalone (also with old history)", async () => {
    evidence({ 11: [{ source: "page_version", recruitmentId: 7 }] });
    ownershipRepo.findStandaloneDecisions.mockResolvedValue({ ready: true, byPage: new Map([[11, { classification: "standalone", decidedBy: "admin", historyWatermark: { page_version: 1 } }]]) });
    expect(await ownership.classifyPageRow(LIVE_STANDALONE)).toMatchObject({ classification: "standalone", standaloneMutable: true });
  });

  test("a decision is superseded by recruitment history recorded after it (re-bind + unbind) → former recruitment again", async () => {
    evidence({ 11: [{ source: "page_version", recruitmentId: 7 }, { source: "association_audit", recruitmentId: 9 }, { source: "association_audit", recruitmentId: 9 }] });
    ownershipRepo.findStandaloneDecisions.mockResolvedValue({ ready: true, byPage: new Map([[11, { classification: "standalone", decidedBy: "admin", historyWatermark: { page_version: 1 } }]]) });
    const own = await ownership.classifyPageRow(LIVE_STANDALONE);
    expect(own).toMatchObject({ classification: "former_recruitment", standaloneMutable: false, standaloneDecisionSuperseded: true, formerRecruitmentIds: [7, 9] });
    expect(ownership.standaloneRefusal(own, "trash").message).toMatch(/superseded by a later recruitment bind/);
  });

  test("a decision never hides unreadable history (unresolved, not standalone)", async () => {
    evidence({}, ["generator_drafts"]);
    ownershipRepo.findStandaloneDecisions.mockResolvedValue({ ready: true, byPage: new Map([[11, { classification: "standalone", decidedBy: "admin", historyWatermark: {} }]]) });
    expect(await ownership.classifyPageRow(LIVE_STANDALONE)).toMatchObject({ classification: "unresolved", standaloneMutable: false });
  });

  test("history that cannot be read → unresolved (fail closed)", async () => {
    evidence({}, ["page_versions"]);
    expect(await ownership.classifyPageRow(LIVE_STANDALONE)).toMatchObject({ classification: "unresolved", standaloneMutable: false });
    const refusal = ownership.standaloneRefusal(await ownership.classifyPageRow(LIVE_STANDALONE), "trash");
    expect(refusal).toMatchObject({ statusCode: 503, code: "page_ownership_unavailable" });
  });

  test("Confirm as Standalone needs the pending migration (503 until approved and applied)", async () => {
    await expect(ownership.confirmStandalone({ slug: "x", reason: "Exam calendar page, not a recruitment", confirm: true, audit: { actor: "admin" } })).rejects.toMatchObject({
      statusCode: 503,
      code: "page_classification_store_unavailable"
    });
    expect(ownershipRepo.insertStandaloneDecision).not.toHaveBeenCalled();
  });
});

describe("Standalone APIs refuse recruitment pages on the server (locked transaction)", () => {
  test("Move to Trash: recruitment page → 409, nothing changed, no write transaction", async () => {
    page({ ...RECRUITMENT_PAGE });
    const res = mockRes();
    await controller.deletePage(req({ slug: RECRUITMENT_PAGE.slug }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "recruitment_page_managed_in_recruitment", recruitmentId: 7 });
    expect(pageRepository.softDeleteStandaloneById).not.toHaveBeenCalled();
    expect(db.getConnection).not.toHaveBeenCalled();
    expect(fileService.unlink).not.toHaveBeenCalled();
  });

  test("Move to Trash: former-recruitment page → 409 review required", async () => {
    page({ ...LIVE_STANDALONE });
    evidence({ 11: [{ source: "published_draft", recruitmentId: 7 }] });
    const res = mockRes();
    await controller.deletePage(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "page_classification_review_required", formerRecruitmentIds: [7] });
    expect(pageRepository.softDeleteStandaloneById).not.toHaveBeenCalled();
  });

  test("Move to Trash: legacy standalone page — locked classification, ownership-conditioned UPDATE, file removed before commit", async () => {
    page({ ...LIVE_STANDALONE });
    pageRepository.softDeleteStandaloneById.mockResolvedValue({ affectedRows: 1 });
    const res = mockRes();
    await controller.deletePage(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(200);
    expect(ownershipRepo.lockPageById).toHaveBeenCalledWith(conn, 11);
    expect(ownershipRepo.findRecruitmentHistoryEvidence).toHaveBeenCalledWith([11], conn, { forWrite: true });
    expect(pageRepository.softDeleteStandaloneById).toHaveBeenCalledWith(11, conn);
    expect(fileService.unlink).toHaveBeenCalledWith(expect.stringMatching(/board-exam-calendar\.html$/));
    expect(conn.beginTransaction.mock.invocationCallOrder[0]).toBeLessThan(ownershipRepo.lockPageById.mock.invocationCallOrder[0]);
    expect(pageRepository.softDeleteStandaloneById.mock.invocationCallOrder[0]).toBeLessThan(fileService.unlink.mock.invocationCallOrder[0]);
    expect(fileService.unlink.mock.invocationCallOrder[0]).toBeLessThan(conn.commit.mock.invocationCallOrder[0]);
  });

  test("Move to Trash: bound between the pre-check and the row lock → refused under the lock, nothing written", async () => {
    page({ ...LIVE_STANDALONE }, { ...LIVE_STANDALONE, recruitment_id: 7, recruitment_event_id: 70 });
    const res = mockRes();
    await controller.deletePage(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("recruitment_page_managed_in_recruitment");
    expect(pageRepository.softDeleteStandaloneById).not.toHaveBeenCalled();
    expect(fileService.unlink).not.toHaveBeenCalled();
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
  });

  test("Move to Trash: history recorded between the pre-check and the row lock (bind + unbind) → refused under the lock", async () => {
    page({ ...LIVE_STANDALONE });
    ownershipRepo.findRecruitmentHistoryEvidence.mockImplementation(async (ids, executor, opts) => ({
      byPage: new Map(opts && opts.forWrite ? [[11, [{ source: "association_audit", recruitmentId: 7 }]]] : []),
      unavailable: []
    }));
    const res = mockRes();
    await controller.deletePage(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("page_classification_review_required");
    expect(pageRepository.softDeleteStandaloneById).not.toHaveBeenCalled();
    expect(fileService.unlink).not.toHaveBeenCalled();
  });

  test("Move to Trash: the public file cannot be removed → rolled back, the page stays live", async () => {
    page({ ...LIVE_STANDALONE });
    pageRepository.softDeleteStandaloneById.mockResolvedValue({ affectedRows: 1 });
    fileService.unlink.mockRejectedValueOnce(Object.assign(new Error("EPERM"), { code: "EPERM" }));
    const res = mockRes();
    await controller.deletePage(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe("page_html_file_failed");
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
  });

  test("Move to Trash: the commit fails after the file was removed → the file is put back from the row", async () => {
    page({ ...LIVE_STANDALONE });
    pageRepository.softDeleteStandaloneById.mockResolvedValue({ affectedRows: 1 });
    conn.commit.mockRejectedValueOnce(new Error("connection lost"));
    const res = mockRes();
    await controller.deletePage(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe("page_commit_failed");
    expect(pipeline.writeJobHtmlFileAtomic).toHaveBeenCalledWith(LIVE_STANDALONE.slug, "<html>stored</html>");
  });

  test("a deadlock is retried; a lock wait timeout answers page_busy with nothing changed", async () => {
    page({ ...LIVE_STANDALONE });
    pageRepository.softDeleteStandaloneById.mockResolvedValue({ affectedRows: 1 });
    ownershipRepo.lockPageById.mockRejectedValueOnce(Object.assign(new Error("deadlock"), { code: "ER_LOCK_DEADLOCK" }));
    const res = mockRes();
    await controller.deletePage(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(200);
    expect(db.getConnection).toHaveBeenCalledTimes(2);

    jest.clearAllMocks();
    db.getConnection.mockResolvedValue(conn);
    page({ ...LIVE_STANDALONE });
    ownershipRepo.lockPageById.mockRejectedValue(Object.assign(new Error("timeout"), { code: "ER_LOCK_WAIT_TIMEOUT" }));
    const busy = mockRes();
    await controller.deletePage(req({ slug: LIVE_STANDALONE.slug }), busy);
    expect(busy.statusCode).toBe(409);
    expect(busy.body.code).toBe("page_busy");
    expect(db.getConnection).toHaveBeenCalledTimes(1);
    expect(pageRepository.softDeleteStandaloneById).not.toHaveBeenCalled();
  });

  test("Restore: a recruitment page in Trash is refused (restored only from Recruitment Details)", async () => {
    page({ ...RECRUITMENT_PAGE, deleted: 1 });
    const res = mockRes();
    await controller.restorePage(req({ slug: RECRUITMENT_PAGE.slug }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("recruitment_page_managed_in_recruitment");
    expect(pageRepository.restoreStandalonePageById).not.toHaveBeenCalled();
    expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
  });

  test("Restore: a standalone page returns with its stored published HTML — nothing is regenerated; file written before commit", async () => {
    page({ ...LIVE_STANDALONE, deleted: 1 });
    pageRepository.restoreStandalonePageById.mockResolvedValue({ affectedRows: 1 });
    const res = mockRes();
    await controller.restorePage(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({ htmlSource: "stored_published_html", htmlWritten: true });
    expect(pipeline.buildJobHtml).not.toHaveBeenCalled();
    expect(pageRepository.restoreStandalonePageById).toHaveBeenCalledWith(11, { content: null }, conn);
    expect(pipeline.writeJobHtmlFileAtomic).toHaveBeenCalledWith(LIVE_STANDALONE.slug, "<html>stored</html>");
    expect(pipeline.writeJobHtmlFileAtomic.mock.invocationCallOrder[0]).toBeLessThan(conn.commit.mock.invocationCallOrder[0]);
  });

  test("Restore: the file cannot be written → rolled back, the page stays in Trash", async () => {
    page({ ...LIVE_STANDALONE, deleted: 1 });
    pageRepository.restoreStandalonePageById.mockResolvedValue({ affectedRows: 1 });
    pipeline.writeJobHtmlFileAtomic.mockRejectedValueOnce(new Error("disk full"));
    const res = mockRes();
    await controller.restorePage(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe("page_html_file_failed");
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
  });

  test("Restore: only a row without stored HTML is rebuilt from its source text", async () => {
    page({ ...LIVE_STANDALONE, deleted: 1, content: "" });
    pageRepository.restoreStandalonePageById.mockResolvedValue({ affectedRows: 1 });
    const res = mockRes();
    await controller.restorePage(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.body.data.htmlSource).toBe("rebuilt_from_source_text");
    expect(pageRepository.restoreStandalonePageById).toHaveBeenCalledWith(11, { content: `<html>rebuilt ${LIVE_STANDALONE.slug}</html>` }, conn);
  });

  test("Restore: a live page is not 'restored' (409, no regeneration)", async () => {
    page({ ...LIVE_STANDALONE });
    const res = mockRes();
    await controller.restorePage(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("page_not_in_trash");
    expect(pipeline.buildJobHtml).not.toHaveBeenCalled();
  });

  test("Permanent delete: a recruitment page in Trash is never deleted from Standalone Pages", async () => {
    page({ ...RECRUITMENT_PAGE, deleted: 1 });
    const res = mockRes();
    await controller.permanentDelete(req({ slug: RECRUITMENT_PAGE.slug }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("recruitment_page_managed_in_recruitment");
    expect(pageRepository.hardDeleteStandaloneById).not.toHaveBeenCalled();
  });

  test("Permanent delete: Trash-only; the last HTML is kept as a page version and the delete is audited in the same transaction", async () => {
    page({ ...LIVE_STANDALONE });
    const res = mockRes();
    await controller.permanentDelete(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("page_not_in_trash");

    page({ ...LIVE_STANDALONE, deleted: 1 });
    pageRepository.hardDeleteStandaloneById.mockResolvedValue({ affectedRows: 1 });
    const ok = mockRes();
    await controller.permanentDelete(req({ slug: LIVE_STANDALONE.slug }), ok);
    expect(ok.statusCode).toBe(200);
    expect(publishTransaction.snapshotPageBeforeUpdate).toHaveBeenCalledWith(conn, expect.objectContaining({ required: true, reason: "pre_permanent_delete", actor: "admin" }));
    const audit = conn.query.mock.calls.find(([sql]) => /INSERT INTO automation_audit_log/.test(sql));
    expect(audit[1]).toEqual(expect.arrayContaining(["admin", "page", 11, "page.standalone.permanent_delete"]));
    expect(pageRepository.hardDeleteStandaloneById).toHaveBeenCalledWith(11, conn);
    expect(publishTransaction.snapshotPageBeforeUpdate.mock.invocationCallOrder[0]).toBeLessThan(pageRepository.hardDeleteStandaloneById.mock.invocationCallOrder[0]);
  });

  test("Permanent delete: without the version store nothing is deleted (503)", async () => {
    page({ ...LIVE_STANDALONE, deleted: 1 });
    publishTransaction.snapshotPageBeforeUpdate.mockRejectedValueOnce(Object.assign(new Error("no store"), { code: "page_version_store_unavailable" }));
    const res = mockRes();
    await controller.permanentDelete(req({ slug: LIVE_STANDALONE.slug }), res);
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe("version_store_unavailable");
    expect(pageRepository.hardDeleteStandaloneById).not.toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
  });

  test("Trash list carries ownership, so a trashed recruitment page is shown as that recruitment's page", async () => {
    pageRepository.countTrashPagesAdmin.mockResolvedValue(1);
    pageRepository.selectTrashPagesAdmin.mockResolvedValue([{ ...RECRUITMENT_PAGE, deleted: 1 }]);
    const res = mockRes();
    await controller.getTrashPages(req({}, { query: { scope: "recruitment" } }), res);
    expect(pageRepository.selectTrashPagesAdmin).toHaveBeenCalledWith(expect.objectContaining({ scope: "recruitment" }));
    expect(res.body.data[0].ownership).toMatchObject({ classification: "recruitment", recruitmentId: 7, managedIn: "recruitment" });
  });
});

describe("conditional SQL of the standalone writes", () => {
  test("every standalone write carries recruitment_id IS NULL", async () => {
    const real = jest.requireActual("../server/repositories/page.repository");
    const query = jest.fn(async () => [{ affectedRows: 0 }]);
    await real.softDeleteStandaloneById(1, { query });
    await real.restoreStandalonePageById(1, {}, { query });
    await real.restoreStandalonePageById(1, { content: "<x/>" }, { query });
    await real.hardDeleteStandaloneById(1, { query });
    for (const [sql] of query.mock.calls) expect(sql).toMatch(/WHERE id = \?.*recruitment_id IS NULL/s);
    expect(query.mock.calls[0][0]).toMatch(/deleted = 0/);
    expect(query.mock.calls[3][0]).toMatch(/deleted = 1/);
  });

  test("no unconditional Trash / restore / delete / content writer for pages is exported", () => {
    const real = jest.requireActual("../server/repositories/page.repository");
    for (const name of ["softDeleteBySlug", "restoreBySlug", "updateRestoredPageContent", "replaceLivePageContentIfUnchanged", "hardDeleteBySlug", "softDeleteStandaloneBySlug", "hardDeleteStandaloneBySlug"]) {
      expect(real[name]).toBeUndefined();
    }
  });

  test("recruitment Take Offline / Restore SQL is pinned to the page and its recruitment", async () => {
    const real = jest.requireActual("../server/repositories/page.repository");
    const conn = { query: jest.fn(async () => [{ affectedRows: 1 }]) };
    await real.takeRecruitmentPageOffline(conn, 21, 7);
    await real.restoreRecruitmentPage(conn, 21, 7);
    expect(conn.query.mock.calls[0][0]).toMatch(/WHERE id = \? AND recruitment_id = \? AND deleted = 0/);
    expect(conn.query.mock.calls[1][0]).toMatch(/WHERE id = \? AND recruitment_id = \? AND deleted = 1/);
    for (const [sql] of conn.query.mock.calls) expect(sql).not.toMatch(/content|slug =|recruitment_event_id/);
  });
});
