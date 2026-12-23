"use strict";

/**
 * Manual Publish (POST /api/admin/pages → generatePage) with Important Dates conflicts between the
 * canonical page and a recruitment-bound draft. Same mocking harness as
 * generatorManualPublish.combinedExistingRecruitment.test.js.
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
jest.mock("../server/services/recruitmentLifecycle.service", () => ({ createHumanApprovedRecruitment: jest.fn() }));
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
jest.mock("../server/services/smallBox.service", () => ({ parseSmallBoxSlot: jest.fn(() => ({ ok: true, value: null })), assignSmallBoxSlot: jest.fn(async () => {}) }));
jest.mock("../server/services/recruitmentPublishTransaction.service", () => require("./helpers/publishTransactionFake").create());

const pageRepository = require("../server/repositories/page.repository");
const db = require("../server/config/db");
const generatorDraftService = require("../server/services/generatorDraft.service");
const recruitmentPageLinkService = require("../server/services/recruitmentPageLink.service");
const recruitmentEventService = require("../server/services/recruitmentEvent.service");
const { finalizeLifecyclePublish, storeVerifiedFactsAfterPublish } = require("../server/lib/recruitment/lifecycleAtomicPublish");
const { generatePage } = require("../server/controllers/admin/generator.controller");
const { analyzeCombinedDates } = require("../server/lib/recruitment/dateConflicts");
const { resolveCombinedPreviewText } = require("../server/lib/recruitment/preparationPipeline/updateMergeContext");

const SLUG = "example-board-2026";
const EXISTING = `[Section: Short Information]
Example Board recruitment for 120 posts.

[Section: Important Dates]
Application Last Date : 10.01.2027
Admit Card Release Date : 05.02.2027
Exam Date : 20.02.2027

[Section: Important Links]
Official Website=https://example.gov.in/`;
const PAGE_ROW = { id: 14, slug: SLUG, status: "admit card", recruitment_id: 14, raw_text: EXISTING, post_name: "Clerk", total_posts: "120", advertisement_no: "01/2026", category: "", qualification: null, state: null, department: "board" };

let conn;
let draftPayload;

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => {
    res.statusCode = c;
    return res;
  });
  res.json = jest.fn((b) => {
    res.body = b;
    return res;
  });
  return res;
}

async function publish(update) {
  draftPayload.data = update;
  const res = mockRes();
  await generatePage(
    {
      body: { title: "Example Board 2026 — Admit Card", status: "admit card", category: "", post_name: "", total_posts: "", advertisement_no: "", text: update, content: update, pageUrl: SLUG, oldSlug: SLUG, id: "14", generatorDraftId: 32, recruitment_id: 14, recruitment_event_id: 90, smallBoxSlot: null, badges: [] },
      headers: { "content-type": "application/json" },
      user: { username: "t" }
    },
    res
  );
  return res;
}

function conflictOf(update) {
  return analyzeCombinedDates({ existingText: EXISTING, combinedText: resolveCombinedPreviewText(EXISTING, update, {}), updateText: update }).conflicts[0];
}

function record(conflict, decision, origin) {
  const cand = origin ? conflict.candidates.find((c) => c.origin === origin) : null;
  return {
    [conflict.conflictId]: {
      conflictId: conflict.conflictId,
      fact: conflict.fact,
      basis: conflict.basis,
      decision,
      chosenCandidateId: cand ? cand.candidateId : null,
      chosen: cand ? { value: cand.value } : null,
      rejected: conflict.candidates.filter((c) => c !== cand).map((c) => ({ candidateId: c.candidateId, value: c.value, origin: c.origin })),
      reason: "Checked against the official notice.",
      by: "admin",
      at: "2026-10-19T10:00:00.000Z",
      revision: 1
    }
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  conn = {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    query: jest.fn(async (sql, params) => (/FROM recruitment_events/.test(sql) ? [[await recruitmentEventService.getRecruitmentEvent(params[0])]] : [[]]))
  };
  db.getConnection.mockResolvedValue(conn);
  draftPayload = { data: "", updateId: 473 };
  recruitmentEventService.getRecruitmentEvent.mockResolvedValue({ id: 90, recruitment_id: 14, event_type: "admit_card", status: "pending" });
  recruitmentEventService.listRecruitmentEvents.mockImplementation(async () => ({ data: [await recruitmentEventService.getRecruitmentEvent(90)] }));
  pageRepository.findActiveIdBySlug.mockImplementation(async (s) => (s === SLUG ? { id: 14 } : null));
  pageRepository.findPublicRowBySlug.mockImplementation(async (s) => (s === SLUG ? { ...PAGE_ROW } : null));
  pageRepository.selectIdBySlug.mockResolvedValue(14);
  generatorDraftService.getDraftById.mockImplementation(async () => ({ id: 32, status: "draft", recruitment_id: 14, recruitment_event_id: 90, payload: JSON.parse(JSON.stringify(draftPayload)) }));
  recruitmentPageLinkService.resolveCanonicalPublicPage.mockResolvedValue({ status: "unique", page: { id: 14, slug: SLUG, recruitment_id: 14 }, pages: [{ id: 14, slug: SLUG }] });
});

const CONFLICTING = "[Section: Important Dates]\nAdmit Card : 12 February 2027\n\n[Section: Admit Card Details]\nAdmit card released.";

describe("Manual Publish with an Important Dates conflict", () => {
  test("unresolved: refused with 409, rolled back, nothing written, no facts stored, both values reported", async () => {
    const res = await publish(CONFLICTING);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("date_conflict_unresolved");
    expect(res.body.message).toMatch(/Date Conflict — Human Review Required/);
    expect(res.body.dateConflicts).toEqual([
      expect.objectContaining({
        fact: "admit_card_release_date",
        status: "unresolved",
        values: [
          { origin: "existing", value: "05.02.2027", labels: ["Admit Card Release Date"] },
          { origin: "proposed", value: "12 February 2027", labels: ["Admit Card"] }
        ]
      })
    ]);
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
    expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
    expect(generatorDraftService.markDraftPublishedInTransaction).not.toHaveBeenCalled();
    expect(finalizeLifecyclePublish).not.toHaveBeenCalled();
  });

  test("unable to verify: still refused; neither value becomes authoritative", async () => {
    draftPayload.dateConflictResolutions = record(conflictOf(CONFLICTING), "unable_to_verify", null);
    const res = await publish(CONFLICTING);
    expect(res.statusCode).toBe(409);
    expect(res.body.dateConflicts[0].status).toBe("unable_to_verify");
    expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  });

  test("accepted proposed value: published with that row only; the decision reaches fact capture", async () => {
    draftPayload.dateConflictResolutions = record(conflictOf(CONFLICTING), "accept_proposed", "proposed");
    const res = await publish(CONFLICTING);
    expect(res.statusCode).toBe(200);
    const saved = pageRepository.updatePageBySlug.mock.calls[0][0];
    expect(saved.text).toMatch(/Admit Card : 12 February 2027/);
    expect(saved.text).not.toMatch(/05\.02\.2027/);
    expect(saved.text).toMatch(/Application Last Date : 10\.01\.2027/);
    expect(saved.text).toMatch(/Exam Date : 20\.02\.2027/);
    expect(saved.text).toMatch(/Official Website=https:\/\/example\.gov\.in\//);
    const content = finalizeLifecyclePublish.mock.calls[0][0].publishedContent;
    expect(content.text).toBe(saved.text);
    expect(content.dateConflicts[0]).toMatchObject({ status: "resolved", resolution: expect.objectContaining({ decision: "accept_proposed", chosenValue: "12 February 2027" }) });
  });

  test("accepted existing value: the published value stays and the proposed row is not published", async () => {
    draftPayload.dateConflictResolutions = record(conflictOf(CONFLICTING), "accept_existing", "existing");
    const res = await publish(CONFLICTING);
    expect(res.statusCode).toBe(200);
    const saved = pageRepository.updatePageBySlug.mock.calls[0][0];
    expect(saved.text).toMatch(/Admit Card Release Date : 05\.02\.2027/);
    expect(saved.text).not.toMatch(/12 February 2027/);
    expect(saved.text).toMatch(/Admit card released\./);
  });

  test("a decision recorded for another value does not unlock a changed draft", async () => {
    draftPayload.dateConflictResolutions = record(conflictOf(CONFLICTING), "accept_proposed", "proposed");
    const res = await publish(CONFLICTING.replace("12 February 2027", "14 February 2027"));
    expect(res.statusCode).toBe(409);
    expect(res.body.dateConflicts[0].status).toBe("unresolved");
  });

  test("same-date alias publishes without a duplicate row", async () => {
    const res = await publish("[Section: Important Dates]\nLast Date to Apply : 10 January 2027\nAdmit Card Date : 05 February 2027");
    expect(res.statusCode).toBe(200);
    const text = pageRepository.updatePageBySlug.mock.calls[0][0].text;
    expect(text.match(/10\.01\.2027|10 January 2027/g)).toEqual(["10.01.2027"]);
    expect(text.match(/05\.02\.2027|05 February 2027/g)).toEqual(["05.02.2027"]);
  });

  test("same-label date change without a decision is refused; nothing is written", async () => {
    const update = "[Section: Important Dates]\nApplication Last Date : 31.01.2027";
    const res = await publish(update);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("date_conflict_unresolved");
    expect(res.body.dateConflicts[0].values).toEqual([
      { origin: "existing", value: "10.01.2027", labels: ["Application Last Date"] },
      { origin: "proposed", value: "31.01.2027", labels: ["Application Last Date"] }
    ]);
    expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  });

  test("same-label date change, Accept Proposed: the new value is published once; other dates unchanged", async () => {
    const update = "[Section: Important Dates]\nApplication Last Date : 31.01.2027";
    draftPayload.dateConflictResolutions = record(conflictOf(update), "accept_proposed", "proposed");
    const res = await publish(update);
    expect(res.statusCode).toBe(200);
    const text = pageRepository.updatePageBySlug.mock.calls[0][0].text;
    expect(text).toMatch(/Application Last Date : 31\.01\.2027/);
    expect(text).not.toMatch(/10\.01\.2027/);
    expect(text).toMatch(/Admit Card Release Date : 05\.02\.2027/);
    expect(text).toMatch(/Exam Date : 20\.02\.2027/);
  });

  test("same-label date change, Keep Existing: the published value stays", async () => {
    const update = "[Section: Important Dates]\nApplication Last Date : 31.01.2027";
    draftPayload.dateConflictResolutions = record(conflictOf(update), "accept_existing", "existing");
    const res = await publish(update);
    expect(res.statusCode).toBe(200);
    const text = pageRepository.updatePageBySlug.mock.calls[0][0].text;
    expect(text).toMatch(/Application Last Date : 10\.01\.2027/);
    expect(text).not.toMatch(/31\.01\.2027/);
  });

  test("a decision recorded for another Recruitment does not unlock the publish", async () => {
    const update = "[Section: Important Dates]\nApplication Last Date : 31.01.2027";
    const rec = record(conflictOf(update), "accept_proposed", "proposed");
    Object.values(rec)[0].recruitmentId = 99;
    draftPayload.dateConflictResolutions = rec;
    const res = await publish(update);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("date_conflict_stale");
    expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  });

  test("Accept Proposed still requires the form Last Date to match the accepted value", async () => {
    const update = "[Section: Important Dates]\nApplication Last Date : 31.01.2027";
    draftPayload.dateConflictResolutions = record(conflictOf(update), "accept_proposed", "proposed");
    draftPayload.data = update;
    const res = mockRes();
    await generatePage(
      {
        body: { title: "Example Board 2026 — Date Extension", status: "latest job", category: "", post_name: "", total_posts: "", advertisement_no: "", text: update, content: update, pageUrl: SLUG, oldSlug: SLUG, id: "14", generatorDraftId: 32, recruitment_id: 14, recruitment_event_id: 90, lastDate: "2027-01-10", smallBoxSlot: null, badges: [] },
        headers: { "content-type": "application/json" },
        user: { username: "t" }
      },
      res
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("date_conflict_field_mismatch");
    expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  });

  test("existing safeguards are unchanged: an already-published draft is still refused", async () => {
    generatorDraftService.getDraftById.mockResolvedValue({ id: 32, status: "published", recruitment_id: 14, payload: {} });
    const res = await publish(CONFLICTING);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_already_published");
  });
});

describe("publish-time fact capture uses the accepted value", () => {
  const facts = { application_last_date: { value: "20.01.2027", page: 2, evidence: "Last date 20.01.2027", confidence: "high" } };
  const fakeRepo = () => {
    const writes = [];
    return { writes, getByRecruitmentId: jest.fn(async () => ({ metadata: {} })), upsertExtended: jest.fn(async (_rid, patch) => writes.push(patch)) };
  };
  const EXISTING_LD = "[Section: Important Dates]\nApplication Last Date : 10.01.2027";
  const UPDATE_LD = "[Section: Important Dates]\nLast Date to Apply : 20.01.2027";

  test("without a decision the update would silently replace the published date under another label; the gate refuses it", () => {
    // Every existing section title is in the update, so the merge treats the editor as the full page.
    const replaced = resolveCombinedPreviewText(EXISTING_LD, UPDATE_LD, {});
    expect(replaced).not.toMatch(/10\.01\.2027/);
    const a = analyzeCombinedDates({ existingText: EXISTING_LD, combinedText: replaced, updateText: UPDATE_LD });
    expect(a.gate.allowed).toBe(false);
    expect(a.conflicts[0].candidates.map((c) => [c.origin, c.value, c.rows[0].inContent])).toEqual([
      ["existing", "10.01.2027", false],
      ["proposed", "20.01.2027", true]
    ]);
  });

  test("accepting the published value restores it in place of the replacing row", () => {
    const combined = resolveCombinedPreviewText(EXISTING_LD, UPDATE_LD, {});
    const c = analyzeCombinedDates({ existingText: EXISTING_LD, combinedText: combined, updateText: UPDATE_LD }).conflicts[0];
    const decided = analyzeCombinedDates({ existingText: EXISTING_LD, combinedText: combined, updateText: UPDATE_LD, resolutions: record(c, "accept_existing", "existing") });
    expect(decided.gate.allowed).toBe(true);
    expect(decided.text).toBe("[Section: Important Dates]\nApplication Last Date : 10.01.2027");
  });

  test("when both rows are kept, only the accepted value is stored as the canonical date (not the first matching label)", async () => {
    const existing = `[Section: Short Information]\nExample.\n\n${EXISTING_LD}`;
    const both = resolveCombinedPreviewText(existing, UPDATE_LD, {});
    expect(both).toMatch(/10\.01\.2027[\s\S]*20\.01\.2027/);
    const c = analyzeCombinedDates({ existingText: existing, combinedText: both, updateText: UPDATE_LD }).conflicts[0];
    const decided = analyzeCombinedDates({ existingText: existing, combinedText: both, updateText: UPDATE_LD, resolutions: record(c, "accept_existing", "existing") });
    const repo = fakeRepo();
    await storeVerifiedFactsAfterPublish({
      recruitmentId: 14,
      draft: { id: 32, payload: { data: UPDATE_LD, documentIntelligence: { facts } } },
      eventType: "correction",
      publishedContent: { text: decided.text, fields: {}, dateConflicts: decided.conflicts },
      approvedBy: "admin",
      repo
    });
    expect(repo.writes[0].metadata.verifiedFacts.application_last_date.value).toBe("10.01.2027");
  });

  test("after an accepted value only that value is stored as the canonical date, with the rejected one in the decision record", async () => {
    const combined = resolveCombinedPreviewText(EXISTING_LD, UPDATE_LD, {});
    const c = analyzeCombinedDates({ existingText: EXISTING_LD, combinedText: combined, updateText: UPDATE_LD }).conflicts[0];
    const decided = analyzeCombinedDates({ existingText: EXISTING_LD, combinedText: combined, updateText: UPDATE_LD, resolutions: record(c, "accept_proposed", "proposed") });
    const repo = fakeRepo();
    const out = await storeVerifiedFactsAfterPublish({
      recruitmentId: 14,
      draft: { id: 32, payload: { data: UPDATE_LD, documentIntelligence: { facts } } },
      eventType: "correction",
      publishedContent: { text: decided.text, fields: {}, dateConflicts: decided.conflicts },
      approvedBy: "admin",
      repo
    });
    expect(out.skipped).toBe(false);
    const meta = repo.writes[0].metadata;
    expect(meta.verifiedFacts.application_last_date.value).toBe("20.01.2027");
    expect(meta.verifiedFactsSource.dateConflictDecisions).toEqual([
      expect.objectContaining({ fact: "application_last_date", decision: "accept_proposed", chosenValue: "20.01.2027", rejected: [expect.objectContaining({ value: "10.01.2027", origin: "existing" })] })
    ]);
  });
});
