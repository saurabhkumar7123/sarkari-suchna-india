const express = require("express");
const router = express.Router();

const upload = require("../../config/multer");
const dashboardUploadMulter = require("../../middleware/dashboardUploadMulter.middleware");

const pdfController = require("../../controllers/admin/pdf.controller");
const fileController = require("../../controllers/admin/file.controller");

const asyncHandler = require("../../utils/asyncHandler");
const { adminSensitiveLimiter } = require("../../config/rateLimits");

// Dashboard / Media Library: persist PDF/image — storage/uploads/… (see config/multer.js)
router.post("/pdf", dashboardUploadMulter(upload), asyncHandler(pdfController.uploadPDF));

// Media Library / file inventory
router.get("/files", asyncHandler(fileController.getFiles));
router.get("/media", asyncHandler(fileController.getFiles));
router.get("/media/detail", asyncHandler(fileController.getFileDetail));
router.patch("/media", asyncHandler(fileController.updateFileMeta));
router.delete("/media", adminSensitiveLimiter, asyncHandler(fileController.deleteFile));

router.get(
  "/",
  (req, res, next) => {
    res.set("Deprecation", "true");
    res.set("Link", '</api/admin/files>; rel="successor-version"');
    next();
  },
  asyncHandler(fileController.getFiles)
);

// ❌ delete file (?file=…)
router.delete("/files", adminSensitiveLimiter, asyncHandler(fileController.deleteFile));
router.delete(
  "/",
  adminSensitiveLimiter,
  (req, res, next) => {
    res.set("Deprecation", "true");
    res.set("Link", '</api/admin/files>; rel="successor-version"');
    next();
  },
  asyncHandler(fileController.deleteFile)
);

module.exports = router;
