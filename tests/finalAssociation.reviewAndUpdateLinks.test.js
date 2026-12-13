"use strict";

/**
 * Risk C (final) — review-queue item binding (B1) and monitored-update linking (B2).
 *
 * Every association change is written with its audit row on one transaction connection: repository
 * writes made on the connection only take effect on COMMIT, audit rows likewise
 * (tests/helpers/associationAuditDbFake.js). No MySQL, no network, no real content.
 */

jest.mock("../server/config/db", () => require("./helpers/associationAuditDbFake").db);
jest.mock("../server/lib/enterprise/base/schemaGuard", () => require("./helpers/associationAuditDbFake").schemaGuard);
jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => ({})) }));

jest.mock("../server/repositories/recruitmentReview.repository", () => {
  const rows = new Map();
  const clone = (x) => (x == null ? null : JSON.parse(JSON.stringify(x)));
  const pendingOrNow = (conn, fn) => (conn && conn.__writes ? conn.__writes.push(fn) : fn());
  let nextId = 500;
  return {
    __rows: rows,
    tableExists: jest.fn(async () => true),
    findById: jest.fn(async (id) => clone(rows.get(Number(id)))),
    findByIdForUpdate: jest.fn(async (_conn, id) => clone(rows.get(Number(id)))),
    bindRecruitmentId: jest.fn(async (id, rid, eid, conn) => {
      const next = { ...clone(rows.get(Number(id))), recruitment_id: rid, recruitment_event_id: eid };
      pendingOrNow(conn, () => rows.set(Number(id), next));
      return clone(next);
    }),
    create: jest.fn(async (row, conn) => {
      const id = nextId++;
      const record = { id, status: row.status, recruitment_id: row.recruitment_id ?? null, recruitment_event_id: row.recruitment_event_id ?? null, processor_output: row.processor_output, payload: row.payload };
      pendingOrNow(conn, () => rows.set(id, record));
      return clone(record);
    }),
    updateProcessorOutput: jest.fn(async (id, processorOutput, opts = {}) => {
      const next = { ...clone(rows.get(Number(id))), processor_output: clone(processorOutput) };
      if (opts.status !== undefined) next.status = opts.status;
      pendingOrNow(opts.conn, () => rows.set(Number(id), next));
      return clone(next);
    })
  };
});
jest.mock("../server/repositories/recruitmentUpdateLink.repository", () => {
  const updates = new Map();
  const clone = (x) => (x == null ? null : { ...x });
  return {
    __updates: updates,
    linkageColumnsExist: jest.fn(async () => true),
    findUpdateLinkageById: jest.fn(async (id) => clone(updates.get(Number(id)))),
    findUpdateLinkageByIdForUpdate: jest.fn(async (_c, id) => clone(updates.get(Number(id)))),
    setUpdateLinkage: jest.fn(async (id, l, conn) => {
      const next = { ...updates.get(Number(id)), recruitment_id: l.recruitment_id, recruitment_event_id: l.recruitment_event_id };
      conn.__writes.push(() => updates.set(Number(id), next));
      return clone(next);
    }),
    clearUpdateLinkage: jest.fn(async (id, conn) => {
      const next = { ...updates.get(Number(id)), recruitment_id: null, recruitment_event_id: null };
      conn.__writes.push(() => updates.set(Number(id), next));
      return clone(next);
    })
  };
});
jest.mock("../server/repositories/recruitment.repository", () => ({
  getRecruitmentById: jest.fn(async (id) => ([41, 42].includes(Number(id)) ? { id: Number(id) } : null))
}));
jest.mock("../server/repositories/recruitmentEvent.repository", () => ({
  // event 90 → recruitment 41, event 92 → recruitment 42
  getRecruitmentEventById: jest.fn(async (id) => ({ 90: { id: 90, recruitment_id: 41 }, 92: { id: 92, recruitment_id: 42 } })[Number(id)] || null)
}));
jest.mock("../server/services/generatorDraft.service", () => {
  const draft = (id) => ({ id: Number(id), status: "draft", recruitment_id: null, payload: { updateId: 6 } });
  return {
    getDraftById: jest.fn(async (id) => draft(id)),
    lockDraftForUpdate: jest.fn(async (_conn, id) => draft(id))
  };
});

const auditDb = require("./helpers/associationAuditDbFake");
const reviewRepo = require("../server/repositories/recruitmentReview.repository");
const updateRepo = require("../server/repositories/recruitmentUpdateLink.repository");
const { recordEvent } = require("../server/repositories/enterprise/auditEnterprise.repository");
const reviewService = require("../server/services/recruitmentReview.service");
const updateLinkService = require("../server/services/recruitmentUpdateLink.service");
const { auditContextFromRequest } = require("../server/services/associationAudit.service");

const ADMIN = { actor: "reviewer-1", actorId: "7", requestId: "req-42", ip: "127.0.0.1", userAgent: "jest", workflow: "review_center.needs_matching_attach" };
const SYSTEM = { actor: "system:production_runtime.strong_match", actorId: null, requestId: null, workflow: "production_runtime.strong_match" };

function seedReview(extra = {}) {
  reviewRepo.__rows.set(13, { id: 13, update_id: 6, status: "needs_matching", recruitment_id: null, recruitment_event_id: null, processor_output: {}, payload: {}, ...extra });
}

const originalGetConnection = auditDb.db.getConnection.getMockImplementation();
beforeEach(() => {
  jest.clearAllMocks();
  auditDb.reset();
  reviewRepo.__rows.clear();
  updateRepo.__updates.clear();
  auditDb.db.getConnection.mockImplementation(async () => {
    const conn = await originalGetConnection();
    conn.__writes = [];
    const commit = conn.commit.getMockImplementation();
    conn.commit.mockImplementation(async () => {
      conn.__writes.forEach((w) => w());
      await commit();
    });
    return conn;
  });
});

describe("B1 — review item ↔ recruitment binding", () => {
  test("bind: one audit row (actor, timestamp, entity, old/new, request id) in the same committed transaction", async () => {
    seedReview();
    const out = await reviewService.bindReviewItemRecruitment(13, 41, 90, ADMIN);
    expect(out).toMatchObject({ recruitment_id: 41, recruitment_event_id: 90 });
    expect(reviewRepo.__rows.get(13)).toMatchObject({ recruitment_id: 41, recruitment_event_id: 90 });
    expect(reviewRepo.bindRecruitmentId).toHaveBeenCalledWith(13, 41, 90, expect.objectContaining({ query: expect.any(Function) }));
    expect(auditDb.state.audits).toHaveLength(1);
    const row = auditDb.state.audits[0];
    expect(row).toMatchObject({ actor: "reviewer-1", entity_type: "recruitment_review", entity_id: 13, action: "review_item.recruitment.bind", request_id: "req-42" });
    expect(row.detail).toMatchObject({ previous: { recruitmentId: null, recruitmentEventId: null }, next: { recruitmentId: 41, recruitmentEventId: 90 }, actorId: "7" });
    expect(new Date(row.detail.at).toString()).not.toBe("Invalid Date");
    expect(auditDb.state.transactions).toEqual([expect.objectContaining({ committed: true, rolledBack: false, released: true })]);
  });

  test("rebind A → B without a reason is refused, nothing changes and the refusal is recorded", async () => {
    seedReview({ recruitment_id: 41, recruitment_event_id: 90 });
    await expect(reviewService.bindReviewItemRecruitment(13, 42, 92, ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "association_reason_required" });
    expect(reviewRepo.__rows.get(13)).toMatchObject({ recruitment_id: 41, recruitment_event_id: 90 });
    expect(auditDb.state.audits).toEqual([]);
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: "rejected", actor: "reviewer-1", entityType: "recruitment_review", entityId: 13, detail: expect.objectContaining({ code: "association_reason_required" }) })
    );
  });

  test("rebind with a reason is audited as a rebind with the reason", async () => {
    seedReview({ recruitment_id: 41, recruitment_event_id: 90 });
    await reviewService.bindReviewItemRecruitment(13, 42, 92, { ...ADMIN, reason: "Notice belongs to the 2026 cycle" });
    expect(reviewRepo.__rows.get(13)).toMatchObject({ recruitment_id: 42, recruitment_event_id: 92 });
    expect(auditDb.state.audits[0]).toMatchObject({ action: "review_item.recruitment.rebind" });
    expect(auditDb.state.audits[0].detail).toMatchObject({ reason: "Notice belongs to the 2026 cycle", previous: { recruitmentId: 41 } });
  });

  test("audit insert failure rolls the binding back", async () => {
    seedReview();
    auditDb.state.failAuditInsert = new Error("audit disk full");
    await expect(reviewService.bindReviewItemRecruitment(13, 41, 90, ADMIN)).rejects.toThrow("audit disk full");
    expect(reviewRepo.__rows.get(13).recruitment_id).toBeNull();
    expect(auditDb.state.transactions).toEqual([expect.objectContaining({ committed: false, rolledBack: true, released: true })]);
  });

  test("no actor (no authenticated user / named system workflow) fails closed before any transaction", async () => {
    seedReview();
    for (const ctx of [null, {}, { workflow: "x" }, { actor: "" }]) {
      await expect(reviewService.bindReviewItemRecruitment(13, 41, 90, ctx)).rejects.toMatchObject({ statusCode: 500, code: "association_audit_actor_missing" });
    }
    expect(auditDb.db.getConnection).not.toHaveBeenCalled();
    expect(reviewRepo.bindRecruitmentId).not.toHaveBeenCalled();
  });

  test.each([
    ["non-numeric review id", ["13abc", 41, 90], 400, "invalid_review_id"],
    ["negative recruitment id", [13, -4, 90], 400, "invalid_recruitment_id"],
    ["object recruitment id", [13, { id: 41 }, 90], 400, "invalid_recruitment_id"],
    ["exponent recruitment id", [13, "4e1", 90], 400, "invalid_recruitment_id"],
    ["malformed event id", [13, 41, "90;DROP"], 400, "invalid_recruitment_event_id"],
    ["unknown recruitment", [13, 99, null], 404, "recruitment_not_found"],
    ["unknown event", [13, 41, 999], 404, "recruitment_event_not_found"],
    ["event of another recruitment", [13, 41, 92], 409, "recruitment_event_binding_conflict"]
  ])("malformed / missing / conflicting input is refused: %s", async (_label, args, statusCode, code) => {
    seedReview();
    await expect(reviewService.bindReviewItemRecruitment(...args, ADMIN)).rejects.toMatchObject({ statusCode, code });
    expect(reviewRepo.__rows.get(13).recruitment_id).toBeNull();
    expect(reviewRepo.bindRecruitmentId).not.toHaveBeenCalled();
    expect(auditDb.state.audits).toEqual([]);
  });

  test("conflicting recruitment/event refusals after validation are recorded as rejected", async () => {
    seedReview();
    await expect(reviewService.bindReviewItemRecruitment(13, 41, 92, ADMIN)).rejects.toMatchObject({ code: "recruitment_event_binding_conflict" });
    expect(recordEvent).toHaveBeenCalledWith(expect.objectContaining({ status: "rejected", detail: expect.objectContaining({ code: "recruitment_event_binding_conflict", requested: { recruitmentId: 41, recruitmentEventId: 92 } }) }));
  });

  test("frozen and published review items are not rebound", async () => {
    seedReview({ status: "frozen" });
    await expect(reviewService.bindReviewItemRecruitment(13, 41, 90, ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "review_frozen" });
    seedReview({ status: "published" });
    await expect(reviewService.bindReviewItemRecruitment(13, 41, 90, ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "review_already_published" });
    expect(reviewRepo.__rows.get(13).recruitment_id).toBeNull();
    expect(auditDb.state.audits).toEqual([]);
  });

  test("changing the recruitment without an event clears the old event link (never a cross-recruitment pair)", async () => {
    seedReview({ recruitment_id: 41, recruitment_event_id: 90 });
    await reviewService.bindReviewItemRecruitment(13, 42, undefined, { ...ADMIN, reason: "Moved to the correct recruitment" });
    expect(reviewRepo.__rows.get(13)).toMatchObject({ recruitment_id: 42, recruitment_event_id: null });
  });

  test("unchanged association: no write and no audit row", async () => {
    seedReview({ recruitment_id: 41, recruitment_event_id: 90 });
    await reviewService.bindReviewItemRecruitment(13, 41, 90, ADMIN);
    expect(reviewRepo.bindRecruitmentId).not.toHaveBeenCalled();
    expect(auditDb.state.audits).toEqual([]);
  });

  test("a review item created already bound is audited in the same transaction; audit failure leaves no item", async () => {
    const input = { audit: ADMIN, recruitmentId: 41, recruitmentEventId: 90, reviewItem: { recruitmentId: 41, eventType: "admit_card", confidence: "high", title: "Admit card" } };
    const created = await reviewService.saveReviewItem(input);
    expect(reviewRepo.create).toHaveBeenCalledWith(expect.objectContaining({ recruitment_id: 41 }), expect.objectContaining({ query: expect.any(Function) }));
    expect(auditDb.state.audits).toEqual([expect.objectContaining({ action: "review_item.recruitment.create_bound", entity_id: created.id, actor: "reviewer-1" })]);

    auditDb.reset();
    reviewRepo.__rows.clear();
    auditDb.state.failAuditInsert = new Error("audit unavailable");
    await expect(reviewService.saveReviewItem(input)).rejects.toThrow("audit unavailable");
    expect(reviewRepo.__rows.size).toBe(0);
  });

  test("an unbound review item (observation only) creates no association audit row", async () => {
    await reviewService.saveReviewItem({ audit: ADMIN, reviewItem: { recruitmentId: null, eventType: "unknown", confidence: "none", title: "Detected update" }, status: "needs_matching" });
    expect(auditDb.state.audits).toEqual([]);
    expect(auditDb.db.getConnection).not.toHaveBeenCalled();
  });
});

describe("B1 — review item → draft link (automation retry path)", () => {
  test("a new link is re-checked on the locked row and audited under the system actor", async () => {
    seedReview({ processor_output: { draftMissing: true } });
    await reviewService.linkReviewItemDraft(13, { updateId: 6, draftId: 5, audit: SYSTEM });
    expect(reviewRepo.__rows.get(13).processor_output.draftId).toBe(5);
    expect(auditDb.state.audits).toEqual([
      expect.objectContaining({ actor: "system:production_runtime.strong_match", action: "review_item.draft.link", entity_id: 13 })
    ]);
    expect(auditDb.state.audits[0].detail).toMatchObject({ previous: { draftId: null }, next: { draftId: 5 }, updateId: 6 });
  });

  test("a new link without an actor fails closed; nothing changes", async () => {
    seedReview({ processor_output: { draftMissing: true } });
    await expect(reviewService.linkReviewItemDraft(13, { updateId: 6, draftId: 5 })).rejects.toMatchObject({ code: "association_audit_actor_missing" });
    expect(reviewRepo.__rows.get(13).processor_output.draftId).toBeUndefined();
    expect(reviewRepo.updateProcessorOutput).not.toHaveBeenCalled();
  });

  test("another draft linked meanwhile (seen only under the lock) is refused and rolled back", async () => {
    seedReview({ processor_output: {} });
    reviewRepo.findByIdForUpdate.mockImplementationOnce(async () => ({ ...reviewRepo.__rows.get(13), processor_output: { draftId: 4 } }));
    await expect(reviewService.linkReviewItemDraft(13, { updateId: 6, draftId: 5, audit: SYSTEM })).rejects.toMatchObject({ statusCode: 409, code: "review_linked_to_other_draft" });
    expect(reviewRepo.__rows.get(13).processor_output.draftId).toBeUndefined();
    expect(auditDb.state.audits).toEqual([]);
  });

  test("the draft is locked before the review row; a draft published meanwhile is not linked", async () => {
    const drafts = require("../server/services/generatorDraft.service");
    seedReview({ processor_output: {} });
    const order = [];
    drafts.lockDraftForUpdate.mockImplementationOnce(async (_conn, id) => {
      order.push("draft");
      return { id: Number(id), status: "published", payload: { updateId: 6 } };
    });
    reviewRepo.findByIdForUpdate.mockImplementationOnce(async (_conn, id) => {
      order.push("review");
      return { ...reviewRepo.__rows.get(Number(id)) };
    });
    await expect(reviewService.linkReviewItemDraft(13, { updateId: 6, draftId: 5, audit: SYSTEM })).rejects.toMatchObject({ statusCode: 409, code: "draft_not_linkable" });
    expect(order).toEqual(["draft"]);
    expect(reviewRepo.__rows.get(13).processor_output.draftId).toBeUndefined();
    expect(auditDb.state.audits).toEqual([]);
    expect(auditDb.state.transactions).toEqual([expect.objectContaining({ committed: false, rolledBack: true, released: true })]);
  });

  test("refreshing metadata of the already-linked draft is not an association change (no audit row)", async () => {
    seedReview({ processor_output: { draftId: 5 } });
    await reviewService.linkReviewItemDraft(13, { updateId: 6, draftId: 5, processorPatch: { draftMissing: false } });
    expect(auditDb.state.audits).toEqual([]);
    expect(reviewRepo.__rows.get(13).processor_output).toMatchObject({ draftId: 5, draftMissing: false });
  });
});

describe("B2 — monitored update ↔ recruitment link", () => {
  beforeEach(() => updateRepo.__updates.set(6, { id: 6, recruitment_id: null, recruitment_event_id: null }));

  test("link is audited in the same transaction", async () => {
    await updateLinkService.linkUpdate({ update_id: 6, recruitment_id: 41, recruitment_event_id: 90 }, ADMIN);
    expect(updateRepo.__updates.get(6)).toMatchObject({ recruitment_id: 41, recruitment_event_id: 90 });
    expect(auditDb.state.audits).toEqual([expect.objectContaining({ entity_type: "monitoring_update", entity_id: 6, action: "update.recruitment.link", actor: "reviewer-1" })]);
  });

  test("moving a linked update to another recruitment needs a reason", async () => {
    updateRepo.__updates.set(6, { id: 6, recruitment_id: 41, recruitment_event_id: 90 });
    await expect(updateLinkService.linkUpdate({ update_id: 6, recruitment_id: 42 }, ADMIN)).rejects.toMatchObject({ code: "association_reason_required" });
    expect(updateRepo.__updates.get(6).recruitment_id).toBe(41);
    await updateLinkService.linkUpdate({ update_id: 6, recruitment_id: 42 }, { ...ADMIN, reason: "Update is the 2026 admit card" });
    expect(auditDb.state.audits).toEqual([expect.objectContaining({ action: "update.recruitment.rebind" })]);
  });

  test("audit failure rolls the link back; no actor fails closed; unlink is audited", async () => {
    auditDb.state.failAuditInsert = new Error("audit down");
    await expect(updateLinkService.linkUpdate({ update_id: 6, recruitment_id: 41 }, ADMIN)).rejects.toThrow("audit down");
    expect(updateRepo.__updates.get(6).recruitment_id).toBeNull();
    auditDb.state.failAuditInsert = null;
    await expect(updateLinkService.linkUpdate({ update_id: 6, recruitment_id: 41 })).rejects.toMatchObject({ code: "association_audit_actor_missing" });
    // Automation may propose, never link: refused (403) and nothing is written.
    await expect(updateLinkService.linkUpdate({ update_id: 6, recruitment_id: 41 }, SYSTEM)).rejects.toMatchObject({
      statusCode: 403,
      code: "automation_recruitment_binding_forbidden"
    });
    expect(updateRepo.__updates.get(6).recruitment_id).toBeNull();
    await updateLinkService.linkUpdate({ update_id: 6, recruitment_id: 41 }, ADMIN);
    await updateLinkService.unlinkUpdate({ update_id: 6 }, ADMIN);
    expect(updateRepo.__updates.get(6).recruitment_id).toBeNull();
    expect(auditDb.state.audits.map((a) => [a.actor, a.action])).toEqual([
      ["reviewer-1", "update.recruitment.link"],
      ["reviewer-1", "update.recruitment.unlink"]
    ]);
  });

  test("unlinking an unlinked update writes nothing (no misleading audit entry)", async () => {
    await updateLinkService.unlinkUpdate({ update_id: 6 }, ADMIN);
    expect(updateRepo.clearUpdateLinkage).not.toHaveBeenCalled();
    expect(auditDb.state.audits).toEqual([]);
  });
});

describe("actor comes from the authenticated request only", () => {
  test("body fields cannot name the actor", () => {
    const ctx = auditContextFromRequest({ user: { username: "editor", id: 3 }, id: "r-9", headers: {}, body: { actor: "attacker", audit: { actor: "attacker" } } }, { workflow: "w" });
    expect(ctx.actor).toBe("editor");
  });

  test("Needs Matching handler passes req.user as the actor even when the body names another one", async () => {
    jest.resetModules();
    const resolveNeedsMatching = jest.fn(async () => ({ ok: true }));
    jest.doMock("../server/services/recruitmentLifecycle.service", () => ({ resolveNeedsMatching }));
    jest.doMock("../server/services/recruitmentReview.service", () => ({ getReviewItemById: jest.fn(async () => ({ id: 13, status: "pending" })) }));
    const { resolveNeedsMatchingHandler } = require("../server/controllers/admin/recruitmentReviewQueue.controller");
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    await resolveNeedsMatchingHandler(
      { params: { id: "13" }, body: { action: "attach", recruitment_id: 41, actor: "attacker", audit: { actor: "attacker" } }, user: { username: "editor" }, id: "req-5", headers: {} },
      res
    );
    expect(resolveNeedsMatching).toHaveBeenCalledWith(expect.objectContaining({ audit: expect.objectContaining({ actor: "editor", requestId: "req-5" }) }));
    for (const p of ["../server/services/recruitmentLifecycle.service", "../server/services/recruitmentReview.service"]) jest.dontMock(p);
  });

  test("unexpected (database) errors in the Review Center are not shown to the client", async () => {
    jest.resetModules();
    jest.doMock("../server/services/recruitmentLifecycle.service", () => ({
      resolveNeedsMatching: jest.fn(async () => {
        throw Object.assign(new Error("ER_LOCK_DEADLOCK: Deadlock found when trying to get lock; SELECT * FROM recruitment_review_queue"), { code: "ER_LOCK_DEADLOCK" });
      })
    }));
    const { resolveNeedsMatchingHandler } = require("../server/controllers/admin/recruitmentReviewQueue.controller");
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    await resolveNeedsMatchingHandler({ params: { id: "13" }, body: { action: "attach" }, user: { username: "editor" }, headers: {} }, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: "Request failed" });
    jest.dontMock("../server/services/recruitmentLifecycle.service");
  });
});

describe("Needs Matching attach / create parent: every refusal happens before anything is created", () => {
  function lifecycleWith({ review, draft = null, update = null, bindReview = jest.fn(async () => ({})) }) {
    jest.resetModules();
    const created = { events: jest.fn(), recruitments: jest.fn(), decision: jest.fn(), draftBind: jest.fn(), updateLink: jest.fn() };
    jest.doMock("../server/services/recruitmentReview.service", () => ({
      getReviewItemById: jest.fn(async () => review),
      assertReviewItemBindable: jest.requireActual("../server/services/recruitmentReview.service").assertReviewItemBindable,
      bindReviewItemRecruitment: bindReview,
      updateReviewDecision: created.decision
    }));
    jest.doMock("../server/services/generatorDraft.service", () => ({ getDraftById: jest.fn(async () => draft), bindDraftRecruitmentLinkage: created.draftBind }));
    jest.doMock("../server/services/recruitmentUpdateLink.service", () => ({ getUpdateLinkage: jest.fn(async () => update), linkUpdate: created.updateLink }));
    jest.doMock("../server/services/recruitmentEvent.service", () => ({
      listRecruitmentEvents: jest.fn(async () => ({ data: [] })),
      createRecruitmentEvent: jest.fn(async (i) => (created.events(i), { id: 100, ...i }))
    }));
    jest.doMock("../server/services/recruitment.service", () => ({ createRecruitment: jest.fn(async (i) => (created.recruitments(i), { id: 77, ...i })) }));
    jest.doMock("../server/services/pageCandidateLookup.service", () => ({ lookupPageCandidatesForRuntime: jest.fn(async () => []) }));
    return { lifecycle: require("../server/services/recruitmentLifecycle.service"), created };
  }
  afterEach(() => {
    for (const p of [
      "../server/services/recruitmentReview.service",
      "../server/services/generatorDraft.service",
      "../server/services/recruitmentUpdateLink.service",
      "../server/services/recruitmentEvent.service",
      "../server/services/recruitment.service",
      "../server/services/pageCandidateLookup.service"
    ])
      jest.dontMock(p);
  });
  const base = { id: 13, update_id: 6, status: "needs_matching", recruitment_id: null, processor_output: { draftId: 8 }, event_type: "admit_card" };

  test.each([
    ["review item bound elsewhere", { review: { ...base, recruitment_id: 41 } }],
    ["monitored update linked elsewhere", { review: base, update: { id: 6, recruitment_id: 41 } }],
    ["draft bound elsewhere", { review: base, draft: { id: 8, status: "draft", recruitment_id: 41 } }]
  ])("attach to another recruitment without notes: %s → 409, no event / link / decision", async (_l, setup) => {
    const { lifecycle, created } = lifecycleWith(setup);
    await expect(lifecycle.resolveNeedsMatching({ reviewId: 13, action: "attach", recruitmentId: 42, audit: ADMIN })).rejects.toMatchObject({ statusCode: 409, code: "association_reason_required" });
    for (const fn of Object.values(created)) expect(fn).not.toHaveBeenCalled();
  });

  test("create_parent on an already linked item creates nothing and does not rewrite the decision", async () => {
    const { lifecycle, created } = lifecycleWith({ review: { ...base, recruitment_id: 41 } });
    await expect(lifecycle.resolveNeedsMatching({ reviewId: 13, action: "create_parent", audit: ADMIN, notes: "short" })).rejects.toMatchObject({ code: "review_already_linked" });
    expect(created.recruitments).not.toHaveBeenCalled();
    expect(created.decision).not.toHaveBeenCalled();
    expect(created.events).not.toHaveBeenCalled();
    expect(created.draftBind).not.toHaveBeenCalled();
  });

  test("a frozen review item is refused before anything is created", async () => {
    const { lifecycle, created } = lifecycleWith({ review: { ...base, status: "frozen" } });
    await expect(lifecycle.resolveNeedsMatching({ reviewId: 13, action: "attach", recruitmentId: 42, audit: ADMIN })).rejects.toMatchObject({ code: "review_frozen" });
    for (const fn of Object.values(created)) expect(fn).not.toHaveBeenCalled();
  });

  test("a failed binding in the human flow is reported, and the item is not marked resolved", async () => {
    const bindReview = jest.fn(async () => {
      throw Object.assign(new Error("Review item could not be bound"), { statusCode: 409, code: "review_bind_failed" });
    });
    const { lifecycle, created } = lifecycleWith({ review: base, bindReview });
    await expect(lifecycle.resolveNeedsMatching({ reviewId: 13, action: "attach", recruitmentId: 42, audit: ADMIN })).rejects.toMatchObject({ code: "review_bind_failed" });
    expect(created.decision).not.toHaveBeenCalled();
    expect(created.updateLink).not.toHaveBeenCalled();
  });

  test("success passes the request actor and the notes (as reason) to every binding", async () => {
    const bindReview = jest.fn(async () => ({}));
    const { lifecycle, created } = lifecycleWith({ review: base, bindReview });
    await lifecycle.resolveNeedsMatching({ reviewId: 13, action: "attach", recruitmentId: 42, audit: ADMIN, notes: "Same exam, 2026 admit card" });
    const expected = expect.objectContaining({ actor: "reviewer-1", reason: "Same exam, 2026 admit card", workflow: "review_center.needs_matching_attach" });
    expect(created.draftBind).toHaveBeenCalledWith(8, { recruitmentId: 42, recruitmentEventId: 100 }, expected);
    expect(bindReview).toHaveBeenCalledWith(13, 42, 100, expected);
    expect(created.updateLink).toHaveBeenCalledWith({ update_id: 6, recruitment_id: 42, recruitment_event_id: 100 }, expected);
    expect(created.decision).toHaveBeenCalledTimes(1);
  });
});
