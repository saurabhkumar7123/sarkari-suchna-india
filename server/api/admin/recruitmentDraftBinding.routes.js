"use strict";

const express = require("express");
const asyncHandler = require("../../utils/asyncHandler");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const { getRecruitmentDraftBinding } = require("../../controllers/admin/recruitmentDraftBinding.controller");

const router = express.Router();

// Read-only: a draft is linked to a recruitment only in the Generator or in Draft Review.
router.get(
  "/recruitments/:recruitmentId/draft-binding",
  adminSensitiveLimiter,
  asyncHandler(getRecruitmentDraftBinding)
);

module.exports = router;
