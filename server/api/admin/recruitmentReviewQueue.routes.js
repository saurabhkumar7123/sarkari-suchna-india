"use strict";

const express = require("express");
const multer = require("multer");
const router = express.Router();
const asyncHandler = require("../../utils/asyncHandler");
const validateJoi = require("../../middleware/validateJoi.middleware");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const {
  recruitmentReviewQueueListQuerySchema,
  recruitmentReviewQueueNotesSchema,
  recruitmentReviewQueueActionSchema,
  recruitmentReviewQueueResolveSchema,
  recruitmentReviewQueueEnsureFromUpdateSchema,
  reviewPermanentDeleteSchema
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
  applyReviewDecisionHandler,
  createReviewDraftHandler,
  getReviewDeleteCheckHandler,
  permanentDeleteReviewHandler
} = require("../../controllers/admin/recruitmentReviewQueue.controller");

const draftUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024, files: 1 },
  fileFilter(_req, file, cb) {
    const name = String(file.originalname || "").toLowerCase();
    const type = String(file.mimetype || "").toLowerCase();
    const ok = type === "application/pdf" || type.startsWith("image/") || /\.(pdf|png|jpe?g|webp|gif)$/.test(name);
    if (!ok) return cb(Object.assign(new Error("Upload one PDF or image. Nothing was sent."), { statusCode: 400, code: "gemini_file_type" }));
    return cb(null, true);
  }
});

function draftUploadSingle(req, res, next) {
  const type = String(req.headers["content-type"] || "");
  if (!type.includes("multipart/form-data")) return next();
  draftUpload.single("file")(req, res, (err) => {
    if (!err) return next();
    const status = err.code === "LIMIT_FILE_SIZE" || err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE" ? 400 : err.statusCode || 400;
    const bulk = err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE";
    return res.status(status).json({
      success: false,
      code: bulk ? "gemini_bulk_refused" : err.code === "LIMIT_FILE_SIZE" ? "gemini_file_too_large" : err.code || "gemini_upload_failed",
      message: bulk
        ? "Only one PDF or image can be sent. Nothing was sent."
        : err.code === "LIMIT_FILE_SIZE"
          ? "The file must be 12 MB or smaller. Nothing was sent."
          : err.message
    });
  });
}
const Joi = require("joi");

const ID_PARAM_RE = /^\d{1,12}$/;
function idParam(req, res, next) {
  if (!ID_PARAM_RE.test(String(req.params.id || ""))) return res.status(400).json({ success: false, message: "Invalid review id" });
  return next();
}
const reviewDecisionSchema = Joi.object({
  action: Joi.string().valid("accept_match", "choose_match", "approve_new", "mark_duplicate", "reject", "needs_review", "no_material_change").required(),
  recruitment_id: Joi.number().integer().min(1).allow(null),
  duplicate_of_update_id: Joi.number().integer().min(1).allow(null),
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

router.get("/recruitment-review-queue/:id/delete-check", asyncHandler(getReviewDeleteCheckHandler));
router.post(
  "/recruitment-review-queue/:id/permanent-delete",
  adminSensitiveLimiter,
  validateJoi(reviewPermanentDeleteSchema, "body"),
  asyncHandler(permanentDeleteReviewHandler)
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
  "/recruitment-review-queue/:id/drafts",
  idParam,
  adminSensitiveLimiter,
  draftUploadSingle,
  asyncHandler(createReviewDraftHandler)
);

router.post(
  "/recruitment-review-queue/:id/resolve-matching",
  adminSensitiveLimiter,
  validateJoi(recruitmentReviewQueueResolveSchema, "body"),
  asyncHandler(resolveNeedsMatchingHandler)
);

module.exports = router;
