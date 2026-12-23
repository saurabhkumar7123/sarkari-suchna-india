"use strict";

/**
 * LOCAL ONLY — Rule A (delta update stage date), Rule B (no Draft Binding side door) and Event
 * History safety (delete / sequence_order) against a REAL server process and a REAL, ISOLATED MySQL,
 * through the real HTTP routes and the full admin middleware chain. Not a Jest test.
 *
 * Needs: an isolated MySQL (127.0.0.1, port ≠ 3306, database ssi_iso_rem_evh*) seeded with the
 * ISO-EVH fixtures, and the app server started on it from a TEMP sandbox. The harness process also
 * opens the same isolated database to read state and to call the repository directly.
 *
 *   SSI_ALLOW_ISOLATED_MYSQL_TEST=1 ISO_BASE=http://127.0.0.1:3102 DB_HOST=127.0.0.1 DB_PORT=3318 \
 *     DB_NAME=ssi_iso_rem_evh ISO_ADMIN_USER=... ISO_ADMIN_PASS=... ISO_SANDBOX=<TEMP>/ssi-evh-server \
 *     node tests/eventHistorySafety.httpIsolatedDb.local.js
 */

const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");

const BASE = String(process.env.ISO_BASE || "");
const DB_PORT = Number(process.env.DB_PORT || 0);
const DB_NAME = String(process.env.DB_NAME || "");
const SANDBOX = String(process.env.ISO_SANDBOX || "");
if (process.env.SSI_ALLOW_ISOLATED_MYSQL_TEST !== "1") {
  console.error("refusing: set SSI_ALLOW_ISOLATED_MYSQL_TEST=1");
  process.exit(2);
}
if (
  !/^http:\/\/127\.0\.0\.1:\d+$/.test(BASE) ||
  /:3000$/.test(BASE) ||
  process.env.DB_HOST !== "127.0.0.1" ||
  !DB_PORT ||
  DB_PORT === 3306 ||
  !/^ssi_iso_rem_evh[a-z0-9_]*$/.test(DB_NAME) ||
  !/ssi-evh-server/i.test(SANDBOX)
) {
  console.error("refusing: isolated server / database / sandbox only");
  process.exit(2);
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
}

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
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function stateOf(rid) {
  return {
    pages: await q("SELECT id, slug, title, status, deleted, recruitment_id, recruitment_event_id, SHA2(raw_text, 256) AS sha FROM pages WHERE recruitment_id = ? ORDER BY id", [rid]),
    events: await q("SELECT id, event_type, sequence_order, status FROM recruitment_events WHERE recruitment_id = ? ORDER BY id", [rid]),
    workspaces: await q("SELECT id, status, mode, draft_id, recruitment_event_id FROM recruitment_update_workspaces WHERE recruitment_id = ? ORDER BY id", [rid]),
    versions: await q("SELECT id, page_id, version_no FROM page_versions WHERE recruitment_id = ? ORDER BY id", [rid]),
    drafts: await q("SELECT id, status, recruitment_id, recruitment_event_id FROM generator_drafts WHERE recruitment_id = ? ORDER BY id", [rid])
  };
}
const eventRow = (id) => one("SELECT id, recruitment_id, event_type, sequence_order, status FROM recruitment_events WHERE id = ?", [id]);
const auditCount = async (action, eventType = null) =>
  Number((await one(`SELECT COUNT(*) AS n FROM automation_audit_log WHERE action = ?${eventType ? " AND event_type = ?" : ""}`, eventType ? [action, eventType] : [action])).n);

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
const newDraft = async (title, data) => (await http("POST", "/api/admin/generator-drafts", { payload: { title, data } })).body.data;
const saveDraft = (d, data) => http("POST", "/api/admin/generator-drafts", { id: d.id, payload: { ...d.payload, data } });
const attachStage = (draftId, rid, eventType) => http("POST", `/api/admin/generator-drafts/${draftId}/attach-stage`, { recruitment_id: rid, event_type: eventType });
const startStage = (rid, eventType) => http("POST", `/api/admin/recruitments/${rid}/update-workspaces`, { event_type: eventType });
const discard = (wsId) => http("POST", `/api/admin/update-workspaces/${wsId}/discard`, { reason: "ISO-EVH discard for the test" });
const bindAttach = (rid, body) => http("POST", `/api/admin/recruitments/${rid}/draft-binding/attach`, body);
const bindReplace = (rid, body) => http("POST", `/api/admin/recruitments/${rid}/draft-binding/replace`, body);
// The Draft Binding routes are removed; a legacy binding (draft → recruitment + pending event, no update) is seeded directly.
const seedLegacyBinding = (draftId, rid, eventId) => q("UPDATE generator_drafts SET recruitment_id = ?, recruitment_event_id = ? WHERE id = ?", [rid, eventId, draftId]);
const clearLegacyBinding = (draftId) => q("UPDATE generator_drafts SET recruitment_id = NULL, recruitment_event_id = NULL WHERE id = ? AND status = 'draft'", [draftId]);
const putEvent = (id, body) => http("PUT", `/api/admin/recruitment-events/${id}`, body);
const delEvent = (id) => http("DELETE", `/api/admin/recruitment-events/${id}`);
const createEvent = (rid, type, seq) => http("POST", `/api/admin/recruitments/${rid}/events`, { event_type: type, sequence_order: seq, reason: "ISO-EVH pending stage expected" });
const blockCodes = (r) => (r.body.blocks || []).map((b) => b.code).sort().join(",");

/* ================================== Rule A ================================== */
async function ruleA(P1, P2) {
  const R1 = 1;
  for (const [type, label, status, date, url] of [
    ["admit_card", "Admit Card", "admit card", "20/11/2026", "https://ssc.gov.in/admit-card-2026"],
    ["answer_key", "Answer Key", "answer key", "05/12/2026", "https://ssc.gov.in/answer-key-2026"]
  ]) {
    const links = `[Section: Important Links]\n${label}=${url}`;
    const valid = `[Section: Important Dates]\n${label} : ${date}\n\n${links}`;
    const d0 = await newDraft(`ISO-EVH ${label} delta update`, valid);
    const reg = await attachStage(d0.id, R1, type);
    const ws = reg.body.data && reg.body.data.workspace;
    const wsRow = ws ? await one("SELECT mode, status, recruitment_event_id FROM recruitment_update_workspaces WHERE id = ?", [ws.id]) : null;
    check(`Rule A ${label}: Workbench draft registered as a DELTA recruitment update`, reg.status === 200 && wsRow && wsRow.mode === "delta" && wsRow.status === "editing", { status: reg.status, code: reg.body.code, mode: wsRow && wsRow.mode });
    const d = await draftOf(d0.id);
    const before = await stateOf(R1);
    const cases = [
      ["invalid ('abc xyz')", `[Section: Important Dates]\n${label} : abc xyz\n\n${links}`, ["stage_required_field_missing"]],
      ["template value ('DD/MM/YYYY')", `[Section: Important Dates]\n${label} : DD/MM/YYYY\n\n${links}`, ["stage_required_field_missing"]],
      ["empty non-stage row", `[Section: Important Dates]\nCentre :\n\n${links}`, ["combined_update_placeholders"]],
      ["forged event_type=notification in the request", links, ["lifecycle_transition_not_allowed", "event_type_mismatch"], { event_type: "notification" }],
      ["forged recruitment_event_id (R1 notification) in the request", links, ["recruitment_event_binding_mismatch", "draft_binding_mismatch", "draft_recruitment_event_mismatch", "update_workspace_binding_mismatch"], { recruitment_id: R1, recruitment_event_id: 1 }]
    ];
    for (const [name, text, codes, extra] of cases) {
      const r = await publish(publishBody(d, P1, text, { status, ...(extra || {}) }));
      check(`Rule A ${label} delta: ${name} → refused`, r.status >= 400 && r.status < 500 && r.status !== 404, { status: r.status, code: r.body.code, blocks: blockCodes(r), expectedOneOf: codes });
      if (name === "invalid ('abc xyz')")
        check(`Rule A ${label} delta: ${name} → exact block`, r.status === 409 && codes.includes(r.body.code) && /stage_date_invalid/.test(blockCodes(r)), { code: r.body.code, blocks: blockCodes(r) });
    }
    check(`Rule A ${label}: no refused publish changed page / events / workspace / versions / drafts`, same(await stateOf(R1), before));

    await saveDraft(d, links);
    const rdMissing = await http("GET", `/api/admin/generator-drafts/${d.id}/publish-readiness`);
    const stageGate = ((rdMissing.body.data && rdMissing.body.data.checks) || []).find((c) => c.id === "stage_content");
    check(`Rule A ${label}: readiness of the saved delta without the date does not block stage_content`, rdMissing.body.data && stageGate && stageGate.state !== "blocked", {
      overall: rdMissing.body.data && rdMissing.body.data.overall,
      stage: stageGate && stageGate.state
    });
    await saveDraft(await draftOf(d.id), valid);
    const ok = await publish(publishBody(await draftOf(d.id), P1, valid, { status }));
    const page = await one("SELECT raw_text, recruitment_event_id FROM pages WHERE id = ?", [P1.id]);
    const evRow = await eventRow(wsRow.recruitment_event_id);
    const wsAfter = await one("SELECT status, mode FROM recruitment_update_workspaces WHERE id = ?", [ws.id]);
    check(`Rule A ${label} delta: valid date → 200; final page has the date; event active; delta workspace published`, ok.status === 200 && new RegExp(`${label} : ${date.replace(/\//g, "\\/")}`).test(page.raw_text) && evRow.status === "active" && wsAfter.status === "published" && wsAfter.mode === "delta", {
      status: ok.status,
      code: ok.body.code,
      msg: ok.body.message && ok.body.message.slice(0, 200)
    });
  }

  // Combined mode keeps the open update: an invalid stage date is refused; a missing date is allowed and is not published here.
  const s2 = await startStage(2, "admit_card");
  const ws2 = s2.body.data && s2.body.data.workspace;
  const d2 = await draftOf(ws2.draftId);
  check("Rule A combined mode: Add Stage does not insert an empty Admit Card row", !/^Admit Card :$/m.test(String(d2.payload.data)) && !/^Admit Card =$/m.test(String(d2.payload.data)));
  const source = String(d2.payload.data);
  const comb = source.includes("[Section: Important Dates]")
    ? source.replace("[Section: Important Dates]\n", "[Section: Important Dates]\nAdmit Card : not a date\n")
    : `${source}\n\n[Section: Important Dates]\nAdmit Card : not a date`;
  const before2 = await stateOf(2);
  const rc = await publish(publishBody(d2, P2, comb));
  check("Rule A combined mode: invalid stage date → 409 stage_date_invalid", rc.status === 409 && /stage_date_invalid/.test(blockCodes(rc)), { status: rc.status, code: rc.body.code, blocks: blockCodes(rc) });
  check("Rule A combined mode: nothing changed", same(await stateOf(2), before2));
  return { ws2 };
}

/* ================================== Rule B ================================== */
async function ruleB(ids, ws2) {
  const R3 = 3;
  const dB = await newDraft("ISO-EVH draft for binding tests", "[Section: Short Information]\nISO-EVH binding test draft body text.");
  const r3Before = await stateOf(R3);
  for (const [name, res] of [
    ["attach", await bindAttach(R3, { draft_id: dB.id, recruitment_event_id: ids.e3 })],
    ["replace", await bindReplace(R3, { draft_id: dB.id, recruitment_event_id: ids.e3Pending })],
    ["attach (open update's event)", await bindAttach(2, { draft_id: dB.id, recruitment_event_id: ws2.recruitmentEventId })],
    ["detach", await http("POST", `/api/admin/recruitments/${R3}/draft-binding/detach`, { draft_id: dB.id })]
  ])
    check(`Rule B: Draft Binding ${name} route is removed → 404`, res.status === 404, { status: res.status, code: res.body.code });
  check("Rule B: the removed routes left R3 unchanged (events, drafts, workspaces)", same(await stateOf(R3), r3Before));

  await seedLegacyBinding(dB.id, R3, ids.e3Pending);
  const pub = await publish(publishBody(await draftOf(dB.id), { id: ids.p3, slug: "iso-evh-board-clerk-2026" }, "[Section: Important Dates]\nAnswer Key : 01/12/2026", { status: "answer key" }));
  check("Rule B: a legacy binding to a pending event gives no publish permission → 409 update_workspace_required", pub.status === 409 && pub.body.code === "update_workspace_required", { status: pub.status, code: pub.body.code });
  return { dB };
}

/* ============================== Event delete ============================== */
async function eventDelete(ids, ws2) {
  const r1AdmitEvent = await one("SELECT id FROM recruitment_events WHERE recruitment_id = 1 AND event_type = 'admit_card'");
  const kept = [
    ["R1 notification (active; page versions)", ids.e1, ["recruitment_event_has_history"]],
    ["R1 admit card (active; page + update + version)", r1AdmitEvent.id, ["recruitment_event_has_update_history", "recruitment_event_has_history"]],
    ["legacy ACTIVE event without any linked row", ids.e3Legacy, ["recruitment_event_has_history"]],
    ["SUPERSEDED event without any linked row", ids.e3Superseded, ["recruitment_event_has_history"]],
    ["pending event linked only to a TRASHED page", ids.e3Trash, ["recruitment_event_has_history"]],
    ["pending event linked only to a PUBLISHED draft", ids.e3PubDraft, ["recruitment_event_has_history"]],
    ["pending event of an OPEN update", ws2.recruitmentEventId, ["recruitment_event_has_update_history"]]
  ];
  const rejectedBefore = await auditCount("recruitment_event.delete", "association_change_rejected");
  for (const [name, id, codes] of kept) {
    const st = { r1: await stateOf(1), r2: await stateOf(2), r3: await stateOf(3) };
    const r = await delEvent(id);
    check(`Event delete: ${name} → 409 kept`, r.status === 409 && codes.includes(r.body.code), { status: r.status, code: r.body.code });
    check(`Event delete: ${name} → event, pages, drafts, workspaces, versions unchanged`, same({ r1: await stateOf(1), r2: await stateOf(2), r3: await stateOf(3) }, st));
  }
  check("Event delete: refused deletes are audited as rejected attempts", (await auditCount("recruitment_event.delete", "association_change_rejected")) >= rejectedBefore + kept.length, {
    before: rejectedBefore,
    after: await auditCount("recruitment_event.delete", "association_change_rejected")
  });

  // Discarded update: its event is cancelled but keeps the update history.
  const disc = await discard(ws2.id);
  const cancelledEv = await eventRow(ws2.recruitmentEventId);
  check("setup: discarding the R2 update cancels its event", disc.status === 200 && cancelledEv.status === "cancelled", { status: disc.status, ev: cancelledEv.status });
  const rDisc = await delEvent(ws2.recruitmentEventId);
  check("Event delete: CANCELLED event of a discarded update → 409 kept (update history)", rDisc.status === 409 && rDisc.body.code === "recruitment_event_has_update_history" && Boolean(await eventRow(ws2.recruitmentEventId)), rDisc.body.code);

  // Allowed: cancelled / pending without history.
  const rCanc = await delEvent(ids.e3Cancelled);
  check("Event delete: CANCELLED event without history → 200, row deleted", rCanc.status === 200 && !(await eventRow(ids.e3Cancelled)), { status: rCanc.status, code: rCanc.body.code });
  return { r1AdmitEvent };
}

/* ============================ Repository guard ============================ */
async function repositoryGuard(ids, r1AdmitEvent) {
  const repo = require("../server/repositories/recruitmentEvent.repository");
  const appDb = require("../server/config/db");
  const [[srv]] = await appDb.query("SELECT @@port AS port, DATABASE() AS db");
  check("repository guard: harness repository connection is the isolated database", Number(srv.port) === DB_PORT && srv.db === DB_NAME, srv);
  for (const [name, id] of [
    ["active event with history", ids.e1],
    ["superseded event", ids.e3Superseded],
    ["pending event with a trashed page", ids.e3Trash]
  ]) {
    const conn = await appDb.getConnection();
    let err = null;
    try {
      await conn.beginTransaction();
      await repo.deleteRecruitmentEvent(id, conn);
      await conn.commit();
    } catch (e) {
      err = e;
      await conn.rollback();
    } finally {
      conn.release();
    }
    check(`repository guard: direct repository delete of the ${name} → 409, row kept`, err && err.code === "recruitment_event_has_history" && Boolean(await eventRow(id)), err && err.code);
  }
  const conn = await appDb.getConnection();
  let bulkErr = null;
  try {
    await conn.beginTransaction();
    await repo.deleteEventsByRecruitmentId(3, conn);
    await conn.commit();
  } catch (e) {
    bulkErr = e;
    await conn.rollback();
  } finally {
    conn.release();
  }
  check("repository guard: delete-by-recruitment with history events throws and rolls back (all R3 events kept)", bulkErr && bulkErr.code === "recruitment_event_has_history" && Number((await one("SELECT COUNT(*) AS n FROM recruitment_events WHERE recruitment_id = 3")).n) >= 6, bulkErr && bulkErr.code);

  // Database level: migration 23's RESTRICT key protects events of recruitment updates even from raw SQL.
  let fkErr = null;
  try {
    await db.query("DELETE FROM recruitment_events WHERE id = ?", [r1AdmitEvent.id]);
  } catch (e) {
    fkErr = e;
  }
  check("DB level: raw DELETE of an event with a recruitment update → ER_ROW_IS_REFERENCED (fk_rec_update_ws_event RESTRICT)", fkErr && /ER_ROW_IS_REFERENCED/.test(fkErr.code) && Boolean(await eventRow(r1AdmitEvent.id)), fkErr && fkErr.code);
  // Residual (documented): a raw DELETE outside the application is not stopped for page / draft
  // links — ON DELETE SET NULL detaches them where the key exists, a dangling id remains where not.
  const pageFk = await one("SELECT delete_rule FROM information_schema.referential_constraints WHERE constraint_schema = DATABASE() AND table_name = 'pages' AND referenced_table_name = 'recruitment_events'");
  await db.query("START TRANSACTION");
  await db.query("DELETE FROM recruitment_events WHERE id = ?", [ids.e3Trash]);
  const goneInTx = !(await one("SELECT id FROM recruitment_events WHERE id = ?", [ids.e3Trash]));
  const linkInTx = (await one("SELECT recruitment_event_id FROM pages WHERE id = ?", [ids.p5Trashed])).recruitment_event_id;
  await db.query("ROLLBACK");
  const restored = await one("SELECT recruitment_event_id FROM pages WHERE id = ?", [ids.p5Trashed]);
  check(
    "DB level (residual, rolled back): raw SQL outside the app can still delete a page-linked event",
    goneInTx && (pageFk ? linkInTx === null : Number(linkInTx) === ids.e3Trash) && Number(restored.recruitment_event_id) === ids.e3Trash && Boolean(await eventRow(ids.e3Trash)),
    { pageFk: pageFk ? pageFk.delete_rule : "none (bootstrap schema)", linkInTx, afterRollback: restored.recruitment_event_id }
  );

  // Bulk parent delete is gone. Single permanent delete still requires Close → Trash.
  const bulk = await http("POST", "/api/admin/recruitments/bulk", { action: "delete", ids: [3], confirm: true });
  check("bulk recruitment delete is rejected", bulk.status === 400, { status: bulk.status, code: bulk.body && bulk.body.code, msg: (bulk.body && bulk.body.message || "").slice(0, 160) });
  const single = await http("POST", "/api/admin/recruitments/3/permanent-delete", { confirm: true, confirmRecruitmentId: 3, reason: "ISO-EVH hard delete attempt" });
  check("single permanent delete of a recruitment that is not in Trash → 409", single.status === 409, { status: single.status, code: single.body && single.body.code, msg: (single.body && single.body.message || "").slice(0, 160) });
  check("recruitment hard delete: R3 and its events still exist", Boolean(await one("SELECT id FROM recruitments WHERE id = 3")) && Number((await one("SELECT COUNT(*) AS n FROM recruitment_events WHERE recruitment_id = 3")).n) >= 6);
}

/* ============================== sequence_order ============================== */
async function sequenceOrder(ids, ws2, dB) {
  const reason = "ISO-EVH reorder after the official schedule";
  for (const [name, id, codes] of [
    ["R1 notification (active, history)", ids.e1, ["recruitment_event_sequence_locked"]],
    ["legacy ACTIVE event", ids.e3Legacy, ["recruitment_event_sequence_locked"]],
    ["SUPERSEDED event", ids.e3Superseded, ["recruitment_event_sequence_locked"]],
    ["pending event with a trashed page", ids.e3Trash, ["recruitment_event_sequence_locked"]],
    ["CANCELLED event of a discarded update", ws2.recruitmentEventId, ["recruitment_event_sequence_locked"]]
  ]) {
    const before = await eventRow(id);
    const r = await putEvent(id, { sequence_order: Number(before.sequence_order) + 7, reason });
    check(`sequence_order: ${name} → 409 locked, row unchanged`, r.status === 409 && codes.includes(r.body.code) && same(await eventRow(id), before), { status: r.status, code: r.body.code });
  }
  const sameSeq = await putEvent(ids.e1, { sequence_order: Number((await eventRow(ids.e1)).sequence_order), reason });
  check("sequence_order: re-sending the unchanged value on a historical event is not a reorder (200)", sameSeq.status === 200, { status: sameSeq.status, code: sameSeq.body.code });

  // Open update: refused before / under the lock.
  const s = await startStage(2, "answer_key");
  const openWs = s.body.data && s.body.data.workspace;
  const rOpen = await putEvent(openWs.recruitmentEventId, { sequence_order: 3, reason });
  check("sequence_order: pending event of an OPEN update → 409", rOpen.status === 409 && rOpen.body.code === "recruitment_event_in_pending_update", rOpen.body.code);
  await discard(openWs.id);

  // Allowed: pending event without history (the draft bound through Draft Binding is not history).
  const before = await eventRow(ids.e3Pending);
  const noReason = await putEvent(ids.e3Pending, { sequence_order: 55 });
  check("sequence_order: reorder without a reason → 409 association_reason_required", noReason.status === 409 && noReason.body.code === "association_reason_required", noReason.body.code);
  const okSeq = await putEvent(ids.e3Pending, { sequence_order: 55, reason });
  const audit = await one("SELECT detail_json FROM automation_audit_log WHERE action = 'recruitment_event.update' AND entity_id = ? ORDER BY id DESC LIMIT 1", [ids.e3Pending]);
  const detail = audit ? (typeof audit.detail_json === "string" ? JSON.parse(audit.detail_json) : audit.detail_json) : null;
  check("sequence_order: pending event without history → 200, reordered", okSeq.status === 200 && Number((await eventRow(ids.e3Pending)).sequence_order) === 55, { status: okSeq.status, code: okSeq.body.code });
  check("sequence_order: reorder audited with previous / next order and the reason", detail && detail.previous && Number(detail.previous.sequenceOrder) === Number(before.sequence_order) && Number(detail.next.sequenceOrder) === 55 && detail.reason === reason, detail);

  // Concurrent reorders of one pending event: serialized, audit chain consistent.
  const auditBefore = await one("SELECT COALESCE(MAX(id), 0) AS id FROM automation_audit_log");
  const values = [61, 62, 63, 64, 65];
  const results = await Promise.all(values.map((v) => putEvent(ids.e3Pending, { sequence_order: v, reason })));
  const rows = await q("SELECT detail_json FROM automation_audit_log WHERE action = 'recruitment_event.update' AND entity_id = ? AND id > ? AND event_type <> 'association_change_rejected' ORDER BY id", [ids.e3Pending, auditBefore.id]);
  const chain = rows.map((r) => (typeof r.detail_json === "string" ? JSON.parse(r.detail_json) : r.detail_json)).map((d) => [Number(d.previous.sequenceOrder), Number(d.next.sequenceOrder)]);
  const finalSeq = Number((await eventRow(ids.e3Pending)).sequence_order);
  const chainOk = chain.length === results.filter((r) => r.status === 200).length && chain.every((c, i) => i === 0 || c[0] === chain[i - 1][1]) && chain.length && chain[chain.length - 1][1] === finalSeq;
  check("concurrency: 5 parallel reorders → each audited, previous→next chain unbroken, final value = last committed", chainOk && results.every((r) => r.status === 200 || r.status === 409), { statuses: results.map((r) => r.status), chain, finalSeq });

  // Concurrent reorder vs "register as update" (adoption) of the same pending event; and delete vs adoption.
  const rounds = [];
  for (let i = 0; i < 8; i += 1) {
    const created = await createEvent(3, "final_result", 70 + i);
    const ev = created.body.data;
    const d = await newDraft(`ISO-EVH concurrency draft ${i}`, "[Section: Important Dates]\nFinal Result : 10/01/2027");
    await seedLegacyBinding(d.id, 3, ev.id);
    const mark = await one("SELECT COALESCE(MAX(id), 0) AS id FROM automation_audit_log");
    const deleting = i % 2 === 1;
    const adoptFirst = i >= 4;
    const change = () => (deleting ? delEvent(ev.id) : putEvent(ev.id, { sequence_order: 90 + i, reason }));
    const [other, adopt] = adoptFirst
      ? await (async () => {
          const a = attachStage(d.id, 3, "final_result");
          await sleep(5);
          const c = change();
          return [await c, await a];
        })()
      : await Promise.all([change(), attachStage(d.id, 3, "final_result")]);
    const evAfter = await eventRow(ev.id);
    const wsRow = await one("SELECT id FROM recruitment_update_workspaces WHERE recruitment_event_id = ?", [ev.id]);
    const changeAudit = await one(`SELECT MIN(id) AS id FROM automation_audit_log WHERE id > ? AND action = ? AND entity_id = ? AND event_type <> 'association_change_rejected'`, [mark.id, deleting ? "recruitment_event.delete" : "recruitment_event.update", ev.id]);
    const adoptAudit = await one("SELECT MIN(id) AS id FROM automation_audit_log WHERE id > ? AND action = 'draft.recruitment.event_bind' AND entity_id = ?", [mark.id, d.id]);
    let consistent;
    // Delete first: the event is gone and no update records it (an adoption that follows creates its
    // own new pending event). Adoption first: the delete is refused and the event keeps its update.
    if (deleting)
      consistent =
        other.status === 200
          ? !evAfter && !wsRow
          : ["recruitment_event_has_update_history", "recruitment_event_has_history", "recruitment_event_concurrent_change"].includes(other.body.code) && adopt.status === 200 && Boolean(evAfter) && Boolean(wsRow);
    else
      consistent =
        adopt.status === 200 &&
        Boolean(wsRow) &&
        (other.status === 200 ? changeAudit.id != null && adoptAudit.id != null && Number(changeAudit.id) < Number(adoptAudit.id) && Number(evAfter.sequence_order) === 90 + i : other.status === 409 && Number(evAfter.sequence_order) === 70 + i);
    rounds.push({ kind: deleting ? "delete" : "reorder", adoptFirst, other: other.status, otherCode: other.body.code, adopt: adopt.status, adoptCode: adopt.body.code, consistent });
    const open = await one("SELECT id FROM recruitment_update_workspaces WHERE recruitment_id = 3 AND open_recruitment_id IS NOT NULL");
    if (open) await discard(open.id);
    if (!wsRow) await clearLegacyBinding(d.id);
  }
  check("concurrency: reorder vs adoption and delete vs adoption are serialized by the event lock (never a reorder after adoption, never both delete and adoption)", rounds.every((r) => r.consistent), rounds);

  await lockOrderedRaces(reason);

  // Pending event with an unpublished bound draft: deletable; the draft is detached, not deleted.
  const rDel = await delEvent(ids.e3Pending);
  const dAfter = await one("SELECT status, recruitment_id, recruitment_event_id FROM generator_drafts WHERE id = ?", [dB.id]);
  check("Event delete: PENDING event without history (unpublished draft bound) → 200; draft kept, event link cleared", rDel.status === 200 && !(await eventRow(ids.e3Pending)) && dAfter && dAfter.status === "draft" && dAfter.recruitment_event_id === null && Number(dAfter.recruitment_id) === 3, { status: rDel.status, code: rDel.body.code, dAfter });
  check("Event delete: the delete is audited", (await auditCount("recruitment_event.delete", "association_change")) >= 1 || (await auditCount("recruitment_event.delete")) >= 2);
}

/*
 * Deterministic races: the harness holds the event row lock (as a publish / adoption transaction
 * would), starts the request(s), changes the state while they wait, then commits. The requests'
 * pre-checks ran on the old state; only the re-check under the lock can see the new one.
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function withEventLock(eventId, run) {
  const lk = await mysql.createConnection({ host: "127.0.0.1", port: DB_PORT, user: "root", password: "", database: DB_NAME });
  try {
    await lk.query("START TRANSACTION");
    await lk.query("SELECT id FROM recruitment_events WHERE id = ? FOR UPDATE", [eventId]);
    return await run(lk);
  } finally {
    await lk.end().catch(() => {});
  }
}
async function lockOrderedRaces(reason) {
  const freshPending = async (i) => {
    const ev = (await createEvent(3, "final_result", 120 + i)).body.data;
    const d = await newDraft(`ISO-EVH lock race draft ${i}`, "[Section: Important Dates]\nFinal Result : 10/01/2027");
    return { ev, d };
  };
  const cleanup = async (d) => {
    const open = await one("SELECT id FROM recruitment_update_workspaces WHERE recruitment_id = 3 AND open_recruitment_id IS NOT NULL");
    if (open) await discard(open.id);
    const bound = await one("SELECT recruitment_id, recruitment_event_id FROM generator_drafts WHERE id = ? AND status = 'draft'", [d.id]);
    if (bound && bound.recruitment_id != null && !(await one("SELECT id FROM recruitment_update_workspaces WHERE draft_id = ?", [d.id])))
      await clearLegacyBinding(d.id);
  };

  // Reorder / delete queued behind an adoption: the adoption commits first, the change is refused.
  for (const kind of ["reorder", "delete"]) {
    const { ev, d } = await freshPending(kind === "reorder" ? 1 : 2);
    await seedLegacyBinding(d.id, 3, ev.id);
    const [adopt, change] = await withEventLock(ev.id, async (lk) => {
      const a = attachStage(d.id, 3, "final_result");
      await sleep(600);
      const c = kind === "reorder" ? putEvent(ev.id, { sequence_order: 200, reason }) : delEvent(ev.id);
      await sleep(600);
      await lk.query("COMMIT");
      return Promise.all([a, c]);
    });
    const evAfter = await eventRow(ev.id);
    const ws = await one("SELECT id, status FROM recruitment_update_workspaces WHERE recruitment_event_id = ?", [ev.id]);
    const codes = kind === "reorder" ? ["recruitment_event_in_pending_update", "recruitment_event_sequence_locked"] : ["recruitment_event_has_update_history", "recruitment_event_has_history"];
    check(
      `lock race: ${kind} queued behind an adoption of the same pending event → adoption 200, ${kind} 409 under the lock, event unchanged`,
      adopt.status === 200 && ws && change.status === 409 && codes.includes(change.body.code) && evAfter && Number(evAfter.sequence_order) === 121 + (kind === "delete" ? 1 : 0),
      { adopt: adopt.status, adoptCode: adopt.body.code, change: change.status, code: change.body.code, seq: evAfter && evAfter.sequence_order }
    );
    await cleanup(d);
  }
}

/* ============================ Safety / regression ============================ */
async function regressions(P1) {
  const directRec = await publish({ title: P1.title, status: "result", content: "x".repeat(40), text: "[Section: Short Information]\nISO-EVH direct edit attempt of a recruitment page.", pageUrl: P1.slug, oldSlug: P1.slug, id: String(P1.id), badges: [], smallBoxSlot: "" });
  check("regression: direct edit of a recruitment page still refused", directRec.status === 409 && directRec.body.code === "recruitment_page_direct_edit_blocked", directRec.body.code);
  const unbound = await newDraft("ISO-EVH unbound draft to recruitment page", "[Section: Important Dates]\nResult : 01/02/2027");
  const viaUnbound = await publish(publishBody(unbound, P1, "[Section: Important Dates]\nResult : 01/02/2027", { status: "result" }));
  check("regression: unbound draft aimed at a recruitment page → refused", viaUnbound.status === 409, { status: viaUnbound.status, code: viaUnbound.body.code });
  const unauth = await fetch(`${BASE}/api/admin/recruitment-events/1`, { method: "DELETE", headers: { Origin: BASE } });
  check("middleware: unauthenticated event delete is refused", unauth.status === 401 || unauth.status === 403, unauth.status);
  const noCsrf = await fetch(`${BASE}/api/admin/recruitment-events/1`, { method: "DELETE", headers: { Origin: BASE, Cookie: cookieHeader() } });
  check("middleware: event delete without CSRF token is refused", noCsrf.status === 403 || noCsrf.status === 401, noCsrf.status);
}

async function main() {
  db = await mysql.createConnection({ host: "127.0.0.1", port: DB_PORT, user: "root", password: "", database: DB_NAME });
  const [[srv]] = await db.query("SELECT @@port AS port, DATABASE() AS db");
  check("environment: isolated MySQL + database", Number(srv.port) === DB_PORT && srv.db === DB_NAME, srv);
  check("environment: admin login through the real auth route", (await login()) === 200 && Boolean(csrfToken));
  const ids = {
    e1: 1, e2: 2, e3: 3, e3Legacy: 4, e3Superseded: 5, e3Cancelled: 6, e3Pending: 7, e3Trash: 8, e3PubDraft: 9, p3: 3, p5Trashed: 4
  };
  const fixture = await q("SELECT id, event_type, status FROM recruitment_events ORDER BY id");
  check("environment: seeded fixtures present", fixture.length === 9 && fixture[3].event_type === "dv" && fixture[4].status === "superseded", fixture.length);
  const P1 = await one("SELECT id, slug, title FROM pages WHERE slug = 'iso-evh-ssc-cgl-2026'");
  const P2 = await one("SELECT id, slug, title FROM pages WHERE slug = 'iso-evh-upsc-ese-2026'");

  const { ws2 } = await ruleA(P1, P2);
  const { dB } = await ruleB(ids, ws2);
  const { r1AdmitEvent } = await eventDelete(ids, ws2);
  await repositoryGuard(ids, r1AdmitEvent);
  await sequenceOrder(ids, ws2, dB);
  await regressions(P1);

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  fs.writeFileSync(path.join(process.env.ISO_EVIDENCE_DIR || ".", "evh-http-isolated-results.json"), JSON.stringify(checks, null, 1));
  await db.end();
  await require("../server/config/db").end().catch(() => {});
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (e) => {
  console.error("HARNESS ERROR", e && e.stack ? e.stack : e);
  if (db) await db.end().catch(() => {});
  process.exit(1);
});
