"use strict";

const { extractInternalHrefs } = require("../contentPipelineValidation");
const { findBrokenInternalLinks } = require("../seoDiagnostics");
const { extractHtmlSignals, typesOf } = require("./htmlSignals");
const { isPathBlockedByRobots, parseRobotsRules } = require("../robotsTxt");

const KIND_LABELS = Object.freeze({
  recruitment: "Recruitment",
  admit_card: "Admit Card",
  result: "Result",
  answer_key: "Answer Key",
  standalone: "Standalone Pages"
});

const RECRUITMENT_SECTIONS = Object.freeze([
  { id: "short_information", label: "Short Information", pattern: /short\s*info/i },
  { id: "important_dates", label: "Important Dates", pattern: /important\s*dates?/i },
  { id: "eligibility", label: "Eligibility", pattern: /eligibility|qualification/i },
  { id: "vacancy", label: "Vacancy", pattern: /vacancy|vacancies|post\s*details/i },
  { id: "selection_process", label: "Selection Process", pattern: /selection/i },
  { id: "application_process", label: "How to Apply", pattern: /how\s*to\s*apply|application|apply\s*online/i },
  { id: "important_links", label: "Important Links", pattern: /important\s*links?/i }
]);

function classifyPage(page = {}) {
  const blob = `${page.status || ""} ${page.category || ""} ${page.title || ""} ${page.slug || ""}`.toLowerCase();
  if (/answer[\s-]?key/.test(blob)) return "answer_key";
  if (/admit[\s-]?card/.test(blob)) return "admit_card";
  if (/\bresults?\b/.test(blob)) return "result";
  const status = String(page.status || "").trim().toLowerCase();
  if (["latest job", "new form", "new", "form", "recruitment"].includes(status) || page.recruitment_id) {
    return "recruitment";
  }
  if (/recruitment|online form|vacancy/.test(blob)) return "recruitment";
  return "standalone";
}

function check(fields) {
  return {
    id: fields.id,
    module: fields.module,
    severity: fields.severity,
    title: fields.title,
    explanation: fields.explanation,
    recommendedFix: fields.recommendedFix,
    evidence: fields.evidence == null ? "" : String(fields.evidence),
    source: fields.source || "published_html",
    measured: fields.measured !== false,
    page: fields.page || null
  };
}

function pageRef(page, kind) {
  return {
    slug: page.slug || "",
    title: page.title || "",
    kind
  };
}

function dateOnly(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const text = String(value).trim();
  const iso = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

function canonicalPath(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    if (/^https?:\/\//i.test(raw)) return new URL(raw).pathname.replace(/\/+$/, "") || "/";
  } catch {
    return "";
  }
  if (raw.startsWith("/")) return raw.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  return "";
}

function findJobPosting(nodes) {
  return (nodes || []).find((node) => typesOf(node).includes("JobPosting")) || null;
}

function analyzePage(input = {}) {
  const page = input.page && typeof input.page === "object" ? input.page : {};
  const kind = classifyPage(page);
  const ref = pageRef(page, kind);
  const signals = input.signals || extractHtmlSignals(input.html || "");
  const checks = [];
  const slug = String(page.slug || "").trim().replace(/\.html$/i, "");
  const expectedPath = slug ? `/${slug}` : "";
  const baseHost = input.baseHost ? String(input.baseHost).toLowerCase() : "";

  const title = signals.title || String(page.title || "").trim();
  const titleSource = signals.title ? "published_html" : "database";
  if (!title) {
    checks.push(
      check({
        id: "onpage_title",
        module: "on_page",
        severity: "critical",
        title: "Title is missing",
        explanation: "The published HTML has no title, and the page record has no title either.",
        recommendedFix: "Add a descriptive title in the page editor. This screen does not edit it for you.",
        evidence: "empty",
        source: titleSource,
        page: ref
      })
    );
  } else if (title.length < 15 || title.length > 65) {
    checks.push(
      check({
        id: "onpage_title",
        module: "on_page",
        severity: "warning",
        title: "Title length is outside the usual range",
        explanation: "Titles shorter than 15 or longer than 65 characters are harder to scan in search results.",
        recommendedFix: "Rewrite the title to about 15–65 characters, including the exam name and the update type.",
        evidence: `${title.length} characters`,
        source: titleSource,
        page: ref
      })
    );
  } else {
    checks.push(
      check({
        id: "onpage_title",
        module: "on_page",
        severity: "passed",
        title: "Title length looks usable",
        explanation: "The published title is present and within 15–65 characters.",
        recommendedFix: "No change suggested.",
        evidence: `${title.length} characters`,
        source: titleSource,
        page: ref
      })
    );
  }

  const description = signals.metaDescription;
  if (description == null || !String(description).trim()) {
    checks.push(
      check({
        id: "onpage_meta_description",
        module: "on_page",
        severity: "critical",
        title: "Meta description is missing",
        explanation: "The published HTML does not include a meta description.",
        recommendedFix: "Add a unique summary of about 50–160 characters when the page is next edited.",
        evidence: "missing",
        page: ref
      })
    );
  } else {
    const length = String(description).trim().length;
    checks.push(
      check({
        id: "onpage_meta_description",
        module: "on_page",
        severity: length >= 50 && length <= 160 ? "passed" : "warning",
        title: length >= 50 && length <= 160 ? "Meta description length looks usable" : "Meta description length is outside 50–160 characters",
        explanation: "Search results usually show a description in this range.",
        recommendedFix:
          length >= 50 && length <= 160
            ? "No change suggested."
            : "Adjust the description so it states the exam, the update, and what the reader can do next.",
        evidence: `${length} characters`,
        page: ref
      })
    );
  }

  if (!signals.h1.length) {
    checks.push(
      check({
        id: "onpage_h1",
        module: "on_page",
        severity: "critical",
        title: "H1 is missing",
        explanation: "The published HTML does not contain an H1.",
        recommendedFix: "Keep one H1 that matches the visible page title.",
        evidence: "0 H1",
        page: ref
      })
    );
  } else if (signals.h1.length > 1) {
    checks.push(
      check({
        id: "onpage_h1",
        module: "on_page",
        severity: "warning",
        title: "More than one H1",
        explanation: "Multiple H1 headings make the main topic of the page unclear.",
        recommendedFix: "Keep a single H1 and use H2 headings for sections.",
        evidence: `${signals.h1.length} H1 headings`,
        page: ref
      })
    );
  } else {
    checks.push(
      check({
        id: "onpage_h1",
        module: "on_page",
        severity: "passed",
        title: "One H1 is present",
        explanation: "The published HTML has a single H1.",
        recommendedFix: "No change suggested.",
        evidence: signals.h1[0].slice(0, 120),
        page: ref
      })
    );
  }

  checks.push(
    check({
      id: "onpage_headings",
      module: "on_page",
      severity: signals.h2.length ? "passed" : "warning",
      title: signals.h2.length ? "Section headings are present" : "No H2 section headings",
      explanation: signals.h2.length
        ? "H2 headings give the page a readable structure."
        : "Without H2 headings, sections are harder to scan.",
      recommendedFix: signals.h2.length ? "No change suggested." : "Add H2 headings for each major section.",
      evidence: `${signals.h2.length} H2 headings`,
      page: ref
    })
  );

  const missingAlt = signals.images.filter((image) => image.alt == null || !String(image.alt).trim());
  if (!signals.images.length) {
    checks.push(
      check({
        id: "onpage_image_alt",
        module: "on_page",
        severity: "passed",
        title: "No content images to describe",
        explanation: "The published HTML does not contain img tags.",
        recommendedFix: "When an image is added, give it alt text that describes it.",
        evidence: "0 images",
        page: ref
      })
    );
  } else if (missingAlt.length) {
    checks.push(
      check({
        id: "onpage_image_alt",
        module: "on_page",
        severity: "warning",
        title: "Images are missing alt text",
        explanation: "Alt text is missing on one or more images in the published HTML.",
        recommendedFix: "Add a short description to each informational image the next time the page is edited.",
        evidence: `${missingAlt.length} of ${signals.images.length} images`,
        page: ref
      })
    );
  } else {
    checks.push(
      check({
        id: "onpage_image_alt",
        module: "on_page",
        severity: "passed",
        title: "Images have alt text",
        explanation: "Every img tag in the published HTML has an alt attribute.",
        recommendedFix: "No change suggested.",
        evidence: `${signals.images.length} images`,
        page: ref
      })
    );
  }

  const slugOk = slug.length >= 3 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(slug);
  const slugLong = slug.length > 75;
  const slugHyphens = /--/.test(slug);
  checks.push(
    check({
      id: "onpage_url",
      module: "on_page",
      severity: !slugOk ? "critical" : slugLong || slugHyphens ? "warning" : "passed",
      title: !slugOk ? "URL slug is not a clean path" : slugLong || slugHyphens ? "URL slug is awkward" : "URL slug is clean",
      explanation: !slugOk
        ? "The slug should be lowercase words separated by single hyphens."
        : "A shorter slug with single hyphens is easier to read and share.",
      recommendedFix: !slugOk || slugLong || slugHyphens
        ? "Plan a cleaner slug only with a deliberate redirect. This screen will not change the URL."
        : "No change suggested.",
      evidence: slug || "missing",
      source: "database",
      page: ref
    })
  );

  const path = canonicalPath(signals.canonical);
  let canonicalHost = "";
  if (/^https?:\/\//i.test(signals.canonical)) {
    try {
      canonicalHost = new URL(signals.canonical).hostname.toLowerCase();
    } catch {
      canonicalHost = "";
    }
  }
  if (!signals.canonical) {
    checks.push(
      check({
        id: "technical_canonical",
        module: "technical",
        severity: "critical",
        title: "Canonical link is missing",
        explanation: "The published HTML has no rel=canonical link.",
        recommendedFix: "Publish the page again from the existing editor so the template can write the canonical URL. This screen will not write it.",
        evidence: "missing",
        page: ref
      })
    );
  } else if (expectedPath && path !== expectedPath) {
    checks.push(
      check({
        id: "technical_canonical",
        module: "technical",
        severity: "critical",
        title: "Canonical path does not match the page slug",
        explanation: "The canonical URL should point at this page's own path.",
        recommendedFix: "Correct the canonical in the page template on the next edit. This screen will not change it.",
        evidence: signals.canonical,
        page: ref
      })
    );
  } else if (baseHost && canonicalHost && canonicalHost !== baseHost) {
    checks.push(
      check({
        id: "technical_canonical",
        module: "technical",
        severity: "warning",
        title: "Canonical host does not match the site URL",
        explanation: "The path is correct, but the host differs from SITE_URL.",
        recommendedFix: "Confirm SITE_URL and regenerate the page from the existing editor when you intend to update the host.",
        evidence: signals.canonical,
        page: ref
      })
    );
  } else {
    checks.push(
      check({
        id: "technical_canonical",
        module: "technical",
        severity: "passed",
        title: "Canonical URL matches this page",
        explanation: "The canonical path matches the page slug.",
        recommendedFix: "No change suggested.",
        evidence: signals.canonical,
        page: ref
      })
    );
  }

  if (!signals.canonical) {
    checks.push(
      check({
        id: "technical_https",
        module: "technical",
        severity: "unavailable",
        title: "HTTPS was not evaluated",
        explanation: "There is no canonical URL to check for https.",
        recommendedFix: "Add a canonical URL first.",
        evidence: "not measured",
        measured: false,
        page: ref
      })
    );
  } else if (/^https:\/\//i.test(signals.canonical)) {
    checks.push(
      check({
        id: "technical_https",
        module: "technical",
        severity: "passed",
        title: "Canonical URL uses HTTPS",
        explanation: "The canonical link starts with https.",
        recommendedFix: "No change suggested.",
        evidence: "https",
        page: ref
      })
    );
  } else {
    checks.push(
      check({
        id: "technical_https",
        module: "technical",
        severity: "warning",
        title: "Canonical URL is not HTTPS",
        explanation: "The canonical link does not use https.",
        recommendedFix: "Serve the public site over HTTPS and point the canonical at that URL.",
        evidence: signals.canonical,
        page: ref
      })
    );
  }

  const robots = String(signals.robots || "");
  if (/noindex/i.test(robots)) {
    checks.push(
      check({
        id: "technical_noindex",
        module: "technical",
        severity: "critical",
        title: "Page is marked noindex",
        explanation: "A noindex robots meta tag tells search engines not to index this URL.",
        recommendedFix: "Remove noindex only if this page is meant to be public. This screen will not change the tag.",
        evidence: robots,
        page: ref
      })
    );
  } else {
    checks.push(
      check({
        id: "technical_noindex",
        module: "technical",
        severity: "passed",
        title: "No noindex meta tag",
        explanation: "The published HTML does not mark this page as noindex.",
        recommendedFix: "No change suggested.",
        evidence: robots || "not set",
        page: ref
      })
    );
  }

  const http = input.http || null;
  if (http && !http.measured) {
    checks.push(
      check({
        id: "technical_http_status",
        module: "technical",
        severity: "unavailable",
        title: "Live HTTP request did not complete",
        explanation: http.error || "The probe did not receive a response.",
        recommendedFix: "Confirm the public site is reachable, then run the probe again.",
        evidence: http.error || "not measured",
        source: "http_probe",
        measured: false,
        page: ref
      })
    );
  } else if (http && http.measured) {
    const status = Number(http.status) || 0;
    const redirect = status >= 300 && status < 400;
    checks.push(
      check({
        id: "technical_http_status",
        module: "technical",
        severity: status >= 200 && status < 300 ? "passed" : status >= 300 && status < 400 ? "warning" : "critical",
        title: redirect ? "Live URL redirects" : status >= 200 && status < 300 ? "Live URL responded successfully" : "Live URL returned an error status",
        explanation: "Status comes from one read-only GET that did not follow redirects.",
        recommendedFix:
          status >= 200 && status < 300
            ? "No change suggested."
            : "Inspect the server response. This screen will not add or change a redirect.",
        evidence: `HTTP ${status}`,
        source: "http_probe",
        page: ref
      })
    );
    checks.push(
      check({
        id: "technical_redirect",
        module: "technical",
        severity: redirect ? "warning" : "passed",
        title: redirect ? "Redirect response observed" : "No redirect on the first response",
        explanation: redirect
          ? "The first response was a redirect. The probe did not follow it."
          : "The first response was not a 3xx redirect.",
        recommendedFix: redirect
          ? "Review the Location header in the server config. This screen will not change redirects."
          : "No change suggested.",
        evidence: redirect ? http.location || `HTTP ${status}` : `HTTP ${status}`,
        source: "http_probe",
        page: ref
      })
    );
  }

  const blocked = input.robotsRules ? isPathBlockedByRobots(expectedPath || "/", input.robotsRules) : false;
  if (!input.robotsRules) {
    checks.push(
      check({
        id: "indexing_robots",
        module: "indexing",
        severity: "unavailable",
        title: "Robots rules were not available",
        explanation: "The robots.txt body was not provided for this scan.",
        recommendedFix: "Serve /robots.txt and run the scan again.",
        evidence: "not measured",
        source: "robots_txt",
        measured: false,
        page: ref
      })
    );
  } else if (blocked) {
    checks.push(
      check({
        id: "indexing_robots",
        module: "indexing",
        severity: "critical",
        title: "robots.txt blocks this path",
        explanation: "The longest matching robots rule for this path is Disallow.",
        recommendedFix: "Adjust robots.txt only if this page should be crawled. This screen will not edit robots.txt.",
        evidence: expectedPath,
        source: "robots_txt",
        page: ref
      })
    );
  } else {
    checks.push(
      check({
        id: "indexing_robots",
        module: "indexing",
        severity: "passed",
        title: "robots.txt allows this path",
        explanation: "No longer Disallow rule matches this page path.",
        recommendedFix: "No change suggested.",
        evidence: expectedPath || "/",
        source: "robots_txt",
        page: ref
      })
    );
  }

  if (!input.sitemap) {
    checks.push(
      check({
        id: "indexing_sitemap",
        module: "indexing",
        severity: "unavailable",
        title: "Sitemap file was not read",
        explanation: "Indexing in Google is not guessed. This check only looks for the URL in the sitemap files on disk.",
        recommendedFix: "Generate the sitemap with the existing sitemap command, then scan again.",
        evidence: "not measured",
        source: "sitemap_file",
        measured: false,
        page: ref
      })
    );
  } else {
    const listed = input.sitemap.has(expectedPath);
    checks.push(
      check({
        id: "indexing_sitemap",
        module: "indexing",
        severity: listed ? "passed" : "warning",
        title: listed ? "URL is listed in the sitemap" : "URL is missing from the sitemap files",
        explanation: listed
          ? "The path appears in a generated sitemap file. This is not a Google index confirmation."
          : "The path was not found in the sitemap files on disk. Google index status was not queried here.",
        recommendedFix: listed
          ? "No change suggested."
          : "Regenerate the sitemap from the existing sitemap tool when you want this URL included.",
        evidence: listed ? "listed" : "not listed",
        source: "sitemap_file",
        page: ref
      })
    );
  }

  const posting = findJobPosting(signals.jsonLd.nodes);
  const wantsJobPosting = kind !== "standalone";
  if (!wantsJobPosting) {
    checks.push(
      check({
        id: "schema_jobposting",
        module: "structured_data",
        severity: posting ? "passed" : "passed",
        title: posting ? "JobPosting JSON-LD is present" : "JobPosting is not required for this page",
        explanation: posting
          ? "A JobPosting node was found."
          : "Standalone pages are not failed for lacking JobPosting.",
        recommendedFix: "No change suggested.",
        evidence: posting ? "present" : "not required",
        page: ref
      })
    );
  } else if (!posting) {
    checks.push(
      check({
        id: "schema_jobposting",
        module: "structured_data",
        severity: "critical",
        title: "JobPosting JSON-LD is missing",
        explanation: "Recruitment, admit card, result and answer key pages are expected to publish JobPosting structured data.",
        recommendedFix: "Restore the template JSON-LD on the next edit. This screen will not inject schema.",
        evidence: signals.jsonLd.invalidBlocks ? `${signals.jsonLd.invalidBlocks} invalid JSON-LD blocks` : "missing",
        page: ref
      })
    );
  } else {
    const missingFields = ["title", "description", "datePosted"].filter((field) => !posting[field]);
    if (!posting.hiringOrganization || !posting.hiringOrganization.name) missingFields.push("hiringOrganization");
    checks.push(
      check({
        id: "schema_jobposting",
        module: "structured_data",
        severity: missingFields.length ? "warning" : "passed",
        title: missingFields.length ? "JobPosting is missing fields" : "JobPosting JSON-LD is present",
        explanation: missingFields.length
          ? "The JobPosting node parsed, but some expected fields are empty."
          : "The JobPosting node includes title, description, datePosted and a hiring organization name.",
        recommendedFix: missingFields.length
          ? "Fill the missing JobPosting fields in the template on the next edit."
          : "No change suggested.",
        evidence: missingFields.length ? missingFields.join(", ") : "title, description, datePosted, hiringOrganization",
        page: ref
      })
    );
  }

  const orgName = posting && posting.hiringOrganization && posting.hiringOrganization.name;
  checks.push(
    check({
      id: "schema_organization",
      module: "structured_data",
      severity: orgName ? "passed" : wantsJobPosting ? "warning" : "unavailable",
      title: orgName ? "Organization name is present on the job node" : "Organization name was not found in JSON-LD",
      explanation: orgName
        ? "Organization is present as hiringOrganization inside JobPosting."
        : "No hiringOrganization name was found in the page JSON-LD.",
      recommendedFix: orgName ? "No change suggested." : "Add the hiring organization name in the template JSON-LD.",
      evidence: orgName || "missing",
      measured: Boolean(orgName) || wantsJobPosting,
      page: ref
    })
  );

  const hasBreadcrumbList = signals.jsonLd.types.includes("BreadcrumbList");
  if (hasBreadcrumbList) {
    checks.push(
      check({
        id: "schema_breadcrumb",
        module: "structured_data",
        severity: "passed",
        title: "BreadcrumbList JSON-LD is present",
        explanation: "A BreadcrumbList node was parsed from the page.",
        recommendedFix: "No change suggested.",
        evidence: "BreadcrumbList",
        page: ref
      })
    );
  } else if (signals.hasBreadcrumbNav) {
    checks.push(
      check({
        id: "schema_breadcrumb",
        module: "structured_data",
        severity: "warning",
        title: "Visible breadcrumb has no BreadcrumbList schema",
        explanation: "The HTML breadcrumb is present, but no BreadcrumbList JSON-LD was parsed.",
        recommendedFix: "Add BreadcrumbList JSON-LD beside the visible breadcrumb on the next template edit.",
        evidence: "HTML breadcrumb only",
        page: ref
      })
    );
  } else {
    checks.push(
      check({
        id: "schema_breadcrumb",
        module: "structured_data",
        severity: "warning",
        title: "Breadcrumb is missing",
        explanation: "Neither a breadcrumb navigation nor BreadcrumbList JSON-LD was found.",
        recommendedFix: "Add the standard breadcrumb and matching JSON-LD on the next edit.",
        evidence: "missing",
        page: ref
      })
    );
  }

  const hasArticle = signals.jsonLd.types.includes("Article");
  if (kind === "result" || kind === "admit_card" || kind === "answer_key") {
    checks.push(
      check({
        id: "schema_article",
        module: "structured_data",
        severity: hasArticle ? "passed" : "warning",
        title: hasArticle ? "Article JSON-LD is present" : "Article JSON-LD is missing",
        explanation: hasArticle
          ? "An Article node was parsed."
          : "This update page has no Article JSON-LD. JobPosting may still be present.",
        recommendedFix: hasArticle ? "No change suggested." : "Add Article schema only if you decide this update should also be an article.",
        evidence: hasArticle ? "Article" : "not found",
        page: ref
      })
    );
  }

  const thinLimit = kind === "standalone" ? 40 : 80;
  if (!signals.hasDocument && signals.wordCount === 0) {
    checks.push(
      check({
        id: "content_thin",
        module: "content",
        severity: "critical",
        title: "Published HTML was not available",
        explanation: "No HTML document was found for this slug, so the word count is zero.",
        recommendedFix: "Open the page in the editor and confirm a published HTML file exists. This screen does not create one.",
        evidence: "0 words",
        source: "published_html",
        page: ref
      })
    );
  } else if (signals.wordCount < thinLimit) {
    checks.push(
      check({
        id: "content_thin",
        module: "content",
        severity: signals.wordCount < 40 ? "critical" : "warning",
        title: "Thin content",
        explanation: `The visible text is under ${thinLimit} words.`,
        recommendedFix: "Expand the page with the dates, eligibility and links readers need. This screen will not write that copy.",
        evidence: `${signals.wordCount} words`,
        page: ref
      })
    );
  } else {
    checks.push(
      check({
        id: "content_thin",
        module: "content",
        severity: "passed",
        title: "Content length is above the thin-content line",
        explanation: `Visible text has at least ${thinLimit} words.`,
        recommendedFix: "No change suggested.",
        evidence: `${signals.wordCount} words`,
        page: ref
      })
    );
  }

  if (kind === "recruitment") {
    const headings = signals.h2.join(" | ");
    const missingSections = RECRUITMENT_SECTIONS.filter((section) => !section.pattern.test(headings)).map(
      (section) => section.label
    );
    checks.push(
      check({
        id: "content_sections",
        module: "content",
        severity: missingSections.length ? "warning" : "passed",
        title: missingSections.length ? "Recruitment sections are missing" : "Recruitment sections are present",
        explanation: "Section names are read from H2 headings in the published HTML.",
        recommendedFix: missingSections.length
          ? "Add the missing sections in the editor."
          : "No change suggested.",
        evidence: missingSections.length ? missingSections.join(", ") : `${signals.h2.length} headings`,
        page: ref
      })
    );
    const missingFacts = [];
    if (!page.last_date) missingFacts.push("last date");
    if (!page.qualification) missingFacts.push("qualification");
    if (page.total_posts == null || String(page.total_posts).trim() === "") missingFacts.push("total posts");
    checks.push(
      check({
        id: "content_missing_information",
        module: "content",
        severity: missingFacts.length ? "warning" : "passed",
        title: missingFacts.length ? "Recruitment facts are missing" : "Recruitment facts are stored",
        explanation: "Last date, qualification and total posts are read from the page record.",
        recommendedFix: missingFacts.length ? "Fill the missing fields in the recruitment editor." : "No change suggested.",
        evidence: missingFacts.length ? missingFacts.join(", ") : "last date, qualification, total posts",
        source: "database",
        page: ref
      })
    );
    const last = dateOnly(page.last_date);
    const today = dateOnly(input.now || new Date());
    if (last && today && last < today) {
      checks.push(
        check({
          id: "content_expired",
          module: "content",
          severity: "warning",
          title: "Recruitment last date has passed",
          explanation: "The stored last date is before today. The page is still in the published set.",
          recommendedFix: "Review whether this recruitment should stay listed as open. This screen will not unpublish it.",
          evidence: last,
          source: "database",
          page: ref
        })
      );
    } else if (last) {
      checks.push(
        check({
          id: "content_expired",
          module: "content",
          severity: "passed",
          title: "Recruitment last date is still ahead",
          explanation: "The stored last date is today or later.",
          recommendedFix: "No change suggested.",
          evidence: last,
          source: "database",
          page: ref
        })
      );
    }
  }

  if (kind === "admit_card" || kind === "result" || kind === "answer_key") {
    const label = KIND_LABELS[kind];
    const pattern = kind === "admit_card" ? /admit\s*card/i : kind === "answer_key" ? /answer\s*key/i : /\bresult/i;
    const haystack = `${signals.h1.join(" ")} ${signals.h2.join(" ")} ${title}`;
    checks.push(
      check({
        id: "content_stage_label",
        module: "content",
        severity: pattern.test(haystack) ? "passed" : "warning",
        title: pattern.test(haystack) ? `${label} is named on the page` : `${label} is not named in the title or headings`,
        explanation: "The page was classified from its title, slug or status, then checked against visible headings.",
        recommendedFix: pattern.test(haystack) ? "No change suggested." : `Mention ${label} in the H1 so the update type is obvious.`,
        evidence: signals.h1[0] || title || "no heading",
        page: ref
      })
    );
  }

  const hrefs = extractInternalHrefs(input.html || "");
  const broken = findBrokenInternalLinks(hrefs, input.knownSlugs || new Set());
  checks.push(
    check({
      id: "links_broken",
      module: "internal_linking",
      severity: broken.length ? "warning" : "passed",
      title: broken.length ? "Broken internal links" : "No broken internal links detected",
      explanation: broken.length
        ? "These relative links do not match a known published slug or an allowed hub path."
        : "Internal links in this HTML match known slugs or allowed site paths.",
      recommendedFix: broken.length
        ? "Point the links at published pages. This screen will not edit the HTML."
        : "No change suggested.",
      evidence: broken.length ? broken.slice(0, 5).map((item) => item.href).join(", ") : `${hrefs.length} internal links`,
      page: ref
    })
  );
  checks.push(
    check({
      id: "links_outbound",
      module: "internal_linking",
      severity: hrefs.length ? "passed" : "warning",
      title: hrefs.length ? "Page links to other URLs" : "Page has no internal links",
      explanation: hrefs.length
        ? "At least one internal or on-site link was found."
        : "Pages with no internal links are harder to discover.",
      recommendedFix: hrefs.length ? "No change suggested." : "Add links to related jobs or hubs the next time the page is edited.",
      evidence: `${hrefs.length} links`,
      page: ref
    })
  );

  const missingDimensions = signals.images.filter((image) => !image.width || !image.height);
  checks.push(
    check({
      id: "performance_viewport",
      module: "performance",
      severity: signals.viewport && /width\s*=\s*device-width/i.test(signals.viewport) ? "passed" : "critical",
      title: signals.viewport ? "Viewport meta tag is present" : "Viewport meta tag is missing",
      explanation: "A device-width viewport is the on-page signal used for mobile layout. It is not a Core Web Vitals score.",
      recommendedFix: signals.viewport ? "No change suggested." : "Add the viewport meta tag in the page template.",
      evidence: signals.viewport || "missing",
      page: ref
    })
  );
  const kb = Math.round(signals.bytes / 1024);
  checks.push(
    check({
      id: "performance_weight",
      module: "performance",
      severity: signals.bytes > 500 * 1024 ? "critical" : signals.bytes > 250 * 1024 ? "warning" : "passed",
      title: signals.bytes > 250 * 1024 ? "Published HTML is heavy" : "Published HTML size is moderate",
      explanation: "This is the file size of the HTML document, not a lab speed score.",
      recommendedFix: signals.bytes > 250 * 1024 ? "Reduce inline content on the next edit." : "No change suggested.",
      evidence: `${kb} KB`,
      page: ref
    })
  );
  if (signals.images.length) {
    checks.push(
      check({
        id: "performance_image_dimensions",
        module: "performance",
        severity: missingDimensions.length ? "warning" : "passed",
        title: missingDimensions.length ? "Images lack width and height" : "Images declare width and height",
        explanation: "Missing dimensions can shift the layout while images load. This is not a measured CLS value.",
        recommendedFix: missingDimensions.length ? "Set width and height on content images." : "No change suggested.",
        evidence: missingDimensions.length
          ? `${missingDimensions.length} of ${signals.images.length}`
          : `${signals.images.length} images`,
        page: ref
      })
    );
  }

  return {
    slug,
    title: page.title || signals.title || slug,
    kind,
    kindLabel: KIND_LABELS[kind] || kind,
    status: page.status || "",
    wordCount: signals.wordCount,
    hrefs,
    metaDescription: signals.metaDescription || "",
    checks
  };
}

function normalizeKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function corpusChecks(pageResults, options = {}) {
  const checks = [];
  const titleGroups = new Map();
  const descriptionGroups = new Map();
  const inbound = new Map();
  for (const page of pageResults) {
    inbound.set(String(page.slug || "").toLowerCase(), 0);
  }
  for (const page of pageResults) {
    const titleKey = normalizeKey(page.title);
    if (titleKey) {
      if (!titleGroups.has(titleKey)) titleGroups.set(titleKey, []);
      titleGroups.get(titleKey).push(page.slug);
    }
    const description = page.checks.find((item) => item.id === "onpage_meta_description");
    const descriptionKey = normalizeKey(page.metaDescription);
    if (descriptionKey) {
      if (!descriptionGroups.has(descriptionKey)) descriptionGroups.set(descriptionKey, []);
      descriptionGroups.get(descriptionKey).push(page.slug);
    }
    void description;
    for (const href of page.hrefs || []) {
      const path = String(href || "").replace(/^https?:\/\/[^/]+/i, "").split(/[?#]/)[0].replace(/^\//, "").replace(/\.html$/i, "").toLowerCase();
      if (inbound.has(path) && path !== String(page.slug || "").toLowerCase()) inbound.set(path, inbound.get(path) + 1);
    }
  }

  for (const [title, slugs] of titleGroups) {
    if (slugs.length < 2) continue;
    checks.push(
      check({
        id: "content_duplicate_title",
        module: "content",
        severity: "warning",
        title: "Duplicate title",
        explanation: "These published pages share the same title text.",
        recommendedFix: "Give each page its own title. This screen will not rename them.",
        evidence: slugs.slice(0, 8).join(", "),
        source: "database",
        page: { slug: slugs[0], title, kind: "" }
      })
    );
  }

  for (const [description, slugs] of descriptionGroups) {
    if (slugs.length < 2) continue;
    checks.push(
      check({
        id: "content_duplicate_description",
        module: "content",
        severity: "warning",
        title: "Duplicate meta description",
        explanation: "These pages publish the same meta description.",
        recommendedFix: "Write a description that is specific to each update.",
        evidence: slugs.slice(0, 8).join(", "),
        page: { slug: slugs[0], title: description.slice(0, 80), kind: "" }
      })
    );
  }

  if (!options.fullCorpus) {
    checks.push(
      check({
        id: "links_orphan",
        module: "internal_linking",
        severity: "unavailable",
        title: "Orphan pages were not evaluated",
        explanation: "Orphan detection runs only when the scan includes every published page in the set.",
        recommendedFix: "Run a full scan to see pages that receive no internal links.",
        evidence: "partial scan",
        source: "not_measured",
        measured: false
      })
    );
  } else {
    const orphans = [...inbound.entries()].filter(([, count]) => count === 0).map(([slug]) => slug);
    if (!orphans.length) {
      checks.push(
        check({
          id: "links_orphan",
          module: "internal_linking",
          severity: "passed",
          title: "No orphan pages in the scanned set",
          explanation: "Every scanned page is linked from at least one other scanned page.",
          recommendedFix: "No change suggested.",
          evidence: `${pageResults.length} pages`,
          source: "published_html"
        })
      );
    } else {
      for (const slug of orphans) {
        checks.push(
          check({
            id: "links_orphan",
            module: "internal_linking",
            severity: "warning",
            title: "Orphan page",
            explanation: "No other scanned page links to this URL. Links from templates outside the scan are not counted.",
            recommendedFix: "Add a link from a related page or hub. This screen will not insert it.",
            evidence: "0 inbound links in the scanned set",
            page: { slug, title: slug, kind: "" }
          })
        );
      }
    }
  }

  return { checks, descriptionGroups };
}

function attachDescriptions(pageResults, htmlBySlug) {
  return pageResults.map((page) => {
    const signals = extractHtmlSignals(htmlBySlug.get(page.slug) || "");
    return { ...page, metaDescription: signals.metaDescription || "" };
  });
}

module.exports = {
  KIND_LABELS,
  classifyPage,
  analyzePage,
  corpusChecks,
  attachDescriptions,
  parseRobotsRules,
  dateOnly
};
