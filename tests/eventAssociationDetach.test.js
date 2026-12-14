"use strict";

/**
 * Pending-event delete must not rely on ON DELETE SET NULL to drop a draft or review
 * link that was never listed. The detach records every locked id, and a short or failed
 * scan leaves those columns unchanged.
 */

const repo = require("../server/repositories/recruitment.repository");

function scripted(handler) {
  const queries = [];
  return {
    queries,
    query: jest.fn(async (sql) => {
      const compact = String(sql).replace(/\s+/g, " ").trim();
      queries.push(compact);
      return handler(compact);
    })
  };
}

describe("pending event draft and review links are detached only when fully listed", () => {
  test("clears every locked draft and review, then confirms none remain", async () => {
    const counts = { generator_drafts: 1, recruitment_review_queue: 2 };
    const conn = scripted((sql) => {
      const table = (sql.match(/`(\w+)`/) || [])[1];
      if (sql.startsWith("SELECT COUNT")) return [[{ n: counts[table] }]];
      if (sql.startsWith("UPDATE")) {
        counts[table] = 0;
        return [{ affectedRows: table === "generator_drafts" ? 1 : 2 }];
      }
      throw new Error(sql);
    });
    await expect(repo.detachEventDraftAndReviewLinks(conn, 90, { drafts: [8], reviews: [13, 14] })).resolves.toEqual({
      drafts: [8],
      reviews: [13, 14]
    });
    expect(conn.queries.filter((sql) => sql.startsWith("UPDATE"))).toHaveLength(2);
    expect(counts).toEqual({ generator_drafts: 0, recruitment_review_queue: 0 });
  });

  test("a count that does not match the locked ids clears nothing", async () => {
    const conn = scripted((sql) => {
      if (sql.startsWith("UPDATE")) throw new Error("update must not run");
      return [[{ n: 2 }]];
    });
    await expect(repo.detachEventDraftAndReviewLinks(conn, 90, { drafts: [8], reviews: [] })).rejects.toMatchObject({
      statusCode: 409,
      code: "event_association_incomplete"
    });
    expect(conn.queries.some((sql) => sql.startsWith("UPDATE"))).toBe(false);
  });

  test("a scan error fails closed", async () => {
    const conn = scripted(() => {
      throw Object.assign(new Error("lost connection"), { code: "PROTOCOL_CONNECTION_LOST" });
    });
    await expect(repo.detachEventDraftAndReviewLinks(conn, 90, { drafts: [], reviews: [] })).rejects.toMatchObject({
      statusCode: 503,
      code: "event_association_scan_failed"
    });
  });

  test("a missing table with no locked rows is an empty association", async () => {
    const conn = scripted(() => {
      throw Object.assign(new Error("no table"), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
    });
    await expect(repo.detachEventDraftAndReviewLinks(conn, 90, { drafts: [], reviews: [] })).resolves.toEqual({
      drafts: [],
      reviews: []
    });
  });
});
