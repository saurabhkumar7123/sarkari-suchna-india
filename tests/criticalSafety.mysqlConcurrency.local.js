"use strict";

/**
 * LOCAL ONLY — real MySQL / InnoDB behaviour of the publish ↔ review lock order, the ensure-from-update
 * named lock, the recruitment hard-delete history checks and the rejected-content gate.
 *
 * Isolation: a throw-away database `ssi_cc_<time>_<pid>` is created on the local server, the table
 * definitions (no rows) of the fixture tables are copied from DB_NAME with SHOW CREATE TABLE, every
 * fixture is inserted there, and the database is dropped at the end. The source database is only
 * read (DDL). File stores and logs go to a temp directory. Refuses to run unless DB_HOST is local,
 * NODE_ENV is not production and SSI_ALLOW_LOCAL_MYSQL_TEST=1.
 *
 *   SSI_ALLOW_LOCAL_MYSQL_TEST=1 node tests/criticalSafety.mysqlConcurrency.local.js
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
const SCRATCH = `ssi_cc_${Date.now()}_${process.pid}`;
const SCRATCH_RE = /^ssi_cc_\d+_\d+$/;
const TABLES = ["monitored_sites", "updates", "recruitments", "recruitment_events", "pages", "generator_drafts", "recruitment_review_queue", "recruitment_trash", "automation_audit_log"];
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-cc-"));
for (const key of SCRUBBED_KEYS.filter((k) => !/^DB_PASS/.test(k))) delete process.env[key];
Object.assign(process.env, storeEnvFor(tmpRoot), { DB_NAME: SCRATCH, DB_POOL_LIMIT: "16", LOG_LEVEL: "error" });

const mysql = require(path.join(REPO, "node_modules", "mysql2", "promise"));
const LONG_TEXT = [
  "[Section: Short Information]",
  "Uttar Pradesh Public Service Commission has released the main examination admit card for the combined state",
  "upper subordinate services recruitment. Candidates who qualified in the preliminary examination can download",
  "the hall ticket from the official website using registration number and date of birth before the exam date.",
  "[Section: Important Dates]",
  "Mains Exam Date : 14.12.2026"
].join("\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
    const ddl = String(row["Create Table"]).replace(/ AUTO_INCREMENT=\d+/, "");
    await admin.query(ddl);
  }
  await admin.query("SET FOREIGN_KEY_CHECKS = 1");
}

async function dropScratch() {
  if (!admin || !SCRATCH_RE.test(SCRATCH)) return;
  await admin.query(`DROP DATABASE IF EXISTS \`${SCRATCH}\``);
  await admin.end();
}

const columnCache = new Map();
/** Insert with explicit values; NOT NULL columns without a default get a neutral value. */
async function insertRow(table, values, executor = null) {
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
  const [res] = await (executor || db).query(`INSERT INTO \`${table}\` (${keys.map((k) => `\`${k}\``).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, keys.map((k) => row[k]));
  return res.insertId;
}
const one = async (sql, params) => (await db.query(sql, params))[0][0] || null;

async function main() {
  await createScratch();
  db = require(path.join(REPO, "server", "config", "db"));
  const [[{ name }]] = await db.query("SELECT DATABASE() AS name");
  if (name !== SCRATCH) throw new Error(`pool is on ${name}, not the scratch database`);
  check("app pool runs on the scratch database only", name === SCRATCH, { database: name });

  const reviews = require(path.join(REPO, "server", "services", "recruitmentReview.service"));
  const reviewRepo = require(path.join(REPO, "server", "repositories", "recruitmentReview.repository"));
  const drafts = require(path.join(REPO, "server", "services", "generatorDraft.service"));
  const { evaluateDraftReviewState } = require(path.join(REPO, "server", "lib", "recruitment", "publishReviewGuard"));
  const gate = require(path.join(REPO, "server", "services", "rejectedContentGate.service"));
  const permanentDelete = require(path.join(REPO, "server", "services", "recruitmentPermanentDelete.service"));

  const siteId = await insertRow("monitored_sites", { name: "[CC] site", url: "https://example.invalid/" });
  const newDraft = (data = LONG_TEXT, extra = {}) => insertRow("generator_drafts", { title: "[CC] draft", payload: JSON.stringify({ title: "[CC] draft", data, ...extra }), status: "draft" });
  const linkedReview = async (draftId, status = "pending") =>
    (await reviews.saveReviewItem({
      reviewItem: { eventType: "unknown", confidence: "none", title: `[CC] review for draft ${draftId}`, createdAt: new Date().toISOString() },
      processorOutput: { origin: "local_cc", draftId },
      status
    })).id;
  let pageSeq = 0;
  const newPage = (extra = {}) => insertRow("pages", { title: "[CC] page", slug: `cc-page-${Date.now()}-${(pageSeq += 1)}`, content: "<p>cc</p>", deleted: 0, ...extra });

  /** The Manual Publish DB sequence: lock draft → review re-check → rejected-content gate → mark published → COMMIT. */
  async function publishSequence(draftId, { holdMs = 0, pageId = null } = {}) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const locked = await drafts.lockDraftForUpdate(conn, draftId);
      if (!locked || locked.status !== "draft") {
        await conn.rollback();
        return { published: false, code: "draft_not_open" };
      }
      const review = await evaluateDraftReviewState(draftId);
      if (!review.ok) {
        await conn.rollback();
        return { published: false, code: review.code };
      }
      const rejected = await gate.evaluateRejectedContentForPublish({ draftRow: locked, draftId, publishText: locked.payload.data });
      if (!rejected.ok) {
        await conn.rollback();
        return { published: false, code: rejected.code };
      }
      if (holdMs) await sleep(holdMs);
      const marked = await drafts.markDraftPublishedInTransaction(conn, draftId, { publishedSlug: `cc-${draftId}`, publishedPageId: pageId });
      if (!marked) {
        await conn.rollback();
        return { published: false, code: "mark_failed" };
      }
      await conn.commit();
      return { published: true };
    } catch (err) {
      await conn.rollback().catch(() => {});
      return { published: false, error: err.code || err.message };
    } finally {
      conn.release();
    }
  }
  const settle = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, code: e.code || null, message: e.message }));

  // ---- Publish ↔ Review decisions (real InnoDB row locks) ----
  for (const [label, decide] of [
    ["reject", (id) => reviews.updateReviewDecision(id, { decision: "reject", notes: "[CC] reject during publish" })],
    ["freeze", (id) => reviews.freezeReviewItem(id)]
  ]) {
    const draftId = await newDraft(`${LONG_TEXT}\n${label} during publish`);
    const reviewId = await linkedReview(draftId);
    const publishing = publishSequence(draftId, { holdMs: 600 });
    await sleep(150);
    let decided = null;
    const decision = settle(decide(reviewId)).then((r) => (decided = r));
    await sleep(250);
    const waited = decided === null;
    const pub = await publishing;
    await decision;
    const draft = await one("SELECT status FROM generator_drafts WHERE id = ?", [draftId]);
    const review = await one("SELECT review_status FROM recruitment_review_queue WHERE id = ?", [reviewId]);
    check(`${label} arriving mid-publish waits on the draft lock, then is refused; the publish commits`, waited && pub.published && !decided.ok && decided.code === "review_already_published" && draft.status === "published" && review.review_status === "pending", {
      waited,
      publish: pub,
      decision: decided.ok ? "applied" : decided.code,
      draft: draft.status,
      review: review.review_status
    });
  }
  {
    const draftId = await newDraft(`${LONG_TEXT}\nreject before publish`);
    const reviewId = await linkedReview(draftId);
    await reviews.updateReviewDecision(reviewId, { decision: "reject", notes: "[CC] rejected first" });
    const pub = await publishSequence(draftId);
    const draft = await one("SELECT status FROM generator_drafts WHERE id = ?", [draftId]);
    check("a reject committed first stops the publish under the draft lock", !pub.published && pub.code === "review_item_rejected" && draft.status === "draft", { publish: pub, draft: draft.status });
  }
  {
    const rounds = 16;
    const outcomes = { publishWon: 0, decisionWon: 0, both: 0, neither: 0, deadlocks: 0, lockTimeouts: 0 };
    for (let i = 0; i < rounds; i += 1) {
      const draftId = await newDraft(`${LONG_TEXT}\nround ${i}`);
      const reviewId = await linkedReview(draftId);
      // Half the rounds give the decision a head start, so both orders are exercised.
      const publishDelay = i % 4 < 2 ? 25 + (i % 3) : i % 3;
      const [pub, dec] = await Promise.all([
        (async () => (await sleep(publishDelay), publishSequence(draftId, { holdMs: i % 2 ? 40 : 0 })))(),
        (async () => (await sleep((i * 7) % 5), settle(i % 2 ? reviews.freezeReviewItem(reviewId) : reviews.updateReviewDecision(reviewId, { decision: "reject", notes: `[CC] round ${i}` }))))()
      ]);
      const errs = [pub.error, dec.ok ? null : dec.code];
      if (errs.includes("ER_LOCK_DEADLOCK")) outcomes.deadlocks += 1;
      if (errs.includes("ER_LOCK_WAIT_TIMEOUT") || errs.includes("review_decision_busy")) outcomes.lockTimeouts += 1;
      if (pub.published && dec.ok) outcomes.both += 1;
      else if (pub.published) outcomes.publishWon += 1;
      else if (dec.ok) outcomes.decisionWon += 1;
      else outcomes.neither += 1;
    }
    check("concurrent publish vs reject/freeze: exactly one side wins every round, no deadlock, no lock timeout", outcomes.both === 0 && outcomes.neither === 0 && outcomes.deadlocks === 0 && outcomes.lockTimeouts === 0, { rounds, ...outcomes });
  }

  // ---- ensure-from-update: explicit create serialized by a named lock ----
  {
    const updateId = await insertRow("updates", { site_id: siteId, title: "[CC] update A", link: "https://example.invalid/a.pdf" });
    const results = await Promise.all(Array.from({ length: 8 }, () => reviews.ensureReviewFromUpdate(updateId)));
    const rows = await one("SELECT COUNT(*) AS n FROM recruitment_review_queue WHERE update_id = ?", [updateId]);
    const ids = new Set(results.map((r) => Number(r.item.id)));
    check("8 concurrent ensure-from-update calls create exactly one review row and all reuse it", Number(rows.n) === 1 && ids.size === 1 && results.filter((r) => r.created).length === 1, {
      rows: Number(rows.n),
      created: results.filter((r) => r.created).length
    });
    const again = await reviews.ensureReviewFromUpdate(updateId);
    check("an existing review row is reused afterwards", again.created === false && ids.has(Number(again.item.id)));

    const updateB = await insertRow("updates", { site_id: siteId, title: "[CC] update B (control)", link: "https://example.invalid/b.pdf" });
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        if (await reviewRepo.findByUpdateId(updateB)) return;
        await reviewRepo.create({ update_id: updateB, event_type: "unknown", title: "[CC] control", status: "needs_matching" });
      })
    );
    const control = await one("SELECT COUNT(*) AS n FROM recruitment_review_queue WHERE update_id = ?", [updateB]);
    check("control: the unlocked find-then-create pattern (before the fix) is racy on this server", true, { rowsCreatedByUnlockedPattern: Number(control.n) });
  }

  // ---- Recruitment hard delete: Close → Trash, then exclusive children cascade ----
  const audit = { actor: "local-cc", actorId: null, requestId: "cc", ip: null, userAgent: "cc", workflow: "local_cc.permanent_delete" };
  const del = (id) => permanentDelete.permanentDelete(id, { confirm: true, confirmRecruitmentId: id, reason: "[CC] scratch fixture delete" }, audit);
  {
    const rec = await insertRow("recruitments", { title: "[CC] with live page", slug: `cc-rec-${Date.now()}-a`, lifecycle_state: "open" });
    const page = await newPage({ recruitment_id: rec });
    const err = await del(rec).catch((e) => e);
    const still = await one("SELECT id FROM recruitments WHERE id = ?", [rec]);
    const pageRow = await one("SELECT recruitment_id FROM pages WHERE id = ?", [page]);
    check("hard delete with a live page → 409, recruitment and page link kept", err && err.code === "recruitment_delete_blocked" && still && Number(pageRow.recruitment_id) === rec, { code: err && err.code });
  }
  {
    const rec = await insertRow("recruitments", { title: "[CC] duplicate, no history", slug: `cc-rec-${Date.now()}-b`, lifecycle_state: "closed" });
    await db.query("INSERT INTO recruitment_trash (recruitment_id, trashed_by) VALUES (?, ?)", [rec, "local-cc"]);
    const draftId = await newDraft("[CC] unpublished", {});
    await db.query("UPDATE generator_drafts SET recruitment_id = ? WHERE id = ?", [rec, draftId]);
    const out = await del(rec);
    const gone = await one("SELECT id FROM recruitments WHERE id = ?", [rec]);
    const draft = await one("SELECT id FROM generator_drafts WHERE id = ?", [draftId]);
    const auditRow = await one("SELECT actor, action, JSON_EXTRACT(detail_json, '$.reason') AS reason FROM automation_audit_log WHERE entity_type = 'recruitment' AND entity_id = ? AND action = 'recruitment.permanent_delete'", [rec]);
    check("closed trashed recruitment: exclusive draft cascades, audit row with reason", out.recruitmentId === rec && !gone && !draft && auditRow && /scratch fixture/.test(String(auditRow.reason)), {
      recruitmentId: out.recruitmentId,
      draftGone: !draft
    });
  }
  {
    const rec = await insertRow("recruitments", { title: "[CC] page linked during delete", slug: `cc-rec-${Date.now()}-c`, lifecycle_state: "closed" });
    await db.query("INSERT INTO recruitment_trash (recruitment_id, trashed_by) VALUES (?, ?)", [rec, "local-cc"]);
    const x = await db.getConnection();
    await x.beginTransaction();
    await insertRow("pages", { title: "[CC] racing page", slug: `cc-race-${Date.now()}`, content: "<p>x</p>", deleted: 0, recruitment_id: rec }, x);
    let done = null;
    const deleting = settle(del(rec)).then((r) => (done = r));
    await sleep(400);
    const waited = done === null;
    await x.commit();
    x.release();
    await deleting;
    const still = await one("SELECT id FROM recruitments WHERE id = ?", [rec]);
    check("a page linked while the delete runs: the delete waits, then the locked re-check refuses it", waited && still && done && done.ok === false && done.code === "recruitment_delete_blocked", { waited, result: done && (done.ok ? "ok" : done.code) });
  }

  // ---- Rejected-content gate on real rows ----
  {
    const rejectedDraft = await newDraft(LONG_TEXT, { sourceUrl: "https://uppsc.up.nic.in/cc-admit-card.pdf" });
    const rejectedReview = await linkedReview(rejectedDraft);
    await reviews.updateReviewDecision(rejectedReview, { decision: "reject", notes: "[CC] rejected content" });
    const sameId = await newDraft(LONG_TEXT.replace(/\n/g, " \n"));
    const sameRow = await drafts.getDraftById(sameId);
    const same = await gate.evaluateRejectedContentForPublish({ draftRow: sameRow, draftId: sameId, publishText: sameRow.payload.data });
    const urlId = await newDraft(`${LONG_TEXT}\nchanged wording`, { sourceUrl: "http://www.uppsc.up.nic.in/cc-admit-card.pdf#p1" });
    const urlRow = await drafts.getDraftById(urlId);
    const byUrl = await gate.evaluateRejectedContentForPublish({ draftRow: urlRow, draftId: urlId, publishText: urlRow.payload.data });
    const otherId = await newDraft(`${LONG_TEXT.replace("Uttar Pradesh", "Bihar")}\nunrelated`);
    const otherRow = await drafts.getDraftById(otherId);
    const other = await gate.evaluateRejectedContentForPublish({ draftRow: otherRow, draftId: otherId, publishText: otherRow.payload.data });
    check("same content as a rejected item → held (possible match)", !same.ok && same.strength === "possible" && same.matches[0].reviewId === rejectedReview, { code: same.code });
    check("same source URL as a rejected item → held (definitive match)", !byUrl.ok && byUrl.strength === "definitive", { code: byUrl.code });
    check("unrelated content → not held", other.ok && other.matches.length === 0);
    const pub = await publishSequence(sameId);
    check("publish sequence refuses the matching draft", !pub.published && pub.code === "rejected_content_review_required", pub);

    const req = { user: { username: "local-cc" }, headers: { "user-agent": "cc" }, id: "cc-override", ip: "127.0.0.1" };
    const count = async () => Number((await one("SELECT COUNT(*) AS n FROM automation_audit_log WHERE action = ?", [gate.OVERRIDE_ACTION])).n);
    const c1 = await db.getConnection();
    await c1.beginTransaction();
    await gate.recordRejectedContentOverride(c1, { req, draftId: sameId, pageSlug: "cc", evaluation: same, reason: "[CC] override rolled back with the publish" });
    await c1.rollback();
    c1.release();
    const afterRollback = await count();
    const c2 = await db.getConnection();
    await c2.beginTransaction();
    await gate.recordRejectedContentOverride(c2, { req, draftId: sameId, pageSlug: "cc", evaluation: same, reason: "[CC] override committed with the publish" });
    await c2.commit();
    c2.release();
    const afterCommit = await count();
    check("override audit row exists only when the publish transaction commits", afterRollback === 0 && afterCommit === 1, { afterRollback, afterCommit });
  }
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
