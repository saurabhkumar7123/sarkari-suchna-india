"use strict";

/**
 * Stage updates: the existing structured merge never lets one stage's release date overwrite
 * another's, and Manual Publish waits while a stage merge left two values for one date.
 */

const { mergeStructuredPublisherDocuments, FIELD_ACTIONS } = require("../server/lib/recruitment/preparationPipeline/structuredNormalizeMerge");
const { evaluateDraftForPublish } = require("../server/lib/recruitment/publishDraftGuard");
const { evaluateStageMergeGate, sanitizePin } = require("../server/lib/recruitment/draftTemplates/publishGate");

const datesOf = (text) => {
  const m = String(text).match(/\[Section: Important Dates\]\n([\s\S]*?)(?:\n\n\[Section:|$)/);
  return m ? m[1].trim().split("\n") : [];
};

describe("structured merge — stage release dates", () => {
  test("an answer-key 'Release Date' never replaces the admit-card 'Release Date'", () => {
    const existing = "[Section: Important Dates]\nExam Date : 15.01.2027\nRelease Date : 05.01.2027";
    const update = "[Section: Important Dates]\nRelease Date : 01.02.2027";
    const r = mergeStructuredPublisherDocuments(existing, update, { eventType: "answer_key" });
    expect(datesOf(r.text)).toEqual(["Exam Date : 15.01.2027", "Release Date : 05.01.2027", "Release Date : 01.02.2027"]);
    expect(r.conflicts).toEqual([expect.objectContaining({ action: FIELD_ACTIONS.CONFLICT, reason: "ambiguous_stage_label_different_value" })]);
  });

  test("the same release date again stays one row, no conflict", () => {
    const existing = "[Section: Important Dates]\nRelease Date : 05.01.2027";
    const r = mergeStructuredPublisherDocuments(existing, "[Section: Important Dates]\nRelease Date : 5 January 2027", { eventType: "admit_card" });
    expect(datesOf(r.text)).toHaveLength(1);
    expect(datesOf(r.text)[0]).toMatch(/^Release Date : (05\.01\.2027|5 January 2027)$/);
    expect(r.conflicts).toEqual([]);
  });

  test("Admit Card Date and Answer Key Date are separate rows", () => {
    const r = mergeStructuredPublisherDocuments("[Section: Important Dates]\nAdmit Card Date : 05.01.2027", "[Section: Important Dates]\nAnswer Key Date : 01.02.2027", { eventType: "answer_key" });
    expect(datesOf(r.text)).toEqual(["Admit Card Date : 05.01.2027", "Answer Key Date : 01.02.2027"]);
    expect(r.conflicts).toEqual([]);
  });

  test("an unambiguous label keeps the existing update behaviour (extended last date)", () => {
    const r = mergeStructuredPublisherDocuments("[Section: Important Dates]\nOnline Apply Last Date : 30.11.2026", "[Section: Important Dates]\nOnline Apply Last Date : 15.12.2026", { eventType: "correction" });
    expect(datesOf(r.text)).toEqual(["Online Apply Last Date : 15.12.2026"]);
  });
});

describe("stage-merge publish gate", () => {
  const CONFLICT = "[Section: Important Dates]\nAdmit Card Date : 05.01.2027\nAdmit Card Release Date : 07.01.2027";
  const CLEAN = "[Section: Important Dates]\nAdmit Card Date : 05.01.2027";
  const draft = (data, stageUpdates) => ({ id: 41, status: "draft", recruitment_id: 7, payload: { title: "X", data, ...(stageUpdates ? { draftTemplateStageUpdates: stageUpdates } : {}) } });
  const UPD = [{ at: "2026-10-20T00:00:00.000Z", stage: "ADMIT_CARD" }];

  test("drafts without a stage update are not affected (backward compatible)", () => {
    expect(evaluateStageMergeGate(draft(CONFLICT))).toMatchObject({ applies: false, allowed: true });
    expect(evaluateDraftForPublish({ draftRow: draft(CONFLICT), draftId: 41 }).ok).toBe(true);
  });

  test("a stage-updated draft with two values for one date is held", () => {
    const check = evaluateDraftForPublish({ draftRow: draft(CONFLICT, UPD), draftId: 41 });
    expect(check).toMatchObject({ ok: false, httpStatus: 409, code: "stage_update_date_conflict" });
    expect(check.blocks[0].message).toMatch(/Admit Card Date/);
  });

  test("the text being published is checked too", () => {
    const check = evaluateDraftForPublish({ draftRow: draft(CLEAN, UPD), draftId: 41, publishText: CONFLICT });
    expect(check.code).toBe("stage_update_date_conflict");
  });

  test("once a person keeps one row, publishing is allowed", () => {
    expect(evaluateDraftForPublish({ draftRow: draft(CLEAN, UPD), draftId: 41, publishText: CLEAN }).ok).toBe(true);
  });
});

describe("template placeholder publish gate", () => {
  const PIN = { ref: "1", versionId: 2, stage: "NEW_VACANCY" };
  const draft = (data, pin) => ({ id: 51, status: "draft", recruitment_id: null, payload: { title: "X", data, ...(pin ? { draftTemplate: pin } : {}) } });
  const UNFILLED = "[Section: Important Dates]\nExam Date :\n\n[Section: Important Links]\nApply Online|Click Here=";
  const FILLED = "[Section: Important Dates]\nExam Date : 15.01.2027\n\n[Section: Important Links]\nApply Online=https://example.gov.in/apply";

  test("a draft without a template pin is unaffected", () => {
    expect(evaluateDraftForPublish({ draftRow: draft(UNFILLED), draftId: 51, publishText: UNFILLED }).ok).toBe(true);
  });

  test("a template draft with empty rows or URL-less links is held", () => {
    const check = evaluateDraftForPublish({ draftRow: draft(UNFILLED, PIN), draftId: 51, publishText: UNFILLED });
    expect(check).toMatchObject({ ok: false, httpStatus: 409, code: "draft_template_placeholders" });
    expect(check.message).not.toMatch(/Exam Date/);
    expect(check.message).toMatch(/Apply Online \(link without URL\)/);
  });

  test("the text being published decides: filled in the editor → allowed", () => {
    expect(evaluateDraftForPublish({ draftRow: draft(UNFILLED, PIN), draftId: 51, publishText: FILLED }).ok).toBe(true);
  });
});

describe("template pin from a client save", () => {
  test("well-formed pin kept, unknown keys dropped", () => {
    expect(sanitizePin({ ref: "12", versionId: 3, versionNo: 2, sha: "a".repeat(64), stage: "ADMIT_CARD", name: "AC", evil: "<script>" })).toEqual({
      ref: "12",
      versionId: 3,
      versionNo: 2,
      sha: "a".repeat(64),
      stage: "ADMIT_CARD",
      name: "AC"
    });
  });

  test.each([[null], ["12"], [{ ref: "../x" }], [{ ref: "builtin:x" }], [[1]]])("rejects %p", (pin) => {
    expect(sanitizePin(pin)).toBeNull();
  });

  test("a malformed hash is dropped", () => {
    expect(sanitizePin({ ref: "builtin:ADMIT_CARD", sha: "zz" })).toEqual({ ref: "builtin:ADMIT_CARD" });
  });
});
