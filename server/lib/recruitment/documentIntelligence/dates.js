"use strict";

/**
 * Date span detection / parsing for Indian government notices (English + Hindi).
 * Used to (a) stop years inside dates from becoming the recruitment year and
 * (b) ground AI-returned dates against source evidence.
 */

const { toAsciiDigits, nfc } = require("./unicodeText");

const MONTHS = [
  ["january", "jan", "जनवरी"],
  ["february", "feb", "फरवरी", "फ़रवरी"],
  ["march", "mar", "मार्च"],
  ["april", "apr", "अप्रैल", "अप्रेल"],
  ["may", "मई"],
  ["june", "jun", "जून"],
  ["july", "jul", "जुलाई"],
  ["august", "aug", "अगस्त"],
  ["september", "sep", "sept", "सितंबर", "सितम्बर"],
  ["october", "oct", "अक्टूबर", "अक्तूबर"],
  ["november", "nov", "नवंबर", "नवम्बर"],
  ["december", "dec", "दिसंबर", "दिसम्बर"]
];

const MONTH_LOOKUP = new Map();
MONTHS.forEach((names, idx) => names.forEach((n) => MONTH_LOOKUP.set(n, idx + 1)));

const MONTH_ALT = [...MONTH_LOOKUP.keys()]
  .sort((a, b) => b.length - a.length)
  .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");

const NB = "(?<![\\p{L}\\p{M}\\p{N}])";
const NA = "(?![\\p{L}\\p{M}\\p{N}])";

const DATE_PATTERNS = [
  {
    kind: "dmy",
    re: new RegExp(`${NB}(\\d{1,2})\\s*([./-])\\s*(\\d{1,2})\\s*\\2\\s*(\\d{4}|\\d{2})${NA}`, "gu"),
    parts: (m) => ({ d: m[1], mo: m[3], y: m[4] })
  },
  {
    kind: "ymd",
    re: new RegExp(`${NB}(\\d{4})\\s*([./-])\\s*(\\d{1,2})\\s*\\2\\s*(\\d{1,2})${NA}`, "gu"),
    parts: (m) => ({ d: m[4], mo: m[3], y: m[1] })
  },
  {
    kind: "d-month-y",
    re: new RegExp(
      `${NB}(\\d{1,2})(?:st|nd|rd|th)?\\s*[-\\s.,]?\\s*(${MONTH_ALT})\\.?\\s*[-\\s.,]\\s*(\\d{4})${NA}`,
      "giu"
    ),
    parts: (m) => ({ d: m[1], mo: m[2], y: m[3] })
  },
  {
    kind: "month-d-y",
    re: new RegExp(`${NB}(${MONTH_ALT})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*,?\\s+(\\d{4})${NA}`, "giu"),
    parts: (m) => ({ d: m[2], mo: m[1], y: m[3] })
  }
];

function monthNumber(token) {
  if (/^\d+$/.test(token)) return Number(token);
  return MONTH_LOOKUP.get(String(token).toLowerCase().replace(/\.$/, "")) || null;
}

function toFullYear(y) {
  const n = Number(y);
  if (String(y).length === 2) return n + 2000;
  return n;
}

function isValidDate(y, m, d) {
  if (!y || !m || !d) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function pad(n) {
  return String(n).padStart(2, "0");
}

/**
 * Find every date-like span. Invalid calendar dates are reported with `valid:false`.
 * @param {string} text
 * @returns {{ raw: string, index: number, end: number, kind: string, year: number, month: number|null, day: number, iso: string|null, valid: boolean }[]}
 */
function findDates(text) {
  const src = toAsciiDigits(nfc(text));
  const spans = [];
  for (const { kind, re, parts } of DATE_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src))) {
      const p = parts(m);
      const year = toFullYear(p.y);
      const month = monthNumber(p.mo);
      const day = Number(p.d);
      const valid = isValidDate(year, month, day);
      spans.push({
        raw: m[0],
        index: m.index,
        end: m.index + m[0].length,
        kind,
        year,
        month,
        day,
        iso: valid ? `${year}-${pad(month)}-${pad(day)}` : null,
        valid
      });
    }
  }
  spans.sort((a, b) => a.index - b.index || b.end - a.end);
  const out = [];
  for (const s of spans) {
    if (out.some((o) => s.index < o.end && s.end > o.index)) continue;
    out.push(s);
  }
  return out;
}

/**
 * Parse one date value (as returned by AI or typed in a field) to ISO.
 * Accepts dd/mm/yyyy, dd-mm-yyyy, dd.mm.yyyy, yyyy-mm-dd, "15 January 2026", Hindi months.
 * @returns {string|null}
 */
function parseDateToIso(value) {
  if (value == null) return null;
  const spans = findDates(String(value));
  if (spans.length !== 1) return null;
  return spans[0].valid ? spans[0].iso : null;
}

/** Plausible window for recruitment-notice dates (±12 years around the reference year). */
function isPlausibleNoticeDate(iso, referenceYear = new Date().getUTCFullYear()) {
  if (!iso) return false;
  const year = Number(String(iso).slice(0, 4));
  return year >= referenceYear - 12 && year <= referenceYear + 6;
}

module.exports = {
  MONTHS,
  findDates,
  parseDateToIso,
  isPlausibleNoticeDate,
  isValidDate
};
