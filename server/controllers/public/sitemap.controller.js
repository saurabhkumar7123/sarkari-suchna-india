"use strict";

const fs = require("fs/promises");
const {
  OUT_FILE,
  OUT_DIR,
  loadPublicSitemapPages,
  resolveStaticLastmod,
  sitemapFileNeedsRebuild
} = require("../../lib/sitemapGenerator");
const { buildStaticSitemapEntries, normalizeSitemapPathKey } = require("../../lib/seo/sitemapCoverage");
const db = require("../../config/db");
const logger = require("../../utils/logger");
const asyncHandler = require("../../utils/asyncHandler");
const { resolveInsideRoot } = require("../../lib/safeFilesystemPath");
const { getSitemapBaseUrl, canonicalizeSeoUrl, rewriteSitemapXmlOrigins } = require("../../utils/baseUrl");

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isExcludedSitemapPath(pathKey) {
  const key = String(pathKey || "").toLowerCase();
  if (!key) return true;
  if (key.endsWith(".html")) return true;
  if (key === "/jobs.html" || key === "/finder" || key === "/job-finder") return true;
  if (key === "/login" || key === "/search" || key === "/404") return true;
  return false;
}

async function sendRewrittenSitemapXml(req, res, filePath, cacheControl) {
  const xml = await fs.readFile(filePath, "utf8");
  const rewritten = rewriteSitemapXmlOrigins(xml, getSitemapBaseUrl(req));
  res.set("Content-Type", "application/xml; charset=utf-8");
  if (cacheControl) res.set("Cache-Control", cacheControl);
  return res.send(rewritten);
}

async function buildFallbackSitemapXml(req) {
  const baseUrl = getSitemapBaseUrl(req);
  let pages = [];
  try {
    pages = await loadPublicSitemapPages(db);
  } catch (e) {
    logger.warn("sitemap: public page lookup failed", { message: e.message });
  }

  const topicCategories = pages.map((row) => row.category).filter(Boolean);
  const staticEntries = buildStaticSitemapEntries(baseUrl, { topicCategories });
  const seen = new Set();
  const urls = [];

  for (const entry of staticEntries) {
    const loc = canonicalizeSeoUrl(entry.loc, baseUrl);
    const pathKey = normalizeSitemapPathKey(loc, baseUrl);
    if (isExcludedSitemapPath(pathKey) || seen.has(pathKey)) continue;
    seen.add(pathKey);
    let lastmod = "";
    try {
      lastmod = await resolveStaticLastmod(entry, pages);
    } catch {
      lastmod = "";
    }
    const lastmodXml = lastmod ? `\n    <lastmod>${escapeXml(lastmod)}</lastmod>` : "";
    urls.push(`\n    <url><loc>${escapeXml(loc)}</loc>${lastmodXml}</url>`);
  }

  for (const page of pages) {
    const slug = String(page.slug || "")
      .trim()
      .replace(/\.html$/i, "");
    if (!slug) continue;
    const loc = canonicalizeSeoUrl(`${baseUrl}/${slug}`, baseUrl);
    const pathKey = normalizeSitemapPathKey(loc, baseUrl);
    if (isExcludedSitemapPath(pathKey) || seen.has(pathKey)) continue;
    seen.add(pathKey);
    const lastmod = page.lastmod ? `\n    <lastmod>${escapeXml(page.lastmod)}</lastmod>` : "";
    urls.push(`\n    <url><loc>${escapeXml(loc)}</loc>${lastmod}</url>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("")}\n</urlset>`;
}

const sendSitemap = asyncHandler(async (req, res) => {
  const cacheControl = "public, max-age=3600, stale-while-revalidate=86400";
  try {
    const needsRebuild = await sitemapFileNeedsRebuild();
    if (!needsRebuild) {
      return sendRewrittenSitemapXml(req, res, OUT_FILE, cacheControl);
    }
  } catch {
    // rebuild or fallback
  }

  try {
    const { runSitemapRefresh } = require("../../services/sitemapRefresh.service");
    await runSitemapRefresh("public_sitemap_request");
    return sendRewrittenSitemapXml(req, res, OUT_FILE, cacheControl);
  } catch (e) {
    logger.warn("sitemap: rebuild failed, using coverage fallback", { message: e.message });
  }

  const xml = await buildFallbackSitemapXml(req);
  res.set("Content-Type", "application/xml; charset=utf-8");
  res.set("Cache-Control", "public, max-age=300");
  res.send(xml);
});

const sendSitemapChunk = asyncHandler(async (req, res, next) => {
  const name = String(req.params.name || "").trim();
  if (!/^sitemap-[a-z0-9-]+\.xml$/i.test(name)) return next();
  const filePath = resolveInsideRoot(OUT_DIR, name);
  if (!filePath) return next();
  try {
    await fs.access(filePath);
  } catch {
    return next();
  }
  const cacheControl = "public, max-age=3600, stale-while-revalidate=86400";
  return sendRewrittenSitemapXml(req, res, filePath, cacheControl);
});

module.exports = { sendSitemap, sendSitemapChunk };
