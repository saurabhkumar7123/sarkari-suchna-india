"use strict";

/**
 * Parent recruitment delete cascades exclusive children.
 * Individual child delete stays dependency-aware and restricted.
 * Bulk parent delete is gone; only the single centralized engine remains.
 */

const fs = require("fs");
const path = require("path");

jest.mock("../server/repositories/recruitmentEvent.repository", () => ({
  cascadeDeleteOwnedEventsByRecruitmentId: async (recruitmentId, conn) => {
    const [result] = await conn.query("DELETE FROM recruitment_events WHERE recruitment_id = ?", [recruitmentId]);
    return Number(result && result.affectedRows) || 0;
  },
  deleteRecruitmentEvent: async (id, conn) => {
    const [rows] = await conn.query("SELECT id, status FROM recruitment_events WHERE id = ?", [id]);
    const row = rows && rows[0];
    if (!row) return null;
    if (String(row.status) === "active" || String(row.status) === "superseded") {
      const err = new Error(`Lifecycle event #${id} has published history and is kept. Nothing was deleted.`);
      err.statusCode = 409;
      err.code = "recruitment_event_has_history";
      throw err;
    }
    await conn.query("DELETE FROM recruitment_events WHERE id = ?", [id]);
    return row;
  }
}));

const ownedDelete = require("../server/services/recruitmentOwnedDelete.service");
const eventRepo = require("../server/repositories/recruitmentEvent.repository");
const deleteDependency = require("../server/services/deleteDependency.service");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

function memoryDb(seed) {
  const tables = {
    recruitment_events: (seed.events || []).map((row) => ({ ...row })),
    pages: (seed.pages || []).map((row) => ({ ...row })),
    generator_drafts: (seed.drafts || []).map((row) => ({ ...row })),
    updates: (seed.updates || []).map((row) => ({ ...row })),
    recruitment_review_queue: (seed.reviews || []).map((row) => ({ ...row })),
    recruitment_update_workspaces: (seed.workspaces || []).map((row) => ({ ...row })),
    page_versions: (seed.versions || []).map((row) => ({ ...row })),
    recruitment_source_documents: (seed.sourceDocuments || []).map((row) => ({ ...row })),
    recruitments: (seed.recruitments || []).map((row) => ({ ...row }))
  };
  const snapshot = () => JSON.parse(JSON.stringify(tables));
  const conn = {
    tables,
    snapshot,
    restore(saved) {
      for (const key of Object.keys(tables)) tables[key] = saved[key];
    },
    async query(sql, params = []) {
      const text = String(sql).replace(/\s+/g, " ").trim();
      if (/information_schema\.tables/.test(text)) {
        const name = params[0];
        return [tables[name] ? [{ ok: 1 }] : []];
      }
      if (/information_schema/.test(text)) return [[]];
      const name = Object.keys(tables).find((table) => text.includes(`FROM ${table}`) || text.includes(`UPDATE ${table}`) || text.includes(`DELETE FROM ${table}`));
      if (!name) return [[]];
      if (text.startsWith("SELECT")) {
        if (/COUNT\(\*\) AS n FROM recruitment_events/.test(text)) {
          return [[{ n: tables.recruitment_events.filter((row) => Number(row.recruitment_id) === Number(params[0])).length }]];
        }
        if (/WHERE id = \?/.test(text) && name === "recruitment_events") {
          return [tables.recruitment_events.filter((row) => Number(row.id) === Number(params[0]))];
        }
        return [tables[name].filter((row) => rowMatches(text, row, params))];
      }
      if (text.startsWith("UPDATE")) {
        const owner = Number(params[params.length - 1]);
        const rows = tables[name].filter((row) => ids(params).includes(Number(row.id)) && (row.recruitment_id == null || Number(row.recruitment_id) === owner || text.includes("recruitment_id IS NULL")));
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
        if (name === "recruitment_events" && /WHERE id = \?/.test(text)) {
          const before = tables[name].length;
          tables[name] = tables[name].filter((row) => Number(row.id) !== Number(params[0]));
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
  return conn;
}

function ids(params) {
  return params.map(Number).filter((id) => Number.isInteger(id) && id > 0);
}

function rowMatches(sql, row, params) {
  if (sql.includes("recruitment_id = ?") && !sql.includes("OR")) return Number(row.recruitment_id) === Number(params[0]);
  return Number(row.recruitment_id) === Number(params[0]) || (row.recruitment_event_id != null && ids(params).includes(Number(row.recruitment_event_id)));
}

describe("parent cascade delete", () => {
  test("a parent with published history deletes successfully and keeps page versions", async () => {
    const conn = memoryDb({
      events: [
        { id: 11, recruitment_id: 7, status: "active" },
        { id: 12, recruitment_id: 7, status: "superseded" }
      ],
      pages: [{ id: 21, slug: "ssc-cgl", recruitment_id: 7, recruitment_event_id: 11, deleted: 1 }],
      drafts: [{ id: 8, recruitment_id: 7, recruitment_event_id: 11, published_page_id: 21 }],
      workspaces: [{ id: 3, recruitment_id: 7, recruitment_event_id: 11 }],
      versions: [{ id: 4, recruitment_id: 7, page_id: 21, previous_event_id: 12 }]
    });
    const out = await ownedDelete.apply(conn, 7);
    expect(out.effects).toMatchObject({ pagesDeleted: 1, draftsDeleted: 1, eventsDeleted: 2, workspacesDeleted: 1, pageVersionsDeleted: 0 });
    expect(conn.tables.recruitment_events).toEqual([]);
    expect(conn.tables.pages).toEqual([]);
    expect(conn.tables.page_versions).toHaveLength(1);
  });

  test("shared monitoring updates stay and are unlinked", async () => {
    const conn = memoryDb({
      events: [{ id: 11, recruitment_id: 7, status: "active" }],
      updates: [{ id: 9, recruitment_id: 7, recruitment_event_id: 11, title: "Admit card" }]
    });
    const out = await ownedDelete.apply(conn, 7);
    expect(out.effects.updatesUnlinked).toBe(1);
    expect(conn.tables.updates[0]).toMatchObject({ id: 9, recruitment_id: null, recruitment_event_id: null, title: "Admit card" });
  });

  test("exclusive reviews are deleted with the parent", async () => {
    const conn = memoryDb({
      events: [{ id: 11, recruitment_id: 7, status: "pending" }],
      reviews: [{ id: 4, recruitment_id: 7, recruitment_event_id: 11 }]
    });
    const out = await ownedDelete.apply(conn, 7);
    expect(out.effects.reviewsDeleted).toBe(1);
    expect(conn.tables.recruitment_review_queue).toEqual([]);
  });

  test("another recruitment's records stay untouched", async () => {
    const conn = memoryDb({
      events: [
        { id: 11, recruitment_id: 7, status: "active" },
        { id: 21, recruitment_id: 8, status: "active" }
      ],
      pages: [
        { id: 31, slug: "one", recruitment_id: 7, recruitment_event_id: 11 },
        { id: 32, slug: "two", recruitment_id: 8, recruitment_event_id: 21 }
      ],
      drafts: [
        { id: 41, recruitment_id: 7, recruitment_event_id: 11, published_page_id: 31 },
        { id: 42, recruitment_id: 8, recruitment_event_id: 21, published_page_id: 32 }
      ],
      updates: [
        { id: 51, recruitment_id: 7, recruitment_event_id: 11 },
        { id: 52, recruitment_id: 8, recruitment_event_id: 21 }
      ],
      reviews: [
        { id: 61, recruitment_id: 7, recruitment_event_id: 11 },
        { id: 62, recruitment_id: 8, recruitment_event_id: 21 }
      ],
      versions: [
        { id: 71, recruitment_id: 7, page_id: 31 },
        { id: 72, recruitment_id: 8, page_id: 32 }
      ]
    });
    await ownedDelete.apply(conn, 7);
    expect(conn.tables.recruitment_events).toEqual([{ id: 21, recruitment_id: 8, status: "active" }]);
    expect(conn.tables.pages).toEqual([{ id: 32, slug: "two", recruitment_id: 8, recruitment_event_id: 21 }]);
    expect(conn.tables.generator_drafts).toEqual([{ id: 42, recruitment_id: 8, recruitment_event_id: 21, published_page_id: 32 }]);
    expect(conn.tables.updates.find((row) => row.id === 52)).toMatchObject({ recruitment_id: 8, recruitment_event_id: 21 });
    expect(conn.tables.recruitment_review_queue).toEqual([{ id: 62, recruitment_id: 8, recruitment_event_id: 21 }]);
    expect(conn.tables.page_versions.map((row) => row.id)).toEqual([71, 72]);
  });

  test("source documents are kept and unlinked", async () => {
    const conn = memoryDb({
      sourceDocuments: [{ id: 5, recruitment_id: 7, recruitment_event_id: null, update_id: 9, review_id: 4 }]
    });
    const out = await ownedDelete.apply(conn, 7);
    expect(out.effects).toMatchObject({ sourceDocumentsUnlinked: 1, sourceDocumentsDeleted: 0 });
    expect(conn.tables.recruitment_source_documents[0]).toMatchObject({ id: 5, recruitment_id: null, update_id: 9 });
  });

  test("a failed cascade can restore the previous snapshot", async () => {
    const conn = memoryDb({
      events: [{ id: 11, recruitment_id: 7, status: "active" }],
      pages: [{ id: 30, slug: "other", recruitment_id: 8, recruitment_event_id: 11 }]
    });
    const before = conn.snapshot();
    await expect(ownedDelete.apply(conn, 7)).rejects.toMatchObject({ code: "shared_record" });
    conn.restore(before);
    expect(conn.tables.recruitment_events).toEqual([{ id: 11, recruitment_id: 7, status: "active" }]);
    expect(conn.tables.pages[0].recruitment_id).toBe(8);
  });
});

describe("individual child delete stays restricted", () => {
  test("an individual published event delete is blocked", async () => {
    const conn = memoryDb({
      events: [{ id: 11, recruitment_id: 7, status: "active" }]
    });
    await expect(eventRepo.deleteRecruitmentEvent(11, conn)).rejects.toMatchObject({
      statusCode: 409,
      code: "recruitment_event_has_history"
    });
    expect(conn.tables.recruitment_events).toHaveLength(1);
    const plan = deleteDependency.eventDeletePlan(11, { status: "active" }, { stagePublished: true });
    expect(plan.allowed).toBe(false);
  });
});

describe("single parent delete is the only permanent-delete path", () => {
  test("bulk delete is gone from backend and UI; single delete stays centralized", () => {
    const html = read("private/admin-recruitments.html");
    const ops = read("public/assets/js/admin-recruitment-operations.js");
    const bulk = read("server/services/recruitmentBulk.service.js");
    const parent = read("server/services/recruitmentPermanentDelete.service.js");
    const owned = read("server/services/recruitmentOwnedDelete.service.js");
    expect(html).not.toContain("Bulk Delete");
    expect(ops).not.toContain('action === "delete"');
    expect(ops).toContain("/permanent-delete");
    expect(bulk).not.toMatch(/case "delete"/);
    expect(parent).toMatch(/ownedDelete\.apply/);
    expect(owned).toMatch(/cascadeDeleteOwnedEventsByRecruitmentId/);
    expect(parent).not.toMatch(/SoftDeleteService/);
  });

  test("audit history and page versions are preserved in source", () => {
    const owned = read("server/services/recruitmentOwnedDelete.service.js");
    const parent = read("server/services/recruitmentPermanentDelete.service.js");
    expect(owned).not.toMatch(/DELETE FROM page_versions/);
    expect(owned).not.toMatch(/DELETE FROM automation_audit_log/);
    expect(parent).toMatch(/recordAssociationChange/);
    expect(parent).toMatch(/pageVersionsDeleted: 0/);
  });
});
