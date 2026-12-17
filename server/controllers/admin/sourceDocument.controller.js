"use strict";

const fs = require("fs");
const sourceDocuments = require("../../services/sourceDocument.service");
const { auditContextFromRequest } = require("../../services/associationAudit.service");

function sendError(res, err, fallback) {
  const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 500;
  const code = status < 500 && err && typeof err.code === "string" && /^[a-z][a-z0-9_]{2,63}$/.test(err.code) ? err.code : null;
  return res.status(status).json({
    success: false,
    ...(code ? { code } : {}),
    message: status < 500 && err && err.message ? err.message : fallback
  });
}

function actorOf(req) {
  try {
    return auditContextFromRequest(req, { workflow: "source_documents" }).actor;
  } catch {
    return req.user && req.user.username ? req.user.username : null;
  }
}

function bufferOf(file) {
  return file && file.buffer && file.buffer.length ? file.buffer : null;
}

const listForRecruitment = async (req, res) => {
  try {
    const data = await sourceDocuments.listForRecruitment(req.params.id);
    res.json({ success: true, data });
  } catch (err) {
    sendError(res, err, "Source documents could not be loaded.");
  }
};

const uploadForRecruitment = async (req, res) => {
  try {
    const file = req.file;
    const stored = await sourceDocuments.storeUpload({
      buffer: bufferOf(file),
      originalFilename: file && file.originalname,
      declaredMime: file && file.mimetype,
      recruitmentId: req.params.id,
      stage: req.body && req.body.stage,
      updateId: req.body && req.body.update_id,
      reviewId: req.body && req.body.review_id,
      recruitmentEventId: req.body && req.body.recruitment_event_id,
      sourceUrl: req.body && req.body.source_url,
      uploadedBy: actorOf(req)
    });
    res.status(stored.duplicate ? 200 : 201).json({
      success: true,
      data: stored.document,
      duplicate: stored.duplicate,
      message: stored.duplicate
        ? `This file is already Source Document #${stored.document.id}. It was not overwritten.`
        : `Source Document #${stored.document.id} stored. It is not public.`
    });
  } catch (err) {
    sendError(res, err, "The source document could not be stored.");
  }
};

const uploadForReview = async (req, res) => {
  try {
    const reviews = require("../../services/recruitmentReview.service");
    const review = await reviews.getReviewItemById(req.params.id);
    if (!review) {
      return res.status(404).json({ success: false, code: "review_not_found", message: "Review item not found. Nothing was stored." });
    }
    const file = req.file;
    const stored = await sourceDocuments.storeUpload({
      buffer: bufferOf(file),
      originalFilename: file && file.originalname,
      declaredMime: file && file.mimetype,
      recruitmentId: review.recruitment_id,
      updateId: review.update_id,
      reviewId: review.id,
      recruitmentEventId: review.recruitment_event_id,
      stage: (req.body && req.body.stage) || review.event_type || null,
      sourceUrl: review.source_url,
      uploadedBy: actorOf(req)
    });
    res.status(stored.duplicate ? 200 : 201).json({
      success: true,
      data: stored.document,
      duplicate: stored.duplicate,
      message: stored.duplicate
        ? `This file is already Source Document #${stored.document.id}. It was not overwritten.`
        : `Source Document #${stored.document.id} stored for this update. It is not public.`
    });
  } catch (err) {
    sendError(res, err, "The source document could not be stored.");
  }
};

const listForReview = async (req, res) => {
  try {
    const data = await sourceDocuments.listForReview(req.params.id);
    res.json({ success: true, data });
  } catch (err) {
    sendError(res, err, "Source documents could not be loaded.");
  }
};

const download = async (req, res) => {
  try {
    const opened = await sourceDocuments.readFile(req.params.id, {
      inline: String(req.query.disposition || "") === "inline"
    });
    const filename = opened.filename.replace(/["\r\n]/g, "");
    res.setHeader("Content-Type", opened.mimeType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", `${opened.inline ? "inline" : "attachment"}; filename="${filename}"`);
    fs.createReadStream(opened.full).pipe(res);
  } catch (err) {
    if (res.headersSent) return;
    sendError(res, err, "The source document could not be opened.");
  }
};

const remove = async (req, res) => {
  try {
    const data = await sourceDocuments.deleteDocument(req.params.id, {
      confirm: req.body && (req.body.confirm === true || req.body.confirm === "true"),
      actor: actorOf(req)
    });
    res.json({
      success: true,
      data,
      message: `Source Document #${data.id} was deleted. The recruitment, update, draft, and published page were not changed.`
    });
  } catch (err) {
    sendError(res, err, "The source document could not be deleted.");
  }
};

const stageProcessingPermission = async (req, res) => {
  try {
    const data = await sourceDocuments.stageProcessingPermission({
      recruitmentId: req.params.id,
      sourceDocumentId: req.query && req.query.source_document_id
    });
    res.json({ success: true, data });
  } catch (err) {
    sendError(res, err, "Gemini API permission could not be checked.");
  }
};

const processWithGemini = async (req, res) => {
  try {
    const data = await sourceDocuments.processWithGemini(req.params.id, {
      confirm: req.body && (req.body.confirm === true || req.body.confirm === "true"),
      authorize: req.body && (req.body.authorize === true || req.body.authorize === "true"),
      recruitmentId: req.body && req.body.recruitment_id,
      actor: actorOf(req)
    });
    res.json({
      success: true,
      data,
      message: "Gemini API returned text for this source document. Nothing was published."
    });
  } catch (err) {
    sendError(res, err, "Gemini API did not process this source document.");
  }
};

const setGeminiDecision = async (req, res) => {
  try {
    const data = await sourceDocuments.setReviewGeminiDecision({
      reviewId: req.params.id,
      decision: req.body && req.body.decision,
      confirmChange: Boolean(req.body && req.body.confirmChange === true),
      actor: actorOf(req)
    });
    res.json({
      success: true,
      data,
      message:
        data.decision === "yes"
          ? "Gemini API Draft is YES. The API is not called until you confirm a single file. No draft was created."
          : "Gemini API Draft is NO. The API will not be called. The update and source document stay available for manual processing."
    });
  } catch (err) {
    sendError(res, err, "The Gemini API choice could not be saved.");
  }
};

module.exports = {
  listForRecruitment,
  uploadForRecruitment,
  uploadForReview,
  listForReview,
  download,
  remove,
  stageProcessingPermission,
  processWithGemini,
  setGeminiDecision
};
