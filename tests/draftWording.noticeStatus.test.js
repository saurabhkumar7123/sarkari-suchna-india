"use strict";

/**
 * Public draft wording must not claim more than the notice says:
 *   - a value extraction did not find is "not extracted", never "not mentioned in the source";
 *   - an admit card is "released" only when the notice says so; a city intimation is not an admit card;
 *   - a link the notice calls old / non-functional is never listed as a working link.
 * Synthetic pages modelled on real SSC notices (wording copied from their page 1 / 7 / 9 text).
 * No network, DB, Redis or AI provider.
 */

jest.mock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { analyzeOfficialDocument } = require("../server/lib/recruitment/documentIntelligence/documentPipeline");
const { renderVerifiedDraft, NOT_MENTIONED, NOT_EXTRACTED } = require("../server/lib/recruitment/documentIntelligence/draftRenderer");
const { detectNoticeStatus, deadLinkStatement, NOTICE_STATUS } = require("../server/lib/recruitment/documentIntelligence/noticeStatus");

const pages = (...texts) => texts.map((text, i) => ({ page_number: i + 1, text }));
const analyze = (text, title) =>
  analyzeOfficialDocument({ notice: { title }, extraction: { pages: pages(...[].concat(text)) }, useCache: false, analysisCache: null, referenceYear: 2026 });
const codes = (a) => a.validation.warnings.map((w) => w.code);
const warning = (a, code) => a.validation.warnings.find((w) => w.code === code);
const v = (value, extra = {}) => ({ value, page: 1, evidence: String(value), verified: true, ...extra });

const CHT_STENO =
  "STAFF SELECTION COMMISSION\nNOTICE\n" +
  "Information regarding the city of examination and Admission Certificate for the candidates of Combined Hindi Translator Examination, 2026 (Tier-I) and Stenographer Grade 'C' & 'D' Examination, 2026 (Tier-I)\n" +
  "1. Combined Hindi Translator Examination, 2026 (Tier-I) is scheduled to be held on 08.09.2026 and Stenographer Grade 'C' & 'D' Examination, 2026 (Tier-I) is scheduled to be held from 09.09.2026 to 12.09.2026.\n" +
  "The candidates of Tier-I of Combined Hindi Translator Examination, 2026 and Stenographer Grade 'C' & 'D' Examination, 2026 can view their examination city details by logging in through the designated login module on the website of the Commission (https://ssc.gov.in/).\n" +
  "2. The 'Admission Certificate' for the said examinations will tentatively be available for download prior to two/three (02/03) days of respective examination date.\n";

const SELECTION_POST =
  "STAFF SELECTION COMMISSION\nNOTICE\nSelection Post Phase-XIII Examination, 2025 - Information regarding City of Examination & Admission Certificate.\n" +
  "The candidates of Selection Post Phase-XIII Examination, 2025 can view their examination city details from 16.07.2025 onwards by logging in through the designated login module on the website of the Commission (https://ssc.gov.in/).\n" +
  "3. The 'Admission Certificate' for the said examination will tentatively be available for download before 04 days from the date of Examination.\n";

describe("C1: missing values are 'not extracted', never 'not mentioned in the source'", () => {
  test("New Recruitment: unextracted Eligibility / Selection show a neutral placeholder and a review warning", () => {
    const draft = renderVerifiedDraft({
      documentType: "NEW_RECRUITMENT",
      identity: {},
      verifiedFacts: { application_last_date: v("31.12.2025"), vacancy_count: v("25487") },
      title: "Constable (GD) Examination, 2026"
    });
    expect(draft.text).not.toContain(NOT_MENTIONED);
    expect(draft.text).toMatch(/\[Section: Eligibility\]\nNot extracted automatically; check the official notification/);
    expect(draft.text).toMatch(/\[Section: Selection Process\]\nNot extracted automatically; check the official notification/);
    const sections = draft.reviewNotes.filter((n) => n.code === "NOT_EXTRACTED").map((n) => n.section);
    expect(sections).toEqual(expect.arrayContaining(["Eligibility", "Selection Process"]));
  });

  test("negative: an extracted eligibility / selection value is rendered and gets no placeholder or note", () => {
    const draft = renderVerifiedDraft({
      documentType: "NEW_RECRUITMENT",
      identity: {},
      verifiedFacts: {
        educational_qualification: v("Matriculation or 10th Class Examination from a recognized Board or University"),
        selection_process: v("Computer Based Examination, PET/PST, Medical Examination and Document Verification")
      },
      title: "Constable (GD) Examination, 2026"
    });
    expect(draft.text).toMatch(/\[Section: Eligibility\]\nMatriculation or 10th Class Examination/);
    expect(draft.text).toMatch(/\[Section: Selection Process\]\nComputer Based Examination, PET\/PST/);
    const sections = draft.reviewNotes.filter((n) => n.code === "NOT_EXTRACTED").map((n) => n.section);
    expect(sections).not.toContain("Eligibility");
    expect(sections).not.toContain("Selection Process");
  });

  test("pipeline: eligibility text present in the source but not extracted is never called absent", async () => {
    const GD =
      "STAFF SELECTION COMMISSION\nNotice\nConstable (GD) in Central Armed Police Forces (CAPFs) and SSF, and Rifleman (GD) in Assam Rifles Examination, 2026\n" +
      "Online applications are invited\nLast date for receipt of online applications: 31.12.2025\nTotal Posts: 25487\nFee payable: Rs 100/-\n" +
      "Age Limit: 18-23 years\n" +
      "7 Educational Qualification (As on 01-01-2026):\n7.1 The candidates must have passed the Matriculation or 10th Class Examination from a recognized Board/ University on or before the cut-off date.\n";
    const a = await analyze(GD, "Constable GD 2026");
    // Source condition: the eligibility text is in the document.
    expect(GD).toContain("Educational Qualification");
    expect(a.draft.text).not.toContain(NOT_MENTIONED);
    expect(a.validation.warnings.map((w) => w.message).join("\n")).not.toContain(NOT_MENTIONED);
    const elig = /\[Section: Eligibility\]\n([^\n]*)/.exec(a.draft.text);
    expect(elig).not.toBeNull();
    if (elig[1] === NOT_EXTRACTED) {
      expect(a.validation.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "NOT_EXTRACTED", section: "Eligibility" })]));
    } else {
      expect(elig[1]).toMatch(/Matriculation|10th/);
    }
    expect(a.validation.humanReviewRequired).toBe(true);
    expect(a.validation.autoPublishAllowed).toBe(false);
  });

  test("MISSING_FIELD says 'not found by automatic extraction', not 'not mentioned in the source'", async () => {
    const a = await analyze(SELECTION_POST, "Selection Post Phase-XIII");
    const missing = a.validation.warnings.filter((w) => w.code === "MISSING_FIELD");
    expect(missing.length).toBeGreaterThan(0);
    for (const w of missing) {
      expect(w.message).toMatch(/^Not found by automatic extraction/);
      expect(w.message).not.toContain(NOT_MENTIONED);
    }
  });

  test("CHT + Steno: exam schedule under Important Dates → no 'Exam Date' absence line; reviewer is pointed at the rows", async () => {
    const a = await analyze(CHT_STENO, "CHT and Steno 2026 city intimation");
    expect(["ADMIT_CARD", "CITY_INTIMATION"]).toContain(a.classification.documentType);
    // Source / data condition: the schedule dates were verified as Important Dates rows (page 1).
    const rows = (a.facts.verified.important_dates || []).filter((d) => /scheduled to be held/i.test(d.label || ""));
    expect(rows.map((d) => d.value)).toEqual(expect.arrayContaining(["08.09.2026"]));
    expect(rows.every((d) => d.page === 1)).toBe(true);
    expect(a.draft.text).toMatch(/\[Section: Important Dates\][^[]*scheduled to be held on : 08\.09\.2026/);
    expect(a.draft.text).not.toMatch(/Exam Date : (?:Not mentioned|Not extracted)/);
    expect(a.draft.text).not.toContain(NOT_MENTIONED);
    const note = warning(a, "EXAM_DATE_FROM_SCHEDULE_ROWS");
    expect(note).toBeDefined();
    expect(note.message).toContain("08.09.2026");
    expect(note.page).toBe(1);
  });

  test("negative: admit card notice with no exam date anywhere → neutral placeholder plus review note", () => {
    const draft = renderVerifiedDraft({ documentType: "ADMIT_CARD", identity: {}, verifiedFacts: { important_dates: [v("20.07.2025", { label: "scribe details till" })] }, title: "Notice" });
    expect(draft.text).toContain(`Exam Date : ${NOT_EXTRACTED}`);
    expect(draft.reviewNotes).toEqual(expect.arrayContaining([expect.objectContaining({ code: "NOT_EXTRACTED", section: "Exam Date" })]));
  });
});

describe("C2: admit-card release is claimed only when the notice states it", () => {
  test("future 'will tentatively be available' → no release claim; city intimation is not the admit card", async () => {
    const a = await analyze(CHT_STENO, "CHT and Steno 2026 city intimation");
    expect(a.noticeStatus.admitCard).toMatchObject({ status: NOTICE_STATUS.ANNOUNCED, page: 1 });
    expect(a.noticeStatus.admitCard.evidence).toMatch(/will tentatively be available for download/);
    expect(a.noticeStatus.cityIntimation).toMatchObject({ status: NOTICE_STATUS.AVAILABLE, page: 1 });
    expect(a.draft.text).not.toMatch(/has released/i);
    expect(a.draft.text).toContain("Admit Card Status : Not yet released; the notice says it will be available later");
    expect(a.draft.text).toContain("Exam City Intimation : Available, as stated in the notice (this is not the admit card)");
  });

  test("classified as ADMIT_CARD (as the real CHT + Steno PDF is): neutral opening and review warnings", () => {
    const status = detectNoticeStatus(pages(CHT_STENO));
    const draft = renderVerifiedDraft({ documentType: "ADMIT_CARD", identity: {}, verifiedFacts: {}, title: "Information regarding the city of examination and Admission Certificate", noticeStatus: status });
    expect(draft.text).toContain("The recruiting organization has published a notice for Information regarding the city of examination");
    expect(draft.text).not.toMatch(/has released/i);
    const notes = draft.reviewNotes.map((n) => n.code);
    expect(notes).toEqual(expect.arrayContaining(["ADMIT_CARD_NOT_RELEASED", "CITY_INTIMATION_NOT_ADMIT_CARD"]));
    expect(draft.reviewNotes.find((n) => n.code === "ADMIT_CARD_NOT_RELEASED").page).toBe(1);
  });

  test("classified as CITY_INTIMATION: opening names the city intimation, never an admit card release", () => {
    const status = detectNoticeStatus(pages(CHT_STENO));
    const draft = renderVerifiedDraft({ documentType: "CITY_INTIMATION", identity: {}, verifiedFacts: {}, title: "CHT and Steno city intimation", noticeStatus: status });
    expect(draft.text).toContain("The recruiting organization has published an exam city intimation notice for CHT and Steno city intimation.");
    expect(draft.text).not.toMatch(/has released/i);
  });

  test("city details 'from <date> onwards' keep that date and still make no admit card release claim", async () => {
    const a = await analyze(SELECTION_POST, "Selection Post Phase-XIII");
    expect(a.noticeStatus.cityIntimation).toMatchObject({ status: NOTICE_STATUS.AVAILABLE_FROM, fromDate: "16.07.2025", page: 1 });
    expect(a.draft.text).toContain("Exam City Intimation : Available from 16.07.2025, as stated in the notice (this is not the admit card)");
    expect(a.draft.text).not.toMatch(/has released the admit card/i);
    expect(codes(a)).toContain("ADMIT_CARD_NOT_RELEASED");
  });

  test("negative: a notice that says the admit cards have been released → 'has released the admit card'", async () => {
    const text =
      "STAFF SELECTION COMMISSION\nNOTICE\nCombined Graduate Level Examination, 2026 - Admit Card\n" +
      "The Admit Cards for the Combined Graduate Level Examination, 2026 have been released on the website of the Commission.\n" +
      "Date of Examination: 12.09.2026\n";
    const a = await analyze(text, "CGL 2026 admit card");
    expect(a.classification.documentType).toBe("ADMIT_CARD");
    expect(a.noticeStatus.admitCard.status).toBe(NOTICE_STATUS.RELEASED);
    expect(a.noticeStatus.admitCard.evidence).toMatch(/have been released/);
    expect(a.draft.text).toMatch(/Staff Selection Commission has released the admit card/);
    expect(a.draft.text).toContain("Admit Card Status : Released, as stated in the notice");
    expect(codes(a)).not.toContain("ADMIT_CARD_NOT_RELEASED");
    expect(codes(a)).not.toContain("ADMIT_CARD_STATUS_UNKNOWN");
  });

  test("no statement about the admit card → no release claim, status-unknown review warning", async () => {
    const text = "STAFF SELECTION COMMISSION\nNOTICE\nCombined Graduate Level Examination, 2026\nDownload Admit Card\nDate of Examination: 12.09.2026\n";
    const a = await analyze(text, "CGL 2026");
    expect(a.classification.documentType).toBe("ADMIT_CARD");
    expect(a.noticeStatus.admitCard.status).toBe(NOTICE_STATUS.NOT_STATED);
    expect(a.draft.text).not.toMatch(/has released the admit card/i);
    expect(a.draft.text).not.toMatch(/Admit Card Status :/);
    expect(codes(a)).toContain("ADMIT_CARD_STATUS_UNKNOWN");
  });

  test("released for one group and future for another → conflicting, no release claim", () => {
    const s = detectNoticeStatus(
      pages("The Admit Cards for candidates of the Northern Region have been released. The Admit Cards for the Southern Region will be available from 05.09.2026.")
    );
    expect(s.admitCard.status).toBe(NOTICE_STATUS.CONFLICTING);
    const draft = renderVerifiedDraft({ documentType: "ADMIT_CARD", identity: {}, verifiedFacts: {}, title: "Notice", noticeStatus: s });
    expect(draft.text).not.toMatch(/has released the admit card/i);
    expect(draft.reviewNotes.map((n) => n.code)).toContain("ADMIT_CARD_STATUS_CONFLICTING");
  });

  test("Hindi future wording is announced, not released", () => {
    const s = detectNoticeStatus(pages("परीक्षा के प्रवेश पत्र परीक्षा तिथि से चार दिन पहले जारी किए जाएंगे।"));
    expect(s.admitCard.status).toBe(NOTICE_STATUS.ANNOUNCED);
  });

  test("negative: 'instructions … are available' and the notice subject line are not release statements", () => {
    const s = detectNoticeStatus(
      pages(
        "Subject: Information regarding the City of Examination, Admission Certificate and Scribe Entry Pass for the candidates of Multi-Tasking (Non-Technical) Staff and Havaldar Examination, 2025 are hereby informed that the details of the City of Examination are now available. " +
          "Detailed instructions regarding the Admission Certificate are available in the Notice published on 26.06.2025."
      )
    );
    expect(s.admitCard.status).toBe(NOTICE_STATUS.NOT_STATED);
    expect(s.cityIntimation.status).toBe(NOTICE_STATUS.AVAILABLE);
  });

  test("an AI introduction claiming release is dropped unless the notice states the release", () => {
    const announced = detectNoticeStatus(pages(SELECTION_POST));
    const input = { documentType: "ADMIT_CARD", identity: {}, verifiedFacts: {}, title: "Notice", summary: "The Staff Selection Commission has released the admit card notice." };
    const dropped = renderVerifiedDraft({ ...input, noticeStatus: announced });
    expect(dropped.text).not.toContain("[Section: Introduction]");
    expect(dropped.reviewNotes.map((n) => n.code)).toContain("INTRODUCTION_RELEASE_CLAIM_DROPPED");
    const released = detectNoticeStatus(pages("The Admit Cards have been released on the website of the Commission."));
    const kept = renderVerifiedDraft({ ...input, noticeStatus: released });
    expect(kept.text).toMatch(/\[Section: Introduction\]\nThe Staff Selection Commission has released the admit card notice\./);
  });
});

describe("C3: links the notice calls old / non-functional are not listed as Official Links", () => {
  const OTR =
    "Candidates have to register on the new website of the Commission (https://ssc.gov.in). The OTR generated on the old website (https://ssc.nic.in) will not be functional for the new website.";

  test("ssc.nic.in with 'will not be functional' evidence is excluded with a page-cited review warning", () => {
    const facts = {
      other_links: [
        { value: "https://ssc.gov.in/", label: null, page: 9, evidence: "Commission ( https://ssc.gov.in ). The OTR generated on the old website", verified: true },
        { value: "https://ssc.nic.in/", label: null, page: 9, evidence: "( https://ssc.nic.in ) will not be functional for the new website. Subsequent to OTR,", verified: true },
        { value: "http://www.sscnr.nic.in/", label: null, page: 14, evidence: "(www.sscnr.nic.in)", verified: true }
      ]
    };
    const draft = renderVerifiedDraft({ documentType: "NEW_RECRUITMENT", identity: {}, verifiedFacts: facts, title: "GD 2026" });
    expect(draft.text).not.toContain("ssc.nic.in/");
    expect(draft.text).toContain("Official Link=https://ssc.gov.in/");
    // Regional-office .nic.in link with neutral evidence stays.
    expect(draft.text).toContain("Official Link=http://www.sscnr.nic.in/");
    const note = draft.reviewNotes.find((n) => n.code === "OBSOLETE_LINK_EXCLUDED");
    expect(note).toMatchObject({ page: 9 });
    expect(note.message).toContain("https://ssc.nic.in/");
    expect(note.message).toContain("will not be functional");
  });

  test("the obsolete statement is tied to the adjacent link only", () => {
    expect(deadLinkStatement({ value: "https://ssc.nic.in", page: 9, evidence: OTR })).toMatchObject({ page: 9 });
    expect(deadLinkStatement({ value: "https://ssc.gov.in", page: 9, evidence: OTR })).toBeNull();
    expect(deadLinkStatement({ value: "https://ssc.nic.in", page: 2, evidence: "Visit the website https://ssc.nic.in for details." })).toBeNull();
    expect(deadLinkStatement({ value: "https://ssc.nic.in", page: 2, evidence: null })).toBeNull();
  });

  test("pipeline: the link from a real-style OTR paragraph never reaches Important Links", async () => {
    const text =
      "STAFF SELECTION COMMISSION\nNotice\nConstable (GD) Examination, 2026\nOnline applications are invited\nLast date for receipt of online applications: 31.12.2025\n" +
      `${OTR}\n`;
    const a = await analyze(text, "Constable GD 2026");
    const links = (a.facts.verified.other_links || []).map((l) => l.value);
    // Data condition: the link was extracted from the source; only its presentation changes.
    expect(links.some((u) => /ssc\.nic\.in/.test(u))).toBe(true);
    expect(a.draft.text).not.toMatch(/=https?:\/\/(?:www\.)?ssc\.nic\.in/);
    expect(codes(a)).toContain("OBSOLETE_LINK_EXCLUDED");
  });
});
