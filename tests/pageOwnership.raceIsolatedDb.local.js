"use strict";

/**
 * LOCAL ONLY — ownership races of Standalone Regenerate and migrate-placeholders --apply against a
 * REAL, ISOLATED MySQL server (InnoDB locking is what is under test, so Jest mocks cannot prove it).
 *
 * Not a Jest test (Jest blocks MySQL). Needs a throw-away MySQL instance that is NOT the project
 * database: a separate server on a non-3306 port and an empty database named ssi_iso_*. The schema is
 * built from the repository migrations (plus the pending page-management-classifications migration,
 * applied to this throw-away database only). File writes, cache, related pages and logger are stubbed;
 * every DB statement (ownership, regenerate, page link, migrate-placeholders) is real.
 *
 *   SSI_ALLOW_ISOLATED_MYSQL_TEST=1 DB_HOST=127.0.0.1 DB_PORT=3319 DB_USER=root DB_PASSWORD= \
 *     DB_NAME=ssi_iso_ownrace node tests/pageOwnership.raceIsolatedDb.local.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const REPO = path.join(__dirname, "..");
const host = String(process.env.DB_HOST || "").trim();
const port = Number(process.env.DB_PORT || 0);
const dbName = String(process.env.DB_NAME || "").trim();
if (process.env.SSI_ALLOW_ISOLATED_MYSQL_TEST !== "1") {
  console.error("refusing: set SSI_ALLOW_ISOLATED_MYSQL_TEST=1");
  process.exit(2);
}
if (!["127.0.0.1", "localhost", "::1"].includes(host) || !port || port === 3306 || !/^ssi_iso_[a-z0-9_]+$/.test(dbName) || process.env.NODE_ENV === "production") {
  console.error(`refusing: needs a local isolated server (DB_HOST=${host}, DB_PORT=${port}, DB_NAME=${dbName}); port 3306 / other database names are never used`);
  process.exit(2);
}
delete process.env.DB_PASS;

const { storeEnvFor } = require("./setup/testEnv");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-iso-ownrace-"));
Object.assign(process.env, storeEnvFor(tmpRoot), { LOG_DIR: path.join(tmpRoot, "logs"), LOG_LEVEL: "error", DB_POOL_LIMIT: "16" });

/* ----------------------------- side-effect stubs ----------------------------- */
function stub(rel, exportsObj) {
  const file = require.resolve(rel.startsWith(".") || rel.includes("/") ? path.join(REPO, rel) : rel);
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
const sha = (t) => crypto.createHash("sha256").update(String(t == null ? "" : t), "utf8").digest("hex");
const quietLogger = { info() {}, warn() {}, error() {}, debug() {}, child() { return quietLogger; } };
const htmlFiles = new Map();
const fileGates = new Map();
const buildHooks = new Map();
stub("dotenv", { config: () => ({ parsed: {} }) });
stub("server/utils/logger", quietLogger);
stub("server/services/cache.services", { invalidatePageCaches: async () => {} });
stub("server/lib/sitemapGenerator", { writeSitemapFile: async () => {} });
stub("server/lib/generatorActivity", { logGeneratorActivity: async () => {}, formatPageTarget: (s) => s });
stub("server/lib/relatedJobsEmbed", { embedRelatedJobsInJobHtml: (h) => h });
stub("server/services/relatedPages.service", { getRelatedPagesForSlug: async () => [] });
stub("server/services/adminActivity.service", { recordActivity: async () => {}, listActivity: async () => ({ data: [], pagination: {} }), countActivity: async () => 0 });
const rebuilt = ({ title, text, raw_text: rawText }) => `<html><h1>${title}</h1><pre>${text !== undefined ? text : rawText}</pre><!-- regenerated --></html>`;
stub("generator/pipeline/generatePage", {
  JOBS_DIR: path.join(tmpRoot, "jobs"),
  createSlug: (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-"),
  buildJobHtml: async (input) => {
    const hook = buildHooks.get(input.slug);
    if (hook) await hook();
    return rebuilt(input);
  },
  htmlSha256: (html) => sha(html),
  writeJobHtmlFileAtomic: async (slug, html) => {
    const gate = fileGates.get(slug);
    if (gate) {
      gate.markReached();
      await gate.released;
    }
    htmlFiles.set(slug, html);
  },
  writeJobHtmlFile: async (slug, html) => htmlFiles.set(slug, html)
});

const db = require("../server/config/db");
const { applyMissingMigrations } = require("../scripts/lib/localDevBootstrap");
const unifiedMigration = require("../scripts/apply-recruitment-unified-publish-migration");

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
}
const q = async (sql, params) => (await db.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0] || null;
const AUDIT = { actor: "iso-admin", actorId: "1", requestId: "iso", ip: "127.0.0.1", userAgent: "iso", workflow: "iso" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOLD_MS = 900;

function gateFor(slug) {
  let markReached;
  let release;
  const reached = new Promise((r) => (markReached = r));
  const released = new Promise((r) => (release = r));
  const gate = { reached, released, markReached, release };
  fileGates.set(slug, gate);
  return gate;
}
/** True when `promise` is still unsettled after `ms` (i.e. it is waiting for a lock). */
async function stillPending(promise, ms = HOLD_MS) {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true)
  );
  await sleep(ms);
  return !settled;
}
function track(promise) {
  const t = { done: false, at: 0, value: undefined, error: undefined };
  t.promise = promise.then(
    (v) => Object.assign(t, { done: true, at: Date.now(), value: v }),
    (e) => Object.assign(t, { done: true, at: Date.now(), error: e })
  );
  return t;
}

let seq = 0;
async function insRecruitment(label) {
  seq += 1;
  return Number((await q("INSERT INTO recruitments (title, slug, lifecycle_state) VALUES (?, ?, 'announced')", [`${label} ${seq}`, `rec-${label}-${seq}`])).insertId);
}
async function insPage(slug, { content = null, recruitmentId = null, eventId = null } = {}) {
  const row = { title: `Title ${slug}`, raw_text: `[Section: Short Information]\nText of ${slug}` };
  const id = Number(
    (
      await q(
        "INSERT INTO pages (title, slug, content, raw_text, status, category, deleted, recruitment_id, recruitment_event_id) VALUES (?, ?, ?, ?, 'latest job', '', 0, ?, ?)",
        [row.title, slug, content == null ? `<html>published ${slug}</html>` : content, row.raw_text, recruitmentId, eventId]
      )
    ).insertId
  );
  return { id, slug, ...row };
}
const pageRow = (id) => one("SELECT id, slug, deleted, recruitment_id, recruitment_event_id, content FROM pages WHERE id = ?", [id]);
const preRegenerateVersions = async (id) => Number((await one("SELECT COUNT(*) AS n FROM page_versions WHERE page_id = ? AND snapshot_reason = 'pre_regenerate'", [id])).n);

const history = {
  page_version: (pageId, rid, slug) =>
    ["INSERT INTO page_versions (page_id, version_no, recruitment_id, snapshot_reason, slug, title, raw_text, html, content_sha256, actor) VALUES (?, 900, ?, 'pre_publish_update', ?, 'old', 'old', '<html>old</html>', ?, 'race')", [pageId, rid, slug, sha("old")]],
  published_draft: (pageId, rid, slug) =>
    ["INSERT INTO generator_drafts (title, payload, status, published_slug, published_page_id, published_at, recruitment_id) VALUES ('race', '{}', 'published', ?, ?, NOW(), ?)", [slug, pageId, rid]],
  update_workspace: (pageId, rid, slug) =>
    ["INSERT INTO recruitment_update_workspaces (recruitment_id, event_type, status, base_page_id, base_page_slug, created_by) VALUES (?, 'admit_card', 'discarded', ?, ?, 'race')", [rid, pageId, slug]],
  association_audit: (pageId, rid) => [
    "INSERT INTO automation_audit_log (event_type, category, actor, entity_type, entity_id, action, status, detail_json) VALUES ('association_change', 'workflow', 'race', 'page', ?, 'page.recruitment.unlink', 'success', ?)",
    [pageId, JSON.stringify({ previous: { recruitmentId: rid, recruitmentEventId: null }, next: { recruitmentId: null, recruitmentEventId: null } })]
  ]
};

async function main() {
  const where = await one("SELECT @@port AS p, DATABASE() AS d, @@transaction_isolation AS iso, VERSION() AS v");
  console.log(`isolated server ${host}:${where.p} / ${where.d} (MySQL ${where.v}, ${where.iso})`);
  if (Number(where.p) === 3306 || where.d !== dbName) throw new Error("connected to the wrong server / database");
  const existing = await one("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()");
  if (Number(existing.n) > 0) throw new Error(`${dbName} is not empty; create a fresh ssi_iso_* database for each run`);
  await applyMissingMigrations({ host, port, user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "", database: dbName });
  await unifiedMigration.applyTo(db, () => {});
  const migration = fs.readFileSync(path.join(REPO, "db/migrations/2026-11-05-page-management-classifications.sql"), "utf8").replace(/^\s*--.*$/gm, "").trim();
  await db.query(migration);

  const ownershipRepo = require("../server/repositories/pageOwnership.repository");
  ownershipRepo.resetSchemaCache();
  const pageLink = require("../server/services/recruitmentPageLink.service");
  const bulk = require("../server/services/pageBulkRegenerate.service");
  const script = require("../server/scripts/migrate-placeholders");
  const regen = async (slug) => (await bulk.regeneratePages({ slugs: [slug], confirm: true }, { actor: "iso-admin" })).results[0];
  const reasonOf = (r) => (r.status === "ok" ? "ok" : r.reason);

  /* ---- 1. binding that arrives while Regenerate holds the locks waits until Regenerate commits ---- */
  {
    const R = await insRecruitment("bind-after");
    const P = await insPage("race-bind-waits");
    const gate = gateFor(P.slug);
    const regenT = track(regen(P.slug));
    await gate.reached;
    const linkT = track(pageLink.linkPage({ page_id: P.id, recruitment_id: R }, AUDIT));
    check("1 binding during Regenerate: linkPage waits for the page row lock", await stillPending(linkT.promise));
    check("1 ... page still unbound while Regenerate holds the lock", (await pageRow(P.id)).recruitment_id == null);
    gate.release();
    await regenT.promise;
    await linkT.promise;
    check("1 ... Regenerate (standalone at its check) committed first", reasonOf(regenT.value) === "ok" && !linkT.error && regenT.at <= linkT.at, { regen: regenT.value, link: linkT.error && linkT.error.code });
    const row = await pageRow(P.id);
    check("1 ... then the binding applied; regenerated HTML + pre_regenerate version (recruitment_id NULL) kept", Number(row.recruitment_id) === R && row.content === rebuilt(P) && htmlFiles.get(P.slug) === rebuilt(P) && Boolean(await one("SELECT id FROM page_versions WHERE page_id = ? AND snapshot_reason = 'pre_regenerate' AND recruitment_id IS NULL", [P.id])));
    fileGates.delete(P.slug);
    check("1 ... a later Standalone Regenerate of the now-bound page is refused", reasonOf(await regen(P.slug)) === "recruitment_page");
  }

  /* ---- 2. Regenerate that arrives while a binding transaction is open waits, then refuses ---- */
  for (const unchangedHtml of [false, true]) {
    const R = await insRecruitment("bind-first");
    const slug = unchangedHtml ? "race-bind-first-same-html" : "race-bind-first";
    const P = await insPage(slug, { content: unchangedHtml ? rebuilt({ title: `Title ${slug}`, text: `[Section: Short Information]\nText of ${slug}` }) : null });
    const before = await pageRow(P.id);
    const binder = await db.getConnection();
    await binder.beginTransaction();
    await binder.query("SELECT id FROM pages WHERE id = ? FOR UPDATE", [P.id]);
    await binder.query("UPDATE pages SET recruitment_id = ? WHERE id = ?", [R, P.id]);
    const regenT = track(regen(P.slug));
    const label = unchangedHtml ? "2b (HTML unchanged path)" : "2a";
    check(`${label} open binding: Regenerate waits for the page row lock`, await stillPending(regenT.promise));
    await binder.commit();
    binder.release();
    await regenT.promise;
    check(`${label} ... after the binding commits, Regenerate refuses (recruitment page)`, reasonOf(regenT.value) === "recruitment_page", regenT.value);
    check(`${label} ... row content, versions and file untouched`, (await pageRow(P.id)).content === before.content && (await preRegenerateVersions(P.id)) === 0 && !htmlFiles.has(P.slug));
  }

  /* ---- 3. bind + unbind between the pre-check and the write: recruitment_id IS NULL again ---- */
  {
    const R = await insRecruitment("bind-unbind");
    const P = await insPage("race-bind-unbind");
    buildHooks.set(P.slug, async () => {
      await pageLink.linkPage({ page_id: P.id, recruitment_id: R }, AUDIT);
      await q("UPDATE pages SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id = ?", [P.id]); // unbound by another workflow (e.g. a recruitment delete)
    });
    const out = await regen(P.slug);
    buildHooks.delete(P.slug);
    const row = await pageRow(P.id);
    check("3 bind + unbind after the pre-check: the row is unbound again (old recruitment_id IS NULL check would pass)", row.recruitment_id == null);
    check("3 ... the locked re-classification sees the association history → refused (former recruitment)", reasonOf(out) === "classification_review_required", out);
    check("3 ... nothing written", row.content === `<html>published ${P.slug}</html>` && (await preRegenerateVersions(P.id)) === 0 && !htmlFiles.has(P.slug));
  }

  /* ---- 4. history inserted by others while Regenerate holds the locks waits until it commits ---- */
  {
    const R = await insRecruitment("history-after");
    const P = await insPage("race-history-waits");
    const gate = gateFor(P.slug);
    const regenT = track(regen(P.slug));
    await gate.reached;
    const inserts = {};
    for (const [source, build] of Object.entries(history)) {
      const [sql, params] = build(P.id, R, P.slug);
      inserts[source] = track(db.query(sql, params));
    }
    inserts.standalone_decision = track(
      db.query("INSERT INTO page_management_classifications (page_id, classification, slug_at_decision, reason, decided_by) VALUES (?, 'standalone', ?, 'race', 'race')", [P.id, P.slug])
    );
    await sleep(HOLD_MS);
    for (const [source, t] of Object.entries(inserts)) check(`4 concurrent ${source} insert for the page waits while Regenerate holds the locks`, !t.done, t.error && t.error.code);
    gate.release();
    await regenT.promise;
    await Promise.all(Object.values(inserts).map((t) => t.promise));
    check("4 ... Regenerate committed (page was standalone at its locked check)", reasonOf(regenT.value) === "ok" && (await pageRow(P.id)).content === rebuilt(P) && (await preRegenerateVersions(P.id)) === 1, regenT.value);
    for (const [source, t] of Object.entries(inserts)) check(`4 ... ${source} insert completed once Regenerate released its locks`, t.done && !t.error, t.error && t.error.message);
    await q("DELETE FROM page_management_classifications WHERE page_id = ?", [P.id]);
    fileGates.delete(P.slug);
    check("4 ... with that history (decision removed), the next Regenerate is refused", reasonOf(await regen(P.slug)) === "classification_review_required");
  }

  /* ---- 5. uncommitted history of another transaction: Regenerate waits, then follows its outcome ---- */
  for (const [source, build] of Object.entries(history)) {
    for (const outcome of ["commit", "rollback"]) {
      const R = await insRecruitment(`pending-${source}`);
      const P = await insPage(`race-pending-${source.replace(/_/g, "-")}-${outcome}`);
      const writer = await db.getConnection();
      await writer.beginTransaction();
      const [sql, params] = build(P.id, R, P.slug);
      await writer.query(sql, params);
      const regenT = track(regen(P.slug));
      const pending = await stillPending(regenT.promise);
      if (outcome === "commit") await writer.commit();
      else await writer.rollback();
      writer.release();
      await regenT.promise;
      const want = outcome === "commit" ? "classification_review_required" : "ok";
      check(`5 uncommitted ${source} (${outcome}): Regenerate waits, then → ${want}`, pending && reasonOf(regenT.value) === want, regenT.value);
      if (outcome === "commit") check(`5 ... ${source} committed: page untouched`, (await pageRow(P.id)).content === `<html>published ${P.slug}</html>` && !htmlFiles.has(P.slug));
    }
  }

  /* ---- 6. Standalone decision withdrawn concurrently ---- */
  {
    const R = await insRecruitment("decision");
    const P = await insPage("race-decision-withdrawn");
    const [sql, params] = history.page_version(P.id, R, P.slug);
    await q(sql, params);
    // The decision covers that one page_version row (its history watermark), so it is current.
    await q("INSERT INTO page_management_classifications (page_id, classification, slug_at_decision, reason, evidence_json, decided_by) VALUES (?, 'standalone', ?, 'confirmed', ?, 'iso-admin')", [
      P.id,
      P.slug,
      JSON.stringify({ historySources: { page_version: 1 } })
    ]);
    const withdraw = await db.getConnection();
    await withdraw.beginTransaction();
    await withdraw.query("DELETE FROM page_management_classifications WHERE page_id = ?", [P.id]);
    const regenT = track(regen(P.slug));
    const pending = await stillPending(regenT.promise);
    await withdraw.commit();
    withdraw.release();
    await regenT.promise;
    check("6 decision withdrawn in an open transaction: Regenerate waits, then refuses (former recruitment)", pending && reasonOf(regenT.value) === "classification_review_required", regenT.value);
    check("6 ... page untouched", (await pageRow(P.id)).content === `<html>published ${P.slug}</html>` && !htmlFiles.has(P.slug));
  }

  /* ---- 7. a history table unavailable at write time → fail closed ---- */
  {
    const P = await insPage("race-history-table-missing");
    await q("RENAME TABLE recruitment_update_workspaces TO recruitment_update_workspaces_hidden");
    ownershipRepo.resetSchemaCache();
    const out = await regen(P.slug);
    await q("RENAME TABLE recruitment_update_workspaces_hidden TO recruitment_update_workspaces");
    ownershipRepo.resetSchemaCache();
    check("7 history table missing: Regenerate refused (ownership unavailable), page untouched", reasonOf(out) === "ownership_unavailable" && (await pageRow(P.id)).content === `<html>published ${P.slug}</html>` && !htmlFiles.has(P.slug), out);
    check("7 ... with the table back, the same legacy page regenerates", reasonOf(await regen(P.slug)) === "ok");
  }

  /* ---- 8. recruitment / orphan / former / unresolved pages are never regenerated ---- */
  {
    const R = await insRecruitment("classes");
    const E = Number((await q("INSERT INTO recruitment_events (recruitment_id, event_type, sequence_order, status) VALUES (?, 'notification', 10, 'active')", [R])).insertId);
    const bound = await insPage("class-recruitment", { recruitmentId: R, eventId: E });
    const fk = await db.getConnection();
    await fk.query("SET SESSION foreign_key_checks = 0");
    await fk.query(
      "INSERT INTO pages (title, slug, content, raw_text, status, category, deleted, recruitment_id) VALUES ('Orphan', 'class-orphan', '<html>published class-orphan</html>', 'x', 'latest job', '', 0, 987654)"
    );
    await fk.query("SET SESSION foreign_key_checks = 1");
    fk.release();
    const orphanId = Number((await one("SELECT id FROM pages WHERE slug = 'class-orphan'")).id);
    const former = await insPage("class-former");
    const [sql, params] = history.published_draft(former.id, R, former.slug);
    await q(sql, params);
    const unresolved = await insPage("class-unresolved-event", { eventId: E });
    const out = await bulk.regeneratePages({ slugs: ["class-recruitment", "class-orphan", "class-former", "class-unresolved-event"], confirm: true }, { actor: "iso-admin" });
    const reasons = Object.fromEntries(out.results.map((r) => [r.slug, reasonOf(r)]));
    check(
      "8 recruitment / orphan / former / unresolved pages refused",
      reasons["class-recruitment"] === "recruitment_page" && reasons["class-orphan"] === "recruitment_page" && reasons["class-former"] === "classification_review_required" && reasons["class-unresolved-event"] === "ownership_unavailable",
      reasons
    );
    let untouched = true;
    for (const id of [bound.id, orphanId, former.id, unresolved.id]) {
      const row = await pageRow(id);
      untouched = untouched && row.content === `<html>published ${row.slug}</html>` && !htmlFiles.has(row.slug) && (await preRegenerateVersions(id)) === 0;
    }
    check("8 ... none of them written (row, version, file)", untouched);
  }

  /* ---- 9. migrate-placeholders --apply: plan vs. locked write ---- */
  {
    const R = await insRecruitment("placeholders");
    const RB = await insRecruitment("placeholders-bound");
    const M1 = await insPage("ph-bound-meanwhile", { content: "<html>{{postName}} one</html>" });
    const M2 = await insPage("ph-legacy", { content: "<html>{{postName}} two</html>" });
    const M3 = await insPage("ph-recruitment", { content: "<html>{{postName}} three</html>", recruitmentId: RB });
    const M4 = await insPage("ph-former", { content: "<html>{{postName}} four</html>" });
    const [sql, params] = history.page_version(M4.id, R, M4.slug);
    await q(sql, params);
    buildHooks.set(M1.slug, async () => {
      await pageLink.linkPage({ page_id: M1.id, recruitment_id: R }, AUDIT);
      await q("UPDATE pages SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id = ?", [M1.id]); // unbound by another workflow (e.g. a recruitment delete)
    });
    const logs = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => logs.push(a.join(" "));
    console.error = (...a) => logs.push(a.join(" "));
    let out;
    try {
      out = await script.run({ argv: ["--apply"] });
    } finally {
      console.log = origLog;
      console.error = origErr;
      buildHooks.delete(M1.slug);
      process.exitCode = 0;
    }
    check("9 --apply plan: recruitment and former pages refused up front", out.refused.some((r) => r.id === M3.id && r.reason === "recruitment") && out.refused.some((r) => r.id === M4.id && r.reason === "former_recruitment"), out.refused);
    const results = Object.fromEntries(out.results.map((r) => [r.slug, reasonOf(r)]));
    check("9 --apply: page bound + unbound after the plan → refused under the lock; the clean legacy page rebuilt", results[M1.slug] === "classification_review_required" && results[M2.slug] === "ok", results);
    check(
      "9 ... only the legacy page changed",
      (await pageRow(M1.id)).content === "<html>{{postName}} one</html>" &&
        (await pageRow(M2.id)).content === rebuilt(M2) &&
        (await pageRow(M3.id)).content === "<html>{{postName}} three</html>" &&
        (await pageRow(M4.id)).content === "<html>{{postName}} four</html>" &&
        !htmlFiles.has(M1.slug) &&
        htmlFiles.get(M2.slug) === rebuilt(M2)
    );
  }

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  await db.end().catch(() => {});
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error("FATAL", err && err.stack ? err.stack : err);
  await db.end().catch(() => {});
  process.exit(1);
});
