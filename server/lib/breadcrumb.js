"use strict";

const BREADCRUMB_HOME_LABEL = "Home";
const BREADCRUMB_CSS_VERSION = 6;
const SITE_HOME_ICON = "🏠";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodeHtmlEntities(value) {
  return String(value ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/**
 * Standard site breadcrumb: 🏠 Home / [Page Title]
 * @param {string} pageTitle
 * @returns {string}
 */
function renderBreadcrumbHtml(pageTitle) {
  const title = String(pageTitle || "").trim();
  if (!title) return "";
  return renderBreadcrumbTrailHtml([{ name: BREADCRUMB_HOME_LABEL, href: "/" }, { name: title }]);
}

/**
 * @param {Array<{ name: string, href?: string }>} crumbs
 * @returns {string}
 */
function renderBreadcrumbTrailHtml(crumbs) {
  const items = (Array.isArray(crumbs) ? crumbs : [])
    .map((crumb) => ({
      name: String((crumb && crumb.name) || "").trim(),
      href: crumb && crumb.href ? String(crumb.href).trim() : ""
    }))
    .filter((crumb) => crumb.name);
  if (items.length < 2) return "";

  const parts = items.map((crumb, index) => {
    const isLast = index === items.length - 1;
    if (isLast || !crumb.href) {
      return `<span class="breadcrumb__current" aria-current="page">${escapeHtml(crumb.name)}</span>`;
    }
    if (index === 0) {
      return `<a href="${escapeHtml(crumb.href)}" class="breadcrumb__home"><span class="breadcrumb__icon" aria-hidden="true">${SITE_HOME_ICON}</span> ${escapeHtml(crumb.name)}</a>`;
    }
    return `<a href="${escapeHtml(crumb.href)}" class="breadcrumb__link">${escapeHtml(crumb.name)}</a>`;
  });

  return `<nav class="breadcrumb" aria-label="Breadcrumb">${parts.join('<span class="breadcrumb__sep" aria-hidden="true"> / </span>')}</nav>`;
}

function parseBreadcrumbTrail(navHtml) {
  const source = String(navHtml || "");
  const crumbs = [];
  const tokenRe =
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>|<span\b[^>]*(?:class="[^"]*breadcrumb__current[^"]*"|aria-current=["']page["'])[^>]*>([\s\S]*?)<\/span>/gi;
  let match;
  while ((match = tokenRe.exec(source)) !== null) {
    if (match[1] != null) {
      const name = decodeHtmlEntities(match[2])
        .replace(/<[^>]+>/g, " ")
        .replace(/🏠/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (name) crumbs.push({ name, href: match[1] });
    } else if (match[3] != null) {
      const name = decodeHtmlEntities(match[3])
        .replace(/<[^>]+>/g, " ")
        .replace(/🏠/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (name) crumbs.push({ name });
    }
  }
  return crumbs;
}

/**
 * Upgrade legacy breadcrumbs in saved HTML (Sarkari Suchna India → Home).
 * @param {string} html
 * @returns {string}
 */
function normalizeBreadcrumbInHtml(html) {
  let out = String(html || "");
  if (!out.includes('class="breadcrumb"')) return out;

  const currentMatch = out.match(
    /<span class="breadcrumb__current"[^>]*aria-current="page"[^>]*>([\s\S]*?)<\/span>/i
  ) || out.match(/<span class="breadcrumb__current"[^>]*>([\s\S]*?)<\/span>/i);

  if (!currentMatch) return out;

  const title = decodeHtmlEntities(currentMatch[1]).replace(/<[^>]+>/g, "").trim();
  if (!title) return out;

  const navMatch = out.match(/<nav class="breadcrumb"[\s\S]*?<\/nav>/i);
  const existing = navMatch ? parseBreadcrumbTrail(navMatch[0]) : [];
  const trail = existing.length >= 2
    ? existing.map((crumb, index) => {
        if (index === 0) return { name: BREADCRUMB_HOME_LABEL, href: "/" };
        if (index === existing.length - 1) return { name: title };
        return crumb.href ? { name: crumb.name, href: crumb.href } : { name: crumb.name };
      })
    : [{ name: BREADCRUMB_HOME_LABEL, href: "/" }, { name: title }];
  const breadcrumb = renderBreadcrumbTrailHtml(trail);
  const replaced = out.replace(/<nav class="breadcrumb"[\s\S]*?<\/nav>/i, breadcrumb);
  if (replaced === out) return out;

  out = replaced;
  out = out.replace(
    /\/css\/components\/breadcrumb\.css\?v=\d+/g,
    `/css/components/breadcrumb.css?v=${BREADCRUMB_CSS_VERSION}`
  );
  return out;
}

module.exports = {
  BREADCRUMB_HOME_LABEL,
  BREADCRUMB_CSS_VERSION,
  SITE_HOME_ICON,
  escapeHtml,
  decodeHtmlEntities,
  renderBreadcrumbHtml,
  renderBreadcrumbTrailHtml,
  parseBreadcrumbTrail,
  normalizeBreadcrumbInHtml
};
