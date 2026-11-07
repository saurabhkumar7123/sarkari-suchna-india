"use strict";

/**
 * Reviewer decisions for Important Dates conflicts (dateConflictResolution.service + routes):
 * session identity only, server-side validation, audit in the same transaction, idempotent
 * repeats, stale/concurrent refusal, rejected value kept in history.
 */

jest.mock("../server/config/db", () => ({ getConnection: jest.fn(), query: jest.fn() }));
jest.mock("../server/repositories/generatorDraft.repository", () => ({
  findById: jest.fn(),
  findByIdForUpdate: jest.fn(),
  updateDraft: jest.fn()
}));
jest.mock("../server/services/recruitmentPageLink.service", () => ({ resolveCanonicalPublicPage: jest.fn() }));
jest.mock("../server/repositories/page.repository", () => ({ findAdminPageBySlug: jest.fn() }));
jest.mock("../server/repositories/enterprise/recruitmentEnterprise.repository", () => ({ getByRecruitmentId: jest.fn(async () => null) }));
jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => {}) }));
jest.mock("../server/services/associationAudit.service", () => ({
  ...jest.requireActual("../server/services/associationAudit.service"),
  assertAuditReady: jest.fn(async () => {})
}));
jest.mock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require("fs");
const path = require("path");
const db = require("../server/config/db");
const repo = require("../server/repositories/generatorDraft.repository");
const linkService = require("../server/services/recruitmentPageLink.service");
const pageRepo = require("../server/repositories/page.repository");
const auditRepo = require("../server/repositories/enterprise/auditEnterprise.repository");
const service = require("../server/services/dateConflictResolution.service");

const ROOT = path.join(__dirname, "..");
const SLUG = "example-board-2026";
const EXISTING = "[Section: Short Information]\nExample Board.\n\n[Section: Important Dates]\nApplication Last Date : 10.01.2027\nAdmit Card Release Date : 05.02.2027";
const UPDATE = "[Section: Important Dates]\nAdmit Card : 12 February 2027";
const ADMIN = { actor: "admin", actorId: "1", ip: "127.0.0.1", userAgent: "jest", requestId: "r-1", workflow: "generator.date_conflict_resolution" };

let store;
let audits;
let lockChain;

function clone(x) {
  return JSON.parse(JSON.stringify(x));
}

/** Connection whose FOR UPDATE read holds a row lock until commit / rollback (InnoDB-like). */
function newConn() {
  let release = null;
  const conn = {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => release && release()),
    rollback: jest.fn(async () => release && release()),
    release: jest.fn(),
    query: jest.fn(async (sql, params) => {
      if (/INSERT INTO automation_audit_log/.test(sql)) audits.push({ sql, params, detail: JSON.parse(params[3]) });
      return [{ affectedRows: 1 }];
    }),
    acquire: async () => {
      const prev = lockChain;
      let done;
      lockChain = new Promise((r) => (done = r));
      release = () => {
        const d = done;
        release = null;
        d();
      };
      await prev;
    }
  };
  return conn;
}

beforeEach(() => {
  jest.clearAllMocks();
  audits = [];
  lockChain = Promise.resolve();
  store = { id: 21, title: "Admit card update", slug_hint: SLUG, status: "draft", recruitment_id: 14, recruitment_event_id: 90, payload: { data: UPDATE } };
  db.getConnection.mockImplementation(async () => newConn());
  repo.findById.mockImplementation(async () => clone(store));
  repo.findByIdForUpdate.mockImplementation(async (conn) => {
    await conn.acquire();
    return clone(store);
  });
  repo.updateDraft.mockImplementation(async (_id, { payload }) => {
    store.payload = clone(payload);
    return true;
  });
  linkService.resolveCanonicalPublicPage.mockResolvedValue({ status: "unique", page: { id: 14, slug: SLUG } });
  pageRepo.findAdminPageBySlug.mockResolvedValue({ id: 14, slug: SLUG, title: "Example Board 2026", status: "latest job", raw_text: EXISTING, updated_at: "2026-10-01 10:00:00" });
});

async function currentConflict() {
  const preview = await service.buildPublishPreview(21, { text: UPDATE });
  return preview.conflicts[0];
}

function body(conflict, decision, extra = {}) {
  const cand = decision === "accept_existing" ? conflict.candidates[0] : decision === "accept_proposed" ? conflict.candidates[1] : null;
  return { conflictId: conflict.conflictId, decision, ...(cand ? { candidateId: cand.candidateId } : {}), reason: "Checked against the official admit card notice PDF.", expectedRevision: 0, ...extra };
}

describe("preview", () => {
  test("shows old and new values with labels, sources and status, and blocks while unresolved", async () => {
    const p = await service.buildPublishPreview(21, { text: UPDATE });
    expect(p.applies).toBe(true);
    expect(p.gate).toMatchObject({ allowed: false, unresolved: 1 });
    expect(p.conflicts[0]).toMatchObject({ factLabel: "Admit Card Date", status: "unresolved" });
    expect(p.conflicts[0].candidates.map((c) => [c.origin, c.value, c.rows[0].label, c.evidenceStatus])).toEqual([
      ["existing", "05.02.2027", "Admit Card Release Date", "unavailable"],
      ["proposed", "12 February 2027", "Admit Card", "unavailable"]
    ]);
    expect(p.conflicts[0].candidates[0].sources[0]).toMatchObject({ name: `Published page /${SLUG} — Example Board 2026`, url: `/admin/recruitments?section=standalone&q=${SLUG}` });
    expect(p.editorMatchesSavedDraft).toBe(true);
    expect((await service.buildPublishPreview(21, { text: `${UPDATE}\nExam Date : 01.03.2027` })).editorMatchesSavedDraft).toBe(false);
  });
});

describe("resolve", () => {
  test("an authorized reviewer records a decision: session identity, audit row in the same transaction, rejected value kept", async () => {
    const c = await currentConflict();
    const out = await service.resolveDateConflict(21, body(c, "accept_proposed"), ADMIN);
    expect(out).toMatchObject({ unchanged: false, status: "resolved", revision: 1, chosenValue: "12 February 2027" });
    const record = store.payload.dateConflictResolutions[c.conflictId];
    expect(record).toMatchObject({ decision: "accept_proposed", by: "admin", byId: "1", revision: 1, chosenCandidateId: c.candidates[1].candidateId, reason: "Checked against the official admit card notice PDF." });
    expect(record.rejected).toEqual([expect.objectContaining({ origin: "existing", value: "05.02.2027", labels: ["Admit Card Release Date"] })]);
    expect(audits).toHaveLength(1);
    expect(audits[0].params[0]).toBe("admin");
    expect(audits[0].params[1]).toBe(21);
    expect(audits[0].params[2]).toBe("date_conflict.accept_proposed");
    expect(audits[0].detail).toMatchObject({ conflictId: c.conflictId, previousStatus: "unresolved", status: "resolved", previous: null, revision: 1, pageSlug: SLUG, recruitmentId: 14 });
    // Now the preview uses the accepted value only.
    const p = await service.buildPublishPreview(21, { text: UPDATE });
    expect(p.gate.allowed).toBe(true);
    expect(p.combinedText).toMatch(/Admit Card : 12 February 2027/);
    expect(p.combinedText).not.toMatch(/05\.02\.2027/);
  });

  test("changing a decision keeps the previous one in history and audits the change", async () => {
    const c = await currentConflict();
    await service.resolveDateConflict(21, body(c, "accept_proposed"), ADMIN);
    const out = await service.resolveDateConflict(21, body(c, "accept_existing", { expectedRevision: 1 }), ADMIN);
    expect(out).toMatchObject({ revision: 2, chosenValue: "05.02.2027" });
    const record = store.payload.dateConflictResolutions[c.conflictId];
    expect(record.history).toEqual([expect.objectContaining({ decision: "accept_proposed", chosenValue: "12 February 2027", revision: 1, by: "admin" })]);
    expect(audits[1].detail.previous).toMatchObject({ decision: "accept_proposed", revision: 1 });
  });

  test("unable to verify is recorded but designates no value", async () => {
    const c = await currentConflict();
    await service.resolveDateConflict(21, body(c, "unable_to_verify"), ADMIN);
    expect(store.payload.dateConflictResolutions[c.conflictId]).toMatchObject({ status: "unable_to_verify", chosen: null, chosenCandidateId: null });
    const p = await service.buildPublishPreview(21, { text: UPDATE });
    expect(p.conflicts[0].status).toBe("unable_to_verify");
    expect(p.gate.allowed).toBe(false);
    expect(p.combinedText).toMatch(/05\.02\.2027/);
    expect(p.combinedText).toMatch(/12 February 2027/);
  });

  test("a repeated identical request is a no-op: no new revision, no second audit row", async () => {
    const c = await currentConflict();
    await service.resolveDateConflict(21, body(c, "accept_proposed"), ADMIN);
    const again = await service.resolveDateConflict(21, body(c, "accept_proposed"), ADMIN);
    expect(again).toMatchObject({ unchanged: true, revision: 1 });
    expect(audits).toHaveLength(1);
    expect(repo.updateDraft).toHaveBeenCalledTimes(1);
  });

  test("concurrent requests serialize on the draft row: one wins, the other is refused as stale", async () => {
    const c = await currentConflict();
    const results = await Promise.allSettled([
      service.resolveDateConflict(21, body(c, "accept_proposed"), ADMIN),
      service.resolveDateConflict(21, body(c, "accept_existing"), ADMIN)
    ]);
    expect(results[0]).toMatchObject({ status: "fulfilled", value: expect.objectContaining({ revision: 1 }) });
    expect(results[1]).toMatchObject({ status: "rejected", reason: expect.objectContaining({ statusCode: 409, code: "date_conflict_stale" }) });
    expect(audits).toHaveLength(1);
    expect(store.payload.dateConflictResolutions[c.conflictId].decision).toBe("accept_proposed");
  });

  test("concurrent identical requests produce one decision and one audit row", async () => {
    const c = await currentConflict();
    const [a, b] = await Promise.all([
      service.resolveDateConflict(21, body(c, "accept_proposed"), ADMIN),
      service.resolveDateConflict(21, body(c, "accept_proposed"), ADMIN)
    ]);
    expect([a.unchanged, b.unchanged].sort()).toEqual([false, true]);
    expect(audits).toHaveLength(1);
  });

  test("no session actor → 401 before anything is read or written", async () => {
    const c = await currentConflict();
    await expect(service.resolveDateConflict(21, body(c, "accept_proposed"), {})).rejects.toMatchObject({ statusCode: 401 });
    expect(db.getConnection).not.toHaveBeenCalled();
    expect(repo.updateDraft).not.toHaveBeenCalled();
  });

  test.each([
    ["forged reviewer field", (c) => body(c, "accept_proposed", { by: "someone-else" }), "reviewer_identity_not_accepted"],
    ["forged reviewer id", (c) => body(c, "accept_proposed", { reviewerId: 7 }), "reviewer_identity_not_accepted"],
    ["malformed conflict id", (c) => body(c, "accept_proposed", { conflictId: "dc-<script>" }), "invalid_conflict_id"],
    ["unknown decision", (c) => body(c, "accept_proposed", { decision: "accept_newest" }), "invalid_decision"],
    ["malformed candidate id", (c) => body(c, "accept_proposed", { candidateId: "c-zz" }), "invalid_candidate_id"],
    ["a value with unable_to_verify", (c) => ({ ...body(c, "unable_to_verify"), candidateId: c.candidates[0].candidateId }), "invalid_candidate_id"],
    ["missing reason", (c) => body(c, "accept_proposed", { reason: undefined }), "reason_required"],
    ["short reason", (c) => body(c, "accept_proposed", { reason: "ok" }), "reason_required"],
    ["non-integer expected revision", (c) => body(c, "accept_proposed", { expectedRevision: "0" }), "invalid_expected_revision"]
  ])("%s is rejected (400) and nothing is written", async (_name, make, code) => {
    const c = await currentConflict();
    await expect(service.resolveDateConflict(21, make(c), ADMIN)).rejects.toMatchObject({ statusCode: 400, code });
    expect(repo.updateDraft).not.toHaveBeenCalled();
    expect(audits).toHaveLength(0);
    expect(auditRepo.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: "date_conflict_resolution_rejected", actor: "admin", status: "rejected" }));
  });

  test("a well-formed but unknown conflict id is 404 and rolls back", async () => {
    await expect(
      service.resolveDateConflict(21, { conflictId: "dc-0000000000000000", decision: "unable_to_verify", reason: "Not present anywhere at all.", expectedRevision: 0 }, ADMIN)
    ).rejects.toMatchObject({ statusCode: 404, code: "conflict_not_found" });
    expect(repo.updateDraft).not.toHaveBeenCalled();
  });

  test("the accepted value must belong to the chosen side", async () => {
    const c = await currentConflict();
    await expect(
      service.resolveDateConflict(21, body(c, "accept_existing", { candidateId: c.candidates[1].candidateId }), ADMIN)
    ).rejects.toMatchObject({ statusCode: 400, code: "invalid_candidate_id" });
  });

  test("published drafts cannot be changed", async () => {
    const c = await currentConflict();
    store.status = "published";
    await expect(service.resolveDateConflict(21, body(c, "accept_proposed"), ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "draft_not_open" });
  });

  test("a stale expected revision is refused", async () => {
    const c = await currentConflict();
    await service.resolveDateConflict(21, body(c, "accept_proposed"), ADMIN);
    await expect(service.resolveDateConflict(21, body(c, "unable_to_verify"), ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "date_conflict_stale" });
  });
});

describe("routes", () => {
  test("new endpoints are mounted behind the admin session + CSRF middleware", () => {
    const routes = fs.readFileSync(path.join(ROOT, "server/api/admin/generatorDraft.routes.js"), "utf8");
    expect(routes).toMatch(/router\.post\(\s*"\/generator-drafts\/:id\/publish-preview"/);
    expect(routes).toMatch(/router\.post\(\s*"\/generator-drafts\/:id\/date-conflicts\/resolve"/);
    const prot = fs.readFileSync(path.join(ROOT, "server/api/admin/protected.routes.js"), "utf8");
    const at = (s) => prot.indexOf(s);
    expect(at("router.use(verifyToken);")).toBeGreaterThan(-1);
    expect(at("router.use(csrfProtection);")).toBeGreaterThan(at("router.use(verifyToken);"));
    expect(at('router.use(require("./generatorDraft.routes"));')).toBeGreaterThan(at("router.use(csrfProtection);"));
  });

  test("the decision handler takes the reviewer from the authenticated session only", () => {
    const src = fs.readFileSync(path.join(ROOT, "server/controllers/admin/generatorDraft.controller.js"), "utf8");
    const handler = src.slice(src.indexOf("async function resolveGeneratorDraftDateConflict"), src.indexOf("async function listGeneratorDrafts"));
    expect(handler).toMatch(/auditContextFromRequest\(\s*req,/);
    expect(handler).not.toMatch(/req\.body\.(by|actor|reviewer|user)/);
  });
});