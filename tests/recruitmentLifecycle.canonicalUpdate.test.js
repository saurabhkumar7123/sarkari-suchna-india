"use strict";

/**
 * Canonical Recruitment lifecycle: a later stage (admit card, answer key, result, final result,
 * corrigendum) updates the existing canonical page field by field — Important Dates, Important
 * Links, Important Instructions — and never creates a second recruitment, a second page or a
 * permanent stage section. DB / filesystem / services are mocked.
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
jest.mock("../server/lib/generatorActivity", () => ({ logGeneratorActivity: jest.fn(async () => {}), formatPageTarget: jest.fn((s) => s) }));
jest.mock("../server/lib/relatedJobsEmbed", () => ({ embedRelatedJobsInJobHtml: jest.fn((h) => h) }));
jest.mock("../server/services/relatedPages.service", () => ({ getRelatedPagesForSlug: jest.fn(async () => []) }));
jest.mock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../server/config/recruitmentLifecycle", () => ({ isRecruitmentEditorialAttachmentEnabled: jest.fn(() => false) }));
jest.mock("../server/services/generatorDraft.service", () => {
  const getDraftById = jest.fn();
  return {
    getDraftById,
    lockDraftForUpdate: jest.fn(async (_conn, id) => getDraftById(id)),
    markDraftPublishedInTransaction: jest.fn(async () => true)
  };
});
jest.mock("../server/services/recruitmentPageLink.service", () => ({ resolveCanonicalPublicPage: jest.fn(), linkPage: jest.fn() }));
jest.mock("../server/lib/postPublishRecruitmentLink", () => ({ runPostPublishRecruitmentLink: jest.fn(async () => ({ linked: false })) }));
jest.mock("../server/services/recruitmentLifecycle.service", () => ({
  createHumanApprovedRecruitment: jest.fn(async () => ({ created: true, recruitment: { id: 900 } }))
}));
jest.mock("../server/lib/recruitment/lifecycleAtomicPublish", () => ({
  ...jest.requireActual("../server/lib/recruitment/lifecycleAtomicPublish"),
  finalizeLifecyclePublish: jest.fn(async () => ({ ok: true, draft: { skipped: false } }))
}));
jest.mock("../server/services/recruitmentEvent.service", () => ({ getRecruitmentEvent: jest.fn(), listRecruitmentEvents: jest.fn() }));
jest.mock("../server/services/recruitmentReview.service", () => ({
  listReviewItemsForDraft: jest.fn(async () => []),
  listReviewItemsForPage: jest.fn(async () => []),
  listRejectedReviewEvidence: jest.fn(async () => [])
}));
jest.mock("../server/services/recruitmentCandidateLookup.service", () => ({ lookupRecruitmentCandidatesByIdentity: jest.fn(async () => []) }));
jest.mock("../server/services/smallBox.service", () => ({
  parseSmallBoxSlot: jest.fn(() => ({ ok: true, value: null })),
  assignSmallBoxSlot: jest.fn(async () => {})
}));
jest.mock("../server/services/recruitmentPublishTransaction.service", () => require("./helpers/publishTransactionFake").create());

const fs = require("fs");
const path = require("path");
const db = require("../server/config/db");
const pageRepository = require("../server/repositories/page.repository");
const pipeline = require("../generator/pipeline/generatePage");
const generatorDraftService = require("../server/services/generatorDraft.service");
const recruitmentPageLinkService = require("../server/services/recruitmentPageLink.service");
const recruitmentEventService = require("../server/services/recruitmentEvent.service");
const recruitmentReviewService = require("../server/services/recruitmentReview.service");
const recruitmentLifecycleService = require("../server/services/recruitmentLifecycle.service");
const candidateLookup = require("../server/services/recruitmentCandidateLookup.service");
const { isRecruitmentEditorialAttachmentEnabled } = require("../server/config/recruitmentLifecycle");
const { finalizeLifecyclePublish } = require("../server/lib/recruitment/lifecycleAtomicPublish");
const { generatePage } = require("../server/controllers/admin/generator.controller");
const { resolveCombinedPublishContent, combineForUpdate } = require("../server/lib/recruitment/combinedPublishContent");
const { analyzeCombinedDates } = require("../server/lib/recruitment/dateConflicts");
const { parsePublisherDocument } = require("../server/lib/recruitment/preparationPipeline/structuredNormalizeMerge");
const { NOT_EXTRACTED } = require("../server/lib/recruitment/documentIntelligence/draftRenderer");
const { getAutomationFlags, isAutoPublishBlocked, isAutomationDormant, canDeliverTelegram } = require("../server/config/automationFlags");
const { PAID_AI_HARD_LOCKED } = require("../server/lib/recruitment/documentIntelligence/aiProvider");

const SLUG = "upsc-ese-2026";
const NOTIFICATION = `[Section: Short Information]
UPSC Engineering Services Examination 2026 — 120 posts.

[Section: Important Dates]
Application Start Date : 01 January 2027
Last Date to Apply : 10 January 2027
Exam Date : 15 March 2027

[Section: Application Fee]
General / OBC : 200
SC / ST : 0

[Section: Age Limit]
Minimum : 21 Years

[Section: Vacancy Details]
Total Posts : 120
UR : 50

[Section: Eligibility]
B.E. / B.Tech in Engineering.

[Section: Important Links]
Apply Online=https://upsc.gov.in/apply
Official Notification=https://upsc.gov.in/ese-2026.pdf`;

const ADMIT_CARD = `[Section: Short Information]
UPSC has released the ESE 2026 admit card.

[Section: Important Dates]
Admit Card : 22 April 2027
Exam Date : 15 March 2027

[Section: Admit Card Details]
Exam Date : ${NOT_EXTRACTED}
Exam Shift / Time : 9:00 AM to 12:00 PM

[Section: Vacancy Details]
Total Posts : 999

[Section: Important Links]
Admit Card=https://upsc.gov.in/ese-admit.pdf`;

function combine(updateText, eventType, existingText = NOTIFICATION) {
  return resolveCombinedPublishContent({
    draftRow: { id: 9, status: "draft", recruitment_id: 5, recruitment_event_id: 50, payload: { data: updateText } },
    recruitmentId: 5,
    eventType,
    resolution: { status: "unique", page: { id: 77, slug: SLUG } },
    oldSlug: SLUG,
    existingPage: { id: 77, raw_text: existingText },
    text: updateText,
    fields: {}
  });
}

function sectionTitles(text) {
  return [...String(text).matchAll(/\[Section:\s*([^\]]+)\]/g)].map((m) => m[1].trim());
}

function sectionBody(text, identity) {
  const s = parsePublisherDocument(text).map.get(identity);
  return s ? s.body : null;
}

/** Every notification section is still present with its rows (a stage update only adds). */
function expectNotificationPreserved(text) {
  for (const identity of ["short_information", "application_fee", "age_limit", "vacancy", "eligibility"]) {
    expect(sectionBody(text, identity)).toBe(sectionBody(NOTIFICATION, identity));
  }
  for (const row of ["Application Start Date : 01 January 2027", "Last Date to Apply : 10 January 2027", "Exam Date : 15 March 2027"]) {
    expect(sectionBody(text, "important_dates")).toContain(row);
  }
  for (const row of ["Apply Online=https://upsc.gov.in/apply", "Official Notification=https://upsc.gov.in/ese-2026.pdf"]) {
    expect(sectionBody(text, "important_links")).toContain(row);
  }
}

describe("later stages update the canonical page field by field", () => {
  test("Admit Card → Important Date + Important Link on the existing page; no Admit Card section", () => {
    const out = combine(ADMIT_CARD, "admit_card");
    expect(out.applied).toBe(true);
    expect(sectionBody(out.text, "important_dates")).toContain("Admit Card : 22 April 2027");
    expect(sectionBody(out.text, "important_links")).toContain("Admit Card=https://upsc.gov.in/ese-admit.pdf");
    expect(sectionTitles(out.text)).not.toContain("Admit Card Details");
    expect(out.sectionDiff.added).not.toContain("Admit Card Details");
    expect(sectionBody(out.text, "important_instructions")).toBe("Exam Shift / Time : 9:00 AM to 12:00 PM");
    expectNotificationPreserved(out.text);
    expect((out.text.match(/Exam Date : 15 March 2027/g) || []).length).toBe(1);
    expect(out.dateConflictGate.allowed).toBe(true);
    expect(out.linkGate.allowed).toBe(true);
  });

  test("Admit Card change proposal lists only what is added, with the stage and the folded section", () => {
    const { changeProposal: p } = combine(ADMIT_CARD, "admit_card");
    expect(p).toMatchObject({ mode: "field_merge", eventType: "admit_card" });
    expect(p.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ section: "Important Dates", label: "Admit Card", change: "add", proposed: "22 April 2027" }),
        expect.objectContaining({ section: "Important Links", label: "Admit Card", change: "add", proposed: "https://upsc.gov.in/ese-admit.pdf" })
      ])
    );
    expect(p.fields.filter((f) => f.change === "modify")).toEqual([]);
    expect(p.sections).toEqual(
      expect.arrayContaining([expect.objectContaining({ identity: "admit_card", change: "merged_into_existing_sections", droppedPlaceholders: 1 })])
    );
  });

  test.each([
    ["answer_key", "[Section: Answer Key Details]\nAnswer Key Type : Provisional\n\n[Section: Important Dates]\nAnswer Key : 05 May 2027\n\n[Section: Important Links]\nDownload Answer Key=https://upsc.gov.in/ese-key.pdf", "Answer Key Details", "Answer Key : 05 May 2027", "Download Answer Key=https://upsc.gov.in/ese-key.pdf"],
    ["result", "[Section: Result Details]\nCut Off : 512 marks\n\n[Section: Important Dates]\nResult Declared : 10 June 2027\n\n[Section: Important Links]\nResult=https://upsc.gov.in/ese-result.pdf", "Result Details", "Result Declared : 10 June 2027", "Result=https://upsc.gov.in/ese-result.pdf"],
    ["final_result", "[Section: Result Details]\nSelected Candidates : 118\n\n[Section: Important Dates]\nFinal Result : 20 August 2027\n\n[Section: Important Links]\nFinal Result=https://upsc.gov.in/ese-final.pdf", "Result Details", "Final Result : 20 August 2027", "Final Result=https://upsc.gov.in/ese-final.pdf"]
  ])("%s → same canonical page, dated/link rows merged, no stage section", (eventType, update, stageTitle, dateRow, linkRow) => {
    const out = combine(update, eventType);
    expect(out.canonicalPageId).toBe(77);
    expect(sectionTitles(out.text)).not.toContain(stageTitle);
    expect(sectionBody(out.text, "important_dates")).toContain(dateRow);
    expect(sectionBody(out.text, "important_links")).toContain(linkRow);
    expectNotificationPreserved(out.text);
  });

  test("the whole lifecycle in sequence keeps one page, every stage row and every notification field", () => {
    let page = NOTIFICATION;
    for (const [type, update] of [
      ["admit_card", ADMIT_CARD],
      ["answer_key", "[Section: Important Dates]\nAnswer Key : 05 May 2027\n\n[Section: Important Links]\nAnswer Key=https://upsc.gov.in/ese-key.pdf"],
      ["result", "[Section: Important Dates]\nResult Declared : 10 June 2027\n\n[Section: Important Links]\nResult=https://upsc.gov.in/ese-result.pdf"]
    ]) {
      page = combine(update, type, page).text;
    }
    expectNotificationPreserved(page);
    const dates = sectionBody(page, "important_dates");
    expect(dates).toContain("Admit Card : 22 April 2027");
    expect(dates).toContain("Answer Key : 05 May 2027");
    expect(dates).toContain("Result Declared : 10 June 2027");
    expect(sectionTitles(page).filter((t) => /admit card|answer key|result/i.test(t))).toEqual([]);
  });

  test("a downstream stage never replaces Short Information or unrelated sections", () => {
    const out = combine(ADMIT_CARD, "admit_card");
    expect(sectionBody(out.text, "short_information")).toBe(sectionBody(NOTIFICATION, "short_information"));
    expect(sectionBody(out.text, "vacancy")).toBe("Total Posts : 120\nUR : 50");
  });

  test("Important Instructions: published lines stay, new lines are appended once", () => {
    const existing = `${NOTIFICATION}\n\n[Section: Important Instructions]\nKeep your registration number safe.`;
    const update = "[Section: Important Instructions]\nCarry a photo ID.\nKeep your registration number safe.";
    const out = combine(update, "admit_card", existing);
    expect(sectionBody(out.text, "important_instructions")).toBe("Keep your registration number safe.\nCarry a photo ID.");
  });
});

describe("duplicates, corrections and unverified values", () => {
  test("the same stage notice twice adds nothing the second time", () => {
    const once = combine(ADMIT_CARD, "admit_card").text;
    const twice = combine(ADMIT_CARD, "admit_card", once);
    expect(twice.text).toBe(once);
    expect(twice.sectionDiff.hasChanges).toBe(false);
  });

  test("a known URL under another label (or with www / trailing slash) is not listed again", () => {
    const update = "[Section: Important Links]\nApply Online Link=https://www.upsc.gov.in/apply/\nOfficial Notification PDF=http://upsc.gov.in/ese-2026.pdf";
    const out = combine(update, "admit_card");
    expect(sectionBody(out.text, "important_links")).toBe(sectionBody(NOTIFICATION, "important_links"));
    expect(out.changeProposal.fields).toEqual([]);
  });

  test("one label with a different URL keeps both and blocks publish until a person decides", () => {
    const update = "[Section: Important Links]\nOfficial Notification=https://upsc.gov.in/ese-2026-revised.pdf";
    const out = combine(update, "correction");
    const links = sectionBody(out.text, "important_links");
    expect(links).toContain("Official Notification=https://upsc.gov.in/ese-2026.pdf");
    expect(links).toContain("Official Notification=https://upsc.gov.in/ese-2026-revised.pdf");
    expect(out.linkGate).toMatchObject({ allowed: false });
    expect(out.linkGate.conflicts[0]).toMatchObject({
      label: "Official Notification",
      current: "https://upsc.gov.in/ese-2026.pdf",
      proposed: "https://upsc.gov.in/ese-2026-revised.pdf",
      reason: "same_label_different_url"
    });
  });

  test("a date extension is an explicit modify proposal (old → new) that blocks publish until a reviewer decides", () => {
    const update = "[Section: Important Dates]\nLast Date to Apply : 20 January 2027";
    const out = combine(update, "correction");
    expect(out.changeProposal.fields).toEqual([
      expect.objectContaining({ section: "Important Dates", label: "Last Date to Apply", change: "modify", current: "10 January 2027", proposed: "20 January 2027" })
    ]);
    expect(out.dateConflictGate).toMatchObject({ allowed: false, unresolved: 1 });
    expect(out.dateConflicts[0].candidates.map((c) => [c.origin, c.value])).toEqual([
      ["existing", "10 January 2027"],
      ["proposed", "20 January 2027"]
    ]);
    const dates = analyzeCombinedDates({ existingText: NOTIFICATION, combinedText: out.text, updateText: update });
    expect(dates.labelUpdates).toEqual([]);
  });

  test("a revised date under another label for the same fact keeps both values and blocks publish", () => {
    const out = combine("[Section: Important Dates]\nLast Date for Online Application : 25 January 2027", "correction");
    expect(sectionBody(out.text, "important_dates")).toContain("Last Date to Apply : 10 January 2027");
    expect(sectionBody(out.text, "important_dates")).toContain("25 January 2027");
    expect(out.dateConflictGate.allowed).toBe(false);
  });

  test("a placeholder ('not extracted') never replaces or adds a value", () => {
    const update = `[Section: Important Dates]\nExam Date : ${NOT_EXTRACTED}\nAdmit Card : ${NOT_EXTRACTED}\n\n[Section: Eligibility]\n${NOT_EXTRACTED}`;
    const out = combine(update, "correction");
    expect(out.text).not.toMatch(/Not extracted automatically/);
    expect(sectionBody(out.text, "important_dates")).toBe(sectionBody(NOTIFICATION, "important_dates"));
    expect(sectionBody(out.text, "eligibility")).toBe(sectionBody(NOTIFICATION, "eligibility"));
  });

  test("a 'not extracted' stub merges to nothing, and Add Stage does not invent empty stage rows", () => {
    const stub = `[Section: Important Dates]\nAdmit Card : ${NOT_EXTRACTED}\n\n[Section: Important Links]\nAdmit Card : ${NOT_EXTRACTED}`;
    const out = combine(stub, "admit_card");
    expect(out.text).not.toMatch(/Not extracted automatically/);
    expect(out.sectionDiff.hasChanges).toBe(false);
    const { buildCombinedStageDraftText, evaluateCombinedDraftPlaceholders } = require("../server/lib/recruitment/combinedUpdateDraft");
    const draft = buildCombinedStageDraftText({ existingText: NOTIFICATION, eventType: "admit_card" });
    expect(draft.addedRows).toEqual([]);
    expect(draft.text).not.toMatch(/^Admit Card :$/m);
    expect(evaluateCombinedDraftPlaceholders(draft.text, { eventType: "admit_card" }).ok).toBe(true);
  });
});

/* --------------------------------- Manual Publish -------------------------------- */

const PAGE_ROW = { id: 77, slug: SLUG, status: "latest job", recruitment_id: 5, raw_text: NOTIFICATION, post_name: "Engineering Services", total_posts: "120", advertisement_no: "05/2026-ENGG", category: "upsc", qualification: null, state: null, department: "upsc" };
let conn;
let event;

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => ((res.statusCode = c), res));
  res.json = jest.fn((b) => ((res.body = b), res));
  return res;
}

function publishBody(overrides = {}) {
  return {
    title: "UPSC ESE 2026 — Admit Card",
    status: "admit card",
    category: "",
    post_name: "",
    total_posts: "",
    advertisement_no: "",
    content: ADMIT_CARD,
    text: ADMIT_CARD,
    pageUrl: SLUG,
    oldSlug: SLUG,
    id: "77",
    generatorDraftId: 32,
    recruitment_id: 5,
    recruitment_event_id: 50,
    smallBoxSlot: null,
    badges: [],
    ...overrides
  };
}

async function run(body) {
  const res = mockRes();
  await generatePage({ body, headers: { "content-type": "application/json" }, user: { username: "editor" } }, res);
  return res;
}

function expectNothingWritten() {
  expect(pageRepository.insertPage).not.toHaveBeenCalled();
  expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  expect(generatorDraftService.markDraftPublishedInTransaction).not.toHaveBeenCalled();
  expect(conn.commit).not.toHaveBeenCalled();
  expect(finalizeLifecyclePublish).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  isRecruitmentEditorialAttachmentEnabled.mockReturnValue(false);
  event = { id: 50, recruitment_id: 5, event_type: "admit_card", status: "pending" };
  conn = {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    query: jest.fn(async (sql) => (/FROM recruitment_events/.test(sql) ? [[{ ...event }]] : [[]]))
  };
  db.getConnection.mockResolvedValue(conn);
  recruitmentEventService.getRecruitmentEvent.mockImplementation(async () => ({ ...event }));
  recruitmentEventService.listRecruitmentEvents.mockImplementation(async () => ({ data: [{ ...event }] }));
  pageRepository.findActiveIdBySlug.mockImplementation(async (s) => (s === SLUG ? { id: 77 } : null));
  pageRepository.findPublicRowBySlug.mockImplementation(async (s) => (s === SLUG ? { ...PAGE_ROW } : null));
  pageRepository.selectIdBySlug.mockResolvedValue(77);
  generatorDraftService.getDraftById.mockImplementation(async () => ({
    id: 32,
    status: "draft",
    recruitment_id: 5,
    recruitment_event_id: 50,
    payload: { data: ADMIT_CARD, rawSource: { url: "https://upsc.gov.in/ese-admit-notice.pdf", documentHash: "abc" } }
  }));
  recruitmentPageLinkService.resolveCanonicalPublicPage.mockResolvedValue({ status: "unique", page: { id: 77, slug: SLUG, recruitment_id: 5 }, pages: [{ id: 77, slug: SLUG }] });
  recruitmentReviewService.listReviewItemsForDraft.mockResolvedValue([]);
  candidateLookup.lookupRecruitmentCandidatesByIdentity.mockResolvedValue([]);
});

describe("Manual Publish of a stage update", () => {
  test("updates the one canonical page with exactly the Combined Preview merge (bound event type)", async () => {
    const res = await run(publishBody());
    expect(res.statusCode).toBe(200);
    expect(pageRepository.insertPage).not.toHaveBeenCalled();
    expect(pageRepository.updatePageBySlug).toHaveBeenCalledTimes(1);
    const saved = pageRepository.updatePageBySlug.mock.calls[0][0];
    expect(saved.slug).toBe(SLUG);
    expect(saved.text).toBe(combineForUpdate({ existingText: NOTIFICATION, updateText: ADMIT_CARD, eventType: "admit_card" }).text);
    expectNotificationPreserved(saved.text);
    expect(sectionTitles(saved.text)).not.toContain("Admit Card Details");
    expect(recruitmentLifecycleService.createHumanApprovedRecruitment).not.toHaveBeenCalled();
    expect(res.body.data.combinedPublish).toMatchObject({ applied: true, recruitmentId: 5, pageId: 77, eventType: "admit_card" });
    expect(res.body.data.combinedPublish.changeProposal.fields.length).toBeGreaterThan(0);
  });

  test("the published draft history records stage, changed fields, source, reviewer and time", async () => {
    await run(publishBody());
    const [, draftId, opts] = generatorDraftService.markDraftPublishedInTransaction.mock.calls[0];
    expect(draftId).toBe(32);
    expect(opts.lockedPayload).toMatchObject({ data: ADMIT_CARD });
    expect(opts.publishRecord).toMatchObject({
      action: "manual_publish",
      by: "editor",
      mode: "update_existing_page",
      eventType: "admit_card",
      recruitmentId: 5,
      recruitmentEventId: 50,
      page: { id: 77, slug: SLUG },
      source: { url: "https://upsc.gov.in/ese-admit-notice.pdf", documentHash: "abc" }
    });
    expect(Number.isNaN(Date.parse(opts.publishRecord.at))).toBe(false);
    expect(opts.publishRecord.changes.fields).toEqual(expect.arrayContaining([expect.objectContaining({ label: "Admit Card", change: "add" })]));
  });

  test("a link conflict with Accept Replacement publishes only the new URL; the decision is in the publish record", async () => {
    const update = "[Section: Important Links]\nOfficial Notification=https://upsc.gov.in/ese-2026-revised.pdf";
    event = { ...event, event_type: "correction" };
    const conflict = combine(update, "correction").linkGate.conflicts[0];
    const linkConflictResolutions = {
      [conflict.conflictId]: { conflictId: conflict.conflictId, label: conflict.label, currentUrl: conflict.current, proposedUrl: conflict.proposed, basis: conflict.basis, decision: "accept_replacement", keptUrl: conflict.proposed, removedUrl: conflict.current, reason: "Revised PDF on upsc.gov.in", by: "admin", at: "2026-10-24T10:00:00.000Z", revision: 1, recruitmentId: 5, pageId: 77 }
    };
    generatorDraftService.getDraftById.mockResolvedValue({ id: 32, status: "draft", recruitment_id: 5, recruitment_event_id: 50, payload: { data: update, linkConflictResolutions } });
    const res = await run(publishBody({ content: update, text: update, status: "latest job" }));
    expect(res.statusCode).toBe(200);
    const links = sectionBody(pageRepository.updatePageBySlug.mock.calls[0][0].text, "important_links");
    expect(links).toBe("Apply Online=https://upsc.gov.in/apply\nOfficial Notification=https://upsc.gov.in/ese-2026-revised.pdf");
    const [, , opts] = generatorDraftService.markDraftPublishedInTransaction.mock.calls[0];
    expect(opts.publishRecord.changes.linkDecisions).toEqual([
      expect.objectContaining({ label: "Official Notification", currentUrl: "https://upsc.gov.in/ese-2026.pdf", proposedUrl: "https://upsc.gov.in/ese-2026-revised.pdf", decision: "accept_replacement", removedUrl: "https://upsc.gov.in/ese-2026.pdf" })
    ]);
  });

  test("a link decision recorded for another Recruitment does not unlock the publish", async () => {
    const update = "[Section: Important Links]\nOfficial Notification=https://upsc.gov.in/ese-2026-revised.pdf";
    event = { ...event, event_type: "correction" };
    const conflict = combine(update, "correction").linkGate.conflicts[0];
    const linkConflictResolutions = {
      [conflict.conflictId]: { conflictId: conflict.conflictId, currentUrl: conflict.current, proposedUrl: conflict.proposed, basis: conflict.basis, decision: "accept_replacement", revision: 1, recruitmentId: 6, pageId: 77 }
    };
    generatorDraftService.getDraftById.mockResolvedValue({ id: 32, status: "draft", recruitment_id: 5, recruitment_event_id: 50, payload: { data: update, linkConflictResolutions } });
    const res = await run(publishBody({ content: update, text: update, status: "latest job" }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("link_conflict_review_required");
    expect(res.body.linkConflicts[0]).toMatchObject({ status: "unresolved", stale: { reason: "recruitment_changed_since_decision" } });
    expectNothingWritten();
  });

  test("a link conflict refuses the publish before anything is written", async () => {
    const update = "[Section: Important Links]\nOfficial Notification=https://upsc.gov.in/ese-2026-revised.pdf";
    generatorDraftService.getDraftById.mockResolvedValue({ id: 32, status: "draft", recruitment_id: 5, recruitment_event_id: 50, payload: { data: update } });
    const res = await run(publishBody({ content: update, text: update }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("link_conflict_review_required");
    expect(res.body.linkConflicts).toHaveLength(1);
    expect(conn.rollback).toHaveBeenCalled();
    expectNothingWritten();
  });

  test("an unresolved date conflict refuses the publish before anything is written", async () => {
    const update = "[Section: Important Dates]\nLast Date for Online Application : 25 January 2027";
    event = { ...event, event_type: "correction" };
    generatorDraftService.getDraftById.mockResolvedValue({ id: 32, status: "draft", recruitment_id: 5, recruitment_event_id: 50, payload: { data: update } });
    const res = await run(publishBody({ content: update, text: update, status: "latest job" }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("date_conflict_unresolved");
    expectNothingWritten();
  });

  test.each([
    ["rejected", "review_item_rejected"],
    ["frozen", "review_item_frozen"],
    ["needs_matching", "review_item_needs_matching"]
  ])("a %s review item blocks the publish", async (status, code) => {
    recruitmentReviewService.listReviewItemsForDraft.mockResolvedValue([{ id: 8, status, payload: {} }]);
    const res = await run(publishBody());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe(code);
    expectNothingWritten();
  });

  test("a stale (superseded) stage event blocks the publish", async () => {
    event = { ...event, status: "superseded" };
    const res = await run(publishBody());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("lifecycle_event_stale");
    expectNothingWritten();
  });

  test("ambiguous canonical pages (two candidate pages) → no merge, no publish", async () => {
    recruitmentPageLinkService.resolveCanonicalPublicPage.mockResolvedValue({ status: "ambiguous", page: null, pages: [{ id: 77, slug: SLUG }, { id: 78, slug: "upsc-ese-2026-copy" }] });
    const res = await run(publishBody());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("ambiguous_pages");
    expectNothingWritten();
  });

  test("a stage update without a bound recruitment cannot create a dedicated status page", async () => {
    generatorDraftService.getDraftById.mockResolvedValue({ id: 40, status: "draft", recruitment_id: null, recruitment_event_id: null, payload: { data: ADMIT_CARD } });
    const res = await run(publishBody({ generatorDraftId: 40, recruitment_id: undefined, recruitment_event_id: undefined, oldSlug: "", id: "", pageUrl: "upsc-ese-admit-card", event_type: "admit_card" }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("recruitment_required_for_lifecycle_update");
    expectNothingWritten();
  });

  test("a failure before commit rolls back: no partial page update, draft not published", async () => {
    pipeline.stageJobHtmlFile.mockRejectedValueOnce(new Error("disk full"));
    const res = await run(publishBody());
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe("page_html_stage_failed");
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
    expect(pipeline.commitStagedJobHtmlFile).not.toHaveBeenCalled();
    expect(finalizeLifecyclePublish).not.toHaveBeenCalled();
  });
});

describe("Manual Publish of a new notification", () => {
  const NEW_BODY = {
    title: "UPSC Engineering Services Examination 2026 Notification",
    status: "latest job",
    category: "",
    post_name: "Engineering Services",
    total_posts: "120",
    advertisement_no: "05/2026-ENGG",
    department: "Union Public Service Commission",
    content: NOTIFICATION,
    text: NOTIFICATION,
    pageUrl: "upsc-ese-2026-notification",
    smallBoxSlot: null,
    badges: [],
    // A new page is published only from a saved draft (an open, unbound notification draft).
    generatorDraftId: 61,
    confirmRecruitmentIdentity: true
  };

  beforeEach(() => {
    isRecruitmentEditorialAttachmentEnabled.mockReturnValue(true);
    pageRepository.findPublicRowBySlug.mockResolvedValue(null);
    pageRepository.findActiveIdBySlug.mockResolvedValue(null);
    generatorDraftService.getDraftById.mockResolvedValue({ id: 61, status: "draft", recruitment_id: null, recruitment_event_id: null, payload: { data: NOTIFICATION } });
  });

  test("no existing recruitment → one page and one canonical Recruitment", async () => {
    const res = await run(NEW_BODY);
    expect(res.statusCode).toBe(200);
    expect(pageRepository.insertPage).toHaveBeenCalledTimes(1);
    expect(recruitmentLifecycleService.createHumanApprovedRecruitment).toHaveBeenCalledTimes(1);
    expect(finalizeLifecyclePublish).toHaveBeenCalledWith(expect.objectContaining({ recruitmentId: 900 }));
  });

  test("an existing recruitment with the same identity is never duplicated", async () => {
    candidateLookup.lookupRecruitmentCandidatesByIdentity.mockResolvedValue([
      { id: 5, title: "UPSC Engineering Services Examination 2026", department: "Union Public Service Commission", organization: "Union Public Service Commission", post_name: "Engineering Services", advertisement_no: "05/2026-ENGG", cycle_year: 2026 }
    ]);
    const res = await run(NEW_BODY);
    expect(res.statusCode).toBe(200);
    expect(recruitmentLifecycleService.createHumanApprovedRecruitment).not.toHaveBeenCalled();
    expect(res.body.data.lifecycleNote).toMatch(/No new Recruitment was created/);
  });

  test("when existing recruitments cannot be checked, nothing is created", async () => {
    candidateLookup.lookupRecruitmentCandidatesByIdentity.mockRejectedValue(new Error("db down"));
    const res = await run(NEW_BODY);
    expect(res.statusCode).toBe(200);
    expect(recruitmentLifecycleService.createHumanApprovedRecruitment).not.toHaveBeenCalled();
    expect(res.body.data.lifecycleNote).toMatch(/could not be checked/);
  });

  test("the published notification draft leaves the open-draft list (status = published) in the page transaction", async () => {
    generatorDraftService.getDraftById.mockResolvedValue({ id: 61, status: "draft", recruitment_id: null, recruitment_event_id: null, payload: { data: NOTIFICATION } });
    const res = await run({ ...NEW_BODY, generatorDraftId: 61, confirmRecruitmentIdentity: false });
    expect(res.statusCode).toBe(200);
    expect(generatorDraftService.markDraftPublishedInTransaction).toHaveBeenCalledWith(conn, 61, expect.objectContaining({ publishedSlug: "upsc-ese-2026-notification", publishedPageId: 501 }));
    const markOrder = generatorDraftService.markDraftPublishedInTransaction.mock.invocationCallOrder[0];
    expect(markOrder).toBeLessThan(conn.commit.mock.invocationCallOrder[0]);
    const repoSrc = fs.readFileSync(path.join(__dirname, "../server/repositories/generatorDraft.repository.js"), "utf8");
    expect(repoSrc).toMatch(/SET status = 'published'[\s\S]*WHERE id = \? AND status = 'draft'/);
  });
});

describe("manual and automation share one update / merge path", () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

  test("Combined Preview (publish-preview) and Manual Publish both merge through combineForUpdate", () => {
    expect(read("server/lib/recruitment/combinedPublishContent.js")).toMatch(/const combined = combineForUpdate\(/);
    expect(read("server/services/dateConflictResolution.service.js")).toMatch(/combineForUpdate\(\{ existingText, updateText: editorText, mergeApplied: payload\.mergeApplied === true, eventType \}\)/);
    expect(read("server/controllers/admin/generator.controller.js")).toMatch(/eventType: publishEventType,\s*resolution: publishCanonicalResolution/);
  });

  test("automation drafts hold only the update; Manual Update drafts are full-page Combined Update Drafts guarded by the page they started from", () => {
    const runtime = read("server/lib/recruitment/productionRuntime/index.js");
    expect(runtime).not.toMatch(/payloadForSave\.mergeApplied = true/);
    expect(runtime).toMatch(/payloadForSave\.mergeApplied = false;/);
    expect(runtime).not.toMatch(/payloadForSave\.data = mergePublisherSectionText\(/);
    expect(read("server/services/recruitmentLifecycle.service.js")).toMatch(/workspaceService\.startStageUpdate\(/);
    const workspace = read("server/services/recruitmentUpdateWorkspace.service.js");
    expect(workspace).toMatch(/mergeApplied: Boolean\(page\)/);
    expect(workspace).toMatch(/baseContentSha256: page \? combined\.baseContentSha256 : null/);
    expect(read("server/services/recruitmentPublishTransaction.service.js")).toMatch(/canonical_page_changed_since_update_started/);
  });
});

describe("safety locks are unchanged", () => {
  test("automation dormant, Auto-Publish locked, Telegram off, paid AI hard-locked", () => {
    const flags = getAutomationFlags();
    expect(flags.AUTO_PUBLISH_ENABLED).toBe(false);
    expect(isAutoPublishBlocked()).toBe(true);
    expect(isAutomationDormant()).toBe(true);
    expect(canDeliverTelegram()).toBe(false);
    expect(flags.TELEGRAM_DELIVERY_ENABLED).toBe(false);
    expect(PAID_AI_HARD_LOCKED).toBe(true);
  });
});
