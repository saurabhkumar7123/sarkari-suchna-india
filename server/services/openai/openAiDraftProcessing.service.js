"use strict";

/**
 * Admin status for OpenAI recruitment-draft processing.
 * Uses the existing openAiChat client and its paid-AI lock.
 * This module does not call OpenAI, does not create drafts, and does not publish.
 */

const { PAID_AI_HARD_LOCKED } = require("../../lib/recruitment/documentIntelligence/aiProvider");
const { isOpenAiConfigured, resolveModel } = require("../openAiChat.service");
const { getAutomationFlags, isAutoPublishBlocked } = require("../../config/automationFlags");
const { isRecruitmentPipelineEnabled } = require("../../config/recruitmentPipeline");
const store = require("./openAiDraftStore");

function scrub(value) {
  return String(value || "")
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, "sk-redacted")
    .replace(/Bearer\s+\S+/gi, "Bearer redacted")
    .slice(0, 300);
}

function fail(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function keyStatus(dir) {
  const envKey = String(process.env.OPENAI_API_KEY || "").trim();
  const local = store.readKeyRecord(dir);
  if (envKey.length >= 8) return { configured: true, source: "environment", last4: envKey.slice(-4) };
  if (local) return { configured: true, source: "server-file", last4: local.last4 };
  return { configured: false, source: "missing", last4: null };
}

function publicStatus(dir) {
  const config = store.loadConfig(dir);
  const key = keyStatus(dir);
  const flags = getAutomationFlags();
  const locked = PAID_AI_HARD_LOCKED === true;
  const switchOn = config.processingEnabled === true;
  const effective = switchOn && key.configured && locked !== true && isOpenAiConfigured() === true;
  let reason = "AI Draft Processing बंद है। कोई ड्राफ्ट नहीं बना।";
  let nextAction = "स्विच बंद रहने दें जब तक एडमिन जान-बूझकर इसे चालू न करे।";
  let statusLabel = "बंद";
  if (locked) {
    reason = "इस बिल्ड में पेड OpenAI लॉक है। कोई अनुरोध नहीं भेजा जाता।";
    nextAction = "लॉक हटे बिना ड्राफ्ट प्रोसेसिंग शुरू नहीं होगी। Gemini API अलग स्क्रीन है।";
    statusLabel = "लॉक";
  } else if (!key.configured) {
    reason = "OpenAI API कुंजी सेट नहीं है।";
    nextAction = "कुंजी सर्वर पर सेव करें। वह ब्राउज़र में दोबारा नहीं दिखेगी।";
    statusLabel = "कुंजी नहीं";
  } else if (!switchOn) {
    reason = "AI Draft Processing स्विच बंद है।";
    nextAction = "चालू करने से पहले Recruitment Pipeline और Worker की स्थिति देख लें।";
  } else if (effective) {
    reason = "सेटिंग तैयार है। इस स्टेटस कॉल ने कोई ड्राफ्ट नहीं बनाया।";
    nextAction = "मैन्युअल YES/NO और पब्लिश जस के तस रहेंगे।";
    statusLabel = "तैयार";
  }
  const logs = store.listLog(dir);
  const last = logs[0] || null;
  return {
    screen: "openai-draft-processing",
    separateFrom: "gemini-api",
    paidAiLocked: locked,
    processingEnabled: switchOn,
    effectiveProcessing: effective === true,
    statusLabel,
    reason,
    nextAction,
    keyConfigured: key.configured === true,
    keySource: key.source,
    keyLast4: key.last4,
    model: config.model,
    models: store.MODELS,
    environmentModel: resolveModel(null),
    limits: config.limits,
    limitCeiling: { maxInputChars: 120000, maxOutputTokens: 4096 },
    connectionStatus: config.connectionStatus,
    connectionCheckedAt: config.connectionCheckedAt,
    connectionMessage: config.connectionMessage,
    lastExecution: last ? { at: last.at, outcome: last.outcome, message: last.message } : null,
    autoPublishLocked: isAutoPublishBlocked() === true,
    manualReviewUnchanged: true,
    dependencies: {
      recruitmentPipeline: {
        ready: isRecruitmentPipelineEnabled() === true,
        label: "Recruitment Pipeline",
        nextAction: isRecruitmentPipelineEnabled() === true ? "पाइपलाइन चालू है।" : "पाइपलाइन बंद है। इसे यहाँ से चालू नहीं किया गया।"
      },
      monitoring: {
        ready: flags.PRODUCTION_MONITORING_ENABLED === true,
        label: "Monitoring",
        nextAction: flags.PRODUCTION_MONITORING_ENABLED === true ? "मॉनिटरिंग फ्लैग चालू है।" : "मॉनिटरिंग फ्लैग बंद है।"
      },
      worker: {
        ready: flags.WORKER_ACTIVATION_ENABLED === true,
        label: "Worker",
        nextAction: "फ्लैग वर्कर की अनुमति है। प्रक्रिया जुड़ी है या नहीं, यह Pipeline स्क्रीन बताती है।"
      },
      openAiApi: {
        ready: key.configured === true && locked !== true,
        label: "OpenAI API",
        nextAction: locked ? "पेड OpenAI लॉक है। कोई कॉल नहीं हुई।" : key.configured ? "कुंजी मौजूद है।" : "कुंजी नहीं है।"
      }
    },
    updatedAt: config.updatedAt
  };
}

function remember(dir, outcome, message) {
  store.appendLog(dir, {
    at: new Date().toISOString(),
    outcome,
    message: scrub(message),
    network: false
  });
}

function assertNoSecret(body) {
  if (!body || typeof body !== "object") return;
  if (Object.prototype.hasOwnProperty.call(body, "apiKey") || Object.prototype.hasOwnProperty.call(body, "secret")) {
    throw fail(400, "openai_config_rejected", "API कुंजी इस फ़ॉर्म से नहीं बदलती। कुछ नहीं सेव हुआ।");
  }
}

async function updateConfig(dir, body) {
  assertNoSecret(body || {});
  const input = body && typeof body === "object" ? body : {};
  const current = store.loadConfig(dir);
  const next = { ...current, limits: { ...current.limits } };
  if (typeof input.processingEnabled === "boolean") next.processingEnabled = input.processingEnabled;
  if (input.model != null) {
    const model = String(input.model).trim();
    if (!store.MODELS.includes(model)) throw fail(400, "openai_model_invalid", "सूची में से मॉडल चुनें। कुछ नहीं सेव हुआ।");
    next.model = model;
  }
  if (input.limits && typeof input.limits === "object") {
    if (input.limits.maxInputChars != null) next.limits.maxInputChars = input.limits.maxInputChars;
    if (input.limits.maxOutputTokens != null) next.limits.maxOutputTokens = input.limits.maxOutputTokens;
  }
  next.updatedAt = new Date().toISOString();
  store.saveConfig(dir, next);
  remember(dir, next.processingEnabled ? "switch_on" : "switch_saved", "Settings saved. No OpenAI request was sent.");
  return publicStatus(dir);
}

async function updateKey(dir, apiKey) {
  const value = apiKey == null ? "" : String(apiKey).trim();
  if (value && (value.length < 8 || value.length > 256 || /\s/.test(value))) {
    throw fail(400, "openai_key_invalid", "कुंजी 8 से 256 अक्षरों की हो, या खाली छोड़कर हटाएँ। कुछ नहीं सेव हुआ।");
  }
  store.writeKeyRecord(dir, value || null);
  const config = store.loadConfig(dir);
  config.connectionStatus = "not_tested";
  config.connectionCheckedAt = null;
  config.connectionMessage = value ? "कुंजी सर्वर पर सेव हुई। कोई अनुरोध नहीं भेजा गया।" : "कुंजी हटाई गई।";
  config.updatedAt = new Date().toISOString();
  store.saveConfig(dir, config);
  remember(dir, value ? "key_saved" : "key_cleared", config.connectionMessage);
  return publicStatus(dir);
}

async function testConnection(dir) {
  const status = publicStatus(dir);
  let connectionStatus = "failed";
  let message = "Readiness check did not call OpenAI.";
  if (status.paidAiLocked) {
    connectionStatus = "locked";
    message = "Paid OpenAI is locked in this build. No request was sent.";
  } else if (!status.keyConfigured) {
    connectionStatus = "failed";
    message = "API key is missing. No request was sent.";
  } else if (!status.processingEnabled) {
    connectionStatus = "ready";
    message = "Key is stored, but AI Draft Processing is OFF. No request was sent.";
  } else {
    connectionStatus = "ready";
    message = "Local readiness passed. No request was sent to OpenAI.";
  }
  const config = store.loadConfig(dir);
  config.connectionStatus = connectionStatus;
  config.connectionCheckedAt = new Date().toISOString();
  config.connectionMessage = message;
  store.saveConfig(dir, config);
  remember(dir, `connection_${connectionStatus}`, message);
  return publicStatus(dir);
}

function listHistory(dir) {
  return store.listLog(dir).map((entry) => ({
    at: entry.at || null,
    outcome: entry.outcome || null,
    message: scrub(entry.message),
    network: false
  }));
}

module.exports = {
  publicStatus,
  updateConfig,
  updateKey,
  testConnection,
  listHistory
};
