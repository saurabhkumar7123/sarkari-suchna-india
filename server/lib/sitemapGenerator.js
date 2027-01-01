"use strict";

const fs = require("fs/promises");
const path = require("path");
const logger = require("../utils/logger");
const { getSitemapBaseUrl, canonicalizeSeoUrl } = require("../utils/baseUrl");
const { buildStaticSitemapEntries } = require("./seo/sitemapCoverage");
const { validateSitemapCoverage } = require("./seo/sitemapValidation");
const { isValidFilesystemSlug } = require("./safeFilesystemPath");
const { inspectHtmlForSitemap } = require("./seo/sitemapIndexability");
const {
  normalizeDepartmentSlug,
  qualificationSetMatchesFilter,
  stateCoverageMatchesFilter
} = require("./structuredFields");
const {
  resolveQualificationFromPath,
  resolveStateFromPath
} = require("./taxonomySlugs");

const SECTION_STATUS_GROUPS = Object.freeze({
  "latest-job": ["latest job", "new form", "new", "form"],
  admission: ["admission"],
  result: ["result"],
  "admit-card": ["admit card", "admit"],
  "answer-key": ["answer key", "answer"],
  syllabus: ["syllabus"],
  document: ["document"]
});
const { parseCategoryTags, normalizeTopicSlug } = require("./topicTags");

const OUT_DIR = path.join(process.cwd(), "generated", "sitemap");
const OUT_FILE = path.join(OUT_DIR, "sitemap.xml");
const GENERATED_DIR = path.join(process.cwd(), "generated");
const CHUNK_SIZE = Math.min(
  50000,
  Math.max(5000, parseInt(process.env.SITEMAP_CHUNK_SIZE || "40000", 10) || 40000)
);
const MAX_SITEMAP_BYTES = 50 * 1024 * 1024;

const NON_PUBLIC_STATUSES = new Set(["draft", "unpublished", "deleted"]);

const STATIC_SOURCE_FILES = Object.freeze({
  "/": ["static/index.html"],
  "/latest-job": ["static/listing.html"],
  "/result": ["static/listing.html"],
  "/admit-card": ["static/listing.html"],
  "/answer-key": ["static/listing.html"],
  "/document": ["static/listing.html"],
  "/syllabus": ["static/listing.html"],
  "/admission": ["static/listing.html"],
  "/tools": ["tools/index.html"],
  "/tools/age-calculator": ["tools/age-calculator.html"],
  "/tools/image-resizer": ["tools/image-resizer.html"],
  "/privacy-policy": ["static/privacy-policy.html"],
  "/terms-and-conditions": ["static/terms-and-conditions.html"],
  "/disclaimer": ["static/disclaimer.html"],
  "/content-policy": ["static/content-policy.html"],
  "/contact-us": ["static/contact-us.html"],
  "/about-us": ["static/about-us.html"],
  "/departments": ["static/categories.html"],
  "/qualifications": ["static/categories.html"],
  "/states": ["static/categories.html"]
});

const LISTING_PATH_SECTION = Object.freeze({
  "/latest-job": "latest-job",
  "/result": "result",
  "/admit-card": "admit-card",
  "/answer-key": "answer-key",
  "/document": "document",
  "/syllabus": "syllabus",
  "/admission": "admission"
});

const RESERVED_JOB_SLUGS = new Set([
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
  "departments",
  "qualifications",
  "states",
  "department",
  "qualification",
  "state",
  "topic",
  "privacy-policy",
  "terms-and-conditions",
  "disclaimer",
  "content-policy",
  "contact-us",
  "about-us",
  "about",
  "jobs.html"
]);

/**
 * Static + hub coverage (editorial, department, qualification, state, topic).
 * @param {string} baseUrl
 * @param {{ topicCategories?: Iterable<string> }} [options]
 */
function staticPaths(baseUrl, options = {}) {
  return buildStaticSitemapEntries(baseUrl, options).map((entry) => ({
    loc: entry.loc,
    changefreq: entry.changefreq,
    kind: entry.kind,
    path: entry.path
  }));
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toIsoDate(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 10);
}

function newestIsoDate(values) {
  let newest = "";
  for (const value of values || []) {
    const iso = toIsoDate(value);
    if (iso && (!newest || iso > newest)) newest = iso;
  }
  return newest;
}

function canonicalJobSlug(slug) {
  return String(slug || "")
    .trim()
    .replace(/^\/+/, "")
    .replace(/\.html$/i, "");
}

/**
 * Public lastmod uses the actual content modification timestamp.
 * updated_at is ignored because internal/admin writes can bump it.
 * File mtime is ignored because regeneration can rewrite HTML without a public content change.
 * @param {{ content_updated_at?: unknown, created_at?: unknown }} row
 */
function recruitmentLastmod(row) {
  return toIsoDate(row && (row.content_updated_at || row.created_at));
}

function isNonPublicStatus(status) {
  return NON_PUBLIC_STATUSES.has(String(status || "").trim().toLowerCase());
}

/**
 * Live public page rows only: not deleted, not draft/unpublished, canonical slug.
 * @param {object} row
 */
function isPublicSitemapPage(row) {
  if (!row) return false;
  if (Number(row.deleted) === 1) return false;
  if (isNonPublicStatus(row.status)) return false;
  const slug = canonicalJobSlug(row.slug);
  if (!slug || !isValidFilesystemSlug(slug)) return false;
  if (RESERVED_JOB_SLUGS.has(slug.toLowerCase())) return false;
  return true;
}

function publicHtmlCandidates(slug) {
  const safe = canonicalJobSlug(slug);
  if (!safe) return [];
  return [
    path.join(GENERATED_DIR, "jobs", `${safe}.html`),
    path.join(GENERATED_DIR, "pages", `${safe}.html`)
  ];
}

async function fileLastmod(absPath) {
  try {
    const st = await fs.stat(absPath);
    return toIsoDate(st.mtime);
  } catch {
    return "";
  }
}

async function readPublicHtml(slug) {
  for (const candidate of publicHtmlCandidates(slug)) {
    try {
      const html = await fs.readFile(candidate, "utf8");
      if (html) return html;
    } catch {
      // try next candidate
    }
  }
  return "";
}

async function sourceFileLastmod(relPaths) {
  const dates = [];
  for (const rel of relPaths || []) {
    dates.push(await fileLastmod(path.join(GENERATED_DIR, rel)));
  }
  return newestIsoDate(dates);
}

function pageMatchesListing(page, section) {
  const group = SECTION_STATUS_GROUPS[section] || [];
  const status = String(page.status || "")
    .trim()
    .toLowerCase();
  return group.includes(status);
}

function pageMatchesHub(page, hubPath) {
  const pathValue = String(hubPath || "");
  const dept = pathValue.match(/^\/department\/([^/]+)$/i);
  if (dept) {
    const slug = decodeURIComponent(dept[1]).toLowerCase();
    const pageDept = normalizeDepartmentSlug(page.department);
    if (slug === "army") return pageDept === "army" || pageDept === "defence";
    return pageDept === slug;
  }
  const qual = pathValue.match(/^\/qualification\/([^/]+)$/i);
  if (qual) {
    const slug = resolveQualificationFromPath(qual[1]);
    return slug ? qualificationSetMatchesFilter(page.qualification, slug) : false;
  }
  const state = pathValue.match(/^\/state\/([^/]+)$/i);
  if (state) {
    const slug = resolveStateFromPath(state[1]);
    return slug ? stateCoverageMatchesFilter(page.state, slug) : false;
  }
  const topic = pathValue.match(/^\/topic\/([^/]+)$/i);
  if (topic) {
    const slug = normalizeTopicSlug(decodeURIComponent(topic[1]));
    return parseCategoryTags(page.category).some((tag) => normalizeTopicSlug(tag) === slug);
  }
  return false;
}

function newestPageLastmod(pages, predicate) {
  const dates = [];
  for (const page of pages || []) {
    if (predicate && !predicate(page)) continue;
    dates.push(page.lastmod || recruitmentLastmod(page));
  }
  return newestIsoDate(dates);
}

/**
 * @param {{ path: string, kind?: string }} entry
 * @param {Array<object>} pages
 */
async function resolveStaticLastmod(entry, pages) {
  const pagePath = String(entry && entry.path ? entry.path : "");
  const fileDate = await sourceFileLastmod(
    STATIC_SOURCE_FILES[pagePath] ||
      (entry && entry.kind && entry.kind !== "editorial_page" ? ["static/listing.html"] : [])
  );
  let contentDate = "";
  if (pagePath === "/") {
    contentDate = newestPageLastmod(pages);
  } else if (LISTING_PATH_SECTION[pagePath]) {
    contentDate = newestPageLastmod(pages, (page) => pageMatchesListing(page, LISTING_PATH_SECTION[pagePath]));
  } else if (
    pagePath === "/departments" ||
    pagePath === "/qualifications" ||
    pagePath === "/states"
  ) {
    contentDate = newestPageLastmod(pages);
  } else if (entry && entry.kind && entry.kind !== "editorial_page") {
    contentDate = newestPageLastmod(pages, (page) => pageMatchesHub(page, pagePath));
  }
  return newestIsoDate([fileDate, contentDate]);
}

async function loadPublicSitemapPages(db) {
  const [rows] = await db.query(
    `SELECT id, title, slug, category, status, department, qualification, state, deleted,
            recruitment_id, created_at, updated_at, content_updated_at
     FROM pages WHERE deleted=0`
  );
  const siteUrl = getSitemapBaseUrl();
  const pages = [];
  const seen = new Set();
  for (const row of rows || []) {
    if (!isPublicSitemapPage(row)) continue;
    const slug = canonicalJobSlug(row.slug);
    if (seen.has(slug.toLowerCase())) continue;
    const html = await readPublicHtml(slug);
    if (!html) continue;
    const indexability = inspectHtmlForSitemap({ html, slug, baseUrl: siteUrl });
    if (!indexability.indexable) continue;
    seen.add(slug.toLowerCase());
    pages.push({
      ...row,
      slug,
      lastmod: recruitmentLastmod(row),
      canonicalUrl: indexability.canonicalUrl,
      pageKind: row.recruitment_id ? "recruitment" : "general"
    });
  }
  return pages;
}

function buildUrlNode({ loc, lastmod, changefreq }) {
  const safeLoc = escapeXml(loc);
  const lm = lastmod ? `\n    <lastmod>${escapeXml(lastmod)}</lastmod>` : "";
  const cf = changefreq ? `\n    <changefreq>${escapeXml(changefreq)}</changefreq>` : "";
  return `  <url><loc>${safeLoc}</loc>${lm}${cf}\n  </url>`;
}

async function atomicWriteFile(filePath, contents) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, contents, "utf8");
  try {
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    const code = err && err.code;
    if (code === "EEXIST" || code === "EPERM" || code === "EACCES") {
      await fs.rm(filePath, { force: true });
      await fs.rename(tmpPath, filePath);
    } else {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }
}

function sitemapXmlByteLength(xml) {
  return Buffer.byteLength(String(xml || ""), "utf8");
}

async function writeSitemapChunk(filePath, rows) {
  const body = rows.join("\n");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${body}
</urlset>
`;
  if (sitemapXmlByteLength(xml) > MAX_SITEMAP_BYTES) {
    throw new Error(`Sitemap chunk exceeds the 50MB limit: ${path.basename(filePath)}`);
  }
  await atomicWriteFile(filePath, xml);
}

async function writeSitemapIndex(siteUrl, entries) {
  const body = entries
    .map((entry) => {
      const lm = entry.lastmod ? `\n    <lastmod>${escapeXml(entry.lastmod)}</lastmod>` : "";
      return `  <sitemap><loc>${escapeXml(entry.loc)}</loc>${lm}\n  </sitemap>`;
    })
    .join("\n");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${body}
</sitemapindex>
`;
  if (sitemapXmlByteLength(xml) > MAX_SITEMAP_BYTES) {
    throw new Error("Sitemap index exceeds the 50MB limit");
  }
  await atomicWriteFile(OUT_FILE, xml);
}

/**
 * @param {import("mysql2/promise").Pool} db
 * @returns {Promise<{ path: string, urlCount: number }>}
 */
async function writeSitemapFile(db) {
  const siteUrl = getSitemapBaseUrl();
  if (!siteUrl) {
    throw new Error("BASE_URL or SITE_URL must be set to generate sitemap in production");
  }

  await fs.mkdir(OUT_DIR, { recursive: true });
  const pages = await loadPublicSitemapPages(db);
  const topicCategories = pages.map((row) => row.category).filter(Boolean);
  const staticEntries = staticPaths(siteUrl, { topicCategories }).filter((entry) => {
    const loc = String(entry.loc || "");
    if (!loc || /\.html(?:$|[?#])/i.test(loc) || /\/jobs\.html(?:$|[?#])/i.test(loc)) return false;
    const hubPath = String(entry.path || "");
    if (/^\/(department|qualification|state|topic)\//i.test(hubPath)) {
      return pages.some((page) => pageMatchesHub(page, hubPath));
    }
    return true;
  });
  const staticRows = [];
  const staticLastmods = [];
  for (const entry of staticEntries) {
    const lastmod = await resolveStaticLastmod(entry, pages);
    if (lastmod) staticLastmods.push(lastmod);
    staticRows.push(
      buildUrlNode({
        loc: canonicalizeSeoUrl(entry.loc, siteUrl),
        lastmod,
        changefreq: entry.changefreq
      })
    );
  }
  const jobRows = [];
  const jobLastmods = [];
  const seenJobLocs = new Set();
  for (const row of pages) {
    const loc = canonicalizeSeoUrl(row.canonicalUrl || `${siteUrl}/${row.slug}`, siteUrl);
    if (!loc || seenJobLocs.has(loc)) continue;
    seenJobLocs.add(loc);
    const lastmod = row.lastmod || "";
    if (lastmod) jobLastmods.push(lastmod);
    jobRows.push(buildUrlNode({ loc, lastmod }));
  }

  const chunks = [];
  chunks.push({
    fileName: "sitemap-static.xml",
    rows: staticRows,
    lastmod: newestIsoDate(staticLastmods)
  });
  for (let i = 0; i < jobRows.length; i += CHUNK_SIZE) {
    const idx = Math.floor(i / CHUNK_SIZE) + 1;
    const sliceLastmods = jobLastmods.slice(i, i + CHUNK_SIZE);
    chunks.push({
      fileName: `sitemap-jobs-${idx}.xml`,
      rows: jobRows.slice(i, i + CHUNK_SIZE),
      lastmod: newestIsoDate(sliceLastmods)
    });
  }

  // Clean old generated chunk files except the index file.
  const currentFiles = new Set(chunks.map((c) => c.fileName).concat(["sitemap.xml"]));
  const existing = await fs.readdir(OUT_DIR).catch(() => []);
  await Promise.all(
    existing
      .filter((name) => name.endsWith(".xml") && !currentFiles.has(name))
      .map((name) => fs.unlink(path.join(OUT_DIR, name)).catch(() => {}))
  );

  await Promise.all(
    chunks.map((chunk) => writeSitemapChunk(path.join(OUT_DIR, chunk.fileName), chunk.rows))
  );

  const indexEntries = chunks.map((chunk) => ({
    loc: canonicalizeSeoUrl(`${siteUrl}/sitemap/${chunk.fileName}`, siteUrl),
    lastmod: chunk.lastmod
  }));
  await writeSitemapIndex(siteUrl, indexEntries);

  const allLocs = [
    ...staticEntries.map((p) => canonicalizeSeoUrl(p.loc, siteUrl)),
    ...pages.map((row) => canonicalizeSeoUrl(row.canonicalUrl || `${siteUrl}/${row.slug}`, siteUrl))
  ];
  const occupiedHubPaths = new Set(
    staticEntries
      .map((entry) => String(entry.path || ""))
      .filter((hubPath) => /^\/(department|qualification|state|topic)\//i.test(hubPath))
      .map((hubPath) => hubPath.toLowerCase())
  );
  const validation = validateSitemapCoverage({
    locs: allLocs,
    topicCategories,
    baseUrl: siteUrl,
    occupiedHubPaths
  });

  return {
    path: OUT_FILE,
    urlCount: staticRows.length + jobRows.length,
    validation
  };
}

/**
 * Create sitemap.xml when missing (or empty). Safe if DB is down — logs and skips.
 * @param {import("mysql2/promise").Pool} db
 */
async function sitemapFileNeedsRebuild() {
  try {
    const xml = await fs.readFile(OUT_FILE, "utf8");
    if (!xml || xml.length < 50) return true;
    const expected = getSitemapBaseUrl();
    if (!expected) return false;
    if (/https?:\/\/(?:www\.)?example\.com/i.test(xml)) return true;
    if (!xml.includes(expected)) return true;
    return false;
  } catch {
    return true;
  }
}

async function ensureSitemapExists(db) {
  try {
    const needsRebuild = await sitemapFileNeedsRebuild();
    if (!needsRebuild) {
      return { skipped: true, path: OUT_FILE };
    }
  } catch {
    // create
  }

  try {
    await db.query("SELECT 1");
    const result = await writeSitemapFile(db);
    logger.info("Sitemap created at startup", { path: result.path, urlCount: result.urlCount });
    return { skipped: false, ...result };
  } catch (e) {
    logger.warn("Sitemap not generated at startup (DB or IO)", { message: e.message });
    return { skipped: false, error: e.message };
  }
}

module.exports = {
  OUT_DIR,
  OUT_FILE,
  staticPaths,
  writeSitemapFile,
  ensureSitemapExists,
  sitemapFileNeedsRebuild,
  validateSitemapCoverage,
  toIsoDate,
  recruitmentLastmod,
  isPublicSitemapPage,
  canonicalJobSlug,
  loadPublicSitemapPages,
  resolveStaticLastmod,
  newestIsoDate,
  readPublicHtml,
  atomicWriteFile,
  CHUNK_SIZE,
  MAX_SITEMAP_BYTES
};
