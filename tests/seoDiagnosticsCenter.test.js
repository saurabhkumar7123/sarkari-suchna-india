"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const request = require("supertest");

const { buildRobotsTxt, isPathBlockedByRobots, parseRobotsRules } = require("../server/lib/seo/robotsTxt");
const {
  buildDiagnosticsReport,
  reportToCsv,
  healthScore,
  classifyPage,
  analyzePage,
  inspectSearchConsoleConfig,
  createServiceAccountJwt,
  probeUrls
} = require("../server/lib/seo/diagnosticsCenter");
const scanHistory = require("../server/repositories/seoScanHistory.repository");

const app = require("../server/app");

function pageHtml(options = {}) {
  const title = options.title || "SSC CGL Recruitment 2026 Apply Online";
  const robots = options.robots ? `<meta name="robots" content="${options.robots}">` : "";
  const schema =
    options.schema === false
      ? ""
      : `<script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@type": "JobPosting",
          title: "SSC CGL",
          description: "SSC CGL recruitment update with eligibility, dates and links for applicants.",
          datePosted: "2026-06-02",
          hiringOrganization: { "@type": "Organization", name: "Sarkari Suchna India" },
          url: options.canonical || "https://www.example.com/ssc-cgl-2026"
        })}</script>`;
  return `<!DOCTYPE html><html><head>
    <title>${title}</title>
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="description" content="${options.description || "SSC CGL recruitment update. Check apply online process, last date, eligibility, vacancy details and important links."}">
    ${robots}
    <link rel="canonical" href="${options.canonical || "https://www.example.com/ssc-cgl-2026"}">
    ${schema}
  </head><body>
    <nav class="breadcrumb">Home</nav>
    <h1>${options.h1 || title}</h1>
    <h2>Short Information</h2><p>${options.body || "A complete recruitment overview with eligibility, dates, vacancy and the application process for this examination cycle."}</p>
    <h2>Important Dates</h2><p>Last date is listed for applicants.</p>
    <h2>Eligibility</h2><p>Graduation is required for this examination.</p>
    <h2>Vacancy Details</h2><p>Posts are listed in the notice.</p>
    <h2>Selection Process</h2><p>Written test and document verification.</p>
    <h2>How to Apply</h2><p>Apply online on the official website.</p>
    <h2>Important Links</h2><p><a href="/ssc-chsl-2026">Related</a></p>
    <img src="/image/a.png" alt="Notice" width="100" height="40">
  </body></html>`;
}

describe("SEO Diagnostics Center checks", () => {
  test("health score ignores measurements that were not collected", () => {
    expect(healthScore({ passed: 2, warning: 1, critical: 0, unavailable: 9 })).toBe(67);
    expect(healthScore({ passed: 0, warning: 0, critical: 0, unavailable: 4 })).toBeNull();
  });

  test("classifies recruitment, admit card, result, answer key and standalone pages", () => {
    expect(classifyPage({ status: "Latest Job", title: "SSC CGL", slug: "ssc-cgl" })).toBe("recruitment");
    expect(classifyPage({ title: "RRB NTPC Admit Card", slug: "rrb-ntpc-admit-card" })).toBe("admit_card");
    expect(classifyPage({ title: "UP Police Result", slug: "up-police-result" })).toBe("result");
    expect(classifyPage({ title: "SSC Answer Key", slug: "ssc-answer-key" })).toBe("answer_key");
    expect(classifyPage({ title: "About the board", slug: "about-board", status: "Page" })).toBe("standalone");
  });

  test("flags real HTML problems and does not invent a passing HTTP status", () => {
    const result = analyzePage({
      page: {
        slug: "thin-page",
        title: "Hi",
        status: "Latest Job",
        last_date: "2020-01-01",
        qualification: "",
        total_posts: ""
      },
      html: "<html><head><title>Hi</title></head><body><h1>Hi</h1><p>Short.</p></body></html>",
      knownSlugs: new Set(["thin-page"]),
      baseHost: "www.example.com",
      robotsRules: parseRobotsRules(buildRobotsTxt("https://www.example.com")),
      sitemap: new Set(),
      now: "2026-12-09"
    });
    const byId = Object.fromEntries(result.checks.map((item) => [item.id, item]));
    expect(byId.onpage_title.severity).toBe("warning");
    expect(byId.onpage_meta_description.severity).toBe("critical");
    expect(byId.technical_canonical.severity).toBe("critical");
    expect(byId.schema_jobposting.severity).toBe("critical");
    expect(byId.content_thin.severity).toBe("critical");
    expect(byId.content_expired.severity).toBe("warning");
    expect(byId.technical_http_status).toBeUndefined();
    expect(result.checks.every((item) => item.evidence !== "HTTP 200")).toBe(true);
  });

  test("records a probed status and a noindex tag from the response and HTML", () => {
    const result = analyzePage({
      page: { slug: "ssc-cgl-2026", title: "SSC CGL Recruitment 2026 Apply Online", status: "Latest Job" },
      html: pageHtml({ robots: "noindex, nofollow" }),
      knownSlugs: new Set(["ssc-cgl-2026", "ssc-chsl-2026"]),
      baseHost: "www.example.com",
      robotsRules: parseRobotsRules(buildRobotsTxt("https://www.example.com")),
      sitemap: new Set(["/ssc-cgl-2026"]),
      http: { measured: true, status: 301, location: "https://www.example.com/ssc-cgl-2026/" },
      now: "2026-12-09"
    });
    const status = result.checks.find((item) => item.id === "technical_http_status");
    const redirect = result.checks.find((item) => item.id === "technical_redirect");
    const noindex = result.checks.find((item) => item.id === "technical_noindex");
    expect(status.evidence).toBe("HTTP 301");
    expect(status.severity).toBe("warning");
    expect(redirect.severity).toBe("warning");
    expect(noindex.severity).toBe("critical");
  });

  test("builds a report from measured checks and leaves Search Console empty without credentials", () => {
    const previous = process.env.GSC_SITE_URL;
    delete process.env.GSC_SITE_URL;
    delete process.env.GSC_CLIENT_EMAIL;
    delete process.env.GSC_PRIVATE_KEY;
    delete process.env.GSC_SERVICE_ACCOUNT_JSON;
    const config = inspectSearchConsoleConfig(process.env);
    expect(config.configured).toBe(false);
    expect(config.setup.length).toBeGreaterThan(2);

    const report = buildDiagnosticsReport({
      pages: [
        {
          row: {
            slug: "ssc-cgl-2026",
            title: "SSC CGL Recruitment 2026 Apply Online",
            status: "Latest Job",
            last_date: "2026-12-30",
            qualification: "Graduation",
            total_posts: "100",
            category: "SSC"
          },
          html: pageHtml()
        },
        {
          row: {
            slug: "ssc-chsl-2026",
            title: "SSC CGL Recruitment 2026 Apply Online",
            status: "Latest Job",
            last_date: "2026-12-30",
            qualification: "Graduation",
            total_posts: "50"
          },
          html: pageHtml({
            canonical: "https://www.example.com/ssc-chsl-2026",
            h1: "SSC CHSL Recruitment 2026"
          }).replace(/ssc-cgl-2026/g, "ssc-chsl-2026")
        }
      ],
      baseUrl: "https://www.example.com",
      robotsTxt: buildRobotsTxt("https://www.example.com"),
      sitemap: { available: true, locs: ["https://www.example.com/ssc-cgl-2026"], files: ["sitemap.xml"] },
      homepageHtml: "<html><head><meta name=\"viewport\" content=\"width=device-width\"></head><body><h1>Home</h1></body></html>",
      searchConsole: { connected: false, measured: false, metrics: null, pages: [], setup: config.setup, missing: config.missing },
      performance: { samples: [], reason: "PAGESPEED_API_KEY is not configured." },
      fullCorpus: true,
      mode: "full",
      now: "2026-12-09"
    });

    expect(report.readOnly).toBe(true);
    expect(report.mutatesContent).toBe(false);
    expect(report.summary.healthScore).toEqual(expect.any(Number));
    expect(report.summary.totalPages).toBe(2);
    expect(report.searchConsole.metrics).toBeNull();
    expect(report.searchConsole.connected).toBe(false);
    expect(report.performance.coreWebVitalsMeasured).toBe(false);
    expect(report.issueGroups.some((group) => group.id === "schema_website" && group.severity === "warning")).toBe(true);
    expect(report.issueGroups.some((group) => group.id === "content_duplicate_title")).toBe(true);
    expect(report.kinds.find((kind) => kind.id === "recruitment").pages).toBe(2);
    const csv = reportToCsv(report);
    expect(csv.startsWith("record_type,severity,module,check")).toBe(true);
    expect(csv).toContain("ssc-cgl-2026");
    if (previous) process.env.GSC_SITE_URL = previous;
  });

  test("does not call another host during a probe", async () => {
    const results = await probeUrls(["https://example.com/secret"], {
      allowedHost: "www.example.com",
      limit: 1
    });
    expect(results[0].measured).toBe(false);
    expect(results[0].error).toMatch(/outside this site/);
  });

  test("robots rules block admin paths and allow job slugs", () => {
    const rules = parseRobotsRules(buildRobotsTxt("https://www.example.com"));
    expect(isPathBlockedByRobots("/admin/seo-diagnostics", rules)).toBe(true);
    expect(isPathBlockedByRobots("/ssc-cgl-2026", rules)).toBe(false);
    expect(rules.sitemap).toBe("https://www.example.com/sitemap.xml");
  });

  test("service account JWT is signed and does not echo the private key", () => {
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    const token = createServiceAccountJwt({
      clientEmail: "seo@example.iam.gserviceaccount.com",
      privateKey: pem,
      now: Date.parse("2026-12-09T00:00:00Z")
    });
    expect(token.split(".").length).toBe(3);
    expect(token).not.toContain("PRIVATE KEY");
  });

  test("scan history stores a report and exports CSV without touching pages", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seo-scans-"));
    const previous = process.env.SEO_SCAN_HISTORY_DIR;
    process.env.SEO_SCAN_HISTORY_DIR = dir;
    const report = buildDiagnosticsReport({
      pages: [
        {
          row: { slug: "ssc-cgl-2026", title: "SSC CGL Recruitment 2026 Apply Online", status: "Latest Job" },
          html: pageHtml()
        }
      ],
      baseUrl: "https://www.example.com",
      robotsTxt: buildRobotsTxt("https://www.example.com"),
      sitemap: { available: false, locs: [], files: [] },
      homepageHtml: "",
      searchConsole: { measured: false, metrics: null, pages: [], setup: ["Set GSC_SITE_URL."] },
      fullCorpus: true,
      mode: "full",
      scanId: "scan_test01",
      now: "2026-12-09"
    });
    scanHistory.saveScan(report, dir);
    expect(scanHistory.listScans(dir)[0].id).toBe("scan_test01");
    expect(scanHistory.getScan("scan_test01", dir).summary.totalPages).toBe(1);
    expect(scanHistory.getScan("../package", dir)).toBeNull();
    if (previous) process.env.SEO_SCAN_HISTORY_DIR = previous;
    else delete process.env.SEO_SCAN_HISTORY_DIR;
  });
});

describe("SEO Diagnostics Center safety and access", () => {
  test("new diagnostics routes require an admin session", async () => {
    const center = await request(app).get("/api/admin/seo-diagnostics/center");
    expect(center.status).toBe(401);
    const scans = await request(app).get("/api/admin/seo-diagnostics/scans");
    expect(scans.status).toBe(401);
    const created = await request(app).post("/api/admin/seo-diagnostics/scans").send({ mode: "full" });
    expect(created.status).toBe(401);
  });

  test("the center stays read-only in source and the admin page exposes every module", () => {
    const root = path.join(__dirname, "..");
    const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");
    const service = read("server/services/seoDiagnosticsCenter.service.js");
    expect(service).not.toMatch(/\b(UPDATE|DELETE|INSERT)\b/);
    expect(service).not.toMatch(/\.publish\s*\(/);
    expect(service).toMatch(/read-only/i);

    const html = read("private/admin-seo-diagnostics.html");
    expect(html).toContain("SEO Diagnostics");
    expect(html).toContain('id="seoMissingMetadata"');
    expect(html).toContain('id="seoMissingSchema"');
    expect(html).toContain('id="seoBrokenLinks"');
    expect(html).toContain('id="seoDuplicateTitles"');
    expect(html).toContain('id="featureCompletionReport"');
    expect(html).toContain("Search Console");
    expect(html).toContain("Page audit");
    expect(html).toContain('id="seoFullScan"');
    expect(html).not.toContain('class="seo-help"');
    expect(html).not.toMatch(/auto-publish/i);

    const js = read("public/assets/js/admin-seo-diagnostics.js");
    expect(js).toContain("/api/admin/seo-diagnostics");
    expect(js).toContain("/api/admin/seo-diagnostics/center");
    expect(js).toContain("feature-completion-report");
    expect(js).toContain("editorial-checklist");
    expect(js).toContain("link-suggestions");
    expect(js).toContain("freshness");
    expect(js).not.toMatch(/setInterval\s*\(/);

    const css = read("public/assets/css/admin/seo-diagnostics.css");
    expect(css).toContain("@media (max-width: 720px)");
    expect(css).toContain("@media (max-width: 900px)");
  });
});
