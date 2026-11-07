"use strict";

/**
 * One label table for detection, merge and canonical facts (lib/recruitment/dateFactLabels.js);
 * equivalent date spellings; and detection-only reading of Important Dates tables. Synthetic
 * fixtures only; PDF extraction is not involved.
 */

const labels = require("../server/lib/recruitment/dateFactLabels");
const dc = require("../server/lib/recruitment/dateConflicts");
const { resolveCombinedPreviewText } = require("../server/lib/recruitment/preparationPipeline/updateMergeContext");
const { mergeStructuredPublisherDocuments, DATE_LABEL_ALIASES, dateComparable } = require("../server/lib/recruitment/preparationPipeline/structuredNormalizeMerge");
const { buildCanonicalVerifiedFacts, FIELD_LABELS } = require("../server/lib/recruitment/documentIntelligence/canonicalFacts");
const { normalizeKeyValueLine } = require("../server/utils/canonicalPublisherFormat");

const EXISTING = `[Section: Short Information]
Example Board.

[Section: Important Dates]
Online Apply Start Date : 01 June 2026
Online Apply Last Date : 30 June 2026
Exam Date : 08.09.2026

[Section: Important Links]
Official Website=https://example.gov.in/`;

function analyze(update, existing = EXISTING, resolutions = null) {
  const combinedText = resolveCombinedPreviewText(existing, update, {});
  return { combinedText, ...dc.analyzeCombinedDates({ existingText: existing, combinedText, updateText: update, resolutions }) };
}

describe("label classification", () => {
  test.each([
    ["Last Date to Apply", "application_last_date", "exact"],
    ["Closing Date", "application_last_date", "exact"],
    ["Application Deadline", "application_last_date", "exact"],
    ["Apply Last Date", "application_last_date", "exact"],
    ["Last Date for Online Application", "application_last_date", "exact"],
    ["आवेदन की अंतिम तिथि", "application_last_date", "exact"],
    ["Apply Start", "application_start_date", "exact"],
    ["Application Start", "application_start_date", "exact"],
    ["Online Application Start Date", "application_start_date", "exact"],
    ["आवेदन प्रारंभ तिथि", "application_start_date", "exact"],
    ["Fee Payment", "fee_payment_last_date", "inferred"],
    ["Fee Last Date", "fee_payment_last_date", "exact"],
    ["शुल्क भुगतान की अंतिम तिथि", "fee_payment_last_date", "exact"],
    ["Correction Window", "correction_window", "exact"],
    ["Admit Card Available", "admit_card_release_date", "exact"],
    ["Admit Card", "admit_card_release_date", "inferred"],
    ["Answer Key Release Date", "answer_key_release_date", "exact"],
    ["CBT Exam Date", "exam_date_cbt", "exact"],
    ["Tier-I Exam Date", "exam_date_tier_1", "exact"],
    ["Tier II Exam Date", "exam_date_tier_2", "exact"],
    ["Date of Examination", "exam_date", "exact"],
    ["परीक्षा की तिथि", "exam_date", "exact"],
    ["Result Date", "result_date", "exact"],
    ["Final Result Date", "final_result_date", "exact"]
  ])("%s → %s (%s)", (label, fact, confidence) => {
    expect(labels.classifyDateLabel(label)).toMatchObject({ fact, confidence });
  });

  test.each([
    ["Last Date", ["application_last_date", "fee_payment_last_date"]],
    ["Result", ["result_date", "final_result_date"]],
    ["Application Dates", ["application_start_date", "application_last_date"]],
    ["Release Date", ["admit_card_release_date", "answer_key_release_date", "result_date"]]
  ])("ambiguous: %s is not assigned a fact", (label, candidates) => {
    expect(labels.classifyDateLabel(label)).toEqual({ fact: null, confidence: "ambiguous", candidates });
  });

  test("notification and age reference dates are their own facts", () => {
    expect(labels.classifyDateLabel("Date of Notification")).toMatchObject({ fact: "notification_date", confidence: "exact" });
    expect(labels.classifyDateLabel("Age Limit as on")).toMatchObject({ fact: "age_as_on_date", confidence: "exact" });
    const c = { conflictId: "dc-0123456789abcdef", fact: "application_last_date", factLabel: "Application Last Date", status: "resolved", candidates: [{ candidateId: "c-a", origin: "existing", value: "30 June 2026" }, { candidateId: "c-b", origin: "proposed", value: "15 July 2026" }], resolution: { chosenCandidateId: "c-b", chosenValue: "15 July 2026" } };
    expect(dc.rejectedValueMentions("[Section: Important Dates]\nNotification Date : 30 June 2026\nAge Limit as on : 30.06.2026\n\n[Section: Age Limit]\nAge is counted as on 30 June 2026.", [c])).toEqual([]);
  });

  test("unrelated or unknown labels have no fact", () => {
    expect(labels.classifyDateLabel("General")).toEqual({ fact: null, confidence: null, candidates: [] });
    expect(labels.classifyDateLabel("Some Event")).toMatchObject({ fact: null, confidence: null });
  });

  test("merge alias groups, detection and canonical facts read labels from the same table", () => {
    for (const [fact, keys] of Object.entries(DATE_LABEL_ALIASES)) {
      for (const k of keys) expect(labels.dateFactForLabel(k)).toBe(fact);
    }
    for (const field of labels.CANONICAL_DATE_FIELDS) {
      for (const l of FIELD_LABELS[field]) expect(labels.factsForCanonicalField(field)).toContain(labels.dateFactForLabel(l));
    }
    expect(FIELD_LABELS.application_last_date).not.toContain("last date");
    expect(Object.values(DATE_LABEL_ALIASES).flat()).not.toEqual(expect.arrayContaining(["last date", "result", "release date"]));
  });
});

describe("equivalent date spellings", () => {
  test.each(["15 July 2026", "July 15, 2026", "15/07/26", "15/07/2026", "15-07-2026", "15.07.2026", "15th July, 2026", "15-Jul-2026"])("%s is the same calendar date", (v) => {
    expect(dateComparable(v)).toBe("2026-07-15");
  });

  test("time spellings compare equal; a time and no time are not silently treated as the same value", () => {
    expect(dateComparable("15 July 2026 (11:59 PM)")).toBe(dateComparable("15.07.2026 23:59"));
    expect(dateComparable("15 July 2026 11.59 p.m.")).toBe(dateComparable("15/07/2026 23:59"));
    expect(dateComparable("15 July 2026 (11:59 PM)")).not.toBe(dateComparable("15 July 2026"));
  });

  test("an equivalent spelling under an alias is not a conflict", () => {
    const a = analyze("[Section: Important Dates]\nApplication Deadline : June 30, 2026");
    expect(a.conflicts).toEqual([]);
    expect(a.gate.allowed).toBe(true);
    expect(a.equivalents).toEqual([expect.objectContaining({ fact: "application_last_date" })]);
  });
});

describe("aliases and false positives in detection", () => {
  test.each([
    ["Application Deadline", "application_last_date"],
    ["Apply Last Date", "application_last_date"],
    ["Last Date for Online Application", "application_last_date"],
    ["Apply Start", "application_start_date"],
    ["Date of Examination", "exam_date"]
  ])("%s with another date is a conflict for %s", (label, fact) => {
    const a = analyze(`[Section: Important Dates]\n${label} : 20 July 2026`);
    expect(a.conflicts.map((c) => c.fact)).toEqual([fact]);
    expect(a.gate).toMatchObject({ allowed: false, unresolved: 1 });
  });

  test("a fee deadline on another date is a different fact, not an application conflict", () => {
    const a = analyze("[Section: Important Dates]\nFee Last Date : 05 July 2026");
    expect(a.conflicts).toEqual([]);
    expect(a.gate.allowed).toBe(true);
  });

  test("bare 'Last Date' disagreeing with the published application date needs a person (not auto-assigned)", () => {
    const a = analyze("[Section: Important Dates]\nLast Date : 15 July 2026");
    expect(a.conflicts).toEqual([]);
    expect(a.gate.allowed).toBe(false);
    expect(a.gate.reviewRequired).toEqual([expect.objectContaining({ kind: "ambiguous_label", candidates: ["application_last_date", "fee_payment_last_date"] })]);
    expect(dc.gateRefusalCode(a.gate)).toBe("date_review_required");
  });

  test("bare 'Last Date' with the same date is consistent", () => {
    expect(analyze("[Section: Important Dates]\nLast Date : 30.06.2026").gate.allowed).toBe(true);
  });

  test("'Application Dates' range consistent with the published dates is fine; a different end date needs review", () => {
    expect(analyze("[Section: Important Dates]\nApplication Dates : 01.06.2026 to 30.06.2026").gate.reviewRequired).toEqual([]);
    expect(analyze("[Section: Important Dates]\nApplication Dates : 01.06.2026 to 15.07.2026").gate.reviewRequired.map((r) => r.kind)).toContain("ambiguous_label");
  });

  test("CBT / Tier exam dates are related to the generic exam date: a different value needs review; Tier I vs Tier II stay distinct", () => {
    const cbt = analyze("[Section: Important Dates]\nCBT Exam Date : 10.09.2026");
    expect(cbt.conflicts).toEqual([]);
    expect(cbt.gate.reviewRequired).toEqual([expect.objectContaining({ kind: "related_stage_dates" })]);
    const tiers = analyze("[Section: Important Dates]\nTier I Exam Date : 08.09.2026\nTier II Exam Date : 20.12.2026");
    expect(tiers.gate.reviewRequired.filter((r) => r.rows.some((x) => /Tier II/.test(x.label)) && r.rows.some((x) => /Tier I\b/.test(x.label)))).toEqual([]);
  });

  test("Result Date and bare Result in the same update are flagged when they disagree", () => {
    const a = analyze("[Section: Important Dates]\nResult Date : 01.12.2026\nResult : 05.12.2026");
    expect(a.gate.reviewRequired).toEqual([expect.objectContaining({ kind: "ambiguous_label" })]);
  });

  test("merge: a new alias with the same date adds no duplicate row; with another date both rows are kept and flagged", () => {
    const same = mergeStructuredPublisherDocuments(EXISTING, "[Section: Important Dates]\nApplication Deadline : 30.06.2026", { eventType: "correction" });
    expect(same.text.match(/30 June 2026|30\.06\.2026/g)).toEqual(["30 June 2026"]);
    const other = mergeStructuredPublisherDocuments(EXISTING, "[Section: Important Dates]\nApplication Deadline : 15.07.2026", { eventType: "correction" });
    expect(other.conflicts).toEqual([expect.objectContaining({ fact: "application_last_date", label: "Application Deadline" })]);
  });
});

describe("canonical facts use the same label meanings", () => {
  test("bare 'Last Date' is never stored as the application last date without supporting evidence", () => {
    const text = "[Section: Important Dates]\nLast Date : 15 July 2026";
    const plain = buildCanonicalVerifiedFacts({ publishedText: text });
    expect(plain.facts.application_last_date).toBeUndefined();
    expect(plain.provenance.reviewRequired).toEqual([expect.objectContaining({ field: "application_last_date", reason: "ambiguous_label" })]);
    const grounded = buildCanonicalVerifiedFacts({ publishedText: text, groundedFacts: { application_last_date: { value: "15.07.2026", page: 1, evidence: "last date 15.07.2026" } } });
    expect(grounded.facts.application_last_date).toMatchObject({ sourceVerified: true, evidence: "last date 15.07.2026" });
  });

  test("an exact label wins over the bare label; Closing Date and Online Application Start Date are read", () => {
    const out = buildCanonicalVerifiedFacts({ publishedText: "[Section: Important Dates]\nLast Date : 01 July 2026\nClosing Date : 15 July 2026\nOnline Application Start Date : 01 June 2026\nDate of Examination : 08.09.2026" });
    expect(out.facts.application_last_date.value).toBe("15 July 2026");
    expect(out.facts.application_start_date.value).toBe("01 June 2026");
    expect(out.facts.exam_date.value).toBe("08.09.2026");
  });

  test("admit-card and answer-key release dates are separate canonical facts (never one release date by label order)", () => {
    const out = buildCanonicalVerifiedFacts({ publishedText: "[Section: Important Dates]\nAdmit Card Release Date : 05.02.2027\nAnswer Key Release Date : 01.03.2027" });
    expect(out.facts.admit_card_release_date).toMatchObject({ value: "05.02.2027", humanApproved: true });
    expect(out.facts.answer_key_release_date).toMatchObject({ value: "01.03.2027", humanApproved: true });
    expect(out.facts.release_date).toBeUndefined();
    expect(out.provenance.reviewRequired).toEqual([]);
  });

  test("a bare 'Result' date row is not read as the result link", () => {
    const out = buildCanonicalVerifiedFacts({ publishedText: "[Section: Important Dates]\nResult : 05.12.2026" });
    expect(out.facts.result_url).toBeUndefined();
    expect(out.facts.result_date).toBeUndefined();
  });
});

describe("Important Dates tables (detection only)", () => {
  test("two-cell pipe rows keep each date with its event and join conflict detection", () => {
    const update = "[Section: Important Dates | table]\nEvent | Date\nApplication Start | 01 June 2026\nLast Date to Apply | 15 July 2026\nFee Payment Last Date | 16 July 2026";
    const rows = dc.importantDatesRows(update).map((r) => [r.label, r.value, r.fact, r.format]);
    expect(rows).toEqual([
      ["Application Start", "01 June 2026", "application_start_date", "table"],
      ["Last Date to Apply", "15 July 2026", "application_last_date", "table"],
      ["Fee Payment Last Date", "16 July 2026", "fee_payment_last_date", "table"]
    ]);
    const a = analyze(update);
    expect(a.conflicts.map((c) => c.fact)).toEqual(["application_last_date"]);
    expect(a.conflicts[0].candidates.map((c) => [c.origin, c.value])).toEqual([["existing", "30 June 2026"], ["proposed", "15 July 2026"]]);
    expect(a.equivalents).toEqual([expect.objectContaining({ fact: "application_start_date" })]);
  });

  test("a decision on a table-row conflict removes that row; the time in the kept row is not reformatted", () => {
    const update = "[Section: Important Dates]\nLast Date to Apply | 15 July 2026 (11:59 PM)";
    const first = analyze(update);
    expect(first.combinedText).toContain("Last Date to Apply | 15 July 2026 (11:59 PM)");
    const c = first.conflicts[0];
    const proposed = c.candidates.find((x) => x.origin === "proposed");
    const decided = analyze(update, EXISTING, { [c.conflictId]: { fact: c.fact, basis: c.basis, decision: "accept_proposed", chosenCandidateId: proposed.candidateId, chosen: { value: proposed.value }, revision: 1 } });
    expect(decided.gate.allowed).toBe(true);
    expect(decided.text).toContain("Last Date to Apply | 15 July 2026 (11:59 PM)");
    expect(decided.text).not.toMatch(/Online Apply Last Date : 30 June 2026/);
    expect(decided.text).not.toMatch(/11 : 59/);
  });

  test("space-delimited rows with a known label are read; an unknown label is not guessed", () => {
    expect(dc.importantDatesRows("[Section: Important Dates]\nLast Date to Apply 15 July 2026\nTier I Exam Date 10.09.2026\nSome Event 01.01.2027").map((r) => [r.label, r.fact])).toEqual([
      ["Last Date to Apply", "application_last_date"],
      ["Tier I Exam Date", "exam_date_tier_1"]
    ]);
  });

  test("multi-column table rows need a person; no event gets a guessed date", () => {
    const update = "[Section: Important Dates]\nEvent | Start | End\nOnline Application | 01/07/2026 | 15/07/2026\nFee Payment | 01-07-2026 | 16-07-2026";
    expect(dc.importantDatesRows(update)).toEqual([]);
    const a = analyze(update);
    expect(a.conflicts).toEqual([]);
    expect(a.gate.allowed).toBe(false);
    expect(a.gate.reviewRequired.map((r) => r.kind)).toEqual(["multi_column_table_row", "multi_column_table_row"]);
  });

  test("split rows (label line, date on the next line) need a person; the date is not attached", () => {
    const update = "[Section: Important Dates]\nLast Date to Apply\n15 July 2026";
    expect(dc.importantDatesRows(update)).toEqual([]);
    const a = analyze(update);
    expect(a.gate.reviewRequired).toEqual([expect.objectContaining({ kind: "split_row", line: "Last Date to Apply / 15 July 2026" })]);
  });

  test("an unchanged table already on the published page does not block a later update", () => {
    const page = `${EXISTING.replace("Exam Date : 08.09.2026", "Exam Date : 08.09.2026\nEvent | Start | End\nOnline Application | 01/06/2026 | 30/06/2026")}`;
    const a = analyze("[Section: Important Dates]\nExam Date : 08.09.2026", page);
    expect(a.gate.reviewRequired).toEqual([]);
  });

  test("a time's colon is never turned into a label separator", () => {
    expect(normalizeKeyValueLine("Exam at 10:00 AM")).toBe("Exam at 10:00 AM");
    expect(normalizeKeyValueLine("Exam Time:10:00 AM")).toBe("Exam Time : 10:00 AM");
    const merged = mergeStructuredPublisherDocuments(EXISTING, "[Section: Important Dates]\nReporting at 09:30 AM", { eventType: "correction" });
    expect(merged.text).toContain("Reporting at 09:30 AM");
  });

  test("a labelled row that also contains a pipe keeps its label (fee rows merge as before)", () => {
    const fee = mergeStructuredPublisherDocuments("[Section: Application Fee]\nGeneral : Rs. 100 | SC/ST : Nil", "[Section: Application Fee]\nGeneral : Rs. 200 | SC/ST : Nil", { eventType: "correction" });
    expect(fee.text).toContain("General : Rs. 200 | SC/ST : Nil");
    expect(fee.text).not.toContain("Rs. 100");
  });
});
