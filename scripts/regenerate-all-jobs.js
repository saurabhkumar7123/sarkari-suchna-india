"use strict";

/**
 * Rebuilds the published HTML of every live standalone page with the current generator
 * (sectionBuilder, template, etc.).
 *
 * Read-only unless `--apply` is passed: the default run lists the pages it would rebuild and the
 * pages it refuses. With `--apply` every page goes through the same guarded path as Recruitment
 * Manager → Standalone Pages → Regenerate HTML (pageBulkRegenerate.service): under the page row lock
 * it classifies the page again (binding, recruitment history, Standalone decision), keeps the
 * replaced HTML as a page version, swaps pages.content only while the row still holds what was read,
 * and writes generated/jobs/{slug}.html atomically before commit — so file and row never diverge.
 * Recruitment, recruitment-orphan, former-recruitment and unresolved pages are never rebuilt here:
 * they change only through Recruitment Details → Add Stage → Manual Publish.
 *
 * Usage (from project root): node scripts/regenerate-all-jobs.js [--apply]
 */

require("dotenv").config();

const db = require("../server/config/db");
const { isValidFilesystemSlug } = require("../server/lib/safeFilesystemPath");

const ACTOR = "script:regenerate-all-jobs";
const KNOWN_ARGS = new Set(["--apply"]);

function parseArgs(argv) {
  const args = (argv || []).map(String);
  const unknown = args.filter((a) => !KNOWN_ARGS.has(a));
  if (unknown.length) throw new Error(`Unknown argument: ${unknown[0]} (usage: regenerate-all-jobs.js [--apply])`);
  return { apply: args.includes("--apply") };
}

async function findLivePages(executor = db) {
  const [rows] = await executor.query("SELECT id, slug, recruitment_id, recruitment_event_id FROM pages WHERE deleted = 0 ORDER BY id");
  return Array.isArray(rows) ? rows : [];
}

/** A classification failure throws, so nothing is rebuilt when ownership cannot be read. */
async function planRegeneration(rows, { classifyPages = require("../server/services/pageOwnership.service").classifyPages } = {}) {
  const ownership = await classifyPages(rows);
  const eligible = [];
  const refused = [];
  for (const row of rows) {
    const slug = String(row.slug || "").trim();
    const own = ownership.get(Number(row.id));
    if (!slug || !isValidFilesystemSlug(slug)) refused.push({ id: Number(row.id), slug, reason: "page_slug_unsafe" });
    else if (!own || !own.standaloneMutable) refused.push({ id: Number(row.id), slug, reason: own ? own.classification : "unresolved" });
    else eligible.push(slug);
  }
  return { eligible, refused };
}

async function run({ argv = process.argv.slice(2), deps = {} } = {}) {
  const { apply } = parseArgs(argv);
  const rows = await findLivePages(deps.executor);
  const { eligible, refused } = await planRegeneration(rows, deps);
  if (refused.length) console.log(`Refused ${refused.length} recruitment-managed / unresolved page(s): ${refused.map((r) => `${r.slug || `#${r.id}`} (${r.reason})`).join(", ")}`);

  if (!apply) {
    console.log(`Dry run: ${eligible.length} standalone page(s) would be rebuilt. Re-run with --apply to write.`);
    return { apply, eligible, refused, results: [] };
  }

  const regenerateOne = deps.regenerateOne || require("../server/services/pageBulkRegenerate.service").regenerateOne;
  const results = [];
  for (const slug of eligible) {
    try {
      results.push(await regenerateOne(slug, { actor: ACTOR }));
    } catch (err) {
      results.push({ slug, status: "failed", reason: err && err.message ? err.message : "failed" });
    }
  }
  const failed = results.filter((r) => r.status !== "ok");
  if (results.length - failed.length > 0) {
    try {
      await require("../server/lib/sitemapGenerator").writeSitemapFile(db);
    } catch (e) {
      console.warn(`regenerate-all-jobs: sitemap failed: ${e && e.message}`);
    }
  }
  console.log(`Regenerated ${results.length - failed.length} standalone page(s); ${failed.length} failed; ${refused.length} refused.`);
  if (failed.length) {
    console.error(`Failed: ${failed.map((r) => `${r.slug} (${r.reason})`).join(", ")}`);
    process.exitCode = 1;
  }
  return { apply, eligible, refused, results };
}

if (require.main === module) {
  run()
    .catch((err) => {
      console.error("regenerate-all-jobs failed — nothing further was written:", err && err.message ? err.message : err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await db.end().catch(() => {});
      process.exit(process.exitCode || 0);
    });
}

module.exports = { ACTOR, parseArgs, findLivePages, planRegeneration, run };
