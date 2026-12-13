"use strict";

jest.mock("../server/repositories/recruitmentReview.repository", () => ({
  tableExists: jest.fn(),
  create: jest.fn(),
  findById: jest.fn(),
  findByIdForUpdate: jest.fn(),
  findPending: jest.fn(),
  list: jest.fn(),
  updateDecision: jest.fn()
}));
jest.mock("../server/config/db", () => {
  const conn = {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    query: jest.fn(async () => [[]])
  };
  return { __conn: conn, getConnection: jest.fn(async () => conn), query: jest.fn() };
});

const recruitmentReviewRepository = require("../server/repositories/recruitmentReview.repository");
const db = require("../server/config/db");
const recruitmentReviewService = require("../server/services/recruitmentReview.service");
const { REVIEW_STATUS, REVIEW_DECISIONS } = require("../server/lib/recruitment/reviewQueue");

function validReviewPayload(overrides = {}) {
  return {
    reviewItem: {
      recruitmentId: 1,
      eventType: "admit_card",
      matchResult: {
        match: true,
        confidence: "high",
        matchedSignals: ["ORGANIZATION", "EXAM", "YEAR"],
        conflictingSignals: []
      },
      confidence: "high",
      sourceUrl: "https://ssc.nic.in/admit.pdf",
      title: "SSC CGL 2026 Admit Card",
      createdAt: "2026-07-14T12:00:00.000Z",
      notes: null
    },
    raw_notice: { title: "SSC CGL 2026 Admit Card", content: "", url: "" },
    normalized_notice: "ssc cgl 2026 admit card",
    processor_output: { status: "success", eventType: "admit_card" },
    finalStatus: "success",
    warnings: [],
    ...overrides
  };
}

describe("recruitmentReview.service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    recruitmentReviewRepository.tableExists.mockResolvedValue(true);
    recruitmentReviewRepository.findByIdForUpdate.mockImplementation((_conn, id) => recruitmentReviewRepository.findById(id));
  });

  test("saves a valid review item", async () => {
    recruitmentReviewRepository.create.mockResolvedValue({
      id: 42,
      status: REVIEW_STATUS.PENDING,
      decision: REVIEW_DECISIONS.NONE,
      title: "SSC CGL 2026 Admit Card"
    });

    const saved = await recruitmentReviewService.saveReviewItem(validReviewPayload());

    expect(recruitmentReviewRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: "admit_card",
        title: "SSC CGL 2026 Admit Card",
        status: REVIEW_STATUS.PENDING,
        decision: REVIEW_DECISIONS.NONE
      })
    );
    expect(saved.id).toBe(42);
  });

  test("rejects invalid review item without writing", async () => {
    await expect(
      recruitmentReviewService.saveReviewItem({
        reviewItem: {
          title: "",
          eventType: "invalid",
          createdAt: "not-a-date"
        }
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    expect(recruitmentReviewRepository.create).not.toHaveBeenCalled();
  });

  test("lists pending items via repository", async () => {
    recruitmentReviewRepository.findPending.mockResolvedValue([{ id: 1, status: "pending" }]);
    const rows = await recruitmentReviewService.listPendingReviewItems({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(recruitmentReviewRepository.findPending).toHaveBeenCalledWith({ limit: 10 });
  });

  test("updates decision and maps to status", async () => {
    recruitmentReviewRepository.findById.mockResolvedValue({
      id: 7,
      status: REVIEW_STATUS.PENDING,
      decision: REVIEW_DECISIONS.NONE,
      notes: null
    });
    recruitmentReviewRepository.updateDecision.mockResolvedValue({
      id: 7,
      status: REVIEW_STATUS.APPROVED,
      decision: REVIEW_DECISIONS.APPROVE
    });

    const updated = await recruitmentReviewService.updateReviewDecision(7, {
      decision: REVIEW_DECISIONS.APPROVE
    });

    expect(recruitmentReviewRepository.updateDecision).toHaveBeenCalledWith(7, {
      decision: REVIEW_DECISIONS.APPROVE,
      status: REVIEW_STATUS.APPROVED,
      notes: null
    }, db.__conn);
    expect(recruitmentReviewRepository.findByIdForUpdate).toHaveBeenCalledWith(db.__conn, 7);
    expect(db.__conn.commit).toHaveBeenCalledTimes(1);
    expect(db.__conn.release).toHaveBeenCalledTimes(1);
    expect(updated.status).toBe(REVIEW_STATUS.APPROVED);
  });

  test("does not update frozen review items", async () => {
    recruitmentReviewRepository.findById.mockResolvedValue({
      id: 7,
      status: REVIEW_STATUS.FROZEN,
      decision: REVIEW_DECISIONS.APPROVE
    });

    await expect(
      recruitmentReviewService.updateReviewDecision(7, { decision: REVIEW_DECISIONS.REJECT })
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(recruitmentReviewRepository.updateDecision).not.toHaveBeenCalled();
  });

  test("lists review items with filters", async () => {
    recruitmentReviewRepository.list.mockResolvedValue({
      data: [{ id: 1, status: "pending" }],
      pagination: { page: 1, limit: 20, total: 1 }
    });

    const result = await recruitmentReviewService.listReviewItems({
      page: 1,
      status: "pending",
      event_type: "admit_card"
    });

    expect(result.data).toHaveLength(1);
    expect(recruitmentReviewRepository.list).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 1,
        status: "pending",
        event_type: "admit_card"
      })
    );
  });

  test("linked filter matches the saved decision and does not query review_status", async () => {
    recruitmentReviewRepository.list.mockResolvedValue({
      data: [],
      pagination: { page: 1, limit: 20, total: 0 }
    });
    await recruitmentReviewService.listReviewItems({ status: "link_existing" });
    const query = recruitmentReviewRepository.list.mock.calls[0][0];
    expect(query.decision).toBe("link_existing");
    expect(query.status).toBeUndefined();
  });

  test("accepts the new review status filters", async () => {
    recruitmentReviewRepository.list.mockResolvedValue({
      data: [],
      pagination: { page: 1, limit: 20, total: 0 }
    });
    await recruitmentReviewService.listReviewItems({ status: "new_recruitment_required" });
    await recruitmentReviewService.listReviewItems({ status: "duplicate" });
    await recruitmentReviewService.listReviewItems({ status: "under_review" });
    const statuses = recruitmentReviewRepository.list.mock.calls.map((call) => call[0].status);
    expect(statuses).toEqual(["new_recruitment_required", "duplicate", "under_review"]);
  });

  test("rejects invalid status filter", async () => {
    await expect(
      recruitmentReviewService.listReviewItems({ status: "nope" })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(recruitmentReviewRepository.list).not.toHaveBeenCalled();
  });

  test("freezes a review item", async () => {
    recruitmentReviewRepository.findById.mockResolvedValue({
      id: 9,
      status: REVIEW_STATUS.PENDING,
      decision: REVIEW_DECISIONS.NONE,
      notes: "keep"
    });
    recruitmentReviewRepository.updateDecision.mockResolvedValue({
      id: 9,
      status: REVIEW_STATUS.FROZEN
    });

    const updated = await recruitmentReviewService.freezeReviewItem(9);
    expect(recruitmentReviewRepository.updateDecision).toHaveBeenCalledWith(9, {
      decision: REVIEW_DECISIONS.NONE,
      status: REVIEW_STATUS.FROZEN,
      notes: "keep",
      frozenFromStatus: REVIEW_STATUS.PENDING,
      frozenFromDecision: REVIEW_DECISIONS.NONE
    }, db.__conn);
    expect(db.__conn.commit).toHaveBeenCalledTimes(1);
    expect(updated.status).toBe(REVIEW_STATUS.FROZEN);
  });

  test("unfreeze restores the stored status and decision", async () => {
    recruitmentReviewRepository.findById.mockResolvedValue({
      id: 9,
      status: REVIEW_STATUS.FROZEN,
      decision: REVIEW_DECISIONS.LINK_EXISTING,
      notes: "keep",
      frozen_from_status: REVIEW_STATUS.RESOLVED,
      frozen_from_decision: REVIEW_DECISIONS.LINK_EXISTING
    });
    recruitmentReviewRepository.updateDecision.mockResolvedValue({
      id: 9,
      status: REVIEW_STATUS.RESOLVED,
      decision: REVIEW_DECISIONS.LINK_EXISTING
    });

    const updated = await recruitmentReviewService.unfreezeReviewItem(9);
    expect(recruitmentReviewRepository.updateDecision).toHaveBeenCalledWith(9, {
      decision: REVIEW_DECISIONS.LINK_EXISTING,
      status: REVIEW_STATUS.RESOLVED,
      notes: "keep",
      clearFrozenFrom: true
    }, db.__conn);
    expect(updated.unfreeze_fallback).toBe(false);
  });

  test("unfreeze without a stored snapshot returns under review", async () => {
    recruitmentReviewRepository.findById.mockResolvedValue({
      id: 9,
      status: REVIEW_STATUS.FROZEN,
      decision: REVIEW_DECISIONS.NONE,
      notes: null,
      frozen_from_status: null,
      frozen_from_decision: null
    });
    recruitmentReviewRepository.updateDecision.mockResolvedValue({
      id: 9,
      status: REVIEW_STATUS.UNDER_REVIEW,
      decision: REVIEW_DECISIONS.DEFER
    });

    const updated = await recruitmentReviewService.unfreezeReviewItem(9);
    expect(recruitmentReviewRepository.updateDecision).toHaveBeenCalledWith(9, {
      decision: REVIEW_DECISIONS.DEFER,
      status: REVIEW_STATUS.UNDER_REVIEW,
      notes: null,
      clearFrozenFrom: true
    }, db.__conn);
    expect(updated.unfreeze_fallback).toBe(true);
  });

  test("updates notes on non-frozen item", async () => {
    recruitmentReviewRepository.findById.mockResolvedValue({
      id: 3,
      status: REVIEW_STATUS.UNDER_REVIEW,
      decision: REVIEW_DECISIONS.SKIP,
      notes: null
    });
    recruitmentReviewRepository.updateDecision.mockResolvedValue({
      id: 3,
      notes: "checked"
    });

    const updated = await recruitmentReviewService.updateReviewNotes(3, { notes: "checked" });
    expect(recruitmentReviewRepository.updateDecision).toHaveBeenCalledWith(3, {
      decision: REVIEW_DECISIONS.SKIP,
      status: REVIEW_STATUS.UNDER_REVIEW,
      notes: "checked"
    });
    expect(updated.notes).toBe("checked");
  });

  test("blocks notes update when frozen", async () => {
    recruitmentReviewRepository.findById.mockResolvedValue({
      id: 3,
      status: REVIEW_STATUS.FROZEN,
      decision: REVIEW_DECISIONS.APPROVE,
      notes: "locked"
    });

    await expect(
      recruitmentReviewService.updateReviewNotes(3, { notes: "new" })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(recruitmentReviewRepository.updateDecision).not.toHaveBeenCalled();
  });
});
