"use strict";

const path = require("path");
const db = require("../config/db");
const logger = require("../utils/logger");
const fileService = require("../services/file.service");
const {
  isPublicSitemapPage,
  canonicalJobSlug,
  readPublicHtml
} = require("./sitemapGenerator");

const TIME_ZONE = "Asia/Kolkata";
const FALLBACK_UPDATED_TEXT = "Updated: not available yet";
const BAR_PATTERN =
  /<!-- LIVE PORTAL freshness start -->[\s\S]*?<!-- LIVE PORTAL freshness end -->/;

let persistInFlight = null;

function toValidDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pagePublicTimestamp(row) {
  return toValidDate(row && (row.content_updated_at || row.created_at));
}

function formatIstDate(date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    day: "numeric",
    month: "short",
    year: "numeric"
  }).formatToParts(date);
  const day = (parts.find((part) => part.type === "day") || {}).value || "";
  const month = (parts.find((part) => part.type === "month") || {}).value || "";
  const year = (parts.find((part) => part.type === "year") || {}).value || "";
  return `${day} ${month} ${year}`.trim();
}

function formatIstTime(date) {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  })
    .format(date)
    .replace(/\s+/g, " ")
    .replace(/\bAM\b/g, "am")
    .replace(/\bPM\b/g, "pm")
    .trim();
}

function formatUpdatedLabel(date) {
  if (!date) return FALLBACK_UPDATED_TEXT;
  return `Updated: ${formatIstDate(date)}, ${formatIstTime(date)}`;
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildLivePortalBarHtml(updatedAt) {
  const date = toValidDate(updatedAt);
  const label = formatUpdatedLabel(date);
  const iso = date ? date.toISOString() : "";
  const datetimeAttr = iso ? ` datetime="${escapeHtml(iso)}"` : "";
  return `<!-- LIVE PORTAL freshness start -->
<div class="live-portal-bar" data-live-portal-bar role="status" aria-live="polite">
  <div class="live-portal-bar__left">
    <span class="live-portal-bar__dot" aria-hidden="true"></span>
    <strong class="live-portal-bar__label">LIVE PORTAL</strong>
  </div>
  <time class="live-portal-bar__updated" data-live-portal-updated${datetimeAttr}>${escapeHtml(label)}</time>
</div>
<!-- LIVE PORTAL freshness end -->`;
}

function injectLivePortalBar(html, barHtml) {
  const source = String(html || "");
  const bar = String(barHtml || "").trim();
  if (!bar) return source;
  if (BAR_PATTERN.test(source)) {
    return source.replace(BAR_PATTERN, bar);
  }
  if (/<div id="header"><\/div>/.test(source)) {
    return source.replace(
      /<div id="header"><\/div>/,
      `<div id="header"></div>\n\n${bar}`
    );
  }
  return source;
}

async function loadLatestPublicContentTimestamp() {
  const [rows] = await db.query(
    `SELECT id, slug, status, deleted, recruitment_id, created_at, content_updated_at
     FROM pages
     WHERE deleted = 0`
  );

  let latest = null;
  for (const row of rows || []) {
    if (!isPublicSitemapPage(row)) continue;
    const slug = canonicalJobSlug(row.slug);
    const html = await readPublicHtml(slug);
    if (!html) continue;
    const stamp = pagePublicTimestamp(row);
    if (!stamp) continue;
    if (!latest || stamp.getTime() > latest.getTime()) latest = stamp;
  }
  return latest;
}

async function resolveLivePortalBarHtml() {
  try {
    const latest = await loadLatestPublicContentTimestamp();
    return {
      latest,
      html: buildLivePortalBarHtml(latest)
    };
  } catch (err) {
    logger.warn("live portal freshness lookup failed", {
      message: err && err.message ? err.message : String(err)
    });
    return {
      latest: null,
      html: buildLivePortalBarHtml(null)
    };
  }
}

async function persistHomepageFreshnessHtml(generatedDir) {
  if (persistInFlight) return persistInFlight;
  persistInFlight = (async () => {
    const indexPath = path.join(generatedDir, "static", "index.html");
    const { html: barHtml } = await resolveLivePortalBarHtml();
    const source = await fileService.readFile(indexPath, "utf8");
    const next = injectLivePortalBar(source, barHtml);
    if (next !== source) {
      await fileService.writeFile(indexPath, next, "utf8");
    }
    return barHtml;
  })()
    .catch((err) => {
      logger.warn("homepage freshness HTML persist failed", {
        message: err && err.message ? err.message : String(err)
      });
      return null;
    })
    .finally(() => {
      persistInFlight = null;
    });
  return persistInFlight;
}

async function applyLivePortalBarToHomepageHtml(html, generatedDir) {
  const { html: barHtml } = await resolveLivePortalBarHtml();
  persistHomepageFreshnessHtml(generatedDir).catch(() => {});
  return injectLivePortalBar(html, barHtml);
}

module.exports = {
  TIME_ZONE,
  FALLBACK_UPDATED_TEXT,
  formatIstDate,
  formatIstTime,
  formatUpdatedLabel,
  buildLivePortalBarHtml,
  injectLivePortalBar,
  loadLatestPublicContentTimestamp,
  resolveLivePortalBarHtml,
  persistHomepageFreshnessHtml,
  applyLivePortalBarToHomepageHtml
};
