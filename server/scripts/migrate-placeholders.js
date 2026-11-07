/* eslint-disable no-console */
/**
 * Rebuilds standalone pages whose stored HTML still contains `{{...}}` tokens, using the same
 * pipeline as Standalone Pages → Regenerate HTML (full applyTemplatePlaceholders — not partial regex).
 *
 * Read-only unless `--apply` is passed: the default run only lists the pages it would rebuild and the
 * pages it refuses. With `--apply` every page goes through pageBulkRegenerate.service: in one
 * transaction it locks the page row, classifies the page again from the binding, the recruitment
 * history (locking reads) and the Standalone decision, keeps the replaced HTML as a page version,
 * swaps pages.content only while the row still holds the content that was read, and writes the file
 * atomically before commit. This plan is advisory; the locked re-check decides. Recruitment,
 * recruitment-orphan, former-recruitment and unresolved pages are never rebuilt here: they change
 * only through Recruitment Details → Add Stage → Manual Publish.
 *
 * Usage (from project root): node server/scripts/migrate-placeholders.js [--apply]
 */
require("dotenv").config();
const db = require("../config/db");
const { isValidFilesystemSlug } = require("../lib/safeFilesystemPath");

const ACTOR = "script:migrate-placeholders";
const KNOWN_ARGS = new Set(["--apply"]);

function parseArgs(argv) {
  const args = (argv || []).map(String);
  const unknown = args.filter((a) => !KNOWN_ARGS.has(a));
  if (unknown.length) throw new Error(`Unknown argument: ${unknown[0]} (usage: migrate-placeholders.js [--apply])`);
  return { apply: args.includes("--apply") };
}

async function findPlaceholderPages(executor = db) {
  const [rows] = await executor.query(
    `SELECT id, slug, recruitment_id, recruitment_event_id
     FROM pages
     WHERE deleted = 0 AND content LIKE '%{{%'
     ORDER BY id`
  );
  return Array.isArray(rows) ? rows : [];
}

/**
 * Splits candidates into standalone-mutable slugs and refused pages. A classification failure
 * throws, so nothing is rebuilt when ownership cannot be read.
 */
async function planMigration(rows, { classifyPages = require("../services/pageOwnership.service").classifyPages } = {}) {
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

async function applyMigration(slugs, { regeneratePages = require("../services/pageBulkRegenerate.service").regeneratePages, batchSize } = {}) {
  const size = batchSize || require("../services/pageBulkRegenerate.service").MAX_SLUGS;
  const results = [];
  for (let i = 0; i < slugs.length; i += size) {
    const out = await regeneratePages({ slugs: slugs.slice(i, i + size), confirm: true }, { actor: ACTOR });
    results.push(...out.results);
  }
  return results;
}

async function run({ argv = process.argv.slice(2), deps = {} } = {}) {
  const { apply } = parseArgs(argv);
  const rows = await findPlaceholderPages(deps.executor);
  if (!rows.length) {
    console.log("[migrate-placeholders] No pages with placeholders found.");
    return { apply, eligible: [], refused: [], results: [] };
  }

  const { eligible, refused } = await planMigration(rows, deps);
  for (const r of refused) console.log(`[migrate-placeholders] refused /${r.slug || `#${r.id}`} (${r.reason})`);

  if (!apply) {
    for (const slug of eligible) console.log(`[migrate-placeholders] would rebuild /${slug}`);
    console.log(`[migrate-placeholders] Dry run: ${eligible.length} standalone page(s) would be rebuilt, ${refused.length} refused. Re-run with --apply to write.`);
    return { apply, eligible, refused, results: [] };
  }

  const results = await applyMigration(eligible, deps);
  const failed = results.filter((r) => r.status !== "ok");
  for (const r of failed) console.error(`[migrate-placeholders] not rebuilt /${r.slug} (${r.reason})`);
  console.log(`[migrate-placeholders] Rebuilt ${results.length - failed.length} standalone page(s); ${failed.length} failed; ${refused.length} refused.`);
  if (failed.length) process.exitCode = 1;
  return { apply, eligible, refused, results };
}

if (require.main === module) {
  run()
    .catch((err) => {
      console.error("[migrate-placeholders] Failed — nothing further was written:", err && err.message ? err.message : err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await db.end().catch(() => {});
      process.exit(process.exitCode || 0);
    });
}

module.exports = { ACTOR, parseArgs, findPlaceholderPages, planMigration, applyMigration, run };
