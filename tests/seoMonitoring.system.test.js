"use strict";

/**
 * SEO publishing / monitoring checks.
 * Run: node tests/seoMonitoring.system.test.js
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const http = require("http");

const ROOT = path.join(__dirname, "..");
require("dotenv").config({ path: path.join(ROOT, ".env") });

const { recruitmentLastmod, toIsoDate } = require("../server/lib/sitemapGenerator");
const {
  inspectHtmlForSitemap,
  inspectIndexingApiEligibility
} = require("../server/lib/seo/sitemapIndexability");
const { mapInspectionCategory } = require("../server/lib/seo/inspectionCategory");
const {
  inspectSearchConsoleConfig,
  querySearchConsole,
  describeSearchConsoleProperty,
  probeSearchConsoleAccess,
  inspectGoogleServiceAccount
} = require("../server/lib/seo/diagnosticsCenter/searchConsole");
const {
  publishIndexingNotification,
  indexingApiEnabled,
  indexingApiStatus
} = require("../server/lib/seo/indexingApi");
const {
  notifyGoogleAfterPublicChange,
  notifyIndexingApiForSlug,
  ensureSitemapRegistered
} = require("../server/services/seoGoogleNotify.service");
const { connectionStatus, dashboard, syncGa4, syncSeoMonitoring, stripSecrets } = require("../server/services/seoMonitoring.service");
const {
  inspectGa4Config,
  queryGa4,
  parseGa4Totals,
  parseGa4TopPages,
  parseGa4TrafficSources,
  DEFAULT_PROPERTY_ID,
  EXISTING_MEASUREMENT_ID
} = require("../server/lib/seo/ga4DataApi");
const seoRepo = require("../server/repositories/seoMonitoring.repository");
const {
  startSeoMonitorScheduler,
  stopSeoMonitorScheduler,
  acquireLeader,
  releaseLeader,
  isPidAlive,
  LOCK_KEY,
  tick
} = require("../server/services/seoMonitorScheduler");

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail: detail || "" });
  const mark = ok ? "PASS" : "FAIL";
  console.log(`${mark}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function check(name, fn) {
  try {
    await fn();
    record(name, true);
  } catch (err) {
    record(name, false, err && err.message ? err.message : String(err));
  }
}

function request(urlPath, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: Number(process.env.PORT || 3000),
        path: urlPath,
        method: options.method || "GET",
        headers: options.headers || {}
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    req.end(options.body || undefined);
  });
}

function parseXml(xml) {
  assert(xml.includes("<?xml"), "missing XML declaration");
  assert(!/<[^>]+$/.test(xml.trim()), "truncated XML");
  const opens = (xml.match(/<urlset|<sitemapindex|<url>|<sitemap>/g) || []).length;
  assert(opens > 0, "no sitemap nodes");
  return true;
}

async function main() {
  await check("3/14 lastmod uses content_updated_at, not updated_at", () => {
    const lastmod = recruitmentLastmod({
      content_updated_at: "2026-12-11T10:00:00.000Z",
      updated_at: "2026-12-30T10:00:00.000Z",
      created_at: "2026-12-01T10:00:00.000Z"
    });
    assert.strictEqual(lastmod, "2026-12-11");
  });

  await check("4 internal updated_at does not become lastmod", () => {
    const lastmod = recruitmentLastmod({
      content_updated_at: "2026-12-11T10:00:00.000Z",
      updated_at: "2026-12-30T18:00:00.000Z"
    });
    assert.notStrictEqual(lastmod, toIsoDate("2026-12-30T18:00:00.000Z"));
  });

  await check("7 noindex pages are excluded", () => {
    const result = inspectHtmlForSitemap({
      slug: "sample-page",
      baseUrl: "https://www.sarkarisuchnaindia.com",
      html: `<html><head><meta name="robots" content="noindex,follow"><link rel="canonical" href="https://www.sarkarisuchnaindia.com/sample-page"></head></html>`
    });
    assert.strictEqual(result.indexable, false);
    assert.strictEqual(result.reason, "noindex");
  });

  await check("8 invalid canonical is excluded", () => {
    const result = inspectHtmlForSitemap({
      slug: "sample-page",
      baseUrl: "https://www.sarkarisuchnaindia.com",
      html: `<html><head><link rel="canonical" href="not-a-url"></head></html>`
    });
    assert.strictEqual(result.indexable, false);
    assert.strictEqual(result.reason, "invalid_canonical");
  });

  await check("13 canonical path mismatch is excluded", () => {
    const result = inspectHtmlForSitemap({
      slug: "sample-page",
      baseUrl: "https://www.sarkarisuchnaindia.com",
      html: `<html><head><link rel="canonical" href="https://www.sarkarisuchnaindia.com/other-page"></head></html>`
    });
    assert.strictEqual(result.indexable, false);
    assert.strictEqual(result.reason, "canonical_mismatch");
  });

  await check("Indexing API rejects pages without valid JobPosting", () => {
    const result = inspectIndexingApiEligibility({
      slug: "about-us",
      baseUrl: "https://www.sarkarisuchnaindia.com",
      html: `<html><head><link rel="canonical" href="https://www.sarkarisuchnaindia.com/about-us"></head><body>About</body></html>`
    });
    assert.strictEqual(result.eligible, false);
  });

  await check("Indexing API accepts valid JobPosting HTML", () => {
    const html = `<html><head>
      <link rel="canonical" href="https://www.sarkarisuchnaindia.com/sample-job">
      <script type="application/ld+json">{"@type":"JobPosting","title":"Constable","description":"Apply online","datePosted":"2026-12-11","hiringOrganization":{"@type":"Organization","name":"UP Police"}}</script>
    </head></html>`;
    const result = inspectIndexingApiEligibility({
      slug: "sample-job",
      baseUrl: "https://www.sarkarisuchnaindia.com",
      html
    });
    assert.strictEqual(result.eligible, true);
  });

  await check("Inspection mapping does not treat discovered as indexed", () => {
    const mapped = mapInspectionCategory({
      indexStatusResult: { coverageState: "Discovered - currently not indexed", verdict: "NEUTRAL" }
    });
    assert.strictEqual(mapped.category, "discovered_not_indexed");
    assert.strictEqual(mapped.googleIndexed, false);
  });

  await check("9 missing Google credentials do not invent a connection", async () => {
    const config = inspectSearchConsoleConfig({
      GSC_SITE_URL: "",
      GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "",
      GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "",
      GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY: ""
    });
    assert.strictEqual(config.configured, false);
    const query = await querySearchConsole({
      env: {
        GSC_SITE_URL: "",
        GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "",
        GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "",
        GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY: ""
      }
    });
    assert.strictEqual(query.measured, false);
    assert.strictEqual(query.connected, false);
    const probe = await probeSearchConsoleAccess({
      env: {
        GSC_SITE_URL: "https://www.sarkarisuchnaindia.com/",
        GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "",
        GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "",
        GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY: ""
      },
      requestJson: async () => {
        throw new Error("Search Console API must not be called without credentials");
      }
    });
    assert.strictEqual(probe.connected, false);
    assert.strictEqual(probe.configured, false);
  });

  await check("Existing Search Console property is treated as a URL-prefix property", () => {
    const property = describeSearchConsoleProperty("https://www.sarkarisuchnaindia.com/");
    assert.strictEqual(property.propertyType, "url_prefix");
    const domain = describeSearchConsoleProperty("sc-domain:sarkarisuchnaindia.com");
    assert.strictEqual(domain.propertyType, "domain");
    const configuredSite = inspectSearchConsoleConfig({
      GSC_SITE_URL: "https://www.sarkarisuchnaindia.com/",
      GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "",
      GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "",
      GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY: ""
    });
    assert.strictEqual(configuredSite.siteUrl, "https://www.sarkarisuchnaindia.com/");
    assert.strictEqual(configuredSite.configured, false);
    assert.strictEqual(configuredSite.browserLoginProvidesApiAccess, false);
    const defaultSite = inspectSearchConsoleConfig({
      GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "",
      GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "",
      GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY: ""
    });
    assert.strictEqual(defaultSite.siteUrl, "https://www.sarkarisuchnaindia.com/");
    assert.strictEqual(defaultSite.propertyType, "url_prefix");
  });

  await check("INDEXING_API_ENABLED stays 0 even if the environment asks for 1", () => {
    const env = { INDEXING_API_ENABLED: "1" };
    assert.strictEqual(indexingApiEnabled(env), false);
    assert.strictEqual(indexingApiStatus().status, "Disabled / Not Used");
    const previous = process.env.INDEXING_API_ENABLED;
    process.env.INDEXING_API_ENABLED = "1";
    require("../server/lib/seo/indexingApi").enforceIndexingApiDisabled(process.env);
    assert.strictEqual(process.env.INDEXING_API_ENABLED, "0");
    assert.strictEqual(indexingApiEnabled(), false);
    process.env.INDEXING_API_ENABLED = previous || "0";
  });

  await check("Indexing API stays idle without enablement", async () => {
    const result = await publishIndexingNotification({
      url: "https://www.sarkarisuchnaindia.com/sample-job",
      type: "URL_UPDATED",
      env: { INDEXING_API_ENABLED: "0" }
    });
    assert.strictEqual(result.submitted, false);
    assert.strictEqual(result.skipped, true);
    assert.strictEqual(result.reason, "indexing_api_disabled");
  });

  await check("Indexing API never sends URL_UPDATED or URL_DELETED even if enabled in env", async () => {
    let called = 0;
    const requester = async () => {
      called += 1;
      throw new Error("Indexing API request must not be sent");
    };
    const updated = await publishIndexingNotification({
      url: "https://www.sarkarisuchnaindia.com/sample-job",
      type: "URL_UPDATED",
      env: { INDEXING_API_ENABLED: "1" },
      requestJson: requester
    });
    const deleted = await publishIndexingNotification({
      url: "https://www.sarkarisuchnaindia.com/sample-job",
      type: "URL_DELETED",
      env: { INDEXING_API_ENABLED: "1" },
      requestJson: requester
    });
    assert.strictEqual(called, 0);
    assert.strictEqual(updated.submitted, false);
    assert.strictEqual(deleted.submitted, false);
    assert.strictEqual(updated.skipped, true);
    assert.strictEqual(deleted.skipped, true);
  });

  await check("Public URL changes do not create Indexing API notifications", async () => {
    const slugResult = await notifyIndexingApiForSlug("sample-job", "published");
    const changeResult = await notifyGoogleAfterPublicChange({
      slug: "sample-job",
      eventType: "published",
      notifyGoogle: true
    });
    assert.strictEqual(slugResult.submitted, false);
    assert.strictEqual(slugResult.skipped, true);
    assert.strictEqual(changeResult.indexingApi.submitted, false);
    assert.strictEqual(changeResult.indexingApi.skipped, true);
    assert.strictEqual(changeResult.sitemap, true);
  });

  await check("Admin monitoring reports Indexing API as Disabled / Not Used", () => {
    const status = connectionStatus();
    assert.strictEqual(status.indexingApiEnabled, false);
    assert.strictEqual(status.indexingApiReady, false);
    assert.strictEqual(status.indexingApiUsed, false);
    assert.strictEqual(status.indexingApiStatus, "Disabled / Not Used");
    assert.strictEqual(status.indexingWorkflow, "sitemap_search_console");
    const adminJs = fs.readFileSync(path.join(ROOT, "public", "assets", "js", "admin-seo-monitoring.js"), "utf8");
    const adminHtml = fs.readFileSync(path.join(ROOT, "private", "admin-seo-monitoring.html"), "utf8");
    assert(adminJs.includes("Disabled / Not Used"));
    assert(adminJs.includes("searchConsolePerformance"));
    assert(adminJs.includes("ga4Performance"));
    assert(adminJs.includes("apiLogs"));
    assert(adminJs.includes("Not Connected"));
    assert(adminJs.includes("Connected"));
    assert(adminJs.includes("Error"));
    assert(adminJs.includes("/api/admin/seo-monitoring/gsc/connect"));
    assert(adminHtml.includes("Connect Google Search Console"));
    assert(adminHtml.includes("Disconnect Google Search Console"));
    assert(adminHtml.includes("Search performance"));
    assert(adminHtml.includes("Google Analytics 4"));
    assert(adminHtml.includes("Google integrations"));
    assert(adminHtml.includes("Google API error logs"));
    assert(!/awaiting INDEXING_API_ENABLED=1/.test(adminJs));
    assert(!/Pending Configuration/i.test(adminJs));
  });

  await check("Search Console sitemap registration helper remains available", async () => {
    assert.strictEqual(typeof ensureSitemapRegistered, "function");
    const source = fs.readFileSync(path.join(ROOT, "server", "services", "seoGoogleNotify.service.js"), "utf8");
    assert(source.includes("submitSearchConsoleSitemap"));
    assert(source.includes("ensureSitemapRegistered"));
    assert(!source.includes("publishIndexingNotification"));
    const worker = fs.readFileSync(path.join(ROOT, "server", "services", "workers", "siteWorker.js"), "utf8");
    assert(worker.includes('name === "sitemap-refresh"'));
    assert(!worker.includes('name === "gsc-sync"'));
    assert(!/publishIndexingNotification|URL_UPDATED|URL_DELETED|indexing\.googleapis/.test(worker));
    const scheduler = fs.readFileSync(path.join(ROOT, "server", "services", "seoMonitorScheduler.js"), "utf8");
    assert(scheduler.includes("syncSeoMonitoring"));
    assert(!/publishIndexingNotification|URL_UPDATED|URL_DELETED|indexing\.googleapis/.test(scheduler));
    const queue = fs.readFileSync(path.join(ROOT, "server", "services", "sitemapRefresh.service.js"), "utf8");
    assert(queue.includes('"sitemap-refresh"'));
    assert(!/publishIndexingNotification|URL_UPDATED|URL_DELETED|indexing-api/.test(queue));
  });

  await check("10 sitemap generation failure is reported", async () => {
    const { writeSitemapFile } = require("../server/lib/sitemapGenerator");
    let failed = false;
    try {
      await writeSitemapFile({
        query: async () => {
          throw new Error("simulated db failure");
        }
      });
    } catch (err) {
      failed = /simulated db failure/.test(err.message);
    }
    assert.strictEqual(failed, true);
  });

  let sitemapXml = "";
  await check("12 generated sitemap XML is valid", async () => {
    const db = require("../server/config/db");
    const { writeSitemapFile, OUT_FILE } = require("../server/lib/sitemapGenerator");
    const result = await writeSitemapFile(db);
    sitemapXml = fs.readFileSync(OUT_FILE, "utf8");
    parseXml(sitemapXml);
    assert(result.urlCount > 0, "sitemap has no URLs");
    const jobs = fs.readFileSync(path.join(ROOT, "generated", "sitemap", "sitemap-jobs-1.xml"), "utf8");
    parseXml(jobs);
    const locs = [...jobs.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.strictEqual(locs.length, new Set(locs).size, "duplicate sitemap URLs");
    for (const loc of locs) {
      assert(/^https?:\/\//i.test(loc), `relative sitemap URL: ${loc}`);
    }
  });

  await check("11 duplicate sitemap generation does not duplicate URLs", async () => {
    const db = require("../server/config/db");
    const { writeSitemapFile } = require("../server/lib/sitemapGenerator");
    await writeSitemapFile(db);
    await writeSitemapFile(db);
    const jobs = fs.readFileSync(path.join(ROOT, "generated", "sitemap", "sitemap-jobs-1.xml"), "utf8");
    const locs = [...jobs.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.strictEqual(locs.length, new Set(locs).size);
  });

  await check("15 unauthorized users cannot access monitoring API", async () => {
    const api = await request("/api/admin/seo-monitoring");
    assert([401, 403].includes(api.status), `expected 401/403, got ${api.status}`);
    const page = await request("/admin/seo-monitoring");
    assert([302, 401, 403].includes(page.status) || /login/i.test(page.headers.location || ""), `admin page status ${page.status}`);
  });

  await check("16 homepage continues working", async () => {
    const home = await request("/");
    assert.strictEqual(home.status, 200);
  });

  await check("16 vacancy page continues working", async () => {
    const jobsXml = fs.readFileSync(path.join(ROOT, "generated", "sitemap", "sitemap-jobs-1.xml"), "utf8");
    const loc = (jobsXml.match(/<loc>([^<]+)<\/loc>/) || [])[1];
    assert(loc, "no vacancy URL in sitemap");
    const slugPath = new URL(loc).pathname;
    const page = await request(slugPath);
    assert.strictEqual(page.status, 200, `vacancy ${slugPath} status ${page.status}`);
    const canonical = (page.body.match(/<link rel="canonical" href="([^"]+)"/i) || [])[1];
    assert(canonical, "vacancy page missing canonical");
  });

  await check("public sitemap is served", async () => {
    const res = await request("/sitemap.xml");
    assert.strictEqual(res.status, 200);
    parseXml(res.body);
  });

  await check("GA4 service account JSON file and inline JSON can still configure Google auth", () => {
    const crypto = require("crypto");
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    const json = {
      client_email: "seo-monitor@example.iam.gserviceaccount.com",
      private_key: pem
    };
    const inline = inspectGoogleServiceAccount({
      GSC_SERVICE_ACCOUNT_JSON: JSON.stringify(json)
    });
    assert.strictEqual(inline.configured, true);
    assert.strictEqual(inline.authMethod, "service_account_json_inline");
    assert.strictEqual(inline.clientEmail, "seo-monitor@example.iam.gserviceaccount.com");
    const gsc = inspectSearchConsoleConfig({
      GSC_SITE_URL: "https://www.sarkarisuchnaindia.com/",
      GSC_SERVICE_ACCOUNT_JSON: JSON.stringify(json)
    });
    assert.strictEqual(gsc.configured, false);
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "gsc-sa-"));
    const filePath = path.join(dir, "gsc-service-account.json");
    fs.writeFileSync(filePath, JSON.stringify(json));
    const fromFile = inspectGoogleServiceAccount({
      GSC_SERVICE_ACCOUNT_JSON: filePath
    });
    assert.strictEqual(fromFile.configured, true);
    assert.strictEqual(fromFile.authMethod, "service_account_json_file");
    const ga4Named = inspectGoogleServiceAccount({
      GA4_SERVICE_ACCOUNT_JSON: JSON.stringify(json)
    });
    assert.strictEqual(ga4Named.configured, true);
    assert.strictEqual(ga4Named.clientEmail, "seo-monitor@example.iam.gserviceaccount.com");
    fs.unlinkSync(filePath);
    fs.rmdirSync(dir);
  });

  await check("GA4 credentials missing do not invent analytics data", async () => {
    const config = inspectGa4Config({
      GA4_PROPERTY_ID: "538207871",
      GSC_CLIENT_EMAIL: "",
      GSC_PRIVATE_KEY: ""
    });
    assert.strictEqual(config.configured, false);
    assert.strictEqual(config.propertyId, "538207871");
    assert.strictEqual(config.measurementId, "G-BP0FYV1KDE");
    const query = await queryGa4({
      env: { GA4_PROPERTY_ID: "538207871", GSC_CLIENT_EMAIL: "", GSC_PRIVATE_KEY: "" },
      requestJson: async () => {
        throw new Error("GA4 API must not be called without credentials");
      }
    });
    assert.strictEqual(query.measured, false);
    assert.strictEqual(query.connected, false);
    assert.strictEqual(query.metrics, null);
    assert.deepStrictEqual(query.pages, []);
    assert.deepStrictEqual(query.sources, []);
  });

  await check("GA4 invalid credentials return an API error and no fake metrics", async () => {
    const query = await queryGa4({
      env: {
        GA4_PROPERTY_ID: "538207871",
        GSC_CLIENT_EMAIL: "invalid@example.iam.gserviceaccount.com",
        GSC_PRIVATE_KEY: "not-a-valid-private-key"
      },
      requestJson: async () => {
        const err = new Error("invalid_grant: Invalid JWT Signature.");
        err.statusCode = 400;
        throw err;
      }
    });
    assert.strictEqual(query.measured, false);
    assert.strictEqual(query.connected, false);
    assert.strictEqual(query.metrics, null);
    assert(query.error);
    assert(!/BEGIN PRIVATE KEY/.test(query.error));
  });

  await check("GA4 API response parsing reads visitors, pages and sources", () => {
    const totals = parseGa4Totals({
      metricHeaders: [{ name: "activeUsers" }, { name: "sessions" }, { name: "screenPageViews" }],
      rows: [{ metricValues: [{ value: "12" }, { value: "18" }, { value: "40" }] }]
    });
    assert.strictEqual(totals.visitors, 12);
    assert.strictEqual(totals.sessions, 18);
    assert.strictEqual(totals.pageViews, 40);
    const pages = parseGa4TopPages({
      dimensionHeaders: [{ name: "pagePath" }],
      metricHeaders: [{ name: "screenPageViews" }, { name: "activeUsers" }],
      rows: [{ dimensionValues: [{ value: "/latest-job" }], metricValues: [{ value: "9" }, { value: "7" }] }]
    });
    assert.strictEqual(pages[0].pagePath, "/latest-job");
    assert.strictEqual(pages[0].pageViews, 9);
    const sources = parseGa4TrafficSources({
      dimensionHeaders: [{ name: "sessionDefaultChannelGroup" }],
      metricHeaders: [{ name: "sessions" }, { name: "activeUsers" }],
      rows: [{ dimensionValues: [{ value: "Organic Search" }], metricValues: [{ value: "11" }, { value: "8" }] }]
    });
    assert.strictEqual(sources[0].channel, "Organic Search");
    assert.strictEqual(sources[0].sessions, 11);
    assert.strictEqual(DEFAULT_PROPERTY_ID, "538207871");
    assert.strictEqual(EXISTING_MEASUREMENT_ID, "G-BP0FYV1KDE");
  });

  await check("GA4 queryGa4 parses a mocked Data API response", async () => {
    const crypto = require("crypto");
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    const env = {
      GA4_PROPERTY_ID: "538207871",
      GSC_CLIENT_EMAIL: "seo-monitor@example.iam.gserviceaccount.com",
      GSC_PRIVATE_KEY: pem
    };
    const query = await queryGa4({
      env,
      requestJson: async ({ hostname, path }) => {
        if (hostname === "oauth2.googleapis.com") return { access_token: "ya29.test-token-value" };
        if (String(path).includes(":runReport") && String(path).includes("properties/538207871")) {
          return {
            metricHeaders: [{ name: "activeUsers" }, { name: "sessions" }, { name: "screenPageViews" }],
            dimensionHeaders: [{ name: "pagePath" }],
            rows: [{ dimensionValues: [{ value: "/" }], metricValues: [{ value: "5" }, { value: "6" }, { value: "7" }] }]
          };
        }
        throw new Error(`unexpected GA4 request ${hostname} ${path}`);
      }
    });
    assert.strictEqual(query.measured, true);
    assert.strictEqual(query.metrics.visitors, 5);
    assert.strictEqual(query.metrics.sessions, 6);
    assert.strictEqual(query.metrics.pageViews, 7);
    const serialized = JSON.stringify(query);
    assert(!serialized.includes("ya29.test-token-value"));
    assert(!serialized.includes("PRIVATE KEY"));
  });

  await check("Search Console existing property and missing-credential behavior remain unchanged", async () => {
    const property = inspectSearchConsoleConfig({
      GSC_SITE_URL: "https://www.sarkarisuchnaindia.com/",
      GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "",
      GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "",
      GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY: ""
    });
    assert.strictEqual(property.siteUrl, "https://www.sarkarisuchnaindia.com/");
    const query = await querySearchConsole({
      env: {
        GSC_SITE_URL: "https://www.sarkarisuchnaindia.com/",
        GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "",
        GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "",
        GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY: ""
      }
    });
    assert.strictEqual(query.measured, false);
    const tracking = fs.readFileSync(path.join(ROOT, "server", "templates", "template.html"), "utf8");
    assert(tracking.includes("G-BP0FYV1KDE"));
  });

  await check("Dashboard GET uses stored snapshots and does not call live Google APIs", async () => {
    const source = fs.readFileSync(path.join(ROOT, "server", "services", "seoMonitoring.service.js"), "utf8");
    const dashboardFn = source.slice(source.indexOf("async function dashboard()"), source.indexOf("module.exports"));
    assert(!dashboardFn.includes("querySearchConsole("));
    assert(!dashboardFn.includes("probeSearchConsoleAccess("));
    assert(!dashboardFn.includes("listSearchConsoleSitemaps("));
    assert(!dashboardFn.includes("queryGa4("));
    assert(!dashboardFn.includes("probeGa4Access("));
    const data = await dashboard();
    assert.strictEqual(data.searchConsolePerformance.fromSnapshot, true);
    assert.strictEqual(data.ga4Performance.fromSnapshot, true);
    assert(["Connected", "Not Connected", "Error"].includes(data.searchConsole.connectionState));
    assert(["Connected", "Not Connected", "Error"].includes(data.ga4.connectionState));
    if (!data.ga4.configured) {
      assert.strictEqual(data.ga4Performance.measured, false);
      assert.strictEqual(data.ga4Performance.metrics, null);
    }
    if (!data.searchConsole.configured) {
      assert.strictEqual(data.searchConsolePerformance.measured, false);
    }
    const json = JSON.stringify(data);
    assert(!/BEGIN [A-Z ]*PRIVATE KEY/.test(json));
    assert(!/"privateKey"/.test(json));
    assert(!/"access_token"/.test(json));
    assert(!/ya29\./.test(json));
  });

  await check("GA4 snapshot storage and missing-credential sync are logged", async () => {
    const before = await seoRepo.listApiLogs(5);
    const result = await syncGa4();
    assert.strictEqual(result.ok, false);
    if (!inspectGa4Config().configured) {
      assert.strictEqual(result.measured, false);
      assert.strictEqual(result.error, "GA4 credentials are not configured");
    }
    const stored = await seoRepo.getState("ga4_sync");
    assert(stored && stored.at);
    const logs = await seoRepo.listApiLogs(10);
    assert(logs.some((row) => row.api_name === "ga4"));
    assert(logs.length >= before.length);
    const previousSuccess = await seoRepo.getState("ga4_sync_success");
    const snapshot = {
      at: new Date().toISOString(),
      measured: true,
      propertyId: "538207871",
      metrics: { visitors: 3, sessions: 4, pageViews: 5 },
      pages: [{ pagePath: "/", pageViews: 5, visitors: 3 }],
      sources: [{ channel: "Direct", sessions: 4, visitors: 3 }],
      range: { startDate: "28daysAgo", endDate: "yesterday" }
    };
    await seoRepo.setState("ga4_sync_success", snapshot);
    const readBack = await seoRepo.getState("ga4_sync_success");
    assert.strictEqual(readBack.metrics.visitors, 3);
    if (!inspectGa4Config().configured) {
      const data = await dashboard();
      assert.strictEqual(data.ga4Performance.measured, false);
      assert.strictEqual(data.ga4Performance.metrics, null);
    }
    await seoRepo.setState("ga4_sync_success", previousSuccess);
  });

  await check("Combined monitoring sync keeps Indexing API unused", async () => {
    const result = await syncSeoMonitoring({ inspect: false });
    assert(result.searchConsole);
    assert(result.ga4);
    const status = connectionStatus();
    assert.strictEqual(status.indexingApiStatus, "Disabled / Not Used");
    const json = JSON.stringify(result);
    assert(!/"privateKey"/.test(json));
    assert(!/"access_token"/.test(json));
  });

  await check("Scheduler restart clears a stale Redis lock and duplicate start is blocked", async () => {
    assert.strictEqual(isPidAlive(process.pid), true);
    assert.strictEqual(isPidAlive(99999999), false);
    const previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    assert.strictEqual(startSeoMonitorScheduler(), null);
    process.env.NODE_ENV = previousEnv;
    const schedulerSource = fs.readFileSync(path.join(ROOT, "server", "services", "seoMonitorScheduler.js"), "utf8");
    assert(schedulerSource.includes("isPidAlive"));
    assert(schedulerSource.includes("if (timer) return"));
    const redis = require("../server/config/redis");
    if (!redis.isOpen) {
      try {
        await redis.connect();
      } catch {
        return;
      }
    }
    if (!redis.isOpen) return;
    const previousLock = await redis.get(LOCK_KEY);
    await redis.set(LOCK_KEY, "99999999", { EX: 60 });
    const acquired = await acquireLeader();
    assert.strictEqual(acquired, true);
    const owner = await redis.get(LOCK_KEY);
    assert.strictEqual(owner, String(process.pid));
    await releaseLeader();
    if (previousLock) await redis.set(LOCK_KEY, previousLock, { EX: 60 });
    const first = tick("test-duplicate");
    const second = tick("test-duplicate-2");
    const secondResult = await second;
    assert.strictEqual(secondResult.skipped, true);
    await first;
    stopSeoMonitorScheduler();
  });

  await check("Frontend monitoring assets never include private keys or access tokens", () => {
    const files = [
      "public/assets/js/admin-seo-monitoring.js",
      "private/admin-seo-monitoring.html",
      "server/controllers/admin/seoMonitoring.controller.js"
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
      assert(!/BEGIN [A-Z ]*PRIVATE KEY/.test(text), rel);
      assert(!/GSC_PRIVATE_KEY/.test(text), rel);
      assert(!/access_token/.test(text), rel);
    }
    const stamp = new Date("2026-12-30T12:00:00.000Z");
    const cleaned = stripSecrets({
      clientEmail: "seo@example.iam.gserviceaccount.com",
      privateKey: "secret",
      created_at: stamp,
      nested: { access_token: "ya29.abc", visitors: 1 }
    });
    assert.strictEqual(cleaned.clientEmail, "seo@example.iam.gserviceaccount.com");
    assert.strictEqual(cleaned.privateKey, undefined);
    assert.strictEqual(cleaned.nested.access_token, undefined);
    assert.strictEqual(cleaned.nested.visitors, 1);
    assert.strictEqual(cleaned.created_at, stamp);
  });

  const failed = results.filter((row) => !row.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
  try {
    const db = require("../server/config/db");
    await db.end();
  } catch {
    // ignore
  }
  try {
    const redis = require("../server/config/redis");
    if (redis.isOpen) await redis.quit();
  } catch {
    // ignore
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
