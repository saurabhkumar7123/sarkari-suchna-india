"use strict";

/**
 * The older Needs Matching action create_parent records New Recruitment Required.
 * It does not create a Recruitment, Draft, or event.
 */

const ADMIN = { actor: "reviewer-1", actorId: "4", workflow: "review_center.needs_matching" };
const BASE = {
  id: 13,
  update_id: 6,
  status: "needs_matching",
  recruitment_id: null,
  processor_output: { draftId: 8 },
  event_type: "notification",
  title: "SSC CGL 2026"
};

function lifecycleWith(review = BASE) {
  jest.resetModules();
  const calls = {
    createRecruitment: jest.fn(async (input) => ({ id: 77, ...input })),
    decision: jest.fn(async () => ({})),
    draftBind: jest.fn(async () => ({})),
    createEvent: jest.fn(async (input) => ({ id: 100, ...input }))
  };
  jest.doMock("../server/services/recruitmentReview.service", () => ({
    getReviewItemById: jest.fn(async () => review),
    assertReviewItemBindable: jest.fn(async () => {}),
    bindReviewItemRecruitment: jest.fn(async () => ({})),
    updateReviewDecision: calls.decision
  }));
  jest.doMock("../server/services/generatorDraft.service", () => ({
    getDraftById: jest.fn(async () => null),
    bindDraftRecruitmentLinkage: calls.draftBind
  }));
  jest.doMock("../server/services/recruitmentUpdateLink.service", () => ({
    getUpdateLinkage: jest.fn(async () => null),
    linkUpdate: jest.fn(async () => ({}))
  }));
  jest.doMock("../server/services/recruitmentEvent.service", () => ({
    listRecruitmentEvents: jest.fn(async () => ({ data: [] })),
    createRecruitmentEvent: calls.createEvent
  }));
  jest.doMock("../server/services/recruitment.service", () => ({ createRecruitment: calls.createRecruitment }));
  jest.doMock("../server/services/sourceDocument.service", () => ({
    bindReviewDocuments: jest.fn(async () => ({ updated: 0 }))
  }));
  jest.doMock("../server/services/pageCandidateLookup.service", () => ({
    lookupPageCandidatesForRuntime: jest.fn(async () => [])
  }));
  return { lifecycle: require("../server/services/recruitmentLifecycle.service"), calls };
}

test("create_parent records New Recruitment Required and creates no recruitment, draft, or event", async () => {
  const { lifecycle, calls } = lifecycleWith();
  const out = await lifecycle.resolveNeedsMatching({ reviewId: 13, action: "create_parent", audit: ADMIN, notice: { title: "SSC CGL 2026" } });
  expect(out).toMatchObject({
    ok: true,
    action: "create_parent",
    recruitmentId: null,
    review_status: "new_recruitment_required"
  });
  expect(calls.decision).toHaveBeenCalledWith(13, expect.objectContaining({ decision: "new_required" }));
  expect(calls.createRecruitment).not.toHaveBeenCalled();
  expect(calls.draftBind).not.toHaveBeenCalled();
  expect(calls.createEvent).not.toHaveBeenCalled();
});

test("create_parent on a linked review creates nothing and does not change the decision", async () => {
  const { lifecycle, calls } = lifecycleWith({ ...BASE, recruitment_id: 41, status: "needs_matching" });
  await expect(lifecycle.resolveNeedsMatching({ reviewId: 13, action: "create_parent", audit: ADMIN })).rejects.toMatchObject({
    statusCode: 409,
    code: "review_already_linked"
  });
  expect(calls.decision).not.toHaveBeenCalled();
  expect(calls.createRecruitment).not.toHaveBeenCalled();
});

test("create_linked creates one recruitment, assigns notification, and does not create a draft", async () => {
  const { lifecycle, calls } = lifecycleWith();
  const out = await lifecycle.resolveNeedsMatching({
    reviewId: 13,
    action: "create_linked",
    audit: ADMIN,
    notes: "Create the recruitment from this notice."
  });
  expect(out).toMatchObject({
    ok: true,
    action: "create_linked",
    recruitmentId: 77,
    stage: "notification",
    draftCreated: false
  });
  expect(calls.createRecruitment).toHaveBeenCalledTimes(1);
  expect(calls.createEvent).toHaveBeenCalledWith(expect.objectContaining({ event_type: "notification", status: "pending" }));
  expect(calls.decision).toHaveBeenCalledWith(13, expect.objectContaining({ decision: "link_existing" }));
});
