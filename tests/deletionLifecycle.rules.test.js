"use strict";

/**
 * Deletion lifecycle: exclusive update/review pairs, recruitment trash identity,
 * and owned-record purge that cascades exclusive children and unlinks monitoring rows.
 */

jest.mock("../server/repositories/recruitmentEvent.repository", () => ({
  cascadeDeleteOwnedEventsByRecruitmentId: async (recruitmentId, conn) => {
    const [result] = await conn.query("DELETE FROM recruitment_events WHERE recruitment_id = ?", [recruitmentId]);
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
    page_versions: seed.versions || [],
    recruitment_source_documents: seed.sourceDocuments || []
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
          tables[name] = tables[name].filter((row) => Number(row.recruitment_id) !== rid);
          return [{ affectedRows: before - tables[name].length }];
        }
        const remove = new Set(ids(params));
        const owner = Number(params[params.length - 1]);
        const before = tables[name].length;
        tables[name] = tables[name].filter((row) => {
          if (!remove.has(Number(row.id))) return true;
          if (Number(row.recruitment_id) === owner) return false;
          if (row.recruitment_id == null && text.includes("recruitment_id IS NULL")) return false;
          return true;
        });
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
  test("deletes owned pages, drafts, events and exclusive reviews, unlinks updates, and keeps page versions", async () => {
    const { conn, tables } = memoryDb({
      events: [{ id: 5, recruitment_id: 7, status: "active" }],
      pages: [{ id: 21, slug: "ssc-cgl", recruitment_id: 7, recruitment_event_id: 5 }],
      drafts: [{ id: 8, recruitment_id: 7, recruitment_event_id: 5, published_page_id: 21 }],
      updates: [{ id: 9, recruitment_id: 7, recruitment_event_id: 5 }],
      reviews: [{ id: 4, recruitment_id: 7, recruitment_event_id: 5 }],
      versions: [{ id: 3, recruitment_id: 7, page_id: 21 }]
    });
    const out = await ownedDelete.apply(conn, 7);
    expect(out.effects).toMatchObject({ pagesDeleted: 1, draftsDeleted: 1, eventsDeleted: 1, updatesUnlinked: 1, reviewsDeleted: 1, reviewsUnlinked: 0, pageVersionsDeleted: 0 });
    expect(out.deletedPageSlugs).toEqual(["ssc-cgl"]);
    expect(tables.pages).toEqual([]);
    expect(tables.generator_drafts).toEqual([]);
    expect(tables.recruitment_events).toEqual([]);
    expect(tables.recruitment_review_queue).toEqual([]);
    expect(tables.updates[0]).toMatchObject({ id: 9, recruitment_id: null, recruitment_event_id: null });
    expect(tables.page_versions).toHaveLength(1);
    expect(conn.queries.some((sql) => sql.startsWith("DELETE FROM page_versions"))).toBe(false);
  });

  test("an active event or one named by a page version is removed with the parent cascade", async () => {
    const active = memoryDb({
      events: [{ id: 5, recruitment_id: 7, status: "active" }],
      pages: [{ id: 21, slug: "ssc-cgl", recruitment_id: 7, recruitment_event_id: 5 }]
    });
    const activeOut = await ownedDelete.apply(active.conn, 7);
    expect(activeOut.effects.eventsDeleted).toBe(1);
    expect(active.tables.recruitment_events).toEqual([]);
    expect(active.tables.page_versions).toEqual([]);

    const named = memoryDb({
      events: [{ id: 5, recruitment_id: 7, status: "superseded" }],
      versions: [{ id: 3, recruitment_id: 7, previous_event_id: 5 }]
    });
    const namedOut = await ownedDelete.apply(named.conn, 7);
    expect(namedOut.effects.eventsDeleted).toBe(1);
    expect(named.tables.recruitment_events).toEqual([]);
    expect(named.tables.page_versions).toHaveLength(1);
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
