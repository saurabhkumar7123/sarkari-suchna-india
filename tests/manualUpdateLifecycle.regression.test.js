"use strict";

/**
 * Manual Update → Draft → Review Queue → Edit → Combined Preview → Manual Publish regressions.
 */

const fs = require("fs");
const path = require("path");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

const EXISTING_PAGE = `[Section: Short Information]
SSC Test Recruitment 2026 notification for 500 posts.
[Section: Important Dates]
Apply Start : 01/09/2026
[Section: Application Fee]
General : 100/-
`;

function loadLifecycleWithMocks({ reviewRows = [], draftsById = {} } = {}) {
  jest.resetModules();
  let nextDraftId = 41;
  const mocks = {
    recruitment: { getRecruitment: jest.fn(async (id) => ({ id, title: "SSC Test Recruitment 2026" })) },
    events: {
      listRecruitmentEvents: jest.fn(async () => ({ data: [] })),
      createRecruitmentEvent: jest.fn(async (row) => ({ id: 20, ...row })),
      updateRecruitmentEvent: jest.fn(async () => ({}))
    },
    drafts: {
      saveDraft: jest.fn(async ({ payload, recruitmentId, recruitmentEventId }) => ({
        id: nextDraftId++,
        status: "draft",
        title: payload.title,
        payload,
        recruitment_id: recruitmentId,
        recruitment_event_id: recruitmentEventId
      })),
      findUnpublishedDraftForEventOccurrence: jest.fn(async () => null),
      bindDraftRecruitmentLinkage: jest.fn(async (id, linkage) => ({
        id,
        status: "draft",
        title: "bound",
        recruitment_id: linkage.recruitmentId,
        recruitment_event_id: linkage.recruitmentEventId
      })),
      getDraftById: jest.fn(async (id) => draftsById[id] || null)
    },
    review: {
      listReviewItems: jest.fn(async () => ({ data: reviewRows })),
      saveReviewItem: jest.fn(async (input) => ({ id: 90, ...input }))
    },
    pageLink: {
      resolveCanonicalPublicPage: jest.fn(async () => ({
        status: "unique",
        page: { id: 7, slug: "ssc-test-recruitment-2026" },
        pages: [{ id: 7, slug: "ssc-test-recruitment-2026" }]
      }))
    },
    // Combined Update Draft start: pending event + full-page draft + workspace in one transaction.
    workspace: {
      startStageUpdate: jest.fn(async ({ recruitmentId, eventType, title }) => {
        const id = nextDraftId++;
        return {
          resumed: false,
          workspace: { id: 500 + id, recruitmentId, eventType, status: "editing", draftId: id },
          draft: { id, status: "draft", title: title || "SSC Test Recruitment 2026", payload: { pageUrl: "/ssc-test-recruitment-2026" }, recruitment_id: recruitmentId, recruitment_event_id: 20 },
          recruitmentEventId: 20
        };
      }),
      discardWorkspace: jest.fn(async () => ({ eventCancelled: true }))
    }
  };
  jest.doMock("../server/services/recruitmentUpdateWorkspace.service", () => mocks.workspace);
  jest.doMock("../server/services/recruitment.service", () => mocks.recruitment);
  jest.doMock("../server/services/recruitmentEvent.service", () => mocks.events);
  jest.doMock("../server/services/recruitmentUpdateLink.service", () => ({ linkUpdate: jest.fn() }));
  jest.doMock("../server/services/generatorDraft.service", () => mocks.drafts);
  jest.doMock("../server/services/recruitmentReview.service", () => mocks.review);
  jest.doMock("../server/services/recruitmentPageLink.service", () => mocks.pageLink);
  jest.doMock("../server/services/pageCandidateLookup.service", () => ({
    lookupPageCandidatesForRuntime: jest.fn()
  }));
  const service = require("../server/services/recruitmentLifecycle.service");
  return { service, mocks };
}

function loadDraftServiceWithMocks({ existing, editorial = false }) {
  jest.resetModules();
  const repo = {
    tableExists: jest.fn(async () => true),
    linkageColumnsExist: jest.fn(async () => true),
    findById: jest.fn(async () => existing),
    updateDraft: jest.fn(async () => true),
    insertDraft: jest.fn(async () => 999),
    countByStatus: jest.fn(async () => 0)
  };
  jest.doMock("../server/repositories/generatorDraft.repository", () => repo);
  jest.doMock("../server/repositories/recruitment.repository", () => ({
    getRecruitmentById: jest.fn(async (id) => ({ id }))
  }));
  jest.doMock("../server/repositories/recruitmentEvent.repository", () => ({
    getRecruitmentEventById: jest.fn(async (id) => ({ id, recruitment_id: 14 }))
  }));
  jest.doMock("../server/config/recruitmentLifecycle", () => ({
    isRecruitmentEditorialAttachmentEnabled: () => editorial
  }));
  const service = require("../server/services/generatorDraft.service");
  return { service, repo };
}

const UPDATE_DRAFT_ROW = {
  id: 40,
  status: "draft",
  recruitment_id: 14,
  recruitment_event_id: 20,
  payload: {
    title: "Admit Card out",
    data: "[Section: Admit Card Details]\nAdmit Card out",
    origin: "manual_update",
    generatorMode: "UPDATE",
    mergeApplied: false,
    mergeContext: { mode: "UPDATE", canonicalSlug: "ssc-test-recruitment-2026" }
  }
};

const MOCKED_MODULES = [
  "../server/services/recruitmentUpdateWorkspace.service",
  "../server/services/recruitment.service",
  "../server/services/recruitmentEvent.service",
  "../server/services/recruitmentUpdateLink.service",
  "../server/services/generatorDraft.service",
  "../server/services/recruitmentReview.service",
  "../server/services/recruitmentPageLink.service",
  "../server/services/pageCandidateLookup.service",
  "../server/repositories/generatorDraft.repository",
  "../server/repositories/recruitment.repository",
  "../server/repositories/recruitmentEvent.repository",
  "../server/repositories/recruitmentReview.repository",
  "../server/config/recruitmentLifecycle"
];

function resetMocks() {
  jest.resetModules();
  MOCKED_MODULES.forEach((m) => jest.dontMock(m));
}

afterEach(resetMocks);

describe("Manual Update lifecycle regressions", () => {
  test("1. Create Manual Update is idempotent for the same client request (no duplicate draft)", async () => {
    const { service, mocks } = loadLifecycleWithMocks({
      reviewRows: [
        {
          id: 90,
          event_type: "admit_card",
          created_at: new Date().toISOString(),
          processor_output: { origin: "manual", draftId: 40, clientRequestId: "mu_abc123" }
        }
      ],
      draftsById: { 40: { ...UPDATE_DRAFT_ROW } }
    });
    const out = await service.createManualRecruitmentUpdate({
      recruitmentId: 14,
      eventType: "admit_card",
      title: "Admit Card out",
      clientRequestId: "mu_abc123"
    });
    expect(out.duplicate).toBe(true);
    expect(out.draft.id).toBe(40);
    expect(out.review.id).toBe(90);
    expect(mocks.drafts.saveDraft).not.toHaveBeenCalled();
    expect(mocks.workspace.startStageUpdate).not.toHaveBeenCalled();
    expect(mocks.events.createRecruitmentEvent).not.toHaveBeenCalled();
    expect(mocks.review.saveReviewItem).not.toHaveBeenCalled();

    const js = read("public/assets/js/admin-recruitment-operations.js");
    expect(js).toContain("client_request_id");
    expect(js).toContain("manualUpdateInFlight");
    expect(js).toContain("Open Review Queue");
    expect(read("private/admin-recruitments.html")).not.toContain('id="manualUpdateForm"');
    expect(read("public/assets/js/admin-recruitment-updates.js")).toContain("Add Stage");
  });

  test("2. New Manual Update starts one Combined Update Draft: the live page, with no empty stage rows", async () => {
    const { service, mocks } = loadLifecycleWithMocks();
    const out = await service.createManualRecruitmentUpdate({
      recruitmentId: 14,
      eventType: "admit_card",
      title: "Admit Card out",
      clientRequestId: "mu_first"
    });
    expect(out.duplicate).toBe(false);
    expect(mocks.workspace.startStageUpdate).toHaveBeenCalledWith(expect.objectContaining({ recruitmentId: 14, eventType: "admit_card", source: "manual_update" }));
    // The service never creates or supersedes an event itself, and never saves a separate draft.
    expect(mocks.events.createRecruitmentEvent).not.toHaveBeenCalled();
    expect(mocks.events.updateRecruitmentEvent).not.toHaveBeenCalled();
    expect(mocks.drafts.saveDraft).not.toHaveBeenCalled();
    expect(out.recruitmentEventId).toBe(20);

    // Content the workspace stores: every published section kept, and no invented empty stage rows.
    const { buildCombinedStageDraftText } = jest.requireActual("../server/lib/recruitment/combinedUpdateDraft");
    const combined = buildCombinedStageDraftText({ existingText: EXISTING_PAGE, eventType: "admit_card" });
    expect(combined.text).toMatch(/SSC Test Recruitment 2026 notification for 500 posts/);
    expect(combined.text).toMatch(/Apply Start : 01\/09\/2026/);
    expect(combined.text).toMatch(/General : 100\/-/);
    expect(combined.text).not.toMatch(/^Admit Card :$/m);
    expect(combined.text).not.toMatch(/^Admit Card =$/m);
    expect(combined.addedRows).toEqual([]);
    expect(combined.text).not.toMatch(/Admit Card Details|Not extracted automatically/);
  });

  test("2b. Review item failure after the start: the update is discarded (pending event cancelled), the error is reported", async () => {
    const { service, mocks } = loadLifecycleWithMocks();
    mocks.review.saveReviewItem.mockRejectedValueOnce(new Error("review queue down"));
    await expect(
      service.createManualRecruitmentUpdate({ recruitmentId: 14, eventType: "admit_card", title: "Admit Card out" })
    ).rejects.toThrow("review queue down");
    expect(mocks.workspace.discardWorkspace).toHaveBeenCalledWith(541, expect.objectContaining({ reason: expect.stringMatching(/closed automatically/) }));
    expect(mocks.events.updateRecruitmentEvent).not.toHaveBeenCalled();
  });

  test("3. Save Draft updates the same draft id and keeps UPDATE metadata", async () => {
    const { service, repo } = loadDraftServiceWithMocks({ existing: { ...UPDATE_DRAFT_ROW } });
    await service.saveDraft({
      id: 40,
      payload: { title: "Admit Card out", data: "[Section: Admit Card Details]\nExam City slip released today" }
    });
    expect(repo.insertDraft).not.toHaveBeenCalled();
    expect(repo.updateDraft).toHaveBeenCalledTimes(1);
    const [id, update] = repo.updateDraft.mock.calls[0];
    expect(id).toBe(40);
    expect(update.payload.data).toMatch(/Exam City slip released today/);
    expect(update.payload.generatorMode).toBe("UPDATE");
    expect(update.payload.mergeApplied).toBe(false);
    expect(update.payload.origin).toBe("manual_update");
    expect(update.payload.mergeContext).toEqual(UPDATE_DRAFT_ROW.payload.mergeContext);
  });

  test("4. Save keeps Recruitment/event linkage; Review Queue item references the same draft", async () => {
    const { service, repo } = loadDraftServiceWithMocks({
      existing: { ...UPDATE_DRAFT_ROW },
      editorial: true
    });
    await service.saveDraft({
      id: 40,
      payload: { title: "Admit Card out", data: "[Section: Admit Card Details]\nEdited body text here" }
    });
    // No linkage in the save body: repository leaves recruitment/event columns untouched.
    expect(repo.updateDraft.mock.calls[0][1].withRecruitmentLinkage).toBe(false);

    await service.saveDraft({
      id: 40,
      payload: { title: "Admit Card out", data: "[Section: Admit Card Details]\nEdited body text here" },
      recruitmentId: 14,
      recruitmentEventId: 20
    });
    const [id, update] = repo.updateDraft.mock.calls[1];
    expect(id).toBe(40);
    expect(update.withRecruitmentLinkage).toBe(true);
    expect(update.recruitmentId).toBe(14);
    expect(update.recruitmentEventId).toBe(20);

    const { service: lifecycle, mocks } = loadLifecycleWithMocks();
    const out = await lifecycle.createManualRecruitmentUpdate({
      recruitmentId: 14,
      eventType: "admit_card",
      title: "Admit Card out"
    });
    const reviewInput = mocks.review.saveReviewItem.mock.calls[0][0];
    expect(reviewInput.recruitmentEventId).toBe(20);
    expect(reviewInput.processorOutput.draftId).toBe(out.draft.id);
    expect(reviewInput.reviewItem.recruitmentId).toBe(14);
  });

  test("5. Manual Publish finalize moves linked Review Queue items to Published", async () => {
    jest.resetModules();
    const publishedDraft = {
      id: 40,
      status: "published",
      recruitment_id: 14,
      recruitment_event_id: 20,
      published_slug: "ssc-test-recruitment-2026",
      published_page_id: 7,
      published_at: "2026-09-30T10:00:00.000Z"
    };
    const markReviewItemsPublishedForDraft = jest.fn(async () => ({ matched: 1, updated: [{ id: 90 }] }));
    jest.doMock("../server/services/generatorDraft.service", () => ({
      getDraftById: jest.fn(async () => ({ ...UPDATE_DRAFT_ROW })),
      markDraftPublished: jest.fn(async () => publishedDraft)
    }));
    jest.doMock("../server/services/recruitmentReview.service", () => ({
      markReviewItemsPublishedForDraft
    }));
    jest.doMock("../server/services/recruitmentPageLink.service", () => ({ linkPage: jest.fn(async () => ({})) }));
    jest.doMock("../server/services/recruitmentEvent.service", () => ({
      getRecruitmentEvent: jest.fn(async () => ({ id: 20, status: "active", event_type: "admit_card" })),
      updateRecruitmentEvent: jest.fn(async () => ({}))
    }));
    jest.doMock("../server/repositories/recruitment.repository", () => ({
      patchRecruitment: jest.fn(async () => ({})),
      getRecruitmentById: jest.fn(async () => ({ id: 14 }))
    }));
    const { finalizeLifecyclePublish } = require("../server/lib/recruitment/lifecycleAtomicPublish");
    const result = await finalizeLifecyclePublish({
      savedPageId: 7,
      publishedSlug: "ssc-test-recruitment-2026",
      generatorDraftId: 40,
      recruitmentId: 14,
      recruitmentEventId: 20,
      eventType: "admit_card"
    });
    expect(markReviewItemsPublishedForDraft).toHaveBeenCalledWith(40, {
      publishedSlug: "ssc-test-recruitment-2026",
      publishedPageId: 7,
      publishedAt: "2026-09-30T10:00:00.000Z"
    });
    expect(result.review).toEqual({ skipped: false, matched: 1, updatedIds: [90] });

    resetMocks();
    const reviewRepo = {
      tableExists: jest.fn(async () => true),
      findByDraftId: jest.fn(async () => [
        { id: 90, status: "approved" },
        { id: 91, status: "published" }
      ]),
      markPublished: jest.fn(async (id) => ({ id, status: "published" }))
    };
    jest.doMock("../server/repositories/recruitmentReview.repository", () => reviewRepo);
    const reviewService = require("../server/services/recruitmentReview.service");
    const synced = await reviewService.markReviewItemsPublishedForDraft(40, { publishedPageId: 7 });
    expect(synced.matched).toBe(2);
    expect(reviewRepo.markPublished).toHaveBeenCalledTimes(1);
    expect(reviewRepo.markPublished).toHaveBeenCalledWith(90, { publishedPageId: 7, draftId: 40 });
  });

  test("6. Already-published draft cannot be saved, re-published or re-approved (409)", async () => {
    const { service } = loadDraftServiceWithMocks({
      existing: { ...UPDATE_DRAFT_ROW, status: "published" }
    });
    await expect(
      service.saveDraft({ id: 40, payload: { title: "Admit Card out", data: "edited after publish body" } })
    ).rejects.toMatchObject({ statusCode: 409, code: "draft_already_published" });

    const controller = read("server/controllers/admin/generator.controller.js");
    expect(controller).toMatch(/409[\s\S]{0,400}draft_already_published/);

    resetMocks();
    jest.doMock("../server/repositories/recruitmentReview.repository", () => ({
      tableExists: jest.fn(async () => true),
      findById: jest.fn(async () => ({
        id: 90,
        status: "resolved",
        processor_output: { draftId: 40 }
      })),
      updateDecision: jest.fn()
    }));
    jest.doMock("../server/services/generatorDraft.service", () => ({
      getDraftById: jest.fn(async () => ({ id: 40, status: "published" }))
    }));
    const reviewService = require("../server/services/recruitmentReview.service");
    await expect(reviewService.updateReviewDecision(90, { decision: "approve" })).rejects.toMatchObject({
      statusCode: 409,
      code: "review_already_published"
    });
  });

  test("7. Published Review Queue item exposes no publish action, only history actions", () => {
    const js = read("public/assets/js/admin-recruitment-review-queue.js");
    const html = read("private/admin-recruitment-review-queue.html");
    expect(js).toContain("function isItemPublished");
    expect(js).toContain("function renderPublishedActions");
    expect(js).toContain("Published — work complete");
    expect(js).toContain("New Manual Update");
    expect(js).not.toContain("/generator?slug=");
    expect(html).toContain('id="rrqPublishedActions"');
    expect(html).toContain('<option value="published">Published</option>');

    const guidance = read("server/controllers/admin/recruitmentReviewQueue.controller.js");
    expect(guidance).toContain("withEffectivePublishedStatus");
    expect(guidance).toMatch(/publishAllowed\s*=\s*false/);

    const generator = read("public/assets/js/generator.js");
    expect(generator).toContain("PUBLISHED / HISTORICAL DRAFT");
    expect(generator).toMatch(/async function generatePage\(\)\{[\s\S]{0,120}if \(historicalDraftView\)/);
    expect(generator).toMatch(/async function saveGeneratorDraftToServer\(\) \{\s*if \(historicalDraftView\)/);
    expect(generator).toContain("UPDATE EXISTING RECRUITMENT");
    expect(generator).toContain("CREATE NEW RECRUITMENT");
  });

  test("8. Combined Preview text equals the content Manual Publish writes", () => {
    const {
      resolveCombinedPreviewText
    } = require("../server/lib/recruitment/preparationPipeline/updateMergeContext");
    const { resolveCombinedPublishContent } = require("../server/lib/recruitment/combinedPublishContent");
    const updateText = UPDATE_DRAFT_ROW.payload.data;
    const preview = resolveCombinedPreviewText(EXISTING_PAGE, updateText, { mergeAlreadyApplied: false });
    const publish = resolveCombinedPublishContent({
      text: updateText,
      fields: {},
      draftRow: { ...UPDATE_DRAFT_ROW },
      oldSlug: "ssc-test-recruitment-2026",
      recruitmentId: 14,
      resolution: { status: "unique", page: { id: 7, slug: "ssc-test-recruitment-2026" } },
      existingPage: { id: 7, slug: "ssc-test-recruitment-2026", raw_text: EXISTING_PAGE }
    });
    expect(publish.applied).toBe(true);
    expect(publish.text).toBe(preview);
    expect(preview).not.toMatch(/Admit Card Details/);
    expect(preview).toMatch(/Admit Card out/);

    // Preview and publish merge with the same event type: the draft's bound event.
    const draftService = read("server/services/generatorDraft.service.js");
    expect(draftService).toMatch(/resolveCombinedPreviewText\([^)]*eventType: boundEventType/);
    expect(read("server/controllers/admin/generator.controller.js")).toMatch(/eventType: publishEventType,\s*resolution: publishCanonicalResolution/);
  });

  test("9. Combined publish keeps the canonical page (same id/slug, existing sections intact)", () => {
    const { resolveCombinedPublishContent } = require("../server/lib/recruitment/combinedPublishContent");
    const base = {
      text: UPDATE_DRAFT_ROW.payload.data,
      fields: {},
      draftRow: { ...UPDATE_DRAFT_ROW },
      oldSlug: "ssc-test-recruitment-2026",
      recruitmentId: 14,
      resolution: { status: "unique", page: { id: 7, slug: "ssc-test-recruitment-2026" } },
      existingPage: { id: 7, slug: "ssc-test-recruitment-2026", raw_text: EXISTING_PAGE }
    };
    const out = resolveCombinedPublishContent(base);
    expect(out.canonicalPageId).toBe(7);
    expect(out.canonicalSlug).toBe("ssc-test-recruitment-2026");
    expect(out.text).toMatch(/SSC Test Recruitment 2026 notification for 500 posts/);
    expect(out.text).toMatch(/Apply Start : 01\/09\/2026/);
    expect(out.text).toMatch(/General : 100\/-/);

    const reused = resolveCombinedPublishContent({
      ...base,
      draftRow: { ...UPDATE_DRAFT_ROW, status: "published" }
    });
    expect(reused.applied).toBe(false);
    expect(reused.reason).toBe("draft_not_open");
  });

  test("11. Published filter uses the effective published state (own marker OR linked draft published)", async () => {
    resetMocks();
    const richColumns = [
      "id", "update_id", "recruitment_id", "recruitment_event_id", "review_status", "confidence_level",
      "payload_json", "created_at", "updated_at", "event_type", "match_result_json", "confidence",
      "source_url", "title", "raw_notice_json", "normalized_notice_json", "processor_output_json",
      "decision", "notes"
    ].map((columnName) => ({ columnName }));
    const query = jest.fn(async (sql) => {
      if (/information_schema\.columns/.test(sql)) return [richColumns];
      if (/information_schema\.tables/.test(sql)) return [[{ ok: 1 }]];
      if (/COUNT\(\*\)/.test(sql)) return [[{ total: 0 }]];
      return [[]];
    });
    jest.doMock("../server/config/db", () => ({ query }));
    const repo = require("../server/repositories/recruitmentReview.repository");
    const whereOf = async (opts) => {
      query.mockClear();
      await repo.list(opts);
      return query.mock.calls.find(([sql]) => /COUNT\(\*\)/.test(sql));
    };

    const [publishedSql, publishedParams] = await whereOf({ status: "published", recruitment_id: 14 });
    expect(publishedSql).toMatch(/'\$\.logical_status'\)\), ''\) = 'published' OR EXISTS \(SELECT 1 FROM generator_drafts gd WHERE gd\.status = 'published'/);
    expect(publishedSql).toMatch(/processor_output_json, '\$\.draftId'/);
    expect(publishedSql).not.toMatch(/review_status = \?/);
    expect(publishedParams).toEqual([14]);

    const [pendingSql, pendingParams] = await whereOf({ status: "pending" });
    expect(pendingSql).toMatch(/review_status = \? AND NOT \(/);
    expect(pendingSql).toMatch(/EXISTS \(SELECT 1 FROM generator_drafts/);
    expect(pendingParams).toEqual(["pending"]);

    const [allSql] = await whereOf({});
    expect(allSql).not.toMatch(/generator_drafts/);

    jest.dontMock("../server/config/db");
  });

  test("10. A second Manual Update after publish creates a NEW draft + review item", async () => {
    const { service, mocks } = loadLifecycleWithMocks({
      reviewRows: [
        {
          id: 90,
          event_type: "admit_card",
          created_at: new Date().toISOString(),
          processor_output: {
            origin: "manual",
            draftId: 40,
            clientRequestId: "mu_first",
            manualTitle: "Admit Card out"
          }
        }
      ],
      draftsById: { 40: { ...UPDATE_DRAFT_ROW, status: "published" } }
    });
    const out = await service.createManualRecruitmentUpdate({
      recruitmentId: 14,
      eventType: "admit_card",
      title: "Admit Card out",
      clientRequestId: "mu_second"
    });
    expect(out.duplicate).toBe(false);
    expect(mocks.workspace.startStageUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.review.saveReviewItem).toHaveBeenCalledTimes(1);
    expect(out.draft.id).not.toBe(40);
  });
});
