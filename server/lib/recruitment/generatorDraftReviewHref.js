"use strict";

/**
 * Draft Review lives on the Generator, with the saved draft and its recruitment.
 * Extraction templates, draft templates and Template Builder are not part of this link.
 */
function generatorDraftReviewHref(draftId, recruitmentId, reviewId) {
  const id = encodeURIComponent(draftId);
  const rid = Number(recruitmentId);
  const recruitment = Number.isInteger(rid) && rid > 0 ? `&recruitmentId=${encodeURIComponent(rid)}` : "";
  const reviewNum = Number(reviewId);
  const review = Number.isInteger(reviewNum) && reviewNum > 0 ? `&reviewId=${encodeURIComponent(reviewNum)}` : "";
  return `/generator?draftId=${id}${recruitment}&review=draft${review}`;
}

module.exports = { generatorDraftReviewHref };
