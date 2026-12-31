"use strict";

/**
 * Google Search Console OAuth 2.0 helpers.
 * Refresh tokens are encrypted at rest. Access tokens stay in server memory.
 * Scope is limited to webmasters.readonly.
 */

const crypto = require("crypto");
const https = require("https");
const { PRODUCTION_WWW_HOST } = require("../../utils/baseUrl");
const oauthRepo = require("../../repositories/gscOAuth.repository");

const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const AUTH_HOST = "accounts.google.com";
const TOKEN_HOST = "oauth2.googleapis.com";
const CALLBACK_PATH = "/admin/seo-monitoring/oauth/callback";
const PRODUCTION_REDIRECT_URI = `https://${PRODUCTION_WWW_HOST}${CALLBACK_PATH}`;
const STATE_TTL_MINUTES = 10;
const ACCESS_TOKEN_SKEW_MS = 60 * 1000;

const accessTokenCache = {
  token: "",
  expiresAt: 0
};

function sanitizeOAuthError(message) {
  return String(message || "")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/ya29\.[A-Za-z0-9._-]+/g, "[redacted token]")
    .replace(/1\/\/[A-Za-z0-9._-]+/g, "[redacted refresh token]")
    .replace(/4\/[A-Za-z0-9._-]+/g, "[redacted authorization code]")
    .replace(/client_secret=[^&\s]+/gi, "client_secret=[redacted]")
    .replace(/refresh_token=[^&\s]+/gi, "refresh_token=[redacted]")
    .replace(/access_token=[^&\s]+/gi, "access_token=[redacted]")
    .replace(/code=[^&\s]+/gi, "code=[redacted]")
    .slice(0, 512);
}

function requestForm({ hostname, path, body, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const payload = String(body || "");
    const req = https.request(
      {
        method: "POST",
        hostname,
        path,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(payload)
        },
        timeout: timeoutMs
      },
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
              (parsed && (parsed.error_description || parsed.error)) ||
              raw.slice(0, 240) ||
              `Google OAuth HTTP ${res.statusCode}`;
            const err = new Error(sanitizeOAuthError(message));
            err.statusCode = res.statusCode;
            err.oauthError = parsed && parsed.error ? String(parsed.error) : null;
            reject(err);
            return;
          }
          resolve(parsed || {});
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Google OAuth request timed out"));
    });
    req.on("error", (err) => reject(new Error(sanitizeOAuthError(err && err.message ? err.message : "Google OAuth network error"))));
    req.write(payload);
    req.end();
  });
}

function requestJson({ method, hostname, path, headers, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const req = https.request({ method, hostname, path, headers, timeout: timeoutMs }, (res) => {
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
            `Google HTTP ${res.statusCode}`;
          const err = new Error(sanitizeOAuthError(message));
          err.statusCode = res.statusCode;
          reject(err);
          return;
        }
        resolve(parsed);
      });
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Google request timed out"));
    });
    req.on("error", (err) => reject(new Error(sanitizeOAuthError(err && err.message ? err.message : "Google network error"))));
    req.end();
  });
}

function resolveRedirectUri(env = process.env) {
  const configured = String(env.GOOGLE_SEARCH_CONSOLE_REDIRECT_URI || "").trim();
  if (configured) return configured;
  if (String(env.NODE_ENV || "") === "production") return PRODUCTION_REDIRECT_URI;
  const port = String(env.PORT || "3000").trim() || "3000";
  return `http://localhost:${port}${CALLBACK_PATH}`;
}

function inspectOAuthClientConfig(env = process.env) {
  const clientId = String(env.GOOGLE_SEARCH_CONSOLE_CLIENT_ID || "").trim();
  const clientSecret = String(env.GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET || "").trim();
  const redirectUri = resolveRedirectUri(env);
  const encryptionKey = String(env.GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY || "").trim();
  const refreshToken = String(env.GOOGLE_SEARCH_CONSOLE_REFRESH_TOKEN || "").trim();
  const missing = [];
  if (!clientId) missing.push("GOOGLE_SEARCH_CONSOLE_CLIENT_ID");
  if (!clientSecret) missing.push("GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET");
  if (!redirectUri) missing.push("GOOGLE_SEARCH_CONSOLE_REDIRECT_URI");
  if (!encryptionKey) missing.push("GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY");
  let keyError = null;
  if (encryptionKey) {
    try {
      resolveEncryptionKey(encryptionKey);
    } catch (err) {
      keyError = err && err.message ? err.message : "Invalid token encryption key";
    }
  }
  return {
    configured: missing.length === 0 && !keyError,
    clientId: clientId || null,
    clientSecretPresent: Boolean(clientSecret),
    redirectUri: redirectUri || null,
    encryptionKeyPresent: Boolean(encryptionKey),
    refreshTokenEnvPresent: Boolean(refreshToken),
    missing,
    readError: keyError,
    scope: SCOPE,
    productionRedirectUri: PRODUCTION_REDIRECT_URI,
    callbackPath: CALLBACK_PATH
  };
}

function readEnvRefreshToken(env = process.env) {
  return String(env.GOOGLE_SEARCH_CONSOLE_REFRESH_TOKEN || "").trim();
}

function resolveEncryptionKey(raw) {
  const value = String(raw || "").trim();
  if (!value) {
    throw new Error("GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY is not set");
  }
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Buffer.from(value, "hex");
  }
  try {
    const decoded = Buffer.from(value, "base64");
    if (decoded.length === 32) return decoded;
  } catch {
    // fall through
  }
  if (value.length < 32) {
    throw new Error("GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY must be at least 32 characters");
  }
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function encryptSecret(plainText, env = process.env) {
  const key = resolveEncryptionKey(env.GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plainText), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

function decryptSecret(payload, env = process.env) {
  const key = resolveEncryptionKey(env.GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY);
  const parts = String(payload || "").split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Stored Search Console token is not in the expected encrypted format");
  }
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  const encrypted = Buffer.from(parts[3], "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

function hashState(state) {
  return crypto.createHash("sha256").update(String(state || ""), "utf8").digest("hex");
}

function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function clearAccessTokenCache() {
  accessTokenCache.token = "";
  accessTokenCache.expiresAt = 0;
}

function cachedAccessToken() {
  if (!accessTokenCache.token) return "";
  if (accessTokenCache.expiresAt <= Date.now() + ACCESS_TOKEN_SKEW_MS) {
    clearAccessTokenCache();
    return "";
  }
  return accessTokenCache.token;
}

function rememberAccessToken(token, expiresIn) {
  const ttl = Number(expiresIn);
  accessTokenCache.token = String(token || "");
  accessTokenCache.expiresAt = Date.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : 3600) * 1000;
}

async function getStoredConnection() {
  const row = await oauthRepo.getConnection();
  if (!row || !row.refresh_token_encrypted) return null;
  return {
    googleAccount: row.google_account || null,
    scope: row.scope || SCOPE,
    connectedAt: row.connected_at || null,
    updatedAt: row.updated_at || null,
    lastRefreshAt: row.last_refresh_at || null,
    lastRefreshError: row.last_refresh_error || null,
    hasRefreshToken: true
  };
}

async function inspectOAuthConnection(env = process.env) {
  const client = inspectOAuthClientConfig(env);
  const tablesReady = await oauthRepo.tablesReady();
  const stored = tablesReady ? await getStoredConnection() : null;
  const envRefreshTokenPresent = Boolean(readEnvRefreshToken(env));
  const connected = Boolean((stored && stored.hasRefreshToken) || (client.configured && envRefreshTokenPresent));
  return {
    ...client,
    tablesReady,
    connected,
    googleAccount: stored && stored.googleAccount ? stored.googleAccount : null,
    connectedAt: stored && stored.connectedAt ? stored.connectedAt : null,
    lastRefreshAt: stored && stored.lastRefreshAt ? stored.lastRefreshAt : null,
    lastRefreshError: stored && stored.lastRefreshError ? stored.lastRefreshError : null,
    refreshTokenSource: stored && stored.hasRefreshToken ? "database" : envRefreshTokenPresent ? "environment" : null
  };
}

async function resolveStoredRefreshToken(env = process.env) {
  const row = await oauthRepo.getConnection();
  if (row && row.refresh_token_encrypted) {
    return {
      refreshToken: decryptSecret(row.refresh_token_encrypted, env),
      source: "database",
      row
    };
  }
  const envToken = readEnvRefreshToken(env);
  if (!envToken) return null;
  if (await oauthRepo.tablesReady()) {
    await oauthRepo.saveConnection({
      googleAccount: row && row.google_account ? row.google_account : null,
      refreshTokenEncrypted: encryptSecret(envToken, env),
      scope: SCOPE,
      tokenType: "Bearer"
    });
  }
  return {
    refreshToken: envToken,
    source: "environment",
    row: row || { google_account: null, token_type: "Bearer" }
  };
}

async function createAuthorizationRequest({ sessionId, env = process.env } = {}) {
  const client = inspectOAuthClientConfig(env);
  if (!client.configured) {
    const err = new Error(client.readError || "Google Search Console OAuth client is not configured");
    err.code = "GSC_OAUTH_NOT_CONFIGURED";
    err.missing = client.missing;
    throw err;
  }
  if (!(await oauthRepo.tablesReady())) {
    const err = new Error("Search Console OAuth tables are not migrated yet");
    err.code = "GSC_OAUTH_TABLES_MISSING";
    throw err;
  }
  const sid = String(sessionId || "").trim();
  if (!sid) {
    const err = new Error("Admin session is required to start Google Search Console OAuth");
    err.code = "GSC_OAUTH_SESSION_REQUIRED";
    throw err;
  }
  const state = crypto.randomBytes(32).toString("hex");
  const pkce = createPkcePair();
  await oauthRepo.saveState({
    stateHash: hashState(state),
    sessionId: sid,
    codeVerifierEncrypted: encryptSecret(pkce.verifier, env),
    ttlMinutes: STATE_TTL_MINUTES
  });
  const params = new URLSearchParams({
    client_id: String(env.GOOGLE_SEARCH_CONSOLE_CLIENT_ID || "").trim(),
    redirect_uri: client.redirectUri,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "false",
    state,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256"
  });
  return {
    authorizationUrl: `https://${AUTH_HOST}/o/oauth2/v2/auth?${params.toString()}`,
    redirectUri: client.redirectUri,
    scope: SCOPE
  };
}

async function exchangeAuthorizationCode({ code, codeVerifier, env = process.env, requestForm: requester = requestForm }) {
  const client = inspectOAuthClientConfig(env);
  const body = new URLSearchParams({
    code: String(code || ""),
    client_id: String(env.GOOGLE_SEARCH_CONSOLE_CLIENT_ID || "").trim(),
    client_secret: String(env.GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET || "").trim(),
    redirect_uri: client.redirectUri,
    grant_type: "authorization_code",
    code_verifier: String(codeVerifier || "")
  }).toString();
  return requester({ hostname: TOKEN_HOST, path: "/token", body });
}

async function refreshAccessToken({ refreshToken, env = process.env, requestForm: requester = requestForm }) {
  const body = new URLSearchParams({
    refresh_token: String(refreshToken || ""),
    client_id: String(env.GOOGLE_SEARCH_CONSOLE_CLIENT_ID || "").trim(),
    client_secret: String(env.GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET || "").trim(),
    grant_type: "refresh_token"
  }).toString();
  return requester({ hostname: TOKEN_HOST, path: "/token", body });
}

async function readGoogleAccountHint(accessToken, requester = requestJson) {
  if (!accessToken) return null;
  try {
    const data = await requester({
      method: "GET",
      hostname: TOKEN_HOST,
      path: `/tokeninfo?access_token=${encodeURIComponent(accessToken)}`,
      headers: {}
    });
    const email = data && data.email ? String(data.email).trim() : "";
    return email || null;
  } catch {
    return null;
  }
}

async function completeAuthorization({ query, sessionId, env = process.env, requestForm: formRequester, requestJson: jsonRequester } = {}) {
  const params = query || {};
  const code = String(params.code || "").trim();
  const state = String(params.state || "").trim();
  if (!state) {
    return { ok: false, cancelled: false, error: "Google OAuth callback is missing state" };
  }
  const storedState = await oauthRepo.consumeState(hashState(state));
  if (!storedState) {
    return { ok: false, cancelled: false, error: "Google OAuth state is invalid or expired" };
  }
  if (String(storedState.session_id || "") !== String(sessionId || "")) {
    return { ok: false, cancelled: false, error: "Google OAuth state does not match the current admin session" };
  }
  if (params.error) {
    const cancelled = String(params.error) === "access_denied";
    return {
      ok: false,
      cancelled,
      error: cancelled ? "Google Search Console authorization was cancelled" : sanitizeOAuthError(params.error_description || params.error)
    };
  }
  if (!code) {
    return { ok: false, cancelled: false, error: "Google OAuth callback is missing code" };
  }
  let codeVerifier;
  try {
    codeVerifier = decryptSecret(storedState.code_verifier_encrypted, env);
  } catch (err) {
    return { ok: false, cancelled: false, error: sanitizeOAuthError(err && err.message ? err.message : "Could not read OAuth verifier") };
  }
  let tokenResponse;
  try {
    tokenResponse = await exchangeAuthorizationCode({
      code,
      codeVerifier,
      env,
      requestForm: formRequester || requestForm
    });
  } catch (err) {
    return {
      ok: false,
      cancelled: false,
      error: sanitizeOAuthError(err && err.message ? err.message : "Google OAuth token exchange failed")
    };
  }
  const refreshToken = tokenResponse && tokenResponse.refresh_token ? String(tokenResponse.refresh_token) : "";
  const accessToken = tokenResponse && tokenResponse.access_token ? String(tokenResponse.access_token) : "";
  const grantedScope = String((tokenResponse && tokenResponse.scope) || SCOPE);
  if (!refreshToken) {
    return {
      ok: false,
      cancelled: false,
      error: "Google did not return a refresh token. Reconnect and approve offline access."
    };
  }
  if (grantedScope && !grantedScope.split(/\s+/).includes(SCOPE)) {
    return { ok: false, cancelled: false, error: "Google did not grant the required Search Console read-only scope" };
  }
  const googleAccount = await readGoogleAccountHint(accessToken, jsonRequester || requestJson);
  await oauthRepo.saveConnection({
    googleAccount,
    refreshTokenEncrypted: encryptSecret(refreshToken, env),
    scope: SCOPE,
    tokenType: tokenResponse.token_type || "Bearer"
  });
  if (accessToken) rememberAccessToken(accessToken, tokenResponse.expires_in);
  return {
    ok: true,
    cancelled: false,
    googleAccount,
    scope: SCOPE,
    error: null
  };
}

async function getSearchConsoleAccessToken({ env = process.env, requestForm: requester = requestForm, forceRefresh = false } = {}) {
  const client = inspectOAuthClientConfig(env);
  if (!client.configured) {
    const err = new Error(client.readError || "Google Search Console OAuth client is not configured");
    err.code = "GSC_NOT_CONFIGURED";
    err.missing = client.missing;
    throw err;
  }
  if (!forceRefresh) {
    const cached = cachedAccessToken();
    if (cached) return cached;
  }
  let resolved;
  try {
    resolved = await resolveStoredRefreshToken(env);
  } catch {
    const wrapped = new Error("Stored Search Console refresh token could not be decrypted");
    wrapped.code = "GSC_TOKEN_DECRYPT_FAILED";
    throw wrapped;
  }
  if (!resolved || !resolved.refreshToken) {
    const err = new Error("Google Search Console is not connected");
    err.code = "GSC_NOT_CONNECTED";
    throw err;
  }
  const refreshToken = resolved.refreshToken;
  const row = resolved.row || {};
  try {
    const tokenResponse = await refreshAccessToken({ refreshToken, env, requestForm: requester });
    const accessToken = tokenResponse && tokenResponse.access_token ? String(tokenResponse.access_token) : "";
    if (!accessToken) throw new Error("Google token refresh did not include an access token");
    rememberAccessToken(accessToken, tokenResponse.expires_in);
    await oauthRepo.markRefresh(true, null);
    if (tokenResponse.refresh_token) {
      await oauthRepo.saveConnection({
        googleAccount: row.google_account || null,
        refreshTokenEncrypted: encryptSecret(String(tokenResponse.refresh_token), env),
        scope: SCOPE,
        tokenType: tokenResponse.token_type || row.token_type || "Bearer"
      });
    }
    return accessToken;
  } catch (err) {
    const message = sanitizeOAuthError(err && err.message ? err.message : "Google access token refresh failed");
    await oauthRepo.markRefresh(false, message);
    const wrapped = new Error(message);
    wrapped.code = err && err.oauthError === "invalid_grant" ? "GSC_REFRESH_INVALID" : "GSC_REFRESH_FAILED";
    wrapped.statusCode = err && err.statusCode;
    throw wrapped;
  }
}

async function disconnectSearchConsole() {
  clearAccessTokenCache();
  await oauthRepo.deleteConnection();
  return { disconnected: true };
}

module.exports = {
  SCOPE,
  CALLBACK_PATH,
  PRODUCTION_REDIRECT_URI,
  sanitizeOAuthError,
  inspectOAuthClientConfig,
  inspectOAuthConnection,
  readEnvRefreshToken,
  resolveRedirectUri,
  resolveEncryptionKey,
  encryptSecret,
  decryptSecret,
  hashState,
  createAuthorizationRequest,
  completeAuthorization,
  getSearchConsoleAccessToken,
  disconnectSearchConsole,
  clearAccessTokenCache,
  exchangeAuthorizationCode,
  refreshAccessToken,
  requestForm
};
