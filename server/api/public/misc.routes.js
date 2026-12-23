const express = require("express");
const router = express.Router();

const {
  getSmallBoxes,
  getBreakingNews,
  getCountdownEvents,
  getTagPage,
  previewPage,
  getSections,
  getRelatedPages,
  postRelatedClick
} = require("../../controllers/public/misc.controller");
const { getNotifications } = require("../../controllers/public/notification.controller");

const validate = require("../../middleware/validate.middleware");
const requireDb = require("../../middleware/dbReady.middleware");
const verifyToken = require("../../middleware/auth.middleware");
const { csrfProtection } = require("../../middleware/adminCsrf.middleware");
const { previewPageLimiter } = require("../../config/rateLimits");

const PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

function previewBodySizeLimit(req, res, next) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > PREVIEW_MAX_BYTES) {
    return res.status(413).json({
      success: false,
      message: "Preview request is too large."
    });
  }
  try {
    const encoded = Buffer.byteLength(JSON.stringify(req.body || {}), "utf8");
    if (encoded > PREVIEW_MAX_BYTES) {
      return res.status(413).json({
        success: false,
        message: "Preview request is too large."
      });
    }
  } catch {
    return res.status(400).json({
      success: false,
      message: "Preview request could not be read."
    });
  }
  return next();
}
const {
  tagParamSchema,
  relatedSlugParamSchema,
  relatedClickBodySchema,
  previewBodySchema
} = require("../../validations/public.validation");

router.get("/small-boxes", requireDb, getSmallBoxes);
router.get("/breaking-news", requireDb, getBreakingNews);
router.get("/countdown-events", requireDb, getCountdownEvents);
router.get("/public/notifications", getNotifications);
router.get("/tag/:tag", requireDb, validate(tagParamSchema, "params"), getTagPage);

router.post(
  "/preview-page",
  previewPageLimiter,
  verifyToken,
  csrfProtection,
  previewBodySizeLimit,
  validate(previewBodySchema, "body"),
  previewPage
);

router.get("/sections", requireDb, getSections);
router.get(
  "/related/:slug",
  requireDb,
  validate(relatedSlugParamSchema, "params"),
  getRelatedPages
);

router.post(
  "/related-click",
  validate(relatedClickBodySchema, "body"),
  postRelatedClick
);

module.exports = router;
