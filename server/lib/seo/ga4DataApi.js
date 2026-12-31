"use strict";

/**
 * Server-only GA4 Data API client.
 * Reuses the existing Search Console JWT service-account helpers.
 * Measurement ID G-BP0FYV1KDE is browser tracking only and is never used here.
 */

const {
  inspectGoogleServiceAccount,
  getGoogleAccessToken,
  requestJson,
  sanitizeGoogleError
} = require("./diagnosticsCenter/searchConsole");

const GA4_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const GA4_HOST = "analyticsdata.googleapis.com";
const DEFAULT_PROPERTY_ID = "538207871";
const EXISTING_MEASUREMENT_ID = "G-BP0FYV1KDE";

const SETUP_STEPS = Object.freeze([
  "Use the existing GA4 property 538207871. Do not create a duplicate property.",
  "Keep the existing Measurement ID G-BP0FYV1KDE and tracking snippet unchanged.",
  "In Google Cloud project sarkari-suchna-india-seo, enable the Google Analytics Data API. Do not enable the Indexing API.",
  "Create or reuse a dedicated GA4 service account. Do not use Search Console OAuth credentials for GA4.",
  "In GA4 Admin → Property access management, add the service account email as a Viewer.",
  "Set GA4_SERVICE_ACCOUNT_JSON to the JSON file path, or set GA4_CLIENT_EMAIL and GA4_PRIVATE_KEY.",
  "Set GA4_PROPERTY_ID=538207871.",
  "Browser login to Google Analytics does not grant Data API access. Numbers appear only after the Data API returns a real response."
]);

function normalizePropertyId(value) {
  const raw = String(value || "").trim().replace(/^properties\//i, "");
  return /^\d+$/.test(raw) ? raw : "";
}

function inspectGa4Config(env = process.env) {
  const account = inspectGoogleServiceAccount(env);
  const propertyId = normalizePropertyId(env.GA4_PROPERTY_ID || DEFAULT_PROPERTY_ID);
  const missing = [...(account.missing || [])];
  if (!propertyId) missing.push("GA4_PROPERTY_ID");
  return {
    configured: missing.length === 0 && !account.readError,
    propertyId: propertyId || null,
    measurementId: EXISTING_MEASUREMENT_ID,
    clientEmail: account.clientEmail || null,
    authMethod: account.authMethod,
    browserLoginProvidesApiAccess: false,
    requiredScope: GA4_SCOPE,
    missing,
    readError: account.readError || null,
    setup: SETUP_STEPS
  };
}

function metricNumber(metricValues, index) {
  if (!Array.isArray(metricValues) || !metricValues[index]) return null;
  const raw = metricValues[index].value;
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function headerIndex(headers, name) {
  if (!Array.isArray(headers)) return -1;
  return headers.findIndex((header) => String(header && header.name ? header.name : "") === name);
}

function parseMetricMap(report) {
  const headers = report && Array.isArray(report.metricHeaders) ? report.metricHeaders : [];
  const totalsRow =
    report && Array.isArray(report.totals) && report.totals[0]
      ? report.totals[0]
      : report && Array.isArray(report.rows) && report.rows[0]
        ? report.rows[0]
        : null;
  const values = totalsRow && Array.isArray(totalsRow.metricValues) ? totalsRow.metricValues : [];
  const out = {};
  headers.forEach((header, index) => {
    const name = header && header.name ? String(header.name) : "";
    if (!name) return;
    out[name] = metricNumber(values, index);
  });
  return out;
}

function parseGa4Totals(report) {
  const metrics = parseMetricMap(report || {});
  const hasAny =
    metrics.activeUsers != null || metrics.sessions != null || metrics.screenPageViews != null;
  return {
    visitors: metrics.activeUsers == null ? null : metrics.activeUsers,
    sessions: metrics.sessions == null ? null : metrics.sessions,
    pageViews: metrics.screenPageViews == null ? null : metrics.screenPageViews,
    empty: !hasAny
  };
}

function parseGa4DimensionRows(report, dimensionName, metricNames) {
  const dimHeaders = report && Array.isArray(report.dimensionHeaders) ? report.dimensionHeaders : [];
  const metricHeaders = report && Array.isArray(report.metricHeaders) ? report.metricHeaders : [];
  const dimIndex = headerIndex(dimHeaders, dimensionName);
  if (dimIndex < 0) return [];
  const rows = report && Array.isArray(report.rows) ? report.rows : [];
  return rows.map((row) => {
    const label =
      row && Array.isArray(row.dimensionValues) && row.dimensionValues[dimIndex]
        ? String(row.dimensionValues[dimIndex].value || "")
        : "";
    const item = { label };
    (metricNames || []).forEach((metricName) => {
      const index = headerIndex(metricHeaders, metricName);
      item[metricName] = index >= 0 ? metricNumber(row.metricValues, index) : null;
    });
    return item;
  }).filter((row) => row.label);
}

function parseGa4TopPages(report) {
  return parseGa4DimensionRows(report, "pagePath", ["screenPageViews", "activeUsers"]).map((row) => ({
    pagePath: row.label,
    pageViews: row.screenPageViews,
    visitors: row.activeUsers
  }));
}

function parseGa4TrafficSources(report) {
  return parseGa4DimensionRows(report, "sessionDefaultChannelGroup", ["sessions", "activeUsers"]).map((row) => ({
    channel: row.label,
    sessions: row.sessions,
    visitors: row.activeUsers
  }));
}

function emptyGa4Result(config, extra = {}) {
  return {
    connected: false,
    measured: false,
    propertyId: config.propertyId,
    measurementId: EXISTING_MEASUREMENT_ID,
    metrics: null,
    pages: [],
    sources: [],
    range: null,
    error: extra.error || config.readError || null,
    setup: config.setup,
    missing: config.missing,
    statusCode: extra.statusCode || null
  };
}

async function authorizedGa4Json({ env, method, path, body, requestJson: requester }) {
  const accessToken = await getGoogleAccessToken({
    env,
    scope: GA4_SCOPE,
    requestJson: requester,
    requireSiteUrl: false
  });
  const payload = body == null ? null : typeof body === "string" ? body : JSON.stringify(body);
  return requester({
    method,
    hostname: GA4_HOST,
    path,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(payload
        ? {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload)
          }
        : {})
    },
    body: payload
  });
}

async function probeGa4Access(options = {}) {
  const env = options.env || process.env;
  const config = inspectGa4Config(env);
  if (!config.configured) {
    return {
      configured: false,
      connected: false,
      propertyId: config.propertyId,
      error: config.readError || "GA4 credentials are not configured",
      missing: config.missing
    };
  }
  const requester = options.requestJson || requestJson;
  try {
    await authorizedGa4Json({
      env,
      method: "GET",
      path: `/v1beta/properties/${encodeURIComponent(config.propertyId)}/metadata`,
      requestJson: requester
    });
    return {
      configured: true,
      connected: true,
      propertyId: config.propertyId,
      error: null
    };
  } catch (err) {
    return {
      configured: true,
      connected: false,
      propertyId: config.propertyId,
      error: sanitizeGoogleError(err && err.message ? err.message : "GA4 access probe failed"),
      statusCode: err && err.statusCode
    };
  }
}

async function queryGa4(options = {}) {
  const env = options.env || process.env;
  const config = inspectGa4Config(env);
  if (!config.configured) {
    return emptyGa4Result(config);
  }

  const requester = options.requestJson || requestJson;
  const range = { startDate: "28daysAgo", endDate: "yesterday" };
  const propertyPath = `/v1beta/properties/${encodeURIComponent(config.propertyId)}:runReport`;

  try {
    const [totalsReport, pagesReport, sourcesReport] = await Promise.all([
      authorizedGa4Json({
        env,
        method: "POST",
        path: propertyPath,
        requestJson: requester,
        body: {
          dateRanges: [range],
          metrics: [{ name: "activeUsers" }, { name: "sessions" }, { name: "screenPageViews" }],
          metricAggregations: ["TOTAL"]
        }
      }),
      authorizedGa4Json({
        env,
        method: "POST",
        path: propertyPath,
        requestJson: requester,
        body: {
          dateRanges: [range],
          dimensions: [{ name: "pagePath" }],
          metrics: [{ name: "screenPageViews" }, { name: "activeUsers" }],
          limit: 10,
          orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }]
        }
      }),
      authorizedGa4Json({
        env,
        method: "POST",
        path: propertyPath,
        requestJson: requester,
        body: {
          dateRanges: [range],
          dimensions: [{ name: "sessionDefaultChannelGroup" }],
          metrics: [{ name: "sessions" }, { name: "activeUsers" }],
          limit: 10,
          orderBys: [{ metric: { metricName: "sessions" }, desc: true }]
        }
      })
    ]);

    return {
      connected: true,
      measured: true,
      propertyId: config.propertyId,
      measurementId: EXISTING_MEASUREMENT_ID,
      metrics: parseGa4Totals(totalsReport),
      pages: parseGa4TopPages(pagesReport),
      sources: parseGa4TrafficSources(sourcesReport),
      range,
      error: null,
      setup: [],
      missing: []
    };
  } catch (err) {
    return {
      ...emptyGa4Result(config, {
        error: sanitizeGoogleError(err && err.message ? err.message : "GA4 request failed"),
        statusCode: err && err.statusCode
      }),
      configured: true
    };
  }
}

module.exports = {
  GA4_SCOPE,
  DEFAULT_PROPERTY_ID,
  EXISTING_MEASUREMENT_ID,
  SETUP_STEPS,
  inspectGa4Config,
  parseGa4Totals,
  parseGa4TopPages,
  parseGa4TrafficSources,
  probeGa4Access,
  queryGa4
};
