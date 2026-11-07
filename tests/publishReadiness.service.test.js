"use strict";

/**
 * Read-only Manual Publish readiness: composes the existing guards, never writes, never claims
 * "ready" for checks that did not run, and leaves POST /api/admin/pages authoritative.
 */

const fs = require("fs");
const path = require("path");
const request = require("supertest");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const { evaluatePublishReadiness, OVERALL, STATES } = require("../server/services/publishReadiness.service");
const { evaluateDraftForPublish } = require("../server/lib/recruitment/publishDraftGuard");
const { evaluateDraftReviewState } = require("../server/lib/recruitment/publishReviewGuard");

const OPEN_DRAFT = { id: 7, status: "draft", recruitment_id: null, recruitment_event_id: null, payload: { title: "Notice", data: "Some draft text long enough" } };

function deps(overrides = {}) {
  return {
    getDraftById: jest.fn().mockResolvedValue(OPEN_DRAFT),
    listReviewItemsForDraft: jest.fn().mockResolvedValue([]),
    evaluateDraftForPublish: jest.fn().mockReturnValue({ ok: true, recruitmentId: null, recruitmentEventId: null, eventTypeHint: null }),
    evaluateDraftReviewState,
    resolvePublishLifecycle: jest.fn().mockResolvedValue({ ok: true, eventType: null, lifecycleUpdate: false, stageNote: null }),
    lifecycleDeps: {},
    resolveCanonicalPublicPage: jest.fn().mockResolvedValue({ status: "unique", page: { slug: "ssc-cgl-2026" } }),
    evaluateSamePagePublishGuard: jest.fn().mockReturnValue({ allowed: true }),
    isLifecycleUpdateEvent: jest.fn().mockReturnValue(false),
    buildPublishPreview: jest.fn().mockResolvedValue({ applies: false, reason: "update_only_draft" }),
    evaluateRejectedContentForPublish: jest.fn().mockResolvedValue({ ok: true }),
    ...overrides
  };
}

const stateOf = (result, id) => result.checks.find((c) => c.id === id).state;

describe("evaluatePublishReadiness", () => {
  test("all evaluated gates pass → ready_by_checked_gates, never 'ready'; request-dependent checks listed as not checked", async () => {
    const result = await evaluatePublishReadiness(7, deps());
    expect(result.overall).toBe(OVERALL.READY_BY_CHECKED_GATES);
    expect(result.authoritative).toBe(false);
    expect(result.overallLabel).toMatch(/Manual Publish still runs every check again/);
    expect(result.notChecked.map((n) => n.id)).toEqual(["editor_content", "target_page", "locked_recheck", "page_build"]);
    expect(result.checks.map((c) => c.id)).toEqual(["draft", "review", "lifecycle", "update_workspace", "stage_event", "canonical_page", "dates_links", "stage_content", "rejected_content"]);
    expect(result.publishAuthorization).toBe(false);
    expect(Object.values(OVERALL)).not.toContain("ready");
  });

  test("approval is not required for a manual (non-monitoring) review item, with the linked review statuses", async () => {
    const d = deps({ listReviewItemsForDraft: jest.fn().mockResolvedValue([{ id: 3, status: "pending" }]) });
    const result = await evaluatePublishReadiness(7, d);
    expect(result.approval.requiredByServer).toBe(false);
    expect(result.approval.note).toMatch(/requires an Approved review only for content detected by monitoring/);
    expect(result.approval.note).toMatch(/Approve does not publish/);
    expect(result.approval.reviewItems).toEqual([{ id: 3, status: "pending" }]);
    expect(result.overall).toBe(OVERALL.READY_BY_CHECKED_GATES);
  });

  test("a failing draft check blocks and the dependent checks are reported as not checked", async () => {
    const d = deps({
      evaluateDraftForPublish: jest.fn().mockReturnValue({ ok: false, code: "template_validation_blocks_publish", message: "Template Builder checks", blocks: [{ message: "Last date missing" }] })
    });
    const result = await evaluatePublishReadiness(7, d);
    expect(result.overall).toBe(OVERALL.BLOCKED);
    const draft = result.checks.find((c) => c.id === "draft");
    expect(draft).toMatchObject({ state: STATES.BLOCKED, code: "template_validation_blocks_publish", blocks: [{ message: "Last date missing" }] });
    expect(stateOf(result, "lifecycle")).toBe(STATES.NOT_CHECKED);
    expect(stateOf(result, "canonical_page")).toBe(STATES.NOT_CHECKED);
    expect(d.resolvePublishLifecycle).not.toHaveBeenCalled();
  });

  test.each([
    ["needs_matching", STATES.NEEDS_HUMAN, OVERALL.NEEDS_HUMAN_REVIEW],
    ["frozen", STATES.NEEDS_HUMAN, OVERALL.NEEDS_HUMAN_REVIEW],
    ["rejected", STATES.BLOCKED, OVERALL.BLOCKED]
  ])("linked review item %s → review %s, overall %s (same rule as Manual Publish)", async (status, state, overall) => {
    const d = deps({ listReviewItemsForDraft: jest.fn().mockResolvedValue([{ id: 4, status }]) });
    const result = await evaluatePublishReadiness(7, d);
    expect(stateOf(result, "review")).toBe(state);
    expect(result.overall).toBe(overall);
  });

  test("unreadable review state → not_checked (overall not_checked, never ready)", async () => {
    const d = deps({ listReviewItemsForDraft: jest.fn().mockRejectedValue(new Error("db down")) });
    const result = await evaluatePublishReadiness(7, d);
    expect(stateOf(result, "review")).toBe(STATES.NOT_CHECKED);
    expect(result.overall).toBe(OVERALL.NOT_CHECKED);
  });

  test("open date / link conflicts with the published page need a human decision", async () => {
    const d = deps({
      buildPublishPreview: jest.fn().mockResolvedValue({ applies: true, existingText: "old", gate: { allowed: false }, refusalCode: "date_conflict_unresolved", linkGate: { allowed: true } })
    });
    const result = await evaluatePublishReadiness(7, d);
    expect(result.checks.find((c) => c.id === "dates_links")).toMatchObject({ state: STATES.NEEDS_HUMAN, code: "date_conflict_unresolved" });
    expect(result.overall).toBe(OVERALL.NEEDS_HUMAN_REVIEW);
    expect(d.evaluateRejectedContentForPublish).toHaveBeenCalledWith(expect.objectContaining({ existingPageText: "old", publishText: OPEN_DRAFT.payload.data }));
  });

  test("previously rejected content needs a human decision; an unavailable check is not_checked", async () => {
    const human = await evaluatePublishReadiness(7, deps({ evaluateRejectedContentForPublish: jest.fn().mockResolvedValue({ ok: false, code: "rejected_content_review_required", message: "m", matches: [{ reviewId: 2 }] }) }));
    expect(human.checks.find((c) => c.id === "rejected_content")).toMatchObject({ state: STATES.NEEDS_HUMAN, reviewIds: [2] });
    const unknown = await evaluatePublishReadiness(7, deps({ evaluateRejectedContentForPublish: jest.fn().mockRejectedValue(new Error("x")) }));
    expect(stateOf(unknown, "rejected_content")).toBe(STATES.NOT_CHECKED);
    expect(unknown.overall).toBe(OVERALL.NOT_CHECKED);
  });

  test("a lifecycle update without a bound recruitment is blocked, like Manual Publish", async () => {
    const d = deps({
      resolvePublishLifecycle: jest.fn().mockResolvedValue({ ok: true, eventType: "admit_card" }),
      isLifecycleUpdateEvent: jest.fn().mockReturnValue(true)
    });
    const result = await evaluatePublishReadiness(7, d);
    expect(result.checks.find((c) => c.id === "canonical_page")).toMatchObject({ state: STATES.BLOCKED, code: "recruitment_required_for_lifecycle_update" });
  });

  test("bound recruitment: canonical-page guard runs with the canonical slug and reports it", async () => {
    const d = deps({ evaluateDraftForPublish: jest.fn().mockReturnValue({ ok: true, recruitmentId: 12, recruitmentEventId: null }) });
    const result = await evaluatePublishReadiness(7, d);
    expect(d.resolveCanonicalPublicPage).toHaveBeenCalledWith(12);
    expect(d.evaluateSamePagePublishGuard).toHaveBeenCalledWith(expect.objectContaining({ oldSlug: "ssc-cgl-2026" }));
    expect(result.checks.find((c) => c.id === "canonical_page")).toMatchObject({ state: STATES.PASS, canonicalSlug: "ssc-cgl-2026" });
  });

  test("invalid id → 400, missing draft → 404, load failure → 503", async () => {
    await expect(evaluatePublishReadiness("abc", deps())).rejects.toMatchObject({ statusCode: 400 });
    await expect(evaluatePublishReadiness(7, deps({ getDraftById: jest.fn().mockResolvedValue(null) }))).rejects.toMatchObject({ statusCode: 404 });
    await expect(evaluatePublishReadiness(7, deps({ getDraftById: jest.fn().mockRejectedValue(new Error("db")) }))).rejects.toMatchObject({ statusCode: 503 });
  });

  test("composes the real draft guard: a published draft is blocked as history", async () => {
    const d = deps({ getDraftById: jest.fn().mockResolvedValue({ ...OPEN_DRAFT, status: "published" }), evaluateDraftForPublish });
    const result = await evaluatePublishReadiness(7, d);
    expect(result.checks.find((c) => c.id === "draft")).toMatchObject({ state: STATES.BLOCKED, code: "draft_already_published" });
    expect(stateOf(result, "dates_links")).toBe(STATES.NOT_CHECKED);
    expect(d.buildPublishPreview).not.toHaveBeenCalled();
  });

  test("composes the real draft guard: an unbound draft whose content names a recruitment is blocked", async () => {
    const draft = { ...OPEN_DRAFT, payload: { ...OPEN_DRAFT.payload, mergeContext: { recruitment: { id: 12 }, event: { type: "admit_card" } } } };
    const result = await evaluatePublishReadiness(7, deps({ getDraftById: jest.fn().mockResolvedValue(draft), evaluateDraftForPublish }));
    expect(result.checks.find((c) => c.id === "draft")).toMatchObject({ state: STATES.BLOCKED, code: "draft_association_ambiguous" });
    expect(result.overall).toBe(OVERALL.BLOCKED);
  });
});

describe("read-only and non-authoritative by construction", () => {
  const src = read("server/services/publishReadiness.service.js");

  test("the service calls no write, bind, resolve, override or publish function", () => {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(
      /\b(saveDraft|bindDraftRecruitmentLinkage|markDraftPublishedInTransaction|recordRejectedContentOverride|recordRejectedContentRefusal|resolveDateConflict|resolveLinkConflict|saveReviewItem|ensureReviewFromUpdate|generatePage|beginTransaction|getConnection)\s*\(/
    );
    expect(code).not.toMatch(/INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM/i);
  });

  test("route is a GET behind the shared admin middleware (unauthenticated → 401)", async () => {
    const routes = read("server/api/admin/generatorDraft.routes.js");
    expect(routes).toMatch(/router\.get\(\s*"\/generator-drafts\/:id\/publish-readiness",\s*adminSensitiveLimiter/);
    const app = require("../server/app");
    const res = await request(app).get("/api/admin/generator-drafts/1/publish-readiness");
    expect(res.status).toBe(401);
  });
});

describe("Manual Publish stays the single, unchanged publish path", () => {
  const controller = read("server/controllers/admin/generator.controller.js");

  test("generatePage still runs every guard, including the re-checks under the draft lock", () => {
    expect(controller.match(/evaluateDraftForPublish\(\{/g)).toHaveLength(2);
    expect(controller.match(/await evaluateDraftReviewState\(/g)).toHaveLength(2);
    for (const marker of [
      "resolvePublishLifecycle(",
      "evaluateSamePagePublishGuard({",
      "rejectedContentGate.evaluateRejectedContentForPublish(",
      "rejectedContentGate.recordRejectedContentOverride(conn",
      "combinedPublish.dateConflictGate && !combinedPublish.dateConflictGate.allowed",
      "combinedPublish.linkGate && !combinedPublish.linkGate.allowed",
      "markDraftPublishedInTransaction(",
      "lockDraftForUpdate(conn"
    ]) {
      expect(controller).toContain(marker);
    }
    expect(controller).not.toContain("publishReadiness");
  });

  test("no new publish route: the readiness endpoint is GET-only and the drafts router adds no page write", () => {
    const routes = read("server/api/admin/generatorDraft.routes.js");
    expect(routes).not.toMatch(/router\.(post|put|patch)\([^)]*publish-readiness/);
    expect(routes).toContain('"/generator-drafts/:id/mark-published"');
    expect(read("server/controllers/admin/generatorDraft.controller.js")).toContain('code: "mark_published_retired"');
  });

  test("the Generator readiness panel is display-only", () => {
    const js = read("public/assets/js/admin-publish-readiness.js");
    expect(js).toContain("/publish-readiness");
    expect(js).not.toMatch(/method:\s*"(POST|PUT|PATCH|DELETE)"/);
    expect(js).not.toMatch(/savePageBtn|\.disabled\s*=\s*(true|false)\s*;?\s*\/\/\s*publish/);
    expect(js).not.toContain("savePageBtn");
  });
});
