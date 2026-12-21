"use strict";

const PRODUCTION_APEX_HOST = "sarkarisuchnaindia.com";
const PRODUCTION_WWW_HOST = "www.sarkarisuchnaindia.com";

function normalizeAbsoluteHttpUrl(value) {
  const raw = String(value || "").trim().replace(/\/+$/, "");
  if (!raw) return "";
  if (!/^https?:\/\//i.test(raw)) return "";
  return raw;
}

function isLocalHostname(hostname) {
  const host = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "");
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

function canonicalizePublicOrigin(value) {
  const normalized = normalizeAbsoluteHttpUrl(value);
  if (!normalized) return "";
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    if (host === PRODUCTION_APEX_HOST) {
      parsed.hostname = PRODUCTION_WWW_HOST;
    }
    if (parsed.hostname === PRODUCTION_WWW_HOST) {
      parsed.protocol = "https:";
    }
    return parsed.origin;
  } catch {
    return normalized;
  }
}

function getBaseUrl() {
  const siteUrl = canonicalizePublicOrigin(process.env.SITE_URL);
  if (siteUrl) return siteUrl;
  return "";
}

function getRequestOrigin(req) {
  if (!req) return "";
  const host = String(req.get && req.get("host") ? req.get("host") : req.headers && req.headers.host ? req.headers.host : "")
    .trim()
    .replace(/\/+$/, "");
  if (!host) return "";
  const forwardedProto = String(req.headers && req.headers["x-forwarded-proto"] ? req.headers["x-forwarded-proto"] : "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const protocol = forwardedProto || (req.protocol ? String(req.protocol).toLowerCase() : "http");
  return normalizeAbsoluteHttpUrl(`${protocol}://${host}`);
}

function getCanonicalPublicOrigin(req) {
  const envUrl = getBaseUrl();
  if (envUrl) return envUrl;
  return canonicalizePublicOrigin(getRequestOrigin(req));
}

function getPublicBaseUrl(req) {
  const envUrl = getBaseUrl();
  if (process.env.NODE_ENV === "production") {
    return envUrl || canonicalizePublicOrigin(getRequestOrigin(req));
  }
  return canonicalizePublicOrigin(getRequestOrigin(req)) || envUrl;
}

function stripUrlTrailingSlash(pathname) {
  const pathOnly = String(pathname || "/");
  if (!pathOnly || pathOnly === "/") return "/";
  return pathOnly.replace(/\/+$/, "") || "/";
}

function canonicalizeSeoUrl(value, baseUrl) {
  const raw = String(value || "").trim();
  if (!raw) return raw;
  const base = canonicalizePublicOrigin(baseUrl) || normalizeAbsoluteHttpUrl(baseUrl);
  let absolute = raw;
  if (!/^https?:\/\//i.test(raw)) {
    if (!base) return raw;
    absolute = raw.startsWith("/") ? `${base}${raw}` : `${base}/${raw.replace(/^\/+/, "")}`;
  }
  if (!base) return absolute;
  try {
    const target = new URL(absolute);
    const canonical = new URL(base);
    const targetHost = target.hostname.toLowerCase();
    const targetApex = targetHost.replace(/^www\./, "");
    const canonicalApex = canonical.hostname.toLowerCase().replace(/^www\./, "");
    const placeholderHost = targetHost === "example.com" || targetHost === "www.example.com";
    if ((targetApex && targetApex === canonicalApex) || placeholderHost) {
      target.protocol = canonical.protocol;
      target.hostname = canonical.hostname;
      target.port = canonical.port;
    }
    target.pathname = stripUrlTrailingSlash(target.pathname);
    target.hash = "";
    if (target.pathname === "/") {
      return `${target.origin}/`;
    }
    return `${target.origin}${target.pathname}${target.search}`;
  } catch {
    return absolute;
  }
}

module.exports = {
  PRODUCTION_APEX_HOST,
  PRODUCTION_WWW_HOST,
  getBaseUrl,
  normalizeAbsoluteHttpUrl,
  getRequestOrigin,
  getPublicBaseUrl,
  getCanonicalPublicOrigin,
  canonicalizePublicOrigin,
  canonicalizeSeoUrl,
  isLocalHostname
};
