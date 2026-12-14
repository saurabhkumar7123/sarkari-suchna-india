"use strict";

/**
 * History-preserving delete: allowed only when dependencies are clear,
 * blocked with reasons when they are not, and rolled back when the delete
 * is refused after a transaction has started.
 */

const fs = require("fs");
const path = require("path");

const deleteDependency = require("../server/services/deleteDependency.service");

describe("dependency checker", () => {
  test("review records and audit history cannot be permanently deleted", () => {
    expect(deleteDependency.inspectReview(4)).toMatchObject({
      allowed: false,
      recommendedAction: "refuse",
      blockers: [expect.objectContaining({ code: "review_history", ids: [4] })]
    });
    expect(deleteDependency.inspectAuditHistory(9).allowed).toBe(false);
    expect(deleteDependency.inspectAuditHistory(9).message).toMatch(/not deleted/);
  });

  test("a canonical page is take-offline only and a live standalone page must be trashed first", () => {
    expect(deleteDependency.inspectCanonicalPage(8)).toMatchObject({
      allowed: false,
      recommendedAction: "take_offline"
    });
    expect(deleteDependency.inspectStandalonePage({ id: 3, deleted: 0, recruitment_id: null })).toMatchObject({
      allowed: false,
      recommendedAction: "trash_first",
      blockers: [expect.objectContaining({ code: "page_not_in_trash" })]
    });
    expect(deleteDependency.inspectStandalonePage({ id: 3, deleted: 1, recruitment_id: 12 })).toMatchObject({
      allowed: false,
      recommendedAction: "take_offline"
    });
    expect(deleteDependency.inspectStandalonePage({ id: 3, deleted: 1, recruitment_id: null }).allowed).toBe(true);
  });

  test("media in use is refused with the referencing records and no force path", () => {
    const decision = deleteDependency.inspectMedia(
      [{ kind: "page_version", id: 5, title: "Old HTML" }],
      "/pdf/notice.pdf"
    );
    expect(decision.allowed).toBe(false);
    expect(decision.message).toMatch(/Force delete is not available/);
    expect(decision.blockers[0]).toMatchObject({ code: "media_in_use", ids: [5] });
    expect(deleteDependency.inspectMedia([], "/image/a.png").allowed).toBe(true);
  });

  test("an empty recruitment may be deleted and any dependent count archives it", () => {
    const empty = deleteDependency.decisionFromRecruitmentImpact(7, {
      events: 0,
      pagesLive: 0,
      pagesTrash: 0,
      drafts: 0,
      reviews: 0,
      updates: 0,
      workspaces: 0,
      pageVersions: 0
    });
    expect(empty).toMatchObject({ allowed: true, recommendedAction: "permanent_delete" });

    const linked = deleteDependency.decisionFromRecruitmentImpact(7, {
      events: 0,
      pagesLive: 0,
      pagesTrash: 0,
      drafts: 0,
      reviews: 1,
      updates: 0,
      workspaces: 0,
      pageVersions: 2
    });
    expect(linked.allowed).toBe(false);
    expect(linked.recommendedAction).toBe("archive");
    expect(linked.blockers.map((item) => item.code)).toEqual(["review_history", "page_versions"]);
    expect(linked.message).toMatch(/not deleted/);
  });
});

describe("recruitment permanent delete rolls back when dependencies appear", () => {
  afterEach(() => {
    jest.resetModules();
    jest.dontMock("../server/config/db");
    jest.dontMock("../server/repositories/recruitment.repository");
    jest.dontMock("../server/services/associationAudit.service");
    jest.dontMock("../server/lib/enterprise/softDelete/SoftDeleteService");
  });

  function load({ events = 0, deleteImpl } = {}) {
    const state = { committed: false, rolledBack: false, deleted: false };
    const query = jest.fn(async (sql, params) => {
      const text = String(sql);
      const name = params && params[0];
      if (/information_schema\.tables/.test(text)) {
        return events > 0 && name === "recruitment_events" ? [[{ ok: 1 }]] : [[]];
      }
      if (/FROM recruitment_events/.test(text)) return [Array.from({ length: events }, (_, i) => ({ id: i + 1 }))];
      if (/COUNT\(\*\)/.test(text)) return [[{ n: events }]];
      return [[]];
    });
    jest.doMock("../server/config/db", () => ({ query, getConnection: jest.fn() }));
    jest.doMock("../server/repositories/recruitment.repository", () => ({
      tableExists: jest.fn(async () => true),
      getRecruitmentById: jest.fn(async () => ({ id: 7, title: "Empty", slug: "empty", lifecycle_state: "open" })),
      findRecruitmentByIdForUpdate: jest.fn(async () => ({ id: 7, title: "Empty", slug: "empty" })),
      deleteRecruitmentById:
        deleteImpl ||
        jest.fn(async () => {
          state.deleted = true;
          return { id: 7, title: "Empty" };
        })
    }));
    jest.doMock("../server/services/associationAudit.service", () => ({
      normalizeReason: (value) => String(value || "").trim(),
      runAuditedAssociationChange: jest.fn(async (_meta, work) => {
        try {
          const result = await work({ query });
          state.committed = true;
          return result;
        } catch (err) {
          state.rolledBack = true;
          throw err;
        }
      }),
      recordAssociationChange: jest.fn(async () => {})
    }));
    jest.doMock("../server/lib/enterprise/softDelete/SoftDeleteService", () => ({
      recordSoftDelete: jest.fn(async () => {}),
      recordPermanentDelete: jest.fn(async () => {})
    }));
    return { state, service: require("../server/services/recruitmentPermanentDelete.service") };
  }

  const audit = { actor: "editor" };
  const input = { confirm: true, confirmRecruitmentId: 7, reason: "Created this empty row twice" };

  test("an empty recruitment is deleted and the audit transaction commits", async () => {
    const { state, service } = load();
    const out = await service.permanentDelete(7, input, audit);
    expect(out.effects).toMatchObject({ pagesDeleted: 0, reviewsDeleted: 0, pageVersionsDeleted: 0 });
    expect(state).toMatchObject({ committed: true, rolledBack: false, deleted: true });
  });

  test("a recruitment with an event is refused, nothing is deleted, and the transaction rolls back", async () => {
    const { state, service } = load({ events: 1 });
    await expect(service.permanentDelete(7, input, audit)).rejects.toMatchObject({
      statusCode: 409,
      code: "recruitment_delete_blocked",
      recommendedAction: "archive"
    });
    expect(state).toMatchObject({ committed: false, rolledBack: true, deleted: false });
  });

  test("a foreign-key refusal from the database rolls the delete back", async () => {
    const { state, service } = load({
      deleteImpl: jest.fn(async () => {
        const err = new Error("Cannot delete or update a parent row");
        err.errno = 1451;
        err.code = "ER_ROW_IS_REFERENCED_2";
        throw err;
      })
    });
    await expect(service.permanentDelete(7, input, audit)).rejects.toMatchObject({
      statusCode: 409,
      code: "recruitment_delete_blocked"
    });
    expect(state.rolledBack).toBe(true);
    expect(state.committed).toBe(false);
  });
});

describe("history is not a delete target in source", () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

  test("recruitment permanent delete does not remove pages, reviews, drafts or page versions", () => {
    const src = read("server/services/recruitmentPermanentDelete.service.js");
    expect(src).not.toMatch(/DELETE FROM page_versions/);
    expect(src).not.toMatch(/DELETE FROM recruitment_review_queue/);
    expect(src).not.toMatch(/DELETE FROM generator_drafts/);
    expect(src).not.toMatch(/DELETE FROM pages/);
    expect(src).toMatch(/historyPreserving: true/);
  });

  test("the foreign-key migration restricts parent delete and leaves event links detachable", () => {
    const sql = read("db/migrations/2026-12-14-history-preserving-delete-fk.sql");
    expect(sql).toMatch(/fk_pages_recruitment/);
    expect(sql).toMatch(/fk_generator_drafts_recruitment/);
    expect(sql).toMatch(/fk_updates_recruitment/);
    expect(sql).toMatch(/fk_recruitment_review_queue_update/);
    expect(sql.match(/ON DELETE RESTRICT/g).length).toBeGreaterThanOrEqual(5);
    expect(sql).not.toMatch(/DROP FOREIGN KEY `fk_pages_recruitment_event`/);
    expect(sql).not.toMatch(/DROP FOREIGN KEY `fk_generator_drafts_recruitment_event`/);
  });
});
