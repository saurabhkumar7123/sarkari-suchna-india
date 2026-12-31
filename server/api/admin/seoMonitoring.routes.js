"use strict";

const express = require("express");
const asyncHandler = require("../../utils/asyncHandler");
const { adminSensitiveLimiter } = require("../../config/rateLimits");
const controller = require("../../controllers/admin/seoMonitoring.controller");

const router = express.Router();

router.get("/seo-monitoring", asyncHandler(controller.dashboardHandler));
router.get("/seo-monitoring/overview", asyncHandler(controller.overviewHandler));
router.get("/seo-monitoring/urls", asyncHandler(controller.urlsHandler));
router.get("/seo-monitoring/gsc/performance", asyncHandler(controller.performanceHandler));
router.post("/seo-monitoring/sync", adminSensitiveLimiter, asyncHandler(controller.syncHandler));
router.post("/seo-monitoring/sitemap-refresh", adminSensitiveLimiter, asyncHandler(controller.refreshSitemapHandler));
router.post("/seo-monitoring/inspect", adminSensitiveLimiter, asyncHandler(controller.inspectHandler));
router.post("/seo-monitoring/gsc/connect", adminSensitiveLimiter, asyncHandler(controller.connectHandler));
router.post("/seo-monitoring/gsc/disconnect", adminSensitiveLimiter, asyncHandler(controller.disconnectHandler));
router.post("/seo-monitoring/gsc/refresh", adminSensitiveLimiter, asyncHandler(controller.syncHandler));

module.exports = router;
