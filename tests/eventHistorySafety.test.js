"use strict";

/**
 * Event History safety and the two publishing behaviour rules, over in-memory repositories:
 *   Rule A — a Workbench delta update still needs the stage date on the final page;
 *   Rule B — there is no Draft Binding side door (a stage comes only from a recruitment update);
 *   event status is set by the workflow only (an admin create / edit never sets it);
 *   an event with lifecycle history is never deleted and keeps its sequence_order;
 *   the repository DELETE statements repeat the history condition.
 */

const fs = require("fs");
const path = require("path");

afterEach(() => {
  for (const m of [
    "../server/config/db",
    "../server/repositories/recruitmentEvent.repository",
    "../server/repositories/recruitment.repository",
    "../server/repositories/generatorDraft.repository",
    "../server/repositories/recruitmentPageLink.repository",
    "../server/repositories/recruitmentUpdateWorkspace.repository",
    "../server/repositories/pageVersion.repository",
    "../server/repositories/recruitmentUpdateLink.repository",
    "../server/repositories/editorialReview.repository",
    "../server/services/associationAudit.service",
    "../server/services/recruitmentUpdateWorkspace.service",
    "../server/config/generatorDrafts"
  ])
    jest.dontMock(m);
});

/* ---------------------------------- Rule A ---------------------------------- */

describe("Rule A — delta update: the final page needs the stage date", () => {
  const { evaluateStageContent, DEFAULT_STAGE_CONTENT_RULES, STAGE_LABELS } = require("../server/lib/recruitment/stageContentValidation");
  const PAGE = "[Section: Short Information]\nExam notice body text.\n\n[Section: Important Dates]\nApplication Start : 01/09/2026\nLast Date : 30/09/2026\n\n[Section: Important Links]\nApply Online=https://x.gov.in/apply";
  const label = (type) => {
    const l = STAGE_LABELS[type].labels[0];
    return l.replace(/\b\w/g, (c) => c.toUpperCase());
  };
  const withRow = (row) => PAGE.replace("Last Date : 30/09/2026", `Last Date : 30/09/2026\n${row}`);
  const requiredStages = Object.entries(DEFAULT_STAGE_CONTENT_RULES)
    .filter(([type, rule]) => rule.date === "required" && STAGE_LABELS[type])
    .map(([type]) => type);
  const finalPage = (type, text) => evaluateStageContent({ eventType: type, texts: [{ source: "final_page", text }], rules: {} });
  const deltaDraft = (type, text) => evaluateStageContent({ eventType: type, texts: [{ source: "submitted", text }], stageRequired: false, rules: {} });

  test("Admit Card and Answer Key are date-required stages", () => {
    expect(requiredStages).toEqual(expect.arrayContaining(["admit_card", "answer_key", "result", "final_result", "exam_date", "objection", "city_intimation"]));
  });

  test.each(requiredStages)("%s: missing / empty / whitespace / invalid date on the final page → refused; valid → allowed", (type) => {
    const L = label(type);
    expect(finalPage(type, PAGE)).toMatchObject({ ok: false, code: "stage_required_field_missing", blocks: [expect.objectContaining({ code: "stage_date_missing" })] });
    expect(finalPage(type, withRow(`${L} :`))).toMatchObject({ ok: false, code: "combined_update_placeholders" });
    expect(finalPage(type, withRow(`${L}:`))).toMatchObject({ ok: false, code: "combined_update_placeholders" });
    expect(finalPage(type, withRow(`${L} :   \u00A0 \u200B`))).toMatchObject({ ok: false });
    expect(finalPage(type, withRow(`${L} : abc xyz`))).toMatchObject({ ok: false, blocks: [expect.objectContaining({ code: "stage_date_invalid" })] });
    expect(finalPage(type, withRow(`${L} : DD/MM/YYYY`))).toMatchObject({ ok: false, blocks: [expect.objectContaining({ code: "stage_date_invalid" })] });
    expect(finalPage(type, withRow(`${L} : 20/11/2026`))).toMatchObject({ ok: true });
    expect(finalPage(type, withRow(`${L} : 20 November 2026`))).toMatchObject({ ok: true });
  });

  test("a delta draft without the stage row passes its own (partial) check; only the merged final page decides", () => {
    const delta = "[Section: Important Links]\nAdmit Card=https://x.gov.in/admit";
    expect(deltaDraft("admit_card", delta)).toMatchObject({ ok: true });
    expect(finalPage("admit_card", `${PAGE}\nAdmit Card=https://x.gov.in/admit`)).toMatchObject({ ok: false, code: "stage_required_field_missing" });
    expect(deltaDraft("admit_card", "[Section: Important Dates]\nAdmit Card :")).toMatchObject({ ok: false, code: "combined_update_placeholders" });
  });

  test("documented policy: an official status value ('Notify Soon') counts as the stage date", () => {
    expect(finalPage("admit_card", withRow("Admit Card : Notify Soon"))).toMatchObject({ ok: true });
  });

  test("the publish transaction re-checks the final page with the stage rule for every workspace mode", () => {
    const src = fs.readFileSync(path.join(__dirname, "../server/controllers/admin/generator.controller.js"), "utf8");
    const finalCheck = src.match(/if \(lockedWorkspace\) \{\s*const finalContent = evaluateStageContent\((.*)\);/);
    expect(finalCheck).not.toBeNull();
    expect(finalCheck[1]).toContain('source: "final_page"');
    expect(finalCheck[1]).not.toMatch(/stageRequired/);
    const readiness = fs.readFileSync(path.join(__dirname, "../server/services/publishReadiness.service.js"), "utf8");
    expect(readiness).toMatch(/evaluateStageContent\(\{ eventType: stageEventType, texts: \[\{ source: "combined_preview", text: finalText \}\] \}\)/);
  });
});

/* ---------------------------------- Rule B ---------------------------------- */

describe("Rule B — no Draft Binding side door: a draft gets a stage only through a recruitment update", () => {
  test("the Recruitments-page attach / replace / detach service and routes are removed", () => {
    const svc = jest.requireActual("../server/services/recruitmentDraftBinding.service");
    for (const fn of ["attachDraft", "replaceDraft", "detachDraft"]) expect(svc[fn]).toBeUndefined();
    const routes = fs.readFileSync(path.join(__dirname, "../server/api/admin/recruitmentDraftBinding.routes.js"), "utf8");
    expect(routes).not.toMatch(/draft-binding\/(attach|replace|detach)|available-drafts|router\.(post|put|patch|delete)\(/);
  });
});

/* ------------------------- Event delete / sequence_order ------------------------- */

function loadEvents({ existing = null, history = {}, openUpdate = false, deadlocks = 0 } = {}) {
  jest.resetModules();
  const writes = [];
  const audits = [];
  const order = [];
  let deadlocksLeft = deadlocks;
  const conn = {
    query: jest.fn(async (sql) => {
      const key = /FROM pages/.test(sql) ? "pages" : /FROM generator_drafts/.test(sql) ? "publishedDrafts" : /FROM recruitment_update_workspaces/.test(sql) ? "updates" : /FROM page_versions/.test(sql) ? "pageVersions" : null;
      order.push(key ? `count:${key}` : "query");
      if (/SELECT id, status FROM recruitment_update_workspaces/.test(sql)) return [history.updates ? [{ id: 5, status: "published" }] : []];
      return [[{ n: key ? history[key] || 0 : 0 }]];
    })
  };
  jest.doMock("../server/config/db", () => conn);
  jest.doMock("../server/repositories/recruitmentEvent.repository", () => ({
    tableExists: jest.fn(async () => true),
    getRecruitmentEventById: jest.fn(async () => existing),
    findRecruitmentEventByIdForUpdate: jest.fn(async () => {
      order.push("lock");
      if (deadlocksLeft > 0) {
        deadlocksLeft -= 1;
        throw Object.assign(new Error("Deadlock found when trying to get lock; try restarting transaction"), { errno: 1213, code: "ER_LOCK_DEADLOCK" });
      }
      return existing;
    }),
    createRecruitmentEvent: jest.fn(async (row) => (writes.push(["create", row]), { id: 91, ...row })),
    updateRecruitmentEvent: jest.fn(async (id, row) => (writes.push(["update", id, row]), { ...existing, ...row })),
    deleteRecruitmentEvent: jest.fn(async (id) => (writes.push(["delete", id]), existing))
  }));
  jest.doMock("../server/repositories/recruitment.repository", () => ({
    getRecruitmentById: jest.fn(async () => ({ id: 41 })),
    lockEventDependentLinkIds: jest.fn(async () => ({ pages: [], drafts: [], reviews: [], updates: [] })),
    detachEventDraftAndReviewLinks: jest.fn(async () => ({ drafts: [], reviews: [] }))
  }));
  jest.doMock("../server/repositories/recruitmentUpdateLink.repository", () => ({ clearEventLinkage: jest.fn(async () => (writes.push(["clearUpdates"]), 0)) }));
  const openCheck = jest.fn(async (_id, executor) => {
    order.push(executor ? "openUpdate:tx" : "openUpdate:pool");
    if (openUpdate) throw Object.assign(new Error("in pending update"), { statusCode: 409, code: "recruitment_event_in_pending_update" });
  });
  jest.doMock("../server/services/recruitmentUpdateWorkspace.service", () => ({ assertEventNotInOpenUpdate: openCheck }));
  const real = jest.requireActual("../server/services/associationAudit.service");
  jest.doMock("../server/services/associationAudit.service", () => ({
    ...real,
    runAuditedAssociationChange: async (_meta, work) => work(conn),
    recordAssociationChange: async (_c, entry) => audits.push(entry)
  }));
  return { svc: require("../server/services/recruitmentEvent.service"), writes, audits, order, openCheck, conn };
}
const ADMIN = { actor: "admin", reason: "Official notice corrected today" };
const ev = (extra = {}) => ({ id: 90, recruitment_id: 41, event_type: "admit_card", sequence_order: 40, status: "pending", ...extra });

describe("Event delete — an event with lifecycle history is kept", () => {
  test.each([
    ["active stage (no other rows)", ev({ status: "active" }), {}],
    ["superseded stage", ev({ status: "superseded" }), {}],
    ["linked page (live or in trash)", ev(), { pages: 1 }],
    ["published draft", ev(), { publishedDrafts: 1 }],
    ["page version", ev(), { pageVersions: 2 }]
  ])("%s → 409 recruitment_event_has_history, nothing deleted or cleared", async (_label, existing, history) => {
    const t = loadEvents({ existing, history });
    await expect(t.svc.deleteRecruitmentEvent(90, ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "recruitment_event_has_history" });
    expect(t.writes).toEqual([]);
    expect(t.audits).toEqual([]);
    expect(t.order[0]).toBe("lock");
  });

  test("an event of a recruitment update (any status) → 409 recruitment_event_has_update_history", async () => {
    const t = loadEvents({ existing: ev({ status: "cancelled" }), history: { updates: 1 } });
    await expect(t.svc.deleteRecruitmentEvent(90, ADMIN)).rejects.toMatchObject({ code: "recruitment_event_has_update_history" });
    expect(t.writes).toEqual([]);
  });

  test("pending event without history → deleted with its audit row", async () => {
    const t = loadEvents({ existing: ev({ status: "pending" }) });
    await t.svc.deleteRecruitmentEvent(90, ADMIN);
    expect(t.writes).toEqual([["clearUpdates"], ["delete", 90]]);
    expect(t.audits[0]).toMatchObject({ action: "recruitment_event.delete", previous: { status: "pending" } });
  });

  test("cancelled event without other rows is kept: only a pending unused event can be deleted", async () => {
    const t = loadEvents({ existing: ev({ status: "cancelled" }) });
    await expect(t.svc.deleteRecruitmentEvent(90, ADMIN)).rejects.toMatchObject({
      statusCode: 409,
      code: "recruitment_event_has_history",
      blockers: [expect.objectContaining({ code: "event_not_pending" })]
    });
    expect(t.writes).toEqual([]);
  });
});

describe("sequence_order — a historical event keeps its position", () => {
  test.each([
    ["active + page", ev({ status: "active" }), { pages: 1, pageVersions: 1 }],
    ["active without other rows", ev({ status: "active" }), {}],
    ["superseded", ev({ status: "superseded" }), {}],
    ["pending with update history", ev(), { updates: 1 }],
    ["pending with a page", ev(), { pages: 1 }]
  ])("%s → 409 recruitment_event_sequence_locked, nothing written", async (_label, existing, history) => {
    const t = loadEvents({ existing, history });
    await expect(t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: 5 }, ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "recruitment_event_sequence_locked" });
    await expect(t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: "41" }, ADMIN)).rejects.toMatchObject({ code: "recruitment_event_sequence_locked" });
    expect(t.writes).toEqual([]);
  });

  test("pending event without history → reordered, audited with the reason", async () => {
    const t = loadEvents({ existing: ev() });
    const out = await t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: 45 }, ADMIN);
    expect(out.sequence_order).toBe(45);
    expect(t.audits[0]).toMatchObject({ previous: { sequenceOrder: 40 }, next: { sequenceOrder: 45 }, reason: ADMIN.reason });
  });

  test("unchanged sequence_order on a historical event is not a reorder (no-op edit allowed)", async () => {
    const t = loadEvents({ existing: ev({ status: "active" }), history: { pages: 1 } });
    await t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: 40 }, ADMIN);
    expect(t.writes[0][2]).toMatchObject({ sequence_order: 40, status: "active" });
  });

  test("the open-update and history checks run inside the transaction, after the event lock", async () => {
    const t = loadEvents({ existing: ev() });
    await t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: 45 }, ADMIN);
    const lockAt = t.order.indexOf("lock");
    expect(t.order.indexOf("openUpdate:tx")).toBeGreaterThan(lockAt);
    expect(t.order.findIndex((o) => o.startsWith("count:"))).toBeGreaterThan(lockAt);
    expect(t.openCheck).toHaveBeenLastCalledWith(90, t.conn);
  });

  test("an update that adopted the event while waiting for the lock → refused", async () => {
    const t = loadEvents({ existing: ev(), openUpdate: true });
    await expect(t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: 45 }, ADMIN)).rejects.toMatchObject({ code: "recruitment_event_in_pending_update" });
    expect(t.writes).toEqual([]);
  });

  test("internal updateRecruitmentEvent (non-HTTP fallback) cannot reorder a historical event either", async () => {
    const t = loadEvents({ existing: ev({ status: "active" }) });
    await expect(t.svc.updateRecruitmentEvent(90, { sequence_order: 1 })).rejects.toMatchObject({ statusCode: 409, code: "recruitment_event_sequence_locked" });
    await t.svc.updateRecruitmentEvent(90, { status: "active" });
    expect(t.writes).toEqual([["update", 90, expect.objectContaining({ sequence_order: 40 })]]);
  });
});

describe("event status is workflow-owned — an admin create / edit never sets it", () => {
  test.each([["active"], ["superseded"], ["cancelled"]])("admin create with status %p → created pending", async (status) => {
    const t = loadEvents();
    const out = await t.svc.createRecruitmentEventByAdmin({ recruitment_id: 41, event_type: "result", status }, ADMIN);
    expect(out.status).toBe("pending");
    expect(t.writes).toEqual([["create", expect.objectContaining({ recruitment_id: 41, event_type: "result", status: "pending" })]]);
  });

  test.each([["active"], ["superseded"], ["cancelled"], ["pending"]])("admin edit sending status %p keeps the stored status", async (status) => {
    const t = loadEvents({ existing: ev({ status: "cancelled" }) });
    await t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: 45, status }, ADMIN);
    expect(t.writes).toEqual([["update", 90, expect.objectContaining({ sequence_order: 45, status: "cancelled" })]]);
  });

  test("the HTTP schemas no longer accept an event status", () => {
    const { recruitmentEventCreateSchema, recruitmentEventUpdateSchema } = jest.requireActual("../server/validations/admin.validation");
    expect(recruitmentEventCreateSchema.validate({ event_type: "result", status: "active" }).error).toBeTruthy();
    expect(recruitmentEventUpdateSchema.validate({ status: "cancelled", reason: "Cancelled by operator" }).error).toBeTruthy();
    expect(recruitmentEventCreateSchema.validate({ event_type: "result", reason: "Result notice released" }).error).toBeFalsy();
  });
});

describe("lock conflicts (deadlock victim) — retried once on the new state, never a 500", () => {
  test("reorder: deadlock, then the retry runs every check again and commits", async () => {
    const t = loadEvents({ existing: ev(), deadlocks: 1 });
    await expect(t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: 45 }, ADMIN)).resolves.toMatchObject({ sequence_order: 45 });
    expect(t.order.filter((o) => o === "lock")).toHaveLength(2);
    expect(t.audits).toHaveLength(1);
  });

  test("delete: deadlock, then the retry sees the history and refuses", async () => {
    const t = loadEvents({ existing: ev({ status: "active" }), deadlocks: 1 });
    await expect(t.svc.deleteRecruitmentEvent(90, ADMIN)).rejects.toMatchObject({ code: "recruitment_event_has_history" });
    expect(t.writes).toEqual([]);
  });

  test("repeated deadlock → 409 recruitment_event_concurrent_change, nothing written", async () => {
    for (const run of [(s) => s.updateRecruitmentEventByAdmin(90, { sequence_order: 45 }, ADMIN), (s) => s.deleteRecruitmentEvent(90, ADMIN)]) {
      const t = loadEvents({ existing: ev(), deadlocks: 2 });
      await expect(run(t.svc)).rejects.toMatchObject({ statusCode: 409, code: "recruitment_event_concurrent_change" });
      expect(t.writes).toEqual([]);
    }
  });

  test("other errors are not retried", async () => {
    const t = loadEvents({ existing: ev({ status: "active" }) });
    await expect(t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: 1 }, ADMIN)).rejects.toMatchObject({ code: "recruitment_event_sequence_locked" });
    expect(t.order.filter((o) => o === "lock")).toHaveLength(1);
  });
});

/* --------------------------- repository DELETE guard --------------------------- */

describe("recruitmentEvent.repository — the DELETE statement itself refuses history", () => {
  function loadRepo({ workspaces = true, versions = true, affected = 1, stillThere = false, left = 0 } = {}) {
    jest.resetModules();
    const sql = [];
    const exec = {
      query: jest.fn(async (q, params) => {
        sql.push([q.replace(/\s+/g, " ").trim(), params]);
        if (/^DELETE/.test(q)) return [{ affectedRows: affected }];
        if (/COUNT\(\*\) AS n FROM recruitment_events WHERE recruitment_id/.test(q)) return [[{ n: left }]];
        if (/information_schema\.tables/.test(q)) return [[{ ok: 1 }]];
        if (/FOR UPDATE/.test(q) || /SELECT id, recruitment_id/.test(q)) return [sql.filter(([s]) => /^DELETE/.test(s)).length && !stillThere ? [] : [ev()]];
        return [[]];
      })
    };
    jest.doMock("../server/config/db", () => exec);
    jest.doMock("../server/repositories/recruitmentPageLink.repository", () => ({ linkageColumnsExist: jest.fn(async () => true) }));
    jest.doMock("../server/repositories/generatorDraft.repository", () => ({ linkageColumnsExist: jest.fn(async () => true) }));
    jest.doMock("../server/repositories/recruitmentUpdateWorkspace.repository", () => ({ tableExists: jest.fn(async () => workspaces) }));
    jest.doMock("../server/repositories/pageVersion.repository", () => ({ tableExists: jest.fn(async () => versions) }));
    return { repo: jest.requireActual("../server/repositories/recruitmentEvent.repository"), sql, exec };
  }
  const deleteSql = (sql) => sql.find(([q]) => /^DELETE/.test(q))[0];

  test("single delete: status + page + published draft + update + page version conditions", async () => {
    const t = loadRepo();
    await expect(t.repo.deleteRecruitmentEvent(90, t.exec)).resolves.toMatchObject({ id: 90 });
    const q = deleteSql(t.sql);
    expect(q).toMatch(/^DELETE FROM recruitment_events WHERE id = \? AND status = 'pending' AND recruitment_events\.status NOT IN \('active', 'superseded'\)/);
    for (const clause of [
      "NOT EXISTS (SELECT 1 FROM pages h_p WHERE h_p.recruitment_event_id = recruitment_events.id)",
      "NOT EXISTS (SELECT 1 FROM generator_drafts h_d WHERE h_d.recruitment_event_id = recruitment_events.id AND h_d.status = 'published')",
      "NOT EXISTS (SELECT 1 FROM recruitment_update_workspaces h_w WHERE h_w.recruitment_event_id = recruitment_events.id)",
      "NOT EXISTS (SELECT 1 FROM page_versions h_v WHERE h_v.previous_event_id = recruitment_events.id OR h_v.replaced_by_event_id = recruitment_events.id)"
    ])
      expect(q).toContain(clause);
  });

  test("before migration 23: no clause for the missing update / version tables", async () => {
    const t = loadRepo({ workspaces: false, versions: false });
    await t.repo.deleteRecruitmentEvent(90, t.exec);
    expect(deleteSql(t.sql)).not.toMatch(/recruitment_update_workspaces|page_versions/);
  });

  test("row kept by the guard → 409 recruitment_event_has_history (not a silent 0)", async () => {
    const t = loadRepo({ affected: 0, stillThere: true });
    await expect(t.repo.deleteRecruitmentEvent(90, t.exec)).rejects.toMatchObject({ statusCode: 409, code: "recruitment_event_has_history" });
  });

  test("delete by recruitment: guarded, and an event with history left behind throws (caller rolls back)", async () => {
    let t = loadRepo({ affected: 2, left: 0 });
    await expect(t.repo.deleteEventsByRecruitmentId(41, t.exec)).resolves.toBe(2);
    expect(deleteSql(t.sql)).toMatch(/^DELETE FROM recruitment_events WHERE recruitment_id = \? AND recruitment_events\.status NOT IN/);
    t = loadRepo({ affected: 1, left: 1 });
    await expect(t.repo.deleteEventsByRecruitmentId(41, t.exec)).rejects.toMatchObject({ statusCode: 409, code: "recruitment_event_has_history" });
  });

  test("update never sets recruitment_id (no move, no parent-key lock): it is a WHERE condition", async () => {
    const t = loadRepo();
    await t.repo.updateRecruitmentEvent(90, { recruitment_id: 41, event_type: "admit_card", sequence_order: 45, status: "pending" }, t.exec);
    const upd = t.sql.find(([s]) => /^UPDATE recruitment_events/.test(s));
    expect(upd).toEqual(["UPDATE recruitment_events SET event_type = ?, sequence_order = ?, status = ? WHERE id = ? AND recruitment_id = ?", ["admit_card", 45, "pending", 90, 41]]);
  });

  test("no other module deletes recruitment_events rows", () => {
    const root = path.join(__dirname, "..", "server");
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith(".js") ? [path.join(dir, d.name)] : []));
    const hits = walk(root).filter((f) => /DELETE\s+FROM\s+`?recruitment_events`?/i.test(fs.readFileSync(f, "utf8")));
    expect(hits.map((f) => path.relative(root, f).split(path.sep).join("/"))).toEqual(["repositories/recruitmentEvent.repository.js"]);
  });
});

/* ------------------------------------- UI ------------------------------------- */

describe("Recruitment Detail UI reflects the rules (the server enforces them)", () => {
  const js = fs.readFileSync(path.join(__dirname, "../public/assets/js/admin-recruitment-operations.js"), "utf8");
  test("Delete is shown only when the server says canDelete; protected stages show history instead", () => {
    expect(js).toContain("event.canDelete === true");
    expect(js).toContain("data-delete-event=");
    expect(js).toContain("Protected History");
    expect(js).toContain("data-view-event-history=");
    expect(js).toContain("View History");
    expect(js).not.toMatch(/data-delete-event="\$\{event\.id\}"\$\{done \? ' disabled/);
    expect(js).toMatch(/if \(!event \|\| event\.canDelete !== true\) return;/);
    expect(js).toMatch(/const orderLocked = current === "active" \|\| current === "superseded";\s*byId\("eventOrder"\)\.disabled = orderLocked;/);
  });
});
