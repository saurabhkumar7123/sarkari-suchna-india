"use strict";

const express = require("express");
const multer = require("multer");
const asyncHandler = require("../../utils/asyncHandler");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const c = require("../../controllers/admin/gemini.controller");

const router = express.Router();
const ID_RE = /^gw[a-z0-9]{8,32}$/;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024, files: 1 },
  fileFilter(_req, file, cb) {
    const name = String(file.originalname || "").toLowerCase();
    const type = String(file.mimetype || "").toLowerCase();
    const ok = type === "application/pdf" || type.startsWith("image/") || /\.(pdf|png|jpe?g|webp|gif)$/.test(name);
    if (!ok) return cb(Object.assign(new Error("Upload a PDF or image. Nothing was saved."), { statusCode: 400, code: "gemini_file_type" }));
    return cb(null, true);
  }
});

function idParam(req, res, next) {
  if (!ID_RE.test(String(req.params.id || ""))) {
    return res.status(400).json({ success: false, code: "invalid_gemini_session", message: "Invalid Gemini session id." });
  }
  return next();
}

function uploadSingle(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    const status = err.code === "LIMIT_FILE_SIZE" ? 400 : err.statusCode || 400;
    return res.status(status).json({
      success: false,
      code: err.code === "LIMIT_FILE_SIZE" ? "gemini_file_too_large" : err.code || "gemini_upload_failed",
      message: err.code === "LIMIT_FILE_SIZE" ? "The local copy must be 12 MB or smaller. Nothing was saved." : err.message
    });
  });
}

router.get("/gemini/status", adminSensitiveLimiter, asyncHandler(c.status));
router.post("/gemini/config", adminSensitiveLimiter, asyncHandler(c.saveConfig));
router.post("/gemini/config/key", adminSensitiveLimiter, asyncHandler(c.saveKey));
router.post("/gemini/test", adminSensitiveLimiter, asyncHandler(c.testConnection));
router.get("/gemini/logs", adminSensitiveLimiter, asyncHandler(c.logs));
router.get("/gemini/processing", adminSensitiveLimiter, asyncHandler(c.processing));
router.post("/gemini/process", adminSensitiveLimiter, uploadSingle, asyncHandler(c.processDocument));
router.get("/gemini/sessions", adminSensitiveLimiter, asyncHandler(c.listSessions));
router.post("/gemini/sessions", adminSensitiveLimiter, uploadSingle, asyncHandler(c.createSession));
router.get("/gemini/sessions/:id", idParam, adminSensitiveLimiter, asyncHandler(c.getSession));
router.get("/gemini/sessions/:id/document", idParam, adminSensitiveLimiter, asyncHandler(c.downloadDocument));
router.post("/gemini/sessions/:id/paste", idParam, adminSensitiveLimiter, asyncHandler(c.paste));
router.post("/gemini/sessions/:id/review", idParam, adminSensitiveLimiter, asyncHandler(c.review));
router.post("/gemini/sessions/:id/duplicates", idParam, adminSensitiveLimiter, asyncHandler(c.duplicates));
router.post("/gemini/sessions/:id/draft", idParam, adminSensitiveLimiter, asyncHandler(c.createDraft));
router.post("/gemini/sessions/:id/api/prepare", idParam, adminSensitiveLimiter, asyncHandler(c.prepareApi));

module.exports = router;
