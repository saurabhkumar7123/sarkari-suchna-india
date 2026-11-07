"use strict";

/**
 * Risk C — every successful association change has a durable audit row written in the same
 * transaction as the change; a failed audit insert rolls the change back; the actor comes from the
 * authenticated server context; rebinding needs a validated reason; refusals are recorded.
 * MySQL is replaced by tests/helpers/associationAuditDbFake.js (commit publishes, rollback discards).
 */

jest.mock("../server/config/db", () => require("./helpers/associationAuditDbFake").db);
jest.mock("../server/lib/enterprise/base/schemaGuard", () => require("./helpers/associationAuditDbFake").schemaGuard);
jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => ({})) }));
jest.mock("../server/repositories/generatorDraft.repository", () => {
  const rows = new Map();
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const read = async (id) => (rows.has(Number(id)) ? clone(rows.get(Number(id))) : null);
  return {
    __rows: rows,
    tableExists: jest.fn(async () => true),
    linkageColumnsExist: jest.fn(async () => true),
    countByStatus: jest.fn(async () => 0),
    findById: jest.fn(read),
    findByIdForUpdate: jest.fn(async (_conn, id) => read(id)),
    listDraftsByRecruitmentId: jest.fn(async ({ recruitment_id }) =>
      [...rows.values()].filter((r) => Number(r.recruitment_id) === Number(recruitment_id)).map(clone)
    ),
    // Writes are applied only if the transaction later commits (see conn wrapper in beforeEach).
    updateDraftLinkage: jest.fn(async (id, { recruitmentId, recruitmentEventId }, conn) => {
      conn.__writes.push(() => Object.assign(rows.get(Number(id)), { recruitment_id: recruitmentId, recruitment_event_id: recruitmentEventId }));
      return true;
    }),
    updateDraft: jest.fn(async (id, { payload, recruitmentId, recruitmentEventId, withRecruitmentLinkage, conn }) => {
      const apply = () => {
        const row = rows.get(Number(id));
        row.payload = clone(payload);
        if (withRecruitmentLinkage) Object.assign(row, { recruitment_id: recruitmentId, recruitment_event_id: recruitmentEventId });
      };
      if (conn) conn.__writes.push(apply);
      else apply();
      return true;
    })
  };
});
jest.mock("../server/repositories/recruitment.repository", () => ({
  getRecruitmentById: jest.fn(async (id) => ([41, 42].includes(Number(id)) ? { id: Number(id), title: `R${id}` } : null))
}));
jest.mock("../server/repositories/recruitmentEvent.repository", () => ({
  getRecruitmentEventById: jest.fn(async (id) => ({ id: Number(id), recruitment_id: Number(id) === 92 ? 42 : 41 }))
}));
jest.mock("../server/repositories/recruitmentPageLink.repository", () => {
  const pages = new Map();
  return {
    __pages: pages,
    linkageColumnsExist: jest.fn(async () => true),
    findPageLinkageById: jest.fn(async (id) => (pages.has(id) ? { ...pages.get(id) } : null)),
    findPageLinkageBySlug: jest.fn(async (slug) => [...pages.values()].find((p) => p.slug === slug) || null),
    findPageLinkageByIdForUpdate: jest.fn(async (_c, id) => (pages.has(id) ? { ...pages.get(id) } : null)),
    findOtherRecruitmentPagesForUpdate: jest.fn(async (_c, rid, excludeId) =>
      [...pages.values()].filter((p) => Number(p.recruitment_id) === Number(rid) && Number(p.id) !== Number(excludeId)).map((p) => ({ ...p }))
    ),
    setPageLinkage: jest.fn(async (id, l, conn) => {
      conn.__writes.push(() => Object.assign(pages.get(id), l));
      return { ...pages.get(id), ...l };
    })
  };
});
jest.mock("../server/config/recruitmentLifecycle", () => ({ isRecruitmentEditorialAttachmentEnabled: () => true }));
jest.mock("../server/config/generatorDrafts", () => ({
  ...jest.requireActual("../server/config/generatorDrafts"),
  isGeneratorDraftsEnabled: () => true
}));
jest.mock("../server/services/adminActivity.service", () => ({ recordActivity: jest.fn(async () => {}) }));

const auditDb = require("./helpers/associationAuditDbFake");
const draftRepo = require("../server/repositories/generatorDraft.repository");
const pageRepo = require("../server/repositories/recruitmentPageLink.repository");
const { recordEvent } = require("../server/repositories/enterprise/auditEnterprise.repository");
const audit = require("../server/services/associationAudit.service");
const draftService = require("../server/services/generatorDraft.service");
const pageLinkService = require("../server/services/recruitmentPageLink.service");
const { saveGeneratorDraft } = require("../server/controllers/admin/generatorDraft.controller");

const DATA = "q".repeat(40);
const ADMIN = { actor: "reviewer-1", actorId: "7", requestId: "req-42", ip: "127.0.0.1", userAgent: "jest", workflow: "test.workflow" };

function seedDraft(extra = {}) {
  draftRepo.__rows.set(8, { id: 8, title: "D", status: "draft", recruitment_id: null, recruitment_event_id: null, payload: { title: "D", data: DATA }, ...extra });
}

const originalGetConnection = auditDb.db.getConnection.getMockImplementation();

beforeEach(() => {
  jest.clearAllMocks();
  auditDb.reset();
  draftRepo.__rows.clear();
  pageRepo.__pages.clear();
  // Repository writes made on a transaction connection take effect only on COMMIT.
  const originalGet = originalGetConnection;
  auditDb.db.getConnection.mockImplementation(async () => {
    const conn = await originalGet();
    conn.__writes = [];
    const commit = conn.commit.getMockImplementation();
    conn.commit.mockImplementation(async () => {
      conn.__writes.forEach((w) => w());
      await commit();
    });
    return conn;
  });
});

describe("audit service primitives", () => {
  test("reason rules: optional / required (10–500 chars) / type-checked / control characters removed", () => {
    expect(audit.normalizeReason(undefined)).toBeNull();
    expect(audit.normalizeReason("  ok  ")).toBe("ok");
    expect(audit.normalizeReason("bad\u0000reason\u0007text")).toBe("bad reason text");
    expect(() => audit.normalizeReason(undefined, { required: true })).toThrow(expect.objectContaining({ statusCode: 409, code: "association_reason_required" }));
    expect(() => audit.normalizeReason("too short", { required: true })).toThrow(expect.objectContaining({ code: "association_reason_required" }));
    expect(() => audit.normalizeReason({ x: 1 })).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() => audit.normalizeReason("x".repeat(501))).toThrow(expect.objectContaining({ statusCode: 400 }));
  });

  test("actor and request id come from req.user / req.id, never from the body", () => {
    const ctx = audit.auditContextFromRequest(
      { user: { username: "editor", id: 3 }, id: "r-1", ip: "::1", headers: { "user-agent": "UA" }, body: { actor: "attacker" } },
      { workflow: "w" }
    );
    expect(ctx).toMatchObject({ actor: "editor", actorId: "3", requestId: "r-1", ip: "::1", userAgent: "UA", workflow: "w" });
  });

  test("audit insert requires a transaction connection and an actor", async () => {
    await expect(audit.recordAssociationChange(null, { entityType: "page", entityId: 1, action: "a", context: ADMIN })).rejects.toMatchObject({ statusCode: 500 });
    await expect(audit.recordAssociationChange({ query: jest.fn() }, { entityType: "page", entityId: 1, action: "a", context: { actor: null } })).rejects.toMatchObject({
      code: "association_audit_actor_missing"
    });
  });
});

describe("draft bind / rebind (Review Center attach, manual update, Template Builder create)", () => {
  test("bind: one audit row with actor, timestamp, entity, old/new association, reason and request id", async () => {
    seedDraft();
    await draftService.bindDraftRecruitmentLinkage(8, { recruitmentId: 41, recruitmentEventId: 90 }, { ...ADMIN, reason: "Attached from Needs Matching" });
    expect(draftRepo.__rows.get(8)).toMatchObject({ recruitment_id: 41, recruitment_event_id: 90 });
    expect(auditDb.state.audits).toHaveLength(1);
    const row = auditDb.state.audits[0];
    expect(row).toMatchObject({ actor: "reviewer-1", entity_type: "generator_draft", entity_id: 8, action: "draft.recruitment.bind", request_id: "req-42", ip: "127.0.0.1" });
    expect(row.detail).toMatchObject({
      workflow: "test.workflow",
      previous: { recruitmentId: null, recruitmentEventId: null },
      next: { recruitmentId: 41, recruitmentEventId: 90 },
      reason: "Attached from Needs Matching",
      actorId: "7"
    });
    expect(new Date(row.detail.at).toString()).not.toBe("Invalid Date");
    expect(auditDb.state.transactions).toEqual([expect.objectContaining({ committed: true, rolledBack: false, released: true })]);
  });

  test("rebind A → B without a reason is refused; nothing changes; the refusal is recorded", async () => {
    seedDraft({ recruitment_id: 41 });
    await expect(draftService.bindDraftRecruitmentLinkage(8, { recruitmentId: 42 }, ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "association_reason_required" });
    expect(draftRepo.__rows.get(8).recruitment_id).toBe(41);
    expect(auditDb.state.audits).toEqual([]);
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: "rejected", actor: "reviewer-1", entityId: 8, detail: expect.objectContaining({ code: "association_reason_required" }) })
    );
  });

  test("rebind A → B with a reason is audited as a rebind", async () => {
    seedDraft({ recruitment_id: 41 });
    await draftService.bindDraftRecruitmentLinkage(8, { recruitmentId: 42 }, { ...ADMIN, reason: "Matched to the 2026 cycle, not 2025" });
    expect(draftRepo.__rows.get(8).recruitment_id).toBe(42);
    expect(auditDb.state.audits[0]).toMatchObject({ action: "draft.recruitment.rebind" });
    expect(auditDb.state.audits[0].detail.previous.recruitmentId).toBe(41);
  });

  test("audit insert failure rolls the association change back", async () => {
    seedDraft();
    auditDb.state.failAuditInsert = new Error("audit disk full");
    await expect(draftService.bindDraftRecruitmentLinkage(8, { recruitmentId: 41 }, ADMIN)).rejects.toThrow("audit disk full");
    expect(draftRepo.__rows.get(8).recruitment_id).toBeNull();
    expect(auditDb.state.transactions).toEqual([expect.objectContaining({ committed: false, rolledBack: true, released: true })]);
    expect(auditDb.state.audits).toEqual([]);
  });

  test("audit table missing → 503 before any mutation", async () => {
    seedDraft();
    auditDb.state.auditTableExists = false;
    await expect(draftService.bindDraftRecruitmentLinkage(8, { recruitmentId: 41 }, ADMIN)).rejects.toMatchObject({ statusCode: 503, code: "association_audit_unavailable" });
    expect(auditDb.db.getConnection).not.toHaveBeenCalled();
    expect(draftRepo.updateDraftLinkage).not.toHaveBeenCalled();
  });

  test("unchanged association: no write, no audit row", async () => {
    seedDraft({ recruitment_id: 41, recruitment_event_id: 90 });
    await draftService.bindDraftRecruitmentLinkage(8, { recruitmentId: 41, recruitmentEventId: 90 }, ADMIN);
    expect(draftRepo.updateDraftLinkage).not.toHaveBeenCalled();
    expect(auditDb.state.audits).toEqual([]);
  });

  test("an actorless context fails closed (rolled back)", async () => {
    seedDraft();
    await expect(draftService.bindDraftRecruitmentLinkage(8, { recruitmentId: 41 }, { workflow: "x" })).rejects.toMatchObject({
      code: "association_audit_actor_missing"
    });
    expect(draftRepo.__rows.get(8).recruitment_id).toBeNull();
  });
});

describe("generic draft save (editorial attachment on)", () => {
  function res() {
    const r = { statusCode: 200, body: null };
    r.status = jest.fn((c) => ((r.statusCode = c), r));
    r.json = jest.fn((b) => ((r.body = b), r));
    return r;
  }

  test("attach on save is audited with the authenticated user even if the body names another actor", async () => {
    seedDraft();
    const r = res();
    await saveGeneratorDraft(
      { body: { id: 8, payload: { title: "D", data: DATA }, recruitment_id: 41, actor: "attacker", audit: { actor: "attacker" } }, headers: {}, user: { username: "editor" }, id: "req-7" },
      r
    );
    expect(r.statusCode).toBe(200);
    expect(auditDb.state.audits).toEqual([expect.objectContaining({ actor: "editor", request_id: "req-7", action: "draft.recruitment.save_bind" })]);
  });

  test("a binding changed between read and lock is refused (no blind overwrite)", async () => {
    seedDraft();
    draftRepo.findByIdForUpdate.mockImplementationOnce(async () => ({ ...draftRepo.__rows.get(8), recruitment_id: 42 }));
    await expect(draftService.saveDraft({ id: 8, payload: { title: "D", data: DATA }, recruitmentId: 41, audit: ADMIN })).rejects.toMatchObject({
      statusCode: 409
    });
    expect(draftRepo.__rows.get(8).recruitment_id).toBeNull();
    expect(auditDb.state.audits).toEqual([]);
  });
});

describe("page ↔ recruitment linkage", () => {
  beforeEach(() => {
    pageRepo.__pages.set(600, { id: 600, slug: "p", recruitment_id: 41, recruitment_event_id: null });
  });

  test("a page owned by A is never moved to B, with or without a reason", async () => {
    for (const reason of [undefined, "Page belongs to the 2026 cycle"]) {
      await expect(pageLinkService.linkPage({ page_id: 600, recruitment_id: 42, ...(reason ? { reason } : {}) }, ADMIN)).rejects.toMatchObject({
        statusCode: 409,
        code: "page_owned_by_other_recruitment"
      });
    }
    expect(pageRepo.__pages.get(600).recruitment_id).toBe(41);
    expect(auditDb.state.audits).toEqual([]);
  });

  test("publish finalize (allowRebind:false) never moves a page owned by another recruitment", async () => {
    await expect(
      pageLinkService.linkPage({ page_id: 600, recruitment_id: 42 }, { actor: "editor", workflow: "manual_publish.finalize", allowRebind: false, reason: "x".repeat(20) })
    ).rejects.toMatchObject({ statusCode: 409, code: "page_owned_by_other_recruitment" });
    expect(pageRepo.__pages.get(600).recruitment_id).toBe(41);
  });

  test("there is no manual unlink path; the page keeps its recruitment", () => {
    expect(pageLinkService.unlinkPage).toBeUndefined();
    expect(pageRepo.__pages.get(600).recruitment_id).toBe(41);
  });
});

describe("Review Center Needs Matching attach", () => {
  test("attaching a draft bound to another recruitment without notes is refused before anything is created", async () => {
    jest.resetModules();
    const persist = jest.fn();
    jest.doMock("../server/services/recruitmentReview.service", () => ({
      getReviewItemById: jest.fn(async () => ({ id: 13, update_id: 6, processor_output: { draftId: 8 }, event_type: "admit_card" })),
      updateReviewDecision: jest.fn(),
      bindReviewItemRecruitment: jest.fn()
    }));
    jest.doMock("../server/services/generatorDraft.service", () => ({
      getDraftById: jest.fn(async () => ({ id: 8, status: "draft", recruitment_id: 41 })),
      bindDraftRecruitmentLinkage: jest.fn()
    }));
    jest.doMock("../server/services/recruitmentEvent.service", () => ({ listRecruitmentEvents: persist, createRecruitmentEvent: persist }));
    const lifecycle = require("../server/services/recruitmentLifecycle.service");
    await expect(lifecycle.resolveNeedsMatching({ reviewId: 13, action: "attach", recruitmentId: 42, audit: ADMIN })).rejects.toMatchObject({
      statusCode: 409,
      code: "association_reason_required"
    });
    expect(persist).not.toHaveBeenCalled();
    const drafts = require("../server/services/generatorDraft.service");
    expect(drafts.bindDraftRecruitmentLinkage).not.toHaveBeenCalled();
    for (const p of ["../server/services/recruitmentReview.service", "../server/services/generatorDraft.service", "../server/services/recruitmentEvent.service"]) jest.dontMock(p);
  });
});
