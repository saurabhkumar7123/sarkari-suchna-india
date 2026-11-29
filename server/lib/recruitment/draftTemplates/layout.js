"use strict";

/**
 * Draft template ↔ Generator draft text ("[Section: Title]" blocks).
 *
 * Deterministic, additive operations only:
 *   - order mode: existing sections are re-ordered into the template order; sections the
 *     template does not know are kept (after the template sections), never dropped;
 *   - stage mode: existing order is kept; the stage's missing sections are inserted next to
 *     their template neighbour and missing rows are appended as empty "Label :" rows.
 * A row is "missing" only when no existing row has the same label or names the same
 * lifecycle date fact (dateFactLabels.js), so "Admit Card Date" and "Answer Key Date" never
 * replace each other and no existing value is ever changed. Section bodies are never
 * rewritten; nothing is invented (added rows and sections are empty for a person to fill).
 */

const dateFactLabels = require("../dateFactLabels");
const { sectionIdentityKey, dateComparable } = require("../preparationPipeline/structuredNormalizeMerge");
const { SECTION_TITLES } = require("../draftPresentation/sectionPlan");
const { ROW_TYPES } = require("./definition");

const HEADER_RE = /^\s*\[\s*section\s*:\s*(.*?)\]\s*$/i;
const KV_ROW_RE = /^([^:[\]=\r\n]{1,160}?)\s*:(?!\/\/)\s*(.*)$/;
const LINK_ROW_RE = /^([^=\r\n]{1,160}?)\s*=\s*(\S.*)?$/;

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

function trimBlankLines(lines) {
  let a = 0;
  let b = lines.length;
  while (a < b && !lines[a].trim()) a += 1;
  while (b > a && !lines[b - 1].trim()) b -= 1;
  return lines.slice(a, b);
}

/** @returns {{ preamble: string, sections: Array<{ title: string, header: string, body: string, identity: string }> }} */
function parseDraftSections(text) {
  const lines = String(text || "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const pre = [];
  const sections = [];
  let current = null;
  for (const line of lines) {
    const m = line.match(HEADER_RE);
    if (m) {
      if (current) sections.push(current);
      const header = m[1].trim();
      const title = header.replace(/\|\s*table\s*$/i, "").trim();
      current = { title, header, lines: [] };
      continue;
    }
    (current ? current.lines : pre).push(line);
  }
  if (current) sections.push(current);
  return {
    preamble: trimBlankLines(pre).join("\n"),
    sections: sections.map((sec) => ({
      title: sec.title,
      header: sec.header,
      body: trimBlankLines(sec.lines).join("\n"),
      identity: sectionIdentityKey(sec.title)
    }))
  };
}

function serializeDraftSections(preamble, sections) {
  const blocks = sections.map((sec) => (sec.body ? `[Section: ${sec.header}]\n${sec.body}` : `[Section: ${sec.header}]`));
  const out = [preamble, ...blocks].filter((b) => b && b.trim()).join("\n\n");
  return out ? `${out}\n` : "";
}

/* ------------------------------------------------------------------ */
/* Rows                                                                */
/* ------------------------------------------------------------------ */

function kvRows(body) {
  const lines = String(body || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const rows = [];
  for (const line of lines) {
    const m = line.match(KV_ROW_RE);
    if (!m) return null;
    rows.push({ label: m[1].trim(), value: m[2].trim() });
  }
  return rows;
}

function linkRows(body) {
  return String(body || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.match(LINK_ROW_RE))
    .filter(Boolean)
    .map((m) => ({ label: m[1].split("|")[0].trim(), url: (m[2] || "").trim() }));
}

/** Same row: same label, or both labels name the same lifecycle date fact. */
function sameRow(a, b) {
  const ka = dateFactLabels.labelKey(a);
  const kb = dateFactLabels.labelKey(b);
  if (ka === kb) return true;
  const fa = dateFactLabels.dateFactForLabel(a);
  return Boolean(fa) && fa === dateFactLabels.dateFactForLabel(b);
}

/* ------------------------------------------------------------------ */
/* Matching                                                            */
/* ------------------------------------------------------------------ */

function secondaryKeys(section) {
  const keys = new Set([sectionIdentityKey(section.id.replace(/_/g, " "))]);
  if (section.binding && SECTION_TITLES[section.binding]) keys.add(sectionIdentityKey(SECTION_TITLES[section.binding]));
  keys.delete(sectionIdentityKey(section.title));
  return [...keys];
}

/**
 * Template section → existing section index. Title identity first, then id / fact-source
 * identity; every existing section is used once.
 * @returns {Map<string, number>} template section id → index in `existing`
 */
function matchSections(definitionSections, existing) {
  const used = new Set();
  const out = new Map();
  const claim = (tpl, keyOf) => {
    if (out.has(tpl.id)) return;
    const idx = existing.findIndex((e, i) => !used.has(i) && keyOf(e));
    if (idx >= 0) {
      used.add(idx);
      out.set(tpl.id, idx);
    }
  };
  for (const tpl of definitionSections) {
    const primary = sectionIdentityKey(tpl.title);
    claim(tpl, (e) => e.identity === primary);
  }
  for (const tpl of definitionSections) {
    const keys = secondaryKeys(tpl);
    if (keys.length) claim(tpl, (e) => keys.includes(e.identity));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Skeletons                                                           */
/* ------------------------------------------------------------------ */

function formatFaqPairs(pairs, { blankAnswer = false } = {}) {
  const list = Array.isArray(pairs) ? pairs.filter((p) => p && (String(p.q || "").trim() || String(p.a || "").trim())) : [];
  if (!list.length) return blankAnswer ? "Q: \nA: " : "";
  return list
    .map((p) => {
      const q = String(p.q || "").trim();
      const a = blankAnswer ? "" : String(p.a || "").trim();
      return `Q: ${q}${a || blankAnswer ? `\nA: ${a}` : ""}`;
    })
    .join("\n");
}

/** Body text a person fills in: empty rows only. Non-row types start empty (the editor shows typed blocks). */
function skeletonBody(section) {
  if (ROW_TYPES.has(section.type)) return section.rows.map((r) => `${r} :`).join("\n");
  if (section.type === "faq") return formatFaqPairs(section.pairs, { blankAnswer: false });
  return "";
}

function previewBody(section) {
  switch (section.type) {
    case "paragraph":
      return section.hint || "Paragraph text from the official notice.";
    case "key_value":
    case "age_limit":
    case "short_information":
      return section.rows.length ? section.rows.map((r) => `${r} : …`).join("\n") : "Label : …";
    case "list":
      return ["[list]", ...(section.ordered ? ["1. …", "2. …"] : ["…", "…"]), "[/list]"].join("\n");
    case "table":
      return ["---table---", section.columns.join(","), section.columns.map(() => "…").join(","), "---endtable---"].join("\n");
    case "links":
      return (section.rows.length ? section.rows : ["Official Link"]).map((r) => `${r}=https://example.com/`).join("\n");
    case "faq": {
      const sample = formatFaqPairs(section.pairs);
      return (
        sample ||
        "Q: What is the last date for online application?\nA: The last date for online application Form is …"
      );
    }
    case "subsections":
      return section.children
        .filter((c) => c.enabled)
        .map((c) => `[b]${c.title}[/b]\n${previewBody(c)}`)
        .join("\n");
    default:
      return "";
  }
}

/** Placeholder text for the template preview (never saved into a draft). */
function buildPreviewText(definition) {
  const sections = definition.sections.filter((sec) => sec.enabled).map((sec) => ({ header: sec.title, body: previewBody(sec) }));
  return serializeDraftSections("", sections);
}

/** Empty skeleton text for a brand-new draft. */
function buildSkeletonText(definition, { includeOptional = false } = {}) {
  const sections = definition.sections
    .filter((sec) => sec.enabled && (includeOptional || !sec.optional))
    .map((sec) => ({ header: sec.title, body: skeletonBody(sec) }));
  return serializeDraftSections("", sections);
}

/* ------------------------------------------------------------------ */
/* Apply                                                               */
/* ------------------------------------------------------------------ */

function addMissingRows(tpl, existingSection, report) {
  if (ROW_TYPES.has(tpl.type)) {
    const rows = kvRows(existingSection.body);
    if (rows === null) {
      if (tpl.rows.length) report.skippedRows.push({ sectionId: tpl.id, title: existingSection.title, reason: "section_has_other_content", labels: tpl.rows.slice() });
      return existingSection;
    }
    const missing = tpl.rows.filter((label) => !rows.some((r) => sameRow(r.label, label)));
    if (!missing.length) return existingSection;
    report.addedRows.push({ sectionId: tpl.id, title: existingSection.title, labels: missing });
    const body = [existingSection.body, ...missing.map((l) => `${l} :`)].filter((x) => x && x.trim()).join("\n");
    return { ...existingSection, body };
  }
  if (tpl.type === "links" && existingSection.body.trim()) {
    const rows = linkRows(existingSection.body);
    const missing = tpl.rows.filter((label) => !rows.some((r) => dateFactLabels.labelKey(r.label) === dateFactLabels.labelKey(label)));
    if (missing.length) report.missingLinks.push({ sectionId: tpl.id, title: existingSection.title, labels: missing });
  }
  return existingSection;
}

function newReport(mode, definition) {
  return {
    mode,
    stage: definition.stage,
    matched: [],
    added: [],
    addedRows: [],
    missingLinks: [],
    skippedRows: [],
    emptyMatched: [],
    optionalAvailable: [],
    kept: []
  };
}

function addedEntry(tpl) {
  return { sectionId: tpl.id, title: tpl.title, type: tpl.type };
}

/**
 * @param {object} definition validated draft template definition
 * @param {string} text current draft text
 * @param {{ mode?: "order"|"stage", addRows?: boolean, includeOptional?: string[] }} [options]
 *   includeOptional: ids of optional sections the person chose to add
 * @returns {{ text: string, report: object }}
 */
function applyTemplateLayout(definition, text, options = {}) {
  const mode = options.mode === "stage" ? "stage" : "order";
  const addRows = options.addRows !== false;
  const chosenOptional = new Set(Array.isArray(options.includeOptional) ? options.includeOptional : []);
  const parsed = parseDraftSections(text);
  const existing = parsed.sections;
  const report = newReport(mode, definition);
  const matches = matchSections(definition.sections, existing);
  const wanted = (tpl) => tpl.enabled && (!tpl.optional || chosenOptional.has(tpl.id));

  const resolved = new Map();
  for (const tpl of definition.sections) {
    if (!matches.has(tpl.id)) continue;
    const idx = matches.get(tpl.id);
    let sec = existing[idx];
    report.matched.push({ sectionId: tpl.id, title: tpl.title, existingTitle: sec.title, enabled: tpl.enabled });
    if (!tpl.enabled) {
      report.kept.push({ title: sec.title, reason: "disabled_in_template" });
    } else {
      if (addRows) sec = addMissingRows(tpl, sec, report);
      if (!sec.body.trim()) report.emptyMatched.push({ ...addedEntry(tpl), title: sec.title });
    }
    resolved.set(idx, sec);
  }
  for (const tpl of definition.sections) {
    if (!matches.has(tpl.id) && tpl.enabled && tpl.optional && !chosenOptional.has(tpl.id)) report.optionalAvailable.push(addedEntry(tpl));
  }
  const skeleton = (tpl) => {
    report.added.push(addedEntry(tpl));
    return { title: tpl.title, header: tpl.title, body: addRows ? skeletonBody(tpl) : "", identity: sectionIdentityKey(tpl.title), fromTemplate: tpl.id };
  };

  let out;
  if (mode === "order") {
    out = [];
    for (const tpl of definition.sections) {
      if (matches.has(tpl.id)) out.push(resolved.get(matches.get(tpl.id)));
      else if (wanted(tpl)) out.push(skeleton(tpl));
    }
    const matchedIdx = new Set(matches.values());
    existing.forEach((sec, i) => {
      if (matchedIdx.has(i)) return;
      report.kept.push({ title: sec.title, reason: "not_in_template" });
      out.push(sec);
    });
  } else {
    out = existing.map((sec, i) => resolved.get(i) || sec);
    const positionOf = (tplId) => out.findIndex((sec) => sec.fromTemplate === tplId || (matches.has(tplId) && sec === resolved.get(matches.get(tplId))));
    definition.sections.forEach((tpl, ti) => {
      if (matches.has(tpl.id) || !wanted(tpl)) return;
      let at = -1;
      for (let k = ti - 1; k >= 0 && at < 0; k -= 1) at = positionOf(definition.sections[k].id);
      const insertAt = at >= 0 ? at + 1 : 0;
      out.splice(insertAt, 0, skeleton(tpl));
    });
  }
  return { text: serializeDraftSections(parsed.preamble, out), report };
}

/* ------------------------------------------------------------------ */
/* Checks                                                              */
/* ------------------------------------------------------------------ */

/**
 * Important Dates rows that name the same lifecycle date fact (or repeat the same label) with
 * different values — both kept by a stage merge until a person removes the wrong one.
 * @returns {Array<{ fact: string, title: string, rows: Array<{label: string, value: string}> }>}
 */
function internalDateConflicts(text) {
  const out = [];
  for (const sec of parseDraftSections(text).sections) {
    if (sec.identity !== "important_dates") continue;
    const groups = new Map();
    for (const line of sec.body.split("\n")) {
      const m = line.trim().match(KV_ROW_RE);
      if (!m || !m[2].trim()) continue;
      const label = m[1].trim();
      const fact = dateFactLabels.dateFactForLabel(label);
      const key = fact ? `fact:${fact}` : `label:${dateFactLabels.labelKey(label)}`;
      if (!groups.has(key)) groups.set(key, { fact: fact || dateFactLabels.labelKey(label), title: fact ? dateFactLabels.factTitle(fact) : label, rows: [] });
      groups.get(key).rows.push({ label, value: m[2].trim() });
    }
    for (const g of groups.values()) {
      const values = new Set(g.rows.map((r) => dateComparable(r.value)));
      if (values.size > 1) out.push(g);
    }
  }
  return out;
}

/**
 * Puts back the empty sections of `baseText` that a merge dropped (the structured merge skips
 * empty bodies), each after its nearest preceding base section, so the draft keeps its layout.
 */
function restoreEmptySections(baseText, mergedText) {
  const base = parseDraftSections(baseText).sections;
  const merged = parseDraftSections(mergedText);
  const out = merged.sections.slice();
  const has = (identity) => out.some((s) => s.identity === identity);
  base.forEach((sec, i) => {
    if (sec.body.trim() || has(sec.identity)) return;
    let at = -1;
    for (let k = i - 1; k >= 0 && at < 0; k -= 1) at = out.findIndex((s) => s.identity === base[k].identity);
    out.splice(at + 1, 0, sec);
  });
  return serializeDraftSections(merged.preamble, out);
}

/** Drops an empty "Label :" row when the same section has a filled row for that label / date fact. */
function dropFilledPlaceholders(text) {
  const parsed = parseDraftSections(text);
  const sections = parsed.sections.map((sec) => {
    const lines = sec.body.split("\n");
    const filled = lines.map((l) => l.trim().match(KV_ROW_RE)).filter((m) => m && m[2].trim()).map((m) => m[1].trim());
    if (!filled.length) return sec;
    const kept = lines.filter((l) => {
      const m = l.trim().match(KV_ROW_RE);
      return !(m && !m[2].trim() && filled.some((f) => sameRow(f, m[1].trim())));
    });
    return kept.length === lines.length ? sec : { ...sec, body: kept.join("\n") };
  });
  return serializeDraftSections(parsed.preamble, sections);
}

const EMPTY_LINK_RE = /^([^=\r\n]{1,160}?)(?:\|[^=\r\n]*)?=\s*$/;
// Placeholder rows are written "Label :" (space before the colon); prose like "as follows:" is not one.
const EMPTY_ROW_RE = /^([^:[\]=\r\n]{1,160}?)\s+:$/;

/**
 * Unfilled placeholders anywhere in the draft: "Label :" rows without a value and link rows
 * without a URL (they would publish as bare text).
 * @returns {Array<{ title: string, label: string, kind: "row"|"link" }>}
 */
function unfilledPlaceholders(text) {
  const out = [];
  for (const sec of parseDraftSections(text).sections) {
    let inTable = false;
    for (const raw of sec.body.split("\n")) {
      const line = raw.trim();
      if (/^---table---$/i.test(line)) inTable = true;
      if (/^---endtable---$/i.test(line)) {
        inTable = false;
        continue;
      }
      if (!line || inTable) continue;
      const row = line.match(EMPTY_ROW_RE);
      if (row) {
        out.push({ title: sec.title, label: row[1].trim(), kind: "row" });
        continue;
      }
      const link = line.match(EMPTY_LINK_RE);
      if (link && !line.includes(":")) out.push({ title: sec.title, label: link[1].trim(), kind: "link" });
    }
  }
  return out;
}

/** Template rows that are still empty in the draft text ("Label :" with no value). */
function emptyTemplateRows(definition, text) {
  const parsed = parseDraftSections(text).sections;
  const matches = matchSections(definition.sections, parsed);
  const out = [];
  for (const tpl of definition.sections) {
    if (!tpl.enabled || !ROW_TYPES.has(tpl.type) || !matches.has(tpl.id)) continue;
    const rows = kvRows(parsed[matches.get(tpl.id)].body) || [];
    const empty = rows.filter((r) => !r.value).map((r) => r.label);
    if (empty.length) out.push({ sectionId: tpl.id, title: tpl.title, labels: empty });
  }
  return out;
}

module.exports = {
  parseDraftSections,
  serializeDraftSections,
  matchSections,
  skeletonBody,
  buildSkeletonText,
  buildPreviewText,
  applyTemplateLayout,
  internalDateConflicts,
  dropFilledPlaceholders,
  restoreEmptySections,
  unfilledPlaceholders,
  emptyTemplateRows,
  sameRow
};
