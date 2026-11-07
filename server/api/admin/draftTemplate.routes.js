"use strict";

/**
 * Draft Template API — mounted inside the protected admin router (JWT session, origin check,
 * CSRF, admin rate limit). Separate from /template-builder (PDF extraction templates).
 */

const express = require("express");
const validateJoi = require("../../middleware/validateJoi.middleware");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const c = require("../../controllers/admin/draftTemplate.controller");
const v = require("../../validations/draftTemplate.validation");
const { STAGE_KEYS } = require("../../lib/recruitment/draftTemplates/definition");

const router = express.Router();

const REF_RE = /^(?:builtin:[A-Z_]{3,32}|\d{1,12})$/;
const ID_RE = /^\d{1,12}$/;
const STAGE_RE = new RegExp(`^(?:${STAGE_KEYS.join("|")})$`);

function params(checks) {
  return (req, res, next) => {
    for (const [name, re] of Object.entries(checks)) {
      if (!re.test(String(req.params[name] || ""))) return res.status(400).json({ success: false, message: `Invalid ${name}` });
    }
    return next();
  };
}

const tid = params({ id: ID_RE });

router.get("/draft-templates/meta", c.meta);
router.get("/draft-templates", validateJoi(v.listQuery, "query"), c.list);
router.post("/draft-templates", adminSensitiveLimiter, validateJoi(v.createBody), c.create);
router.post("/draft-templates/preview", validateJoi(v.previewBody), c.preview);
router.post("/draft-templates/layout", validateJoi(v.layoutBody), c.layout);
router.post("/draft-templates/check", validateJoi(v.checkBody), c.check);
router.post("/draft-templates/stage-update", adminSensitiveLimiter, validateJoi(v.stageUpdateBody), c.stageUpdate);
router.get("/draft-templates/stage-update/candidates/:draftId", params({ draftId: ID_RE }), c.stageUpdateCandidates);
router.get("/draft-templates/audit", validateJoi(v.auditQuery, "query"), c.audit);
router.get("/draft-templates/stage/:stage", params({ stage: STAGE_RE }), c.forStage);
router.get("/draft-templates/:ref", params({ ref: REF_RE }), c.get);
router.put("/draft-templates/:id", tid, adminSensitiveLimiter, validateJoi(v.saveBody), c.save);
router.post("/draft-templates/:id/default", tid, adminSensitiveLimiter, validateJoi(v.rowVersionBody), c.setDefault);
router.delete("/draft-templates/:id/default", tid, adminSensitiveLimiter, validateJoi(v.rowVersionBody), c.clearDefault);
router.post("/draft-templates/:id/archive", tid, adminSensitiveLimiter, validateJoi(v.rowVersionBody), c.archive);
router.post("/draft-templates/:id/unarchive", tid, adminSensitiveLimiter, validateJoi(v.rowVersionBody), c.unarchive);
router.get("/draft-templates/:id/delete-check", tid, c.deleteCheck);
router.post("/draft-templates/:id/delete", tid, adminSensitiveLimiter, validateJoi(v.templateDeleteBody), c.remove);
router.get("/draft-templates/:id/versions", tid, c.versions);
const vid = params({ id: ID_RE, versionId: ID_RE });
router.get("/draft-templates/:id/versions/:versionId", vid, c.version);
router.post("/draft-templates/:id/versions/:versionId/restore", vid, adminSensitiveLimiter, validateJoi(v.rowVersionBody), c.restoreVersion);
router.get("/draft-templates/:id/versions/:versionId/delete-check", vid, c.versionDeleteCheck);
router.post("/draft-templates/:id/versions/:versionId/delete", vid, adminSensitiveLimiter, validateJoi(v.versionDeleteBody), c.removeVersion);

module.exports = router;
