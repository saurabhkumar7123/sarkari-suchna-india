"use strict";

/**
 * Display-only text helpers for the draft presentation layer.
 *
 * Nothing here changes a fact: dates are re-spelled only when the span parses to one
 * valid calendar date (the ISO date is unchanged), extraction artifacts are cleaned
 * without rewording, and publisher-syntax characters are neutralised so a value can
 * never open a section, list, table, FAQ item or link of its own.
 */

const { findDates } = require("../documentIntelligence/dates");
const { nfc, toAsciiDigits } = require("../documentIntelligence/unicodeText");
const { sanitizeUrl } = require("../../../utils/escapeHtml");

const MONTH_NAMES = Object.freeze([
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December"
]);

const NAMED_ENTITIES = Object.freeze({
  amp: "&",
  nbsp: " ",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  bull: "•",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  rupee: "₹",
  middot: "·"
});

/** UTF-8 text that was decoded as Windows-1252 somewhere upstream. */
const MOJIBAKE = Object.freeze([
  ["â€™", "’"],
  ["â€˜", "‘"],
  ["â€œ", "“"],
  ["â€\u009d", "”"],
  ["â€“", "–"],
  ["â€”", "—"],
  ["â€¦", "…"],
  ["â‚¹", "₹"],
  ["Â ", " "],
  ["Â\u00a0", " "]
]);

function decodeEntitiesOnce(text) {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return m;
      return String.fromCodePoint(code);
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named == null ? m : named;
  });
}

/**
 * Reader-facing text: HTML entities decoded (double-encoded too), markup and control
 * characters removed, common mojibake repaired, whitespace collapsed. Words are kept.
 * @param {unknown} value
 * @returns {string}
 */
function cleanDisplayText(value) {
  if (value == null) return "";
  let s = nfc(String(value));
  for (let i = 0; i < 3; i += 1) {
    const next = decodeEntitiesOnce(s);
    if (next === s) break;
    s = next;
  }
  for (const [bad, good] of MOJIBAKE) s = s.split(bad).join(good);
  s = s
    .replace(/<\/?[a-z][a-z0-9]*\b[^<>]*>/gi, " ")
    .replace(/\p{Cc}/gu, " ")
    .replace(/[\u200b\ufeff\u00ad]/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?)])/g, "$1")
    .replace(/([(])\s+/g, "$1")
    // Repeated Latin word left by line-joined headings ("Application Fee Fee payable").
    .replace(/\b([A-Za-z]{3,})(\s+\1\b)+/g, "$1")
    .trim();
  return s;
}

function displayDate(span) {
  return `${span.day} ${MONTH_NAMES[span.month - 1]} ${span.year}`;
}

/**
 * Re-spell every valid date inside `value` as "15 October 2026". Text around the dates
 * ("05.12.2026 to 06.12.2026", "(Tentative)") is kept; two-digit years and invalid
 * calendar dates are left exactly as printed and reported in `invalid`.
 * @param {unknown} value
 * @returns {{ text: string, isos: string[], invalid: string[] }}
 */
function formatDatesInText(value) {
  const src = cleanDisplayText(value);
  if (!src) return { text: "", isos: [], invalid: [] };
  // findDates indexes the ASCII-digit form; the digit mapping is one character per character.
  const spans = findDates(src);
  const ascii = toAsciiDigits(src);
  let out = "";
  let last = 0;
  const isos = [];
  const invalid = [];
  for (const span of spans) {
    if (!span.valid) {
      invalid.push(span.raw);
      continue;
    }
    if (span.kind === "dmy" && !/\d{4}$/.test(ascii.slice(span.index, span.end))) continue;
    out += src.slice(last, span.index) + displayDate(span);
    last = span.end;
    isos.push(span.iso);
  }
  out += src.slice(last);
  return { text: out, isos, invalid };
}

/* ------------------------------------------------------------------ */
/* Publisher-syntax safety                                              */
/* ------------------------------------------------------------------ */

const URL_AFTER_EQ_RE = /=(\s*)(?=https?:\/\/|www\.|\/)/gi;

/** One line of reader text that cannot open publisher syntax ([Section:], [list], [br], links). */
function inlineSafe(text) {
  return cleanDisplayText(text)
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(URL_AFTER_EQ_RE, " - ");
}

/** Row label: no ":" / "=" (they split the row), no trailing punctuation. */
function labelSafe(label) {
  return inlineSafe(label)
    .replace(/\s*[:=]\s*/g, " - ")
    .replace(/[\s,;-]+$/u, "")
    .trim();
}

/** Line shapes the Generator renders as something other than a paragraph. */
function isPlainParagraph(text) {
  const s = String(text || "");
  if (!s) return false;
  if (s.includes(":") || s.includes("=")) return false;
  if (/^(?:https?:\/\/|www\.|\/|[-*•]\s|\d+\s*[.)]?\s*(?:,|\s|$))/i.test(s)) return false;
  return true;
}

/** Table cell: lone merge markers (-, =, *) would merge cells, so they are shown as dashes / symbols. */
function cellSafe(value) {
  const s = inlineSafe(value);
  if (s === "-") return "–";
  if (s === "=") return "＝";
  if (s === "*") return "∗";
  return s;
}

function csvCell(value, quote) {
  return quote ? `"${String(value).replace(/"/g, '""')}"` : String(value);
}

/**
 * Absolute http(s) URL accepted by the site's sanitizer, or null.
 * @param {unknown} url
 * @returns {string|null}
 */
function safeHttpUrl(url) {
  const raw = String(url == null ? "" : url).trim();
  if (!/^https?:\/\//i.test(raw) || /[\s<>"'`\\|]/.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname) return null;
  } catch {
    return null;
  }
  return sanitizeUrl(raw) === "#" ? null : raw;
}

module.exports = {
  MONTH_NAMES,
  cleanDisplayText,
  formatDatesInText,
  inlineSafe,
  labelSafe,
  isPlainParagraph,
  cellSafe,
  csvCell,
  safeHttpUrl
};
