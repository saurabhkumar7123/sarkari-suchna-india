"use strict";

/**
 * Template Builder API — mounted inside the protected admin router (JWT session, origin
 * check, CSRF, admin rate limit). PDF uploads reuse the Generator extract multer
 * (PDF-only filter, size limit, private temp directory).
 */

const express = require("express");
const validateJoi = require("../../middleware/validateJoi.middleware");
const pdfExtractMulter = require("../../middleware/pdfExtractMulter.middleware");
const uploadPdfExtract = require("../../config/multerPdfExtract");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const c = require("../../controllers/admin/templateBuilder.controller");
const v = require("../../validations/templateBuilder.validation");

const router = express.Router();
const upload = pdfExtractMulter(uploadPdfExtract);

const REF_RE = /^(?:system:[A-Z_]{3,48}|\d{1,12})$/;
const ID_RE = /^\d{1,12}$/;
const KEY_RE = /^[a-z][a-z0-9_]{1,63}$/;

function params(checks) {
  return (req, res, next) => {
    for (const [name, re] of Object.entries(checks)) {
      if (!re.test(String(req.params[name] || "")))
        return res.status(400).json({ success: false, message: `Invalid ${name}` });
    }
    return next();
  };
}

const ref = params({ ref: REF_RE });
const tid = params({ id: ID_RE });
const rid = params({ id: ID_RE });

router.get("/template-builder/meta", c.meta);
router.get(
  "/template-builder/templates",
  validateJoi(v.listTemplatesQuery, "query"),
  c.listTemplates
);
router.post(
  "/template-builder/templates",
  adminSensitiveLimiter,
  validateJoi(v.createTemplateBody),
  c.createTemplate
);
router.get("/template-builder/templates/:ref", ref, c.getTemplate);
router.patch(
  "/template-builder/templates/:id",
  tid,
  adminSensitiveLimiter,
  validateJoi(v.updateTemplateBody),
  c.updateTemplate
);
router.put(
  "/template-builder/templates/:id/draft",
  tid,
  adminSensitiveLimiter,
  validateJoi(v.saveDraftBody),
  c.saveDraft
);
router.post(
  "/template-builder/templates/:ref/duplicate",
  ref,
  adminSensitiveLimiter,
  validateJoi(v.duplicateBody),
  c.duplicateTemplate
);
router.post(
  "/template-builder/templates/:ref/test",
  ref,
  adminSensitiveLimiter,
  upload,
  c.testTemplate
);
router.post(
  "/template-builder/templates/:id/activate",
  tid,
  adminSensitiveLimiter,
  validateJoi(v.activateBody),
  c.activate
);
router.post(
  "/template-builder/templates/:id/disable",
  tid,
  adminSensitiveLimiter,
  validateJoi(v.disableBody),
  c.disable
);
router.post(
  "/template-builder/templates/:id/archive",
  tid,
  adminSensitiveLimiter,
  validateJoi(v.archiveBody),
  c.archive
);
router.get("/template-builder/templates/:id/delete-check", tid, c.templateDeleteCheck);
router.post(
  "/template-builder/templates/:id/delete",
  tid,
  adminSensitiveLimiter,
  validateJoi(v.templateDeleteBody),
  c.deleteTemplate
);
router.get(
  "/template-builder/selection-preview",
  validateJoi(v.selectionPreviewQuery, "query"),
  c.selectionPreview
);
router.get(
  "/template-builder/templates/:id/compare",
  tid,
  validateJoi(v.compareQuery, "query"),
  c.compare
);

router.get("/template-builder/runs", validateJoi(v.listRunsQuery, "query"), c.listRuns);
router.post("/template-builder/runs", adminSensitiveLimiter, upload, c.processPdf);
router.get("/template-builder/runs/:id", rid, c.getRun);
router.get(
  "/template-builder/runs/:id/pages/:page",
  params({ id: ID_RE, page: /^\d{1,5}$/ }),
  c.getRunPage
);
router.get("/template-builder/runs/:id/sample.pdf", rid, c.getRunSample);
router.post(
  "/template-builder/runs/:id/fields/:key",
  params({ id: ID_RE, key: KEY_RE }),
  adminSensitiveLimiter,
  validateJoi(v.correctionBody),
  c.correctField
);
router.post(
  "/template-builder/runs/:id/mapping/:key",
  params({ id: ID_RE, key: KEY_RE }),
  adminSensitiveLimiter,
  validateJoi(v.mappingBody),
  c.mapping
);
router.post(
  "/template-builder/runs/:id/document-type",
  rid,
  adminSensitiveLimiter,
  validateJoi(v.documentTypeBody),
  c.documentType
);
router.post(
  "/template-builder/runs/:id/match",
  rid,
  adminSensitiveLimiter,
  validateJoi(v.matchBody),
  c.match
);
router.post(
  "/template-builder/runs/:id/acknowledge-extraction",
  rid,
  adminSensitiveLimiter,
  validateJoi(v.acknowledgeBody),
  c.acknowledge
);
router.post(
  "/template-builder/runs/:id/rerun-extraction",
  rid,
  adminSensitiveLimiter,
  validateJoi(v.revisionBody),
  c.rerunExtraction
);
router.post(
  "/template-builder/runs/:id/revalidate",
  rid,
  adminSensitiveLimiter,
  validateJoi(v.revisionBody),
  c.revalidate
);
router.post(
  "/template-builder/runs/:id/discard",
  rid,
  adminSensitiveLimiter,
  validateJoi(v.discardBody),
  c.discard
);
router.get("/template-builder/runs/:id/delete-check", rid, c.runDeleteCheck);
router.post(
  "/template-builder/runs/:id/archive",
  rid,
  adminSensitiveLimiter,
  validateJoi(v.runArchiveBody),
  c.archiveRun
);
router.post(
  "/template-builder/runs/:id/restore",
  rid,
  adminSensitiveLimiter,
  validateJoi(v.runRestoreBody),
  c.restoreRun
);
router.post(
  "/template-builder/runs/:id/delete",
  rid,
  adminSensitiveLimiter,
  validateJoi(v.runDeleteBody),
  c.deleteRun
);
router.post(
  "/template-builder/runs/:id/create-draft",
  rid,
  adminSensitiveLimiter,
  validateJoi(v.createDraftBody),
  c.createDraft
);

router.get("/template-builder/drafts/:draftId", params({ draftId: ID_RE }), c.getDraft);
router.post(
  "/template-builder/drafts/:draftId/corrections",
  params({ draftId: ID_RE }),
  adminSensitiveLimiter,
  validateJoi(v.draftCorrectionBody),
  c.correctDraft
);

router.get(
  "/template-builder/suggestions",
  validateJoi(v.listSuggestionsQuery, "query"),
  c.listSuggestions
);
router.post(
  "/template-builder/suggestions/:id/decision",
  rid,
  adminSensitiveLimiter,
  validateJoi(v.suggestionDecisionBody),
  c.decideSuggestion
);
router.get("/template-builder/audit", validateJoi(v.auditQuery, "query"), c.listAudit);

module.exports = router;
