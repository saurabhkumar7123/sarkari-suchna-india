"use strict";

const express = require("express");
const asyncHandler = require("../../utils/asyncHandler");
const validateJoi = require("../../middleware/validateJoi.middleware");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const reviewValidation = require("../../validations/draftReview.validation");
const {
  listGeneratorDrafts,
  getGeneratorDraft,
  saveGeneratorDraft,
  markGeneratorDraftPublished,
  deleteGeneratorDraft,
  previewGeneratorDraftPublish,
  getGeneratorDraftPublishReadiness,
  resolveGeneratorDraftDateConflict,
  resolveGeneratorDraftLinkConflict,
  getGeneratorDraftReview,
  saveGeneratorDraftReviewContent,
  completeGeneratorDraftReview,
  reopenGeneratorDraftReview
} = require("../../controllers/admin/generatorDraft.controller");

const router = express.Router();

function draftIdParam(req, res, next) {
  if (!/^\d{1,12}$/.test(String(req.params.id || ""))) return res.status(400).json({ success: false, code: "invalid_draft_id", message: "Invalid draft id" });
  return next();
}

router.get("/generator-drafts/:id/review", draftIdParam, adminSensitiveLimiter, asyncHandler(getGeneratorDraftReview));
router.post(
  "/generator-drafts/:id/review/content",
  draftIdParam,
  adminSensitiveLimiter,
  validateJoi(reviewValidation.contentBody),
  asyncHandler(saveGeneratorDraftReviewContent)
);
router.post(
  "/generator-drafts/:id/review/complete",
  draftIdParam,
  adminSensitiveLimiter,
  validateJoi(reviewValidation.completeBody),
  asyncHandler(completeGeneratorDraftReview)
);
router.post(
  "/generator-drafts/:id/review/reopen",
  draftIdParam,
  adminSensitiveLimiter,
  validateJoi(reviewValidation.reopenBody),
  asyncHandler(reopenGeneratorDraftReview)
);

router.get("/generator-drafts", adminSensitiveLimiter, asyncHandler(listGeneratorDrafts));
router.get("/generator-drafts/:id", adminSensitiveLimiter, asyncHandler(getGeneratorDraft));
router.post("/generator-drafts", adminSensitiveLimiter, asyncHandler(saveGeneratorDraft));
router.post(
  "/generator-drafts/:id/mark-published",
  adminSensitiveLimiter,
  asyncHandler(markGeneratorDraftPublished)
);
router.post(
  "/generator-drafts/:id/publish-preview",
  adminSensitiveLimiter,
  asyncHandler(previewGeneratorDraftPublish)
);
router.get(
  "/generator-drafts/:id/publish-readiness",
  adminSensitiveLimiter,
  asyncHandler(getGeneratorDraftPublishReadiness)
);
router.post(
  "/generator-drafts/:id/date-conflicts/resolve",
  adminSensitiveLimiter,
  asyncHandler(resolveGeneratorDraftDateConflict)
);
router.post(
  "/generator-drafts/:id/link-conflicts/resolve",
  adminSensitiveLimiter,
  asyncHandler(resolveGeneratorDraftLinkConflict)
);
router.delete("/generator-drafts/:id", adminSensitiveLimiter, asyncHandler(deleteGeneratorDraft));

module.exports = router;
