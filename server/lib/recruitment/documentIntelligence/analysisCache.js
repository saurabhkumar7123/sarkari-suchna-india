"use strict";

/**
 * Process-wide default AI analysis cache (durable store + memory accelerator).
 * Keyed by SHA-256 + prompt version + analysis version + model; see
 * durableAnalysisCache.js and repositories/documentAnalysisCache.repository.js.
 *
 * Under NODE_ENV=test the default cache is disabled unless
 * DOCUMENT_ANALYSIS_CACHE_DIR is set, so test runs never write to the
 * application data directory or share analyses between runs.
 */

const { createAnalysisCache } = require("./durableAnalysisCache");

let defaultCache;

function getDefaultAnalysisCache() {
  if (process.env.NODE_ENV === "test" && !String(process.env.DOCUMENT_ANALYSIS_CACHE_DIR || "").trim()) return null;
  if (!defaultCache) {
    const { createDocumentAnalysisStore } = require("../../../repositories/documentAnalysisCache.repository");
    defaultCache = createAnalysisCache({ store: createDocumentAnalysisStore() });
  }
  return defaultCache;
}

function resetDefaultAnalysisCache() {
  defaultCache = undefined;
}

module.exports = {
  getDefaultAnalysisCache,
  resetDefaultAnalysisCache
};
