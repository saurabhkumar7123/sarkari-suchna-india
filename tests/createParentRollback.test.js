"use strict";

/**
 * Needs Matching → create_parent is rollback-safe: the created recruitment is recorded on the review
 * item (a retry attaches to it instead of creating another), and when the attach fails while
 * nothing refers to the new recruitment yet, it is removed in one audited transaction.
 */

jest.mock("../server/config/db", () => require("./helpers/associationAuditDbFake").db);
jest.mock("../server/lib/enterprise/base/schemaGuard", () => require("./helpers/associationAuditDbFake").schemaGuard);
jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => ({})) }));

const ADMIN = { actor: "reviewer-1", actorId: "4", workflow: "review_center.needs_matching" };
const BASE = { id: 13, update_id: 6, status: "needs_matching", recruitment_id: null, processor_output: { draftId: 8 }, event_type: "notification", title: "SSC CGL 2026" };

function lifecycleWith({ review = BASE, draftBind = jest.fn(async () => ({})), linked = { events: [100], pages: [], drafts: [], reviews: [], updates: [] }, existingRecruitment = null } = {}) {
  jest.resetModules();
  const calls = {
    createRecruitment: jest.fn(async (i) => ({ id: 77, ...i })),
    recordCreatedParent: jest.fn(async () => ({})),
    decision: jest.fn(async () => ({})),
    deleteEvents: jest.fn(async () => 1),
    deleteRecruitment: jest.fn(async (id) => ({ id })),
    draftBind
  };
  jest.doMock("../server/services/recruitmentReview.service", () => ({
    getReviewItemById: jest.fn(async () => review),
    assertReviewItemBindable: jest.fn(async () => {}),
    bindReviewItemRecruitment: jest.fn(async () => ({})),
    updateReviewDecision: calls.decision,
    recordCreatedParent: calls.recordCreatedParent
  }));
  jest.doMock("../server/services/generatorDraft.service", () => ({ getDraftById: jest.fn(async () => null), bindDraftRecruitmentLinkage: calls.draftBind }));
  jest.doMock("../server/services/recruitmentUpdateLink.service", () => ({ getUpdateLinkage: jest.fn(async () => null), linkUpdate: jest.fn(async () => ({})) }));
  jest.doMock("../server/services/recruitmentEvent.service", () => ({
    listRecruitmentEvents: jest.fn(async () => ({ data: [] })),
    createRecruitmentEvent: jest.fn(async (i) => ({ id: 100, ...i }))
  }));
  jest.doMock("../server/services/recruitment.service", () => ({ createRecruitment: calls.createRecruitment }));
  jest.doMock("../server/services/pageCandidateLookup.service", () => ({ lookupPageCandidatesForRuntime: jest.fn(async () => []) }));
  jest.doMock("../server/repositories/recruitment.repository", () => ({
    getRecruitmentById: jest.fn(async (id) => (existingRecruitment && Number(id) === existingRecruitment ? { id } : null)),
    findRecruitmentByIdForUpdate: jest.fn(async (_c, id) => ({ id })),
    lockDependentLinkIds: jest.fn(async () => linked),
    deleteRecruitmentById: calls.deleteRecruitment
  }));
  jest.doMock("../server/repositories/recruitmentEvent.repository", () => ({ deleteEventsByRecruitmentId: calls.deleteEvents }));
  const auditDb = require("./helpers/associationAuditDbFake");
  if (typeof auditDb.reset === "function") auditDb.reset();
  return { lifecycle: require("../server/services/recruitmentLifecycle.service"), calls, auditDb };
}

const bindFails = () =>
  jest.fn(async () => {
    throw Object.assign(new Error("Draft could not be bound"), { statusCode: 409, code: "draft_bind_failed" });
  });

test("success records the created parent before linking and completes the attach", async () => {
  const { lifecycle, calls } = lifecycleWith();
  const out = await lifecycle.resolveNeedsMatching({ reviewId: 13, action: "create_parent", audit: ADMIN });
  expect(out).toMatchObject({ ok: true, action: "create_parent", recruitmentId: 77 });
  expect(calls.recordCreatedParent).toHaveBeenCalledWith(13, 77);
  expect(calls.recordCreatedParent.mock.invocationCallOrder[0]).toBeLessThan(calls.draftBind.mock.invocationCallOrder[0]);
  expect(calls.deleteRecruitment).not.toHaveBeenCalled();
});

test("a failed attach with nothing linked removes the new recruitment (audited) and clears the marker", async () => {
  const { lifecycle, calls, auditDb } = lifecycleWith({ draftBind: bindFails() });
  await expect(lifecycle.resolveNeedsMatching({ reviewId: 13, action: "create_parent", audit: ADMIN })).rejects.toMatchObject({ code: "draft_bind_failed" });
  expect(calls.deleteEvents).toHaveBeenCalledWith(77, expect.anything());
  expect(calls.deleteRecruitment).toHaveBeenCalledWith(77, expect.anything());
  expect(calls.recordCreatedParent).toHaveBeenLastCalledWith(13, null);
  expect(calls.decision).not.toHaveBeenCalled();
  const audit = auditDb.state.audits.find((a) => a.action === "recruitment.create_parent_rolled_back");
  expect(audit).toMatchObject({ actor: "reviewer-1", entity_type: "recruitment", entity_id: 77 });
});

test("when something already links to the new recruitment it is kept for a retry", async () => {
  const { lifecycle, calls } = lifecycleWith({ draftBind: bindFails(), linked: { events: [100], pages: [], drafts: [8], reviews: [], updates: [] } });
  await expect(lifecycle.resolveNeedsMatching({ reviewId: 13, action: "create_parent", audit: ADMIN })).rejects.toMatchObject({ code: "draft_bind_failed" });
  expect(calls.deleteRecruitment).not.toHaveBeenCalled();
  expect(calls.recordCreatedParent).toHaveBeenCalledTimes(1);
  expect(calls.recordCreatedParent).toHaveBeenCalledWith(13, 77);
});

test("a retry reuses the recorded recruitment instead of creating a second one", async () => {
  const review = { ...BASE, processor_output: { draftId: 8, createdParentRecruitmentId: 55 } };
  const { lifecycle, calls } = lifecycleWith({ review, existingRecruitment: 55 });
  const out = await lifecycle.resolveNeedsMatching({ reviewId: 13, action: "create_parent", audit: ADMIN });
  expect(out.recruitmentId).toBe(55);
  expect(calls.createRecruitment).not.toHaveBeenCalled();
  expect(calls.draftBind).toHaveBeenCalledWith(8, expect.objectContaining({ recruitmentId: 55 }), expect.anything());
});

test("a recorded recruitment that no longer exists is not reused", async () => {
  const review = { ...BASE, processor_output: { draftId: 8, createdParentRecruitmentId: 55 } };
  const { lifecycle, calls } = lifecycleWith({ review, existingRecruitment: null });
  const out = await lifecycle.resolveNeedsMatching({ reviewId: 13, action: "create_parent", audit: ADMIN });
  expect(out.recruitmentId).toBe(77);
  expect(calls.createRecruitment).toHaveBeenCalledTimes(1);
});

test("without an authenticated actor nothing is deleted (no unaudited rollback)", async () => {
  const { lifecycle, calls } = lifecycleWith({ draftBind: bindFails() });
  await lifecycle.resolveNeedsMatching({ reviewId: 13, action: "create_parent" }).catch(() => {});
  expect(calls.deleteRecruitment).not.toHaveBeenCalled();
});
