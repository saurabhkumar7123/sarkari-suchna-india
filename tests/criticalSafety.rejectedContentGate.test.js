"use strict";

/**
 * Manual Publish refuses content the Review Center already rejected (same monitored update, same
 * specific source URL, or the same substantive content) until it is reviewed again or overridden
 * with a written reason that is audited on the publish transaction. Generic evidence never matches.
 * The pure guard is tested directly; the real generatePage controller runs with every side effect
 * mocked (no MySQL, no files).
 */

const guard = require("../server/lib/recruitment/rejectedContentGuard");
const { loadManualPublish, unloadManualPublish, plainDraft, BODY_TEXT } = require("./helpers/manualPublishHarness");

const LONG_TEXT = [
  "[Section: Short Information]",
  "Uttar Pradesh Public Service Commission has released the main examination admit card for the combined state",
  "upper subordinate services recruitment. Candidates who qualified in the preliminary examination can download",
  "the hall ticket from the official website using registration number and date of birth before the exam date.",
  "[Section: Important Dates]",
  "Mains Exam Date : 14.12.2026",
  "Admit Card Available : 01.12.2026"
].join("\n");
const OTHER_TEXT = LONG_TEXT.replace("Uttar Pradesh Public Service Commission", "Bihar Public Service Commission").replace("14.12.2026", "21.12.2026");
const PDF = "https://uppsc.up.nic.in/admit-card-mains.pdf";

function rejectedRow(extra = {}) {
  return {
    id: 43,
    update_id: null,
    source_url: null,
    status: "rejected",
    decision: "reject",
    raw_notice: null,
    processor_output: { draftId: 48 },
    payload: {},
    draft_payload: { title: "Rejected", data: LONG_TEXT },
    ...extra
  };
}

function evaluate({ draft = plainDraft({ payload: { title: "New", data: LONG_TEXT } }), text = LONG_TEXT, rejected = [rejectedRow()], own = [], live = null } = {}) {
  const candidate = guard.candidateEvidence({ draftRow: draft, draftId: draft ? draft.id : null, publishText: text, ownReviewRows: own });
  return guard.evaluateRejectedContent({ candidate, rejectedRows: rejected, ownReviewRows: own, existingPageText: live });
}

describe("rejected-content guard (pure)", () => {
  test("source URLs compare scheme-, www-, fragment-, tracking- and trailing-slash-insensitively; site roots are generic", () => {
    const key = (u) => guard.normalizeSourceUrl(u);
    expect(key("https://www.UPPSC.up.nic.in/admit-card-mains.pdf/#top").key).toBe(key("http://uppsc.up.nic.in/admit-card-mains.pdf?utm_source=x").key);
    expect(key("https://uppsc.up.nic.in/notice.pdf?id=2").key).not.toBe(key("https://uppsc.up.nic.in/notice.pdf?id=3").key);
    expect(key("https://uppsc.up.nic.in/").generic).toBe(true);
    expect(key("https://uppsc.up.nic.in/index.html").generic).toBe(true);
    expect(key(PDF).generic).toBe(false);
    expect(key("ftp://uppsc.up.nic.in/a.pdf")).toBeNull();
    expect(key("not a url")).toBeNull();
  });

  test("content fingerprints ignore case, spacing, markup and section markers; short content is generic", () => {
    const a = guard.contentFingerprint(LONG_TEXT);
    const b = guard.contentFingerprint(`<p>${LONG_TEXT.toUpperCase().replace(/\n/g, "\n\n   ")}</p>`);
    expect(a.hash).toBe(b.hash);
    expect(a.generic).toBe(false);
    expect(guard.contentFingerprint(BODY_TEXT).generic).toBe(true);
    expect(guard.contentFingerprint(OTHER_TEXT).hash).not.toBe(a.hash);
  });

  test("exact match: same monitored update → definitive, publish held", () => {
    const out = evaluate({
      draft: plainDraft({ payload: { title: "New", data: OTHER_TEXT, updateId: 21 } }),
      text: OTHER_TEXT,
      rejected: [rejectedRow({ update_id: 21, draft_payload: null })]
    });
    expect(out).toMatchObject({ ok: false, statusCode: 409, code: "rejected_content_review_required", strength: "definitive" });
    expect(out.matches).toEqual([{ reviewId: 43, draftId: 48, strength: "definitive", evidence: [{ kind: "same_monitored_update", strength: "definitive", updateId: 21 }] }]);
  });

  test("exact match: same specific source URL (from the draft or the review row) → definitive", () => {
    const out = evaluate({
      draft: plainDraft({ payload: { title: "New", data: OTHER_TEXT, sourceUrl: "http://www.uppsc.up.nic.in/admit-card-mains.pdf" } }),
      text: OTHER_TEXT,
      rejected: [rejectedRow({ source_url: PDF })]
    });
    expect(out).toMatchObject({ ok: false, strength: "definitive" });
    expect(out.matches[0].evidence).toEqual([expect.objectContaining({ kind: "same_source_url" })]);
  });

  test("same substantive content → possible match, still held for review", () => {
    const out = evaluate({ text: LONG_TEXT.replace(/\n/g, "  \n") });
    expect(out).toMatchObject({ ok: false, code: "rejected_content_review_required", strength: "possible" });
    expect(out.matches[0].evidence).toEqual([expect.objectContaining({ kind: "same_content_fingerprint", strength: "possible" })]);
    expect(out.message).toMatch(/matches review item #43/);
  });

  test("generic evidence is never definitive: a site-root URL or short boilerplate content does not block", () => {
    const rootUrl = evaluate({
      draft: plainDraft({ payload: { title: "New", data: OTHER_TEXT, sourceUrl: "https://uppsc.up.nic.in/" } }),
      text: OTHER_TEXT,
      rejected: [rejectedRow({ source_url: "https://uppsc.up.nic.in" })]
    });
    expect(rootUrl).toMatchObject({ ok: true, matches: [] });
    expect(rootUrl.ignored).toEqual([{ reviewId: 43, kind: "generic_source_url" }]);
    const boiler = evaluate({ draft: plainDraft(), text: BODY_TEXT, rejected: [rejectedRow({ draft_payload: { data: BODY_TEXT } })] });
    expect(boiler).toMatchObject({ ok: true, matches: [], ignored: [{ reviewId: 43, kind: "generic_content" }] });
  });

  test("unrelated content and changed content do not match", () => {
    expect(evaluate({ draft: plainDraft({ payload: { title: "New", data: OTHER_TEXT } }), text: OTHER_TEXT })).toMatchObject({ ok: true, matches: [] });
    const changed = LONG_TEXT.replace("14.12.2026", "15.12.2026");
    expect(evaluate({ draft: plainDraft({ payload: { title: "New", data: changed } }), text: changed })).toMatchObject({ ok: true, matches: [] });
  });

  test("missing evidence: a rejected item whose draft was deleted has no content evidence — reported, never a match by itself", () => {
    const out = evaluate({ rejected: [rejectedRow({ draft_payload: null })] });
    expect(out).toMatchObject({ ok: true, matches: [], missingEvidence: [43] });
    const noDraftCandidate = evaluate({ draft: null, text: LONG_TEXT, rejected: [rejectedRow({ draft_payload: null, update_id: 21, source_url: PDF })] });
    expect(noDraftCandidate).toMatchObject({ ok: true, matches: [], missingEvidence: [43] });
  });

  test("the rejected item of this same draft is left to the Review Center state guard", () => {
    expect(evaluate({ draft: plainDraft({ id: 48, payload: { title: "Same", data: LONG_TEXT } }) })).toMatchObject({ ok: true, matches: [] });
  });

  test("an approved review item of the draft's own is the new review: matches are reported, publish allowed", () => {
    const out = evaluate({ own: [{ id: 50, status: "approved", decision: "approve", processor_output: { draftId: 77 }, payload: {} }] });
    expect(out).toMatchObject({ ok: true, reviewedBy: [50] });
    expect(out.matches).toHaveLength(1);
    const pending = evaluate({ own: [{ id: 51, status: "pending", decision: "none", processor_output: { draftId: 77 }, payload: {} }] });
    expect(pending.ok).toBe(false);
  });

  test("content already live on the target page is not a bypass", () => {
    expect(evaluate({ live: LONG_TEXT })).toMatchObject({ ok: true, matches: [], ignored: [{ reviewId: 43, kind: "already_live_on_target_page" }] });
  });

  test("own review rows contribute update identity", () => {
    const out = evaluate({
      draft: plainDraft({ payload: { title: "New", data: OTHER_TEXT } }),
      text: OTHER_TEXT,
      own: [{ id: 52, update_id: 33, status: "pending", processor_output: { draftId: 77 }, payload: {} }],
      rejected: [rejectedRow({ processor_output: { draftId: 48, updateId: 33 }, draft_payload: null })]
    });
    expect(out).toMatchObject({ ok: false, strength: "definitive" });
  });
});

describe("Manual Publish: rejected-content gate (real controller, mocked side effects)", () => {
  const REVIEW_SERVICE = "../server/services/recruitmentReview.service";
  const SCHEMA_GUARD = "../server/lib/enterprise/base/schemaGuard";
  const AUDIT_REPO = "../server/repositories/enterprise/auditEnterprise.repository";
  let h;
  let reviews;
  let schemaGuard;
  let auditRepo;

  function load({ rejected = [rejectedRow()], own = [], auditTable = true } = {}) {
    reviews = {
      listReviewItemsForDraft: jest.fn(async () => own),
      listReviewItemsForPage: jest.fn(async () => own),
      listRejectedReviewEvidence: jest.fn(async () => rejected)
    };
    schemaGuard = { tableExists: jest.fn(async (name) => (name === "automation_audit_log" ? auditTable : false)) };
    auditRepo = { recordEvent: jest.fn(async () => ({})) };
    jest.doMock(SCHEMA_GUARD, () => schemaGuard);
    jest.doMock(AUDIT_REPO, () => auditRepo);
    h = loadManualPublish();
    jest.doMock(REVIEW_SERVICE, () => reviews);
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ payload: { title: "Manual", data: LONG_TEXT } }));
    return h;
  }
  const overrideInserts = () => h.conn.query.mock.calls.filter(([sql]) => /INSERT INTO automation_audit_log/.test(sql));
  const publish = (extra = {}) => h.publish({ generatorDraftId: 77, content: LONG_TEXT, text: LONG_TEXT, ...extra });

  afterEach(() => {
    for (const p of [REVIEW_SERVICE, SCHEMA_GUARD, AUDIT_REPO]) jest.dontMock(p);
    unloadManualPublish();
  });

  test("matching rejected content → 409 with the matches; rolled back, nothing written, refusal recorded", async () => {
    load();
    const res = await publish();
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({
      code: "rejected_content_review_required",
      rejectedContent: { strength: "possible", matches: [expect.objectContaining({ reviewId: 43 })], overrideReasonMinLength: 15 }
    });
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
    expect(overrideInserts()).toEqual([]);
    expect(auditRepo.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "publish_refused", action: "manual_publish.rejected_content", actor: "editor", status: "rejected", entityId: 77 })
    );
    // Evidence is read with the draft locked (inside the publish transaction).
    expect(h.drafts.lockDraftForUpdate.mock.invocationCallOrder[0]).toBeLessThan(reviews.listRejectedReviewEvidence.mock.invocationCallOrder.at(-1));
  });

  test("unrelated and changed content publish normally (stopped before commit)", async () => {
    load();
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ payload: { title: "Manual", data: OTHER_TEXT } }));
    h.stopBeforeCommit();
    const res = await publish({ content: OTHER_TEXT, text: OTHER_TEXT });
    expect(res.body.code).toBe("page_html_stage_failed");
    expect(h.pipeline.stageJobHtmlFile).toHaveBeenCalled();
    expect(overrideInserts()).toEqual([]);
  });

  test("an approved review item of this draft keeps the normal publish flow (commits, no override row)", async () => {
    load({ own: [{ id: 50, status: "approved", decision: "approve", processor_output: { draftId: 77 }, payload: {} }] });
    const res = await publish();
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(h.conn.commit).toHaveBeenCalled();
    expect(overrideInserts()).toEqual([]);
  });

  test("evidence that cannot be read refuses the publish (503, fail closed)", async () => {
    load();
    reviews.listRejectedReviewEvidence.mockRejectedValue(new Error("ER_LOCK_WAIT_TIMEOUT"));
    const res = await publish();
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe("rejected_content_check_unavailable");
    h.expectNoSideEffects();
  });

  test("override with a too-short or non-text reason → 400, nothing written, no override row", async () => {
    load();
    for (const reason of ["ok", "   short     "]) {
      const res = await publish({ rejectedContentOverrideReason: reason });
      expect(res.statusCode).toBe(400);
      expect(res.body.code).toBe("rejected_content_override_reason_invalid");
    }
    h.expectNoSideEffects();
    expect(overrideInserts()).toEqual([]);
  });

  test("override with a written reason: audit row on the publish transaction, then the publish commits", async () => {
    load();
    const res = await publish({ rejectedContentOverrideReason: "  Source re-verified with the commission; earlier reject was a wrong recruitment.  " });
    expect(res.statusCode).toBe(200);
    const inserts = overrideInserts();
    expect(inserts).toHaveLength(1);
    const [sql, params] = inserts[0];
    expect(sql).toMatch(/VALUES \('publish_override', 'workflow'/);
    expect(params.slice(0, 4)).toEqual(["editor", "generator_draft", 77, "manual_publish.rejected_content_override"]);
    const detail = JSON.parse(params[4]);
    expect(detail).toMatchObject({
      workflow: "manual_publish",
      reason: "Source re-verified with the commission; earlier reject was a wrong recruitment.",
      strength: "possible",
      matches: [{ reviewId: 43, draftId: 48, strength: "possible", evidence: ["same_content_fingerprint"] }],
      pageSlug: "ssc-chsl-2026"
    });
    expect(JSON.stringify(detail)).not.toContain("Uttar Pradesh");
    expect(params[7]).toBe("req-1");
    // Same connection, before COMMIT: the override exists exactly when the publish committed.
    const insertOrder = h.conn.query.mock.invocationCallOrder[h.conn.query.mock.calls.indexOf(inserts[0])];
    expect(insertOrder).toBeLessThan(h.conn.commit.mock.invocationCallOrder[0]);
  });

  test("override audit cannot be written → rollback, nothing published", async () => {
    load();
    h.conn.query.mockImplementation(async (sql) => {
      if (/INSERT INTO automation_audit_log/.test(sql)) throw new Error("ER_DISK_FULL");
      return [[]];
    });
    const res = await publish({ rejectedContentOverrideReason: "Reviewed again by the editor in charge today." });
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe("publish_override_audit_failed");
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
  });

  test("no audit table → an override is impossible (503), nothing published", async () => {
    load({ auditTable: false });
    const res = await publish({ rejectedContentOverrideReason: "Reviewed again by the editor in charge today." });
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe("publish_override_audit_unavailable");
    h.expectNoSideEffects();
  });

  test("a live-page edit without a draft is checked on content too; republishing the page's own live content is allowed", async () => {
    load();
    h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ id: 600, slug: "uppsc-mains", recruitment_id: null, raw_text: "old live text of the page" });
    const blocked = await h.publish({ oldSlug: "uppsc-mains", id: 600, content: LONG_TEXT, text: LONG_TEXT });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.body.code).toBe("rejected_content_review_required");
    expect(h.pageRepository.updatePageBySlug).not.toHaveBeenCalled();

    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ id: 600, slug: "uppsc-mains", recruitment_id: null, raw_text: LONG_TEXT });
    h.stopBeforeCommit();
    const same = await h.publish({ oldSlug: "uppsc-mains", id: 600, content: LONG_TEXT, text: LONG_TEXT });
    expect(same.body.code).toBe("page_html_stage_failed");
  });

  test("no rejected items: the gate is silent", async () => {
    load({ rejected: [] });
    h.stopBeforeCommit();
    const res = await publish();
    expect(res.body.code).toBe("page_html_stage_failed");
    expect(auditRepo.recordEvent).not.toHaveBeenCalled();
  });
});

describe("rejected-content evidence query", () => {
  afterEach(() => {
    jest.dontMock("../server/config/db");
    jest.resetModules();
  });

  test("rejected rows only (both schemas), newest first, bounded, joined to the linked draft payload; read-only", async () => {
    jest.resetModules();
    const sql = [];
    jest.doMock("../server/config/db", () => ({
      query: jest.fn(async (q, params) => {
        sql.push([q.replace(/\s+/g, " ").trim(), params]);
        if (/information_schema\.columns/.test(q)) {
          return [["event_type", "match_result_json", "confidence", "source_url", "title", "raw_notice_json", "normalized_notice_json", "processor_output_json", "decision", "notes"].map((c) => ({ columnName: c }))];
        }
        if (/information_schema\.tables/.test(q)) return [[{ ok: 1 }]];
        return [[{ id: 43, review_status: "rejected", source_url: PDF, processor_output_json: '{"draftId":48}', payload_json: "{}", draft_payload: JSON.stringify({ data: "x" }) }]];
      })
    }));
    const repo = require("../server/repositories/recruitmentReview.repository");
    const rows = await repo.findRejectedWithDraftPayload();
    expect(rows).toEqual([expect.objectContaining({ id: 43, status: "rejected", source_url: PDF, draft_payload: { data: "x" } })]);
    const [q, params] = sql.find(([s]) => /FROM recruitment_review_queue q/.test(s));
    expect(q).toMatch(/^SELECT q\.id, .*gd\.payload AS draft_payload FROM recruitment_review_queue q LEFT JOIN generator_drafts gd ON gd\.id = CAST\(/);
    expect(q).toMatch(/WHERE q\.review_status = 'rejected' ORDER BY q\.id DESC LIMIT \?$/);
    expect(params).toEqual([2000]);
    expect(sql.every(([s]) => /^SELECT/.test(s))).toBe(true);
  });
});
