"use strict";

/**
 * Unit coverage of the unified recruitment publish workflow: stage compatibility, Combined Update
 * Draft content, the in-transaction publish steps (fake connection) and the integrity report's
 * read-only guarantees. No MySQL, no files. Real-MySQL coverage: recruitmentUnifiedPublish.isolatedDb.local.js
 */

const stage = require("../server/lib/recruitment/stageCompatibility");
const { buildCombinedStageDraftText, evaluateCombinedDraftPlaceholders, contentSha256 } = require("../server/lib/recruitment/combinedUpdateDraft");

const PAGE = `[Section: Short Information]
SSC CGL 2026 notification for 17727 posts.

[Section: Important Dates]
Application Start : 01/09/2026
Last Date : 30/09/2026

[Section: Application Fee]
General / OBC : 100/-

[Section: Age Limit]
18 to 32 Years

[Section: Important Links]
Apply Online=https://ssc.gov.in/apply
Notification=https://ssc.gov.in/cgl.pdf`;

describe("stage compatibility (template / extraction stage never decides the event)", () => {
  test("document family vs bound event", () => {
    expect(stage.evaluateFamilyEventCompatibility("ADMIT_CARD", "admit_card").ok).toBe(true);
    expect(stage.evaluateFamilyEventCompatibility("ADMIT_CARD", "result")).toMatchObject({ ok: false, code: "document_family_event_mismatch" });
    expect(stage.evaluateFamilyEventCompatibility("RESULT", "final_result").ok).toBe(true);
    expect(stage.evaluateFamilyEventCompatibility("IMPORTANT_NOTICE", "result")).toMatchObject({ ok: true, generic: true });
  });

  test("draft template stage / stage updates vs bound event", () => {
    expect(stage.evaluateDraftStageCompatibility({ draftTemplate: { ref: "builtin:ADMIT_CARD", stage: "ADMIT_CARD" } }, "admit_card").ok).toBe(true);
    expect(stage.evaluateDraftStageCompatibility({ draftTemplate: { ref: "builtin:ADMIT_CARD", stage: "ADMIT_CARD" } }, "result")).toMatchObject({
      ok: false,
      code: "template_stage_event_mismatch",
      declaredBy: "draftTemplate"
    });
    expect(
      stage.evaluateDraftStageCompatibility({ draftTemplateStageUpdates: [{ stage: "ANSWER_KEY" }] }, "result")
    ).toMatchObject({ ok: false, declaredBy: "draftTemplateStageUpdates" });
    expect(stage.evaluateDraftStageCompatibility({ templateExtraction: { classification: { family: "RESULT" } } }, "admit_card")).toMatchObject({
      ok: false,
      code: "document_family_event_mismatch"
    });
  });

  test("a stage page status is set only by the matching event", () => {
    expect(stage.evaluatePageStatusForStage({ requestedStatus: "admit card", existingStatus: "latest job", eventType: "admit_card" }).ok).toBe(true);
    expect(stage.evaluatePageStatusForStage({ requestedStatus: "result", existingStatus: "latest job", eventType: "admit_card" })).toMatchObject({
      ok: false,
      code: "page_status_stage_mismatch"
    });
    expect(stage.evaluatePageStatusForStage({ requestedStatus: "admit card", existingStatus: "admit card", eventType: "correction" }).ok).toBe(true);
    expect(stage.evaluatePageStatusForStage({ requestedStatus: "latest job", existingStatus: "admit card", eventType: "correction" }).ok).toBe(true);
    expect(stage.evaluatePageStatusForStage({ requestedStatus: "result", existingStatus: "document", eventType: "dv" }).ok).toBe(true);
    expect(stage.evaluatePageStatusForStage({ requestedStatus: "result", existingStatus: "result", eventType: "medical" }).ok).toBe(true);
    expect(stage.evaluatePageStatusForStage({ requestedStatus: "result", existingStatus: "latest job", eventType: "joining" }).ok).toBe(true);
    expect(stage.evaluatePageStatusForStage({ requestedStatus: "admit card", existingStatus: "result", eventType: "dv" })).toMatchObject({
      ok: false,
      code: "page_status_stage_mismatch"
    });
  });
});

describe("Combined Update Draft content (scenario 14)", () => {
  test("keeps every published section and does not insert empty stage rows", () => {
    const out = buildCombinedStageDraftText({ existingText: PAGE, eventType: "admit_card" });
    for (const kept of ["17727 posts", "Application Start : 01/09/2026", "General / OBC : 100/-", "18 to 32 Years", "Apply Online=https://ssc.gov.in/apply"])
      expect(out.text).toContain(kept);
    expect(out.text).not.toMatch(/^Admit Card :$/m);
    expect(out.text).not.toMatch(/^Admit Card =$/m);
    expect((out.text.match(/\[Section: Important Dates\]/g) || []).length).toBe(1);
    expect(out.text).not.toMatch(/\[Section: Admit Card/);
    expect(out.addedRows).toEqual([]);
    expect(out.baseContentSha256).toBe(contentSha256(PAGE));
    expect(evaluateCombinedDraftPlaceholders(out.text, { eventType: "admit_card" }).ok).toBe(true);
  });

  test("official notice content is merged into the existing sections; a row already present is not duplicated", () => {
    const update = "[Section: Important Dates]\nAdmit Card : 10/11/2026\n\n[Section: Important Links]\nAdmit Card=https://ssc.gov.in/admit";
    const out = buildCombinedStageDraftText({ existingText: PAGE, eventType: "admit_card", updateText: update });
    expect(out.mergedUpdate).toBe(true);
    expect(out.text).toContain("Admit Card : 10/11/2026");
    expect(out.text).toContain("Admit Card=https://ssc.gov.in/admit");
    expect(out.addedRows).toEqual([]);
    expect(evaluateCombinedDraftPlaceholders(out.text).ok).toBe(true);
  });

  test("an empty optional stage row does not block; an empty non-stage row does", () => {
    const out = buildCombinedStageDraftText({ existingText: PAGE, eventType: "result" });
    expect(evaluateCombinedDraftPlaceholders(out.text, { eventType: "result" }).ok).toBe(true);
    const emptyStage = out.text.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nResult :");
    expect(evaluateCombinedDraftPlaceholders(emptyStage, { eventType: "result" }).ok).toBe(true);
    const emptyOther = out.text.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nCentre :");
    expect(evaluateCombinedDraftPlaceholders(emptyOther, { eventType: "result" })).toMatchObject({ ok: false, code: "combined_update_placeholders" });
  });

  test("a page without Important Dates / Links is not given empty stage sections", () => {
    const out = buildCombinedStageDraftText({ existingText: "[Section: Short Information]\nBody text here.\n\n[Section: Vacancy]\nTotal : 10", eventType: "answer_key" });
    const titles = [...out.text.matchAll(/\[Section: ([^\]]+)\]/g)].map((m) => m[1]);
    expect(titles).toEqual(["Short Information", "Vacancy"]);
    expect(out.addedRows).toEqual([]);
  });
});

/* ----------------------------- in-transaction steps ----------------------------- */

function fakeConn({ workspaces = [], events = [], pages = [], versions = [], tables = ["page_versions", "recruitment_update_workspaces"] } = {}) {
  const calls = [];
  const conn = {
    calls,
    query: jest.fn(async (sql, params = []) => {
      calls.push({ sql, params });
      if (/information_schema\.tables/.test(sql)) return [tables.includes(params[0]) ? [{ ok: 1 }] : []];
      if (/FROM recruitment_update_workspaces WHERE id = \?/.test(sql)) return [workspaces.filter((w) => w.id === params[0])];
      if (/FROM recruitment_update_workspaces WHERE open_recruitment_id = \?/.test(sql)) return [workspaces.filter((w) => w.open_recruitment_id === params[0])];
      if (/UPDATE recruitment_update_workspaces/.test(sql)) return [{ affectedRows: 1 }];
      if (/COALESCE\(MAX\(version_no\)/.test(sql)) return [[{ v: versions.length }]];
      if (/FROM page_versions WHERE page_id = \? AND replaced_by_draft_id = \?/.test(sql))
        return [versions.filter((v) => v.page_id === params[0] && v.replaced_by_draft_id === params[1])];
      if (/INSERT INTO page_versions/.test(sql)) {
        versions.push({ id: 300 + versions.length, page_id: params[0], version_no: params[1], replaced_by_draft_id: params[15] });
        return [{ insertId: 300 + versions.length - 1, affectedRows: 1 }];
      }
      if (/UPDATE recruitment_events SET status = 'active'/.test(sql)) return [{ affectedRows: 1 }];
      if (/SELECT id FROM recruitment_events WHERE recruitment_id = \? AND event_type = \? AND status = 'active' AND id < \?/.test(sql))
        return [events.filter((e) => e.recruitment_id === params[0] && e.event_type === params[1] && e.status === "active" && e.id < params[2])];
      if (/UPDATE recruitment_events SET status = 'superseded'/.test(sql)) return [{ affectedRows: params.length }];
      if (/UPDATE pages SET recruitment_id/.test(sql)) return [{ affectedRows: pages.includes(params[2]) ? 1 : 0 }];
      if (/INSERT INTO automation_audit_log/.test(sql)) return [{ insertId: 1, affectedRows: 1 }];
      if (/UPDATE recruitments SET lifecycle_state/.test(sql)) return [{ affectedRows: 1 }];
      return [[]];
    })
  };
  return conn;
}

describe("publish transaction steps (scenarios 15–18)", () => {
  let tx;
  beforeEach(() => {
    jest.resetModules();
    tx = require("../server/services/recruitmentPublishTransaction.service");
  });

  const openWs = (extra = {}) => ({
    id: 5,
    recruitment_id: 41,
    recruitment_event_id: 90,
    draft_id: 77,
    event_type: "admit_card",
    mode: "combined",
    status: "editing",
    open_recruitment_id: 41,
    base_page_id: 600,
    base_page_slug: "ssc-cgl-2026",
    base_content_sha256: contentSha256(PAGE),
    ...extra
  });

  test("snapshot is mandatory for a recruitment-bound publish when the version store is missing (fail closed)", async () => {
    const conn = fakeConn({ tables: [] });
    await expect(
      tx.snapshotPageBeforeUpdate(conn, { previousRow: { id: 600, slug: "ssc-cgl-2026", raw_text: PAGE }, required: true, draftId: 77 })
    ).rejects.toMatchObject({ publishStep: true, statusCode: 503, code: "page_version_store_unavailable" });
    await expect(tx.snapshotPageBeforeUpdate(conn, { previousRow: { id: 600, slug: "x", raw_text: PAGE }, required: false })).resolves.toMatchObject({ skipped: true });
  });

  test("snapshot stores the previous content with hash, events, draft and actor; repeated publish reuses it (no duplicate version)", async () => {
    const conn = fakeConn();
    const prev = { id: 600, slug: "ssc-cgl-2026", title: "SSC CGL 2026", status: "latest job", raw_text: PAGE, content: "<html/>", recruitment_id: 41, recruitment_event_id: 80 };
    const first = await tx.snapshotPageBeforeUpdate(conn, { previousRow: prev, required: true, draftId: 77, workspaceId: 5, eventId: 90, eventType: "admit_card", actor: "editor", changeSummary: "Admit Card update" });
    expect(first).toMatchObject({ skipped: false, reused: false, versionNo: 1 });
    const insert = conn.calls.find((c) => /INSERT INTO page_versions/.test(c.sql));
    expect(insert.params).toEqual(expect.arrayContaining([600, 1, 41, "pre_publish_update", "ssc-cgl-2026", PAGE, contentSha256(PAGE), 80, 90, "admit_card", 77, 5, "editor"]));
    const again = await tx.snapshotPageBeforeUpdate(conn, { previousRow: prev, required: true, draftId: 77 });
    expect(again).toMatchObject({ reused: true, versionId: first.versionId });
    expect(conn.calls.filter((c) => /INSERT INTO page_versions/.test(c.sql))).toHaveLength(1);
  });

  test("lifecycle: pending event activated, older active same-type superseded, page linked, projection + workspace in the same connection", async () => {
    const conn = fakeConn({ events: [{ id: 70, recruitment_id: 41, event_type: "admit_card", status: "active" }], pages: [600] });
    const out = await tx.applyLifecycleInTransaction(conn, {
      recruitmentId: 41,
      recruitmentEventId: 90,
      eventType: "admit_card",
      lockedEvent: { id: 90, recruitment_id: 41, event_type: "admit_card", status: "pending" },
      projectStage: true,
      pageId: 600,
      previousLinkage: { recruitmentId: 41, recruitmentEventId: 80 },
      workspace: { id: 5 },
      pageVersionId: 300,
      audit: { actor: "editor" }
    });
    expect(out).toMatchObject({ applied: true, eventActivated: true, supersededEventIds: [70], lifecycleState: expect.any(String), workspacePublished: true });
    expect(out.linkage).toMatchObject({ changed: true, next: { recruitmentId: 41, recruitmentEventId: 90 } });
    const order = conn.calls.map((c) => c.sql.trim().split(/\s+/).slice(0, 3).join(" "));
    expect(order.indexOf("UPDATE recruitment_events SET")).toBeLessThan(order.lastIndexOf("UPDATE recruitment_update_workspaces SET"));
  });

  test("a page owned by another recruitment is never relinked", async () => {
    const conn = fakeConn({ pages: [600] });
    await expect(
      tx.applyLifecycleInTransaction(conn, { recruitmentId: 41, recruitmentEventId: 90, eventType: "result", lockedEvent: { status: "active" }, pageId: 600, previousLinkage: { recruitmentId: 99, recruitmentEventId: 1 }, audit: { actor: "e" } })
    ).rejects.toMatchObject({ code: "page_owned_by_other_recruitment" });
  });

  test("workspace checks: closed, mismatched binding, other open update, and page changed since start (concurrent update)", async () => {
    const closed = fakeConn({ workspaces: [openWs({ status: "discarded", open_recruitment_id: null })] });
    await expect(
      tx.lockWorkspaceForPublish(closed, { workspace: { id: 5 }, draftId: 77, recruitmentId: 41, recruitmentEventId: 90, pageRow: { id: 600, raw_text: PAGE } })
    ).rejects.toMatchObject({ code: "update_workspace_closed" });

    const open = fakeConn({ workspaces: [openWs()] });
    await expect(
      tx.lockWorkspaceForPublish(open, { workspace: { id: 5 }, draftId: 77, recruitmentId: 41, recruitmentEventId: 91, pageRow: { id: 600, raw_text: PAGE } })
    ).rejects.toMatchObject({ code: "update_workspace_binding_mismatch" });
    await expect(
      tx.lockWorkspaceForPublish(open, { workspace: { id: 5 }, draftId: 77, recruitmentId: 41, recruitmentEventId: 90, pageRow: { id: 600, slug: "ssc-cgl-2026", raw_text: `${PAGE}\nEdited by another publish` } })
    ).rejects.toMatchObject({ code: "canonical_page_changed_since_update_started" });
    await expect(
      tx.lockWorkspaceForPublish(open, { workspace: { id: 5 }, draftId: 77, recruitmentId: 41, recruitmentEventId: 90, pageRow: { id: 601, raw_text: PAGE } })
    ).rejects.toMatchObject({ code: "update_workspace_page_mismatch" });
    await expect(
      tx.lockWorkspaceForPublish(open, { workspace: { id: 5 }, draftId: 77, recruitmentId: 41, recruitmentEventId: 90, pageRow: { id: 600, raw_text: PAGE } })
    ).resolves.toMatchObject({ workspace: { id: 5, mode: "combined" } });
    // A draft without a workspace cannot publish while another update of the recruitment is open.
    await expect(
      tx.lockWorkspaceForPublish(open, { workspace: null, storeReady: true, draftId: 99, recruitmentId: 41, recruitmentEventId: 92, pageRow: { id: 600 } })
    ).rejects.toMatchObject({ code: "other_pending_update_exists" });
  });
});

/* ----------------------------- integrity report ----------------------------- */

describe("integrity report and backfill (scenarios 19–20)", () => {
  function loadIntegrity({ rowsFor = () => [], env = {} } = {}) {
    jest.resetModules();
    const statements = [];
    const conn = {
      query: jest.fn(async (sql, params) => {
        statements.push(sql);
        if (/^START TRANSACTION READ ONLY|^ROLLBACK/.test(sql)) return [[]];
        if (/information_schema\.tables/.test(sql))
          return [["generator_drafts", "pages", "recruitments", "recruitment_events", "recruitment_update_workspaces", "page_versions"].map((name) => ({ name }))];
        return [rowsFor(sql, params)];
      }),
      release: jest.fn()
    };
    jest.doMock("../server/config/db", () => ({ getConnection: jest.fn(async () => conn), query: jest.fn(async () => [[]]) }));
    Object.assign(process.env, env);
    const svc = require("../server/services/recruitmentIntegrity.service");
    return { svc, statements, conn };
  }
  afterEach(() => {
    delete process.env.RECRUITMENT_LIFECYCLE_BACKFILL_ENABLED;
    jest.dontMock("../server/config/db");
  });

  test("the report runs only SELECTs inside a READ ONLY transaction that is rolled back", async () => {
    const { svc, statements, conn } = loadIntegrity({
      rowsFor: (sql) =>
        /FROM generator_drafts WHERE status = 'draft' ORDER BY id/.test(sql)
          ? [{ id: 5, title: "Admit", recruitment_id: 41, recruitment_event_id: null, payload: JSON.stringify({ mergeContext: { event: { id: 90 } } }) }]
          : []
    });
    const report = await svc.buildReport();
    expect(statements[0]).toBe("START TRANSACTION READ ONLY");
    expect(statements[statements.length - 1]).toBe("ROLLBACK");
    for (const sql of statements.slice(1, -1)) expect(sql.trim()).toMatch(/^SELECT\b/i);
    expect(conn.release).toHaveBeenCalled();
    expect(report.readOnly).toBe(true);
    expect(report.rows).toEqual([expect.objectContaining({ issue: "draft_missing_event_id", ids: expect.objectContaining({ draftId: 5, recruitmentId: 41, hintEventId: 90 }) })]);
    expect(svc.reportToCsv(report)).toMatch(/^issue,severity,ids,detail,suggested_action\ndraft_missing_event_id,warning,/);
  });

  test("backfill is OFF by default; apply refuses before reading or writing anything", async () => {
    const { svc, statements } = loadIntegrity();
    expect(svc.isBackfillEnabled()).toBe(false);
    await expect(
      svc.applyProposal({ proposalKey: "bind_draft_event:draft:5", expectedBefore: { recruitmentId: 41, recruitmentEventId: null }, confirm: true, reason: "verified against notice", audit: { actor: "admin" } })
    ).rejects.toMatchObject({ statusCode: 403, code: "backfill_disabled" });
    await expect(svc.rollbackAction(1, { confirm: true, reason: "undo this binding", audit: { actor: "admin" } })).rejects.toMatchObject({ code: "backfill_disabled" });
    expect(statements).toEqual([]);
  });

  test("with the flag on, confirmation and a reason are still mandatory", async () => {
    const { svc } = loadIntegrity({ env: { RECRUITMENT_LIFECYCLE_BACKFILL_ENABLED: "true" } });
    await expect(svc.applyProposal({ proposalKey: "k", expectedBefore: {}, confirm: false, reason: "long enough reason", audit: { actor: "a" } })).rejects.toMatchObject({
      code: "backfill_confirmation_required"
    });
    await expect(svc.applyProposal({ proposalKey: "k", expectedBefore: {}, confirm: true, reason: "short", audit: { actor: "a" } })).rejects.toMatchObject({
      code: "association_reason_required"
    });
  });
});
