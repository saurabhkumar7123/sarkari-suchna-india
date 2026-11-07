"use strict";

/**
 * Runs the real Generator PDF extraction in a plain Node process (pdfjs-dist is
 * ESM-only and cannot load inside Jest's CommonJS VM).
 *
 * Usage: node extractPdfInChild.js <pdfPath> [<ocrStubJsonPath>]
 * The OCR stub file maps page numbers to OCR text: { "2": "text..." }.
 * Prints one line: @@RESULT@@<json>
 */

const fs = require("fs");
const path = require("path");

async function main() {
  const [pdfPath, stubPath] = process.argv.slice(2);
  const { extractGeneratorPdfText } = require(path.join(__dirname, "..", "..", "server", "services", "pdfGeneratorExtract.service"));
  const options = {};
  if (stubPath && stubPath !== "-") {
    const stub = JSON.parse(fs.readFileSync(stubPath, "utf8"));
    options.ocrPages = async (_buffer, pageNumbers) => {
      options.ocrRequested = pageNumbers;
      return pageNumbers.map((n) => ({ page_number: n, text: stub[String(n)] || "" }));
    };
  }
  let result;
  try {
    const out = await extractGeneratorPdfText(fs.readFileSync(pdfPath), options);
    result = { ok: true, out, ocrRequested: options.ocrRequested || [] };
  } catch (err) {
    result = { ok: false, code: err.code || null, message: err.message };
  }
  process.stdout.write(`\n@@RESULT@@${JSON.stringify(result)}\n`);
}

main().catch((err) => {
  process.stdout.write(`\n@@RESULT@@${JSON.stringify({ ok: false, message: err.message })}\n`);
});
