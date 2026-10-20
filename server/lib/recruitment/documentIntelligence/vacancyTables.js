"use strict";

/**
 * Deterministic reader + validator for category-wise vacancy tables as they
 * appear in extracted page text (one table row per line):
 *
 *   Force Male Total Female Total Grand
 *   SC ST OBC EWS UR SC ST OBC EWS UR | Total
 *   BSF 78 58 113 53 222 524 11 7 20 5 49 92 616
 *   Total 3433 2091 5329 2416 10198 23467 269 222 436 189 904 2020 25487
 *
 * Column structure (category groups, subtotal / grand-total columns, trailing
 * breakdown columns) is learned from the TOTAL row and then checked on every
 * row. Plausible-looking numbers are never enough: a table is `ok` only when
 * every row has the expected width, every group sums to its subtotal, the TOTAL
 * row equals the column sums and the header categories map onto the columns.
 * Anything else is reported as an issue for human review — nothing is repaired.
 */

const { toAsciiDigits } = require("./unicodeText");

const CATEGORY_TOKENS = Object.freeze([
  { key: "UR", re: /^(?:UR|GEN|GENERAL|UNRESERVED|अनारक्षित|सामान्य)$/iu },
  { key: "OBC", re: /^(?:OBC|OBC-NCL|ओबीसी|अ\.?पि\.?व\.?)$/iu },
  { key: "SC", re: /^(?:SC|एससी|अ\.?जा\.?)$/iu },
  { key: "ST", re: /^(?:ST|एसटी|अ\.?ज\.?जा\.?)$/iu },
  { key: "EWS", re: /^(?:EWS|ईडब्ल्यूएस|ई\.?डब्ल्यू\.?एस\.?)$/iu }
]);
const GROUP_TOKEN_RE = /^(?:male|female|men|women|पुरुष|महिला)$/iu;
const TOTAL_LABEL_RE = /^(?:grand\s+)?total\b|^(?:कुल|योग)(?:\s|$)/iu;
const TRAILING_FLAG_RE = /^(?:yes|no|हाँ|हां|नहीं)$/iu;
const DASH_ZERO_RE = /^(?:-|–|—|nil)$/iu;
const MIN_CATEGORIES = 3;
const MAX_PAGES = 4;

const SEVERITY = Object.freeze({ PROBLEM: "problem", WARNING: "warning", INFO: "info" });

function normLine(line) {
  return toAsciiDigits(String(line || ""))
    .replace(/\s+/g, " ")
    .trim();
}

function tokens(line) {
  return normLine(line)
    .replace(/[|,]/g, " ")
    .split(" ")
    .filter(Boolean);
}

function categoryOf(token) {
  const t = token.replace(/^[(]+|[)]+$/g, "");
  const hit = CATEGORY_TOKENS.find((c) => c.re.test(t));
  return hit ? hit.key : null;
}

/** Category keys of a header line, in column order. */
function headerCategories(line) {
  return tokens(line)
    .map(categoryOf)
    .filter(Boolean);
}

function isHeaderLine(line) {
  return new Set(headerCategories(line)).size >= MIN_CATEGORIES && !/\d{2,}/.test(normLine(line).replace(/level[-\s]*\d+/gi, ""));
}

/**
 * A numeric row: optional label, then a trailing run of integers (dashes / Nil read
 * as 0). Trailing Yes/No flags are ignored. Returns null for lines with < 3 numbers.
 */
function parseRow(line) {
  const t = tokens(line);
  let end = t.length;
  while (end > 0 && TRAILING_FLAG_RE.test(t[end - 1])) end -= 1;
  let start = end;
  while (start > 0 && (/^\d{1,7}$/.test(t[start - 1]) || DASH_ZERO_RE.test(t[start - 1]))) start -= 1;
  const numbers = t.slice(start, end).map((x) => (DASH_ZERO_RE.test(x) ? 0 : Number(x)));
  if (numbers.length < 3) return null;
  const label = t
    .slice(0, start)
    .join(" ")
    .replace(/^\d{1,3}[.)]?\s+/, "")
    .trim();
  return { label: label || null, numbers, isTotal: TOTAL_LABEL_RE.test(label) };
}

/**
 * Learn the column structure from a reference row (the TOTAL row):
 * consecutive category cells followed by a subtotal equal to their sum; after two
 * or more subtotals, a column equal to the sum of subtotals is the grand total.
 * Remaining trailing columns are breakdowns (e.g. PwBD/ESM already inside the total).
 */
function learnStructure(nums) {
  const groups = [];
  let current = [];
  let groupSum = 0;
  let grandIndex = null;
  for (let i = 0; i < nums.length; i += 1) {
    const n = nums[i];
    if (current.length >= 2 && groupSum > 0 && n === groupSum) {
      groups.push({ columns: current, subtotalIndex: i });
      current = [];
      groupSum = 0;
      continue;
    }
    if (!current.length && groups.length >= 2 && n === groups.reduce((s, g) => s + nums[g.subtotalIndex], 0)) {
      grandIndex = i;
      break;
    }
    current.push(i);
    groupSum += n;
  }
  if (!groups.length) return null;
  const lastStructural = grandIndex != null ? grandIndex : groups[groups.length - 1].subtotalIndex;
  const extraIndices = [];
  for (let k = lastStructural + 1; k < nums.length; k += 1) extraIndices.push(k);
  return { width: nums.length, groups, grandIndex, extraIndices };
}

function rowTotal(structure, nums) {
  if (structure.grandIndex != null) return nums[structure.grandIndex];
  return nums[structure.groups[structure.groups.length - 1].subtotalIndex];
}

function checkRowSums(structure, nums) {
  const bad = [];
  for (const g of structure.groups) {
    const sum = g.columns.reduce((s, c) => s + nums[c], 0);
    if (sum !== nums[g.subtotalIndex]) bad.push(`group ending column ${g.subtotalIndex + 1}: ${sum} ≠ ${nums[g.subtotalIndex]}`);
  }
  if (structure.grandIndex != null) {
    const sum = structure.groups.reduce((s, g) => s + nums[g.subtotalIndex], 0);
    if (sum !== nums[structure.grandIndex]) bad.push(`grand total ${nums[structure.grandIndex]} ≠ ${sum}`);
  }
  return bad;
}

function cleanLabel(label) {
  return Boolean(label) && label.length <= 60 && !/[|\d]/.test(label) && /^\p{L}/u.test(label);
}

function issue(code, severity, message, extra = {}) {
  return { code, severity, message, ...extra };
}

/** Collect the numeric rows of one table starting after `headerIndex` on `pages[pi]`. */
function collectRegion(pages, pi, headerIndex, categories) {
  const rows = [];
  let repeatedHeaders = 0;
  for (let p = pi; p < Math.min(pages.length, pi + MAX_PAGES); p += 1) {
    const lines = pages[p].lines;
    const from = p === pi ? headerIndex + 1 : 0;
    const pageRows = [];
    let stop = false;
    for (let li = from; li < lines.length; li += 1) {
      const line = lines[li];
      if (isHeaderLine(line)) {
        const cats = headerCategories(line);
        if (cats.join(",") === categories.join(",")) {
          repeatedHeaders += 1;
          continue;
        }
        stop = true;
        break;
      }
      const row = parseRow(line);
      if (row) pageRows.push({ ...row, page: pages[p].page_number, evidence: normLine(line).slice(0, 240) });
    }
    if (p > pi && !pageRows.length) break;
    rows.push(...pageRows);
    if (stop) break;
    if (p > pi || pageRows.some((r) => r.isTotal)) {
      if (pageRows.some((r) => r.isTotal && r.numbers.length >= categories.length)) break;
    }
  }
  return { rows, repeatedHeaders };
}

function modalWidth(rows, minWidth) {
  const counts = new Map();
  for (const r of rows) {
    if (r.numbers.length < minWidth) continue;
    counts.set(r.numbers.length, (counts.get(r.numbers.length) || 0) + 1);
  }
  let best = null;
  for (const [w, c] of counts) if (!best || c > best.c || (c === best.c && w > best.w)) best = { w, c };
  return best ? best.w : null;
}

function analyzeTable(pages, pi, headerIndex) {
  const headerLine = pages[pi].lines[headerIndex];
  const categories = headerCategories(headerLine);
  const prev = pages[pi].lines[headerIndex - 1] || "";
  const groupNames = tokens(`${prev} ${headerLine}`).filter((t) => GROUP_TOKEN_RE.test(t));
  const { rows, repeatedHeaders } = collectRegion(pages, pi, headerIndex, categories);
  const issues = [];
  if (repeatedHeaders) issues.push(issue("REPEATED_HEADER", SEVERITY.INFO, `Header repeated ${repeatedHeaders} time(s) (multi-page table)`));

  const width = modalWidth(rows, categories.length);
  if (!width) return null;
  const members = [];
  const seen = new Map();
  const totals = [];
  for (const r of rows) {
    if (r.numbers.length !== width) {
      if (r.numbers.length >= Math.min(categories.length, width - 1) || r.isTotal) {
        issues.push(
          issue(r.isTotal ? "TOTAL_ROW_WIDTH_MISMATCH" : "ROW_WIDTH_MISMATCH", SEVERITY.PROBLEM, `${r.label || "row"} has ${r.numbers.length} values; table has ${width} columns (shifted or missing cells)`, {
            label: r.label,
            page: r.page,
            evidence: r.evidence
          })
        );
      }
      continue;
    }
    if (r.isTotal) {
      totals.push(r);
      continue;
    }
    // Fragment labels ("Level-6") of multi-line rows are not identities; only clean labels are compared.
    const key = cleanLabel(r.label) ? r.label.toLowerCase() : "";
    if (key && seen.has(key)) {
      const prior = seen.get(key);
      if (prior.numbers.join(",") === r.numbers.join(",")) {
        issues.push(issue("DUPLICATE_ROW", SEVERITY.INFO, `${r.label} repeated with identical values (ignored)`, { label: r.label, page: r.page }));
      } else {
        issues.push(issue("CONFLICTING_ROWS", SEVERITY.PROBLEM, `${r.label} appears twice with different values`, { label: r.label, page: r.page, evidence: r.evidence }));
      }
      continue;
    }
    if (key) seen.set(key, r);
    members.push(r);
  }

  const distinctTotals = [...new Map(totals.map((t) => [t.numbers.join(","), t])).values()];
  if (distinctTotals.length > 1) {
    issues.push(issue("CONFLICTING_TOTAL_ROWS", SEVERITY.PROBLEM, `${distinctTotals.length} different TOTAL rows`, { page: distinctTotals[1].page, evidence: distinctTotals[1].evidence }));
  }
  const totalRow = distinctTotals[0] || null;
  // A truncated TOTAL row is only a warning when a complete, consistent TOTAL row exists.
  if (totalRow) {
    for (const it of issues) if (it.code === "TOTAL_ROW_WIDTH_MISMATCH") it.severity = SEVERITY.WARNING;
  } else {
    issues.push(issue("NO_TOTAL_ROW", SEVERITY.WARNING, "No complete TOTAL row; column sums cannot be cross-checked"));
  }

  const reference = totalRow || members.slice().sort((a, b) => a.numbers.filter((n) => n === 0).length - b.numbers.filter((n) => n === 0).length)[0];
  const structure = reference ? learnStructure(reference.numbers) : null;
  if (!structure) {
    issues.push(issue("STRUCTURE_UNKNOWN", SEVERITY.PROBLEM, "No subtotal/total column could be identified"));
  } else {
    for (const r of members) {
      const bad = checkRowSums(structure, r.numbers);
      if (bad.length) issues.push(issue("ROW_SUM_MISMATCH", SEVERITY.PROBLEM, `${r.label || "row"}: ${bad.join("; ")}`, { label: r.label, page: r.page, evidence: r.evidence }));
    }
    if (totalRow) {
      const bad = checkRowSums(structure, totalRow.numbers);
      if (bad.length) issues.push(issue("ROW_SUM_MISMATCH", SEVERITY.PROBLEM, `TOTAL: ${bad.join("; ")}`, { page: totalRow.page, evidence: totalRow.evidence }));
    }
  }
  if (totalRow && members.length) {
    const mismatched = [];
    for (let c = 0; c < width; c += 1) {
      const sum = members.reduce((s, r) => s + r.numbers[c], 0);
      if (sum !== totalRow.numbers[c]) mismatched.push(`column ${c + 1}: rows ${sum} ≠ TOTAL ${totalRow.numbers[c]}`);
    }
    if (mismatched.length) {
      issues.push(
        issue("TOTAL_ROW_MISMATCH", SEVERITY.PROBLEM, `TOTAL row does not equal the sum of ${members.length} row(s) (${mismatched.slice(0, 3).join("; ")}${mismatched.length > 3 ? "; …" : ""}) — rows missing, duplicated or shifted`, {
          page: totalRow.page,
          evidence: totalRow.evidence
        })
      );
    }
  }

  // Map header categories onto the category columns (only when counts agree exactly).
  let mapping = null;
  if (structure) {
    const catColumns = structure.groups.flatMap((g) => g.columns);
    if (catColumns.length === categories.length) {
      const names = groupNames.length === structure.groups.length && structure.groups.length > 1 ? groupNames : structure.groups.map(() => null);
      let k = 0;
      mapping = structure.groups.map((g, gi) => ({
        group: names[gi] ? names[gi][0].toUpperCase() + names[gi].slice(1).toLowerCase() : null,
        subtotalIndex: g.subtotalIndex,
        columns: g.columns.map((index) => ({ index, category: categories[k++] }))
      }));
      if (structure.groups.length > 1 && !names[0]) {
        issues.push(issue("GROUP_NAMES_UNKNOWN", SEVERITY.WARNING, `${structure.groups.length} column groups but their names (e.g. Male/Female) are not in the header`));
      }
    } else {
      issues.push(issue("HEADER_MAPPING_UNAVAILABLE", SEVERITY.WARNING, `Header lists ${categories.length} categories but rows have ${catColumns.length} category columns`));
    }
  }

  const problems = issues.filter((x) => x.severity === SEVERITY.PROBLEM);
  return {
    page: pages[pi].page_number,
    header: normLine(headerLine).slice(0, 200),
    categories,
    width,
    structure,
    mapping,
    rows: members.map((r) => ({ label: r.label, numbers: r.numbers, total: structure ? rowTotal(structure, r.numbers) : null, page: r.page, evidence: r.evidence })),
    totalRow: totalRow ? { numbers: totalRow.numbers, page: totalRow.page, evidence: totalRow.evidence } : null,
    grandTotal: totalRow && structure ? rowTotal(structure, totalRow.numbers) : null,
    issues,
    ok: problems.length === 0 && Boolean(totalRow) && Boolean(structure) && members.length > 0
  };
}

/**
 * Find and validate every category-wise vacancy table in page-tagged text.
 * @param {Array<{page_number:number, text:string}>} pages
 * @returns {object[]} one analysis per table (see analyzeTable)
 */
function findVacancyTables(pages) {
  const model = (pages || []).map((p) => ({
    page_number: p.page_number,
    lines: String(p.text || "")
      .split("\n")
      .map(normLine)
      .filter(Boolean)
  }));
  const tables = [];
  const consumed = new Set();
  model.forEach((page, pi) => {
    page.lines.forEach((line, li) => {
      if (consumed.has(`${pi}:${li}`) || !isHeaderLine(line)) return;
      const table = analyzeTable(model, pi, li);
      if (!table) return;
      tables.push(table);
      for (let k = li; k < page.lines.length; k += 1) consumed.add(`${pi}:${k}`);
    });
  });
  return tables;
}

/**
 * Labelled fact rows from a validated table only (never from a table with problems).
 * posts: one row per labelled table row (value = row total; group subtotals in the label);
 * categories: one row per category column of the TOTAL row.
 */
function tableFactRows(table) {
  if (!table || !table.ok || !table.mapping) return { posts: [], categories: [] };
  const groups = table.mapping;
  const posts = table.rows.every((r) => cleanLabel(r.label))
    ? table.rows.map((r) => {
        const parts = groups.length > 1 ? ` (${groups.map((g) => `${g.group || "Group"} ${r.numbers[g.subtotalIndex]}`).join(", ")})` : "";
        return { label: `${r.label}${parts}`, value: String(r.total), page: r.page, evidence: r.evidence, confidence: "medium" };
      })
    : [];
  const t = table.totalRow;
  const categories = groups.flatMap((g) =>
    g.columns.map((c) => ({
      label: g.group ? `${g.group} ${c.category}` : c.category,
      value: String(t.numbers[c.index]),
      page: t.page,
      evidence: t.evidence,
      confidence: "medium"
    }))
  );
  return { posts, categories };
}

module.exports = {
  SEVERITY,
  parseRow,
  headerCategories,
  learnStructure,
  findVacancyTables,
  tableFactRows
};
