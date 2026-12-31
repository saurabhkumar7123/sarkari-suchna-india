"use strict";

/**
 * Google Search Console OAuth 2.0 checks.
 * Run: node tests/gscOAuth.system.test.js
 */

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");

const ROOT = path.join(__dirname, "..");
require("dotenv").config({ path: path.join(ROOT, ".env") });

const {
  inspectOAuthClientConfig,
  inspectOAuthConnection,
  encryptSecret,
  decryptSecret,
  hashState,
  createAuthorizationRequest,
  completeAuthorization,
  PRODUCTION_REDIRECT_URI,
  SCOPE,
  getSearchConsoleAccessToken,
  clearAccessTokenCache
} = require("../server/lib/seo/gscOAuth");
const {
  inspectSearchConsoleConfig,
  querySearchConsole,
  resolveDateRange
} = require("../server/lib/seo/diagnosticsCenter/searchConsole");
const oauthRepo = require("../server/repositories/gscOAuth.repository");
const { inspectGa4Config } = require("../server/lib/seo/ga4DataApi");

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail: detail || "" });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function check(name, fn) {
  try {
    await fn();
    record(name, true);
  } catch (err) {
    record(name, false, err && err.message ? err.message : String(err));
  }
}

function request(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: 3000, path: urlPath, method: "GET" }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

function testEnv(extra = {}) {
  return {
    NODE_ENV: "test",
    PORT: "3000",
    GSC_SITE_URL: "https://www.sarkarisuchnaindia.com/",
    GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
    GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "test-client-secret-value",
    GOOGLE_SEARCH_CONSOLE_REDIRECT_URI: "http://localhost:3000/admin/seo-monitoring/oauth/callback",
    GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
    ...extra
  };
}

async function main() {
  await check("OAuth client inspection requires the four Search Console env vars", () => {
    const missing = inspectOAuthClientConfig({
      GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "",
      GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "",
      GOOGLE_SEARCH_CONSOLE_REDIRECT_URI: "",
      GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY: ""
    });
    assert.strictEqual(missing.configured, false);
    const ready = inspectOAuthClientConfig(testEnv());
    assert.strictEqual(ready.configured, true);
    assert.strictEqual(ready.scope, SCOPE);
    assert.strictEqual(PRODUCTION_REDIRECT_URI, "https://www.sarkarisuchnaindia.com/admin/seo-monitoring/oauth/callback");
  });

  await check("Refresh tokens encrypt and decrypt with authenticated encryption", () => {
    const env = testEnv();
    const encrypted = encryptSecret("refresh-token-example", env);
    assert(encrypted.startsWith("v1:"));
    assert(!encrypted.includes("refresh-token-example"));
    assert.strictEqual(decryptSecret(encrypted, env), "refresh-token-example");
    const tampered = encrypted.slice(0, -2) + "aa";
    assert.throws(() => decryptSecret(tampered, env));
  });

  await check("OAuth state hashes are deterministic and authorization URLs stay read-only", async () => {
    const env = testEnv();
    const previous = { ...process.env };
    Object.assign(process.env, env);
    try {
      if (!(await oauthRepo.tablesReady())) {
        throw new Error("OAuth tables are not migrated");
      }
      const started = await createAuthorizationRequest({ sessionId: "test-session-oauth", env });
      const url = new URL(started.authorizationUrl);
      assert.strictEqual(url.searchParams.get("scope"), SCOPE);
      assert.strictEqual(url.searchParams.get("access_type"), "offline");
      assert.strictEqual(url.searchParams.get("prompt"), "consent");
      assert.strictEqual(url.searchParams.get("include_granted_scopes"), "false");
      assert.strictEqual(url.searchParams.get("redirect_uri"), env.GOOGLE_SEARCH_CONSOLE_REDIRECT_URI);
      assert(url.searchParams.get("state"));
      assert.strictEqual(url.searchParams.get("code_challenge_method"), "S256");
      assert(!started.authorizationUrl.includes(env.GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET));
      const state = url.searchParams.get("state");
      assert.strictEqual(hashState(state).length, 64);
      const cancelled = await completeAuthorization({
        query: { error: "access_denied", state },
        sessionId: "test-session-oauth",
        env
      });
      assert.strictEqual(cancelled.ok, false);
      assert.strictEqual(cancelled.cancelled, true);
    } finally {
      for (const key of Object.keys(env)) {
        if (previous[key] == null) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });

  await check("Invalid OAuth state is rejected", async () => {
    const env = testEnv();
    const result = await completeAuthorization({
      query: { code: "4/fake-code", state: "not-a-real-state" },
      sessionId: "test-session-oauth",
      env
    });
    assert.strictEqual(result.ok, false);
    assert(/invalid or expired/i.test(result.error));
  });

  await check("Callback token exchange stores an encrypted refresh token and never returns it", async () => {
    const env = testEnv();
    if (!(await oauthRepo.tablesReady())) throw new Error("OAuth tables are not migrated");
    const started = await createAuthorizationRequest({ sessionId: "callback-session", env });
    const state = new URL(started.authorizationUrl).searchParams.get("state");
    const result = await completeAuthorization({
      query: { code: "4/fake-auth-code", state },
      sessionId: "callback-session",
      env,
      requestForm: async () => ({
        access_token: "ya29.test-access-token",
        refresh_token: "1//test-refresh-token",
        expires_in: 3600,
        scope: SCOPE,
        token_type: "Bearer"
      }),
      requestJson: async () => ({})
    });
    assert.strictEqual(result.ok, true);
    const serialized = JSON.stringify(result);
    assert(!serialized.includes("ya29.test-access-token"));
    assert(!serialized.includes("1//test-refresh-token"));
    const stored = await oauthRepo.getConnection();
    assert(stored && stored.refresh_token_encrypted);
    assert(!String(stored.refresh_token_encrypted).includes("1//test-refresh-token"));
    assert.strictEqual(decryptSecret(stored.refresh_token_encrypted, env), "1//test-refresh-token");
    await oauthRepo.deleteConnection();
  });

  await check("Expired access tokens are refreshed from the encrypted refresh token", async () => {
    const env = testEnv();
    if (!(await oauthRepo.tablesReady())) throw new Error("OAuth tables are not migrated");
    await oauthRepo.saveConnection({
      googleAccount: null,
      refreshTokenEncrypted: encryptSecret("1//stored-refresh-token", env),
      scope: SCOPE,
      tokenType: "Bearer"
    });
    clearAccessTokenCache();
    let refreshCalls = 0;
    const token = await getSearchConsoleAccessToken({
      env,
      forceRefresh: true,
      requestForm: async ({ body }) => {
        refreshCalls += 1;
        assert(String(body).includes("grant_type=refresh_token"));
        assert(!String(body).includes("1//stored-refresh-token") || String(body).includes("refresh_token="));
        return { access_token: "ya29.refreshed-access-token", expires_in: 3600, token_type: "Bearer" };
      }
    });
    assert.strictEqual(refreshCalls, 1);
    assert.strictEqual(token, "ya29.refreshed-access-token");
    const cached = await getSearchConsoleAccessToken({
      env,
      requestForm: async () => {
        throw new Error("refresh should not run while a cached access token is valid");
      }
    });
    assert.strictEqual(cached, "ya29.refreshed-access-token");
    await oauthRepo.deleteConnection();
    clearAccessTokenCache();
  });

  await check("Search Console query uses mocked API rows and does not invent missing metrics", async () => {
    const env = testEnv();
    const query = await querySearchConsole({
      env,
      oauthConnected: true,
      getAccessToken: async () => "ya29.mock-token",
      startDate: "2026-12-01",
      endDate: "2026-12-07",
      requestJson: async ({ path: requestPath, body }) => {
        assert(String(requestPath).includes("/searchAnalytics/query"));
        const parsed = JSON.parse(body);
        if (!parsed.dimensions) {
          return { rows: [{ clicks: 9, impressions: 90, ctr: 0.1, position: 4.2 }] };
        }
        if (parsed.dimensions[0] === "query") {
          return { rows: [{ keys: ["sarkari result"], clicks: 4, impressions: 40, ctr: 0.1, position: 3.1 }] };
        }
        if (parsed.dimensions[0] === "page") {
          return { rows: [{ keys: ["https://www.sarkarisuchnaindia.com/"], clicks: 5, impressions: 50, ctr: 0.1, position: 2.4 }] };
        }
        if (parsed.dimensions[0] === "date") {
          return { rows: [{ keys: ["2026-12-01"], clicks: 2, impressions: 20, ctr: 0.1, position: 5 }] };
        }
        if (parsed.dimensions[0] === "device") {
          return { rows: [{ keys: ["MOBILE"], clicks: 7, impressions: 70, ctr: 0.1, position: 4 }] };
        }
        return { rows: [{ keys: ["ind"], clicks: 8, impressions: 80, ctr: 0.1, position: 4.5 }] };
      }
    });
    assert.strictEqual(query.measured, true);
    assert.strictEqual(query.metrics.clicks, 9);
    assert.strictEqual(query.queries[0].query, "sarkari result");
    assert.strictEqual(query.pages[0].page, "https://www.sarkarisuchnaindia.com/");
    assert.strictEqual(query.devices[0].device, "MOBILE");
    assert.strictEqual(query.countries[0].country, "ind");
    const serialized = JSON.stringify(query);
    assert(!serialized.includes("ya29.mock-token"));
  });

  await check("Empty Search Console responses stay measured and distinct from unavailable data", async () => {
    const query = await querySearchConsole({
      env: testEnv(),
      oauthConnected: true,
      getAccessToken: async () => "ya29.mock-token",
      requestJson: async () => ({})
    });
    assert.strictEqual(query.measured, true);
    assert.strictEqual(query.empty, true);
    assert.strictEqual(query.metrics.clicks, 0);
    assert.strictEqual(query.metrics.impressions, 0);
    assert.strictEqual(query.metrics.ctr, null);
    const unavailable = await querySearchConsole({
      env: {
        GSC_SITE_URL: "https://www.sarkarisuchnaindia.com/",
        GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "",
        GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "",
        GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY: ""
      }
    });
    assert.strictEqual(unavailable.measured, false);
    assert.strictEqual(unavailable.metrics, null);
  });

  await check("Date range validation rejects inverted ranges", () => {
    assert.throws(() => resolveDateRange({ startDate: "2026-12-10", endDate: "2026-12-01" }));
    const range = resolveDateRange({ startDate: "2026-12-01", endDate: "2026-12-07" });
    assert.strictEqual(range.startDate, "2026-12-01");
  });

  await check("Search Console config no longer treats a service account as configured", () => {
    const config = inspectSearchConsoleConfig({
      GSC_SITE_URL: "https://www.sarkarisuchnaindia.com/",
      GSC_CLIENT_EMAIL: "seo-monitor@example.iam.gserviceaccount.com",
      GSC_PRIVATE_KEY: "not-a- real-key"
    });
    assert.strictEqual(config.configured, false);
    assert.strictEqual(config.authMethod, "not_configured");
  });

  await check("GA4 configuration remains independent of Search Console OAuth", () => {
    const ga4 = inspectGa4Config({
      GA4_PROPERTY_ID: "538207871",
      GSC_CLIENT_EMAIL: "",
      GSC_PRIVATE_KEY: ""
    });
    assert.strictEqual(ga4.propertyId, "538207871");
    assert.strictEqual(ga4.measurementId, "G-BP0FYV1KDE");
    const ga4Named = inspectGa4Config({
      GA4_PROPERTY_ID: "538207871",
      GA4_CLIENT_EMAIL: "",
      GA4_PRIVATE_KEY: "",
      GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com"
    });
    assert.strictEqual(ga4Named.configured, false);
  });

  await check("Environment refresh token can mark Search Console OAuth as connected without exposing the token", async () => {
    const env = testEnv({
      GOOGLE_SEARCH_CONSOLE_REFRESH_TOKEN: "1//env-refresh-token-example"
    });
    const inspected = inspectOAuthClientConfig(env);
    assert.strictEqual(inspected.refreshTokenEnvPresent, true);
    const serialized = JSON.stringify(inspected);
    assert(!serialized.includes("1//env-refresh-token-example"));
    if (!(await oauthRepo.tablesReady())) throw new Error("OAuth tables are not migrated");
    const previous = await oauthRepo.getConnection();
    await oauthRepo.deleteConnection();
    try {
      const connection = await inspectOAuthConnection(env);
      assert.strictEqual(connection.connected, true);
      assert.strictEqual(connection.refreshTokenSource, "environment");
      assert(!JSON.stringify(connection).includes("1//env-refresh-token-example"));
    } finally {
      if (previous && previous.refresh_token_encrypted) {
        await oauthRepo.saveConnection({
          googleAccount: previous.google_account || null,
          refreshTokenEncrypted: previous.refresh_token_encrypted,
          scope: previous.scope,
          tokenType: previous.token_type
        });
      } else {
        await oauthRepo.deleteConnection();
      }
    }
  });

  await check("OAuth callback and connect endpoints reject unauthenticated users", async () => {
    const callback = await request("/admin/seo-monitoring/oauth/callback?code=4/fake&state=abc");
    assert([302, 401, 403].includes(callback.status) || /login/i.test(callback.headers.location || ""), `callback status ${callback.status}`);
    const connect = await new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: "127.0.0.1", port: 3000, path: "/api/admin/seo-monitoring/gsc/connect", method: "POST" },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert([401, 403].includes(connect), `connect status ${connect}`);
  });

  await check("Frontend and docs do not contain OAuth client secrets or service-account Search Console setup", () => {
    const js = fs.readFileSync(path.join(ROOT, "public", "assets", "js", "admin-seo-monitoring.js"), "utf8");
    const html = fs.readFileSync(path.join(ROOT, "private", "admin-seo-monitoring.html"), "utf8");
    const docs = fs.readFileSync(path.join(ROOT, "docs", "google-search-console-oauth.md"), "utf8");
    assert(!/GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET\s*=\s*['"][^'"]+/.test(js + html));
    assert(!js.includes("client_secret"));
    assert(docs.includes("https://www.sarkarisuchnaindia.com/admin/seo-monitoring/oauth/callback"));
    assert(docs.includes("Testing"));
    assert(docs.includes("not production-ready"));
    assert(html.includes("Refresh Data"));
    assert(js.includes("Top") || js.includes("Query"));
  });

  const failed = results.filter((row) => !row.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
  try {
    const db = require("../server/config/db");
    await db.end();
  } catch {
    // ignore
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
