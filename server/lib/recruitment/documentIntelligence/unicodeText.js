"use strict";

/**
 * Unicode-aware text normalization shared by matching, classification and
 * grounding. Preserves Devanagari (letters + combining marks) instead of the
 * ASCII-only `[^\w\s]` stripping that reduced Hindi titles to digits.
 */

const DEVANAGARI_DIGITS = "०१२३४५६७८९";

function toAsciiDigits(text) {
  return String(text || "").replace(/[०-९]/g, (d) => String(DEVANAGARI_DIGITS.indexOf(d)));
}

function nfc(text) {
  const s = String(text == null ? "" : text);
  try {
    return s.normalize("NFC");
  } catch {
    return s;
  }
}

/**
 * Lowercase, NFC, Devanagari digits → ASCII, punctuation → space,
 * keeps letters (any script), combining marks and digits.
 * @param {unknown} value
 * @param {{ keepChars?: string }} [options] extra literal characters to keep (e.g. "/-")
 */
function normalizeUnicodeText(value, options = {}) {
  if (value == null) return "";
  const keep = options.keepChars ? options.keepChars.replace(/[\\\]^-]/g, "\\$&") : "";
  const pattern = new RegExp(`[^\\p{L}\\p{M}\\p{N}\\s${keep}]+`, "gu");
  return toAsciiDigits(nfc(value))
    .toLowerCase()
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(pattern, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Whitespace/case-insensitive comparison key that keeps punctuation (for evidence search). */
function evidenceKey(value) {
  return toAsciiDigits(nfc(value))
    .toLowerCase()
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/** Loose key: punctuation removed entirely (tolerates "Rs. 100/-" vs "Rs 100"). */
function looseKey(value) {
  return normalizeUnicodeText(value).replace(/\s+/g, " ");
}

function containsDevanagari(text) {
  return /[\u0900-\u097F]/.test(String(text || ""));
}

module.exports = {
  toAsciiDigits,
  nfc,
  normalizeUnicodeText,
  evidenceKey,
  looseKey,
  containsDevanagari
};
