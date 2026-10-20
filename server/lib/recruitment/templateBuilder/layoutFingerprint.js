"use strict";

/**
 * Deterministic layout features of an extracted PDF, used to recognise a recurring
 * source layout. Only structure is hashed (label wording with digits removed, table
 * header shapes, page-count bucket) — never values, so two notices from the same
 * office with different dates share a fingerprint.
 */

const crypto = require("crypto");
const { looseKey } = require("../documentIntelligence/unicodeText");

const MAX_LABELS = 24;
const MAX_HEADINGS = 12;

function structuralKey(text) {
  return looseKey(String(text || ""))
    .replace(/[0-9०-९]+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function pageBucket(n) {
  if (!n) return "0";
  if (n <= 2) return "1-2";
  if (n <= 6) return "3-6";
  if (n <= 15) return "7-15";
  if (n <= 40) return "16-40";
  return "41+";
}

/** "Label : value" lines → label structure (first pages carry the layout). */
function labelKeys(pages) {
  const out = [];
  for (const page of (pages || []).slice(0, 4)) {
    for (const line of String(page.text || "").split("\n")) {
      const m = line.match(/^\s*([^:：|]{3,80})\s*[:：]\s*\S/u);
      if (!m) continue;
      const k = structuralKey(m[1]);
      if (k.replace(/[#\s]/g, "").length < 3 || out.includes(k)) continue;
      out.push(k);
      if (out.length >= MAX_LABELS) return out;
    }
  }
  return out;
}

function tableShapes(pages) {
  const out = [];
  for (const page of pages || []) {
    for (const table of page.tables || []) {
      const first = (table.rows || [])[0] || [];
      const cells = first.map((c) => structuralKey(typeof c === "string" ? c : c && c.text));
      out.push(`${cells.length}:${cells.slice(0, 8).join("|")}`);
      if (out.length >= 8) return out;
    }
  }
  return out;
}

/**
 * @param {{ pages: object[], pageCount?: number }} document
 * @returns {{ fingerprint: string, features: object }}
 */
function computeLayoutFingerprint(document = {}) {
  const pages = document.pages || [];
  const headings = [];
  for (const p of pages.slice(0, 3)) {
    for (const h of p.headings || []) {
      const k = structuralKey(h);
      if (k && !headings.includes(k)) headings.push(k);
      if (headings.length >= MAX_HEADINGS) break;
    }
  }
  const features = {
    pageBucket: pageBucket(document.pageCount || pages.length),
    labels: labelKeys(pages),
    headings,
    tables: tableShapes(pages)
  };
  const fingerprint = crypto
    .createHash("sha1")
    .update(
      JSON.stringify([
        features.pageBucket,
        [...features.labels].sort(),
        [...features.headings].sort(),
        [...features.tables].sort()
      ])
    )
    .digest("hex");
  return { fingerprint, features };
}

/** Jaccard similarity of two feature sets (labels + headings + tables). */
function layoutSimilarity(a, b) {
  const set = (f) =>
    new Set([
      ...(f.labels || []).map((x) => `l:${x}`),
      ...(f.headings || []).map((x) => `h:${x}`),
      ...(f.tables || []).map((x) => `t:${x}`)
    ]);
  const sa = set(a || {});
  const sb = set(b || {});
  if (!sa.size && !sb.size) return 1;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

module.exports = {
  computeLayoutFingerprint,
  layoutSimilarity,
  structuralKey
};
