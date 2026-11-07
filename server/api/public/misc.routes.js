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
const { previewPageLimiter } = require("../../config/rateLimits");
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

router.post("/preview-page", previewPageLimiter, validate(previewBodySchema, "body"), previewPage);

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
