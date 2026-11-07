"use strict";

/**
 * Category-wise vacancy-table reader / validator.
 * Real fixtures: the local SSC GD 2026 notice and SSC CHT tentative vacancies PDFs
 * (extracted with the real Generator extractor, OCR stubbed out — no network).
 * Synthetic tables cover shifted columns, total mismatches, duplicates and Hindi headers.
 */

jest.mock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const path = require("path");
const { execFileSync } = require("child_process");
const { findVacancyTables, tableFactRows, learnStructure, parseRow } = require("../server/lib/recruitment/documentIntelligence/vacancyTables");
const { analyzeOfficialDocument } = require("../server/lib/recruitment/documentIntelligence/documentPipeline");

const ROOT = path.join(__dirname, "..");
const FIXTURES = path.join(__dirname, "fixtures", "generator-pdf", "e2e-download");
const MARKER = "\n@@EXTRACTION_JSON@@\n";

/**
 * The production extractor loads pdfjs-dist (ESM), which Jest's module VM cannot import —
 * inside Jest it silently falls back to pdf-parse text. Extract in a plain Node child so the
 * test sees the same page text as production. Logger is stubbed (no log files), OCR is
 * disabled (no tesseract / network).
 */
function extractFixture(fileName) {
  const script = `
    const loggerPath = require.resolve(${JSON.stringify(path.join(ROOT, "server", "utils", "logger"))});
    const noop = () => {};
    require.cache[loggerPath] = { id: loggerPath, filename: loggerPath, loaded: true, exports: { info: noop, warn: noop, error: noop, debug: noop } };
    const { extractGeneratorPdfText } = require(${JSON.stringify(path.join(ROOT, "server", "services", "pdfGeneratorExtract.service"))});
    const buf = require("fs").readFileSync(${JSON.stringify(path.join(FIXTURES, fileName))});
    extractGeneratorPdfText(buf, { ocrPages: async (_b, nums) => nums.map((n) => ({ page_number: n, text: "" })) })
      .then((o) => process.stdout.write(${JSON.stringify(MARKER)} + JSON.stringify({ pages: o.pages, links: o.links, extractionQuality: o.extractionQuality, pageCount: o.pageCount, documentKind: o.documentKind })))
      .catch((e) => { process.stderr.write(String(e && e.stack)); process.exit(1); });`;
  // pdfjs prints font warnings on stdout; the JSON follows the marker.
  const out = execFileSync(process.execPath, ["-e", script], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" });
  return JSON.parse(out.slice(out.lastIndexOf(MARKER) + MARKER.length));
}
const pages = (...texts) => texts.map((text, i) => ({ page_number: i + 1, text }));
const codes = (t) => t.issues.map((x) => `${x.severity}:${x.code}`);

const HEADER = "Force Male Total Female Total Grand\nSC ST OBC EWS UR SC ST OBC EWS UR | Total";

describe("real fixture: SSC GD 2026 (Notice_of_CTGD_2026.pdf)", () => {
  let extraction;
  beforeAll(() => {
    extraction = extractFixture("Notice_of_CTGD_2026.pdf");
  }, 60000);

  test("multi-page grouped table validates; grand total 25487; truncated TOTAL is only a warning", () => {
    const tables = findVacancyTables(extraction.pages);
    expect(tables).toHaveLength(1);
    const t = tables[0];
    expect(t.ok).toBe(true);
    expect(t.grandTotal).toBe(25487);
    expect(t.rows.map((r) => r.label)).toEqual(["BSF", "CISF", "CRPF", "SSB", "ITBP", "AR", "SSF"]);
    expect(t.mapping.map((g) => g.group)).toEqual(["Male", "Female"]);
    expect(codes(t).filter((c) => c.startsWith("problem:"))).toEqual([]);
    expect(codes(t)).toContain("warning:TOTAL_ROW_WIDTH_MISMATCH");
    const facts = tableFactRows(t);
    expect(facts.posts[0]).toMatchObject({ label: "BSF (Male 524, Female 92)", value: "616", page: 2 });
    expect(facts.categories.find((c) => c.label === "Female UR")).toMatchObject({ value: "904", page: 3 });
  });

  test("full deterministic analysis: total, post/category rows, fee rows and age are grounded with pages", async () => {
    const a = await analyzeOfficialDocument({ extraction, notice: { title: "SSC GD 2026" }, useCache: false, analysisCache: null, referenceYear: 2026 });
    const v = a.facts.verified;
    expect(a.classification.documentType).toBe("NEW_RECRUITMENT");
    expect(v.vacancy_count).toMatchObject({ value: "25487", page: 3 });
    expect(v.posts).toHaveLength(7);
    expect(v.category_vacancy).toHaveLength(10);
    expect(v.application_fee).toBeUndefined();
    expect(v.category_fee.map((r) => r.label)).toEqual(["Fee payable", "Fee exemption"]);
    expect(v.category_fee[1].value).toMatch(/^Women candidates .* exempted from payment of fee\.$/);
    expect(v.age_minimum.value).toBe("18");
    expect(v.age_maximum.value).toBe("23");
    expect(v.age_relaxation.value).toMatch(/^1 SC\/ ST 5 years; 2 OBC 3 years; 3 Ex-Servicemen 3 years/);
    const checked = ["vacancy_count", "posts", "category_vacancy", "category_fee", "application_fee", "age_minimum", "age_maximum", "age_relaxation"];
    expect(a.facts.unverified.filter((u) => checked.includes(String(u.field).split("[")[0]))).toEqual([]);
    expect(a.validation.problems).toEqual([]);
    expect(a.validation).toMatchObject({ humanReviewRequired: true, autoPublishAllowed: false });
    expect(a.draft.text).toContain("Fee exemption : Women candidates");
  });
});

describe("real fixture: SSC CHT tentative vacancies (extraction loss)", () => {
  test("row/TOTAL mismatch from concatenated cells is a problem; no table facts are produced", async () => {
    const extraction = extractFixture("tentative_vacancies_09072026.pdf");
    const tables = findVacancyTables(extraction.pages);
    expect(tables.length).toBeGreaterThanOrEqual(1);
    expect(tables[0].ok).toBe(false);
    expect(codes(tables[0])).toContain("problem:TOTAL_ROW_MISMATCH");
    expect(tableFactRows(tables[0])).toEqual({ posts: [], categories: [] });
    const a = await analyzeOfficialDocument({ extraction, notice: { title: "CHT vacancies" }, useCache: false, analysisCache: null, referenceYear: 2026 });
    expect(a.validation.status).toBe("NEEDS_REVIEW");
    expect(a.validation.problems.map((p) => p.check)).toContain("TOTAL_ROW_MISMATCH");
    expect(a.facts.verified.post_vacancy || []).toEqual([]);
  }, 60000);
});

describe("synthetic tables", () => {
  const clean = [
    HEADER,
    "1 BSF 78 58 113 53 222 524 11 7 20 5 49 92 616",
    "2 CISF 10 10 10 10 10 50 1 1 1 1 1 5 55",
    "Total 88 68 123 63 232 574 12 8 21 6 50 97 671"
  ].join("\n");

  test("structure learning: groups, subtotals and grand total", () => {
    const s = learnStructure([88, 68, 123, 63, 232, 574, 12, 8, 21, 6, 50, 97, 671]);
    expect(s.groups.map((g) => g.subtotalIndex)).toEqual([5, 11]);
    expect(s.grandIndex).toBe(12);
  });

  test("dash / Nil cells read as 0; trailing Yes/No flags ignored", () => {
    expect(parseRow("SSB 10 - 5 Nil 15 YES")).toEqual({ label: "SSB", numbers: [10, 0, 5, 0, 15], isTotal: false });
  });

  test("clean table is ok and mapped", () => {
    const [t] = findVacancyTables(pages(`Vacancy details\n${clean}`));
    expect(t.ok).toBe(true);
    expect(t.grandTotal).toBe(671);
  });

  test("shifted / missing cell → ROW_WIDTH_MISMATCH problem, no facts", () => {
    const text = clean.replace("2 CISF 10 10 10 10 10 50", "2 CISF 10 10 10 10 50");
    const [t] = findVacancyTables(pages(text));
    expect(t.ok).toBe(false);
    expect(codes(t)).toEqual(expect.arrayContaining(["problem:ROW_WIDTH_MISMATCH", "problem:TOTAL_ROW_MISMATCH"]));
    expect(tableFactRows(t).posts).toEqual([]);
  });

  test("TOTAL row that does not equal the column sums → TOTAL_ROW_MISMATCH", () => {
    const [t] = findVacancyTables(pages(clean.replace("Total 88 68", "Total 89 68").replace("574 12", "575 12").replace("97 671", "97 672")));
    expect(codes(t)).toContain("problem:TOTAL_ROW_MISMATCH");
    expect(t.ok).toBe(false);
  });

  test("row whose cells do not add up to its subtotal → ROW_SUM_MISMATCH", () => {
    const [t] = findVacancyTables(pages(clean.replace("78 58 113 53 222 524", "78 58 113 53 222 525")));
    expect(codes(t)).toContain("problem:ROW_SUM_MISMATCH");
  });

  test("identical duplicate row is info only; conflicting duplicate is a problem", () => {
    const dup = clean.replace("\nTotal ", "\n2 CISF 10 10 10 10 10 50 1 1 1 1 1 5 55\nTotal ");
    expect(codes(findVacancyTables(pages(dup))[0])).toContain("info:DUPLICATE_ROW");
    const conflict = clean.replace("\nTotal ", "\nCISF 9 11 10 10 10 50 1 1 1 1 1 5 55\nTotal ");
    expect(codes(findVacancyTables(pages(conflict))[0])).toContain("problem:CONFLICTING_ROWS");
  });

  test("table without a TOTAL row is never ok (cannot be cross-checked)", () => {
    const [t] = findVacancyTables(pages(clean.split("\n").slice(0, 3).join("\n")));
    expect(t.ok).toBe(false);
    expect(codes(t)).toContain("warning:NO_TOTAL_ROW");
  });

  test("table continued on the next page with a repeated header", () => {
    const p1 = `${HEADER}\n1 BSF 78 58 113 53 222 524 11 7 20 5 49 92 616`;
    const p2 = `${HEADER}\n2 CISF 10 10 10 10 10 50 1 1 1 1 1 5 55\nTotal 88 68 123 63 232 574 12 8 21 6 50 97 671`;
    const [t] = findVacancyTables(pages(p1, p2));
    expect(t.ok).toBe(true);
    expect(t.rows.map((r) => r.page)).toEqual([1, 2]);
    expect(codes(t)).toContain("info:REPEATED_HEADER");
  });

  test("Hindi category header (अनारक्षित / ओबीसी / एससी / एसटी / ईडब्ल्यूएस)", () => {
    const text = "पद का नाम अनारक्षित ओबीसी एससी एसटी ईडब्ल्यूएस कुल\nलिपिक 10 5 3 2 1 21\nसहायक 4 2 1 1 0 8\nकुल 14 7 4 3 1 29";
    const [t] = findVacancyTables(pages(text));
    expect(t.ok).toBe(true);
    expect(t.grandTotal).toBe(29);
    expect(tableFactRows(t).categories.map((c) => `${c.label}=${c.value}`)).toEqual(["UR=14", "OBC=7", "SC=4", "ST=3", "EWS=1"]);
  });

  test("header with fewer categories than category columns → mapping withheld (warning), no category facts", () => {
    const text = "Post UR OBC SC Total\nClerk 10 5 3 2 20\nTotal 10 5 3 2 20";
    const [t] = findVacancyTables(pages(text));
    expect(codes(t)).toContain("warning:HEADER_MAPPING_UNAVAILABLE");
    expect(tableFactRows(t)).toEqual({ posts: [], categories: [] });
  });
});
