"use strict";

const express = require("express");
const asyncHandler = require("../../utils/asyncHandler");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const controller = require("../../controllers/admin/openaiDraft.controller");

const router = express.Router();

router.get("/openai-draft/status", adminSensitiveLimiter, asyncHandler(controller.status));
router.post("/openai-draft/config", adminSensitiveLimiter, asyncHandler(controller.saveConfig));
router.post("/openai-draft/config/key", adminSensitiveLimiter, asyncHandler(controller.saveKey));
router.post("/openai-draft/test", adminSensitiveLimiter, asyncHandler(controller.testConnection));
router.get("/openai-draft/logs", adminSensitiveLimiter, asyncHandler(controller.logs));

module.exports = router;
