"use strict";

/**
 * Draft-quality fixes found on real official SSC notices (page layouts reproduced as page text):
 * heading-block eligibility, selection sentence, age-relaxation tables continued on the next page,
 * scribe deadlines, reference dates, exam schedules, wrapped titles, glued vacancy-table rows,
 * corrigendum / vacancy-update rendering, repeated no-draft failures and human-edit sync.
 * No database, network, Redis or AI: AI calls are stubbed to fail, storage is in memory.
 */

const di = require("../server/lib/recruitment/documentIntelligence");
const { groundFacts, REASONS } = require("../server/lib/recruitment/documentIntelligence/grounding");
const { findVacancyTables, SEVERITY } = require("../server/lib/recruitment/documentIntelligence/vacancyTables");
const { renderVerifiedDraft } = require("../server/lib/recruitment/documentIntelligence/draftRenderer");

const noAi = async () => ({ ok: false, error: "ai_disabled_in_test" });
const PDF = "https://ssc.gov.in/notice.pdf";

function extraction(pages) {
  return { text: pages.join("\n"), pages: pages.map((text, i) => ({ page_number: i + 1, text, links: [] })), links: [], documentKind: "text" };
}

function analyze(pages, title = "Notice") {
  return di.analyzeOfficialDocument({
    notice: { title, url: "https://ssc.gov.in/notices" },
    extraction: extraction(pages),
    sourcePdfUrl: PDF,
    candidateRecruitments: [],
    pageCandidates: [],
    chat: noAi,
    useCache: false,
    referenceYear: 2026
  });
}

const codes = (a) => a.validation.warnings.map((w) => w.code);
const INTERNAL = /automatic conversion|conversion failed|no draft was created|draft_error|NOT_EXTRACTED|possiblyIncomplete|GLUED_ROW/i;

/* ------------------------------------------------------------------ */
/* New recruitment notice (layout of the SSC GD 2026 notice)           */
/* ------------------------------------------------------------------ */

const GD_P1 = [
  "STAFF SELECTION COMMISSION",
  "NOTICE",
  "Constable (GD) in Central Armed Police Forces (CAPFs), SSF and Rifleman (GD) in",
  "Assam Rifles Examination, 2026",
  "1. The Staff Selection Commission will hold an open competitive Computer Based Examination.",
  "Online applications are invited from 01.12.2025 to 31.12.2025 (23:00 hours).",
  "Last date for receipt of online applications: 31.12.2025 (23:00 hours)",
  "The recruitment process will consist of Computer Based Examination (CBE), Physical Efficiency Test (PET), Physical Standard Test (PST), Medical Examination and Document Verification.",
  "Application Fee: Rs 100/- (Rupees One Hundred only). Women candidates and candidates belonging to SC, ST and ESM are exempted.",
  "Total vacancies: 25487."
].join("\n");
const GD_P3 = [
  "5.2 Age Limit: 18-23 years as on 01-01-2026.",
  "5.3 Permissible relaxation in upper age limit and the category codes for claiming age relaxation are as follows:",
  "Code No. Category Age relaxation permissible beyond the upper age limit",
  "01 SC/ ST 5 years",
  "02 OBC 3 years",
  "03 Ex-Servicemen (ESM) 03 years after deduction of the military service rendered from",
  "the actual age as on the date of reckoning.",
  "04 Children and dependents of victims killed in the riots of 1984 in Delhi (UR) 5 years"
].join("\n");
const GD_P4 = [
  "05 Children and dependents of victims killed in the riots of 1984 in Delhi (OBC) 8 years",
  "06 Children and dependents of victims killed in the riots of 1984 in Delhi (SC/ ST) 10 years",
  "5.4 Upper age limit relaxation for Departmental candidates is not permitted."
].join("\n");
// The superscript "th" of "10th" sits on its own line above the clause in the PDF text layer.
const GD_P7 = [
  "7 Educational Qualification (As on 01-01-2026):",
  "th",
  "7.1 The candidates must have passed the Matriculation or 10",
  "Class Examination from a recognized Board/ University as on or before the cut-off date i.e., 01-01-2026.",
  "7.2 Candidates who have not acquired the educational qualification as on the cut-off date will not be eligible."
].join("\n");
const FILLER = "Candidates are advised to visit the website of the Commission regularly.";

describe("new recruitment notice — eligibility, selection, age relaxation, title", () => {
  let a;
  beforeAll(async () => {
    a = await analyze([GD_P1, FILLER, GD_P3, GD_P4, FILLER, FILLER, GD_P7], "Notice of Constable GD 2026");
  });

  test("eligibility comes from the numbered heading block, with the split ordinal repaired", () => {
    const f = a.facts.verified.educational_qualification;
    expect(f.value).toBe(
      "The candidates must have passed the Matriculation or 10th Class Examination from a recognized Board/ University as on or before the cut-off date i.e., 01-01-2026."
    );
    expect(f.page).toBe(7);
    expect(f.evidence).toMatch(/^7 Educational Qualification \(As on 01-01-2026\):/);
    expect(a.draft.text).toMatch(/\[Section: Eligibility\]\nThe candidates must have passed the Matriculation or 10th Class Examination/);
  });

  test("selection process comes from the 'recruitment process will consist of' sentence", () => {
    const f = a.facts.verified.selection_process;
    expect(f.page).toBe(1);
    expect(f.value).toMatch(/^The recruitment process will consist of Computer Based Examination \(CBE\).*Document Verification\.$/);
    expect(a.draft.text).toMatch(/\[Section: Selection Process\]\nThe recruitment process will consist of/);
  });

  test("an age-relaxation table continued on the next page keeps every row, with both pages as evidence", () => {
    const f = a.facts.verified.age_relaxation;
    expect(f.page).toBe(3);
    expect(f.value.split("; ")).toHaveLength(6);
    expect(f.value).toMatch(/^01 SC\/ ST 5 years; 02 OBC 3 years; 03 Ex-Servicemen \(ESM\) 03 years after deduction .* reckoning\.; 04 /);
    expect(f.value).toMatch(/06 Children and dependents of victims killed in the riots of 1984 in Delhi \(SC\/ ST\) 10 years$/);
    expect(f.evidence).not.toMatch(/^05 /m);
    expect(f.continuation).toEqual({ page: 4, evidence: expect.stringMatching(/^05 Children[\s\S]*\(SC\/ ST\) 10 years$/) });
    expect(codes(a)).not.toContain("AGE_RELAXATION_MAYBE_INCOMPLETE");
    expect(a.draft.text).toMatch(/Age Relaxation : 01 SC\/ ST 5 years;.*06 Children .*10 years/);
    expect(a.facts.verified.age_maximum.value).toBe("23");
  });

  test("a title wrapped after a connective keeps both lines", () => {
    expect(a.identity.recruitment_title.value).toBe(
      "Constable (GD) in Central Armed Police Forces (CAPFs), SSF and Rifleman (GD) in Assam Rifles Examination, 2026"
    );
    expect(a.draft.text).toMatch(/for Constable \(GD\) in Central Armed Police Forces \(CAPFs\), SSF and Rifleman \(GD\) in Assam Rifles Examination, 2026\./);
  });

  test("public draft text carries no internal diagnostics", () => {
    expect(a.draft.text).not.toMatch(INTERNAL);
    expect(a.validation.humanReviewRequired).toBe(true);
    expect(a.validation.autoPublishAllowed).toBe(false);
  });
});

describe("age relaxation — incomplete and invalid continuations", () => {
  test("a numbered table cut at the page end without a continuation is flagged, not guessed", async () => {
    const a = await analyze([GD_P1, FILLER, GD_P3, "5.4 Upper age limit relaxation for Departmental candidates is not permitted."]);
    const f = a.facts.verified.age_relaxation;
    expect(f.value.split("; ")).toHaveLength(4);
    expect(f.continuation).toBeUndefined();
    expect(codes(a)).toContain("AGE_RELAXATION_MAYBE_INCOMPLETE");
    expect(a.draft.text).not.toMatch(/05 Children/);
  });

  const pages = [
    { page_number: 3, text: GD_P3 },
    { page_number: 4, text: GD_P4 },
    { page_number: 5, text: GD_P4 }
  ];
  const envelope = (continuation) => ({
    value: "04 Children and dependents of victims killed in the riots of 1984 in Delhi (UR) 5 years; 05 Children and dependents of victims killed in the riots of 1984 in Delhi (OBC) 8 years",
    page: 3,
    evidence: "04 Children and dependents of victims killed in the riots of 1984 in Delhi (UR) 5 years",
    confidence: "medium",
    continuation
  });

  test("grounding accepts a continuation only on the very next page", () => {
    const ok = groundFacts({ age_relaxation: envelope({ page: 4, evidence: "05 Children and dependents of victims killed in the riots of 1984 in Delhi (OBC) 8 years" }) }, { pages, referenceYear: 2026 });
    expect(ok.verified.age_relaxation.continuation.page).toBe(4);

    const skipped = groundFacts({ age_relaxation: envelope({ page: 5, evidence: "05 Children and dependents of victims killed in the riots of 1984 in Delhi (OBC) 8 years" }) }, { pages, referenceYear: 2026 });
    expect(skipped.verified.age_relaxation == null).toBe(true);
    expect(skipped.unverified).toEqual(expect.arrayContaining([expect.objectContaining({ field: "age_relaxation", reason: REASONS.PAGE_MISSING })]));
  });

  test("grounding rejects continuation evidence that is not on its page, and values not in either part", () => {
    const wrong = groundFacts({ age_relaxation: envelope({ page: 4, evidence: "07 Widows and divorced women 35 years" }) }, { pages, referenceYear: 2026 });
    expect(wrong.verified.age_relaxation == null).toBe(true);
    expect(wrong.unverified).toEqual(expect.arrayContaining([expect.objectContaining({ field: "age_relaxation", reason: REASONS.EVIDENCE_NOT_ON_PAGE })]));

    const noCont = groundFacts({ age_relaxation: envelope(undefined) }, { pages, referenceYear: 2026 });
    expect(noCont.verified.age_relaxation == null).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Scribe / schedule notices                                           */
/* ------------------------------------------------------------------ */

const SCRIBE_NOTICE = [
  "STAFF SELECTION COMMISSION",
  "NOTICE",
  "Subject: Multi-Tasking (Non-Technical) Staff, and Havaldar (CBIC & CBN) Examination,",
  "2025 – regarding scribe facility.",
  "The notice published on 26.06.2025 regarding the examination may be referred.",
  "The candidates who opted for a scribe are requested to map their Scribe OTR till",
  "02.02.2026 (11 pm).",
  "Combined Hindi Translator Examination, 2026 (Tier-I) is scheduled to be held on 08.09.2026."
].join("\n");

describe("scribe deadlines, reference dates and exam schedules", () => {
  let a;
  beforeAll(async () => {
    a = await analyze([SCRIBE_NOTICE], "Scribe notice");
  });

  test("a scribe deadline wrapped onto the next line is a labelled date with its time", () => {
    const dates = a.facts.verified.important_dates;
    expect(dates).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: "Last date to map their Scribe OTR", value: "02.02.2026 (11 pm)", page: 1 })])
    );
    expect(a.draft.text).toMatch(/Last date to map their Scribe OTR : 02\.02\.2026 \(11 pm\)/);
  });

  test("a scribe deadline never becomes the application last date", () => {
    expect(a.facts.verified.application_last_date).toBeUndefined();
    expect(a.draft.text).not.toMatch(/Last Date to Apply/);
  });

  test("the date of an earlier notice that is only referred to is not an important date", () => {
    expect(JSON.stringify(a.facts.verified.important_dates)).not.toContain("26.06.2025");
    expect(a.draft.text).not.toContain("26.06.2025");
  });

  test("an exam schedule sentence is labelled with the examination it belongs to", () => {
    expect(a.facts.verified.important_dates).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: "Exam Date (Combined Hindi Translator Examination, 2026 (Tier-I))", value: "08.09.2026" })])
    );
  });

  test("the subject line is rendered without the 'Subject:' label or a doubled full stop", () => {
    expect(a.draft.text).toMatch(
      /important notice for Multi-Tasking \(Non-Technical\) Staff, and Havaldar \(CBIC & CBN\) Examination, 2025 – regarding scribe facility\.\n/
    );
    expect(a.draft.text).not.toMatch(/Subject:|\.\./);
  });
});

/* ------------------------------------------------------------------ */
/* One notice, two exams (layout of the SSC CHT + Steno notice, 31.08.2026) */
/* ------------------------------------------------------------------ */

const TWO_EXAM_HEAD = [
  "Staff Selection Commission",
  "(IT Section)",
  "Information regarding the city of examination and Admission Certificate for",
  "the candidates of Combined Hindi Translator Examination, 2026(Tier-I) and",
  "Stenographer Grade 'C' &'D' Examination, 2026 (Tier-I)."
];
const TWO_EXAM_BODY = [
  "As per Notice published by the Commission, Combined Hindi Translator",
  "Examination, 2026 (Tier-I) is scheduled to be held on 08.09.2026 and Stenographer Grade",
  "'C' &'D' Examination, 2026 (Tier-I) is scheduled to be held from 09.09.2026 to 12.09.2026.",
  "6. Candidates who have opted for 'own scribe' will be able to map their Scribe OTR till",
  "06.09.2026 (11:00 P.M.) for Combined Hindi Translator Examination, 2026 (Tier-I) and till",
  "07.09.2026 (11:00 P.M.) for Stenographer Grade 'C' &'D' Examination, 2026 (Tier-I). Scribe",
  "Entry Pass will be generated only for those candidates who successfully map their Scribe OTR."
];
const CHT_REC = { id: 11, title: "SSC Combined Hindi Translator Examination 2026", department: "Staff Selection Commission", status: "active" };

function analyzeWithCandidate(pages) {
  return di.analyzeOfficialDocument({
    notice: { title: "Notice", url: "https://ssc.gov.in/notices" },
    extraction: extraction(pages),
    sourcePdfUrl: PDF,
    candidateRecruitments: [CHT_REC],
    pageCandidates: [],
    chat: noAi,
    useCache: false,
    referenceYear: 2026
  });
}

describe("a notice covering two exams — identity stays with a human", () => {
  let a;
  beforeAll(async () => {
    a = await analyze([[...TWO_EXAM_HEAD, ...TWO_EXAM_BODY].join("\n")]);
  });

  test("the draft needs review and the reviewer is told the exam identity is ambiguous", () => {
    expect(a.validation.status).toBe("NEEDS_REVIEW");
    const p = a.validation.problems.find((x) => x.code === "EXAM_IDENTITY_AMBIGUOUS");
    expect(p).toBeDefined();
    expect(p.message).toMatch(/more than one exam \(cht, stenographer\)/);
    expect(a.validation.humanReviewRequired).toBe(true);
    expect(a.validation.autoPublishAllowed).toBe(false);
  });

  test("each exam keeps its own dates and scribe deadline", () => {
    const byLabel = Object.fromEntries(a.facts.verified.important_dates.map((d) => [d.label, d.value]));
    expect(byLabel).toMatchObject({
      "Exam Date (Combined Hindi Translator Examination, 2026 (Tier-I))": "08.09.2026",
      "Exam Date (Stenographer Grade 'C' &'D' Examination, 2026 (Tier-I))": "09.09.2026 to 12.09.2026",
      "Last date to map their Scribe OTR (Combined Hindi Translator Examination, 2026 (Tier-I))": "06.09.2026 (11:00 P.M.)",
      "Last date to map their Scribe OTR (Stenographer Grade 'C' &'D' Examination, 2026 (Tier-I))": "07.09.2026 (11:00 P.M.)"
    });
    expect(a.facts.verified.exam_date).toBeUndefined();
  });

  test("the reviewer-only problem does not reach the public draft", () => {
    expect(a.draft.text).not.toMatch(/EXAM_IDENTITY_AMBIGUOUS|automatic identity|more than one exam/);
  });

  test("a HIGH match on one of the exams is not attached automatically", async () => {
    const two = await analyzeWithCandidate([[...TWO_EXAM_HEAD, ...TWO_EXAM_BODY].join("\n")]);
    expect(two.matching.matchLevel).toBe("HIGH");
    expect(two.persistence.decision).toBe("NEEDS_MATCHING");
    expect(two.persistence.reason).toBe("multiple_exams_requires_human");
  });

  test("a single-exam notice with the same HIGH match is unaffected", async () => {
    const one = await analyzeWithCandidate([
      [
        "Staff Selection Commission",
        "(IT Section)",
        "Information regarding the city of examination and Admission Certificate for",
        "the candidates of Combined Hindi Translator Examination, 2026 (Tier-I).",
        "Combined Hindi Translator Examination, 2026 (Tier-I) is scheduled to be held on 08.09.2026."
      ].join("\n")
    ]);
    expect(one.matching.matchLevel).toBe("HIGH");
    expect(one.persistence.decision).toBe("ATTACH");
    expect(one.validation.problems.map((x) => x.code)).not.toContain("EXAM_IDENTITY_AMBIGUOUS");
  });
});

describe("wrapped titles — letterhead lines are never prefixed", () => {
  test("an issuer line ending in a connective stays out of the title", async () => {
    const page = [
      "Government of India",
      "Ministry of Personnel, Public Grievances and",
      "Combined Graduate Level Examination, 2026",
      "Online applications are invited from 01.12.2026 to 31.12.2026."
    ].join("\n");
    const a = await analyze([page]);
    expect(a.identity.recruitment_title.value).toBe("Combined Graduate Level Examination, 2026");
  });
});

/* ------------------------------------------------------------------ */
/* Vacancy tables                                                      */
/* ------------------------------------------------------------------ */

function tablePage(gluedLine) {
  return {
    page_number: 1,
    text: [
      "TENTATIVE VACANCIES FOR COMBINED HINDI TRANSLATORS EXAMINATION, 2026",
      "S. No. Post Name Pay Level UR SC ST OBC EWS Total",
      "1 Junior Translator Level-6 2 1 0 1 0 4",
      "2 Senior Translator Level-7 1 0 1 0 0 2",
      gluedLine,
      "Total 6 1 1 2 1 11"
    ].join("\n")
  };
}

describe("vacancy tables — rows whose cells were glued in the PDF text", () => {
  test("glued cells are never split by guessing: the TOTAL check fails and no table facts are produced", () => {
    const [t] = findVacancyTables([tablePage("3 Ministry of Finance Level-6300115YES")]);
    expect(t.ok).toBe(false);
    expect(t.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "TOTAL_ROW_MISMATCH", severity: SEVERITY.PROBLEM })]));
    expect(t.rows.map((r) => r.numbers)).toEqual([
      [2, 1, 0, 1, 0, 4],
      [1, 0, 1, 0, 0, 2]
    ]);
  });

  test("the same table with readable cells validates", () => {
    const [t] = findVacancyTables([tablePage("3 Ministry of Finance Level-6 3 0 0 1 1 5")]);
    expect(t.ok).toBe(true);
    expect(t.grandTotal).toBe(11);
  });
});

/* ------------------------------------------------------------------ */
/* Renderer: corrigendum and vacancy update                            */
/* ------------------------------------------------------------------ */

const fact = (value, page, evidence, extra = {}) => ({ value, page, evidence, verified: true, ...extra });

describe("draft renderer — corrigendum and vacancy update", () => {
  test("a dated correction filed under instructions also appears as a revised important date", () => {
    const ev = "Window for Online Application Form Correction 10.01.2026 to 13.01.2026";
    const draft = renderVerifiedDraft({
      documentType: "CORRIGENDUM",
      identity: {},
      title: "Corrigendum",
      sourcePdfUrl: PDF,
      verifiedFacts: {
        corrections: [{ field: "instructions", label: "Window for Online Application Form Correction", new_value: "10.01.2026 to 13.01.2026", page: 1, evidence: ev, verified: true }]
      }
    });
    expect(draft.text).toMatch(/\[Section: Important Dates\][\s\S]*Revised Window for Online Application Form Correction : 10\.01\.2026 to 13\.01\.2026/);
  });

  test("a labelled revised scalar date wins over the same date restated as an instruction", () => {
    const ev = "The last date for receipt of online applications has been extended to 15.08.2026.";
    const draft = renderVerifiedDraft({
      documentType: "APPLICATION_UPDATE",
      identity: {},
      title: "Last date extended",
      sourcePdfUrl: PDF,
      verifiedFacts: {
        application_last_date: fact("15.08.2026", 1, ev),
        corrections: [{ field: "other", label: "The last date for receipt of online applications has been extended to", new_value: "15.08.2026", page: 1, evidence: ev, verified: true }]
      }
    });
    const dates = /\[Section: Important Dates\]\n([\s\S]*?)\n\n/.exec(draft.text)[1].split("\n");
    expect(dates).toHaveLength(1);
    expect(dates[0]).toMatch(/^Revised Last Date[^\n]*: 15\.08\.2026$/);
  });

  test("a vacancy update does not repeat its as-on date as an important date", () => {
    const draft = renderVerifiedDraft({
      documentType: "VACANCY_UPDATE",
      identity: {},
      title: "Tentative vacancies",
      sourcePdfUrl: PDF,
      verifiedFacts: {
        vacancy_as_on_date: fact("09.07.2026", 1, "TENTATIVE VACANCIES (as on 09.07.2026)"),
        vacancy_count: fact("303", 1, "Total 303"),
        important_dates: [{ label: "TENTATIVE VACANCIES (as on", ...fact("09.07.2026", 1, "TENTATIVE VACANCIES (as on 09.07.2026)") }]
      }
    });
    expect(draft.text).toMatch(/Vacancy Position As On : 09\.07\.2026/);
    expect(draft.text.match(/09\.07\.2026/g)).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ */
/* Review queue: repeated failures and human edits                     */
/* ------------------------------------------------------------------ */

const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));

function memoryRepo(rows) {
  const find = (id) => rows.find((r) => r.id === Number(id));
  return {
    tableExists: jest.fn(async () => true),
    findById: jest.fn(async (id) => clone(find(id))),
    findByDraftId: jest.fn(async (draftId) => rows.filter((r) => Number(r.processor_output && r.processor_output.draftId) === Number(draftId)).map(clone)),
    updateProcessorOutput: jest.fn(async (id, processorOutput, opts = {}) => {
      const record = find(id);
      if (!record) return null;
      record.processor_output = clone(processorOutput);
      record.payload = { ...record.payload, processor_output: clone(processorOutput) };
      if (opts.lifecycle !== undefined) record.payload.lifecycle = clone(opts.lifecycle);
      if (opts.status !== undefined) record.status = opts.status;
      return clone(record);
    })
  };
}

function reviewService(rows, drafts = []) {
  jest.resetModules();
  const repo = memoryRepo(rows);
  jest.doMock("../server/repositories/recruitmentReview.repository", () => repo);
  jest.doMock("../server/services/generatorDraft.service", () => ({
    getDraftById: jest.fn(async (id) => {
      const d = drafts.find((x) => x.id === Number(id));
      if (!d) throw Object.assign(new Error("Draft not found"), { statusCode: 404 });
      return d;
    })
  }));
  jest.dontMock("../server/services/recruitmentReview.service");
  return { service: require("../server/services/recruitmentReview.service"), repo };
}

afterEach(() => jest.resetModules());

describe("recruitmentReview.service recordReviewItemDraftFailure", () => {
  const review = (over = {}) => ({
    id: 1,
    update_id: 10,
    status: "needs_matching",
    decision: "none",
    processor_output: { draftMissing: true, draftFailure: { reason: "draft_error", error: "first" } },
    payload: { logical_status: "needs_matching", lifecycle: { draftMissing: true } },
    ...over
  });
  const input = { updateId: 10, processorPatch: { draftFailure: { reason: "draft_error", error: "second" }, draftId: 99 }, historyEntry: { event: "draft_retry_failed" } };

  test.each([
    ["the review belongs to another update", review({ update_id: 11 }), "review_update_mismatch"],
    ["the review is rejected", review({ status: "rejected" }), "review_not_linkable"],
    ["the review is published", review({ status: "published" }), "review_not_linkable"],
    ["the review is frozen", review({ status: "frozen" }), "review_not_linkable"],
    ["the review already has a draft", review({ processor_output: { draftId: 4 } }), "review_has_draft"]
  ])("refuses when %s and leaves the item unchanged", async (_label, row, code) => {
    const rows = [row];
    const before = clone(rows);
    const { service, repo } = reviewService(rows, [{ id: 4, status: "draft" }]);
    await expect(service.recordReviewItemDraftFailure(1, input)).rejects.toMatchObject({ statusCode: 409, code });
    expect(repo.updateProcessorOutput).not.toHaveBeenCalled();
    expect(rows).toEqual(before);
  });

  test("records the latest failure, never sets a draft id, and keeps status and decision", async () => {
    const rows = [review()];
    const { service } = reviewService(rows);
    const out = await service.recordReviewItemDraftFailure(1, input);
    expect(out.status).toBe("needs_matching");
    expect(out.decision).toBe("none");
    expect(out.processor_output).toMatchObject({ draftMissing: true, draftFailure: { reason: "draft_error", error: "second" } });
    expect(out.processor_output.draftId).toBeUndefined();
    expect(out.processor_output.draftHistory).toEqual([{ event: "draft_retry_failed" }]);
    expect(out.payload.lifecycle).toMatchObject({ draftMissing: true, draftFailure: { error: "second" } });
  });

  test("keeps at most 20 history entries", async () => {
    const history = Array.from({ length: 20 }, (_, i) => ({ event: "draft_retry_failed", n: i }));
    const rows = [review({ processor_output: { draftMissing: true, draftHistory: history } })];
    const { service } = reviewService(rows);
    const out = await service.recordReviewItemDraftFailure(1, { updateId: 10, historyEntry: { event: "draft_retry_failed", n: 20 } });
    expect(out.processor_output.draftHistory).toHaveLength(20);
    expect(out.processor_output.draftHistory[0].n).toBe(1);
    expect(out.processor_output.draftHistory[19].n).toBe(20);
  });
});

describe("human edit of a linked draft — review snapshot sync", () => {
  const EDITED = {
    status: "FAILED",
    currentState: "HUMAN_EDITED_UNVERIFIED",
    humanEditedAt: "2026-10-15T12:00:00.000Z",
    message: "Automatic result was FAILED. The draft has since been edited by a person; that edit is not a verification.",
    verified: false
  };
  const linked = (over = {}) => ({
    id: 1,
    update_id: 10,
    status: "pending",
    decision: "none",
    processor_output: { draftId: 5, conversionRequired: true, conversionReview: { status: "FAILED", verified: false, message: "Automatic conversion failed." }, draftHistory: [] },
    payload: { logical_status: "pending" },
    ...over
  });

  test("open linked items show the edited-but-unverified state; status, decision and automated result stay", async () => {
    const rows = [linked(), linked({ id: 2, status: "approved", decision: "approve" }), linked({ id: 3, processor_output: { draftId: 6 } })];
    const before = clone(rows);
    const { service } = reviewService(rows);
    const out = await service.syncDraftHumanEdit(5, EDITED);

    expect(out.updated.map((r) => r.id)).toEqual([1]);
    const po = rows[0].processor_output;
    expect(rows[0].status).toBe("pending");
    expect(rows[0].decision).toBe("none");
    expect(po.conversionRequired).toBe(true);
    expect(po.conversionReview).toMatchObject({
      status: "FAILED",
      currentState: "HUMAN_EDITED_UNVERIFIED",
      humanEditedAt: EDITED.humanEditedAt,
      verified: false,
      humanReviewRequired: true,
      autoPublishAllowed: false,
      message: EDITED.message
    });
    expect(po.draftHistory).toEqual([{ at: EDITED.humanEditedAt, event: "draft_human_edited", draftId: 5 }]);
    expect(rows[1]).toEqual(before[1]);
    expect(rows[2]).toEqual(before[2]);
  });

  test("a second edit refreshes the timestamp without another history entry", async () => {
    const rows = [linked()];
    const { service } = reviewService(rows);
    await service.syncDraftHumanEdit(5, EDITED);
    await service.syncDraftHumanEdit(5, { ...EDITED, humanEditedAt: "2026-10-15T13:00:00.000Z" });
    expect(rows[0].processor_output.conversionReview.humanEditedAt).toBe("2026-10-15T13:00:00.000Z");
    expect(rows[0].processor_output.draftHistory).toHaveLength(1);
  });

  test("ignores states other than a human edit and invalid draft ids", async () => {
    const rows = [linked()];
    const { service, repo } = reviewService(rows);
    expect(await service.syncDraftHumanEdit(5, { status: "CONVERTED" })).toEqual({ matched: 0, updated: [] });
    expect(await service.syncDraftHumanEdit("x", EDITED)).toEqual({ matched: 0, updated: [] });
    expect(repo.updateProcessorOutput).not.toHaveBeenCalled();
  });
});

describe("generatorDraft.service saveDraft — calls the review sync only for a new human edit", () => {
  function draftService(existingPayload, { syncThrows = false } = {}) {
    jest.resetModules();
    const row = { id: 1, status: "draft", title: "SSC Test Examination 2026", payload: existingPayload, recruitment_id: null };
    jest.doMock("../server/repositories/generatorDraft.repository", () => ({
      tableExists: jest.fn(async () => true),
      findById: jest.fn(async () => row),
      updateDraft: jest.fn(async (id, input) => {
        row.payload = input.payload;
        row.title = input.title;
        return true;
      })
    }));
    jest.doMock("../server/repositories/recruitment.repository", () => ({ getRecruitmentById: jest.fn() }));
    jest.doMock("../server/repositories/recruitmentEvent.repository", () => ({ getRecruitmentEventById: jest.fn() }));
    jest.doMock("../server/config/recruitmentLifecycle", () => ({ isRecruitmentEditorialAttachmentEnabled: () => false }));
    const syncDraftHumanEdit = jest.fn(async () => {
      if (syncThrows) throw new Error("review store unavailable");
      return { matched: 1, updated: [] };
    });
    jest.doMock("../server/services/recruitmentReview.service", () => ({ syncDraftHumanEdit }));
    jest.dontMock("../server/services/generatorDraft.service");
    return { service: require("../server/services/generatorDraft.service"), row, syncDraftHumanEdit };
  }
  const SEED = "[Section: Short Information]\nSSC Test Examination 2026\nOfficial URL: https://ssc.gov.in/notice.pdf";
  const automation = () => ({
    title: "SSC Test Examination 2026",
    data: SEED,
    updateId: 501,
    conversionRequired: true,
    conversionReview: { status: "FAILED", verified: false, humanReviewRequired: true, autoPublishAllowed: false, message: "Automatic conversion failed." }
  });

  test("a body edit syncs the new edited state to linked reviews", async () => {
    const { service, row, syncDraftHumanEdit } = draftService(automation());
    await service.saveDraft({ id: 1, payload: { title: row.title, data: `${SEED}\n[Section: Vacancy Details]\nTotal : 1200` } });
    expect(syncDraftHumanEdit).toHaveBeenCalledTimes(1);
    const [draftId, cr] = syncDraftHumanEdit.mock.calls[0];
    expect(Number(draftId)).toBe(1);
    expect(cr).toMatchObject({ currentState: "HUMAN_EDITED_UNVERIFIED", verified: false });
    expect(cr.humanEditedAt).toBe(row.payload.conversionReview.humanEditedAt);
  });

  test("a save without a body change does not touch reviews", async () => {
    const { service, row, syncDraftHumanEdit } = draftService(automation());
    await service.saveDraft({ id: 1, payload: { title: `${row.title} (edited)`, data: SEED } });
    expect(syncDraftHumanEdit).not.toHaveBeenCalled();
  });

  test("a failing review sync never fails the save", async () => {
    const { service, row } = draftService(automation(), { syncThrows: true });
    const corrected = `${SEED}\n[Section: Vacancy Details]\nTotal : 1200`;
    await expect(service.saveDraft({ id: 1, payload: { title: row.title, data: corrected } })).resolves.toBeTruthy();
    expect(row.payload.data).toBe(corrected);
  });
});

describe("Review Queue UI — conversion row wording", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "..", "public", "assets", "js", "admin-recruitment-review-queue.js"), "utf8");

  test("states an edited-but-unverified draft and a missing draft explicitly", () => {
    expect(src).toContain('conversionReview.currentState === "HUMAN_EDITED_UNVERIFIED"');
    expect(src).toMatch(/the edit is not a verification/);
    expect(src).toMatch(/processor\.draftMissing === true/);
    expect(src).toMatch(/escapeHtml\(conversionNote\)/);
  });
});
