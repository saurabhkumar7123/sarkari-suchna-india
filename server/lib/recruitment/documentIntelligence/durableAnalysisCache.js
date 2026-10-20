"use strict";

/**
 * Durable AI analysis cache for document intelligence.
 *
 * Key: SHA-256(documentHash | promptVersion | analysisVersion | model) — any
 * prompt / analysis / model change is a different key, so old analyses are never
 * reused for a new configuration.
 *
 * Each AI call is recorded separately with a status:
 *   SUCCESS            reuse, never call again for this key
 *   FAILED_TRANSIENT   network / timeout / 429 / 5xx / auth — bounded retries with backoff
 *   FAILED_VALIDATION  unparseable / schema-invalid output — bounded retries
 *   FAILED_PERMANENT   request rejected (400/404/413/422) — never retried for this key
 * Exhausted retries stop calling AI for the key (no infinite retry loop); the
 * pipeline then continues with deterministic facts and human review.
 *
 * The durable store is authoritative. The per-process memory layer only holds
 * fully successful entries, so it can never hide a newer result from another process.
 */

const crypto = require("crypto");

const CACHE_STATUS = Object.freeze({
  SUCCESS: "SUCCESS",
  FAILED_TRANSIENT: "FAILED_TRANSIENT",
  FAILED_VALIDATION: "FAILED_VALIDATION",
  FAILED_PERMANENT: "FAILED_PERMANENT"
});

const MAX_ATTEMPTS = Object.freeze({
  [CACHE_STATUS.FAILED_TRANSIENT]: 3,
  [CACHE_STATUS.FAILED_VALIDATION]: 2,
  [CACHE_STATUS.FAILED_PERMANENT]: 1
});

const TRANSIENT_BACKOFF_MS = 10 * 60 * 1000;
const MEMORY_MAX_ENTRIES = 64;

function buildAnalysisCacheKey({ documentHash, promptVersion, analysisVersion, model }) {
  const material = [String(documentHash || "").toLowerCase(), promptVersion || "", analysisVersion || "", model || ""].join("|");
  return crypto.createHash("sha256").update(material).digest("hex");
}

/** @returns {string|null} status for a failed call, or null when the call should not be recorded. */
function classifyCallFailure(result) {
  if (!result || result.ok) return null;
  if (result.skipped) return null;
  const error = String(result.error || "");
  if (error === "invalid_json" || error === "schema_invalid") return CACHE_STATUS.FAILED_VALIDATION;
  if (error === "http_error") {
    const status = Number(result.httpStatus);
    if ([400, 404, 413, 422].includes(status)) return CACHE_STATUS.FAILED_PERMANENT;
    return CACHE_STATUS.FAILED_TRANSIENT;
  }
  return CACHE_STATUS.FAILED_TRANSIENT;
}

/**
 * @param {object|null} entry cached call entry
 * @returns {"reuse"|"retry"|"blocked"|"miss"}
 */
function callDecision(entry, now = Date.now()) {
  if (!entry || !entry.status) return "miss";
  if (entry.status === CACHE_STATUS.SUCCESS) return "reuse";
  if (entry.exhausted) return "blocked";
  if (entry.retryAfter && now < Date.parse(entry.retryAfter)) return "blocked";
  return "retry";
}

function nextCallEntry(previous, result, extra, now) {
  const at = new Date(now).toISOString();
  if (result.ok) {
    return {
      status: CACHE_STATUS.SUCCESS,
      data: result.data,
      model: result.model || null,
      usage: result.usage || null,
      attempts: ((previous && previous.attempts) || 0) + 1,
      error: null,
      exhausted: false,
      retryAfter: null,
      updatedAt: at,
      ...extra
    };
  }
  const status = classifyCallFailure(result);
  if (!status) return previous || null;
  const sameStatus = previous && previous.status === status;
  const attempts = (sameStatus ? previous.attempts || 0 : 0) + 1;
  const exhausted = attempts >= MAX_ATTEMPTS[status];
  const retryAfter =
    status === CACHE_STATUS.FAILED_TRANSIENT && !exhausted
      ? new Date(now + TRANSIENT_BACKOFF_MS * 2 ** (attempts - 1)).toISOString()
      : null;
  return {
    status,
    data: null,
    model: result.model || null,
    usage: result.usage || null,
    attempts,
    error: String(result.error || "call_failed").slice(0, 200),
    httpStatus: result.httpStatus || null,
    exhausted,
    retryAfter,
    updatedAt: at,
    ...extra
  };
}

function overallStatus(row) {
  const c1 = row.call1 && row.call1.status;
  const c2 = row.call2 && row.call2.status;
  if (c1 === CACHE_STATUS.SUCCESS && (!c2 || c2 === CACHE_STATUS.SUCCESS)) return CACHE_STATUS.SUCCESS;
  for (const s of [CACHE_STATUS.FAILED_PERMANENT, CACHE_STATUS.FAILED_VALIDATION, CACHE_STATUS.FAILED_TRANSIENT]) {
    if (c1 === s || c2 === s) return s;
  }
  return c1 || c2 || CACHE_STATUS.FAILED_TRANSIENT;
}

/**
 * @param {{ store: { get: Function, put: Function }|null, now?: () => number, memory?: boolean }} options
 */
function createAnalysisCache(options = {}) {
  const store = options.store || null;
  const now = options.now || (() => Date.now());
  const memory = options.memory === false ? null : new Map();

  function remember(key, row) {
    if (!memory) return;
    memory.delete(key);
    if (row && row.status === CACHE_STATUS.SUCCESS) {
      memory.set(key, row);
      while (memory.size > MEMORY_MAX_ENTRIES) memory.delete(memory.keys().next().value);
    }
  }

  async function lookup({ documentHash, versions }) {
    if (!documentHash) return null;
    const key = buildAnalysisCacheKey({ documentHash, ...versions });
    if (memory && memory.has(key)) return memory.get(key);
    if (!store) return null;
    const row = await store.get(key);
    remember(key, row);
    return row || null;
  }

  /**
   * @param {{ documentHash: string, versions: object, previous?: object|null, call1?: object|null, call2?: object|null, documentType?: string|null, grounding?: object|null }} input
   *   call1 / call2 — fresh AI call results (omit when the call was not executed)
   */
  async function record(input) {
    if (!input.documentHash || !store) return null;
    const t = now();
    const key = buildAnalysisCacheKey({ documentHash: input.documentHash, ...input.versions });
    const previous = input.previous || (await store.get(key)) || null;
    const row = {
      cache_key: key,
      document_hash: String(input.documentHash).toLowerCase(),
      prompt_version: input.versions.promptVersion || "",
      analysis_version: input.versions.analysisVersion || "",
      model: input.versions.model || "",
      call1: previous ? previous.call1 || null : null,
      call2: previous ? previous.call2 || null : null,
      grounding: input.grounding || (previous ? previous.grounding || null : null),
      created_at: (previous && previous.created_at) || new Date(t).toISOString(),
      updated_at: new Date(t).toISOString()
    };
    if (input.call1) row.call1 = nextCallEntry(row.call1, input.call1, {}, t);
    if (input.call2) {
      const prevCall2 = row.call2 && row.call2.documentType === input.documentType ? row.call2 : null;
      row.call2 = nextCallEntry(prevCall2, input.call2, { documentType: input.documentType || null, schemaKey: input.call2.schemaKey || null }, t);
    }
    if (!row.call1 && !row.call2) return null;
    row.status = overallStatus(row);
    await store.put(row);
    remember(key, row);
    return row;
  }

  return { lookup, record, callDecision: (entry) => callDecision(entry, now()) };
}

module.exports = {
  CACHE_STATUS,
  MAX_ATTEMPTS,
  TRANSIENT_BACKOFF_MS,
  buildAnalysisCacheKey,
  classifyCallFailure,
  callDecision,
  createAnalysisCache
};
