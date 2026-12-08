"use strict";

const workspace = require("../../services/gemini/geminiWorkspace.service");
const geminiApi = require("../../services/gemini/geminiApi.service");

function sendError(res, err) {
  const status = Number.isInteger(err.statusCode) ? err.statusCode : 500;
  if (status >= 500) console.error("GEMINI ERROR:", err);
  return res.status(status).json({
    success: false,
    code: err.code || "gemini_error",
    message: status >= 500 ? "Gemini could not complete that action." : err.message,
    ...(err.details && status < 500 ? { details: err.details } : {}),
    ...(err.recruitmentDraftId ? { recruitmentDraftId: err.recruitmentDraftId, generatorHref: err.generatorHref || null } : {})
  });
}

async function status(_req, res) {
  return res.json({ success: true, data: geminiApi.publicConfig() });
}

async function saveConfig(req, res) {
  try {
    const data = await geminiApi.updateConfig(null, req.body || {});
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err);
  }
}

async function saveKey(req, res) {
  try {
    const data = await geminiApi.updateKey(null, req.body && req.body.apiKey);
    return res.json({ success: true, data, message: "API key saved on this server. It is not shown again." });
  } catch (err) {
    return sendError(res, err);
  }
}

async function testConnection(_req, res) {
  try {
    const data = await geminiApi.testConnection(null);
    return res.json({ success: true, data, message: "Gemini accepted the test request." });
  } catch (err) {
    return sendError(res, err);
  }
}

async function processing(_req, res) {
  return res.json({ success: true, data: geminiApi.listProcessing() });
}

async function processDocument(req, res) {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, code: "gemini_file_missing", message: "Choose a PDF or image. Nothing was sent." });
    }
    const hinted = String((req.body && req.body.kind) || "").toLowerCase();
    const kind = hinted === "pdf" || hinted === "image"
      ? hinted
      : (String(req.file.mimetype || "").toLowerCase() === "application/pdf" ? "pdf" : "image");
    const extracted = await geminiApi.extractDocument(null, {
      kind,
      mimeType: req.file.mimetype,
      buffer: req.file.buffer,
      fileName: req.file.originalname
    });
    const created = await workspace.createSession({
      kind,
      fileName: req.file.originalname,
      note: "gemini_api",
      file: { buffer: req.file.buffer, size: req.file.size, originalname: req.file.originalname }
    });
    const session = await workspace.paste(created.id, extracted.text, "gemini_api");
    return res.status(201).json({
      success: true,
      data: { session, model: extracted.model },
      message: "Gemini extracted the notice. Approve it before creating a Generator draft. Nothing was published."
    });
  } catch (err) {
    return sendError(res, err);
  }
}

async function logs(_req, res) {
  return res.json({ success: true, data: geminiApi.listLogs() });
}

async function listSessions(_req, res) {
  return res.json({ success: true, data: workspace.listSessions() });
}

async function createSession(req, res) {
  try {
    const body = req.body || {};
    const data = await workspace.createSession({
      kind: body.kind,
      fileName: body.fileName,
      note: body.note,
      file: req.file
        ? { buffer: req.file.buffer, size: req.file.size, originalname: req.file.originalname }
        : null
    });
    return res.status(201).json({ success: true, data });
  } catch (err) {
    return sendError(res, err);
  }
}

async function getSession(req, res) {
  try {
    return res.json({ success: true, data: workspace.getSession(req.params.id) });
  } catch (err) {
    return sendError(res, err);
  }
}

async function downloadDocument(req, res) {
  try {
    const file = workspace.documentPath(req.params.id);
    return res.download(file.full, file.fileName);
  } catch (err) {
    return sendError(res, err);
  }
}

async function paste(req, res) {
  try {
    const data = await workspace.paste(req.params.id, req.body && req.body.text);
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err);
  }
}

async function review(req, res) {
  try {
    const data = await workspace.review(req.params.id, { decision: req.body && req.body.decision, note: req.body && req.body.note });
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err);
  }
}

async function duplicates(req, res) {
  try {
    const data = await workspace.duplicates(req.params.id);
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err);
  }
}

async function createDraft(req, res) {
  try {
    const data = await workspace.createDraft(req.params.id, req.body || {});
    return res.status(201).json({ success: true, data, message: "Draft saved for Generator Preview. Nothing was published." });
  } catch (err) {
    return sendError(res, err);
  }
}

async function prepareApi(req, res) {
  try {
    const data = await workspace.prepareApi(req.params.id);
    return res.json({ success: true, data, message: "Gemini API request completed. Nothing was published." });
  } catch (err) {
    return sendError(res, err);
  }
}

module.exports = {
  status,
  saveConfig,
  saveKey,
  testConnection,
  processing,
  processDocument,
  logs,
  listSessions,
  createSession,
  getSession,
  downloadDocument,
  paste,
  review,
  duplicates,
  createDraft,
  prepareApi
};
