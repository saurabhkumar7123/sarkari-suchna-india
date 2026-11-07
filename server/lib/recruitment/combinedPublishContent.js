"use strict";

/**
 * Manual Publish content for a Recruitment-bound Generator draft that updates the
 * Recruitment's existing canonical public page.
 *
 * Existing page = merge base; draft = pending update. Uses the same merge as
 * Combined Preview (/api/preview-page) so the published page equals what the
 * admin reviewed. Never applies to create mode, update-only drafts, or plain
 * page edits (no draft).
 * Important Dates conflicts (dateConflicts.js) keep both rows until a reviewer's recorded
 * decision removes the rejected one; `dateConflictGate.allowed` is false while any is open.
 * The merge runs with the draft's bound event type, and its field classifications form the
 * Change Proposal (current → proposed per field); `linkGate.allowed` is false while one link
 * label carries two different URLs without a recorded reviewer decision (linkConflicts.js).
 */

const {
  resolveCombinedPreviewText,
  diffPublisherSections,
  editorLooksFullyMerged
} = require("./preparationPipeline/updateMergeContext");
const { FIELD_ACTIONS, parsePublisherDocument } = require("./preparationPipeline/structuredNormalizeMerge");
const { normalizeSlug } = require("./canonicalPublicPage");
const { analyzeCombinedDates } = require("./dateConflicts");
const { analyzeLinkConflicts } = require("./linkConflicts");

/** [controller field, pages column] kept from the existing page when the draft leaves them blank. */
const PRESERVED_PAGE_FIELDS = Object.freeze([
  ["postName", "post_name"],
  ["totalPosts", "total_posts"],
  ["advertisementNo", "advertisement_no"],
  ["category", "category"],
  ["qualification", "qualification"],
  ["state", "state"],
  ["department", "department"]
]);

const PROPOSAL_TEXT_MAX = 400;

function isBlank(value) {
  return value == null || String(value).trim() === "";
}

function clip(value) {
  const s = value == null ? "" : String(value).trim();
  return s.length > PROPOSAL_TEXT_MAX ? `${s.slice(0, PROPOSAL_TEXT_MAX - 1)}…` : s;
}

function draftPayloadOf(draftRow) {
  return draftRow && draftRow.payload && typeof draftRow.payload === "object" ? draftRow.payload : {};
}

/** Same recruitment resolution the Generator draft loader uses (column, then mergeContext). */
function resolveDraftRecruitmentId(draftRow) {
  if (!draftRow) return null;
  const payload = draftPayloadOf(draftRow);
  const raw =
    draftRow.recruitment_id != null
      ? draftRow.recruitment_id
      : payload.mergeContext && payload.mergeContext.recruitment
        ? payload.mergeContext.recruitment.id
        : null;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Field-level Change Proposal from the merge classifications. A draft that already holds the full
 * page (merge applied, or every published section present) is an explicit full-page edit: no
 * field merge ran, so only the section diff describes it.
 */
function buildChangeProposal({ existingText, combinedText, classifications, fullPageEdit, eventType }) {
  const sectionDiff = diffPublisherSections(existingText, combinedText);
  if (fullPageEdit) {
    return {
      version: 1,
      eventType: eventType || null,
      mode: "full_page_edit",
      sections: [
        ...sectionDiff.added.map((title) => ({ title, change: "add" })),
        ...sectionDiff.modified.map((title) => ({ title, change: "replace" }))
      ],
      fields: [],
      notMerged: [],
      linkGate: { allowed: true, conflicts: [] }
    };
  }
  const existing = parsePublisherDocument(existingText);
  const combined = parsePublisherDocument(combinedText);
  const sections = [];
  const fields = [];
  const notMerged = [];
  for (const c of classifications || []) {
    if (!c || c.scope !== "section") continue;
    if (c.reason === "stage_section_not_added_rows_merged") {
      sections.push({ identity: c.identity, title: c.title, change: "merged_into_existing_sections", movedTo: c.movedTo, droppedPlaceholders: c.droppedPlaceholders || 0 });
      continue;
    }
    if (c.action === FIELD_ACTIONS.ADD) {
      sections.push({ identity: c.identity, title: c.title, change: "add", proposed: clip(combined.map.get(c.identity) && combined.map.get(c.identity).body) });
      continue;
    }
    if (c.action === FIELD_ACTIONS.UPDATE && !Array.isArray(c.fields)) {
      sections.push({
        identity: c.identity,
        title: c.title,
        change: "replace",
        current: clip(existing.map.get(c.identity) && existing.map.get(c.identity).body),
        proposed: clip(combined.map.get(c.identity) && combined.map.get(c.identity).body)
      });
      continue;
    }
    if (c.action === FIELD_ACTIONS.KEEP && c.reason === "update_value_not_extracted") {
      notMerged.push({ section: c.title, label: null, value: null });
      continue;
    }
    for (const f of c.fields || []) {
      const base = { section: c.title, label: f.label || null };
      if (f.action === FIELD_ACTIONS.ADD) fields.push({ ...base, change: "add", proposed: clip(f.value) });
      else if (f.action === FIELD_ACTIONS.UPDATE) fields.push({ ...base, change: "modify", current: clip(f.previousValue), proposed: clip(f.value) });
      else if (f.action === FIELD_ACTIONS.CONFLICT)
        fields.push({
          ...base,
          change: "conflict",
          current: (f.conflictsWith || []).map((x) => clip(x.value)).join(" | ") || clip(f.previousValue),
          proposed: clip(f.value),
          reason: f.reason || null,
          needsReview: true
        });
      else if (f.action === FIELD_ACTIONS.KEEP && f.reason === "update_value_not_extracted") notMerged.push({ ...base, value: clip(f.value) });
    }
  }
  const linkConflicts = fields.filter((f) => f.change === "conflict" && f.reason === "same_label_different_url");
  return {
    version: 1,
    eventType: eventType || null,
    mode: "field_merge",
    sections,
    fields,
    notMerged,
    linkGate: { allowed: linkConflicts.length === 0, conflicts: linkConflicts }
  };
}

/**
 * Existing page + update draft text, merged exactly as Combined Preview and Manual Publish do.
 * @param {{ existingText: string, updateText: string, mergeApplied?: boolean, eventType?: string|null }} input
 * @returns {{ text: string, changeProposal: object }}
 */
function combineForUpdate({ existingText, updateText, mergeApplied = false, eventType = null }) {
  const classifications = [];
  const text = resolveCombinedPreviewText(existingText, updateText, {
    mergeAlreadyApplied: mergeApplied === true,
    eventType: eventType || null,
    collectClassifications: classifications
  });
  const fullPageEdit =
    mergeApplied === true ||
    (String(existingText || "").trim() !== "" && String(updateText || "").trim() !== "" && editorLooksFullyMerged(existingText, updateText));
  return {
    text,
    changeProposal: buildChangeProposal({ existingText, combinedText: text, classifications, fullPageEdit, eventType })
  };
}

/**
 * @param {{
 *   draftRow?: object|null,
 *   recruitmentId?: number|null,
 *   eventType?: string|null   type of the draft's bound recruitment event (null when none)
 *   resolution?: { status: string, page?: { id: number, slug: string }|null }|null,
 *   oldSlug?: string|null,
 *   existingPage?: object|null,
 *   text: string,
 *   fields?: Record<string, any>,
 *   formDates?: { lastDate?: string|null }   Generator form date fields, checked against accepted dates
 * }} input
 */
function resolveCombinedPublishContent(input = {}) {
  const text = String(input.text || "");
  const fields = { ...(input.fields || {}) };
  const skip = (reason) => ({ applied: false, reason, text, fields, preservedFields: [] });

  const draftRow = input.draftRow || null;
  if (!draftRow) return skip("no_draft");
  if (String(draftRow.status || "draft") !== "draft") return skip("draft_not_open");

  const slug = normalizeSlug(input.oldSlug);
  if (!slug) return skip("create_mode");

  const recruitmentId = Number(input.recruitmentId);
  if (!Number.isInteger(recruitmentId) || recruitmentId <= 0) return skip("update_only_draft");

  const resolution = input.resolution || null;
  if (
    !resolution ||
    resolution.status !== "unique" ||
    !resolution.page ||
    normalizeSlug(resolution.page.slug) !== slug
  ) {
    return skip("not_recruitment_canonical_page");
  }

  const existingPage = input.existingPage || null;
  if (!existingPage || Number(existingPage.id) !== Number(resolution.page.id)) {
    return skip("canonical_page_row_missing");
  }
  const existingText = existingPage.raw_text != null ? String(existingPage.raw_text) : "";
  if (!existingText.trim()) return skip("existing_page_empty");

  const payload = draftPayloadOf(draftRow);
  const combined = combineForUpdate({
    existingText,
    updateText: text,
    mergeApplied: payload.mergeApplied === true,
    eventType: input.eventType || null
  });
  const scope = { recruitmentId, pageId: Number(existingPage.id) };
  const dates = analyzeCombinedDates({
    existingText,
    combinedText: combined.text,
    updateText: text,
    resolutions: payload.dateConflictResolutions,
    invalidations: payload.dateConflictInvalidations,
    formDates: input.formDates || null,
    scope
  });
  const links = analyzeLinkConflicts({
    text: dates.text,
    changeProposal: combined.changeProposal,
    existingText,
    updateText: text,
    resolutions: payload.linkConflictResolutions,
    scope
  });
  const mergedText = links.text;

  const preservedFields = [];
  for (const [key, column] of PRESERVED_PAGE_FIELDS) {
    if (isBlank(fields[key]) && !isBlank(existingPage[column])) {
      fields[key] = String(existingPage[column]);
      preservedFields.push(column);
    }
  }

  return {
    applied: true,
    reason: "existing_page_plus_update",
    text: mergedText,
    fields,
    preservedFields,
    sectionDiff: diffPublisherSections(existingText, mergedText),
    canonicalPageId: Number(existingPage.id),
    canonicalSlug: slug,
    dateConflicts: dates.conflicts,
    dateConflictGate: dates.gate,
    removedDateRows: dates.removedRows,
    removedLinkRows: links.removedRows,
    changeProposal: { ...combined.changeProposal, linkGate: links.gate },
    linkGate: links.gate
  };
}

module.exports = {
  PRESERVED_PAGE_FIELDS,
  resolveDraftRecruitmentId,
  buildChangeProposal,
  combineForUpdate,
  resolveCombinedPublishContent
};
