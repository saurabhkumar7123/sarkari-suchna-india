"use strict";

/**
 * Detected-update Ignore / Restore / permanent delete.
 * Ignore only flips updates.operator_status. Review status, Auto-Publish and the scheduler are untouched.
 * Permanent delete removes an update that has no recruitment, draft, or page link.
 * A review linked only to that update is deleted in the same transaction.
 */

const fs = require("fs");
const path = require("path");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const ACTOR = { actor: "admin", actorId: "1", ip: "127.0.0.1", userAgent: "jest", requestId: "req-1" };

describe("updateDisposition.service", () => {
  let svc;
  let conn;
  let dbQuery;
  let present;
  let state;
  let refusals;

  function load({ auditTable = true, tables = true, operatorColumns = true } = {}) {
    jest.resetModules();
    refusals = [];
    present = new Set();
    state = {
      update: {
        id: 9,
        title: "Duplicate notice",
        recruitment_id: null,
        recruitment_event_id: null,
        operator_status: "active"
      },
      reviews: [],
      duplicateReviews: [],
      drafts: [],
      successors: [],
      updateAffected: 1,
      deleteAffected: 1
    };
    const answerColumns = async (sql, params) => {
      if (/information_schema.columns/.test(sql) && /column_name = \?/.test(sql)) {
        return [[present.has(params[0]) ? { ok: 1 } : null].filter(Boolean)];
      }
      if (/column_name IN \('recruitment_id'/.test(sql)) {
        return [[{ columnName: "recruitment_id" }, { columnName: "recruitment_event_id" }]];
      }
      return null;
    };
    conn = {
      beginTransaction: jest.fn(async () => {}),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
      release: jest.fn(),
      query: jest.fn(async (sql, params) => {
        const columns = await answerColumns(sql, params);
        if (columns) return columns;
        if (/^DELETE FROM recruitment_review_queue/.test(String(sql).trim())) {
          return [{ affectedRows: state.reviewDeleteAffected != null ? state.reviewDeleteAffected : (state.reviews || []).length }];
        }
        if (/^DELETE FROM updates/.test(String(sql).trim())) return [{ affectedRows: state.deleteAffected }];
        if (/^UPDATE updates/.test(String(sql).trim())) {
          if (state.update) state.update.operator_status = params[0];
          return [{ affectedRows: state.updateAffected }];
        }
        if (/FROM updates WHERE id = \? LIMIT 1 FOR UPDATE/.test(sql)) return [[state.update].filter(Boolean)];
        if (/FROM pages/.test(sql)) return [state.pages || []];
        if (/FROM recruitment_review_queue WHERE update_id/.test(sql)) {
          return [state.reviews.map((review) => (typeof review === "number"
            ? { id: review, update_id: state.update && state.update.id, recruitment_id: null, recruitment_event_id: null }
            : review))];
        }
        if (/duplicate_of_update_id = \?/.test(sql)) return [(state.duplicateReviews || []).map((id) => ({ id }))];
        if (/SELECT id FROM generator_drafts/.test(sql)) return [state.drafts.map((id) => ({ id }))];
        if (/SELECT id FROM updates WHERE supersedes_update_id/.test(sql)) return [(state.successors || []).map((id) => ({ id }))];
        if (/INSERT INTO automation_audit_log/.test(sql)) return [{ insertId: 1 }];
        throw new Error(`unexpected conn SQL ${sql}`);
      })
    };
    dbQuery = jest.fn(async (sql, params) => {
      const columns = await answerColumns(sql, params);
      if (columns) return columns;
      if (/^ALTER TABLE updates ADD COLUMN/.test(String(sql).trim())) {
        present.add(sql.match(/ADD COLUMN (\w+)/)[1]);
        return [{ affectedRows: 0 }];
      }
      if (/operator_status = 'ignored' AND id IN/.test(sql)) return [[]];
      throw new Error(`unexpected db SQL ${sql}`);
    });
    jest.doMock("../server/config/db", () => ({ query: dbQuery, getConnection: jest.fn(async () => conn) }));
    jest.doMock("../server/lib/enterprise/base/schemaGuard", () => ({
      tableExists: jest.fn(async (name) => (name === "automation_audit_log" ? auditTable : tables))
    }));
    jest.doMock("../server/repositories/enterprise/auditEnterprise.repository", () => ({
      recordEvent: jest.fn(async (event) => refusals.push(event))
    }));
    if (operatorColumns) {
      present.add("operator_status");
      present.add("operator_status_at");
      present.add("operator_status_by");
    }
    svc = require("../server/services/updates/updateDisposition.service");
  }

  afterAll(() => {
    for (const mod of [
      "../server/config/db",
      "../server/lib/enterprise/base/schemaGuard",
      "../server/repositories/enterprise/auditEnterprise.repository"
    ]) {
      jest.dontMock(mod);
    }
    jest.resetModules();
  });

  const sqlOf = () => conn.query.mock.calls.map(([q]) => String(q).replace(/\s+/g, " ").trim());

  test("ignore keeps the row, records ignored, and does not rewrite the review item", async () => {
    load();
    const out = await svc.ignoreDetectedUpdate(9, { actor: ACTOR });
    expect(out).toEqual({ updateId: 9, operator_status: "ignored", already: false });
    const sql = sqlOf();
    expect(sql.some((q) => q.startsWith("UPDATE updates"))).toBe(true);
    expect(sql.some((q) => /recruitment_review_queue/.test(q) && /UPDATE|DELETE/.test(q))).toBe(false);
    const audit = conn.query.mock.calls.find(([q]) => /INSERT INTO automation_audit_log/.test(q));
    expect(audit[1][0]).toBe("update_ignored");
    expect(JSON.parse(audit[1][5])).toMatchObject({ from: "active", to: "ignored" });
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(conn.rollback).not.toHaveBeenCalled();
  });

  test("ignore is idempotent when the update is already ignored", async () => {
    load();
    state.update.operator_status = "ignored";
    const out = await svc.ignoreDetectedUpdate(9, { actor: ACTOR });
    expect(out.already).toBe(true);
    expect(sqlOf().some((q) => q.startsWith("UPDATE updates"))).toBe(false);
  });

  test("restore returns the same update to active", async () => {
    load();
    state.update.operator_status = "ignored";
    const out = await svc.restoreDetectedUpdate(9, { actor: ACTOR });
    expect(out).toEqual({ updateId: 9, operator_status: "active", already: false });
    expect(conn.query.mock.calls.find(([q]) => /INSERT INTO automation_audit_log/.test(q))[1][0]).toBe("update_restored");
  });

  test("permanent delete removes an unlinked update after confirmation", async () => {
    load();
    const out = await svc.deleteUpdatePermanently(9, { actor: ACTOR, confirm: true, confirmUpdateId: "9" });
    expect(out).toEqual({ deleted: true, updateId: 9, reviewsDeleted: 0 });
    const del = sqlOf().find((q) => q.startsWith("DELETE FROM updates"));
    expect(del).toMatch(/recruitment_id IS NULL/);
    expect(del).toMatch(/recruitment_review_queue/);
    expect(del).toMatch(/generator_drafts/);
    expect(conn.commit).toHaveBeenCalledTimes(1);
  });

  test("a review linked only to the update is deleted with it", async () => {
    load();
    state.reviews = [4];
    const out = await svc.deleteUpdatePermanently(9, { actor: ACTOR, confirm: true, confirmUpdateId: 9 });
    expect(out).toEqual({ deleted: true, updateId: 9, reviewsDeleted: 1 });
    expect(sqlOf().some((q) => q.startsWith("DELETE FROM recruitment_review_queue"))).toBe(true);
    expect(sqlOf().some((q) => q.startsWith("DELETE FROM updates"))).toBe(true);
    expect(conn.commit).toHaveBeenCalled();
  });

  test("a review that still belongs to a recruitment blocks the update delete", async () => {
    load();
    state.reviews = [{ id: 4, update_id: 9, recruitment_id: 12, recruitment_event_id: null }];
    await expect(svc.deleteUpdatePermanently(9, { actor: ACTOR, confirm: true, confirmUpdateId: 9 })).rejects.toMatchObject({
      statusCode: 409,
      code: "update_linked"
    });
    expect(sqlOf().some((q) => q.startsWith("DELETE"))).toBe(false);
    expect(conn.rollback).toHaveBeenCalled();
  });

  test.each([
    ["draft", { drafts: [8] }, /draft 8/],
    ["recruitment", { recruitment_id: 12 }, /recruitment 12/]
  ])("a linked %s blocks permanent delete and explains why", async (_label, patch, message) => {
    load();
    if (patch.reviews) state.reviews = patch.reviews;
    if (patch.drafts) state.drafts = patch.drafts;
    if (patch.recruitment_id) state.update.recruitment_id = patch.recruitment_id;
    await expect(svc.deleteUpdatePermanently(9, { actor: ACTOR, confirm: true, confirmUpdateId: 9 })).rejects.toMatchObject({
      statusCode: 409,
      code: "update_linked"
    });
    await expect(svc.deleteUpdatePermanently(9, { actor: ACTOR, confirm: true, confirmUpdateId: 9 })).rejects.toThrow(message);
    expect(sqlOf().some((q) => q.startsWith("DELETE"))).toBe(false);
    expect(conn.rollback).toHaveBeenCalled();
    expect(refusals[0]).toEqual(expect.objectContaining({ eventType: "update_delete_refused", status: "rejected" }));
  });

  test("confirmation and actor are required before any write", async () => {
    load();
    await expect(svc.deleteUpdatePermanently(9, { actor: ACTOR, confirm: true, confirmUpdateId: 4 })).rejects.toMatchObject({
      statusCode: 400,
      code: "confirmation_required"
    });
    await expect(svc.ignoreDetectedUpdate(9, { actor: { actor: "" } })).rejects.toMatchObject({ statusCode: 401, code: "actor_required" });
    expect(conn.query).not.toHaveBeenCalled();
  });

  test("missing audit table refuses delete and ignore", async () => {
    load({ auditTable: false });
    await expect(svc.deleteUpdatePermanently(9, { actor: ACTOR, confirm: true, confirmUpdateId: 9 })).rejects.toMatchObject({
      statusCode: 503,
      code: "audit_unavailable"
    });
    await expect(svc.ignoreDetectedUpdate(9, { actor: ACTOR })).rejects.toMatchObject({ statusCode: 503 });
    expect(conn.query).not.toHaveBeenCalled();
  });

  test("a newer revision blocks permanent delete and nothing is removed", async () => {
    load();
    present.add("supersedes_update_id");
    state.successors = [11];
    await expect(svc.deleteUpdatePermanently(9, { actor: ACTOR, confirm: true, confirmUpdateId: 9 })).rejects.toMatchObject({
      statusCode: 409,
      code: "update_linked",
      recommendedAction: "ignore"
    });
    await expect(svc.deleteUpdatePermanently(9, { actor: ACTOR, confirm: true, confirmUpdateId: 9 })).rejects.toThrow(/newer revision|update 11/);
    expect(sqlOf().some((q) => q.startsWith("DELETE"))).toBe(false);
    expect(conn.rollback).toHaveBeenCalled();
  });

  test("a duplicate original update is refused with the same linked-update error", async () => {
    load();
    present.add("duplicate_of_update_id");
    state.duplicateReviews = [21];
    await expect(svc.deleteUpdatePermanently(9, { actor: ACTOR, confirm: true, confirmUpdateId: 9 })).rejects.toMatchObject({
      statusCode: 409,
      code: "update_linked"
    });
    await expect(svc.deleteUpdatePermanently(9, { actor: ACTOR, confirm: true, confirmUpdateId: 9 })).rejects.toThrow(/duplicate original for review 21/);
    expect(sqlOf().some((q) => q.startsWith("DELETE"))).toBe(false);
  });

  test("ignore does not alter the updates table when operator_status is missing", async () => {
    load({ operatorColumns: false });
    await expect(svc.ignoreDetectedUpdate(9, { actor: ACTOR })).rejects.toMatchObject({
      statusCode: 503,
      code: "operator_status_unavailable"
    });
    expect(dbQuery.mock.calls.some(([sql]) => /ALTER TABLE/.test(String(sql)))).toBe(false);
  });

  test("ignore does not touch auto-publish or review decisions", () => {
    const src = read("server/services/updates/updateDisposition.service.js");
    expect(src).not.toMatch(/AUTO_PUBLISH_ENABLED/);
    expect(src).not.toMatch(/UPDATE\s+recruitment_review_queue/);
  });
});

describe("review list follows operator_status without changing review_status", () => {
  afterEach(() => {
    jest.dontMock("../server/repositories/recruitmentReview.repository");
    jest.dontMock("../server/config/db");
    jest.resetModules();
  });

  function load({ column = true } = {}) {
    jest.resetModules();
    const list = jest.fn(async () => ({
      data: [{ id: 3, update_id: 9, status: "pending" }],
      pagination: { page: 1, limit: 20, total: 1 }
    }));
    jest.doMock("../server/repositories/recruitmentReview.repository", () => ({
      tableExists: jest.fn(async () => true),
      list,
      findById: jest.fn(async () => ({ id: 3, update_id: 9, status: "pending" })),
      findByUpdateId: jest.fn()
    }));
    jest.doMock("../server/config/db", () => ({
      query: jest.fn(async (sql) => {
        if (/column_name = \?/.test(sql)) return column ? [[{ ok: 1 }]] : [[]];
        if (/operator_status = 'ignored'/.test(sql)) return [[{ id: 9 }]];
        return [[]];
      }),
      getConnection: jest.fn()
    }));
    return { service: require("../server/services/recruitmentReview.service"), list };
  }

  test("active lists exclude ignored updates once the column exists", async () => {
    const { service, list } = load({ column: true });
    const result = await service.listReviewItems({ page: 1, status: "pending" });
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ status: "pending", excludeIgnored: true }));
    expect(list.mock.calls[0][0].operatorStatus).toBeUndefined();
    expect(result.data[0]).toMatchObject({ status: "pending", operator_status: "ignored" });
  });

  test("the ignored filter reads the same flag and does not query review_status = ignored", async () => {
    const { service, list } = load({ column: true });
    await service.listReviewItems({ status: "ignored" });
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ operatorStatus: "ignored" }));
    expect(list.mock.calls[0][0].status).toBeUndefined();
    expect(list.mock.calls[0][0].excludeIgnored).toBeUndefined();
  });

  test("without the column, the active list query is unchanged and ignored is empty", async () => {
    const { service, list } = load({ column: false });
    await service.listReviewItems({ page: 1 });
    expect(list).toHaveBeenCalledWith(expect.not.objectContaining({ excludeIgnored: true }));
    const empty = await service.listReviewItems({ status: "ignored" });
    expect(empty).toEqual({ data: [], pagination: { page: 1, limit: 20, total: 0 } });
  });

  test("invalid status is still rejected", async () => {
    const { service, list } = load({ column: true });
    await expect(service.listReviewItems({ status: "nope" })).rejects.toMatchObject({ statusCode: 400 });
    expect(list).not.toHaveBeenCalled();
  });
});

describe("detected update disposition UI", () => {
  const updates = read("private/admin-monitoring-updates.html");
  const monitoring = read("public/assets/js/admin-monitoring.js");
  const reviewHtml = read("private/admin-recruitment-review-queue.html");
  const reviewJs = read("public/assets/js/admin-recruitment-review-queue.js");

  test("Monitoring Updates exposes Ignore, Restore and permanent delete", () => {
    expect(updates).toContain('data-update-filter="all"');
    expect(updates).not.toContain('data-update-filter="ignored"');
    expect(monitoring).toContain('data-update-action="ignore"');
    expect(monitoring).toContain('data-update-action="restore"');
    expect(monitoring).toContain('data-update-action="delete"');
    expect(monitoring).toContain(">Delete permanently</button>");
    expect(monitoring).toContain('reviewParams.set("status", "ignored")');
    expect(monitoring).toContain(">Open Review</a>");
  });

  test("Review Queue has the same Ignored filter and Restore, and still decides through the existing tree", () => {
    expect(reviewHtml).toContain('data-rrq-status="ignored"');
    expect(reviewHtml).toContain('id="rrqRestoreUpdate"');
    expect(reviewHtml).toContain('data-match-action="reject"');
    expect(reviewJs).toContain("shownStatus");
    expect(reviewJs).toContain("/restore");
    expect(reviewJs).not.toMatch(/AUTO_PUBLISH_ENABLED\s*=\s*true/);
  });
});
