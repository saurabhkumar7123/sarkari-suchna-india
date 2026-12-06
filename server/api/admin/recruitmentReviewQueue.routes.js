"use strict";

const express = require("express");
const router = express.Router();
const asyncHandler = require("../../utils/asyncHandler");
const validateJoi = require("../../middleware/validateJoi.middleware");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const {
  recruitmentReviewQueueListQuerySchema,
  recruitmentReviewQueueNotesSchema,
  recruitmentReviewQueueActionSchema,
  recruitmentReviewQueueResolveSchema,
  recruitmentReviewQueueEnsureFromUpdateSchema
} = require("../../validations/admin.validation");
const {
  listRecruitmentReviewQueueHandler,
  getRecruitmentReviewQueueHandler,
  getRecruitmentReviewByUpdateHandler,
  ensureRecruitmentReviewFromUpdateHandler,
  approveRecruitmentReviewHandler,
  rejectRecruitmentReviewHandler,
  markUnderReviewRecruitmentReviewHandler,
  freezeRecruitmentReviewHandler,
  unfreezeRecruitmentReviewHandler,
  updateRecruitmentReviewNotesHandler,
  resolveNeedsMatchingHandler,
  getReviewDecisionHandler,
  applyReviewDecisionHandler
} = require("../../controllers/admin/recruitmentReviewQueue.controller");
const Joi = require("joi");

const ID_PARAM_RE = /^\d{1,12}$/;
function idParam(req, res, next) {
  if (!ID_PARAM_RE.test(String(req.params.id || ""))) return res.status(400).json({ success: false, message: "Invalid review id" });
  return next();
}
const reviewDecisionSchema = Joi.object({
  action: Joi.string().valid("accept_match", "choose_match", "approve_new", "mark_duplicate", "reject", "needs_review", "no_material_change").required(),
  recruitment_id: Joi.number().integer().min(1).allow(null),
  reason: Joi.string().allow("", null).max(500),
  state_token: Joi.string().pattern(/^[a-f0-9]{8,64}$/).required(),
  confirm: Joi.boolean().default(false),
  acknowledge_conflicts: Joi.boolean().default(false)
});
const reviewDecisionQuerySchema = Joi.object({ compare_with: Joi.number().integer().min(1) });

router.get(
  "/recruitment-review-queue",
  validateJoi(recruitmentReviewQueueListQuerySchema, "query"),
  asyncHandler(listRecruitmentReviewQueueHandler)
);

router.get(
  "/recruitment-review-queue/by-update/:updateId",
  asyncHandler(getRecruitmentReviewByUpdateHandler)
);

router.post(
  "/recruitment-review-queue/ensure-from-update",
  adminSensitiveLimiter,
  validateJoi(recruitmentReviewQueueEnsureFromUpdateSchema, "body"),
  asyncHandler(ensureRecruitmentReviewFromUpdateHandler)
);

router.get("/recruitment-review-queue/:id", asyncHandler(getRecruitmentReviewQueueHandler));

router.get(
  "/recruitment-review-queue/:id/decision",
  idParam,
  validateJoi(reviewDecisionQuerySchema, "query"),
  asyncHandler(getReviewDecisionHandler)
);

router.post(
  "/recruitment-review-queue/:id/decision",
  idParam,
  adminSensitiveLimiter,
  validateJoi(reviewDecisionSchema, "body"),
  asyncHandler(applyReviewDecisionHandler)
);

router.post(
  "/recruitment-review-queue/:id/approve",
  adminSensitiveLimiter,
  validateJoi(recruitmentReviewQueueActionSchema, "body"),
  asyncHandler(approveRecruitmentReviewHandler)
);

router.post(
  "/recruitment-review-queue/:id/reject",
  adminSensitiveLimiter,
  validateJoi(recruitmentReviewQueueActionSchema, "body"),
  asyncHandler(rejectRecruitmentReviewHandler)
);

router.post(
  "/recruitment-review-queue/:id/under-review",
  adminSensitiveLimiter,
  validateJoi(recruitmentReviewQueueActionSchema, "body"),
  asyncHandler(markUnderReviewRecruitmentReviewHandler)
);

router.post(
  "/recruitment-review-queue/:id/freeze",
  adminSensitiveLimiter,
  validateJoi(recruitmentReviewQueueActionSchema, "body"),
  asyncHandler(freezeRecruitmentReviewHandler)
);

router.post(
  "/recruitment-review-queue/:id/unfreeze",
  adminSensitiveLimiter,
  validateJoi(recruitmentReviewQueueActionSchema, "body"),
  asyncHandler(unfreezeRecruitmentReviewHandler)
);

router.patch(
  "/recruitment-review-queue/:id/notes",
  adminSensitiveLimiter,
  validateJoi(recruitmentReviewQueueNotesSchema, "body"),
  asyncHandler(updateRecruitmentReviewNotesHandler)
);

router.post(
  "/recruitment-review-queue/:id/resolve-matching",
  adminSensitiveLimiter,
  validateJoi(recruitmentReviewQueueResolveSchema, "body"),
  asyncHandler(resolveNeedsMatchingHandler)
);

module.exports = router;
