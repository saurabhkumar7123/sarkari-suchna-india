"use strict";

const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const path = require("path");
const {
  SCOPE,
  inspectOAuthClientConfig,
  inspectOAuthConnection,
  getSearchConsoleAccessToken,
  sanitizeOAuthError
} = require("../gscOAuth");

const TOKEN_HOST = "oauth2.googleapis.com";
const API_HOST = "searchconsole.googleapis.com";

const EXISTING_URL_PREFIX_PROPERTY = "https://www.sarkarisuchnaindia.com/";
const REQUIRED_READ_SCOPE = SCOPE;
const REQUIRED_WRITE_SCOPE = "https://www.googleapis.com/auth/webmasters";

const SETUP_STEPS = Object.freeze([
  "Use the existing Search Console URL-prefix property https://www.sarkarisuchnaindia.com/. Do not create a duplicate property.",
  "In Google Cloud project sarkari-suchna-india-seo, enable the Google Search Console API. Do not enable the Indexing API.",
  "Configure the OAuth consent screen and a Web application client for Sarkari Suchna India SEO.",
  "Set GOOGLE_SEARCH_CONSOLE_CLIENT_ID, GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET, GOOGLE_SEARCH_CONSOLE_REDIRECT_URI and GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY.",
  "Sign in to the admin dashboard and use Connect Google Search Console. Browser login alone does not grant API access.",
  "The connected Google account must already have access to https://www.sarkarisuchnaindia.com/ in Search Console."
]);

function describeSearchConsoleProperty(siteUrl) {
  const identifier = String(siteUrl || "").trim();
  if (!identifier) {
    return { identifier: null, propertyType: null, propertyTypeLabel: "Not set" };
  }
  if (/^sc-domain:/i.test(identifier)) {
    return { identifier, propertyType: "domain", propertyTypeLabel: "Domain property" };
  }
  if (/^https?:\/\//i.test(identifier)) {
    return { identifier, propertyType: "url_prefix", propertyTypeLabel: "URL-prefix property" };
  }
  return { identifier, propertyType: "unknown", propertyTypeLabel: "Unrecognized property identifier" };
}

function searchConsolePropertyOrigin(siteUrl) {
  const identifier = String(siteUrl || EXISTING_URL_PREFIX_PROPERTY).trim() || EXISTING_URL_PREFIX_PROPERTY;
  if (/^sc-domain:/i.test(identifier)) {
    const domain = identifier.replace(/^sc-domain:/i, "").replace(/\/+$/, "").toLowerCase();
    return domain ? `https://${domain}` : "https://www.sarkarisuchnaindia.com";
  }
  try {
    return new URL(identifier).origin;
  } catch {
    return "https://www.sarkarisuchnaindia.com";
  }
}

function isLocalInspectionHost(hostname) {
  const host = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "");
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

function toSearchConsolePropertyUrl(url, siteUrl) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  const origin = searchConsolePropertyOrigin(siteUrl);
  try {
    const canonical = new URL(origin);
    const target = new URL(raw, canonical.origin);
    const host = target.hostname.toLowerCase();
    const apex = host.replace(/^www\./, "");
    const canonicalApex = canonical.hostname.toLowerCase().replace(/^www\./, "");
    if (isLocalInspectionHost(host) || (apex && apex === canonicalApex)) {
      target.protocol = canonical.protocol;
      target.hostname = canonical.hostname;
      target.port = canonical.port;
    }
    target.hash = "";
    if (target.pathname === "/") return `${target.origin}/`;
    return `${target.origin}${target.pathname}${target.search}`;
  } catch {
    return raw;
  }
}

function searchConsoleSitemapFeedUrl(siteUrl) {
  return `${searchConsolePropertyOrigin(siteUrl).replace(/\/+$/, "")}/sitemap.xml`;
}

function sitemapFeedMatches(entry, feedUrl) {
  const listed = String((entry && (entry.path || entry.feedpath)) || "")
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase();
  const expected = String(feedUrl || "")
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase();
  return Boolean(listed && expected && listed === expected);
}

function sanitizeGoogleError(message) {
  return sanitizeOAuthError(
    String(message || "").replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]")
  );
}

function classifySearchConsoleError(err) {
  const statusCode = err && err.statusCode ? Number(err.statusCode) : null;
  const message = sanitizeGoogleError(err && err.message ? err.message : "Search Console request failed");
  let code = "GSC_API_ERROR";
  if (err && err.code) code = err.code;
  else if (statusCode === 401) code = "GSC_INVALID_CREDENTIALS";
  else if (statusCode === 403) code = "GSC_PERMISSION_DENIED";
  else if (statusCode === 429) code = "GSC_QUOTA";
  else if (/timed out|network|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message)) code = "GSC_NETWORK";
  return { error: message, statusCode, code };
}

function base64url(value) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function normalizePrivateKey(value) {
  return String(value || "").replace(/\\n/g, "\n").trim();
}

function emptyServiceAccount(extra = {}) {
  return {
    clientEmail: "",
    privateKey: "",
    authMethod: extra.authMethod || "not_configured",
    readError: extra.readError || null
  };
}

function accountFromJson(parsed, authMethod) {
  const clientEmail = String((parsed && parsed.client_email) || "").trim();
  const privateKey = normalizePrivateKey((parsed && parsed.private_key) || "");
  if (!clientEmail || !privateKey) {
    return emptyServiceAccount({
      authMethod,
      readError: "Service account JSON is missing client_email or private_key"
    });
  }
  if (!/BEGIN [A-Z ]*PRIVATE KEY/.test(privateKey)) {
    return emptyServiceAccount({
      authMethod,
      readError: "Service account private_key is not a PEM private key"
    });
  }
  return { clientEmail, privateKey, authMethod, readError: null };
}

function resolveCredentialPath(filePath) {
  const raw = String(filePath || "").trim();
  if (!raw) return "";
  if (path.isAbsolute(raw)) return raw;
  const fromCwd = path.resolve(process.cwd(), raw);
  if (fs.existsSync(fromCwd)) return fromCwd;
  return path.resolve(__dirname, "../../../..", raw);
}

function firstConfiguredValue(env, keys) {
  for (const key of keys) {
    const value = String((env && env[key]) || "").trim();
    if (value) return { key, value };
  }
  return { key: keys[0], value: "" };
}

function readServiceAccount(env = {}) {
  const jsonSource = firstConfiguredValue(env, [
    "GA4_SERVICE_ACCOUNT_JSON",
    "GSC_SERVICE_ACCOUNT_JSON",
    "GOOGLE_APPLICATION_CREDENTIALS"
  ]);
  const rawJson = jsonSource.value;
  if (rawJson.startsWith("{")) {
    try {
      return accountFromJson(JSON.parse(rawJson), "service_account_json_inline");
    } catch (err) {
      return emptyServiceAccount({
        authMethod: "service_account_json_inline",
        readError: sanitizeGoogleError(err && err.message ? err.message : "Could not parse the service account JSON")
      });
    }
  }
  if (rawJson) {
    try {
      const parsed = JSON.parse(fs.readFileSync(resolveCredentialPath(rawJson), "utf8"));
      return accountFromJson(parsed, "service_account_json_file");
    } catch (err) {
      return emptyServiceAccount({
        authMethod: "service_account_json_file",
        readError: sanitizeGoogleError(err && err.message ? err.message : "Could not read the service account file")
      });
    }
  }
  const emailSource = firstConfiguredValue(env, ["GA4_CLIENT_EMAIL", "GSC_CLIENT_EMAIL"]);
  const keySource = firstConfiguredValue(env, ["GA4_PRIVATE_KEY", "GSC_PRIVATE_KEY"]);
  const clientEmail = emailSource.value;
  const privateKey = normalizePrivateKey(keySource.value);
  return {
    clientEmail,
    privateKey,
    authMethod: clientEmail || privateKey ? "service_account_env" : "not_configured",
    readError: null
  };
}

function inspectGoogleServiceAccount(env = process.env) {
  const account = readServiceAccount(env);
  const missing = [];
  if (!account.clientEmail) missing.push("GA4_SERVICE_ACCOUNT_JSON or GA4_CLIENT_EMAIL");
  if (!account.privateKey) missing.push("GA4_SERVICE_ACCOUNT_JSON or GA4_PRIVATE_KEY");
  return {
    configured: missing.length === 0 && !account.readError,
    clientEmail: account.clientEmail || null,
    authMethod: account.authMethod || "not_configured",
    missing,
    readError: account.readError ? sanitizeGoogleError(account.readError) : null
  };
}

function inspectSearchConsoleConfig(env = process.env) {
  const siteUrl = String(env.GSC_SITE_URL || EXISTING_URL_PREFIX_PROPERTY).trim();
  const property = describeSearchConsoleProperty(siteUrl);
  const oauth = inspectOAuthClientConfig(env);
  const missing = [...(oauth.missing || [])];
  if (!siteUrl) missing.push("GSC_SITE_URL");
  return {
    configured: missing.length === 0 && !oauth.readError,
    siteUrl: siteUrl || null,
    propertyType: property.propertyType,
    propertyTypeLabel: property.propertyTypeLabel,
    clientEmail: null,
    googleAccount: null,
    authMethod: oauth.configured ? "oauth2" : "not_configured",
    oauthClientConfigured: Boolean(oauth.configured),
    redirectUri: oauth.redirectUri,
    browserLoginProvidesApiAccess: false,
    requiredReadScope: REQUIRED_READ_SCOPE,
    requiredWriteScope: REQUIRED_WRITE_SCOPE,
    indexingApiRequired: false,
    missing,
    readError: oauth.readError ? sanitizeGoogleError(oauth.readError) : null,
    setup: SETUP_STEPS
  };
}

function createServiceAccountJwt({ clientEmail, privateKey, now = Date.now(), scope = SCOPE }) {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const iat = Math.floor(Number(now) / 1000);
  const payload = base64url(
    JSON.stringify({
      iss: clientEmail,
      scope: scope || SCOPE,
      aud: `https://${TOKEN_HOST}/token`,
      iat,
      exp: iat + 3600
    })
  );
  const unsigned = `${header}.${payload}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  return `${unsigned}.${base64url(signer.sign(privateKey))}`;
}

function requestJson({ method, hostname, path, headers, body, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { method, hostname, path, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            if (raw) parsed = JSON.parse(raw);
          } catch {
            parsed = null;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const message =
              (parsed && parsed.error && (parsed.error.message || parsed.error)) ||
              raw.slice(0, 240) ||
              `Search Console HTTP ${res.statusCode}`;
            const err = new Error(sanitizeGoogleError(message));
            err.statusCode = res.statusCode;
            reject(err);
            return;
          }
          resolve(parsed);
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Search Console request timed out"));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function isoDaysAgo(days, now) {
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

function isIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ""));
}

function resolveDateRange(options = {}, now = new Date()) {
  const endDefault = isoDaysAgo(3, now);
  const startDefault = isoDaysAgo(30, now);
  const startDate = isIsoDate(options.startDate) ? String(options.startDate) : startDefault;
  const endDate = isIsoDate(options.endDate) ? String(options.endDate) : endDefault;
  if (startDate > endDate) {
    const err = new Error("startDate must be on or before endDate");
    err.code = "GSC_INVALID_RANGE";
    throw err;
  }
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  const days = Math.round((end - start) / 86400000) + 1;
  if (days > 486) {
    const err = new Error("Search Console date range cannot exceed 16 months");
    err.code = "GSC_INVALID_RANGE";
    throw err;
  }
  return { startDate, endDate };
}

function metricNumber(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function mapMetricRow(row, keyName) {
  return {
    [keyName]: Array.isArray(row.keys) ? row.keys[0] || "" : "",
    clicks: metricNumber(row.clicks),
    impressions: metricNumber(row.impressions),
    ctr: metricNumber(row.ctr),
    position: metricNumber(row.position)
  };
}

function emptyPerformance(config, extra = {}) {
  return {
    connected: false,
    measured: false,
    metrics: null,
    pages: [],
    queries: [],
    daily: [],
    devices: [],
    countries: [],
    range: extra.range || null,
    error: extra.error || config.readError || null,
    errorCode: extra.errorCode || null,
    setup: config.setup,
    missing: config.missing,
    siteUrl: config.siteUrl,
    empty: false
  };
}

async function resolveSearchConsoleAccessToken(options = {}) {
  if (typeof options.getAccessToken === "function") {
    return options.getAccessToken();
  }
  return getSearchConsoleAccessToken({
    env: options.env || process.env,
    requestForm: options.requestForm,
    forceRefresh: Boolean(options.forceRefresh)
  });
}

async function querySearchConsole(options = {}) {
  const env = options.env || process.env;
  const config = inspectSearchConsoleConfig(env);
  let range;
  try {
    range = resolveDateRange(options, options.now ? new Date(options.now) : new Date());
  } catch (err) {
    return emptyPerformance(config, { error: err.message, errorCode: err.code });
  }
  if (!config.configured) {
    return emptyPerformance(config, { range });
  }

  const requester = options.requestJson || requestJson;
  try {
    const connection = options.oauthConnected === true ? { connected: true } : await inspectOAuthConnection(env);
    if (!connection.connected && options.oauthConnected !== true) {
      return emptyPerformance(config, {
        range,
        error: "Google Search Console is not connected",
        errorCode: "GSC_NOT_CONNECTED"
      });
    }

    const accessToken = await resolveSearchConsoleAccessToken({ ...options, env });
    const sitePath = `/webmasters/v3/sites/${encodeURIComponent(config.siteUrl)}/searchAnalytics/query`;
    async function query(body) {
      const payload = JSON.stringify(body);
      return requester({
        method: "POST",
        hostname: API_HOST,
        path: sitePath,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload)
        },
        body: payload
      });
    }

    const [totalsResponse, pagesResponse, queriesResponse, dailyResponse, devicesResponse, countriesResponse] = await Promise.all([
      query({ ...range, rowLimit: 1 }),
      query({ ...range, dimensions: ["page"], rowLimit: 25 }),
      query({ ...range, dimensions: ["query"], rowLimit: 25 }),
      query({ ...range, dimensions: ["date"], rowLimit: 500 }),
      query({ ...range, dimensions: ["device"], rowLimit: 10 }),
      query({ ...range, dimensions: ["country"], rowLimit: 25 })
    ]);

    const totalsRow = totalsResponse && Array.isArray(totalsResponse.rows) ? totalsResponse.rows[0] : null;
    const pageRows = pagesResponse && Array.isArray(pagesResponse.rows) ? pagesResponse.rows : [];
    const queryRows = queriesResponse && Array.isArray(queriesResponse.rows) ? queriesResponse.rows : [];
    const dailyRows = dailyResponse && Array.isArray(dailyResponse.rows) ? dailyResponse.rows : [];
    const deviceRows = devicesResponse && Array.isArray(devicesResponse.rows) ? devicesResponse.rows : [];
    const countryRows = countriesResponse && Array.isArray(countriesResponse.rows) ? countriesResponse.rows : [];
    const empty = !totalsRow && !pageRows.length && !queryRows.length && !dailyRows.length;

    return {
      connected: true,
      measured: true,
      metrics: totalsRow
        ? {
            clicks: metricNumber(totalsRow.clicks),
            impressions: metricNumber(totalsRow.impressions),
            ctr: metricNumber(totalsRow.ctr),
            position: metricNumber(totalsRow.position),
            empty: false
          }
        : { clicks: empty ? 0 : null, impressions: empty ? 0 : null, ctr: null, position: null, empty: true },
      pages: pageRows.map((row) => mapMetricRow(row, "page")).filter((row) => row.page),
      queries: queryRows.map((row) => mapMetricRow(row, "query")).filter((row) => row.query),
      daily: dailyRows
        .map((row) => mapMetricRow(row, "date"))
        .filter((row) => row.date)
        .sort((a, b) => String(a.date).localeCompare(String(b.date))),
      devices: deviceRows.map((row) => mapMetricRow(row, "device")).filter((row) => row.device),
      countries: countryRows.map((row) => mapMetricRow(row, "country")).filter((row) => row.country),
      range,
      error: null,
      errorCode: null,
      setup: [],
      missing: [],
      siteUrl: config.siteUrl,
      empty
    };
  } catch (err) {
    const classified = classifySearchConsoleError(err);
    return {
      ...emptyPerformance(config, { range, error: classified.error, errorCode: classified.code }),
      configured: true,
      statusCode: classified.statusCode
    };
  }
}

const WRITE_SCOPE = "https://www.googleapis.com/auth/webmasters";
const INDEXING_SCOPE = "https://www.googleapis.com/auth/indexing";
const tokenCache = new Map();

function cachedAccessToken(clientEmail, scope) {
  const cached = tokenCache.get(`${clientEmail}|${scope}`);
  if (!cached) return "";
  if (cached.expiresAt <= Date.now() + 60000) {
    tokenCache.delete(`${clientEmail}|${scope}`);
    return "";
  }
  return cached.token;
}

async function getGoogleAccessToken({
  env = process.env,
  scope = SCOPE,
  requestJson: requester = requestJson,
  now = Date.now(),
  requireSiteUrl = true
} = {}) {
  if (scope === INDEXING_SCOPE) {
    throw new Error("Google Indexing API is Disabled / Not Used");
  }
  const account = readServiceAccount(env);
  if (requireSiteUrl) {
    const err = new Error("Search Console uses OAuth 2.0. Service account authentication is not used for Search Console.");
    err.code = "GSC_OAUTH_REQUIRED";
    throw err;
  }
  if (!account.clientEmail || !account.privateKey || account.readError) {
    const err = new Error(account.readError || "Google service account credentials are not configured");
    err.code = "GOOGLE_NOT_CONFIGURED";
    throw err;
  }
  const useCache = requester === requestJson;
  if (useCache) {
    const cached = cachedAccessToken(account.clientEmail, scope);
    if (cached) return cached;
  }
  const assertion = createServiceAccountJwt({
    clientEmail: account.clientEmail,
    privateKey: account.privateKey,
    now,
    scope
  });
  const tokenBody = `grant_type=${encodeURIComponent(
    "urn:ietf:params:oauth:grant-type:jwt-bearer"
  )}&assertion=${encodeURIComponent(assertion)}`;
  const token = await requester({
    method: "POST",
    hostname: TOKEN_HOST,
    path: "/token",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Content-Length": Buffer.byteLength(tokenBody)
    },
    body: tokenBody
  });
  const accessToken = token && token.access_token;
  if (!accessToken) throw new Error("Google token response did not include an access token");
  if (useCache) {
    const expiresIn = Number(token.expires_in);
    tokenCache.set(`${account.clientEmail}|${scope}`, {
      token: accessToken,
      expiresAt: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000
    });
  }
  return accessToken;
}

async function authorizedJson({
  env = process.env,
  method,
  hostname,
  path,
  body,
  requestJson: requester = requestJson,
  getAccessToken,
  forceRefresh = false
}) {
  const accessToken = getAccessToken
    ? await getAccessToken()
    : await getSearchConsoleAccessToken({ env, forceRefresh });
  const payload = body == null ? null : typeof body === "string" ? body : JSON.stringify(body);
  try {
    return await requester({
      method,
      hostname,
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
  } catch (err) {
    if (!forceRefresh && err && err.statusCode === 401) {
      return authorizedJson({
        env,
        method,
        hostname,
        path,
        body,
        requestJson: requester,
        getAccessToken: getAccessToken
          ? getAccessToken
          : () => getSearchConsoleAccessToken({ env, forceRefresh: true }),
        forceRefresh: true
      });
    }
    throw err;
  }
}

function permissionLabel(level) {
  const value = String(level || "").trim();
  if (value === "siteOwner") return "Owner";
  if (value === "siteFullUser") return "Full";
  if (value === "siteRestrictedUser") return "Restricted";
  if (value === "siteUnverifiedUser") return "Unverified";
  return value || null;
}

function permissionAllowsUrlInspection(level) {
  return level === "siteOwner" || level === "siteFullUser" || level === "siteRestrictedUser";
}

async function ensureSearchConsoleReady(options = {}) {
  const env = options.env || process.env;
  const config = inspectSearchConsoleConfig(env);
  if (!config.configured) {
    return { ready: false, config, error: config.readError || "Search Console OAuth client is not configured", missing: config.missing };
  }
  if (options.oauthConnected === true || typeof options.getAccessToken === "function") {
    return { ready: true, config, error: null };
  }
  const connection = await inspectOAuthConnection(env);
  if (!connection.connected) {
    return { ready: false, config, error: "Google Search Console is not connected", missing: [] };
  }
  return { ready: true, config, error: null, connection };
}

async function listSearchConsoleSites(options = {}) {
  const ready = await ensureSearchConsoleReady(options);
  if (!ready.ready) {
    return { configured: Boolean(ready.config.configured), sites: [], error: ready.error, missing: ready.missing };
  }
  try {
    const data = await authorizedJson({
      env: options.env || process.env,
      method: "GET",
      hostname: API_HOST,
      path: "/webmasters/v3/sites",
      requestJson: options.requestJson,
      getAccessToken: options.getAccessToken
    });
    const sites = Array.isArray(data && data.siteEntry) ? data.siteEntry : [];
    return { configured: true, sites, error: null };
  } catch (err) {
    const classified = classifySearchConsoleError(err);
    return {
      configured: true,
      sites: [],
      error: classified.error,
      statusCode: classified.statusCode,
      errorCode: classified.code
    };
  }
}

async function getSearchConsoleSite(options = {}) {
  const ready = await ensureSearchConsoleReady(options);
  const env = options.env || process.env;
  const config = inspectSearchConsoleConfig(env);
  if (!ready.ready) {
    return { configured: Boolean(config.configured), site: null, error: ready.error, missing: ready.missing };
  }
  try {
    const data = await authorizedJson({
      env,
      method: "GET",
      hostname: API_HOST,
      path: `/webmasters/v3/sites/${encodeURIComponent(config.siteUrl)}`,
      requestJson: options.requestJson,
      getAccessToken: options.getAccessToken
    });
    return {
      configured: true,
      site: data || null,
      permissionLevel: data && data.permissionLevel ? data.permissionLevel : null,
      permissionLabel: permissionLabel(data && data.permissionLevel),
      error: null,
      siteUrl: config.siteUrl
    };
  } catch (err) {
    const classified = classifySearchConsoleError(err);
    return {
      configured: true,
      site: null,
      permissionLevel: null,
      permissionLabel: null,
      error: classified.error,
      statusCode: classified.statusCode,
      errorCode: classified.code,
      siteUrl: config.siteUrl
    };
  }
}

async function probeSearchConsoleAccess(options = {}) {
  const env = options.env || process.env;
  const config = inspectSearchConsoleConfig(env);
  const ready = await ensureSearchConsoleReady(options);
  if (!ready.ready) {
    return {
      configured: Boolean(config.configured),
      connected: false,
      propertyFound: false,
      permissionLevel: null,
      permissionLabel: null,
      sitemapSubmitReady: false,
      urlInspectionReady: false,
      error: ready.error,
      missing: ready.missing || config.missing,
      siteUrl: config.siteUrl
    };
  }
  const listed = await listSearchConsoleSites({
    env,
    requestJson: options.requestJson,
    getAccessToken: options.getAccessToken,
    oauthConnected: options.oauthConnected
  });
  if (listed.error) {
    return {
      configured: true,
      connected: false,
      propertyFound: false,
      permissionLevel: null,
      permissionLabel: null,
      sitemapSubmitReady: false,
      urlInspectionReady: false,
      error: listed.error,
      statusCode: listed.statusCode,
      errorCode: listed.errorCode,
      siteUrl: config.siteUrl,
      sites: []
    };
  }
  const match = (listed.sites || []).find((entry) => String(entry.siteUrl || "") === config.siteUrl) || null;
  const permissionLevel = match && match.permissionLevel ? match.permissionLevel : null;
  return {
    configured: true,
    connected: Boolean(match),
    propertyFound: Boolean(match),
    permissionLevel,
    permissionLabel: permissionLabel(permissionLevel),
    sitemapSubmitReady: false,
    urlInspectionReady: permissionAllowsUrlInspection(permissionLevel),
    error: match ? null : "The connected Google account cannot access the configured Search Console property",
    siteUrl: config.siteUrl,
    sites: (listed.sites || []).map((entry) => ({
      siteUrl: entry.siteUrl || "",
      permissionLevel: entry.permissionLevel || null
    }))
  };
}

async function listSearchConsoleSitemaps(options = {}) {
  const env = options.env || process.env;
  const config = inspectSearchConsoleConfig(env);
  const ready = await ensureSearchConsoleReady(options);
  if (!ready.ready) {
    return { configured: Boolean(config.configured), sitemaps: [], error: ready.error, missing: ready.missing };
  }
  try {
    const data = await authorizedJson({
      env,
      method: "GET",
      hostname: API_HOST,
      path: `/webmasters/v3/sites/${encodeURIComponent(config.siteUrl)}/sitemaps`,
      requestJson: options.requestJson,
      getAccessToken: options.getAccessToken
    });
    return {
      configured: true,
      sitemaps: Array.isArray(data && data.sitemap) ? data.sitemap : [],
      error: null,
      siteUrl: config.siteUrl
    };
  } catch (err) {
    const classified = classifySearchConsoleError(err);
    return {
      configured: true,
      sitemaps: [],
      error: classified.error,
      statusCode: classified.statusCode,
      errorCode: classified.code,
      siteUrl: config.siteUrl
    };
  }
}

async function submitSearchConsoleSitemap(feedUrl, options = {}) {
  const env = options.env || process.env;
  const config = inspectSearchConsoleConfig(env);
  const sitemapUrl = String(feedUrl || "").trim();
  if (!config.configured) {
    return { submitted: false, configured: false, error: config.readError || "Search Console is not configured" };
  }
  return {
    submitted: false,
    configured: true,
    sitemapUrl: sitemapUrl || null,
    error: "Sitemap submission requires the Search Console write scope. This integration requests webmasters.readonly only.",
    errorCode: "GSC_READONLY_SCOPE"
  };
}

async function inspectSearchConsoleUrl(inspectionUrl, options = {}) {
  const env = options.env || process.env;
  const config = inspectSearchConsoleConfig(env);
  const ready = await ensureSearchConsoleReady(options);
  if (!ready.ready) {
    return { inspected: false, configured: Boolean(config.configured), error: ready.error };
  }
  const url = toSearchConsolePropertyUrl(inspectionUrl, config.siteUrl);
  if (!/^https?:\/\//i.test(url)) {
    return { inspected: false, configured: true, error: "Inspection requires an absolute URL" };
  }
  try {
    const data = await authorizedJson({
      env,
      method: "POST",
      hostname: API_HOST,
      path: "/v1/urlInspection/index:inspect",
      body: {
        inspectionUrl: url,
        siteUrl: config.siteUrl,
        languageCode: "en-US"
      },
      requestJson: options.requestJson,
      getAccessToken: options.getAccessToken
    });
    return { inspected: true, configured: true, data, error: null };
  } catch (err) {
    const classified = classifySearchConsoleError(err);
    return {
      inspected: false,
      configured: true,
      error: classified.error,
      statusCode: classified.statusCode,
      errorCode: classified.code
    };
  }
}

module.exports = {
  SETUP_STEPS,
  EXISTING_URL_PREFIX_PROPERTY,
  SCOPE,
  WRITE_SCOPE,
  INDEXING_SCOPE,
  describeSearchConsoleProperty,
  searchConsolePropertyOrigin,
  toSearchConsolePropertyUrl,
  searchConsoleSitemapFeedUrl,
  sitemapFeedMatches,
  inspectGoogleServiceAccount,
  inspectSearchConsoleConfig,
  readServiceAccount,
  sanitizeGoogleError,
  classifySearchConsoleError,
  resolveDateRange,
  createServiceAccountJwt,
  querySearchConsole,
  getGoogleAccessToken,
  listSearchConsoleSites,
  getSearchConsoleSite,
  probeSearchConsoleAccess,
  listSearchConsoleSitemaps,
  submitSearchConsoleSitemap,
  inspectSearchConsoleUrl,
  requestJson
};
