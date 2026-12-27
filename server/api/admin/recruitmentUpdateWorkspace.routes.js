"use strict";

const express = require("express");
const asyncHandler = require("../../utils/asyncHandler");
const validateJoi = require("../../middleware/validateJoi.middleware");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const v = require("../../validations/recruitmentUpdateWorkspace.validation");
const c = require("../../controllers/admin/recruitmentUpdateWorkspace.controller");

const router = express.Router();
const ID = "([1-9][0-9]{0,11})";

// Combined Update Draft (one pending update per recruitment)
router.get(`/recruitments/:id${ID}/update-workspaces`, asyncHandler(c.listUpdateWorkspaces));
router.post(`/recruitments/:id${ID}/update-workspaces`, adminSensitiveLimiter, validateJoi(v.startStageUpdateBody), asyncHandler(c.startStageUpdate));
router.get(`/update-workspaces/:workspaceId${ID}`, asyncHandler(c.getUpdateWorkspace));
router.post(`/update-workspaces/:workspaceId${ID}/submit-review`, adminSensitiveLimiter, validateJoi(v.emptyBody), asyncHandler(c.submitUpdateForReview));
router.post(`/update-workspaces/:workspaceId${ID}/reopen`, adminSensitiveLimiter, validateJoi(v.emptyBody), asyncHandler(c.reopenUpdate));
router.post(`/update-workspaces/:workspaceId${ID}/discard`, adminSensitiveLimiter, validateJoi(v.discardBody), asyncHandler(c.discardUpdate));
router.post(`/generator-drafts/:draftId${ID}/attach-stage`, adminSensitiveLimiter, validateJoi(v.attachStageBody), asyncHandler(c.attachDraftToStage));

// Stage events a draft can be linked to (live status + compatibility; read-only)
router.get(`/recruitments/:id${ID}/stage-options`, asyncHandler(c.getRecruitmentStageOptions));
router.get(`/generator-drafts/:draftId${ID}/stage-options`, validateJoi(v.stageOptionsQuery, "query"), asyncHandler(c.getDraftStageOptions));
router.get(`/recruitments/:id${ID}/stage-correction`, asyncHandler(c.getStageCorrectionPreview));
router.get(`/recruitments/:id${ID}/stage-corrections`, asyncHandler(c.listStageCorrections));
router.post(`/recruitments/:id${ID}/correct-stage`, adminSensitiveLimiter, validateJoi(v.correctStageBody), asyncHandler(c.correctRecruitmentStage));

// Stage history + published page version history (read-only)
router.get(`/recruitments/:id${ID}/lifecycle-history`, asyncHandler(c.getLifecycleHistory));
router.get(`/recruitments/:id${ID}/page-versions`, asyncHandler(c.listRecruitmentPageVersions));
router.get(`/page-versions/:versionId${ID}`, asyncHandler(c.getPageVersion));
router.get(`/page-versions/:versionId${ID}/compare`, validateJoi(v.compareQuery, "query"), asyncHandler(c.comparePageVersion));

// Integrity report (read-only) and human-approved backfill (OFF by default)
router.get("/recruitment-integrity/report", validateJoi(v.reportQuery, "query"), asyncHandler(c.getIntegrityReport));
router.get("/recruitment-integrity/backfill/dry-run", asyncHandler(c.getBackfillDryRun));
router.get("/recruitment-integrity/backfill/actions", asyncHandler(c.listBackfillActions));
router.post("/recruitment-integrity/backfill/apply", adminSensitiveLimiter, validateJoi(v.backfillApplyBody), asyncHandler(c.applyBackfillProposal));
router.post(`/recruitment-integrity/backfill/actions/:actionId${ID}/rollback`, adminSensitiveLimiter, validateJoi(v.backfillRollbackBody), asyncHandler(c.rollbackBackfillAction));

module.exports = router;
