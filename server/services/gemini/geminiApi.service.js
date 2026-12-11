"use strict";

const { isAutoPublishBlocked } = require("../../config/automationFlags");
const { GEMINI_WEB_PROMPT } = require("./recruitmentJson");
const store = require("./geminiStore");
const transport = require("./geminiTransport");

const MODELS = Object.freeze(["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"]);
const WEB_URL = "https://gemini.google.com/";
const API_HOST = "https://generativelanguage.googleapis.com/v1beta/models";

let sendRequest = transport.sendGeminiRequest;

function fail(statusCode, code, message, details) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details) err.details = details;
  return err;
}

function setTransport(fn) {
  sendRequest = typeof fn === "function" ? fn : transport.sendGeminiRequest;
}

function publicConfig(dir) {
  const state = store.loadState(dir);
  const key = store.readKeyRecord(dir);
  const sent = state.usageLogs.filter((row) => row && row.network === true).length;
  return {
    apiEnabled: state.config.apiEnabled === true,
    networkLocked: state.config.apiEnabled !== true,
    keyConfigured: Boolean(key),
    keyLast4: key ? key.last4 : null,
    model: state.config.model,
    models: MODELS,
    connectionStatus: state.config.connectionStatus,
    connectionCheckedAt: state.config.connectionCheckedAt,
    connectionMessage: state.config.connectionMessage,
    processing: state.config.processing,
    extraction: state.config.extraction,
    callsAttempted: state.usageLogs.length,
    callsSent: sent,
    autoPublishLocked: isAutoPublishBlocked() === true,
    automaticProcessing: false,
    webUrl: WEB_URL,
    webPrompt: GEMINI_WEB_PROMPT,
    updatedAt: state.config.updatedAt
  };
}

function logUsage(dir, entry) {
  return store.withLock(async () => {
    const state = store.loadState(dir);
    state.usageLogs.push({
      at: new Date().toISOString(),
      outcome: entry.outcome,
      network: entry.network === true,
      model: entry.model || null,
      sessionId: entry.sessionId || null,
      message: String(entry.message || "").slice(0, 300)
    });
    store.saveState(dir, state);
  });
}

async function rememberConnection(dir, status, message) {
  return store.withLock(async () => {
    const state = store.loadState(dir);
    state.config.connectionStatus = status === "connected" ? "connected" : status === "failed" ? "failed" : "unknown";
    state.config.connectionCheckedAt = new Date().toISOString();
    state.config.connectionMessage = String(message || "").slice(0, 300);
    state.config.updatedAt = state.config.connectionCheckedAt;
    store.saveState(dir, state);
  });
}

function assertModel(model) {
  if (model && !MODELS.includes(model)) {
    throw fail(400, "gemini_model_invalid", "Choose a listed Gemini model. Nothing was saved.");
  }
}

function readProcessing(body, current) {
  if (!Object.prototype.hasOwnProperty.call(body, "processing")) return null;
  const input = body.processing;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw fail(400, "gemini_processing_invalid", "PDF and image settings were not valid. Nothing was saved.");
  }
  const next = { ...current };
  if (typeof input.pdfEnabled === "boolean") next.pdfEnabled = input.pdfEnabled;
  if (typeof input.imageEnabled === "boolean") next.imageEnabled = input.imageEnabled;
  if (input.maxFileMb != null) {
    const maxFileMb = Number(input.maxFileMb);
    if (!Number.isInteger(maxFileMb) || maxFileMb < 1 || maxFileMb > 12) {
      throw fail(400, "gemini_file_limit", "The file limit must be a whole number from 1 to 12 MB. Nothing was saved.");
    }
    next.maxFileMb = maxFileMb;
  }
  return next;
}

function readExtraction(body, current) {
  if (!Object.prototype.hasOwnProperty.call(body, "extraction")) return null;
  const input = body.extraction;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw fail(400, "gemini_extraction_invalid", "Extraction settings were not valid. Nothing was saved.");
  }
  const next = { ...current };
  if (input.outputLimit != null) {
    const outputLimit = Number(input.outputLimit);
    if (!Number.isInteger(outputLimit) || outputLimit < 256 || outputLimit > 65536) {
      throw fail(400, "gemini_output_limit", "Output limit must be a whole number from 256 to 65536. Nothing was saved.");
    }
    next.outputLimit = outputLimit;
  }
  if (input.timeoutMs != null) {
    const timeoutMs = Number(input.timeoutMs);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 5000 || timeoutMs > 180000) {
      throw fail(400, "gemini_timeout", "Timeout must be a whole number from 5000 to 180000 milliseconds. Nothing was saved.");
    }
    next.timeoutMs = timeoutMs;
  }
  if (input.temperature != null) {
    const temperature = Number(input.temperature);
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 1) {
      throw fail(400, "gemini_temperature", "Temperature must be from 0 to 1. Nothing was saved.");
    }
    next.temperature = Math.round(temperature * 10) / 10;
  }
  return next;
}

async function updateConfig(dir, input) {
  const body = input && typeof input === "object" ? input : {};
  if (Object.prototype.hasOwnProperty.call(body, "apiKey") || Object.prototype.hasOwnProperty.call(body, "networkAllowed")) {
    throw fail(400, "gemini_config_rejected", "API key and network lock are not changed by this form.");
  }
  const processingBody = body.processing && typeof body.processing === "object" ? body.processing : {};
  if (body.automaticProcessing === true || body.autoProcess === true || processingBody.automatic === true) {
    throw fail(400, "gemini_automatic_processing_locked", "Automatic Gemini processing stays off. Nothing was saved and nothing was sent.");
  }
  const model = body.model != null ? String(body.model).trim() : null;
  assertModel(model);
  const current = store.loadState(dir).config;
  const processing = readProcessing(body, current.processing);
  const extraction = readExtraction(body, current.extraction);
  return store.withLock(async () => {
    const state = store.loadState(dir);
    if (typeof body.apiEnabled === "boolean") {
      state.config.apiEnabled = body.apiEnabled;
      if (body.apiEnabled === false) {
        state.config.connectionStatus = "unknown";
        state.config.connectionMessage = "API is OFF. No request is sent until it is enabled.";
      }
    }
    if (model) state.config.model = model;
    if (processing) state.config.processing = processing;
    if (extraction) state.config.extraction = extraction;
    state.config.updatedAt = new Date().toISOString();
    store.saveState(dir, state);
    return publicConfig(dir);
  });
}

async function updateKey(dir, apiKey) {
  const value = apiKey == null ? "" : String(apiKey).trim();
  if (value && (value.length < 8 || value.length > 256)) {
    throw fail(400, "gemini_key_invalid", "A key must be 8–256 characters, or leave the field empty to clear it. Nothing was saved.");
  }
  return store.withLock(async () => {
    store.writeKeyRecord(dir, value || null);
    const state = store.loadState(dir);
    state.config.connectionStatus = "unknown";
    state.config.connectionCheckedAt = null;
    state.config.connectionMessage = value ? "Key saved locally. Run Test connection before processing a notice." : "Key cleared. No request can be sent.";
    state.config.updatedAt = new Date().toISOString();
    store.saveState(dir, state);
    return publicConfig(dir);
  });
}

function buildRequestPreview(dir, structuredText) {
  const state = store.loadState(dir);
  const model = state.config.model || MODELS[0];
  return {
    method: "POST",
    url: `${API_HOST}/${encodeURIComponent(model)}:generateContent`,
    sent: false,
    body: {
      contents: [{ role: "user", parts: [{ text: String(structuredText || "").slice(0, 20000) }] }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: state.config.extraction.temperature,
        maxOutputTokens: state.config.extraction.outputLimit
      }
    }
  };
}

async function requireReady(dir, sessionId) {
  const status = publicConfig(dir);
  if (status.apiEnabled !== true) {
    await logUsage(dir, { outcome: "blocked_disabled", model: status.model, sessionId, network: false, message: "API switch is OFF" });
    throw fail(409, "gemini_api_disabled", "Gemini API is OFF. No request was sent.");
  }
  if (status.keyConfigured !== true) {
    await logUsage(dir, { outcome: "blocked_no_key", model: status.model, sessionId, network: false, message: "No API key is saved" });
    throw fail(409, "gemini_api_key_missing", "Gemini API has no key. No request was sent.");
  }
  const key = store.readKeyRecord(dir);
  return { status, secret: key.secret };
}

function generationConfig(status, json) {
  return {
    temperature: status.extraction.temperature,
    maxOutputTokens: status.extraction.outputLimit,
    ...(json ? { responseMimeType: "application/json" } : {})
  };
}

async function callGemini(dir, { sessionId, outcomeOk, outcomeFail, parts, json, message, accept }) {
  const ready = await requireReady(dir, sessionId);
  try {
    const result = await sendRequest({
      apiKey: ready.secret,
      model: ready.status.model,
      timeoutMs: ready.status.extraction.timeoutMs,
      parts,
      generationConfig: generationConfig(ready.status, json)
    });
    const reply = { text: result && result.text ? String(result.text) : "", model: ready.status.model };
    if (typeof accept === "function" && accept(reply) !== true) {
      const unexpected = fail(502, "gemini_test_unexpected", "Gemini replied, but the test phrase was missing.");
      unexpected.network = true;
      throw unexpected;
    }
    await logUsage(dir, {
      outcome: outcomeOk,
      network: true,
      model: ready.status.model,
      sessionId,
      message: message || "Request sent"
    });
    return reply;
  } catch (err) {
    await logUsage(dir, {
      outcome: outcomeFail,
      network: err && err.network === true,
      model: ready.status.model,
      sessionId,
      message: err && err.message ? err.message : "Request failed"
    });
    if (err && err.statusCode) throw err;
    throw fail(502, "gemini_transport_error", err && err.message ? err.message : "Gemini request failed.");
  }
}

async function testConnection(dir) {
  try {
    await callGemini(dir, {
      outcomeOk: "test_ok",
      outcomeFail: "test_failed",
      json: false,
      message: "Test connection",
      parts: [{ text: "Reply with exactly: connected" }],
      accept: (reply) => /connected/i.test(reply.text || "")
    });
    await rememberConnection(dir, "connected", "Gemini accepted the test request.");
    return publicConfig(dir);
  } catch (err) {
    await rememberConnection(dir, "failed", err && err.message ? err.message : "Test connection failed.");
    throw err;
  }
}

function mimeFor(kind, mimeType) {
  const given = String(mimeType || "").toLowerCase();
  if (kind === "pdf") return given === "application/pdf" ? given : "application/pdf";
  if (given.startsWith("image/")) return given;
  return "image/png";
}

async function extractDocument(dir, input) {
  const body = input && typeof input === "object" ? input : {};
  const kind = String(body.kind || "").toLowerCase();
  if (kind !== "pdf" && kind !== "image") {
    throw fail(400, "gemini_document_kind", "Choose a PDF or an image. Nothing was sent.");
  }
  const status = publicConfig(dir);
  if (kind === "pdf" && status.processing.pdfEnabled !== true) {
    await logUsage(dir, { outcome: "blocked_pdf", model: status.model, network: false, message: "PDF processing is off" });
    throw fail(409, "gemini_pdf_disabled", "PDF processing is off. No request was sent.");
  }
  if (kind === "image" && status.processing.imageEnabled !== true) {
    await logUsage(dir, { outcome: "blocked_image", model: status.model, network: false, message: "Image processing is off" });
    throw fail(409, "gemini_image_disabled", "Image processing is off. No request was sent.");
  }
  const buffer = body.buffer;
  const size = buffer && buffer.length ? buffer.length : 0;
  const maxBytes = status.processing.maxFileMb * 1024 * 1024;
  if (!size) throw fail(400, "gemini_file_missing", "Choose a PDF or image. Nothing was sent.");
  if (size > maxBytes) {
    throw fail(400, "gemini_file_too_large", `The file must be ${status.processing.maxFileMb} MB or smaller. Nothing was sent.`);
  }
  const fileName = String(body.fileName || "notice").slice(0, 120);
  return callGemini(dir, {
    outcomeOk: "process_ok",
    outcomeFail: "process_failed",
    json: true,
    message: fileName,
    parts: [
      { text: `${GEMINI_WEB_PROMPT}\nDocument: ${fileName}` },
      { inlineData: { mimeType: mimeFor(kind, body.mimeType), data: Buffer.from(buffer).toString("base64") } }
    ]
  });
}

async function prepareApiCall(dir, { sessionId, structuredText }) {
  const result = await callGemini(dir, {
    sessionId,
    outcomeOk: "sent",
    outcomeFail: "request_failed",
    json: true,
    message: "Prepared recruitment JSON",
    parts: [{ text: String(structuredText || "").slice(0, 20000) }]
  });
  return { text: result.text, network: true, model: result.model };
}

function listLogs(dir) {
  const state = store.loadState(dir);
  return state.usageLogs.slice(-100).reverse();
}

function listProcessing(dir) {
  const state = store.loadState(dir);
  return state.sessions.filter((row) => {
    const note = row.document && row.document.note;
    const source = row.structured && row.structured.source;
    return note === "gemini_api" || source === "gemini_api";
  }).slice(-40).reverse().map((row) => ({
    id: row.id,
    status: row.status,
    kind: row.document ? row.document.kind : null,
    fileName: row.document ? row.document.fileName : "",
    title: row.structured && row.structured.recruitment ? row.structured.recruitment.title : "",
    source: row.structured ? row.structured.source : null,
    draftId: row.draftId || null,
    recruitmentId: row.recruitmentId || null,
    validationOk: row.validation ? row.validation.ok === true : false,
    warningCount: row.validation && Array.isArray(row.validation.warnings) ? row.validation.warnings.length : 0,
    lastError: row.lastError || null,
    updatedAt: row.updatedAt
  }));
}

module.exports = {
  MODELS,
  WEB_URL,
  publicConfig,
  updateConfig,
  updateKey,
  testConnection,
  extractDocument,
  prepareApiCall,
  buildRequestPreview,
  listLogs,
  listProcessing,
  setTransport
};
