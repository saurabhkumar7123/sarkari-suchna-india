"use strict";

/**
 * Review Center Matching & Decision: proposed decision, candidate explanations, old-vs-new facts,
 * confirmation, stale-state protection, idempotent retries, duplicate checks before "approve new",
 * closed (rejected / frozen) items — plus the Manual Publish review guard and review-state rules.
 * In-memory fakes only; no DB, no network, no AI.
 */

const { createReviewDecisionService } = require("../server/services/reviewDecision.service");
const { evaluateReviewRowsForPublish, evaluateDraftReviewState } = require("../server/lib/recruitment/publishReviewGuard");

const RECS = {
  7: { id: 7, title: "SSC Combined Graduate Level Examination 2026", department: "Staff Selection Commission", exam_name: "Combined Graduate Level", advertisement_no: "CGL-01/2026", cycle_year: 2026, status: "active" },
  9: { id: 9, title: "SSC Combined Graduate Level Examination 2025", department: "Staff Selection Commission", exam_name: "Combined Graduate Level", advertisement_no: "CGL-01/2025", cycle_year: 2025, status: "active" }
};

function harness(rowOverrides = {}, opts = {}) {
  let row = {
    id: 13,
    update_id: 501,
    title: "Corrigendum: CGL 2026 last date extended",
    event_type: "correction",
    status: "needs_matching",
    decision: "none",
    recruitment_id: null,
    recruitment_event_id: null,
    updated_at: "2026-10-24T06:00:00.000Z",
    processor_output: {
      draftId: 77,
      documentIntelligence: {
        documentType: "CORRIGENDUM",
        identity: { organization: { value: "SSC" }, exam_name: { value: "CGL" }, advertisement_no: { value: "CGL-01/2026" }, recruitment_year: { value: "2026" } },
        facts: {
          corrections: [{ field: "other", label: "The last date for online application has been extended to", old_value: null, new_value: "15.08.2026" }],
          vacancy_count: { value: "550", page: 1, evidence: "Total posts 550" }
        },
        validation: { problems: [{ code: "VACANCY_TOTAL_MISMATCH", field: "vacancy_count", message: "Vacancy total does not match" }] }
      },
      needsMatching: { candidates: [{ kind: "recruitment", id: 7, level: "MEDIUM" }] }
    },
    ...rowOverrides
  };
  const calls = { resolve: [], decisions: [], history: [] };
  const lifecycle = {
    resolveNeedsMatching: jest.fn(async (input) => {
      calls.resolve.push(input);
      const rid = input.action === "create_parent" ? 99 : input.recruitmentId;
      const decision = input.action === "attach" ? "link_existing" : "skip";
      const status = input.action === "attach" ? "resolved" : "under_review";
      row = { ...row, recruitment_id: rid, status, decision, updated_at: new Date(Date.parse(row.updated_at) + 1000).toISOString() };
      return { ok: true, action: input.action, recruitmentId: rid };
    })
  };
  const statusForDecision = {
    reject: "rejected",
    duplicate: "duplicate",
    new_required: "new_recruitment_required",
    defer: "under_review",
    link_existing: "resolved",
    no_material_change: "resolved",
    skip: "under_review"
  };
  const reviews = {
    getReviewItemById: jest.fn(async () => ({ ...row })),
    updateReviewDecision: jest.fn(async (id, input) => {
      calls.decisions.push(input);
      row = {
        ...row,
        status: statusForDecision[input.decision] || "under_review",
        decision: input.decision,
        notes: input.notes,
        duplicate_of_update_id: input.duplicateOfUpdateId !== undefined ? input.duplicateOfUpdateId : row.duplicate_of_update_id,
        updated_at: new Date(Date.parse(row.updated_at) + 1000).toISOString()
      };
      return row;
    })
  };
  const reviewRepo = {
    updateProcessorOutput: jest.fn(async (id, processor) => {
      calls.history.push(processor.decisionHistory);
      row = { ...row, processor_output: processor };
      return row;
    })
  };
  const svc = createReviewDecisionService({
    reviewService: reviews,
    reviewRepository: reviewRepo,
    generatorDraftService: { getDraftById: jest.fn(async () => ({ id: 77, status: "draft", recruitment_id: null, payload: {} })) },
    recruitmentRepository: { getRecruitmentById: jest.fn(async (id) => RECS[id] || null) },
    lifecycleService: lifecycle,
    lookupCandidates: opts.lookupCandidates || jest.fn(async () => Object.values(RECS)),
    loadExistingFacts: opts.loadExistingFacts || jest.fn(async () => ({ application_last_date: { value: "31.07.2026", humanApproved: true }, vacancy_count: { value: "500" } })),
    rules: () => ({ identity: require("../server/lib/recruitment/automationRules/identityRules").DEFAULT_IDENTITY_RULES, stage: require("../server/lib/recruitment/automationRules/stageRules").DEFAULT_STAGE_RULES }),
    recordAudit: jest.fn(async () => {}),
    updateExists: jest.fn(async (id) => id !== 404)
  });
  return { svc, calls, lifecycle, reviews, getRow: () => row };
}

const ADMIN = { actor: "reviewer-1", ip: "127.0.0.1" };

describe("decision view", () => {
  test("proposes the existing recruitment and explains every candidate", async () => {
    const { svc } = harness();
    const v = await svc.buildDecisionView(13);
    expect(v.identity.proposedDecision).toBe("existing");
    expect(v.identity.proposedRecruitmentId).toBe(7);
    const c9 = v.identity.candidates.find((c) => c.recruitmentId === 9);
    expect(c9.conflicts).toEqual(expect.arrayContaining(["year"]));
    expect(v.incoming.sources.organization).toBe("document analysis");
    expect(v.duplicateCheck.ok).toBe(true);
    expect(v.publishes).toBe(false);
    expect(v.stateToken).toMatch(/^[a-f0-9]{24}$/);
  });

  test("old vs new facts catch the corrigendum date change and the vacancy-total change", async () => {
    const { svc } = harness();
    const v = await svc.buildDecisionView(13);
    const last = v.facts.rows.find((r) => r.field === "application_last_date");
    expect(last).toMatchObject({ oldValue: "31.07.2026", newValue: "15.08.2026", status: "changed", requiresHumanApproval: true });
    const vac = v.facts.rows.find((r) => r.field === "vacancy_count");
    expect(vac).toMatchObject({ oldValue: "500", newValue: "550" });
    expect(["changed", "conflict"]).toContain(vac.status);
    expect(v.criticalChecks.map((c) => c.code)).toContain("VACANCY_TOTAL_MISMATCH");
  });

  test("an unreadable stored record is reported, not compared against nothing", async () => {
    const { svc } = harness({}, { loadExistingFacts: async () => { throw new Error("metadata unreadable"); } });
    const v = await svc.buildDecisionView(13);
    expect(v.facts).toMatchObject({ available: false, critical: true });
  });

  test("closed items offer no decision", async () => {
    for (const status of ["rejected", "frozen", "duplicate", "new_recruitment_required"]) {
      const { svc } = harness({ status });
      const v = await svc.buildDecisionView(13);
      expect(v.allowed.actions).toEqual([]);
      expect(v.allowed.blockedReason).toMatch(status);
    }
  });
});

describe("decision actions", () => {
  test("accept needs confirmation and the current state token, then attaches once", async () => {
    const { svc, lifecycle, calls } = harness();
    const v = await svc.buildDecisionView(13);
    await expect(svc.applyDecision({ reviewId: 13, action: "accept_match", stateToken: v.stateToken, audit: ADMIN })).rejects.toMatchObject({ code: "decision_confirmation_required" });
    await expect(svc.applyDecision({ reviewId: 13, action: "accept_match", stateToken: "deadbeefdeadbeefdeadbeef", confirm: true, audit: ADMIN })).rejects.toMatchObject({ statusCode: 409, code: "review_state_stale" });
    const out = await svc.applyDecision({ reviewId: 13, action: "accept_match", stateToken: v.stateToken, confirm: true, audit: ADMIN, reason: "Matches CGL 2026" });
    expect(out).toMatchObject({ ok: true, idempotent: false, recruitmentId: 7 });
    expect(lifecycle.resolveNeedsMatching).toHaveBeenCalledTimes(1);
    expect(calls.resolve[0]).toMatchObject({ action: "attach", recruitmentId: 7 });
    expect(calls.history.pop().slice(-1)[0]).toMatchObject({ action: "accept_match", by: "reviewer-1", reason: "Matches CGL 2026", recruitmentId: 7 });
    // A retry with the old token is recognised as already applied — no second attach.
    const retry = await svc.applyDecision({ reviewId: 13, action: "accept_match", stateToken: v.stateToken, confirm: true, audit: ADMIN });
    expect(retry.idempotent).toBe(true);
    expect(lifecycle.resolveNeedsMatching).toHaveBeenCalledTimes(1);
  });

  test("approve new is refused while a possible existing recruitment is unacknowledged", async () => {
    const { svc, lifecycle } = harness();
    const v = await svc.buildDecisionView(13);
    await expect(svc.applyDecision({ reviewId: 13, action: "approve_new", stateToken: v.stateToken, confirm: true, audit: ADMIN })).rejects.toMatchObject({ code: "possible_duplicate_unacknowledged" });
    await expect(svc.applyDecision({ reviewId: 13, action: "approve_new", stateToken: v.stateToken, confirm: true, acknowledgeConflicts: true, reason: "short", audit: ADMIN })).rejects.toMatchObject({ code: "decision_reason_required" });
    expect(lifecycle.resolveNeedsMatching).not.toHaveBeenCalled();
  });

  test("approve new after an acknowledged duplicate check only marks New Recruitment Required", async () => {
    const { svc, lifecycle, calls } = harness();
    const v = await svc.buildDecisionView(13);
    const input = { reviewId: 13, action: "approve_new", stateToken: v.stateToken, confirm: true, acknowledgeConflicts: true, reason: "The earlier notification of this cycle was never recorded", audit: ADMIN };
    const first = await svc.applyDecision(input);
    expect(first).toMatchObject({ idempotent: false, recruitmentId: null });
    expect(calls.decisions[0]).toMatchObject({ decision: "new_required" });
    const again = await svc.applyDecision(input);
    expect(again.idempotent).toBe(true);
    expect(lifecycle.resolveNeedsMatching).not.toHaveBeenCalled();
    expect(calls.decisions).toHaveLength(1);
  });

  test("approve new is blocked when the duplicate check cannot run", async () => {
    const { svc, lifecycle } = harness({}, { lookupCandidates: async () => { throw new Error("db down"); } });
    const v = await svc.buildDecisionView(13);
    expect(v.allowed.actions.find((a) => a.action === "approve_new").blocked).toBe(true);
    await expect(svc.applyDecision({ reviewId: 13, action: "approve_new", stateToken: v.stateToken, confirm: true, acknowledgeConflicts: true, reason: "x".repeat(30), audit: ADMIN })).rejects.toMatchObject({ code: "duplicate_check_unavailable" });
    expect(lifecycle.resolveNeedsMatching).not.toHaveBeenCalled();
  });

  test("choosing a conflicting recruitment needs an acknowledgement and a reason", async () => {
    const { svc, lifecycle } = harness();
    const v = await svc.buildDecisionView(13);
    await expect(svc.applyDecision({ reviewId: 13, action: "choose_match", recruitmentId: 9, stateToken: v.stateToken, confirm: true, audit: ADMIN })).rejects.toMatchObject({ code: "identity_conflict_unacknowledged" });
    const ok = await svc.applyDecision({ reviewId: 13, action: "choose_match", recruitmentId: 9, stateToken: v.stateToken, confirm: true, acknowledgeConflicts: true, reason: "The PDF year is a misprint; confirmed with the 2025 notice", audit: ADMIN });
    expect(ok.recruitmentId).toBe(9);
    expect(lifecycle.resolveNeedsMatching).toHaveBeenCalledTimes(1);
  });

  test("mark duplicate and reject need a reason and close the item; closed items refuse decisions", async () => {
    const { svc, calls } = harness();
    let v = await svc.buildDecisionView(13);
    await expect(svc.applyDecision({ reviewId: 13, action: "mark_duplicate", stateToken: v.stateToken, confirm: true, audit: ADMIN })).rejects.toMatchObject({ code: "decision_reason_required" });
    await expect(svc.applyDecision({ reviewId: 13, action: "mark_duplicate", reason: "Same corrigendum as update 480", stateToken: v.stateToken, confirm: true, audit: ADMIN })).rejects.toMatchObject({ code: "original_update_required" });
    await svc.applyDecision({ reviewId: 13, action: "mark_duplicate", duplicateOfUpdateId: 480, reason: "Same corrigendum as update 480", stateToken: v.stateToken, confirm: true, audit: ADMIN });
    expect(calls.decisions.at(-1)).toMatchObject({ decision: "duplicate", duplicateOfUpdateId: 480, expectedStatus: "needs_matching" });
    expect(calls.decisions.at(-1).notes).toMatch(/^Duplicate of update #480/);
    v = await svc.buildDecisionView(13);
    await expect(svc.applyDecision({ reviewId: 13, action: "accept_match", stateToken: v.stateToken, confirm: true, audit: ADMIN })).rejects.toMatchObject({ statusCode: 409, code: "review_duplicate" });
  });

  test("no material change stores its own decision and does not write skip or create anything", async () => {
    const proposal = {
      recruitmentId: 7,
      permanentDraftId: 77,
      comparison: { available: true, summary: { changed: 0, added: 0, conflicts: 0, same: 2, notInNew: 0 } }
    };
    const { svc, calls, lifecycle } = harness({
      recruitment_id: 7,
      processor_output: {
        draftId: 77,
        updateProposal: proposal,
        documentIntelligence: {
          documentType: "CORRIGENDUM",
          identity: { organization: { value: "SSC" }, exam_name: { value: "CGL" }, advertisement_no: { value: "CGL-01/2026" }, recruitment_year: { value: "2026" } },
          facts: {}
        }
      }
    });
    const v = await svc.buildDecisionView(13);
    expect(v.allowed.actions.map((a) => a.action)).toContain("no_material_change");
    await expect(svc.applyDecision({
      reviewId: 13,
      action: "no_material_change",
      recruitmentId: 9,
      stateToken: v.stateToken,
      confirm: true,
      audit: ADMIN
    })).rejects.toMatchObject({ code: "update_proposal_required" });
    const saved = await svc.applyDecision({
      reviewId: 13,
      action: "no_material_change",
      recruitmentId: 7,
      stateToken: v.stateToken,
      confirm: true,
      audit: ADMIN,
      reason: "Dates and vacancy already match"
    });
    expect(saved.idempotent).toBe(false);
    expect(calls.decisions).toEqual([
      expect.objectContaining({ decision: "no_material_change", expectedStatus: "needs_matching" })
    ]);
    expect(calls.decisions[0].decision).not.toBe("skip");
    expect(lifecycle.resolveNeedsMatching).not.toHaveBeenCalled();
    const again = await svc.applyDecision({
      reviewId: 13,
      action: "no_material_change",
      recruitmentId: 7,
      stateToken: v.stateToken,
      confirm: true,
      audit: ADMIN
    });
    expect(again.idempotent).toBe(true);
    expect(calls.decisions).toHaveLength(1);
  });

  test("unsure from needs matching always defers to under review", async () => {
    const { svc, calls } = harness();
    const v = await svc.buildDecisionView(13);
    await svc.applyDecision({ reviewId: 13, action: "needs_review", stateToken: v.stateToken, confirm: true, audit: ADMIN });
    expect(calls.decisions[0]).toMatchObject({ decision: "defer", expectedStatus: "needs_matching" });
    const again = await svc.applyDecision({ reviewId: 13, action: "needs_review", stateToken: v.stateToken, confirm: true, audit: ADMIN });
    expect(again.idempotent).toBe(true);
    expect(calls.decisions).toHaveLength(1);
  });

  test("no authenticated actor → refused", async () => {
    const { svc } = harness();
    await expect(svc.applyDecision({ reviewId: 13, action: "reject", stateToken: "x", confirm: true, audit: {} })).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe("Manual Publish review guard", () => {
  test("rejected, frozen and needs-matching review items block publishing; published history does not", () => {
    expect(evaluateReviewRowsForPublish([{ id: 1, status: "rejected" }])).toMatchObject({ ok: false, code: "review_item_rejected", statusCode: 409 });
    expect(evaluateReviewRowsForPublish([{ id: 2, status: "frozen" }])).toMatchObject({ ok: false, code: "review_item_frozen" });
    expect(evaluateReviewRowsForPublish([{ id: 3, status: "needs_matching" }])).toMatchObject({ ok: false, code: "review_item_needs_matching" });
    expect(evaluateReviewRowsForPublish([{ id: 6, status: "new_recruitment_required" }])).toMatchObject({ ok: false, code: "review_item_new_recruitment_required" });
    expect(evaluateReviewRowsForPublish([{ id: 7, status: "duplicate" }])).toMatchObject({ ok: false, code: "review_item_duplicate" });
    expect(evaluateReviewRowsForPublish([{ id: 8, status: "resolved", decision: "link_existing", update_id: 5 }])).toMatchObject({ ok: false, code: "review_item_not_approved" });
    expect(evaluateReviewRowsForPublish([{ id: 4, status: "approved" }, { id: 5, status: "rejected", payload: { logical_status: "published" } }])).toEqual({ ok: true });
    expect(evaluateReviewRowsForPublish([])).toEqual({ ok: true });
  });

  test("an unreadable review state refuses publishing (fail closed)", async () => {
    const r = await evaluateDraftReviewState(9, { loadItems: async () => { throw new Error("db down"); } });
    expect(r).toMatchObject({ ok: false, statusCode: 503, code: "review_state_unavailable" });
  });
});

describe("review service closes rejected items and detects stale screens", () => {
  let service;
  let repo;
  let current;
  beforeEach(() => {
    jest.resetModules();
    current = { id: 13, status: "rejected", decision: "reject", notes: "wrong", processor_output: {} };
    repo = {
      tableExists: jest.fn(async () => true),
      findById: jest.fn(async () => ({ ...current })),
      findByIdForUpdate: jest.fn(async () => ({ ...current })),
      updateDecision: jest.fn(async (id, patch) => ({ ...current, ...patch })),
      findByDraftId: jest.fn(async () => [])
    };
    jest.doMock("../server/repositories/recruitmentReview.repository", () => repo);
    jest.doMock("../server/config/db", () => ({
      getConnection: jest.fn(async () => ({
        beginTransaction: jest.fn(async () => {}),
        commit: jest.fn(async () => {}),
        rollback: jest.fn(async () => {}),
        release: jest.fn(),
        query: jest.fn(async () => [[]])
      })),
      query: jest.fn()
    }));
    service = require("../server/services/recruitmentReview.service");
  });
  afterEach(() => {
    jest.dontMock("../server/repositories/recruitmentReview.repository");
    jest.dontMock("../server/config/db");
  });

  test("a rejected item cannot be approved, reopened or frozen; re-reject is allowed", async () => {
    await expect(service.updateReviewDecision(13, { decision: "approve" })).rejects.toMatchObject({ statusCode: 409, code: "review_rejected" });
    await expect(service.updateReviewDecision(13, { decision: "skip" })).rejects.toMatchObject({ code: "review_rejected" });
    await expect(service.freezeReviewItem(13)).rejects.toMatchObject({ code: "review_rejected" });
    await expect(service.updateReviewDecision(13, { decision: "reject", notes: "still wrong" })).resolves.toBeTruthy();
  });

  test("approve is refused while matching is unresolved; a stale screen is refused", async () => {
    current = { ...current, status: "needs_matching", decision: "none" };
    await expect(service.updateReviewDecision(13, { decision: "approve" })).rejects.toMatchObject({ code: "review_needs_matching" });
    await expect(service.updateReviewDecision(13, { decision: "skip", expectedStatus: "pending" })).rejects.toMatchObject({ code: "review_state_stale" });
    expect(repo.updateDecision).not.toHaveBeenCalled();
  });

  test("the publish guard loader reads linked review items", async () => {
    repo.findByDraftId.mockResolvedValueOnce([{ id: 1, status: "frozen" }]);
    const r = await evaluateDraftReviewState(5, { loadItems: (id) => service.listReviewItemsForDraft(id) });
    expect(r.code).toBe("review_item_frozen");
    repo.tableExists.mockResolvedValueOnce(false);
    await expect(service.listReviewItemsForDraft(5)).rejects.toMatchObject({
      statusCode: 503,
      code: "review_state_unavailable"
    });
  });
});
