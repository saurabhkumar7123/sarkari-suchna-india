"use strict";

/**
 * Locking / sequencing primitives behind the hardening (mocked DB; no MySQL):
 *  - Template Builder per-PDF draft-creation lock (MySQL GET_LOCK) and locked reads.
 *  - generator_drafts locked read + in-transaction mark-published.
 *  - finalizeLifecyclePublish does not re-mark a draft already marked inside the page transaction.
 */

jest.mock("../server/config/db", () => ({ getConnection: jest.fn(), query: jest.fn() }));
jest.mock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const db = require("../server/config/db");
const tbRepo = require("../server/repositories/templateBuilder.repository");
const draftRepo = require("../server/repositories/generatorDraft.repository");

function lockConn(getLockResult, { releaseFails = false } = {}) {
  return {
    query: jest.fn(async (sql) => {
      if (/GET_LOCK/.test(sql)) return [[{ ok: getLockResult }]];
      if (/RELEASE_LOCK/.test(sql)) {
        if (releaseFails) throw new Error("gone");
        return [[{ ok: 1 }]];
      }
      return [[]];
    }),
    release: jest.fn(),
    destroy: jest.fn()
  };
}

beforeEach(() => jest.clearAllMocks());

describe("withDraftCreationLock", () => {
  test("acquires a per-PDF named lock, runs the work, releases it", async () => {
    const conn = lockConn(1);
    db.getConnection.mockResolvedValue(conn);
    const sha = "ab".repeat(32);
    const out = await tbRepo.withDraftCreationLock(sha, async () => "done");
    expect(out).toBe("done");
    const [getSql, getArgs] = conn.query.mock.calls[0];
    expect(getSql).toMatch(/GET_LOCK\(\?, \?\)/);
    expect(getArgs[0]).toBe(`ssi_tb_draft:${sha.slice(0, 48)}`);
    expect(getArgs[0].length).toBeLessThanOrEqual(64);
    expect(conn.query.mock.calls[1][0]).toMatch(/RELEASE_LOCK/);
    expect(conn.release).toHaveBeenCalled();
  });

  test("lock not acquired → 409 IN_PROGRESS, work never runs", async () => {
    const conn = lockConn(0);
    db.getConnection.mockResolvedValue(conn);
    const work = jest.fn();
    await expect(tbRepo.withDraftCreationLock("cd".repeat(32), work)).rejects.toMatchObject({
      statusCode: 409,
      code: "IN_PROGRESS"
    });
    expect(work).not.toHaveBeenCalled();
    expect(conn.query.mock.calls.some(([sql]) => /RELEASE_LOCK/.test(sql))).toBe(false);
    expect(conn.release).toHaveBeenCalled();
  });

  test("lock is released when the work throws", async () => {
    const conn = lockConn(1);
    db.getConnection.mockResolvedValue(conn);
    await expect(tbRepo.withDraftCreationLock("ef".repeat(32), async () => { throw new Error("x"); })).rejects.toThrow("x");
    expect(conn.query.mock.calls[1][0]).toMatch(/RELEASE_LOCK/);
  });

  test("if RELEASE_LOCK fails the connection is destroyed, never returned to the pool holding the lock", async () => {
    const conn = lockConn(1, { releaseFails: true });
    db.getConnection.mockResolvedValue(conn);
    await tbRepo.withDraftCreationLock("01".repeat(32), async () => "ok");
    expect(conn.destroy).toHaveBeenCalled();
    expect(conn.release).not.toHaveBeenCalled();
  });
});

describe("locked reads and in-transaction writes use the caller's connection", () => {
  test("lockRun issues SELECT … FOR UPDATE on the transaction connection", async () => {
    const conn = { query: jest.fn(async () => [[{ id: 5, purpose: "generator_preview", status: "draft_created", revision: 3, sample_sha256: "x" }]]) };
    const run = await tbRepo.lockRun(conn, 5);
    expect(conn.query.mock.calls[0][0]).toMatch(/FOR UPDATE/);
    expect(db.query).not.toHaveBeenCalled();
    expect(run).toMatchObject({ id: 5, revision: 3 });
  });

  test("updateRunResult with a connection writes through it", async () => {
    const conn = { query: jest.fn(async () => [{ affectedRows: 1 }]) };
    const ok = await tbRepo.updateRunResult(5, { result: {}, corrections: {} }, 3, ["draft_created"], conn);
    expect(ok).toBe(true);
    expect(conn.query).toHaveBeenCalledTimes(1);
    expect(db.query).not.toHaveBeenCalled();
  });

  test("generator draft locked read + mark-published go through the transaction connection", async () => {
    db.query.mockResolvedValue([[{ COLUMN_NAME: "recruitment_id" }, { COLUMN_NAME: "recruitment_event_id" }]]);
    const conn = {
      query: jest.fn(async (sql) =>
        /FOR UPDATE/.test(sql)
          ? [[{ id: 7, status: "draft", payload: "{\"title\":\"t\"}", recruitment_id: 41, recruitment_event_id: null }]]
          : [{ affectedRows: 1 }]
      )
    };
    const row = await draftRepo.findByIdForUpdate(conn, 7);
    expect(row).toMatchObject({ id: 7, recruitment_id: 41, payload: { title: "t" } });
    expect(row.payloadInvalid).toBeUndefined();
    expect(await draftRepo.markPublished(7, { publishedSlug: "s", publishedPageId: 9 }, conn)).toBe(true);
    expect(conn.query.mock.calls[1][0]).toMatch(/UPDATE generator_drafts[\s\S]*status = 'published'[\s\S]*status = 'draft'/);
  });
});

describe("finalizeLifecyclePublish after an in-transaction mark", () => {
  test("reloads the draft instead of marking it again; review sync still runs", async () => {
    jest.isolateModules(() => {
      jest.doMock("../server/services/generatorDraft.service", () => ({
        getDraftById: jest.fn(async () => ({ id: 77, status: "published", published_slug: "s", published_page_id: 9, payload: {} })),
        markDraftPublished: jest.fn()
      }));
      jest.doMock("../server/services/recruitmentReview.service", () => ({
        markReviewItemsPublishedForDraft: jest.fn(async () => ({ matched: 1, updated: [{ id: 5 }] }))
      }));
      jest.doMock("../server/services/recruitmentPageLink.service", () => ({ linkPage: jest.fn() }));
      jest.doMock("../server/services/recruitmentEvent.service", () => ({ getRecruitmentEvent: jest.fn() }));
      jest.doMock("../server/repositories/recruitment.repository", () => ({ patchRecruitment: jest.fn() }));
    });
    let out;
    let svc;
    let reviews;
    await jest.isolateModulesAsync(async () => {
      svc = require("../server/services/generatorDraft.service");
      reviews = require("../server/services/recruitmentReview.service");
      const { finalizeLifecyclePublish } = require("../server/lib/recruitment/lifecycleAtomicPublish");
      out = await finalizeLifecyclePublish({ savedPageId: 9, publishedSlug: "s", generatorDraftId: 77, draftMarkedInTransaction: true });
    });
    expect(svc.markDraftPublished).not.toHaveBeenCalled();
    expect(out.ok).toBe(true);
    expect(out.draft).toMatchObject({ skipped: false, markedInTransaction: true });
    expect(reviews.markReviewItemsPublishedForDraft).toHaveBeenCalledWith(77, expect.objectContaining({ publishedPageId: 9 }));
  });
});
