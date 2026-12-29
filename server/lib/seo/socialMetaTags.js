"use strict";

const { canonicalizeSeoUrl } = require("../../utils/baseUrl");

const DEFAULT_OG_IMAGE_PATH = "/assets/image/logo/favicon.png";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodeHtml(value) {
  return String(value ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function stripTags(value) {
  return decodeHtml(String(value ?? "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function absolutizeUrl(baseUrl, href) {
  const value = String(href || "").trim();
  if (!value) return "";
  return canonicalizeSeoUrl(value, baseUrl) || value;
}

function readTitle(html) {
  const match = String(html || "").match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return match ? stripTags(match[1]) : "";
}

function readMetaContent(html, attrName, attrValue) {
  const source = String(html || "");
  const patterns = [
    new RegExp(
      `<meta\\b[^>]*\\b${attrName}=["']${attrValue}["'][^>]*\\bcontent=["']([^"']*)["'][^>]*>`,
      "i"
    ),
    new RegExp(
      `<meta\\b[^>]*\\bcontent=["']([^"']*)["'][^>]*\\b${attrName}=["']${attrValue}["'][^>]*>`,
      "i"
    )
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (match) return decodeHtml(match[1]).trim();
  }
  return "";
}

function readCanonical(html) {
  const match = String(html || "").match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']([^"']*)["'][^>]*>/i)
    || String(html || "").match(/<link\b[^>]*\bhref=["']([^"']*)["'][^>]*\brel=["']canonical["'][^>]*>/i);
  return match ? decodeHtml(match[1]).trim() : "";
}

function hasMeta(html, attrName, attrValue) {
  const pattern = new RegExp(`<meta\\b[^>]*\\b${attrName}=["']${attrValue}["'][^>]*>`, "i");
  return pattern.test(String(html || ""));
}

function upsertNamedMeta(html, attrName, attrValue, content) {
  const source = String(html || "");
  const safe = escapeHtml(content);
  const existing = new RegExp(`<meta\\b[^>]*\\b${attrName}=["']${attrValue}["'][^>]*>`, "i");
  if (existing.test(source)) {
    return source.replace(existing, (tag) => {
      if (/\bcontent\s*=/.test(tag)) {
        return tag.replace(/\bcontent\s*=\s*(["'])[\s\S]*?\1/i, `content="${safe}"`);
      }
      return tag.replace(/\/?>$/, ` content="${safe}">`);
    });
  }
  return source.replace(
    /<\/head>/i,
    `  <meta ${attrName}="${attrValue}" content="${safe}">\n</head>`
  );
}

function insertMissingMeta(html, attrName, attrValue, content) {
  if (!content || hasMeta(html, attrName, attrValue)) return String(html || "");
  return String(html || "").replace(
    /<\/head>/i,
    `  <meta ${attrName}="${attrValue}" content="${escapeHtml(content)}">\n</head>`
  );
}

/**
 * Fill missing Open Graph and Twitter Card tags from the page title,
 * description, canonical URL and image. Open Graph and Twitter title
 * and description stay aligned with the current document title and
 * meta description.
 *
 * @param {string} html
 * @param {{ baseUrl?: string }} [opts]
 * @returns {string}
 */
function ensureSocialMetaTags(html, opts = {}) {
  let out = String(html || "");
  if (!/<\/head>/i.test(out)) return out;

  const baseUrl = String(opts.baseUrl || "").replace(/\/$/, "");
  const title = readTitle(out);
  const description = readMetaContent(out, "name", "description");
  const canonical = absolutizeUrl(baseUrl, readCanonical(out));
  const existingOgImage = readMetaContent(out, "property", "og:image");
  const ogImage = absolutizeUrl(
    baseUrl,
    existingOgImage || DEFAULT_OG_IMAGE_PATH
  );

  if (title) {
    out = upsertNamedMeta(out, "property", "og:title", title);
    out = upsertNamedMeta(out, "name", "twitter:title", title);
  }
  if (description) {
    out = upsertNamedMeta(out, "property", "og:description", description);
    out = upsertNamedMeta(out, "name", "twitter:description", description);
  }

  out = insertMissingMeta(out, "property", "og:type", "website");
  out = insertMissingMeta(out, "property", "og:site_name", "Sarkari Suchna India");
  if (canonical) {
    out = insertMissingMeta(out, "property", "og:url", canonical);
  }
  if (ogImage) {
    out = upsertNamedMeta(out, "property", "og:image", ogImage);
    const existingTwitterImage = readMetaContent(out, "name", "twitter:image");
    const twitterImage = absolutizeUrl(baseUrl, existingTwitterImage || ogImage);
    if (twitterImage) {
      if (existingTwitterImage) {
        out = upsertNamedMeta(out, "name", "twitter:image", twitterImage);
      } else {
        out = insertMissingMeta(out, "name", "twitter:image", twitterImage);
      }
    }
  }
  const twitterCard = /\/og\/job\//i.test(ogImage) ? "summary_large_image" : "summary";
  if (/\/og\/job\//i.test(ogImage)) {
    out = upsertNamedMeta(out, "name", "twitter:card", twitterCard);
  } else {
    out = insertMissingMeta(out, "name", "twitter:card", twitterCard);
  }

  return out;
}

module.exports = {
  ensureSocialMetaTags,
  DEFAULT_OG_IMAGE_PATH
};
