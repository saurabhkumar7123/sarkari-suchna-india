const path = require("path");

const logger = require("../../utils/logger");
const fileService = require("../../services/file.service");
const { resolveUrl } = require("../../utils/escapeHtml");

/** Permanent PDF storage (dashboard uploads, list, delete). No text extraction happens here. */
const pdfUploadDir = path.join(require("../../config/storagePaths").uploadsRoot, "pdf");
const { isPdfMime, isAllowedImageMime } = require("../../config/multer");

const MSG_INVALID_TYPE = "Only PDF, JPG, JPEG, PNG and WebP files are allowed";
const MSG_INVALID_SIGNATURE = "Uploaded file appears corrupted or invalid";

function uploadError(res, status, message) {
  return res.status(status).json({ success: false, message, error: message });
}

function hasAllowedUploadExtension(fileName, isImage) {
  const name = String(fileName || "").toLowerCase();
  return isImage ? /\.(png|jpe?g|webp)$/i.test(name) : /\.pdf$/i.test(name);
}

function hasAllowedFileSignature(buffer, isImage) {
  if (!buffer || buffer.length < 4) return false;
  if (!isImage) {
    return (
      buffer[0] === 0x25 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x44 &&
      buffer[3] === 0x46
    );
  }
  const isPng =
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8;
  const isWebp =
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50;
  return isPng || isJpeg || isWebp;
}

/**
 * Dashboard: POST /api/admin/pdf — persist file via multer, return public URL.
 * No text extraction, parsing, or generator extraction imports.
 */
const uploadPDF = async (req, res) => {
  try {
    if (!req.file) {
      return uploadError(res, 400, "No file uploaded");
    }

    const isImage = isAllowedImageMime(req.file.mimetype);
    const isPDF = isPdfMime(req.file.mimetype);

    if (!isImage && !isPDF) {
      return uploadError(res, 400, MSG_INVALID_TYPE);
    }

    if (!hasAllowedUploadExtension(req.file.originalname, isImage)) {
      fileService.unlink(req.file.path).catch(() => {});
      return uploadError(res, 400, MSG_INVALID_TYPE);
    }

    const fileBytes = await fileService.readFile(req.file.path);
    const fileHeader = fileBytes.subarray(0, 16);
    if (!hasAllowedFileSignature(fileHeader, isImage)) {
      fileService.unlink(req.file.path).catch(() => {});
      return uploadError(res, 400, MSG_INVALID_SIGNATURE);
    }

    const folder = isImage ? "image" : "pdf";
    const fileName = req.file.filename;
    const filePath = `/${folder}/${fileName}`;
    const absoluteUrl = resolveUrl(filePath);

    const titleRaw = req.body && (req.body.title || req.body.displayName);
    const title = titleRaw != null ? String(titleRaw).trim().slice(0, 240) : "";
    try {
      const mediaService = require("../../services/media.service");
      await mediaService.setMeta(folder, fileName, {
        title: title || undefined,
        originalName: req.file.originalname || fileName,
        mimeType: req.file.mimetype || null,
        size: req.file.size || null,
        uploadedAt: new Date().toISOString(),
        uploadedBy: req.user && (req.user.id || req.user.username || req.user.email) || null
      });
    } catch (metaErr) {
      logger.warn("pdf upload: media meta write failed", { message: metaErr.message });
    }

    logger.info("pdf upload (dashboard)", {
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size,
      urlFolder: folder
    });

    res.json({
      success: true,
      status: "success",
      fileName,
      path: filePath,
      absoluteUrl,
      title: title || null,
      // Keep legacy response field for compatibility with existing UI code.
      url: filePath,
      data: { fileName, path: filePath, absoluteUrl, title: title || null }
    });
  } catch (err) {
    logger.error("pdf upload (dashboard) failed", { message: err.message });
    res.status(500).json({ success: false, error: "Upload failed" });
  }
};

const getPDFList = async (req, res) => {
  try {
    const exists = await fileService.stat(pdfUploadDir).catch(() => null);
    if (!exists) return res.json([]);

    const files = await fileService.readdir(pdfUploadDir);

    const result = files.map((f) => ({
      name: f,
      url: "/pdf/" + f
    }));

    res.json(result);
  } catch (err) {
    console.error("LIST ERROR:", err);
    res.json([]);
  }
};

const deletePDF = async (req, res) => {
  try {
    const file = req.params.id;
    const filePath = path.join(pdfUploadDir, file);

    await fileService.unlink(filePath);

    res.json({ status: "deleted" });
  } catch {
    res.status(404).json({ error: "File not found" });
  }
};

module.exports = {
  uploadPDF,
  getPDFList,
  deletePDF
};
