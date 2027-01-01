require("dotenv").config();

const express = require("express");
const {
  normalizeBreadcrumbInHtml,
  renderBreadcrumbHtml,
  BREADCRUMB_CSS_VERSION
} = require("./lib/breadcrumb");
const { normalizeJobPageShareInHtml } = require("./lib/jobPageShare");
const { normalizeHighlightBannerInHtml } = require("./lib/highlightBannerHtml");
const { injectUniversalNoteIntoHtml } = require("../generator/lib/universalNote");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const helmet = require("helmet");
const compression = require("compression");
const hpp = require("hpp");
const cookieParser = require("cookie-parser");
const cors = require("cors");

const errorHandler = require("./middleware/errorHandler.middleware");
const accessLogMiddleware = require("./middleware/accessLog.middleware");
const logger = require("./utils/logger");
const { globalLimiter, apiLimiter } = require("./config/rateLimits");
const { sendSitemap, sendSitemapChunk } = require("./controllers/public/sitemap.controller");
const fileService = require("./services/file.service");
const {
  normalizeFilesystemSlug,
  isValidFilesystemSlug,
  resolveInsideRoot
} = require("./lib/safeFilesystemPath");
const miscService = require("./services/misc.service");
const pageService = require("./services/page.service");
const homeStatsService = require("./services/homeStats.service");
const taxonomyPageService = require("./services/taxonomyPage.service");
const topicPageService = require("./services/topicPage.service");
const {
  buildDepartmentPath,
  buildStatePath
} = require("./lib/taxonomySlugs");
const {
  injectHomepageFiltersHtml,
  injectGeneratorCategorySelectsHtml
} = require("./lib/jobCategories");
const searchService = require("./services/search.service");
const asyncHandler = require("./utils/asyncHandler");
const { getBaseUrl, getPublicBaseUrl, canonicalizeSeoUrl } = require("./utils/baseUrl");
const { canonicalRedirectMiddleware, isRemovedFinderPath, isStaticFragmentPath } = require("./lib/seo/canonicalRedirects");
const { buildHomeBootstrap, buildHomeBootstrapScriptTag } = require("./lib/homeBootstrap");
const { applyLivePortalBarToHomepageHtml } = require("./lib/portalFreshness");
const { ensureSocialMetaTags } = require("./lib/seo/socialMetaTags");
const { applyStructuredDataToHtml } = require("./lib/seo/structuredData");
const { applyVacancySeoToHtml, isVacancyHtml } = require("./lib/seo/vacancySeo");
const { applyHtmlContentStructure } = require("./lib/seo/htmlContentStructure");
const { embedRelatedJobsInJobHtml } = require("./lib/relatedJobsEmbed");
const { getRelatedPagesForSlug } = require("./services/relatedPages.service");
const {
  getCategoryTabMeta,
  categoriesCanonicalPath,
  renderCategoriesBrowseHtml,
  renderCategoryIndexSectionHtml,
  CATEGORIES_HUB_META
} = require("./lib/categoriesBrowse");
const {
  resolveHomeCardBadgeHtmlFromItem
} = require("./lib/homepageBadges");
const { renderHomeSectionUpdatedHtml } = require("./lib/relativeUpdateTime");
const { buildHomeViewMoreLinkHtml } = require("./lib/homeViewMore");
const { buildHomeSectionCardAttrs, sortHomeSectionResults } = require("./lib/homeSectionOrder");

const app = express();
const isProd = process.env.NODE_ENV === "production";
const isDev = process.env.NODE_ENV === "development";
const siteUrl = getBaseUrl();
const isHttpsSite = /^https:\/\//i.test(siteUrl);
const forceUpgradeInsecureRequests = process.env.CSP_UPGRADE_INSECURE_REQUESTS === "1";
const PROD_COOKIE_DOMAIN = String(process.env.COOKIE_DOMAIN || process.env.PRODUCTION_COOKIE_DOMAIN || "").trim();

app.disable("x-powered-by");

app.use((req, res, next) => {
  const pathOnly = String((req && req.path) || "").split("?")[0];
  if (pathOnly === "/backups" || pathOnly.startsWith("/backups/") || pathOnly === "/backup" || pathOnly.startsWith("/backup/")) {
    return res.status(404).json({ success: false, message: "Not found" });
  }
  return next();
});

const rootDir = path.join(__dirname, "..");
const publicAssets = path.join(rootDir, "public", "assets");
const generatedDir = path.join(rootDir, "generated");
const uploadsRoot = path.join(rootDir, "storage", "uploads");
const headerTemplatePath = path.join(generatedDir, "static", "header.html");

let cachedHeader = "";
let hasLoggedHeaderCacheFailure = false;
let headerReloadInFlight = false;

function loadHeaderIntoCache() {
  try {
    const nextHeader = fs.readFileSync(headerTemplatePath, "utf8");
    cachedHeader = String(nextHeader || "");
    hasLoggedHeaderCacheFailure = false;
  } catch (err) {
    if (!hasLoggedHeaderCacheFailure) {
      hasLoggedHeaderCacheFailure = true;
      logger.error("header cache load failed; continuing without header injection", {
        message: err && err.message ? err.message : String(err)
      });
    }
    cachedHeader = "";
  }
}

function reloadHeaderCacheOnce() {
  if (headerReloadInFlight) return;
  headerReloadInFlight = true;
  fileService.readFile(headerTemplatePath, "utf8")
    .then((nextHeader) => {
      cachedHeader = String(nextHeader || "");
      hasLoggedHeaderCacheFailure = false;
    })
    .catch((err) => {
      if (!hasLoggedHeaderCacheFailure) {
        hasLoggedHeaderCacheFailure = true;
        logger.error("header cache reload failed; continuing without header injection", {
          message: err && err.message ? err.message : String(err)
        });
      }
    })
    .finally(() => {
      headerReloadInFlight = false;
    });
}

loadHeaderIntoCache();
try {
  fs.watch(headerTemplatePath, { persistent: false }, () => {
    loadHeaderIntoCache();
  });
} catch (err) {
  logger.warn("header cache watch unavailable", {
    message: err && err.message ? err.message : String(err)
  });
}

if (process.env.TRUST_PROXY === "1" || isProd) {
  app.set("trust proxy", 1);
}

const allowedOrigins = (process.env.CORS_ORIGINS || "http://localhost:3000,http://127.0.0.1:3000")
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);
if (siteUrl) allowedOrigins.push(siteUrl);
if (isProd && PROD_COOKIE_DOMAIN) {
  allowedOrigins.push(`https://${PROD_COOKIE_DOMAIN}`);
}
const allowedOriginsSet = new Set(allowedOrigins);

function isAllowedCorsOrigin(origin) {
  if (!origin) return true;
  if (allowedOriginsSet.has(origin)) return true;
  if (isProd) return false;
  // Local/LAN development support for multi-device login checks.
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})(:\d{1,5})?$/i.test(origin);
}

function isLocalOrigin(origin) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})(:\d{1,5})?$/i.test(String(origin || ""));
}

const baseHelmetOptions = {
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" },
  hsts: isProd ? { maxAge: 31536000, includeSubDomains: true, preload: false } : false,
  frameguard: { action: "deny" },
  permissionsPolicy: {
    features: {
      camera: [],
      microphone: [],
      geolocation: [],
      payment: [],
      usb: [],
      fullscreen: ["self"]
    }
  },
  noSniff: true,
  xssFilter: true,
  referrerPolicy: { policy: "strict-origin-when-cross-origin" }
};
const cspDirectivesBase = {
  defaultSrc: ["'self'"],
  scriptSrc: [
    "'self'",
    "https://cdn.jsdelivr.net",
    "https://www.googletagmanager.com",
    "'unsafe-inline'"
  ],
  styleSrc: ["'self'", "https://cdnjs.cloudflare.com"],
  imgSrc: [
    "'self'",
    "data:",
    "blob:",
    "https://www.google-analytics.com",
    "https://www.googletagmanager.com"
  ],
  connectSrc: [
    "'self'",
    "https://www.google-analytics.com",
    "https://analytics.google.com",
    "https://region1.google-analytics.com",
    "https://www.googletagmanager.com"
  ],
  fontSrc: ["'self'", "https://cdnjs.cloudflare.com"],
  objectSrc: ["'none'"],
  frameSrc: ["'self'"],
  frameAncestors: ["'none'"],
  baseUri: ["'self'"],
  formAction: ["'self'"],
  upgradeInsecureRequests: null
};
const helmetWithUpgrade = helmet({
  ...baseHelmetOptions,
  contentSecurityPolicy: {
    directives: { ...cspDirectivesBase, upgradeInsecureRequests: [] }
  }
});
const helmetWithoutUpgrade = helmet({
  ...baseHelmetOptions,
  contentSecurityPolicy: {
    directives: cspDirectivesBase
  }
});

app.use((req, res, next) => {
  req.id = req.id || (typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
  res.setHeader("X-Request-Id", req.id);
  next();
});

app.use(canonicalRedirectMiddleware);

app.use((req, res, next) => {
  const pathOnly = String(req.path || "");
  const original = String(req.originalUrl || "");
  const finderApi = /^\/api\/finder(?:-data)?\/?$/i.test(pathOnly) || /^\/api\/finder(?:-data)?\/?(?:\?|$)/i.test(original);
  if (isRemovedFinderPath(pathOnly) || finderApi) {
    if (original.startsWith("/api") || pathOnly.startsWith("/api")) {
      return res.status(404).json({ success: false, message: "Not found" });
    }
    return Promise.resolve(sendNotFoundHtml(req, res)).catch(next);
  }
  return next();
});

function shouldRedirectToHttps(req) {
  if (!isProd) return false;
  const pathOnly = String((req && req.path) || "").split("?")[0];
  if (pathOnly === "/health" || pathOnly === "/ready") return false;
  const hostHeader = String((req && req.headers && req.headers.host) || "").trim().toLowerCase();
  const host = hostHeader.split(":")[0];
  const isLocalHost =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host);
  if (isLocalHost) return false;
  const forwardedProto = String((req.headers && req.headers["x-forwarded-proto"]) || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (forwardedProto === "https" || req.secure) return false;
  return true;
}


app.use((req, res, next) => {
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  const requestIsHttps = req.secure || forwardedProto === "https";
  const shouldUpgrade = forceUpgradeInsecureRequests || (isProd && isHttpsSite && requestIsHttps);
  const middleware = shouldUpgrade ? helmetWithUpgrade : helmetWithoutUpgrade;
  return middleware(req, res, next);
});

app.use((req, res, next) => {
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), fullscreen=(self)"
  );
  next();
});

app.use(
  compression({
    level: 6,
    threshold: 1024,
    filter: (req, res) => {
      if (req.headers["x-no-compression"]) return false;
      return compression.filter(req, res);
    }
  })
);
app.use(accessLogMiddleware);

app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedCorsOrigin(origin)) return callback(null, true);
      if (origin) {
        logger.warn("auth-network: CORS origin rejected", { origin });
      }
      return callback(null, false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
  })
);

// Minimal login-network diagnostics for local multi-device debugging.
app.use((req, res, next) => {
  if (!isDev) return next();
  const pathOnly = String(req.originalUrl || "").split("?")[0];
  if (pathOnly !== "/api/admin/login") return next();
  logger.info("auth-network: login request received", {
    requestId: req.id || "",
    route: pathOnly,
    method: req.method
  });
  res.on("finish", () => {
    if (res.statusCode >= 400) {
      logger.warn("auth-network: login request failed", {
        requestId: req.id || "",
        route: pathOnly,
        statusCode: res.statusCode
      });
    }
  });
  next();
});

app.use(require("./api/health.routes"));

function dispatchRateLimit(req, res, next) {
  if (req.path === "/health" || req.path === "/ready") return next();
  if (req.path.startsWith("/api")) return apiLimiter(req, res, next);
  return globalLimiter(req, res, next);
}

app.use(dispatchRateLimit);

app.use(cookieParser());
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true, limit: "5mb" }));
app.use(hpp());

/** Short cache for HTML responses (programmatic sendFile). */
async function sendHtml(req, res, absPath, statusCode) {
  const source = await fileService.readFile(absPath, "utf8");
  const html = normalizeSeoUrlsInHtml(String(source || ""), getPublicBaseUrl(req));
  return sendHtmlString(req, res, html, statusCode);
}

function shouldSkipChromeInjection(req) {
  const pathOnly = String((req && req.originalUrl) || "")
    .split("?")[0]
    .replace(/\/+$/, "") || "/";
  return pathOnly === "/login";
}

function normalizeVacancyAssetVersions(html) {
  let source = String(html || "")
    .replace(/\/css\/pages\/vacancy-details\.css\?v=\d+/g, "/css/pages/vacancy-details.css?v=128")
    .replace(/\/css\/components\/breadcrumb\.css\?v=\d+/g, "/css/components/breadcrumb.css?v=6")
    .replace(/\/js\/job-detail-layout\.js\?v=\d+/g, "/js/job-detail-layout.js?v=12")
    .replace(/\/js\/highlight-banner-theme\.js\?v=\d+/g, "/js/highlight-banner-theme.js?v=10")
    .replace(/\/css\/main\.min\.css(?:\?v=\d+)?/g, "/css/main.min.css?v=24")
    .replace(/\/css\/components\/header\.css(?:\?v=\d+)?/g, "/css/components/header.css?v=32")
    .replace(/\/js\/header\.js(?:\?v=\d+)?/g, "/js/header.js?v=5");
  if (/main\.min\.css/i.test(source)) {
    source = source.replace(/\s*<link\b[^>]*href=["'][^"']*section-surfaces\.css[^"']*["'][^>]*>\s*/gi, "\n");
  }
  return source;
}

function ensureNotFoundRobots(html) {
  const source = String(html || "");
  const tag = '<meta name="robots" content="noindex,follow">';
  if (/<meta\b[^>]*\bname=["']robots["'][^>]*>/i.test(source)) {
    return source.replace(/<meta\b[^>]*\bname=["']robots["'][^>]*>/i, tag);
  }
  return source.replace(/<\/head>/i, `  ${tag}\n</head>`);
}

function vacancySlugFromRequest(req) {
  const pathOnly = String((req && req.path) || "")
    .split("?")[0]
    .replace(/\/+$/, "");
  const slug = pathOnly.replace(/^\/+/, "").replace(/\.html$/i, "");
  return slug && !slug.includes("/") ? slug : "";
}

async function loadVacancyPageMeta(req, html) {
  if (!isVacancyHtml(html)) return null;
  const slug = vacancySlugFromRequest(req);
  if (!slug) return null;
  try {
    const page = await pageService.getPageRowBySlug(slug);
    if (!page || Number(page.deleted) === 1) return { slug };
    return {
      slug,
      title: page.title || "",
      text: page.raw_text || "",
      department: page.department || "",
      state: page.state || "",
      qualification: page.qualification || "",
      advertisementNo: page.advertisement_no || "",
      totalPosts: page.total_posts || "",
      status: page.status || ""
    };
  } catch (err) {
    logger.warn("vacancy SEO page lookup skipped", {
      slug,
      message: err && err.message ? err.message : String(err)
    });
    return { slug };
  }
}

async function injectRelatedJobsHtml(html, req, vacancyMeta) {
  const source = String(html || "");
  if (!source.includes('id="related-posts"')) return source;
  const slug = (vacancyMeta && vacancyMeta.slug) || vacancySlugFromRequest(req);
  if (!slug) return source;
  try {
    const relatedItems = await getRelatedPagesForSlug(slug, 6);
    return embedRelatedJobsInJobHtml(source, slug, relatedItems);
  } catch (err) {
    logger.warn("related jobs SSR skipped", {
      slug,
      message: err && err.message ? err.message : String(err)
    });
    return source;
  }
}

function injectFooterHtml(html) {
  const source = String(html || "");
  if (/<footer\b[^>]*\bmain-footer\b/i.test(source)) return source;
  const footer = taxonomyPageService.getFooterHtml();
  if (!footer) return source;
  if (source.includes('<div id="footer"></div>')) {
    return source.replace('<div id="footer"></div>', footer);
  }
  return source;
}

async function sendHtmlString(req, res, html, statusCode) {
  if (statusCode) res.status(statusCode);
  if (isProd) {
    const maxAge = statusCode === 404 ? "60" : "120";
    res.set("Cache-Control", `public, max-age=${maxAge}, stale-while-revalidate=300`);
  }
  if (Number(statusCode) === 404) {
    res.set("X-Robots-Tag", "noindex, follow");
  }
  res.type("html");
  const sourceHtml = Number(statusCode) === 404 ? ensureNotFoundRobots(html) : html;
  const withHeader = shouldSkipChromeInjection(req) ? String(sourceHtml || "") : await injectHeader(sourceHtml);
  const vacancyMeta = Number(statusCode) === 404 ? null : await loadVacancyPageMeta(req, withHeader);
  const withVacancySeo =
    Number(statusCode) !== 404 && isVacancyHtml(withHeader)
      ? applyVacancySeoToHtml(withHeader, vacancyMeta || { slug: vacancySlugFromRequest(req) })
      : withHeader;
  const withRelated =
    Number(statusCode) === 404 ? withVacancySeo : await injectRelatedJobsHtml(withVacancySeo, req, vacancyMeta);
  const withFooter = shouldSkipChromeInjection(req) ? withRelated : injectFooterHtml(withRelated);
  const withSocial = shouldSkipChromeInjection(req)
    ? withFooter
    : ensureSocialMetaTags(withFooter, { baseUrl: getPublicBaseUrl(req) });
  const normalized = normalizeVacancyAssetVersions(
    injectUniversalNoteIntoHtml(
      normalizeJobPageShareInHtml(
        normalizeHighlightBannerInHtml(normalizeBreadcrumbInHtml(withSocial))
      )
    )
  );
  const withSchema = applyStructuredDataToHtml(normalized, {
    pathname: String((req && req.path) || "/"),
    baseUrl: getPublicBaseUrl(req),
    statusCode,
    department: vacancyMeta && vacancyMeta.department,
    state: vacancyMeta && vacancyMeta.state,
    advertisementNo: vacancyMeta && vacancyMeta.advertisementNo,
    text: vacancyMeta && vacancyMeta.text,
    status: vacancyMeta && vacancyMeta.status,
    title: vacancyMeta && vacancyMeta.title
  });
  const withStructure = applyHtmlContentStructure(withSchema, {
    skipRobots: Number(statusCode) === 404
  });
  return res.send(Number(statusCode) === 404 ? ensureNotFoundRobots(withStructure) : withStructure);
}

const NON_PUBLIC_PAGE_STATUSES = new Set(["draft", "unpublished", "deleted"]);

async function hasPublicGeneratedPage(slug) {
  try {
    const page = await pageService.getPageRowBySlug(slug);
    if (!page || Number(page.deleted) === 1) return false;
    if (NON_PUBLIC_PAGE_STATUSES.has(String(page.status || "").trim().toLowerCase())) return false;
    return true;
  } catch (err) {
    logger.warn("public page lookup skipped", {
      slug,
      message: err && err.message ? err.message : String(err)
    });
    return true;
  }
}

async function sendNotFoundHtml(req, res) {
  const notFound = path.join(generatedDir, "404.html");
  const abs = fileService.existsSync(notFound)
    ? notFound
    : path.join(generatedDir, "static", "404.html");
  const source = await fileService.readFile(abs, "utf8");
  const baseUrl = getPublicBaseUrl(req);
  const requestedPath = String((req && (req.originalUrl || req.path)) || "/").split("?")[0] || "/";
  const canonicalUrl = canonicalizeSeoUrl(requestedPath, baseUrl) || requestedPath;
  let html = ensureNotFoundRobots(String(source || ""));
  const canonicalTag = `<link rel="canonical" href="${canonicalUrl}">`;
  if (/<link\b[^>]*\brel=["']canonical["'][^>]*>/i.test(html)) {
    html = html.replace(/<link\b[^>]*\brel=["']canonical["'][^>]*>/i, canonicalTag);
  } else {
    html = html.replace(/<\/head>/i, `  ${canonicalTag}\n</head>`);
  }
  html = normalizeSeoUrlsInHtml(html, baseUrl);
  return sendHtmlString(req, res, html, 404);
}

async function injectHeader(htmlString) {
  let source = String(htmlString || "");
  if (!source.includes('<header class="main-header">')) {
    const header = String(cachedHeader || "");
    if (!header) {
      reloadHeaderCacheOnce();
      return source;
    }
    if (source.includes('<div id="header"></div>')) {
      source = source.replace('<div id="header"></div>', header);
    } else {
      // Some generated pages (e.g. tools) don't have a header slot. Inject right after <body>.
      source = source.replace(/<body([^>]*)>/i, `<body$1>\n${header}\n`);
    }
  }
  return ensurePublicChromeCss(wrapPublicPageShell(source));
}

const PUBLIC_CHROME_CSS = '<link rel="stylesheet" href="/css/components/public-chrome.css?v=8">';

function ensurePublicChromeCss(html) {
  const source = String(html || "");
  if (/\bpage-home\b/.test(source) || source.includes("public-chrome.css")) return source;
  if (!/<\/head>/i.test(source)) return source;
  return source.replace(/<\/head>/i, `${PUBLIC_CHROME_CSS}\n</head>`);
}

/**
 * Shared white-frame shell for public pages (same visual language as homepage).
 * Homepage already uses .home-page-shell — leave that markup/CSS untouched.
 */
function wrapPublicPageShell(html) {
  const source = String(html || "");
  if (/\b(?:home-page-shell|site-page-shell)\b/.test(source)) return source;
  if (!/<header\b[^>]*\bmain-header\b/i.test(source)) return source;

  const headerMatch = source.match(/<header\b[^>]*\bmain-header\b[^>]*>/i);
  if (!headerMatch || headerMatch.index == null) return source;
  const headerStart = headerMatch.index;

  const rest = source.slice(headerStart);
  // Prefer the shared global footer host / main-footer — never an in-page <footer>.
  const footerMatch =
    rest.match(/<div\s+id=["']footer["'][^>]*>/i) ||
    rest.match(/<footer\b[^>]*\b(?:main-footer|site-footer)\b[^>]*>/i) ||
    rest.match(/<\/body>/i);
  if (!footerMatch || footerMatch.index == null) return source;

  const footerStart = headerStart + footerMatch.index;
  const before = source.slice(0, headerStart);
  const middle = source.slice(headerStart, footerStart);
  const after = source.slice(footerStart);
  return `${before}<div class="site-page-shell">\n${middle}</div><!-- /.site-page-shell -->\n${after}`;
}

function normalizeSeoUrlsInHtml(html, baseUrl) {
  let out = String(html || "");
  if (!baseUrl) return out;
  out = out.replace(
    /<link rel="canonical"[^>]*href="([^"]*)"[^>]*>/i,
    (_, href) => `<link rel="canonical" href="${canonicalizeSeoUrl(href, baseUrl)}">`
  );
  out = out.replace(
    /<meta property="og:url"[^>]*content="([^"]*)"[^>]*>/i,
    (_, content) => `<meta property="og:url" content="${canonicalizeSeoUrl(content, baseUrl)}">`
  );
  out = out.replace(
    /<meta property="og:image"[^>]*content="([^"]*)"[^>]*>/i,
    (_, content) => `<meta property="og:image" content="${canonicalizeSeoUrl(content, baseUrl)}">`
  );
  out = out.replace(
    /<meta name="twitter:image"[^>]*content="([^"]*)"[^>]*>/i,
    (_, content) => `<meta name="twitter:image" content="${canonicalizeSeoUrl(content, baseUrl)}">`
  );
  out = out.replace(
    /<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi,
    (full, json) => {
      try {
        const parsed = JSON.parse(json);
        const visit = (node) => {
          if (!node || typeof node !== "object") return;
          if (typeof node.url === "string") {
            node.url = canonicalizeSeoUrl(node.url, baseUrl);
          }
          for (const value of Object.values(node)) {
            if (Array.isArray(value)) value.forEach(visit);
            else if (value && typeof value === "object") visit(value);
          }
        };
        if (Array.isArray(parsed)) parsed.forEach(visit);
        else visit(parsed);
        return `<script type="application/ld+json">${JSON.stringify(parsed)}</script>`;
      } catch {
        return full;
      }
    }
  );
  return out;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safePageHref(item) {
  if (!item || typeof item !== "object") return "#";
  const rawUrl = item.url != null ? String(item.url).trim() : "";
  const rawSlug = item.slug != null ? String(item.slug).trim() : "";
  if (rawUrl && rawUrl !== "undefined" && rawUrl !== "null" && rawUrl !== "#") return rawUrl;
  if (rawSlug && rawSlug !== "undefined" && rawSlug !== "null") {
    return `/${rawSlug.replace(/^\/+/, "")}`;
  }
  return "#";
}

function getHomeRibbonClass(status) {
  const s = String(status || "").toLowerCase().trim();
  if (s === "latest job" || s.startsWith("latest job ")) return "navy-ribbon";
  if (s === "new form" || s.startsWith("new form ")) return "navy-ribbon";
  if (s === "admission" || s.startsWith("admission ")) return "navy-ribbon";
  if (s.includes("admit card") || s === "admit") return "orange-ribbon";
  if (s.includes("answer key") || s === "answer") return "purple-ribbon";
  if (s.includes("result")) return "green-ribbon";
  if (s.includes("syllabus")) return "darkblue-ribbon";
  if (s.includes("document")) return "orange-ribbon";
  if (/\bnew\b/.test(s)) return "blue-ribbon";
  return "green-ribbon";
}

function isLatestJobRibbonStatus(status) {
  const t = String(status ?? "").trim().toLowerCase();
  return t === "latest job" || t.startsWith("latest job ")
    || t === "new form" || t.startsWith("new form ");
}

function formatRibbonLabelText(status) {
  const line = String(status ?? "").trim() || "SECTION";
  const upper = line.toUpperCase();
  if (upper.endsWith("S")) return upper;
  return `${upper}S`;
}

function buildRibbonTitleHtml(status) {
  if (isLatestJobRibbonStatus(status)) {
    return '<span class="mini-badge">Latest</span><span class="title">JOBS</span>';
  }
  const line = formatRibbonLabelText(status);
  return `<span class="title">${escapeHtml(line)}</span>`;
}

function renderSmallBoxesHtml(items) {
  if (!Array.isArray(items) || !items.length) return "";
  const colors = ["blue", "green", "orange", "purple"];
  const { colorIndexForSlot, MAX_SLOT } = require("./lib/smallBoxSlots");
  return items
    .slice(0, MAX_SLOT)
    .map((item, idx) => {
      const slot = item && item.smallBoxSlot != null ? Number(item.smallBoxSlot) : null;
      const colorIdx = colorIndexForSlot(slot, idx);
      const slotAttr =
        slot != null && Number.isInteger(slot) ? ` data-small-box-slot="${slot}"` : "";
      return `<a href="${escapeHtml(safePageHref(item))}" class="cat ${colors[colorIdx % colors.length]}"${slotAttr}>${escapeHtml(item.title)}</a>`;
    })
    .join("");
}

function renderTrendingSectionHtml(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    return `<div class="trending-section section is-hidden" id="trendingSection" aria-hidden="true">
<h2 class="section-title">🔥 Trending Jobs</h2>
<ul id="trendingJobs" class="trending-list"></ul>
</div>`;
  }
  const listHtml = list
    .map((item) => {
      const badge = resolveHomeCardBadgeHtmlFromItem(item);
      return `<li><a href="${escapeHtml(safePageHref(item))}">${escapeHtml(item.title)}${badge}</a></li>`;
    })
    .join("");
  return `<div class="trending-section section" id="trendingSection">
<h2 class="section-title">🔥 Trending Jobs</h2>
<ul id="trendingJobs" class="trending-list">${listHtml}</ul>
<div class="trending-view-more"><a href="/search" class="view-more view-more--green">View all trending jobs</a></div>
</div>`;
}

function renderPopularBoardsHtml(boards, opts = {}) {
  if (!Array.isArray(boards) || !boards.length) return "";
  const preview = boards.slice(0, 2);
  const pills = preview
    .map((board) => {
      const count = Number(board.count) || 0;
      const label =
        count > 0
          ? `${escapeHtml(board.label)}<span class="popular-categories__pill-count"> (${count})</span>`
          : escapeHtml(board.label);
      return `<a href="${escapeHtml(board.href)}" class="popular-categories__pill">${label}</a>`;
    })
    .join("");
  const panelClass = opts.panelClass || "";
  const panelAttrs = opts.panelAttrs || "";
  return `
<section class="popular-categories taxonomy-panel section${panelClass}" id="popularBoards" ${panelAttrs} aria-label="All Departments">
  <div class="taxonomy-panel__inner">
  <div class="popular-categories__row">
    ${pills}
    <a href="/departments" class="popular-categories__pill popular-categories__pill--view-all">View All</a>
  </div>
  </div>
</section>`;
}

function renderPopularQualificationsHtml(qualifications, opts = {}) {
  if (!Array.isArray(qualifications) || !qualifications.length) return "";
  const preview = qualifications.slice(0, 2);
  const pills = preview
    .map((item) => {
      const label = `${escapeHtml(item.label)}<span class="popular-categories__pill-count"> (${item.count})</span>`;
      return `<a href="${escapeHtml(item.href)}" class="popular-categories__pill">${label}</a>`;
    })
    .join("");
  const panelClass = opts.panelClass || "";
  const panelAttrs = opts.panelAttrs || "";
  return `
<section class="popular-categories taxonomy-panel section${panelClass}" id="popularQualifications" ${panelAttrs} aria-label="All Qualifications">
  <div class="taxonomy-panel__inner">
  <div class="popular-categories__row">
    ${pills}
    <a href="/qualifications" class="popular-categories__pill popular-categories__pill--view-all">View All</a>
  </div>
  </div>
</section>`;
}

function renderPopularStatesHtml(states, opts = {}) {
  if (!Array.isArray(states) || !states.length) return "";
  const preview = states.slice(0, 2);
  const pills = preview
    .map((item) => {
      const label = `${escapeHtml(item.label)}<span class="popular-categories__pill-count"> (${item.count})</span>`;
      return `<a href="${escapeHtml(item.href)}" class="popular-categories__pill">${label}</a>`;
    })
    .join("");
  const panelClass = opts.panelClass || "";
  const panelAttrs = opts.panelAttrs || "";
  return `
<section class="popular-categories taxonomy-panel section${panelClass}" id="popularStates" ${panelAttrs} aria-label="All States">
  <div class="taxonomy-panel__inner">
  <div class="popular-categories__row">
    ${pills}
    <a href="/states" class="popular-categories__pill popular-categories__pill--view-all">View All</a>
  </div>
  </div>
</section>`;
}

function renderTaxonomyDiscoveryHtml(boards, qualifications, states) {
  const panelIdByKey = {
    departments: "popularBoards",
    qualifications: "popularQualifications",
    states: "popularStates"
  };

  const tabDefs = [
    {
      key: "departments",
      label: "All Departments",
      tabId: "taxonomyTabDepartments",
      html: renderPopularBoardsHtml(boards, {
        panelAttrs: 'data-taxonomy-panel="departments" role="tabpanel"'
      })
    },
    {
      key: "qualifications",
      label: "All Qualifications",
      tabId: "taxonomyTabQualifications",
      html: renderPopularQualificationsHtml(qualifications, {
        panelAttrs: 'data-taxonomy-panel="qualifications" role="tabpanel"'
      })
    },
    {
      key: "states",
      label: "All States",
      tabId: "taxonomyTabStates",
      html: renderPopularStatesHtml(states, {
        panelAttrs: 'data-taxonomy-panel="states" role="tabpanel"'
      })
    }
  ];

  const activeTabs = tabDefs.filter((def) => Boolean(def.html));

  if (!activeTabs.length) return "";

  const tabsHtml = activeTabs
    .map((tab, index) => {
      const isActive = index === 0;
      const panelId = panelIdByKey[tab.key] || "";
      const activeClass = isActive ? " is-active" : "";
      const ariaExpanded = isActive ? "true" : "false";
      const labelHtml = tab.label.startsWith("All ")
        ? `<span class="taxonomy-tabs__label-prefix">All </span>${escapeHtml(tab.label.slice(4))}`
        : escapeHtml(tab.label);
      return `<button type="button" class="taxonomy-tabs__btn${activeClass}" role="tab" id="${tab.tabId}" data-taxonomy-tab="${escapeHtml(tab.key)}" aria-selected="${isActive ? "true" : "false"}" aria-expanded="${ariaExpanded}" aria-controls="${escapeHtml(panelId)}"><span class="taxonomy-tabs__label">${labelHtml}</span></button>`;
    })
    .join("");

  const panelsHtml = activeTabs
    .map((tab, index) => {
      const activeClass = index === 0 ? " taxonomy-panel--active" : "";
      return tab.html.replace(
        'class="popular-categories taxonomy-panel section"',
        `class="popular-categories taxonomy-panel section${activeClass}"`
      );
    })
    .join("");

  return `
<div class="taxonomy-discovery section" id="taxonomyDiscovery">
  <div class="taxonomy-tabs" role="tablist" aria-label="Explore jobs by category">
    ${tabsHtml}
  </div>
  <div class="taxonomy-panels">
    ${panelsHtml}
  </div>
</div>`;
}

const HOME_SECTION_LIMIT = 20;

function renderHomeCardsHtml(sectionResults) {
  const cards = [];
  const sorted = sortHomeSectionResults(sectionResults, "desktop");
  for (const { def, payload } of sorted) {
    if (!payload || !Array.isArray(payload.data) || !payload.data.length) continue;
    const ribbonClass = getHomeRibbonClass(def.ribbonStatus);
    const ribbonFormClass = isLatestJobRibbonStatus(def.ribbonStatus) ? " form-ribbon" : "";
    const linksHtml = payload.data
      .map((item) => {
        const badge = resolveHomeCardBadgeHtmlFromItem(item);
        const updated = renderHomeSectionUpdatedHtml(item, escapeHtml);
        return `<li><a href="${escapeHtml(safePageHref(item))}">${escapeHtml(item.title)}${badge || ""}${updated}</a></li>`;
      })
      .join("");
    cards.push(`
      <div class="card" ${buildHomeSectionCardAttrs(def)}>
        <div class="ribbon ${ribbonClass}${ribbonFormClass}">
          ${buildRibbonTitleHtml(def.ribbonStatus)}
        </div>
        <div class="card-content">
          <ul class="job-list">${linksHtml}</ul>
          ${buildHomeViewMoreLinkHtml(def, payload, escapeHtml)}
        </div>
      </div>
    `);
  }
  return cards.join("");
}

const LISTING_SEGMENT_STATUS = {
  "latest-job": "latest job",
  result: "result",
  "admit-card": "admit card",
  "answer-key": "answer key",
  document: "document",
  syllabus: "syllabus",
  admission: "admission"
};

function renderListingItemsHtml(items, sectionStatus) {
  const status = String(sectionStatus || "").trim();
  const ribbon = status
    ? `<div class="ribbon ${getHomeRibbonClass(status)}${isLatestJobRibbonStatus(status) ? " form-ribbon" : ""}">${buildRibbonTitleHtml(status)}</div>`
    : "";
  const body = !Array.isArray(items) || !items.length
    ? '<p class="listing-empty">No updates found in this section yet.</p>'
    : `<ul class="job-list">${items
      .map((item) => `<li><a href="${escapeHtml(safePageHref(item))}">${escapeHtml(item.title)}</a></li>`)
      .join("")}</ul>`;
  return `
    <div class="card">
      ${ribbon}
      <div class="card-content">
        ${body}
      </div>
    </div>
  `;
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderSearchResultsHtml(query, items) {
  if (!query) {
    return `
      <div class="result-card">
        <h2>Search Sarkari Updates</h2>
        <p>Use the search box to find government jobs, results, admit cards, answer keys, syllabus and admission updates.</p>
      </div>
    `;
  }
  if (!Array.isArray(items) || !items.length) {
    return `<p>No results found</p>`;
  }
  const rx = new RegExp(`(${escapeRegExp(query)})`, "gi");
  return items
    .map((item) => {
      const title = escapeHtml(item.title || "Untitled");
      const href = escapeHtml(safePageHref(item));
      const highlightedTitle = title.replace(rx, "<span class=\"highlight\">$1</span>");
      return `
        <div class="result-card">
          <div class="result-card__main">
            <h2><a href="${href}">${highlightedTitle}</a></h2>
          </div>
        </div>
      `;
    })
    .join("");
}

async function buildSearchFallbackHtml(req, query) {
  const source = await fileService.readFile(path.join(generatedDir, "static", "search.html"), "utf8");
  const topViews = await pageService.getTopViews().catch(() => []);
  const latestJobLinks = Array.isArray(topViews)
    ? topViews
        .slice(0, 10)
        .map((item) => `<li><a href="${escapeHtml(safePageHref(item))}">${escapeHtml(item.title)}</a></li>`)
        .join("")
    : "";
  const popularSearchLinks = [
    { href: "/search?q=railway", label: "Railway Jobs" },
    { href: "/search?q=ssc", label: "SSC" },
    { href: "/search?q=upsc", label: "UPSC" },
    { href: "/search?q=admit+card", label: "Admit Card" },
    { href: "/search?q=result", label: "Results" },
    { href: "/search?q=answer+key", label: "Answer Key" }
  ]
    .map((item) => `<li><a href="${escapeHtml(item.href)}">${escapeHtml(item.label)}</a></li>`)
    .join("");
  const guidance = query
    ? `Search is temporarily unavailable for "<strong>${escapeHtml(query)}</strong>". You can explore these popular categories and latest jobs.`
    : "Find jobs faster using popular search topics and the latest government job links below.";
  const fallbackResultsHtml = `
    <div class="result-card">
      <h2>Search Help</h2>
      <p>${guidance}</p>
    </div>
    <div class="result-card">
      <h2>Popular Searches</h2>
      <ul class="job-list">${popularSearchLinks}</ul>
    </div>
    <div class="result-card">
      <h2>Latest Jobs</h2>
      <ul class="job-list">${latestJobLinks || '<li><a href="/latest-job">Browse latest government jobs</a></li>'}</ul>
    </div>
  `;
  const title = query ? `Search Fallback for "${escapeHtml(query)}"` : "Search Sarkari Jobs";
  const countText = query
    ? "Showing fallback links while search service recovers."
    : "Browse popular searches and latest jobs.";
  const html = String(source)
    .replace(/<h1 id="searchTitle">[\s\S]*?<\/h1>/, `<h1 id="searchTitle">${title}</h1>`)
    .replace(/<p id="resultCount">[\s\S]*?<\/p>/, `<p id="resultCount">${countText}</p>`)
    .replace(/<div id="results">[\s\S]*?<\/div>/, `<div id="results">${fallbackResultsHtml}</div>`);
  return normalizeSeoUrlsInHtml(html, getPublicBaseUrl(req));
}

async function buildHomepageInitialSections() {
  const [countdownEvents, smallBoxes, trendingJobs, sectionDefs, taxonomyStats] = await Promise.all([
    miscService.getCountdownEvents().catch(() => []),
    miscService.getSmallBoxes().catch(() => []),
    pageService.getTopViews().catch(() => []),
    miscService.getHomepageSections().catch(() => []),
    homeStatsService.getTaxonomyStats().catch(() => ({ boards: [], qualifications: [], states: [] }))
  ]);

  const popularBoards = Array.isArray(taxonomyStats.boards) ? taxonomyStats.boards : [];
  const popularQualifications = Array.isArray(taxonomyStats.qualifications)
    ? taxonomyStats.qualifications
    : [];
  const popularStates = Array.isArray(taxonomyStats.states) ? taxonomyStats.states : [];

  const sectionResults = await Promise.all(
    sectionDefs.map(async (def) => {
      const payload = await pageService.listPages({
        status: def.queryMode === "status" ? def.queryValue : undefined,
        section: def.queryMode === "section" ? def.queryValue : undefined,
        page: 1,
        limit: HOME_SECTION_LIMIT,
        freshnessSort: true,
        pinFeatured: true
      }).catch(() => null);
      // Featured vacancies can exceed the requested limit; cap what is displayed.
      if (payload && Array.isArray(payload.data) && payload.data.length > HOME_SECTION_LIMIT) {
        return { def, payload: { ...payload, data: payload.data.slice(0, HOME_SECTION_LIMIT) } };
      }
      return { def, payload };
    })
  );

  const bootstrap = buildHomeBootstrap({
    breakingNews: [],
    countdownEvents,
    smallBoxes,
    trendingJobs,
    sectionDefs,
    sectionResults,
    popularBoards,
    popularQualifications,
    popularStates
  });

  return {
    smallBoxesHtml: renderSmallBoxesHtml(smallBoxes),
    trendingSectionHtml: renderTrendingSectionHtml(trendingJobs),
    popularBoardsHtml: renderPopularBoardsHtml(popularBoards),
    popularQualificationsHtml: renderPopularQualificationsHtml(popularQualifications),
    popularStatesHtml: renderPopularStatesHtml(popularStates),
    taxonomyDiscoveryHtml: renderTaxonomyDiscoveryHtml(
      popularBoards,
      popularQualifications,
      popularStates
    ),
    dynamicSectionsHtml: renderHomeCardsHtml(sectionResults),
    bootstrapScript: buildHomeBootstrapScriptTag(bootstrap)
  };
}

async function sendSeoAugmentedHtml(req, res, absPath, {
  title = "",
  description = "",
  canonicalPath = "/",
  noindex = false
} = {}, statusCode) {
  const source = await fileService.readFile(absPath, "utf8");
  const baseUrl = getPublicBaseUrl(req);
  const canonicalUrl = canonicalizeSeoUrl(canonicalPath, baseUrl) || canonicalPath;
  let html = String(source);
  if (title) {
    if (/<title>[\s\S]*?<\/title>/i.test(html)) {
      html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${title}</title>`);
    }
  }
  if (description) {
    if (/<meta name="description"[^>]*>/i.test(html)) {
      html = html.replace(/<meta name="description"[^>]*>/i, `<meta name="description" content="${description}">`);
    } else {
      html = html.replace(/<\/head>/i, `  <meta name="description" content="${description}">\n</head>`);
    }
  }
  const canonicalTag = `<link rel="canonical" href="${canonicalUrl}">`;
  if (/<link rel="canonical"[^>]*>/i.test(html)) {
    html = html.replace(/<link rel="canonical"[^>]*>/i, canonicalTag);
  } else {
    html = html.replace(/<\/head>/i, `  ${canonicalTag}\n</head>`);
  }
  if (description && !/<meta property="og:description"[^>]*>/i.test(html)) {
    html = html.replace(/<\/head>/i, `  <meta property="og:description" content="${description}">\n</head>`);
  }
  if (title && !/<meta property="og:title"[^>]*>/i.test(html)) {
    html = html.replace(/<\/head>/i, `  <meta property="og:title" content="${title}">\n</head>`);
  }
  if (!/<meta property="og:url"[^>]*>/i.test(html)) {
    html = html.replace(/<\/head>/i, `  <meta property="og:url" content="${canonicalUrl}">\n</head>`);
  }
  if (!/<meta property="og:image"[^>]*>/i.test(html)) {
    const defaultOgImage = baseUrl ? `${baseUrl}/assets/image/logo/favicon.png` : "/assets/image/logo/favicon.png";
    html = html.replace(/<\/head>/i, `  <meta property="og:image" content="${defaultOgImage}">\n</head>`);
  }
  html = normalizeSeoUrlsInHtml(html, baseUrl);
  if (noindex && !/<meta name="robots"[^>]*>/i.test(html)) {
    html = html.replace(/<\/head>/i, `  <meta name="robots" content="noindex, nofollow">\n</head>`);
  }
  return sendHtmlString(req, res, html, statusCode);
}

const assetCache = isProd ? "30d" : 0;
const uploadCache = isProd ? "7d" : 0;
const htmlStaticCache = isProd ? 120 : 0;

const noStoreDevHeaders = (res) => {
  if (!isProd) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }
};

const assetStaticOpts = isProd
  ? { maxAge: assetCache, etag: true, index: false }
  : { maxAge: 0, etag: false, index: false, setHeaders: noStoreDevHeaders };
const uploadStaticOpts = { maxAge: uploadCache, etag: true, index: false };
const generatedStaticOpts = {
  maxAge: htmlStaticCache,
  etag: true,
  index: "index.html"
};

app.use("/assets", express.static(publicAssets, assetStaticOpts));
app.use("/css", express.static(path.join(publicAssets, "css"), assetStaticOpts));
app.use("/js", express.static(path.join(publicAssets, "js"), assetStaticOpts));

app.use("/image", express.static(path.join(uploadsRoot, "images"), uploadStaticOpts));
app.use("/pdf", (req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const pdfPath = String(req.path || "");
  if (!/\.pdf$/i.test(pdfPath)) return next();
  const relativePdf = pdfPath.replace(/^\/+/, "");
  if (!relativePdf || relativePdf.includes("..")) return next();
  const absolutePdf = path.join(uploadsRoot, "pdf", relativePdf);
  if (!fileService.existsSync(absolutePdf)) return next();
  const canonical = canonicalizeSeoUrl(`/pdf/${relativePdf}`, getPublicBaseUrl(req));
  if (canonical) res.set("Link", `<${canonical}>; rel="canonical"`);
  next();
});
app.use("/pdf", express.static(path.join(uploadsRoot, "pdf"), uploadStaticOpts));

app.get("/css/base/site-tokens.css", (req, res) => {
  res.redirect(301, "/css/base/tokens.css");
});
app.get("/css/site-tokens.css", (req, res) => {
  res.redirect(301, "/css/base/tokens.css");
});

app.get("/sitemap.xml", sendSitemap);
app.get("/sitemap/:name", sendSitemapChunk);

const { renderOgJobImage } = require("./controllers/public/ogJob.controller");
app.get("/og/job/:slug", renderOgJobImage);

app.use("/api", require("./api/public/jobs.routes"));
app.use("/api", require("./api/public/search.routes"));
app.use("/api", require("./api/public/page.routes"));
app.use("/api", require("./api/public/misc.routes"));

app.use("/api/admin", require("./api/admin/auth.routes"));
app.use("/api/admin", require("./api/admin/protected.routes"));

app.use("/static", asyncHandler(async (req, res, next) => {
  const reqPath = String(req.path || "");
  if (!/\.html$/i.test(reqPath)) return next();
  const rel = reqPath.replace(/^\/+/, "");
  if (/^404\.html$/i.test(rel)) {
    return sendNotFoundHtml(req, res);
  }
  const abs = resolveInsideRoot(generatedDir, "static", rel);
  if (!abs || !fileService.existsSync(abs)) return next();
  const source = await fileService.readFile(abs, "utf8");
  const html = normalizeSeoUrlsInHtml(String(source || ""), getPublicBaseUrl(req));
  if (isStaticFragmentPath(`/static/${rel}`)) {
    res.set("X-Robots-Tag", "noindex, nofollow");
  }
  return sendHtmlString(req, res, html);
}));
app.use("/static", express.static(path.join(generatedDir, "static"), { ...generatedStaticOpts, index: false }));

app.get("/robots.txt", (req, res) => {
  const { buildRobotsTxt } = require("./lib/seo/robotsTxt");
  const siteUrl = getPublicBaseUrl(req);
  if (isProd) res.set("Cache-Control", "public, max-age=86400");
  res.type("text/plain; charset=utf-8");
  res.send(buildRobotsTxt(siteUrl));
});

app.get("/login", asyncHandler(async (req, res) => {
  await sendSeoAugmentedHtml(req, res, path.join(generatedDir, "static", "login.html"), {
    title: "Admin Login | Sarkari Suchna India",
    description: "Admin login portal for Sarkari Suchna India.",
    canonicalPath: "/login",
    noindex: true
  });
}));

app.get("/search", asyncHandler(async (req, res) => {
  try {
    const query = String(req.query.q || "").trim();
    const source = await fileService.readFile(path.join(generatedDir, "static", "search.html"), "utf8");
    const results = query ? await searchService.search(query).catch(() => []) : [];
    const searchTitle = query ? `Search Results for "${escapeHtml(query)}"` : "Search Sarkari Jobs";
    const resultCountText = query
      ? `${results.length} result(s) found`
      : "Browse government jobs, results, admit cards and related updates.";
    let html = String(source)
      .replace(/<h1 id="searchTitle">[\s\S]*?<\/h1>/, `<h1 id="searchTitle">${searchTitle}</h1>`)
      .replace(/<p id="resultCount">[\s\S]*?<\/p>/, `<p id="resultCount">${escapeHtml(resultCountText)}</p>`)
      .replace(/<div id="results">[\s\S]*?<\/div>/, `<div id="results">${renderSearchResultsHtml(query, results)}</div>`);
    html = normalizeSeoUrlsInHtml(html, getPublicBaseUrl(req));
    if (query) {
      if (/<meta name="robots"[^>]*>/i.test(html)) {
        html = html.replace(/<meta name="robots"[^>]*>/i, '<meta name="robots" content="noindex,follow">');
      } else {
        html = html.replace(/<\/head>/i, '  <meta name="robots" content="noindex,follow">\n</head>');
      }
    }
    await sendHtmlString(req, res, html);
  } catch (err) {
    logger.warn("search server-render fallback failed", {
      message: err && err.message ? err.message : String(err)
    });
    const query = String(req.query.q || "").trim();
    let fallbackHtml = await buildSearchFallbackHtml(req, query).catch(() => "");
    if (fallbackHtml) {
      if (query) {
        if (/<meta name="robots"[^>]*>/i.test(fallbackHtml)) {
          fallbackHtml = fallbackHtml.replace(
            /<meta name="robots"[^>]*>/i,
            '<meta name="robots" content="noindex,follow">'
          );
        } else {
          fallbackHtml = fallbackHtml.replace(
            /<\/head>/i,
            '  <meta name="robots" content="noindex,follow">\n</head>'
          );
        }
      }
      await sendHtmlString(req, res, fallbackHtml);
      return;
    }
    await sendSeoAugmentedHtml(req, res, path.join(generatedDir, "static", "search.html"), {
      title: "Search Sarkari Jobs, Results and Admit Cards | Sarkari Suchna India",
      description: "Search government jobs, results, admit cards, answer keys, syllabus and admission updates on Sarkari Suchna India.",
      canonicalPath: "/search"
    });
  }
}));

app.get("/", asyncHandler(async (req, res) => {
  try {
    const source = await fileService.readFile(path.join(generatedDir, "static", "index.html"), "utf8");
    const homeSections = await buildHomepageInitialSections();
    let html = await applyLivePortalBarToHomepageHtml(String(source), generatedDir);
    html = injectHomepageFiltersHtml(html);
    html = html
      .replace('<div id="header"></div>', String(cachedHeader || ""))
      .replace(
        /<div class="small-boxes section" id="smallBoxes">[\s\S]*?<\/div>/,
        `<div class="small-boxes section" id="smallBoxes">${homeSections.smallBoxesHtml}</div>`
      )
      .replace(
        /<div class="taxonomy-discovery section" id="taxonomyDiscovery"[\s\S]*?<\/div>\s*(?=<!-- 🟦 Cards -->|<div class="cards card-grid section cards-section" id="dynamicSections">)/,
        homeSections.taxonomyDiscoveryHtml || ""
      )
      .replace(
        /<div class="cards card-grid section cards-section" id="dynamicSections">[\s\S]*?<\/div>/,
        `<div class="cards card-grid section cards-section" id="dynamicSections">${homeSections.dynamicSectionsHtml}</div>`
      )
      .replace(
        /<div class="trending-section section"[\s\S]*?<\/div>\s*(?=<div id="about-site")/,
        homeSections.trendingSectionHtml
      )
      .replace(
        /<div id="about-site" class="section about-site-slot"[^>]*><\/div>/,
        `<div id="about-site" class="section about-site-slot about-site-slot--collapsible" aria-label="About this site">${taxonomyPageService.getAboutSiteHtml()}</div>`
      )
      .replace(
        '<div id="footer"></div>',
        taxonomyPageService.getFooterHtml()
      )
      .replace(
        /<script src="\/js\/index\.js\?v=\d+" defer><\/script>/,
        `${homeSections.bootstrapScript}\n<script src="/js/index.js?v=8" defer></script>`
      );
    const baseUrl = getPublicBaseUrl(req);
    html = normalizeSeoUrlsInHtml(html, baseUrl);
    await sendHtmlString(req, res, html);
  } catch (err) {
    logger.warn("homepage server-render fallback failed", {
      message: err && err.message ? err.message : String(err)
    });
    const source = await fileService.readFile(path.join(generatedDir, "static", "index.html"), "utf8");
    let html = await applyLivePortalBarToHomepageHtml(String(source), generatedDir);
    html = injectHomepageFiltersHtml(html);
    html = html
      .replace('<div id="header"></div>', String(cachedHeader || ""))
      .replace(
        /<div id="about-site" class="section about-site-slot"[^>]*><\/div>/,
        `<div id="about-site" class="section about-site-slot about-site-slot--collapsible" aria-label="About this site">${taxonomyPageService.getAboutSiteHtml()}</div>`
      )
      .replace('<div id="footer"></div>', taxonomyPageService.getFooterHtml());
    html = normalizeSeoUrlsInHtml(html, getPublicBaseUrl(req));
    await sendHtmlString(req, res, html);
  }
}));

const { isBoardSlug, normalizeBoardSlug, allBoardHubs } = require("./lib/boardHubs");

async function sendTaxonomyHubHtml(req, res, type) {
  const slug = String(req.params.slug || "").trim();
  if (!slug) {
    return sendNotFoundHtml(req, res);
  }
  if (type === "board") {
    const canonical = normalizeBoardSlug(slug);
    if (canonical && isBoardSlug(canonical) && slug.trim().toLowerCase() !== canonical) {
      return res.redirect(301, buildDepartmentPath(canonical));
    }
  }
  const html = await taxonomyPageService.buildTaxonomyPage({
    type,
    slug,
    baseUrl: getPublicBaseUrl(req),
    headerHtml: cachedHeader
  });
  if (!html) {
    return sendNotFoundHtml(req, res);
  }
  const normalized = normalizeSeoUrlsInHtml(html, getPublicBaseUrl(req));
  return sendHtmlString(req, res, normalized);
}

app.get("/department/:slug", asyncHandler(async (req, res) => sendTaxonomyHubHtml(req, res, "board")));
app.get("/qualification/:slug", asyncHandler(async (req, res) => sendTaxonomyHubHtml(req, res, "qualification")));
app.get("/state/:slug", asyncHandler(async (req, res) => sendTaxonomyHubHtml(req, res, "state")));

app.get("/topic/:slug", asyncHandler(async (req, res) => {
  const slug = String(req.params.slug || "").trim();
  if (!slug) {
    return sendNotFoundHtml(req, res);
  }
  const html = await topicPageService.buildTopicPage({
    slug,
    baseUrl: getPublicBaseUrl(req),
    headerHtml: cachedHeader,
    footerHtml: taxonomyPageService.getFooterHtml()
  });
  if (!html) {
    return sendNotFoundHtml(req, res);
  }
  const normalized = normalizeSeoUrlsInHtml(html, getPublicBaseUrl(req));
  return sendHtmlString(req, res, normalized);
}));

/** Legacy /board/{slug} → canonical /department/{slug} */
app.get("/board/:slug", asyncHandler(async (req, res) => {
  const slug = String(req.params.slug || "").trim();
  if (!slug) {
    return res.redirect(302, "/search");
  }
  return res.redirect(301, buildDepartmentPath(slug));
}));

/** Legacy /tag/{board} → /department/{board}; other tags → /topic/{slug}. */
app.get("/tag/:tag", asyncHandler(async (req, res) => {
  const raw = normalizeBoardSlug(req.params.tag);
  if (!raw) {
    return res.redirect(302, "/search");
  }
  if (isBoardSlug(raw)) {
    return res.redirect(301, buildDepartmentPath(raw));
  }
  return res.redirect(301, `/topic/${encodeURIComponent(raw)}`);
}));

const staticPageRoutes = {
  "privacy-policy": "privacy-policy.html",
  "terms-and-conditions": "terms-and-conditions.html",
  disclaimer: "disclaimer.html",
  "content-policy": "content-policy.html",
  "contact-us": "contact-us.html",
  "about-us": "about-us.html"
};
const staticPageSeo = {
  "privacy-policy": {
    title: "Privacy Policy | Sarkari Suchna India",
    description: "Read the privacy policy for Sarkari Suchna India and understand how user information is handled."
  },
  privacy: {
    title: "Privacy Policy | Sarkari Suchna India",
    description: "Read the privacy policy for Sarkari Suchna India and understand how user information is handled."
  },
  "terms-and-conditions": {
    title: "Terms and Conditions | Sarkari Suchna India",
    description: "Read the terms and conditions for using Sarkari Suchna India and its public information services."
  },
  terms: {
    title: "Terms and Conditions | Sarkari Suchna India",
    description: "Read the terms and conditions for using Sarkari Suchna India and its public information services."
  },
  disclaimer: {
    title: "Disclaimer | Sarkari Suchna India",
    description: "Read the Sarkari Suchna India disclaimer regarding job information, notifications and third-party links."
  },
  "disclaimer-policy": {
    title: "Disclaimer | Sarkari Suchna India",
    description: "Read the Sarkari Suchna India disclaimer regarding job information, notifications and third-party links."
  },
  "content-policy": {
    title: "Content Policy | Sarkari Suchna India",
    description: "Review the editorial and content policy followed by Sarkari Suchna India."
  },
  "contact-us": {
    title: "Contact Us | Sarkari Suchna India",
    description: "Contact Sarkari Suchna India for support, feedback or corrections."
  },
  contact: {
    title: "Contact Us | Sarkari Suchna India",
    description: "Contact Sarkari Suchna India for support, feedback or corrections."
  },
  "about-us": {
    title: "About Us | Sarkari Suchna India",
    description: "Learn about Sarkari Suchna India, an independent portal for government jobs, results, admit cards, answer keys and exam updates from official notifications."
  }
};

const categoriesPagePath = path.join(generatedDir, "static", "categories.html");

/**
 * Shared renderer for /categories (legacy ?tab= page) and the dedicated
 * /departments, /qualifications, /states listing pages.
 */
async function sendCategoriesPage(req, res, activeTab, { canonicalPath, dedicated = false }) {
  const isCategoriesHub = !dedicated && String(canonicalPath || "") === "/categories";
  const tabMeta = isCategoriesHub ? CATEGORIES_HUB_META : getCategoryTabMeta(activeTab);
  const browseLists = await homeStatsService.getBrowseCategoryLists().catch(() => ({
    boards: allBoardHubs().map((hub) => ({
      slug: hub.slug,
      label: hub.label,
      href: buildDepartmentPath(hub.slug),
      count: 0
    })),
    qualifications: [],
    states: []
  }));
  const browseHtml = renderCategoriesBrowseHtml(
    browseLists.boards,
    browseLists.qualifications,
    browseLists.states,
    activeTab
  );
  const source = await fileService.readFile(categoriesPagePath, "utf8");
  let out;
  if (dedicated) {
    out = String(source)
      .replace(
        /<section class="categories-page section"[\s\S]*?<\/section>/,
        `${renderBreadcrumbHtml(tabMeta.tabLabel)}\n  ${renderCategoryIndexSectionHtml(activeTab, browseHtml)}`
      )
      .replace('<body class="page-categories">', '<body class="page-categories page-category-index">')
      .replace(
        "</head>",
        `<link rel="stylesheet" href="/css/components/breadcrumb.css?v=${BREADCRUMB_CSS_VERSION}">\n</head>`
      );
  } else {
    out = String(source)
      .replace(/<div id="categoriesBrowse"[\s\S]*?<\/div>/, browseHtml)
      .replace(
        /<h1 class="categories-page__title" id="categoriesPageTitle">[\s\S]*?<\/h1>/,
        `<h1 class="categories-page__title" id="categoriesPageTitle">${escapeHtml(tabMeta.h1)}</h1>`
      )
      .replace(/<p class="categories-page__lead"[^>]*>[\s\S]*?<\/p>/, "");
  }

  const baseUrl = getPublicBaseUrl(req);
  out = out.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(tabMeta.title)}</title>`);
  out = out.replace(
    /<meta name="description"[^>]*>/i,
    `<meta name="description" content="${escapeHtml(tabMeta.description)}">`
  );
  const canonicalUrl = canonicalizeSeoUrl(canonicalPath, baseUrl) || canonicalPath;
  out = out.replace(
    /<link rel="canonical"[^>]*>/i,
    `<link rel="canonical" href="${canonicalUrl}">`
  );
  if (/<meta property="og:url"[^>]*>/i.test(out)) {
    out = out.replace(
      /<meta property="og:url"[^>]*>/i,
      `<meta property="og:url" content="${canonicalUrl}">`
    );
  }
  out = normalizeSeoUrlsInHtml(out, baseUrl);
  await sendHtmlString(req, res, out);
}

app.get(["/categories", "/categories/", "/categories.html", "/categories.html/"], (req, res) => {
  const { categoriesRedirectPath } = require("./lib/seo/canonicalRedirects");
  const params = new URLSearchParams(req.query);
  const targetPath = categoriesRedirectPath(params);
  params.delete("tab");
  const qs = params.toString();
  return res.redirect(301, qs ? `${targetPath}?${qs}` : targetPath);
});

["departments", "qualifications", "states"].forEach((tab) => {
  const canonicalPath = categoriesCanonicalPath(tab);
  app.get(canonicalPath, asyncHandler(async (req, res) => {
    await sendCategoriesPage(req, res, tab, { canonicalPath, dedicated: true });
  }));
});

Object.entries(staticPageRoutes).forEach(([route, file]) => {
  const abs = path.join(generatedDir, "static", file);
  app.get(`/${route}`, asyncHandler(async (req, res) => {
    await sendSeoAugmentedHtml(req, res, abs, {
      ...(staticPageSeo[route] || {}),
      canonicalPath: `/${route}`
    });
  }));
});

const listingHtmlPath = path.join(generatedDir, "static", "listing.html");
const listingSeoMap = {
  "latest-job": {
    title: "Latest Govt Jobs 2026 | Sarkari Suchna India",
    description: "Browse the latest government job forms, recruitment notifications and apply online updates on Sarkari Suchna India."
  },
  result: {
    title: "Latest Results 2026 | Sarkari Suchna India",
    description: "Check latest Sarkari results, scorecards and result announcements from central and state recruitment boards."
  },
  "admit-card": {
    title: "Admit Card 2026 Download | Sarkari Suchna India",
    description: "Download latest admit cards and exam hall ticket updates for Sarkari exams, recruitment tests and admissions."
  },
  "answer-key": {
    title: "Answer Key 2026 | Sarkari Suchna India",
    description: "Check latest official answer keys, objection notices and exam solution updates on Sarkari Suchna India."
  },
  document: {
    title: "Important Documents Updates | Sarkari Suchna India",
    description: "Find document verification, document upload and certificate related recruitment updates on Sarkari Suchna India."
  },
  syllabus: {
    title: "Exam Syllabus 2026 | Sarkari Suchna India",
    description: "Find latest Sarkari exam syllabus, pattern and subject-wise preparation details for upcoming recruitment exams."
  },
  admission: {
    title: "Admission 2026 Updates | Sarkari Suchna India",
    description: "Track latest admission forms, counselling schedules and education entrance related updates on Sarkari Suchna India."
  }
};

async function sendListingHtml(req, res, segment) {
  const seo = listingSeoMap[segment] || listingSeoMap["latest-job"];
  const baseUrl = getPublicBaseUrl(req);
  const absoluteUrl = canonicalizeSeoUrl(`/${segment}`, baseUrl) || `/${segment}`;
  const source = await fileService.readFile(listingHtmlPath, "utf8");
  const payload = await pageService.listPages({ section: segment, page: 1, limit: 20 }).catch(() => ({ data: [] }));
  let html = String(source)
    .replace(/<title id="pageTitle">[\s\S]*?<\/title>/, `<title id="pageTitle">${seo.title}</title>`)
    .replace(/<meta name="description" id="metaDesc" content="[^"]*">/, `<meta name="description" id="metaDesc" content="${seo.description}">`)
    .replace(/<link rel="canonical" id="canonicalLink" href="[^"]*">/, `<link rel="canonical" id="canonicalLink" href="${absoluteUrl}">`)
    .replace(/<meta property="og:title" id="ogTitle" content="[^"]*">/, `<meta property="og:title" id="ogTitle" content="${seo.title}">`)
    .replace(/<meta property="og:description" id="ogDesc" content="[^"]*">/, `<meta property="og:description" id="ogDesc" content="${seo.description}">`)
    .replace(/<meta property="og:url" id="ogUrl" content="[^"]*">/, `<meta property="og:url" id="ogUrl" content="${absoluteUrl}">`)
    .replace(/<meta name="twitter:title" id="twitterTitle" content="[^"]*">/, `<meta name="twitter:title" id="twitterTitle" content="${seo.title}">`)
    .replace(/<meta name="twitter:description" id="twitterDesc" content="[^"]*">/, `<meta name="twitter:description" id="twitterDesc" content="${seo.description}">`)
    .replace(/<h1 id="listingHeading">[\s\S]*?<\/h1>/, `<h1 id="listingHeading">${seo.title.replace(/\s+\|\s+Sarkari Suchna India$/, "")}</h1>`)
    .replace(/<p id="listingSub">[\s\S]*?<\/p>/, `<p id="listingSub">${seo.description}</p>`)
    .replace(
      /<div class="cards card-grid" id="dynamicSections">[\s\S]*?(?=<nav id="listingPager")/,
      `<div class="cards card-grid" id="dynamicSections">${renderListingItemsHtml(payload.data, LISTING_SEGMENT_STATUS[segment] || segment)}</div>\n  `
    )
    .replace(/\/js\/listing\.js(?:\?v=\d+)?/g, "/js/listing.js?v=5");
  html = normalizeSeoUrlsInHtml(html, baseUrl);
  return sendHtmlString(req, res, html);
}
app.get(["/new-form", "/new-form/"], (req, res) => {
  res.redirect(301, "/latest-job");
});
const listingSegments = [
  "latest-job",
  "result",
  "admit-card",
  "answer-key",
  "document",
  "syllabus",
  "admission"
];
listingSegments.forEach((seg) => {
  const handler = async (req, res, next) => {
    try {
      await sendListingHtml(req, res, seg);
    } catch (err) {
      next(err);
    }
  };
  app.get(`/${seg}`, handler);
  app.get(`/${seg}/`, handler);
});

app.get("/tools", asyncHandler(async (req, res) => {
  await sendSeoAugmentedHtml(req, res, path.join(generatedDir, "tools", "index.html"), {
    title: "Sarkari Suchna India Tools | Useful Online Tools",
    description: "Free online tools from Sarkari Suchna India — age calculator for job eligibility and image resizer for form photo uploads. Choose a tool to get started.",
    canonicalPath: "/tools"
  });
}));

app.get("/tools/age-calculator", asyncHandler(async (req, res) => {
  await sendSeoAugmentedHtml(req, res, path.join(generatedDir, "tools", "age-calculator.html"), {
    title: "Age Calculator | Sarkari Suchna India",
    description: "Calculate exact age from date of birth for SSC, UPSC, Railway and state government job eligibility — years, months, days and cut-off date support.",
    canonicalPath: "/tools/age-calculator"
  });
}));

app.get("/tools/image-resizer", asyncHandler(async (req, res) => {
  await sendSeoAugmentedHtml(req, res, path.join(generatedDir, "tools", "image-resizer.html"), {
    title: "Image Resizer & Compressor | Sarkari Suchna India",
    description: "Free image resizer for government job forms — resize passport photos, compress to KB limits and download JPG, PNG or WEBP.",
    canonicalPath: "/tools/image-resizer"
  });
}));

const verifyToken = require("./middleware/auth.middleware");

const privatePagesDir = path.join(__dirname, "../private");

function injectAdminNoindex(html) {
  const tag = '<meta name="robots" content="noindex, nofollow">';
  const source = String(html || "");
  if (/<meta name="robots"[^>]*>/i.test(source)) {
    return source.replace(/<meta name="robots"[^>]*>/i, tag);
  }
  return source.replace(/<\/head>/i, `  ${tag}\n</head>`);
}

function sendPrivatePage(res, fileName) {
  if (isProd) res.set("Cache-Control", "private, no-store");
  res.set("X-Robots-Tag", "noindex, nofollow");
  const abs = path.join(privatePagesDir, fileName);
  let html = injectAdminNoindex(fs.readFileSync(abs, "utf8"));
  if (fileName === "generator.html") {
    html = injectGeneratorCategorySelectsHtml(html);
  }
  res.type("html").send(html);
}

app.get(["/admin", "/admin/"], verifyToken, (req, res) => {
  return res.redirect(302, "/admin/dashboard");
});
app.get(
  ["/admin/dashboard", "/admin/dashboard/", "/admin/dashboard.html"],
  verifyToken,
  (req, res) => {
    return sendPrivatePage(res, "admin-dashboard.html");
  }
);
const ACC_SECTION_PAGES = Object.freeze({
  recruitments: "admin-automation-recruitments.html",
  reviews: "admin-automation-reviews.html",
  drafts: "admin-automation-drafts.html",
  queue: "admin-automation-queue.html",
  insights: "admin-automation-insights.html",
  health: "admin-automation-health.html",
  "bot-health": "admin-automation-bot-health.html",
  "flow-status": "admin-automation-flow-status.html",
  pipeline: "admin-automation-pipeline.html",
  "openai-draft": "admin-automation-openai-draft.html",
  logs: "admin-automation-logs.html",
  controls: "admin-automation-controls.html",
  advanced: "admin-automation-advanced-settings.html",
  "gemini-api": "admin-automation-gemini-api.html"
});

app.get(
  [
    "/admin/automation-control-center",
    "/admin/automation-control-center/",
    "/admin/automation-control-center.html"
  ],
  verifyToken,
  (req, res) => {
    return sendPrivatePage(res, "admin-automation-control-center.html");
  }
);
/* Official Sources UI is canonical at /admin/monitoring — keep bookmarks working */
app.get(
  [
    "/admin/automation-control-center/sources",
    "/admin/automation-control-center/sources/"
  ],
  verifyToken,
  (req, res) => {
    return res.redirect(302, "/admin/monitoring");
  }
);
app.get(
  [
    "/admin/automation-control-center/:section",
    "/admin/automation-control-center/:section/"
  ],
  verifyToken,
  (req, res, next) => {
    const file = ACC_SECTION_PAGES[String(req.params.section || "")];
    if (!file) return next();
    return sendPrivatePage(res, file);
  }
);
/**
 * The separate Page Manager is retired. A recruitment page (?q=<slug>) opens Recruitment Details.
 * Every other page-manager link opens Published Pages with the same filters.
 */
function legacyRecruitmentSectionRedirect(req, res) {
  const section = typeof req.query.section === "string" ? req.query.section.trim() : "";
  if (!section) return false;
  const pinned = ["recruitment_id", "id", "mode"].some((key) => typeof req.query[key] === "string" && req.query[key].trim());
  if (pinned) return false;
  const pick = (key) => (typeof req.query[key] === "string" ? req.query[key].trim().slice(0, 200) : "");
  if (section === "general") {
    res.redirect(302, pick("view") === "drafts" ? "/admin/general-pages?view=drafts" : "/admin/general-pages");
    return true;
  }
  if (section === "published" || section === "standalone") {
    if (pick("view") === "trash") {
      const q = pick("q");
      res.redirect(302, `/admin/general-pages?view=trash${q ? `&q=${encodeURIComponent(q)}` : ""}`);
      return true;
    }
    const params = new URLSearchParams();
    for (const key of ["view", "q", "scope", "category", "status", "expiry", "sort"]) {
      const value = pick(key);
      if (value && !(key === "view" && value === "trash")) params.set(key, value);
    }
    const qs = params.toString();
    res.redirect(302, `/admin/published-pages${qs ? `?${qs}` : ""}`);
    return true;
  }
  return false;
}
app.get(
  ["/admin/page-manager", "/admin/page-manager/", "/admin/page-manager.html"],
  verifyToken,
  asyncHandler(async (req, res) => {
    if (isProd) res.set("Cache-Control", "private, no-store");
    const pick = (key) => (typeof req.query[key] === "string" ? req.query[key].trim().slice(0, 200) : "");
    const q = pick("q");
    if (q) {
      try {
        const row = await require("./repositories/page.repository").findRowBySlug(q.replace(/^\/+|\.html$/gi, ""));
        if (row && row.recruitment_id != null) {
          return res.redirect(302, `/admin/recruitments?recruitment_id=${encodeURIComponent(row.recruitment_id)}#canonicalPageLifecycle`);
        }
      } catch {
        /* lookup unavailable — fall through to Standalone Pages search */
      }
    }
    const params = new URLSearchParams();
    for (const key of ["q", "status", "expiry", "category"]) if (pick(key)) params.set(key, pick(key));
    if (pick("expiry")) params.set("scope", "all");
    const qs = params.toString();
    return res.redirect(302, `/admin/published-pages${qs ? `?${qs}` : ""}`);
  })
);
app.get(["/admin/monitoring", "/admin/monitoring/", "/admin/monitoring.html"], verifyToken, (req, res) => {
  return sendPrivatePage(res, "admin-monitoring.html");
});
const MONITORING_SECTION_PAGES = Object.freeze({
  updates: "admin-monitoring-updates.html",
  activity: "admin-monitoring-activity.html"
});
app.get(
  ["/admin/monitoring/:section", "/admin/monitoring/:section/"],
  verifyToken,
  (req, res, next) => {
    const file = MONITORING_SECTION_PAGES[String(req.params.section || "")];
    if (!file) return next();
    return sendPrivatePage(res, file);
  }
);
app.get(["/admin/sessions", "/admin/sessions/", "/admin/sessions.html"], verifyToken, (req, res) => {
  return sendPrivatePage(res, "admin-sessions.html");
});
app.get(["/admin/activity", "/admin/activity/", "/admin/activity.html"], verifyToken, (req, res) => {
  return sendPrivatePage(res, "admin-activity.html");
});
app.get(["/admin/homepage-management", "/admin/homepage-management/", "/admin/homepage-management.html"], verifyToken, (req, res) => {
  return sendPrivatePage(res, "admin-homepage-management.html");
});
app.get(["/admin/general-pages", "/admin/general-pages/", "/admin/general-pages.html"], verifyToken, (req, res) => {
  return sendPrivatePage(res, "admin-general-pages.html");
});
app.get(["/admin/published-pages", "/admin/published-pages/", "/admin/published-pages.html"], verifyToken, (req, res) => {
  if (String(req.query.view || "").toLowerCase() === "trash") {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
    return res.redirect(302, `/admin/general-pages?view=trash${q ? `&q=${encodeURIComponent(q)}` : ""}`);
  }
  return sendPrivatePage(res, "admin-published-pages.html");
});
app.get(["/admin/recruitments", "/admin/recruitments/", "/admin/recruitments.html"], verifyToken, (req, res) => {
  if (legacyRecruitmentSectionRedirect(req, res)) return;
  return sendPrivatePage(res, "admin-recruitments.html");
});
app.get(
  ["/admin/editorial-review", "/admin/editorial-review/", "/admin/editorial-review.html"],
  verifyToken,
  (req, res) => {
    return sendPrivatePage(res, "admin-editorial-review.html");
  }
);
app.get(
  ["/admin/recruitment-review-queue", "/admin/recruitment-review-queue/", "/admin/recruitment-review-queue.html"],
  verifyToken,
  (req, res) => {
    return sendPrivatePage(res, "admin-recruitment-review-queue.html");
  }
);
app.get(["/admin/gemini", "/admin/gemini/", "/admin/gemini.html"], verifyToken, (req, res) => {
  return sendPrivatePage(res, "admin-gemini.html");
});
app.get(["/admin/template-builder", "/admin/template-builder/", "/admin/template-builder.html"], verifyToken, (req, res) => {
  return sendPrivatePage(res, "admin-template-builder.html");
});
app.get(["/admin/draft-templates", "/admin/draft-templates/", "/admin/draft-templates.html"], verifyToken, (req, res) => {
  return sendPrivatePage(res, "admin-draft-templates.html");
});
app.get(["/admin/automation-rules", "/admin/automation-rules/", "/admin/automation-rules.html"], verifyToken, (req, res) => {
  return sendPrivatePage(res, "admin-automation-rules.html");
});
app.get(["/admin/seo-diagnostics", "/admin/seo-diagnostics/", "/admin/seo-diagnostics.html"], verifyToken, (req, res) => {
    return sendPrivatePage(res, "admin-seo-diagnostics.html");
  }
);
app.get(["/admin/seo-monitoring", "/admin/seo-monitoring/", "/admin/seo-monitoring.html"], verifyToken, (req, res) => {
    return sendPrivatePage(res, "admin-seo-monitoring.html");
  }
);
app.get(
  "/admin/seo-monitoring/oauth/callback",
  verifyToken,
  asyncHandler(require("./controllers/admin/seoMonitoring.controller").oauthCallbackHandler)
);
app.get(["/admin/media", "/admin/media/", "/admin/media.html"], verifyToken, (req, res) => {
  return sendPrivatePage(res, "admin-media.html");
});
["dashboard", "generator", "upload", "trash"].forEach((route) => {
  app.get(`/${route}`, verifyToken, (req, res) => {
    if (route === "dashboard") return res.redirect(302, "/admin/dashboard");
    if (route === "upload") return res.redirect(302, "/admin/media");
    // Page Trash lives on General Pages. Recruitment Trash stays on /admin/recruitments?view=trash.
    if (route === "trash") {
      const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
      return res.redirect(302, `/admin/general-pages?view=trash${q ? `&q=${encodeURIComponent(q)}` : ""}`);
    }
    sendPrivatePage(res, `${route}.html`);
  });
});
/** Job pages are created only via /generator; legacy job-admin UI is retired. */
app.get(["/job-admin", "/job-admin.html"], verifyToken, (req, res) => {
  if (isProd) res.set("Cache-Control", "private, no-store");
  res.redirect(302, "/generator");
});

app.use(asyncHandler(async (req, res, next) => {
  const reqPath = String(req.path || "");
  if (!/\.html$/i.test(reqPath)) return next();
  const rel = reqPath.replace(/^\/+/, "");
  if (/^(?:static\/)?404\.html$/i.test(rel) || /^jobs\.html$/i.test(rel)) {
    return sendNotFoundHtml(req, res);
  }
  const abs = resolveInsideRoot(generatedDir, rel);
  if (!abs || !fileService.existsSync(abs)) return next();
  const source = await fileService.readFile(abs, "utf8");
  const html = normalizeSeoUrlsInHtml(String(source || ""), getPublicBaseUrl(req));
  return sendHtmlString(req, res, html);
}));
app.use(express.static(generatedDir, { ...generatedStaticOpts, index: false }));

app.get("/:slug", async (req, res, next) => {
  const slug = normalizeFilesystemSlug(req.params.slug);

  const ignore = [
    "api",
    "tag",
    "search",
    "css",
    "js",
    "pdf",
    "posts",
    "generator",
    "dashboard",
    "job-admin",
    "upload",
    "notification",
    "trash",
    "login",
    "health",
    "ready",
    "latest-job",
    "new-form",
    "result",
    "admit-card",
    "answer-key",
    "document",
    "syllabus",
    "admission",
    "categories",
    "tools",
    "static",
    "image",
    "assets",
    "sitemap.xml",
    "admin",
    "backups",
    "backup"
  ];

  if (ignore.includes(slug)) return next();

  if (!isValidFilesystemSlug(slug)) return next();

  const postPath = resolveInsideRoot(generatedDir, "jobs", `${slug}.html`);
  if (postPath && fileService.existsSync(postPath)) {
    try {
      if (!(await hasPublicGeneratedPage(slug))) {
        return sendNotFoundHtml(req, res);
      }
      const { trackJobPageView } = require("./services/pageViews.service");
      setImmediate(() => {
        trackJobPageView(req, slug).catch(() => {});
      });
      const raw = await fileService.readFile(postPath, "utf8");
      const baseUrl = getPublicBaseUrl(req);
      const html = normalizeSeoUrlsInHtml(raw, baseUrl);
      return sendHtmlString(req, res, html);
    } catch (err) {
      return next(err);
    }
  }

  const pagePath = resolveInsideRoot(generatedDir, "pages", `${slug}.html`);
  if (pagePath && fileService.existsSync(pagePath)) {
    try {
      if (!(await hasPublicGeneratedPage(slug))) {
        return sendNotFoundHtml(req, res);
      }
      const raw = await fileService.readFile(pagePath, "utf8");
      const baseUrl = getPublicBaseUrl(req);
      const html = normalizeSeoUrlsInHtml(raw, baseUrl);
      return sendHtmlString(req, res, html);
    } catch (err) {
      return next(err);
    }
  }

  return next();
});

app.use(errorHandler);

app.use(asyncHandler(async (req, res) => {
  if (req.originalUrl.startsWith("/api")) {
    res.set("X-Robots-Tag", "noindex, follow");
    return res.status(404).json({ success: false, message: "Not found" });
  }
  return sendNotFoundHtml(req, res);
}));

module.exports = app;
