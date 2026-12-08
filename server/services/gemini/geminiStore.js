"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_DIR = path.join(__dirname, "../../data/gemini");

function storeDir(explicit) {
  const dir = explicit || process.env.GEMINI_INTEGRATION_DIR || DEFAULT_DIR;
  return path.resolve(dir);
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function clampTemperature(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) return fallback;
  return Math.round(n * 10) / 10;
}

function defaultConfig() {
  return {
    apiEnabled: false,
    model: "gemini-2.5-flash",
    updatedAt: null,
    connectionStatus: "unknown",
    connectionCheckedAt: null,
    connectionMessage: "",
    processing: { pdfEnabled: true, imageEnabled: true, maxFileMb: 12 },
    extraction: { outputLimit: 8192, timeoutMs: 60000, temperature: 0 }
  };
}

function normalizeConfig(config) {
  const base = defaultConfig();
  const raw = config && typeof config === "object" ? config : {};
  const processing = raw.processing && typeof raw.processing === "object" ? raw.processing : {};
  const extraction = raw.extraction && typeof raw.extraction === "object" ? raw.extraction : {};
  const connectionStatus = raw.connectionStatus === "connected" || raw.connectionStatus === "failed" ? raw.connectionStatus : "unknown";
  return {
    apiEnabled: raw.apiEnabled === true,
    model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim().slice(0, 64) : base.model,
    updatedAt: raw.updatedAt || null,
    connectionStatus,
    connectionCheckedAt: raw.connectionCheckedAt || null,
    connectionMessage: typeof raw.connectionMessage === "string" ? raw.connectionMessage.slice(0, 300) : "",
    processing: {
      pdfEnabled: processing.pdfEnabled !== false,
      imageEnabled: processing.imageEnabled !== false,
      maxFileMb: clampInt(processing.maxFileMb, 1, 12, base.processing.maxFileMb)
    },
    extraction: {
      outputLimit: clampInt(extraction.outputLimit, 256, 65536, base.extraction.outputLimit),
      timeoutMs: clampInt(extraction.timeoutMs, 5000, 180000, base.extraction.timeoutMs),
      temperature: clampTemperature(extraction.temperature, base.extraction.temperature)
    }
  };
}

function defaultState() {
  return {
    version: 1,
    config: defaultConfig(),
    sessions: [],
    usageLogs: []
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

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(file, { force: true }); } catch { /* replace */ }
    fs.renameSync(tmp, file);
  }
}

function integrationFile(dir) {
  return path.join(storeDir(dir), "integration.json");
}

function keyFile(dir) {
  return path.join(storeDir(dir), "api-key.local.json");
}

function documentsDir(dir) {
  return path.join(storeDir(dir), "documents");
}

function loadState(dir) {
  const state = readJson(integrationFile(dir), defaultState());
  const config = state && state.config && typeof state.config === "object" ? state.config : {};
  return {
    version: 1,
    config: normalizeConfig(config),
    sessions: Array.isArray(state && state.sessions) ? state.sessions : [],
    usageLogs: Array.isArray(state && state.usageLogs) ? state.usageLogs : []
  };
}

function saveState(dir, state) {
  const next = {
    version: 1,
    config: normalizeConfig(state.config),
    sessions: state.sessions,
    usageLogs: state.usageLogs.slice(-200)
  };
  writeJson(integrationFile(dir), next);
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
  writeJson(keyFile(dir), record);
  return { last4: record.last4, updatedAt: record.updatedAt };
}

let chain = Promise.resolve();
function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => undefined, () => undefined);
  return run;
}

module.exports = {
  DEFAULT_DIR,
  storeDir,
  documentsDir,
  defaultConfig,
  normalizeConfig,
  loadState,
  saveState,
  readKeyRecord,
  writeKeyRecord,
  withLock
};
