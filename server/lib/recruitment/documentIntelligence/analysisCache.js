"use strict";

/**
 * Process-wide default AI analysis cache.
 *
 * Deterministic-only release: no AI call is ever made (aiProvider LOCAL_AI_HARD_LOCKED),
 * so there is nothing to cache. The default is always null, which keeps the pipeline
 * from writing under server/data or querying the database for a cache table.
 * Callers that need a cache pass one explicitly (`analysisCache` option).
 */

function getDefaultAnalysisCache() {
  return null;
}

function resetDefaultAnalysisCache() {}

module.exports = {
  getDefaultAnalysisCache,
  resetDefaultAnalysisCache
};
