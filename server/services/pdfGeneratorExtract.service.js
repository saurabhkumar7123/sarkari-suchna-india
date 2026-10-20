/**
 * Generator PDF text extraction (buffer in → per-page document model + text out).
 * Used by the Manual Generator endpoint and the production runtime download path.
 *
 * Per page: pdfjs-dist (primary, layout-aware) + pdf-parse (per-page fallback layer,
 * same-page cross-layer dedup only) → header/footer removal by repetition + position →
 * per-page quality (incl. legacy Hindi font detection) → per-page OCR (eng+hin) only for
 * pages that need it.
 *
 * Output keeps the legacy `text` contract and adds `pages[]`, page-tagged `links[]`,
 * `documentKind` (text | scanned | mixed) and per-page quality.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const logger = require("../utils/logger");
const {
  unicodeNormalize,
  fixSpacedWordsLine,
  fixMergedWords,
  fixBrokenLines,
  joinSplitOrdinalDates,
  normalizeSpacing
} = require("../lib/generatorIntelligence/textNormalization");
const {
  assessExtractionConfidence,
  garbageRatio,
  ADVISORY_STATUS,
  EXTRACTION_CODES
} = require("../lib/recruitment/preparationPipeline/extractionQualityGate");
const { looseKey } = require("../lib/recruitment/documentIntelligence/unicodeText");
const { isBrowserChromeLine } = require("../lib/recruitment/documentIntelligence/documentClassifier");

const pdfParse = require("pdf-parse");

/** pdfjs-dist 4.x ships ESM builds only — load once per extraction path. */
async function loadPdfJsModule() {
  const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
  pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(
    require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs")
  ).href;
  return pdfjsLib;
}

/** pdfjs-dist rejects Node Buffer even though Buffer extends Uint8Array. */
function toStandaloneUint8Array(buffer) {
  if (buffer instanceof Uint8Array && !Buffer.isBuffer(buffer)) {
    return buffer;
  }
  return Uint8Array.from(buffer);
}

/** Legacy whole-document OCR trigger (kept for shouldRunOcr callers). */
const OCR_TRIGGER_BELOW_CHARS = 200;

/** Minimum acceptable final text length */
const MIN_FINAL_TEXT = 50;

/** OCR: at most N pages per document */
const MAX_OCR_PAGES = 25;

/** Max longest side for OCR rasterization (px) */
const OCR_MAX_SIDE_PX = 2000;

/** Below this tesseract mean confidence (0–100) an OCR page is low confidence. */
const OCR_MIN_CONFIDENCE = 75;

/** tesseract.js never settles createWorker when language data cannot be loaded. */
const OCR_WORKER_START_TIMEOUT_MS = 60000;

/** Smallest plausible .traineddata file (bytes). */
const OCR_MIN_LANG_FILE_BYTES = 100000;

/** A page with fewer meaningful characters than this needs OCR. */
const PAGE_MIN_CHARS = 40;

/** A page with fewer meaningful characters than this is treated as image-only. */
const PAGE_EMPTY_CHARS = 10;

/** Top / bottom fraction of the page treated as header / footer band. */
const EDGE_BAND = 0.1;

const ERR_READ_FAIL = "PDF ka text properly read nahi ho paya";

const HTTP_URL_RE = /^https?:\/\/[^\s<>"']+$/i;
const TEXT_URL_RE = /\bhttps?:\/\/[^\s<>"'()\[\]{}|\u2018\u2019\u201C\u201D]+|\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>"'()\[\]{}|\u2018\u2019\u201C\u201D]*)?/gi;

function lineKey(line) {
  return String(line || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/** Header/footer-like lines that are safe to globally unique (legacy helper). */
function looksLikeRepeatingBoilerplate(line) {
  const t = String(line || "").trim();
  if (t.length < 12 || t.length > 90) return false;
  if (/\d/.test(t)) return false;
  if (/https?:\/\//i.test(t)) return false;
  if (t.includes("|")) return false;
  if (/^##\s/.test(t)) return false;
  return true;
}

/**
 * Legacy text-only dedup (kept for callers working on flat text). The page-aware
 * pipeline does not use it: repeated rows on a page are legitimate data.
 */
function dedupeContentLines(text) {
  const lines = String(text || "").split("\n");
  const counts = new Map();
  for (const raw of lines) {
    const k = lineKey(raw);
    if (!k) continue;
    counts.set(k, (counts.get(k) || 0) + 1);
  }

  const seenBoilerplate = new Set();
  const out = [];
  let prevKey = null;

  for (const raw of lines) {
    const t = raw.trim();
    if (!t) {
      out.push("");
      prevKey = "";
      continue;
    }
    const k = lineKey(t);
    const isDataLine = /\d/.test(t) || t.includes("|") || HTTP_URL_RE.test(t);

    if (k === prevKey && !isDataLine) continue;
    prevKey = k;

    if (looksLikeRepeatingBoilerplate(t) && (counts.get(k) || 0) >= 3) {
      if (seenBoilerplate.has(k)) continue;
      seenBoilerplate.add(k);
    }

    out.push(t);
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "")
    .trim();
}

/**
 * Per-page text cleanup. Preserves Hindi, ₹, dates, numbers, punctuation and
 * every repeated row (no global dedup, no lone-number stripping).
 */
function cleanPageText(text) {
  let t = unicodeNormalize(String(text || ""));
  t = fixBrokenLines(t);
  t = joinSplitOrdinalDates(t);
  t = t
    .split("\n")
    .map((line) => fixMergedWords(fixSpacedWordsLine(line)))
    .join("\n");
  t = normalizeSpacing(t);
  return t;
}

/** Heuristic: many single-letter Latin tokens spaced apart (broken glyph extraction). */
function hasPoorLetterSpacing(text) {
  if (!text || text.length < 80) return false;
  const sample = text.slice(0, 4500);
  if (/(?:[A-Za-z]\s){12,}[A-Za-z]/.test(sample)) return true;
  const lines = sample.split("\n").slice(0, 45);
  let bad = 0;
  for (const line of lines) {
    const p = line.trim().split(/\s+/);
    if (p.length < 10) continue;
    const singles = p.filter((x) => x.length === 1 && /[A-Za-z]/.test(x)).length;
    if (singles / p.length > 0.42) bad++;
  }
  return bad >= 2;
}

function shouldRunOcr(layerText) {
  const len = (layerText && layerText.length) || 0;
  if (len < OCR_TRIGGER_BELOW_CHARS) return true;
  return hasPoorLetterSpacing(layerText);
}

/**
 * Legacy (non-Unicode) Hindi fonts — Kruti Dev / DevLys / Chanakya — extract as
 * Latin gibberish ("vkSj", "gS", "dk", "esa"). Detect by token profile.
 */
const LEGACY_HINDI_TOKENS = new Set([
  "gS", "ds", "dk", "dh", "esa", "ls", "fd", "vkSj", "rFkk", "fy,", ";g", "gSa", "Hkh", "vU;", "fd;k",
  "tk", "gksxk", "djsa", "izkIr", "foKkiu", "Hkjrh", "vkosnu", "ijh{kk", "frfFk", "inksa"
]);
const LEGACY_FONT_NAME_RE = /kruti|devlys|chanakya|walkman|shusha|aps-?dv|akruti|agra|shivaji/i;

function detectLegacyHindiFont(text, fontNames = []) {
  if ((fontNames || []).some((f) => LEGACY_FONT_NAME_RE.test(String(f || "")))) return true;
  const tokens = String(text || "").split(/\s+/).filter(Boolean);
  if (tokens.length < 15) return false;
  let hits = 0;
  for (const tok of tokens) {
    if (LEGACY_HINDI_TOKENS.has(tok.replace(/[.,:;!?)]+$/, ""))) hits += 1;
  }
  return hits / tokens.length >= 0.06 && hits >= 4;
}

function meaningfulChars(text) {
  const m = String(text || "").match(/[\p{L}\p{N}]/gu);
  return m ? m.length : 0;
}

const BARE_URL_LINE_RE = /^\s*(?:https?:\/\/|www\.)\S+\s*$/i;

/** Meaningful characters excluding browser print chrome and bare URL lines (not document content). */
function contentChars(text) {
  let n = 0;
  for (const line of String(text || "").split("\n")) {
    if (!line.trim() || isBrowserChromeLine(line) || BARE_URL_LINE_RE.test(line)) continue;
    n += meaningfulChars(line);
  }
  return n;
}

/** hi | en | mixed | unknown by Devanagari vs Latin letter share. */
function detectPageLanguage(text) {
  const s = String(text || "");
  const deva = (s.match(/[\u0900-\u097F]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  const total = deva + latin;
  if (total < 20) return "unknown";
  const share = deva / total;
  if (share >= 0.8) return "hi";
  if (share <= 0.1) return "en";
  return "mixed";
}

function compactKey(text) {
  return looseKey(text).replace(/\s+/g, "");
}

/**
 * Re-join dates that a text layer split into spaced glyphs ("0 1 . 1 2 .202 5" → "01.12.2025").
 * Only rewrites spans that become a valid day/month/year date.
 */
const SPACED_DATE_RE = /(?<![\d.])(\d)(\s?)(\d)\s*([./-])\s*(\d)\s?(\d)\s*\4\s*((?:1\s?9|2\s?0)\s?\d\s?\d)(?![\d])/g;

function repairSpacedDates(line) {
  return String(line || "").replace(SPACED_DATE_RE, (whole, d1, dayGap, d2, sep, m1, m2, year) => {
    const spaces = (whole.match(/\s/g) || []).length;
    if (spaces < 2 || spaces - dayGap.length < 1) return whole;
    const day = Number(`${d1}${d2}`);
    const month = Number(`${m1}${m2}`);
    if (day < 1 || day > 31 || month < 1 || month > 12) return whole;
    return `${d1}${d2}${sep}${m1}${m2}${sep}${year.replace(/\s/g, "")}`;
  });
}

function splitTokenCount(line) {
  return String(line || "").trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Replace primary-layer lines with the identical (spacing-insensitive) secondary-layer
 * line when the secondary line has fewer broken tokens — repairs "O nline A pplication".
 */
function repairLinesFromSecondary(primaryText, secondaryText) {
  const byCompact = new Map();
  for (const raw of String(secondaryText || "").split("\n")) {
    const t = raw.trim();
    const k = compactKey(t);
    if (k.length < 8) continue;
    const prev = byCompact.get(k);
    if (!prev || splitTokenCount(t) < splitTokenCount(prev)) byCompact.set(k, t);
  }
  let repaired = 0;
  const lines = String(primaryText || "")
    .split("\n")
    .map((raw) => {
      const t = raw.trim();
      const k = compactKey(t);
      const alt = k.length >= 8 ? byCompact.get(k) : null;
      if (alt && splitTokenCount(alt) < splitTokenCount(t)) {
        repaired += 1;
        return alt;
      }
      return raw;
    });
  return { text: lines.join("\n"), repaired };
}

function assessPageQuality(text, info = {}) {
  const chars = contentChars(text);
  const garbage = text ? garbageRatio(text) : 1;
  const poorSpacing = hasPoorLetterSpacing(text);
  const legacyHindiFont = Boolean(info.legacyHindiFont);
  let status = "good";
  if (chars < PAGE_EMPTY_CHARS) status = "empty";
  else if (chars < PAGE_MIN_CHARS || garbage > 0.12 || poorSpacing || legacyHindiFont) status = "low";
  return {
    chars,
    garbageRatio: Number(garbage.toFixed(4)),
    poorSpacing,
    legacyHindiFont,
    language: detectPageLanguage(text),
    status,
    needsOcr: chars < PAGE_MIN_CHARS || poorSpacing || legacyHindiFont,
    source: info.source || null,
    ocrUsed: Boolean(info.ocrUsed)
  };
}

function isUsableHttpUrl(value) {
  if (!value || typeof value !== "string") return false;
  const u = value.trim();
  if (!HTTP_URL_RE.test(u)) return false;
  if (u.length > 500) return false;
  return true;
}

function annotationUri(annot) {
  if (!annot || typeof annot !== "object") return "";
  const raw =
    annot.url ||
    annot.unsafeUrl ||
    (annot.action && (annot.action.url || annot.action.uri)) ||
    "";
  return typeof raw === "string" ? raw.trim() : "";
}

const SKIP_ANNOT_SUBTYPES = new Set([
  "widget",
  "fileattachment",
  "popup",
  "highlight",
  "freetext",
  "stamp",
  "ink",
  "square",
  "circle",
  "line"
]);

function harvestLinkUrisFromAnnotations(annotations) {
  const out = [];
  const seen = new Set();
  const list = Array.isArray(annotations) ? annotations : [];
  for (const annot of list) {
    const subtype = String((annot && (annot.subtype || annot.annotationType)) || "").toLowerCase();
    const uri = annotationUri(annot);
    if (!isUsableHttpUrl(uri)) continue;
    if (SKIP_ANNOT_SUBTYPES.has(subtype)) continue;
    const key = uri.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const label = String(annot.contents || annot.title || annot.alt || "")
      .trim()
      .replace(/\s+/g, " ");
    out.push({
      uri,
      label: label && label.length <= 48 && !/^https?:\/\//i.test(label) ? label : "",
      rect: Array.isArray(annot.rect) ? annot.rect : null
    });
  }
  return out;
}

function formatHarvestedLinkLines(links) {
  const lines = [];
  const seen = new Set();
  for (const link of links || []) {
    const uri = link && link.uri ? String(link.uri).trim() : "";
    if (!isUsableHttpUrl(uri)) continue;
    const key = uri.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (link.label) lines.push(`${link.label}=${uri}`);
    else lines.push(uri);
  }
  return lines;
}

function appendHarvestedLinks(text, links) {
  const extra = formatHarvestedLinkLines(links).filter((line) => {
    const uri = line.includes("=") ? line.slice(line.indexOf("=") + 1) : line;
    return !String(text || "").toLowerCase().includes(uri.toLowerCase());
  });
  if (!extra.length) return String(text || "");
  return (text ? String(text).trim() + "\n\n" : "") + extra.join("\n");
}

function cleanTextUrl(raw) {
  let u = String(raw || "").replace(/[.,;:!?'"\u2018\u2019\u201C\u201D\u00BB\u2026)\]}]+$/u, "");
  if (/^www\./i.test(u)) u = `https://${u}`;
  return isUsableHttpUrl(u) ? u : null;
}

/** URLs written in the page text (with the line they appear on as anchor). */
function textLinksFromPage(pageNumber, text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    const matches = line.match(TEXT_URL_RE) || [];
    for (const raw of matches) {
      const url = cleanTextUrl(raw);
      if (!url) continue;
      const anchor = line.replace(raw, " ").replace(/[=:|\-–]+\s*$/, "").replace(/\s+/g, " ").trim().slice(0, 120);
      out.push({ page_number: pageNumber, url, anchor: anchor || null, source_type: "text" });
    }
  }
  return out;
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function enrichPdfJsItems(items) {
  return (items || [])
    .filter((item) => item && typeof item.str === "string" && item.str.length)
    .map((item) => {
      const tr = item.transform || [12, 0, 0, 12, 0, 0];
      const height = Math.abs(Number(item.height) || Number(tr[0]) || 12) || 12;
      return {
        str: item.str,
        x: Number(tr[4]) || 0,
        y: Number(tr[5]) || 0,
        height,
        width: Number(item.width) || Math.max(height, item.str.length * height * 0.45),
        fontName: String(item.fontName || "")
      };
    });
}

/**
 * Cluster X positions into reading columns (multi-column government PDFs).
 * Returns a single column when the split looks like a table (cells on the same rows).
 */
function detectColumnCenters(items) {
  if (!items.length) return [0];
  const xs = items.map((i) => i.x).sort((a, b) => a - b);
  const min = xs[0];
  const max = xs[xs.length - 1];
  const span = max - min;
  if (span < 180) return [min];

  const gaps = [];
  for (let i = 1; i < xs.length; i++) {
    const g = xs[i] - xs[i - 1];
    if (g > Math.max(40, span * 0.12)) gaps.push({ idx: i, gap: g, x: (xs[i] + xs[i - 1]) / 2 });
  }
  if (!gaps.length) return [min];

  gaps.sort((a, b) => b.gap - a.gap);
  const splitX = gaps[0].x;
  const left = items.filter((i) => i.x < splitX);
  const right = items.filter((i) => i.x >= splitX);
  if (left.length < 8 || right.length < 8) return [min];

  const leftCenter = left.reduce((s, i) => s + i.x, 0) / left.length;
  const rightCenter = right.reduce((s, i) => s + i.x, 0) / right.length;
  if (rightCenter - leftCenter < 100) return [min];

  const yTol = Math.max(4, median(items.map((i) => i.height).filter(Boolean)) * 0.4 || 5);
  const rows = groupItemsIntoRows(items, yTol);
  let mixed = 0;
  for (const row of rows) {
    const hasL = row.some((i) => i.x < splitX);
    const hasR = row.some((i) => i.x >= splitX);
    if (hasL && hasR) mixed++;
  }
  if (rows.length && mixed / rows.length > 0.32) return [min];

  return [leftCenter, rightCenter].sort((a, b) => a - b);
}

function assignColumn(item, centers) {
  if (centers.length <= 1) return 0;
  let best = 0;
  let bestDist = Math.abs(item.x - centers[0]);
  for (let i = 1; i < centers.length; i++) {
    const d = Math.abs(item.x - centers[i]);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function groupItemsIntoRows(items, yTol) {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  for (const it of sorted) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last[0].y - it.y) <= yTol) last.push(it);
    else rows.push([it]);
  }
  for (const row of rows) row.sort((a, b) => a.x - b.x);
  return rows;
}

function isHeadingLikeLine(row, medianH) {
  if (!row.length || !medianH) return false;
  const text = row
    .map((i) => i.str)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length < 3 || text.length > 80) return false;
  if (text.includes("|") || /https?:\/\//i.test(text)) return false;
  if (/^\d+([.)]\s*)?$/.test(text)) return false;
  const words = text.split(/\s+/);
  if (words.length > 12) return false;
  const maxH = Math.max(...row.map((i) => i.height || 0));
  const bold = row.some((i) => /bold|black|heavy/i.test(i.fontName || ""));
  const tall = maxH >= medianH * 1.45;
  const boldShort = bold && words.length <= 10;
  if (!tall && !boldShort) return false;
  if (/[.?!]$/.test(text) && words.length > 6) return false;
  return true;
}

function joinRowAsLine(row, medianH) {
  if (!row.length) return "";
  const gapThreshold = Math.max(16, (medianH || 12) * 1.65);
  let line = row[0].str;
  for (let i = 1; i < row.length; i++) {
    const prev = row[i - 1];
    const cur = row[i];
    const prevEnd = prev.x + (prev.width || 0);
    const gap = cur.x - prevEnd;
    const prevEndsSpace = /[\s-]$/.test(line);
    const curStartsSpace = /^\s/.test(cur.str);
    if (gap > gapThreshold) line += " | " + cur.str.replace(/^\s+/, "");
    else if (prevEndsSpace || curStartsSpace) line += cur.str;
    else line += " " + cur.str;
  }
  return line.replace(/\s+/g, " ").replace(/\s*\|\s*/g, " | ").trim();
}

/**
 * Cell boxes of one row, split by the same gap rule as joinRowAsLine:
 * `{ text, x0, x1 }` in page units (x0 = left edge of the first item, x1 = right edge of the last).
 */
function rowCellBoxes(row, medianH) {
  if (!row.length) return [];
  const gapThreshold = Math.max(16, (medianH || 12) * 1.65);
  const boxes = [];
  let cur = { items: [row[0]] };
  for (let i = 1; i < row.length; i++) {
    const prev = row[i - 1];
    const it = row[i];
    if (it.x - (prev.x + (prev.width || 0)) > gapThreshold) {
      boxes.push(cur);
      cur = { items: [it] };
    } else {
      cur.items.push(it);
    }
  }
  boxes.push(cur);
  return boxes.map((b) => {
    const first = b.items[0];
    const last = b.items[b.items.length - 1];
    return {
      text: joinRowAsLine(b.items, medianH),
      x0: Math.round(first.x * 10) / 10,
      x1: Math.round((last.x + (last.width || 0)) * 10) / 10
    };
  });
}

/**
 * Rows → line records `{ text, y, heading, cells, cellX }` in reading order.
 * `cellX[i]` / `cellX1[i]` are the left / right page x of `cells[i]`; they are set only when the
 * geometric split matches the text split one-to-one, otherwise null (positions unknown).
 */
function recordsFromColumnItems(colItems, yTol, medianH) {
  colItems.sort((a, b) => {
    if (Math.abs(a.y - b.y) > yTol) return b.y - a.y;
    return a.x - b.x;
  });
  const rows = groupItemsIntoRows(colItems, yTol);
  const records = [];
  for (const row of rows) {
    const text = joinRowAsLine(row, medianH);
    if (!text) continue;
    const cells = text.includes(" | ") ? text.split(" | ").map((c) => c.trim()) : null;
    let cellX = null;
    let cellX1 = null;
    if (cells) {
      const boxes = rowCellBoxes(row, medianH);
      if (boxes.length === cells.length && boxes.every((b, i) => b.text === cells[i])) {
        cellX = boxes.map((b) => b.x0);
        cellX1 = boxes.map((b) => b.x1);
      }
    }
    records.push({ text, y: row[0].y, heading: isHeadingLikeLine(row, medianH), cells, cellX, cellX1 });
  }
  return records;
}

/**
 * Column anchors of a table from per-row cell x positions: left edges clustered within `tol`
 * page units. Returns null when no row carries positions.
 */
function tableColumnPositions(rowCellX, tol = 12) {
  const xs = rowCellX.filter(Array.isArray).flat().filter(Number.isFinite).sort((a, b) => a - b);
  if (!xs.length) return null;
  const clusters = [];
  for (const x of xs) {
    const last = clusters[clusters.length - 1];
    if (last && x - last.max <= tol) {
      last.max = x;
      last.sum += x;
      last.n += 1;
    } else {
      clusters.push({ min: x, max: x, sum: x, n: 1 });
    }
  }
  return clusters.map((c) => Math.round((c.sum / c.n) * 10) / 10);
}

function recordsToText(records) {
  const lines = [];
  for (const rec of records) {
    if (rec.heading) {
      if (lines.length && lines[lines.length - 1] !== "") lines.push("");
      lines.push(rec.text);
      lines.push("");
    } else {
      lines.push(rec.text);
    }
  }
  return lines.join("\n");
}

/**
 * Layout analysis of one pdfjs page:
 * - table-like pages: top→bottom rows, cells joined with " | "
 * - true two-column pages: top→bottom within each column, left→right across columns
 * Heading-like (larger/bold) lines are flagged.
 */
function layoutFromPdfJsContent(textContent) {
  const enriched = enrichPdfJsItems((textContent && textContent.items) || []);
  if (!enriched.length) return { columns: [], records: [], items: [], text: "" };

  const heights = enriched.map((i) => i.height).filter((h) => h > 0);
  const medianH = median(heights) || 12;
  const yTol = Math.max(3.5, medianH * 0.38);

  const ys = enriched.map((i) => i.y);
  const yMin = Math.min(...ys);
  const yMax = Math.max(...ys);
  const ySpan = Math.max(1, yMax - yMin);

  const body = [];
  for (const it of enriched) {
    const nearEdge = (it.y - yMin) / ySpan < 0.03 || (yMax - it.y) / ySpan < 0.03;
    const t = it.str.trim();
    if (ySpan > 220 && nearEdge && /^(\d{1,3}|page\s*\d+)$/i.test(t)) continue;
    body.push(it);
  }
  if (!body.length) return { columns: [], records: [], items: enriched, text: "" };

  const centers = detectColumnCenters(body);
  let columns;
  if (centers.length > 1) {
    const byCol = centers.map(() => []);
    for (const it of body) byCol[assignColumn(it, centers)].push(it);
    columns = byCol.map((colItems) => recordsFromColumnItems(colItems, yTol, medianH));
  } else {
    columns = [recordsFromColumnItems(body, yTol, medianH)];
  }
  const text = columns
    .map(recordsToText)
    .filter(Boolean)
    .join("\n\n");
  return { columns, records: columns.flat(), items: enriched, text };
}

function textFromPdfJsContent(textContent) {
  return layoutFromPdfJsContent(textContent).text;
}

/** Text of the items that fall inside an annotation rectangle (link anchor). */
function anchorForRect(items, rect) {
  if (!Array.isArray(rect) || rect.length < 4) return null;
  const [x1, y1, x2, y2] = rect.map(Number);
  const pad = 2;
  const inside = items.filter(
    (it) =>
      it.y >= Math.min(y1, y2) - pad &&
      it.y <= Math.max(y1, y2) + pad &&
      it.x + (it.width || 0) >= Math.min(x1, x2) - pad &&
      it.x <= Math.max(x1, x2) + pad
  );
  const text = inside
    .sort((a, b) => b.y - a.y || a.x - b.x)
    .map((it) => it.str)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.slice(0, 160) : null;
}

function bandForY(y, height) {
  return y >= height * (1 - EDGE_BAND) ? "top" : y <= height * EDGE_BAND ? "bottom" : "body";
}

/**
 * pdf-parse with a per-page collector (pdf-parse renders pages sequentially).
 * Each page keeps the legacy raw text plus layout metadata (line positions,
 * headings, table rows) and link annotations from pdf-parse's bundled pdf.js,
 * so page structure survives even when pdfjs-dist cannot be loaded.
 */
async function extractWithPdfParse(buffer) {
  const pages = [];
  let counter = 0;
  const data = await pdfParse(buffer, {
    pagerender(pageData) {
      const index = Number.isInteger(pageData.pageIndex) ? pageData.pageIndex : counter;
      counter += 1;
      const view = Array.isArray(pageData.view) ? pageData.view : [0, 0, 612, 792];
      const height = Math.abs(Number(view[3]) - Number(view[1])) || 792;
      const annotationsPromise =
        typeof pageData.getAnnotations === "function"
          ? Promise.resolve(pageData.getAnnotations()).catch(() => [])
          : Promise.resolve([]);
      return pageData
        .getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false })
        .then(async (textContent) => {
          let lastY;
          let text = "";
          for (const item of textContent.items) {
            if (lastY === item.transform[5] || lastY === undefined) text += item.str;
            else text += "\n" + item.str;
            lastY = item.transform[5];
          }
          const layout = layoutFromPdfJsContent(textContent);
          const annots = await annotationsPromise;
          const links = harvestLinkUrisFromAnnotations(annots).map((link) => ({
            page_number: index + 1,
            url: link.uri,
            anchor: link.label || anchorForRect(layout.items, link.rect) || null,
            source_type: "annotation"
          }));
          pages[index] = {
            text,
            records: layout.records.map((rec) => ({ ...rec, band: bandForY(rec.y, height) })),
            links,
            height
          };
          return text;
        });
    }
  });
  const text = typeof data.text === "string" ? data.text : "";
  const numpages = typeof data.numpages === "number" && data.numpages > 0 ? data.numpages : pages.length || 1;
  const filled = [];
  for (let i = 0; i < Math.max(numpages, pages.length); i++) {
    filled.push(pages[i] || { text: "", records: [], links: [], height: 792 });
  }
  return { text, numpages, pages: filled };
}

async function extractWithPdfJs(buffer) {
  let pdfjsLib;
  try {
    pdfjsLib = await loadPdfJsModule();
  } catch {
    return { pages: [], itemCount: 0, numPages: 0 };
  }

  const uint8 = toStandaloneUint8Array(buffer);
  let pdf;
  let itemCount = 0;
  const pages = [];

  try {
    const loadingTask = pdfjsLib.getDocument({ data: uint8, verbosity: 0, useSystemFonts: true });
    try {
      pdf = await loadingTask.promise;
    } catch (e) {
      logger.warn("pdfGeneratorExtract: pdfjs document load failed", { message: e.message });
      return { pages: [], itemCount: 0, numPages: 0 };
    }

    for (let i = 1; i <= pdf.numPages; i++) {
      const entry = { page_number: i, text: "", records: [], links: [], fontNames: [], height: 792 };
      try {
        const page = await pdf.getPage(i);
        const view = Array.isArray(page.view) ? page.view : [0, 0, 612, 792];
        entry.height = Math.abs(Number(view[3]) - Number(view[1])) || 792;
        const textContent = await page.getTextContent();
        const items = (textContent && textContent.items) || [];
        for (const it of items) {
          if (it && typeof it.str === "string") itemCount += it.str.length;
        }
        const styles = (textContent && textContent.styles) || {};
        entry.fontNames = [...new Set(Object.values(styles).map((s) => s && s.fontFamily).filter(Boolean))];
        const layout = layoutFromPdfJsContent(textContent);
        entry.text = layout.text;
        entry.records = layout.records.map((rec) => ({ ...rec, band: bandForY(rec.y, entry.height) }));
        try {
          const annots = await page.getAnnotations({ intent: "display" });
          for (const link of harvestLinkUrisFromAnnotations(annots)) {
            const anchor = link.label || anchorForRect(layout.items, link.rect);
            entry.links.push({ page_number: i, url: link.uri, anchor: anchor || null, source_type: "annotation" });
          }
        } catch (e) {
          logger.warn("pdfGeneratorExtract: pdfjs annotations failed", { page: i, message: e.message });
        }
      } catch (e) {
        logger.warn("pdfGeneratorExtract: pdfjs page failed", { page: i, message: e.message });
      }
      pages.push(entry);
    }
    return { pages, itemCount, numPages: pdf.numPages };
  } finally {
    if (pdf) await pdf.destroy().catch(() => {});
  }
}

function ocrDepsAvailable() {
  try {
    require.resolve("canvas");
    require.resolve("tesseract.js");
    require.resolve("pdfjs-dist/legacy/build/pdf.mjs");
    return true;
  } catch {
    return false;
  }
}

/**
 * pdfjs NodeCanvasFactory uses @napi-rs/canvas. Mixing that with node-canvas
 * contexts makes drawImage throw "Image or Canvas expected".
 * Keep OCR on the already-installed `canvas` package.
 */
function createNodeCanvasFactory(createCanvas) {
  return class ProjectNodeCanvasFactory {
    create(width, height) {
      if (width <= 0 || height <= 0) {
        throw new Error("Invalid canvas size");
      }
      const canvas = createCanvas(width, height);
      return {
        canvas,
        context: canvas.getContext("2d")
      };
    }
    reset(canvasAndContext, width, height) {
      if (!canvasAndContext.canvas) {
        throw new Error("Canvas is not specified");
      }
      canvasAndContext.canvas.width = width;
      canvasAndContext.canvas.height = height;
    }
    destroy(canvasAndContext) {
      if (!canvasAndContext.canvas) {
        throw new Error("Canvas is not specified");
      }
      canvasAndContext.canvas.width = 0;
      canvasAndContext.canvas.height = 0;
      canvasAndContext.canvas = null;
      canvasAndContext.context = null;
    }
  };
}

/**
 * Local OCR language data (`OCR_LANG_PATH`, default: repository root). tesseract.js
 * downloads from a CDN and deletes / rewrites `<cachePath>/*.traineddata` unless the data
 * is read from a local directory with caching off, so OCR runs only on files already present.
 * @returns {{ ok: true, langPath: string, langs: string } | { ok: false, reason: string }}
 */
function resolveOcrLanguageData(env = process.env) {
  const configured = String(env.OCR_LANG_PATH || "").trim();
  const langPath = configured || path.resolve(__dirname, "..", "..");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(langPath) || /^[\\/]{2}/.test(langPath) || !path.isAbsolute(langPath)) {
    return { ok: false, reason: "ocr_lang_path_not_local" };
  }
  const present = (lang) => {
    try {
      const st = fs.statSync(path.join(langPath, `${lang}.traineddata`));
      return st.isFile() && st.size >= OCR_MIN_LANG_FILE_BYTES;
    } catch {
      return false;
    }
  };
  if (!present("eng")) return { ok: false, reason: "ocr_language_data_missing:eng" };
  return { ok: true, langPath: path.resolve(langPath), langs: present("hin") ? "eng+hin" : "eng" };
}

/**
 * Worker that reads language data from `langData.langPath` only: no CDN fallback, no cache
 * read / write / delete. Rejects instead of hanging when the data cannot be loaded.
 */
async function createOfflineOcrWorker(tesseract, langData, timeoutMs = OCR_WORKER_START_TIMEOUT_MS) {
  const workerErrors = [];
  const pending = tesseract.createWorker(langData.langs, tesseract.OEM ? tesseract.OEM.LSTM_ONLY : 1, {
    langPath: langData.langPath,
    cachePath: langData.langPath,
    cacheMethod: "none",
    gzip: false,
    // Without a handler tesseract.js rethrows worker errors inside a message listener (uncaught).
    errorHandler: (e) => workerErrors.push(String(e))
  });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      pending.then((w) => w.terminate()).catch(() => {});
      reject(new Error(`ocr_worker_start_failed${workerErrors.length ? `: ${workerErrors[0]}` : ""}`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * OCR (eng+hin) of selected pages only.
 * @param {Buffer} buffer
 * @param {number[]} pageNumbers 1-based
 * @returns {Promise<Array<{ page_number: number, text: string, confidence?: number, error?: string }>>}
 */
async function ocrPdfPages(buffer, pageNumbers) {
  const langData = resolveOcrLanguageData();
  if (!langData.ok) {
    logger.warn("pdfGeneratorExtract: OCR skipped", { reason: langData.reason });
    return [];
  }
  let createCanvas;
  let tesseract;
  let pdfjsLib;
  try {
    ({ createCanvas } = require("canvas"));
    tesseract = require("tesseract.js");
    pdfjsLib = await loadPdfJsModule();
  } catch (e) {
    logger.warn("pdfGeneratorExtract: OCR deps missing", { message: e.message });
    return [];
  }

  const uint8 = toStandaloneUint8Array(buffer);
  const loadingTask = pdfjsLib.getDocument({
    data: uint8,
    verbosity: 0,
    useSystemFonts: true,
    isOffscreenCanvasSupported: false,
    CanvasFactory: createNodeCanvasFactory(createCanvas)
  });

  let worker;
  let pdf;
  const results = [];

  try {
    try {
      worker = await createOfflineOcrWorker(tesseract, langData);
    } catch (e) {
      logger.warn("pdfGeneratorExtract: createWorker failed", { message: e.message, langs: langData.langs });
      return [];
    }
    try {
      pdf = await loadingTask.promise;
    } catch (e) {
      logger.warn("pdfGeneratorExtract: OCR pdf load failed", { message: e.message });
      return [];
    }

    for (const i of pageNumbers) {
      if (i < 1 || i > pdf.numPages) continue;
      try {
        const page = await pdf.getPage(i);
        const base = page.getViewport({ scale: 1 });
        const maxDim = Math.max(base.width, base.height, 1);
        const fit = Math.min(2.25, OCR_MAX_SIDE_PX / maxDim);
        const viewport = page.getViewport({ scale: fit });
        const w = Math.max(1, Math.ceil(viewport.width));
        const h = Math.max(1, Math.ceil(viewport.height));
        const canvas = createCanvas(w, h);
        const ctx = canvas.getContext("2d");
        await page.render({ canvasContext: ctx, viewport }).promise;
        const png = canvas.toBuffer("image/png");
        const {
          data: { text, confidence }
        } = await worker.recognize(png);
        results.push({ page_number: i, text: text || "", confidence: Number.isFinite(confidence) ? confidence : null });
      } catch (e) {
        logger.warn("pdfGeneratorExtract: OCR page failed", { page: i, message: e.message });
        results.push({ page_number: i, text: "", error: e.message });
      }
    }
  } finally {
    if (worker) await worker.terminate().catch(() => {});
    if (pdf) await pdf.destroy().catch(() => {});
  }

  return results;
}

/**
 * Lines of `secondary` that are not already present in `primary` (same page only).
 */
function missingLines(primary, secondary) {
  const haystack = looseKey(primary);
  const compactHaystack = haystack.replace(/\s+/g, "");
  const out = [];
  const seen = new Set();
  for (const raw of String(secondary || "").split("\n")) {
    const t = raw.trim();
    if (meaningfulChars(t) < 3) continue;
    if (isBrowserChromeLine(t)) continue;
    const k = looseKey(t);
    if (!k || haystack.includes(k) || seen.has(k)) continue;
    // Same row with the cell spacing lost ("Level-71100020000YES") is not new content.
    const ck = k.replace(/\s+/g, "");
    if (ck && compactHaystack.includes(ck)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

/**
 * Merge the pdfjs and pdf-parse layers of ONE page.
 * Returns line records with header/footer band info.
 */
function assemblePageLayers(pageNumber, jsPage, parsePage) {
  const parse = parsePage || { text: "", records: [], links: [] };
  const jsClean = cleanPageText(jsPage ? jsPage.text : "");
  const parseClean = cleanPageText(parse.text || "");
  const jsChars = meaningfulChars(jsClean);
  const parseChars = meaningfulChars(parseClean);
  const usePdfJs = jsChars > 0 && jsChars >= parseChars * 0.6;
  const secondary = usePdfJs ? parseClean : jsClean;
  const repaired = repairLinesFromSecondary(usePdfJs ? jsClean : parseClean, secondary);
  const primary = repaired.text
    .split("\n")
    .filter((l) => !isBrowserChromeLine(l))
    .map(repairSpacedDates)
    .join("\n");
  const extra = missingLines(primary, secondary).map(repairSpacedDates);

  const metaRecords = jsPage && jsPage.records && jsPage.records.length ? jsPage.records : parse.records || [];
  const bandByKey = new Map();
  const headingKeys = new Set();
  for (const rec of metaRecords) {
    const k = lineKey(cleanPageText(rec.text));
    if (!bandByKey.has(k)) bandByKey.set(k, rec.band);
    if (rec.heading) headingKeys.add(k);
  }
  const hasGeometry = metaRecords.length > 0;

  const primaryLines = primary.split("\n");
  const nonEmpty = primaryLines.map((l, idx) => (l.trim() ? idx : -1)).filter((idx) => idx >= 0);
  const firstTwo = new Set(nonEmpty.slice(0, 2));
  const lastTwo = new Set(nonEmpty.slice(-2));
  const lines = primaryLines.map((text, idx) => {
    const k = lineKey(text);
    let band = bandByKey.get(k);
    if (!band) band = hasGeometry ? "body" : firstTwo.has(idx) ? "top" : lastTwo.has(idx) ? "bottom" : "body";
    return { text, band, heading: headingKeys.has(k) };
  });
  if (extra.length) {
    lines.push({ text: "", band: "body", heading: false });
    for (const text of extra) lines.push({ text, band: "body", heading: false, crossLayer: true });
  }

  const source = jsChars === 0 && parseChars === 0 ? null : usePdfJs ? (extra.length ? "pdfjs+pdf-parse" : "pdfjs") : "pdf-parse";
  const tables = [];
  let current = null;
  for (const rec of metaRecords) {
    if (rec.cells && rec.cells.length >= 2) {
      if (!current) {
        current = { page_number: pageNumber, rows: [], rowCellX: [] };
        tables.push(current);
      }
      current.rows.push(rec.cells);
      current.rowCellX.push(Array.isArray(rec.cellX) ? rec.cellX : null);
    } else {
      current = null;
    }
  }
  for (const t of tables) t.columnPositions = tableColumnPositions(t.rowCellX);
  const links = jsPage && jsPage.links && jsPage.links.length ? jsPage.links : parse.links || [];
  return {
    lines,
    source,
    tables: tables.filter((t) => t.rows.length >= 2),
    links,
    layerChars: Math.max(jsChars, parseChars)
  };
}

const PAGE_NUMBER_KEY_RE = /^(?:page|pg|पृष्ठ)?\s*#+(?:\s*(?:of|\/|से)\s*#+)?$|^-\s*#+\s*-$|^\(\s*#+\s*\)$/i;

function headerFooterKey(text) {
  return lineKey(text).replace(/\d+/g, "#");
}

/**
 * Remove running headers / footers detected by repetition across pages within the
 * top / bottom band, and lone page numbers in the band. The first occurrence of a
 * repeated header (usually the letterhead on page 1) is kept.
 */
function removeHeadersFooters(pageLines) {
  const pageCount = pageLines.length;
  const pagesByKey = new Map();
  pageLines.forEach((lines, idx) => {
    const seen = new Set();
    for (const line of lines) {
      if (line.band === "body" || !line.text.trim()) continue;
      const k = headerFooterKey(line.text);
      if (k.length < 3 || seen.has(k)) continue;
      seen.add(k);
      if (!pagesByKey.has(k)) pagesByKey.set(k, []);
      pagesByKey.get(k).push(idx);
    }
  });
  const minPages = Math.max(2, Math.ceil(pageCount * 0.5));
  const repeated = new Map();
  for (const [k, idxs] of pagesByKey.entries()) {
    if (pageCount >= 2 && idxs.length >= minPages) repeated.set(k, idxs[0]);
  }
  const removed = [];
  const out = pageLines.map((lines, idx) =>
    lines.filter((line) => {
      if (line.band === "body" || !line.text.trim()) return true;
      const k = headerFooterKey(line.text);
      if (PAGE_NUMBER_KEY_RE.test(k)) {
        removed.push({ page_number: idx + 1, text: line.text.trim(), reason: "page_number" });
        return false;
      }
      if (repeated.has(k) && repeated.get(k) !== idx) {
        removed.push({ page_number: idx + 1, text: line.text.trim(), reason: "repeated_header_footer" });
        return false;
      }
      return true;
    })
  );
  return { pageLines: out, removed };
}

function linesToText(lines) {
  return normalizeSpacing(lines.map((l) => l.text).join("\n"));
}

function dedupeLinks(links) {
  const seen = new Set();
  const out = [];
  for (const link of links) {
    const key = `${link.page_number}|${String(link.url).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(link);
  }
  return out;
}

function documentKindFromPages(layerCharsByPage) {
  if (!layerCharsByPage.length) return "scanned";
  const textPages = layerCharsByPage.filter((c) => c >= PAGE_MIN_CHARS).length;
  if (textPages === layerCharsByPage.length) return "text";
  if (textPages === 0) return "scanned";
  return "mixed";
}

/**
 * Build the document-level quality: base gate on the combined text, plus
 * per-page reliability. Legacy Hindi fonts left unresolved or a majority of
 * unreliable pages force low confidence (→ Review Queue, never a confident decision).
 */
function buildDocumentQuality({ text, pages, numPages, ocrUsed, ocrNote, pdfParseLen, pdfJsLen, documentKind }) {
  const base = assessExtractionConfidence({
    text,
    pageCount: numPages,
    ocrUsed,
    extractionNote: ocrUsed ? ocrNote : null,
    pdfParseLen,
    pdfJsLen,
    headerFooterHandled: true
  });
  const perPage = pages.map((p) => ({ page_number: p.page_number, ...p.quality }));
  const legacyUnresolved = pages.filter((p) => p.quality.legacyHindiFont && !p.quality.ocrUsed).map((p) => p.page_number);
  const unreliablePages = pages.filter((p) => p.quality.status !== "good").map((p) => p.page_number);
  const contentPages = pages.filter((p) => p.quality.status !== "empty").length;
  const lowPages = pages.filter((p) => p.quality.status === "low").length;
  const majorityUnreliable = pages.length > 0 && (contentPages === 0 || lowPages / pages.length > 0.5);

  const codes = [...(base.codes || [])];
  const findings = [...(base.findings || [])];
  let { status, code, confidence, lowConfidence } = base;
  const legacyHindiFont = pages.some((p) => p.quality.legacyHindiFont);
  if (legacyUnresolved.length) {
    codes.push("LEGACY_HINDI_FONT");
    findings.push({
      code: "LEGACY_HINDI_FONT",
      severity: "error",
      message: `Legacy (non-Unicode) Hindi font text on page(s) ${legacyUnresolved.join(", ")} could not be OCR-verified.`
    });
  }
  if (majorityUnreliable) {
    codes.push("UNRELIABLE_PAGES");
    findings.push({
      code: "UNRELIABLE_PAGES",
      severity: "warning",
      message: `Most pages have unreliable extraction (${unreliablePages.join(", ")}).`
    });
  }
  const ocrPagesQuality = pages.filter((p) => p.quality.ocrUsed);
  const ocrLowPages = ocrPagesQuality.filter((p) => p.quality.ocrLowConfidence).map((p) => p.page_number);
  if (ocrPagesQuality.length) {
    const conf = ocrPagesQuality.map((p) => `p${p.page_number}${p.quality.ocrConfidence != null ? ` ${Math.round(p.quality.ocrConfidence)}%` : ""}`);
    codes.push("OCR_TEXT");
    findings.push({
      code: "OCR_TEXT",
      severity: "warning",
      message: `Text read by OCR (${conf.join(", ")}); OCR can drop table rows and misread digits.`
    });
  }
  if (ocrLowPages.length) {
    codes.push("OCR_LOW_CONFIDENCE");
    findings.push({
      code: "OCR_LOW_CONFIDENCE",
      severity: "warning",
      message: `OCR confidence below ${OCR_MIN_CONFIDENCE}% on page(s) ${ocrLowPages.join(", ")}.`
    });
  }
  if (legacyUnresolved.length || majorityUnreliable || ocrLowPages.length) {
    lowConfidence = true;
    code = EXTRACTION_CODES.EXTRACTION_LOW_CONFIDENCE;
    if (status === ADVISORY_STATUS.PASS) status = ADVISORY_STATUS.WARNING;
    if (legacyUnresolved.length) status = ADVISORY_STATUS.BLOCKED;
    confidence = legacyUnresolved.length ? "none" : confidence === "high" || confidence === "medium" ? "low" : confidence;
    if (!codes.includes(EXTRACTION_CODES.EXTRACTION_LOW_CONFIDENCE)) codes.push(EXTRACTION_CODES.EXTRACTION_LOW_CONFIDENCE);
  }

  return Object.freeze({
    ...base,
    status,
    code,
    confidence,
    lowConfidence,
    codes: Object.freeze([...new Set(codes)]),
    findings: Object.freeze(findings),
    documentKind,
    legacyHindiFont,
    legacyHindiFontUnresolvedPages: legacyUnresolved,
    unreliablePages,
    perPage
  });
}

/**
 * @param {Buffer} buffer
 * @param {{
 *   ocrPages?: (buffer: Buffer, pageNumbers: number[]) => Promise<Array<{ page_number: number, text: string }>>,
 *   ocrAvailable?: boolean
 * }} [options] `ocrPages` replaces the tesseract OCR backend (tests / alternate engines).
 * @returns {Promise<{
 *   text: string, pages: object[], links: object[], documentKind: string,
 *   extractionQuality: object, pageCount: number, ocrUsed: boolean,
 *   ocrPages: number[], extractionNote?: string
 * }>}
 */
async function extractGeneratorPdfText(buffer, options = {}) {
  if (!buffer || !buffer.length) {
    const err = new Error(
      "Readable text nahi mila — file khali hai ya PDF read nahi ho paayi (corrupt ho sakti hai)."
    );
    err.code = "INVALID_PDF";
    throw err;
  }

  let parsePages = [];
  let numpages = 0;
  let pdfParseLen = 0;
  try {
    const parsed = await extractWithPdfParse(buffer);
    parsePages = parsed.pages;
    numpages = parsed.numpages;
    pdfParseLen = cleanPageText(parsed.text).length;
  } catch (e) {
    logger.warn("pdfGeneratorExtract: pdf-parse failed, continuing to pdfjs", { message: e.message });
  }

  let jsPages = [];
  let pdfJsItemCount = 0;
  try {
    const js = await extractWithPdfJs(buffer);
    jsPages = js.pages || [];
    pdfJsItemCount = js.itemCount;
    numpages = Math.max(numpages, js.numPages || 0);
  } catch (e) {
    logger.warn("pdfGeneratorExtract: pdfjs failed", { message: e.message });
  }
  const pdfJsLen = jsPages.reduce((n, p) => n + cleanPageText(p.text).length, 0);
  numpages = Math.max(numpages, parsePages.length, jsPages.length, 1);

  const assembled = [];
  for (let i = 1; i <= numpages; i++) {
    const jsPage = jsPages.find((p) => p.page_number === i) || null;
    assembled.push({
      page_number: i,
      jsPage,
      ...assemblePageLayers(i, jsPage, parsePages[i - 1] || null)
    });
  }

  const { pageLines, removed } = removeHeadersFooters(assembled.map((p) => p.lines));
  const pages = assembled.map((p, idx) => {
    const text = linesToText(pageLines[idx]);
    const legacy = detectLegacyHindiFont(text, p.jsPage ? p.jsPage.fontNames : []);
    const headingSet = new Set(pageLines[idx].filter((l) => l.heading && l.text.trim()).map((l) => l.text.trim()));
    return {
      page_number: p.page_number,
      text,
      headings: [...headingSet],
      tables: p.tables,
      links: [],
      layerChars: p.layerChars,
      quality: assessPageQuality(text, { legacyHindiFont: legacy, source: p.source }),
      annotationLinks: p.links
    };
  });

  const documentKind = documentKindFromPages(pages.map((p) => p.layerChars));

  // Per-page OCR only for pages that need it.
  let ocrUsed = false;
  let ocrNote = "";
  const ocrTargets = pages.filter((p) => p.quality.needsOcr).map((p) => p.page_number).slice(0, MAX_OCR_PAGES);
  const ocrBackend = typeof options.ocrPages === "function" ? options.ocrPages : null;
  const canOcr = ocrBackend ? true : options.ocrAvailable === false ? false : ocrDepsAvailable();
  const ocrPagesDone = [];
  if (ocrTargets.length && canOcr) {
    ocrNote = `OCR eng+hin on page(s) ${ocrTargets.join(", ")} (text layer missing / low quality).`;
    let ocrResults = [];
    try {
      ocrResults = await (ocrBackend || ocrPdfPages)(buffer, ocrTargets);
    } catch (e) {
      logger.error("pdfGeneratorExtract: OCR pipeline error", { message: e.message, stack: e.stack });
      const err = new Error(
        "Scanned ya image PDF ho sakti hai — OCR abhi pura text nahi nikal paya. File clear / chhoti try karein."
      );
      err.code = "OCR_FAILED";
      err.cause = e;
      throw err;
    }
    for (const result of ocrResults || []) {
      const page = pages.find((p) => p.page_number === Number(result.page_number));
      if (!page) continue;
      const ocrText = cleanPageText(result.text || "");
      if (!meaningfulChars(ocrText)) {
        page.quality = { ...page.quality, ocrAttempted: true, ocrError: result.error || "ocr_no_text" };
        continue;
      }
      ocrUsed = true;
      ocrPagesDone.push(page.page_number);
      const replace = page.quality.legacyHindiFont || page.quality.chars < PAGE_EMPTY_CHARS || page.quality.poorSpacing;
      let source;
      if (replace) {
        page.text = ocrText;
        source = "ocr";
      } else {
        const extra = missingLines(page.text, ocrText);
        page.text = normalizeSpacing([page.text, extra.length ? "" : null, ...extra].filter((x) => x != null).join("\n"));
        source = `${page.quality.source || "text"}+ocr`;
      }
      const ocrConfidence = Number.isFinite(result.confidence) ? Number(result.confidence) : null;
      const ocrLowConfidence = ocrConfidence != null && ocrConfidence < OCR_MIN_CONFIDENCE;
      const assessed = assessPageQuality(page.text, { legacyHindiFont: false, source, ocrUsed: true });
      page.quality = {
        ...assessed,
        status: ocrLowConfidence && assessed.status === "good" ? "low" : assessed.status,
        legacyHindiFont: page.quality.legacyHindiFont,
        legacyResolvedByOcr: page.quality.legacyHindiFont === true,
        ocrUsed: true,
        ocrConfidence,
        ocrLowConfidence
      };
    }
  } else if (ocrTargets.length && !canOcr) {
    logger.warn("pdfGeneratorExtract: OCR skipped (deps missing), using text layers only", {
      pdfJsItemCount,
      pages: ocrTargets
    });
  }

  for (const page of pages) {
    page.links = dedupeLinks([...page.annotationLinks, ...textLinksFromPage(page.page_number, page.text)]);
    delete page.annotationLinks;
    delete page.layerChars;
  }
  const links = pages.flatMap((p) => p.links);

  const combined = pages
    .map((p) => p.text)
    .filter((t) => t && t.trim())
    .join("\n\n");
  const harvestedForText = links
    .filter((l) => l.source_type === "annotation")
    .map((l) => ({ uri: l.url, label: l.anchor && l.anchor.length <= 48 && !/^https?:\/\//i.test(l.anchor) ? l.anchor : "" }));
  const finalText = normalizeSpacing(appendHarvestedLinks(combined, harvestedForText));

  logger.info("pdfGeneratorExtract pipeline", {
    pdfParseLen,
    pdfJsLen,
    numpages,
    documentKind,
    ocrUsed,
    ocrPages: ocrPagesDone,
    finalLen: finalText.length,
    linkCount: links.length,
    headerFooterRemoved: removed.length
  });

  const quality = buildDocumentQuality({
    text: finalText,
    pages,
    numPages: numpages,
    ocrUsed,
    ocrNote,
    pdfParseLen,
    pdfJsLen,
    documentKind
  });

  if (finalText.length >= MIN_FINAL_TEXT) {
    const out = {
      text: finalText,
      pages,
      links,
      documentKind,
      extractionQuality: quality,
      pageCount: numpages,
      ocrUsed,
      ocrPages: ocrPagesDone,
      headerFooterRemoved: removed
    };
    if (ocrUsed && ocrNote) out.extractionNote = ocrNote;
    if (quality.lowConfidence) {
      out.extractionNote = [out.extractionNote, quality.code].filter(Boolean).join(" | ");
    }
    return out;
  }

  const err = new Error(ERR_READ_FAIL);
  err.code = "TEXT_TOO_SHORT";
  err.extractionQuality = assessExtractionConfidence({
    text: finalText,
    pageCount: numpages,
    ocrUsed,
    errorCode: "TEXT_TOO_SHORT",
    pdfParseLen,
    pdfJsLen
  });
  throw err;
}

module.exports = {
  extractGeneratorPdfText,
  textFromPdfJsContent,
  layoutFromPdfJsContent,
  recordsFromColumnItems,
  tableColumnPositions,
  assemblePageLayers,
  dedupeContentLines,
  cleanPageText,
  shouldRunOcr,
  harvestLinkUrisFromAnnotations,
  appendHarvestedLinks,
  textLinksFromPage,
  removeHeadersFooters,
  detectLegacyHindiFont,
  assessPageQuality,
  detectPageLanguage,
  repairSpacedDates,
  repairLinesFromSecondary,
  missingLines,
  contentChars,
  documentKindFromPages,
  ocrDepsAvailable,
  resolveOcrLanguageData,
  createOfflineOcrWorker,
  assessExtractionConfidence,
  OCR_TRIGGER_BELOW_CHARS,
  OCR_MIN_CONFIDENCE,
  MAX_OCR_PAGES,
  MIN_FINAL_TEXT,
  PAGE_MIN_CHARS
};
