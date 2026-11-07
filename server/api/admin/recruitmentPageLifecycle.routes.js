"use strict";

const express = require("express");
const asyncHandler = require("../../utils/asyncHandler");
const validateJoi = require("../../middleware/validateJoi.middleware");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const v = require("../../validations/recruitmentManager.validation");
const c = require("../../controllers/admin/recruitmentPageLifecycle.controller");

const router = express.Router();
const ID = "([1-9][0-9]{0,11})";

// Recruitment Details → Canonical Page (the only Trash / Restore / Take Offline path for recruitment pages)
router.get(`/recruitments/:id${ID}/canonical-page`, asyncHandler(c.getCanonicalPage));
router.post(
  `/recruitments/:id${ID}/canonical-page/take-offline`,
  adminSensitiveLimiter,
  validateJoi(v.canonicalPageActionBody),
  asyncHandler(c.takeCanonicalPageOffline)
);
router.post(`/recruitments/:id${ID}/canonical-page/restore`, adminSensitiveLimiter, validateJoi(v.canonicalPageActionBody), asyncHandler(c.restoreCanonicalPage));
router.post(
  `/recruitments/:id${ID}/canonical-page/html-recovery`,
  adminSensitiveLimiter,
  validateJoi(v.canonicalPageRecoveryBody),
  asyncHandler(c.recoverCanonicalPageHtml)
);

module.exports = router;
