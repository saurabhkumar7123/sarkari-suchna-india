"use strict";

/**
 * Decide whether a generated public HTML file belongs in the sitemap.
 * Uses the same robots/canonical signals Google would see after serve-time
 * canonical rewriting. Does not fetch the live URL.
 */

const { canonicalizeSeoUrl } = require("../../utils/baseUrl");

function readRobotsContent(html) {
  const match =
    String(html || "").match(/<meta\b[^>]*\bname=["']robots["'][^>]*\bcontent=["']([^"']*)["'][^>]*>/i) ||
    String(html || "").match(/<meta\b[^>]*\bcontent=["']([^"']*)["'][^>]*\bname=["']robots["'][^>]*>/i);
  return match ? String(match[1] || "").trim() : "";
}

function readCanonicalHref(html) {
  const match =
    String(html || "").match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']([^"']*)["'][^>]*>/i) ||
    String(html || "").match(/<link\b[^>]*\bhref=["']([^"']*)["'][^>]*\brel=["']canonical["'][^>]*>/i);
  return match ? String(match[1] || "").trim() : "";
}

function isNoindexRobots(robots) {
  return /\bnoindex\b/i.test(String(robots || ""));
}

function expectedCanonicalUrl(slug, baseUrl) {
  const clean = String(slug || "")
    .trim()
    .replace(/^\/+/, "")
    .replace(/\.html$/i, "");
  if (!clean) return "";
  return canonicalizeSeoUrl(`${String(baseUrl || "").replace(/\/+$/, "")}/${clean}`, baseUrl);
}

function pathKey(url, baseUrl) {
  const canonical = canonicalizeSeoUrl(url, baseUrl);
  if (!canonical) return "";
  try {
    const parsed = new URL(canonical);
    const path = parsed.pathname.replace(/\/+$/, "") || "/";
    return path.toLowerCase();
  } catch {
    return "";
  }
}

function isAbsoluteHttpUrl(value) {
  return /^https?:\/\/[^\s]+$/i.test(String(value || "").trim());
}

/**
 * @param {{ html?: string, slug: string, baseUrl: string }} input
 * @returns {{ indexable: boolean, reason: string, canonicalUrl: string, robots: string }}
 */
function inspectHtmlForSitemap(input = {}) {
  const slug = String(input.slug || "").trim();
  const baseUrl = String(input.baseUrl || "").trim();
  const html = String(input.html || "");
  const expected = expectedCanonicalUrl(slug, baseUrl);
  const robots = readRobotsContent(html);

  if (!expected || !isAbsoluteHttpUrl(expected)) {
    return { indexable: false, reason: "invalid_canonical", canonicalUrl: expected, robots };
  }
  if (isNoindexRobots(robots)) {
    return { indexable: false, reason: "noindex", canonicalUrl: expected, robots };
  }

  const rawCanonical = readCanonicalHref(html);
  if (rawCanonical) {
    if (!isAbsoluteHttpUrl(rawCanonical) && !rawCanonical.startsWith("/")) {
      return { indexable: false, reason: "invalid_canonical", canonicalUrl: expected, robots };
    }
    const resolved = canonicalizeSeoUrl(rawCanonical, baseUrl);
    if (!resolved || !isAbsoluteHttpUrl(resolved)) {
      return { indexable: false, reason: "invalid_canonical", canonicalUrl: expected, robots };
    }
    if (pathKey(resolved, baseUrl) !== pathKey(expected, baseUrl)) {
      return { indexable: false, reason: "canonical_mismatch", canonicalUrl: resolved, robots };
    }
  }

  return { indexable: true, reason: "indexable", canonicalUrl: expected, robots };
}

function extractJobPostingNode(html) {
  const blocks = String(html || "").match(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) || [];
  for (const block of blocks) {
    const jsonText = block.replace(/^<script\b[^>]*>/i, "").replace(/<\/script>$/i, "").trim();
    if (!jsonText) continue;
    try {
      const parsed = JSON.parse(jsonText);
      const nodes = [];
      if (parsed && Array.isArray(parsed["@graph"])) nodes.push(...parsed["@graph"]);
      else if (Array.isArray(parsed)) nodes.push(...parsed);
      else if (parsed && typeof parsed === "object") nodes.push(parsed);
      const posting = nodes.find((node) => {
        const type = node && node["@type"];
        if (Array.isArray(type)) return type.includes("JobPosting");
        return type === "JobPosting";
      });
      if (posting) return posting;
    } catch {
      // Invalid JSON-LD is not eligible.
    }
  }
  return null;
}

function isValidJobPosting(node) {
  if (!node || typeof node !== "object") return false;
  const title = String(node.title || "").trim();
  const description = String(node.description || "").trim();
  const datePosted = String(node.datePosted || "").trim();
  const org = node.hiringOrganization;
  const orgName =
    org && typeof org === "object" ? String(org.name || "").trim() : String(org || "").trim();
  return Boolean(title && description && datePosted && orgName);
}

/**
 * Google Indexing API eligibility for this site: public JobPosting pages only.
 * BroadcastEvent is unused here.
 */
function inspectIndexingApiEligibility(input = {}) {
  const sitemap = inspectHtmlForSitemap(input);
  if (!sitemap.indexable) {
    return { eligible: false, reason: sitemap.reason, canonicalUrl: sitemap.canonicalUrl, jobPosting: null };
  }
  const jobPosting = extractJobPostingNode(input.html);
  if (!jobPosting) {
    return { eligible: false, reason: "missing_jobposting", canonicalUrl: sitemap.canonicalUrl, jobPosting: null };
  }
  if (!isValidJobPosting(jobPosting)) {
    return { eligible: false, reason: "invalid_jobposting", canonicalUrl: sitemap.canonicalUrl, jobPosting };
  }
  return { eligible: true, reason: "eligible_jobposting", canonicalUrl: sitemap.canonicalUrl, jobPosting };
}

module.exports = {
  readRobotsContent,
  readCanonicalHref,
  isNoindexRobots,
  expectedCanonicalUrl,
  inspectHtmlForSitemap,
  extractJobPostingNode,
  isValidJobPosting,
  inspectIndexingApiEligibility
};
