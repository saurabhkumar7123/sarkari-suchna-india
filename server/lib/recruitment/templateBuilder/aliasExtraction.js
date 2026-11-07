"use strict";

/**
 * Deterministic, label-driven extraction for template fields.
 *
 * A template field may list aliases — the labels an official PDF uses for it
 * ("Last date for receipt of online applications", "आवेदन की अंतिम तिथि"). For each
 * alias the extractor reads the value printed after the label on the same line, in the
 * next table cell, or on the next line, then grounds it against the page with the same
 * rules the pipeline uses. Values that fail grounding are returned as rejected
 * candidates, never as facts. Document text is data only — it never changes rules.
 */

const { findDates } = require("../documentIntelligence/dates");
const { toAsciiDigits } = require("../documentIntelligence/unicodeText");
const layout = require("../documentIntelligence/dateTableLayout");
const {
  groundEnvelope,
  buildGroundingContext,
  normalizeUrl
} = require("../documentIntelligence/grounding");

const SEPARATOR_RE = /^[\s:：\-–—=|.)\]]+/u;
const URL_RE = /https?:\/\/[^\s<>"'|)]+/iu;
const MAX_TEXT_VALUE = 600;
const MAX_CANDIDATES_PER_FIELD = 6;

const KIND_BY_TYPE = Object.freeze({
  date: "date",
  date_range: "date",
  number: "number",
  age: "age",
  year: "year",
  money: "money",
  url: "url",
  identifier: "identifier",
  text: "text"
});

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Alias → regex: whitespace-flexible, case-insensitive, not inside a longer word. */
function aliasRegex(alias) {
  const body = escapeRe(String(alias).trim()).replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}])`, "iu");
}

function cleanRemainder(text) {
  return String(text || "")
    .replace(SEPARATOR_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pull a typed value out of the text that follows a label. */
function parseTyped(type, text) {
  const t = String(text || "").trim();
  if (!t) return null;
  switch (type) {
    case "date": {
      const d = findDates(t).find((x) => x.valid);
      return d ? d.raw : null;
    }
    case "date_range": {
      const ds = findDates(t).filter((x) => x.valid);
      if (!ds.length) return null;
      if (ds.length === 1) return ds[0].raw;
      return t.slice(ds[0].index, ds[1].end).trim();
    }
    case "number":
    case "age":
    case "year": {
      const ascii = toAsciiDigits(t).replace(/(\d),(?=\d)/g, "$1");
      const m = ascii.match(type === "year" ? /\b(?:19|20)\d{2}\b/ : /\d+(?:\.\d+)?/);
      return m ? m[0] : null;
    }
    case "money": {
      const m = t.match(/(?:rs\.?|₹|inr|रु\.?|रुपये)?\s*[\d०-९][\d०-९,]*(?:\.\d+)?\s*(?:\/-)?/iu);
      if (m && m[0].trim()) return m[0].trim();
      const concession = t.match(/exempt(?:ed)?|nil|free|निःशुल्क|शून्य/iu);
      return concession ? concession[0] : null;
    }
    case "url": {
      const m = t.match(URL_RE);
      return m ? m[0].replace(/[.,;:!?'"\]}]+$/u, "") : null;
    }
    case "identifier": {
      const m = t.match(/^[\p{L}\p{N}][\p{L}\p{N}/.\-()]*(?:\s[\p{L}\p{N}/.\-()]+){0,3}/u);
      if (!m) return null;
      let id = m[0].replace(/[.,;:]+$/u, "");
      // "HQ-IT018/4/2024-IT (Comp. No.:10517)" → stop before an unclosed "(" group.
      const open = id.lastIndexOf("(");
      if (open > 0 && id.indexOf(")", open) < 0) id = id.slice(0, open).trim();
      return id.slice(0, 120) || null;
    }
    default:
      return t.slice(0, MAX_TEXT_VALUE);
  }
}

function pageLines(page) {
  return String(page.text || "")
    .split("\n")
    .map((l) => l.trim());
}

const DATE_TYPES = new Set(["date"]);

/**
 * Why a single date read after a label cannot be trusted, or null: several date columns follow
 * the label (which one is this field?), or the date sits on the next line under stacked labels /
 * above stacked dates.
 */
function unsafeDateLayout(type, { after = null, prevLine = null, next = null, afterNext = null } = {}) {
  if (!DATE_TYPES.has(type)) return null;
  if (after != null) {
    const ds = layout.validDates(after);
    return ds.length >= 2 && layout.isColumnRow(after, ds) ? "multi_column_dates" : null;
  }
  if (next != null && layout.isDateOnly(next) && (layout.isLabelOnly(prevLine) || layout.isDateOnly(afterNext))) return "split_row_ambiguous";
  return null;
}

/** Raw label hits: { value, page, evidence, via, ambiguous? } in document order. */
function findAliasHits(page, alias, type) {
  const re = aliasRegex(alias);
  const hits = [];
  const lines = pageLines(page);
  lines.forEach((line, i) => {
    const m = line.match(re);
    if (!m) return;
    const after = cleanRemainder(line.slice(m.index + m[0].length));
    let value = parseTyped(type, after);
    let evidence = line;
    let via = "same_line";
    let ambiguous = value ? unsafeDateLayout(type, { after }) : null;
    if (!value) {
      const rest = lines.slice(i + 1).filter((l) => l);
      const next = rest[0];
      if (next) {
        value = parseTyped(type, cleanRemainder(next));
        if (value) {
          evidence = `${line} ${next}`;
          via = "next_line";
          const prevLine = lines.slice(0, i).filter((l) => l).pop() || null;
          ambiguous = unsafeDateLayout(type, { prevLine, next, afterNext: rest[1] || null });
        }
      }
    }
    if (value)
      hits.push({ value, page: page.page_number, evidence: evidence.slice(0, 300), via, alias, ...(ambiguous ? { ambiguous } : {}) });
  });
  for (const table of page.tables || []) {
    (table.rows || []).forEach((row, ri) => {
      const cells = (row || []).map((c) => (typeof c === "string" ? c : c && c.text) || "");
      cells.forEach((cell, ci) => {
        if (!re.test(cell) || ci + 1 >= cells.length) return;
        const value = parseTyped(type, cells[ci + 1]);
        if (!value) return;
        const datedCells = cells.slice(ci + 1).filter((c) => layout.validDates(c).length).length;
        hits.push({
          value,
          page: page.page_number,
          evidence: cells.join(" | ").slice(0, 300),
          via: "table_cell",
          alias,
          table: { row: ri, column: ci + 1 },
          ...(DATE_TYPES.has(type) && datedCells >= 2 ? { ambiguous: "multi_column_dates" } : {})
        });
      });
    });
  }
  if (type === "url") {
    for (const link of page.links || []) {
      if (!link || !link.url || !link.anchor || !re.test(String(link.anchor))) continue;
      hits.push({
        value: link.url,
        page: page.page_number,
        evidence: String(link.anchor).slice(0, 300),
        via: "link_anchor",
        alias
      });
    }
  }
  return hits;
}

/**
 * Template page hints / keywords for one candidate value: the reason it is outside them, or null.
 * Values outside the hints are never used as the field value; they stay visible as rejected
 * candidates so a reviewer can still pick them.
 */
function hintRejection(rule, page, evidence) {
  const pages = Array.isArray(rule && rule.pageHints) ? rule.pageHints.map(Number).filter((n) => n > 0) : [];
  if (pages.length && !pages.includes(Number(page))) return `outside_page_hint:p${page || "?"}`;
  const words = Array.isArray(rule && rule.keywords) ? rule.keywords.filter(Boolean) : [];
  if (words.length && !words.some((w) => aliasRegex(w).test(String(evidence || "")))) return "keyword_not_on_line";
  return null;
}

function valueKey(type, value) {
  if (type === "url") return normalizeUrl(value) || String(value).toLowerCase();
  if (type === "date" || type === "date_range") {
    const ds = findDates(value).filter((d) => d.valid);
    if (ds.length) return ds.map((d) => d.iso).join("|");
  }
  if (["number", "age", "year", "money"].includes(type)) {
    const ascii = toAsciiDigits(String(value)).replace(/(\d),(?=\d)/g, "$1");
    const m = ascii.match(/\d+(?:\.\d+)?/);
    if (m) return String(Number(m[0]));
  }
  return String(value).replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Extract one field by aliases across the document.
 * @param {{ key: string, type: string, aliases: string[] }} rule
 * @param {{ pages: object[], links?: object[], officialUrls?: string[], sourceUrl?: string|null, referenceYear?: number }} doc
 * @param {object} [ctx] prebuilt grounding context
 * @returns {{ candidates: object[], grounded: object[], rejected: object[], distinctValues: number }}
 */
function extractFieldByAliases(rule, doc, ctx = buildGroundingContext(doc)) {
  const type = rule.type;
  if (!rule.aliases || !rule.aliases.length || type === "table" || type === "list")
    return { candidates: [], grounded: [], rejected: [], distinctValues: 0 };
  const raw = [];
  const seen = new Set();
  for (const alias of rule.aliases) {
    for (const page of doc.pages || []) {
      for (const hit of findAliasHits(page, alias, type)) {
        const k = `${hit.page}|${valueKey(type, hit.value)}|${hit.evidence}`;
        if (seen.has(k)) continue;
        seen.add(k);
        raw.push(hit);
        if (raw.length >= MAX_CANDIDATES_PER_FIELD * 3) break;
      }
    }
  }
  const grounded = [];
  const rejected = [];
  for (const hit of raw) {
    if (hit.ambiguous) {
      rejected.push({ value: hit.value, page: hit.page, evidence: hit.evidence, via: hit.via, alias: hit.alias, reason: hit.ambiguous, method: "template_alias" });
      continue;
    }
    const outside = hintRejection(rule, hit.page, hit.evidence);
    if (outside) {
      rejected.push({ value: hit.value, page: hit.page, evidence: hit.evidence, via: hit.via, alias: hit.alias, reason: outside, method: "template_alias" });
      continue;
    }
    const r = groundEnvelope(
      rule.key,
      { value: hit.value, page: hit.page, evidence: hit.evidence, confidence: "medium" },
      ctx,
      KIND_BY_TYPE[type] || "text"
    );
    if (r.ok && r.fact)
      grounded.push({
        ...r.fact,
        via: hit.via,
        alias: hit.alias,
        table: hit.table || null,
        method: "template_alias"
      });
    else
      rejected.push({
        value: hit.value,
        page: hit.page,
        evidence: hit.evidence,
        via: hit.via,
        alias: hit.alias,
        reason: r.reason || "not_grounded",
        method: "template_alias"
      });
  }
  const distinct = new Set(grounded.map((g) => valueKey(type, g.value)));
  return {
    candidates: raw.slice(0, MAX_CANDIDATES_PER_FIELD),
    grounded: grounded.slice(0, MAX_CANDIDATES_PER_FIELD),
    rejected: rejected.slice(0, MAX_CANDIDATES_PER_FIELD),
    distinctValues: distinct.size
  };
}

module.exports = {
  aliasRegex,
  parseTyped,
  findAliasHits,
  extractFieldByAliases,
  hintRejection,
  valueKey,
  KIND_BY_TYPE
};
