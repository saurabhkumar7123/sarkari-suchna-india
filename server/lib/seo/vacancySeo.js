"use strict";

const { getBoardHub, isBoardSlug, normalizeBoardSlug } = require("../boardHubs");
const {
  ALLOWED_JOB_QUALIFICATIONS,
  ALLOWED_JOB_STATES,
  normalizeDepartmentSlug,
  normalizeStateSlug
} = require("../structuredFields");
const {
  buildDepartmentPath,
  buildQualificationPath,
  buildStatePath
} = require("../taxonomySlugs");
const { renderBreadcrumbTrailHtml } = require("../breadcrumb");
const { bannerOrgName } = require("../highlightBanner");

const SITE_SUFFIX = " | Sarkari Suchna India";

const QUALIFICATION_LABELS = Object.freeze({
  "10th": "10th",
  "12th": "12th",
  iti: "ITI",
  diploma: "Diploma",
  graduation: "Graduation",
  "post graduation": "Post Graduation",
  phd: "PhD"
});

const STATE_LABELS = Object.freeze({
  central: "Central",
  "uttar pradesh": "Uttar Pradesh",
  bihar: "Bihar",
  "madhya pradesh": "Madhya Pradesh",
  rajasthan: "Rajasthan",
  other: "Other",
  delhi: "Delhi",
  uttarakhand: "Uttarakhand",
  gujarat: "Gujarat"
});

function cleanText(value) {
  return String(value || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isVacancyHtml(html) {
  return /page-vacancy|job-container|class="job-title"/i.test(String(html || ""));
}

function readH1(html) {
  const match = String(html || "").match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  return match ? cleanText(match[1]) : "";
}

function recruitmentNameFromTitle(title) {
  return cleanText(title).replace(/\s+\|\s+Sarkari Suchna India$/i, "").trim();
}

function buildVacancySeoTitle({ title } = {}) {
  const recruitmentName = recruitmentNameFromTitle(title);
  if (!recruitmentName) return "";
  return recruitmentName.length <= 58 ? `${recruitmentName}${SITE_SUFFIX}` : recruitmentName;
}

function extractHtmlLabeledValue(html, labels) {
  const src = String(html || "");
  for (const label of labels) {
    const re = new RegExp(
      `${label}\\s*:?\\s*</(?:span|dt)>\\s*<(?:span|dd|time|data)[^>]*class="[^"]*(?:date-value|advt-value)[^"]*"[^>]*>([\\s\\S]*?)</(?:span|dd|time|data)>`,
      "i"
    );
    const match = src.match(re);
    if (match && match[1]) {
      const value = cleanText(match[1]);
      if (value) return value;
    }
  }
  return "";
}

function extractTextLabeledValue(text, labels) {
  const src = String(text || "");
  for (const label of labels) {
    const match = src.match(new RegExp(`${label}\\s*[:\\-]\\s*([^\\n\\r<]+)`, "i"));
    if (match && match[1]) {
      const value = cleanText(match[1]);
      if (value) return value;
    }
  }
  return "";
}

function usableFact(value) {
  const text = cleanText(value);
  if (!text || text === "-" || text === "—" || /^n\/?a$/i.test(text)) return "";
  return text;
}

const STATE_ONLY_ORG_NAMES = new Set([
  "uttar pradesh",
  "madhya pradesh",
  "bihar",
  "rajasthan",
  "delhi",
  "uttarakhand",
  "gujarat",
  "central",
  "other"
]);

function usableOrganization(value) {
  const text = usableFact(value);
  if (!text) return "";
  if (STATE_ONLY_ORG_NAMES.has(text.toLowerCase())) return "";
  return text;
}

function extractVacancyFacts({ html, text, title, totalPosts, advertisementNo, department, state, qualification } = {}) {
  const sourceHtml = String(html || "");
  const sourceText = String(text || "");
  const orgBadge = sourceHtml.match(
    /class="[^"]*highlight-banner-org-badge[^"]*"[^>]*>([\s\S]*?)</i
  );
  const postsFromHtml = sourceHtml.match(/advt-value--posts[^>]*>([\s\S]*?)</i);
  const lastDate =
    usableFact(extractHtmlLabeledValue(sourceHtml, ["Online Apply Last Date", "Last Date", "Application Last Date"])) ||
    usableFact(extractTextLabeledValue(sourceText, ["Online Apply Last Date", "Last Date", "Application Last Date"]));
  const posts =
    usableFact(totalPosts) ||
    usableFact(postsFromHtml ? postsFromHtml[1] : "") ||
    usableFact(extractTextLabeledValue(sourceText, ["Total Posts", "Total Post", "Vacancy"]));
  const pageTitle = title || readH1(sourceHtml);
  const organization =
    usableOrganization(bannerOrgName(pageTitle, "", "")) ||
    usableOrganization(orgBadge ? orgBadge[1] : "") ||
    usableOrganization(extractTextLabeledValue(sourceText, ["Organization", "Organisation", "Department", "Board"])) ||
    usableOrganization(bannerOrgName(pageTitle, "", sourceText));
  const advt =
    usableFact(advertisementNo) ||
    usableFact(extractHtmlLabeledValue(sourceHtml, ["Advertisement No"])) ||
    usableFact(extractTextLabeledValue(sourceText, ["Advertisement No", "Advt No", "Advt. No"]));

  return {
    organization,
    totalPosts: posts,
    lastDate,
    advertisementNo: advt && /\d/.test(advt) ? advt : "",
    department: usableFact(department),
    state: usableFact(state),
    qualification: usableFact(qualification)
  };
}

function buildVacancyMetaDescription({ title, html, text, facts } = {}) {
  const recruitmentName = recruitmentNameFromTitle(title) || readH1(html);
  if (!recruitmentName) return "";
  const rawFacts = facts || extractVacancyFacts({ html, text, title });
  const data = {
    organization:
      usableOrganization(rawFacts.organization) ||
      usableOrganization(bannerOrgName(title || recruitmentName, "", "")) ||
      usableOrganization(bannerOrgName(title || recruitmentName, "", text || "")),
    totalPosts: cleanText(rawFacts.totalPosts),
    lastDate: cleanText(rawFacts.lastDate),
    advertisementNo: cleanText(rawFacts.advertisementNo),
    department: cleanText(rawFacts.department),
    state: cleanText(rawFacts.state),
    qualification: cleanText(rawFacts.qualification)
  };
  const parts = [recruitmentName];
  if (data.organization && !recruitmentName.toLowerCase().includes(data.organization.toLowerCase())) {
    parts.push(`${data.organization} recruitment`);
  }
  if (data.totalPosts) parts.push(`${data.totalPosts} posts`);
  if (data.qualification) {
    const label = QUALIFICATION_LABELS[String(data.qualification).toLowerCase()] || data.qualification;
    parts.push(`${label} qualification`);
  }
  if (data.lastDate) parts.push(`last date ${data.lastDate}`);
  let description = `${parts.join(". ")}. Check eligibility, vacancy details and important links.`;
  if (description.length > 160) {
    description = `${parts.join(". ")}.`;
  }
  if (description.length > 160) {
    description = `${recruitmentName}. Check eligibility, vacancy details and important links.`;
  }
  return description;
}

function qualificationLabel(slug) {
  const key = String(slug || "").trim().toLowerCase();
  return QUALIFICATION_LABELS[key] || "";
}

function stateLabel(slug) {
  const key = normalizeStateSlug(slug) || String(slug || "").trim().toLowerCase();
  return STATE_LABELS[key] || "";
}

function resolveDepartmentHub(department) {
  const slug = normalizeDepartmentSlug(department) || normalizeBoardSlug(department);
  if (!slug || !isBoardSlug(slug)) return null;
  const hub = getBoardHub(slug);
  if (!hub) return null;
  return {
    slug: hub.slug,
    label: hub.h1 || `${hub.label} Jobs`,
    href: buildDepartmentPath(hub.slug)
  };
}

function resolveQualificationHub(qualification) {
  const slug = String(qualification || "").trim().toLowerCase();
  if (!slug || !ALLOWED_JOB_QUALIFICATIONS.has(slug)) return null;
  const label = qualificationLabel(slug);
  if (!label) return null;
  return {
    slug,
    label: `${label} Jobs`,
    href: buildQualificationPath(slug)
  };
}

function resolveStateHub(state) {
  const slug = normalizeStateSlug(state);
  if (!slug || !ALLOWED_JOB_STATES.has(slug)) return null;
  const label = stateLabel(slug);
  if (!label) return null;
  return {
    slug,
    label: `${label} Jobs`,
    href: buildStatePath(slug)
  };
}

function renderVacancyHubLinksHtml({ department, state, qualification } = {}) {
  const links = [resolveDepartmentHub(department), resolveStateHub(state), resolveQualificationHub(qualification)].filter(
    Boolean
  );
  if (!links.length) return "";
  const items = links
    .map((link) => `<a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>`)
    .join("");
  return `<nav class="vacancy-hub-links" aria-label="Related job categories">${items}</nav>`;
}

function renderVacancyBreadcrumbHtml({ title, department } = {}) {
  const current = cleanText(title);
  if (!current) return "";
  const crumbs = [{ name: "Home", href: "/" }];
  const hub = resolveDepartmentHub(department);
  if (hub) crumbs.push({ name: hub.label, href: hub.href });
  crumbs.push({ name: current });
  return renderBreadcrumbTrailHtml(crumbs);
}

function replaceTagContent(html, pattern, replacement) {
  return pattern.test(html) ? html.replace(pattern, replacement) : html;
}

function applyVacancySeoToHtml(html, opts = {}) {
  let out = String(html || "");
  if (!isVacancyHtml(out)) return out;

  const h1 = readH1(out);
  const title = h1 || recruitmentNameFromTitle(opts.title);
  if (!title) return out;

  const facts = extractVacancyFacts({
    html: out,
    text: opts.text,
    title,
    totalPosts: opts.totalPosts,
    advertisementNo: opts.advertisementNo,
    department: opts.department,
    state: opts.state,
    qualification: opts.qualification
  });
  const seoTitle = buildVacancySeoTitle({ title });
  const description = buildVacancyMetaDescription({
    title,
    html: out,
    text: opts.text,
    facts
  });

  if (seoTitle) {
    out = replaceTagContent(out, /<title\b[^>]*>[\s\S]*?<\/title>/i, `<title>${escapeHtml(seoTitle)}</title>`);
  }
  if (description) {
    if (/<meta\b[^>]*\bname=["']description["'][^>]*>/i.test(out)) {
      out = out.replace(
        /<meta\b[^>]*\bname=["']description["'][^>]*>/i,
        `<meta name="description" content="${escapeHtml(description)}">`
      );
    } else {
      out = out.replace(/<\/head>/i, `  <meta name="description" content="${escapeHtml(description)}">\n</head>`);
    }
  }

  const breadcrumb = renderVacancyBreadcrumbHtml({ title, department: opts.department });
  if (breadcrumb && /<nav class="breadcrumb"[\s\S]*?<\/nav>/i.test(out)) {
    out = out.replace(/<nav class="breadcrumb"[\s\S]*?<\/nav>/i, breadcrumb);
  }

  const hubLinks = renderVacancyHubLinksHtml({
    department: opts.department,
    state: opts.state,
    qualification: opts.qualification
  });
  if (hubLinks) {
    if (/<nav class="vacancy-hub-links"[\s\S]*?<\/nav>/i.test(out)) {
      out = out.replace(/<nav class="vacancy-hub-links"[\s\S]*?<\/nav>/i, hubLinks);
    } else if (/<section class="job-title-section"[\s\S]*?<\/section>/i.test(out)) {
      out = out.replace(
        /(<section class="job-title-section"[\s\S]*?<\/section>)/i,
        `$1\n\n  ${hubLinks}`
      );
    }
  }

  return out;
}

module.exports = {
  isVacancyHtml,
  buildVacancySeoTitle,
  buildVacancyMetaDescription,
  extractVacancyFacts,
  renderVacancyHubLinksHtml,
  renderVacancyBreadcrumbHtml,
  applyVacancySeoToHtml,
  resolveDepartmentHub,
  resolveQualificationHub,
  resolveStateHub,
  qualificationLabel,
  stateLabel
};
