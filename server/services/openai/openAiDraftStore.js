"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_DIR = path.join(__dirname, "../../data/openai-draft");
const MODELS = Object.freeze(["gpt-4o-mini", "gpt-4o"]);
const DEFAULT_MODEL = "gpt-4o-mini";

function storeDir(explicit) {
  return path.resolve(explicit || process.env.OPENAI_DRAFT_DIR || DEFAULT_DIR);
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function defaultConfig() {
  return {
    processingEnabled: false,
    model: DEFAULT_MODEL,
    updatedAt: null,
    connectionStatus: "not_tested",
    connectionCheckedAt: null,
    connectionMessage: "",
    limits: { maxInputChars: 120000, maxOutputTokens: 2048 }
  };
}

function normalizeConfig(raw) {
  const base = defaultConfig();
  const config = raw && typeof raw === "object" ? raw : {};
  const limits = config.limits && typeof config.limits === "object" ? config.limits : {};
  const model = MODELS.includes(config.model) ? config.model : base.model;
  const status = ["not_tested", "ready", "locked", "failed"].includes(config.connectionStatus) ? config.connectionStatus : "not_tested";
  return {
    processingEnabled: config.processingEnabled === true,
    model,
    updatedAt: config.updatedAt || null,
    connectionStatus: status,
    connectionCheckedAt: config.connectionCheckedAt || null,
    connectionMessage: typeof config.connectionMessage === "string" ? config.connectionMessage.slice(0, 300) : "",
    limits: {
      maxInputChars: clampInt(limits.maxInputChars, 1000, 120000, base.limits.maxInputChars),
      maxOutputTokens: clampInt(limits.maxOutputTokens, 256, 4096, base.limits.maxOutputTokens)
    }
  };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err && err.code === "ENOENT") return fallback;
    throw err;
  }
}

function writeJson(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: mode || 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(file, { force: true }); } catch { /* replace */ }
    fs.renameSync(tmp, file);
  }
}

function configFile(dir) {
  return path.join(storeDir(dir), "config.json");
}

function keyFile(dir) {
  return path.join(storeDir(dir), "api-key.local.json");
}

function logFile(dir) {
  return path.join(storeDir(dir), "processing-log.json");
}

function loadConfig(dir) {
  const raw = readJson(configFile(dir), null);
  return normalizeConfig(raw && raw.config ? raw.config : raw);
}

function saveConfig(dir, config) {
  const next = normalizeConfig(config);
  writeJson(configFile(dir), { version: 1, config: next });
  return next;
}

function readKeyRecord(dir) {
  const record = readJson(keyFile(dir), null);
  if (!record || typeof record.secret !== "string" || record.secret.length < 8) return null;
  return { secret: record.secret, last4: String(record.last4 || record.secret.slice(-4)), updatedAt: record.updatedAt || null };
}

function writeKeyRecord(dir, secret) {
  if (!secret) {
    try { fs.rmSync(keyFile(dir), { force: true }); } catch { /* already absent */ }
    return null;
  }
  const record = { secret, last4: secret.slice(-4), updatedAt: new Date().toISOString() };
  writeJson(keyFile(dir), record, 0o600);
  return { last4: record.last4, updatedAt: record.updatedAt };
}

function appendLog(dir, entry) {
  const current = readJson(logFile(dir), { version: 1, entries: [] });
  const entries = Array.isArray(current.entries) ? current.entries : [];
  entries.unshift(entry);
  writeJson(logFile(dir), { version: 1, entries: entries.slice(0, 100) });
  return entries.slice(0, 100);
}

function listLog(dir) {
  const current = readJson(logFile(dir), { entries: [] });
  return Array.isArray(current.entries) ? current.entries : [];
}

module.exports = {
  MODELS,
  DEFAULT_MODEL,
  storeDir,
  loadConfig,
  saveConfig,
  readKeyRecord,
  writeKeyRecord,
  appendLog,
  listLog
};
