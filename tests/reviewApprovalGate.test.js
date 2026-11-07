"use strict";

/**
 * Review lifecycle vs Manual Publish:
 *  - Rejected / Frozen / Needs Matching always block.
 *  - Content detected by monitoring (review row with update_id, a server-written column) needs an
 *    Approve decision first; payload origin fields cannot lift that requirement.
 *  - Manual items (no update_id) do not need Approve. Approve is never a publish by itself.
 * Also: origin attribution keeps conflicting evidence "unknown".
 */

const fs = require("fs");
const path = require("path");
const {
  evaluateReviewRowsForPublish,
  evaluateDraftReviewState,
  approvalRequiredFor,
  APPROVAL_REQUIRED_CODE
} = require("../server/lib/recruitment/publishReviewGuard");
const { classifyReviewOrigin, isMonitoringReviewRow } = require("../server/lib/recruitment/contentOrigin");

describe("Manual Publish review gate", () => {
  test.each(["pending", "under_review", "something_new", undefined])("monitoring item in status %s is refused until Approved", (status) => {
    const r = evaluateReviewRowsForPublish([{ id: 21, update_id: 88, status }]);
    expect(r).toMatchObject({ ok: false, statusCode: 409, code: APPROVAL_REQUIRED_CODE, reviewIds: [21] });
    expect(r.message).toMatch(/Approve decision/);
    expect(r.message).toMatch(/Nothing was published/);
  });

  test("an Approved monitoring item passes; a published one is history", () => {
    expect(evaluateReviewRowsForPublish([{ id: 21, update_id: 88, status: "approved" }])).toEqual({ ok: true });
    expect(evaluateReviewRowsForPublish([{ id: 21, update_id: 88, status: "published" }])).toEqual({ ok: true });
    expect(evaluateReviewRowsForPublish([{ id: 21, update_id: 88, status: "pending", payload: { logical_status: "published" } }])).toEqual({ ok: true });
  });

  test("manual items (no update_id) keep the current policy: pending / under review / approved do not need Approve", () => {
    for (const status of ["pending", "under_review", "approved"]) {
      expect(evaluateReviewRowsForPublish([{ id: 5, update_id: null, status, processor_output: { origin: "template_builder" } }])).toEqual({ ok: true });
    }
  });

  test("a payload claiming a manual origin cannot lift the requirement for a monitoring row", () => {
    const row = { id: 30, update_id: 7, status: "pending", processor_output: { origin: "template_builder" }, raw_notice: { origin: "template_builder" } };
    expect(evaluateReviewRowsForPublish([row]).code).toBe(APPROVAL_REQUIRED_CODE);
    expect(approvalRequiredFor([row])).toBe(true);
  });

  test("rejected / frozen / needs matching keep precedence over the approval requirement", () => {
    expect(evaluateReviewRowsForPublish([{ id: 1, update_id: 3, status: "pending" }, { id: 2, status: "rejected" }]).code).toBe("review_item_rejected");
    expect(evaluateReviewRowsForPublish([{ id: 1, update_id: 3, status: "frozen" }]).code).toBe("review_item_frozen");
    expect(evaluateReviewRowsForPublish([{ id: 1, update_id: 3, status: "needs_matching" }]).code).toBe("review_item_needs_matching");
  });

  test("approvalRequiredFor reports only open monitoring rows", () => {
    expect(approvalRequiredFor([{ id: 1, status: "pending" }])).toBe(false);
    expect(approvalRequiredFor([{ id: 1, update_id: 4, status: "published" }])).toBe(false);
    expect(approvalRequiredFor([{ id: 1, update_id: 4, status: "approved" }])).toBe(true);
    expect(approvalRequiredFor(null)).toBe(false);
  });

  test("the guard still fails closed when the review state cannot be read", async () => {
    const r = await evaluateDraftReviewState(9, { loadItems: async () => { throw new Error("db down"); } });
    expect(r).toMatchObject({ ok: false, statusCode: 503, code: "review_state_unavailable" });
  });

  test("Manual Publish runs the review gate before the transaction and again under the draft lock", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "server/controllers/admin/generator.controller.js"), "utf8");
    expect(src.match(/await evaluateDraftReviewState\(/g) || []).toHaveLength(2);
    expect(src.indexOf("await evaluateDraftReviewState(publishGeneratorDraftId)")).toBeGreaterThan(src.indexOf("lockDraftForUpdate(conn, publishGeneratorDraftId)"));
  });

  test("Approve stays a decision only: the review service never writes pages", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "server/services/recruitmentReview.service.js"), "utf8");
    expect(src).not.toMatch(/pageRepository|generatePage|insertPage|updatePageBySlug/);
  });
});

describe("publish readiness reports the approval requirement", () => {
  const { evaluatePublishReadiness, OVERALL } = require("../server/services/publishReadiness.service");
  const deps = (rows) => ({
    getDraftById: jest.fn().mockResolvedValue({ id: 7, status: "draft", payload: { data: "x".repeat(40) } }),
    listReviewItemsForDraft: jest.fn().mockResolvedValue(rows),
    evaluateDraftForPublish: jest.fn().mockReturnValue({ ok: true, recruitmentId: null, recruitmentEventId: null }),
    resolvePublishLifecycle: jest.fn().mockResolvedValue({ ok: true, eventType: null }),
    isLifecycleUpdateEvent: jest.fn().mockReturnValue(false),
    buildPublishPreview: jest.fn().mockResolvedValue({ applies: false }),
    evaluateRejectedContentForPublish: jest.fn().mockResolvedValue({ ok: true })
  });

  test("an unapproved monitoring item is a human decision, and approval is reported as required", async () => {
    const result = await evaluatePublishReadiness(7, deps([{ id: 41, update_id: 9, status: "pending" }]));
    const review = result.checks.find((c) => c.id === "review");
    expect(review).toMatchObject({ state: "needs_human", code: APPROVAL_REQUIRED_CODE, reviewIds: [41] });
    expect(result.overall).toBe(OVERALL.NEEDS_HUMAN_REVIEW);
    expect(result.approval.requiredByServer).toBe(true);
    expect(result.authoritative).toBe(false);
  });

  test("an approved monitoring item passes the review check but approval stays listed as required", async () => {
    const result = await evaluatePublishReadiness(7, deps([{ id: 41, update_id: 9, status: "approved" }]));
    expect(result.checks.find((c) => c.id === "review").state).toBe("pass");
    expect(result.approval.requiredByServer).toBe(true);
    expect(result.overall).toBe(OVERALL.READY_BY_CHECKED_GATES);
  });
});

describe("origin attribution from recorded evidence", () => {
  test("a manual marker together with update_id is conflicting evidence → unknown", () => {
    expect(classifyReviewOrigin({ update_id: 5, processor_output: { origin: "template_builder" } })).toMatchObject({ group: "unknown", evidence: "conflicting" });
    expect(classifyReviewOrigin({ update_id: 5, processor_output: { origin: "manual" } })).toMatchObject({ group: "unknown" });
  });

  test("raw_notice (fetched notice data on monitoring rows) never makes a monitoring row manual", () => {
    expect(classifyReviewOrigin({ update_id: 5, raw_notice: { origin: "template_builder" } }).group).not.toBe("manual");
    expect(classifyReviewOrigin({ update_id: 5, processor_output: { origin: "manual_open_review" }, raw_notice: { origin: "template_builder" } }).group).toBe("automation");
  });

  test("raw_notice only counts when processor_output records no origin", () => {
    expect(classifyReviewOrigin({ raw_notice: { origin: "template_builder" } })).toMatchObject({ group: "manual", evidence: "raw_notice.origin" });
    expect(classifyReviewOrigin({ processor_output: { origin: "something_else" }, raw_notice: { origin: "template_builder" } }).group).toBe("unknown");
  });

  test("plain cases are unchanged", () => {
    expect(classifyReviewOrigin({ processor_output: { origin: "template_builder" } }).kind).toBe("template_builder");
    expect(classifyReviewOrigin({ processor_output: { origin: "manual" } }).kind).toBe("manual_update");
    expect(classifyReviewOrigin({ update_id: 3 }).kind).toBe("monitoring");
    expect(classifyReviewOrigin({}).group).toBe("unknown");
  });

  test("isMonitoringReviewRow reads only the update_id column", () => {
    expect(isMonitoringReviewRow({ update_id: 3 })).toBe(true);
    expect(isMonitoringReviewRow({ update_id: "0" })).toBe(false);
    expect(isMonitoringReviewRow({ processor_output: { updateId: 3 } })).toBe(false);
  });
});
