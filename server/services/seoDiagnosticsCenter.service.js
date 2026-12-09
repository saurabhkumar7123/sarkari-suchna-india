"use strict";

/**
 * SEO Diagnostics Center.
 * Read-only. Scans never update pages, metadata, redirects, or the sitemap.
 */

const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const { getBaseUrl } = require("../utils/baseUrl");
const { buildRobotsTxt } = require("../lib/seo/robotsTxt");
const { buildDiagnosticsReport } = require("../lib/seo/diagnosticsCenter/report");
const { querySearchConsole } = require("../lib/seo/diagnosticsCenter/searchConsole");
const { probeUrls } = require("../lib/seo/diagnosticsCenter/httpProbe");
const { collectPageSpeedSamples } = require("../lib/seo/diagnosticsCenter/pageSpeed");
const { isValidFilesystemSlug, resolveInsideRoot } = require("../lib/safeFilesystemPath");
const scanHistory = require("../repositories/seoScanHistory.repository");

const JOBS_DIR = path.join(process.cwd(), "generated", "jobs");
const SITEMAP_DIR = path.join(process.cwd(), "generated", "sitemap");
const HOMEPAGE = path.join(process.cwd(), "generated", "index.html");

let scanLock = null;
let snapshotCache = null;
let searchConsoleCache = null;

function pageLimit() {
  const configured = parseInt(process.env.SEO_DIAGNOSTICS_MAX_PAGES || "200", 10);
  if (!Number.isFinite(configured)) return 200;
  return Math.min(500, Math.max(1, configured));
}

function cleanSlug(value) {
  return String(value || "")
    .trim()
    .replace(/^\/+/, "")
    .replace(/\.html$/i, "");
}

function acquireLock() {
  if (scanLock && Date.now() - scanLock.started < 180000) {
    const err = new Error("A diagnostics scan is already running.");
    err.statusCode = 409;
    throw err;
  }
  scanLock = { started: Date.now() };
}

function releaseLock() {
  scanLock = null;
}

async function loadDatabase() {
  try {
    return require("../config/db");
  } catch (err) {
    const error = new Error("The page database is not available.");
    error.statusCode = 503;
    error.cause = err;
    throw error;
  }
}

async function loadRows(options) {
  const db = await loadDatabase();
  const limit = pageLimit();
  const mode = options.mode || "full";
  if (mode === "selected") {
    const slugs = [...new Set((options.slugs || []).map(cleanSlug).filter(isValidFilesystemSlug))].slice(0, 40);
    if (!slugs.length) {
      const err = new Error("Enter at least one valid page slug.");
      err.statusCode = 400;
      throw err;
    }
    const marks = slugs.map(() => "?").join(", ");
    const [rows] = await db.query(
      `SELECT id, title, slug, category, status, created_at, updated_at, content_updated_at,
              last_date, qualification, total_posts, department, state, recruitment_id
       FROM pages
       WHERE deleted = 0 AND slug IN (${marks})`,
      slugs
    );
    return { rows: rows || [], total: (rows || []).length, truncated: false };
  }

  const params = [];
  let where = "deleted = 0";
  if (mode === "updated") {
    const days = Math.min(90, Math.max(1, Number(options.days) || 14));
    where += " AND COALESCE(content_updated_at, updated_at, created_at) >= DATE_SUB(NOW(), INTERVAL ? DAY)";
    params.push(days);
  }
  const [countRows] = await db.query(`SELECT COUNT(*) AS n FROM pages WHERE ${where}`, params);
  const total = Number(countRows && countRows[0] && countRows[0].n) || 0;
  const [rows] = await db.query(
    `SELECT id, title, slug, category, status, created_at, updated_at, content_updated_at,
            last_date, qualification, total_posts, department, state, recruitment_id
     FROM pages
     WHERE ${where}
     ORDER BY COALESCE(content_updated_at, updated_at, created_at) DESC
     LIMIT ?`,
    [...params, limit]
  );
  return {
    rows: rows || [],
    total,
    truncated: mode === "full" && total > (rows || []).length
  };
}

async function readPublishedHtml(slug, db) {
  const clean = cleanSlug(slug);
  if (!isValidFilesystemSlug(clean)) return "";
  const file = resolveInsideRoot(JOBS_DIR, `${clean}.html`);
  if (file) {
    try {
      return await fs.readFile(file, "utf8");
    } catch {
      /* fall through to the stored HTML */
    }
  }
  try {
    const [rows] = await db.query("SELECT content FROM pages WHERE slug = ? AND deleted = 0 LIMIT 1", [clean]);
    return (rows && rows[0] && rows[0].content) || "";
  } catch {
    return "";
  }
}

async function readSitemap() {
  let names = [];
  try {
    names = await fs.readdir(SITEMAP_DIR);
  } catch {
    return { available: false, locs: [], files: [], reason: "Sitemap files were not found on disk." };
  }
  const files = names.filter((name) => /^sitemap[a-z0-9-]*\.xml$/i.test(name));
  const locs = [];
  for (const name of files) {
    const file = resolveInsideRoot(SITEMAP_DIR, name);
    if (!file) continue;
    const xml = await fs.readFile(file, "utf8");
    const matches = xml.match(/<loc>([^<]+)<\/loc>/gi) || [];
    for (const match of matches) {
      const loc = match.replace(/<\/?loc>/gi, "").trim();
      if (loc && !/sitemap.*\.xml$/i.test(loc)) locs.push(loc);
    }
  }
  return { available: files.length > 0, locs, files };
}

async function readHomepage() {
  try {
    return await fs.readFile(HOMEPAGE, "utf8");
  } catch {
    return "";
  }
}

async function loadSearchConsole() {
  if (searchConsoleCache && Date.now() - searchConsoleCache.at < 10 * 60 * 1000) {
    return searchConsoleCache.data;
  }
  const data = await querySearchConsole();
  if (data.measured || data.configured) searchConsoleCache = { at: Date.now(), data };
  return data;
}

function publicUrl(baseUrl, slug) {
  if (!baseUrl || !slug) return "";
  try {
    return new URL(`/${slug}`, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString();
  } catch {
    return "";
  }
}

async function runDiagnostics(options = {}) {
  const started = Date.now();
  const mode = ["full", "selected", "updated"].includes(options.mode) ? options.mode : "full";
  const loaded = await loadRows({ mode, slugs: options.slugs, days: options.days });
  const db = await loadDatabase();
  const baseUrl = String(options.baseUrl || getBaseUrl() || "").replace(/\/+$/, "");
  const pages = [];
  for (const row of loaded.rows) {
    pages.push({
      row,
      html: await readPublishedHtml(row.slug, db)
    });
  }

  let httpResults = [];
  if (options.probe && baseUrl) {
    let host = "";
    try {
      host = new URL(baseUrl).hostname;
    } catch {
      host = "";
    }
    const targets = pages
      .map((page) => ({ slug: page.row.slug, url: publicUrl(baseUrl, page.row.slug) }))
      .filter((item) => item.url)
      .slice(0, 12);
    const probed = await probeUrls(
      targets.map((item) => item.url),
      { allowedHost: host, limit: 12, concurrency: 2, timeoutMs: 4000 }
    );
    httpResults = probed.map((result, index) => ({ ...result, slug: targets[index].slug }));
  }

  let performance;
  if (options.probe) {
    const targets = pages
      .slice(0, 3)
      .map((page) => ({ slug: page.row.slug, url: publicUrl(baseUrl, page.row.slug) }))
      .filter((item) => /^https:\/\//i.test(item.url));
    performance = await collectPageSpeedSamples(targets);
  } else {
    performance = {
      measured: false,
      reason: "Core Web Vitals are requested only during a probe scan, and only when PAGESPEED_API_KEY is set.",
      samples: []
    };
  }

  const [sitemap, homepageHtml, searchConsole] = await Promise.all([
    readSitemap(),
    readHomepage(),
    loadSearchConsole()
  ]);

  const scanId = options.persist ? `scan_${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}` : null;
  const report = buildDiagnosticsReport({
    pages,
    baseUrl,
    sitemap,
    robotsTxt: buildRobotsTxt(baseUrl),
    homepageHtml,
    searchConsole,
    performance,
    httpResults,
    now: options.now,
    mode,
    probe: Boolean(options.probe),
    truncated: loaded.truncated,
    limit: pageLimit(),
    fullCorpus: mode === "full" && !loaded.truncated,
    scanId,
    durationMs: Date.now() - started,
    actor: options.actor || null
  });

  if (options.persist) {
    scanHistory.saveScan(report);
  }
  snapshotCache = { at: Date.now(), data: report };
  return report;
}

async function getCenterSnapshot(options = {}) {
  if (!options.fresh && snapshotCache && Date.now() - snapshotCache.at < 45000) {
    return snapshotCache.data;
  }
  return runDiagnostics({
    mode: "full",
    probe: false,
    persist: false,
    actor: options.actor || null
  });
}

async function startScan(options = {}) {
  acquireLock();
  try {
    return await runDiagnostics({
      mode: options.mode,
      slugs: options.slugs,
      days: options.days,
      probe: Boolean(options.probe),
      persist: true,
      actor: options.actor || null
    });
  } finally {
    releaseLock();
  }
}

function listScans() {
  return scanHistory.listScans();
}

function getScan(id) {
  if (!scanHistory.isScanId(id)) {
    const err = new Error("Unknown scan.");
    err.statusCode = 400;
    throw err;
  }
  const report = scanHistory.getScan(id);
  if (!report) {
    const err = new Error("Scan not found.");
    err.statusCode = 404;
    throw err;
  }
  return report;
}

module.exports = {
  getCenterSnapshot,
  startScan,
  listScans,
  getScan,
  pageLimit
};
