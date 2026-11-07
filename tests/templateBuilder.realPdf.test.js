"use strict";

/**
 * Template Builder on a real official PDF already in the repository
 * (SSC tentative vacancies, tests/fixtures/generator-pdf). Extraction runs in a child Node
 * process (pdfjs-dist is ESM-only); the analysis is deterministic, offline, no AI.
 */

const path = require("path");
const { spawnSync } = require("child_process");
const tb = require("../server/lib/recruitment/templateBuilder");
const { looseKey } = require("../server/lib/recruitment/documentIntelligence/unicodeText");

const ROOT = path.join(__dirname, "..");
const PDF = path.join(
  __dirname,
  "fixtures",
  "generator-pdf",
  "ssc-cht-tentative-vacancies-09072026.pdf"
);
const SITES = [{ id: 3, name: "Staff Selection Commission", url: "https://ssc.gov.in/" }];

let extraction = null;
let result = null;

beforeAll(async () => {
  const out = spawnSync(
    process.execPath,
    [path.join(__dirname, "helpers", "extractPdfInChild.js"), PDF],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 170000 }
  );
  const marker = (out.stdout || "").lastIndexOf("@@RESULT@@");
  if (marker >= 0) {
    const parsed = JSON.parse(
      out.stdout
        .slice(marker + "@@RESULT@@".length)
        .trim()
        .split("\n")[0]
    );
    if (parsed.ok) extraction = parsed.out;
  }
  if (!extraction) return;
  const source = tb.resolveSourceIdentity({
    sourceUrl: "https://ssc.gov.in/notice.pdf",
    monitoredSites: SITES
  });
  const analysis = await tb.analyzeForTemplate({
    extraction,
    source,
    sourceUrl: "https://ssc.gov.in/notice.pdf",
    aiProvider: tb.disabledProvider("test")
  });
  const sel = tb.selectTemplate({
    documentType: analysis.classification.documentType,
    source,
    activeTemplates: []
  });
  result = tb.applyTemplate({
    analysis,
    extraction,
    template: sel.template,
    source,
    sourceUrl: "https://ssc.gov.in/notice.pdf"
  });
}, 180000);

test("the real extractor ran", () => {
  expect(extraction).toBeTruthy();
  expect(extraction.pageCount).toBe(3);
});

test("extracted table rows keep column x-positions", () => {
  const tables = extraction.pages.flatMap((p) => p.tables);
  expect(tables.length).toBeGreaterThan(0);
  const withPositions = tables.filter(
    (t) => Array.isArray(t.columnPositions) && t.columnPositions.length >= 2
  );
  expect(withPositions.length).toBe(tables.length);
  for (const t of tables) expect(t.rowCellX).toHaveLength(t.rows.length);
});

test("the complex vacancy table is not flattened into facts", () => {
  expect(result.classification.family).toBe("VACANCY_UPDATE");
  const vt = result.fields.find((f) => f.key === "vacancy_tables");
  expect(vt.state).toBe("uncertain");
  expect(vt.includeInDraft).toBe(false);
  expect(result.tables[0].ok).toBe(false);
  expect(result.fields.find((f) => f.key === "post_vacancy").state).toBe("missing");
});

test("every extracted scalar value has evidence on its page", () => {
  const extracted = result.fields.filter(
    (f) => f.state === "extracted" && f.page && f.type !== "list" && f.type !== "table"
  );
  expect(extracted.length).toBeGreaterThan(3);
  for (const f of extracted) {
    const page = extraction.pages.find((p) => p.page_number === f.page);
    expect(looseKey(page.text)).toContain(looseKey(f.evidence).slice(0, 20));
  }
  expect(result.fields.find((f) => f.key === "vacancy_count")).toMatchObject({
    value: "303",
    page: 3,
    state: "extracted"
  });
});

test("table header text is not accepted as the post name", () => {
  const post = result.fields.find((f) => f.key === "post_name");
  expect(post.state === "missing" || post.state === "uncertain").toBe(true);
  expect(post.includeInDraft).toBe(false);
});

test("a stage document without a recruitment match blocks publication; nothing is auto-published", () => {
  expect(result.publicationBlocks.map((b) => b.code)).toContain("RECRUITMENT_MATCH_UNRESOLVED");
  expect(result.autoPublishAllowed).toBe(false);
  expect(result.ai.factsSource).toBe("deterministic");
});
