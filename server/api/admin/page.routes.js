const express = require("express");
const router = express.Router();

const controller = require("../../controllers/admin/page.controller");
const asyncHandler = require("../../utils/asyncHandler");
const { validateSlugParam, validateSmallBoxSlotParam } = require("../../validations/page.validation");
const validateJoi = require("../../middleware/validateJoi.middleware");
const {
  emptyBodySchema,
  homepageBreakingPatchSchema,
  homepageBadgesPatchSchema,
  homepageSmallBoxPatchSchema,
  homepageSmallBoxSlotPatchSchema,
  homepageFeaturedPatchSchema,
  homepageFeaturedOrderSchema,
  pageBulkRegenerateSchema
} = require("../../validations/admin.validation");
const { adminSensitiveLimiter } = require("../../config/rateLimits");

// Auth: app.use("/api/admin", verifyToken) already applied

// 📄 GET ALL
router.get("/pages", asyncHandler(controller.getAllPages));

// 🔍 Duplicate check (before /pages/:slug)
router.get("/pages/duplicate-check", asyncHandler(controller.checkDuplicatePages));

// 📊 DASHBOARD
router.get("/dashboard", asyncHandler(controller.getDashboardStats));

// Package 4E — bulk regenerate (before /pages/:slug)
router.post(
  "/pages/bulk-regenerate",
  adminSensitiveLimiter,
  validateJoi(pageBulkRegenerateSchema, "body"),
  asyncHandler(controller.bulkRegeneratePages)
);

// Generated HTML vs committed page row: detection + idempotent recovery (never publishes).
const pageHtmlRecoveryController = require("../../controllers/admin/pageHtmlRecovery.controller");
const {
  pageHtmlRecoverySchema,
  pageHtmlConsistencyQuerySchema
} = require("../../validations/pageHtmlRecovery.validation");
router.get(
  "/pages/html-consistency",
  validateJoi(pageHtmlConsistencyQuerySchema, "query"),
  asyncHandler(pageHtmlRecoveryController.scanPageHtmlConsistency)
);
router.get("/pages/:slug/html-status", validateSlugParam, asyncHandler(pageHtmlRecoveryController.getPageHtmlStatus));
router.post(
  "/pages/:slug/html-recovery",
  adminSensitiveLimiter,
  validateSlugParam,
  validateJoi(pageHtmlRecoverySchema, "body"),
  asyncHandler(pageHtmlRecoveryController.recoverPageHtml)
);

// 🩺 System health (admin)
const systemHealthController = require("../../controllers/admin/systemHealth.controller");
router.get("/system-health", asyncHandler(systemHealthController.getSystemHealth));

// 🎯 Homepage small-box slot occupancy (admin generator UI)
router.get("/small-box-slots", asyncHandler(controller.getSmallBoxSlots));

// 🌐 Homepage Management — overview + lightweight placement updates (Phase 2)
const homepageManagementController = require("../../controllers/admin/homepageManagement.controller");
router.get("/homepage-management", asyncHandler(homepageManagementController.getHomepageManagementOverview));
router.patch(
  "/homepage-management/breaking/:slug",
  adminSensitiveLimiter,
  validateSlugParam,
  validateJoi(homepageBreakingPatchSchema, "body"),
  asyncHandler(homepageManagementController.patchHomepageBreaking)
);
router.patch(
  "/homepage-management/badges/:slug",
  adminSensitiveLimiter,
  validateSlugParam,
  validateJoi(homepageBadgesPatchSchema, "body"),
  asyncHandler(homepageManagementController.patchHomepageBadges)
);
router.patch(
  "/homepage-management/small-box-slots/:slot",
  adminSensitiveLimiter,
  validateSmallBoxSlotParam,
  validateJoi(homepageSmallBoxSlotPatchSchema, "body"),
  asyncHandler(homepageManagementController.patchHomepageSmallBoxSlot)
);
router.patch(
  "/homepage-management/small-box/:slug",
  adminSensitiveLimiter,
  validateSlugParam,
  validateJoi(homepageSmallBoxPatchSchema, "body"),
  asyncHandler(homepageManagementController.patchHomepageSmallBox)
);
router.patch(
  "/homepage-management/featured-order",
  adminSensitiveLimiter,
  validateJoi(homepageFeaturedOrderSchema, "body"),
  asyncHandler(homepageManagementController.patchHomepageFeaturedOrder)
);
router.patch(
  "/homepage-management/featured/:slug",
  adminSensitiveLimiter,
  validateSlugParam,
  validateJoi(homepageFeaturedPatchSchema, "body"),
  asyncHandler(homepageManagementController.patchHomepageFeatured)
);

// 📜 Activity log (admin alias; same data as public /api/activity-log)
router.get("/activity", asyncHandler(controller.getAdminActivity));

// 🗑 TRASH (paginated; aliases — must be before GET /pages/:slug)
router.get("/trash", asyncHandler(controller.getTrashPages));
router.get("/pages/trash", asyncHandler(controller.getTrashPages));

// Recruitment Manager → Standalone Pages: published version history (read-only) + Confirm as Standalone
const { confirmStandaloneBody } = require("../../validations/recruitmentManager.validation");
router.get("/pages/:slug/versions", validateSlugParam, asyncHandler(controller.getPageVersions));
router.post(
  "/pages/:slug/classification",
  adminSensitiveLimiter,
  validateSlugParam,
  validateJoi(confirmStandaloneBody, "body"),
  asyncHandler(controller.confirmStandalonePage)
);

// 📄 Single page (admin editor — full row)
router.get("/pages/:slug", validateSlugParam, asyncHandler(controller.getAdminPageBySlug));

// ❌ DELETE (soft)
router.delete("/pages/:slug", adminSensitiveLimiter, validateSlugParam, asyncHandler(controller.deletePage));

// ♻ RESTORE
router.patch(
  "/pages/:slug/restore",
  adminSensitiveLimiter,
  validateSlugParam,
  validateJoi(emptyBodySchema, "body"),
  asyncHandler(controller.restorePage)
);

// 🔥 PERMANENT DELETE
router.delete("/pages/:slug/permanent", adminSensitiveLimiter, validateSlugParam, asyncHandler(controller.permanentDelete));

module.exports = router;