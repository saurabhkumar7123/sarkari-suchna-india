"use strict";

/**
 * LOCAL ONLY — the unified recruitment publish workflow against a REAL, ISOLATED MySQL server.
 *
 * Not a Jest test (Jest blocks MySQL). It needs a throw-away MySQL instance that is NOT the project
 * database: a separate server on a non-3306 port and a database named ssi_iso_*. The schema is built
 * from the repository migrations (existing ones through scripts/lib/localDevBootstrap, then
 * db/migrations/2026-11-04-recruitment-unified-publish.sql and the optional triggers file).
 * File writes (page HTML, sitemap), cache, activity log and logger are stubbed; every DB statement
 * (services, repositories, the Manual Publish controller) is real.
 *
 *   SSI_ALLOW_ISOLATED_MYSQL_TEST=1 DB_HOST=127.0.0.1 DB_PORT=3317 DB_USER=root DB_PASSWORD= \
 *     DB_NAME=ssi_iso_unified MYSQL_BIN_DIR="C:\Program Files\MySQL\MySQL Server 8.4\bin" \
 *     node tests/recruitmentUnifiedPublish.isolatedDb.local.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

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
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-iso-unified-"));
Object.assign(process.env, storeEnvFor(tmpRoot), { LOG_DIR: path.join(tmpRoot, "logs"), LOG_LEVEL: "error", DB_POOL_LIMIT: "12" });

/* ----------------------------- side-effect stubs ----------------------------- */
function stub(rel, exportsObj) {
  const file = require.resolve(path.join(REPO, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
const quietLogger = { info() {}, warn() {}, error() {}, debug() {}, child() { return quietLogger; } };
stub("server/utils/logger", quietLogger);
stub("server/services/cache.services", { invalidatePageCaches: async () => {} });
stub("server/lib/sitemapGenerator", { writeSitemapFile: async () => {} });
stub("server/lib/generatorActivity", { logGeneratorActivity: async () => {}, formatPageTarget: (s) => s });
stub("server/lib/relatedJobsEmbed", { embedRelatedJobsInJobHtml: (h) => h });
stub("server/services/relatedPages.service", { getRelatedPagesForSlug: async () => [] });
stub("server/services/smallBox.service", { parseSmallBoxSlot: () => ({ ok: true, value: null }), assignSmallBoxSlot: async () => {} });
const htmlFiles = new Map();
let failNextStage = false;
const pipeline = {
  createSlug: (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
  buildJobHtml: async ({ title, text }) => `<html><h1>${title}</h1><pre>${text}</pre></html>`,
  stageJobHtmlFile: async (slug, html) => {
    if (failNextStage) {
      failNextStage = false;
      throw new Error("simulated disk failure");
    }
    return { slug, html, sha256: crypto.createHash("sha256").update(html).digest("hex") };
  },
  commitStagedJobHtmlFile: async (staged) => htmlFiles.set(staged.slug, staged.html),
  discardStagedJobHtmlFile: async () => {},
  removeOldJobFile: async () => {},
  writeJobHtmlFile: async () => {}
};
stub("generator/pipeline/generatePage", pipeline);

const db = require("../server/config/db");
const { applyMissingMigrations } = require("../scripts/lib/localDevBootstrap");
const unifiedMigration = require("../scripts/apply-recruitment-unified-publish-migration");

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
}
const sha = (t) => crypto.createHash("sha256").update(String(t == null ? "" : t), "utf8").digest("hex");
const q = async (sql, params) => (await db.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0] || null;
const AUDIT = { actor: "e2e-admin", actorId: "1", requestId: "e2e", ip: "127.0.0.1", userAgent: "e2e", workflow: "e2e" };

const PAGE_TEXT = `[Section: Short Information]
SSC CGL 2026 notification for 17727 posts.

[Section: Important Dates]
Application Start : 01/09/2026
Last Date : 30/09/2026

[Section: Application Fee]
General / OBC : 100/-

[Section: Important Links]
Apply Online=https://ssc.gov.in/apply
Notification=https://ssc.gov.in/cgl.pdf`;

async function buildSchema() {
  const existing = await one("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()");
  if (Number(existing.n) > 0) throw new Error(`${dbName} is not empty; create a fresh ssi_iso_* database for each run`);
  const cfg = { host, port, user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "", database: dbName };
  await applyMissingMigrations(cfg);
  const first = await unifiedMigration.applyTo(db, () => {});
  const second = await unifiedMigration.applyTo(db, () => {});
  check("migration: 2026-11-04 creates its three tables", first.filter((t) => t.created).length === 3, first);
  check("migration: re-running is a no-op (idempotent)", second.every((t) => !t.created), second);
  const bin = process.env.MYSQL_BIN_DIR;
  if (bin) {
    execFileSync(path.join(bin, process.platform === "win32" ? "mysql.exe" : "mysql"), ["--no-defaults", `--host=${host}`, `--port=${port}`, `--user=${cfg.user}`, dbName], {
      input: fs.readFileSync(path.join(REPO, "db/migrations/2026-11-04-page-versions-immutability-triggers.optional.sql")),
      env: { ...process.env, MYSQL_PWD: cfg.password }
    });
    const triggers = await q("SELECT trigger_name AS n FROM information_schema.triggers WHERE trigger_schema = DATABASE()");
    check("migration: optional immutability triggers installed", triggers.length === 4, triggers.map((t) => t.n || t.N || t.TRIGGER_NAME));
  }
  // 2026-11-07: one recruitment = one draft (indexes; PREPARE needs one session).
  const singleDraftSql = fs.readFileSync(path.join(REPO, "db/migrations/2026-11-07-recruitment-single-draft.sql"), "utf8").replace(/^--.*$/gm, "");
  const session = await db.getConnection();
  try {
    for (let run = 0; run < 2; run += 1)
      for (const stmt of singleDraftSql.split(";").map((s) => s.trim()).filter(Boolean)) await session.query(stmt);
  } finally {
    session.release();
  }
  const keyNames = (await q("SELECT index_name AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name IN ('recruitment_update_workspaces', 'page_versions')")).map((r) => r.n || r.N || r.INDEX_NAME);
  check(
    "migration: 2026-11-07 replaces the per-draft unique keys (idempotent)",
    keyNames.includes("uq_page_versions_page_workspace") && keyNames.includes("idx_rec_update_ws_draft") && !keyNames.includes("uq_rec_update_ws_draft") && !keyNames.includes("uq_page_versions_page_draft"),
    keyNames
  );
  if (bin) {
    execFileSync(path.join(bin, process.platform === "win32" ? "mysql.exe" : "mysql"), ["--no-defaults", `--host=${host}`, `--port=${port}`, `--user=${cfg.user}`, dbName], {
      input: fs.readFileSync(path.join(REPO, "db/migrations/2026-11-07-recruitment-single-draft-triggers.optional.sql")),
      env: { ...process.env, MYSQL_PWD: cfg.password }
    });
  }
  const ws = await one("SHOW CREATE TABLE recruitment_update_workspaces");
  const ddl = ws["Create Table"];
  check("schema: one open update per recruitment is a UNIQUE key on the generated column", /UNIQUE KEY `uq_rec_update_ws_open_recruitment` \(`open_recruitment_id`\)/.test(ddl) && /GENERATED ALWAYS AS/.test(ddl));
  check("schema: workspace FKs (recruitment/event RESTRICT, draft SET NULL)", /fk_rec_update_ws_recruitment[\s\S]*ON DELETE RESTRICT/.test(ddl) && /fk_rec_update_ws_draft[\s\S]*ON DELETE SET NULL/.test(ddl));
}

async function seed() {
  const ins = async (sql, params) => (await db.query(sql, params))[0].insertId;
  const r1 = await ins("INSERT INTO recruitments (title, slug, department, post_name, cycle_year, lifecycle_state) VALUES ('SSC CGL 2026', 'ssc-cgl-2026', 'SSC', 'CGL', 2026, 'open')");
  const r2 = await ins("INSERT INTO recruitments (title, slug, department, post_name, cycle_year, lifecycle_state) VALUES ('UPSC ESE 2026', 'upsc-ese-2026', 'UPSC', 'ESE', 2026, 'open')");
  const r3 = await ins("INSERT INTO recruitments (title, slug, department, post_name, cycle_year, lifecycle_state) VALUES ('Old Board 2025', 'old-board-2025', 'Board', 'Clerk', 2025, 'announced')");
  const e1 = await ins("INSERT INTO recruitment_events (recruitment_id, event_type, sequence_order, status) VALUES (?, 'notification', 10, 'active')", [r1]);
  const e2 = await ins("INSERT INTO recruitment_events (recruitment_id, event_type, sequence_order, status) VALUES (?, 'notification', 10, 'active')", [r2]);
  const p1 = await ins(
    "INSERT INTO pages (title, slug, status, content, raw_text, recruitment_id, recruitment_event_id, created_at, updated_at, content_updated_at) VALUES ('SSC CGL 2026', 'ssc-cgl-2026', 'latest job', '<html>v1</html>', ?, ?, ?, NOW(), NOW(), NOW())",
    [PAGE_TEXT, r1, e1]
  );
  const p2 = await ins(
    "INSERT INTO pages (title, slug, status, content, raw_text, recruitment_id, recruitment_event_id, created_at) VALUES ('UPSC ESE 2026', 'upsc-ese-2026', 'latest job', '<html/>', ?, ?, ?, NOW())",
    [PAGE_TEXT.replace(/SSC CGL/g, "UPSC ESE"), r2, e2]
  );
  // r4: like r2 but without a draft, for the Manual Update scenarios (r2 keeps the orphan draft below).
  const r4 = await ins("INSERT INTO recruitments (title, slug, department, post_name, cycle_year, lifecycle_state) VALUES ('UPSC CSE 2026', 'upsc-cse-2026', 'UPSC', 'CSE', 2026, 'open')");
  const e4 = await ins("INSERT INTO recruitment_events (recruitment_id, event_type, sequence_order, status) VALUES (?, 'notification', 10, 'active')", [r4]);
  const p5 = await ins(
    "INSERT INTO pages (title, slug, status, content, raw_text, recruitment_id, recruitment_event_id, created_at) VALUES ('UPSC CSE 2026', 'upsc-cse-2026', 'latest job', '<html/>', ?, ?, ?, NOW())",
    [PAGE_TEXT.replace(/SSC CGL/g, "UPSC CSE"), r4, e4]
  );
  const p3 = await ins("INSERT INTO pages (title, slug, status, content, raw_text, created_at) VALUES ('CGL Syllabus', 'cgl-syllabus', 'syllabus', '<html/>', '[Section: Short Information]\\nSyllabus body text for the exam.', NOW())");
  const p4 = await ins("INSERT INTO pages (title, slug, status, content, raw_text, created_at) VALUES ('Old Board Clerk', 'old-board-clerk', 'latest job', '<html/>', '[Section: Short Information]\\nOld board clerk page text.', NOW())");
  // Orphan fixtures for the read-only report / backfill dry run.
  const dOrphan = await ins("INSERT INTO generator_drafts (title, payload, status, recruitment_id) VALUES ('R2 draft without stage', ?, 'draft', ?)", [
    JSON.stringify({ title: "R2 draft without stage", data: "[Section: Short Information]\nSome R2 content to fill in.", mergeContext: { recruitment: { id: r2 }, event: { id: e2, type: "notification" } } }),
    r2
  ]);
  const dPublished = await ins("INSERT INTO generator_drafts (title, payload, status, recruitment_id, published_slug, published_page_id, published_at) VALUES ('Old board page', '{}', 'published', ?, 'old-board-clerk', ?, NOW())", [r3, p4]);
  return { r1, r2, r3, r4, e1, e2, e4, p1, p2, p3, p4, p5, dOrphan, dPublished };
}

async function tableChecksums() {
  const tables = ["recruitments", "recruitment_events", "pages", "generator_drafts", "recruitment_update_workspaces", "page_versions", "recruitment_backfill_actions", "automation_audit_log", "recruitment_review_queue"];
  const rows = await q(`CHECKSUM TABLE ${tables.join(", ")}`);
  return Object.fromEntries(rows.map((r) => [r.Table, String(r.Checksum)]));
}

function res() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => ((r.statusCode = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
}

async function main() {
  await buildSchema();
  const ids = await seed();
  const workspaceService = require("../server/services/recruitmentUpdateWorkspace.service");
  const generatorDraftService = require("../server/services/generatorDraft.service");
  const generatorDraftRepository = require("../server/repositories/generatorDraft.repository");
  const recruitmentLifecycleService = require("../server/services/recruitmentLifecycle.service");
  const recruitmentReviewService = require("../server/services/recruitmentReview.service");
  const recruitmentEventService = require("../server/services/recruitmentEvent.service");
  const integrity = require("../server/services/recruitmentIntegrity.service");
  const pageVersionService = require("../server/services/pageVersion.service");
  const { generatePage } = require("../server/controllers/admin/generator.controller");
  const { mapEventStageToRecruitmentLifecycleState } = require("../server/lib/recruitment/productionRuntime/mapEventStageToLifecycleState");

  const publish = async (body) => {
    const r = res();
    await generatePage({ body: { category: "", post_name: "", total_posts: "", advertisement_no: "", smallBoxSlot: null, badges: [], ...body }, headers: { "content-type": "application/json" }, user: { username: "e2e-admin", id: 1 }, id: "e2e", ip: "127.0.0.1" }, r);
    return r;
  };
  const publishDraft = async (draftId, pageId, slug, status = "admit card") => {
    const d = await generatorDraftService.getDraftById(draftId);
    const text = d.payload.data;
    return publish({ title: d.payload.title || d.title, status, text, content: text, pageUrl: slug, oldSlug: slug, id: String(pageId), generatorDraftId: draftId });
  };
  const fillRows = (text, label, value, url) => {
    let out = String(text);
    const dateRe = new RegExp(`^${label} :.*$`, "m");
    const linkRe = new RegExp(`^${label}\\s*=.*$`, "m");
    if (dateRe.test(out)) out = out.replace(dateRe, `${label} : ${value}`);
    else if (/\[Section: Important Dates\]/i.test(out)) out = out.replace(/(\[Section: Important Dates\][^\n]*\n)/i, `$1${label} : ${value}\n`);
    else out += `\n\n[Section: Important Dates]\n${label} : ${value}`;
    if (linkRe.test(out)) out = out.replace(linkRe, `${label}=${url}`);
    else if (/\[Section: Important Links\]/i.test(out)) out = out.replace(/(\[Section: Important Links\][^\n]*\n)/i, `$1${label}=${url}\n`);
    else out += `\n\n[Section: Important Links]\n${label}=${url}`;
    return out;
  };
  const saveText = async (draftId, text) => {
    const d = await generatorDraftService.getDraftById(draftId);
    return generatorDraftService.saveDraft({ id: draftId, payload: { ...d.payload, data: text }, rejectRecruitmentRebind: true, audit: AUDIT });
  };
  const pageRow = (id) => one("SELECT * FROM pages WHERE id = ?", [id]);
  const eventRow = (id) => one("SELECT * FROM recruitment_events WHERE id = ?", [id]);
  const countOf = async (table, where = "1=1", params = []) => Number((await one(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params)).n);

  /* 1. direct edit of a recruitment page (API) */
  const p1Before = await pageRow(ids.p1);
  const direct = await publish({ title: "SSC CGL 2026", status: "latest job", text: `${PAGE_TEXT}\nEdited directly`, content: `${PAGE_TEXT}\nEdited directly`, pageUrl: "ssc-cgl-2026", oldSlug: "ssc-cgl-2026", id: String(ids.p1) });
  check("1. direct edit of a recruitment page is refused by the API", direct.statusCode === 409 && direct.body.code === "recruitment_page_direct_edit_blocked", direct.body && direct.body.code);
  check("1. ... and the page row is unchanged", sha((await pageRow(ids.p1)).raw_text) === sha(p1Before.raw_text));

  /* 2. non-recruitment direct edit */
  const syllabus = await publish({ title: "CGL Syllabus", status: "syllabus", text: "[Section: Short Information]\nSyllabus body text, revised by the editor.", content: "[Section: Short Information]\nSyllabus body text, revised by the editor.", pageUrl: "cgl-syllabus", oldSlug: "cgl-syllabus", id: String(ids.p3) });
  check("2. direct edit of a non-recruitment page still works", syllabus.statusCode === 200, syllabus.body && (syllabus.body.code || syllabus.body.data && syllabus.body.data.url));
  check("2. ... and its previous content was kept as a version (best-effort for non-recruitment pages)", (await countOf("page_versions", "page_id = ?", [ids.p3])) === 1);

  /* 13 / start: Combined Update Draft */
  const eventsBefore = await countOf("recruitment_events", "recruitment_id = ?", [ids.r1]);
  const started = await workspaceService.startStageUpdate({ recruitmentId: ids.r1, eventType: "admit_card", audit: AUDIT, source: "recruitment_detail" });
  const ws1 = started.workspace;
  const d1 = started.draft;
  const ev1 = await eventRow(started.recruitmentEventId);
  check("start: one workspace, one draft bound to recruitment + new event", ws1.open && Number(d1.recruitment_id) === ids.r1 && Number(d1.recruitment_event_id) === ev1.id);
  check("5/12. the new stage event starts pending; the active notification is untouched", ev1.status === "pending" && (await eventRow(ids.e1)).status === "active");
  check("start: exactly one event created", (await countOf("recruitment_events", "recruitment_id = ?", [ids.r1])) === eventsBefore + 1);
  check("14. combined draft holds the full live page and does not insert empty Admit Card rows", d1.payload.data.includes("17727 posts") && d1.payload.data.includes("General / OBC : 100/-") && !/^Admit Card :$/m.test(d1.payload.data) && !/^Admit Card =$/m.test(d1.payload.data) && d1.payload.mergeApplied === true);
  check("start: live page unchanged", sha((await pageRow(ids.p1)).raw_text) === sha(PAGE_TEXT));
  const resumed = await workspaceService.startStageUpdate({ recruitmentId: ids.r1, eventType: "admit_card", audit: AUDIT });
  check("13. starting the same stage again resumes the same update (no duplicate draft/event)", resumed.resumed && resumed.workspace.id === ws1.id && (await countOf("recruitment_events", "recruitment_id = ?", [ids.r1])) === eventsBefore + 1);
  let conflict = null;
  await workspaceService.startStageUpdate({ recruitmentId: ids.r1, eventType: "result", audit: AUDIT }).catch((e) => (conflict = e));
  check("13. another stage while one is pending → explicit conflict naming it", conflict && conflict.code === "pending_update_exists" && conflict.pendingUpdate.id === ws1.id);
  let dup = null;
  await db.query("INSERT INTO recruitment_update_workspaces (recruitment_id, event_type, status) VALUES (?, 'result', 'editing')", [ids.r1]).catch((e) => (dup = e));
  check("13. MySQL itself refuses a second open update for the recruitment (UNIQUE key)", dup && dup.code === "ER_DUP_ENTRY");

  /* 14. An empty stage date is allowed, so this draft is filled before the first publish. */

  /* 3 + 16 + 17 + 18(double): fill and publish twice concurrently */
  await saveText(d1.id, fillRows(d1.payload.data, "Admit Card", "10/11/2026", "https://ssc.gov.in/admit"));
  const filled = (await generatorDraftService.getDraftById(d1.id)).payload.data;
  const [a, b] = await Promise.all([publishDraft(d1.id, ids.p1, "ssc-cgl-2026"), publishDraft(d1.id, ids.p1, "ssc-cgl-2026")]);
  const codes = [a, b].map((r) => r.statusCode).sort();
  check("3/17. double publish of the same draft: exactly one succeeds", codes[0] === 200 && codes[1] === 409, [a.body.code || "ok", b.body.code || "ok"]);
  const p1After = await pageRow(ids.p1);
  const versions = await q("SELECT * FROM page_versions WHERE page_id = ?", [ids.p1]);
  const ws1After = await one("SELECT * FROM recruitment_update_workspaces WHERE id = ?", [ws1.id]);
  const d1After = await one("SELECT status, published_page_id FROM generator_drafts WHERE id = ?", [d1.id]);
  const rec1 = await one("SELECT lifecycle_state FROM recruitments WHERE id = ?", [ids.r1]);
  check("16. same canonical page updated with the reviewed combined content", p1After.id === ids.p1 && p1After.raw_text === filled && p1After.status === "admit card");
  check("16/17. exactly one immutable version holding the previous content", versions.length === 1 && versions[0].raw_text === PAGE_TEXT && versions[0].content_sha256 === sha(PAGE_TEXT) && Number(versions[0].version_no) === 1);
  check("16. version records previous / new stage, draft, workspace and actor", Number(versions[0].previous_event_id) === ids.e1 && Number(versions[0].replaced_by_event_id) === ev1.id && Number(versions[0].replaced_by_draft_id) === d1.id && Number(versions[0].replaced_by_workspace_id) === ws1.id && versions[0].actor === "e2e-admin");
  check("16. stage event active, page linked to it, notification kept (different stage)", (await eventRow(ev1.id)).status === "active" && Number(p1After.recruitment_event_id) === ev1.id && (await eventRow(ids.e1)).status === "active");
  check("16. workspace published with the page version; draft is published history", ws1After.status === "published" && Number(ws1After.published_page_version_id) === Number(versions[0].id) && d1After.status === "published" && Number(d1After.published_page_id) === ids.p1);
  check("16. recruitment lifecycle projection follows the event", rec1.lifecycle_state === mapEventStageToRecruitmentLifecycleState("admit_card"), rec1.lifecycle_state);
  check("16. page linkage change audited in the same transaction", (await countOf("automation_audit_log", "entity_type = 'page' AND entity_id = ? AND action = 'page.recruitment.event_change'", [ids.p1])) === 1);
  const again = await publishDraft(d1.id, ids.p1, "ssc-cgl-2026");
  check("17. replaying the publish is refused; no second version", again.statusCode === 409 && again.body.code === "draft_already_published" && (await countOf("page_versions", "page_id = ?", [ids.p1])) === 1);

  /* 18. concurrent change of the live page after an update started */
  const st2 = await workspaceService.startStageUpdate({ recruitmentId: ids.r1, eventType: "answer_key", audit: AUDIT });
  const d1Reopened = await one("SELECT status, published_page_id, recruitment_event_id, payload FROM generator_drafts WHERE id = ?", [d1.id]);
  check(
    "single draft: the next stage reopens the recruitment's draft (same Draft ID, no new draft row)",
    st2.reusedDraft === true && Number(st2.draft.id) === Number(d1.id) && (await countOf("generator_drafts", "recruitment_id = ?", [ids.r1])) === 1 && d1Reopened.status === "draft" && Number(d1Reopened.recruitment_event_id) === Number(st2.recruitmentEventId)
  );
  const d1History = JSON.parse(d1Reopened.payload).stageHistory || [];
  check(
    "single draft: the published Admit Card stage is kept in stageHistory and its update stays published history",
    d1History.length === 1 && d1History[0].outcome === "published" && Number(d1History[0].workspaceId) === ws1.id && Boolean(d1History[0].publishRecord) && (await one("SELECT status FROM recruitment_update_workspaces WHERE id = ?", [ws1.id])).status === "published"
  );
  await db.query("UPDATE pages SET raw_text = CONCAT(raw_text, '\\nChanged elsewhere') WHERE id = ?", [ids.p1]);
  await saveText(st2.draft.id, fillRows(st2.draft.payload.data, "Answer Key", "20/12/2026", "https://ssc.gov.in/key"));
  const changedText = (await pageRow(ids.p1)).raw_text;
  const stale = await publishDraft(st2.draft.id, ids.p1, "ssc-cgl-2026", "answer key");
  check("18. the page changed since the update started → explicit conflict", stale.statusCode === 409 && stale.body.code === "canonical_page_changed_since_update_started", stale.body.code);
  check("18. ... nothing overwritten, stage still pending, update still open", (await pageRow(ids.p1)).raw_text === changedText && (await eventRow(st2.recruitmentEventId)).status === "pending" && (await one("SELECT status FROM recruitment_update_workspaces WHERE id = ?", [st2.workspace.id])).status === "editing");

  /* discard */
  const discarded = await workspaceService.discardWorkspace(st2.workspace.id, { reason: "Page changed elsewhere; restart the stage", audit: AUDIT });
  check("discard: update closed, pending event cancelled, draft kept, page untouched", discarded.workspace.status === "discarded" && discarded.eventCancelled && (await eventRow(st2.recruitmentEventId)).status === "cancelled" && (await countOf("generator_drafts", "id = ?", [st2.draft.id])) === 1 && (await pageRow(ids.p1)).raw_text === changedText);
  const closedPub = await publishDraft(st2.draft.id, ids.p1, "ssc-cgl-2026", "answer key");
  check("8. the draft of a discarded update cannot be published", closedPub.statusCode === 409 && closedPub.body.code === "update_workspace_closed", closedPub.body.code);
  await db.query("UPDATE pages SET raw_text = ? WHERE id = ?", [filled, ids.p1]);

  /* 15. failure during publish keeps everything */
  const st3 = await workspaceService.startStageUpdate({ recruitmentId: ids.r1, eventType: "result", audit: AUDIT });
  await saveText(st3.draft.id, fillRows(st3.draft.payload.data, "Result", "15/01/2027", "https://ssc.gov.in/result"));
  const beforeFail = { page: sha((await pageRow(ids.p1)).raw_text), versions: await countOf("page_versions"), admit: (await eventRow(ev1.id)).status };
  failNextStage = true;
  const failed = await publishDraft(st3.draft.id, ids.p1, "ssc-cgl-2026", "result");
  check("15. a failure inside the publish rolls everything back", failed.statusCode === 500 && failed.body.code === "page_html_stage_failed", failed.body.code);
  check(
    "15. ... previous page, previous stage, no version, draft + update still open",
    sha((await pageRow(ids.p1)).raw_text) === beforeFail.page &&
      (await countOf("page_versions")) === beforeFail.versions &&
      (await eventRow(ev1.id)).status === "active" &&
      (await eventRow(st3.recruitmentEventId)).status === "pending" &&
      (await one("SELECT status FROM generator_drafts WHERE id = ?", [st3.draft.id])).status === "draft" &&
      (await one("SELECT status FROM recruitment_update_workspaces WHERE id = ?", [st3.workspace.id])).status === "editing"
  );
  const okResult = await publishDraft(st3.draft.id, ids.p1, "ssc-cgl-2026", "result");
  check("15. the same update publishes once the failure is gone", okResult.statusCode === 200 && (await eventRow(st3.recruitmentEventId)).status === "active", okResult.body.code);
  const r1Versions = await q("SELECT replaced_by_draft_id, replaced_by_workspace_id, raw_text FROM page_versions WHERE page_id = ? ORDER BY version_no", [ids.p1]);
  check(
    "single draft: the Result publish of the same draft keeps the Admit Card content as a new version",
    Number(st3.draft.id) === Number(d1.id) && r1Versions.length === 2 && r1Versions.every((v) => Number(v.replaced_by_draft_id) === Number(d1.id)) && Number(r1Versions[1].replaced_by_workspace_id) === st3.workspace.id && r1Versions[1].raw_text === filled
  );
  const r1EventNos = (await recruitmentEventService.listRecruitmentEvents({ recruitment_id: ids.r1, page: 1, limit: 50 })).data.map((e) => Number(e.event_no)).sort((a, b) => a - b);
  check("event numbering: recruitment events are numbered 1, 2, 3 … per recruitment", r1EventNos.join(",") === r1EventNos.map((_, i) => i + 1).join(","), r1EventNos);

  /* update existing stage: a second admit card supersedes the first at publish time */
  const st4 = await workspaceService.startStageUpdate({ recruitmentId: ids.r1, eventType: "admit_card", audit: AUDIT });
  check("update existing stage: old admit card stays active until publish", (await eventRow(ev1.id)).status === "active" && (await eventRow(st4.recruitmentEventId)).status === "pending");
  const reissued = st4.draft.payload.data.replace("Admit Card : 10/11/2026", "Admit Card : 12/11/2026");
  await saveText(st4.draft.id, reissued);
  const regress = await publishDraft(st4.draft.id, ids.p1, "ssc-cgl-2026", "result");
  check("no stage regression: an Admit Card after the active Result is refused", regress.statusCode === 409 && regress.body.code === "lifecycle_transition_not_allowed", regress.body.code);
  await workspaceService.discardWorkspace(st4.workspace.id, { reason: "Result already active for this recruitment", audit: AUDIT });

  /* single draft: an unregistered open draft of the recruitment is never overwritten or duplicated */
  const r2Events = await q("SELECT id, status FROM recruitment_events WHERE recruitment_id = ? ORDER BY id", [ids.r2]);
  let wipErr = null;
  await workspaceService.startStageUpdate({ recruitmentId: ids.r2, eventType: "admit_card", audit: AUDIT }).catch((e) => (wipErr = e));
  check(
    "single draft: a stage on a recruitment whose draft is unregistered work is refused (no event, no second draft)",
    wipErr && wipErr.code === "recruitment_draft_unregistered" && wipErr.recruitmentDraftId === ids.dOrphan &&
      JSON.stringify(await q("SELECT id, status FROM recruitment_events WHERE recruitment_id = ? ORDER BY id", [ids.r2])) === JSON.stringify(r2Events) &&
      (await countOf("generator_drafts", "recruitment_id = ?", [ids.r2])) === 1,
    wipErr && wipErr.code
  );
  let slotErr = null;
  await generatorDraftRepository
    .insertDraft({ title: "Second R2 draft", payload: { title: "Second R2 draft", data: "Another R2 draft body." }, recruitmentId: ids.r2, withRecruitmentLinkage: true })
    .catch((e) => (slotErr = e));
  check("single draft: the backend refuses a second draft for the recruitment", slotErr && slotErr.code === "recruitment_draft_exists" && (await countOf("generator_drafts", "recruitment_id = ?", [ids.r2])) === 1, slotErr && (slotErr.code || slotErr.message));

  /* 12. manual update: draft creation failure leaves no trace; review failure is compensated */
  const r4Events = await q("SELECT id, status FROM recruitment_events WHERE recruitment_id = ? ORDER BY id", [ids.r4]);
  const realInsert = generatorDraftRepository.insertDraft;
  generatorDraftRepository.insertDraft = async () => {
    throw new Error("simulated draft insert failure");
  };
  let muErr = null;
  await recruitmentLifecycleService.createManualRecruitmentUpdate({ recruitmentId: ids.r4, eventType: "admit_card", title: "Admit card", audit: AUDIT }).catch((e) => (muErr = e));
  generatorDraftRepository.insertDraft = realInsert;
  const r4EventsAfter = await q("SELECT id, status FROM recruitment_events WHERE recruitment_id = ? ORDER BY id", [ids.r4]);
  check("12. draft creation failure: error reported, no new event, active event untouched", muErr && JSON.stringify(r4EventsAfter) === JSON.stringify(r4Events) && (await countOf("recruitment_update_workspaces", "recruitment_id = ?", [ids.r4])) === 0);
  const realReview = recruitmentReviewService.saveReviewItem;
  recruitmentReviewService.saveReviewItem = async () => {
    throw new Error("simulated review queue failure");
  };
  let revErr = null;
  await recruitmentLifecycleService.createManualRecruitmentUpdate({ recruitmentId: ids.r4, eventType: "admit_card", title: "Admit card", audit: AUDIT }).catch((e) => (revErr = e));
  recruitmentReviewService.saveReviewItem = realReview;
  const compensated = await one("SELECT * FROM recruitment_update_workspaces WHERE recruitment_id = ? ORDER BY id DESC LIMIT 1", [ids.r4]);
  check("12. review failure: update discarded, its pending event cancelled, notification still active", revErr && compensated.status === "discarded" && (await eventRow(compensated.recruitment_event_id)).status === "cancelled" && (await eventRow(ids.e4)).status === "active");
  const mu = await recruitmentLifecycleService.createManualRecruitmentUpdate({
    recruitmentId: ids.r4,
    eventType: "admit_card",
    title: "Admit card out",
    payload: { data: "[Section: Important Dates]\nAdmit Card : 05/12/2026\n\n[Section: Important Links]\nAdmit Card=https://upsc.gov.in/admit" },
    audit: AUDIT
  });
  check("manual update: one review item + one Combined Update Draft merging the notice content", mu.review && mu.workspace && /Admit Card : 05\/12\/2026/.test(mu.draft.payload.data) && /UPSC CSE 2026 notification/.test(mu.draft.payload.data));
  check("single draft: the retried Manual Update reuses the draft of the discarded attempt", Number(mu.draft.id) === Number(compensated.draft_id) && (await countOf("generator_drafts", "recruitment_id = ?", [ids.r4])) === 1);

  /* 6 / 7 / 9 against the real database */
  const wrongRec = await publish({ title: "x title", status: "admit card", text: mu.draft.payload.data, content: mu.draft.payload.data, pageUrl: "upsc-cse-2026", oldSlug: "upsc-cse-2026", id: String(ids.p5), generatorDraftId: mu.draft.id, recruitment_id: ids.r1 });
  check("6. request naming another recruitment is refused", wrongRec.body.code === "recruitment_binding_mismatch");
  let guard = null;
  await generatorDraftRepository.updateDraftLinkage(mu.draft.id, { recruitmentId: ids.r4, recruitmentEventId: ev1.id }).catch((e) => (guard = e));
  check("7. the repository refuses storing another recruitment's event (SQL-level guard)", guard && guard.code === "recruitment_event_binding_conflict");
  const otherPage = await publish({ title: "x title", status: "admit card", text: mu.draft.payload.data, content: mu.draft.payload.data, pageUrl: "ssc-cgl-2026", oldSlug: "ssc-cgl-2026", id: String(ids.p1), generatorDraftId: mu.draft.id });
  check("9. publishing onto another recruitment's page is refused", otherPage.statusCode === 409 && ["slug_mismatch", "page_owned_by_other_recruitment"].includes(otherPage.body.code), otherPage.body.code);
  let tbErr = null;
  const tbDraft = await generatorDraftService.saveDraft({ payload: { title: "TB result draft", data: "[Section: Short Information]\nResult declared for the exam.", origin: "manual_update" } });
  await db.query("UPDATE generator_drafts SET payload = JSON_SET(payload, '$.templateExtraction', JSON_OBJECT('classification', JSON_OBJECT('family', 'RESULT'))) WHERE id = ?", [tbDraft.id]);
  await workspaceService.attachDraftToStage({ draftId: tbDraft.id, recruitmentId: ids.r3, eventType: "notification", audit: AUDIT }).catch((e) => (tbErr = e));
  check("10. a Workbench (RESULT) draft cannot be bound to another stage", tbErr && tbErr.code === "document_family_event_mismatch" && (await countOf("recruitment_events", "recruitment_id = ?", [ids.r3])) === 0, tbErr && tbErr.code);

  /* 11. draft templates stage update requires the matching event */
  const { createDraftTemplateService } = require("../server/services/draftTemplate.service");
  let dtErr = null;
  await createDraftTemplateService()
    .stageUpdate({ draftId: ids.dOrphan, stage: "ADMIT_CARD", updateText: "[Section: Important Dates]\nAdmit Card : 01/12/2026" }, { username: "e2e-admin" })
    .catch((e) => (dtErr = e));
  check("11. Draft Templates stage update without a stage event is refused", dtErr && dtErr.code === "STAGE_UPDATE_NEEDS_EVENT", dtErr && (dtErr.code || dtErr.message));

  /* event delete keeps history */
  let delErr = null;
  await recruitmentEventService.deleteRecruitmentEvent(ev1.id, AUDIT).catch((e) => (delErr = e));
  check("a stage event with update history cannot be deleted", delErr && delErr.code === "recruitment_event_has_update_history" && Boolean(await eventRow(ev1.id)));

  /* version history read + compare */
  const list = await pageVersionService.listForRecruitment(ids.r1);
  const cmp = await pageVersionService.compareVersion(list.versions[list.versions.length - 1].id, { against: "current" });
  check("version history lists the snapshots and compares with the live page", list.versions.length === 2 && cmp.identical === false && cmp.lines.some((l) => l.op === "added" && /Admit Card/.test(l.text)));

  /* 19. read-only report */
  const before = await tableChecksums();
  const report = await integrity.buildReport();
  const dry = await integrity.buildBackfillProposals();
  const after = await tableChecksums();
  check("19. report + dry run change nothing (CHECKSUM TABLE identical)", JSON.stringify(before) === JSON.stringify(after));
  check("19. report finds the seeded draft without stage and the unlinked published page", report.rows.some((r) => r.issue === "draft_missing_event_id" && r.ids.draftId === ids.dOrphan) && report.rows.some((r) => r.issue === "published_draft_missing_page_linkage" && r.ids.pageId === ids.p4));
  check("19. CSV export has every row", integrity.reportToCsv(report).trim().split("\n").length === report.rows.length + 1);
  const linkProposal = dry.proposals.find((p) => p.proposalKey === `link_page_recruitment:page:${ids.p4}`);
  const eventProposal = dry.proposals.find((p) => p.proposalKey === `bind_draft_event:draft:${ids.dOrphan}`);
  check("dry run proposes only unambiguous mappings", Boolean(linkProposal) && Boolean(eventProposal), dry.proposals.map((p) => p.proposalKey));

  /* 20. backfill */
  let off = null;
  await integrity.applyProposal({ proposalKey: linkProposal.proposalKey, expectedBefore: linkProposal.before, confirm: true, reason: "Verified page belongs to Old Board", audit: AUDIT }).catch((e) => (off = e));
  check("20. backfill without the flag is refused and changes nothing", off && off.code === "backfill_disabled" && JSON.stringify(await tableChecksums()) === JSON.stringify(after));
  process.env.RECRUITMENT_LIFECYCLE_BACKFILL_ENABLED = "true";
  let noConfirm = null;
  await integrity.applyProposal({ proposalKey: linkProposal.proposalKey, expectedBefore: linkProposal.before, confirm: false, reason: "Verified page belongs to Old Board", audit: AUDIT }).catch((e) => (noConfirm = e));
  check("20. with the flag, missing confirmation is refused", noConfirm && noConfirm.code === "backfill_confirmation_required");
  const applied = await integrity.applyProposal({ proposalKey: linkProposal.proposalKey, expectedBefore: linkProposal.before, confirm: true, reason: "Verified page belongs to Old Board", audit: AUDIT });
  const p4Linked = await pageRow(ids.p4);
  const ledger = await one("SELECT * FROM recruitment_backfill_actions WHERE id = ?", [applied.actionId]);
  check("20. an approved proposal applies with ledger (before/after) and audit row", Number(p4Linked.recruitment_id) === ids.r3 && ledger.status === "applied" && JSON.parse(ledger.before_json).recruitmentId === null && (await countOf("automation_audit_log", "action = 'backfill.link_page_recruitment' AND entity_id = ?", [ids.p4])) === 1);
  const rolled = await integrity.rollbackAction(applied.actionId, { confirm: true, reason: "Rollback rehearsal for the e2e", audit: AUDIT });
  check("20. rollback restores the before values", rolled.rolledBack && (await pageRow(ids.p4)).recruitment_id === null && (await one("SELECT status FROM recruitment_backfill_actions WHERE id = ?", [applied.actionId])).status === "rolled_back");
  delete process.env.RECRUITMENT_LIFECYCLE_BACKFILL_ENABLED;

  /* 21. immutability */
  let updErr = null;
  let delVerErr = null;
  let pubErr = null;
  await db.query("UPDATE page_versions SET raw_text = 'tampered' WHERE page_id = ?", [ids.p1]).catch((e) => (updErr = e));
  await db.query("DELETE FROM page_versions WHERE page_id = ?", [ids.p1]).catch((e) => (delVerErr = e));
  // d1 was reopened for the last (discarded) stage; dPublished is still published history.
  await db.query("UPDATE generator_drafts SET title = 'tampered' WHERE id = ?", [ids.dPublished]).catch((e) => (pubErr = e));
  check("21. page versions cannot be updated or deleted (DB triggers)", Boolean(updErr) && Boolean(delVerErr) && (await countOf("page_versions", "page_id = ?", [ids.p1])) === 2);
  check("21. a published draft cannot be changed in MySQL (trigger) or through the service", Boolean(pubErr) && (await generatorDraftService.saveDraft({ id: ids.dPublished, payload: { title: "x title", data: "changed after publish content" } }).then(() => false).catch((e) => e.code === "draft_already_published")));
  let delReopened = null;
  await generatorDraftService.deleteDraftById(d1.id).catch((e) => (delReopened = e));
  check("single draft: the recruitment's reopened draft (published before) cannot be deleted", Boolean(delReopened) && (await countOf("generator_drafts", "id = ?", [d1.id])) === 1);

  const failedChecks = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failedChecks.length}/${checks.length} checks passed`);
  return failedChecks.length ? 1 : 0;
}

main()
  .then(async (code) => {
    await db.end().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    process.exit(code);
  })
  .catch(async (err) => {
    console.error("E2E FAILED:", err && err.stack ? err.stack : err);
    await db.end().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    process.exit(1);
  });
