"use strict";

/**
 * Stage content validation of a recruitment update — ONE implementation used by Manual Publish
 * (before the transaction on the raw request body and on the normalized body, and again inside the
 * publish transaction on the final page text), Publish readiness and the Manual Publish preview.
 *
 * Important Dates / Important Links are parsed structurally (section → row → label / value), so a
 * row reads the same whether the Generator body normalizer turned "Admit Card :" into
 * "Admit Card:" or not. Checks:
 *   - empty / whitespace-only / punctuation-only date rows and link rows without a URL
 *     ("Label :", "Label:", "Label =", "Label|Download =") in the Dates / Links sections;
 *   - "Label :" placeholder rows anywhere else (draftTemplates/layout#unfilledPlaceholders);
 *   - the stage's own fields (STAGE_CONTENT_RULES): date and link are optional for every stage,
 *     so a missing or empty stage date/link never blocks. A stage value that is present must
 *     still be a date or a URL. A rule override can still make a stage field required.
 * Rows of other sections, filled rows and labels the stage does not own are never judged.
 * Pure functions; no I/O. Rules can be overridden with RECRUITMENT_STAGE_CONTENT_RULES (JSON).
 */

const dateFactLabels = require("./dateFactLabels");
const { parseDraftSections, unfilledPlaceholders } = require("./draftTemplates/layout");
const { normalizeEventType } = require("./lifecycleSafety");

const REQUIRED = "required";
const OPTIONAL = "optional";
const RULE_VALUES = new Set([REQUIRED, OPTIONAL]);

/** Per stage: is its Important Dates row / Important Links row mandatory for publish. */
const DEFAULT_STAGE_CONTENT_RULES = Object.freeze({
  notification: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  short_notification: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  correction: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  exam_date: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  city_intimation: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  admit_card: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  answer_key: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  objection: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  result: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  final_result: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  dv: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  medical: Object.freeze({ date: OPTIONAL, link: OPTIONAL }),
  joining: Object.freeze({ date: OPTIONAL, link: OPTIONAL })
});

/** Row labels a stage owns (label key prefixes) and the lifecycle date facts that name it. */
const STAGE_LABELS = Object.freeze({
  admit_card: Object.freeze({ labels: ["admit card", "hall ticket", "call letter", "e admit card"], facts: ["admit_card_release_date"] }),
  city_intimation: Object.freeze({ labels: ["exam city intimation", "exam city slip", "city intimation", "exam city"], facts: [] }),
  answer_key: Object.freeze({ labels: ["answer key", "provisional answer key"], facts: ["answer_key_release_date"] }),
  objection: Object.freeze({ labels: ["answer key objection", "objection"], facts: [] }),
  result: Object.freeze({ labels: ["result"], facts: ["result_date"] }),
  final_result: Object.freeze({ labels: ["final result"], facts: ["final_result_date"] }),
  exam_date: Object.freeze({ labels: ["exam date", "examination date", "date of exam", "date of examination"], facts: ["exam_date", "exam_date_cbt", "exam_date_tier_1", "exam_date_tier_2"] }),
  correction: Object.freeze({ labels: ["corrigendum", "correction"], facts: ["correction_window"] }),
  dv: Object.freeze({ labels: ["document verification", "dv"], facts: [] }),
  medical: Object.freeze({ labels: ["medical examination", "medical"], facts: [] }),
  joining: Object.freeze({ labels: ["joining"], facts: [] })
});

const DATE_SECTIONS = new Set(["important_dates", "dates", "important_date_events", "important_dates_and_events"]);
const LINK_SECTIONS = new Set(["important_links", "useful_links", "some_useful_important_links", "download_links", "links", "important_link"]);

const INVISIBLE_RE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;
const RICH_TAG_RE = /\[(?:\/)?(?:b|i|u|highlight|color(?:=[a-z]+)?|br)\]/gi;
const ROW_RE = /^([^:[\]=\r\n]{1,160}?)\s*[:\uFF1A](?!\/\/)\s*(.*)$/;
const EMPTY_VALUE_RE = /^[\s.\u2026\u2013\u2014_*:=|/\\#?~-]*$/;
const TEMPLATE_VALUE_RE = /^(?:(?:dd|mm|yy|yyyy|xx|xxxx)(?:\s*[/.-]\s*(?:dd|mm|yy|yyyy|xx|xxxx))+|n\s*\/?\s*a|tbd|tba|null|undefined|nil|value|date|link|url)$/i;
const NUMERIC_DATE_RE = /\b\d{1,2}\s*[/.-]\s*\d{1,2}\s*[/.-]\s*\d{2,4}\b|\b\d{4}\s*-\s*\d{1,2}\s*-\s*\d{1,2}\b/;
const MONTH_RE =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|जनवरी|फरवरी|मार्च|अप्रैल|मई|जून|जुलाई|अगस्त|सितंबर|सितम्बर|अक्टूबर|नवंबर|नवम्बर|दिसंबर|दिसम्बर/i;
/** Status values the site publishes instead of a date until the official date is known. */
const DATE_STATUS_PHRASES = Object.freeze([
  "notify soon",
  "notified soon",
  "available soon",
  "coming soon",
  "released",
  "declared",
  "out",
  "available now",
  "available",
  "to be announced",
  "will be notified soon",
  "will be notified",
  "will be announced soon",
  "जल्द",
  "जल्द ही",
  "जारी",
  "उपलब्ध"
]);
const URL_RE = /^(?:https?:\/\/\S+|www\.\S+|\/\S*)$/i;

function clean(value) {
  return String(value == null ? "" : value)
    .replace(INVISIBLE_RE, "")
    .replace(/\u00A0/g, " ")
    .replace(RICH_TAG_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Nothing left after removing whitespace, zero-width characters and formatting tags. */
function isBlankValue(value) {
  return clean(value) === "";
}

/** Blank, or only punctuation ("-", "…", "--"): a placeholder, not a value. */
function isEmptyValue(value) {
  return EMPTY_VALUE_RE.test(clean(value));
}

/** A value a reader can act on: a date, a month + day/year, or a known status ("Notify Soon"). */
function isDateLikeValue(value) {
  const v = clean(value);
  if (!v || EMPTY_VALUE_RE.test(v) || TEMPLATE_VALUE_RE.test(v)) return false;
  if (NUMERIC_DATE_RE.test(v)) return true;
  if (MONTH_RE.test(v) && /\d/.test(v)) return true;
  const key = v.toLowerCase().replace(/[.!]+$/g, "").trim();
  return DATE_STATUS_PHRASES.includes(key);
}

function isUrlValue(value) {
  const v = clean(value);
  return Boolean(v) && URL_RE.test(v);
}

function sanitizeRuleOverrides(raw) {
  if (raw == null || raw === "") return {};
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out = {};
  for (const [type, rule] of Object.entries(parsed)) {
    const t = normalizeEventType(type);
    if (!DEFAULT_STAGE_CONTENT_RULES[t] || !rule || typeof rule !== "object") continue;
    const entry = {};
    for (const field of ["date", "link"]) if (RULE_VALUES.has(rule[field])) entry[field] = rule[field];
    if (Object.keys(entry).length) out[t] = entry;
  }
  return out;
}

/** Effective rule of a stage (defaults + env / explicit overrides). Unknown stages require nothing. */
function stageContentRule(eventType, overrides = process.env.RECRUITMENT_STAGE_CONTENT_RULES) {
  const type = normalizeEventType(eventType);
  const base = DEFAULT_STAGE_CONTENT_RULES[type] || { date: OPTIONAL, link: OPTIONAL };
  const extra = sanitizeRuleOverrides(overrides)[type] || {};
  return { eventType: type, date: extra.date || base.date, link: extra.link || base.link };
}

/** Stage owning a row label: the longest owned label prefix wins ("Answer Key Objection" → objection). */
function stageOfLabel(label) {
  const key = dateFactLabels.labelKey(clean(label));
  if (!key) return null;
  let best = null;
  for (const [type, def] of Object.entries(STAGE_LABELS)) {
    for (const l of def.labels) {
      if ((key === l || key.startsWith(`${l} `)) && (!best || l.length > best.len)) best = { type, len: l.length };
    }
  }
  if (best) return best.type;
  const fact = dateFactLabels.dateFactForLabel(clean(label));
  if (!fact) return null;
  const hit = Object.entries(STAGE_LABELS).find(([, def]) => def.facts.includes(fact));
  return hit ? hit[0] : null;
}

function sectionKind(section) {
  if (DATE_SECTIONS.has(section.identity)) return "dates";
  if (LINK_SECTIONS.has(section.identity)) return "links";
  return null;
}

function bodyLines(section) {
  const out = [];
  let inTable = false;
  for (const raw of String(section.body || "").split("\n")) {
    const line = String(raw).replace(INVISIBLE_RE, "").replace(/\u00A0/g, " ").trim();
    if (/^---table---$/i.test(line)) {
      inTable = true;
      continue;
    }
    if (/^---endtable---$/i.test(line)) {
      inTable = false;
      continue;
    }
    if (!line || inTable) continue;
    out.push(line);
  }
  return out;
}

function dateRowsOf(section) {
  const rows = [];
  const isTable = /\|\s*table\s*$/i.test(String(section.header || ""));
  const lines = bodyLines(section);
  lines.forEach((line, i) => {
    if (isTable) {
      if (i === 0 || !line.includes(",")) return;
      const [label, ...rest] = line.split(",");
      if (clean(label)) rows.push({ label: clean(label), value: clean(rest.join(",")), line });
      return;
    }
    const stripped = line.replace(RICH_TAG_RE, "").trim();
    const m = stripped.match(ROW_RE);
    if (!m || !clean(m[1])) return;
    rows.push({ label: clean(m[1]), value: clean(m[2]), line });
  });
  return rows;
}

function linkRowsOf(section) {
  const rows = [];
  for (const line of bodyLines(section)) {
    const stripped = line.replace(RICH_TAG_RE, "").trim();
    const eq = stripped.indexOf("=");
    if (eq > 0) {
      const left = stripped.slice(0, eq);
      const label = clean(left.split("|")[0]);
      if (!label) continue;
      const right = stripped.slice(eq + 1).split("|")[0];
      rows.push({ label, url: clean(right), line });
      continue;
    }
    const m = stripped.match(ROW_RE);
    if (m && clean(m[1]) && isEmptyValue(m[2])) rows.push({ label: clean(m[1]), url: "", line, written: "row" });
  }
  return rows;
}

/** Structured representation: Important Dates rows and Important Links rows of the text. */
function structuredFields(text) {
  const dates = [];
  const links = [];
  for (const section of parseDraftSections(String(text || "")).sections) {
    const kind = sectionKind(section);
    if (kind === "dates") for (const r of dateRowsOf(section)) dates.push({ section: section.title, ...r, stage: stageOfLabel(r.label) });
    if (kind === "links") for (const r of linkRowsOf(section)) links.push({ section: section.title, ...r, stage: stageOfLabel(r.label) });
  }
  return { dates, links };
}

function block(code, message, extra = {}) {
  return { code, message, ...extra };
}

/** Date/link requirement of the stage that owns a row. Null when the row is not a stage field. */
function stageFieldRequirement(stageType, kind, currentRule, rules) {
  if (!stageType) return null;
  const stageRule = currentRule && stageType === currentRule.eventType ? currentRule : stageContentRule(stageType, rules);
  return kind === "link" ? stageRule.link : stageRule.date;
}

/** An empty stage date/link blocks only when that stage's rule says the field is required. */
function optionalStageEmpty(stageType, kind, currentRule, rules) {
  return stageFieldRequirement(stageType, kind, currentRule, rules) === OPTIONAL;
}

/** Findings of one text representation. */
function evaluateOne(text, rule, rules) {
  const blocks = [];
  const fields = structuredFields(text);
  const label = (r) => `${r.section}: ${r.label}`;

  // Punctuation-only values ("-", "…") count as empty only on the stage's own rows, so rows of the
  // existing page that were published that way are not judged by this update.
  const ownRow = (r) => Boolean(rule && r.stage && r.stage === rule.eventType);
  const emptyFor = (r, value) => (ownRow(r) ? isEmptyValue(value) : isBlankValue(value));
  for (const r of fields.dates) {
    if (optionalStageEmpty(r.stage, "date", rule, rules)) continue;
    if (emptyFor(r, r.value))
      blocks.push(block("placeholder_row", `${label(r)} has no value`, { section: r.section, label: r.label, kind: "row", stage: r.stage }));
  }
  for (const r of fields.links) {
    if (emptyFor(r, r.url)) {
      if (optionalStageEmpty(r.stage, "link", rule, rules)) continue;
      blocks.push(block("placeholder_link", `${label(r)} (link without URL)`, { section: r.section, label: r.label, kind: "link", stage: r.stage }));
    } else if (ownRow(r) && !isUrlValue(r.url))
      blocks.push(block("stage_link_invalid", `${label(r)} is not a link (${r.url.slice(0, 60)})`, { section: r.section, label: r.label, kind: "link", stage: r.stage }));
  }
  for (const p of unfilledPlaceholders(String(text || ""))) {
    if (optionalStageEmpty(stageOfLabel(p.label), p.kind === "link" ? "link" : "date", rule, rules)) continue;
    blocks.push(block(p.kind === "link" ? "placeholder_link" : "placeholder_row", `${p.title}: ${p.label}${p.kind === "link" ? " (link without URL)" : " has no value"}`, { section: p.title, label: p.label, kind: p.kind }));
  }

  if (rule && rule.eventType && STAGE_LABELS[rule.eventType]) {
    const stageDates = fields.dates.filter((r) => r.stage === rule.eventType);
    const filled = stageDates.filter((r) => !isEmptyValue(r.value));
    const valid = filled.filter((r) => isDateLikeValue(r.value));
    for (const r of filled.filter((x) => !isDateLikeValue(x.value)))
      blocks.push(block("stage_date_invalid", `${label(r)} "${r.value.slice(0, 60)}" is not a date`, { section: r.section, label: r.label, kind: "row", stage: r.stage }));
    if (rule.date === REQUIRED && !valid.length && !filled.length && !stageDates.length)
      blocks.push(block("stage_date_missing", `Important Dates has no ${stageTitle(rule.eventType)} row`, { kind: "row", stage: rule.eventType, label: stageTitle(rule.eventType) }));
    const stageLinks = fields.links.filter((r) => r.stage === rule.eventType);
    if (rule.link === REQUIRED && !stageLinks.some((r) => isUrlValue(r.url)) && !stageLinks.length)
      blocks.push(block("stage_link_missing", `Important Links has no ${stageTitle(rule.eventType)} link`, { kind: "link", stage: rule.eventType, label: stageTitle(rule.eventType) }));
  }
  return { blocks, fields };
}

function stageTitle(type) {
  const t = String(type || "");
  return t === "dv" ? "Document Verification" : t.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function blockKey(b) {
  return `${b.code}|${dateFactLabels.labelKey(b.section || "")}|${dateFactLabels.labelKey(b.label || "")}`;
}

/**
 * @param {{
 *   eventType?: string|null,
 *   texts: Array<{ source: string, text: string|null|undefined }>,
 *   stageRequired?: boolean,   false: only empty / malformed rows (the text is not the whole page)
 *   rules?: object|string      rule overrides (tests); defaults to the environment
 * }} input
 * @returns {{ ok: boolean, httpStatus?: number, code?: string, message?: string, blocks: object[],
 *            placeholders: object[], rule: object|null, sources: Record<string, string[]> }}
 */
function evaluateStageContent({ eventType = null, texts = [], stageRequired = true, rules } = {}) {
  const type = eventType ? normalizeEventType(eventType) : null;
  const ruleSource = rules === undefined ? process.env.RECRUITMENT_STAGE_CONTENT_RULES : rules;
  const rule = type ? stageContentRule(type, ruleSource) : null;
  const effectiveRule = rule && stageRequired ? rule : rule ? { ...rule, date: OPTIONAL, link: OPTIONAL } : null;
  const merged = new Map();
  const sources = {};
  for (const entry of texts) {
    if (!entry || entry.text == null) continue;
    const { blocks } = evaluateOne(entry.text, effectiveRule, ruleSource);
    sources[entry.source] = [];
    for (const b of blocks) {
      const key = blockKey(b);
      sources[entry.source].push(key);
      if (!merged.has(key)) merged.set(key, { ...b, foundIn: [entry.source] });
      else if (!merged.get(key).foundIn.includes(entry.source)) merged.get(key).foundIn.push(entry.source);
    }
  }
  const blocks = [...merged.values()];
  const placeholders = blocks
    .filter((b) => b.code === "placeholder_row" || b.code === "placeholder_link")
    .map((b) => ({ title: b.section, label: b.label, kind: b.kind }));
  if (!blocks.length) return { ok: true, blocks: [], placeholders: [], rule, sources };
  const code = placeholders.length ? "combined_update_placeholders" : "stage_required_field_missing";
  const list = blocks.slice(0, 8).map((b) => b.message).join(", ");
  return {
    ok: false,
    httpStatus: 409,
    code,
    message: `Publishing is blocked: the ${type ? `${stageTitle(type)} ` : ""}update has empty or missing stage fields — ${list}${blocks.length > 8 ? " …" : ""}. Fill them from the official notice or delete the empty row${rule && rule.date === REQUIRED && stageRequired ? ` (the ${stageTitle(type)} date row is mandatory)` : ""}. Nothing was published.`,
    blocks,
    placeholders,
    rule,
    sources
  };
}

module.exports = {
  DEFAULT_STAGE_CONTENT_RULES,
  STAGE_LABELS,
  stageContentRule,
  stageOfLabel,
  structuredFields,
  isDateLikeValue,
  isBlankValue,
  isEmptyValue,
  isUrlValue,
  evaluateStageContent
};
