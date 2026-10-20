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
 */

const {
  resolveCombinedPreviewText,
  diffPublisherSections
} = require("./preparationPipeline/updateMergeContext");
const { normalizeSlug } = require("./canonicalPublicPage");
const { analyzeCombinedDates } = require("./dateConflicts");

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

function isBlank(value) {
  return value == null || String(value).trim() === "";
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
 * @param {{
 *   draftRow?: object|null,
 *   recruitmentId?: number|null,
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
  const dates = analyzeCombinedDates({
    existingText,
    combinedText: resolveCombinedPreviewText(existingText, text, {
      mergeAlreadyApplied: payload.mergeApplied === true
    }),
    updateText: text,
    resolutions: payload.dateConflictResolutions,
    invalidations: payload.dateConflictInvalidations,
    formDates: input.formDates || null
  });
  const mergedText = dates.text;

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
    removedDateRows: dates.removedRows
  };
}

module.exports = {
  PRESERVED_PAGE_FIELDS,
  resolveDraftRecruitmentId,
  resolveCombinedPublishContent
};
