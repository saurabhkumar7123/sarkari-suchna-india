#!/usr/bin/env node
"use strict";

/**
 * LOCAL-ONLY public UI preview server (default http://localhost:3999/).
 *
 *   npm run preview
 *
 * Serves the real homepage HTML/CSS/JS from this repo with sample API data, so public
 * UI styling can be checked without MySQL or Redis. Read-only: never writes files,
 * never touches a database. Binds 127.0.0.1 only.
 */

const http = require("http");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const PORT = parseInt(process.env.PREVIEW_PORT || "3999", 10);
const HOST = "127.0.0.1";

const CONTENT_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

const STATIC_PREFIXES = [
  ["/css/", "public/assets/css/"],
  ["/js/", "public/assets/js/"],
  ["/assets/", "public/assets/"],
  ["/static/", "generated/static/"]
];

const SAMPLE_TITLES = [
  "SSC CGL 2026 Tier 1 Result",
  "UP Police Constable Admit Card 2026",
  "Railway RRB NTPC Graduate Level Online Form",
  "IBPS PO 15th Recruitment 2026",
  "Bihar BPSC TRE 4.0 Teacher Result",
  "UPSC Civil Services Prelims 2026 Admit Card",
  "Indian Army Agniveer Rally Notification",
  "Rajasthan RSMSSB Patwari Answer Key"
];

function readRepoFile(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

function taxonomyDiscoveryHtml() {
  const tabs = [
    ["departments", "All Departments"],
    ["qualifications", "All Qualifications"],
    ["states", "All States"]
  ];
  const tabsHtml = tabs
    .map(
      ([key, label], i) =>
        `<button type="button" class="taxonomy-tabs__btn${i === 0 ? " is-active" : ""}" role="tab" data-taxonomy-tab="${key}" aria-selected="${i === 0}" aria-controls="taxonomyPanel-${key}"><span class="taxonomy-tabs__label"><span class="taxonomy-tabs__label-prefix">All </span>${label.slice(4)}</span></button>`
    )
    .join("");
  const panelsHtml = tabs
    .map(
      ([key], i) =>
        `<div class="popular-categories taxonomy-panel section${i === 0 ? " taxonomy-panel--active" : ""}" id="taxonomyPanel-${key}" data-taxonomy-panel="${key}" role="tabpanel"></div>`
    )
    .join("");
  return `<div class="taxonomy-discovery section" id="taxonomyDiscovery">
  <div class="taxonomy-tabs" role="tablist" aria-label="Explore jobs by category">${tabsHtml}</div>
  <div class="taxonomy-panels">${panelsHtml}</div>
</div>`;
}

function homepageHtml() {
  const footer = readRepoFile("generated/static/footer.html").replace(
    '<span id="year"></span>',
    String(new Date().getFullYear())
  );
  return readRepoFile("generated/static/index.html")
    .replace('<div id="header"></div>', readRepoFile("generated/static/header.html"))
    .replace(
      /<div class="taxonomy-discovery section" id="taxonomyDiscovery">[\s\S]*?<\/div>\s*<\/div>/,
      taxonomyDiscoveryHtml()
    )
    .replace('<div id="footer"></div>', footer);
}

function sampleApi(url) {
  if (url.startsWith("/api/small-boxes")) {
    return SAMPLE_TITLES.map((title, i) => ({ title, slug: `sample-${i + 1}`, smallBoxSlot: i + 1 }));
  }
  if (url.startsWith("/api/sections")) {
    return [
      { section: "result", ribbonStatus: "Results", queryMode: "section", orderDesktop: 1, orderMobile: 1, href: "/result" },
      { section: "admit-card", ribbonStatus: "Admit Card", queryMode: "section", orderDesktop: 2, orderMobile: 2, href: "/admit-card" },
      { section: "latest-job", ribbonStatus: "Latest Job", queryMode: "section", orderDesktop: 3, orderMobile: 3, href: "/latest-job" }
    ];
  }
  if (url.startsWith("/api/pages")) {
    return {
      data: SAMPLE_TITLES.slice(0, 7).map((title, i) => ({ title, slug: `sample-page-${i + 1}` })),
      pagination: { total: 40, page: 1 }
    };
  }
  if (url.startsWith("/api/top-views")) {
    return { data: SAMPLE_TITLES.slice(0, 5).map((title, i) => ({ title, slug: `trending-${i + 1}` })) };
  }
  return [];
}

function resolveStaticFile(urlPath) {
  for (const [prefix, dir] of STATIC_PREFIXES) {
    if (!urlPath.startsWith(prefix)) continue;
    const baseDir = path.join(ROOT, dir);
    const full = path.normalize(path.join(baseDir, urlPath.slice(prefix.length)));
    if (!full.startsWith(baseDir)) return null;
    return fs.existsSync(full) && fs.statSync(full).isFile() ? full : null;
  }
  return null;
}

function send(res, status, type, body) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(String(req.url || "/").split("?")[0]);
  try {
    if (urlPath === "/" || urlPath === "/index.html") {
      return send(res, 200, CONTENT_TYPES[".html"], homepageHtml());
    }
    if (urlPath.startsWith("/api/")) {
      return send(res, 200, CONTENT_TYPES[".json"], JSON.stringify(sampleApi(req.url)));
    }
    const file = resolveStaticFile(urlPath);
    if (!file) {
      return send(res, 404, "text/plain; charset=utf-8", "Not found (UI preview serves the homepage only)");
    }
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-store"
    });
    fs.createReadStream(file).pipe(res);
  } catch (err) {
    send(res, 500, "text/plain; charset=utf-8", `Preview error: ${err.message}`);
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`[PREVIEW] Port ${PORT} is already in use. Stop the other process or set PREVIEW_PORT.`);
  } else {
    console.error(`[PREVIEW] Server error: ${err.message}`);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[PREVIEW] UI preview (sample data) on http://localhost:${PORT}/`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
