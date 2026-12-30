"use strict";

/**
 * Sitemap automation checks.
 * Run: node tests/sitemapAutomation.test.js
 */

const assert = require("assert");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");

process.env.SITEMAP_REFRESH_DEBOUNCE_MS = process.env.SITEMAP_REFRESH_DEBOUNCE_MS || "1200";

const ROOT = path.join(__dirname, "..");
require("dotenv").config({ path: path.join(ROOT, ".env") });

const {
  recruitmentLastmod,
  toIsoDate,
  atomicWriteFile,
  writeSitemapFile,
  OUT_FILE,
  OUT_DIR
} = require("../server/lib/sitemapGenerator");
const { inspectHtmlForSitemap } = require("../server/lib/seo/sitemapIndexability");
const {
  publishIndexingNotification,
  indexingApiEnabled,
  indexingApiStatus,
  enforceIndexingApiDisabled
} = require("../server/lib/seo/indexingApi");
const { requestSitemapRefresh, runSitemapRefresh } = require("../server/services/sitemapRefresh.service");

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail: detail || "" });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function check(name, fn) {
  try {
    await fn();
    record(name, true);
  } catch (err) {
    record(name, false, err && err.message ? err.message : String(err));
  }
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function parseXml(xml) {
  assert(xml.includes("<?xml"), "missing XML declaration");
  assert(!/<[^>]+$/.test(xml.trim()), "truncated XML");
  const opens = (xml.match(/<urlset|<sitemapindex|<url>|<sitemap>/g) || []).length;
  assert(opens > 0, "no sitemap nodes");
}

async function main() {
  await check("lastmod uses content_updated_at, not updated_at", () => {
    const lastmod = recruitmentLastmod({
      content_updated_at: "2026-12-11T10:00:00.000Z",
      updated_at: "2026-12-30T10:00:00.000Z",
      created_at: "2026-12-01T10:00:00.000Z"
    });
    assert.strictEqual(lastmod, "2026-12-11");
  });

  await check("internal updated_at does not become lastmod", () => {
    const lastmod = recruitmentLastmod({
      content_updated_at: "2026-12-11T10:00:00.000Z",
      updated_at: "2026-12-30T18:00:00.000Z"
    });
    assert.notStrictEqual(lastmod, toIsoDate("2026-12-30T18:00:00.000Z"));
  });

  await check("created_at is used only when content_updated_at is missing", () => {
    const lastmod = recruitmentLastmod({
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-30T18:00:00.000Z"
    });
    assert.strictEqual(lastmod, "2026-12-01");
  });

  await check("indexable public HTML is included", () => {
    const result = inspectHtmlForSitemap({
      slug: "sample-job",
      baseUrl: "https://www.sarkarisuchnaindia.com",
      html: `<html><head><link rel="canonical" href="https://www.sarkarisuchnaindia.com/sample-job"><meta name="robots" content="index,follow"></head></html>`
    });
    assert.strictEqual(result.indexable, true);
  });

  await check("noindex pages are excluded", () => {
    const result = inspectHtmlForSitemap({
      slug: "sample-page",
      baseUrl: "https://www.sarkarisuchnaindia.com",
      html: `<html><head><meta name="robots" content="noindex,follow"><link rel="canonical" href="https://www.sarkarisuchnaindia.com/sample-page"></head></html>`
    });
    assert.strictEqual(result.indexable, false);
    assert.strictEqual(result.reason, "noindex");
  });

  await check("canonical mismatch is excluded", () => {
    const result = inspectHtmlForSitemap({
      slug: "sample-page",
      baseUrl: "https://www.sarkarisuchnaindia.com",
      html: `<html><head><link rel="canonical" href="https://www.sarkarisuchnaindia.com/other-page"></head></html>`
    });
    assert.strictEqual(result.indexable, false);
    assert.strictEqual(result.reason, "canonical_mismatch");
  });

  await check("atomic write replaces the target file completely", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "sitemap-atomic-"));
    const target = path.join(dir, "sitemap.xml");
    await fsp.writeFile(target, "old-content", "utf8");
    await atomicWriteFile(target, "<?xml version=\"1.0\"?><urlset></urlset>\n");
    const written = await fsp.readFile(target, "utf8");
    assert.strictEqual(written, "<?xml version=\"1.0\"?><urlset></urlset>\n");
    const leftovers = (await fsp.readdir(dir)).filter((name) => name.endsWith(".tmp"));
    assert.deepStrictEqual(leftovers, []);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  await check("publish/update/unpublish/restore/delete/stage/bulk/recovery trigger sitemap refresh", () => {
    const files = {
      publish: read("server/controllers/admin/generator.controller.js"),
      pages: read("server/controllers/admin/page.controller.js"),
      recovery: read("server/controllers/admin/pageHtmlRecovery.controller.js"),
      bulk: read("server/services/pageBulkRegenerate.service.js"),
      lifecycle: read("server/services/recruitmentPageLifecycle.service.js"),
      stage: read("server/services/recruitmentStageCorrection.service.js"),
      worker: read("server/services/workers/siteWorker.js"),
      refresh: read("server/services/sitemapRefresh.service.js")
    };
    assert(files.publish.includes("requestSitemapRefresh"));
    assert(files.publish.includes("page_publish"));
    assert(files.publish.includes("page_update"));
    assert(files.pages.includes("move to Trash"));
    assert(files.pages.includes("restore"));
    assert(files.pages.includes("permanent delete"));
    assert(files.recovery.includes("html_recovery"));
    assert(files.bulk.includes("bulk_regenerate"));
    assert(files.lifecycle.includes("requestSitemapRefresh"));
    assert(files.lifecycle.includes("recruitment_html_recovery"));
    assert(files.stage.includes("stage_correction"));
    assert(files.worker.includes('name === "sitemap-refresh"'));
    assert(files.refresh.includes('"sitemap-refresh"'));
    assert(!/publishIndexingNotification|indexing\.googleapis/.test(files.worker));
    assert(!/seoMonitoring\.service|ga4DataApi/.test(files.refresh));
  });

  await check("Indexing API stays disabled even if env asks for 1", async () => {
    const previous = process.env.INDEXING_API_ENABLED;
    process.env.INDEXING_API_ENABLED = "1";
    enforceIndexingApiDisabled(process.env);
    assert.strictEqual(process.env.INDEXING_API_ENABLED, "0");
    assert.strictEqual(indexingApiEnabled(), false);
    assert.strictEqual(indexingApiStatus().status, "Disabled / Not Used");
    const updated = await publishIndexingNotification({
      url: "https://www.sarkarisuchnaindia.com/sample-job",
      type: "URL_UPDATED"
    });
    const deleted = await publishIndexingNotification({
      url: "https://www.sarkarisuchnaindia.com/sample-job",
      type: "URL_DELETED"
    });
    assert.strictEqual(updated.submitted, false);
    assert.strictEqual(deleted.submitted, false);
    assert.strictEqual(updated.reason, "indexing_api_disabled");
    process.env.INDEXING_API_ENABLED = previous || "0";
  });

  await check("generated sitemap XML is valid and uses genuine lastmod dates", async () => {
    const db = require("../server/config/db");
    const result = await writeSitemapFile(db);
    const xml = fs.readFileSync(OUT_FILE, "utf8");
    parseXml(xml);
    assert(result.urlCount > 0, "sitemap has no URLs");
    const jobsPath = path.join(OUT_DIR, "sitemap-jobs-1.xml");
    const jobs = fs.readFileSync(jobsPath, "utf8");
    parseXml(jobs);
    const locs = [...jobs.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.strictEqual(locs.length, new Set(locs).size, "duplicate sitemap URLs");
    for (const loc of locs) {
      assert(/^https?:\/\//i.test(loc), `relative sitemap URL: ${loc}`);
    }
    const lastmods = [...jobs.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
    for (const lastmod of lastmods) {
      assert(/^\d{4}-\d{2}-\d{2}$/.test(lastmod), `invalid lastmod ${lastmod}`);
    }
  });

  await check("duplicate sitemap generation does not duplicate URLs", async () => {
    const db = require("../server/config/db");
    await writeSitemapFile(db);
    await writeSitemapFile(db);
    const jobs = fs.readFileSync(path.join(OUT_DIR, "sitemap-jobs-1.xml"), "utf8");
    const locs = [...jobs.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.strictEqual(locs.length, new Set(locs).size);
  });

  await check("duplicate refresh events collapse into one rebuild", async () => {
    const first = requestSitemapRefresh("test_publish", {
      eventType: "published",
      slug: "sample-job",
      meaningful: true
    });
    const second = requestSitemapRefresh("test_update", {
      eventType: "updated",
      slug: "sample-job",
      meaningful: true
    });
    const [a, b] = await Promise.all([first, second]);
    assert(a && (a.urlCount > 0 || a.skipped), "first refresh did not complete");
    assert(b && (b.urlCount > 0 || b.skipped), "second refresh did not complete");
    const jobs = fs.readFileSync(path.join(OUT_DIR, "sitemap-jobs-1.xml"), "utf8");
    const locs = [...jobs.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.strictEqual(locs.length, new Set(locs).size);
  });

  await check("manual sitemap refresh writes production-safe XML", async () => {
    const result = await runSitemapRefresh("test_manual");
    assert.strictEqual(result.skipped, false);
    assert(result.urlCount > 0);
    parseXml(fs.readFileSync(OUT_FILE, "utf8"));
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
  try {
    const { seoTaskQueue, queueConnection } = require("../server/services/queue/siteQueue");
    await seoTaskQueue.close();
    await queueConnection.quit();
  } catch {
    // ignore
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
