#!/usr/bin/env node
"use strict";

/**
 * LOCAL, READ-ONLY integrity report: stale references between Template Builder runs, Review
 * Center items, Generator drafts and pages, plus a retention dry run. Writes nothing — the whole
 * read runs in a READ ONLY transaction that is rolled back. Refuses non-local database hosts.
 *
 *   node scripts/integrity-report-readonly.js [--json] [--retention-days=30]
 */

const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
const mysql = require("mysql2/promise");
const { buildStaleReferenceReport } = require("../server/lib/integrity/staleReferenceReport");

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function arg(name, fallback = null) {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes("=") ? hit.split("=").slice(1).join("=") : true;
}

async function tableExists(conn, table) {
  const [rows] = await conn.query(
    "SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1",
    [table]
  );
  return rows.length > 0;
}

async function rowsIf(conn, table, sql, params = []) {
  if (!(await tableExists(conn, table))) return [];
  const [rows] = await conn.query(sql, params);
  return rows;
}

function readActivityLog() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "admin-activity.json"), "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function activityEvidence() {
  const list = readActivityLog();
  const ok = (e) => e && e.status === "success";
  return {
    deletedDraftIds: list.filter((e) => ok(e) && e.action === "generator_draft_delete").map((e) => Number(e.target)),
    permanentlyDeletedPageSlugs: list.filter((e) => ok(e) && e.action === "page_permanent_delete").map((e) => String(e.target))
  };
}

async function main() {
  const host = String(process.env.DB_HOST || "").trim();
  if (process.env.NODE_ENV === "production" || !LOCAL_HOSTS.has(host)) {
    console.error(`Refusing to run: this report is local-only (DB_HOST=${host || "unset"}, NODE_ENV=${process.env.NODE_ENV || "unset"}).`);
    process.exit(2);
  }
  const retentionDays = Math.max(1, Number(arg("retention-days", process.env.UPDATE_RETENTION_DAYS || 30)) || 30);
  const conn = await mysql.createConnection({
    host,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || process.env.DB_PASS,
    database: process.env.DB_NAME
  });
  try {
    await conn.query("SET SESSION TRANSACTION READ ONLY");
    await conn.query("START TRANSACTION READ ONLY");

    const runs = await rowsIf(conn, "extraction_template_runs", "SELECT id, status, draft_id, review_id FROM extraction_template_runs");
    const archivedRunIds = (await rowsIf(conn, "extraction_template_run_archive", "SELECT run_id FROM extraction_template_run_archive")).map((r) => r.run_id);
    const reviews = (
      await rowsIf(conn, "recruitment_review_queue", "SELECT id, review_status, update_id, processor_output_json FROM recruitment_review_queue")
    ).map((r) => ({ id: r.id, status: r.review_status, update_id: r.update_id, processor_output: r.processor_output_json }));
    const drafts = await rowsIf(
      conn,
      "generator_drafts",
      "SELECT id, status, published_slug, published_page_id, published_at, payload FROM generator_drafts"
    );
    const pages = await rowsIf(conn, "pages", "SELECT id, slug, deleted, created_at FROM pages");
    const recruitments = await rowsIf(conn, "recruitments", "SELECT id, lifecycle_state FROM recruitments");
    const softDeletes = await rowsIf(conn, "soft_delete_log", "SELECT entity_type, entity_id, restored_at, permanent_deleted_at FROM soft_delete_log");
    const deletedRunIds = (
      await rowsIf(conn, "extraction_template_audit", "SELECT entity_id FROM extraction_template_audit WHERE entity = 'run' AND action = 'run.deleted'")
    ).map((r) => r.entity_id);
    const [[ai]] = await conn.query(
      "SELECT AUTO_INCREMENT AS ai FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pages'"
    );

    let retention = null;
    if (await tableExists(conn, "updates")) {
      const [[row]] = await conn.query(
        `SELECT COUNT(*) AS eligible,
                COALESCE(SUM(EXISTS (SELECT 1 FROM recruitment_review_queue q WHERE q.update_id = u.id)
                  OR u.recruitment_id IS NOT NULL
                  OR EXISTS (SELECT 1 FROM updates n WHERE n.supersedes_update_id = u.id)), 0) AS referenced
         FROM updates u WHERE u.created_at < DATE_SUB(NOW(), INTERVAL ? DAY)`,
        [retentionDays]
      );
      const eligible = Number(row.eligible) || 0;
      const referenced = Number(row.referenced) || 0;
      retention = { mode: "report_only", retentionDays, eligible, referenced, removable: eligible - referenced, deleted: 0 };
    }

    const activity = activityEvidence();
    const report = buildStaleReferenceReport({
      runs,
      archivedRunIds,
      reviews,
      drafts,
      pages,
      recruitments,
      softDeletes,
      pagesAutoIncrement: ai ? ai.ai : null,
      evidence: { deletedRunIds, deletedDraftIds: activity.deletedDraftIds, permanentlyDeletedPageSlugs: activity.permanentlyDeletedPageSlugs },
      retention
    });
    report.database = { host, name: process.env.DB_NAME };

    if (arg("json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Integrity report (read-only) — ${report.database.name}@${host} — ${report.generatedAt}`);
      console.log("Totals:", report.totals);
      console.log("Findings by severity:", report.findingsBySeverity);
      for (const f of report.findings) {
        const ref = f.ref ? ` → ${f.ref.entity} #${f.ref.id != null ? f.ref.id : "?"}${f.ref.slug ? ` (/${f.ref.slug})` : ""}: ${f.ref.state}` : "";
        console.log(`[${f.severity}] ${f.kind}: ${f.entity}${f.id != null ? ` #${f.id}` : ""}${f.status ? ` (${f.status})` : ""}${ref}${f.note ? ` — ${f.note}` : ""}`);
      }
      console.log("Retention dry run:", retention || "updates table not present");
    }
  } finally {
    await conn.query("ROLLBACK").catch(() => {});
    await conn.end();
  }
}

main().catch((err) => {
  console.error("integrity report failed:", err && err.message ? err.message : err);
  process.exit(1);
});
