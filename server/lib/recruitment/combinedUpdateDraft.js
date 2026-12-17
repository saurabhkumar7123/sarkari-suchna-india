"use strict";

/**
 * Combined Update Draft content: the recruitment's live canonical page + the new stage.
 *
 * The draft holds the FULL page (mergeApplied: true), so the editor, Combined Preview and Manual
 * Publish all show the complete final page and the editor can also correct older content. The
 * stage itself is added only when the notice text supplies it: rows in Important Dates /
 * Important Links, never a second copy of an existing section, and never an empty
 * "Admit Card :" / "Admit Card =" placeholder. A stage date or link that the notice does not
 * give is left out; an empty optional stage field does not block Manual Publish.
 *
 * Pure functions; no I/O.
 */

const crypto = require("crypto");
const { mergePublisherSectionText } = require("./preparationPipeline/updateMergeContext");
const { parseDraftSections, serializeDraftSections } = require("./draftTemplates/layout");
const { normalizeEventType } = require("./lifecycleSafety");

/** Row label of a stage on the canonical page (same labels as the Manual Update stub). */
const STAGE_ROW_LABEL = Object.freeze({
  admit_card: "Admit Card",
  city_intimation: "Exam City Intimation",
  answer_key: "Answer Key",
  objection: "Answer Key Objection",
  result: "Result",
  final_result: "Final Result",
  exam_date: "Exam Date",
  correction: "Corrigendum",
  dv: "Document Verification",
  medical: "Medical Examination",
  joining: "Joining"
});

const DATES_IDENTITY = "important_dates";
const LINKS_IDENTITY = "important_links";

function contentSha256(text) {
  return crypto.createHash("sha256").update(String(text == null ? "" : text), "utf8").digest("hex");
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasRowLabel(body, label, separator) {
  const re = new RegExp(`^\\s*${escapeRe(label)}\\b[^\\n${separator}]*${separator}`, "im");
  return re.test(String(body || ""));
}

function appendLine(body, line) {
  const trimmed = String(body || "").replace(/\s+$/, "");
  return trimmed ? `${trimmed}\n${line}` : line;
}

function prependLine(body, line) {
  const trimmed = String(body || "").replace(/^\s+/, "").replace(/\s+$/, "");
  return trimmed ? `${line}\n${trimmed}` : line;
}

/**
 * Add the stage's empty rows where the page keeps dates / links; creates the section (Important
 * Dates after the first section, Important Links last) only when the page has none.
 */
function addStageRows(text, eventType) {
  const label = STAGE_ROW_LABEL[normalizeEventType(eventType)];
  if (!label) return { text, addedRows: [] };
  const parsed = parseDraftSections(text);
  const sections = parsed.sections.map((s) => ({ ...s }));
  const addedRows = [];
  const want = [
    { identity: DATES_IDENTITY, title: "Important Dates", separator: ":", line: `${label} :` },
    { identity: LINKS_IDENTITY, title: "Important Links", separator: "=", line: `${label} =` }
  ];
  for (const w of want) {
    let sec = sections.find((s) => s.identity === w.identity);
    if (!sec) {
      sec = { title: w.title, header: w.title, body: "", identity: w.identity };
      if (w.identity === DATES_IDENTITY && sections.length) sections.splice(1, 0, sec);
      else sections.push(sec);
    }
    if (hasRowLabel(sec.body, label, w.separator)) continue;
    // New stage links go at the top of Important Links; date rows still append.
    sec.body = w.identity === LINKS_IDENTITY ? prependLine(sec.body, w.line) : appendLine(sec.body, w.line);
    addedRows.push({ section: sec.title, label, kind: w.identity === LINKS_IDENTITY ? "link" : "row" });
  }
  return { text: serializeDraftSections(parsed.preamble, sections).replace(/\n+$/, ""), addedRows };
}

/**
 * @param {{ existingText: string, eventType: string, updateText?: string|null }} input
 * @returns {{ text: string, addedRows: object[], mergedUpdate: boolean, baseContentSha256: string }}
 */
function buildCombinedStageDraftText({ existingText, eventType, updateText = null }) {
  const base = String(existingText || "").trim();
  const update = String(updateText || "").trim();
  const type = normalizeEventType(eventType);
  let text = base;
  let mergedUpdate = false;
  if (update) {
    text = base ? mergePublisherSectionText(base, update, { eventType: type }) : update;
    mergedUpdate = true;
  }
  // Do not invent empty stage rows. addStageRows remains for an explicit fill, never for Add Stage.
  return { text, addedRows: [], mergedUpdate, baseContentSha256: contentSha256(existingText || "") };
}

/**
 * Empty non-stage rows and links still in the content (Manual Publish refuses while any remain).
 * Same structural checks as stageContentValidation. An empty optional stage date or link does not
 * block; a value that is present and is not a date or URL still does.
 */
function evaluateCombinedDraftPlaceholders(text, { eventType = null } = {}) {
  const { evaluateStageContent } = require("./stageContentValidation");
  const out = evaluateStageContent({ eventType, texts: [{ source: "text", text: String(text || "") }], stageRequired: false });
  if (out.ok) return { ok: true, placeholders: [] };
  return { ...out, code: "combined_update_placeholders" };
}

module.exports = {
  STAGE_ROW_LABEL,
  contentSha256,
  addStageRows,
  buildCombinedStageDraftText,
  evaluateCombinedDraftPlaceholders
};
