"use strict";

/**
 * LOCAL ONLY — recruitment publish security against a REAL server process and a REAL, ISOLATED
 * MySQL, through the real HTTP routes and the full admin middleware chain (JWT login, CSRF,
 * origin check, rate limits, normalizeGeneratorBody, Joi, validatePage). Not a Jest test.
 *
 * Needs: an isolated MySQL (127.0.0.1, port ≠ 3306, database ssi_iso_rem_*) seeded by the
 * remediation seed script, and the app server started on it from a TEMP sandbox (generated HTML
 * and stores inside the sandbox). Forged / stale states are produced by direct UPDATEs in that
 * isolated database only.
 *
 *   SSI_ALLOW_ISOLATED_MYSQL_TEST=1 ISO_BASE=http://127.0.0.1:3102 ISO_DB_PORT=3318 \
 *     ISO_DB_NAME=ssi_iso_rem_http ISO_ADMIN_USER=isoadmin ISO_ADMIN_PASS=... ISO_JOBS_DIR=<sandbox>/generated/jobs \
 *     node tests/recruitmentPublishSecurity.httpIsolatedDb.local.js
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mysql = require("mysql2/promise");
const { normalizeGeneratorPageContent } = require("../generator/lib/normalizeGeneratorInput");

const BASE = String(process.env.ISO_BASE || "");
const DB_PORT = Number(process.env.ISO_DB_PORT || 0);
const DB_NAME = String(process.env.ISO_DB_NAME || "");
const JOBS_DIR = String(process.env.ISO_JOBS_DIR || "");
if (process.env.SSI_ALLOW_ISOLATED_MYSQL_TEST !== "1") {
  console.error("refusing: set SSI_ALLOW_ISOLATED_MYSQL_TEST=1");
  process.exit(2);
}
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(BASE) || /:3000$/.test(BASE) || !DB_PORT || DB_PORT === 3306 || !/^ssi_iso_rem_[a-z0-9_]+$/.test(DB_NAME) || !/ssi-rem-server/i.test(JOBS_DIR)) {
  console.error("refusing: isolated server / database / sandbox only");
  process.exit(2);
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
}
const sha = (t) => crypto.createHash("sha256").update(String(t == null ? "" : t), "utf8").digest("hex");

/* ------------------------------- HTTP client ------------------------------- */
const jar = new Map();
function storeCookies(res) {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean);
  for (const c of list) {
    const [pair] = String(c).split(";");
    const i = pair.indexOf("=");
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
let csrfToken = "";
async function http(method, url, body) {
  const headers = { Origin: BASE, Cookie: cookieHeader(), Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET") headers["X-CSRF-Token"] = csrfToken;
  const res = await fetch(`${BASE}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  storeCookies(res);
  let data;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, body: data || {} };
}
async function login() {
  const res = await fetch(`${BASE}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE },
    body: JSON.stringify({ username: process.env.ISO_ADMIN_USER, password: process.env.ISO_ADMIN_PASS })
  });
  storeCookies(res);
  const t = await http("GET", "/api/admin/csrf-token");
  csrfToken = t.body.csrfToken || "";
  return res.status;
}

/* ------------------------------- DB helpers -------------------------------- */
let db;
const q = async (sql, p) => (await db.query(sql, p))[0];
const one = async (sql, p) => (await q(sql, p))[0] || null;
async function stateOf(rid) {
  return {
    pages: await q("SELECT id, slug, title, status, recruitment_id, recruitment_event_id, SHA2(raw_text, 256) AS sha FROM pages WHERE recruitment_id = ? OR id IN (SELECT published_page_id FROM generator_drafts WHERE recruitment_id = ?) ORDER BY id", [rid, rid]),
    events: await q("SELECT id, event_type, status FROM recruitment_events WHERE recruitment_id = ? ORDER BY id", [rid]),
    workspaces: await q("SELECT id, status, draft_id, recruitment_event_id FROM recruitment_update_workspaces WHERE recruitment_id = ? ORDER BY id", [rid]),
    versions: await q("SELECT id, page_id, version_no FROM page_versions WHERE recruitment_id = ? ORDER BY id", [rid]),
    drafts: await q("SELECT id, status, recruitment_id, recruitment_event_id FROM generator_drafts WHERE recruitment_id = ? ORDER BY id", [rid])
  };
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ------------------------------ publish helpers ---------------------------- */
async function draftOf(id) {
  const r = await http("GET", `/api/admin/generator-drafts/${id}`);
  return r.body && r.body.data ? r.body.data : null;
}
function publishBody(draft, page, text, extra = {}) {
  const p = draft.payload || {};
  return {
    title: p.title || draft.title,
    status: p.status || "latest job",
    category: p.category || "",
    post_name: p.post_name || "",
    total_posts: p.total_posts || "",
    advertisement_no: p.advertisement_no || "",
    content: text,
    text,
    pageUrl: page.slug,
    oldSlug: page.slug,
    id: String(page.id),
    generatorDraftId: draft.id,
    smallBoxSlot: "",
    badges: [],
    ...extra
  };
}
const publish = (body) => http("POST", "/api/admin/pages", body);
const startStage = (rid, eventType) => http("POST", `/api/admin/recruitments/${rid}/update-workspaces`, { event_type: eventType });
const fillStage = (text, label, { date, url } = {}) => {
  let out = text;
  if (date !== undefined) out = out.replace(new RegExp(`^${label} :$`, "m"), `${label} : ${date}`);
  if (url !== undefined) out = out.replace(new RegExp(`^${label} =$`, "m"), `${label}=${url}`);
  return out;
};
const codesOf = (r) => (r.body.blocks || []).map((b) => `${b.code}:${b.label}`).sort().join(",");

async function main() {
  db = await mysql.createConnection({ host: "127.0.0.1", port: DB_PORT, user: "root", password: "", database: DB_NAME });
  const [[srv]] = await db.query("SELECT @@port AS port, DATABASE() AS db");
  check("environment: isolated MySQL + database", Number(srv.port) === DB_PORT && srv.db === DB_NAME, srv);
  check("environment: admin login through the real auth route", (await login()) === 200 && Boolean(csrfToken));
  const unauth = await fetch(`${BASE}/api/admin/pages`, { method: "POST", headers: { "Content-Type": "application/json", Origin: BASE }, body: "{}" });
  check("middleware: unauthenticated publish is refused", unauth.status === 401 || unauth.status === 403, unauth.status);

  const P1 = await one("SELECT id, slug, title FROM pages WHERE slug = 'iso-rem-ssc-cgl-2026'");
  const P2 = await one("SELECT id, slug, title FROM pages WHERE slug = 'iso-rem-upsc-ese-2026'");
  const P3 = await one("SELECT id, slug, title FROM pages WHERE slug = 'iso-rem-board-clerk-2026'");

  /* ============ P0-1: empty stage fields never publish (Admit Card on R1) ============ */
  const s1 = await startStage(1, "admit_card");
  check("P0-1 setup: Add Stage → Admit Card creates a Combined Update Draft", [200, 201].includes(s1.status) && s1.body.data && s1.body.data.workspace, s1.status);
  const ws1 = s1.body.data.workspace;
  const d1 = await draftOf(ws1.draftId);
  const base = String(d1.payload.data);
  check("P0-1 setup: combined draft has the empty 'Admit Card :' rows", /^Admit Card :$/m.test(base) && /^Admit Card =$/m.test(base));

  const r1Before = await stateOf(1);
  const LINK = "https://ssc.gov.in/admit-card-2026";
  const cases = [
    ["'Admit Card :' (empty date row)", fillStage(base, "Admit Card", { url: LINK }), "combined_update_placeholders", "placeholder_row:Admit Card"],
    ["'Admit Card:' (normalizer form)", fillStage(base, "Admit Card", { url: LINK }).replace("Admit Card :", "Admit Card:"), "combined_update_placeholders", "placeholder_row:Admit Card"],
    ["whitespace-only date", fillStage(base, "Admit Card", { url: LINK }).replace(/^Admit Card :$/m, "Admit Card :    \u00A0  "), "combined_update_placeholders", "placeholder_row:Admit Card"],
    ["date valid, link row empty", fillStage(base, "Admit Card", { date: "20/11/2026" }), "combined_update_placeholders", "placeholder_link:Admit Card"],
    ["date empty, link valid", fillStage(base, "Admit Card", { url: LINK }), "combined_update_placeholders", "placeholder_row:Admit Card"],
    ["date row deleted, link valid", fillStage(base, "Admit Card", { url: LINK }).replace(/\nAdmit Card :$/m, ""), "stage_required_field_missing", "stage_date_missing:Admit Card"]
  ];
  for (const [label, text, code, blocks] of cases) {
    const r = await publish(publishBody(d1, P1, text));
    check(`P0-1 HTTP: ${label} → 409 ${code}`, r.status === 409 && r.body.code === code && codesOf(r) === blocks, { status: r.status, code: r.body.code, blocks: codesOf(r) });
    const pre = await publish(publishBody(d1, P1, normalizeGeneratorPageContent(text)));
    check(`P0-1 HTTP: ${label}, pre-normalized by the client → identical result`, pre.status === r.status && pre.body.code === r.body.code && codesOf(pre) === codesOf(r), { status: pre.status, code: pre.body.code });
  }
  check("P0-1 DB: none of the refused publishes changed page / events / workspace / versions", same(await stateOf(1), r1Before));

  // Readiness on the saved (empty-row) draft, then on a saved complete draft.
  const rdEmpty = await http("GET", `/api/admin/generator-drafts/${d1.id}/publish-readiness`);
  const stageEmpty = (rdEmpty.body.data.checks || []).find((c) => c.id === "stage_content");
  check("P0-3 readiness: empty date row → overall blocked, stage_content BLOCKED", rdEmpty.body.data.overall === "blocked" && stageEmpty && stageEmpty.state === "blocked", { overall: rdEmpty.body.data.overall, stage: stageEmpty && stageEmpty.state });
  const valid = fillStage(base, "Admit Card", { date: "20/11/2026", url: LINK });
  const saved = await http("POST", "/api/admin/generator-drafts", { id: d1.id, payload: { ...d1.payload, data: valid } });
  check("P0-3 setup: complete content saved to the draft", saved.status === 200, saved.status);
  const rdOk = await http("GET", `/api/admin/generator-drafts/${d1.id}/publish-readiness`);
  const openGates = (rdOk.body.data.checks || []).filter((c) => !["pass", "not_applicable"].includes(c.state)).map((c) => `${c.id}:${c.state}`);
  check("P0-3 readiness: valid combined update → no blocking gate (ready_by_checked_gates), never an authorization", rdOk.body.data.overall === "ready_by_checked_gates" && rdOk.body.data.publishAuthorization === false, { overall: rdOk.body.data.overall, openGates });
  const changed = await publish(publishBody(await draftOf(d1.id), P1, fillStage(base, "Admit Card", { url: LINK })));
  check("P0-3 HTTP: after readiness PASS, invalid submitted content is validated again and refused", changed.status === 409 && changed.body.code === "combined_update_placeholders", changed.body.code);
  check("P0-3 DB: still nothing written", same(await stateOf(1), r1Before));

  // Valid publish.
  const pageBefore = await one("SELECT title, raw_text FROM pages WHERE id = ?", [P1.id]);
  const ok1 = await publish(publishBody(await draftOf(d1.id), P1, valid, { title: "ISO-REM some other draft title" }));
  check("P0-1 HTTP: valid date + valid link → 200", ok1.status === 200, { status: ok1.status, code: ok1.body.code, message: ok1.body.message });
  const fin = ok1.body.data || {};
  check(
    "repairNeeded: a complete publish reports repairNeeded=false; lifecycle applied in the transaction",
    ok1.body.repairNeeded === false && fin.atomicFinalize && fin.atomicFinalize.ok === true && fin.lifecycleTransaction && fin.lifecycleTransaction.applied === true && fin.lifecycleTransaction.workspacePublished === true,
    { repairNeeded: ok1.body.repairNeeded, finalize: fin.atomicFinalize, tx: fin.lifecycleTransaction && { applied: fin.lifecycleTransaction.applied, ws: fin.lifecycleTransaction.workspacePublished } }
  );
  const p1After = await one("SELECT title, raw_text, status, recruitment_event_id FROM pages WHERE id = ?", [P1.id]);
  check("P1 exact preservation: published raw_text equals the submitted / previewed text byte for byte", p1After.raw_text === valid, { sha: sha(p1After.raw_text).slice(0, 12), want: sha(valid).slice(0, 12) });
  check("P1 exact preservation: untouched lines / labels not title-cased ('Group B and C', 'PwD', 'Label :')", /Group B and C posts \(PwD candidates eligible\)/.test(p1After.raw_text) && /General \/ OBC \/ EWS : 100\/-/.test(p1After.raw_text));
  check("P1 canonical title kept (draft title ignored without an authorized title change)", p1After.title === pageBefore.title, p1After.title);
  const ev1 = await one("SELECT status FROM recruitment_events WHERE id = ?", [ws1.recruitmentEventId]);
  const w1 = await one("SELECT status, published_page_version_id FROM recruitment_update_workspaces WHERE id = ?", [ws1.id]);
  const v1 = await one("SELECT version_no, previous_event_type, replaced_by_event_type, replaced_by_workspace_id, title FROM page_versions WHERE page_id = ? ORDER BY id DESC LIMIT 1", [P1.id]);
  check("workflow: Admit Card event active, workspace published, page linked to the stage", ev1.status === "active" && w1.status === "published" && Number(p1After.recruitment_event_id) === ws1.recruitmentEventId);
  check("P1 version history: previous_event_type recorded ('notification' → 'admit_card')", v1 && v1.previous_event_type === "notification" && v1.replaced_by_event_type === "admit_card" && Number(v1.replaced_by_workspace_id) === ws1.id, v1);
  const replay = await publish(publishBody(await draftOf(d1.id), P1, valid));
  check("P0-2 HTTP: published workspace / draft replay → 409", replay.status === 409 && replay.body.code === "draft_already_published", replay.body.code);

  /* ============ Notification → Admit Card → Answer Key → Result on R1 ============ */
  for (const [type, label, date, url] of [
    ["answer_key", "Answer Key", "05/12/2026", "https://ssc.gov.in/answer-key-2026"],
    ["result", "Result", "20/12/2026", "https://ssc.gov.in/result-2026"]
  ]) {
    const st = await startStage(1, type);
    const ws = st.body.data.workspace;
    const d = await draftOf(ws.draftId);
    const t = String(d.payload.data);
    check(`workflow ${label}: draft loads the previous published stage (Admit Card row filled)`, /Admit Card : 20\/11\/2026/.test(t) && new RegExp(`^${label} :$`, "m").test(t));
    const empty = await publish(publishBody(d, P1, fillStage(t, label, { url })));
    check(`workflow ${label}: empty ${label} date refused`, empty.status === 409, empty.body.code);
    const filled = fillStage(t, label, { date, url });
    const ok = await publish(publishBody(d, P1, filled));
    const v = await one("SELECT version_no, previous_event_type, replaced_by_event_type FROM page_versions WHERE page_id = ? ORDER BY id DESC LIMIT 1", [P1.id]);
    check(`workflow ${label}: published; version records the previous stage`, ok.status === 200 && v && v.replaced_by_event_type === type, { status: ok.status, code: ok.body.code, v });
  }
  const versions = await q("SELECT version_no, previous_event_type, replaced_by_event_type FROM page_versions WHERE page_id = ? ORDER BY version_no", [P1.id]);
  check(
    "version history: v1..v3 chain notification → admit_card → answer_key → result",
    versions.map((v) => `${v.previous_event_type}>${v.replaced_by_event_type}`).join(" | ") === "notification>admit_card | admit_card>answer_key | answer_key>result",
    versions
  );
  const vh = await http("GET", "/api/admin/recruitments/1/page-versions");
  check("version history API lists the versions", vh.status === 200, vh.status);
  const anyVersion = await one("SELECT id FROM page_versions WHERE page_id = ? ORDER BY id LIMIT 1", [P1.id]);
  const cmp = await http("GET", `/api/admin/page-versions/${anyVersion.id}/compare?against=current`);
  check("version history compare against the live page works", cmp.status === 200, cmp.status);

  /* ============ P0-2: Draft Binding side-door (exact reproduction on R3) ============ */
  const r3Before = await stateOf(3);
  const resultEvent = await one("SELECT id FROM recruitment_events WHERE recruitment_id = 3 AND event_type = 'result' AND status = 'active'");
  const attachActive = await http("POST", "/api/admin/recruitments/3/draft-binding/attach", { draft_id: 1, recruitment_event_id: resultEvent.id });
  check("P0-2: the Draft Binding side door is removed (attach → 404)", attachActive.status === 404, { status: attachActive.status, code: attachActive.body.code });
  // Legacy binding without a stage (as written by the removed Draft Binding attach).
  await q("UPDATE generator_drafts SET recruitment_id = 3, recruitment_event_id = NULL WHERE id = 1");
  const dUnbound = await draftOf(1);
  const pubNoEvent = await publish(publishBody(dUnbound, P3, String(dUnbound.payload.data), { status: "result" }));
  check("P0-2: attached draft without event → Manual Publish refused", pubNoEvent.status === 409, pubNoEvent.body.code);
  // Pre-fix state (binding written before this fix): draft bound to the active Result event, no workspace.
  await q("UPDATE generator_drafts SET recruitment_id = 3, recruitment_event_id = ? WHERE id = 1", [resultEvent.id]);
  const bypass = await publish(publishBody(await draftOf(1), P3, String(dUnbound.payload.data), { status: "result" }));
  check("P0-2 repro: unbound draft + binding + active Result event + Manual Publish → refused (was 200)", bypass.status === 409 && bypass.body.code === "update_workspace_required", { status: bypass.status, code: bypass.body.code });
  const bypassIds = await publish(publishBody(await draftOf(1), P3, String(dUnbound.payload.data), { status: "result", recruitment_id: 3, recruitment_event_id: resultEvent.id }));
  check("P0-2 repro: same with recruitment / event ids in the request → refused", bypassIds.status === 409 && bypassIds.body.code === "update_workspace_required", bypassIds.body.code);
  const regAct = await http("POST", "/api/admin/generator-drafts/1/attach-stage", { recruitment_id: 3, event_type: "result" });
  check("P0-2: 'register as update' refuses a draft bound to an ACTIVE event", regAct.status === 409 && regAct.body.code === "draft_already_bound_to_event", regAct.body.code);
  const r3Mid = await stateOf(3);
  check("P0-2 DB: page p3, events and versions unchanged by the bypass attempts", same(r3Mid.pages, r3Before.pages) && same(r3Mid.events, r3Before.events) && same(r3Mid.versions, r3Before.versions));

  // Integrity report detects the workspace-less bound draft.
  const rep = await http("GET", "/api/admin/recruitment-integrity/report");
  const repRows = (rep.body.data && rep.body.data.rows) || [];
  check("P0-2 integrity: report lists the recruitment-bound draft without workspace", repRows.some((r) => r.issue === "recruitment_draft_without_workspace" && r.ids && r.ids.draftId === 1), repRows.map((r) => r.issue));

  // Legitimate path: detach the event, raw-CRUD a pending event (audited), bind it, register → workspace.
  await q("UPDATE generator_drafts SET recruitment_event_id = NULL WHERE id = 1");
  const crudActive = await http("POST", "/api/admin/recruitments/3/events", { event_type: "final_result", status: "active", reason: "ISO-REM raw CRUD activation attempt" });
  check("P1 event CRUD: an event status in the request is refused (status is set only by the workflow) → 400", crudActive.status === 400, { status: crudActive.status, code: crudActive.body.code });
  const crudNoReason = await http("POST", "/api/admin/recruitments/3/events", { event_type: "final_result" });
  check("P1 event CRUD: create without a reason → 409", crudNoReason.status === 409 && crudNoReason.body.code === "association_reason_required", crudNoReason.body.code);
  const crudOk = await http("POST", "/api/admin/recruitments/3/events", { event_type: "final_result", sequence_order: 70, reason: "ISO-REM final result notice expected" });
  const newEv = crudOk.body.data;
  check("P1 event CRUD: create with reason → pending + audit row", crudOk.status === 201 && newEv.status === "pending", crudOk.status);
  const evAudit = await one("SELECT detail_json FROM automation_audit_log WHERE action = 'recruitment_event.create' AND entity_id = ? ORDER BY id DESC LIMIT 1", [newEv.id]);
  const evDetail = evAudit ? (typeof evAudit.detail_json === "string" ? JSON.parse(evAudit.detail_json) : evAudit.detail_json) : null;
  check("P1 event CRUD: audit row has the reason and the created state", evDetail && evDetail.reason === "ISO-REM final result notice expected" && evDetail.next && evDetail.next.status === "pending", evDetail);
  const rejAudit = await one("SELECT COUNT(*) AS n FROM automation_audit_log WHERE event_type = 'association_change_rejected' AND action = 'recruitment_event.create'");
  check("P1 event CRUD: refused attempts are audited as rejected changes", Number(rejAudit.n) >= 1, rejAudit);
  const putActive = await http("PUT", `/api/admin/recruitment-events/${newEv.id}`, { status: "active", reason: "ISO-REM try to activate it directly" });
  check("P1 event CRUD: update with a status (pending → active) → 400, event still pending", putActive.status === 400 && (await one("SELECT status FROM recruitment_events WHERE id = ?", [newEv.id])).status === "pending", { status: putActive.status, code: putActive.body.code });
  const putHist = await http("PUT", `/api/admin/recruitment-events/${resultEvent.id}`, { event_type: "answer_key", reason: "ISO-REM retype published stage" });
  check("P1 event CRUD: type change of an event with publish history → 409", putHist.status === 409 && putHist.body.code === "recruitment_event_has_publish_history", putHist.body.code);
  const putHist2 = await http("PUT", `/api/admin/recruitment-events/${ws1.recruitmentEventId}`, { status: "cancelled", reason: "ISO-REM cancel a published stage" });
  check("P1 event CRUD: status change of a published stage event → 400 (no status field)", putHist2.status === 400, { status: putHist2.status, code: putHist2.body.code });

  const bindPending = await http("POST", "/api/admin/recruitments/3/draft-binding/replace", { draft_id: 1, recruitment_event_id: newEv.id });
  check("P0-2: Draft Binding replace route is removed → 404", bindPending.status === 404, bindPending.status);
  // Legacy binding to a pending, unclaimed event (no workspace yet).
  await q("UPDATE generator_drafts SET recruitment_event_id = ? WHERE id = 1", [newEv.id]);
  const pubPending = await publish(publishBody(await draftOf(1), P3, String(dUnbound.payload.data), { status: "result" }));
  check("P0-2: binding a pending event still gives no publish permission → 409", pubPending.status === 409 && pubPending.body.code === "update_workspace_required", pubPending.body.code);
  const reg = await http("POST", "/api/admin/generator-drafts/1/attach-stage", { recruitment_id: 3, event_type: "final_result" });
  check("P0-2: 'register as update' adopts the pending event into a server-created workspace", reg.status === 200 && reg.body.data && reg.body.data.workspace && reg.body.data.workspace.recruitmentEventId === newEv.id, { status: reg.status, code: reg.body.code });
  const ws3 = reg.body.data.workspace;
  const dupStage = await startStage(3, "answer_key");
  check("P0-2: duplicate pending update for the recruitment → 409", dupStage.status === 409 && dupStage.body.code === "pending_update_exists", dupStage.body.code);
  const dupAttach = await http("POST", "/api/admin/generator-drafts/2/attach-stage", { recruitment_id: 3, event_type: "answer_key" });
  check("P0-2: second draft bound to the same recruitment while one update is open → 409", dupAttach.status === 409 && dupAttach.body.code === "pending_update_exists", dupAttach.body.code);
  const forged = await publish(publishBody(await draftOf(1), P3, `${String(dUnbound.payload.data)}\nFinal Result : 01/01/2027`, { status: "result", updateWorkspaceId: ws1.id }));
  check("P0-2: forged / wrong workspace id in the request → 409", forged.status === 409 && forged.body.code === "update_workspace_mismatch", forged.body.code);
  const deltaText = "[Section: Important Dates]\nFinal Result : 10/01/2027\n\n[Section: Important Links]\nFinal Result=https://board.gov.in/final.pdf";
  const okDelta = await publish(publishBody(await draftOf(1), P3, deltaText, { status: "result", title: "ISO-REM delta draft title must not rename" }));
  const p3After = await one("SELECT title, raw_text FROM pages WHERE id = ?", [P3.id]);
  check("P0-2: valid workspace + linked draft + event → allowed (200)", okDelta.status === 200, { status: okDelta.status, code: okDelta.body.code, msg: okDelta.body.message });
  check("P1 Workbench delta: canonical title unchanged by the delta draft title", p3After.title === P3.title, p3After.title);
  check("P1 Workbench delta: junk draft content of the old binding never reached the page", !/junk short information/.test(p3After.raw_text));
  const ws3Row = await one("SELECT status FROM recruitment_update_workspaces WHERE id = ?", [ws3.id]);
  const newEvRow = await one("SELECT status FROM recruitment_events WHERE id = ?", [newEv.id]);
  check("P1 event activation only through the validated publish: event active after publish, workspace published", newEvRow.status === "active" && ws3Row.status === "published");

  /* ============ P0-2: workspace mismatch / discarded / stale (R2) ============ */
  const s2 = await startStage(2, "admit_card");
  const ws2 = s2.body.data.workspace;
  const d2 = await draftOf(ws2.draftId);
  const v2 = fillStage(String(d2.payload.data), "Admit Card", { date: "25/11/2026", url: "https://upsc.gov.in/admit" });
  // Workspace of another recruitment (row tampered in the isolated DB).
  await q("UPDATE recruitment_update_workspaces SET recruitment_id = 3 WHERE id = ?", [ws2.id]);
  const other = await publish(publishBody(d2, P2, v2));
  check("P0-2: workspace that belongs to another recruitment → 409", other.status === 409 && other.body.code === "update_workspace_binding_mismatch", other.body.code);
  await q("UPDATE recruitment_update_workspaces SET recruitment_id = 2 WHERE id = ?", [ws2.id]);
  // Workspace draft mismatch: another draft bound (in the DB) to this workspace's event.
  const hijack = await http("POST", "/api/admin/recruitments/2/draft-binding/attach", { draft_id: 2, recruitment_event_id: ws2.recruitmentEventId });
  check("P0-2: Draft Binding attach route is removed → 404 (an update's event cannot be handed out)", hijack.status === 404, hijack.status);
  await q("UPDATE generator_drafts SET recruitment_id = 2, recruitment_event_id = ? WHERE id = 2", [ws2.recruitmentEventId]);
  const mismatch = await publish(publishBody(await draftOf(2), P2, v2, { status: "admit card" }));
  check("P0-2: workspace / draft mismatch (other draft on the update's event) → 409", mismatch.status === 409 && mismatch.body.code === "update_workspace_draft_mismatch", mismatch.body.code);
  await q("UPDATE generator_drafts SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id = 2");
  // Repository-level guard: the update's draft keeps its binding.
  const detach = await http("POST", "/api/admin/recruitments/2/draft-binding/detach", { draft_id: ws2.draftId });
  const updDraft = await one("SELECT recruitment_id FROM generator_drafts WHERE id = ?", [ws2.draftId]);
  check("P0-2: Draft Binding detach route is removed → 404; the update's draft keeps its binding", detach.status === 404 && Number(updDraft.recruitment_id) === 2, { status: detach.status, updDraft });
  const delOpen = await http("DELETE", `/api/admin/generator-drafts/${ws2.draftId}`);
  check("P1 drafts: the draft of an open update is never deleted → 409", delOpen.status === 409, delOpen.status);
  // Stale base page.
  const p2Raw = (await one("SELECT raw_text FROM pages WHERE id = ?", [P2.id])).raw_text;
  await q("UPDATE pages SET raw_text = CONCAT(raw_text, '\\nISO-REM concurrent change') WHERE id = ?", [P2.id]);
  const stale = await publish(publishBody(d2, P2, v2));
  check("P0-2: stale base page → 409", stale.status === 409 && stale.body.code === "canonical_page_changed_since_update_started", stale.body.code);
  await q("UPDATE pages SET raw_text = ? WHERE id = ?", [p2Raw, P2.id]);
  // Discarded workspace.
  const disc = await http("POST", `/api/admin/update-workspaces/${ws2.id}/discard`, { reason: "ISO-REM discard test update" });
  check("setup: discard the pending update", disc.status === 200, disc.status);
  const afterDiscard = await publish(publishBody(d2, P2, v2));
  check("P0-2: discarded workspace → 409", afterDiscard.status === 409 && afterDiscard.body.code === "update_workspace_closed", afterDiscard.body.code);
  // Published workspace replay with another draft on its event.
  await q("UPDATE generator_drafts SET recruitment_id = 1, recruitment_event_id = ? WHERE id = 2", [ws1.recruitmentEventId]);
  const replay2 = await publish(publishBody(await draftOf(2), P1, valid, { status: "admit card" }));
  check("P0-2: replay through another draft bound to a published update's event → 409", replay2.status === 409 && ["update_workspace_draft_mismatch", "other_pending_update_exists", "lifecycle_transition_not_allowed"].includes(replay2.body.code), replay2.body.code);
  await q("UPDATE generator_drafts SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id = 2");

  /* ============ Non-recruitment workflows preserved ============ */
  const P4 = await one("SELECT id, slug, title, raw_text FROM pages WHERE slug = 'iso-rem-cgl-syllabus'");
  const p4Text = `${P4.raw_text}\nnew line about the exam pattern`;
  const direct = await publish({ title: P4.title, status: "syllabus", content: p4Text, text: p4Text, pageUrl: P4.slug, oldSlug: P4.slug, id: String(P4.id), badges: [], smallBoxSlot: "" });
  const p4After = await one("SELECT title, raw_text FROM pages WHERE id = ?", [P4.id]);
  check("non-recruitment direct edit still works", direct.status === 200, direct.body.code);
  check("P1 normalizer: untouched lines and the title kept as stored; only the new line normalized", p4After.title === P4.title && p4After.raw_text.startsWith(P4.raw_text) && p4After.raw_text !== p4Text, { title: p4After.title });
  const newDraft = await http("POST", "/api/admin/generator-drafts", { payload: { title: "ISO-REM standalone syllabus page", data: "[Section: Short Information]\nISO-REM standalone page body text for a syllabus." } });
  const nd = newDraft.body.data;
  const newPage = await publish({ title: "ISO-REM standalone syllabus page", status: "syllabus", content: nd.payload.data, text: nd.payload.data, pageUrl: "iso-rem-standalone-syllabus", generatorDraftId: nd.id, badges: [], smallBoxSlot: "" });
  check("non-recruitment draft → new page publish still works (no workspace needed)", newPage.status === 200, { status: newPage.status, code: newPage.body.code });
  const directRec = await publish({ title: P1.title, status: "result", content: valid, text: valid, pageUrl: P1.slug, oldSlug: P1.slug, id: String(P1.id), badges: [], smallBoxSlot: "" });
  check("direct edit of a recruitment page still refused", directRec.status === 409 && directRec.body.code === "recruitment_page_direct_edit_blocked", directRec.body.code);

  /* ============ Draft quota (discarded drafts, concurrency) ============ */
  const list = await http("GET", "/api/admin/generator-drafts");
  const counted = list.body.data && list.body.data.draftCount;
  const rawOpen = Number((await one("SELECT COUNT(*) AS n FROM generator_drafts WHERE status = 'draft'")).n);
  check("P1 quota: the discarded update's draft is kept but not counted in the 20-draft limit", counted === rawOpen - 1 && (await one("SELECT status FROM generator_drafts WHERE id = ?", [ws2.draftId])).status === "draft", { counted, rawOpen });
  const fillerIds = [];
  for (let i = counted; i < 19; i += 1) {
    const r = await http("POST", "/api/admin/generator-drafts", { payload: { title: `ISO-REM quota filler ${i}`, data: "[Section: Short Information]\nISO-REM quota filler draft body text." } });
    if (r.body.data) fillerIds.push(r.body.data.id);
  }
  const burst = await Promise.all(
    [1, 2, 3, 4].map((n) => http("POST", "/api/admin/generator-drafts", { payload: { title: `ISO-REM concurrent ${n}`, data: "[Section: Short Information]\nISO-REM concurrent draft body text here." } }))
  );
  const created = burst.filter((r) => r.status === 200);
  for (const r of created) fillerIds.push(r.body.data.id);
  const countedNow = Number((await one("SELECT COUNT(*) AS n FROM generator_drafts WHERE status = 'draft'")).n) - 1;
  check("P1 quota: 4 concurrent creates at 19/20 → exactly one succeeds; the limit is never exceeded", created.length === 1 && countedNow === 20 && burst.every((r) => r.status === 200 || r.status === 409), { statuses: burst.map((r) => r.status), countedNow });
  for (const id of fillerIds) await http("DELETE", `/api/admin/generator-drafts/${id}`);

  /* ============ HTML recovery (sandbox file) ============ */
  const jobFile = path.join(JOBS_DIR, `${P1.slug}.html`);
  const goodHtml = fs.readFileSync(jobFile, "utf8");
  fs.writeFileSync(jobFile, "<html>ISO-REM stale file</html>");
  const st1 = await http("GET", `/api/admin/pages/${P1.slug}/html-status`);
  check("HTML recovery: stale file detected", st1.body.data && st1.body.data.state === "html_stale" && st1.body.data.recoveryNeeded === true, st1.body.data && st1.body.data.state);
  const noConfirm = await http("POST", `/api/admin/pages/${P1.slug}/html-recovery`, {});
  check("HTML recovery: without confirm → refused", noConfirm.status === 400, noConfirm.status);
  const wrongSha = await http("POST", `/api/admin/pages/${P1.slug}/html-recovery`, { confirm: true, expectedContentSha256: "0".repeat(64) });
  check("HTML recovery: pinned to another version → 409", wrongSha.status === 409 && wrongSha.body.code === "page_version_changed", wrongSha.body.code);
  const rec = await http("POST", `/api/admin/pages/${P1.slug}/html-recovery`, { confirm: true, expectedContentSha256: st1.body.data.expectedContentSha256 });
  check("HTML recovery: confirm → recovered, in sync, file restored", rec.status === 200 && rec.body.data.recovered === true && rec.body.data.state === "in_sync" && fs.readFileSync(jobFile, "utf8") === goodHtml, rec.body.data && rec.body.data.state);

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  fs.writeFileSync(path.join(process.env.ISO_EVIDENCE_DIR || ".", "http-isolated-results.json"), JSON.stringify(checks, null, 1));
  await db.end();
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (e) => {
  console.error("HARNESS ERROR", e && e.stack ? e.stack : e);
  if (db) await db.end().catch(() => {});
  process.exit(1);
});
