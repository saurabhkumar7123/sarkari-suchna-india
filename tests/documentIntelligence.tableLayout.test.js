"use strict";

/**
 * Important Dates tables in notice text (extraction side): multi-column rows and split rows.
 * A date is attached to an event only when the layout says so (a Start / End header, a label line
 * directly above a date-only line); otherwise it is left out and reported for review — never
 * attached by guess. Synthetic notice text only; no AI, no network.
 */

const layout = require("../server/lib/recruitment/documentIntelligence/dateTableLayout");
const { extractPageFacts, runDeterministicPrepass } = require("../server/lib/recruitment/documentIntelligence/prepass");
const { extractLabelledSignals } = require("../server/lib/recruitment/documentIntelligence/labelledSignals");
const { deterministicStageFacts } = require("../server/lib/recruitment/documentIntelligence/structuredAi");
const di = require("../server/lib/recruitment/documentIntelligence");
const { extractFieldByAliases } = require("../server/lib/recruitment/templateBuilder/aliasExtraction");

const HEAD = "STAFF SELECTION COMMISSION\nSYNTHETIC TEST NOTICE - NOT OFFICIAL\nCombined Test Examination, 2026\nAdvertisement No. TEST-01/2026";
const page = (body) => ({ page_number: 1, text: `${HEAD}\n${body}\nCandidates are advised to read the instructions carefully.`, links: [] });
const labelled = (body) => extractPageFacts(page(body)).dates.filter((d) => d.label && !d.tableAmbiguous && !d.splitAmbiguous).map((d) => `${d.label} => ${d.raw}`);

describe("layout helper", () => {
  test("column rows, Start / End headers, date-only and label-only lines", () => {
    expect(layout.isColumnRow("Online Application | 01/07/2026 | 15/07/2026")).toBe(true);
    expect(layout.isColumnRow("Online Application 01.07.2026 15.07.2026")).toBe(true);
    expect(layout.isColumnRow("Online Application 01.07.2026 to 15.07.2026")).toBe(false);
    expect(layout.isColumnRow("Last date 15.07.2026 (extended from 30.06.2026)")).toBe(false);
    expect(layout.startEndHeader(["Activity Start Date End Date", "Online Application 01.07.2026 15.07.2026"], 1)).toMatchObject({ start: "Start", end: "End" });
    expect(layout.startEndHeader(["Event | From | To", "A | 01.07.2026 | 02.07.2026", "B | 03.07.2026 | 04.07.2026"], 2)).toMatchObject({ start: "From", end: "To" });
    expect(layout.startEndHeader(["Important Dates", "Online Application 01.07.2026 15.07.2026"], 1)).toBeNull();
    expect(layout.isDateOnly("15 July 2026 (11:59 PM)")).toBe(true);
    expect(layout.isDateOnly("15.07.2026 upto 05:00 PM")).toBe(false);
    expect(layout.isLabelOnly("Last Date to Apply")).toBe(true);
    expect(layout.isLabelOnly("आवेदन की अंतिम तिथि")).toBe(true);
    expect(layout.isLabelOnly("Important Dates")).toBe(false);
    expect(layout.isLabelOnly("The exam will be held as per schedule.")).toBe(false);
  });
});

describe("pre-pass: split rows", () => {
  test("label line followed by a date-only line: the date gets that label and both lines as evidence", () => {
    const facts = extractPageFacts(page("Important Dates\nApplication Start\n01 July 2026\nLast Date to Apply\n15 July 2026 (11:59 PM)\nFee Payment Last Date\n16 July 2026"));
    const rows = facts.dates.filter((d) => d.splitRow).map((d) => [d.label, d.raw, d.evidence]);
    expect(rows).toEqual([
      ["Application Start", "01 July 2026", "Application Start 01 July 2026"],
      ["Last Date to Apply", "15 July 2026", "Last Date to Apply 15 July 2026 (11:59 PM)"],
      ["Fee Payment Last Date", "16 July 2026", "Fee Payment Last Date 16 July 2026"]
    ]);
    expect(facts.tableReview).toEqual([]);
  });

  test("Hindi split row", () => {
    expect(labelled("महत्वपूर्ण तिथियां\nआवेदन की अंतिम तिथि\n15.07.2026")).toEqual(["आवेदन की अंतिम तिथि => 15.07.2026"]);
  });

  test("stacked labels / stacked dates: no date is attached, the block is reported", () => {
    const facts = extractPageFacts(page("Important Dates\nApplication Start\nLast Date to Apply\n01.07.2026\n15.07.2026"));
    expect(facts.dates.filter((d) => d.label && !d.splitAmbiguous && /07\.2026/.test(d.raw))).toEqual([]);
    expect(facts.dates.find((d) => d.raw === "01.07.2026")).toMatchObject({ splitAmbiguous: true, label: null });
    expect(facts.tableReview).toEqual([expect.objectContaining({ kind: "split_row", page: 1 })]);
  });
});

describe("pre-pass: multi-column rows", () => {
  test("without a Start / End header the dates are left unattached (no 'Online Application 01.07.2026' labels)", () => {
    const facts = extractPageFacts(page("Important Dates\nOnline Application 01.07.2026 15.07.2026\nFee Payment | 01-07-2026 | 16-07-2026"));
    const table = facts.dates.filter((d) => d.tableAmbiguous);
    expect(table.map((d) => [d.label, d.raw])).toEqual([
      ["Online Application", "01.07.2026"],
      ["Online Application", "15.07.2026"],
      ["Fee Payment", "01-07-2026"],
      ["Fee Payment", "16-07-2026"]
    ]);
    expect(facts.dates.some((d) => /\d{2}\.\d{2}\.\d{4}/.test(d.label || ""))).toBe(false);
    expect(facts.tableReview.map((r) => r.kind)).toEqual(["multi_column_row", "multi_column_row"]);
  });

  test("with a Start / End header each row is one window, labelled by its event", () => {
    const facts = extractPageFacts(page("Important Dates\nActivity Start Date End Date\nOnline Application 01.07.2026 15.07.2026\nCorrection Window 18.07.2026 19.07.2026"));
    expect(facts.dates.filter((d) => d.tableColumns).map((d) => [d.label, d.raw, d.iso, d.isoEnd])).toEqual([
      ["Online Application", "01.07.2026 to 15.07.2026", "2026-07-01", "2026-07-15"],
      ["Correction Window", "18.07.2026 to 19.07.2026", "2026-07-18", "2026-07-19"]
    ]);
    expect(facts.tableReview).toEqual([]);
  });

  test("existing layouts are unchanged: same-line labels, ranges, pipe two-cell rows", () => {
    expect(labelled("Important Dates\nLast date for receipt of online applications: 15.07.2026\nDates for submission of online applications 01.07.2026 to 15.07.2026\nExam Date | 08.09.2026")).toEqual([
      "Last date for receipt of online applications => 15.07.2026",
      "Dates for submission of online applications => 01.07.2026 to 15.07.2026",
      "Exam Date => 08.09.2026"
    ]);
  });
});

describe("stage facts and validation", () => {
  const prepassOf = (body) => runDeterministicPrepass({ title: "Combined Test Examination 2026", document: { pages: [page(body)] } });

  test("labelled signals: a Start / End application row gives start and last dates; a header-less row gives none", () => {
    const withHeader = extractLabelledSignals({ pages: [page("Important Dates\nEvent | Start Date | Last Date\nOnline Application | 01.07.2026 | 15.07.2026")] });
    expect(withHeader.application_start_date).toMatchObject({ value: "01.07.2026", tableRow: true });
    expect(withHeader.application_last_date).toMatchObject({ value: "15.07.2026", tableRow: true });
    const noHeader = extractLabelledSignals({ pages: [page("Important Dates\nOnline Application closing | 01.07.2026 | 15.07.2026")] });
    expect(noHeader.application_start_date).toBeUndefined();
    expect(noHeader.application_last_date).toBeUndefined();
  });

  test("labelled signals: a split row fills the scalar date with both lines as evidence", () => {
    const s = extractLabelledSignals({ pages: [page("Important Dates\nLast date for receipt of online applications\n15.07.2026")] });
    expect(s.application_last_date).toMatchObject({ value: "15.07.2026", evidence: "Last date for receipt of online applications 15.07.2026" });
  });

  test("stage facts never take a guessed table date", () => {
    const det = deterministicStageFacts("NEW_RECRUITMENT", prepassOf("Important Dates\nOnline Application 01.07.2026 15.07.2026\nApplication Start\nLast Date to Apply\n20.07.2026\n25.07.2026"), 2026);
    expect(det.facts.important_dates).toEqual([]);
    expect(det.facts.application_start_date).toBeUndefined();
    expect(det.facts.application_last_date).toBeUndefined();
  });

  test("full analysis (no AI): correct labels are verified; unattached table dates are a review problem", async () => {
    const run = (body) => {
      const p = page(body);
      return di.analyzeOfficialDocument({
        notice: { title: "Combined Test Examination 2026", url: "https://ssc.gov.in/notices" },
        extraction: { text: p.text, pages: [p], links: [], documentKind: "text" },
        sourcePdfUrl: "https://ssc.gov.in/test.pdf",
        candidateRecruitments: [],
        pageCandidates: [],
        chat: async () => ({ ok: false, error: "ai_disabled_in_test" }),
        useCache: false,
        analysisCache: null,
        referenceYear: 2026
      });
    };
    const split = await run("Important Dates\nApplication Start\n01 July 2026\nLast Date to Apply\n15 July 2026");
    expect((split.facts.verified.important_dates || []).map((d) => `${d.label} => ${d.value}`)).toEqual(["Application Start => 01 July 2026", "Last Date to Apply => 15 July 2026"]);
    expect(split.validation.problems.map((p) => p.code)).not.toContain("TABLE_DATES_UNATTACHED");
    const multi = await run("Important Dates\nOnline Application 01.07.2026 15.07.2026\nFee Payment 01.07.2026 16.07.2026");
    expect(multi.facts.verified.important_dates || []).toEqual([]);
    expect(multi.validation.problems).toEqual(expect.arrayContaining([expect.objectContaining({ code: "TABLE_DATES_UNATTACHED", page: 1 })]));
    expect(multi.validation.status).toBe("NEEDS_REVIEW");
  });
});

describe("Template Builder alias extraction", () => {
  const rule = { key: "application_last_date", type: "date", aliases: ["Last Date to Apply"] };
  const extract = (body, tables) => {
    const p = { ...page(body), ...(tables ? { tables } : {}) };
    return extractFieldByAliases(rule, { pages: [p], links: [], officialUrls: [], sourceUrl: null, referenceYear: 2026 });
  };

  test("a split row under a single label is read from the next line", () => {
    const r = extract("Important Dates\nApplication Start\n01 July 2026\nLast Date to Apply\n15 July 2026");
    expect(r.grounded.map((g) => [g.value, g.via])).toEqual([["15 July 2026", "next_line"]]);
  });

  test("stacked labels: the next line's date is rejected, not attached", () => {
    const r = extract("Important Dates\nApplication Start\nLast Date to Apply\n01.07.2026\n15.07.2026");
    expect(r.grounded).toEqual([]);
    expect(r.rejected).toEqual([expect.objectContaining({ value: "01.07.2026", reason: "split_row_ambiguous" })]);
  });

  test("several date columns after the label are rejected (same line and table cells)", () => {
    expect(extract("Important Dates\nLast Date to Apply | 01.07.2026 | 15.07.2026").rejected).toEqual([expect.objectContaining({ reason: "multi_column_dates" })]);
    const cells = extract("Important Dates", [{ rows: [["Event", "Start", "End"], ["Last Date to Apply", "01.07.2026", "15.07.2026"]] }]);
    expect(cells.grounded).toEqual([]);
    expect(cells.rejected).toEqual([expect.objectContaining({ via: "table_cell", reason: "multi_column_dates" })]);
  });

  test("a single date after the label is still grounded", () => {
    const r = extract("Important Dates\nLast Date to Apply : 15.07.2026");
    expect(r.grounded.map((g) => g.value)).toEqual(["15.07.2026"]);
  });
});
