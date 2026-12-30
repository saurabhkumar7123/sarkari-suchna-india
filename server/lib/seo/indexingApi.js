"use strict";

/**
 * Google Indexing API client.
 * Site policy: Indexing API is not used. INDEXING_API_ENABLED stays 0.
 * Sitemap generation and Google Search Console remain the indexing workflow.
 * This module never sends URL_UPDATED or URL_DELETED notifications.
 */

const INDEXING_API_ENABLED_VALUE = "0";
const INDEXING_API_STATUS_LABEL = "Disabled / Not Used";

function enforceIndexingApiDisabled(env = process.env) {
  if (env && typeof env === "object") {
    env.INDEXING_API_ENABLED = INDEXING_API_ENABLED_VALUE;
  }
  return false;
}

function indexingApiEnabled() {
  return false;
}

function indexingApiStatus() {
  return {
    enabled: false,
    used: false,
    ready: false,
    enforced: true,
    envValue: INDEXING_API_ENABLED_VALUE,
    status: INDEXING_API_STATUS_LABEL,
    label: INDEXING_API_STATUS_LABEL
  };
}

function disabledIndexingApiResult() {
  return {
    submitted: false,
    skipped: true,
    indexed: false,
    reason: "indexing_api_disabled",
    message: "Google Indexing API is Disabled / Not Used. Indexing uses the sitemap and Google Search Console."
  };
}

async function publishIndexingNotification({ env = process.env } = {}) {
  enforceIndexingApiDisabled(env);
  return disabledIndexingApiResult();
}

enforceIndexingApiDisabled(process.env);

module.exports = {
  INDEXING_API_ENABLED_VALUE,
  INDEXING_API_STATUS_LABEL,
  enforceIndexingApiDisabled,
  indexingApiEnabled,
  indexingApiStatus,
  publishIndexingNotification
};
