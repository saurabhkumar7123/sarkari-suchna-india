"use strict";

/**
 * Package 4C — Recruitment ↔ Generator draft binding (read side).
 *
 * A draft is linked to a recruitment only in the Generator or in Draft Review (Template Builder),
 * where the one-draft-per-recruitment guard applies. This service only reads the binding.
 */

const generatorDraftRepository = require("../repositories/generatorDraft.repository");
const recruitmentRepository = require("../repositories/recruitment.repository");
const editorialReviewRepository = require("../repositories/editorialReview.repository");
const {
  WORKFLOW_STATES,
  deriveBindingStatus,
  bindingStatusLabel,
  workflowStateLabel,
  normalizeState
} = require("../lib/recruitment/editorialWorkflow");
const { isGeneratorDraftsEnabled } = require("../config/generatorDrafts");

function assertDraftsEnabled() {
  if (!isGeneratorDraftsEnabled()) {
    const err = new Error("Generator drafts are disabled (GENERATOR_DRAFTS_ENABLED=0)");
    err.statusCode = 503;
    throw err;
  }
}

async function assertTablesReady() {
  const ok = await generatorDraftRepository.tableExists();
  if (!ok) {
    const err = new Error(
      "generator_drafts table is missing. Run db/migrations/2026-06-27-generator-drafts.sql"
    );
    err.statusCode = 503;
    throw err;
  }
  const linkage = await generatorDraftRepository.linkageColumnsExist();
  if (!linkage) {
    const err = new Error(
      "generator_drafts recruitment linkage columns are missing. Run db/migrations/2026-07-13-add-generator-drafts-recruitment-linkage.sql"
    );
    err.statusCode = 503;
    throw err;
  }
}

/** Digits only: "90 OR 1=1" or "12abc" is refused, never read as 90 / 12. */
function parsePositiveId(value, fieldName) {
  const raw = String(value == null ? "" : value).trim();
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) {
    const err = new Error(`Invalid ${fieldName}`);
    err.statusCode = 400;
    throw err;
  }
  return id;
}

async function assertRecruitment(recruitmentId) {
  const recruitment = await recruitmentRepository.getRecruitmentById(recruitmentId);
  if (!recruitment) {
    const err = new Error("Recruitment not found");
    err.statusCode = 404;
    throw err;
  }
  return recruitment;
}

function summarizeDraft(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    title: row.title,
    slugHint: row.slug_hint || null,
    status: row.status,
    recruitmentId: row.recruitment_id != null ? Number(row.recruitment_id) : null,
    recruitmentEventId: row.recruitment_event_id != null ? Number(row.recruitment_event_id) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function getBinding(recruitmentId) {
  assertDraftsEnabled();
  await assertTablesReady();
  const id = parsePositiveId(recruitmentId, "recruitment id");
  const recruitment = await assertRecruitment(id);
  const drafts = await generatorDraftRepository.listDraftsByRecruitmentId({
    recruitment_id: id,
    limit: 50
  });
  let review = editorialReviewRepository.getReviewByRecruitmentId(id);
  if (!review) {
    review = {
      recruitmentId: id,
      draftId: drafts[0] ? Number(drafts[0].id) : null,
      workflowState: drafts.length
        ? WORKFLOW_STATES.DRAFT_ATTACHED
        : WORKFLOW_STATES.DRAFT_CREATED,
      notes: [],
      decisionHistory: [],
      createdAt: null,
      updatedAt: null,
      updatedBy: null
    };
  } else if (drafts.length === 0 && review.draftId) {
    review = editorialReviewRepository.upsertReview(id, {
      draftId: null,
      workflowState: WORKFLOW_STATES.DRAFT_CREATED
    });
  } else if (
    review.draftId &&
    !drafts.some((d) => Number(d.id) === Number(review.draftId)) &&
    drafts[0]
  ) {
    review = editorialReviewRepository.upsertReview(id, {
      draftId: Number(drafts[0].id)
    });
  }

  const workflowState =
    normalizeState(review.workflowState) ||
    (drafts.length ? WORKFLOW_STATES.DRAFT_ATTACHED : WORKFLOW_STATES.DRAFT_CREATED);
  const bindingStatus = deriveBindingStatus({
    draftCount: drafts.length,
    workflowState
  });
  const primaryDraft =
    drafts.find((d) => Number(d.id) === Number(review.draftId)) || drafts[0] || null;

  return {
    recruitment: {
      id: recruitment.id,
      title: recruitment.title,
      slug: recruitment.slug,
      department: recruitment.department,
      lifecycle_state: recruitment.lifecycle_state
    },
    drafts: drafts.map(summarizeDraft),
    primaryDraftId: primaryDraft ? Number(primaryDraft.id) : null,
    bindingStatus,
    bindingStatusLabel: bindingStatusLabel(bindingStatus),
    workflowState,
    workflowStateLabel: workflowStateLabel(workflowState),
    review: {
      draftId: review.draftId,
      updatedAt: review.updatedAt,
      updatedBy: review.updatedBy,
      notesCount: Array.isArray(review.notes) ? review.notes.length : 0,
      decisionCount: Array.isArray(review.decisionHistory)
        ? review.decisionHistory.length
        : 0
    }
  };
}

async function listAvailableDrafts(query = {}) {
  assertDraftsEnabled();
  await assertTablesReady();
  const rows = await generatorDraftRepository.listUnboundDrafts({ limit: query.limit });
  return rows.map(summarizeDraft);
}

module.exports = {
  getBinding,
  listAvailableDrafts,
  summarizeDraft
};
