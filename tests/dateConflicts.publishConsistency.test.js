"use strict";

/**
 * After an Important Dates decision, the rejected date must not come back through the Generator
 * form (Last Date), prose / other sections, or canonical facts, for drafts with and without
 * documentIntelligence.facts (Template Builder drafts). Real generatePage controller, decision
 * service, combined-publish, dateConflicts and canonicalFacts code; DB, files, cache, sitemap and
 * lifecycle finalize are fakes (tests/helpers/manualPublishHarness.js). Nothing is published.
 */

const clone = (x) => JSON.parse(JSON.stringify(x));
const shared = { store: null, extWrites: [], storedExt: null };

jest.doMock("../server/repositories/generatorDraft.repository", () => ({
  findById: jest.fn(async () => clone(shared.store)),
  findByIdForUpdate: jest.fn(async () => clone(shared.store)),
  updateDraft: jest.fn(async (_id, { payload }) => {
    shared.store.payload = clone(payload);
    return true;
  })
}));
jest.doMock("../server/repositories/enterprise/recruitmentEnterprise.repository", () => ({
  getByRecruitmentId: jest.fn(async () => clone(shared.storedExt)),
  upsertExtended: jest.fn(async (rid, patch) => shared.extWrites.push({ rid, patch: clone(patch) }))
}));
jest.doMock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => {}) }));
jest.doMock("../server/services/associationAudit.service", () => ({
  ...jest.requireActual("../server/services/associationAudit.service"),
  assertAuditReady: jest.fn(async () => {})
}));

const { loadManualPublish, unloadManualPublish } = require("./helpers/manualPublishHarness");

const SLUG = "example-dc-board-2026";
const EXISTING = `[Section: Short Information]
Example Board recruitment 2026. Last date to apply is 30 June 2026.

[Section: Important Dates]
Online Apply Start Date : 01 June 2026
Online Apply Last Date : 30 June 2026
Fee Payment Last Date : 30 June 2026
Exam Date : 08.09.2026

[Section: Application Fee]
General : 100/-

[Section: Important Links]
Official Website=https://example.gov.in/`;
const UPDATE = `[Section: Short Information]
Example Board: the last date to apply has been extended to 15 July 2026.

[Section: Important Dates]
Last Date to Apply : 15 July 2026`;
const DATES_ONLY = "[Section: Important Dates]\nLast Date to Apply : 15 July 2026";
const PAGE_ROW = { id: 14, slug: SLUG, title: "Example DC Board 2026", status: "latest job", recruitment_id: 14, raw_text: EXISTING, post_name: "Clerk", total_posts: "120", advertisement_no: "01/2026", category: "", qualification: null, state: null, department: "board", last_date: "2026-06-30", updated_at: "2026-09-20 10:00:00" };
const STORED_FACTS = {
  metadata: {
    verifiedFacts: {
      application_last_date: { value: "30 June 2026", sourceVerified: true, humanApproved: true, approvedBy: "admin" },
      exam_date: { value: "08.09.2026", page: 2, evidence: "Exam on 08.09.2026", sourceVerified: true, humanApproved: true },
      important_dates: [
        { label: "Online Apply Last Date", value: "30 June 2026", sourceVerified: true, humanApproved: true },
        { label: "Fee Payment Last Date", value: "30 June 2026", sourceVerified: true, humanApproved: true }
      ]
    },
    verifiedFactsSource: { version: 1 }
  }
};
const ADMIN = { actor: "admin", actorId: "1", ip: "127.0.0.1", userAgent: "jest", requestId: "r-1", workflow: "generator.date_conflict_resolution" };

let m;
let service;
let audits;

function setup({ body = UPDATE, payloadExtra = {} } = {}) {
  m = loadManualPublish();
  audits = [];
  const baseQuery = m.conn.query.getMockImplementation();
  m.conn.query.mockImplementation(async (sql, params) => {
    if (/INSERT INTO automation_audit_log/.test(sql)) {
      audits.push({ params: clone(params), detail: JSON.parse(params[3]) });
      return [{ affectedRows: 1 }];
    }
    return baseQuery(sql, params);
  });
  m.addEvent({ id: 90, recruitment_id: 14, event_type: "correction", status: "pending" });
  m.pageRepository.findActiveIdBySlug.mockImplementation(async (s) => (s === SLUG ? { id: 14 } : null));
  m.pageRepository.findPublicRowBySlug.mockImplementation(async (s) => (s === SLUG ? { ...PAGE_ROW } : null));
  m.pageRepository.selectIdBySlug.mockResolvedValue(14);
  m.pageRepository.findAdminPageBySlug = jest.fn(async (s) => (s === SLUG ? { ...PAGE_ROW } : null));
  m.pageLink.resolveCanonicalPublicPage.mockResolvedValue({ status: "unique", page: { id: 14, slug: SLUG, recruitment_id: 14 }, pages: [{ id: 14, slug: SLUG }] });
  shared.store = { id: 32, title: "Example DC update", slug_hint: SLUG, status: "draft", recruitment_id: 14, recruitment_event_id: 90, payload: { data: body, ...payloadExtra } };
  shared.storedExt = clone(STORED_FACTS);
  shared.extWrites = [];
  m.drafts.getDraftById.mockImplementation(async () => clone(shared.store));
  service = require("../server/services/dateConflictResolution.service");
}

afterAll(() => unloadManualPublish());

async function publish(extra = {}, text = shared.store.payload.data) {
  return m.publish({ title: "Example DC Board 2026 — Date Extension", status: "latest job", text, content: text, pageUrl: SLUG, oldSlug: SLUG, id: "14", generatorDraftId: 32, recruitment_id: 14, recruitment_event_id: 90, ...extra }, { username: "admin" });
}

async function decide(decision) {
  const preview = await service.buildPublishPreview(32, {});
  const c = preview.conflicts.find((x) => x.fact === "application_last_date");
  const cand = c.candidates.find((x) => x.origin === (decision === "accept_existing" ? "existing" : "proposed"));
  await service.resolveDateConflict(32, { conflictId: c.conflictId, decision, candidateId: cand.candidateId, reason: "Checked against the official corrigendum PDF.", expectedRevision: c.revision || 0 }, ADMIN);
  // The decision committed on the shared fake connection; the publish below must not commit.
  m.conn.commit.mockClear();
  return c;
}

const saved = () => m.pageRepository.updatePageBySlug.mock.calls[0] && m.pageRepository.updatePageBySlug.mock.calls[0][0];
const finalized = () => m.finalize.mock.calls[0] && m.finalize.mock.calls[0][0];

describe("C1 — Generator form Last Date against the accepted date", () => {
  test("stale form value (the rejected published date) is refused with 409; nothing is written", async () => {
    setup();
    await decide("accept_proposed");
    const r = await publish({ lastDate: "30/06/2026" });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe("date_conflict_field_mismatch");
    expect(r.body.fieldMismatches).toEqual([
      expect.objectContaining({ field: "lastDate", fact: "application_last_date", acceptedValue: "15 July 2026", rejectedValueMatch: true, reason: "differs_from_accepted_value" })
    ]);
    m.expectNoSideEffects();
  });

  test("a changed form value that matches neither side is refused too", async () => {
    setup();
    await decide("accept_proposed");
    const r = await publish({ lastDate: "2026-07-20" });
    expect(r.statusCode).toBe(409);
    expect(r.body.fieldMismatches[0]).toMatchObject({ rejectedValueMatch: false, formValue: "2026-07-20" });
    m.expectNoSideEffects();
  });

  test("a matching form value publishes; pages.last_date and the finalize payload hold the accepted date", async () => {
    setup();
    await decide("accept_proposed");
    const r = await publish({ lastDate: "15/07/2026" });
    expect(r.statusCode).toBe(200);
    expect(saved().lastDate).toBe("2026-07-15");
    expect(finalized().publishedContent.fields.lastDate).toBe("2026-07-15");
  });

  test("a missing form value is not filled in silently and does not block", async () => {
    setup();
    await decide("accept_proposed");
    const r = await publish({ lastDate: "" });
    expect(r.statusCode).toBe(200);
    expect(saved().lastDate).toBeNull();
  });

  test("an explicit new reviewer decision for the form's value makes the same form value consistent", async () => {
    setup();
    await decide("accept_proposed");
    expect((await publish({ lastDate: "30/06/2026" })).statusCode).toBe(409);
    // The reviewer now accepts the published 30 June; the update prose that says 15 July is edited out.
    shared.store.payload.data = DATES_ONLY;
    const c = (await service.buildPublishPreview(32, {})).conflicts[0];
    await service.resolveDateConflict(32, { conflictId: c.conflictId, decision: "accept_existing", candidateId: c.candidates.find((x) => x.origin === "existing").candidateId, reason: "Corrigendum withdrawn; 30 June stands.", expectedRevision: c.revision }, ADMIN);
    m.pageRepository.updatePageBySlug.mockClear();
    const r = await publish({ lastDate: "30/06/2026" });
    expect(r.statusCode).toBe(200);
    expect(saved().lastDate).toBe("2026-06-30");
    expect(saved().text).toMatch(/Online Apply Last Date : 30 June 2026/);
    expect(saved().text).not.toMatch(/15 July 2026/);
  });

  test("the Manual Publish preview reports the same mismatch for the editor's form value", async () => {
    setup();
    await decide("accept_proposed");
    const p = await service.buildPublishPreview(32, { lastDate: "30/06/2026" });
    expect(p.gate.allowed).toBe(false);
    expect(p.refusalCode).toBe("date_conflict_field_mismatch");
    expect((await service.buildPublishPreview(32, { lastDate: "15/07/2026" })).gate.allowed).toBe(true);
  });
});

describe("C2 — rejected dates elsewhere in the content", () => {
  test("accept proposed, dates-only update: the published prose still giving 30 June blocks publishing", async () => {
    setup({ body: DATES_ONLY });
    await decide("accept_proposed");
    const r = await publish({ lastDate: "" });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe("date_conflict_rejected_value_in_content");
    expect(r.body.rejectedMentions).toEqual([
      expect.objectContaining({ fact: "application_last_date", rejectedValue: "30 June 2026", section: "Short Information", reason: "same_fact_context" })
    ]);
    m.expectNoSideEffects();
  });

  test("the same calendar date under another fact (Fee Payment Last Date : 30 June 2026) is kept and not reported", async () => {
    setup();
    await decide("accept_proposed");
    const preview = await service.buildPublishPreview(32, {});
    expect(preview.gate.rejectedMentions).toEqual([]);
    expect(preview.combinedText).toMatch(/Fee Payment Last Date : 30 June 2026/);
    const r = await publish({ lastDate: "" });
    expect(r.statusCode).toBe(200);
    expect(saved().text).toMatch(/Fee Payment Last Date : 30 June 2026/);
    expect(saved().text).toMatch(/Exam Date : 08\.09\.2026/);
    expect(saved().text).toMatch(/Official Website=https:\/\/example\.gov\.in\//);
    expect(saved().text).not.toMatch(/Online Apply Last Date : 30 June 2026/);
    // Preview, saved row, HTML-builder input and finalize payload are the same content.
    expect(saved().text).toBe(preview.combinedText);
    expect(m.pipeline.buildJobHtml.mock.calls[0][0].text).toBe(saved().text);
    expect(finalized().publishedContent.text).toBe(saved().text);
  });

  test("accept existing: the update's prose announcing the rejected 15 July blocks publishing", async () => {
    setup();
    await decide("accept_existing");
    const r = await publish({ lastDate: "" });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe("date_conflict_rejected_value_in_content");
    expect(r.body.rejectedMentions[0]).toMatchObject({ rejectedValue: "15 July 2026", section: "Short Information" });
  });

  test.each([
    ["How To Apply prose for the same fact", "[Section: How To Apply]\nApply online before 15 July 2026.", "same_fact_context"],
    ["a sentence with no fact", "[Section: Important Instructions]\nNote: 15.07.2026.", "ambiguous_context"],
    ["an ambiguous label row", "Last Date : 15 July 2026", "ambiguous_row"]
  ])("accept existing + %s → refused (%s)", async (_name, extra, reason) => {
    setup({ body: extra.startsWith("[Section:") ? `${DATES_ONLY}\n\n${extra}` : `${DATES_ONLY}\n${extra}` });
    await decide("accept_existing");
    const p = await service.buildPublishPreview(32, {});
    expect(p.gate.allowed).toBe(false);
    expect(p.gate.rejectedMentions.map((x) => x.reason)).toContain(reason);
  });

  test("a fee sentence on the rejected date is another fact and does not block", async () => {
    setup({ body: `${DATES_ONLY}\n\n[Section: Application Fee]\nFee can be paid till 15 July 2026.` });
    await decide("accept_existing");
    const p = await service.buildPublishPreview(32, {});
    expect(p.gate.rejectedMentions).toEqual([]);
    expect(p.gate.allowed).toBe(true);
    expect(p.combinedText).toMatch(/Fee can be paid till 15 July 2026\./);
  });
});

describe("C2/C3 — canonical facts after a decision", () => {
  const { storeVerifiedFactsAfterPublish } = jest.requireActual("../server/lib/recruitment/lifecycleAtomicPublish");
  const { buildCanonicalVerifiedFacts } = require("../server/lib/recruitment/documentIntelligence/canonicalFacts");

  /**
   * Real publish of the draft, then the real fact store for that draft. `shape` is the draft's
   * documentIntelligence / templateExtraction shape (a Template Builder shape is given to the fact
   * store only: the Template Builder publish gate is outside this test).
   */
  async function publishAndStore(shape, { decision = "accept_proposed", body = UPDATE, publishWithShape = !shape.templateExtraction } = {}) {
    setup({ body, payloadExtra: publishWithShape ? shape : {} });
    await decide(decision);
    const r = await publish({ lastDate: "" });
    expect(r.statusCode).toBe(200);
    const enterpriseRepo = require("../server/repositories/enterprise/recruitmentEnterprise.repository");
    const out = await storeVerifiedFactsAfterPublish({ recruitmentId: 14, draft: { id: 32, payload: { ...clone(shared.store.payload), ...clone(shape) } }, eventType: "correction", publishedContent: finalized().publishedContent, approvedBy: "admin", repo: enterpriseRepo });
    return { out, meta: shared.extWrites[0] && shared.extWrites[0].patch.metadata };
  }

  test("a rejected date cannot come back as sourceVerified through a loose text match", () => {
    const c = {
      conflictId: "dc-0123456789abcdef",
      fact: "application_last_date",
      status: "resolved",
      resolution: { decision: "accept_existing", chosenCandidateId: "c-1", chosenValue: "30 June 2026", rejected: [{ value: "15 July 2026", origin: "proposed" }], by: "admin", at: "2026-10-20T00:00:00.000Z", revision: 1 }
    };
    const text = "[Section: Important Dates]\nOnline Apply Last Date : 30 June 2026\nFee Payment Last Date : 15 July 2026";
    const grounded = {
      application_last_date: { value: "15.07.2026", page: 1, evidence: "extended to 15.07.2026" },
      important_dates: [
        { label: "Last Date to Apply", value: "15.07.2026", page: 1, evidence: "extended to 15.07.2026" },
        { label: "Fee Payment Last Date", value: "15.07.2026", page: 1, evidence: "fee by 15.07.2026" }
      ]
    };
    const before = buildCanonicalVerifiedFacts({ groundedFacts: grounded, publishedText: text });
    expect(before.facts.important_dates.find((d) => d.label === "Last Date to Apply")).toMatchObject({ sourceVerified: true });
    const after = buildCanonicalVerifiedFacts({ groundedFacts: grounded, publishedText: text, dateConflicts: [c] });
    expect(after.facts.important_dates.map((d) => d.label)).toEqual(["Fee Payment Last Date"]);
    expect(after.facts.important_dates[0]).toMatchObject({ sourceVerified: true });
    expect(after.provenance.excluded).toEqual(expect.arrayContaining([expect.objectContaining({ field: "important_dates:Last Date to Apply", reason: "rejected_by_date_conflict_decision" })]));
    expect(after.facts.application_last_date).toMatchObject({ value: "30 June 2026", sourceVerified: false, humanApproved: true, dateConflictDecision: expect.objectContaining({ conflictId: c.conflictId, decision: "accept_existing", rejected: ["15 July 2026"], revision: 1 }) });
  });

  test("a form value disagreeing with the decision is never stored as the canonical date", () => {
    const c = { conflictId: "dc-0123456789abcdef", fact: "application_last_date", status: "resolved", resolution: { decision: "accept_proposed", chosenValue: "15 July 2026", rejected: [{ value: "30 June 2026" }], revision: 1 } };
    const out = buildCanonicalVerifiedFacts({ publishedText: "[Section: Important Dates]\nLast Date to Apply : 15 July 2026", publishedFields: { lastDate: "30/06/2026" }, dateConflicts: [c] });
    expect(out.facts.application_last_date).toBeUndefined();
    expect(out.provenance.excluded).toEqual([expect.objectContaining({ field: "application_last_date", reason: "differs_from_date_decision" })]);
  });

  test("draft with documentIntelligence.facts: accepted value stored with the decision; old rows superseded", async () => {
    const { out, meta } = await publishAndStore({ documentIntelligence: { facts: { application_last_date: { value: "15.07.2026", page: 1, evidence: "extended to 15.07.2026", confidence: "high" } } } });
    expect(out.skipped).toBe(false);
    // Same date as the published "15 July 2026": stored with its grounded spelling and evidence.
    expect(meta.verifiedFacts.application_last_date).toMatchObject({ value: "15.07.2026", humanValue: "15.07.2026", sourceVerified: true, evidence: "extended to 15.07.2026", dateConflictDecision: expect.objectContaining({ decision: "accept_proposed", rejected: ["30 June 2026"], revision: 1, by: "admin" }) });
    expect(meta.verifiedFacts.important_dates.map((d) => d.label)).toEqual(["Fee Payment Last Date"]);
    expect(meta.verifiedFactsSource).toMatchObject({
      factsBasis: "document_intelligence",
      supersededByDateDecision: [
        { field: "application_last_date", value: "30 June 2026" },
        { field: "important_dates:Online Apply Last Date", value: "30 June 2026" }
      ]
    });
    expect(meta.verifiedFactsSource.dateConflictDecisions).toEqual([expect.objectContaining({ fact: "application_last_date", decision: "accept_proposed", chosenValue: "15 July 2026", revision: 1, by: "admin" })]);
  });

  test("Template Builder draft without documentIntelligence.facts: canonical facts are updated, evidence only from reviewer-verified fields", async () => {
    const reviewEvidence = {
      fields: [
        { field: "application_last_date", label: null, value: "15.07.2026", page: 1, evidence: "Last date extended to 15.07.2026", sourceFound: true, status: "verified" },
        { field: "vacancy_count", label: null, value: "999", page: 1, evidence: "999 posts", sourceFound: true, status: "extracted" }
      ]
    };
    const { out, meta } = await publishAndStore({ documentIntelligence: { reviewEvidence, templateBuilder: true }, templateExtraction: { runId: 1 } });
    expect(out.skipped).toBe(false);
    expect(meta.verifiedFacts.application_last_date).toMatchObject({ value: "15.07.2026", sourceVerified: true, page: 1, evidence: "Last date extended to 15.07.2026", dateConflictDecision: expect.objectContaining({ decision: "accept_proposed" }) });
    // Unchanged exam date keeps its earlier verification; the unverified Template Builder value is not evidence.
    expect(meta.verifiedFacts.exam_date).toMatchObject({ value: "08.09.2026", sourceVerified: true, evidence: "Exam on 08.09.2026" });
    expect(meta.verifiedFacts.vacancy_count).toMatchObject({ value: "120", sourceVerified: false, evidence: null });
    expect(meta.verifiedFacts.important_dates.map((d) => d.value)).toEqual(["30 June 2026"]);
    expect(meta.verifiedFacts.important_dates[0].label).toBe("Fee Payment Last Date");
    expect(meta.verifiedFactsSource).toMatchObject({ factsBasis: "template_builder_review_evidence", draftId: 32 });
  });

  test("Template Builder draft whose new date has no verified evidence: stored as human-approved, not source-verified", async () => {
    const { meta } = await publishAndStore({ documentIntelligence: { reviewEvidence: { fields: [] }, templateBuilder: true }, templateExtraction: { runId: 1 } });
    expect(meta.verifiedFacts.application_last_date).toMatchObject({ value: "15 July 2026", sourceVerified: false, humanApproved: true, page: null, evidence: null });
    expect(meta.verifiedFacts.application_last_date.value).not.toBe("30 June 2026");
  });

  test("accept existing on a Template Builder draft keeps the stored verified value and records the decision", async () => {
    const { meta } = await publishAndStore({ documentIntelligence: { reviewEvidence: { fields: [] }, templateBuilder: true }, templateExtraction: { runId: 1 } }, { decision: "accept_existing", body: DATES_ONLY });
    expect(meta.verifiedFacts.application_last_date).toMatchObject({ value: "30 June 2026", sourceVerified: true, dateConflictDecision: expect.objectContaining({ decision: "accept_existing", rejected: ["15 July 2026"] }) });
  });

  test("a plain draft with neither facts nor decisions is still skipped (unchanged behaviour)", async () => {
    const out = await storeVerifiedFactsAfterPublish({ recruitmentId: 14, draft: { id: 5, payload: { data: "x" } }, publishedContent: { text: "[Section: Important Dates]\nExam Date : 01.01.2027", dateConflicts: [] }, repo: { getByRecruitmentId: jest.fn(), upsertExtended: jest.fn() } });
    expect(out).toEqual({ skipped: true, reason: "no_verified_facts" });
  });
});
