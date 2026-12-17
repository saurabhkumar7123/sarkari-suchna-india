"use strict";

/**
 * Deletion lifecycle: exclusive update/review pairs, recruitment trash identity,
 * and owned-record purge that unlinks monitoring rows instead of deleting them.
 */

jest.mock("../server/repositories/recruitmentEvent.repository", () => ({
  deleteEventsByRecruitmentId: async (recruitmentId, conn) => {
    const [events] = await conn.query("SELECT id, status FROM recruitment_events WHERE recruitment_id = ?", [recruitmentId]);
    const [versions] = await conn.query(
      "SELECT id, previous_event_id, replaced_by_event_id FROM page_versions WHERE recruitment_id = ?",
      [recruitmentId]
    );
    const named = new Set();
    for (const version of versions || []) {
      if (Number(version.previous_event_id) > 0) named.add(Number(version.previous_event_id));
      if (Number(version.replaced_by_event_id) > 0) named.add(Number(version.replaced_by_event_id));
    }
    const blocked = (events || []).filter((row) => {
      const status = String(row.status || "pending");
      return status === "active" || status === "superseded" || named.has(Number(row.id));
    });
    if (blocked.length) {
      const err = new Error(`Recruitment #${recruitmentId} has lifecycle event(s) with published history; they are kept. Nothing was deleted.`);
      err.statusCode = 409;
      err.code = "recruitment_event_has_history";
      throw err;
    }
    const [result] = await conn.query(
      "DELETE FROM recruitment_events WHERE recruitment_id = ? AND recruitment_events.status NOT IN ('active', 'superseded')",
      [recruitmentId]
    );
    return Number(result && result.affectedRows) || 0;
  }
}));

const ownedDelete = require("../server/services/recruitmentOwnedDelete.service");
const { sameIdentity } = require("../server/services/recruitmentTrash.service");

function memoryDb(seed) {
  const tables = {
    recruitment_events: seed.events || [],
    pages: seed.pages || [],
    generator_drafts: seed.drafts || [],
    updates: seed.updates || [],
    recruitment_review_queue: seed.reviews || [],
    recruitment_update_workspaces: seed.workspaces || [],
    recruitment_trash: seed.trash || [],
    page_versions: seed.versions || []
  };
  const queries = [];
  const conn = {
    queries,
    async query(sql, params = []) {
      const text = String(sql).replace(/\s+/g, " ").trim();
      queries.push(text);
      if (/information_schema/.test(text)) return [[]];
      const name = Object.keys(tables).find((table) => text.includes(`FROM ${table}`) || text.includes(`UPDATE ${table}`) || text.includes(`DELETE FROM ${table}`));
      if (!name) return [[]];
      if (text.startsWith("SELECT")) {
        if (/COUNT\(\*\) AS n FROM recruitment_events/.test(text)) {
          const n = tables.recruitment_events.filter((row) => Number(row.recruitment_id) === Number(params[0])).length;
          return [[{ n }]];
        }
        return [tables[name].filter((row) => rowMatches(text, row, params))];
      }
      if (text.startsWith("UPDATE")) {
        const rows = tables[name].filter((row) => ids(params).includes(Number(row.id)) && (row.recruitment_id == null || Number(row.recruitment_id) === Number(params[params.length - 1]) || text.includes("recruitment_id IS NULL")));
        rows.forEach((row) => {
          if (text.includes("recruitment_id = NULL")) row.recruitment_id = null;
          if (text.includes("recruitment_event_id = NULL")) row.recruitment_event_id = null;
        });
        return [{ affectedRows: rows.length }];
      }
      if (text.startsWith("DELETE")) {
        if (name === "recruitment_events" && /WHERE recruitment_id = \?/.test(text)) {
          const rid = Number(params[0]);
          const before = tables[name].length;
          tables[name] = tables[name].filter((row) => {
            if (Number(row.recruitment_id) !== rid) return true;
            const status = String(row.status || "pending");
            return status === "active" || status === "superseded";
          });
          return [{ affectedRows: before - tables[name].length }];
        }
        const remove = new Set(ids(params));
        const before = tables[name].length;
        tables[name] = tables[name].filter((row) => !(remove.has(Number(row.id)) && Number(row.recruitment_id) === Number(params[params.length - 1])));
        return [{ affectedRows: before - tables[name].length }];
      }
      return [[]];
    }
  };
  return { conn, tables };
}

function ids(params) {
  return params.map(Number).filter((id) => Number.isInteger(id) && id > 0);
}

function rowMatches(sql, row, params) {
  if (sql.includes("recruitment_id = ?") && !sql.includes("OR")) return Number(row.recruitment_id) === Number(params[0]);
  return Number(row.recruitment_id) === Number(params[0]) || (row.recruitment_event_id != null && ids(params).includes(Number(row.recruitment_event_id)));
}

describe("owned recruitment purge", () => {
  test("deletes owned pages, drafts and events, unlinks updates and reviews, and keeps page versions", async () => {
    const { conn, tables } = memoryDb({
      events: [{ id: 5, recruitment_id: 7 }],
      pages: [{ id: 21, slug: "ssc-cgl", recruitment_id: 7, recruitment_event_id: 5 }],
      drafts: [{ id: 8, recruitment_id: 7, recruitment_event_id: 5, published_page_id: 21 }],
      updates: [{ id: 9, recruitment_id: 7, recruitment_event_id: 5 }],
      reviews: [{ id: 4, recruitment_id: 7, recruitment_event_id: 5 }],
      versions: [{ id: 3, recruitment_id: 7, page_id: 21 }]
    });
    const out = await ownedDelete.apply(conn, 7);
    expect(out.effects).toMatchObject({ pagesDeleted: 1, draftsDeleted: 1, eventsDeleted: 1, updatesUnlinked: 1, reviewsUnlinked: 1, reviewsDeleted: 0, pageVersionsDeleted: 0 });
    expect(out.deletedPageSlugs).toEqual(["ssc-cgl"]);
    expect(tables.pages).toEqual([]);
    expect(tables.generator_drafts).toEqual([]);
    expect(tables.recruitment_events).toEqual([]);
    expect(tables.updates[0]).toMatchObject({ id: 9, recruitment_id: null, recruitment_event_id: null });
    expect(tables.recruitment_review_queue[0]).toMatchObject({ id: 4, recruitment_id: null, recruitment_event_id: null });
    expect(tables.page_versions).toHaveLength(1);
    expect(conn.queries.some((sql) => sql.startsWith("DELETE FROM page_versions") || sql.startsWith("DELETE FROM recruitment_review_queue"))).toBe(false);
  });

  test("an active event or one named by a page version is kept and the purge stops", async () => {
    const active = memoryDb({
      events: [{ id: 5, recruitment_id: 7, status: "active" }],
      pages: [{ id: 21, slug: "ssc-cgl", recruitment_id: 7, recruitment_event_id: 5 }]
    });
    await expect(ownedDelete.apply(active.conn, 7)).rejects.toMatchObject({ statusCode: 409, code: "recruitment_event_has_history" });
    expect(active.tables.recruitment_events).toEqual([{ id: 5, recruitment_id: 7, status: "active" }]);

    const named = memoryDb({
      events: [{ id: 5, recruitment_id: 7, status: "pending" }],
      versions: [{ id: 3, recruitment_id: 7, previous_event_id: 5 }]
    });
    await expect(ownedDelete.apply(named.conn, 7)).rejects.toMatchObject({ statusCode: 409, code: "recruitment_event_has_history" });
    expect(named.tables.recruitment_events).toHaveLength(1);
  });

  test("a page or draft owned by another recruitment aborts before any write", async () => {
    const { conn, tables } = memoryDb({
      events: [{ id: 5, recruitment_id: 7 }],
      pages: [{ id: 30, slug: "other", recruitment_id: 8, recruitment_event_id: 5 }],
      updates: [{ id: 9, recruitment_id: 7, recruitment_event_id: null }]
    });
    await expect(ownedDelete.apply(conn, 7)).rejects.toMatchObject({ statusCode: 409, code: "shared_record" });
    expect(tables.pages[0].recruitment_id).toBe(8);
    expect(tables.updates[0].recruitment_id).toBe(7);
    expect(conn.queries.some((sql) => sql.startsWith("DELETE") || sql.startsWith("UPDATE"))).toBe(false);
  });

  test("a draft published onto a standalone page is unlinked, and the page stays", async () => {
    const { conn, tables } = memoryDb({
      pages: [{ id: 40, slug: "about", recruitment_id: null, recruitment_event_id: null }],
      drafts: [{ id: 8, recruitment_id: 7, recruitment_event_id: null, published_page_id: 40 }]
    });
    const out = await ownedDelete.apply(conn, 7);
    expect(out.effects.draftsDeleted).toBe(0);
    expect(out.effects.draftsUnlinked).toBe(1);
    expect(tables.pages[0]).toMatchObject({ id: 40, slug: "about", recruitment_id: null });
    expect(tables.generator_drafts[0]).toMatchObject({ id: 8, recruitment_id: null });
  });
});

describe("trash restore identity", () => {
  test("same id, slug, page and version count counts as unchanged", () => {
    const before = {
      recruitmentId: 7,
      slug: "ssc-cgl-2026-rec",
      pages: [{ id: 21, slug: "ssc-cgl-2026", deleted: 1 }],
      pageVersionCount: 2
    };
    expect(sameIdentity(before, { ...before, pages: before.pages.map((page) => ({ ...page })) })).toBe(true);
    expect(sameIdentity(before, { ...before, slug: "new-slug" })).toBe(false);
    expect(sameIdentity(before, { ...before, pageVersionCount: 3 })).toBe(false);
    expect(sameIdentity(before, { ...before, pages: [{ id: 99, slug: "ssc-cgl-2026", deleted: 1 }] })).toBe(false);
  });
});
