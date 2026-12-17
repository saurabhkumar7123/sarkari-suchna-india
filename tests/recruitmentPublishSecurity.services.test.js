"use strict";

/**
 * Real service logic of the recruitment publish security fixes, over in-memory repositories:
 * workspace requirement (legacy bindings without an update), workspace lock checks, raw Timeline
 * Event CRUD rules, readiness gates and the page-version event type.
 */

const { contentSha256 } = require("../server/lib/recruitment/combinedUpdateDraft");

function wsRow(extra = {}) {
  return {
    id: 5,
    recruitmentId: 41,
    recruitmentEventId: 90,
    draftId: 77,
    eventType: "admit_card",
    mode: "combined",
    status: "editing",
    open: true,
    basePageId: 600,
    basePageSlug: "ssc-cgl-2026",
    baseContentSha256: contentSha256("PAGE"),
    ...extra
  };
}

function loadTx({ tableExists = true, byDraft = null, open = null, byEvent = null, byId = null } = {}) {
  jest.resetModules();
  const repo = {
    tableExists: jest.fn(async () => tableExists),
    findByDraftId: jest.fn(async () => byDraft),
    findOpenByRecruitmentId: jest.fn(async () => open),
    findByEventId: jest.fn(async () => byEvent),
    findById: jest.fn(async () => byId),
    markPublished: jest.fn(async () => true)
  };
  jest.doMock("../server/repositories/recruitmentUpdateWorkspace.repository", () => repo);
  const tx = require("../server/services/recruitmentPublishTransaction.service");
  return { tx, repo };
}
afterEach(() => {
  jest.dontMock("../server/repositories/recruitmentUpdateWorkspace.repository");
  jest.dontMock("../server/repositories/generatorDraft.repository");
  jest.dontMock("../server/repositories/recruitmentEvent.repository");
  jest.dontMock("../server/repositories/recruitment.repository");
  jest.dontMock("../server/services/associationAudit.service");
  jest.dontMock("../server/services/recruitmentUpdateWorkspace.service");
});

describe("evaluateWorkspaceForPublish — binding ids never authorize a recruitment publish", () => {
  const input = { draftId: 4, recruitmentId: 41, recruitmentEventId: 95 };

  test("bound draft without a workspace (legacy binding of an unbound draft + active event) → update_workspace_required", async () => {
    const { tx } = loadTx();
    await expect(tx.evaluateWorkspaceForPublish(input)).resolves.toMatchObject({ ok: false, httpStatus: 409, code: "update_workspace_required" });
  });

  test("another open update of the recruitment → other_pending_update_exists (409)", async () => {
    const { tx } = loadTx({ open: wsRow() });
    await expect(tx.evaluateWorkspaceForPublish(input)).resolves.toMatchObject({ ok: false, code: "other_pending_update_exists", pendingUpdate: { id: 5 } });
  });

  test("the bound event belongs to another draft's update (closed or open) → update_workspace_draft_mismatch", async () => {
    const { tx } = loadTx({ byEvent: wsRow({ status: "published", open: false, draftId: 12 }) });
    await expect(tx.evaluateWorkspaceForPublish(input)).resolves.toMatchObject({ ok: false, code: "update_workspace_draft_mismatch" });
  });

  test("store not migrated → fail closed (503) for a recruitment-bound draft; non-recruitment drafts unaffected", async () => {
    const { tx } = loadTx({ tableExists: false });
    await expect(tx.evaluateWorkspaceForPublish(input)).resolves.toMatchObject({ ok: false, httpStatus: 503, code: "update_workspace_store_unavailable" });
    await expect(tx.evaluateWorkspaceForPublish({ draftId: 4 })).resolves.toMatchObject({ ok: true, workspace: null });
  });

  test("forged / wrong client workspace id → refused; the workspace always comes from the draft", async () => {
    const { tx } = loadTx({ byDraft: wsRow({ draftId: 4, recruitmentEventId: 95 }) });
    await expect(tx.evaluateWorkspaceForPublish({ ...input, requestedWorkspaceId: 6 })).resolves.toMatchObject({ ok: false, code: "update_workspace_mismatch" });
    await expect(tx.evaluateWorkspaceForPublish({ ...input, requestedWorkspaceId: "6 OR 1=1" })).resolves.toMatchObject({ ok: false, httpStatus: 400 });
    await expect(tx.evaluateWorkspaceForPublish({ ...input, requestedWorkspaceId: 5 })).resolves.toMatchObject({ ok: true, workspace: { id: 5 } });
  });

  test("workspace of another recruitment / other event / discarded / published → refused", async () => {
    for (const [ws, code] of [
      [wsRow({ draftId: 4, recruitmentId: 77, recruitmentEventId: 95 }), "update_workspace_binding_mismatch"],
      [wsRow({ draftId: 4, recruitmentEventId: 96 }), "update_workspace_binding_mismatch"],
      [wsRow({ draftId: 4, recruitmentEventId: 95, status: "discarded", open: false }), "update_workspace_closed"],
      [wsRow({ draftId: 4, recruitmentEventId: 95, status: "published", open: false }), "update_workspace_closed"]
    ]) {
      const { tx } = loadTx({ byDraft: ws });
      await expect(tx.evaluateWorkspaceForPublish(input)).resolves.toMatchObject({ ok: false, code });
    }
  });

  test("a workspace that names another draft is refused", async () => {
    const { tx } = loadTx({ byDraft: wsRow({ draftId: 12, recruitmentEventId: 95 }) });
    await expect(tx.evaluateWorkspaceForPublish(input)).resolves.toMatchObject({ ok: false, code: "update_workspace_draft_mismatch" });
  });

  test("a non-recruitment draft that belongs to a workspace (binding detached) stays refused", async () => {
    const { tx } = loadTx({ byDraft: wsRow({ draftId: 4, status: "discarded", open: false }) });
    await expect(tx.evaluateWorkspaceForPublish({ draftId: 4 })).resolves.toMatchObject({ ok: false });
  });
});

describe("lockWorkspaceForPublish — re-checked under the locks", () => {
  const conn = { query: jest.fn(async () => [[]]) };
  const lockedEvent = { id: 90, recruitment_id: 41, event_type: "admit_card", status: "pending" };
  const args = (extra = {}) => ({ workspace: { id: 5 }, draftId: 77, recruitmentId: 41, recruitmentEventId: 90, pageRow: { id: 600, slug: "ssc-cgl-2026", raw_text: "PAGE" }, lockedEvent, ...extra });

  test("valid → workspace", async () => {
    const { tx } = loadTx({ byId: wsRow() });
    await expect(tx.lockWorkspaceForPublish(conn, args())).resolves.toMatchObject({ workspace: { id: 5 } });
  });

  test("event activated outside the publish (raw CRUD) → update_workspace_event_not_pending", async () => {
    const { tx } = loadTx({ byId: wsRow() });
    await expect(tx.lockWorkspaceForPublish(conn, args({ lockedEvent: { ...lockedEvent, status: "active" } }))).rejects.toMatchObject({ code: "update_workspace_event_not_pending" });
  });

  test("event type changed → update_workspace_event_mismatch", async () => {
    const { tx } = loadTx({ byId: wsRow() });
    await expect(tx.lockWorkspaceForPublish(conn, args({ lockedEvent: { ...lockedEvent, event_type: "result" } }))).rejects.toMatchObject({ code: "update_workspace_event_mismatch" });
  });

  test("stale base page is refused for delta updates too", async () => {
    const { tx } = loadTx({ byId: wsRow({ mode: "delta" }) });
    await expect(tx.lockWorkspaceForPublish(conn, args({ pageRow: { id: 600, slug: "ssc-cgl-2026", raw_text: "PAGE changed by someone" } }))).rejects.toMatchObject({
      code: "canonical_page_changed_since_update_started"
    });
  });

  test("a recruitment-bound publish without a workspace is refused inside the transaction", async () => {
    const { tx } = loadTx();
    await expect(tx.lockWorkspaceForPublish(conn, { workspace: null, storeReady: true, draftId: 4, recruitmentId: 41, recruitmentEventId: 95, pageRow: { id: 600 } })).rejects.toMatchObject({
      code: "update_workspace_required"
    });
  });

  test("page version records the replaced page's event type (read from the event row)", async () => {
    jest.resetModules();
    jest.doMock("../server/repositories/pageVersion.repository", () => ({
      tableExists: jest.fn(async () => true),
      findByPageAndDraft: jest.fn(async () => null),
      insertSnapshot: jest.fn(async () => ({ id: 1, versionNo: 1 }))
    }));
    const tx = require("../server/services/recruitmentPublishTransaction.service");
    const repo = require("../server/repositories/pageVersion.repository");
    const c = { query: jest.fn(async (sql) => (/SELECT event_type FROM recruitment_events/.test(sql) ? [[{ event_type: "answer_key" }]] : [[]])) };
    await tx.snapshotPageBeforeUpdate(c, { previousRow: { id: 600, slug: "p", raw_text: "x", recruitment_id: 41, recruitment_event_id: 85 }, required: true, draftId: 77, eventId: 90, eventType: "result" });
    expect(repo.insertSnapshot.mock.calls[0][1]).toMatchObject({ previousEventId: 85, previousEventType: "answer_key", replacedByEventType: "result" });
    jest.dontMock("../server/repositories/pageVersion.repository");
  });
});

describe("raw Timeline Event CRUD", () => {
  function loadEvents({ existing = null, history = {} } = {}) {
    jest.resetModules();
    const writes = [];
    const audits = [];
    const conn = {
      query: jest.fn(async (sql) => {
        const key = /FROM pages/.test(sql) ? "pages" : /FROM generator_drafts/.test(sql) ? "publishedDrafts" : /FROM recruitment_update_workspaces/.test(sql) ? "updates" : /FROM page_versions/.test(sql) ? "pageVersions" : null;
        return [[{ n: key ? history[key] || 0 : 0 }]];
      })
    };
    jest.doMock("../server/repositories/recruitmentEvent.repository", () => ({
      tableExists: jest.fn(async () => true),
      findRecruitmentEventByIdForUpdate: jest.fn(async () => existing),
      createRecruitmentEvent: jest.fn(async (row) => (writes.push(["create", row]), { id: 101, ...row })),
      updateRecruitmentEvent: jest.fn(async (id, row) => (writes.push(["update", id, row]), { id, ...row }))
    }));
    jest.doMock("../server/repositories/recruitment.repository", () => ({ getRecruitmentById: jest.fn(async () => ({ id: 41 })) }));
    jest.doMock("../server/services/recruitmentUpdateWorkspace.service", () => ({ assertEventNotInOpenUpdate: jest.fn(async () => {}) }));
    const real = jest.requireActual("../server/services/associationAudit.service");
    jest.doMock("../server/services/associationAudit.service", () => ({
      ...real,
      runAuditedAssociationChange: async (_meta, work) => work(conn),
      recordAssociationChange: async (_c, entry) => audits.push(entry)
    }));
    return { svc: require("../server/services/recruitmentEvent.service"), writes, audits };
  }
  const ADMIN = { actor: "admin", reason: "Official notice published today" };
  const ev = (extra = {}) => ({ id: 90, recruitment_id: 41, event_type: "admit_card", sequence_order: 40, status: "pending", ...extra });

  test("create: reason mandatory, audited; always pending (activation only through publish)", async () => {
    const first = loadEvents();
    await expect(first.svc.createRecruitmentEventByAdmin({ recruitment_id: 41, event_type: "result" }, { actor: "admin" })).rejects.toMatchObject({ code: "association_reason_required" });
    expect(first.writes).toEqual([]);
    for (const status of [undefined, "active", "superseded"]) {
      const { svc, writes, audits } = loadEvents();
      await svc.createRecruitmentEventByAdmin({ recruitment_id: 41, event_type: "result", ...(status ? { status } : {}) }, ADMIN);
      expect(writes[0][1]).toMatchObject({ status: "pending", event_type: "result" });
      expect(audits[0]).toMatchObject({ action: "recruitment_event.create", reason: ADMIN.reason, next: { status: "pending", eventType: "result" } });
    }
  });

  test("update: status is never changed by an admin edit; never the type of an event with publish history; allowed changes audited with reason", async () => {
    let t = loadEvents({ existing: ev() });
    await expect(t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: 41 }, { actor: "admin" })).rejects.toMatchObject({ code: "association_reason_required" });

    t = loadEvents({ existing: ev({ event_type: "result", status: "active" }), history: { pages: 1, pageVersions: 2 } });
    await expect(t.svc.updateRecruitmentEventByAdmin(90, { event_type: "answer_key" }, ADMIN)).rejects.toMatchObject({ code: "recruitment_event_has_publish_history" });
    await expect(t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: 41 }, ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "recruitment_event_sequence_locked" });
    expect(t.writes).toEqual([]);

    t = loadEvents({ existing: ev({ sequence_order: 40 }) });
    await t.svc.updateRecruitmentEventByAdmin(90, { sequence_order: 41, status: "active" }, ADMIN);
    expect(t.audits[0]).toMatchObject({ action: "recruitment_event.update", previous: { sequenceOrder: 40 }, next: { sequenceOrder: 41, status: "pending" } });

    t = loadEvents({ existing: ev() });
    await t.svc.updateRecruitmentEventByAdmin(90, { status: "cancelled" }, ADMIN);
    expect(t.writes[0][2]).toMatchObject({ status: "pending" });
  });
});

describe("Publish readiness runs the publish gates (shared functions)", () => {
  const { evaluatePublishReadiness, OVERALL, STATES } = require("../server/services/publishReadiness.service");
  const { evaluateDraftReviewState } = require("../server/lib/recruitment/publishReviewGuard");
  const { evaluateStageContent } = require("../server/lib/recruitment/stageContentValidation");
  const { evaluateDraftStageCompatibility } = require("../server/lib/recruitment/stageCompatibility");
  const { buildCombinedStageDraftText } = require("../server/lib/recruitment/combinedUpdateDraft");
  const PAGE = "[Section: Short Information]\nBody text of the page.\n\n[Section: Important Dates]\nLast Date : 30/09/2026\n\n[Section: Important Links]\nApply=https://x.gov.in/a";
  const combined = buildCombinedStageDraftText({ existingText: PAGE, eventType: "admit_card" }).text;
  const valid = combined.replace("[Section: Important Links]", "Admit Card : 20/11/2026\n\n[Section: Important Links]\nAdmit Card=https://x.gov.in/admit");
  const draft = (data) => ({ id: 77, status: "draft", recruitment_id: 41, recruitment_event_id: 90, payload: { title: "T", data, mergeApplied: true } });

  function deps({ data = valid, ws = { ok: true, workspace: { id: 5, mode: "combined", status: "editing", eventType: "admit_card" } }, event = { id: 90, recruitment_id: 41, event_type: "admit_card", status: "pending" }, check = null } = {}) {
    return {
      getDraftById: jest.fn(async () => draft(data)),
      listReviewItemsForDraft: jest.fn(async () => []),
      evaluateDraftForPublish: jest.fn(() => check || { ok: true, recruitmentId: 41, recruitmentEventId: 90, eventTypeHint: null }),
      evaluateDraftReviewState,
      resolvePublishLifecycle: jest.fn(async () => ({ ok: true, eventType: "admit_card", lifecycleUpdate: true })),
      lifecycleDeps: { getRecruitmentEvent: jest.fn(async () => event) },
      resolveCanonicalPublicPage: jest.fn(async () => ({ status: "unique", page: { slug: "p" } })),
      evaluateSamePagePublishGuard: jest.fn(() => ({ allowed: true })),
      isLifecycleUpdateEvent: () => true,
      buildPublishPreview: jest.fn(async () => ({ applies: true, gate: { allowed: true }, linkGate: { allowed: true }, existingText: PAGE, combinedText: data })),
      evaluateRejectedContentForPublish: jest.fn(async () => ({ ok: true })),
      evaluateWorkspaceForPublish: jest.fn(async () => ws),
      evaluateDraftStageCompatibility,
      evaluateStageContent
    };
  }
  const stateOf = (r, id) => r.checks.find((c) => c.id === id);

  test("valid combined update → ready by checked gates (never an authorization)", async () => {
    const r = await evaluatePublishReadiness(77, deps());
    expect(r.overall).toBe(OVERALL.READY_BY_CHECKED_GATES);
    expect(r.publishAuthorization).toBe(false);
    expect(r.savedContentSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  test("empty optional stage rows do not block; an empty non-stage row does", async () => {
    const optional = await evaluatePublishReadiness(77, deps({ data: combined.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nAdmit Card :") }));
    expect(stateOf(optional, "stage_content").state).not.toBe(STATES.BLOCKED);
    const blocked = await evaluatePublishReadiness(77, deps({ data: combined.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nCentre :") }));
    expect(stateOf(blocked, "stage_content")).toMatchObject({ state: STATES.BLOCKED, code: "combined_update_placeholders" });
    expect(blocked.overall).toBe(OVERALL.BLOCKED);
  });

  test("missing workspace → update_workspace BLOCKED", async () => {
    const r = await evaluatePublishReadiness(77, deps({ ws: { ok: false, code: "update_workspace_required", message: "no workspace" } }));
    expect(stateOf(r, "update_workspace")).toMatchObject({ state: STATES.BLOCKED, code: "update_workspace_required" });
    expect(r.overall).toBe(OVERALL.BLOCKED);
  });

  test("missing event → stage_event BLOCKED", async () => {
    const r = await evaluatePublishReadiness(77, deps({ check: { ok: true, recruitmentId: 41, recruitmentEventId: null } }));
    expect(stateOf(r, "stage_event")).toMatchObject({ state: STATES.BLOCKED, code: "recruitment_event_required" });
    expect(r.overall).toBe(OVERALL.BLOCKED);
  });

  test("wrong stage (event of another stage than the update / not pending) → stage_event BLOCKED", async () => {
    const wrong = await evaluatePublishReadiness(77, deps({ event: { id: 90, recruitment_id: 41, event_type: "result", status: "pending" } }));
    expect(stateOf(wrong, "stage_event")).toMatchObject({ state: STATES.BLOCKED, code: "update_workspace_event_mismatch" });
    const active = await evaluatePublishReadiness(77, deps({ event: { id: 90, recruitment_id: 41, event_type: "admit_card", status: "active" } }));
    expect(stateOf(active, "stage_event")).toMatchObject({ state: STATES.BLOCKED, code: "update_workspace_event_not_pending" });
  });
});
