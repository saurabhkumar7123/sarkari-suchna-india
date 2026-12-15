"use strict";

/**
 * LOCAL ONLY — Standalone Trash / Restore / Delete permanently, Confirm as Standalone (decision
 * supersession), Recruitment Details Take Offline / Restore, Detach, the page-ownership lookup
 * index migration and scripts/regenerate-all-jobs.js against a REAL, ISOLATED MySQL server
 * (InnoDB locking is what is under test, so Jest mocks cannot prove it).
 *
 * Not a Jest test (Jest blocks MySQL). Needs a throw-away MySQL instance that is NOT the project
 * database: a separate server on a non-3306 port and an empty database named ssi_iso_*. The schema is
 * built from the repository migrations plus the two pending 2026-11-05 migrations (applied to this
 * throw-away database only). Public HTML files, cache, sitemap, related pages and logger are stubbed
 * (an in-memory file map stands in for generated/jobs); every DB statement is real.
 *
 *   SSI_ALLOW_ISOLATED_MYSQL_TEST=1 DB_HOST=127.0.0.1 DB_PORT=3320 DB_USER=root DB_PASSWORD= \
 *     DB_NAME=ssi_iso_splife node tests/standalonePageLifecycle.raceIsolatedDb.local.js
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
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-iso-splife-"));
Object.assign(process.env, storeEnvFor(tmpRoot), { LOG_DIR: path.join(tmpRoot, "logs"), LOG_LEVEL: "error", DB_POOL_LIMIT: "16" });

/* ----------------------------- side-effect stubs ----------------------------- */
function stub(rel, exportsObj) {
  const file = require.resolve(rel.startsWith(".") || rel.includes("/") ? path.join(REPO, rel) : rel);
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
const sha = (t) => crypto.createHash("sha256").update(String(t == null ? "" : t), "utf8").digest("hex");
const quietLogger = { info() {}, warn() {}, error() {}, debug() {}, child() { return quietLogger; } };
const JOBS_DIR = path.join(tmpRoot, "jobs");
/** In-memory generated/jobs: slug → HTML. */
const files = new Map();
const fileGates = new Map();
const slugOfPath = (p) => path.basename(String(p)).replace(/\.html$/, "");
stub("dotenv", { config: () => ({ parsed: {} }) });
stub("server/utils/logger", quietLogger);
stub("server/services/cache.services", { invalidatePageCaches: async () => {} });
stub("server/lib/sitemapGenerator", { writeSitemapFile: async () => {} });
stub("server/lib/generatorActivity", { logGeneratorActivity: async () => {}, formatPageTarget: (s) => s });
stub("server/lib/relatedJobsEmbed", { embedRelatedJobsInJobHtml: (h) => h });
stub("server/services/relatedPages.service", { getRelatedPagesForSlug: async () => [] });
stub("server/services/adminActivity.service", { recordActivity: async () => {}, listActivity: async () => ({ data: [], pagination: {} }), countActivity: async () => 0 });
stub("server/services/file.service", {
  unlink: async (p) => {
    const slug = slugOfPath(p);
    if (!files.has(slug)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    files.delete(slug);
  },
  writeFile: async () => {},
  existsSync: () => false,
  readFile: async () => ""
});
stub("server/services/pageHtmlRecovery.service", {
  inspectPageHtml: async (slug) => ({ page: { slug }, state: "in_sync", recoveryNeeded: false, expectedContentSha256: null }),
  recoverPageHtml: async () => ({ recovered: false, state: "in_sync" })
});
const rebuilt = ({ title, text }) => `<html><h1>${title}</h1><pre>${text}</pre><!-- regenerated --></html>`;
stub("generator/pipeline/generatePage", {
  JOBS_DIR,
  createSlug: (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-"),
  buildJobHtml: async (input) => rebuilt(input),
  htmlSha256: (html) => sha(html),
  writeJobHtmlFileAtomic: async (slug, html) => {
    const gate = fileGates.get(slug);
    if (gate) {
      gate.markReached();
      await gate.released;
    }
    files.set(slug, html);
  },
  writeJobHtmlFile: async (slug, html) => files.set(slug, html)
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
const REASON = "Isolated verification of standalone ownership";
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
const codeOf = async (promise) => {
  try {
    await promise;
    return "ok";
  } catch (err) {
    return err && err.code ? err.code : String(err && err.message);
  }
};

let seq = 0;
async function insRecruitment(label) {
  seq += 1;
  return Number((await q("INSERT INTO recruitments (title, slug, lifecycle_state) VALUES (?, ?, 'announced')", [`${label} ${seq}`, `rec-${label}-${seq}`])).insertId);
}
async function insPage(slug, { content, recruitmentId = null, eventId = null, deleted = 0 } = {}) {
  const html = content === undefined ? `<html>published ${slug}</html>` : content;
  const id = Number(
    (
      await q(
        "INSERT INTO pages (title, slug, content, raw_text, status, category, deleted, recruitment_id, recruitment_event_id) VALUES (?, ?, ?, ?, 'latest job', '', ?, ?, ?)",
        [`Title ${slug}`, slug, html, `[Section: Short Information]\nText of ${slug}`, deleted, recruitmentId, eventId]
      )
    ).insertId
  );
  if (!deleted && html) files.set(slug, html);
  return { id, slug, html };
}
const pageRow = (id) => one("SELECT id, slug, deleted, recruitment_id, recruitment_event_id, content FROM pages WHERE id = ?", [id]);

function sqlStatements(file) {
  return fs
    .readFileSync(path.join(REPO, file), "utf8")
    .replace(/^\s*--.*$/gm, "")
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}
async function runSqlFile(file, executor = db) {
  for (const stmt of sqlStatements(file)) await executor.query(stmt);
}
async function indexNames(table) {
  return (await q("SELECT DISTINCT index_name AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ?", [table])).map((r) => r.n || r.N || r.INDEX_NAME);
}

async function main() {
  const where = await one("SELECT @@port AS p, DATABASE() AS d, @@transaction_isolation AS iso, VERSION() AS v");
  console.log(`isolated server ${host}:${where.p} / ${where.d} (MySQL ${where.v}, ${where.iso})`);
  if (Number(where.p) === 3306 || where.d !== dbName) throw new Error("connected to the wrong server / database");
  const existing = await one("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()");
  if (Number(existing.n) > 0) throw new Error(`${dbName} is not empty; create a fresh ssi_iso_* database for each run`);
  await applyMissingMigrations({ host, port, user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "", database: dbName });
  await unifiedMigration.applyTo(db, () => {});

  /* ---- 0. page-ownership lookup index migration: lock footprint, idempotent apply, rollback ---- */
  {
    const R = await insRecruitment("idx");
    const P = await insPage("idx-probe");
    // An unrelated draft of some recruitment (Combined Update drafts are recruitment-bound).
    const other = Number((await q("INSERT INTO generator_drafts (title, payload, status, recruitment_id) VALUES ('unrelated', '{}', 'draft', ?)", [R])).insertId);
    async function draftSaveBlockedDuringLockingRead() {
      const holder = await db.getConnection();
      await holder.beginTransaction();
      await holder.query("SELECT published_page_id FROM generator_drafts WHERE published_page_id IN (?) AND recruitment_id IS NOT NULL LOCK IN SHARE MODE", [[P.id]]);
      const saver = await db.getConnection();
      await saver.query("SET SESSION innodb_lock_wait_timeout = 2");
      const save = track(saver.query("UPDATE generator_drafts SET title = 'saved' WHERE id = ?", [other]));
      const blocked = await stillPending(save.promise, 600);
      await holder.commit();
      holder.release();
      await save.promise;
      await saver.query("SET SESSION innodb_lock_wait_timeout = 50");
      saver.release();
      return blocked;
    }
    check("0 without the indexes, an ownership locking read blocks an unrelated Generator draft save", await draftSaveBlockedDuringLockingRead());
    await runSqlFile("db/migrations/2026-11-05-page-ownership-lookup-indexes.sql");
    await runSqlFile("db/migrations/2026-11-05-page-ownership-lookup-indexes.sql");
    const drafts = await indexNames("generator_drafts");
    const ws = await indexNames("recruitment_update_workspaces");
    check(
      "0 index migration applied twice (idempotent): three indexes present",
      drafts.includes("idx_generator_drafts_published_page_id") && ws.includes("idx_rec_update_ws_base_page") && ws.includes("idx_rec_update_ws_published_page"),
      { drafts, ws }
    );
    check("0 with the indexes, the same locking read no longer blocks the unrelated draft save", !(await draftSaveBlockedDuringLockingRead()));
    await runSqlFile("db/migrations/2026-11-05-page-ownership-lookup-indexes.rollback.sql");
    await runSqlFile("db/migrations/2026-11-05-page-ownership-lookup-indexes.rollback.sql");
    const afterDrafts = await indexNames("generator_drafts");
    const afterWs = await indexNames("recruitment_update_workspaces");
    check(
      "0 rollback applied twice drops exactly those indexes (other indexes untouched)",
      !afterDrafts.includes("idx_generator_drafts_published_page_id") &&
        !afterWs.includes("idx_rec_update_ws_base_page") &&
        !afterWs.includes("idx_rec_update_ws_published_page") &&
        afterDrafts.includes("idx_generator_drafts_published_slug") &&
        afterWs.includes("uq_rec_update_ws_open_recruitment")
    );
    await runSqlFile("db/migrations/2026-11-05-page-ownership-lookup-indexes.sql");
    void R;
  }

  // Pending classification migration, isolated database only.
  await runSqlFile("db/migrations/2026-11-05-page-management-classifications.sql");
  const ownershipRepo = require("../server/repositories/pageOwnership.repository");
  ownershipRepo.resetSchemaCache();
  const ownership = require("../server/services/pageOwnership.service");
  const actions = require("../server/services/standalonePageActions.service");
  const pageLink = require("../server/services/recruitmentPageLink.service");
  const lifecycle = require("../server/services/recruitmentPageLifecycle.service");
  const workspace = require("../server/services/recruitmentUpdateWorkspace.service");
  const classify = async (id) => (await ownership.classifyPages([await pageRow(id)])).get(id);

  /* ---- 1. Trash that arrives while a binding transaction is open waits, then refuses ---- */
  {
    const R = await insRecruitment("trash-bind-after");
    const P = await insPage("sp-trash-bind-after");
    const binder = await db.getConnection();
    await binder.beginTransaction();
    await binder.query("SELECT id FROM pages WHERE id = ? FOR UPDATE", [P.id]);
    await binder.query("UPDATE pages SET recruitment_id = ? WHERE id = ?", [R, P.id]);
    const trashT = track(actions.moveToTrash(P.slug));
    check("1 open binding transaction: Standalone Trash waits for the page row lock", await stillPending(trashT.promise));
    await binder.commit();
    binder.release();
    await trashT.promise;
    const row = await pageRow(P.id);
    check("1 ... after the binding commits, Trash refuses (recruitment page); page live, file kept", trashT.error && trashT.error.code === "recruitment_page_managed_in_recruitment" && Number(row.deleted) === 0 && files.has(P.slug), trashT.error && trashT.error.code);
  }

  /* ---- 2. Trash: bind + unbind between the pre-check and the lock → former recruitment, refused ---- */
  {
    const R = await insRecruitment("trash-bind-unbind");
    const P = await insPage("sp-trash-bind-unbind");
    const origAssert = ownership.assertStandaloneMutable;
    ownership.assertStandaloneMutable = async (row, action) => {
      const out = await origAssert(row, action);
      await pageLink.linkPage({ page_id: P.id, recruitment_id: R }, AUDIT);
      await q("UPDATE pages SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id = ?", [P.id]); // unbound by another workflow (e.g. a recruitment delete)
      return out;
    };
    const code = await codeOf(actions.moveToTrash(P.slug));
    ownership.assertStandaloneMutable = origAssert;
    const row = await pageRow(P.id);
    check("2 bind + unbind after the pre-check: row unbound again (old recruitment_id IS NULL SQL would pass)", row.recruitment_id == null);
    check("2 ... Trash refused under the lock (former recruitment); page live, file kept", code === "page_classification_review_required" && Number(row.deleted) === 0 && files.has(P.slug), code);
  }

  /* ---- 3. While a standalone write holds the ownership locks, a bind and new history wait ---- */
  {
    const R = await insRecruitment("trash-holds");
    const P = await insPage("sp-trash-holds");
    const holder = await db.getConnection();
    await holder.beginTransaction();
    await ownership.lockStandaloneMutable(holder, P.id, "trash");
    const linkT = track(pageLink.linkPage({ page_id: P.id, recruitment_id: R }, AUDIT));
    const histT = track(
      db.query(
        "INSERT INTO page_versions (page_id, version_no, recruitment_id, snapshot_reason, slug, title, raw_text, html, content_sha256, actor) VALUES (?, 901, ?, 'pre_publish_update', ?, 'old', 'old', '<html>old</html>', ?, 'race')",
        [P.id, R, P.slug, sha("old")]
      )
    );
    await sleep(HOLD_MS);
    check("3 while a standalone write holds the ownership locks, a bind and a history insert for the page wait", !linkT.done && !histT.done);
    await holder.query("UPDATE pages SET deleted = 1 WHERE id = ? AND recruitment_id IS NULL", [P.id]);
    await holder.commit();
    holder.release();
    await linkT.promise;
    await histT.promise;
    check("3 ... once it commits (page in Trash), the bind of a trashed page is refused (not found), history insert completes", linkT.error && linkT.error.statusCode === 404 && !histT.error, linkT.error && linkT.error.message);
  }

  /* ---- 4. Restore: stored HTML written under the locks; new history for the page waits; row + file agree ---- */
  {
    const R = await insRecruitment("restore");
    const P = await insPage("sp-restore", { deleted: 1 });
    check("4 setup: trashed page has no public file", !files.has(P.slug));
    const gate = gateFor(P.slug);
    const restoreT = track(actions.restore(P.slug, { rebuild: async (row) => rebuilt({ title: row.title, text: row.raw_text }) }));
    await gate.reached;
    const histT = track(
      db.query(
        "INSERT INTO page_versions (page_id, version_no, recruitment_id, snapshot_reason, slug, title, raw_text, html, content_sha256, actor) VALUES (?, 902, ?, 'pre_publish_update', ?, 'old', 'old', '<html>old</html>', ?, 'race')",
        [P.id, R, P.slug, sha("old")]
      )
    );
    const rowLockT = track(db.query("UPDATE pages SET title = title WHERE id = ?", [P.id]));
    check("4 Restore writes the file while holding its locks; new recruitment history and row writes for the page wait", (await stillPending(histT.promise)) && !rowLockT.done);
    check("4 ... the row is not yet live for others (uncommitted)", Number((await pageRow(P.id)).deleted) === 1);
    gate.release();
    await restoreT.promise;
    await histT.promise;
    await rowLockT.promise;
    fileGates.delete(P.slug);
    const row = await pageRow(P.id);
    check("4 ... Restore committed first with the stored HTML; file == row", restoreT.value && restoreT.value.htmlSource === "stored_published_html" && files.get(P.slug) === row.content && Number(row.deleted) === 0, restoreT.value);
    check("4 ... the history committed afterwards makes the page a former-recruitment page", !histT.error && (await classify(P.id)).classification === "former_recruitment", histT.error && histT.error.message);
  }

  /* ---- 5. Permanent delete: last HTML kept as a version, audited, history and decision survive ---- */
  {
    const P = await insPage("sp-purge");
    await q("INSERT INTO page_management_classifications (page_id, classification, slug_at_decision, reason, evidence_json, decided_by) VALUES (?, 'standalone', ?, 'confirmed', ?, 'iso-admin')", [
      P.id,
      P.slug,
      JSON.stringify({ historySources: {} })
    ]);
    check("5 live page: permanent delete refused (Trash first)", (await codeOf(actions.permanentDelete(P.slug, { audit: AUDIT }))) === "page_not_in_trash");
    await actions.moveToTrash(P.slug);
    check("5 Trash: row in Trash, file removed", Number((await pageRow(P.id)).deleted) === 1 && !files.has(P.slug));
    const out = await actions.permanentDelete(P.slug, { audit: AUDIT });
    const v = await one("SELECT snapshot_reason, html, actor, recruitment_id FROM page_versions WHERE id = ?", [out.versionId]);
    check("5 permanent delete: row gone", !(await pageRow(P.id)));
    check("5 ... its last HTML kept as an immutable page version (pre_permanent_delete)", v && v.snapshot_reason === "pre_permanent_delete" && v.html === P.html && v.actor === "iso-admin" && v.recruitment_id == null, v);
    check("5 ... audited, and the Standalone decision row is retained", Boolean(await one("SELECT id FROM automation_audit_log WHERE entity_type = 'page' AND entity_id = ? AND action = 'page.standalone.permanent_delete'", [P.id])) && Boolean(await one("SELECT page_id FROM page_management_classifications WHERE page_id = ?", [P.id])));
    const R = await insRecruitment("purge-former");
    const F = await insPage("sp-purge-former", { deleted: 1 });
    await q("INSERT INTO page_versions (page_id, version_no, recruitment_id, snapshot_reason, slug, title, raw_text, html, content_sha256, actor) VALUES (?, 1, ?, 'pre_publish_update', ?, 'old', 'old', '<html>old</html>', ?, 'seed')", [F.id, R, F.slug, sha("old")]);
    check("5 a former-recruitment page in Trash is never deleted permanently", (await codeOf(actions.permanentDelete(F.slug, { audit: AUDIT }))) === "page_classification_review_required" && Boolean(await pageRow(F.id)));
  }

  /* ---- 6. Confirmed Standalone decision: superseded by a later bind / unbind, re-confirm replaces it ---- */
  {
    const R1 = await insRecruitment("decision-old");
    const R2 = await insRecruitment("decision-new");
    const P = await insPage("sp-decision");
    await q("INSERT INTO page_versions (page_id, version_no, recruitment_id, snapshot_reason, slug, title, raw_text, html, content_sha256, actor) VALUES (?, 1, ?, 'pre_publish_update', ?, 'old', 'old', '<html>old</html>', ?, 'seed')", [P.id, R1, P.slug, sha("old")]);
    check("6 page with old recruitment history: former recruitment", (await classify(P.id)).classification === "former_recruitment");
    const confirmed = await ownership.confirmStandalone({ slug: P.slug, reason: REASON, confirm: true, audit: AUDIT });
    const stored = await one("SELECT evidence_json FROM page_management_classifications WHERE page_id = ?", [P.id]);
    check("6 confirmed as Standalone; the decision records the history it covers (watermark)", confirmed.classification === "standalone" && JSON.parse(stored.evidence_json).historySources.page_version === 1, stored.evidence_json);
    await pageLink.linkPage({ page_id: P.id, recruitment_id: R2 }, AUDIT);
    check("6 bound to a recruitment: recruitment page (decision irrelevant)", (await classify(P.id)).classification === "recruitment");
    await q("UPDATE pages SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id = ?", [P.id]); // unbound by another workflow (e.g. a recruitment delete)
    const after = await classify(P.id);
    check("6 unbound again: the old decision is superseded → former recruitment (not silently standalone)", after.classification === "former_recruitment" && after.standaloneDecisionSuperseded === true && after.formerRecruitmentIds.includes(R2), after);
    check("6 ... Standalone Trash refused", (await codeOf(actions.moveToTrash(P.slug))) === "page_classification_review_required");
    const listed = await q(`SELECT id FROM pages WHERE id = ? AND ${await ownershipRepo.standaloneDecisionSql("pages")}`, [P.id]);
    check("6 ... the list filter no longer counts the superseded decision as current", listed.length === 0);
    const reconfirmed = await ownership.confirmStandalone({ slug: P.slug, reason: `${REASON} (again)`, confirm: true, audit: AUDIT });
    const audits = await q("SELECT detail_json FROM automation_audit_log WHERE entity_id = ? AND action = 'page.management.confirm_standalone' ORDER BY id", [P.id]);
    const lastRaw = audits[audits.length - 1].detail_json;
    const last = typeof lastRaw === "string" ? JSON.parse(lastRaw) : lastRaw;
    check("6 re-confirm replaces the superseded decision (one row) and keeps the old one in its audit row", reconfirmed.classification === "standalone" && Number((await one("SELECT COUNT(*) AS n FROM page_management_classifications WHERE page_id = ?", [P.id])).n) === 1 && audits.length === 2 && last.supersededDecision && last.supersededDecision.reason === REASON, last);
    check("6 ... Standalone Trash allowed again", (await codeOf(actions.moveToTrash(P.slug))) === "ok");
    check("6 a current decision cannot be confirmed twice", (await codeOf(ownership.confirmStandalone({ slug: P.slug, reason: REASON, confirm: true, audit: AUDIT }))) === "page_already_standalone");
  }

  /* ---- 7. Confirm as Standalone racing a bind: waits for the row lock, then refuses ---- */
  {
    const R = await insRecruitment("confirm-race");
    const P = await insPage("sp-confirm-race");
    const binder = await db.getConnection();
    await binder.beginTransaction();
    await binder.query("SELECT id FROM pages WHERE id = ? FOR UPDATE", [P.id]);
    await binder.query("UPDATE pages SET recruitment_id = ? WHERE id = ?", [R, P.id]);
    const confirmT = track(ownership.confirmStandalone({ slug: P.slug, reason: REASON, confirm: true, audit: AUDIT }));
    check("7 Confirm as Standalone waits for an open binding transaction", await stillPending(confirmT.promise));
    await binder.commit();
    binder.release();
    await confirmT.promise;
    check("7 ... then refuses; no decision written", confirmT.error && confirmT.error.code === "recruitment_page_managed_in_recruitment" && !(await one("SELECT page_id FROM page_management_classifications WHERE page_id = ?", [P.id])), confirmT.error && confirmT.error.code);
  }

  /* ---- 8. Recruitment Details: Take Offline vs Restore race — file always matches the row ---- */
  {
    const R = await insRecruitment("canonical");
    await q("UPDATE recruitments SET lifecycle_state = 'closed' WHERE id = ?", [R]);
    const E = Number((await q("INSERT INTO recruitment_events (recruitment_id, event_type, sequence_order, status) VALUES (?, 'notification', 10, 'active')", [R])).insertId);
    const P = await insPage("rd-canonical", { recruitmentId: R, eventId: E });
    for (let round = 0; round < 6; round += 1) {
      const [a, b] = await Promise.allSettled([
        lifecycle.takeOffline(R, { pageId: P.id, reason: REASON, confirm: true, audit: AUDIT }),
        lifecycle.restore(R, { pageId: P.id, reason: REASON, confirm: true, audit: AUDIT })
      ]);
      void a;
      void b;
    }
    const row = await pageRow(P.id);
    const live = Number(row.deleted) === 0;
    check("8 after racing Take Offline / Restore rounds, the public file exists exactly when the row is live", live === files.has(P.slug) && (!live || files.get(P.slug) === row.content), { deleted: row.deleted, file: files.has(P.slug) });
    check("8 ... binding, slug and HTML never changed", Number(row.recruitment_id) === R && Number(row.recruitment_event_id) === E && row.slug === P.slug && row.content === P.html);
    if (!live) await lifecycle.restore(R, { pageId: P.id, reason: REASON, confirm: true, audit: AUDIT });
    const started = await workspace.startStageUpdate({ recruitmentId: R, eventType: "admit_card", audit: AUDIT, source: "recruitment_detail" });
    check("8 Add Stage on the canonical page opens one Combined Update Draft", started.workspace && Number(started.workspace.basePageId) === P.id);
    check("8 there is no manual Detach of the canonical page; it keeps its recruitment while the update is open", pageLink.unlinkPage === undefined && Number((await pageRow(P.id)).recruitment_id) === R);
    await workspace.discardWorkspace(started.workspace.id, { reason: "Isolated verification cleanup", audit: AUDIT });
    check("8 ... after the update is discarded the page still belongs to its recruitment", Number((await pageRow(P.id)).recruitment_id) === R);
  }

  /* ---- 9. scripts/regenerate-all-jobs.js: dry run by default; --apply only through the guarded path ---- */
  {
    const R = await insRecruitment("regen-cli");
    const legacy = await insPage("cli-legacy");
    const bound = await insPage("cli-recruitment", { recruitmentId: R });
    const before = { files: new Map(files), bound: await pageRow(bound.id) };
    const script = require("../scripts/regenerate-all-jobs");
    const logs = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => logs.push(a.join(" "));
    console.error = (...a) => logs.push(a.join(" "));
    let dry;
    let applied;
    try {
      dry = await script.run({ argv: [] });
      check("9 dry run writes nothing", [...files.entries()].every(([k, v]) => before.files.get(k) === v) && (await pageRow(legacy.id)).content === legacy.html);
      applied = await script.run({ argv: ["--apply"] });
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exitCode = 0;
    }
    check("9 recruitment page refused by the plan", dry.refused.some((r) => r.id === bound.id && r.reason === "recruitment") && !dry.eligible.includes(bound.slug));
    const legacyRow = await pageRow(legacy.id);
    const version = await one("SELECT snapshot_reason, actor FROM page_versions WHERE page_id = ? ORDER BY id DESC LIMIT 1", [legacy.id]);
    check(
      "9 --apply: legacy page rebuilt through the guarded path (row + file + pre_regenerate version, actor recorded)",
      applied.results.some((r) => r.slug === legacy.slug && r.status === "ok") && files.get(legacy.slug) === legacyRow.content && legacyRow.content !== legacy.html && version && version.snapshot_reason === "pre_regenerate" && version.actor === script.ACTOR,
      version
    );
    check("9 ... recruitment page row and file untouched", (await pageRow(bound.id)).content === before.bound.content && files.get(bound.slug) === before.files.get(bound.slug));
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
