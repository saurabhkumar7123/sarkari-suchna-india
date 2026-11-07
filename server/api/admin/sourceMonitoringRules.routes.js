"use strict";

/** Source Manager monitoring rules (mounted inside the protected admin router). */

const express = require("express");
const Joi = require("joi");
const validateJoi = require("../../middleware/validateJoi.middleware");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const c = require("../../controllers/admin/sourceMonitoringRules.controller");

const router = express.Router();

const ruleShape = {
  sourceType: Joi.string().max(40).required(),
  detectionMethod: Joi.string().max(40).required(),
  maxResponseKb: Joi.number().integer().allow(null, ""),
  timeoutSeconds: Joi.number().integer().allow(null, "")
};
const sideShape = Joi.object({
  title: Joi.string().allow("").max(500),
  link: Joi.string().allow("").max(1000),
  content: Joi.string().allow("").max(20000),
  contentHash: Joi.string().allow("").max(64),
  metadata: Joi.object().pattern(Joi.string().valid("etag", "last-modified", "content-length", "content-type"), Joi.string().allow("").max(200))
});

function idParam(req, res, next) {
  if (!/^\d{1,12}$/.test(String(req.params.id || ""))) return res.status(400).json({ success: false, message: "Invalid source id" });
  return next();
}

router.post(
  "/automation-control-center/sources/monitoring-rule/preview",
  validateJoi(Joi.object({ rule: Joi.object(ruleShape).required(), previous: sideShape.allow(null), current: sideShape.required() })),
  c.preview
);
router.get("/automation-control-center/sources/:id/monitoring", idParam, c.getMonitoring);
router.put(
  "/automation-control-center/sources/:id/monitoring-rule",
  idParam,
  adminSensitiveLimiter,
  validateJoi(Joi.object(ruleShape)),
  c.saveRule
);

module.exports = router;
