"use strict";

/**
 * AI provider abstraction for document intelligence — FREE / LOCAL ONLY.
 *
 *   AI Provider
 *   ├── local:openai_compatible  llama.cpp server / LM Studio / vLLM on this machine
 *   │                            (POST {base}/v1/chat/completions, json_schema response_format)
 *   └── none                     no model configured → status "unavailable"
 *
 * Paid providers (OpenAI, Azure OpenAI, Anthropic, Gemini, …) are NOT implemented
 * and are hard-locked: selecting one, or pointing a local provider at a paid
 * vendor host, yields status "unavailable" with reason "paid_provider_forbidden".
 * Local endpoints must resolve to loopback (or a private LAN address when
 * LOCAL_AI_ALLOW_PRIVATE_NETWORK=true). No API key is read or sent.
 *
 * Environment:
 *   LOCAL_AI_PROVIDER            none (default) | openai_compatible
 *                                any other value → "unknown_provider" (deterministic only)
 *   LOCAL_AI_BASE_URL            default http://127.0.0.1:8080
 *   LOCAL_AI_MODEL               model id (required)
 *   LOCAL_AI_TIMEOUT_MS          per call, default 180000
 *   LOCAL_AI_MAX_INPUT_CHARS     prompt budget sent to the model, default 24000
 *   LOCAL_AI_ALLOW_PRIVATE_NETWORK  true → allow 10/8, 172.16/12, 192.168/16 hosts
 */

const logger = require("../../../utils/logger");

const PAID_AI_HARD_LOCKED = true;
/** Deterministic-only release: no model is ever called, whatever LOCAL_AI_* says. */
const LOCAL_AI_HARD_LOCKED = true;

const PROVIDER_IDS = Object.freeze({
  NONE: "none",
  OPENAI_COMPATIBLE: "openai_compatible"
});

const LOCAL_PROVIDER_IDS = Object.freeze(new Set([PROVIDER_IDS.OPENAI_COMPATIBLE]));

const PAID_PROVIDER_IDS = Object.freeze(
  new Set(["openai", "azure", "azure_openai", "anthropic", "claude", "gemini", "google", "vertex", "groq", "together", "mistral", "cohere", "deepseek", "openrouter", "perplexity", "fireworks", "xai"])
);

const PAID_VENDOR_HOST_RE =
  /(^|\.)(openai\.com|openai\.azure\.com|azure\.com|anthropic\.com|googleapis\.com|generativelanguage\.googleapis\.com|groq\.com|together\.xyz|together\.ai|mistral\.ai|cohere\.(?:ai|com)|deepseek\.com|openrouter\.ai|perplexity\.ai|fireworks\.ai|x\.ai)$/i;

const DEFAULT_BASE_URL = Object.freeze({
  [PROVIDER_IDS.OPENAI_COMPATIBLE]: "http://127.0.0.1:8080"
});

const DEFAULT_TIMEOUT_MS = 180000;
const DEFAULT_MAX_INPUT_CHARS = 24000;

const UNAVAILABLE_SKIP = "local_ai_unavailable";

function isLoopbackHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function isPrivateHost(host) {
  const h = String(host || "").toLowerCase();
  return /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(h) || /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * @returns {{ ok: true, url: URL } | { ok: false, reason: string }}
 */
function checkLocalEndpoint(baseUrl, { allowPrivateNetwork = false } = {}) {
  let url;
  try {
    url = new URL(String(baseUrl));
  } catch {
    return { ok: false, reason: "invalid_base_url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "invalid_base_url" };
  if (PAID_VENDOR_HOST_RE.test(url.hostname)) return { ok: false, reason: "paid_provider_forbidden" };
  if (isLoopbackHost(url.hostname)) return { ok: true, url };
  if (allowPrivateNetwork && isPrivateHost(url.hostname)) return { ok: true, url };
  return { ok: false, reason: "non_local_endpoint_forbidden" };
}

function readConfig(env = process.env) {
  const id = String(env.LOCAL_AI_PROVIDER || PROVIDER_IDS.NONE).trim().toLowerCase() || PROVIDER_IDS.NONE;
  const num = (v, d) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : d;
  };
  return {
    id,
    baseUrl: String(env.LOCAL_AI_BASE_URL || DEFAULT_BASE_URL[id] || "").trim(),
    model: String(env.LOCAL_AI_MODEL || "").trim() || null,
    timeoutMs: num(env.LOCAL_AI_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    maxInputChars: num(env.LOCAL_AI_MAX_INPUT_CHARS, DEFAULT_MAX_INPUT_CHARS),
    allowPrivateNetwork: String(env.LOCAL_AI_ALLOW_PRIVATE_NETWORK || "").toLowerCase() === "true"
  };
}

/* ------------------------------------------------------------------ */
/* Output normalisation against the JSON schema                        */
/* ------------------------------------------------------------------ */

function typesOf(schema) {
  if (!schema || schema.type == null) return [];
  return Array.isArray(schema.type) ? schema.type : [schema.type];
}

/**
 * Coerce model output to the schema: unknown keys dropped, missing required keys
 * become null / [] (missing = not in source), wrong-typed scalars become null when
 * nullable. Returns { ok:false } only when a non-nullable value cannot be satisfied.
 */
function normalizeToSchema(value, schema, path = "$") {
  const types = typesOf(schema);
  const nullable = types.includes("null");
  if (value === undefined || value === null) {
    if (nullable) return { ok: true, value: null };
    if (types.includes("array")) return { ok: true, value: [] };
    if (types.includes("object")) return normalizeToSchema({}, schema, path);
    return { ok: false, error: `missing:${path}` };
  }
  if (types.includes("object") && typeof value === "object" && !Array.isArray(value)) {
    const out = {};
    for (const [key, child] of Object.entries(schema.properties || {})) {
      const r = normalizeToSchema(value[key], child, `${path}.${key}`);
      if (!r.ok) return r;
      out[key] = r.value;
    }
    return { ok: true, value: out };
  }
  if (types.includes("array") && Array.isArray(value)) {
    const out = [];
    for (const [i, item] of value.entries()) {
      const r = normalizeToSchema(item, schema.items || {}, `${path}[${i}]`);
      if (r.ok && r.value != null) out.push(r.value);
    }
    return { ok: true, value: out };
  }
  let scalar = value;
  if (types.includes("integer")) {
    const n = typeof value === "number" ? value : /^\s*\d+\s*$/.test(String(value)) ? Number(value) : NaN;
    if (Number.isInteger(n)) scalar = n;
    else return nullable ? { ok: true, value: null } : { ok: false, error: `type:${path}` };
  } else if (types.includes("boolean")) {
    if (typeof value !== "boolean") return nullable ? { ok: true, value: null } : { ok: false, error: `type:${path}` };
  } else if (types.includes("string")) {
    if (typeof value === "number") scalar = String(value);
    else if (typeof value !== "string") return nullable ? { ok: true, value: null } : { ok: false, error: `type:${path}` };
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(scalar)) {
    return nullable ? { ok: true, value: null } : { ok: false, error: `enum:${path}` };
  }
  return { ok: true, value: scalar };
}

function parseModelJson(content) {
  const text = String(content || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Providers                                                           */
/* ------------------------------------------------------------------ */

function unavailableProvider(reason, config = {}) {
  return Object.freeze({
    id: config.id || PROVIDER_IDS.NONE,
    kind: "none",
    paid: false,
    model: null,
    baseUrl: null,
    maxInputChars: DEFAULT_MAX_INPUT_CHARS,
    status: () => ({ available: false, reason }),
    async probe() {
      return { available: false, reason };
    },
    async structuredJson() {
      return { ok: false, skipped: UNAVAILABLE_SKIP, reason, data: null, model: null, usage: null };
    }
  });
}

async function postJson(fetchImpl, url, body, timeoutMs) {
  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    return { ok: false, error: err && err.name === "TimeoutError" ? "timeout" : "request_failed", message: err && err.message };
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    return { ok: false, error: "http_error", httpStatus: res.status, message: text.slice(0, 300) };
  }
  const data = await res.json().catch(() => null);
  if (!data) return { ok: false, error: "invalid_json" };
  return { ok: true, data };
}

function localProvider(config, fetchImpl) {
  const base = config.baseUrl.replace(/\/+$/, "");

  async function structuredJson({ name, schema, system, user, timeoutMs }) {
    const messages = [
      { role: "system", content: `${system}\nRespond with a single JSON object that matches the requested schema. No prose.` },
      { role: "user", content: user }
    ];
    const t = timeoutMs || config.timeoutMs;
    const out = await postJson(
      fetchImpl,
      `${base}/v1/chat/completions`,
      {
        model: config.model,
        temperature: 0,
        messages,
        response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }
      },
      t
    );
    if (!out.ok) {
      logger.warn("local-ai: call failed", { provider: config.id, name, error: out.error, status: out.httpStatus || null });
      return { ok: false, data: null, model: config.model, usage: null, error: out.error, httpStatus: out.httpStatus };
    }
    const content = out.data.choices && out.data.choices[0] && out.data.choices[0].message && out.data.choices[0].message.content;
    const usage = out.data.usage || null;
    const parsed = parseModelJson(content);
    if (!parsed || typeof parsed !== "object") return { ok: false, data: null, model: config.model, usage, error: "invalid_json" };
    const normalized = normalizeToSchema(parsed, schema);
    if (!normalized.ok) return { ok: false, data: null, model: config.model, usage, error: "schema_invalid", detail: normalized.error };
    return { ok: true, data: normalized.value, model: config.model, usage };
  }

  async function probe() {
    try {
      const res = await fetchImpl(`${base}/v1/models`, { method: "GET", signal: AbortSignal.timeout(3000) });
      if (!res.ok) return { available: false, reason: `http_${res.status}` };
      const data = await res.json().catch(() => null);
      const names = ((data && data.data) || []).map((m) => m.id);
      if (names.length && !names.some((n) => n === config.model || String(n).startsWith(`${config.model}:`))) {
        return { available: false, reason: "model_not_installed", models: names.slice(0, 20) };
      }
      return { available: true, reason: null, models: names.slice(0, 20) };
    } catch (err) {
      return { available: false, reason: "endpoint_unreachable", message: err && err.message };
    }
  }

  return Object.freeze({
    id: config.id,
    kind: "local",
    paid: false,
    model: config.model,
    baseUrl: base,
    maxInputChars: config.maxInputChars,
    status: () => ({ available: true, reason: null }),
    probe,
    structuredJson
  });
}

/**
 * Resolve the configured provider. Never returns a paid provider.
 * @param {{ env?: object, fetch?: Function }} [options]
 */
function resolveAiProvider(options = {}) {
  const config = readConfig(options.env || process.env);
  if (PAID_PROVIDER_IDS.has(config.id)) return unavailableProvider("paid_provider_forbidden", config);
  if (LOCAL_AI_HARD_LOCKED) return unavailableProvider("local_ai_hard_locked", config);
  if (config.id === PROVIDER_IDS.NONE) return unavailableProvider("no_local_provider_configured", config);
  if (!LOCAL_PROVIDER_IDS.has(config.id)) return unavailableProvider("unknown_provider", config);
  if (!config.model) return unavailableProvider("local_model_not_configured", config);
  const endpoint = checkLocalEndpoint(config.baseUrl, { allowPrivateNetwork: config.allowPrivateNetwork });
  if (!endpoint.ok) return unavailableProvider(endpoint.reason, config);
  const fetchImpl = options.fetch || (typeof fetch === "function" ? fetch : null);
  if (!fetchImpl) return unavailableProvider("fetch_unavailable", config);
  return localProvider(config, fetchImpl);
}

/** Model label used in cache keys / reports ("none" when no local model). */
function providerModelLabel(provider) {
  if (!provider || provider.kind !== "local" || !provider.model) return "none";
  return `${provider.id}:${provider.model}`;
}

module.exports = {
  PAID_AI_HARD_LOCKED,
  LOCAL_AI_HARD_LOCKED,
  PROVIDER_IDS,
  PAID_PROVIDER_IDS,
  PAID_VENDOR_HOST_RE,
  UNAVAILABLE_SKIP,
  DEFAULT_MAX_INPUT_CHARS,
  checkLocalEndpoint,
  readConfig,
  normalizeToSchema,
  parseModelJson,
  resolveAiProvider,
  providerModelLabel
};
