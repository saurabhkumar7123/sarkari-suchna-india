"use strict";

const crypto = require("crypto");
const https = require("https");

const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const TOKEN_HOST = "oauth2.googleapis.com";
const API_HOST = "searchconsole.googleapis.com";

const SETUP_STEPS = Object.freeze([
  "Create a Google Cloud service account and enable the Google Search Console API.",
  "In Search Console, add that service account email as a user on this property.",
  "Set GSC_SITE_URL to the property (for example https://www.example.com/ or sc-domain:example.com).",
  "Set GSC_SERVICE_ACCOUNT_JSON to the key file path, or set both GSC_CLIENT_EMAIL and GSC_PRIVATE_KEY.",
  "Open this screen again. Clicks, impressions, CTR and position appear only after Search Console returns them."
]);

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

function readServiceAccount(env) {
  const filePath = String(env.GSC_SERVICE_ACCOUNT_JSON || env.GOOGLE_APPLICATION_CREDENTIALS || "").trim();
  if (filePath) {
    try {
      const parsed = JSON.parse(require("fs").readFileSync(filePath, "utf8"));
      return {
        clientEmail: String(parsed.client_email || "").trim(),
        privateKey: normalizePrivateKey(parsed.private_key || "")
      };
    } catch (err) {
      return {
        clientEmail: "",
        privateKey: "",
        readError: err && err.message ? err.message : "Could not read the service account file"
      };
    }
  }
  return {
    clientEmail: String(env.GSC_CLIENT_EMAIL || "").trim(),
    privateKey: normalizePrivateKey(env.GSC_PRIVATE_KEY || "")
  };
}

function inspectSearchConsoleConfig(env = process.env) {
  const siteUrl = String(env.GSC_SITE_URL || "").trim();
  const account = readServiceAccount(env);
  const missing = [];
  if (!siteUrl) missing.push("GSC_SITE_URL");
  if (!account.clientEmail) missing.push("service account client email");
  if (!account.privateKey) missing.push("service account private key");
  return {
    configured: missing.length === 0 && !account.readError,
    siteUrl: siteUrl || null,
    clientEmail: account.clientEmail || null,
    missing,
    readError: account.readError || null,
    setup: SETUP_STEPS
  };
}

function createServiceAccountJwt({ clientEmail, privateKey, now = Date.now() }) {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const iat = Math.floor(Number(now) / 1000);
  const payload = base64url(
    JSON.stringify({
      iss: clientEmail,
      scope: SCOPE,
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

function requestJson({ method, hostname, path, headers, body, timeoutMs = 8000 }) {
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
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            parsed = null;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const message =
              (parsed && parsed.error && (parsed.error.message || parsed.error)) ||
              raw.slice(0, 240) ||
              `Search Console HTTP ${res.statusCode}`;
            const err = new Error(String(message));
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

function mapRow(row) {
  return {
    page: Array.isArray(row.keys) ? row.keys[0] || "" : "",
    clicks: Number(row.clicks),
    impressions: Number(row.impressions),
    ctr: Number(row.ctr),
    position: Number(row.position)
  };
}

async function querySearchConsole(options = {}) {
  const env = options.env || process.env;
  const config = inspectSearchConsoleConfig(env);
  const empty = {
    connected: false,
    measured: false,
    metrics: null,
    pages: [],
    range: null,
    error: null,
    setup: config.setup,
    missing: config.missing,
    siteUrl: config.siteUrl
  };
  if (!config.configured) {
    return {
      ...empty,
      error: config.readError || null
    };
  }

  const now = options.now ? new Date(options.now) : new Date();
  const range = {
    startDate: isoDaysAgo(30, now),
    endDate: isoDaysAgo(3, now)
  };
  const requester = options.requestJson || requestJson;

  try {
    const assertion = createServiceAccountJwt({
      clientEmail: config.clientEmail,
      privateKey: readServiceAccount(env).privateKey,
      now: now.getTime()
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
    if (!accessToken) throw new Error("Search Console token response did not include an access token");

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

    const [totalsResponse, pagesResponse] = await Promise.all([
      query({ ...range, rowLimit: 1 }),
      query({ ...range, dimensions: ["page"], rowLimit: 25 })
    ]);
    const totalsRow = totalsResponse && Array.isArray(totalsResponse.rows) ? totalsResponse.rows[0] : null;
    const pageRows = pagesResponse && Array.isArray(pagesResponse.rows) ? pagesResponse.rows : [];
    return {
      connected: true,
      measured: true,
      metrics: totalsRow
        ? {
            clicks: Number(totalsRow.clicks),
            impressions: Number(totalsRow.impressions),
            ctr: Number(totalsRow.ctr),
            position: Number(totalsRow.position)
          }
        : { clicks: null, impressions: null, ctr: null, position: null, empty: true },
      pages: pageRows.map(mapRow).filter((row) => Number.isFinite(row.clicks)),
      range,
      error: null,
      setup: [],
      missing: [],
      siteUrl: config.siteUrl
    };
  } catch (err) {
    return {
      ...empty,
      configured: true,
      error: err && err.message ? err.message : "Search Console request failed"
    };
  }
}

module.exports = {
  SETUP_STEPS,
  inspectSearchConsoleConfig,
  createServiceAccountJwt,
  querySearchConsole
};
