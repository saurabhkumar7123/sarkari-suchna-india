"use strict";

const { isBoardSlug, normalizeBoardSlug } = require("../boardHubs");
const {
  buildDepartmentPath,
  buildQualificationPath,
  buildStatePath
} = require("../taxonomySlugs");
const {
  ALLOWED_JOB_QUALIFICATIONS,
  ALLOWED_JOB_STATES,
  normalizeStateSlug
} = require("../structuredFields");
const { categoriesCanonicalPath } = require("../categoriesBrowse");
const { getCanonicalPublicOrigin, isLocalHostname } = require("../../utils/baseUrl");

const SKIP_HOST_REDIRECT_PATHS = new Set(["/health", "/ready"]);

function requestHostname(req) {
  const hostHeader = String((req && req.headers && req.headers.host) || "")
    .trim()
    .toLowerCase();
  return hostHeader.split(":")[0];
}

function requestIsHttps(req) {
  const forwardedProto = String((req && req.headers && req.headers["x-forwarded-proto"]) || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return Boolean((req && req.secure) || forwardedProto === "https");
}

function stripTrailingSlash(pathname) {
  const pathOnly = String(pathname || "/").split("?")[0] || "/";
  if (!pathOnly || pathOnly === "/") return "/";
  return pathOnly.replace(/\/+$/, "") || "/";
}

function queryParamsFromReq(req) {
  const original = String((req && req.originalUrl) || "");
  const qIndex = original.indexOf("?");
  if (qIndex === -1) return new URLSearchParams();
  return new URLSearchParams(original.slice(qIndex + 1));
}

function withQuery(pathname, params, dropKeys = []) {
  const next = new URLSearchParams(params);
  for (const key of dropKeys) next.delete(key);
  const qs = next.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

function categoriesRedirectPath(params) {
  const tab = params && typeof params.get === "function" ? params.get("tab") : "";
  if (tab) return categoriesCanonicalPath(tab);
  return "/departments";
}

function jobsHtmlHasFinderFilters(params) {
  if (!params) return false;
  if (params.get("status") || params.get("jobType") || params.get("source")) return true;
  const dept = String(params.get("department") || "").trim();
  const qual = String(params.get("qualification") || "").trim();
  const state = String(params.get("state") || "").trim();
  const filled = [dept, qual, state].filter(Boolean).length;
  if (filled >= 2) return true;
  if (params.get("page") || params.get("limit")) return true;
  return false;
}

/**
 * Unfiltered /jobs.html goes to the public jobs listing.
 * Single taxonomy filters keep the existing hub redirects.
 * Multi-filter Job Finder URLs stay on the finder results page.
 */
function jobsHtmlRedirectPath(params) {
  const dept = normalizeBoardSlug(params.get("department"));
  const qual = String(params.get("qualification") || "")
    .trim()
    .toLowerCase();
  const state = normalizeStateSlug(
    String(params.get("state") || "")
      .trim()
      .toLowerCase()
  );
  const hasExtra = Boolean(params.get("status") || params.get("jobType") || params.get("source"));

  if (!hasExtra) {
    if (dept && isBoardSlug(dept) && !qual && !state) {
      return buildDepartmentPath(dept);
    }
    if (qual && !dept && !state && ALLOWED_JOB_QUALIFICATIONS.has(qual)) {
      return buildQualificationPath(qual);
    }
    if (state && !dept && !qual && ALLOWED_JOB_STATES.has(state)) {
      return buildStatePath(state);
    }
  }

  if (jobsHtmlHasFinderFilters(params)) return null;

  const leftover = new URLSearchParams(params);
  leftover.delete("department");
  leftover.delete("qualification");
  leftover.delete("state");
  return withQuery("/latest-job", leftover);
}

function resolvePathRedirect(pathname, params) {
  const rawPath = String(pathname || "/").split("?")[0] || "/";
  const slashless = stripTrailingSlash(rawPath);
  const hadTrailingSlash = rawPath !== "/" && /\/+$/.test(rawPath);
  const query = params || new URLSearchParams();

  if (slashless === "/categories" || slashless === "/categories.html") {
    return withQuery(categoriesRedirectPath(query), query, ["tab"]);
  }

  if (slashless === "/about" || slashless === "/about.html") {
    return withQuery("/about-us", query);
  }

  if (slashless === "/jobs.html") {
    const jobsTarget = jobsHtmlRedirectPath(query);
    if (jobsTarget) return jobsTarget;
    if (hadTrailingSlash) return withQuery("/jobs.html", query);
    return null;
  }

  if (hadTrailingSlash) return withQuery(slashless, query);
  return null;
}

function apexHostname(hostname) {
  return String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
}

function resolveCanonicalOriginRedirect(req, canonicalOrigin) {
  const origin = String(canonicalOrigin || "").trim();
  if (!origin) return null;

  let canonical;
  try {
    canonical = new URL(origin);
  } catch {
    return null;
  }

  const pathOnly = String((req && req.path) || "/");
  if (SKIP_HOST_REDIRECT_PATHS.has(pathOnly) || SKIP_HOST_REDIRECT_PATHS.has(stripTrailingSlash(pathOnly))) {
    return null;
  }

  const hostname = requestHostname(req);
  if (!hostname || isLocalHostname(hostname)) return null;

  const canonicalHost = canonical.hostname.toLowerCase();
  if (apexHostname(hostname) !== apexHostname(canonicalHost)) return null;

  const needsWww = canonicalHost.startsWith("www.") && hostname === apexHostname(canonicalHost);
  const needsHttps = canonical.protocol === "https:" && !requestIsHttps(req);
  if (!needsWww && !needsHttps) return null;

  const original = String((req && req.originalUrl) || "/");
  const pathAndQuery = original.startsWith("/") ? original : `/${original}`;
  return `${canonical.origin}${pathAndQuery}`;
}

function resolveRequestRedirect(req, options = {}) {
  const method = String((req && req.method) || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return null;

  const canonicalOrigin =
    options.canonicalOrigin !== undefined ? options.canonicalOrigin : getCanonicalPublicOrigin(req);
  const params = queryParamsFromReq(req);
  const pathTarget = resolvePathRedirect(req.path || "/", params);
  const originTarget = resolveCanonicalOriginRedirect(req, canonicalOrigin);

  if (!pathTarget && !originTarget) return null;

  if (originTarget) {
    const dest = new URL(originTarget);
    if (pathTarget) {
      const next = new URL(pathTarget, dest.origin);
      dest.pathname = next.pathname;
      dest.search = next.search;
    } else if (dest.pathname !== "/") {
      dest.pathname = stripTrailingSlash(dest.pathname);
    }
    if (dest.pathname === "/") return `${dest.origin}/${dest.search}`;
    return `${dest.origin}${dest.pathname}${dest.search}`;
  }

  return pathTarget;
}

function canonicalRedirectMiddleware(req, res, next) {
  const target = resolveRequestRedirect(req);
  if (!target) return next();

  const current = String(req.originalUrl || "/");
  if (target === current) return next();

  if (!/^https?:\/\//i.test(target)) {
    const currentPath = current.split("#")[0];
    if (target === currentPath) return next();
  }

  return res.redirect(301, target);
}

module.exports = {
  stripTrailingSlash,
  categoriesRedirectPath,
  jobsHtmlRedirectPath,
  jobsHtmlHasFinderFilters,
  resolvePathRedirect,
  resolveCanonicalOriginRedirect,
  resolveRequestRedirect,
  canonicalRedirectMiddleware
};
