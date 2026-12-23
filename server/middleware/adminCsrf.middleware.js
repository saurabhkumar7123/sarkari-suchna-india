"use strict";

/**
 * Cookie-based CSRF used by /api/admin mutating routes and admin-only preview.
 * Cookie flags must stay aligned with /api/admin/csrf-token.
 */
const csrf = require("csurf");

const IS_PROD = process.env.NODE_ENV === "production";
const COOKIE_DOMAIN = String(process.env.COOKIE_DOMAIN || process.env.PRODUCTION_COOKIE_DOMAIN || "").trim();

function isLocalHostName(hostname) {
  const h = String(hostname || "").toLowerCase();
  if (h === "localhost" || h === "127.0.0.1" || h === "0.0.0.0") return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

function parseHostFromOrigin(origin) {
  try {
    return new URL(String(origin || "")).host;
  } catch {
    return "";
  }
}

function shouldUseLocalCookieMode(req) {
  const hostHeader = String((req && req.headers && req.headers.host) || "").split(":")[0];
  const originHost = parseHostFromOrigin(req && req.headers ? req.headers.origin : "").split(":")[0];
  return isLocalHostName(hostHeader) || isLocalHostName(originHost);
}

function buildCsrfCookieOptions(req) {
  const localMode = shouldUseLocalCookieMode(req);
  const useSecure = IS_PROD && !localMode;
  return {
    key: "_csrf",
    httpOnly: true,
    secure: useSecure,
    sameSite: "lax",
    ...(useSecure && COOKIE_DOMAIN ? { domain: COOKIE_DOMAIN } : {})
  };
}

const csrfLocal = csrf({ cookie: buildCsrfCookieOptions({ headers: { host: "localhost" } }) });
const csrfSecure = csrf({ cookie: buildCsrfCookieOptions({ headers: { host: "example.com", origin: "https://example.com" } }) });

function csrfProtection(req, res, next) {
  return (shouldUseLocalCookieMode(req) ? csrfLocal : csrfSecure)(req, res, next);
}

module.exports = {
  csrfProtection,
  buildCsrfCookieOptions,
  shouldUseLocalCookieMode
};
