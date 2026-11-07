"use strict";

/**
 * A — automation never falls back to unverified legacy AI conversion.
 * B — human-approved published values become canonical verifiedFacts.
 * C — durable, cross-process AI analysis cache.
 *
 * No DB, no network, no OpenAI: persistence is mocked, the durable cache uses a
 * temporary directory with the file backend, AI chat is stubbed.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const PDF_URL = "https://ssc.gov.in/notices/cgl-2026-admit.pdf";
const REC = { id: 7, title: "SSC Combined Graduate Level Examination 2026", department: "Staff Selection Commission", status: "active" };
const BOILERPLATE =
  "Candidates are advised to read the instructions carefully and visit the official website of the Commission regularly for further updates. " +
  "Candidates must carry a valid photo identity card. Mobile phones and electronic gadgets are not permitted inside the examination venue.";
const HEAD = "STAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026";
const doc = (body) => `${HEAD}\n${body}\n${BOILERPLATE}`;
const ADMIT_TEXT = doc("Admit Card / Hall Ticket released for Combined Graduate Level Examination 2026 Tier-I.\nExam Date: 12/09/2026");
const ADMIT_NO_FACTS = doc("Admit Card / Hall Ticket released for Combined Graduate Level Examination 2026 Tier-I.\nCandidates can download it from the regional websites.");

const env = (value, evidence, page = 1) => ({ value, page, evidence, confidence: "high" });
const nullEnv = { value: null, page: null, evidence: null, confidence: null };

function call1Ok() {
  return {
    ok: true,
    model: "test-model",
    data: {
      document_type: "ADMIT_CARD",
      document_subtype: null,
      is_recruitment_related: true,
      classification_confidence: "high",
      classification_evidence: env("ADMIT_CARD", "Admit Card / Hall Ticket released"),
      warnings: [],
      identity: {
        organization: env("Staff Selection Commission", "STAFF SELECTION COMMISSION"),
        recruitment_title: nullEnv,
        exam_name: env("Combined Graduate Level Examination", "Combined Graduate Level Examination, 2026"),
        post_name: nullEnv,
        advertisement_no: nullEnv,
        notification_no: nullEnv,
        recruitment_year: env("2026", "Combined Graduate Level Examination, 2026"),
        vacancy_count: nullEnv,
        official_url: nullEnv,
        apply_url: nullEnv
      }
    }
  };
}

function call2Ok() {
  return {
    ok: true,
    model: "test-model",
    data: {
      release_date: nullEnv,
      exam_date: env("12/09/2026", "Exam Date: 12/09/2026"),
      exam_shift_time: nullEnv,
      city_intimation: nullEnv,
      admit_card_url: nullEnv,
      official_notice_url: nullEnv,
      important_dates: [],
      other_links: []
    }
  };
}

/** chat stub: call 1 ok, call 2 according to `call2` ("ok" | error code). */
function chatStub(call2 = "ok") {
  return jest.fn(async ({ name }) => {
    if (name === "document_classification_identity") return call1Ok();
    if (call2 === "ok") return call2Ok();
    return { ok: false, data: null, model: "test-model", error: call2, httpStatus: call2 === "http_error" ? 503 : undefined };
  });
}

/* ------------------------------------------------------------------ */
/* Runtime harness (real productionRuntime, persistence mocked)        */
/* ------------------------------------------------------------------ */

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
const savedEnv = {};

function armFlags() {
  for (const key of FLAG_KEYS) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.RECRUITMENT_PIPELINE_ENABLED = "true";
  process.env.AUTO_DRAFT_ENABLED = "true";
  process.env.PRODUCTION_MONITORING_ENABLED = "true";
  process.env.AUTO_PUBLISH_ENABLED = "false";
  process.env.TELEGRAM_DELIVERY_ENABLED = "false";
  process.env.NOTIFICATION_GATEWAY_ENABLED = "false";
}

afterAll(() => {
  for (const key of FLAG_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function downloadReturning(text, hash) {
  return jest.fn(async () => ({
    text,
    pages: [{ page_number: 1, text, links: [] }],
    links: [],
    documentKind: "text",
    sourceUrl: PDF_URL,
    documentHash: hash
  }));
}

function loadRuntime({ download }) {
  jest.resetModules();
  armFlags();
  const mocks = {
    saveDraft: jest.fn(async ({ payload, recruitmentId }) => ({ id: 31, title: payload.title, payload, status: "draft", recruitment_id: recruitmentId ?? null })),
    saveReviewItem: jest.fn(async (input) => ({ id: 41, status: "pending", update_id: input.updateId })),
    draftUpsert: jest.fn(async () => ({ ok: true })),
    reviewUpsert: jest.fn(async () => ({ ok: true })),
    convert: jest.fn(async () => ({ accepted: true, reason: "accepted", result: "[Section: Short Information]\nLEGACY OUTPUT" })),
    processJobParse: jest.fn(async () => ({ result: "[Section: Short Information]\nLEGACY OUTPUT" })),
    download
  };
  jest.doMock("../server/config/automationControlPlane", () => {
    const actual = jest.requireActual("../server/config/automationControlPlane");
    const armed = new Set(["RECRUITMENT_PIPELINE_ENABLED", "PRODUCTION_MONITORING_ENABLED", "AUTO_DRAFT_ENABLED"]);
    return { ...actual, getDurableCapability: (name) => armed.has(name) };
  });
  jest.doMock("../server/services/aiParseJob.service", () => ({ processJobParse: mocks.processJobParse, isStrongAiOutput: () => true }));
  jest.doMock("../server/services/generatorDraft.service", () => ({
    saveDraft: mocks.saveDraft,
    findUnpublishedDraftByUpdateId: jest.fn(async () => null),
    getDraftById: jest.fn(async () => null)
  }));
  jest.doMock("../server/repositories/generatorDraft.repository", () => ({ updateDraftLinkage: jest.fn(async () => true) }));
  jest.doMock("../server/services/recruitmentReview.service", () => ({
    saveReviewItem: mocks.saveReviewItem,
    getReviewItemByUpdateId: jest.fn(async () => null)
  }));
  jest.doMock("../server/services/recruitmentLifecycle.service", () => ({
    createAnnouncementRecruitment: jest.fn(async () => ({ created: false })),
    persistStrongMatchLinkage: jest.fn(async () => ({ updateLinked: true }))
  }));
  jest.doMock("../server/services/pageCandidateLookup.service", () => ({ lookupPageCandidatesForRuntime: jest.fn(async () => ({ candidates: [] })) }));
  jest.doMock("../server/services/updates/updates.repository", () => ({
    storeDocumentHash: jest.fn(async () => true),
    insertDetectedUpdate: jest.fn(async () => 999),
    findUpdatesByDocumentHash: jest.fn(async () => [])
  }));
  jest.doMock("../server/lib/recruitment/runRecruitmentPipeline", () => ({
    runRecruitmentPipeline: jest.fn(() => ({ skipped: false, failed: false, updateId: 500, result: { eventType: "admit_card" } }))
  }));
  jest.doMock("../server/lib/recruitment/automationWorkflow", () => ({
    runProductionAutomationWorkflow: jest.fn(async () => ({
      recruitmentObject: {},
      intelligenceResult: {},
      validation: {},
      historyRecovery: {},
      workflowState: "detected",
      generatorPayload: { title: "SSC CGL 2026 Admit Card", pageUrl: PDF_URL, data: "[Section: Short Information]\nSSC CGL 2026 Admit Card" }
    }))
  }));
  jest.doMock("../server/lib/enterprise/notificationGateway", () => ({ sendNotification: jest.fn(), CHANNELS: { TELEGRAM: "telegram" } }));
  jest.doMock("../server/services/enterprise/enterprisePersistence.service", () => ({
    defaultService: {
      recruitment: { upsertExtended: jest.fn(async () => ({ ok: true })), getByRecruitmentId: jest.fn(async () => ({ metadata: {} })) },
      draft: { upsertExtended: mocks.draftUpsert },
      workflow: { getByKey: jest.fn(async () => null), createWorkflow: jest.fn(async () => ({ workflow_key: "wk" })), updateWorkflow: jest.fn() },
      reviewQueue: { upsertExtended: mocks.reviewUpsert },
      audit: { recordEvent: jest.fn(async () => ({ ok: true })) },
      metrics: { upsertMetric: jest.fn(async () => ({ ok: true })) }
    }
  }));
  jest.doMock("../server/lib/recruitment/productionRuntime/downloadOfficialPdfForGeneratorExtraction", () => ({
    downloadOfficialPdfForGeneratorExtraction: download
  }));
  jest.doMock("../server/lib/recruitment/productionRuntime/applyGeneratorAiConvert", () => ({
    convertAmpExtractedTextToPublisher: mocks.convert,
    withConvertedPublisherData: (payload, text) => ({ ...payload, data: text })
  }));
  const runtime = require("../server/lib/recruitment/productionRuntime");
  return { runtime, mocks };
}

async function runAutomation(text, chat, hash) {
  const { runtime, mocks } = loadRuntime({ download: downloadReturning(text, hash) });
  const out = await runtime.runProductionDetectionPipeline({
    notice: { title: "Important Notice", url: PDF_URL },
    updateId: 500,
    candidateRecruitments: [REC],
    candidatePages: [],
    chatCompletion: chat,
    lookupCandidates: async () => []
  });
  return { out, mocks, payload: mocks.saveDraft.mock.calls[0] && mocks.saveDraft.mock.calls[0][0].payload };
}

function expectNoLegacy(mocks) {
  expect(mocks.convert).not.toHaveBeenCalled();
  expect(mocks.processJobParse).not.toHaveBeenCalled();
}

function expectHumanReviewOnly(out, payload) {
  expect(out.publishingBlocked).toBe(true);
  expect(payload.automationReview.humanReviewRequired).toBe(true);
  expect(payload.automationReview.autoPublishAllowed).toBe(false);
  expect(payload.draftSource).not.toBe("unverified_legacy_convert");
}

describe("A. automation never uses the unverified legacy AI converter", () => {
  afterEach(() => jest.resetModules());

  test("A1. AI call 2 success → structured verified draft", async () => {
    const chat = chatStub("ok");
    const { out, mocks, payload } = await runAutomation(ADMIT_TEXT, chat, "1".repeat(64));
    expect(chat).toHaveBeenCalledTimes(2);
    expect(payload.draftSource).toBe("structured_verified");
    expect(payload.data).toContain("Exam Date : 12/09/2026");
    expect(payload.data).not.toContain("LEGACY OUTPUT");
    expect(payload.automationReview.reasons).toEqual([]);
    expectNoLegacy(mocks);
    expectHumanReviewOnly(out, payload);
  });

  test("A2. AI call 2 failure + enough grounded deterministic facts → deterministic verified draft", async () => {
    const chat = chatStub("request_failed");
    const { out, mocks, payload } = await runAutomation(ADMIT_TEXT, chat, "2".repeat(64));
    expect(payload.draftSource).toBe("deterministic_verified_fallback");
    expect(payload.automationReview.reasons).toEqual(["structured_ai_failed", "deterministic_fallback_used"]);
    expect(payload.data).toContain("12/09/2026");
    expect(payload.data).not.toContain("LEGACY OUTPUT");
    expect(payload.documentIntelligence.factsSource).toBe("deterministic");
    expect(payload.documentIntelligence.facts.exam_date.value).toBe("12/09/2026");
    const reviewWarnings = mocks.reviewUpsert.mock.calls[0][1].warnings.map((w) => w.code);
    expect(reviewWarnings).toEqual(expect.arrayContaining(["AI_CALL2_FAILED", "STRUCTURED_AI_FAILED", "DETERMINISTIC_FALLBACK_USED"]));
    expectNoLegacy(mocks);
    expectHumanReviewOnly(out, payload);
  });

  test("A3. AI call 2 failure + insufficient facts → Review Queue with conversion error, no draft body", async () => {
    const chat = chatStub("request_failed");
    const { out, mocks, payload } = await runAutomation(ADMIT_NO_FACTS, chat, "3".repeat(64));
    expect(payload.draftSource).toBe("sparse_seed");
    expect(payload.conversionRequired).toBe(true);
    expect(payload.conversionError.automation.reasons).toEqual(
      expect.arrayContaining(["structured_ai_failed", "insufficient_verified_facts", "review_required"])
    );
    expect(payload.data).toBe("[Section: Short Information]\nSSC CGL 2026 Admit Card");
    expect(mocks.saveReviewItem).toHaveBeenCalledTimes(1);
    const lifecycle = mocks.saveReviewItem.mock.calls[0][0].lifecycle;
    expect(lifecycle.conversionRequired).toBe(true);
    expect(lifecycle.automationReview.reasons).toContain("insufficient_verified_facts");
    expectNoLegacy(mocks);
    expectHumanReviewOnly(out, payload);
  });

  test("A4. OpenAI unavailable and extraction failure never reach the legacy converter", async () => {
    const unavailable = jest.fn(async () => ({ ok: false, skipped: "openai_not_configured" }));
    const first = await runAutomation(ADMIT_NO_FACTS, unavailable, "4".repeat(64));
    expect(first.payload.automationReview.reasons[0]).toBe("structured_ai_unavailable");
    expect(first.payload.draftSource).toBe("sparse_seed");
    expectNoLegacy(first.mocks);

    const failing = jest.fn(async () => {
      throw Object.assign(new Error("not a direct PDF"), { code: "NOT_DIRECT_PDF" });
    });
    const { runtime, mocks } = loadRuntime({ download: failing });
    const out = await runtime.runProductionDetectionPipeline({
      notice: { title: "Important Notice", url: PDF_URL },
      updateId: 501,
      candidateRecruitments: [REC],
      candidatePages: [],
      chatCompletion: chatStub("ok"),
      lookupCandidates: async () => []
    });
    const payload = mocks.saveDraft.mock.calls[0][0].payload;
    expect(payload.draftSource).toBe("sparse_seed");
    expect(payload.conversionRequired).toBe(true);
    expect(payload.automationReview.reasons).toEqual(["document_analysis_unavailable", "review_required"]);
    expectNoLegacy(mocks);
    expectHumanReviewOnly(out, payload);
  });

  test("A4b. productionRuntime no longer references the legacy converter", () => {
    const src = fs.readFileSync(path.join(ROOT, "server/lib/recruitment/productionRuntime/index.js"), "utf8");
    expect(src).not.toMatch(/convertAmpExtractedTextToPublisher/);
    expect(src).not.toMatch(/processJobParse/);
    expect(src).not.toMatch(/["']unverified_legacy_convert["']/);
    const { assertAutomationDraftSource } = require("../server/lib/recruitment/documentIntelligence/draftSources");
    expect(() => assertAutomationDraftSource("unverified_legacy_convert")).toThrow(/not permitted/);
    expect(assertAutomationDraftSource("structured_verified")).toBe("structured_verified");
  });

  test("A5. The Generator AI parse endpoint is retired; processJobParse stays for the monitoring runtime", () => {
    jest.resetModules();
    const controller = require("../server/controllers/public/misc.controller");
    expect(controller.aiParse).toBeUndefined();
    const controllerSrc = fs.readFileSync(path.join(ROOT, "server/controllers/public/misc.controller.js"), "utf8");
    expect(controllerSrc).not.toMatch(/aiParseJob\.service|issueAiReceipt/);
    const routesSrc = fs.readFileSync(path.join(ROOT, "server/api/public/misc.routes.js"), "utf8");
    expect(routesSrc).not.toContain("/ai-parse");
    expect(typeof require("../server/services/aiParseJob.service").processJobParse).toBe("function");
    const adapterSrc = fs.readFileSync(path.join(ROOT, "server/lib/recruitment/productionRuntime/applyGeneratorAiConvert.js"), "utf8");
    expect(adapterSrc).toMatch(/processJobParse/);
  });
});

/* ------------------------------------------------------------------ */
/* B. canonical verifiedFacts from the final human-approved publish     */
/* ------------------------------------------------------------------ */

const GROUNDED = {
  vacancy_count: env("500", "Total Posts: 500"),
  application_last_date: env("31/07/2026", "Last date for online application: 31/07/2026"),
  important_dates: [{ label: "Application Start Date", value: "01/07/2026", page: 1, evidence: "Application Start Date: 01/07/2026", confidence: "high" }]
};

function publishedText({ posts = "500", last = "31/07/2026" } = {}) {
  return [
    "[Section: Short Information]",
    "Staff Selection Commission has released a recruitment notification.",
    `Total Posts : ${posts}`,
    "",
    "[Section: Important Dates]",
    "Application Start Date : 01/07/2026",
    `Last Date to Apply : ${last}`
  ].join("\n");
}

function loadFinalize({ draftPayload = { documentIntelligence: { facts: GROUNDED, groundingFailures: [], documentHash: "h".repeat(64), documentType: "NEW_RECRUITMENT" } }, markThrows = false, existingMetadata = {}, upsertThrows = false, alreadyPublished = false } = {}) {
  jest.resetModules();
  const store = { metadata: { ...existingMetadata } };
  const upsert = jest.fn(async (_rid, patch) => {
    if (upsertThrows && patch.metadata && patch.metadata.verifiedFacts) throw new Error("db down");
    if (patch.metadata) store.metadata = patch.metadata;
    return { ok: true };
  });
  jest.doMock("../server/repositories/enterprise/recruitmentEnterprise.repository", () => ({
    getByRecruitmentId: jest.fn(async () => ({ metadata: store.metadata })),
    upsertExtended: upsert
  }));
  jest.doMock("../server/services/generatorDraft.service", () => ({
    getDraftById: jest.fn(async () => ({ id: 31, status: alreadyPublished ? "published" : "draft", payload: draftPayload, recruitment_id: 7 })),
    markDraftPublished: jest.fn(async () => {
      if (markThrows) throw new Error("mark failed");
      return { id: 31, status: "published", payload: draftPayload, recruitment_id: 7, published_slug: "ssc-cgl-2026" };
    })
  }));
  jest.doMock("../server/services/recruitmentPageLink.service", () => ({ linkPage: jest.fn(async () => ({ ok: true })) }));
  jest.doMock("../server/services/recruitmentEvent.service", () => ({ getRecruitmentEvent: jest.fn(async () => null), updateRecruitmentEvent: jest.fn() }));
  jest.doMock("../server/repositories/recruitment.repository", () => ({ patchRecruitment: jest.fn(async () => ({ id: 7 })) }));
  jest.doMock("../server/services/recruitmentReview.service", () => ({ markReviewItemsPublishedForDraft: jest.fn(async () => ({ matched: 0, updated: [] })) }));
  const atomic = require("../server/lib/recruitment/lifecycleAtomicPublish");
  return { atomic, store, upsert };
}

async function publish(ctx, text, fields = {}) {
  return ctx.atomic.finalizeLifecyclePublish({
    savedPageId: 900,
    publishedSlug: "ssc-cgl-2026",
    generatorDraftId: 31,
    recruitmentId: 7,
    eventType: "notification",
    author: "editor.anita",
    publishedContent: { text, fields }
  });
}

describe("B. human-approved values become canonical verifiedFacts", () => {
  afterEach(() => jest.resetModules());

  test("B1. AI vacancy 500 → human edits to 550 → verifiedFacts = 550", async () => {
    const ctx = loadFinalize();
    const result = await publish(ctx, publishedText({ posts: "550" }), { totalPosts: "550" });
    expect(result.verifiedFacts.skipped).toBe(false);
    const vf = ctx.store.metadata.verifiedFacts;
    expect(vf.vacancy_count.value).toBe("550");
    expect(vf.vacancy_count.humanApproved).toBe(true);
    expect(vf.vacancy_count.humanEdited).toBe(true);
    expect(vf.vacancy_count.aiValue).toBe("500");
    expect(vf.vacancy_count.groundedValue).toBe("500");
    expect(vf.vacancy_count.approvedBy).toBe("editor.anita");
    expect(ctx.store.metadata.verifiedFactsSource.humanEdits).toEqual([{ field: "vacancy_count", from: "500", to: "550" }]);
  });

  test("B2. AI date A → human date B → verifiedFacts = B", async () => {
    const ctx = loadFinalize();
    await publish(ctx, publishedText({ last: "15/08/2026" }));
    const vf = ctx.store.metadata.verifiedFacts;
    expect(vf.application_last_date.value).toBe("15/08/2026");
    expect(vf.application_last_date.groundedValue).toBe("31/07/2026");
    expect(vf.important_dates[0].value).toBe("01/07/2026");
  });

  test("B3. a human-edited value never receives the source evidence", async () => {
    const ctx = loadFinalize();
    await publish(ctx, publishedText({ posts: "550" }));
    const f = ctx.store.metadata.verifiedFacts.vacancy_count;
    expect(f.sourceVerified).toBe(false);
    expect(f.page).toBeNull();
    expect(f.evidence).toBeNull();
    expect(f.confidence).toBeNull();
    expect(f.sourceEvidence).toEqual({ value: "500", page: 1, evidence: "Total Posts: 500", confidence: "high" });
  });

  test("B4. a later update is compared against the human-approved value", async () => {
    const ctx = loadFinalize();
    await publish(ctx, publishedText({ posts: "550" }));
    const stored = ctx.store.metadata.verifiedFacts;
    const { diffVerifiedFacts } = require("../server/lib/recruitment/documentIntelligence/factDiff");
    const stale = diffVerifiedFacts({ existing: stored, incoming: { vacancy_count: env("500", "Total Posts: 500") }, documentType: "NEW_RECRUITMENT" });
    const entry = stale.entries.find((e) => e.field === "vacancy_count");
    expect(entry.previousValue).toBe("550");
    expect(entry.action).toBe("CONFLICT");
    expect(entry.reason).toBe("differs_from_human_approved_value");
    const same = diffVerifiedFacts({ existing: stored, incoming: { vacancy_count: env("550", "Total Posts: 550") }, documentType: "NEW_RECRUITMENT" });
    expect(same.entries.find((e) => e.field === "vacancy_count").action).toBe("NO_CHANGE");
    const corr = diffVerifiedFacts({
      existing: stored,
      incoming: { corrections: [{ field: "vacancy_count", label: "Total posts", old_value: "550", new_value: "600", page: 1, evidence: "revised to 600", confidence: "high" }] },
      documentType: "CORRIGENDUM"
    });
    expect(corr.entries.find((e) => e.field === "vacancy_count").action).toBe("UPDATE");
  });

  test("B5. publishing without edits preserves grounded values and evidence", async () => {
    const ctx = loadFinalize();
    await publish(ctx, publishedText());
    const vf = ctx.store.metadata.verifiedFacts;
    expect(vf.vacancy_count).toMatchObject({ value: "500", page: 1, evidence: "Total Posts: 500", sourceVerified: true, humanApproved: true, humanEdited: false });
    expect(vf.application_last_date).toMatchObject({ value: "31/07/2026", sourceVerified: true });
    expect(ctx.store.metadata.verifiedFactsSource.humanEdits).toEqual([]);
  });

  test("B6. an unpublished / already-published draft never changes canonical facts", async () => {
    const previous = { vacancy_count: { value: "480", humanApproved: true } };
    const ctx = loadFinalize({ existingMetadata: { verifiedFacts: previous }, alreadyPublished: true });
    const result = await publish(ctx, publishedText({ posts: "550" }));
    expect(result.verifiedFacts.skipped).toBe(true);
    expect(ctx.store.metadata.verifiedFacts).toEqual(previous);

    // A rejected / never-published draft has no publish finalize: nothing is written.
    const manual = loadFinalize({ existingMetadata: { verifiedFacts: previous } });
    const r = await manual.atomic.finalizeLifecyclePublish({
      savedPageId: 900,
      publishedSlug: "manual-page",
      recruitmentId: 7,
      publishedContent: { text: publishedText({ posts: "550" }) }
    });
    expect(r.verifiedFacts.skipped).toBe(true);
    expect(manual.upsert.mock.calls.some(([, patch]) => patch.metadata && patch.metadata.verifiedFacts)).toBe(false);
    expect(manual.store.metadata.verifiedFacts).toEqual(previous);
  });

  test("B7. failed or partial publish does not corrupt verifiedFacts", async () => {
    const previous = { vacancy_count: { value: "480", humanApproved: true } };
    const failedMark = loadFinalize({ existingMetadata: { verifiedFacts: previous }, markThrows: true });
    const r1 = await publish(failedMark, publishedText({ posts: "550" }));
    expect(r1.verifiedFacts.skipped).toBe(true);
    expect(failedMark.store.metadata.verifiedFacts).toEqual(previous);

    const failedWrite = loadFinalize({ existingMetadata: { verifiedFacts: previous }, upsertThrows: true });
    const r2 = await publish(failedWrite, publishedText({ posts: "550" }));
    expect(r2.verifiedFacts.skipped).toBe(true);
    expect(failedWrite.store.metadata.verifiedFacts).toEqual(previous);

    const noContent = loadFinalize({ existingMetadata: { verifiedFacts: previous } });
    const r3 = await noContent.atomic.finalizeLifecyclePublish({ savedPageId: 900, publishedSlug: "x", generatorDraftId: 31, recruitmentId: 7 });
    expect(r3.verifiedFacts).toMatchObject({ skipped: true, reason: "no_published_content" });
    expect(noContent.store.metadata.verifiedFacts).toEqual(previous);
  });

  test("B8. placeholder and unedited classification-derived rows are not canonical facts", () => {
    const { buildCanonicalVerifiedFacts } = require("../server/lib/recruitment/documentIntelligence/canonicalFacts");
    const { NOT_MENTIONED } = require("../server/lib/recruitment/documentIntelligence/draftRenderer");
    const draftText = `[Section: Answer Key Details]\nAnswer Key Type : Final\nExam Date : ${NOT_MENTIONED}`;
    const untouched = buildCanonicalVerifiedFacts({ groundedFacts: {}, publishedText: draftText, draftText });
    expect(untouched.facts).toEqual({});
    expect(untouched.provenance.added).toEqual([]);
    expect(untouched.provenance.excluded).toEqual([{ field: "answer_key_type", publishedValue: "Final", reason: "derived_not_grounded" }]);

    const edited = buildCanonicalVerifiedFacts({
      groundedFacts: {},
      publishedText: draftText.replace("Final", "Provisional").replace(NOT_MENTIONED, "12/03/2027"),
      draftText
    });
    expect(edited.facts.answer_key_type).toMatchObject({ value: "Provisional", humanEdited: true, humanAdded: true, evidence: null, sourceVerified: false });
    expect(edited.facts.exam_date).toMatchObject({ value: "12/03/2027", humanAdded: true, evidence: null });
    expect(edited.provenance.added.sort()).toEqual(["answer_key_type", "exam_date"]);
  });
});

/* ------------------------------------------------------------------ */
/* C. durable AI analysis cache                                         */
/* ------------------------------------------------------------------ */

describe("C. durable analysis cache", () => {
  let dir;
  beforeEach(() => {
    jest.resetModules();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-di-cache-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function freshCache(now) {
    const { createDocumentAnalysisStore } = require("../server/repositories/documentAnalysisCache.repository");
    const { createAnalysisCache } = require("../server/lib/recruitment/documentIntelligence/durableAnalysisCache");
    return createAnalysisCache({ store: createDocumentAnalysisStore({ dir, useDb: false }), now });
  }

  async function analyze({ cache, chat, hash = "a".repeat(64), text = ADMIT_TEXT, model = "test-model", title = "Important Notice" }) {
    const { analyzeOfficialDocument } = require("../server/lib/recruitment/documentIntelligence/documentPipeline");
    return analyzeOfficialDocument({
      notice: { title, url: PDF_URL },
      extraction: { text, pages: [{ page_number: 1, text, links: [] }], links: [], documentKind: "text" },
      sourcePdfUrl: PDF_URL,
      documentHash: hash,
      candidateRecruitments: [REC],
      chat,
      model,
      analysisCache: cache,
      referenceYear: 2026
    });
  }

  test("C1+C8. same hash + same versions → cache hit, duplicate PDF makes no AI call", async () => {
    const chat = chatStub("ok");
    const first = await analyze({ cache: freshCache(), chat });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(first.ai.call1.cached).toBe(false);
    const second = await analyze({ cache: freshCache(), chat, title: "Retitled: SSC CGL Admit Card" });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(second.ai.call1.cached).toBe(true);
    expect(second.ai.call2.cached).toBe(true);
    expect(second.facts.verified.exam_date.value).toBe("12/09/2026");
  });

  test("C2. same hash + different prompt version → cache miss", async () => {
    const cache = freshCache();
    await analyze({ cache, chat: chatStub("ok") });
    const di = require("../server/lib/recruitment/documentIntelligence/structuredAi");
    const base = { analysisVersion: di.ANALYSIS_VERSION, promptVersion: di.PROMPT_VERSION, model: "test-model" };
    expect(await cache.lookup({ documentHash: "a".repeat(64), versions: base })).not.toBeNull();
    expect(await freshCache().lookup({ documentHash: "a".repeat(64), versions: { ...base, promptVersion: "di-prompt-next" } })).toBeNull();
    expect(await freshCache().lookup({ documentHash: "a".repeat(64), versions: { ...base, analysisVersion: "document-intelligence-v2" } })).toBeNull();
  });

  test("C3. same hash + different model → cache miss and a new AI run", async () => {
    const chat = chatStub("ok");
    await analyze({ cache: freshCache(), chat, model: "model-a" });
    await analyze({ cache: freshCache(), chat, model: "model-b" });
    expect(chat).toHaveBeenCalledTimes(4);
    await analyze({ cache: freshCache(), chat, model: "model-a" });
    expect(chat).toHaveBeenCalledTimes(4);
  });

  test("C4. process restart (fresh module registry) keeps the cache", async () => {
    const chat = chatStub("ok");
    await analyze({ cache: freshCache(), chat });
    jest.resetModules();
    const again = await analyze({ cache: freshCache(), chat });
    expect(again.ai.call1.cached).toBe(true);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  const CHILD = `
    const path = require("path");
    const [root, dir, mode, hash] = process.argv.slice(2);
    const { createDocumentAnalysisStore } = require(path.join(root, "server/repositories/documentAnalysisCache.repository"));
    const { createAnalysisCache } = require(path.join(root, "server/lib/recruitment/documentIntelligence/durableAnalysisCache"));
    const cache = createAnalysisCache({ store: createDocumentAnalysisStore({ dir, useDb: false }) });
    const versions = { promptVersion: "p1", analysisVersion: "a1", model: "m1" };
    (async () => {
      if (mode === "write") {
        await cache.record({ documentHash: hash, versions, call1: { ok: true, data: { document_type: "RESULT" }, model: "m1" } });
        process.stdout.write("@@OK@@");
      } else {
        const row = await cache.lookup({ documentHash: hash, versions });
        process.stdout.write("@@ROW@@" + JSON.stringify(row));
      }
      process.exit(0);
    })();
  `;

  function runChild(mode, hash) {
    const script = path.join(dir, "child.js");
    fs.writeFileSync(script, CHILD);
    const run = spawnSync(process.execPath, [script, ROOT, dir, mode, hash], { encoding: "utf8", timeout: 60000 });
    return String(run.stdout || "");
  }

  test("C5. the web process reads an analysis written by a separate worker process", async () => {
    const hash = "b".repeat(64);
    expect(runChild("write", hash)).toContain("@@OK@@");
    const row = await freshCache().lookup({ documentHash: hash, versions: { promptVersion: "p1", analysisVersion: "a1", model: "m1" } });
    expect(row.status).toBe("SUCCESS");
    expect(row.call1.data.document_type).toBe("RESULT");
  });

  test("C6. a worker process reads an analysis written by another process", async () => {
    const hash = "c".repeat(64);
    await freshCache().record({
      documentHash: hash,
      versions: { promptVersion: "p1", analysisVersion: "a1", model: "m1" },
      call1: { ok: true, data: { document_type: "ANSWER_KEY" }, model: "m1" }
    });
    const out = runChild("read", hash);
    const row = JSON.parse(out.slice(out.indexOf("@@ROW@@") + 7));
    expect(row.call1.data.document_type).toBe("ANSWER_KEY");
  });

  test("C7. a transient failure never poisons a later successful analysis; retries are bounded", async () => {
    let clock = Date.parse("2026-10-02T10:00:00Z");
    const now = () => clock;
    const failing = chatStub("request_failed");
    const a1 = await analyze({ cache: freshCache(now), chat: failing });
    expect(a1.ai.call2.ok).toBe(false);
    expect(failing).toHaveBeenCalledTimes(2);

    // Inside the backoff window: call 1 reused, call 2 not retried (deterministic facts only).
    const blocked = chatStub("ok");
    const a2 = await analyze({ cache: freshCache(now), chat: blocked });
    expect(blocked).not.toHaveBeenCalled();
    expect(a2.ai.call2.skipped).toBe("cached_failed_transient");

    // After the backoff: call 2 retried and succeeds; success then reused.
    clock += 11 * 60 * 1000;
    const retry = chatStub("ok");
    const a3 = await analyze({ cache: freshCache(now), chat: retry });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(a3.ai.call2.ok).toBe(true);
    const reuse = chatStub("ok");
    const a4 = await analyze({ cache: freshCache(now), chat: reuse });
    expect(reuse).not.toHaveBeenCalled();
    expect(a4.facts.source).toBe("ai");

    // Exhaustion: a permanently failing document stops calling AI.
    const hash = "e".repeat(64);
    const always = chatStub("request_failed");
    for (let i = 0; i < 6; i += 1) {
      await analyze({ cache: freshCache(now), chat: always, hash });
      clock += 24 * 60 * 60 * 1000;
    }
    const call2Attempts = always.mock.calls.filter(([arg]) => arg.name !== "document_classification_identity").length;
    expect(call2Attempts).toBe(3);
  });

  test("C9. a revised document (new hash) triggers a new analysis", async () => {
    const chat = chatStub("ok");
    await analyze({ cache: freshCache(), chat, hash: "1".repeat(64) });
    await analyze({ cache: freshCache(), chat, hash: "2".repeat(64) });
    expect(chat).toHaveBeenCalledTimes(4);
  });

  test("C10. cache rows hold no secrets and permanent rejections are not retried", async () => {
    process.env.OPENAI_API_KEY_TEST_SENTINEL = "sk-should-never-be-stored";
    const rejected = jest.fn(async () => ({ ok: false, error: "http_error", httpStatus: 400, model: "test-model" }));
    await analyze({ cache: freshCache(), chat: rejected, hash: "f".repeat(64) });
    expect(rejected).toHaveBeenCalledTimes(2);
    await analyze({ cache: freshCache(), chat: rejected, hash: "f".repeat(64) });
    expect(rejected).toHaveBeenCalledTimes(2);
    const raw = fs.readFileSync(path.join(dir, "document-analysis-cache.json"), "utf8");
    expect(raw).not.toMatch(/sk-|authorization|bearer/i);
    expect(JSON.parse(raw)[0].status).toBe("FAILED_PERMANENT");
    delete process.env.OPENAI_API_KEY_TEST_SENTINEL;
  });

  test("C11. the default cache is disabled under NODE_ENV=test unless a directory is configured", () => {
    const { getDefaultAnalysisCache } = require("../server/lib/recruitment/documentIntelligence/analysisCache");
    const prev = process.env.DOCUMENT_ANALYSIS_CACHE_DIR;
    delete process.env.DOCUMENT_ANALYSIS_CACHE_DIR;
    expect(getDefaultAnalysisCache()).toBeNull();
    if (prev !== undefined) process.env.DOCUMENT_ANALYSIS_CACHE_DIR = prev;
  });
});
