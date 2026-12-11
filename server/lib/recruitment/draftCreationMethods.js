"use strict";

/**
 * Admin-chosen ways to create one Generator draft from a Monitoring review.
 * Gemini API automatic processing is not a method: a send happens only after
 * the admin selects one PDF or image and confirms that single request.
 */

const METHODS = Object.freeze({
  GEMINI_APP: "gemini_app",
  GEMINI_API: "gemini_api",
  DIRECT: "direct"
});

const METHOD_SET = new Set(Object.values(METHODS));

function httpError(statusCode, code, message, details) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details) err.details = details;
  return err;
}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function kindFromUrl(url) {
  const value = String(url || "");
  if (/\.pdf(\?|#|$)/i.test(value)) return "pdf";
  if (/\.(png|jpe?g|webp|gif)(\?|#|$)/i.test(value)) return "image";
  return null;
}

function pushFile(files, seen, entry) {
  const url = String(entry.url || "").trim();
  const kind = entry.kind === "pdf" || entry.kind === "image" ? entry.kind : kindFromUrl(url);
  if (!url || (kind !== "pdf" && kind !== "image")) return;
  const key = `${kind}:${url}`;
  if (seen.has(key) || files.length >= 12) return;
  seen.add(key);
  files.push({
    id: `file-${files.length + 1}`,
    kind,
    url: url.slice(0, 500),
    label: String(entry.label || (kind === "pdf" ? "PDF" : "Image")).slice(0, 160)
  });
}

/** PDFs and images already recorded on the review. Nothing is downloaded. */
function detectedDraftFiles(row) {
  const item = asObject(row);
  const raw = asObject(item.raw_notice);
  const processor = asObject(item.processor_output);
  const files = [];
  const seen = new Set();
  pushFile(files, seen, { url: item.source_url || raw.link || raw.source_url, label: "Source notice" });
  const buckets = []
    .concat(Array.isArray(raw.attachments) ? raw.attachments : [])
    .concat(Array.isArray(raw.pdfLinks) ? raw.pdfLinks : [])
    .concat(Array.isArray(processor.attachments) ? processor.attachments : []);
  for (const entry of buckets) {
    if (typeof entry === "string") pushFile(files, seen, { url: entry, label: "Detected file" });
    else {
      const obj = asObject(entry);
      pushFile(files, seen, {
        url: obj.url || obj.href || obj.path || obj.link,
        kind: obj.kind,
        label: obj.name || obj.fileName || obj.label || "Detected file"
      });
    }
  }
  const links = asObject(raw.links);
  pushFile(files, seen, { url: links.notificationPdf || links.pdf, label: "Notification PDF" });
  return files;
}

function fileBaseName(value) {
  const clean = String(value || "").split(/[?#]/)[0];
  let name = "";
  try {
    name = decodeURIComponent(clean.split(/[/\\]/).pop() || "");
  } catch {
    name = clean.split(/[/\\]/).pop() || "";
  }
  return name.trim();
}

function expectedDetectedName(row) {
  const fromUrl = fileBaseName(row && row.url);
  if (/\.(pdf|png|jpe?g|webp|gif)$/i.test(fromUrl)) return fromUrl.toLowerCase();
  const label = String((row && row.label) || "").trim();
  if (/\.(pdf|png|jpe?g|webp|gif)$/i.test(label)) return label.toLowerCase();
  return "";
}

function uploadedKind(file) {
  const name = fileBaseName(file && file.originalname).toLowerCase();
  const type = String((file && file.mimetype) || "").toLowerCase();
  const pdfName = name.endsWith(".pdf");
  const imageName = /\.(png|jpe?g|webp|gif)$/.test(name);
  const pdfType = type === "application/pdf";
  const imageType = type.startsWith("image/");
  if ((pdfName || pdfType) && !imageName && !imageType) return "pdf";
  if ((imageName || imageType) && !pdfName && !pdfType) return "image";
  return null;
}

function bytesMatchKind(buffer, kind) {
  if (!buffer || buffer.length < 4) return false;
  if (kind === "pdf") return buffer.subarray(0, 4).toString("latin1") === "%PDF";
  if (kind !== "image") return false;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
  if (buffer.length >= 6) {
    const gif = buffer.subarray(0, 6).toString("latin1");
    if (gif === "GIF87a" || gif === "GIF89a") return true;
  }
  return buffer.length >= 12
    && buffer.subarray(0, 4).toString("latin1") === "RIFF"
    && buffer.subarray(8, 12).toString("latin1") === "WEBP";
}

/**
 * One explicit Gemini API send. A list of files is refused before any request.
 * The uploaded bytes must be the one detected file the admin selected.
 * A different detected file is never substituted.
 */
function assertApiSelection({ confirmApi, file, selectedFileId, detected }) {
  if (confirmApi !== true) {
    throw httpError(409, "gemini_api_not_confirmed", "Confirm the Gemini API send before this file is processed. Nothing was sent.");
  }
  if (Array.isArray(file)) {
    throw httpError(400, "gemini_bulk_refused", "Only one PDF or image can be sent. Nothing was sent.");
  }
  const list = Array.isArray(detected) ? detected : [];
  const selected = selectedFileId == null || selectedFileId === "" ? "" : String(selectedFileId);
  const match = list.find((row) => row && row.id === selected);
  if (!match || (match.kind !== "pdf" && match.kind !== "image")) {
    throw httpError(400, "gemini_file_not_selected", "Select one detected PDF or image. Other detected files are not sent.");
  }
  if (!file || !file.buffer || !file.buffer.length) {
    throw httpError(400, "gemini_file_missing", "Choose the one PDF or image to send. Nothing was sent.");
  }
  const uploadedName = fileBaseName(file.originalname).toLowerCase();
  const expectedName = expectedDetectedName(match);
  const kind = uploadedKind(file);
  const sameName = !expectedName || uploadedName === expectedName;
  const sameKind = kind === match.kind && bytesMatchKind(file.buffer, match.kind);
  if (!sameName || !sameKind) {
    throw httpError(400, "gemini_file_mismatch", "The uploaded file is not the selected PDF or image. Nothing was sent.");
  }
  return {
    selectedFileId: match.id,
    kind: match.kind,
    fileName: (expectedName || uploadedName || "notice").slice(0, 120)
  };
}

module.exports = {
  METHODS,
  METHOD_SET,
  detectedDraftFiles,
  assertApiSelection,
  httpError
};
