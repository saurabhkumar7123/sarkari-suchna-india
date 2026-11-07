"use strict";

/**
 * Conversion-failure policy for the automatic update → draft → review path.
 *
 * Approved contract:
 *  - A failed or partial conversion keeps the update visible to a human. Failure details live only
 *    in reviewer-only metadata (draft `conversionReview`, review `processor_output`), never in public
 *    draft fields (title, body, Short Information, description).
 *  - When no draft can be saved, one needs_matching review item records why (draftMissing).
 *  - Retries for the same update reuse that one review item; a retry that saves a draft links it to
 *    the existing item and clears the stale missing-draft/failure state.
 *  - Nothing is ever published or marked verified.
 *
 * productionRuntime and recruitmentReview.service run for real; only storage (in-memory review
 * repository, mocked draft service) and external collaborators are mocked. No database, Redis,
 * network or AI is used.
 */

jest.mock("axios");

const PDF_URL = "https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/Notice_Test.pdf";
const TITLE = "SSC Test Examination 2026 Notice";
const EXTRACTED_TEXT = [
  "Staff Selection Commission",
  "SSC Test Examination 2026",
  "Online applications are invited from 01.12.2026 to 31.12.2026.",
  "Application fee: Rs 100. Women, SC, ST and ESM candidates are exempted.",
  "Age limit: 18 to 27 years as on 01.01.2027.",
  "Total vacancies: 1200. Educational qualification: Bachelor's degree."
].join("\n");
const VERIFIED_DRAFT = `[Section: Short Information]
Staff Selection Commission has published the SSC Test Examination 2026 notification.
[Section: Important Dates]
Application Start : 01.12.2026
Last Date : 31.12.2026
[Section: Application Fee]
General / OBC / EWS : Rs 100
SC / ST / ESM / Women : Exempted
[Section: Age Limit]
Minimum Age : 18 Years
Maximum Age : 27 Years
[Section: Vacancy Details]
Total : 1200
[Section: Eligibility]
Bachelor's degree from a recognised university.
[Section: Important Links]
Notification PDF=${PDF_URL}
`;

const FLAG_KEYS = [
  "RECRUITMENT_PIPELINE_ENABLED",
  "AUTO_DRAFT_ENABLED",
  "AUTO_PUBLISH_ENABLED",
  "TELEGRAM_DELIVERY_ENABLED",
  "LIVE_CRAWLER_ENABLED",
  "NOTIFICATION_GATEWAY_ENABLED",
  "PRODUCTION_MONITORING_ENABLED",
  "SCHEDULER_ACTIVATION_ENABLED",
  "WORKER_ACTIVATION_ENABLED",
  "CRON_ACTIVATION_ENABLED"
];

/** Draft fields that can reach a public page. Internal diagnostics must never appear in them. */
const PUBLIC_DRAFT_FIELDS = ["title", "data", "content", "text", "description", "metaDescription", "shortInfo", "shortInformation", "slug", "pageUrl"];
const INTERNAL_DIAGNOSTIC = /automatic conversion|conversion failed|no draft was created|draft_error|draft store unavailable|extract_failed|before publishing/i;

function armDraftFlags() {
  for (const key of FLAG_KEYS) delete process.env[key];
  process.env.RECRUITMENT_PIPELINE_ENABLED = "true";
  process.env.AUTO_DRAFT_ENABLED = "true";
  process.env.PRODUCTION_MONITORING_ENABLED = "true";
  process.env.AUTO_PUBLISH_ENABLED = "false";
  process.env.TELEGRAM_DELIVERY_ENABLED = "false";
  process.env.NOTIFICATION_GATEWAY_ENABLED = "false";
}

/** Records any call on any property; used to prove nothing publishes. */
function recordingModule(calls, name) {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "__esModule") return false;
        if (typeof prop === "symbol" || prop === "then") return undefined;
        return (...args) => {
          calls.push(`${name}.${String(prop)}`);
          return Promise.resolve(null);
        };
      }
    }
  );
}

const clone = (value) => (value == null ? null : JSON.parse(JSON.stringify(value)));

/** In-memory stand-in for recruitmentReview.repository with the logical (mapRow) row shape. */
function memoryReviewRepository(rows, control = {}) {
  let nextId = 1;
  const find = (id) => rows.find((r) => r.id === Number(id));
  return {
    tableExists: jest.fn(async () => true),
    create: jest.fn(async (row) => {
      const status = row.status || "pending";
      const record = {
        id: nextId++,
        update_id: row.update_id ?? null,
        recruitment_id: row.recruitment_id ?? null,
        event_type: row.event_type,
        title: row.title,
        status,
        decision: row.decision || "none",
        notes: row.notes ?? null,
        processor_output: clone(row.processor_output),
        payload: { ...clone(row.payload || {}), processor_output: clone(row.processor_output), logical_status: status }
      };
      rows.push(record);
      return clone(record);
    }),
    findById: jest.fn(async (id) => clone(find(id))),
    findByIdForUpdate: jest.fn(async (_conn, id) => clone(find(id))),
    findByUpdateId: jest.fn(async (updateId) => {
      if (control.findByUpdateIdThrows) throw new Error("update lookup unavailable");
      return clone([...rows].reverse().find((r) => Number(r.update_id) === Number(updateId)));
    }),
    list: jest.fn(async (opts = {}) => ({
      data: rows
        .filter((r) => !opts.status || r.status === opts.status)
        .filter((r) => opts.update_id == null || Number(r.update_id) === Number(opts.update_id))
        .map(clone)
    })),
    findByDraftId: jest.fn(async (draftId) => rows.filter((r) => Number(r.processor_output && r.processor_output.draftId) === Number(draftId)).map(clone)),
    updateProcessorOutput: jest.fn(async (id, processorOutput, opts = {}) => {
      const record = find(id);
      if (!record) return null;
      record.processor_output = clone(processorOutput);
      record.payload = { ...record.payload, processor_output: clone(processorOutput) };
      if (opts.lifecycle !== undefined) record.payload.lifecycle = clone(opts.lifecycle);
      if (opts.status !== undefined) {
        record.status = opts.status;
        record.payload.logical_status = opts.status;
      }
      return clone(record);
    })
  };
}

const DOCUMENT_IDENTITY = { organization: "SSC", examName: "SSC Test Examination", cycleYear: 2026 };

function fakeAnalysis({ missingRequired = [], identity = DOCUMENT_IDENTITY } = {}) {
  return {
    versions: { pipeline: "test" },
    documentHash: null,
    sourcePdfUrl: PDF_URL,
    extraction: { reliable: true },
    classification: { documentType: "NEW_RECRUITMENT", eventType: "notification", confidence: "high" },
    identity: {},
    identityConflicts: [],
    matching: { matchLevel: "NO_MATCH" },
    matchEvaluation: { matchLevel: "NO_MATCH", candidates: [], selectedRecruitmentId: null, identity },
    documentEvidence: {},
    persistence: { decision: "UNBOUND", reason: "no_candidate" },
    facts: { source: "deterministic", verified: {}, unverified: [], conflicts: [], requiredGroups: [], missingRequired },
    validation: { status: "WARNING", problems: [], warnings: [], humanReviewRequired: true, autoPublishAllowed: false },
    ai: {},
    prepass: {},
    draft: { text: VERIFIED_DRAFT, sectionCount: 7, renderedFrom: "verified_deterministic_facts" },
    diff: null
  };
}

const USABLE = {
  draftSource: "deterministic_verified_fallback",
  usable: true,
  text: VERIFIED_DRAFT,
  reasons: ["structured_ai_unavailable", "deterministic_fallback_used"]
};
const SPARSE = {
  draftSource: "sparse_seed",
  usable: false,
  text: null,
  reasons: ["structured_ai_unavailable", "insufficient_verified_facts", "review_required"]
};

/**
 * @param {object} o
 * @param {"ok"|"fail"} [o.download]
 * @param {object|null} [o.decision] decideAutomationDraft() result; null = real module
 * @param {object} [o.analysis]
 * @param {boolean} [o.saveDraftThrows]
 * @param {boolean} [o.findByUpdateIdThrows] forces the list-based fallback review lookup
 */
function setup({ download = "ok", decision = null, analysis = fakeAnalysis(), saveDraftThrows = false, findByUpdateIdThrows = false } = {}) {
  jest.resetModules();
  armDraftFlags();

  const control = { download, decision, saveDraftThrows, findByUpdateIdThrows };
  const drafts = [];
  const reviews = [];
  const publishCalls = [];
  let nextDraftId = 1;

  const saveDraft = jest.fn(async ({ id, payload, recruitmentId }) => {
    if (control.saveDraftThrows) throw new Error("draft store unavailable");
    if (id) {
      const existing = drafts.find((d) => Number(d.id) === Number(id));
      existing.payload = payload;
      existing.title = payload.title;
      return existing;
    }
    const row = { id: nextDraftId++, title: payload.title, payload, status: "draft", recruitment_id: recruitmentId ?? null };
    drafts.push(row);
    return row;
  });
  const findUnpublishedDraftByUpdateId = jest.fn(
    async (updateId) => drafts.find((d) => d.status === "draft" && Number(d.payload.updateId) === Number(updateId)) || null
  );
  const getDraftById = jest.fn(async (id) => {
    const row = drafts.find((d) => d.id === Number(id));
    if (!row) throw Object.assign(new Error("Draft not found"), { statusCode: 404 });
    return row;
  });
  const lockDraftForUpdate = jest.fn(async (_conn, id) => drafts.find((d) => d.id === Number(id)) || null);
  const reviewRepo = memoryReviewRepository(reviews, control);
  const reviewQueueUpsert = jest.fn().mockResolvedValue({ ok: true });
  const draftUpsert = jest.fn().mockResolvedValue({ ok: true });
  const sendNotification = jest.fn();

  jest.doMock("../server/services/generatorDraft.service", () => ({ saveDraft, findUnpublishedDraftByUpdateId, getDraftById, lockDraftForUpdate }));
  jest.doMock("../server/repositories/generatorDraft.repository", () => ({ updateDraftLinkage: jest.fn().mockResolvedValue(true) }));
  // Association audit rows (review → draft link on retry) go to the in-memory audit table.
  jest.doMock("../server/config/db", () => require("./helpers/associationAuditDbFake").db);
  jest.doMock("../server/lib/enterprise/base/schemaGuard", () => require("./helpers/associationAuditDbFake").schemaGuard);
  jest.doMock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => ({})) }));
  require("./helpers/associationAuditDbFake").reset();
  jest.dontMock("../server/services/recruitmentReview.service");
  jest.doMock("../server/repositories/recruitmentReview.repository", () => reviewRepo);
  jest.doMock("../server/services/recruitment.service", () => ({ createRecruitment: jest.fn() }));
  jest.doMock("../server/services/recruitmentLifecycle.service", () => ({
    createAnnouncementRecruitment: jest.fn(async () => ({ created: false, recruitment: null })),
    persistStrongMatchLinkage: jest.fn(async () => ({}))
  }));
  jest.doMock("../server/services/pageCandidateLookup.service", () => ({
    lookupPageCandidatesForRuntime: jest.fn(async () => ({ candidates: [] }))
  }));
  jest.doMock("../server/services/updates/updates.repository", () => ({
    storeDocumentHash: jest.fn().mockResolvedValue(true),
    findUpdatesByDocumentHash: jest.fn().mockResolvedValue([]),
    insertDetectedUpdate: jest.fn()
  }));
  jest.doMock("../server/repositories/page.repository", () => recordingModule(publishCalls, "page.repository"));
  jest.doMock("../server/services/page.service", () => recordingModule(publishCalls, "page.service"));
  jest.doMock("../server/lib/recruitment/runRecruitmentPipeline", () => ({
    runRecruitmentPipeline: jest.fn(() => ({ skipped: false, failed: false, result: { eventType: "notification" } }))
  }));
  jest.doMock("../server/lib/recruitment/automationWorkflow", () => ({
    runProductionAutomationWorkflow: jest.fn(async () => ({
      recruitmentObject: {},
      intelligenceResult: {},
      validation: {},
      workflowState: "detected",
      generatorPayload: { title: TITLE, pageUrl: PDF_URL }
    }))
  }));
  jest.doMock("../server/lib/enterprise/notificationGateway", () => ({ sendNotification, CHANNELS: { TELEGRAM: "telegram" } }));
  jest.doMock("../server/services/enterprise/enterprisePersistence.service", () => ({
    defaultService: {
      recruitment: { upsertExtended: jest.fn().mockResolvedValue({ ok: true }) },
      draft: { upsertExtended: draftUpsert },
      workflow: {
        getByKey: jest.fn().mockResolvedValue(null),
        createWorkflow: jest.fn().mockResolvedValue({ workflow_key: "wk" }),
        updateWorkflow: jest.fn()
      },
      reviewQueue: { upsertExtended: reviewQueueUpsert },
      audit: { recordEvent: jest.fn().mockResolvedValue({ ok: true }) },
      metrics: { upsertMetric: jest.fn().mockResolvedValue({ ok: true }) }
    }
  }));
  jest.doMock("../server/lib/recruitment/productionRuntime/downloadOfficialPdfForGeneratorExtraction", () => ({
    downloadOfficialPdfForGeneratorExtraction: jest.fn(async () => {
      if (control.download === "fail") {
        const err = new Error("PDF could not be read");
        err.code = "EXTRACT_FAILED";
        throw err;
      }
      if (control.download === "scanned") {
        const err = new Error("PDF ka text properly read nahi ho paya");
        err.code = "TEXT_TOO_SHORT";
        throw err;
      }
      return { text: EXTRACTED_TEXT, sourceUrl: PDF_URL, pageCount: 1 };
    })
  }));
  jest.doMock("../server/lib/recruitment/documentIntelligence/documentPipeline", () => {
    const actual = jest.requireActual("../server/lib/recruitment/documentIntelligence/documentPipeline");
    return {
      ...actual,
      analyzeOfficialDocument: jest.fn(async () => analysis),
      summarizeAnalysis: jest.fn(() => ({ reviewEvidence: null }))
    };
  });
  // The decision can change between runs (retry tests), so the mock reads `control` at call time.
  const actualDecision = jest.requireActual("../server/lib/recruitment/documentIntelligence/automationDraftDecision");
  jest.doMock("../server/lib/recruitment/documentIntelligence/automationDraftDecision", () => ({
    ...actualDecision,
    decideAutomationDraft: jest.fn((...args) =>
      control.decision
        ? { humanReviewRequired: true, autoPublishAllowed: false, ...control.decision }
        : actualDecision.decideAutomationDraft(...args)
    )
  }));

  const runtime = require("../server/lib/recruitment/productionRuntime");
  const flags = require("../server/config/automationFlags");
  const run = (updateId = 501) =>
    runtime.runProductionDetectionPipeline({
      notice: { title: TITLE, url: PDF_URL, pdfUrl: PDF_URL },
      updateId,
      candidateRecruitments: [],
      monitoredSite: { id: 1, name: "SSC", url: "https://ssc.gov.in/" }
    });
  return { runtime, flags, run, control, drafts, reviews, publishCalls, saveDraft, reviewRepo, reviewQueueUpsert, draftUpsert, sendNotification };
}

function expectPublicFieldsClean(payload) {
  for (const field of PUBLIC_DRAFT_FIELDS) {
    if (payload[field] == null) continue;
    expect(String(payload[field])).not.toMatch(INTERNAL_DIAGNOSTIC);
    if (payload.conversionReview && payload.conversionReview.message) {
      expect(String(payload[field])).not.toContain(payload.conversionReview.message);
    }
  }
}

function expectNeverPublished(ctx, outcome) {
  expect(ctx.publishCalls).toEqual([]);
  expect(outcome.publishingBlocked).toBe(true);
  expect(ctx.flags.getAutomationFlags().AUTO_PUBLISH_ENABLED).toBe(false);
  expect(ctx.flags.isAutoPublishBlocked()).toBe(true);
  for (const d of ctx.drafts) {
    expect(d.status).toBe("draft");
    expect(d.payload.conversionReview.autoPublishAllowed).toBe(false);
    expect(d.payload.conversionReview.verified).toBe(false);
    expectPublicFieldsClean(d.payload);
  }
  for (const r of ctx.reviews) {
    expect(["pending", "needs_matching"]).toContain(r.status);
    expect(r.decision).toBe("none");
  }
  expect(ctx.sendNotification).not.toHaveBeenCalled();
  expect(outcome.telegram && outcome.telegram.delivered).not.toBe(true);
}

afterEach(() => {
  for (const key of FLAG_KEYS) delete process.env[key];
  jest.resetModules();
});

describe("conversion-failure policy — initial run", () => {
  test("successful conversion: draft and review are created and linked, still human-review-only", async () => {
    const ctx = setup({ decision: USABLE });
    const outcome = await ctx.run();

    expect(outcome.success).toBe(true);
    expect(ctx.drafts).toHaveLength(1);
    const payload = ctx.drafts[0].payload;
    expect(payload.draftSource).toBe("deterministic_verified_fallback");
    expect(payload.data).toMatch(/Last Date : 31\.12\.2026/);
    expect(payload.conversionRequired).toBe(false);
    expect(payload.conversionReview).toMatchObject({
      status: "CONVERTED",
      requiredFieldsExtracted: true,
      missingFields: [],
      humanReviewRequired: true,
      verified: false
    });
    expect(ctx.draftUpsert.mock.calls[0][1].warnings.filter((w) => /^CONVERSION_|^DRAFT_MISSING$/.test(w.code))).toEqual([]);

    expect(ctx.reviews).toHaveLength(1);
    const review = ctx.reviews[0];
    expect(review.update_id).toBe(501);
    expect(review.processor_output.draftId).toBe(1);
    expect(review.processor_output.draftMissing).toBe(false);
    expect(review.processor_output.draftFailure).toBeNull();
    expect(outcome.review.id).toBe(review.id);
    expectNeverPublished(ctx, outcome);
  });

  test("total conversion failure with a sparse draft: failure lives in metadata, body stays clean", async () => {
    const ctx = setup({ download: "fail" });
    const outcome = await ctx.run();

    expect(outcome.draft.skipped).toBe(false);
    expect(outcome.draft.conversionRequired).toBe(true);
    const payload = ctx.drafts[0].payload;
    expect(payload.draftSource).toBe("sparse_seed");
    expect(payload.conversionRequired).toBe(true);
    expect(payload.conversionReview).toMatchObject({
      status: "FAILED",
      requiredFieldsExtracted: false,
      verified: false,
      humanReviewRequired: true,
      autoPublishAllowed: false
    });
    expect(payload.conversionReview.reasons).toContain("extraction_failed:extract_failed");
    expect(payload.conversionReview.message).toMatch(/^Automatic conversion failed\./);
    expect(payload.conversionError.pdfExtraction.ok).toBe(false);
    // Public body: only the neutral seed (title + official URL), no diagnostics, no invented facts.
    expect(payload.data).toContain(TITLE);
    expect(payload.data).not.toMatch(/\d{2}\.\d{2}\.\d{4}|Rs\s*\d|Total\s*:/);
    expectPublicFieldsClean(payload);

    expect(ctx.reviews).toHaveLength(1);
    const review = ctx.reviews[0];
    expect(review.status).toBe("needs_matching");
    expect(review.processor_output.draftId).toBe(1);
    expect(review.processor_output.conversionRequired).toBe(true);
    expect(review.processor_output.conversionReview.status).toBe("FAILED");
    expect(review.processor_output.conversionError.pdf.ok).toBe(false);
    expectNeverPublished(ctx, outcome);
  });

  test("conversion failure with no draft saved: one needs_matching review records the missing draft", async () => {
    const ctx = setup({ download: "fail", saveDraftThrows: true });
    const outcome = await ctx.run();

    expect(outcome.draft).toMatchObject({ skipped: true, reason: "draft_error", error: "draft store unavailable" });
    expect(ctx.drafts).toHaveLength(0);
    expect(ctx.reviews).toHaveLength(1);
    const review = ctx.reviews[0];
    expect(review.status).toBe("needs_matching");
    expect(review.update_id).toBe(501);
    const po = review.processor_output;
    expect(po.draftId).toBeUndefined();
    expect(po.draftMissing).toBe(true);
    expect(po.draftFailure).toEqual({ reason: "draft_error", error: "draft store unavailable" });
    expect(po.documentUnavailable).toEqual({ reason: "extract_failed" });
    // Reviewer UI: the needs_matching summary shows "Conversion failed/weak" when conversionRequired
    // or conversionError is set; the detail panel prints processor_output (incl. conversionReview).
    expect(po.conversionRequired).toBe(true);
    expect(po.conversionError.draft).toEqual({ reason: "draft_error", error: "draft store unavailable" });
    expect(po.conversionReview).toMatchObject({
      status: "FAILED",
      draftMissing: true,
      verified: false,
      humanReviewRequired: true,
      autoPublishAllowed: false
    });
    expect(po.conversionReview.message).toMatch(/No draft was created automatically: draft_error \(draft store unavailable\)/);
    const warnings = ctx.reviewQueueUpsert.mock.calls[0][1].warnings;
    expect(warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "DRAFT_MISSING", reason: "draft_error" })]));
    expectNeverPublished(ctx, outcome);
  });

  test("scanned PDF without OCR text: only the neutral seed, FAILED, unverified, held for matching", async () => {
    const ctx = setup({ download: "scanned" });
    const outcome = await ctx.run();

    expect(ctx.drafts).toHaveLength(1);
    const payload = ctx.drafts[0].payload;
    expect(payload.draftSource).toBe("sparse_seed");
    expect(payload.conversionRequired).toBe(true);
    expect(payload.conversionReview).toMatchObject({ status: "FAILED", verified: false, humanReviewRequired: true, autoPublishAllowed: false });
    expect(payload.conversionReview.reasons).toContain("extraction_failed:text_too_short");
    expect(payload.data).toContain(TITLE);
    expect(payload.data).not.toMatch(/\d{2}\.\d{2}\.\d{4}|Rs\s*\d|Total\s*:|read nahi ho paya|TEXT_TOO_SHORT/i);
    expectPublicFieldsClean(payload);

    expect(ctx.reviews).toHaveLength(1);
    expect(ctx.reviews[0].status).toBe("needs_matching");
    expect(ctx.reviews[0].processor_output.conversionRequired).toBe(true);
    expect(ctx.reviews[0].processor_output.documentUnavailable).toEqual({ reason: "text_too_short" });
    expectNeverPublished(ctx, outcome);
  });

  test("partial extraction: verified draft with missing required groups is PARTIAL, not complete", async () => {
    const missing = [["application_fee"], ["eligibility_text"]];
    const ctx = setup({ decision: USABLE, analysis: fakeAnalysis({ missingRequired: missing }) });
    const outcome = await ctx.run();

    const payload = ctx.drafts[0].payload;
    expect(payload.conversionReview.status).toBe("PARTIAL");
    expect(payload.conversionReview.requiredFieldsExtracted).toBe(false);
    expect(payload.conversionReview.missingFields).toEqual(["application_fee", "eligibility_text"]);
    expect(payload.conversionReview.message).toMatch(/incomplete\. Not extracted: application_fee; eligibility_text\./);

    const warnings = ctx.reviewQueueUpsert.mock.calls[0][1].warnings;
    expect(warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "CONVERSION_PARTIAL", missingFields: ["application_fee", "eligibility_text"] })])
    );
    expect(ctx.reviews[0].processor_output.conversionReview.status).toBe("PARTIAL");
    expectNeverPublished(ctx, outcome);
  });

  test("missing critical identity: verified draft is held back as PARTIAL with the validation reason", async () => {
    const ctx = setup({ decision: USABLE, analysis: fakeAnalysis({ identity: {} }) });
    const outcome = await ctx.run();

    const payload = ctx.drafts[0].payload;
    expect(payload.conversionRequired).toBe(true);
    expect(payload.validation.status).toBe("BLOCKED");
    expect(payload.conversionReview.status).toBe("PARTIAL");
    expect(payload.conversionReview.reasons).toContain("content_validation:missing_critical_identity");
    expect(ctx.reviews[0].processor_output.conversionReview.status).toBe("PARTIAL");
    expectNeverPublished(ctx, outcome);
  });

  test("insufficient facts: FAILED sparse draft names the missing groups in metadata only", async () => {
    const missing = [["application_start", "application_last_date"], ["vacancy_total"]];
    const ctx = setup({ decision: SPARSE, analysis: fakeAnalysis({ missingRequired: missing }) });
    const outcome = await ctx.run();

    const payload = ctx.drafts[0].payload;
    expect(payload.draftSource).toBe("sparse_seed");
    expect(payload.conversionReview.status).toBe("FAILED");
    expect(payload.conversionReview.missingFields).toEqual(["application_start / application_last_date", "vacancy_total"]);
    expect(payload.conversionReview.message).toMatch(/Not extracted: application_start \/ application_last_date; vacancy_total\./);
    expect(payload.data).not.toContain(VERIFIED_DRAFT.split("\n")[1]);
    expect(payload.data).not.toMatch(/application_start|vacancy_total/);
    const draftWarnings = ctx.draftUpsert.mock.calls[0][1].warnings;
    expect(draftWarnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CONVERSION_FAILED" })]));
    expectNeverPublished(ctx, outcome);
  });
});

describe("conversion-failure policy — retries", () => {
  test("repeated failures without a draft reuse one review item", async () => {
    const ctx = setup({ download: "fail", saveDraftThrows: true });
    const outcomes = [await ctx.run(700), await ctx.run(700), await ctx.run(700)];

    expect(ctx.reviews).toHaveLength(1);
    expect(ctx.reviewRepo.create).toHaveBeenCalledTimes(1);
    // Each later failure is recorded on the same item (reviewer-only metadata); status is unchanged.
    expect(ctx.reviewRepo.updateProcessorOutput).toHaveBeenCalledTimes(2);
    for (const call of ctx.reviewRepo.updateProcessorOutput.mock.calls) expect(call[2].status).toBeUndefined();
    expect(ctx.reviews[0].status).toBe("needs_matching");
    expect(ctx.reviews[0].decision).toBe("none");
    expect(ctx.reviews[0].processor_output.draftMissing).toBe(true);
    expect(ctx.reviews[0].processor_output.draftId).toBeUndefined();
    expect(ctx.reviews[0].processor_output.draftHistory).toEqual([
      expect.objectContaining({ event: "draft_retry_failed", draftFailure: { reason: "draft_error", error: "draft store unavailable" } }),
      expect.objectContaining({ event: "draft_retry_failed", draftFailure: { reason: "draft_error", error: "draft store unavailable" } })
    ]);
    expect(ctx.reviewQueueUpsert.mock.calls.slice(1).map((c) => c[1].history_entry.event)).toEqual(["draft_retry_failed", "draft_retry_failed"]);
    expect(outcomes[1].review).toMatchObject({ reused: true, failureRecorded: true });
    expect(outcomes[1].review.reused).toBe(true);
    expect(outcomes[2].telegram).toMatchObject({ delivered: false, status: "skipped_duplicate" });
    for (const outcome of outcomes) expectNeverPublished(ctx, outcome);
  });

  test("repeated sparse-draft failures reuse one draft and one review; body never gains a note", async () => {
    const ctx = setup({ download: "fail" });
    const first = await ctx.run(777);
    const bodyAfterFirst = ctx.drafts[0].payload.data;
    const second = await ctx.run(777);
    const third = await ctx.run(777);

    expect(ctx.drafts).toHaveLength(1);
    expect(ctx.saveDraft.mock.calls[1][0].id).toBe(1);
    expect(ctx.saveDraft.mock.calls[2][0].id).toBe(1);
    expect(second.draft.reused).toBe(true);
    expect(ctx.reviews).toHaveLength(1);
    expect(third.review.reused).toBe(true);
    expect(ctx.drafts[0].payload.data).toBe(bodyAfterFirst);
    expect(ctx.reviews[0].processor_output.draftId).toBe(1);
    for (const outcome of [first, second, third]) expectNeverPublished(ctx, outcome);
  });

  test("successful retry after a no-draft failure links the draft to the same review and clears stale state", async () => {
    // Readable document, but the draft could not be saved: the review is held only for the missing draft.
    const ctx = setup({ decision: SPARSE, saveDraftThrows: true });
    const failed = await ctx.run(801);
    expect(ctx.reviews).toHaveLength(1);
    const reviewId = ctx.reviews[0].id;
    expect(ctx.reviews[0].status).toBe("needs_matching");
    expect(ctx.reviews[0].payload.needsMatching).toBeNull();
    expect(ctx.reviews[0].processor_output.draftMissing).toBe(true);

    ctx.control.saveDraftThrows = false;
    ctx.control.decision = USABLE;
    const retried = await ctx.run(801);

    expect(ctx.drafts).toHaveLength(1);
    expect(ctx.drafts[0].payload.updateId).toBe(801);
    expect(ctx.reviews).toHaveLength(1);
    expect(ctx.reviewRepo.create).toHaveBeenCalledTimes(1);
    const review = ctx.reviews[0];
    expect(review.id).toBe(reviewId);
    expect(retried.review).toMatchObject({ id: reviewId, reused: true, draftLinked: true });
    // The hold existed only because the draft was missing, so the item moves to pending.
    expect(review.status).toBe("pending");
    expect(review.payload.logical_status).toBe("pending");
    const po = review.processor_output;
    expect(po.draftId).toBe(1);
    expect(review.payload.processor_output.draftId).toBe(1);
    expect(po.draftMissing).toBe(false);
    expect(po.draftFailure).toBeNull();
    expect(po.conversionRequired).toBe(false);
    expect(po.conversionError).toBeNull();
    expect(po.conversionReview).toMatchObject({ status: "CONVERTED", verified: false, humanReviewRequired: true });
    expect(po.conversionReview.draftMissing).toBeUndefined();
    expect(review.payload.lifecycle.draftMissing).toBe(false);
    expect(review.payload.lifecycle.draftId).toBe(1);
    // Audit trail of what the item looked like before the retry.
    expect(po.draftHistory).toEqual([
      expect.objectContaining({
        event: "draft_linked_after_retry",
        draftId: 1,
        previousDraftMissing: true,
        previousDraftFailure: { reason: "draft_error", error: "draft store unavailable" },
        previousConversionStatus: "FAILED",
        conversionStatus: "CONVERTED"
      })
    ]);
    const refresh = ctx.reviewQueueUpsert.mock.calls[1];
    expect(refresh[0]).toBe(reviewId);
    expect(refresh[1].history_entry).toMatchObject({ event: "draft_linked_after_retry", draftId: 1 });
    expect(refresh[1].warnings.filter((w) => /^CONVERSION_|^DRAFT_MISSING$/.test(w.code))).toEqual([]);
    expect(retried.telegram).toMatchObject({ delivered: false, status: "skipped_duplicate" });
    for (const outcome of [failed, retried]) expectNeverPublished(ctx, outcome);
  });

  test("successful retry keeps a genuine recruitment-matching hold but still links the draft", async () => {
    // Unreadable document: the item is held for matching (official_document_unavailable) and the draft is missing.
    const ctx = setup({ download: "fail", saveDraftThrows: true });
    await ctx.run(804);
    expect(ctx.reviews[0].status).toBe("needs_matching");
    expect(ctx.reviews[0].payload.needsMatching).toMatchObject({ reason: "official_document_unavailable:extract_failed" });

    ctx.control.download = "ok";
    ctx.control.saveDraftThrows = false;
    ctx.control.decision = USABLE;
    const retried = await ctx.run(804);

    expect(ctx.reviews).toHaveLength(1);
    const review = ctx.reviews[0];
    // Matching is a human decision; automation never clears that hold.
    expect(review.status).toBe("needs_matching");
    expect(review.payload.needsMatching).toMatchObject({ reason: "official_document_unavailable:extract_failed" });
    expect(review.processor_output).toMatchObject({ draftId: 1, draftMissing: false, draftFailure: null });
    expect(review.processor_output.conversionReview.status).toBe("CONVERTED");
    expect(retried.review).toMatchObject({ reused: true, draftLinked: true });
    expectNeverPublished(ctx, retried);
  });

  test("successful retry after a sparse-draft failure refreshes the FAILED metadata on the same draft and review", async () => {
    const ctx = setup({ download: "fail" });
    await ctx.run(802);
    expect(ctx.reviews[0].processor_output.conversionReview.status).toBe("FAILED");

    ctx.control.download = "ok";
    ctx.control.decision = USABLE;
    const retried = await ctx.run(802);

    expect(ctx.drafts).toHaveLength(1);
    expect(ctx.drafts[0].payload.conversionReview.status).toBe("CONVERTED");
    expect(ctx.reviews).toHaveLength(1);
    const po = ctx.reviews[0].processor_output;
    expect(po.draftId).toBe(1);
    expect(po.conversionReview.status).toBe("CONVERTED");
    expect(po.conversionRequired).toBe(false);
    expect(po.draftHistory[po.draftHistory.length - 1]).toMatchObject({
      event: "draft_metadata_refreshed",
      previousConversionStatus: "FAILED",
      conversionStatus: "CONVERTED"
    });
    expect(retried.review.draftLinked).toBe(false);
    expectNeverPublished(ctx, retried);
  });

  test("fallback lookup finds a needs_matching review when the update-keyed lookup is unavailable", async () => {
    const ctx = setup({ download: "fail", saveDraftThrows: true, findByUpdateIdThrows: true });
    await ctx.run(803);
    expect(ctx.reviews).toHaveLength(1);
    expect(ctx.reviews[0].status).toBe("needs_matching");

    ctx.control.download = "ok";
    ctx.control.saveDraftThrows = false;
    ctx.control.decision = USABLE;
    const retried = await ctx.run(803);

    expect(ctx.reviews).toHaveLength(1);
    expect(ctx.reviewRepo.list).toHaveBeenCalledWith(expect.objectContaining({ update_id: 803, status: "needs_matching" }));
    expect(ctx.reviews[0].processor_output.draftId).toBe(1);
    expect(ctx.reviews[0].processor_output.draftMissing).toBe(false);
    expectNeverPublished(ctx, retried);
  });

  test("a draft for another update never attaches to a missing-draft review", async () => {
    const ctx = setup({ download: "fail", saveDraftThrows: true });
    await ctx.run(901);

    ctx.control.download = "ok";
    ctx.control.saveDraftThrows = false;
    ctx.control.decision = USABLE;
    await ctx.run(902);

    expect(ctx.reviews).toHaveLength(2);
    const [r901, r902] = ctx.reviews;
    expect(r901.update_id).toBe(901);
    expect(r901.processor_output.draftId).toBeUndefined();
    expect(r901.processor_output.draftMissing).toBe(true);
    expect(r901.status).toBe("needs_matching");
    expect(r902.update_id).toBe(902);
    expect(r902.processor_output.draftId).toBe(1);
    expect(ctx.drafts[0].payload.updateId).toBe(902);

    await ctx.run(901);
    expect(ctx.reviews).toHaveLength(2);
    expect(ctx.drafts).toHaveLength(2);
    expect(ctx.drafts[1].payload.updateId).toBe(901);
    expect(ctx.reviews[0].processor_output.draftId).toBe(2);
    expect(ctx.reviews[1].processor_output.draftId).toBe(1);
  });
});

describe("recruitmentReview.service linkReviewItemDraft — ownership checks", () => {
  function serviceWith({ reviewRows, draftRows }) {
    jest.resetModules();
    const repo = memoryReviewRepository(reviewRows);
    jest.doMock("../server/repositories/recruitmentReview.repository", () => repo);
    jest.doMock("../server/services/generatorDraft.service", () => ({
      getDraftById: jest.fn(async (id) => {
        const row = draftRows.find((d) => d.id === Number(id));
        if (!row) throw Object.assign(new Error("Draft not found"), { statusCode: 404 });
        return row;
      }),
      lockDraftForUpdate: jest.fn(async (_conn, id) => draftRows.find((d) => d.id === Number(id)) || null)
    }));
    jest.doMock("../server/config/db", () => require("./helpers/associationAuditDbFake").db);
    jest.doMock("../server/lib/enterprise/base/schemaGuard", () => require("./helpers/associationAuditDbFake").schemaGuard);
    jest.doMock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => ({})) }));
    require("./helpers/associationAuditDbFake").reset();
    jest.dontMock("../server/services/recruitmentReview.service");
    return { service: require("../server/services/recruitmentReview.service"), repo };
  }
  const SYSTEM = { actor: "system:production_runtime.review_draft_link", workflow: "production_runtime.review_draft_link" };
  const review = (over = {}) => ({
    id: 1,
    update_id: 10,
    recruitment_id: null,
    status: "needs_matching",
    decision: "none",
    processor_output: { draftMissing: true, draftFailure: { reason: "draft_error", error: null } },
    payload: { needsMatching: null, logical_status: "needs_matching" },
    ...over
  });
  const draft = (over = {}) => ({ id: 5, status: "draft", recruitment_id: null, payload: { updateId: 10 }, ...over });

  test.each([
    ["review belongs to another update", { review: review({ update_id: 11 }) }, "review_update_mismatch"],
    ["draft belongs to another update", { draft: draft({ payload: { updateId: 99 } }) }, "draft_update_mismatch"],
    ["draft has no update identity", { draft: draft({ payload: {} }) }, "draft_update_mismatch"],
    ["review already references another draft", { review: review({ processor_output: { draftId: 4 } }) }, "review_linked_to_other_draft"],
    ["draft is published", { draft: draft({ status: "published" }) }, "draft_not_linkable"],
    ["review is rejected", { review: review({ status: "rejected" }) }, "review_not_linkable"],
    ["review is published", { review: review({ status: "published" }) }, "review_not_linkable"],
    ["review is frozen", { review: review({ status: "frozen" }) }, "review_not_linkable"],
    ["different recruitments", { review: review({ recruitment_id: 3 }), draft: draft({ recruitment_id: 4 }) }, "draft_recruitment_mismatch"]
  ])("refuses when %s", async (_label, rows, code) => {
    const reviewRows = [rows.review || review()];
    const before = clone(reviewRows);
    const { service, repo } = serviceWith({ reviewRows, draftRows: [rows.draft || draft()] });
    await expect(service.linkReviewItemDraft(1, { updateId: 10, draftId: 5, processorPatch: { draftMissing: false } })).rejects.toMatchObject({
      statusCode: 409,
      code
    });
    expect(repo.updateProcessorOutput).not.toHaveBeenCalled();
    expect(reviewRows).toEqual(before);
  });

  test("keeps needs_matching when the item is also held for an unresolved recruitment match", async () => {
    const reviewRows = [review({ payload: { needsMatching: { reason: "ambiguous" }, logical_status: "needs_matching" } })];
    const { service } = serviceWith({ reviewRows, draftRows: [draft()] });
    const linked = await service.linkReviewItemDraft(1, {
      updateId: 10,
      draftId: 5,
      processorPatch: { draftMissing: false, draftFailure: null },
      releaseDraftMissingHold: true,
      audit: SYSTEM
    });
    expect(linked.status).toBe("needs_matching");
    expect(linked.processor_output).toMatchObject({ draftId: 5, draftMissing: false, draftFailure: null });
  });

  test("never changes the review decision or publishes", async () => {
    const reviewRows = [review({ status: "under_review", decision: "skip" })];
    const { service } = serviceWith({ reviewRows, draftRows: [draft()] });
    const linked = await service.linkReviewItemDraft(1, { updateId: 10, draftId: 5, releaseDraftMissingHold: true, audit: SYSTEM });
    expect(linked.status).toBe("under_review");
    expect(linked.decision).toBe("skip");
    expect(linked.processor_output.draftId).toBe(5);
  });
});

describe("recruitmentReview.repository updateProcessorOutput — SQL shape", () => {
  function repositoryWith({ rich }) {
    jest.resetModules();
    const columns = ["id", "update_id", "recruitment_id", "recruitment_event_id", "review_status", "confidence_level", "payload_json", "created_at", "updated_at"].concat(
      rich ? ["event_type", "match_result_json", "confidence", "source_url", "title", "raw_notice_json", "normalized_notice_json", "processor_output_json", "decision", "notes"] : []
    );
    const row = {
      id: 1,
      update_id: 10,
      review_status: rich ? "needs_matching" : "pending",
      decision: "none",
      notes: "keep me",
      processor_output_json: rich ? JSON.stringify({ draftMissing: true }) : undefined,
      payload_json: JSON.stringify({ logical_status: "needs_matching", decision: "none", processor_output: { draftMissing: true } })
    };
    const updates = [];
    const query = jest.fn(async (sql, params) => {
      if (/information_schema\.columns/i.test(sql)) return [columns.map((c) => ({ columnName: c }))];
      if (/^\s*UPDATE/i.test(sql)) {
        updates.push({ sql, params });
        return [{ affectedRows: 1 }];
      }
      return [[row]];
    });
    jest.doMock("../server/config/db", () => ({ query }));
    jest.dontMock("../server/repositories/recruitmentReview.repository");
    return { repo: require("../server/repositories/recruitmentReview.repository"), updates };
  }

  test("rich schema writes the processor column, the payload copy and the status only", async () => {
    const { repo, updates } = repositoryWith({ rich: true });
    await repo.updateProcessorOutput(1, { draftId: 5, draftMissing: false }, { status: "pending", lifecycle: { draftId: 5 } });
    expect(updates).toHaveLength(1);
    const { sql, params } = updates[0];
    expect(sql).toMatch(/SET payload_json = \?, review_status = \?, processor_output_json = \? WHERE id = \?/);
    expect(sql).not.toMatch(/decision|notes/);
    const payload = JSON.parse(params[0]);
    expect(payload).toMatchObject({ logical_status: "pending", processor_output: { draftId: 5, draftMissing: false }, lifecycle: { draftId: 5 } });
    expect(params.slice(1)).toEqual(["pending", JSON.stringify({ draftId: 5, draftMissing: false }), 1]);
  });

  test("lean schema keeps processor output in payload_json and leaves status alone when not given", async () => {
    const { repo, updates } = repositoryWith({ rich: false });
    await repo.updateProcessorOutput(1, { draftId: 5 });
    const { sql, params } = updates[0];
    expect(sql).toMatch(/SET payload_json = \? WHERE id = \?/);
    const payload = JSON.parse(params[0]);
    expect(payload.processor_output).toEqual({ draftId: 5 });
    expect(payload.logical_status).toBe("needs_matching");
  });
});

describe("manual correction — withPreservedDraftMeta via generatorDraft.service.saveDraft", () => {
  const FAILED_REVIEW = {
    status: "FAILED",
    requiredFieldsExtracted: false,
    verified: false,
    missingFields: ["vacancy_total"],
    reasons: ["extraction_failed:extract_failed"],
    message: "Automatic conversion failed. No details from the official document were filled in.",
    humanReviewRequired: true,
    autoPublishAllowed: false,
    assessedAt: "2026-10-15T10:00:00.000Z"
  };
  const SEED = `[Section: Short Information]\n${TITLE}\nOfficial URL: ${PDF_URL}`;

  function draftServiceWith(existingPayload) {
    jest.resetModules();
    const row = { id: 1, status: "draft", title: TITLE, payload: existingPayload, recruitment_id: null };
    const updateDraft = jest.fn(async (id, input) => {
      row.payload = input.payload;
      row.title = input.title;
      return true;
    });
    jest.doMock("../server/repositories/generatorDraft.repository", () => ({
      tableExists: jest.fn(async () => true),
      findById: jest.fn(async () => row),
      updateDraft
    }));
    jest.doMock("../server/repositories/recruitment.repository", () => ({ getRecruitmentById: jest.fn() }));
    jest.doMock("../server/repositories/recruitmentEvent.repository", () => ({ getRecruitmentEventById: jest.fn() }));
    jest.doMock("../server/config/recruitmentLifecycle", () => ({ isRecruitmentEditorialAttachmentEnabled: () => false }));
    jest.doMock("../server/services/recruitmentReview.service", () => ({ syncDraftHumanEdit: jest.fn(async () => ({ matched: 0, updated: [] })) }));
    jest.dontMock("../server/services/generatorDraft.service");
    return { service: require("../server/services/generatorDraft.service"), row, updateDraft };
  }
  const automationPayload = () => ({
    title: TITLE,
    data: SEED,
    updateId: 501,
    conversionRequired: true,
    conversionReview: { ...FAILED_REVIEW },
    draftSource: "sparse_seed"
  });

  test("a human body edit keeps the automated result but marks the current state as edited and unverified", async () => {
    const { service, row } = draftServiceWith(automationPayload());
    const corrected = `${SEED}\n[Section: Vacancy Details]\nTotal : 1200`;
    await service.saveDraft({ id: 1, payload: { title: TITLE, data: corrected } });

    expect(row.payload.data).toBe(corrected);
    expect(row.payload.updateId).toBe(501);
    expect(row.payload.conversionRequired).toBe(true);
    const cr = row.payload.conversionReview;
    expect(cr.status).toBe("FAILED");
    expect(cr.requiredFieldsExtracted).toBe(false);
    expect(cr.assessedAt).toBe(FAILED_REVIEW.assessedAt);
    expect(cr.currentState).toBe("HUMAN_EDITED_UNVERIFIED");
    expect(typeof cr.humanEditedAt).toBe("string");
    expect(cr.verified).toBe(false);
    expect(cr.autoPublishAllowed).toBe(false);
    expect(cr.humanReviewRequired).toBe(true);
    expect(cr.message).toMatch(/result was FAILED\. The draft has since been edited by a person; that edit is not a verification\./);
    expectPublicFieldsClean(row.payload);
  });

  test("a save without a body change leaves the automated conversionReview untouched", async () => {
    const { service, row } = draftServiceWith(automationPayload());
    await service.saveDraft({ id: 1, payload: { title: `${TITLE} (edited title)`, data: SEED } });
    expect(row.payload.conversionReview).toEqual(FAILED_REVIEW);
  });

  test("an automation re-save with a fresh conversionReview replaces the old one", async () => {
    const { service, row } = draftServiceWith(automationPayload());
    const fresh = { ...FAILED_REVIEW, status: "CONVERTED", requiredFieldsExtracted: true, missingFields: [], reasons: [] };
    await service.saveDraft({ id: 1, payload: { title: TITLE, data: VERIFIED_DRAFT, conversionReview: fresh } });
    expect(row.payload.conversionReview).toEqual(fresh);
  });
});
