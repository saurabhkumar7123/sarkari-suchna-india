"use strict";

const { categoriesCanonicalPath } = require("../categoriesBrowse");
const { getCanonicalPublicOrigin, isLocalHostname } = require("../../utils/baseUrl");

const SKIP_HOST_REDIRECT_PATHS = new Set(["/health", "/ready"]);

const PUBLIC_PATH_ALIASES = Object.freeze({
  "/index.html": "/",
  "/about": "/about-us",
  "/about.html": "/about-us",
  "/about-us.html": "/about-us",
  "/privacy": "/privacy-policy",
  "/privacy.html": "/privacy-policy",
  "/privacy-policy.html": "/privacy-policy",
  "/disclaimer.html": "/disclaimer",
  "/disclaimer-policy": "/disclaimer",
  "/disclaimer-policy.html": "/disclaimer",
  "/terms": "/terms-and-conditions",
  "/terms.html": "/terms-and-conditions",
  "/terms-and-conditions.html": "/terms-and-conditions",
  "/contact": "/contact-us",
  "/contact.html": "/contact-us",
  "/contact-us.html": "/contact-us",
  "/content-policy.html": "/content-policy",
  "/categories.html": "/departments",
  "/latest-job.html": "/latest-job",
  "/result.html": "/result",
  "/admit-card.html": "/admit-card",
  "/answer-key.html": "/answer-key",
  "/document.html": "/document",
  "/syllabus.html": "/syllabus",
  "/admission.html": "/admission",
  "/tools.html": "/tools",
  "/tools/index.html": "/tools",
  "/tools/age-calculator.html": "/tools/age-calculator",
  "/tools/image-resizer.html": "/tools/image-resizer",
  "/search.html": "/search",
  "/login.html": "/login",
  "/static/index.html": "/",
  "/static/listing.html": "/latest-job",
  "/static/about-us.html": "/about-us",
  "/static/about.html": "/about-us",
  "/static/contact-us.html": "/contact-us",
  "/static/privacy-policy.html": "/privacy-policy",
  "/static/privacy.html": "/privacy-policy",
  "/static/terms-and-conditions.html": "/terms-and-conditions",
  "/static/disclaimer.html": "/disclaimer",
  "/static/content-policy.html": "/content-policy",
  "/static/categories.html": "/departments",
  "/static/search.html": "/search",
  "/static/login.html": "/login",
  "/static/robots.txt": "/robots.txt"
});

const SKIP_HTML_ALIAS_PREFIXES = ["/admin", "/static", "/css", "/js", "/assets", "/api", "/image", "/pdf"];
const STATIC_FRAGMENT_HTML = new Set(["header.html", "footer.html", "about-site.html"]);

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

function isRemovedFinderPath(pathname) {
  const slashless = stripTrailingSlash(pathname).toLowerCase();
  return (
    slashless === "/jobs.html" ||
    slashless === "/finder" ||
    slashless === "/finder.html" ||
    slashless === "/job-finder" ||
    slashless === "/job-finder.html"
  );
}

function shouldSkipHtmlAlias(pathname) {
  const pathOnly = String(pathname || "").toLowerCase();
  return SKIP_HTML_ALIAS_PREFIXES.some((prefix) => pathOnly === prefix || pathOnly.startsWith(`${prefix}/`));
}

function vacancyHtmlAliasTarget(slashless) {
  const jobsMatch = slashless.match(/^\/jobs\/([^/]+?)(?:\.html)?$/i);
  if (jobsMatch) {
    const slug = decodeURIComponent(jobsMatch[1]).replace(/\.html$/i, "");
    return slug ? `/${slug}` : null;
  }
  const pagesMatch = slashless.match(/^\/pages\/([^/]+?)(?:\.html)?$/i);
  if (pagesMatch) {
    const slug = decodeURIComponent(pagesMatch[1]).replace(/\.html$/i, "");
    return slug ? `/${slug}` : null;
  }
  const rootMatch = slashless.match(/^\/([^/]+)\.html$/i);
  if (!rootMatch) return null;
  const slug = decodeURIComponent(rootMatch[1]);
  if (!slug || slug.toLowerCase() === "jobs" || slug.toLowerCase() === "404") return null;
  if (slug.toLowerCase() === "index") return "/";
  return `/${slug}`;
}

function isStaticFragmentPath(pathname) {
  const slashless = stripTrailingSlash(pathname).toLowerCase();
  const match = slashless.match(/^\/static\/([^/]+)$/);
  return Boolean(match && STATIC_FRAGMENT_HTML.has(match[1]));
}

function resolvePathRedirect(pathname, params) {
  const rawPath = String(pathname || "/").split("?")[0] || "/";
  const slashless = stripTrailingSlash(rawPath);
  const hadTrailingSlash = rawPath !== "/" && /\/+$/.test(rawPath);
  const query = params || new URLSearchParams();
  const pathKey = slashless.toLowerCase();

  if (isRemovedFinderPath(slashless)) return null;

  if (slashless === "/categories" || slashless === "/categories.html") {
    return withQuery(categoriesRedirectPath(query), query, ["tab"]);
  }

  if (PUBLIC_PATH_ALIASES[pathKey]) {
    return withQuery(PUBLIC_PATH_ALIASES[pathKey], query);
  }

  if (/^\/jobs\//i.test(slashless) || /^\/pages\//i.test(slashless) || !shouldSkipHtmlAlias(slashless)) {
    const vacancyTarget = vacancyHtmlAliasTarget(slashless);
    if (vacancyTarget && vacancyTarget.toLowerCase() !== pathKey) {
      return withQuery(vacancyTarget, query);
    }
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
  isRemovedFinderPath,
  isStaticFragmentPath,
  resolvePathRedirect,
  resolveCanonicalOriginRedirect,
  resolveRequestRedirect,
  canonicalRedirectMiddleware
};
