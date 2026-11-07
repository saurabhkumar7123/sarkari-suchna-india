"use strict";

/**
 * A date-conflict decision applies only to the rows it was recorded for. Draft saves (Generator
 * save and Template Builder re-render) that change the decided date's rows invalidate it for good:
 * removing and re-adding the conflict never revives the old decision. Unrelated edits keep it.
 * Real dateConflictResolution + generatorDraft services; repositories are in-memory fakes.
 */

jest.mock("../server/config/db", () => ({ getConnection: jest.fn(), query: jest.fn() }));
jest.mock("../server/repositories/generatorDraft.repository", () => ({
  tableExists: jest.fn(async () => true),
  linkageColumnsExist: jest.fn(async () => true),
  countByStatus: jest.fn(async () => 0),
  insertDraft: jest.fn(async () => 99),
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
jest.mock("../server/services/recruitmentReview.service", () => ({ syncDraftHumanEdit: jest.fn(async () => {}) }));
jest.mock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const db = require("../server/config/db");
const repo = require("../server/repositories/generatorDraft.repository");
const linkService = require("../server/services/recruitmentPageLink.service");
const pageRepo = require("../server/repositories/page.repository");
const auditRepo = require("../server/repositories/enterprise/auditEnterprise.repository");
const service = require("../server/services/dateConflictResolution.service");
const drafts = require("../server/services/generatorDraft.service");
const dc = require("../server/lib/recruitment/dateConflicts");
const { resolveCombinedPublishContent } = require("../server/lib/recruitment/combinedPublishContent");

const SLUG = "example-board-2026";
const EXISTING = "[Section: Short Information]\nExample Board.\n\n[Section: Important Dates]\nApplication Last Date : 10.01.2027\nAdmit Card Release Date : 05.02.2027\nExam Date : 20.02.2027";
const UPDATE = "[Section: Important Dates]\nAdmit Card : 12 February 2027\n\n[Section: Admit Card Details]\nAdmit card released.";
const ADMIN = { actor: "admin", actorId: "1", ip: "127.0.0.1", userAgent: "jest", requestId: "r-1", workflow: "generator.date_conflict_resolution" };
const PAGE = { id: 14, slug: SLUG, title: "Example Board 2026", status: "admit card", raw_text: EXISTING, updated_at: "2026-10-01 10:00:00" };

let store;
let audits;
const clone = (x) => JSON.parse(JSON.stringify(x));

beforeEach(() => {
  jest.clearAllMocks();
  audits = [];
  store = { id: 21, title: "Admit card update", slug_hint: SLUG, status: "draft", recruitment_id: 14, recruitment_event_id: 90, payload: { title: "Admit card update", data: UPDATE } };
  db.getConnection.mockImplementation(async () => ({
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    query: jest.fn(async (sql, params) => {
      if (/INSERT INTO automation_audit_log/.test(sql)) audits.push({ params, detail: JSON.parse(params[3]) });
      return [{ affectedRows: 1 }];
    })
  }));
  repo.findById.mockImplementation(async () => clone(store));
  repo.findByIdForUpdate.mockImplementation(async () => clone(store));
  repo.updateDraft.mockImplementation(async (_id, { payload }) => {
    store.payload = clone(payload);
    return true;
  });
  linkService.resolveCanonicalPublicPage.mockResolvedValue({ status: "unique", page: { id: 14, slug: SLUG } });
  pageRepo.findAdminPageBySlug.mockResolvedValue({ ...PAGE });
});

const save = (data, extra = {}) => drafts.saveDraft({ id: 21, payload: { title: "Admit card update", data, ...extra } });
const preview = () => service.buildPublishPreview(21, {});
const admitConflict = async () => (await preview()).conflicts.find((c) => c.fact === "admit_card_release_date");

async function accept(decision = "accept_proposed", expectedRevision = 0) {
  const c = await admitConflict();
  const cand = c.candidates.find((x) => x.origin === (decision === "accept_existing" ? "existing" : "proposed"));
  return service.resolveDateConflict(21, { conflictId: c.conflictId, decision, candidateId: cand.candidateId, reason: "Checked against the official admit card notice.", expectedRevision }, ADMIN);
}

/** The gate Manual Publish itself evaluates for the saved draft and the current page. */
function publishGate(text = store.payload.data) {
  const out = resolveCombinedPublishContent({
    draftRow: clone(store),
    recruitmentId: 14,
    resolution: { status: "unique", page: { id: 14, slug: SLUG } },
    oldSlug: SLUG,
    existingPage: { ...PAGE },
    text
  });
  return { gate: out.dateConflictGate, code: dc.gateRefusalCode(out.dateConflictGate), conflicts: out.dateConflicts };
}

describe("decisions are bound to the rows they were recorded for", () => {
  test("the recorded decision carries its basis and resolves the conflict", async () => {
    await accept();
    const c = await admitConflict();
    expect(store.payload.dateConflictResolutions[c.conflictId]).toMatchObject({ fact: "admit_card_release_date", basis: c.basis, revision: 1 });
    expect(c.status).toBe("resolved");
    expect(publishGate().gate.allowed).toBe(true);
  });

  test("conflict removed, then reintroduced unchanged: the old decision never revives", async () => {
    await accept();
    const before = await admitConflict();
    await save("[Section: Admit Card Details]\nAdmit card released.");
    expect((await preview()).conflicts).toEqual([]);
    await save(UPDATE);
    const again = await admitConflict();
    expect(again.conflictId).toBe(before.conflictId);
    expect(again).toMatchObject({ status: "unresolved", resolution: null, revision: 1, staleResolution: { reason: "draft_dates_changed", previous: expect.objectContaining({ decision: "accept_proposed", revision: 1 }) } });
    expect(store.payload.dateConflictInvalidations[before.conflictId]).toMatchObject({ revision: 1, reason: "draft_dates_changed" });
    const gate = publishGate();
    expect(gate.gate).toMatchObject({ allowed: false, stale: 1 });
    expect(gate.code).toBe("date_conflict_stale");
  });

  test("body edited for the decided date (value changed and changed back) makes the decision stale", async () => {
    await accept();
    await save(UPDATE.replace("12 February 2027", "13 February 2027"));
    expect((await admitConflict()).status).toBe("unresolved");
    await save(UPDATE);
    expect(await admitConflict()).toMatchObject({ status: "unresolved", staleResolution: { reason: "draft_dates_changed" } });
  });

  test("label changed: another conflict identity, the old decision does not apply to it", async () => {
    await accept();
    const before = await admitConflict();
    await save(UPDATE.replace("Admit Card : ", "Admit Card Date : "));
    const relabelled = await admitConflict();
    expect(relabelled.conflictId).not.toBe(before.conflictId);
    expect(relabelled.status).toBe("unresolved");
    expect(publishGate().code).toBe("date_conflict_unresolved");
  });

  test("date changed: a decision for the earlier value does not resolve the new one", async () => {
    await accept();
    await save(UPDATE.replace("12 February 2027", "14 February 2027"));
    const c = await admitConflict();
    expect(c.status).toBe("unresolved");
    expect(c.candidates.map((x) => x.value)).toContain("14 February 2027");
  });

  test("unrelated edits (another date's row, other sections) keep the decision", async () => {
    await accept();
    await save(`${UPDATE.replace("Admit card released.", "Admit card released. Download it from the official website.")}\n\n[Section: Important Links]\nOfficial Website=https://example.gov.in/`);
    await save(store.payload.data.replace("Admit Card : 12 February 2027", "Admit Card : 12 February 2027\nResult Date : 30.04.2027"));
    expect(store.payload.dateConflictInvalidations).toBeUndefined();
    expect((await admitConflict()).status).toBe("resolved");
    expect(publishGate().gate.allowed).toBe(true);
  });

  test("a legitimate unchanged repeat: saving the same body and repeating the decision change nothing", async () => {
    await accept();
    await save(UPDATE);
    expect((await admitConflict()).status).toBe("resolved");
    const again = await accept("accept_proposed", 1);
    expect(again).toMatchObject({ unchanged: true, revision: 1 });
    expect(audits).toHaveLength(1);
  });

  test("a stale decision needs a fresh reviewer action; the repeat is recorded (not a no-op) and audited", async () => {
    await accept();
    await save("[Section: Admit Card Details]\nAdmit card released.");
    await save(UPDATE);
    // A request still based on revision 0 is refused as stale.
    await expect(accept("accept_proposed", 0)).rejects.toMatchObject({ statusCode: 409, code: "date_conflict_stale" });
    const out = await accept("accept_proposed", 1);
    expect(out).toMatchObject({ unchanged: false, revision: 2, status: "resolved" });
    expect(audits).toHaveLength(2);
    expect(audits[1].params[0]).toBe("admin");
    expect(audits[1].detail).toMatchObject({ previousStatus: "stale", revision: 2, previous: expect.objectContaining({ revision: 1, staleReason: "draft_dates_changed" }) });
    const c = await admitConflict();
    expect(c.status).toBe("resolved");
    expect(store.payload.dateConflictResolutions[c.conflictId].history).toEqual([expect.objectContaining({ revision: 1, staleReason: "draft_dates_changed" })]);
    expect(publishGate().gate.allowed).toBe(true);
  });

  test("a decision recorded without a basis (before this binding existed) fails closed", async () => {
    await accept();
    const c = await admitConflict();
    delete store.payload.dateConflictResolutions[c.conflictId].basis;
    expect(await admitConflict()).toMatchObject({ status: "unresolved", staleResolution: { reason: "decision_basis_not_recorded" } });
    store.payload.dateConflictResolutions[c.conflictId].basis = "b1-0000000000000000";
    expect(await admitConflict()).toMatchObject({ status: "unresolved", staleResolution: { reason: "dates_changed_since_decision" } });
  });

  test("a client save can neither plant nor drop the invalidation ledger", async () => {
    await accept();
    const c = await admitConflict();
    await save(UPDATE, { dateConflictInvalidations: { [c.conflictId]: { revision: 99, reason: "forged" } } });
    expect(store.payload.dateConflictInvalidations).toBeUndefined();
    await save("[Section: Admit Card Details]\nAdmit card released.");
    const ledger = clone(store.payload.dateConflictInvalidations);
    await save(UPDATE, { dateConflictInvalidations: {} });
    expect(store.payload.dateConflictInvalidations).toEqual(ledger);
  });

  test("a Template Builder re-render that drops the conflicting row invalidates the decision too", async () => {
    await accept();
    const c = await admitConflict();
    await drafts.writeTemplateDraftState({}, clone(store), { payload: { ...clone(store.payload), data: "[Section: Admit Card Details]\nRe-rendered." }, serverOwnedMeta: {} });
    expect(store.payload.dateConflictInvalidations[c.conflictId]).toMatchObject({ revision: 1, reason: "draft_dates_changed" });
    await save(UPDATE);
    expect((await admitConflict()).status).toBe("unresolved");
  });

  test("rejected attempts are audited as rejected, never as decisions", async () => {
    const c = await admitConflict();
    await expect(service.resolveDateConflict(21, { conflictId: c.conflictId, decision: "accept_proposed", candidateId: c.candidates[1].candidateId, reason: "Checked against the notice.", expectedRevision: 0, by: "mallory" }, ADMIN)).rejects.toMatchObject({ statusCode: 400, code: "reviewer_identity_not_accepted" });
    expect(audits).toHaveLength(0);
    expect(auditRepo.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: "date_conflict_resolution_rejected", status: "rejected", actor: "admin" }));
    expect(store.payload.dateConflictResolutions).toBeUndefined();
  });
});
