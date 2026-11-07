"use strict";

/**
 * Automation Rules API (Identity + Stage rules) — mounted inside the protected admin router
 * (JWT session, origin check, CSRF, admin rate limit). Previews never change records.
 */

const express = require("express");
const validateJoi = require("../../middleware/validateJoi.middleware");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const c = require("../../controllers/admin/automationRules.controller");
const v = require("../../validations/automationRules.validation");

const router = express.Router();

function kindParam(req, res, next) {
  if (!["identity", "stage"].includes(String(req.params.kind || ""))) {
    return res.status(400).json({ success: false, message: "Invalid rule set" });
  }
  return next();
}

router.get("/automation-rules", c.overview);
router.get("/automation-rules/history", validateJoi(v.historyQuery, "query"), c.history);
router.post("/automation-rules/identity/preview", validateJoi(v.identityPreviewBody), c.previewIdentity);
router.post("/automation-rules/stage/preview", validateJoi(v.stagePreviewBody), c.previewStage);
router.put("/automation-rules/:kind", kindParam, adminSensitiveLimiter, validateJoi(v.saveBody), c.save);
router.post("/automation-rules/:kind/reset", kindParam, adminSensitiveLimiter, validateJoi(v.resetBody), c.reset);

module.exports = router;
