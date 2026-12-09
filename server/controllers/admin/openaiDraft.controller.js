"use strict";

const openaiDraft = require("../../services/openai/openAiDraftProcessing.service");

function sendError(res, err) {
  const status = Number.isInteger(err.statusCode) ? err.statusCode : 500;
  return res.status(status).json({
    success: false,
    code: err.code || "openai_draft_error",
    message: status >= 500 ? "OpenAI draft settings could not be saved." : err.message
  });
}

function status(_req, res) {
  return res.json({ success: true, data: openaiDraft.publicStatus() });
}

async function saveConfig(req, res) {
  try {
    const data = await openaiDraft.updateConfig(null, req.body || {});
    return res.json({ success: true, data, message: "Settings saved. No draft was created." });
  } catch (err) {
    return sendError(res, err);
  }
}

async function saveKey(req, res) {
  try {
    const data = await openaiDraft.updateKey(null, req.body && req.body.apiKey);
    return res.json({ success: true, data, message: "API key saved on this server. It is not shown again." });
  } catch (err) {
    return sendError(res, err);
  }
}

async function testConnection(_req, res) {
  try {
    const data = await openaiDraft.testConnection(null);
    return res.json({ success: true, data, message: data.connectionMessage });
  } catch (err) {
    return sendError(res, err);
  }
}

function logs(_req, res) {
  return res.json({ success: true, data: { entries: openaiDraft.listHistory(), network: false } });
}

module.exports = { status, saveConfig, saveKey, testConnection, logs };
