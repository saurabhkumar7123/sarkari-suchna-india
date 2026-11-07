"use strict";

/**
 * pageOwnership.lockStandaloneMutable is the write-time ownership check of Standalone Regenerate
 * (and migrate-placeholders --apply). On the caller's transaction connection it must lock the page
 * row first, then read every recruitment-history source and the Standalone decision as locking
 * reads, and classify strictly: recruitment, recruitment-orphan, former-recruitment and unresolved
 * pages are refused; missing / unreadable history or an inconsistent row fails closed. Real service
 * and repository; the connection is a fake that answers by SQL text.
 */

jest.mock("../server/config/db", () => ({ query: jest.fn(), getConnection: jest.fn() }));

const ownershipRepo = require("../server/repositories/pageOwnership.repository");
const ownership = require("../server/services/pageOwnership.service");

const ALL_TABLES = ["page_versions", "generator_drafts", "recruitment_update_workspaces", "automation_audit_log", "page_management_classifications"];

function fakeConn({
  page = { id: 9, slug: "board-exam-calendar", recruitment_id: null, recruitment_event_id: null, deleted: 0, content: "<old/>" },
  tables = ALL_TABLES,
  draftColumns = ["id", "recruitment_id", "published_page_id"],
  recruitments = [],
  versions = [],
  drafts = [],
  workspaces = [],
  audits = [],
  decisions = [],
  fail = {}
} = {}) {
  const sql = [];
  const query = jest.fn(async (text, params) => {
    sql.push(text);
    const failing = Object.keys(fail).find((needle) => text.includes(needle));
    if (failing) throw Object.assign(new Error(`fail ${failing}`), { code: fail[failing] });
    if (/information_schema\.tables/.test(text)) return [tables.includes(params[0]) ? [{ ok: 1 }] : []];
    if (/information_schema\.columns/.test(text)) return [draftColumns.map((columnName) => ({ columnName }))];
    if (/FROM pages WHERE id = \?.*FOR UPDATE/.test(text)) return [page ? [{ ...page }] : []];
    if (/FROM recruitments WHERE id IN/.test(text)) return [recruitments];
    if (/FROM page_versions/.test(text)) return [versions];
    if (/FROM generator_drafts/.test(text)) return [drafts];
    if (/FROM recruitment_update_workspaces/.test(text)) return [workspaces];
    if (/FROM automation_audit_log/.test(text)) return [audits];
    if (/FROM page_management_classifications/.test(text)) return [decisions];
    return [[]];
  });
  return { query, sql };
}

const lock = (conn) => ownership.lockStandaloneMutable(conn, 9, "regenerate");
const refusalOf = async (conn) => {
  try {
    await lock(conn);
    return "allowed";
  } catch (err) {
    return `${err.statusCode}:${err.code}`;
  }
};
// The decision records the recruitment history it covered (one page_version row of recruitment #4).
const DECISION = {
  page_id: 9,
  classification: "standalone",
  slug_at_decision: "board-exam-calendar",
  reason: "confirmed by an admin",
  decided_by: "admin",
  evidence_json: JSON.stringify({ previousClassification: "former_recruitment", formerRecruitmentIds: [4], historySources: { page_version: 1 } })
};

beforeEach(() => ownershipRepo.resetSchemaCache());

test("lock order: the page row FOR UPDATE first, then every history source and the decision as locking reads", async () => {
  const conn = fakeConn();
  const out = await lock(conn);
  expect(out.ownership).toMatchObject({ classification: "legacy_unclassified", standaloneMutable: true });
  expect(out.row).toMatchObject({ id: 9 });
  const dataReads = conn.sql.filter((s) => !/information_schema/.test(s));
  expect(dataReads[0]).toMatch(/SELECT \* FROM pages WHERE id = \? LIMIT 1 FOR UPDATE/);
  for (const table of ["page_versions", "generator_drafts", "recruitment_update_workspaces", "automation_audit_log", "page_management_classifications"]) {
    const read = dataReads.find((s) => s.includes(`FROM ${table}`));
    expect(read).toMatch(/LOCK IN SHARE MODE$/);
  }
  expect(dataReads.find((s) => s.includes("FROM automation_audit_log"))).not.toMatch(/LIMIT/);
});

test.each([
  ["page_versions", { versions: [{ page_id: 9, recruitment_id: 4, n: 1 }] }],
  ["published draft", { drafts: [{ page_id: 9, recruitment_id: 4, n: 1 }] }],
  ["update workspace", { workspaces: [{ base_page_id: 9, published_page_id: null, recruitment_id: 4 }] }],
  ["association audit", { audits: [{ entity_id: 9, detail_json: JSON.stringify({ previous: { recruitmentId: 4 }, next: { recruitmentId: null } }) }] }]
])("history in %s → former recruitment, refused", async (_label, history) => {
  expect(await refusalOf(fakeConn(history))).toBe("409:page_classification_review_required");
});

test("a bound page (recruitment or orphan) is refused without reading history", async () => {
  const bound = { id: 9, slug: "ssc-cgl-2026", recruitment_id: 7, recruitment_event_id: 70, deleted: 0 };
  expect(await refusalOf(fakeConn({ page: bound, recruitments: [{ id: 7, title: "SSC CGL" }] }))).toBe("409:recruitment_page_managed_in_recruitment");
  const orphan = fakeConn({ page: bound, recruitments: [] });
  expect(await refusalOf(orphan)).toBe("409:recruitment_page_managed_in_recruitment");
  expect(orphan.sql.some((s) => /page_versions|generator_drafts|automation_audit_log/.test(s))).toBe(false);
  const unreadable = fakeConn({ page: bound, fail: { "FROM recruitments": "ER_NO_SUCH_TABLE" } });
  expect(await refusalOf(unreadable)).toBe("409:recruitment_page_managed_in_recruitment");
});

test("a confirmed Standalone decision allows a page with history; without it the page is refused", async () => {
  const history = { versions: [{ page_id: 9, recruitment_id: 4, n: 1 }] };
  expect(await refusalOf(fakeConn({ ...history, decisions: [DECISION] }))).toBe("allowed");
  expect(await refusalOf(fakeConn({ ...history, decisions: [] }))).toBe("409:page_classification_review_required");
});

test("history recorded after the decision (a later bind / unbind) supersedes it → refused again", async () => {
  const laterAudit = { entity_id: 9, detail_json: JSON.stringify({ previous: { recruitmentId: 5 }, next: { recruitmentId: null } }) };
  const conn = fakeConn({ versions: [{ page_id: 9, recruitment_id: 4, n: 1 }], audits: [laterAudit], decisions: [DECISION] });
  expect(await refusalOf(conn)).toBe("409:page_classification_review_required");
  const more = fakeConn({ versions: [{ page_id: 9, recruitment_id: 4, n: 2 }], decisions: [DECISION] });
  expect(await refusalOf(more)).toBe("409:page_classification_review_required");
  const { ownership: own } = await ownership.lockOwnership(fakeConn({ versions: [{ page_id: 9, recruitment_id: 4, n: 2 }], decisions: [DECISION] }), 9);
  expect(own).toMatchObject({ classification: "former_recruitment", standaloneDecisionSuperseded: true, standaloneDecision: { superseded: true } });
});

test("a decision stored without a watermark covers no history (fail closed)", async () => {
  const bare = { ...DECISION, evidence_json: null };
  expect(await refusalOf(fakeConn({ versions: [{ page_id: 9, recruitment_id: 4, n: 1 }], decisions: [bare] }))).toBe("409:page_classification_review_required");
  expect(await refusalOf(fakeConn({ decisions: [bare] }))).toBe("allowed");
});

test("backfill audit rows of the page count as recruitment history", async () => {
  const conn = fakeConn({ audits: [{ entity_id: 9, detail_json: JSON.stringify({ previous: { recruitmentId: null }, next: { recruitmentId: 6 } }) }] });
  expect(await refusalOf(conn)).toBe("409:page_classification_review_required");
  expect(conn.sql.find((s) => s.includes("FROM automation_audit_log"))).toMatch(/action LIKE 'backfill\.%'/);
});

test.each(["page_versions", "generator_drafts", "recruitment_update_workspaces", "automation_audit_log"])(
  "history table %s missing at write time → unresolved, even with a Standalone decision",
  async (missing) => {
    const tables = ALL_TABLES.filter((t) => t !== missing);
    expect(await refusalOf(fakeConn({ tables }))).toBe("503:page_ownership_unavailable");
    expect(await refusalOf(fakeConn({ tables, decisions: [DECISION] }))).toBe("503:page_ownership_unavailable");
  }
);

test("generator_drafts without the recruitment columns → unresolved at write time", async () => {
  expect(await refusalOf(fakeConn({ draftColumns: ["id", "published_page_id"] }))).toBe("503:page_ownership_unavailable");
});

test.each([
  ["a history read fails (lock wait timeout)", { "FROM page_versions": "ER_LOCK_WAIT_TIMEOUT" }],
  ["a history read deadlocks", { "FROM automation_audit_log": "ER_LOCK_DEADLOCK" }],
  ["the decision read fails", { "FROM page_management_classifications": "ER_LOCK_WAIT_TIMEOUT" }]
])("%s → unresolved (fail closed)", async (_label, fail) => {
  expect(await refusalOf(fakeConn({ fail, decisions: [DECISION] }))).toBe("503:page_ownership_unavailable");
});

test("without the decision store (migration pending) a page without history stays a legacy standalone page", async () => {
  const tables = ALL_TABLES.filter((t) => t !== "page_management_classifications");
  expect(await refusalOf(fakeConn({ tables }))).toBe("allowed");
  expect(await refusalOf(fakeConn({ tables, versions: [{ page_id: 9, recruitment_id: 4, n: 1 }] }))).toBe("409:page_classification_review_required");
});

test("an unbound row that still carries a stage event is unresolved", async () => {
  const page = { id: 9, slug: "x", recruitment_id: null, recruitment_event_id: 70, deleted: 0 };
  expect(await refusalOf(fakeConn({ page, decisions: [DECISION] }))).toBe("503:page_ownership_unavailable");
});

test("a missing page, a lock error on the page row, or no transaction connection never passes", async () => {
  expect(await refusalOf(fakeConn({ page: null }))).toBe("404:page_not_found");
  await expect(lock(fakeConn({ fail: { "FROM pages WHERE id": "ER_LOCK_DEADLOCK" } }))).rejects.toMatchObject({ code: "ER_LOCK_DEADLOCK" });
  await expect(ownership.lockStandaloneMutable(null, 9, "regenerate")).rejects.toMatchObject({ statusCode: 503, code: "page_ownership_unavailable" });
  await expect(ownership.lockStandaloneMutable(fakeConn(), 0, "regenerate")).rejects.toMatchObject({ statusCode: 503 });
});

test("list / pre-check reads stay non-locking and lenient about absent tables", async () => {
  const conn = fakeConn({ tables: ["page_versions"] });
  const out = await ownershipRepo.findRecruitmentHistoryEvidence([9], conn);
  expect(out.unavailable).toEqual([]);
  expect(conn.sql.filter((s) => /LOCK IN SHARE MODE|FOR UPDATE/.test(s))).toEqual([]);
  expect(conn.sql.find((s) => s.includes("FROM page_versions"))).toBeDefined();
});
