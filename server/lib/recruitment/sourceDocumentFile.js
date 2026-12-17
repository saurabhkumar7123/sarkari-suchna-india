"use strict";

const path = require("path");

const MAX_BYTES = 12 * 1024 * 1024;

const KIND_META = Object.freeze({
  pdf: { mime: "application/pdf", ext: ".pdf" },
  png: { mime: "image/png", ext: ".png" },
  jpeg: { mime: "image/jpeg", ext: ".jpg" },
  gif: { mime: "image/gif", ext: ".gif" },
  webp: { mime: "image/webp", ext: ".webp" }
});

function httpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function detectKind(buffer) {
  if (!buffer || buffer.length < 4) return null;
  if (buffer.subarray(0, 4).toString("latin1") === "%PDF") return "pdf";
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return "png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpeg";
  if (buffer.length >= 6) {
    const gif = buffer.subarray(0, 6).toString("latin1");
    if (gif === "GIF87a" || gif === "GIF89a") return "gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("latin1") === "RIFF" &&
    buffer.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "webp";
  }
  return null;
}

function declaredAgrees(declaredMime, kind) {
  const declared = String(declaredMime || "").toLowerCase().split(";")[0].trim();
  if (!declared || declared === "application/octet-stream") return true;
  const meta = KIND_META[kind];
  if (!meta) return false;
  if (kind === "jpeg") return declared === "image/jpeg" || declared === "image/jpg" || declared === "image/pjpeg";
  return declared === meta.mime;
}

function originalFilename(name) {
  const base = path.basename(String(name || "notice").replace(/\\/g, "/"));
  const cleaned = base.replace(/[\u0000-\u001f]/g, "").trim();
  return (cleaned || "notice").slice(0, 240);
}

/**
 * Validate bytes before anything is written. The stored MIME comes from the file contents.
 */
function inspectUpload(buffer, declaredMime) {
  const size = buffer && buffer.length ? buffer.length : 0;
  if (!size) throw httpError(400, "source_document_empty", "Choose a PDF or image. Nothing was stored.");
  if (size > MAX_BYTES) {
    throw httpError(400, "source_document_too_large", "The file must be 12 MB or smaller. Nothing was stored.");
  }
  const kind = detectKind(buffer);
  if (!kind) {
    throw httpError(400, "source_document_type", "Upload a PDF, PNG, JPEG, WEBP, or GIF. Nothing was stored.");
  }
  if (!declaredAgrees(declaredMime, kind)) {
    throw httpError(
      400,
      "source_document_type_mismatch",
      "The file contents do not match the declared type. Nothing was stored."
    );
  }
  return { kind, mimeType: KIND_META[kind].mime, ext: KIND_META[kind].ext, size };
}

function storedRelativeKey(id, checksum, ext) {
  const safeId = String(id).replace(/[^0-9]/g, "");
  const hash = String(checksum || "").replace(/[^a-f0-9]/gi, "").slice(0, 16);
  return `${safeId}/${safeId}-${hash}${ext}`;
}

/** Resolved path must stay inside the private root. */
function resolveInsideRoot(root, storageKey) {
  const base = path.resolve(root);
  const key = String(storageKey || "").replace(/\\/g, "/");
  if (!key || key.includes("\0") || path.isAbsolute(key)) {
    throw httpError(400, "source_document_path_invalid", "The stored file path is not usable.");
  }
  const full = path.resolve(base, ...key.split("/").filter(Boolean));
  const relative = path.relative(base, full);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw httpError(400, "source_document_path_invalid", "The stored file path is outside private storage.");
  }
  return full;
}

function assertPrivateRoot(root, uploadsRoot) {
  const privateRoot = path.resolve(root);
  const publicUploads = path.resolve(uploadsRoot);
  const relative = path.relative(publicUploads, privateRoot);
  const insideUploads = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  if (insideUploads) {
    throw httpError(500, "source_document_storage_public", "Source documents cannot be stored in the public upload directory.");
  }
  return privateRoot;
}

module.exports = {
  MAX_BYTES,
  KIND_META,
  detectKind,
  inspectUpload,
  originalFilename,
  storedRelativeKey,
  resolveInsideRoot,
  assertPrivateRoot,
  httpError
};
