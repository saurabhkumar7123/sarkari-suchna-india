"use strict";

/**
 * Manual Publish (generatePage) hardening — Fix 1 (fail closed when a supplied draft cannot be
 * loaded / validated) and Fix 2 (the draft's stored recruitment binding is authoritative).
 * Everything is mocked: no MySQL, no file writes, nothing is published. "Side effects" below
 * means: DB transaction, page insert/update, HTML write, draft mark-published, page linkage,
 * recruitment creation, lifecycle finalize.
 */

jest.mock("../server/config/db", () => ({ getConnection: jest.fn(), query: jest.fn() }));
jest.mock("../server/repositories/page.repository", () => ({
  findActiveIdBySlug: jest.fn(),
  findPublicRowBySlug: jest.fn(),
  getUniqueSlug: jest.fn(async (s) => s),
  updatePageBySlug: jest.fn(async () => ({ affectedRows: 1 })),
  selectIdBySlug: jest.fn(),
  insertPage: jest.fn(async () => 501)
}));
jest.mock("../generator/pipeline/generatePage", () => ({
  createSlug: jest.fn((t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-")),
  buildJobHtml: jest.fn(async ({ text }) => `<html>${text}</html>`),
  writeJobHtmlFile: jest.fn(async () => {}),
  stageJobHtmlFile: jest.fn(async (slug) => ({ slug, tempPath: `.${slug}.tmp`, finalPath: `${slug}.html`, sha256: "0".repeat(64) })),
  commitStagedJobHtmlFile: jest.fn(async () => {}),
  discardStagedJobHtmlFile: jest.fn(async () => {}),
  removeOldJobFile: jest.fn(async () => {})
}));
jest.mock("../server/services/cache.services", () => ({ invalidatePageCaches: jest.fn(async () => {}) }));
jest.mock("../server/lib/sitemapGenerator", () => ({ writeSitemapFile: jest.fn(async () => {}) }));
jest.mock("../server/lib/generatorActivity", () => ({
  logGeneratorActivity: jest.fn(async () => {}),
  formatPageTarget: jest.fn((s) => s)
}));
jest.mock("../server/lib/relatedJobsEmbed", () => ({ embedRelatedJobsInJobHtml: jest.fn((h) => h) }));
jest.mock("../server/services/relatedPages.service", () => ({ getRelatedPagesForSlug: jest.fn(async () => []) }));
jest.mock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../server/config/recruitmentLifecycle", () => ({
  isRecruitmentEditorialAttachmentEnabled: jest.fn(() => true)
}));
jest.mock("../server/services/generatorDraft.service", () => {
  const getDraftById = jest.fn();
  return {
    getDraftById,
    lockDraftForUpdate: jest.fn(async (_conn, id) => getDraftById(id)),
    markDraftPublishedInTransaction: jest.fn(async () => true)
  };
});
jest.mock("../server/services/recruitmentPageLink.service", () => ({
  resolveCanonicalPublicPage: jest.fn(async () => ({ status: "none", page: null, pages: [] })),
  findTrashedRecruitmentPages: jest.fn(async () => []),
  linkPage: jest.fn(async () => ({}))
}));
jest.mock("../server/lib/postPublishRecruitmentLink", () => ({
  runPostPublishRecruitmentLink: jest.fn(async () => ({ linked: false }))
}));
jest.mock("../server/services/recruitmentLifecycle.service", () => ({ createHumanApprovedRecruitment: jest.fn() }));
jest.mock("../server/services/recruitmentEvent.service", () => ({
  getRecruitmentEvent: jest.fn(async () => null),
  listRecruitmentEvents: jest.fn(async () => ({ data: [] }))
}));
jest.mock("../server/services/smallBox.service", () => ({
  parseSmallBoxSlot: jest.fn(() => ({ ok: true, value: null })),
  assignSmallBoxSlot: jest.fn(async () => {})
}));
jest.mock("../server/lib/recruitment/lifecycleAtomicPublish", () => ({
  ...jest.requireActual("../server/lib/recruitment/lifecycleAtomicPublish"),
  finalizeLifecyclePublish: jest.fn(async () => ({ ok: true, draft: { skipped: false } }))
}));
jest.mock("../server/services/recruitmentPublishTransaction.service", () => require("./helpers/publishTransactionFake").create());
jest.mock("../server/services/recruitmentReview.service", () => ({
  listReviewItemsForDraft: jest.fn(async () => []),
  listReviewItemsForPage: jest.fn(async () => []),
  listRejectedReviewEvidence: jest.fn(async () => [])
}));
jest.mock("../server/lib/recruitment/templateBuilder/publishGate", () => {
  const actual = jest.requireActual("../server/lib/recruitment/templateBuilder/publishGate");
  return {
    ...actual,
    evaluateTemplateDraftPublishGate: jest.fn((row) => actual.evaluateTemplateDraftPublishGate(row))
  };
});

const db = require("../server/config/db");
const pageRepository = require("../server/repositories/page.repository");
const pipeline = require("../generator/pipeline/generatePage");
const generatorDraftService = require("../server/services/generatorDraft.service");
const recruitmentPageLinkService = require("../server/services/recruitmentPageLink.service");
const { runPostPublishRecruitmentLink } = require("../server/lib/postPublishRecruitmentLink");
const recruitmentLifecycleService = require("../server/services/recruitmentLifecycle.service");
const recruitmentEventService = require("../server/services/recruitmentEvent.service");
const { finalizeLifecyclePublish } = require("../server/lib/recruitment/lifecycleAtomicPublish");
const publishGate = require("../server/lib/recruitment/templateBuilder/publishGate");
const publishTransaction = require("../server/services/recruitmentPublishTransaction.service");
const { generatePage } = require("../server/controllers/admin/generator.controller");
const { evaluateDraftForPublish } = require("../server/lib/recruitment/publishDraftGuard");
const { getAutomationFlags, isAutoPublishBlocked } = require("../server/config/automationFlags");

const BODY =
  "[Section: Short Information]\nStaff Selection Commission has released a recruitment notification.\n\n[Section: Important Dates]\nLast Date to Apply : 30.11.2026";

let conn;

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => ((res.statusCode = c), res));
  res.json = jest.fn((b) => ((res.body = b), res));
  return res;
}

function body(extra = {}) {
  return {
    title: "SSC CHSL 2026 Notification",
    status: "latest job",
    category: "",
    post_name: "",
    total_posts: "",
    advertisement_no: "",
    content: BODY,
    text: BODY,
    pageUrl: "ssc-chsl-2026",
    smallBoxSlot: null,
    badges: [],
    generatorDraftId: 77,
    ...extra
  };
}

const rules = [
  { key: "application_last_date", label: "Last date", requirement: "required", requiredGroup: null, enabled: true }
];
function field(state, extra = {}) {
  const actions = { verified: "verify", manually_corrected: "set", exception: "exception" };
  return {
    key: "application_last_date",
    label: "Last date",
    type: "date",
    requirement: "required",
    requiredGroup: null,
    enabled: true,
    state,
    value: "30.11.2026",
    page: 1,
    evidence: "Last Date to Apply : 30.11.2026",
    typeErrors: [],
    correction: actions[state] ? { action: actions[state], by: "reviewer", at: "2026-10-18T05:00:00.000Z" } : null,
    ...extra
  };
}
function te(extra = {}) {
  return {
    runId: 9,
    rules,
    fields: [field("verified")],
    classification: { family: "NEW_RECRUITMENT" },
    matching: { status: "confirmed_new_by_human", blocksPublication: false },
    extraction: { reliable: true },
    ...extra
  };
}
function templateDraft(extra = {}, teExtra = {}) {
  return {
    id: 77,
    status: "draft",
    recruitment_id: null,
    recruitment_event_id: null,
    payload: { title: "SSC CHSL 2026", data: BODY, origin: "template_builder", templateExtraction: te(teExtra) },
    ...extra
  };
}
function plainDraft(extra = {}) {
  return {
    id: 77,
    status: "draft",
    recruitment_id: null,
    recruitment_event_id: null,
    payload: { title: "Manual", data: BODY },
    ...extra
  };
}

async function run(b) {
  const res = mockRes();
  await generatePage({ body: b, headers: { "content-type": "application/json" }, user: { username: "t" } }, res);
  return res;
}

function expectNoSideEffects() {
  expect(db.getConnection).not.toHaveBeenCalled();
  expectNoWrites();
}

function expectNoWrites() {
  expect(pageRepository.insertPage).not.toHaveBeenCalled();
  expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  expect(pipeline.writeJobHtmlFile).not.toHaveBeenCalled();
  expect(pipeline.stageJobHtmlFile).not.toHaveBeenCalled();
  expect(pipeline.commitStagedJobHtmlFile).not.toHaveBeenCalled();
  expect(generatorDraftService.markDraftPublishedInTransaction).not.toHaveBeenCalled();
  expect(recruitmentPageLinkService.linkPage).not.toHaveBeenCalled();
  expect(runPostPublishRecruitmentLink).not.toHaveBeenCalled();
  expect(recruitmentLifecycleService.createHumanApprovedRecruitment).not.toHaveBeenCalled();
  expect(finalizeLifecyclePublish).not.toHaveBeenCalled();
  if (conn) expect(conn.commit).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  conn = {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    query: jest.fn(async () => [[]])
  };
  db.getConnection.mockResolvedValue(conn);
  pipeline.writeJobHtmlFile.mockImplementation(async () => {});
});

/** The last step before COMMIT is staging the HTML; failing it stops a valid publish before commit. */
function stopBeforeCommit(message = "test stop: no file write") {
  pipeline.stageJobHtmlFile.mockRejectedValueOnce(new Error(message));
}

/* ------------------------------------------------------------------ */
/* Fix 1 — fail closed                                                  */
/* ------------------------------------------------------------------ */

describe("Fix 1: a supplied draft that cannot be loaded or validated blocks publishing", () => {
  test("missing draft (service 404) → 404, no side effects", async () => {
    generatorDraftService.getDraftById.mockRejectedValue(Object.assign(new Error("Draft not found"), { statusCode: 404 }));
    const res = await run(body());
    expect(res.statusCode).toBe(404);
    expect(res.body.code).toBe("draft_not_found");
    expectNoSideEffects();
  });

  test("missing draft (null row) → 404, no side effects", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(null);
    const res = await run(body());
    expect(res.statusCode).toBe(404);
    expectNoSideEffects();
  });

  test("database failure while loading the draft → 500, no side effects", async () => {
    generatorDraftService.getDraftById.mockRejectedValue(new Error("ECONNRESET"));
    const res = await run(body());
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe("draft_load_failed");
    expect(JSON.stringify(res.body)).not.toMatch(/ECONNRESET/);
    expectNoSideEffects();
  });

  test("draft storage unavailable (503) → 503, no side effects", async () => {
    generatorDraftService.getDraftById.mockRejectedValue(Object.assign(new Error("table missing"), { statusCode: 503 }));
    const res = await run(body());
    expect(res.statusCode).toBe(503);
    expectNoSideEffects();
  });

  test("malformed stored JSON payload → 422, no side effects", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(plainDraft({ payload: {}, payloadInvalid: true }));
    const res = await run(body());
    expect(res.statusCode).toBe(422);
    expect(res.body.code).toBe("draft_payload_unreadable");
    expectNoSideEffects();
  });

  test("template-origin draft whose field states are gone → 409, no side effects", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(
      plainDraft({ payload: { title: "x", data: BODY, origin: "template_builder" } })
    );
    const res = await run(body());
    expect(res.statusCode).toBe(409);
    expect(res.body.blocks.map((b) => b.code)).toEqual(["TEMPLATE_STATE_MISSING"]);
    expectNoSideEffects();
  });

  test.each([
    ["templateExtraction is not an object", { templateExtraction: "verified" }, "TEMPLATE_STATE_MISSING"],
    ["rules without enabled/requirement", { templateExtraction: te({ rules: [{ key: "application_last_date" }] }) }, "TEMPLATE_STATE_INVALID"],
    ["unknown field state", { templateExtraction: te({ fields: [field("all_good")] }) }, "TEMPLATE_STATE_INVALID"],
    ["verified without reviewer record", { templateExtraction: te({ fields: [field("verified", { correction: null })] }) }, "TEMPLATE_STATE_INVALID"],
    ["extraction reliability missing", { templateExtraction: te({ extraction: undefined }) }, "TEMPLATE_STATE_INVALID"],
    ["matching state missing", { templateExtraction: te({ matching: undefined }) }, "TEMPLATE_STATE_INVALID"],
    ["no required rules", { templateExtraction: te({ rules: [{ ...rules[0], requirement: "optional" }] }) }, "TEMPLATE_STATE_INVALID"]
  ])("missing / malformed metadata (%s) is never 'all checks passed'", async (_label, payloadExtra, code) => {
    generatorDraftService.getDraftById.mockResolvedValue(
      plainDraft({ payload: { title: "x", data: BODY, origin: "template_builder", ...payloadExtra } })
    );
    const res = await run(body());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("template_validation_blocks_publish");
    expect(res.body.blocks.map((b) => b.code)).toContain(code);
    expectNoSideEffects();
  });

  test("gate exception → 500, no side effects", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(templateDraft());
    publishGate.evaluateTemplateDraftPublishGate.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const res = await run(body());
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe("draft_validation_failed");
    expectNoSideEffects();
  });

  test("invalid generatorDraftId → 400, no side effects", async () => {
    const res = await run(body({ generatorDraftId: "77abc" }));
    expect(res.statusCode).toBe(400);
    expect(generatorDraftService.getDraftById).not.toHaveBeenCalled();
    expectNoSideEffects();
  });

  test("draft deleted between the first check and the locked re-check → 404 and rollback", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(templateDraft());
    generatorDraftService.lockDraftForUpdate.mockResolvedValueOnce(null);
    const res = await run(body());
    expect(res.statusCode).toBe(404);
    expect(conn.rollback).toHaveBeenCalled();
    expectNoWrites();
  });

  test("a correction committed before the lock (now unresolved) → 409 and rollback", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(templateDraft());
    generatorDraftService.lockDraftForUpdate.mockResolvedValueOnce(
      templateDraft({}, { fields: [field("extracted")] })
    );
    const res = await run(body());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("template_validation_blocks_publish");
    expect(conn.rollback).toHaveBeenCalled();
    expectNoWrites();
  });

  test("locked re-check throws (DB error) → 500 and rollback", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(templateDraft());
    generatorDraftService.lockDraftForUpdate.mockRejectedValueOnce(new Error("lock wait timeout"));
    const res = await run(body());
    expect(res.statusCode).toBe(500);
    expect(conn.rollback).toHaveBeenCalled();
    expectNoWrites();
  });

  test("draft no longer open at mark time → 409, rollback before any HTML write", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(templateDraft());
    generatorDraftService.markDraftPublishedInTransaction.mockResolvedValueOnce(false);
    const res = await run(body());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_changed_during_publish");
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
    expect(pipeline.writeJobHtmlFile).not.toHaveBeenCalled();
    expect(pipeline.stageJobHtmlFile).not.toHaveBeenCalled();
    expect(pipeline.commitStagedJobHtmlFile).not.toHaveBeenCalled();
    expect(finalizeLifecyclePublish).not.toHaveBeenCalled();
  });

  test("valid draft follows the guarded path: locked re-check + mark inside the transaction (stopped before commit)", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(templateDraft());
    stopBeforeCommit();
    const res = await run(body());
    expect(res.statusCode).toBe(500);
    expect(generatorDraftService.lockDraftForUpdate).toHaveBeenCalledWith(conn, 77);
    expect(generatorDraftService.markDraftPublishedInTransaction).toHaveBeenCalledWith(
      conn,
      77,
      expect.objectContaining({ publishedSlug: "ssc-chsl-2026", publishedPageId: 501 })
    );
    const lockOrder = generatorDraftService.lockDraftForUpdate.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(pageRepository.insertPage.mock.invocationCallOrder[0]);
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
    expect(finalizeLifecyclePublish).not.toHaveBeenCalled();
  });

  test("a new page without a draft is refused (409), nothing written", async () => {
    const res = await run(body({ generatorDraftId: undefined }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_required_for_new_page");
    expect(generatorDraftService.getDraftById).not.toHaveBeenCalled();
    expect(db.getConnection).not.toHaveBeenCalled();
    expect(pageRepository.insertPage).not.toHaveBeenCalled();
  });

  test("direct edit of a live page without a draft keeps the existing path (slug + page id)", async () => {
    pageRepository.findActiveIdBySlug.mockResolvedValueOnce({ id: 600 });
    pageRepository.findPublicRowBySlug.mockResolvedValueOnce({ id: 600, slug: "ssc-chsl-2026", recruitment_id: null });
    pageRepository.selectIdBySlug.mockResolvedValueOnce(600);
    stopBeforeCommit("test stop");
    const res = await run(body({ generatorDraftId: undefined, oldSlug: "ssc-chsl-2026", id: "600" }));
    expect(generatorDraftService.getDraftById).not.toHaveBeenCalled();
    expect(generatorDraftService.lockDraftForUpdate).not.toHaveBeenCalled();
    expect(pageRepository.updatePageBySlug).toHaveBeenCalled();
    expect(pageRepository.insertPage).not.toHaveBeenCalled();
    expect(pipeline.stageJobHtmlFile).toHaveBeenCalled();
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe("page_html_stage_failed");
  });

  test("direct edit without the page id is refused (409), nothing written", async () => {
    const res = await run(body({ generatorDraftId: undefined, oldSlug: "ssc-chsl-2026" }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("page_id_required");
    expect(db.getConnection).not.toHaveBeenCalled();
    expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ */
/* Fix 2 — canonical recruitment binding                                */
/* ------------------------------------------------------------------ */

describe("Fix 2: a publish request cannot override the draft's recruitment binding", () => {
  test("template draft bound to A, request names B → 409, no side effects, draft untouched", async () => {
    const row = templateDraft({ recruitment_id: 41 }, { classification: { family: "ADMIT_CARD" }, matching: { status: "resolved_by_human" } });
    const snapshot = JSON.stringify(row);
    generatorDraftService.getDraftById.mockResolvedValue(row);
    const res = await run(body({ recruitment_id: 42 }));
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "recruitment_binding_mismatch", draftRecruitmentId: 41, requestedRecruitmentId: 42 });
    expectNoSideEffects();
    expect(JSON.stringify(row)).toBe(snapshot);
  });

  test("plain draft bound to A, request names B → 409 (applies to every draft)", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 41 }));
    const res = await run(body({ recruitment_id: 42 }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("recruitment_binding_mismatch");
    expectNoSideEffects();
  });

  test("unbound draft, request names A → 409, no side effects", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(plainDraft());
    const res = await run(body({ recruitment_id: 41 }));
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "recruitment_binding_mismatch", draftRecruitmentId: null });
    expectNoSideEffects();
  });

  test("request event differs from the draft's event → 409", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 41, recruitment_event_id: 90 }));
    const res = await run(body({ recruitment_id: 41, recruitment_event_id: 91 }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("recruitment_event_binding_mismatch");
    expectNoSideEffects();
  });

  test("unresolved template stage update: blocked even with a recruitment id and confirmRecruitmentIdentity", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(
      templateDraft({}, {
        classification: { family: "ADMIT_CARD" },
        matching: { status: "unresolved", blocksPublication: true, message: "uncertain" }
      })
    );
    const res = await run(body({ recruitment_id: 41, confirmRecruitmentIdentity: true }));
    expect(res.statusCode).toBe(409);
    expect(res.body.blocks.map((b) => b.code)).toContain("RECRUITMENT_MATCH_UNRESOLVED");
    expectNoSideEffects();
  });

  test("payload mergeContext cannot bind a template draft (column is authoritative)", () => {
    const row = templateDraft();
    row.payload.mergeContext = { recruitment: { id: 99 } };
    const check = evaluateDraftForPublish({ draftRow: row, draftId: 77 });
    expect(check).toMatchObject({ ok: true, recruitmentId: null });
    const forged = evaluateDraftForPublish({ draftRow: row, draftId: 77, requestRecruitmentId: 99 });
    expect(forged).toMatchObject({ ok: false, code: "recruitment_binding_mismatch" });
  });

  test("binding changed between the first check and the locked re-check → 409 and rollback", async () => {
    const event90 = { id: 90, recruitment_id: 41, event_type: "notification", status: "pending", sequence_order: 10 };
    recruitmentEventService.getRecruitmentEvent.mockResolvedValue(event90);
    recruitmentEventService.listRecruitmentEvents.mockResolvedValue({ data: [event90] });
    generatorDraftService.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 41, recruitment_event_id: 90 }));
    generatorDraftService.lockDraftForUpdate.mockResolvedValueOnce(plainDraft({ recruitment_id: 42, recruitment_event_id: 90 }));
    const res = await run(body());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_changed_during_publish");
    expect(conn.rollback).toHaveBeenCalled();
    expectNoWrites();
  });

  test("new-vacancy template draft (confirmed new, unbound) passes the guards (stopped before commit)", async () => {
    generatorDraftService.getDraftById.mockResolvedValue(templateDraft());
    stopBeforeCommit("test stop");
    const res = await run(body({ confirmRecruitmentIdentity: true }));
    expect(res.statusCode).toBe(500);
    expect(generatorDraftService.markDraftPublishedInTransaction).toHaveBeenCalled();
    expect(recruitmentPageLinkService.resolveCanonicalPublicPage).not.toHaveBeenCalled();
  });

  test("mock-only: gate, page guard, post-publish link and finalize all use the draft's canonical recruitment", async () => {
    // Fully mocked (no DB, no file system); verifies argument wiring only.
    generatorDraftService.getDraftById.mockResolvedValue(
      templateDraft({ recruitment_id: 41, recruitment_event_id: 90 }, { classification: { family: "NEW_RECRUITMENT" }, matching: { status: "resolved_by_human" } })
    );
    // Bound event #90 of recruitment #41 (the request's event_type must equal its stored type).
    const event90 = { id: 90, recruitment_id: 41, event_type: "notification", status: "pending", sequence_order: 10 };
    recruitmentEventService.getRecruitmentEvent.mockResolvedValue(event90);
    recruitmentEventService.listRecruitmentEvents.mockResolvedValue({ data: [event90] });
    conn.query.mockImplementation(async (sql) => (/FROM recruitment_events/.test(sql) ? [[event90]] : [[]]));
    const res = await run(body({ recruitment_id: "41", recruitment_event_id: 90, event_type: "notification" }));
    expect(res.statusCode).toBe(200);
    expect(recruitmentPageLinkService.resolveCanonicalPublicPage).toHaveBeenCalledWith(41);
    expect(runPostPublishRecruitmentLink.mock.calls[0][0].body).toEqual({
      generatorDraftId: 77,
      recruitment_id: 41,
      recruitment_event_id: 90
    });
    expect(finalizeLifecyclePublish).toHaveBeenCalledWith(
      expect.objectContaining({ generatorDraftId: 77, draftMarkedInTransaction: true, recruitmentId: 41, recruitmentEventId: 90 })
    );
    const markOrder = generatorDraftService.markDraftPublishedInTransaction.mock.invocationCallOrder[0];
    expect(markOrder).toBeLessThan(conn.commit.mock.invocationCallOrder[0]);
    expect(markOrder).toBeLessThan(pipeline.stageJobHtmlFile.mock.invocationCallOrder[0]);
    // Stage + linkage are applied in the same transaction, before COMMIT.
    expect(publishTransaction.applyLifecycleInTransaction).toHaveBeenCalledWith(conn, expect.objectContaining({ recruitmentId: 41, recruitmentEventId: 90, pageId: 501 }));
    expect(publishTransaction.applyLifecycleInTransaction.mock.invocationCallOrder[0]).toBeLessThan(conn.commit.mock.invocationCallOrder[0]);
    // HTML is staged before COMMIT and only made live after it.
    expect(pipeline.stageJobHtmlFile.mock.invocationCallOrder[0]).toBeLessThan(conn.commit.mock.invocationCallOrder[0]);
    expect(conn.commit.mock.invocationCallOrder[0]).toBeLessThan(pipeline.commitStagedJobHtmlFile.mock.invocationCallOrder[0]);
  });
});

describe("automation stays off", () => {
  test("Auto-Publish remains disabled and hard-locked", () => {
    expect(getAutomationFlags().AUTO_PUBLISH_ENABLED).toBe(false);
    expect(isAutoPublishBlocked()).toBe(true);
  });
});
