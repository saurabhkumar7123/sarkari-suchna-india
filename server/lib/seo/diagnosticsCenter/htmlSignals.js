"use strict";

function stripTags(value) {
  return String(value || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function matchAll(re, text) {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  const copy = new RegExp(re.source, flags);
  const out = [];
  let match;
  while ((match = copy.exec(text)) !== null) {
    out.push(match);
    if (match.index === copy.lastIndex) copy.lastIndex += 1;
  }
  return out;
}

function attr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const match = String(tag || "").match(re);
  if (!match) return null;
  return match[1] != null ? match[1] : match[2];
}

function metaByName(html, name) {
  const tags = matchAll(/<meta\b[^>]*>/gi, html);
  const wanted = String(name || "").toLowerCase();
  for (const tag of tags) {
    const n = attr(tag[0], "name");
    if (n && n.toLowerCase() === wanted) return attr(tag[0], "content") || "";
  }
  return null;
}

function flattenJsonLd(node, bucket) {
  if (!node) return;
  if (Array.isArray(node)) {
    node.forEach((item) => flattenJsonLd(item, bucket));
    return;
  }
  if (typeof node !== "object") return;
  bucket.push(node);
  if (Array.isArray(node["@graph"])) flattenJsonLd(node["@graph"], bucket);
}

function typesOf(node) {
  const raw = node && node["@type"];
  if (Array.isArray(raw)) return raw.map((item) => String(item));
  if (raw) return [String(raw)];
  return [];
}

function extractJsonLd(html) {
  const nodes = [];
  const blocks = matchAll(
    /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
    html
  );
  let invalidBlocks = 0;
  for (const block of blocks) {
    try {
      flattenJsonLd(JSON.parse(block[1]), nodes);
    } catch {
      invalidBlocks += 1;
    }
  }
  return { nodes, invalidBlocks, types: [...new Set(nodes.flatMap(typesOf))] };
}

function extractHtmlSignals(html) {
  const source = String(html || "");
  const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const canonicalTag = (source.match(/<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*>/i) || [])[0] || "";
  const h1 = matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, source).map((item) => stripTags(item[1]));
  const h2 = matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, source).map((item) => stripTags(item[1]));
  const images = matchAll(/<img\b[^>]*>/gi, source).map((item) => {
    const tag = item[0];
    return {
      alt: attr(tag, "alt"),
      src: attr(tag, "src") || "",
      width: attr(tag, "width"),
      height: attr(tag, "height")
    };
  });
  const bodyText = stripTags(source);
  const jsonLd = extractJsonLd(source);
  return {
    hasDocument: /<html[\s>]/i.test(source) || /<title[\s>]/i.test(source),
    bytes: Buffer.byteLength(source),
    title: titleMatch ? stripTags(titleMatch[1]) : "",
    metaDescription: metaByName(source, "description"),
    robots: metaByName(source, "robots"),
    viewport: metaByName(source, "viewport"),
    canonical: canonicalTag ? attr(canonicalTag, "href") || "" : "",
    h1,
    h2,
    images,
    wordCount: bodyText ? bodyText.split(/\s+/).filter(Boolean).length : 0,
    jsonLd,
    hasBreadcrumbNav: /class\s*=\s*["'][^"']*breadcrumb/i.test(source),
    text: bodyText
  };
}

module.exports = {
  stripTags,
  attr,
  extractHtmlSignals,
  typesOf
};
