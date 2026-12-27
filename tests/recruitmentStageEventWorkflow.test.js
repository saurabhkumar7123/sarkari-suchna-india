"use strict";

/**
 * Recruitment → Template Builder draft → Stage Event → Generator publish workflow:
 *   - Add Stage (first Notification) links the recruitment's existing draft instead of asking for pasted text;
 *   - a draft can be attached to an existing pending stage event (or a new one), with the classification
 *     check kept (an Admit Card stage on a NEW_RECRUITMENT document stays refused);
 *   - a binding to a cancelled / discarded event is stale and can be replaced; a published one never moves;
 *   - stage options report live event status, availability and compatibility.
 * Repositories are mocked.
 */

const RID = 2;
const DRAFT_ID = 3;
const AUDIT = { actor: "editor", workflow: "test" };

function templateDraft(extra = {}) {
  return {
    id: DRAFT_ID,
    title: "UPSSSC Junior Assistant 2026",
    slug_hint: null,
    status: "draft",
    recruitment_id: RID,
    recruitment_event_id: null,
    published_at: null,
    payload: {
      title: "UPSSSC Junior Assistant 2026",
      data: "[Section: Short Information]\nUPSSSC Junior Assistant notification.",
      templateExtraction: { classification: { family: "NEW_RECRUITMENT" }, template: { name: "Universal Recruitment", documentFamily: "NEW_RECRUITMENT" } }
    },
    ...extra
  };
}

function load({ draft = templateDraft(), events = [], workspaces = [], page = null, schemaReady = true, otherDraftForEvent = null } = {}) {
  jest.resetModules();
  const conn = {
    query: jest.fn(async (sql, params = []) => {
      if (/INSERT INTO recruitment_events/.test(sql)) return [{ insertId: 501, affectedRows: 1 }];
      if (/FROM pages WHERE id = \? LIMIT 1 FOR UPDATE/.test(sql)) return [[page]];
      if (/FROM generator_drafts WHERE recruitment_event_id = \? AND id <> \?/.test(sql)) return [otherDraftForEvent ? [{ id: otherDraftForEvent }] : []];
      if (/FROM recruitment_events e/.test(sql)) {
        const rid = Number(params[0]);
        const type = params[1];
        const match = events.find(
          (event) =>
            Number(event.recruitment_id) === rid &&
            event.event_type === type &&
            String(event.status).toLowerCase() === "pending" &&
            !workspaces.some((workspace) => Number(workspace.recruitmentEventId) === Number(event.id))
        );
        return [match ? [{ id: match.id }] : []];
      }
      return [[]];
    })
  };
  const eventById = (id) => events.find((e) => Number(e.id) === Number(id)) || null;
  const drafts = {
    countByStatus: jest.fn(async () => 0),
    findRecruitmentDraftId: jest.fn(async () => (draft && draft.recruitment_id === RID ? draft.id : null)),
    findById: jest.fn(async (id) => (draft && Number(id) === draft.id ? draft : null)),
    findByIdForUpdate: jest.fn(async (_c, id) => (draft && Number(id) === draft.id ? draft : null)),
    reopenDraftForStage: jest.fn(async () => true),
    insertDraft: jest.fn(async () => 60),
    updateDraftLinkage: jest.fn(async () => true),
    assertDraftQuotaInTransaction: jest.fn(async () => 1),
    listDraftsByRecruitmentId: jest.fn(async () => (draft ? [{ id: draft.id, status: draft.status, recruitment_id: RID, recruitment_event_id: draft.recruitment_event_id }] : []))
  };
  const ws = {
    tableExists: jest.fn(async () => true),
    findOpenByRecruitmentId: jest.fn(async () => workspaces.find((w) => w.open) || null),
    findByDraftId: jest.fn(async (id) => workspaces.find((w) => w.draftId === Number(id)) || null),
    findByEventId: jest.fn(async (id) => workspaces.find((w) => w.recruitmentEventId === Number(id)) || null),
    listByRecruitmentId: jest.fn(async () => workspaces),
    singleDraftSchemaReady: jest.fn(async () => schemaReady),
    insertWorkspace: jest.fn(async () => 900),
    findById: jest.fn(async (id) => ({ id, recruitmentId: RID, draftId: DRAFT_ID, eventType: "notification", status: "editing", open: true }))
  };
  const audit = {
    runAuditedAssociationChange: jest.fn(async (_meta, work) => work(conn)),
    recordAssociationChange: jest.fn(async () => ({})),
    associationOf: (row) => ({
      recruitmentId: row && row.recruitment_id != null ? Number(row.recruitment_id) : null,
      recruitmentEventId: row && row.recruitment_event_id != null ? Number(row.recruitment_event_id) : null
    }),
    normalizeReason: (r) => r || null
  };
  jest.doMock("../server/repositories/generatorDraft.repository", () => drafts);
  jest.doMock("../server/repositories/recruitmentUpdateWorkspace.repository", () => ws);
  jest.doMock("../server/repositories/recruitment.repository", () => ({
    getRecruitmentById: jest.fn(async (id) => (Number(id) === RID ? { id: RID, title: "UPSSSC Junior Assistant 2026" } : null)),
    findRecruitmentByIdForUpdate: jest.fn(async () => ({ id: RID }))
  }));
  jest.doMock("../server/repositories/recruitmentEvent.repository", () => ({
    getRecruitmentEventById: jest.fn(async (id) => eventById(id)),
    findRecruitmentEventByIdForUpdate: jest.fn(async (_c, id) => eventById(id)),
    listRecruitmentEventsByRecruitmentId: jest.fn(async () => ({ data: events.map((e, i) => ({ event_no: i + 1, ...e })) }))
  }));
  jest.doMock("../server/repositories/page.repository", () => ({ findAdminPageBySlug: jest.fn(async () => (page ? { ...page } : null)) }));
  jest.doMock("../server/services/associationAudit.service", () => audit);
  jest.doMock("../server/services/recruitmentPageLink.service", () => ({
    resolveCanonicalPublicPage: jest.fn(async () =>
      page ? { status: "unique", page: { id: page.id, slug: page.slug }, pages: [{ id: page.id, slug: page.slug }] } : { status: "none", page: null, pages: [] }
    ),
    findTrashedRecruitmentPages: jest.fn(async () => [])
  }));
  const service = require("../server/services/recruitmentUpdateWorkspace.service");
  return { service, conn, drafts, ws, audit };
}

const insertedEvent = (conn) => conn.query.mock.calls.some(([sql]) => /INSERT INTO recruitment_events/.test(sql));

afterEach(() => {
  for (const m of [
    "../server/repositories/generatorDraft.repository",
    "../server/repositories/recruitmentUpdateWorkspace.repository",
    "../server/repositories/recruitment.repository",
    "../server/repositories/recruitmentEvent.repository",
    "../server/repositories/page.repository",
    "../server/services/associationAudit.service",
    "../server/services/recruitmentPageLink.service"
  ])
    jest.dontMock(m);
});

describe("Recruitment Detail → Add Stage links the recruitment's existing draft", () => {
  test("a first Notification without pasted text attaches the Template Builder draft to a new pending event", async () => {
    const { service, conn, drafts, ws } = load();
    const out = await service.startStageUpdate({ recruitmentId: RID, eventType: "notification", audit: AUDIT, source: "recruitment_detail" });
    expect(out.attachedExistingDraft).toBe(true);
    expect(insertedEvent(conn)).toBe(true);
    expect(drafts.updateDraftLinkage).toHaveBeenCalledWith(DRAFT_ID, { recruitmentId: RID, recruitmentEventId: 501 }, conn);
    expect(ws.insertWorkspace).toHaveBeenCalledWith(conn, expect.objectContaining({ draftId: DRAFT_ID, recruitmentEventId: 501, eventType: "notification", mode: "delta" }));
    expect(drafts.insertDraft).not.toHaveBeenCalled();
    expect(drafts.reopenDraftForStage).not.toHaveBeenCalled();
  });

  test("Add Stage reuses an unclaimed pending event of the same stage", async () => {
    const pending = { id: 77, recruitment_id: RID, event_type: "notification", status: "pending" };
    const { service, conn, drafts } = load({ events: [pending] });
    const out = await service.startStageUpdate({ recruitmentId: RID, eventType: "notification", audit: AUDIT, source: "recruitment_detail" });
    expect(insertedEvent(conn)).toBe(false);
    expect(out.recruitmentEventId).toBe(77);
    expect(drafts.updateDraftLinkage).toHaveBeenCalledWith(DRAFT_ID, { recruitmentId: RID, recruitmentEventId: 77 }, conn);
    expect(drafts.insertDraft).not.toHaveBeenCalled();
  });

  test("without a draft and without content the first Notification is still refused", async () => {
    const { service, conn } = load({ draft: null });
    await expect(service.startStageUpdate({ recruitmentId: RID, eventType: "notification", audit: AUDIT })).rejects.toMatchObject({ statusCode: 400, code: "update_content_required" });
    expect(insertedEvent(conn)).toBe(false);
  });
});

describe("attach a draft to an existing pending stage event", () => {
  const pendingNotification = { id: 77, recruitment_id: RID, event_type: "notification", status: "pending" };

  test("the chosen pending event is used; no new event is created", async () => {
    const { service, conn, drafts, ws, audit } = load({ events: [pendingNotification] });
    const out = await service.attachDraftToStage({ draftId: DRAFT_ID, recruitmentId: RID, recruitmentEventId: 77, audit: AUDIT });
    expect(insertedEvent(conn)).toBe(false);
    expect(drafts.updateDraftLinkage).toHaveBeenCalledWith(DRAFT_ID, { recruitmentId: RID, recruitmentEventId: 77 }, conn);
    expect(ws.insertWorkspace).toHaveBeenCalledWith(conn, expect.objectContaining({ recruitmentEventId: 77, eventType: "notification" }));
    expect(out.recruitmentEventId).toBe(77);
    expect(audit.recordAssociationChange).toHaveBeenCalledWith(conn, expect.objectContaining({ extra: expect.objectContaining({ adoptedExistingEvent: true }) }));
  });

  test.each([
    ["another recruitment", { ...pendingNotification, recruitment_id: 9 }, "recruitment_event_binding_conflict"],
    ["not pending", { ...pendingNotification, status: "active" }, "recruitment_event_not_pending"]
  ])("an event of %s is refused", async (_name, event, code) => {
    const { service, ws } = load({ events: [event] });
    await expect(service.attachDraftToStage({ draftId: DRAFT_ID, recruitmentId: RID, recruitmentEventId: 77, audit: AUDIT })).rejects.toMatchObject({ code });
    expect(ws.insertWorkspace).not.toHaveBeenCalled();
  });

  test("an event that already belongs to an update or to another draft is refused", async () => {
    const claimed = load({ events: [pendingNotification], workspaces: [{ id: 5, recruitmentEventId: 77, draftId: 40, status: "discarded", open: false }] });
    await expect(claimed.service.attachDraftToStage({ draftId: DRAFT_ID, recruitmentId: RID, recruitmentEventId: 77, audit: AUDIT })).rejects.toMatchObject({ code: "recruitment_event_claimed" });
    const otherDraft = load({ events: [pendingNotification], otherDraftForEvent: 41 });
    await expect(otherDraft.service.attachDraftToStage({ draftId: DRAFT_ID, recruitmentId: RID, recruitmentEventId: 77, audit: AUDIT })).rejects.toMatchObject({
      code: "recruitment_event_bound_to_other_draft"
    });
  });

  test("a stage type that contradicts the chosen event is refused", async () => {
    const { service } = load({ events: [pendingNotification] });
    await expect(service.attachDraftToStage({ draftId: DRAFT_ID, recruitmentId: RID, recruitmentEventId: 77, eventType: "short_notification", audit: AUDIT })).rejects.toMatchObject({
      code: "recruitment_event_type_mismatch"
    });
  });

  test("the classification check stays: an Admit Card stage on a NEW_RECRUITMENT document is refused", async () => {
    const { service, conn, ws } = load({ page: { id: 600, slug: "upsssc-ja-2026", raw_text: "x", recruitment_id: RID, deleted: 0 } });
    await expect(service.attachDraftToStage({ draftId: DRAFT_ID, recruitmentId: RID, eventType: "admit_card", audit: AUDIT })).rejects.toMatchObject({
      statusCode: 409,
      code: "document_family_event_mismatch"
    });
    expect(insertedEvent(conn)).toBe(false);
    expect(ws.insertWorkspace).not.toHaveBeenCalled();
  });
});

describe("stale and published bindings", () => {
  test("a binding to a cancelled event is replaced by the chosen stage", async () => {
    const draft = templateDraft({ recruitment_event_id: 70 });
    const { service, conn, drafts, audit } = load({ draft, events: [{ id: 70, recruitment_id: RID, event_type: "short_notification", status: "cancelled" }] });
    await service.attachDraftToStage({ draftId: DRAFT_ID, recruitmentId: RID, eventType: "notification", audit: AUDIT });
    expect(insertedEvent(conn)).toBe(true);
    expect(drafts.updateDraftLinkage).toHaveBeenCalledWith(DRAFT_ID, { recruitmentId: RID, recruitmentEventId: 501 }, conn);
    expect(audit.recordAssociationChange).toHaveBeenCalledWith(conn, expect.objectContaining({ extra: expect.objectContaining({ replacedEventId: 70 }) }));
  });

  test("a draft whose earlier update was discarded can become the next update (single-draft schema)", async () => {
    const draft = templateDraft({ recruitment_event_id: 70 });
    const events = [{ id: 70, recruitment_id: RID, event_type: "short_notification", status: "pending" }];
    const workspaces = [{ id: 8, recruitmentEventId: 70, draftId: DRAFT_ID, status: "discarded", open: false }];
    const ready = load({ draft, events, workspaces });
    await ready.service.attachDraftToStage({ draftId: DRAFT_ID, recruitmentId: RID, eventType: "notification", audit: AUDIT });
    expect(ready.ws.insertWorkspace).toHaveBeenCalled();
    const legacy = load({ draft, events, workspaces, schemaReady: false });
    await expect(legacy.service.attachDraftToStage({ draftId: DRAFT_ID, recruitmentId: RID, eventType: "notification", audit: AUDIT })).rejects.toMatchObject({ code: "draft_has_update_workspace" });
  });

  test("a draft bound to a published (active) event is never moved", async () => {
    const draft = templateDraft({ recruitment_event_id: 70 });
    const { service, ws } = load({ draft, events: [{ id: 70, recruitment_id: RID, event_type: "notification", status: "active" }] });
    await expect(service.attachDraftToStage({ draftId: DRAFT_ID, recruitmentId: RID, eventType: "notification", audit: AUDIT })).rejects.toMatchObject({ code: "draft_already_bound_to_event" });
    expect(ws.insertWorkspace).not.toHaveBeenCalled();
  });
});

describe("stages publish independently of a previous published page", () => {
  function plainDraft() {
    return {
      id: DRAFT_ID,
      title: "UPSSSC Junior Assistant 2026",
      slug_hint: null,
      status: "draft",
      recruitment_id: RID,
      recruitment_event_id: null,
      payload: { title: "UPSSSC Junior Assistant 2026", data: "[Section: Short Information]\nNotice body text for the written exam." }
    };
  }

  test("Admit Card without a published page reuses the recruitment draft and creates one pending event", async () => {
    const { service, conn, drafts, ws } = load({ draft: plainDraft() });
    const out = await service.startStageUpdate({ recruitmentId: RID, eventType: "admit_card", audit: AUDIT, source: "recruitment_detail" });
    expect(out.attachedExistingDraft).toBe(true);
    expect(out.addedRows).toEqual([]);
    expect(insertedEvent(conn)).toBe(true);
    expect(drafts.insertDraft).not.toHaveBeenCalled();
    expect(ws.insertWorkspace).toHaveBeenCalledWith(conn, expect.objectContaining({ draftId: DRAFT_ID, eventType: "admit_card", mode: "delta" }));
  });

  test("Result without a page or a draft stores the supplied text and does not invent empty rows", async () => {
    const { service, conn, drafts } = load({ draft: null });
    const updateText = "[Section: Short Information]\nResult declared for the written exam.";
    const out = await service.startStageUpdate({ recruitmentId: RID, eventType: "result", updateText, audit: AUDIT, source: "recruitment_detail" });
    expect(out.resumed).toBe(false);
    expect(out.addedRows).toEqual([]);
    expect(insertedEvent(conn)).toBe(true);
    expect(drafts.insertDraft).toHaveBeenCalledTimes(1);
    const payload = drafts.insertDraft.mock.calls[0][0].payload;
    expect(payload.data).toBe(updateText);
    expect(payload.data).not.toMatch(/^Result :$/m);
    expect(payload.generatorMode).toBe("CREATE");
    expect(payload.mergeApplied).toBe(false);
  });
});

describe("stage options (live status + compatibility)", () => {
  test("NEW_RECRUITMENT draft before the first page: every stage is selectable; compatibility is separate", async () => {
    const draft = templateDraft({ recruitment_event_id: 70 });
    const events = [
      { id: 70, recruitment_id: RID, event_type: "short_notification", status: "cancelled" },
      { id: 71, recruitment_id: RID, event_type: "notification", status: "pending" }
    ];
    const { service } = load({ draft, events });
    const out = await service.getStageOptions({ draftId: DRAFT_ID });

    const stage = (t) => out.stages.find((s) => s.eventType === t);
    expect(stage("notification")).toMatchObject({ available: true, compatible: true, reason: null });
    expect(stage("short_notification")).toMatchObject({ available: true, compatible: true });
    expect(stage("correction")).toMatchObject({ available: true, compatible: true, reason: null });
    expect(stage("admit_card")).toMatchObject({ available: true, compatible: false });
    expect(stage("result").available).toBe(true);
    expect(stage("final_result").available).toBe(true);
    expect(stage("answer_key").available).toBe(true);
    expect(stage("dv")).toMatchObject({ homepageSection: "result", homepageSectionLabel: "Result" });
    expect(stage("medical")).toMatchObject({ homepageSection: "result", homepageSectionLabel: "Result" });
    expect(stage("joining")).toMatchObject({ homepageSection: "result", homepageSectionLabel: "Result" });

    const ev = (id) => out.events.find((e) => e.id === id);
    expect(ev(71)).toMatchObject({ attachable: true, status: "pending", label: "Notification", eventNo: 2 });
    expect(ev(70)).toMatchObject({ attachable: false, status: "cancelled", statusLabel: "Cancelled", boundToDraft: true });
    expect(out.boundEvent).toMatchObject({ id: 70, stale: true, statusLabel: "Cancelled" });
    expect(out.draft).toMatchObject({ id: DRAFT_ID, registered: false, templateName: "Universal Recruitment", declaredStages: ["NEW_RECRUITMENT"] });
    expect(out.canonicalPage).toMatchObject({ status: "none" });
  });

  test("a deleted bound event is reported as stale, not as pending", async () => {
    const { service } = load({ draft: templateDraft({ recruitment_event_id: 99 }) });
    const out = await service.getStageOptions({ draftId: DRAFT_ID });
    expect(out.boundEvent).toMatchObject({ id: 99, status: "missing", statusLabel: "Deleted", stale: true });
  });

  test("an unbound draft may preview a recruitment; a bound draft never another one", async () => {
    const unbound = load({ draft: templateDraft({ recruitment_id: null }) });
    const preview = await unbound.service.getStageOptions({ draftId: DRAFT_ID, recruitmentId: RID });
    expect(preview.recruitment).toMatchObject({ id: RID });
    const bound = load();
    await expect(bound.service.getStageOptions({ draftId: DRAFT_ID, recruitmentId: 9 })).rejects.toMatchObject({ code: "draft_recruitment_rebind_not_allowed" });
  });
});

describe("attach-stage request validation", () => {
  const { attachStageBody } = require("../server/validations/recruitmentUpdateWorkspace.validation");
  test("event_type is required unless an existing event is named", () => {
    expect(attachStageBody.validate({ recruitment_id: 2 }).error).toBeTruthy();
    expect(attachStageBody.validate({ recruitment_id: 2, event_type: "notification" }).error).toBeFalsy();
    expect(attachStageBody.validate({ recruitment_id: 2, recruitment_event_id: 77 }).error).toBeFalsy();
    expect(attachStageBody.validate({ recruitment_id: 2, event_type: "status_only" }).error).toBeTruthy();
  });
});
