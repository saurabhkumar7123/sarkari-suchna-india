"use strict";

const { buildDynamicSectionsWithWarnings } = require("../../generator/builders/sectionBuilder");
const { extractAdvertisementNo } = require("./extractAdvertisementNo");
const { extractTotalPosts } = require("./extractTotalPosts");
const { escapeHtml, sanitizeUrl, safeUrlSegment } = require("./escapeHtml");
const { getBaseUrl } = require("./baseUrl");
const { renderBreadcrumbHtml } = require("../lib/breadcrumb");
const { buildHighlightBannerFields } = require("../lib/highlightBanner");
const { resolveTagLinkHref, createSlug: topicCreateSlug } = require("../lib/topicTags");
const { buildVacancyStructuredData } = require("../lib/seo/structuredData");
const {
  buildVacancySeoTitle,
  buildVacancyMetaDescription,
  extractVacancyFacts,
  renderVacancyHubLinksHtml,
  renderVacancyBreadcrumbHtml
} = require("../lib/seo/vacancySeo");

const MONTH_INDEX = Object.freeze({
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12
});

function createSlug(title) {
  return String(title || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function formatPostDate(value) {
  return new Date(value).toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "long",
    year: "numeric"
  });
}

function formatPostTime(value) {
  return new Date(value).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  });
}

function extractFieldFromText(text, label) {
  const src = String(text || "");
  if (!src) return "";
  const re = new RegExp(`${label}\\s*:\\s*([^\\n\\r]+)`, "i");
  const m = src.match(re);
  return m && m[1] ? String(m[1]).trim() : "";
}

function parseFlexibleDateToIso(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  // "30 November 2026": calendar date, not local midnight (new Date() shifts it in non-UTC zones).
  const named = raw.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (named && MONTH_INDEX[named[2].toLowerCase()]) {
    const [dd, mm, yyyy] = [Number(named[1]), MONTH_INDEX[named[2].toLowerCase()], Number(named[3])];
    const dn = new Date(Date.UTC(yyyy, mm - 1, dd));
    return dn.getUTCDate() === dd && dn.getUTCMonth() === mm - 1 ? dn.toISOString().slice(0, 10) : "";
  }
  const d = new Date(raw);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  const m = raw.match(/^(\d{1,2})[\/\- ](\d{1,2})[\/\- ](\d{4})$/);
  if (!m) return "";
  const dd = Number(m[1]);
  const mm = Number(m[2]);
  const yyyy = Number(m[3]);
  if (!dd || !mm || !yyyy) return "";
  const d2 = new Date(Date.UTC(yyyy, mm - 1, dd));
  if (Number.isNaN(d2.getTime())) return "";
  return d2.toISOString().slice(0, 10);
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `{{KEY}}` with optional internal whitespace (templates / hand edits). */
function placeholderRegexForKey(key) {
  return new RegExp(`\\{\\{\\s*${escapeRegExp(key)}\\s*\\}\\}`, "gi");
}

function applyTemplatePlaceholders(template, variables) {
  let html = String(template || "");
  const vars = variables && typeof variables === "object" ? variables : {};

  for (const [key, value] of Object.entries(vars)) {
    const safe = value == null || value === undefined ? "" : String(value);
    html = html.replace(placeholderRegexForKey(key), () => safe);
  }

  const titleFallback = vars.TITLE == null || vars.TITLE === undefined ? "" : String(vars.TITLE);
  const seoTitleRaw = vars.SEO_TITLE;
  const seoTitleFinal =
    seoTitleRaw != null && String(seoTitleRaw).trim().length > 0 ? String(seoTitleRaw).trim() : titleFallback;
  const rawPn = vars.POST_NAME;
  const postNameFinal =
    rawPn != null && String(rawPn).trim().length > 0 ? String(rawPn).trim() : titleFallback;
  const rawTp = vars.TOTAL_POSTS;
  const totalPostsFinal = rawTp == null || rawTp === undefined ? "" : String(rawTp);

  html = html.replace(placeholderRegexForKey("POST_NAME"), () => postNameFinal);
  html = html.replace(placeholderRegexForKey("TOTAL_POSTS"), () => totalPostsFinal);
  html = html.replace(placeholderRegexForKey("SEO_TITLE"), () => seoTitleFinal);

  return html;
}

/**
 * Ensures banner placeholders are gone (strict + whitespace-tolerant).
 * Call after applyTemplatePlaceholders on full page HTML.
 */
function assertJobBannerPlaceholdersResolved(html) {
  const h = String(html || "");
  if (/\{\{\s*POST_NAME\s*\}\}/i.test(h) || /\{\{\s*TOTAL_POSTS\s*\}\}/i.test(h)) {
    throw new Error("Placeholder not replaced: {{POST_NAME}} or {{TOTAL_POSTS}} still present");
  }
}

/**
 * @param {{
 *   title: string,
 *   text: string,
 *   slug: string,
 *   category?: string,
 *   normalizedStatus?: string,
 *   now?: Date,
 *   postName?: string | null,
 *   totalPosts?: string | null,
 *   advertisementNo?: string | null,
 *   department?: string | null,
 *   state?: string | null,
 *   qualification?: string | null
 * }} opts
 */
function buildJobTemplateVariables(opts) {
  const {
    title,
    text,
    slug,
    category = "general",
    normalizedStatus = "general",
    now = new Date(),
    postName = null,
    totalPosts = null,
    advertisementNo = null,
    department = null,
    state = null,
    qualification = null
  } = opts;

  let dynamicSections;
  let dynamicSectionsBeforeBanner;
  let dynamicSectionsAfterBanner;
  let parserWarnings = [];
  try {
    const parsed = buildDynamicSectionsWithWarnings(String(text || ""));
    dynamicSections = parsed.html;
    dynamicSectionsBeforeBanner = parsed.htmlBeforeBanner ?? parsed.html;
    dynamicSectionsAfterBanner = parsed.htmlAfterBanner ?? "";
    parserWarnings = Array.isArray(parsed.warnings) ? parsed.warnings : [];
  } catch {
    // Failed parsing must never treat user/admin input as trusted HTML.
    const escaped = escapeHtml(String(text || ""));
    dynamicSections = escaped ? `<pre class="parse-fallback">${escaped}</pre>` : "";
    dynamicSectionsBeforeBanner = dynamicSections;
    dynamicSectionsAfterBanner = "";
    parserWarnings = [];
  }

  const categoryTrim = String(category || "")
    .trim()
    .replace(/\s+/g, " ");
  const tag = categoryTrim;
  const tagSlug = tag ? topicCreateSlug(tag) : "";
  const titleTrim = String(title || "").trim();
  const postNameTrim = String(postName ?? "").trim();
  const postNameForTemplate = postNameTrim.length > 0 ? postNameTrim : titleTrim;
  const lastDateRaw =
    extractFieldFromText(String(text || ""), "Last Date") ||
    extractFieldFromText(String(text || ""), "Online Apply Last Date") ||
    extractFieldFromText(String(text || ""), "Application Last Date");
  const seoBaseTitle = titleTrim || postNameForTemplate || "Job";
  const stateRaw = String(state || "").trim() || extractFieldFromText(String(text || ""), "State");
  const departmentRaw =
    String(department || "").trim() || extractFieldFromText(String(text || ""), "Department");
  const qualificationRaw =
    String(qualification || "").trim() || extractFieldFromText(String(text || ""), "Qualification");
  const lastDateIso = parseFlexibleDateToIso(lastDateRaw);
  const explicitAdvt = String(advertisementNo ?? "").trim();
  const extractedAdvt = extractAdvertisementNo(String(text || ""));
  const advertisementNoRaw =
    explicitAdvt.length > 0 ? explicitAdvt.replace(/\s+/g, " ") : extractedAdvt;
  const advertisementNoForTemplate = /^(?:|-|—|–|n\/?a|na|nil)$/i.test(String(advertisementNoRaw || "").trim())
    ? ""
    : advertisementNoRaw;
  const explicitTotal = String(totalPosts ?? "").trim();
  const extractedTotal = extractTotalPosts(String(text || ""));
  const totalPostsForTemplate =
    explicitTotal.length > 0 ? explicitTotal.replace(/\s+/g, " ") : extractedTotal == null ? "" : String(extractedTotal);
  const vacancyFacts = extractVacancyFacts({
    text: String(text || ""),
    html: dynamicSections,
    totalPosts: totalPostsForTemplate,
    advertisementNo: advertisementNoForTemplate,
    department: departmentRaw,
    state: stateRaw,
    qualification: qualificationRaw
  });
  const seoTitle = buildVacancySeoTitle({ title: seoBaseTitle }) || seoBaseTitle;
  const metaDescriptionRaw = buildVacancyMetaDescription({
    title: seoBaseTitle,
    html: dynamicSections,
    text: String(text || ""),
    facts: vacancyFacts
  });
  const metaDescription = metaDescriptionRaw;

  const bannerFields = buildHighlightBannerFields({
    title: titleTrim,
    text: String(text || ""),
    category: String(category || ""),
    normalizedStatus: String(normalizedStatus || ""),
    postName: postNameForTemplate,
    totalPosts: totalPostsForTemplate,
    advertisementNo: advertisementNoForTemplate
  });

  const slugClean = String(slug || "")
    .trim()
    .replace(/\.html$/i, "");

  const slugForUrls = slugClean ? safeUrlSegment(slugClean) : "";
  const tagSlugForUrls = tagSlug ? safeUrlSegment(tagSlug) || "" : "";
  const tagHref = tag ? resolveTagLinkHref(categoryTrim, tagSlugForUrls) : "";
  const tagMetaHidden = tag && tagHref ? "" : " hidden";
  const tagLinkHtml =
    tag && tagHref
      ? `<a href="${escapeHtml(tagHref)}" class="tag-link meta-tag">${escapeHtml(tag)}</a>`
      : "";
  const baseUrl = getBaseUrl().replace(/\/+$/, "");
  const canonicalPath = sanitizeUrl(slugForUrls ? `/${slugForUrls}` : "/");
  const canonicalUrl = `${baseUrl}${canonicalPath}`;
  const displayTitle = titleTrim || seoBaseTitle;
  const breadcrumbHtml =
    renderVacancyBreadcrumbHtml({ title: displayTitle, department: departmentRaw }) ||
    renderBreadcrumbHtml(displayTitle);
  const hubLinksHtml = renderVacancyHubLinksHtml({
    department: departmentRaw,
    state: stateRaw,
    qualification: qualificationRaw
  });
  const structuredData = buildVacancyStructuredData({
    title: displayTitle,
    postName: postNameForTemplate,
    description: metaDescriptionRaw,
    text: String(text || ""),
    slug: slugForUrls,
    category: categoryTrim,
    normalizedStatus: String(normalizedStatus || ""),
    department: departmentRaw,
    state: stateRaw,
    advertisementNo: advertisementNoForTemplate,
    validThrough: lastDateIso,
    baseUrl,
    url: canonicalUrl,
    pathname: canonicalPath,
    html: `${breadcrumbHtml}\n${dynamicSections}`
  });
  const jobPosting = (structuredData["@graph"] || []).find((node) => node && node["@type"] === "JobPosting") || null;

  const SEO_TITLE = escapeHtml(seoTitle);
  console.log("SEO_TITLE:", SEO_TITLE);

  return {
    /** Escaped for HTML text/attributes — do not double-escape {{DYNAMIC_SECTIONS}} (already HTML). */
    TITLE: escapeHtml(displayTitle),
    BREADCRUMB: breadcrumbHtml,
    HUB_LINKS: hubLinksHtml,
    SEO_TITLE,
    /** Display: explicit post name, else page title (never raw {{POST_NAME}}). */
    POST_NAME: escapeHtml(postNameForTemplate),
    DYNAMIC_SECTIONS: dynamicSections,
    DYNAMIC_SECTIONS_BEFORE_BANNER: dynamicSectionsBeforeBanner,
    DYNAMIC_SECTIONS_AFTER_BANNER: dynamicSectionsAfterBanner,
    POST_DATE: formatPostDate(now),
    POST_DATE_ISO: parseFlexibleDateToIso(formatPostDate(now)) || "",
    POST_TIME: formatPostTime(now),
    TAG: escapeHtml(tag),
    TAG_SLUG: tagSlugForUrls,
    TAG_HREF: tagHref,
    TAG_LINK_HTML: tagLinkHtml,
    TAG_META_HIDDEN: tagMetaHidden,
    ADVERTISEMENT_NO: escapeHtml(advertisementNoForTemplate),
    ADVT_BOX_HIDDEN: advertisementNoForTemplate ? "" : " hidden",
    CANONICAL_URL: canonicalUrl,
    META_DESCRIPTION: escapeHtml(metaDescription),
    BASE_URL: escapeHtml(baseUrl),
    SLUG: slugForUrls || "page",
    TOTAL_POSTS: escapeHtml(bannerFields.TOTAL_POSTS_FORMATTED || totalPostsForTemplate),
    BANNER_STATUS_BADGE: escapeHtml(bannerFields.BANNER_STATUS_BADGE),
    BANNER_ORG: escapeHtml(bannerFields.BANNER_ORG),
    BANNER_TITLE_SHORT: escapeHtml(bannerFields.BANNER_TITLE_SHORT),
    BANNER_ACTION: escapeHtml(bannerFields.BANNER_ACTION),
    BANNER_FACT: escapeHtml(bannerFields.BANNER_FACT),
    BANNER_ADVT_DISPLAY: escapeHtml(bannerFields.BANNER_ADVT_DISPLAY),
    BANNER_THEME_CLASS: escapeHtml(bannerFields.BANNER_THEME_CLASS),
    JOBPOSTING_SCHEMA: jobPosting ? JSON.stringify(jobPosting).replace(/</g, "\\u003c") : "",
    STRUCTURED_DATA_SCHEMA: JSON.stringify(structuredData).replace(/</g, "\\u003c"),
    PARSER_WARNINGS: parserWarnings
  };
}

module.exports = {
  applyTemplatePlaceholders,
  assertJobBannerPlaceholdersResolved,
  buildJobTemplateVariables,
  createSlug
};
