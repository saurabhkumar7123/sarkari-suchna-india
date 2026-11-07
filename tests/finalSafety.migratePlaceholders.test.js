"use strict";

/**
 * server/scripts/migrate-placeholders.js rewrites pages.content and generated/jobs/{slug}.html, so it
 * must be read-only by default, and with --apply rebuild only standalone pages through the guarded
 * Standalone Regenerate path (ownership re-check, row lock, page version, compare-and-swap, atomic
 * file). Recruitment, recruitment-orphan, former-recruitment and unresolved pages are never touched;
 * an unreadable ownership fails closed, and the full classification is repeated under the row lock
 * (history / decisions that change after the plan decide). Real ownership + regenerate services;
 * repositories, pipeline and MySQL are mocked.
 */

const fs = require("fs");
const path = require("path");

jest.mock("../server/repositories/pageOwnership.repository", () => ({
  findRecruitmentsByIds: jest.fn(),
  findRecruitmentHistoryEvidence: jest.fn(),
  findStandaloneDecisions: jest.fn(),
  lockPageById: jest.fn()
}));
jest.mock("../server/repositories/page.repository", () => ({
  findRowBySlug: jest.fn(),
  replaceStandalonePageContentIfUnchanged: jest.fn()
}));
jest.mock("../generator/pipeline/generatePage", () => ({
  buildJobHtml: jest.fn(async ({ slug }) => `<html>rebuilt ${slug}</html>`),
  writeJobHtmlFileAtomic: jest.fn(async () => ({}))
}));
jest.mock("../server/services/cache.services", () => ({ invalidatePageCaches: jest.fn(async () => {}) }));
jest.mock("../server/services/relatedPages.service", () => ({ getRelatedPagesForSlug: jest.fn(async () => []) }));
jest.mock("../server/lib/relatedJobsEmbed", () => ({ embedRelatedJobsInJobHtml: (html) => html }));
jest.mock("../server/services/recruitmentPublishTransaction.service", () => ({ snapshotPageBeforeUpdate: jest.fn() }));
jest.mock("../server/config/db", () => ({ query: jest.fn(), getConnection: jest.fn(), end: jest.fn(async () => {}) }));

const db = require("../server/config/db");
const ownershipRepo = require("../server/repositories/pageOwnership.repository");
const pageRepository = require("../server/repositories/page.repository");
const pipeline = require("../generator/pipeline/generatePage");
const publishTransaction = require("../server/services/recruitmentPublishTransaction.service");
const script = require("../server/scripts/migrate-placeholders");

const row = (id, slug, recruitmentId = null) => ({ id, slug, recruitment_id: recruitmentId, recruitment_event_id: recruitmentId ? id * 10 : null, deleted: 0, title: slug, raw_text: "t", status: "latest job", content: "<html>{{postName}}</html>" });
const PAGES = [
  row(1, "legacy-standalone"),
  row(2, "ssc-cgl-2026", 7),
  row(3, "orphan-page", 99),
  row(4, "former-recruitment-page"),
  row(5, "confirmed-standalone"),
  row(6, "../escape")
];

let conn;
let locked;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  db.query.mockImplementation(async (sql) => (/content LIKE '%\{\{%'/.test(sql) ? [PAGES.map((p) => ({ id: p.id, slug: p.slug, recruitment_id: p.recruitment_id, recruitment_event_id: p.recruitment_event_id }))] : [[]]));
  ownershipRepo.findRecruitmentsByIds.mockResolvedValue(new Map([[7, { id: 7, title: "SSC CGL 2026" }]]));
  ownershipRepo.findRecruitmentHistoryEvidence.mockResolvedValue({
    byPage: new Map([
      [4, [{ source: "page_version", recruitmentId: 7, count: 1 }]],
      [5, [{ source: "page_version", recruitmentId: 8, count: 1 }]]
    ]),
    unavailable: []
  });
  // Decision of page 5, taken after its page_version history (watermark = that history).
  ownershipRepo.findStandaloneDecisions.mockResolvedValue({ ready: true, byPage: new Map([[5, { classification: "standalone", decidedBy: "admin", historyWatermark: { page_version: 1 } }]]) });
  pageRepository.findRowBySlug.mockImplementation(async (slug) => {
    const p = PAGES.find((x) => x.slug === slug);
    return p ? { ...p } : null;
  });
  pageRepository.replaceStandalonePageContentIfUnchanged.mockResolvedValue(true);
  publishTransaction.snapshotPageBeforeUpdate.mockResolvedValue({ skipped: false, versionId: 70 });
  locked = null;
  conn = {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    query: jest.fn(async (sql, params) => {
      if (!/FOR UPDATE/.test(sql)) return [[]];
      const p = locked || PAGES.find((x) => x.id === params[0]);
      return [[{ ...p }]];
    })
  };
  db.getConnection.mockResolvedValue(conn);
  ownershipRepo.lockPageById.mockImplementation(async (c, id) => {
    const [[r]] = await c.query("SELECT * FROM pages WHERE id = ? LIMIT 1 FOR UPDATE", [id]);
    return r || null;
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  process.exitCode = 0;
});

/** Overrides only the locked (write-time) read: the plan and the pre-check keep the beforeEach data. */
function atWriteTime(fn, impl) {
  const planned = fn.getMockImplementation();
  fn.mockImplementation((ids, executor, opts) => (opts && opts.forWrite ? impl(ids, executor, opts) : planned(ids, executor, opts)));
}

const writtenSlugs = () => pipeline.writeJobHtmlFileAtomic.mock.calls.map((c) => c[0]);
const swappedIds = () => pageRepository.replaceStandalonePageContentIfUnchanged.mock.calls.map((c) => c[0]);

test("default run is read-only: it plans, but nothing is built, locked, snapshotted, swapped or written", async () => {
  const out = await script.run({ argv: [] });
  expect(out.apply).toBe(false);
  expect(out.eligible).toEqual(["legacy-standalone", "confirmed-standalone"]);
  expect(out.refused).toEqual([
    { id: 2, slug: "ssc-cgl-2026", reason: "recruitment" },
    { id: 3, slug: "orphan-page", reason: "recruitment_orphan" },
    { id: 4, slug: "former-recruitment-page", reason: "former_recruitment" },
    { id: 6, slug: "../escape", reason: "page_slug_unsafe" }
  ]);
  expect(db.query.mock.calls.every(([sql]) => /^\s*SELECT /.test(sql))).toBe(true);
  expect(db.getConnection).not.toHaveBeenCalled();
  expect(pipeline.buildJobHtml).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
});

test("--apply rebuilds only standalone pages, each through the guarded regenerate path", async () => {
  const out = await script.run({ argv: ["--apply"] });
  expect(out.results.map((r) => [r.slug, r.status])).toEqual([
    ["legacy-standalone", "ok"],
    ["confirmed-standalone", "ok"]
  ]);
  expect(swappedIds()).toEqual([1, 5]);
  expect(writtenSlugs()).toEqual(["legacy-standalone", "confirmed-standalone"]);
  expect(publishTransaction.snapshotPageBeforeUpdate).toHaveBeenCalledWith(conn, expect.objectContaining({ required: true, reason: "pre_regenerate", actor: script.ACTOR }));
  for (const slug of ["ssc-cgl-2026", "orphan-page", "former-recruitment-page", "../escape"]) {
    expect(pipeline.buildJobHtml).not.toHaveBeenCalledWith(expect.objectContaining({ slug }));
  }
  // Each write re-read history and decision as locking reads on the transaction connection.
  for (const id of [1, 5]) {
    expect(ownershipRepo.lockPageById).toHaveBeenCalledWith(conn, id);
    expect(ownershipRepo.findRecruitmentHistoryEvidence).toHaveBeenCalledWith([id], conn, { forWrite: true });
    expect(ownershipRepo.findStandaloneDecisions).toHaveBeenCalledWith([id], conn, { forWrite: true });
  }
});

test("unreadable recruitment history → nothing planned, even a confirmed page is unresolved (its decision may be superseded) — fail closed", async () => {
  ownershipRepo.findRecruitmentHistoryEvidence.mockResolvedValue({ byPage: new Map(), unavailable: ["page_versions"] });
  const out = await script.run({ argv: ["--apply"] });
  expect(out.eligible).toEqual([]);
  expect(out.refused.filter((r) => r.reason === "unresolved").map((r) => r.id)).toEqual([1, 4, 5]);
  expect(out.results).toEqual([]);
  expect(swappedIds()).toEqual([]);
  expect(writtenSlugs()).toEqual([]);
  expect(conn.commit).not.toHaveBeenCalled();
});

test("history unreadable only at write time → a planned confirmed page is refused under the row lock", async () => {
  atWriteTime(ownershipRepo.findRecruitmentHistoryEvidence, async () => ({ byPage: new Map(), unavailable: ["page_versions"] }));
  const out = await script.run({ argv: ["--apply"] });
  expect(out.eligible).toEqual(["legacy-standalone", "confirmed-standalone"]);
  expect(out.results.map((r) => [r.slug, r.reason])).toEqual([
    ["legacy-standalone", "ownership_unavailable"],
    ["confirmed-standalone", "ownership_unavailable"]
  ]);
  expect(swappedIds()).toEqual([]);
  expect(writtenSlugs()).toEqual([]);
  expect(conn.commit).not.toHaveBeenCalled();
});

test("recruitment history recorded after the plan (concurrent binding + unbinding) → refused under the row lock", async () => {
  atWriteTime(ownershipRepo.findRecruitmentHistoryEvidence, async () => ({
    byPage: new Map([[1, [{ source: "association_audit", recruitmentId: 7, count: 2 }]]]),
    unavailable: []
  }));
  const out = await script.run({ argv: ["--apply"] });
  expect(out.eligible).toEqual(["legacy-standalone", "confirmed-standalone"]);
  expect(out.results.find((r) => r.slug === "legacy-standalone")).toMatchObject({ status: "failed", reason: "classification_review_required" });
  expect(out.results.find((r) => r.slug === "confirmed-standalone")).toMatchObject({ status: "ok" });
  expect(swappedIds()).toEqual([5]);
  expect(writtenSlugs()).toEqual(["confirmed-standalone"]);
});

test("a Standalone decision gone at write time → the page with history is refused under the row lock", async () => {
  atWriteTime(ownershipRepo.findStandaloneDecisions, async () => ({ ready: true, byPage: new Map() }));
  const out = await script.run({ argv: ["--apply"] });
  expect(out.results.find((r) => r.slug === "confirmed-standalone")).toMatchObject({ status: "failed", reason: "classification_review_required" });
  expect(out.results.find((r) => r.slug === "legacy-standalone")).toMatchObject({ status: "ok" });
  expect(writtenSlugs()).toEqual(["legacy-standalone"]);
});

test("a history table missing or a decision unreadable at write time → unresolved, nothing rebuilt", async () => {
  const plannedEvidence = ownershipRepo.findRecruitmentHistoryEvidence.getMockImplementation();
  atWriteTime(ownershipRepo.findRecruitmentHistoryEvidence, async () => ({ byPage: new Map(), unavailable: ["recruitment_update_workspaces"] }));
  let out = await script.run({ argv: ["--apply"] });
  expect(out.results.map((r) => r.reason)).toEqual(["ownership_unavailable", "ownership_unavailable"]);
  expect(writtenSlugs()).toEqual([]);

  jest.clearAllMocks();
  db.getConnection.mockResolvedValue(conn);
  ownershipRepo.findRecruitmentHistoryEvidence.mockImplementation(plannedEvidence);
  atWriteTime(ownershipRepo.findStandaloneDecisions, async () => {
    throw new Error("lock wait timeout");
  });
  out = await script.run({ argv: ["--apply"] });
  expect(out.results.map((r) => r.reason)).toEqual(["ownership_unavailable", "ownership_unavailable"]);
  expect(writtenSlugs()).toEqual([]);
  expect(pageRepository.replaceStandalonePageContentIfUnchanged).not.toHaveBeenCalled();
});

test("an unbound row that still carries a stage event at write time is unresolved (fail closed)", async () => {
  locked = { ...PAGES[0], recruitment_event_id: 70 };
  const out = await script.run({ argv: ["--apply"] });
  expect(out.results.every((r) => r.status === "failed" && r.reason === "ownership_unavailable")).toBe(true);
  expect(writtenSlugs()).toEqual([]);
});

test("unreadable history and no decision store → nothing is rebuilt", async () => {
  ownershipRepo.findRecruitmentHistoryEvidence.mockResolvedValue({ byPage: new Map(), unavailable: ["page_versions"] });
  ownershipRepo.findStandaloneDecisions.mockResolvedValue({ ready: false, byPage: new Map() });
  const out = await script.run({ argv: ["--apply"] });
  expect(out.eligible).toEqual([]);
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
  expect(pageRepository.replaceStandalonePageContentIfUnchanged).not.toHaveBeenCalled();
});

test("unreadable classification decisions → unresolved (fail closed)", async () => {
  ownershipRepo.findStandaloneDecisions.mockRejectedValue(new Error("db down"));
  const out = await script.run({ argv: ["--apply"] });
  expect(out.eligible).toEqual([]);
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
});

test("ownership lookup throwing aborts the run before any page is touched", async () => {
  ownershipRepo.findRecruitmentHistoryEvidence.mockRejectedValue(new Error("connection lost"));
  await expect(script.run({ argv: ["--apply"] })).rejects.toThrow("connection lost");
  expect(db.getConnection).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
});

test("a page bound to a recruitment after planning is refused by the server-side re-check", async () => {
  pageRepository.findRowBySlug.mockImplementation(async (slug) => {
    const p = PAGES.find((x) => x.slug === slug);
    return p && p.id === 1 ? { ...p, recruitment_id: 7, recruitment_event_id: 70 } : p ? { ...p } : null;
  });
  const out = await script.run({ argv: ["--apply"] });
  expect(out.results.find((r) => r.slug === "legacy-standalone")).toMatchObject({ status: "failed", reason: "recruitment_page", recruitmentId: 7 });
  expect(writtenSlugs()).toEqual(["confirmed-standalone"]);
  expect(process.exitCode).toBe(1);
  process.exitCode = 0;
});

test("a page bound between the re-check and the swap is refused under the row lock", async () => {
  locked = { ...PAGES[0], recruitment_id: 7 };
  const out = await script.run({ argv: ["--apply"] });
  expect(out.results.every((r) => r.status === "failed" && r.reason === "recruitment_page")).toBe(true);
  expect(pageRepository.replaceStandalonePageContentIfUnchanged).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
  process.exitCode = 0;
});

test("without the page version store nothing is overwritten", async () => {
  publishTransaction.snapshotPageBeforeUpdate.mockRejectedValue(Object.assign(new Error("missing"), { code: "page_version_store_unavailable" }));
  const out = await script.run({ argv: ["--apply"] });
  expect(out.results.map((r) => r.reason)).toEqual(["version_store_unavailable", "version_store_unavailable"]);
  expect(pageRepository.replaceStandalonePageContentIfUnchanged).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
  process.exitCode = 0;
});

test("large runs are split into regenerate batches within the service limit", async () => {
  const regeneratePages = jest.fn(async ({ slugs }) => ({ results: slugs.map((slug) => ({ slug, status: "ok" })) }));
  const slugs = Array.from({ length: 45 }, (_, i) => `page-${i}`);
  const results = await script.applyMigration(slugs, { regeneratePages, batchSize: 40 });
  expect(regeneratePages.mock.calls.map(([input]) => input.slugs.length)).toEqual([40, 5]);
  expect(regeneratePages.mock.calls.every(([input, opts]) => input.confirm === true && opts.actor === script.ACTOR)).toBe(true);
  expect(results).toHaveLength(45);
});

test("unknown arguments are refused (no silent apply / no typo fallthrough)", async () => {
  await expect(script.run({ argv: ["--aply"] })).rejects.toThrow(/Unknown argument/);
  expect(db.query).not.toHaveBeenCalled();
});

test("the script has no direct page or file write of its own", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "server", "scripts", "migrate-placeholders.js"), "utf8");
  expect(src).not.toMatch(/UPDATE\s+pages|INSERT\s+INTO|DELETE\s+FROM|writeFile|writeJobHtml|fs\/promises/i);
  expect(src).toMatch(/require\.main === module/);
});
