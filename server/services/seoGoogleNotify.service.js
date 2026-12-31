"use strict";

/**
 * After a public URL change, keep Search Console sitemap registration in sync.
 * Sitemap submission is not repeated after every publication.
 * Google Indexing API is Disabled / Not Used and never receives URL notifications.
 */

const logger = require("../utils/logger");
const { indexingApiStatus } = require("../lib/seo/indexingApi");
const {
  inspectSearchConsoleConfig,
  listSearchConsoleSitemaps,
  submitSearchConsoleSitemap,
  searchConsoleSitemapFeedUrl,
  sitemapFeedMatches
} = require("../lib/seo/diagnosticsCenter/searchConsole");
const seoRepo = require("../repositories/seoMonitoring.repository");

function sitemapFeedUrl() {
  const config = inspectSearchConsoleConfig();
  return searchConsoleSitemapFeedUrl(config.siteUrl);
}

async function logApi(entry) {
  try {
    await seoRepo.insertApiLog(entry);
  } catch {
    // logging must not break publishing
  }
}

async function ensureSitemapRegistered() {
  const config = inspectSearchConsoleConfig();
  const feedUrl = sitemapFeedUrl();
  if (!config.configured) {
    return { submitted: false, reason: "awaiting_credentials" };
  }
  if (!/^https:\/\//i.test(feedUrl)) {
    return { submitted: false, reason: "non_https_search_console_sitemap" };
  }

  const existing = await seoRepo.getState("gsc_sitemap_submission");
  if (existing && existing.submitted && existing.sitemapUrl === feedUrl) {
    return { submitted: true, skipped: true, reason: "already_registered" };
  }

  const listed = await listSearchConsoleSitemaps();
  await logApi({
    apiName: "search_console",
    operation: "sitemaps.list",
    url: feedUrl,
    ok: !listed.error,
    errorMessage: listed.error || null
  });
  const already = (listed.sitemaps || []).some((item) => sitemapFeedMatches(item, feedUrl));
  if (already) {
    await seoRepo.setState("gsc_sitemap_submission", {
      submitted: true,
      sitemapUrl: feedUrl,
      at: new Date().toISOString(),
      source: "already_listed"
    });
    return { submitted: true, skipped: true, reason: "already_listed" };
  }

  const result = await submitSearchConsoleSitemap(feedUrl);
  await logApi({
    apiName: "search_console",
    operation: "sitemaps.submit",
    url: feedUrl,
    httpStatus: result.statusCode || (result.submitted ? 200 : null),
    ok: Boolean(result.submitted),
    errorMessage: result.error || null
  });
  if (result.submitted) {
    await seoRepo.setState("gsc_sitemap_submission", {
      submitted: true,
      sitemapUrl: feedUrl,
      at: new Date().toISOString(),
      source: "submitted_once"
    });
  }
  return result;
}

async function notifyIndexingApiForSlug() {
  return {
    submitted: false,
    skipped: true,
    reason: "indexing_api_disabled",
    status: indexingApiStatus().status
  };
}

async function notifyGoogleAfterPublicChange() {
  try {
    await ensureSitemapRegistered();
  } catch (err) {
    logger.warn("seo: sitemap registration check failed", {
      message: err && err.message ? err.message : String(err)
    });
  }

  return {
    sitemap: true,
    indexingApi: await notifyIndexingApiForSlug()
  };
}

module.exports = {
  sitemapFeedUrl,
  ensureSitemapRegistered,
  notifyIndexingApiForSlug,
  notifyGoogleAfterPublicChange
};
