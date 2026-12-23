"use strict";

/**
 * Manual Publish guard on the Review Center state of a draft.
 *
 * A draft whose review item was rejected, is frozen, or still needs a recruitment match must not
 * be published around the Review Center. Content detected by monitoring (a review item linked to a
 * detected change through its `update_id` column) also needs a person's Approve decision first:
 * no person has looked at it otherwise. Approve is a precondition, never a publish authorization —
 * Manual Publish still runs every other gate and only an explicit Manual Publish writes a page.
 * Items already published are history and do not block. The review state is read fresh at publish
 * time; if it cannot be read, publishing is refused.
 */

const { isMonitoringReviewRow } = require("./contentOrigin");

const BLOCKING = Object.freeze({
  rejected: {
    code: "review_item_rejected",
    message: (id) => `Review item #${id} for this draft was rejected. A rejected item cannot be published; create a new review if it must be reconsidered.`
  },
  frozen: {
    code: "review_item_frozen",
    message: (id) => `Review item #${id} for this draft is frozen. Unfreeze and finish the review before publishing.`
  },
  needs_matching: {
    code: "review_item_needs_matching",
    message: (id) => `Review item #${id} still needs a recruitment match. Resolve it in the Review Center before publishing.`
  },
  new_recruitment_required: {
    code: "review_item_new_recruitment_required",
    message: (id) => `Review item #${id} is New Recruitment Required. It is not approved and cannot be published.`
  },
  duplicate: {
    code: "review_item_duplicate",
    message: (id) => `Review item #${id} is a duplicate of another update. It is not rejected content and cannot be published.`
  }
});

const APPROVAL_REQUIRED_CODE = "review_item_not_approved";

function isPublishedRow(row) {
  const logical = row && row.payload && typeof row.payload === "object" ? row.payload.logical_status : null;
  return row && (row.status === "published" || logical === "published");
}

/** Open monitoring-origin rows that have no Approve decision yet. */
function unapprovedMonitoringRows(open) {
  return open.filter((r) => isMonitoringReviewRow(r) && r.status !== "approved");
}

/**
 * Pure decision over the review rows linked to a draft.
 * @param {object[]} rows
 * @returns {{ ok: true } | { ok: false, statusCode: number, code: string, message: string, reviewIds: number[] }}
 */
function evaluateReviewRowsForPublish(rows) {
  const open = (Array.isArray(rows) ? rows : []).filter((r) => r && !isPublishedRow(r));
  for (const status of Object.keys(BLOCKING)) {
    const hits = open.filter((r) => r.status === status);
    if (hits.length) {
      const rule = BLOCKING[status];
      return {
        ok: false,
        statusCode: 409,
        code: rule.code,
        message: `${rule.message(hits[0].id)} Nothing was published.`,
        reviewIds: hits.map((r) => Number(r.id))
      };
    }
  }
  const unapproved = unapprovedMonitoringRows(open);
  if (unapproved.length) {
    const first = unapproved[0];
    return {
      ok: false,
      statusCode: 409,
      code: APPROVAL_REQUIRED_CODE,
      message: `Review item #${first.id} comes from a change detected by monitoring and is "${String(first.status || "unknown").replace(/_/g, " ")}". Monitoring content needs an Approve decision in the Review Center before Manual Publish (Approve does not publish). Nothing was published.`,
      reviewIds: unapproved.map((r) => Number(r.id))
    };
  }
  return { ok: true };
}

/**
 * @param {number} draftId
 * @param {{ loadItems?: (draftId: number) => Promise<object[]> }} [deps]
 */
async function evaluateDraftReviewState(draftId, deps = {}) {
  const loadItems = deps.loadItems || ((id) => require("../../services/recruitmentReview.service").listReviewItemsForDraft(id));
  let rows;
  try {
    rows = await loadItems(draftId);
  } catch (err) {
    return {
      ok: false,
      statusCode: 503,
      code: "review_state_unavailable",
      message: "The Review Center state of this draft could not be read, so publishing is refused. Try again shortly. Nothing was published.",
      cause: err && err.message ? err.message : String(err)
    };
  }
  if (!Array.isArray(rows)) {
    return {
      ok: false,
      statusCode: 503,
      code: "review_state_unavailable",
      message: "The Review Center state of this draft could not be verified, so publishing is refused. Nothing was published."
    };
  }
  return evaluateReviewRowsForPublish(rows);
}

/**
 * Standalone / direct page edits must not skip Review Center approval.
 * Missing review records store, unreadable state, or unapproved monitoring items refuse publishing.
 */
async function evaluatePageReviewState({ pageId, slug } = {}, deps = {}) {
  const loadItems =
    deps.loadItems ||
    ((query) => require("../../services/recruitmentReview.service").listReviewItemsForPage(query));
  let rows;
  try {
    rows = await loadItems({ pageId, slug });
  } catch (err) {
    return {
      ok: false,
      statusCode: 503,
      code: "review_state_unavailable",
      message: "The Review Center state of this page could not be read, so publishing is refused. Try again shortly. Nothing was published.",
      cause: err && err.message ? err.message : String(err)
    };
  }
  if (!Array.isArray(rows)) {
    return {
      ok: false,
      statusCode: 503,
      code: "review_state_unavailable",
      message: "The Review Center state of this page could not be verified, so publishing is refused. Nothing was published."
    };
  }
  return evaluateReviewRowsForPublish(rows);
}

/** Whether Manual Publish requires an Approve decision for these rows (monitoring origin). */
function approvalRequiredFor(rows) {
  const open = (Array.isArray(rows) ? rows : []).filter((r) => r && !isPublishedRow(r));
  return open.some((r) => isMonitoringReviewRow(r));
}

module.exports = {
  APPROVAL_REQUIRED_CODE,
  evaluateDraftReviewState,
  evaluatePageReviewState,
  evaluateReviewRowsForPublish,
  approvalRequiredFor
};
