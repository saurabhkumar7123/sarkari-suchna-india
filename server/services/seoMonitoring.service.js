"use strict";

/**
 * Admin SEO monitoring snapshot.
 * Distinguishes sitemap inclusion, URL Inspection, and confirmed indexing.
 * Google Indexing API is Disabled / Not Used.
 * Dashboard reads stored snapshots. Live Google calls run only during sync.
 */

const db = require("../config/db");
const { loadPublicSitemapPages, OUT_FILE } = require("../lib/sitemapGenerator");
const {
  inspectSearchConsoleConfig,
  querySearchConsole,
  inspectSearchConsoleUrl,
  probeSearchConsoleAccess,
  listSearchConsoleSitemaps,
  sanitizeGoogleError,
  resolveDateRange,
  toSearchConsolePropertyUrl,
  searchConsoleSitemapFeedUrl,
  sitemapFeedMatches
} = require("../lib/seo/diagnosticsCenter/searchConsole");
const {
  inspectOAuthConnection,
  createAuthorizationRequest,
  completeAuthorization,
  disconnectSearchConsole
} = require("../lib/seo/gscOAuth");
const {
  inspectGa4Config,
  probeGa4Access,
  queryGa4,
  EXISTING_MEASUREMENT_ID
} = require("../lib/seo/ga4DataApi");
const { indexingApiEnabled, indexingApiStatus } = require("../lib/seo/indexingApi");
const { mapInspectionCategory, CATEGORIES } = require("../lib/seo/inspectionCategory");
const seoRepo = require("../repositories/seoMonitoring.repository");
const { runSitemapRefresh } = require("./sitemapRefresh.service");
const { ensureSitemapRegistered, sitemapFeedUrl } = require("./seoGoogleNotify.service");
const logger = require("../utils/logger");
const fs = require("fs/promises");

const INSPECT_BATCH = Math.min(10, Math.max(1, parseInt(process.env.SEO_INSPECT_BATCH || "5", 10) || 5));
const SECRET_KEY = /private[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|assertion|authorization/i;

function connectionStatus() {
  const config = inspectSearchConsoleConfig();
  return {
    configured: Boolean(config.configured),
    connected: false,
    oauthConnected: false,
    siteUrl: config.siteUrl,
    propertyType: config.propertyType,
    propertyTypeLabel: config.propertyTypeLabel,
    clientEmail: null,
    googleAccount: null,
    authMethod: config.authMethod,
    redirectUri: config.redirectUri || null,
    browserLoginProvidesApiAccess: false,
    requiredReadScope: config.requiredReadScope,
    requiredWriteScope: config.requiredWriteScope,
    missing: config.missing || [],
    readError: config.readError || null,
    setup: config.setup || [],
    indexingApiEnabled: indexingApiEnabled(),
    indexingApiReady: false,
    indexingApiUsed: false,
    indexingApiStatus: indexingApiStatus().status,
    indexingWorkflow: "sitemap_search_console",
    sitemapFeedUrl: sitemapFeedUrl() || searchConsoleSitemapFeedUrl(inspectSearchConsoleConfig().siteUrl) || null
  };
}

function ga4ConnectionStatus() {
  const config = inspectGa4Config();
  return {
    configured: Boolean(config.configured),
    connected: false,
    propertyId: config.propertyId,
    measurementId: EXISTING_MEASUREMENT_ID,
    clientEmail: config.clientEmail || null,
    authMethod: config.authMethod,
    browserLoginProvidesApiAccess: false,
    requiredScope: config.requiredScope,
    missing: config.missing || [],
    readError: config.readError || null,
    setup: config.setup || [],
    indexingApiStatus: indexingApiStatus().status
  };
}

function isDisconnectedMessage(error) {
  return /not connected|not configured|credentials are not configured|oauth client is not configured|awaiting/i.test(
    String(error || "")
  );
}

function connectionState({ configured, connected, error, readError }) {
  if (connected) return "Connected";
  if (readError) return "Error";
  if (configured && error && !isDisconnectedMessage(error)) return "Error";
  return "Not Connected";
}

function connectionLabel(args) {
  return connectionState(args);
}

function redactSecretText(value) {
  return sanitizeGoogleError(value);
}

function stripSecrets(value) {
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, nested] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) continue;
      out[key] = stripSecrets(nested);
    }
    return out;
  }
  if (typeof value === "string" && (/BEGIN [A-Z ]*PRIVATE KEY/.test(value) || /ya29\./.test(value) || /Bearer\s+[A-Za-z0-9._-]+/i.test(value))) {
    return redactSecretText(value);
  }
  return value;
}

async function countSitemapUrls() {
  try {
    const xml = await fs.readFile(OUT_FILE, "utf8");
    const childNames = [...xml.matchAll(/<loc>([^<]+)<\/loc>/gi)].map((m) => m[1]);
    if (/<sitemapindex/i.test(xml)) {
      let total = 0;
      const path = require("path");
      const dir = path.join(process.cwd(), "generated", "sitemap");
      for (const loc of childNames) {
        const name = String(loc).split("/").pop();
        if (!name) continue;
        try {
          const child = await fs.readFile(path.join(dir, name), "utf8");
          total += (child.match(/<url>/gi) || []).length;
        } catch {
          // missing child
        }
      }
      return total;
    }
    return (xml.match(/<url>/gi) || []).length;
  } catch {
    return 0;
  }
}

function normalizeGscPerformance(raw, extras = {}) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.metrics && typeof raw.metrics === "object") {
    return {
      metrics: raw.metrics,
      range: raw.range || extras.range || null,
      pages: raw.pages || extras.pages || [],
      queries: raw.queries || extras.queries || [],
      daily: raw.daily || extras.daily || [],
      devices: raw.devices || extras.devices || [],
      countries: raw.countries || extras.countries || [],
      empty: Boolean(raw.empty || (raw.metrics && raw.metrics.empty)),
      siteUrl: raw.siteUrl || extras.siteUrl || null
    };
  }
  if (raw.clicks != null || raw.impressions != null || raw.ctr != null || raw.position != null || raw.empty) {
    return {
      metrics: raw,
      range: extras.range || null,
      pages: extras.pages || [],
      queries: extras.queries || [],
      daily: extras.daily || [],
      devices: extras.devices || [],
      countries: extras.countries || [],
      empty: Boolean(raw.empty),
      siteUrl: extras.siteUrl || null
    };
  }
  return null;
}

function storedSearchConsolePerformance(syncState, successState) {
  const fromSuccess = normalizeGscPerformance(successState && successState.performance, successState || {});
  const fromSync = syncState && syncState.ok ? normalizeGscPerformance(syncState.performance, syncState) : null;
  const source = fromSuccess || fromSync;
  if (!source) {
    return {
      measured: false,
      connected: false,
      error: (syncState && syncState.error) || null,
      setup: null,
      missing: null,
      metrics: null,
      pages: [],
      queries: [],
      daily: [],
      devices: [],
      countries: [],
      fromSnapshot: true
    };
  }
  return {
    measured: true,
    connected: true,
    metrics: source.metrics,
    range: source.range,
    pages: source.pages || [],
    queries: source.queries || [],
    daily: source.daily || [],
    devices: source.devices || [],
    countries: source.countries || [],
    empty: Boolean(source.empty),
    siteUrl: source.siteUrl,
    fromSnapshot: true
  };
}

function storedGa4Snapshot(syncState, successState) {
  const source = (successState && successState.measured ? successState : null) || (syncState && syncState.measured ? syncState : null);
  if (!source) {
    return {
      measured: false,
      connected: false,
      error: (syncState && syncState.error) || null,
      metrics: null,
      pages: [],
      sources: [],
      range: null,
      fromSnapshot: true
    };
  }
  return {
    measured: true,
    connected: true,
    propertyId: source.propertyId || null,
    metrics: source.metrics || null,
    pages: source.pages || [],
    sources: source.sources || [],
    range: source.range || null,
    fromSnapshot: true
  };
}

async function overview() {
  const pages = await loadPublicSitemapPages(db).catch(() => []);
  const sitemapUrlCount = await countSitemapUrls();
  const generation = (await seoRepo.getState("sitemap_generation")) || null;
  const generationError = (await seoRepo.getState("sitemap_generation_error")) || null;
  const gscSync = (await seoRepo.getState("gsc_sync")) || null;
  const gscSyncSuccess = (await seoRepo.getState("gsc_sync_success")) || null;
  const gscSyncFailure = (await seoRepo.getState("gsc_sync_failure")) || null;
  const gscAccess = (await seoRepo.getState("gsc_access")) || null;
  const gscSitemaps = (await seoRepo.getState("gsc_sitemaps")) || null;
  const ga4Sync = (await seoRepo.getState("ga4_sync")) || null;
  const ga4SyncSuccess = (await seoRepo.getState("ga4_sync_success")) || null;
  const ga4SyncFailure = (await seoRepo.getState("ga4_sync_failure")) || null;
  const ga4Access = (await seoRepo.getState("ga4_access")) || null;
  const monitoring = (await seoRepo.getState("monitoring_update")) || null;
  const sitemapSubmission = (await seoRepo.getState("gsc_sitemap_submission")) || null;
  const oauth = await inspectOAuthConnection();
  const events = await seoRepo.listRecentEvents(25);
  const tablesReady = await seoRepo.tablesReady();

  const recentlyPublished = events.filter((row) => row.event_type === "published").slice(0, 8);
  const recentlyUpdated = events.filter((row) => row.event_type === "updated").slice(0, 8);
  const visibilityChanges = events
    .filter((row) => row.event_type === "unpublished" || row.event_type === "deleted")
    .slice(0, 8);

  return {
    tablesReady,
    totals: {
      publicIndexablePages: pages.length,
      sitemapUrls: sitemapUrlCount
    },
    recentlyPublished,
    recentlyUpdated,
    visibilityChanges,
    searchConsole: {
      ...connectionStatus(),
      oauthConnected: Boolean(oauth.connected),
      googleAccount: oauth.googleAccount || null,
      oauthConnectedAt: oauth.connectedAt || null,
      lastRefreshAt: oauth.lastRefreshAt || null,
      lastRefreshError: oauth.lastRefreshError || null,
      refreshTokenSource: oauth.refreshTokenSource || null,
      oauthTablesReady: Boolean(oauth.tablesReady),
      lastAccess: gscAccess,
      permissionLevel: gscAccess && gscAccess.permissionLevel ? gscAccess.permissionLevel : null,
      permissionLabel: gscAccess && gscAccess.permissionLabel ? gscAccess.permissionLabel : null
    },
    ga4: {
      ...ga4ConnectionStatus(),
      lastAccess: ga4Access
    },
    lastSitemapGeneration: generation,
    lastSitemapError: generationError,
    lastGoogleSync: gscSync,
    lastSuccessfulGoogleSync: gscSyncSuccess,
    lastFailedGoogleSync: gscSyncFailure,
    lastGa4Sync: ga4Sync,
    lastSuccessfulGa4Sync: ga4SyncSuccess,
    lastFailedGa4Sync: ga4SyncFailure,
    lastMonitoringUpdate: monitoring,
    sitemapSubmission: sitemapRegistrationStatus(
      sitemapSubmission,
      gscSitemaps,
      sitemapFeedUrl() || searchConsoleSitemapFeedUrl(inspectSearchConsoleConfig().siteUrl)
    ),
    googleSitemaps: gscSitemaps,
    notes: [
      "A URL in the sitemap is not treated as indexed.",
      "Google Indexing API is Disabled / Not Used.",
      "Indexing uses automatic sitemap generation and Google Search Console.",
      "Search Console URL Inspection is quota-limited and is not run for every URL.",
      "Indexing is confirmed only when URL Inspection returns an indexed coverage state.",
      "GA4 dashboard numbers come from the Data API snapshot, not from the browser Measurement ID."
    ]
  };
}

function mapMonitorUrl(url, siteUrl) {
  return toSearchConsolePropertyUrl(url, siteUrl) || url;
}

function uniqueMappedMonitorRows(rows, siteUrl) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    const url = mapMonitorUrl(row.url, siteUrl);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({ ...row, url });
  }
  return out;
}

function listedSitemapForFeed(googleSitemaps, feedUrl) {
  const rows = googleSitemaps && Array.isArray(googleSitemaps.sitemaps) ? googleSitemaps.sitemaps : [];
  return rows.find((item) => sitemapFeedMatches(item, feedUrl)) || null;
}

function sitemapRegistrationStatus(submission, googleSitemaps, feedUrl) {
  const listed = listedSitemapForFeed(googleSitemaps, feedUrl);
  if (listed) {
    return {
      submitted: true,
      sitemapUrl: listed.path || listed.feedpath || feedUrl,
      at: (submission && submission.at) || listed.lastSubmitted || null,
      lastSubmitted: listed.lastSubmitted || null,
      lastDownloaded: listed.lastDownloaded || null,
      isPending: Boolean(listed.isPending),
      errors: listed.errors == null ? null : listed.errors,
      warnings: listed.warnings == null ? null : listed.warnings,
      source: (submission && submission.source) || "google_sitemap_list"
    };
  }
  if (submission && submission.submitted) {
    return {
      ...submission,
      lastDownloaded: submission.lastDownloaded || null
    };
  }
  return {
    submitted: false,
    sitemapUrl: feedUrl || (submission && submission.sitemapUrl) || null,
    at: (submission && submission.at) || null,
    lastDownloaded: null,
    reason: (submission && submission.reason) || "not_listed"
  };
}

async function listUrls(query = {}) {
  const config = inspectSearchConsoleConfig();
  const data = await seoRepo.listMonitorRows({
    category: query.category || "",
    limit: query.limit,
    offset: query.offset
  });
  return {
    ...data,
    rows: uniqueMappedMonitorRows(data.rows, config.siteUrl),
    categories: await seoRepo.categoryCounts(),
    labels: CATEGORIES
  };
}

async function persistInspectionRow(originalUrl, inspectionUrl, fields) {
  await seoRepo.upsertMonitorRow({
    ...fields,
    url: inspectionUrl
  });
  if (originalUrl && originalUrl !== inspectionUrl) {
    await seoRepo.upsertMonitorRow({
      ...fields,
      url: originalUrl
    });
  }
}

async function inspectOne(url) {
  const config = inspectSearchConsoleConfig();
  const inspectionUrl = mapMonitorUrl(url, config.siteUrl);
  const result = await inspectSearchConsoleUrl(inspectionUrl);
  await seoRepo.insertApiLog({
    apiName: "search_console",
    operation: "urlInspection",
    url: inspectionUrl,
    httpStatus: result.statusCode || (result.inspected ? 200 : null),
    ok: Boolean(result.inspected),
    errorMessage: result.error || null
  });
  if (!result.inspected) {
    await persistInspectionRow(url, inspectionUrl, {
      inSitemap: true,
      inspectionStatus: "unavailable",
      inspectionCategory: CATEGORIES.unavailable,
      inspectionReason: result.error || "Inspection unavailable",
      inspectionAt: new Date()
    });
    return { url: inspectionUrl, inspected: false, error: result.error, category: CATEGORIES.unavailable };
  }
  const inspectionResult = result.data && result.data.inspectionResult ? result.data.inspectionResult : result.data;
  const mapped = mapInspectionCategory(inspectionResult);
  const index = inspectionResult && inspectionResult.indexStatusResult ? inspectionResult.indexStatusResult : {};
  await persistInspectionRow(url, inspectionUrl, {
    inSitemap: true,
    inspectionStatus: "inspected",
    inspectionCategory: mapped.category,
    inspectionCoverage: index.coverageState || null,
    inspectionVerdict: index.verdict || null,
    inspectionLastCrawl: index.lastCrawlTime ? new Date(index.lastCrawlTime) : null,
    inspectionReason: mapped.reason || null,
    inspectionAt: new Date(),
    googleIndexed: mapped.googleIndexed
  });
  return {
    url: inspectionUrl,
    inspected: true,
    category: mapped.category,
    googleIndexed: mapped.googleIndexed,
    coverageState: index.coverageState || null,
    lastCrawlTime: index.lastCrawlTime || null,
    reason: mapped.reason
  };
}

async function syncSearchConsole({ inspect = true } = {}) {
  const config = inspectSearchConsoleConfig();
  const started = new Date().toISOString();
  const oauth = await inspectOAuthConnection();
  if (!config.configured) {
    const payload = {
      ok: false,
      at: started,
      error: "Search Console OAuth client is not configured",
      missing: config.missing
    };
    await seoRepo.setState("gsc_sync", payload);
    await seoRepo.setState("gsc_sync_failure", payload);
    await seoRepo.insertApiLog({
      apiName: "search_console",
      operation: "sync",
      ok: false,
      errorMessage: payload.error
    });
    logger.warn("seo: Search Console sync finished", { ok: false, error: payload.error });
    return payload;
  }
  if (!oauth.connected) {
    const payload = {
      ok: false,
      at: started,
      error: "Google Search Console is not connected",
      missing: []
    };
    await seoRepo.setState("gsc_sync", payload);
    await seoRepo.setState("gsc_sync_failure", payload);
    await seoRepo.insertApiLog({
      apiName: "search_console",
      operation: "sync",
      ok: false,
      errorMessage: payload.error
    });
    logger.warn("seo: Search Console sync finished", { ok: false, error: payload.error });
    return payload;
  }

  const access = await probeSearchConsoleAccess();
  await seoRepo.insertApiLog({
    apiName: "search_console",
    operation: "sites.list",
    ok: Boolean(access.connected),
    errorMessage: access.error || null,
    httpStatus: access.statusCode || (access.connected ? 200 : null)
  });
  await seoRepo.setState("gsc_access", {
    at: new Date().toISOString(),
    connected: Boolean(access.connected),
    propertyFound: Boolean(access.propertyFound),
    permissionLevel: access.permissionLevel || null,
    permissionLabel: access.permissionLabel || null,
    sitemapSubmitReady: Boolean(access.sitemapSubmitReady),
    urlInspectionReady: Boolean(access.urlInspectionReady),
    error: access.error || null,
    siteUrl: access.siteUrl || config.siteUrl
  });

  const performance = await querySearchConsole();
  await seoRepo.insertApiLog({
    apiName: "search_console",
    operation: "searchAnalytics",
    ok: Boolean(performance.measured),
    errorMessage: performance.error || null
  });

  const listedSitemaps = await listSearchConsoleSitemaps();
  await seoRepo.insertApiLog({
    apiName: "search_console",
    operation: "sitemaps.list",
    ok: !listedSitemaps.error,
    errorMessage: listedSitemaps.error || null,
    httpStatus: listedSitemaps.statusCode || (!listedSitemaps.error ? 200 : null)
  });
  await seoRepo.setState("gsc_sitemaps", {
    at: new Date().toISOString(),
    sitemaps: listedSitemaps.sitemaps || [],
    error: listedSitemaps.error || null
  });

  let sitemapRegistration;
  try {
    sitemapRegistration = await ensureSitemapRegistered();
  } catch (err) {
    sitemapRegistration = { submitted: false, error: err && err.message ? err.message : String(err) };
  }

  const inspections = [];
  if (inspect) {
    const pending = await seoRepo.urlsNeedingInspection(INSPECT_BATCH, 72);
    for (const row of pending) {
      try {
        inspections.push(await inspectOne(row.url));
      } catch (err) {
        inspections.push({
          url: row.url,
          inspected: false,
          error: err && err.message ? err.message : String(err)
        });
      }
    }
  }

  const performanceSnapshot = performance.measured
    ? {
        metrics: performance.metrics,
        range: performance.range || null,
        pages: performance.pages || [],
        queries: performance.queries || [],
        daily: performance.daily || [],
        devices: performance.devices || [],
        countries: performance.countries || [],
        empty: Boolean(performance.empty),
        siteUrl: performance.siteUrl || config.siteUrl
      }
    : null;

  const payload = {
    ok: Boolean(access.connected && performance.measured),
    at: new Date().toISOString(),
    error: access.error || performance.error || listedSitemaps.error || null,
    siteUrl: config.siteUrl,
    access: {
      connected: Boolean(access.connected),
      permissionLevel: access.permissionLevel || null,
      permissionLabel: access.permissionLabel || null
    },
    performance: performanceSnapshot,
    range: performance.range || null,
    pages: performance.pages || [],
    sitemapRegistration,
    googleSitemaps: listedSitemaps.sitemaps || [],
    inspectedCount: inspections.filter((item) => item.inspected).length,
    inspectionAttempted: inspections.length,
    inspections
  };
  const feedUrl = sitemapFeedUrl() || searchConsoleSitemapFeedUrl(config.siteUrl);
  const listedMatch = listedSitemapForFeed({ sitemaps: listedSitemaps.sitemaps || [] }, feedUrl);
  if (listedMatch) {
    await seoRepo.setState("gsc_sitemap_submission", {
      submitted: true,
      sitemapUrl: listedMatch.path || listedMatch.feedpath || feedUrl,
      at: listedMatch.lastSubmitted || new Date().toISOString(),
      lastDownloaded: listedMatch.lastDownloaded || null,
      source: "google_sitemap_list"
    });
  }
  await seoRepo.setState("gsc_sync", payload);
  if (payload.ok) {
    await seoRepo.setState("gsc_sync_success", {
      at: payload.at,
      permissionLevel: access.permissionLevel || null,
      performance: performanceSnapshot,
      range: payload.range,
      pages: payload.pages,
      queries: performance.queries || [],
      daily: performance.daily || [],
      devices: performance.devices || [],
      countries: performance.countries || []
    });
  } else {
    await seoRepo.setState("gsc_sync_failure", {
      at: payload.at,
      error: payload.error || "Search Console sync failed"
    });
  }
  const gscLog = payload.ok ? logger.info.bind(logger) : logger.warn.bind(logger);
  gscLog("seo: Search Console sync finished", {
    ok: payload.ok,
    inspectedCount: payload.inspectedCount,
    error: payload.error || null
  });
  return payload;
}

async function syncGa4() {
  const config = inspectGa4Config();
  const started = new Date().toISOString();
  if (!config.configured) {
    const payload = {
      ok: false,
      measured: false,
      at: started,
      error: "GA4 credentials are not configured",
      missing: config.missing,
      propertyId: config.propertyId
    };
    await seoRepo.setState("ga4_sync", payload);
    await seoRepo.setState("ga4_sync_failure", payload);
    await seoRepo.setState("ga4_access", {
      at: started,
      connected: false,
      propertyId: config.propertyId,
      error: payload.error
    });
    await seoRepo.insertApiLog({
      apiName: "ga4",
      operation: "sync",
      ok: false,
      errorMessage: payload.error
    });
    logger.warn("seo: GA4 sync finished", { ok: false, error: payload.error, propertyId: payload.propertyId });
    return payload;
  }

  const access = await probeGa4Access();
  await seoRepo.insertApiLog({
    apiName: "ga4",
    operation: "metadata",
    ok: Boolean(access.connected),
    errorMessage: access.error || null,
    httpStatus: access.statusCode || (access.connected ? 200 : null)
  });
  await seoRepo.setState("ga4_access", {
    at: new Date().toISOString(),
    connected: Boolean(access.connected),
    propertyId: access.propertyId || config.propertyId,
    error: access.error || null
  });

  const report = await queryGa4();
  await seoRepo.insertApiLog({
    apiName: "ga4",
    operation: "runReport",
    ok: Boolean(report.measured),
    errorMessage: report.error || null,
    httpStatus: report.statusCode || (report.measured ? 200 : null)
  });

  const payload = {
    ok: Boolean(access.connected && report.measured),
    measured: Boolean(report.measured),
    at: new Date().toISOString(),
    error: access.error || report.error || null,
    propertyId: config.propertyId,
    metrics: report.measured ? report.metrics : null,
    pages: report.measured ? report.pages : [],
    sources: report.measured ? report.sources : [],
    range: report.measured ? report.range : null
  };
  await seoRepo.setState("ga4_sync", payload);
  if (payload.ok) {
    await seoRepo.setState("ga4_sync_success", {
      at: payload.at,
      measured: true,
      propertyId: payload.propertyId,
      metrics: payload.metrics,
      pages: payload.pages,
      sources: payload.sources,
      range: payload.range
    });
  } else {
    await seoRepo.setState("ga4_sync_failure", {
      at: payload.at,
      error: payload.error || "GA4 sync failed"
    });
  }
  const ga4Log = payload.ok ? logger.info.bind(logger) : logger.warn.bind(logger);
  ga4Log("seo: GA4 sync finished", {
    ok: payload.ok,
    propertyId: payload.propertyId,
    error: payload.error || null
  });
  return payload;
}

async function syncSeoMonitoring({ inspect = true } = {}) {
  const searchConsole = await syncSearchConsole({ inspect });
  const ga4 = await syncGa4();
  const at = new Date().toISOString();
  await seoRepo.setState("monitoring_update", {
    at,
    source: "seo_monitoring_sync",
    searchConsoleOk: Boolean(searchConsole && searchConsole.ok),
    ga4Ok: Boolean(ga4 && ga4.ok)
  });
  return stripSecrets({
    ok: Boolean(searchConsole && searchConsole.ok && ga4 && ga4.ok),
    at,
    searchConsole,
    ga4
  });
}

async function refreshSitemapNow(reason = "admin_manual") {
  return runSitemapRefresh(reason);
}

async function startSearchConsoleOAuth(sessionId) {
  const result = await createAuthorizationRequest({ sessionId });
  return {
    authorizationUrl: result.authorizationUrl,
    redirectUri: result.redirectUri,
    scope: result.scope
  };
}

async function finishSearchConsoleOAuth({ query, sessionId }) {
  const result = await completeAuthorization({ query, sessionId });
  if (result.ok) {
    await seoRepo.insertApiLog({
      apiName: "search_console",
      operation: "oauth.connect",
      ok: true,
      errorMessage: null
    });
  } else {
    await seoRepo.insertApiLog({
      apiName: "search_console",
      operation: "oauth.callback",
      ok: false,
      errorMessage: result.error || "OAuth callback failed"
    });
  }
  return result;
}

async function disconnectSearchConsoleOAuth() {
  await disconnectSearchConsole();
  await seoRepo.setState("gsc_access", {
    at: new Date().toISOString(),
    connected: false,
    error: "Google Search Console was disconnected"
  });
  await seoRepo.insertApiLog({
    apiName: "search_console",
    operation: "oauth.disconnect",
    ok: true
  });
  return { disconnected: true };
}

function cacheKeyForRange(range) {
  return `gsc_perf_${range.startDate}_${range.endDate}`.slice(0, 64);
}

async function getSearchConsolePerformance(query = {}, { refresh = false } = {}) {
  const oauth = await inspectOAuthConnection();
  const config = inspectSearchConsoleConfig();
  if (!config.configured) {
    return {
      measured: false,
      connected: false,
      error: "Search Console OAuth client is not configured",
      missing: config.missing,
      metrics: null
    };
  }
  if (!oauth.connected) {
    return {
      measured: false,
      connected: false,
      error: "Google Search Console is not connected",
      metrics: null
    };
  }
  const range = resolveDateRange({
    startDate: query.startDate,
    endDate: query.endDate
  });
  const cacheKey = cacheKeyForRange(range);
  if (!refresh) {
    const cached = await seoRepo.getState(cacheKey);
    if (cached && cached.measured && cached.cachedAt && Date.now() - Date.parse(cached.cachedAt) < 15 * 60 * 1000) {
      return stripSecrets({ ...cached, fromCache: true });
    }
  }
  const performance = await querySearchConsole({
    startDate: range.startDate,
    endDate: range.endDate
  });
  await seoRepo.insertApiLog({
    apiName: "search_console",
    operation: "searchAnalytics",
    ok: Boolean(performance.measured),
    errorMessage: performance.error || null,
    httpStatus: performance.statusCode || (performance.measured ? 200 : null)
  });
  const payload = {
    measured: Boolean(performance.measured),
    connected: Boolean(performance.connected),
    metrics: performance.measured ? performance.metrics : null,
    pages: performance.measured ? performance.pages : [],
    queries: performance.measured ? performance.queries : [],
    daily: performance.measured ? performance.daily : [],
    devices: performance.measured ? performance.devices : [],
    countries: performance.measured ? performance.countries : [],
    range: performance.range || range,
    empty: Boolean(performance.empty),
    error: performance.error || null,
    errorCode: performance.errorCode || null,
    siteUrl: performance.siteUrl || config.siteUrl,
    cachedAt: new Date().toISOString(),
    fromCache: false
  };
  if (payload.measured) {
    await seoRepo.setState(cacheKey, payload);
  }
  return stripSecrets(payload);
}

async function dashboard() {
  const [summary, urls, logs] = await Promise.all([
    overview(),
    listUrls({ limit: 50 }),
    seoRepo.listApiLogs(15)
  ]);

  const gscAccess = summary.searchConsole && summary.searchConsole.lastAccess ? summary.searchConsole.lastAccess : null;
  const ga4Access = summary.ga4 && summary.ga4.lastAccess ? summary.ga4.lastAccess : null;
  const gscConfigured = Boolean(summary.searchConsole && summary.searchConsole.configured);
  const ga4Configured = Boolean(summary.ga4 && summary.ga4.configured);
  const gscOauthConnected = Boolean(summary.searchConsole && summary.searchConsole.oauthConnected);
  const gscConnected = Boolean(gscConfigured && gscOauthConnected && gscAccess && gscAccess.connected);
  const ga4Connected = Boolean(ga4Configured && ga4Access && ga4Access.connected);

  const gscError =
    (summary.searchConsole && summary.searchConsole.readError) ||
    (summary.searchConsole && summary.searchConsole.lastRefreshError) ||
    (gscAccess && gscAccess.error) ||
    (summary.lastGoogleSync && summary.lastGoogleSync.error) ||
    null;
  const ga4CurrentError = ga4Connected
    ? null
    : (summary.ga4 && summary.ga4.readError) ||
      (ga4Access && ga4Access.error) ||
      (summary.lastGa4Sync && summary.lastGa4Sync.error) ||
      null;
  const ga4Error = ga4CurrentError;
  const gscState = connectionState({
    configured: gscConfigured,
    connected: gscConnected,
    error: gscError,
    readError: summary.searchConsole && summary.searchConsole.readError
  });
  const ga4State = connectionState({
    configured: ga4Configured,
    connected: ga4Connected,
    error: ga4Error,
    readError: summary.ga4 && summary.ga4.readError
  });

  const searchConsole = {
    ...summary.searchConsole,
    connected: gscConnected,
    permissionLevel: (gscAccess && gscAccess.permissionLevel) || summary.searchConsole.permissionLevel || null,
    permissionLabel: (gscAccess && gscAccess.permissionLabel) || summary.searchConsole.permissionLabel || null,
    sitemapSubmitReady: false,
    urlInspectionReady: Boolean(gscAccess && gscAccess.urlInspectionReady),
    accessError: (gscAccess && gscAccess.error) || null,
    connectionState: gscState,
    connectionLabel: gscState
  };

  const ga4 = {
    ...summary.ga4,
    connected: ga4Connected,
    connectionState: ga4State,
    connectionLabel: ga4State,
    accessError: ga4Connected ? null : (ga4Access && ga4Access.error) || null,
    historicalError:
      summary.lastFailedGa4Sync && summary.lastFailedGa4Sync.error ? summary.lastFailedGa4Sync.error : null
  };

  const searchConsolePerformance = gscConfigured && gscOauthConnected
    ? storedSearchConsolePerformance(summary.lastGoogleSync, summary.lastSuccessfulGoogleSync)
    : {
        measured: false,
        connected: false,
        error: !gscConfigured
          ? "Search Console OAuth client is not configured"
          : "Google Search Console is not connected",
        setup: summary.searchConsole.setup,
        missing: summary.searchConsole.missing,
        metrics: null,
        pages: [],
        queries: [],
        daily: [],
        devices: [],
        countries: [],
        fromSnapshot: true
      };

  const ga4Performance = ga4Configured
    ? storedGa4Snapshot(summary.lastGa4Sync, summary.lastSuccessfulGa4Sync)
    : {
        measured: false,
        connected: false,
        error: "GA4 credentials are not configured",
        metrics: null,
        pages: [],
        sources: [],
        range: null,
        setup: summary.ga4.setup,
        missing: summary.ga4.missing,
        fromSnapshot: true
      };

  if (!gscConfigured || !gscOauthConnected) {
    searchConsolePerformance.metrics = null;
    searchConsolePerformance.pages = [];
    searchConsolePerformance.queries = [];
    searchConsolePerformance.daily = [];
    searchConsolePerformance.devices = [];
    searchConsolePerformance.countries = [];
  }
  if (!ga4Configured) {
    ga4Performance.metrics = null;
    ga4Performance.pages = [];
    ga4Performance.sources = [];
  }

  return stripSecrets({
    ...summary,
    searchConsole,
    ga4,
    googleSitemaps: summary.googleSitemaps,
    urls,
    apiLogs: logs,
    searchConsolePerformance,
    ga4Performance
  });
}

module.exports = {
  overview,
  listUrls,
  dashboard,
  syncSearchConsole,
  syncGa4,
  syncSeoMonitoring,
  inspectOne,
  refreshSitemapNow,
  connectionStatus,
  ga4ConnectionStatus,
  connectionState,
  sitemapRegistrationStatus,
  stripSecrets,
  startSearchConsoleOAuth,
  finishSearchConsoleOAuth,
  disconnectSearchConsoleOAuth,
  getSearchConsolePerformance
};
