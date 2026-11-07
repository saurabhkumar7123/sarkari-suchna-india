"use strict";

/**
 * LOCAL ONLY — real MySQL checks for the review approval gate, origin filter SQL, repository-level
 * recruitment binding guard, bulk-regenerate compare-and-swap, inactive source create and the
 * create_parent rollback.
 *
 * Isolation (same as criticalSafety.mysqlConcurrency.local.js): a throw-away database
 * `ssi_lc_<time>_<pid>` gets the table definitions (no rows) of the fixture tables from DB_NAME, all
 * fixtures live there, and it is dropped at the end. File stores go to a temp directory. Refuses to
 * run unless DB_HOST is local, NODE_ENV is not production and SSI_ALLOW_LOCAL_MYSQL_TEST=1.
 *
 *   SSI_ALLOW_LOCAL_MYSQL_TEST=1 node tests/localCompletion.mysql.local.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const REPO = path.join(__dirname, "..");
require(path.join(REPO, "node_modules", "dotenv")).config({ path: path.join(REPO, ".env"), quiet: true });

const host = String(process.env.DB_HOST || "").trim();
if (process.env.NODE_ENV === "production" || !["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.error(`refusing: DB_HOST=${host || "unset"} NODE_ENV=${process.env.NODE_ENV || "unset"} (local MySQL only)`);
  process.exit(2);
}
if (process.env.SSI_ALLOW_LOCAL_MYSQL_TEST !== "1") {
  console.error("refusing: set SSI_ALLOW_LOCAL_MYSQL_TEST=1 to run against the local MySQL server");
  process.exit(2);
}

const { storeEnvFor, SCRUBBED_KEYS } = require("./setup/testEnv");

const SOURCE_DB = String(process.env.DB_NAME || "").trim();
const SCRATCH = `ssi_lc_${Date.now()}_${process.pid}`;
const SCRATCH_RE = /^ssi_lc_\d+_\d+$/;
const TABLES = ["monitored_sites", "updates", "recruitments", "recruitment_events", "pages", "generator_drafts", "recruitment_review_queue", "automation_audit_log"];
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-lc-"));
for (const key of SCRUBBED_KEYS.filter((k) => !/^DB_PASS/.test(k))) delete process.env[key];
Object.assign(process.env, storeEnvFor(tmpRoot), { DB_NAME: SCRATCH, DB_POOL_LIMIT: "8", LOG_LEVEL: "error" });
delete process.env.AUTOMATION_SOURCE_MUTATIONS_ENABLED;

const mysql = require(path.join(REPO, "node_modules", "mysql2", "promise"));
const checks = [];
function check(name, ok, detail = {}) {
  checks.push({ name, ok: Boolean(ok), ...detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${Object.keys(detail).length ? `  ${JSON.stringify(detail)}` : ""}`);
}

let admin;
let db;

async function createScratch() {
  if (!SCRATCH_RE.test(SCRATCH)) throw new Error("bad scratch name");
  admin = await mysql.createConnection({ host, port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD || process.env.DB_PASS });
  await admin.query(`CREATE DATABASE \`${SCRATCH}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.query(`USE \`${SCRATCH}\``);
  await admin.query("SET FOREIGN_KEY_CHECKS = 0");
  for (const table of TABLES) {
    const [[row]] = await admin.query(`SHOW CREATE TABLE \`${SOURCE_DB}\`.\`${table}\``);
    await admin.query(String(row["Create Table"]).replace(/ AUTO_INCREMENT=\d+/, ""));
  }
  await admin.query("SET FOREIGN_KEY_CHECKS = 1");
}

async function dropScratch() {
  if (!admin || !SCRATCH_RE.test(SCRATCH)) return;
  await admin.query(`DROP DATABASE IF EXISTS \`${SCRATCH}\``);
  await admin.end();
}

const columnCache = new Map();
async function insertRow(table, values) {
  if (!columnCache.has(table)) {
    const [cols] = await db.query(
      `SELECT column_name AS name, is_nullable AS nullable, column_default AS def, data_type AS type, column_type AS ctype, extra
       FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?`,
      [table]
    );
    columnCache.set(table, cols);
  }
  const row = { ...values };
  for (const c of columnCache.get(table)) {
    if (row[c.name] !== undefined || c.nullable === "YES" || c.def !== null || /auto_increment|DEFAULT_GENERATED/i.test(c.extra)) continue;
    if (c.type === "enum") row[c.name] = /enum\('([^']*)'/.exec(c.ctype)[1];
    else if (/int|decimal|float|double/.test(c.type)) row[c.name] = 0;
    else if (/datetime|timestamp/.test(c.type)) row[c.name] = new Date();
    else if (c.type === "date") row[c.name] = "2026-01-01";
    else if (c.type === "json") row[c.name] = "{}";
    else row[c.name] = "";
  }
  const keys = Object.keys(row);
  const [res] = await db.query(`INSERT INTO \`${table}\` (${keys.map((k) => `\`${k}\``).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, keys.map((k) => row[k]));
  return res.insertId;
}
const one = async (sql, params) => (await db.query(sql, params))[0][0] || null;
const codeOf = async (p) => {
  try {
    await p;
    return "ok";
  } catch (err) {
    return err.code || err.message;
  }
};

async function main() {
  await createScratch();
  db = require(path.join(REPO, "server", "config", "db"));
  const [[{ name }]] = await db.query("SELECT DATABASE() AS name");
  if (name !== SCRATCH) throw new Error(`pool is on ${name}, not the scratch database`);
  check("app pool runs on the scratch database only", name === SCRATCH, { database: name });

  const reviews = require(path.join(REPO, "server", "services", "recruitmentReview.service"));
  const reviewRepo = require(path.join(REPO, "server", "repositories", "recruitmentReview.repository"));
  const draftRepo = require(path.join(REPO, "server", "repositories", "generatorDraft.repository"));
  const pageRepo = require(path.join(REPO, "server", "repositories", "page.repository"));
  const sitesRepo = require(path.join(REPO, "server", "services", "updates", "updates.repository"));
  const { classifyReviewOrigin } = require(path.join(REPO, "server", "lib", "recruitment", "contentOrigin"));
  const { evaluateDraftReviewState } = require(path.join(REPO, "server", "lib", "recruitment", "publishReviewGuard"));
  const lifecycle = require(path.join(REPO, "server", "services", "recruitmentLifecycle.service"));

  const siteId = await insertRow("monitored_sites", { name: "[LC] SSC", url: "https://ssc.gov.in/lc", selector: ".x", is_active: 0 });
  const updateId = await insertRow("updates", { site_id: siteId, title: "[LC] detected change", link: "https://ssc.gov.in/lc/1.pdf" });
  const recA = await insertRow("recruitments", { title: "[LC] Rec A", slug: `lc-rec-a-${Date.now()}` });
  const recB = await insertRow("recruitments", { title: "[LC] Rec B", slug: `lc-rec-b-${Date.now()}` });
  const eventA = await insertRow("recruitment_events", { recruitment_id: recA, event_type: "notification", status: "active" });
  const eventB = await insertRow("recruitment_events", { recruitment_id: recB, event_type: "notification", status: "active" });
  const draftOf = (title, payload = {}) => insertRow("generator_drafts", { title, status: "draft", payload: JSON.stringify({ title, data: "x".repeat(40), ...payload }) });

  // ---- origin filter SQL agrees with the JS classifier on real rows ----
  const mk = async (label, input) => (await reviews.saveReviewItem({ reviewItem: { eventType: "notification", confidence: "low", title: `[LC] ${label}` }, ...input })).id;
  const rows = {
    tb: await mk("tb", { processorOutput: { origin: "template_builder" }, rawNotice: { origin: "template_builder" } }),
    manual: await mk("manual", { processorOutput: { origin: "manual" } }),
    monitoring: await mk("monitoring", { updateId, processorOutput: {} }),
    conflict: await mk("conflict", { updateId, processorOutput: { origin: "template_builder" } }),
    rawOnly: await mk("raw-only", { rawNotice: { origin: "template_builder" }, processorOutput: {} }),
    none: await mk("none", { processorOutput: {} })
  };
  const ids = Object.values(rows);
  const groups = {};
  for (const g of ["manual", "automation", "unknown"]) {
    const listed = await reviewRepo.list({ origin: g, page: 1, limit: 100 });
    const data = Array.isArray(listed) ? listed : listed.data || listed.rows || [];
    groups[g] = data.map((r) => Number(r.id)).filter((id) => ids.includes(id)).sort((a, b) => a - b);
  }
  const expected = { manual: [], automation: [], unknown: [] };
  for (const id of ids) expected[classifyReviewOrigin(await reviewRepo.findById(id)).group].push(id);
  for (const g of Object.keys(expected)) expected[g].sort((a, b) => a - b);
  check("origin filter SQL matches classifyReviewOrigin on MySQL (conflicting evidence → unknown)", JSON.stringify(groups) === JSON.stringify(expected), { groups, expected });
  check("monitoring row carrying a manual marker is not listed as manual", !groups.manual.includes(rows.conflict) && groups.unknown.includes(rows.conflict));

  // ---- approval gate on real review rows ----
  const monDraft = await draftOf("[LC] monitoring draft", { updateId });
  const monReview = await mk("monitoring-with-draft", { updateId, processorOutput: { draftId: monDraft } });
  const before = await evaluateDraftReviewState(monDraft);
  check("pending monitoring item blocks Manual Publish (review_item_not_approved)", before.code === "review_item_not_approved", { code: before.code });
  await reviews.updateReviewDecision(monReview, { decision: "approve" });
  const after = await evaluateDraftReviewState(monDraft);
  check("after Approve the review gate passes (Approve itself writes no page)", after.ok === true && (await one("SELECT COUNT(*) AS n FROM pages")).n === 0);
  const manDraft = await draftOf("[LC] manual draft");
  await mk("manual-with-draft", { processorOutput: { origin: "template_builder", draftId: manDraft } });
  check("pending manual item does not need Approve", (await evaluateDraftReviewState(manDraft)).ok === true);

  // ---- repository-level binding guard ----
  const target = rows.none;
  check("review bind with another recruitment's event → 409, row unchanged", (await codeOf(reviewRepo.bindRecruitmentId(target, recA, eventB))) === "recruitment_event_binding_conflict" && (await one("SELECT recruitment_id FROM recruitment_review_queue WHERE id=?", [target])).recruitment_id == null);
  await reviewRepo.bindRecruitmentId(target, recA, eventA);
  const bound = await one("SELECT recruitment_id, recruitment_event_id FROM recruitment_review_queue WHERE id=?", [target]);
  check("review bind with a matching event succeeds", Number(bound.recruitment_id) === recA && Number(bound.recruitment_event_id) === eventA, bound);
  await reviewRepo.bindRecruitmentId(target, recB);
  const moved = await one("SELECT recruitment_id, recruitment_event_id FROM recruitment_review_queue WHERE id=?", [target]);
  check("review rebind without an event clears the other recruitment's event", Number(moved.recruitment_id) === recB && moved.recruitment_event_id == null, moved);

  const linkDraft = await draftOf("[LC] link draft");
  check("draft linkage with a foreign event → 409, draft unchanged", (await codeOf(draftRepo.updateDraftLinkage(linkDraft, { recruitmentId: recA, recruitmentEventId: eventB }))) === "recruitment_event_binding_conflict" && (await one("SELECT recruitment_id FROM generator_drafts WHERE id=?", [linkDraft])).recruitment_id == null);
  check("draft linkage with a matching event → true", (await draftRepo.updateDraftLinkage(linkDraft, { recruitmentId: recA, recruitmentEventId: eventA })) === true);
  const draftCount = (await one("SELECT COUNT(*) AS n FROM generator_drafts")).n;
  check("insertDraft with a foreign event → 409 and no row", (await codeOf(draftRepo.insertDraft({ title: "[LC] x", payload: {}, recruitmentId: recA, recruitmentEventId: eventB, withRecruitmentLinkage: true }))) === "recruitment_event_binding_conflict" && (await one("SELECT COUNT(*) AS n FROM generator_drafts")).n === draftCount);
  const insertedId = await draftRepo.insertDraft({ title: "[LC] y", payload: {}, recruitmentId: recA, recruitmentEventId: eventA, withRecruitmentLinkage: true });
  check("insertDraft with a matching event inserts (INSERT … SELECT … FROM DUAL works on MySQL)", Number(insertedId) > 0);

  // ---- bulk regenerate compare-and-swap ----
  const pageId = await insertRow("pages", { slug: `lc-page-${Date.now()}`, title: "[LC] page", content: "<p>v1</p>", raw_text: "v1", deleted: 0 });
  // Only the ownership-conditioned CAS exists (the unconditional replaceLivePageContentIfUnchanged was removed).
  check("CAS replaces content while the row still holds what was read", (await pageRepo.replaceStandalonePageContentIfUnchanged(pageId, "<p>v1</p>", "<p>v2</p>")) === true);
  check("CAS refuses when the content changed meanwhile (a publish wins)", (await pageRepo.replaceStandalonePageContentIfUnchanged(pageId, "<p>v1</p>", "<p>stale</p>")) === false && (await one("SELECT content FROM pages WHERE id=?", [pageId])).content === "<p>v2</p>");
  const boundPageId = await insertRow("pages", { slug: `lc-bound-${Date.now()}`, title: "[LC] bound page", content: "<p>b1</p>", raw_text: "b1", deleted: 0, recruitment_id: recA });
  check("CAS never touches a recruitment-bound page", (await pageRepo.replaceStandalonePageContentIfUnchanged(boundPageId, "<p>b1</p>", "<p>b2</p>")) === false && (await one("SELECT content FROM pages WHERE id=?", [boundPageId])).content === "<p>b1</p>");
  await db.query("UPDATE pages SET deleted=1 WHERE id=?", [pageId]);
  check("CAS never touches a trashed page", (await pageRepo.replaceStandalonePageContentIfUnchanged(pageId, "<p>v2</p>", "<p>v3</p>")) === false);

  // ---- sources ----
  const inactiveId = await sitesRepo.createSite({ name: "[LC] inactive", url: "https://ssc.gov.in/lc2", selector: ".y", active: false });
  check("createSite({ active:false }) inserts the source disabled in one INSERT", Number((await one("SELECT is_active FROM monitored_sites WHERE id=?", [inactiveId])).is_active) === 0);
  process.env.AUTOMATION_SOURCE_MUTATIONS_ENABLED = "false";
  const lockedCode = await codeOf(sitesRepo.createSite({ name: "[LC] locked", url: "https://ssc.gov.in/lc3", selector: ".z" }));
  const disableCode = await codeOf(sitesRepo.disableSite(inactiveId));
  delete process.env.AUTOMATION_SOURCE_MUTATIONS_ENABLED;
  check("with AUTOMATION_SOURCE_MUTATIONS_ENABLED=false create is refused and nothing is inserted; disable still works", lockedCode === "source_mutations_locked" && disableCode === "ok" && !(await one("SELECT id FROM monitored_sites WHERE name='[LC] locked'")), { lockedCode, disableCode });

  // ---- create_parent rollback ----
  // A published linked draft is refused before anything is created (pre-flight).
  const publishedDraft = await insertRow("generator_drafts", { title: "[LC] published", status: "published", payload: JSON.stringify({ title: "[LC] published" }) });
  const nmPublished = await mk("needs-matching-published", { status: "needs_matching", processorOutput: { draftId: publishedDraft } });
  const recBeforePre = (await one("SELECT COUNT(*) AS n FROM recruitments")).n;
  const preCode = await codeOf(lifecycle.resolveNeedsMatching({ reviewId: nmPublished, action: "create_parent", audit: { actor: "lc-reviewer", workflow: "x" }, notice: { title: "[LC] P" }, eventType: "notification" }));
  check("create_parent on an item whose draft is published is refused before any recruitment is created", preCode === "review_already_published" && (await one("SELECT COUNT(*) AS n FROM recruitments")).n === recBeforePre, { preCode });
  // A linked draft that was deleted makes the attach fail after the parent was created.
  const nm = await mk("needs-matching", { status: "needs_matching", processorOutput: { draftId: 987654 } });
  const recCount = (await one("SELECT COUNT(*) AS n FROM recruitments")).n;
  const audit = { actor: "lc-reviewer", actorId: "1", workflow: "review_center.needs_matching" };
  const cpCode = await codeOf(lifecycle.resolveNeedsMatching({ reviewId: nm, action: "create_parent", audit, notice: { title: "[LC] New parent 2026" }, eventType: "notification" }));
  const recAfter = (await one("SELECT COUNT(*) AS n FROM recruitments")).n;
  const rolled = await one("SELECT entity_id FROM automation_audit_log WHERE action='recruitment.create_parent_rolled_back' ORDER BY id DESC LIMIT 1");
  const nmRow = await reviewRepo.findById(nm);
  check("create_parent whose attach fails removes the recruitment it created (audited), item stays Needs Matching", cpCode !== "ok" && recAfter === recCount && Boolean(rolled) && nmRow.status === "needs_matching" && !(nmRow.processor_output || {}).createdParentRecruitmentId, {
    cpCode,
    recruitmentsBefore: recCount,
    recruitmentsAfter: recAfter,
    auditEntity: rolled && rolled.entity_id,
    status: nmRow.status
  });
}

main()
  .catch((err) => {
    check("run completed", false, { error: err && err.stack ? err.stack.split("\n").slice(0, 4).join(" | ") : String(err) });
  })
  .finally(async () => {
    try {
      if (db) await db.end();
    } catch {
      /* pool already closed */
    }
    try {
      await dropScratch();
      console.log(`scratch database ${SCRATCH} dropped`);
    } catch (e) {
      console.error(`scratch database ${SCRATCH} NOT dropped: ${e.message}`);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    const failed = checks.filter((c) => !c.ok);
    console.log(JSON.stringify({ scratch: SCRATCH, sourceSchemaReadOnly: SOURCE_DB, passed: checks.length - failed.length, failed: failed.length }));
    process.exit(failed.length ? 1 : 0);
  });
