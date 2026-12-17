"use strict";

const express = require("express");
const multer = require("multer");
const asyncHandler = require("../../utils/asyncHandler");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const c = require("../../controllers/admin/sourceDocument.controller");

const router = express.Router();
const ID_RE = /^[1-9]\d{0,11}$/;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024, files: 1 },
  fileFilter(_req, file, cb) {
    const name = String(file.originalname || "").toLowerCase();
    const type = String(file.mimetype || "").toLowerCase();
    const ok = type === "application/pdf" || type.startsWith("image/") || /\.(pdf|png|jpe?g|webp|gif)$/.test(name);
    if (!ok) {
      return cb(Object.assign(new Error("Upload one PDF or image. Nothing was stored."), { statusCode: 400, code: "source_document_type" }));
    }
    return cb(null, true);
  }
});

function single(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    const tooBig = err.code === "LIMIT_FILE_SIZE";
    const bulk = err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE";
    return res.status(400).json({
      success: false,
      code: bulk ? "source_document_bulk_refused" : tooBig ? "source_document_too_large" : err.code || "source_document_upload_failed",
      message: bulk
        ? "Only one PDF or image can be stored. Nothing was stored."
        : tooBig
          ? "The file must be 12 MB or smaller. Nothing was stored."
          : err.message
    });
  });
}

function idParam(req, res, next) {
  if (!ID_RE.test(String(req.params.id || ""))) {
    return res.status(400).json({ success: false, code: "invalid_id", message: "Invalid id." });
  }
  return next();
}

router.get("/recruitments/:id/source-documents", idParam, asyncHandler(c.listForRecruitment));
router.get("/recruitments/:id/stage-processing-permission", idParam, asyncHandler(c.stageProcessingPermission));
router.post("/recruitments/:id/source-documents", idParam, adminSensitiveLimiter, single, asyncHandler(c.uploadForRecruitment));
router.get("/recruitment-review-queue/:id/source-documents", idParam, asyncHandler(c.listForReview));
router.post("/recruitment-review-queue/:id/source-documents", idParam, adminSensitiveLimiter, single, asyncHandler(c.uploadForReview));
router.post("/recruitment-review-queue/:id/gemini-api-decision", idParam, adminSensitiveLimiter, asyncHandler(c.setGeminiDecision));
router.get("/source-documents/:id/file", idParam, asyncHandler(c.download));
router.post("/source-documents/:id/process", idParam, adminSensitiveLimiter, asyncHandler(c.processWithGemini));
router.post("/source-documents/:id/delete", idParam, adminSensitiveLimiter, asyncHandler(c.remove));

module.exports = router;
