"use strict";

/**
 * pdfGeneratorExtract — table rows keep their column x-positions
 * (recordsFromColumnItems previously dropped x when it built `cells`).
 * Synthetic pdf.js text-content items; no PDF engine is loaded.
 */

jest.mock("../server/utils/logger", () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}));

const {
  layoutFromPdfJsContent,
  assemblePageLayers,
  tableColumnPositions
} = require("../server/services/pdfGeneratorExtract.service");

function item(str, x, y, width = 40, h = 10) {
  return { str, transform: [h, 0, 0, h, x, y], width, height: h, fontName: "F1" };
}

const ROWS = [
  ["Force", "UR", "Total"],
  ["BSF", "10", "21"],
  ["CRPF", "20", "42"],
  ["कुल", "30", "63"]
];
const XS = [50, 250, 450];

function tableContent() {
  const items = [];
  ROWS.forEach((cells, r) => cells.forEach((c, i) => items.push(item(c, XS[i], 700 - r * 20))));
  return { items };
}

test("records keep text cells and their x positions", () => {
  const layout = layoutFromPdfJsContent(tableContent());
  const recs = layout.records.filter((r) => r.cells);
  expect(recs).toHaveLength(4);
  expect(recs.map((r) => r.cells)).toEqual(ROWS);
  for (const r of recs) {
    expect(r.cellX).toEqual(XS);
    expect(r.cellX1).toEqual(XS.map((x) => x + 40));
  }
});

test("Devanagari cell text is preserved with its position", () => {
  const last = layoutFromPdfJsContent(tableContent()).records.find(
    (r) => r.cells && r.cells[0] === "कुल"
  );
  expect(last.cellX[0]).toBe(50);
});

test("page tables carry rows plus clustered column anchors", () => {
  const layout = layoutFromPdfJsContent(tableContent());
  const jsPage = {
    text: layout.text,
    records: layout.records.map((r) => ({ ...r, band: "body" })),
    links: []
  };
  const page = assemblePageLayers(1, jsPage, null);
  expect(page.tables).toHaveLength(1);
  expect(page.tables[0].rows).toEqual(ROWS);
  expect(page.tables[0].columnPositions).toEqual(XS);
  expect(page.tables[0].rowCellX).toHaveLength(4);
});

test("column anchors tolerate small jitter and skip rows without positions", () => {
  expect(tableColumnPositions([[50, 250], [52, 248], null])).toEqual([51, 249]);
  expect(tableColumnPositions([null, null])).toBeNull();
});

test("a cell whose own text contains a pipe gets no positions (unknown, not misaligned)", () => {
  const items = [item("A | B", 50, 700, 60), item("C", 300, 700)];
  const rec = layoutFromPdfJsContent({ items }).records[0];
  expect(rec.cells).toEqual(["A", "B", "C"]);
  expect(rec.cellX).toBeNull();
});
