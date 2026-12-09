"use strict";

const { extractHtmlSignals } = require("./htmlSignals");
const { analyzePage, corpusChecks, KIND_LABELS } = require("./analyze");
const { parseRobotsRules } = require("../robotsTxt");
const { validateSitemapCoverage } = require("../sitemapValidation");

const MODULES = Object.freeze([
  ["technical", "Technical SEO"],
  ["indexing", "Sitemap and indexing"],
  ["on_page", "On-page SEO"],
  ["structured_data", "Structured data"],
  ["content", "Content SEO"],
  ["performance", "Performance and mobile"],
  ["internal_linking", "Internal linking"],
  ["search_console", "Search Console"]
]);

function csvCell(value) {
  const text = String(value ?? "");
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function countChecks(checks) {
  const counts = { critical: 0, warning: 0, passed: 0, unavailable: 0 };
  for (const item of checks) {
    if (counts[item.severity] != null) counts[item.severity] += 1;
  }
  return counts;
}

function healthScore(counts) {
  const measured = counts.critical + counts.warning + counts.passed;
  if (!measured) return null;
  return Math.round((100 * counts.passed) / measured);
}

function siteChecks(input, pageResults) {
  const checks = [];
  const robotsText = String(input.robotsTxt || "");
  const rules = robotsText ? parseRobotsRules(robotsText) : null;
  if (!rules) {
    checks.push({
      id: "technical_robots_file",
      module: "technical",
      severity: "unavailable",
      title: "robots.txt was not available",
      explanation: "The diagnostics scan did not receive the robots.txt body.",
      recommendedFix: "Confirm /robots.txt is being served, then scan again.",
      evidence: "not measured",
      source: "robots_txt",
      measured: false,
      page: null
    });
  } else {
    checks.push({
      id: "technical_robots_file",
      module: "technical",
      severity: rules.sitemap ? "passed" : "warning",
      title: rules.sitemap ? "robots.txt points at the sitemap" : "robots.txt has no sitemap line",
      explanation: "The sitemap directive is read from the same robots.txt body the site serves.",
      recommendedFix: rules.sitemap ? "No change suggested." : "Add a Sitemap line to robots.txt.",
      evidence: rules.sitemap || `${rules.disallow.length} disallow rules`,
      source: "robots_txt",
      measured: true,
      page: null
    });
  }

  const baseUrl = String(input.baseUrl || "");
  if (!baseUrl) {
    checks.push({
      id: "technical_site_https",
      module: "technical",
      severity: "unavailable",
      title: "Site URL is not configured",
      explanation: "SITE_URL is empty, so the public host was not checked.",
      recommendedFix: "Set SITE_URL to the public https origin.",
      evidence: "not measured",
      source: "configuration",
      measured: false,
      page: null
    });
  } else if (/^https:\/\//i.test(baseUrl)) {
    checks.push({
      id: "technical_site_https",
      module: "technical",
      severity: "passed",
      title: "Configured site URL uses HTTPS",
      explanation: "SITE_URL starts with https.",
      recommendedFix: "No change suggested.",
      evidence: baseUrl,
      source: "configuration",
      measured: true,
      page: null
    });
  } else {
    checks.push({
      id: "technical_site_https",
      module: "technical",
      severity: "warning",
      title: "Configured site URL is not HTTPS",
      explanation: "SITE_URL does not start with https.",
      recommendedFix: "Set SITE_URL to the https origin. This screen will not change it.",
      evidence: baseUrl,
      source: "configuration",
      measured: true,
      page: null
    });
  }

  const probed = pageResults.some((page) => page.checks.some((item) => item.id === "technical_http_status"));
  if (!probed) {
    checks.push({
      id: "technical_http_status",
      module: "technical",
      severity: "unavailable",
      title: "HTTP status and redirects were not measured",
      explanation: "A file on disk is not reported as HTTP 200. Live status is recorded only when a limited probe runs.",
      recommendedFix: "Run a scan with the live probe. It requests at most 12 URLs on this host and does not follow redirects.",
      evidence: "not measured",
      source: "not_measured",
      measured: false,
      page: null
    });
  }

  const homepage = extractHtmlSignals(input.homepageHtml || "");
  const hasWebsite = homepage.jsonLd.types.includes("WebSite");
  checks.push({
    id: "schema_website",
    module: "structured_data",
    severity: input.homepageHtml ? (hasWebsite ? "passed" : "warning") : "unavailable",
    title: hasWebsite ? "WebSite JSON-LD is on the homepage" : "WebSite JSON-LD was not found on the homepage",
    explanation: input.homepageHtml
      ? "The homepage HTML was parsed for a WebSite node."
      : "The homepage file was not available to read.",
    recommendedFix: hasWebsite ? "No change suggested." : "Add WebSite JSON-LD to the homepage template if you want that schema.",
    evidence: hasWebsite ? "WebSite" : "not found",
    source: "published_html",
    measured: Boolean(input.homepageHtml),
    page: null
  });

  const orgNodes = homepage.jsonLd.nodes.filter((node) => {
    const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
    return types.includes("Organization") && !node.hiringOrganization;
  });
  const standaloneOrg = homepage.jsonLd.types.includes("Organization") && orgNodes.length > 0;
  checks.push({
    id: "schema_organization_site",
    module: "structured_data",
    severity: !input.homepageHtml ? "unavailable" : standaloneOrg ? "passed" : "warning",
    title: standaloneOrg ? "Standalone Organization schema is on the homepage" : "No standalone Organization schema on the homepage",
    explanation: standaloneOrg
      ? "A top-level Organization node was parsed on the homepage."
      : "Job pages may still name an organization inside JobPosting. The homepage itself has no standalone Organization node.",
    recommendedFix: standaloneOrg ? "No change suggested." : "Add an Organization node to the homepage if you want a site-wide entity.",
    evidence: standaloneOrg ? "Organization" : "not found",
    source: "published_html",
    measured: Boolean(input.homepageHtml),
    page: null
  });

  const performance = input.performance || {};
  const samples = Array.isArray(performance.samples) ? performance.samples : [];
  if (!samples.length) {
    checks.push({
      id: "performance_cwv",
      module: "performance",
      severity: "unavailable",
      title: "Core Web Vitals were not measured",
      explanation: performance.reason || "No PageSpeed Insights response was collected for this scan.",
      recommendedFix: "Set PAGESPEED_API_KEY and run a probe scan to request field data for up to 3 URLs. This screen does not invent vitals.",
      evidence: "not measured",
      source: "not_measured",
      measured: false,
      page: null
    });
  } else {
    for (const sample of samples) {
      if (!sample || !sample.measured) {
        checks.push({
          id: "performance_cwv",
          module: "performance",
          severity: "unavailable",
          title: "PageSpeed did not return Core Web Vitals",
          explanation: sample && sample.error ? sample.error : "The API response had no field metrics.",
          recommendedFix: "Check the PageSpeed API key and quota, then try again.",
          evidence: sample && sample.url ? sample.url : "not measured",
          source: "pagespeed",
          measured: false,
          page: sample && sample.slug ? { slug: sample.slug, title: sample.slug, kind: "" } : null
        });
        continue;
      }
      const lcp = sample.field && sample.field.lcpMs;
      checks.push({
        id: "performance_cwv",
        module: "performance",
        severity: lcp == null ? "unavailable" : lcp <= 2500 ? "passed" : lcp <= 4000 ? "warning" : "critical",
        title: lcp == null ? "Field LCP was not in the PageSpeed response" : "Field LCP from PageSpeed Insights",
        explanation: "Largest Contentful Paint is the field value returned by PageSpeed Insights, when the API included it.",
        recommendedFix: lcp != null && lcp > 2500 ? "Review the heavy content on this page in a later edit." : "No change suggested from this measurement.",
        evidence: lcp == null ? "not returned" : `${lcp} ms`,
        source: "pagespeed",
        measured: lcp != null,
        page: { slug: sample.slug || "", title: sample.url || "", kind: "" }
      });
    }
  }

  const searchConsole = input.searchConsole || {};
  if (!searchConsole.measured) {
    checks.push({
      id: "search_console_connection",
      module: "search_console",
      severity: "unavailable",
      title: "Search Console metrics were not collected",
      explanation: searchConsole.error
        ? searchConsole.error
        : "Credentials are not configured, so clicks, impressions, CTR and position are not shown.",
      recommendedFix: (searchConsole.setup || []).join(" "),
      evidence: (searchConsole.missing || []).join(", ") || "not measured",
      source: "search_console",
      measured: false,
      page: null
    });
  } else {
    const metrics = searchConsole.metrics || {};
    checks.push({
      id: "search_console_connection",
      module: "search_console",
      severity: "passed",
      title: "Search Console returned a performance summary",
      explanation: "Totals come from the Search Console API for the reported date range.",
      recommendedFix: "Use the page table to see which URLs were returned.",
      evidence: `clicks ${metrics.clicks}, impressions ${metrics.impressions}`,
      source: "search_console",
      measured: true,
      page: null
    });
  }

  return { checks, rules };
}

function groupIssues(checks) {
  const groups = new Map();
  for (const item of checks) {
    const key = `${item.severity}|${item.id}|${item.title}`;
    if (!groups.has(key)) {
      groups.set(key, {
        id: item.id,
        module: item.module,
        severity: item.severity,
        title: item.title,
        explanation: item.explanation,
        recommendedFix: item.recommendedFix,
        source: item.source,
        count: 0,
        samples: []
      });
    }
    const group = groups.get(key);
    group.count += 1;
    if (item.page && item.page.slug && group.samples.length < 8 && !group.samples.includes(item.page.slug)) {
      group.samples.push(item.page.slug);
    }
  }
  const rank = { critical: 0, warning: 1, unavailable: 2, passed: 3 };
  return [...groups.values()].sort(
    (a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count || a.title.localeCompare(b.title)
  );
}

function buildDiagnosticsReport(input = {}) {
  const pages = Array.isArray(input.pages) ? input.pages : [];
  const knownSlugs = new Set(
    pages
      .map((page) =>
        String(page.slug || page.row?.slug || "")
          .trim()
          .replace(/\.html$/i, "")
          .toLowerCase()
      )
      .filter(Boolean)
  );
  let baseHost = "";
  try {
    if (input.baseUrl) baseHost = new URL(input.baseUrl).hostname.toLowerCase();
  } catch {
    baseHost = "";
  }
  const robotsRules = input.robotsTxt ? parseRobotsRules(input.robotsTxt) : null;
  const sitemapPaths = new Set();
  const sitemap = input.sitemap || { available: false, locs: [] };
  if (sitemap.available) {
    for (const loc of sitemap.locs || []) {
      try {
        const path = new URL(loc, input.baseUrl || "https://example.invalid").pathname.replace(/\/+$/, "") || "/";
        sitemapPaths.add(path);
      } catch {
        /* skip malformed loc */
      }
    }
  }

  const httpBySlug = new Map((input.httpResults || []).map((item) => [String(item.slug || ""), item]));
  const pageResults = pages.map((page) => {
    const row = page.row || page;
    const slug = String(row.slug || "").trim();
    return analyzePage({
      page: row,
      html: page.html || "",
      knownSlugs,
      baseHost,
      robotsRules,
      sitemap: sitemap.available ? sitemapPaths : null,
      http: httpBySlug.get(slug) || null,
      now: input.now
    });
  });

  const corpus = corpusChecks(pageResults, { fullCorpus: input.fullCorpus === true });
  const site = siteChecks(input, pageResults);
  const allChecks = [
    ...site.checks,
    ...corpus.checks,
    ...pageResults.flatMap((page) => page.checks)
  ];
  const counts = countChecks(allChecks);
  const score = healthScore(counts);

  const modules = MODULES.map(([id, label]) => {
    const moduleCounts = countChecks(allChecks.filter((item) => item.module === id));
    return { id, label, ...moduleCounts };
  });

  const kinds = Object.entries(KIND_LABELS).map(([id, label]) => {
    const rows = pageResults.filter((page) => page.kind === id);
    const kindCounts = countChecks(rows.flatMap((page) => page.checks));
    return { id, label, pages: rows.length, ...kindCounts };
  });

  const sitemapReport = validateSitemapCoverage({
    locs: sitemap.locs || [],
    baseUrl: input.baseUrl,
    topicCategories: pages.map((page) => (page.row || page).category).filter(Boolean)
  });

  const pagesOut = pageResults.map((page) => {
    const pageCounts = countChecks(page.checks);
    return {
      slug: page.slug,
      title: page.title,
      kind: page.kind,
      kindLabel: page.kindLabel,
      status: page.status,
      wordCount: page.wordCount,
      counts: pageCounts,
      checks: page.checks
    };
  });

  const generatedAt = (input.now ? new Date(input.now) : new Date()).toISOString();
  return {
    advisory: true,
    readOnly: true,
    mutatesContent: false,
    generatedAt,
    scan: {
      id: input.scanId || null,
      mode: input.mode || "full",
      probe: Boolean(input.probe),
      pageCount: pageResults.length,
      truncated: Boolean(input.truncated),
      limit: input.limit || pageResults.length,
      durationMs: input.durationMs || null,
      actor: input.actor || null,
      fullCorpus: input.fullCorpus === true
    },
    summary: {
      healthScore: score,
      healthScoreBasis: "Passed checks divided by passed, warning and critical checks. Unavailable measurements are excluded.",
      totalPages: pageResults.length,
      critical: counts.critical,
      warning: counts.warning,
      passed: counts.passed,
      unavailable: counts.unavailable
    },
    modules,
    kinds,
    issueGroups: groupIssues(allChecks),
    pages: pagesOut,
    sitemap: {
      available: Boolean(sitemap.available),
      fileCount: Array.isArray(sitemap.files) ? sitemap.files.length : 0,
      urlCount: Array.isArray(sitemap.locs) ? sitemap.locs.length : 0,
      files: sitemap.files || [],
      validation: {
        ok: sitemapReport.ok,
        missingCount: sitemapReport.summary && sitemapReport.summary.missingCount,
        duplicateCount: sitemapReport.summary && sitemapReport.summary.duplicateCount,
        canonicalIssueCount: sitemapReport.summary && sitemapReport.summary.canonicalIssueCount,
        missing: (sitemapReport.missing || []).slice(0, 40),
        duplicates: (sitemapReport.duplicates || []).slice(0, 20)
      }
    },
    robots: rulesSummary(robotsRules),
    searchConsole: {
      connected: Boolean(input.searchConsole && input.searchConsole.connected && input.searchConsole.measured),
      measured: Boolean(input.searchConsole && input.searchConsole.measured),
      siteUrl: input.searchConsole ? input.searchConsole.siteUrl : null,
      range: input.searchConsole ? input.searchConsole.range : null,
      metrics: input.searchConsole && input.searchConsole.measured ? input.searchConsole.metrics : null,
      pages: input.searchConsole && input.searchConsole.measured ? input.searchConsole.pages || [] : [],
      error: input.searchConsole ? input.searchConsole.error : null,
      missing: input.searchConsole ? input.searchConsole.missing || [] : [],
      setup: input.searchConsole ? input.searchConsole.setup || [] : []
    },
    performance: {
      coreWebVitalsMeasured: Boolean(input.performance && input.performance.samples && input.performance.samples.some((sample) => sample.measured)),
      reason: (input.performance && input.performance.reason) || "Core Web Vitals are shown only when PageSpeed Insights returns them.",
      samples: (input.performance && input.performance.samples) || []
    },
    linking: {
      orphanChecks: corpus.checks.filter((item) => item.id === "links_orphan").length,
      fullCorpus: input.fullCorpus === true
    }
  };
}

function rulesSummary(rules) {
  if (!rules) return { available: false, disallow: [], sitemap: null };
  return {
    available: true,
    disallow: rules.disallow,
    allow: rules.allow,
    sitemap: rules.sitemap
  };
}

function reportToCsv(report) {
  const lines = [
    ["record_type", "severity", "module", "check", "count", "slug", "page_title", "kind", "evidence", "explanation", "recommended_fix"].join(",")
  ];
  const data = report || {};
  for (const group of data.issueGroups || []) {
    lines.push(
      [
        "issue",
        group.severity,
        group.module,
        group.title,
        group.count,
        (group.samples || []).join(" | "),
        "",
        "",
        (group.samples || []).join(" | "),
        group.explanation,
        group.recommendedFix
      ]
        .map(csvCell)
        .join(",")
    );
  }
  for (const page of data.pages || []) {
    lines.push(
      [
        "page",
        page.counts && page.counts.critical ? "critical" : page.counts && page.counts.warning ? "warning" : "passed",
        "page_audit",
        "Page summary",
        "",
        page.slug,
        page.title,
        page.kindLabel || page.kind,
        `critical ${page.counts?.critical || 0}; warning ${page.counts?.warning || 0}; passed ${page.counts?.passed || 0}`,
        "",
        ""
      ]
        .map(csvCell)
        .join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

module.exports = {
  MODULES,
  buildDiagnosticsReport,
  reportToCsv,
  healthScore,
  countChecks,
  csvCell
};
