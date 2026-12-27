"use strict";

/**
 * One recruitment = one draft: every stage (Admit Card, Answer Key, Result …) reopens the
 * recruitment's draft instead of creating a new draft row; the backend refuses a second draft;
 * page versions are kept per stage update; events are numbered 1, 2, 3 … per recruitment.
 * Repositories are mocked; real-MySQL coverage: recruitmentUnifiedPublish.isolatedDb.local.js.
 */

const { contentSha256 } = require("../server/lib/recruitment/combinedUpdateDraft");

const RID = 22;
const PAGE_TEXT = `[Section: Short Information]
SSC CGL 2026 notification for 17727 posts.

[Section: Important Dates]
Application Start : 01/09/2026
Last Date : 30/09/2026

[Section: Important Links]
Apply Online=https://ssc.gov.in/apply`;
const PAGE = { id: 600, slug: "ssc-cgl-2026", title: "SSC CGL 2026", status: "admit card", raw_text: PAGE_TEXT, recruitment_id: RID, deleted: 0 };
const AUDIT = { actor: "editor", workflow: "test" };

function publishedDraft(extra = {}) {
  return {
    id: 59,
    title: "SSC CGL 2026",
    slug_hint: "ssc-cgl-2026",
    status: "published",
    recruitment_id: RID,
    recruitment_event_id: 80,
    published_slug: "ssc-cgl-2026",
    published_page_id: 600,
    published_at: "2026-10-01T10:00:00.000Z",
    payload: { title: "SSC CGL 2026", data: PAGE_TEXT, publishRecord: { eventType: "admit_card", pageId: 600 } },
    ...extra
  };
}

function loadWorkspaceService({ recruitmentDraft = publishedDraft(), latestWorkspace = { id: 700, status: "published", open: false, eventType: "admit_card", publishedPageVersionId: 310 }, schemaReady = true, page = PAGE } = {}) {
  jest.resetModules();
  const conn = {
    query: jest.fn(async (sql) => {
      if (/INSERT INTO recruitment_events/.test(sql)) return [{ insertId: 501, affectedRows: 1 }];
      if (/FROM pages WHERE id = \? LIMIT 1 FOR UPDATE/.test(sql)) return [[page]];
      return [[]];
    })
  };
  const drafts = {
    countByStatus: jest.fn(async () => 0),
    findRecruitmentDraftId: jest.fn(async () => (recruitmentDraft ? recruitmentDraft.id : null)),
    findByIdForUpdate: jest.fn(async (_conn, id) => (recruitmentDraft && id === recruitmentDraft.id ? recruitmentDraft : id === 61 ? sourceDraft : null)),
    findById: jest.fn(async (id) => ({ id, status: "draft", recruitment_id: RID })),
    reopenDraftForStage: jest.fn(async () => true),
    insertDraft: jest.fn(async () => 60),
    updateDraftLinkage: jest.fn(async () => true),
    assertDraftQuotaInTransaction: jest.fn(async () => 1)
  };
  const sourceDraft = { id: 61, title: "Admit Card (Template Builder)", slug_hint: null, status: "draft", recruitment_id: null, recruitment_event_id: null, payload: { title: "Admit Card", data: "[Section: Important Dates]\nAdmit Card : 10/11/2026", origin: "template_builder" } };
  drafts.findById.mockImplementation(async (id) => (id === 61 ? sourceDraft : { id, status: "draft", recruitment_id: RID }));
  const workspaces = {
    tableExists: jest.fn(async () => true),
    findOpenByRecruitmentId: jest.fn(async () => null),
    findByDraftId: jest.fn(async () => latestWorkspace),
    singleDraftSchemaReady: jest.fn(async () => schemaReady),
    insertWorkspace: jest.fn(async () => 900),
    findById: jest.fn(async (id) => ({ id, recruitmentId: RID, draftId: 59, eventType: "answer_key", status: "editing", open: true }))
  };
  const audit = {
    runAuditedAssociationChange: jest.fn(async (_meta, work) => work(conn)),
    recordAssociationChange: jest.fn(async () => ({})),
    associationOf: (row) => ({ recruitmentId: row && row.recruitment_id != null ? Number(row.recruitment_id) : null, recruitmentEventId: row && row.recruitment_event_id != null ? Number(row.recruitment_event_id) : null }),
    normalizeReason: (r) => r || null
  };
  jest.doMock("../server/repositories/generatorDraft.repository", () => drafts);
  jest.doMock("../server/repositories/recruitmentUpdateWorkspace.repository", () => workspaces);
  jest.doMock("../server/repositories/recruitment.repository", () => ({
    getRecruitmentById: jest.fn(async () => ({ id: RID, title: "SSC CGL 2026" })),
    findRecruitmentByIdForUpdate: jest.fn(async () => ({ id: RID }))
  }));
  jest.doMock("../server/repositories/recruitmentEvent.repository", () => ({
    findRecruitmentEventByIdForUpdate: jest.fn(async () => null),
    listRecruitmentEventsByRecruitmentId: jest.fn(async () => ({ data: [{ id: 80, recruitment_id: RID, event_type: "admit_card", status: "active", sequence_order: 40 }] }))
  }));
  jest.doMock("../server/repositories/page.repository", () => ({ findAdminPageBySlug: jest.fn(async () => (page ? { ...page } : null)) }));
  jest.doMock("../server/services/associationAudit.service", () => audit);
  jest.doMock("../server/services/recruitmentPageLink.service", () => ({
    resolveCanonicalPublicPage: jest.fn(async () => (page ? { status: "unique", page: { id: page.id, slug: page.slug }, pages: [{ id: page.id, slug: page.slug }] } : { status: "none", page: null, pages: [] })),
    findTrashedRecruitmentPages: jest.fn(async () => [])
  }));
  const service = require("../server/services/recruitmentUpdateWorkspace.service");
  return { service, conn, drafts, workspaces, audit, sourceDraft };
}

afterEach(() => {
  for (const m of [
    "../server/repositories/generatorDraft.repository",
    "../server/repositories/recruitmentUpdateWorkspace.repository",
    "../server/repositories/recruitment.repository",
    "../server/repositories/recruitmentEvent.repository",
    "../server/repositories/page.repository",
    "../server/services/associationAudit.service",
    "../server/services/recruitmentPageLink.service",
    "../server/config/db"
  ])
    jest.dontMock(m);
});

describe("Add Stage reuses the recruitment's draft (no new Draft ID)", () => {
  test("a later stage reopens the published draft with the new event; the earlier stage goes to stageHistory", async () => {
    const { service, drafts, workspaces, audit, conn } = loadWorkspaceService();
    const out = await service.startStageUpdate({ recruitmentId: RID, eventType: "answer_key", audit: AUDIT, source: "recruitment_detail" });

    expect(drafts.insertDraft).not.toHaveBeenCalled();
    expect(out.reusedDraft).toBe(true);
    expect(drafts.reopenDraftForStage).toHaveBeenCalledWith(conn, 59, expect.objectContaining({ recruitmentId: RID, recruitmentEventId: 501 }));
    const { payload } = drafts.reopenDraftForStage.mock.calls[0][2];
    expect(payload.data).toContain("17727 posts");
    expect(payload.data).not.toMatch(/^Answer Key :$/m);
    expect(payload.data).not.toMatch(/^Answer Key =$/m);
    expect(payload.status).toBe("answer key");
    expect(payload.stageHistory).toEqual([
      expect.objectContaining({ recruitmentEventId: 80, eventType: "admit_card", workspaceId: 700, outcome: "published", publishedPageId: 600, publishedPageVersionId: 310, contentSha256: contentSha256(PAGE_TEXT), publishRecord: { eventType: "admit_card", pageId: 600 } })
    ]);
    expect(workspaces.insertWorkspace).toHaveBeenCalledWith(conn, expect.objectContaining({ draftId: 59, recruitmentEventId: 501, eventType: "answer_key", mode: "combined", basePageId: 600 }));
    expect(drafts.assertDraftQuotaInTransaction).toHaveBeenCalled();
    expect(audit.recordAssociationChange).toHaveBeenCalledWith(
      conn,
      expect.objectContaining({ entityId: 59, action: "draft.recruitment.stage_reuse", previous: { recruitmentId: RID, recruitmentEventId: 80 }, next: { recruitmentId: RID, recruitmentEventId: 501 } })
    );
  });

  test("Document Verification, Medical and Joining start the draft on the Result homepage section", async () => {
    for (const eventType of ["dv", "medical", "joining"]) {
      const { service, drafts } = loadWorkspaceService();
      await service.startStageUpdate({ recruitmentId: RID, eventType, audit: AUDIT, source: "recruitment_detail" });
      const { payload } = drafts.reopenDraftForStage.mock.calls[0][2];
      expect(payload.status).toBe("result");
    }
  });

  test("the first stage of a recruitment without a draft still creates its draft", async () => {
    const { service, drafts } = loadWorkspaceService({ recruitmentDraft: null });
    const out = await service.startStageUpdate({ recruitmentId: RID, eventType: "admit_card", audit: AUDIT });
    expect(drafts.insertDraft).toHaveBeenCalledWith(expect.objectContaining({ recruitmentId: RID, recruitmentEventId: 501, withRecruitmentLinkage: true }));
    expect(drafts.reopenDraftForStage).not.toHaveBeenCalled();
    expect(out.reusedDraft).toBe(false);
  });

  test("a draft whose latest update was discarded is reused as well", async () => {
    const { service, drafts } = loadWorkspaceService({
      recruitmentDraft: publishedDraft({ status: "draft", published_at: null }),
      latestWorkspace: { id: 701, status: "discarded", open: false, eventType: "result" }
    });
    await service.startStageUpdate({ recruitmentId: RID, eventType: "result", audit: AUDIT });
    expect(drafts.insertDraft).not.toHaveBeenCalled();
    expect(drafts.reopenDraftForStage.mock.calls[0][2].payload.stageHistory[0]).toMatchObject({ outcome: "discarded", workspaceId: 701, publishedAt: null });
  });

  test("unpublished work that is not an update yet is never overwritten (refused, nothing created)", async () => {
    const { service, drafts, conn, workspaces } = loadWorkspaceService({ recruitmentDraft: publishedDraft({ status: "draft", published_at: null }), latestWorkspace: null });
    await expect(service.startStageUpdate({ recruitmentId: RID, eventType: "answer_key", audit: AUDIT })).rejects.toMatchObject({
      statusCode: 409,
      code: "recruitment_draft_unregistered",
      recruitmentDraftId: 59
    });
    expect(conn.query.mock.calls.some(([sql]) => /INSERT INTO recruitment_events/.test(sql))).toBe(false);
    expect(drafts.insertDraft).not.toHaveBeenCalled();
    expect(drafts.reopenDraftForStage).not.toHaveBeenCalled();
    expect(workspaces.insertWorkspace).not.toHaveBeenCalled();
  });

  test("before the 2026-11-07 migration the reuse is refused with 503 — a second draft is never created instead", async () => {
    const { service, drafts, workspaces } = loadWorkspaceService({ schemaReady: false });
    await expect(service.startStageUpdate({ recruitmentId: RID, eventType: "answer_key", audit: AUDIT })).rejects.toMatchObject({ statusCode: 503, code: "single_draft_schema_missing" });
    expect(drafts.insertDraft).not.toHaveBeenCalled();
    expect(workspaces.insertWorkspace).not.toHaveBeenCalled();
  });

  test("an open update on the recruitment's draft is a conflict, not a second update", async () => {
    const { service } = loadWorkspaceService({ latestWorkspace: { id: 702, status: "editing", open: true, eventType: "admit_card", recruitmentId: RID, draftId: 59 } });
    await expect(service.startStageUpdate({ recruitmentId: RID, eventType: "answer_key", audit: AUDIT })).rejects.toMatchObject({ code: "pending_update_exists" });
  });
});

describe("Bind stage of another draft moves its content into the recruitment's draft", () => {
  test("an unbound Template Builder draft becomes the stage update of the recruitment's draft; the source is not bound", async () => {
    const { service, drafts, workspaces, audit, conn } = loadWorkspaceService();
    const out = await service.attachDraftToStage({ draftId: 61, recruitmentId: RID, eventType: "admit_card", source: "manual_workbench", audit: AUDIT });

    expect(out.transferredFromDraftId).toBe(61);
    expect(drafts.updateDraftLinkage).not.toHaveBeenCalled();
    expect(drafts.insertDraft).not.toHaveBeenCalled();
    const [, id, args] = drafts.reopenDraftForStage.mock.calls[0];
    expect(id).toBe(59);
    expect(args).toMatchObject({ title: "Admit Card (Template Builder)", recruitmentId: RID, recruitmentEventId: 501 });
    expect(args.payload).toMatchObject({ data: "[Section: Important Dates]\nAdmit Card : 10/11/2026", origin: "template_builder" });
    expect(args.payload.stageHistory).toHaveLength(1);
    expect(workspaces.insertWorkspace).toHaveBeenCalledWith(conn, expect.objectContaining({ draftId: 59, mode: "delta", eventType: "admit_card" }));
    expect(audit.recordAssociationChange).toHaveBeenCalledWith(conn, expect.objectContaining({ entityId: 59, action: "draft.recruitment.stage_transfer", extra: expect.objectContaining({ transferredFromDraftId: 61 }) }));
  });

  test("without a recruitment draft the unbound draft itself becomes the recruitment's draft (as before)", async () => {
    const { service, drafts, workspaces, conn } = loadWorkspaceService({ recruitmentDraft: null });
    drafts.findByIdForUpdate.mockImplementation(async (_c, id) => (id === 61 ? { id: 61, status: "draft", recruitment_id: null, recruitment_event_id: null, payload: { data: "x" } } : null));
    workspaces.findByDraftId.mockResolvedValue(null);
    const out = await service.attachDraftToStage({ draftId: 61, recruitmentId: RID, eventType: "admit_card", audit: AUDIT });
    expect(drafts.updateDraftLinkage).toHaveBeenCalledWith(61, { recruitmentId: RID, recruitmentEventId: 501 }, conn);
    expect(drafts.reopenDraftForStage).not.toHaveBeenCalled();
    expect(out.transferredFromDraftId).toBeNull();
  });
});

describe("backend refuses a second draft for a recruitment (repository guard)", () => {
  function loadRepo(rowsFor) {
    jest.resetModules();
    const calls = [];
    const executor = {
      query: jest.fn(async (sql, params) => {
        calls.push({ sql, params });
        return [rowsFor(sql, params) || []];
      })
    };
    jest.doMock("../server/config/db", () => executor);
    return { repo: require("../server/repositories/generatorDraft.repository"), executor, calls };
  }

  test("binding a draft to a recruitment that already has one is refused and names the recruitment's draft", async () => {
    const { repo, executor, calls } = loadRepo((sql) => {
      if (/SELECT recruitment_id FROM generator_drafts WHERE id = \?/.test(sql)) return [{ recruitment_id: null }];
      if (/FROM generator_drafts WHERE recruitment_id = \? AND id <> \?/.test(sql)) return [{ id: 59 }];
      return [];
    });
    await expect(repo.assertRecruitmentDraftSlot(executor, RID, 61)).rejects.toMatchObject({
      statusCode: 409,
      code: "recruitment_draft_exists",
      recruitmentDraftId: 59,
      generatorHref: "/generator?draftId=59"
    });
    expect(calls.some((c) => /FROM recruitments WHERE id = \? LIMIT 1 FOR UPDATE/.test(c.sql))).toBe(true);
    expect(calls.some((c) => /ORDER BY \(published_at IS NOT NULL\) DESC, id ASC LIMIT 1 FOR UPDATE/.test(c.sql))).toBe(true);
  });

  test("a new draft for a recruitment with a draft is refused before the INSERT", async () => {
    const { repo, calls } = loadRepo((sql) => {
      if (/information_schema\.columns/.test(sql)) return [{ column_name: "recruitment_id" }, { column_name: "recruitment_event_id" }];
      if (/FROM generator_drafts WHERE recruitment_id = \? AND id <> \?/.test(sql)) return [{ id: 59 }];
      return [];
    });
    await expect(repo.insertDraft({ title: "x", payload: { data: "x" }, recruitmentId: RID, withRecruitmentLinkage: true })).rejects.toMatchObject({ code: "recruitment_draft_exists" });
    expect(calls.some((c) => /INSERT INTO generator_drafts/.test(c.sql))).toBe(false);
  });

  test("saving a draft that keeps its recruitment is not refused (older recruitments with several drafts stay editable)", async () => {
    const { repo, executor, calls } = loadRepo((sql) => (/SELECT recruitment_id FROM generator_drafts WHERE id = \?/.test(sql) ? [{ recruitment_id: RID }] : [{ id: 59 }]));
    await expect(repo.assertRecruitmentDraftSlot(executor, RID, 61)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  test("a reopened recruitment draft (published before) is not deletable", async () => {
    const { repo, calls } = loadRepo((sql) => (/DELETE FROM generator_drafts/.test(sql) ? { affectedRows: 0 } : []));
    await repo.deleteDraft(59);
    const delSql = calls.find((c) => /DELETE FROM generator_drafts/.test(c.sql)).sql;
    expect(delSql).toMatch(/status = 'draft' AND published_at IS NULL/);
  });

  test("the optional 2026-11-04 trigger blocking the reopen is reported as 503 with the fix", async () => {
    const { repo } = loadRepo(() => []);
    const conn = { query: jest.fn(async () => Promise.reject(Object.assign(new Error("published generator drafts are immutable history"), { errno: 1644, sqlState: "45000" }))) };
    await expect(repo.reopenDraftForStage(conn, 59, { title: "t", payload: {}, recruitmentId: RID, recruitmentEventId: 501 })).rejects.toMatchObject({
      statusCode: 503,
      code: "published_draft_trigger_blocks_reuse"
    });
  });
});

describe("page versions are kept per stage update of the same draft", () => {
  test("a version of an earlier stage of the same draft is not reused for the next stage", async () => {
    jest.resetModules();
    const tx = require("../server/services/recruitmentPublishTransaction.service");
    const versions = [{ id: 310, page_id: 600, version_no: 1, replaced_by_draft_id: 59, replaced_by_workspace_id: 700 }];
    const conn = {
      query: jest.fn(async (sql, params = []) => {
        if (/information_schema\.tables/.test(sql)) return [[{ ok: 1 }]];
        if (/replaced_by_workspace_id = \?/.test(sql)) return [versions.filter((v) => v.page_id === params[0] && v.replaced_by_workspace_id === params[1])];
        if (/replaced_by_draft_id = \?/.test(sql)) return [versions.filter((v) => v.page_id === params[0] && v.replaced_by_draft_id === params[1])];
        if (/COALESCE\(MAX\(version_no\)/.test(sql)) return [[{ v: versions.length }]];
        if (/INSERT INTO page_versions/.test(sql)) return [{ insertId: 311, affectedRows: 1 }];
        return [[]];
      })
    };
    const prev = { id: 600, slug: "ssc-cgl-2026", raw_text: PAGE_TEXT, recruitment_id: RID, recruitment_event_id: 80 };
    const next = await tx.snapshotPageBeforeUpdate(conn, { previousRow: prev, required: true, draftId: 59, workspaceId: 900, eventId: 501, eventType: "answer_key", actor: "editor" });
    expect(next).toMatchObject({ reused: false, versionId: 311, versionNo: 2 });
    const same = await tx.snapshotPageBeforeUpdate(conn, { previousRow: prev, required: true, draftId: 59, workspaceId: 700 });
    expect(same).toMatchObject({ reused: true, versionId: 310 });
  });
});

describe("events are numbered 1, 2, 3 … per recruitment", () => {
  test("the list and single reads carry event_no; numbers restart for every recruitment", async () => {
    jest.resetModules();
    const statements = [];
    const rows = [
      { id: 145, recruitment_id: 22 },
      { id: 146, recruitment_id: 23 },
      { id: 150, recruitment_id: 22 },
      { id: 151, recruitment_id: 23 },
      { id: 160, recruitment_id: 22 }
    ];
    jest.doMock("../server/config/db", () => ({
      query: jest.fn(async (sql, params) => {
        statements.push(sql);
        if (/SELECT id FROM recruitment_events WHERE recruitment_id = \? ORDER BY id ASC/.test(sql)) return [rows.filter((r) => r.recruitment_id === params[0])];
        if (/COUNT\(\*\) AS total/.test(sql)) return [[{ total: 0 }]];
        return [[]];
      })
    }));
    const repo = require("../server/repositories/recruitmentEvent.repository");
    expect([...(await repo.eventNumbersByRecruitmentId(22)).entries()]).toEqual([[145, 1], [150, 2], [160, 3]]);
    expect([...(await repo.eventNumbersByRecruitmentId(23)).entries()]).toEqual([[146, 1], [151, 2]]);
    await repo.listRecruitmentEventsByRecruitmentId({ recruitment_id: 22 });
    await repo.getRecruitmentEventById(150);
    const reads = statements.filter((s) => /FROM recruitment_events (WHERE|\$\{)/.test(s) && /sequence_order, status/.test(s));
    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const sql of reads) expect(sql).toMatch(/en\.recruitment_id = recruitment_events\.recruitment_id AND en\.id <= recruitment_events\.id\) AS event_no/);
  });
});

describe("stage history is server-owned", () => {
  test("a Generator save can neither drop nor forge payload.stageHistory", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "../server/services/generatorDraft.service.js"), "utf8");
    expect(src).toMatch(/RECRUITMENT_STAGE_SERVER_OWNED_KEYS = Object\.freeze\(\["stageHistory"\]\)/);
    expect(src).toMatch(/\.\.\.DRAFT_REVIEW_SERVER_OWNED_KEYS,\s+\.\.\.RECRUITMENT_STAGE_SERVER_OWNED_KEYS\s+\];/);
    expect(src).toMatch(/\.\.\.RECRUITMENT_STAGE_SERVER_OWNED_KEYS,\s+\.\.\.CLIENT_ASSOCIATION_KEYS/);
  });
});
