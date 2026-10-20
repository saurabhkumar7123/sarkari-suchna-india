"use strict";

/**
 * Layout checks for dates printed in Important Dates tables of notice text, shared by the
 * deterministic pre-pass, the labelled-signal pass and Template Builder alias extraction.
 *
 *  - Multi-column row ("Online Application | 01.07.2026 | 15.07.2026", or the same with only
 *    spaces between the dates): which date belongs to which column is known only from a
 *    Start / End header directly above the rows. With such a header the row is one window
 *    (start → end); without it the dates are not attached to any event.
 *  - Split row: a label line followed by a line holding only the date. The date is attached to
 *    that label only when the layout is unambiguous (not stacked labels, not stacked dates).
 * Text is data only; nothing here infers a value that is not printed.
 */

const { findDates } = require("./dates");

const COLUMN_GAP_RE = /^[\s|│¦\t]*$/u;
const START_COLUMN_RE = /\b(?:start(?:ing)?|from|open(?:ing)?|commencement|begin(?:ning)?)\b|प्रारंभ|प्रारम्भ|आरंभ|शुरू/iu;
const END_COLUMN_RE = /\b(?:end(?:ing)?|last|clos(?:e|ing)|till|upto|up\s+to|to)\b|अंतिम|अन्तिम|समाप्ति/iu;
const HEADING_RE =
  /^(?:\d+[.)]?\s*)?(?:important\s+dates?|schedule|tentative\s+schedule|events?|activit(?:y|ies)|particulars|programme|events?\s*\|?\s*dates?|महत्वपूर्ण\s+(?:तिथि|तिथियां|तिथियाँ|तिथियों|दिनांक))\s*[:：]?\s*$/iu;
const LABEL_HINT_RE =
  /\b(?:date|dates|start|last|closing|begin|commence\w*|opening|exam\w*|cbt|tier|admit|hall\s*ticket|result|answer\s*keys?|fee|fees|payment|correction|registration|apply|application|online|objection|interview|document\w*|release)\b|तिथि|दिनांक|परीक्षा|आवेदन|शुल्क|परिणाम|प्रवेश\s*पत्र|उत्तर\s*कुंजी/iu;
const TIME_RE = /\(?\s*(?:\d{1,2}(?:[:.]\d{2})?\s*(?:[ap]\.?\s*m\.?|hrs?\.?|hours?)|\d{1,2}:\d{2})\s*\)?/giu;
const TRAILING_SEP_RE = /[\s|:：\-–—]+$/u;

function validDates(line) {
  return findDates(String(line || "")).filter((d) => d.valid);
}

/** Two dates printed as separate columns: only spaces / table bars between them. */
function isColumnPair(line, a, b) {
  return COLUMN_GAP_RE.test(String(line).slice(a.end, b.index));
}

/** A row with two or more dates in separate columns. */
function isColumnRow(line, dates = validDates(line)) {
  for (let i = 0; i + 1 < dates.length; i += 1) if (isColumnPair(line, dates[i], dates[i + 1])) return true;
  return false;
}

function cleanLabel(text) {
  return String(text || "")
    .replace(/^[\s|│¦]+/u, "")
    .replace(TRAILING_SEP_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Text before the first date of a row. */
function rowLabel(line, dates = validDates(line)) {
  return dates.length ? cleanLabel(String(line).slice(0, dates[0].index)) : cleanLabel(line);
}

/**
 * The Start / End column header above a multi-column row (other multi-column rows in between
 * are skipped), or null when the nearest non-row line is not such a header.
 */
function startEndHeader(lines, index) {
  for (let j = index - 1; j >= 0 && j >= index - 15; j -= 1) {
    const line = String(lines[j] || "").trim();
    if (!line) continue;
    const ds = validDates(line);
    if (ds.length >= 2 && isColumnRow(line, ds)) continue;
    if (ds.length || line.length > 140) return null;
    const s = line.match(START_COLUMN_RE);
    const e = line.slice(s ? s.index + s[0].length : 0).match(END_COLUMN_RE);
    return s && e ? { start: s[0], end: e[0], line } : null;
  }
  return null;
}

/** A line that holds one date and nothing else but an optional time. */
function isDateOnly(line) {
  const t = String(line || "");
  const ds = validDates(t);
  if (ds.length !== 1) return false;
  const rest = (t.slice(0, ds[0].index) + t.slice(ds[0].end)).replace(TIME_RE, " ");
  return !/\p{L}/u.test(rest);
}

/** A short label line naming a date (no date of its own, not a section heading or sentence). */
function isLabelOnly(line) {
  const t = cleanLabel(line);
  if (!t || t.length > 90 || validDates(t).length) return false;
  if ((t.match(/\p{L}/gu) || []).length < 3) return false;
  if (HEADING_RE.test(t) || /[.?!।]$/u.test(t)) return false;
  return LABEL_HINT_RE.test(t);
}

/**
 * Label for a date printed alone on the line after it.
 * @returns {{ label: string, labelLine: string, ambiguous: boolean }|null} null when the line is
 *   not a date-only line under a label line; `ambiguous` when labels or dates are stacked, so
 *   which label the date belongs to cannot be told.
 */
function splitRowLabel(lines, index) {
  const at = String(lines[index] || "").trim();
  if (!isDateOnly(at)) return null;
  const prev = String(lines[index - 1] || "").trim();
  if (!isLabelOnly(prev)) return null;
  const before = String(lines[index - 2] || "").trim();
  const after = String(lines[index + 1] || "").trim();
  return { label: cleanLabel(prev), labelLine: prev, ambiguous: isLabelOnly(before) || isDateOnly(after) };
}

/** Non-empty trimmed lines of a page with each line's offset in `text`. */
function lineTable(text) {
  const out = [];
  let offset = 0;
  for (const raw of String(text || "").split("\n")) {
    const lead = raw.length - raw.trimStart().length;
    if (raw.trim()) out.push({ text: raw.trim(), start: offset + lead, end: offset + raw.length });
    offset += raw.length + 1;
  }
  return out;
}

module.exports = {
  validDates,
  isColumnPair,
  isColumnRow,
  rowLabel,
  startEndHeader,
  isDateOnly,
  isLabelOnly,
  splitRowLabel,
  lineTable
};
