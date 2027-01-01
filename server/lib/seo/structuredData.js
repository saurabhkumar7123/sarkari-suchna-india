"use strict";

const { bannerOrgName } = require("../highlightBanner");
const { getBoardHub } = require("../boardHubs");
const { parseBreadcrumbTrail } = require("../breadcrumb");
const { ALLOWED_JOB_STATES, normalizeStateSlug } = require("../structuredFields");
const { stateLabel } = require("./vacancySeo");

const SITE_NAME = "Sarkari Suchna India";
const SITE_LOGO_PATH = "/assets/image/logo/logo.svg";

const LISTING_PATHS = new Set([
  "/latest-job",
  "/result",
  "/admit-card",
  "/answer-key",
  "/document",
  "/syllabus",
  "/admission",
  "/categories",
  "/departments",
  "/qualifications",
  "/states",
  "/search"
]);

const STATIC_PATHS = new Set([
  "/privacy-policy",
  "/privacy",
  "/terms-and-conditions",
  "/terms",
  "/disclaimer",
  "/disclaimer-policy",
  "/content-policy",
  "/contact-us",
  "/contact",
  "/about-us",
  "/about",
  "/tools",
  "/tools/age-calculator",
  "/tools/image-resizer"
]);

const OFFICIAL_ORG_NAMES = Object.freeze({
  ssc: "Staff Selection Commission",
  "staff selection commission": "Staff Selection Commission",
  upsc: "Union Public Service Commission",
  "union public service commission": "Union Public Service Commission",
  rrb: "Railway Recruitment Board",
  railway: "Railway Recruitment Board",
  "railway recruitment board": "Railway Recruitment Board",
  upsssc: "Uttar Pradesh Subordinate Services Selection Commission",
  "uttar pradesh subordinate services selection commission":
    "Uttar Pradesh Subordinate Services Selection Commission",
  ibps: "Institute of Banking Personnel Selection",
  "up police": "Uttar Pradesh Police",
  crpf: "Central Reserve Police Force",
  bsf: "Border Security Force",
  cisf: "Central Industrial Security Force",
  itbp: "Indo-Tibetan Border Police",
  "indian air force": "Indian Air Force",
  "indian army": "Indian Army",
  "indian navy": "Indian Navy",
  army: "Indian Army",
  ctet: "Central Board of Secondary Education",
  "high court": "High Court",
  upessc: "Uttar Pradesh Education Service Selection Commission",
  "uttar pradesh education service selection commission":
    "Uttar Pradesh Education Service Selection Commission",
  uptet: "Uttar Pradesh Education Service Selection Commission",
  "up-tet": "Uttar Pradesh Education Service Selection Commission",
  mppsc: "Madhya Pradesh Public Service Commission",
  "madhya pradesh public service commission": "Madhya Pradesh Public Service Commission"
});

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

const MONTH_INDEX = Object.freeze({
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12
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
    .replace(/\s+/g, " ")
    .trim();
}

function escapeJsonLd(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function jsonLdScript(data) {
  return `<script type="application/ld+json">${escapeJsonLd(data)}</script>`;
}

function stripJsonLd(html) {
  return String(html || "").replace(
    /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi,
    ""
  );
}

function normalizePath(pathname) {
  const raw = String(pathname || "/").split("?")[0].split("#")[0];
  if (!raw || raw === "/") return "/";
  return raw.replace(/\/+$/, "") || "/";
}

function absolutize(baseUrl, href) {
  const value = String(href || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  const base = String(baseUrl || "").replace(/\/+$/, "");
  if (!base) return value.startsWith("/") ? value : `/${value}`;
  if (value.startsWith("/")) return `${base}${value}`;
  return `${base}/${value.replace(/^\/+/, "")}`;
}

function readTitle(html) {
  const match = String(html || "").match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return match ? cleanText(match[1]) : "";
}

function readMetaDescription(html) {
  const named = String(html || "").match(
    /<meta\b[^>]*\bname=["']description["'][^>]*\bcontent=["']([^"']*)["'][^>]*>/i
  ) || String(html || "").match(
    /<meta\b[^>]*\bcontent=["']([^"']*)["'][^>]*\bname=["']description["'][^>]*>/i
  );
  return named ? cleanText(named[1]) : "";
}

function readCanonical(html) {
  const match = String(html || "").match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']([^"']+)["'][^>]*>/i)
    || String(html || "").match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']canonical["'][^>]*>/i);
  return match ? String(match[1]).trim() : "";
}

function readH1(html) {
  const match = String(html || "").match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  return match ? cleanText(match[1]) : "";
}

function pageName(html) {
  const h1 = readH1(html);
  if (h1) return h1;
  return readTitle(html).replace(/\s+\|\s+Sarkari Suchna India$/i, "").trim();
}

function pageUrl(html, baseUrl, pathname) {
  const canonical = readCanonical(html);
  if (canonical) return absolutize(baseUrl, canonical);
  const path = normalizePath(pathname);
  return absolutize(baseUrl, path === "/" ? "/" : path);
}

function isSiteOrganizationName(name) {
  return /sarkari\s*suchna(\s*india)?/i.test(String(name || ""));
}

function officialOrganizationName(value) {
  const raw = cleanText(value);
  if (!raw || isSiteOrganizationName(raw)) return "";
  if (/^official notification$/i.test(raw) || raw === "-" || raw === "—") return "";
  const key = raw.toLowerCase();
  if (STATE_ONLY_ORG_NAMES.has(key)) return "";
  if (OFFICIAL_ORG_NAMES[key]) return OFFICIAL_ORG_NAMES[key];
  const hub = getBoardHub(key);
  if (hub && OFFICIAL_ORG_NAMES[hub.slug]) return OFFICIAL_ORG_NAMES[hub.slug];
  if (hub && hub.label && OFFICIAL_ORG_NAMES[String(hub.label).toLowerCase()]) {
    return OFFICIAL_ORG_NAMES[String(hub.label).toLowerCase()];
  }
  if (hub) return "";
  return raw;
}

function extractLabeledValue(text, labels) {
  const src = String(text || "");
  for (const label of labels) {
    const re = new RegExp(`${label}\\s*[:\\-]\\s*([^\\n\\r<]+)`, "i");
    const match = src.match(re);
    if (match && match[1]) {
      const value = cleanText(match[1]);
      if (value) return value;
    }
  }
  return "";
}

function parseFlexibleDateToIso(value) {
  const raw = cleanText(value);
  if (!raw) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const named = raw.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (named && MONTH_INDEX[named[2].toLowerCase()]) {
    const dd = Number(named[1]);
    const mm = MONTH_INDEX[named[2].toLowerCase()];
    const yyyy = Number(named[3]);
    const dn = new Date(Date.UTC(yyyy, mm - 1, dd));
    return dn.getUTCDate() === dd && dn.getUTCMonth() === mm - 1 ? dn.toISOString().slice(0, 10) : "";
  }
  const dotted = raw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (dotted) {
    const dd = Number(dotted[1]);
    const mm = Number(dotted[2]);
    const yyyy = Number(dotted[3]);
    const dn = new Date(Date.UTC(yyyy, mm - 1, dd));
    if (dn.getUTCDate() === dd && dn.getUTCMonth() === mm - 1) return dn.toISOString().slice(0, 10);
  }
  return "";
}

function extractDateFromHtml(html, labels) {
  const src = String(html || "");
  for (const label of labels) {
    const re = new RegExp(
      `${label}\\s*:?\\s*</(?:span|dt)>\\s*<(?:span|dd|time|data)[^>]*class="[^"]*date-value[^"]*"[^>]*>([\\s\\S]*?)</(?:span|dd|time|data)>`,
      "i"
    );
    const match = src.match(re);
    if (match && match[1]) {
      const iso = parseFlexibleDateToIso(match[1]);
      if (iso) return iso;
    }
  }
  return parseFlexibleDateToIso(extractLabeledValue(cleanText(src), labels));
}

function classifyVacancyKind({ title, slug, status, html }) {
  const blob = `${status || ""} ${title || ""} ${slug || ""} ${readH1(html) || ""}`.toLowerCase();
  if (/answer[\s-]?key/.test(blob)) return "answer_key";
  if (/admit[\s-]?card/.test(blob)) return "admit_card";
  if (/exam[\s-]?city/.test(blob)) return "exam_city";
  if (/\bresults?\b/.test(blob)) return "result";
  if (/\bsyllabus\b/.test(blob)) return "syllabus";
  if (/\badmission\b/.test(blob)) return "admission";
  if (/\bdocument\b/.test(blob) && !/recruitment|online form|vacancy/.test(blob)) return "document";
  const statusKey = String(status || "").trim().toLowerCase();
  if (["latest job", "new form", "new", "form", "recruitment"].includes(statusKey)) return "recruitment";
  if (/recruitment|online form|vacancy|apply online|bharti/.test(blob)) return "recruitment";
  return "update";
}

function isGenuineRecruitmentVacancy(input) {
  const kind = classifyVacancyKind(input);
  return !["answer_key", "admit_card", "exam_city", "result", "syllabus", "admission", "document"].includes(kind);
}

function extractOrganizationFromProse(text) {
  const match = String(text || "").match(
    /\b([A-Z][A-Za-z0-9&.'()/ -]{1,80}?)\s*,?\s+has released\b/
  );
  return match ? cleanText(match[1]) : "";
}

function resolveHiringOrganization({ title, category, text, department, html }) {
  const htmlText = cleanText(html || "");
  const combined = `${text || ""}\n${htmlText}`;
  const candidates = [
    department,
    extractLabeledValue(combined, [
      "Hiring Organization",
      "Recruiting Organization",
      "Organization",
      "Organisation",
      "Department",
      "Board",
      "Commission"
    ]),
    extractOrganizationFromProse(text || htmlText),
    extractHtmlBadge(html, "highlight-banner-org-badge"),
    bannerOrgName(title, category, ""),
    bannerOrgName(title, category, text || "")
  ];
  for (const candidate of candidates) {
    const official = officialOrganizationName(candidate);
    if (official) return official;
  }
  return "";
}

function extractHtmlBadge(html, className) {
  const re = new RegExp(`class="[^"]*${className}[^"]*"[^>]*>([\\s\\S]*?)<`, "i");
  const match = String(html || "").match(re);
  return match ? cleanText(match[1]) : "";
}

function canonicalAddressRegion(value) {
  const raw = cleanText(value);
  if (!raw) return "";
  const slug = normalizeStateSlug(raw) || raw.toLowerCase();
  if (!ALLOWED_JOB_STATES.has(slug)) return "";
  if (slug === "central" || slug === "other" || slug === "all india" || slug === "multiple states") return "";
  return stateLabel(slug) || "";
}

function extractState({ text, state, html }) {
  const fromArg = canonicalAddressRegion(state);
  if (fromArg) return fromArg;
  const labeled =
    extractLabeledValue(`${text || ""}\n${cleanText(html || "")}`, ["State"]) ||
    extractHtmlDateValue(html, ["State"]);
  return canonicalAddressRegion(labeled);
}

function extractHtmlDateValue(html, labels) {
  const src = String(html || "");
  for (const label of labels) {
    const re = new RegExp(
      `${label}\\s*:?\\s*</(?:span|dt)>\\s*<(?:span|dd|time|data)[^>]*class="[^"]*date-value[^"]*"[^>]*>([\\s\\S]*?)</(?:span|dd|time|data)>`,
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

function extractAdvertisementIdentifier({ advertisementNo, html, text }) {
  const candidates = [
    advertisementNo,
    extractHtmlAdvtValue(html),
    extractLabeledValue(`${text || ""}\n${cleanText(html || "")}`, [
      "Advertisement No",
      "Advertisement Number",
      "Advt No",
      "Advt. No"
    ])
  ];
  for (const candidate of candidates) {
    const value = cleanText(candidate);
    if (!value || value === "-" || value === "—" || /^n\/?a$/i.test(value)) continue;
    if (!/\d/.test(value)) continue;
    return value;
  }
  return "";
}

function extractHtmlAdvtValue(html) {
  const match = String(html || "").match(
    /<span class="advt-value"(?![^>]*advt-value--posts)[^>]*>([\s\S]*?)<\/span>/i
  );
  return match ? cleanText(match[1]) : "";
}

function extractPostDateFromHtml(html) {
  const match = String(html || "").match(
    /<span class="meta-label">[^<]*Post Date<\/span>\s*<span class="meta-value">([\s\S]*?)<\/span>/i
  );
  if (!match) return "";
  const raw = cleanText(match[1]).split("|")[0].trim();
  return parseFlexibleDateToIso(raw);
}

function extractVisibleFaqs(html) {
  const scope = mainContentHtml(html);
  const faqs = [];
  const itemRe = /<div class="faq-item">([\s\S]*?)<\/div>/gi;
  let item;
  while ((item = itemRe.exec(scope)) !== null) {
    const block = item[1];
    const questionMatch =
      block.match(/class="faq-q"[^>]*>([\s\S]*?)<\/(?:p|h2|h3|h4)>/i) ||
      block.match(/<p>\s*<strong>([\s\S]*?)<\/strong>\s*<\/p>/i);
    const answerMatch =
      block.match(/class="faq-a"[^>]*>([\s\S]*?)<\/p>/i) ||
      block.match(/<p>\s*(A:[\s\S]*?)<\/p>/i);
    const question = cleanText(questionMatch ? questionMatch[1] : "").replace(/^Q:\s*/i, "");
    const answer = cleanText(answerMatch ? answerMatch[1] : "").replace(/^A:\s*/i, "");
    if (question && answer) {
      faqs.push({ question, answer });
    }
  }
  return faqs;
}

function buildFaqPageNode(url, faqs) {
  if (!Array.isArray(faqs) || !faqs.length) return null;
  return {
    "@type": "FAQPage",
    "@id": `${url}#faq`,
    mainEntity: faqs.map((faq) => ({
      "@type": "Question",
      name: faq.question,
      acceptedAnswer: {
        "@type": "Answer",
        text: faq.answer
      }
    }))
  };
}

function siteEntityIds(baseUrl) {
  const origin = String(baseUrl || "").replace(/\/+$/, "") || "";
  return {
    origin,
    homeUrl: origin ? `${origin}/` : "/",
    orgId: origin ? `${origin}/#organization` : "#organization",
    siteId: origin ? `${origin}/#website` : "#website"
  };
}

function organizationNode(baseUrl) {
  const ids = siteEntityIds(baseUrl);
  return {
    "@type": "Organization",
    "@id": ids.orgId,
    name: SITE_NAME,
    url: ids.homeUrl,
    logo: absolutize(ids.origin, SITE_LOGO_PATH)
  };
}

function websiteNode(baseUrl) {
  const ids = siteEntityIds(baseUrl);
  return {
    "@type": "WebSite",
    "@id": ids.siteId,
    name: SITE_NAME,
    url: ids.homeUrl,
    publisher: { "@id": ids.orgId },
    potentialAction: {
      "@type": "SearchAction",
      target: `${ids.origin || ""}/search?q={search_term_string}`,
      "query-input": "required name=search_term_string"
    }
  };
}

function withSiteGraph(baseUrl, nodes) {
  return [organizationNode(baseUrl), websiteNode(baseUrl), ...(nodes || [])];
}

function buildBreadcrumbList(baseUrl, crumbs) {
  const items = (crumbs || [])
    .filter((crumb) => crumb && crumb.name)
    .map((crumb, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: crumb.name,
      item: absolutize(baseUrl, crumb.path || crumb.item || "/")
    }));
  if (items.length < 2) return null;
  return {
    "@type": "BreadcrumbList",
    itemListElement: items
  };
}

function extractVisibleBreadcrumb(html, baseUrl, fallbackName, fallbackPath) {
  const nav =
    String(html || "").match(/<nav\b[^>]*(?:class="[^"]*breadcrumb[^"]*"|aria-label="Breadcrumb")[^>]*>([\s\S]*?)<\/nav>/i) ||
    String(html || "").match(/<nav\b[^>]*class="[^"]*legal-breadcrumb[^"]*"[^>]*>([\s\S]*?)<\/nav>/i);
  const crumbs = [];
  if (nav) {
    const parsed = parseBreadcrumbTrail(nav[0]);
    parsed.forEach((crumb, index) => {
      const isLast = index === parsed.length - 1;
      crumbs.push({
        name: crumb.name,
        path: crumb.href || (isLast ? fallbackPath : "/")
      });
    });
  }
  if (!crumbs.length) {
    crumbs.push({ name: "Home", path: "/" });
    if (fallbackName) crumbs.push({ name: fallbackName, path: fallbackPath });
  } else if (!/^home$/i.test(crumbs[0].name)) {
    crumbs.unshift({ name: "Home", path: "/" });
  } else {
    crumbs[0] = { name: "Home", path: crumbs[0].path || "/" };
  }
  if (crumbs.length === 1 && fallbackName) {
    crumbs.push({ name: fallbackName, path: fallbackPath });
  }
  return buildBreadcrumbList(baseUrl, crumbs);
}

function mainContentHtml(html) {
  const source = String(html || "");
  const main = source.match(/<main\b[\s\S]*?<\/main>/i);
  if (main) return main[0];
  const container = source.match(
    /<div class="main-container[\s\S]*?(?=<div id="footer"|<footer\b|$)/i
  );
  return container ? container[0] : source;
}

function collectListItems(html, baseUrl) {
  const scope = mainContentHtml(html);
  const items = [];
  const seen = new Set();
  const patterns = [
    /<ul class="job-list">([\s\S]*?)<\/ul>/gi,
    /<a\b[^>]*class="[^"]*categories-browse__item[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi,
    /<a\b[^>]*href="([^"]+)"[^>]*class="[^"]*categories-browse__item[^"]*"[^>]*>([\s\S]*?)<\/a>/gi,
    /<h2\b[^>]*>\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  ];

  const pushItem = (href, name) => {
    const url = absolutize(baseUrl, href);
    const label = cleanText(name);
    if (!url || !label || href === "#" || seen.has(url)) return;
    if (/^javascript:/i.test(href)) return;
    seen.add(url);
    items.push({ url, name: label });
  };

  let jobListMatch;
  const jobListRe = patterns[0];
  while ((jobListMatch = jobListRe.exec(scope)) !== null) {
    const anchorRe = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let anchor;
    while ((anchor = anchorRe.exec(jobListMatch[1])) !== null) {
      pushItem(anchor[1], anchor[2]);
    }
  }

  for (const pattern of patterns.slice(1)) {
    let match;
    while ((match = pattern.exec(scope)) !== null) {
      pushItem(match[1], match[2]);
    }
  }

  return items;
}

function buildHomepageGraph(baseUrl) {
  return {
    "@context": "https://schema.org",
    "@graph": [organizationNode(baseUrl), websiteNode(baseUrl)]
  };
}

function hasVisibleBreadcrumb(html) {
  return /<nav\b[^>]*(?:class="[^"]*(?:breadcrumb|legal-breadcrumb)[^"]*"|aria-label="Breadcrumb")[^>]*>/i.test(
    String(html || "")
  );
}

function buildListingGraph({ html, baseUrl, pathname }) {
  const url = pageUrl(html, baseUrl, pathname);
  const name = pageName(html) || readTitle(html);
  const description = readMetaDescription(html);
  const items = collectListItems(html, baseUrl);
  const listId = `${url}#itemlist`;
  const ids = siteEntityIds(baseUrl);
  const nodes = [
    {
      "@type": "CollectionPage",
      "@id": url,
      name,
      description,
      url,
      isPartOf: { "@id": ids.siteId },
      publisher: { "@id": ids.orgId },
      mainEntity: { "@id": listId }
    },
    {
      "@type": "ItemList",
      "@id": listId,
      name,
      numberOfItems: items.length,
      itemListElement: items.map((item, index) => ({
        "@type": "ListItem",
        position: index + 1,
        url: item.url,
        name: item.name
      }))
    }
  ];
  if (hasVisibleBreadcrumb(html)) {
    const crumbs = extractVisibleBreadcrumb(html, baseUrl, name, normalizePath(pathname) || url);
    if (crumbs) nodes.push(crumbs);
  }
  return {
    "@context": "https://schema.org",
    "@graph": withSiteGraph(baseUrl, nodes)
  };
}

function buildStaticGraph({ html, baseUrl, pathname }) {
  const url = pageUrl(html, baseUrl, pathname);
  const name = pageName(html) || readTitle(html);
  const description = readMetaDescription(html);
  const ids = siteEntityIds(baseUrl);
  const graph = [
    {
      "@type": "WebPage",
      "@id": url,
      name,
      description,
      url,
      isPartOf: { "@id": ids.siteId },
      publisher: { "@id": ids.orgId }
    }
  ];
  const crumbs = extractVisibleBreadcrumb(html, baseUrl, name, normalizePath(pathname) || url);
  if (crumbs) graph.push(crumbs);
  return {
    "@context": "https://schema.org",
    "@graph": withSiteGraph(baseUrl, graph)
  };
}

function buildJobPostingNode(opts) {
  const hiringOrganization = resolveHiringOrganization(opts);
  if (!hiringOrganization) return null;

  const title = cleanText(opts.title || opts.postName) || readH1(opts.html);
  if (!title) return null;
  const description = cleanText(opts.description || opts.metaDescription || "");
  const datePosted =
    parseFlexibleDateToIso(opts.datePosted) ||
    extractDateFromHtml(opts.html, [
      "Notification Date",
      "Online Apply Start Date",
      "Application Start Date",
      "Start Date"
    ]) ||
    parseFlexibleDateToIso(extractLabeledValue(opts.text, [
      "Notification Date",
      "Online Apply Start Date",
      "Application Start Date"
    ])) ||
    extractPostDateFromHtml(opts.html);

  const url = opts.url || pageUrl(opts.html, opts.baseUrl, opts.slug ? `/${opts.slug}` : "/");
  const node = {
    "@type": "JobPosting",
    title,
    description: description || title,
    hiringOrganization: {
      "@type": "Organization",
      name: hiringOrganization
    },
    url,
    jobLocation: {
      "@type": "Place",
      address: {
        "@type": "PostalAddress",
        addressCountry: "IN"
      }
    }
  };

  if (datePosted) node.datePosted = datePosted;

  const state = extractState(opts);
  if (state) node.jobLocation.address.addressRegion = state;

  const validThrough =
    parseFlexibleDateToIso(opts.validThrough) ||
    extractDateFromHtml(opts.html, ["Online Apply Last Date", "Last Date", "Application Last Date"]) ||
    parseFlexibleDateToIso(extractLabeledValue(opts.text, ["Online Apply Last Date", "Last Date", "Application Last Date"]));
  if (validThrough) node.validThrough = validThrough;

  const identifier = extractAdvertisementIdentifier(opts);
  if (identifier) {
    node.identifier = {
      "@type": "PropertyValue",
      name: hiringOrganization,
      value: identifier
    };
  }

  return node;
}

function buildVacancyGraph(opts) {
  const html = opts.html || "";
  const baseUrl = opts.baseUrl || "";
  const pathname = opts.pathname || (opts.slug ? `/${String(opts.slug).replace(/^\/+/, "")}` : "/");
  const url = opts.url || pageUrl(html, baseUrl, pathname);
  const name = cleanText(opts.title) || pageName(html) || readTitle(html);
  const description = cleanText(opts.description || opts.metaDescription) || readMetaDescription(html);
  const ids = siteEntityIds(baseUrl);
  const graph = [
    {
      "@type": "WebPage",
      "@id": url,
      name,
      description,
      url,
      isPartOf: { "@id": ids.siteId },
      publisher: { "@id": ids.orgId }
    }
  ];
  const crumbs = extractVisibleBreadcrumb(html, baseUrl, name, pathname);
  if (crumbs) graph.push(crumbs);

  if (
    isGenuineRecruitmentVacancy({
      title: opts.title || name,
      slug: opts.slug || pathname,
      status: opts.normalizedStatus || opts.status,
      html
    })
  ) {
    const posting = buildJobPostingNode({
      ...opts,
      title: opts.title || name,
      description,
      url,
      html,
      baseUrl
    });
    if (posting) graph.push(posting);
  }

  const faq = buildFaqPageNode(url, extractVisibleFaqs(html));
  if (faq) graph.push(faq);

  return {
    "@context": "https://schema.org",
    "@graph": withSiteGraph(baseUrl, graph)
  };
}

function classifyPublicPage(pathname, html) {
  const path = normalizePath(pathname);
  if (path === "/" || path === "/index.html") return "homepage";
  if (LISTING_PATHS.has(path) || /^\/(department|qualification|state|topic)\//i.test(path)) {
    return "listing";
  }
  if (STATIC_PATHS.has(path) || path.startsWith("/tools/")) return "static";
  if (/page-vacancy|job-container|class="job-title"/i.test(html)) {
    return "vacancy";
  }
  if (path === "/login") return "skip";
  return "static";
}

function buildPageStructuredData(
  html,
  { pathname = "/", baseUrl = "", department, state, advertisementNo, text, status, title } = {}
) {
  const kind = classifyPublicPage(pathname, html);
  if (kind === "skip") return null;
  if (kind === "homepage") return buildHomepageGraph(baseUrl);
  if (kind === "listing") return buildListingGraph({ html, baseUrl, pathname });
  if (kind === "vacancy") {
    return buildVacancyGraph({
      html,
      baseUrl,
      pathname,
      title: title || pageName(html),
      description: readMetaDescription(html),
      slug: normalizePath(pathname).replace(/^\//, ""),
      department,
      state,
      advertisementNo,
      text,
      status
    });
  }
  return buildStaticGraph({ html, baseUrl, pathname });
}

function applyStructuredDataToHtml(html, opts = {}) {
  const source = String(html || "");
  if (!/<\/head>/i.test(source)) return source;
  if (opts.statusCode === 404) return source;
  const pathname = normalizePath(opts.pathname || "/");
  if (pathname === "/login") return source;
  const data = buildPageStructuredData(source, {
    pathname,
    baseUrl: opts.baseUrl || "",
    department: opts.department,
    state: opts.state,
    advertisementNo: opts.advertisementNo,
    text: opts.text,
    status: opts.status,
    title: opts.title
  });
  if (!data) return source;
  const without = stripJsonLd(source);
  return without.replace(/<\/head>/i, `    ${jsonLdScript(data)}\n</head>`);
}

function buildVacancyStructuredData(opts) {
  return buildVacancyGraph(opts);
}

module.exports = {
  SITE_NAME,
  applyStructuredDataToHtml,
  buildPageStructuredData,
  buildVacancyStructuredData,
  buildJobPostingNode,
  classifyPublicPage,
  classifyVacancyKind,
  isGenuineRecruitmentVacancy,
  resolveHiringOrganization,
  jsonLdScript,
  stripJsonLd
};
