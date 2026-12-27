#!/usr/bin/env node
/**
 * LOCAL-ONLY: move published recruitment pages at Document Verification, Medical
 * or Joining from homepage section Document to Result, then rebuild those pages'
 * HTML so the public badge matches. Slug, content, URLs and page_versions stay.
 *
 *   node scripts/apply-dv-medical-joining-result-section.js
 *
 * Refuses NODE_ENV=production and any DB_HOST that is not localhost.
 */
"use strict";

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const SQL_FILE = path.join(__dirname, "../db/migrations/2026-12-27-dv-medical-joining-result-section.sql");

function assertLocal() {
  const nodeEnv = String(process.env.NODE_ENV || "development").trim();
  if (nodeEnv === "production") {
    throw new Error("Refusing: NODE_ENV=production.");
  }
  const host = String(process.env.DB_HOST || "127.0.0.1").trim().toLowerCase();
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`Refusing: DB_HOST=${process.env.DB_HOST} is not localhost.`);
  }
}

async function main() {
  assertLocal();
  const config = {
    host: process.env.DB_HOST || "127.0.0.1",
    port: parseInt(process.env.DB_PORT || "3306", 10),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || process.env.DB_PASS || "",
    database: process.env.DB_NAME || "jobportal",
    multipleStatements: true
  };
  const conn = await mysql.createConnection(config);
  try {
    const [before] = await conn.query(
      `SELECT p.id, p.slug, p.status
       FROM pages p
       INNER JOIN recruitment_events e
         ON e.recruitment_id = p.recruitment_id AND e.status = 'active'
       WHERE p.deleted = 0
         AND p.recruitment_id IS NOT NULL
         AND LOWER(TRIM(e.event_type)) IN ('dv', 'medical', 'joining')`
    );
    const sql = fs.readFileSync(SQL_FILE, "utf8");
    await conn.query(sql);
    const pipeline = require("../generator/pipeline/generatePage");
    const { embedRelatedJobsInJobHtml } = require("../server/lib/relatedJobsEmbed");
    const { getRelatedPagesForSlug } = require("../server/services/relatedPages.service");
    const { invalidatePageCaches } = require("../server/services/cache.services");
    const rebuilt = [];
    for (const row of before) {
      const [pages] = await conn.query("SELECT * FROM pages WHERE id = ? AND deleted = 0 LIMIT 1", [row.id]);
      const page = pages[0];
      if (!page) continue;
      let html = await pipeline.buildJobHtml({
        title: page.title || "",
        text: page.raw_text || "",
        slug: page.slug,
        category: page.category || "",
        normalizedStatus: String(page.status || "result").toLowerCase(),
        postName: page.post_name != null ? String(page.post_name) : null,
        totalPosts: page.total_posts != null ? String(page.total_posts) : null,
        advertisementNo: page.advertisement_no != null ? String(page.advertisement_no) : null,
        department: page.department != null ? String(page.department) : null,
        state: page.state != null ? String(page.state) : null
      });
      try {
        const relatedItems = await getRelatedPagesForSlug(page.slug, 6);
        html = embedRelatedJobsInJobHtml(html, page.slug, relatedItems);
      } catch {
        /* related jobs are optional */
      }
      await conn.query("UPDATE pages SET content = ? WHERE id = ? AND deleted = 0", [html, page.id]);
      try {
        await pipeline.writeJobHtmlFileAtomic(page.slug, html);
      } catch (err) {
        console.warn(`HTML file not replaced for /${page.slug}: ${err && err.message ? err.message : err}`);
      }
      rebuilt.push({ slug: page.slug, from: row.status, to: page.status });
    }
    if (rebuilt.length) await invalidatePageCaches(rebuilt.map((r) => r.slug)).catch(() => {});
    const moved = rebuilt.filter((r) => String(r.from || "").toLowerCase() === "document");
    console.log(`Moved ${moved.length} page(s) from Document to Result.`);
    console.log(`Rebuilt HTML for ${rebuilt.length} Document Verification / Medical / Joining page(s).`);
    for (const row of rebuilt) console.log(`  /${row.slug}  ${row.from} → ${row.to}`);
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
