"use strict";

/**
 * Public robots.txt body. Shared by the live route and SEO diagnostics
 * so the audit reads the same rules the site serves.
 */

function buildRobotsTxt(siteUrl) {
  const origin = String(siteUrl || "").trim().replace(/\/+$/, "");
  const sitemapLine = origin ? `Sitemap: ${origin}/sitemap.xml` : "Sitemap: /sitemap.xml";
  return `User-agent: *
Allow: /
Disallow: /search?q=
Disallow: /login
Disallow: /generator
Disallow: /upload
Disallow: /admin/media
Disallow: /trash
Disallow: /dashboard
Disallow: /admin/
Disallow: /api/
Disallow: /job-admin

${sitemapLine}
`;
}

function parseRobotsRules(text) {
  const disallow = [];
  const allow = [];
  let sitemap = null;
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^(Allow|Disallow|Sitemap)\s*:\s*(.*)$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = String(match[2] || "").trim();
    if (key === "disallow" && value) disallow.push(value);
    if (key === "allow" && value) allow.push(value);
    if (key === "sitemap" && value) sitemap = value;
  }
  return { disallow, allow, sitemap };
}

/**
 * Longest matching Allow/Disallow prefix wins. A path is blocked only when
 * the winning rule is Disallow.
 */
function isPathBlockedByRobots(pathname, rules) {
  const path = String(pathname || "/");
  const candidates = [];
  for (const rule of rules?.disallow || []) {
    if (path.startsWith(rule)) candidates.push({ type: "disallow", rule, len: rule.length });
  }
  for (const rule of rules?.allow || []) {
    if (path.startsWith(rule)) candidates.push({ type: "allow", rule, len: rule.length });
  }
  if (!candidates.length) return false;
  candidates.sort((a, b) => b.len - a.len);
  return candidates[0].type === "disallow";
}

module.exports = {
  buildRobotsTxt,
  parseRobotsRules,
  isPathBlockedByRobots
};
