"use strict";

/**
 * LOCAL ONLY — Recruitment Manager unified management against a REAL, ISOLATED MySQL server.
 *
 * Not a Jest test (Jest blocks MySQL). Needs a throw-away MySQL instance that is NOT the project
 * database: a separate server on a non-3306 port and a database named ssi_iso_*. The schema is built
 * from the repository migrations. File writes (page HTML, sitemap), cache, activity log and logger
 * are stubbed; every DB statement (services, repositories, controllers) is real.
 *
 *   SSI_ALLOW_ISOLATED_MYSQL_TEST=1 DB_HOST=127.0.0.1 DB_PORT=3318 DB_USER=root DB_PASSWORD= \
 *     DB_NAME=ssi_iso_rm node tests/recruitmentManager.isolatedDb.local.js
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

const { storeEnvFor } = require("./setup/testEnv");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-iso-rm-"));
Object.assign(process.env, storeEnvFor(tmpRoot), { LOG_DIR: path.join(tmpRoot, "logs"), LOG_LEVEL: "error", DB_POOL_LIMIT: "12" });

/* ----------------------------- side-effect stubs ----------------------------- */
function stub(rel, exportsObj) {
  const file = require.resolve(path.join(REPO, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
const sha = (t) => crypto.createHash("sha256").update(String(t == null ? "" : t), "utf8").digest("hex");
const quietLogger = { info() {}, warn() {}, error() {}, debug() {}, child() { return quietLogger; } };
const htmlFiles = new Map();
const unlinked = [];
stub("server/utils/logger", quietLogger);
stub("server/services/cache.services", { invalidatePageCaches: async () => {} });
stub("server/lib/sitemapGenerator", { writeSitemapFile: async () => {} });
stub("server/lib/generatorActivity", { logGeneratorActivity: async () => {}, formatPageTarget: (s) => s });
stub("server/lib/relatedJobsEmbed", { embedRelatedJobsInJobHtml: (h) => h });
stub("server/services/relatedPages.service", { getRelatedPagesForSlug: async () => [] });
stub("server/services/adminActivity.service", { recordActivity: async () => {}, listActivity: async () => ({ data: [], pagination: {} }), countActivity: async () => 0 });
stub("server/services/file.service", { unlink: async (p) => unlinked.push(path.basename(p)), writeFile: async () => {}, existsSync: () => false, readFile: async () => "" });
stub("server/services/pageHtmlRecovery.service", {
  inspectPageHtml: async (slug) => ({ page: { slug }, state: "in_sync", recoveryNeeded: false, expectedContentSha256: null }),
  recoverPageHtml: async () => ({ recovered: false, state: "in_sync" })
});
stub("generator/pipeline/generatePage", {
  JOBS_DIR: path.join(tmpRoot, "jobs"),
  createSlug: (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-"),
  buildJobHtml: async ({ title, text }) => `<html><h1>${title}</h1><pre>${text}</pre><!-- regenerated --></html>`,
  htmlSha256: (html) => sha(html),
  writeJobHtmlFileAtomic: async (slug, html) => htmlFiles.set(slug, html),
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
const REASON = "Isolated verification of the Recruitment Manager";

function res() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => ((r.statusCode = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
}
const req = (params, extra = {}) => ({ params, query: {}, body: {}, user: { username: "iso-admin" }, headers: {}, ip: "127.0.0.1", id: "iso", ...extra });
async function settle() {
  await new Promise((r) => setImmediate(r));
}
async function expectCode(promise) {
  try {
    await promise;
    return "ok";
  } catch (err) {
    return err && err.code ? err.code : String(err && err.message);
  }
}

async function pageRow(id) {
  return one("SELECT id, slug, deleted, recruitment_id, recruitment_event_id, content, raw_text, title FROM pages WHERE id = ?", [id]);
}

async function main() {
  console.log(`isolated server ${host}:${port} / ${dbName}`);
  const existing = await one("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()");
  if (Number(existing.n) > 0) throw new Error(`${dbName} is not empty; create a fresh ssi_iso_* database for each run`);
  await applyMissingMigrations({ host, port, user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "", database: dbName });
  await unifiedMigration.applyTo(db, () => {});
  check("schema: page_versions + workspaces exist", Boolean(await one("SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'page_versions'")));
  check(
    "schema: page_management_classifications is NOT created by the existing migrations (pending approval)",
    !(await one("SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'page_management_classifications'"))
  );

  /* -------------------------------- seed data -------------------------------- */
  const insRec = async (title, slug) =>
    Number((await q("INSERT INTO recruitments (title, slug, lifecycle_state) VALUES (?, ?, 'announced')", [title, slug])).insertId);
  const R1 = await insRec("SSC CGL 2026", "ssc-cgl-2026-rec");
  const R2 = await insRec("UPSC ESE 2026", "upsc-ese-2026-rec");
  const R3 = await insRec("RRB NTPC 2026", "rrb-ntpc-2026-rec");
  const E1 = Number((await q("INSERT INTO recruitment_events (recruitment_id, event_type, sequence_order, status) VALUES (?, 'notification', 10, 'active')", [R1])).insertId);
  const insPage = async (slug, rid, eid) =>
    Number(
      (
        await q(
          "INSERT INTO pages (title, slug, content, raw_text, status, category, deleted, recruitment_id, recruitment_event_id) VALUES (?, ?, ?, ?, 'latest job', '', 0, ?, ?)",
          [`Title ${slug}`, slug, `<html>published ${slug}</html>`, `[Section: Short Information]\nText of ${slug}`, rid, eid]
        )
      ).insertId
    );
  const P1 = await insPage("ssc-cgl-2026", R1, E1);
  const P2 = await insPage("board-exam-calendar", null, null);
  const P3 = await insPage("upsc-ese-2026-old", null, null);
  await q(
    "INSERT INTO page_versions (page_id, version_no, recruitment_id, snapshot_reason, slug, title, raw_text, html, content_sha256, actor) VALUES (?, 1, ?, 'pre_publish_update', ?, 'old', 'old text', '<html>old</html>', ?, 'seed')",
    [P1, R1, "ssc-cgl-2026", sha("old text")]
  );
  // P3 was the page of R2 once (version snapshot), then unlinked: a former-recruitment page.
  await q(
    "INSERT INTO page_versions (page_id, version_no, recruitment_id, snapshot_reason, slug, title, raw_text, html, content_sha256, actor) VALUES (?, 1, ?, 'pre_publish_update', ?, 'old', 'old', '<html>old</html>', ?, 'seed')",
    [P3, R2, "upsc-ese-2026-old", sha("old")]
  );
  const before = { p1: await pageRow(P1), versions: Number((await one("SELECT COUNT(*) AS n FROM page_versions WHERE page_id = ?", [P1])).n) };

  const ownership = require("../server/services/pageOwnership.service");
  const pageController = require("../server/controllers/admin/page.controller");
  const lifecycle = require("../server/services/recruitmentPageLifecycle.service");
  const workspace = require("../server/services/recruitmentUpdateWorkspace.service");
  const pageLink = require("../server/services/recruitmentPageLink.service");
  const bulk = require("../server/services/pageBulkRegenerate.service");

  /* ------------------------------ classification ----------------------------- */
  const map = await ownership.classifyPages([await pageRow(P1), await pageRow(P2), await pageRow(P3)]);
  check("classify: bound page → recruitment", map.get(P1).classification === "recruitment", map.get(P1).classification);
  check("classify: unbound, no history → legacy (not auto-standalone)", map.get(P2).classification === "legacy_unclassified", map.get(P2).classification);
  check("classify: unbound with version history of R2 → former recruitment", map.get(P3).classification === "former_recruitment" && map.get(P3).formerRecruitmentIds.includes(R2));

  /* ------------------------- Standalone APIs refusals ------------------------- */
  let r = res();
  await pageController.deletePage(req({ slug: "ssc-cgl-2026" }), r);
  await settle();
  check("standalone Trash of a recruitment page → 409", r.statusCode === 409 && r.body.code === "recruitment_page_managed_in_recruitment", r.body.code);
  check("... page still live and unchanged", Number((await pageRow(P1)).deleted) === 0 && (await pageRow(P1)).content === before.p1.content);
  r = res();
  await pageController.deletePage(req({ slug: "upsc-ese-2026-old" }), r);
  await settle();
  check("standalone Trash of a former-recruitment page → 409 review required", r.statusCode === 409 && r.body.code === "page_classification_review_required");
  r = res();
  await pageController.deletePage(req({ slug: "board-exam-calendar" }), r);
  await settle();
  check("standalone Trash of a legacy page works", r.statusCode === 200 && Number((await pageRow(P2)).deleted) === 1);
  r = res();
  await pageController.restorePage(req({ slug: "board-exam-calendar" }), r);
  await settle();
  const p2 = await pageRow(P2);
  check("standalone Restore returns the stored HTML unchanged (no regeneration)", r.statusCode === 200 && Number(p2.deleted) === 0 && p2.content === "<html>published board-exam-calendar</html>" && htmlFiles.get("board-exam-calendar") === p2.content, r.body && r.body.data);

  /* ------------------------------ bulk regenerate ----------------------------- */
  const regen = await bulk.regeneratePages({ slugs: ["ssc-cgl-2026", "upsc-ese-2026-old", "board-exam-calendar"], confirm: true }, { actor: "iso-admin" });
  const reasons = Object.fromEntries(regen.results.map((x) => [x.slug, x.status === "ok" ? "ok" : x.reason]));
  check("bulk regenerate: recruitment page refused, former page refused, legacy page ok", reasons["ssc-cgl-2026"] === "recruitment_page" && reasons["upsc-ese-2026-old"] === "classification_review_required" && reasons["board-exam-calendar"] === "ok", reasons);
  check("... recruitment page HTML not overwritten", (await pageRow(P1)).content === before.p1.content);
  const snap = await one("SELECT snapshot_reason, html, actor FROM page_versions WHERE page_id = ? ORDER BY version_no DESC LIMIT 1", [P2]);
  check("... legacy page: replaced HTML kept as page version (pre_regenerate) before the swap", snap && snap.snapshot_reason === "pre_regenerate" && snap.html === "<html>published board-exam-calendar</html>" && snap.actor === "iso-admin");

  /* --------------------------- recruitment Take Offline ----------------------- */
  await q("UPDATE recruitments SET lifecycle_state = 'closed' WHERE id = ?", [R1]);
  let state = await lifecycle.getCanonicalPageState(R1);
  check("canonical state: live, Take Offline allowed", state.status === "live" && state.actions.takeOffline.allowed && state.versions.count === 1);
  const offline = await Promise.allSettled([
    lifecycle.takeOffline(R1, { pageId: P1, reason: REASON, confirm: true, audit: AUDIT }),
    lifecycle.takeOffline(R1, { pageId: P1, reason: REASON, confirm: true, audit: AUDIT })
  ]);
  const outcomes = offline.map((o) => (o.status === "fulfilled" ? "ok" : o.reason.code)).sort();
  check("concurrent Take Offline: exactly one succeeds", JSON.stringify(outcomes) === JSON.stringify(["ok", "page_already_in_trash"]), outcomes);
  let p1 = await pageRow(P1);
  check("Take Offline: page in Trash, slug / content / recruitment / event binding unchanged", Number(p1.deleted) === 1 && p1.slug === before.p1.slug && p1.content === before.p1.content && Number(p1.recruitment_id) === R1 && Number(p1.recruitment_event_id) === E1);
  check("Take Offline: page_versions untouched", Number((await one("SELECT COUNT(*) AS n FROM page_versions WHERE page_id = ?", [P1])).n) === before.versions);
  check("Take Offline: audited (automation_audit_log)", Boolean(await one("SELECT id FROM automation_audit_log WHERE entity_type = 'page' AND entity_id = ? AND action = 'page.recruitment.take_offline' AND actor = 'iso-admin'", [P1])));
  state = await lifecycle.getCanonicalPageState(R1);
  check("canonical state: In Trash (not missing / unbound), Restore allowed", state.status === "in_trash" && state.page.id === P1 && state.actions.restore.allowed);
  const trashList = res();
  await pageController.getTrashPages(req({}, { query: { scope: "" } }), trashList);
  const trashed = (trashList.body.data || []).find((x) => Number(x.id) === P1);
  check("Trash list shows the page as recruitment-managed (In Trash, recruitment #R1)", trashed && trashed.ownership.managedIn === "recruitment" && trashed.ownership.recruitmentId === R1);

  r = res();
  await pageController.restorePage(req({ slug: "ssc-cgl-2026" }), r);
  check("standalone Restore of the trashed recruitment page → 409", r.statusCode === 409 && Number((await pageRow(P1)).deleted) === 1);
  r = res();
  await pageController.permanentDelete(req({ slug: "ssc-cgl-2026" }), r);
  check("standalone permanent delete of the trashed recruitment page → 409 (row kept)", r.statusCode === 409 && Boolean(await pageRow(P1)));

  const eventsBefore = Number((await one("SELECT COUNT(*) AS n FROM recruitment_events WHERE recruitment_id = ?", [R1])).n);
  for (const eventType of ["notification", "admit_card"]) {
    const code = await expectCode(workspace.startStageUpdate({ recruitmentId: R1, eventType, audit: AUDIT, source: "recruitment_detail", title: "x", updateText: "[Section: Short Information]\nnew" }));
    check(`Add Stage (${eventType}) while the canonical page is in Trash → refused`, code === "canonical_page_in_trash", code);
  }
  check("... no stage event was created", Number((await one("SELECT COUNT(*) AS n FROM recruitment_events WHERE recruitment_id = ?", [R1])).n) === eventsBefore);
  const linkCode = await expectCode(pageLink.linkPage({ page_id: P2, recruitment_id: R1 }, AUDIT));
  check("attaching a second page while the canonical page is in Trash → refused", linkCode === "recruitment_has_canonical_page", linkCode);

  /* ------------------------------ recruitment Restore ------------------------- */
  const restored = await lifecycle.restore(R1, { pageId: P1, reason: REASON, confirm: true, audit: AUDIT });
  p1 = await pageRow(P1);
  check("Restore: live again with the same slug, HTML and binding", restored.status === "live" && Number(p1.deleted) === 0 && p1.slug === before.p1.slug && p1.content === before.p1.content && Number(p1.recruitment_event_id) === E1);
  check("Restore: file rewritten from the stored HTML", htmlFiles.get("ssc-cgl-2026") === before.p1.content);
  check("Restore: version history unchanged and audited", Number((await one("SELECT COUNT(*) AS n FROM page_versions WHERE page_id = ?", [P1])).n) === before.versions && Boolean(await one("SELECT id FROM automation_audit_log WHERE entity_id = ? AND action = 'page.recruitment.restore'", [P1])));

  /* ------------------ Add Stage after restore; Take Offline then refused ------------------ */
  const started = await workspace.startStageUpdate({ recruitmentId: R1, eventType: "admit_card", audit: AUDIT, source: "recruitment_detail" });
  check("Add Stage after restore: one Combined Update Draft on the same canonical page", started.workspace && started.workspace.basePageId === P1 && started.draft && Number(started.draft.recruitment_id) === R1);
  const pending = await one("SELECT status FROM recruitment_events WHERE id = ?", [started.recruitmentEventId]);
  check("... the new stage event is pending until Manual Publish", pending && pending.status === "pending");
  const blocked = await expectCode(lifecycle.takeOffline(R1, { pageId: P1, reason: REASON, confirm: true, audit: AUDIT }));
  check("Take Offline while that update is pending → refused", blocked === "pending_update_open", blocked);
  await workspace.discardWorkspace(started.workspace.id, { reason: "Isolated verification cleanup", audit: AUDIT });

  /* ------------------------ one canonical page per recruitment ----------------------- */
  const second = await expectCode(pageLink.linkPage({ page_id: P2, recruitment_id: R1 }, AUDIT));
  check("a second live page is never attached to a recruitment", second === "recruitment_has_canonical_page", second);
  const okLink = await expectCode(pageLink.linkPage({ page_id: P2, recruitment_id: R3 }, AUDIT));
  check("an unbound page can still be attached to a recruitment without a page", okLink === "ok", okLink);
  check("there is no manual unlink path (a page leaves a recruitment only through other workflows)", pageLink.unlinkPage === undefined);
  await q("UPDATE pages SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id = ?", [P2]); // unbound by another workflow (e.g. a recruitment delete)
  const afterUnlink = (await ownership.classifyPages([await pageRow(P2)])).get(P2);
  check("after unlinking, the page is a former-recruitment page (not silently standalone)", afterUnlink.classification === "former_recruitment", afterUnlink.classification);

  /* ------------------------- Confirm as Standalone (migration) ------------------------ */
  const noStore = await expectCode(ownership.confirmStandalone({ slug: "upsc-ese-2026-old", reason: REASON, confirm: true, audit: AUDIT }));
  check("Confirm as Standalone without the pending migration → 503 store unavailable", noStore === "page_classification_store_unavailable", noStore);
  const migration = fs.readFileSync(path.join(REPO, "db/migrations/2026-11-05-page-management-classifications.sql"), "utf8").replace(/^\s*--.*$/gm, "").trim();
  await db.query(migration);
  require("../server/repositories/pageOwnership.repository").resetSchemaCache();
  const confirmed = await ownership.confirmStandalone({ slug: "upsc-ese-2026-old", reason: REASON, confirm: true, audit: AUDIT });
  check("with the migration (isolated DB only): a person confirms the former page as Standalone", confirmed.classification === "standalone");
  check("... decision and audit row recorded", Boolean(await one("SELECT page_id FROM page_management_classifications WHERE page_id = ? AND decided_by = 'iso-admin'", [P3])) && Boolean(await one("SELECT id FROM automation_audit_log WHERE entity_id = ? AND action = 'page.management.confirm_standalone'", [P3])));
  r = res();
  await pageController.deletePage(req({ slug: "upsc-ese-2026-old" }), r);
  await settle();
  check("... now standalone actions are allowed for it", r.statusCode === 200);
  const confirmRecruitment = await expectCode(ownership.confirmStandalone({ slug: "ssc-cgl-2026", reason: REASON, confirm: true, audit: AUDIT }));
  check("a recruitment page can never be confirmed as Standalone", confirmRecruitment === "recruitment_page_managed_in_recruitment", confirmRecruitment);
  const rollback = fs.readFileSync(path.join(REPO, "db/migrations/2026-11-05-page-management-classifications.rollback.sql"), "utf8").replace(/^\s*--.*$/gm, "").trim();
  await db.query(rollback);
  require("../server/repositories/pageOwnership.repository").resetSchemaCache();
  const afterRollback = (await ownership.classifyPages([await pageRow(P3)])).get(P3);
  check("rollback file drops only the decision table; the page falls back to former recruitment", afterRollback.classification === "former_recruitment" && Boolean(await pageRow(P3)));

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
