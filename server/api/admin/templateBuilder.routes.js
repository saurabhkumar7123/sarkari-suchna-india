"use strict";

/**
 * Extraction templates and PDF processing are retired.
 *
 * Kept for existing recruitment drafts (no new extraction, no template writes):
 *   GET  /template-builder/drafts/:draftId            Draft Review field state
 *   POST /template-builder/drafts/:draftId/corrections  reviewer corrections on a saved draft
 *   GET  /template-builder/runs/:id/sample.pdf        stored sample only; nothing is re-extracted
 *
 * Every other /template-builder path returns 410. Tables and historical rows are not deleted.
 */

const express = require("express");
const validateJoi = require("../../middleware/validateJoi.middleware");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const c = require("../../controllers/admin/templateBuilder.controller");
const v = require("../../validations/templateBuilder.validation");

const router = express.Router();

const ID_RE = /^\d{1,12}$/;

function params(checks) {
  return (req, res, next) => {
    for (const [name, re] of Object.entries(checks)) {
      if (!re.test(String(req.params[name] || "")))
        return res.status(400).json({ success: false, message: `Invalid ${name}` });
    }
    return next();
  };
}

const rid = params({ id: ID_RE });

function retiredExtraction(_req, res) {
  return res.status(410).json({
    success: false,
    retired: true,
    code: "extraction_system_retired",
    message:
      "PDF extraction and extraction templates are retired. Open a saved draft in Draft Review. Nothing was extracted, stored, or published."
  });
}

router.get("/template-builder/drafts/:draftId", params({ draftId: ID_RE }), c.getDraft);
router.post(
  "/template-builder/drafts/:draftId/corrections",
  params({ draftId: ID_RE }),
  adminSensitiveLimiter,
  validateJoi(v.draftCorrectionBody),
  c.correctDraft
);
router.get("/template-builder/runs/:id/sample.pdf", rid, c.getRunSample);
router.use("/template-builder", retiredExtraction);

module.exports = router;
