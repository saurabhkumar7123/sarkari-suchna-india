"use strict";

/**
 * Fix 2 (generic draft save cannot rebind) + supporting persistence for Fix 1 / Fix 4:
 * unreadable payloads are flagged, Template Builder verification metadata is server-owned,
 * transactional helpers write through the caller's connection. Repositories mocked; no MySQL.
 * The editorial-attachment flag is mocked ON here only so linkage writes are exercised.
 */

jest.mock("../server/repositories/generatorDraft.repository", () => {
  const rows = new Map();
  let seq = 0;
  const clone = (x) => JSON.parse(JSON.stringify(x));
  return {
    __rows: rows,
    __seed: (row) => rows.set(row.id, clone(row)),
    tableExists: jest.fn(async () => true),
    linkageColumnsExist: jest.fn(async () => true),
    countByStatus: jest.fn(async () => 0),
    findById: jest.fn(async (id) => (rows.has(Number(id)) ? clone(rows.get(Number(id))) : null)),
    findByIdForUpdate: jest.fn(async (_conn, id) => (rows.has(Number(id)) ? clone(rows.get(Number(id))) : null)),
    insertDraft: jest.fn(async ({ title, payload, recruitmentId, withRecruitmentLinkage }) => {
      const id = ++seq + 1000;
      rows.set(id, {
        id,
        title,
        status: "draft",
        payload: clone(payload),
        recruitment_id: withRecruitmentLinkage ? recruitmentId ?? null : null,
        recruitment_event_id: null
      });
      return id;
    }),
    updateDraft: jest.fn(async (id, { title, payload, recruitmentId, recruitmentEventId, withRecruitmentLinkage }) => {
      const row = rows.get(Number(id));
      Object.assign(row, { title, payload: clone(payload) });
      if (withRecruitmentLinkage) Object.assign(row, { recruitment_id: recruitmentId, recruitment_event_id: recruitmentEventId });
      return true;
    }),
    markPublished: jest.fn(async () => true)
  };
});
jest.mock("../server/repositories/recruitment.repository", () => ({
  getRecruitmentById: jest.fn(async (id) => ([41, 42].includes(Number(id)) ? { id: Number(id), title: `R${id}` } : null))
}));
jest.mock("../server/repositories/recruitmentEvent.repository", () => ({
  getRecruitmentEventById: jest.fn(async (id) => ({ id: Number(id), recruitment_id: 41 }))
}));
jest.mock("../server/config/recruitmentLifecycle", () => ({
  isRecruitmentEditorialAttachmentEnabled: () => true
}));
jest.mock("../server/services/adminActivity.service", () => ({ recordActivity: jest.fn(async () => {}) }));
jest.mock("../server/config/generatorDrafts", () => ({
  ...jest.requireActual("../server/config/generatorDrafts"),
  isGeneratorDraftsEnabled: () => true
}));
// Association changes commit with an audit row (in-memory fake DB; no MySQL).
jest.mock("../server/config/db", () => require("./helpers/associationAuditDbFake").db);
jest.mock("../server/lib/enterprise/base/schemaGuard", () => require("./helpers/associationAuditDbFake").schemaGuard);
const auditDb = require("./helpers/associationAuditDbFake");

const repo = require("../server/repositories/generatorDraft.repository");
const service = require("../server/services/generatorDraft.service");
const { saveGeneratorDraft } = require("../server/controllers/admin/generatorDraft.controller");

const DATA = "z".repeat(40);
const TE = {
  runId: 9,
  rules: [{ key: "application_last_date", requirement: "required", enabled: true }],
  fields: [{ key: "application_last_date", state: "extracted", requirement: "required", enabled: true }]
};
const SERVER_EVIDENCE = { reviewEvidence: { statusModel: "template_field_state", fields: [{ field: "application_last_date", status: "extracted" }] }, templateBuilder: true };

function seedTemplateDraft(extra = {}) {
  repo.__seed({
    id: 7,
    title: "Template draft",
    status: "draft",
    recruitment_id: null,
    recruitment_event_id: null,
    payload: {
      title: "Template draft",
      data: DATA,
      origin: "template_builder",
      templateExtraction: TE,
      documentIntelligence: SERVER_EVIDENCE,
      validation: { status: "NEEDS_REVIEW", problems: [{ code: "REQUIRED_FIELD_UNRESOLVED" }] }
    },
    ...extra
  });
}
function seedPlainDraft(extra = {}) {
  repo.__seed({ id: 8, title: "Plain", status: "draft", recruitment_id: null, recruitment_event_id: null, payload: { title: "Plain", data: DATA }, ...extra });
}

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => ((res.statusCode = c), res));
  res.json = jest.fn((b) => ((res.body = b), res));
  return res;
}
async function clientSave(bodyIn) {
  const res = mockRes();
  await saveGeneratorDraft({ body: bodyIn, headers: {}, user: { username: "editor" } }, res);
  return res;
}

beforeEach(() => {
  repo.__rows.clear();
  jest.clearAllMocks();
  auditDb.reset();
});

describe("generic draft save (client route) cannot rebind", () => {
  test("draft bound to A, save names B → 409, binding unchanged, nothing written", async () => {
    seedPlainDraft({ recruitment_id: 41 });
    const res = await clientSave({ id: 8, payload: { title: "Plain", data: DATA }, recruitment_id: 42 });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_recruitment_rebind_not_allowed");
    expect(repo.updateDraft).not.toHaveBeenCalled();
    expect(repo.__rows.get(8).recruitment_id).toBe(41);
  });

  test("draft bound to A, save clears the binding → 409", async () => {
    seedPlainDraft({ recruitment_id: 41 });
    const res = await clientSave({ id: 8, payload: { title: "Plain", data: DATA }, recruitment_id: null });
    expect(res.statusCode).toBe(409);
    expect(repo.__rows.get(8).recruitment_id).toBe(41);
  });

  test("repeating the same binding is an ordinary save", async () => {
    seedPlainDraft({ recruitment_id: 41 });
    const res = await clientSave({ id: 8, payload: { title: "Plain v2", data: DATA }, recruitment_id: 41 });
    expect(res.statusCode).toBe(200);
    expect(repo.__rows.get(8)).toMatchObject({ recruitment_id: 41, title: "Plain v2" });
  });

  test("Template Builder draft: unbound → A through a draft save is refused", async () => {
    seedTemplateDraft();
    const res = await clientSave({ id: 7, payload: { title: "Template draft", data: DATA }, recruitment_id: 41 });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_recruitment_rebind_not_allowed");
    expect(repo.__rows.get(7).recruitment_id).toBeNull();
  });

  test("Template Builder draft: client cannot rewrite field states, review evidence or validation", async () => {
    seedTemplateDraft();
    const res = await clientSave({
      id: 7,
      payload: {
        title: "Template draft",
        data: DATA,
        templateExtraction: { ...TE, fields: [{ ...TE.fields[0], state: "verified" }] },
        documentIntelligence: { reviewEvidence: { fields: [{ field: "application_last_date", status: "verified" }] } },
        validation: { status: "OK", problems: [] }
      }
    });
    expect(res.statusCode).toBe(200);
    const stored = repo.__rows.get(7).payload;
    expect(stored.templateExtraction).toEqual(TE);
    expect(stored.documentIntelligence).toEqual(SERVER_EVIDENCE);
    expect(stored.validation.problems).toHaveLength(1);
  });

  test("existing editorial attachment is preserved: an unbound plain draft can be attached on save (flag on)", async () => {
    seedPlainDraft();
    const res = await clientSave({ id: 8, payload: { title: "Plain", data: DATA }, recruitment_id: 41 });
    expect(res.statusCode).toBe(200);
    expect(repo.__rows.get(8).recruitment_id).toBe(41);
    expect(auditDb.state.audits).toEqual([
      expect.objectContaining({ actor: "editor", action: "draft.recruitment.save_bind", entity_id: 8 })
    ]);
  });

  test("trusted internal callers keep their existing behaviour (guard is opt-in for the client route)", async () => {
    seedPlainDraft({ recruitment_id: 41 });
    // Moving an already-bound draft is now an audited change that needs a written reason.
    await expect(
      service.saveDraft({ id: 8, payload: { title: "Plain", data: DATA }, recruitmentId: 42 })
    ).rejects.toMatchObject({ statusCode: 409, code: "association_reason_required" });
    expect(repo.__rows.get(8).recruitment_id).toBe(41);
    const row = await service.saveDraft({
      id: 8,
      payload: { title: "Plain", data: DATA },
      recruitmentId: 42,
      audit: { actor: "system:test", workflow: "test", reason: "Re-matched to recruitment 42 by reviewer" }
    });
    expect(row.recruitment_id).toBe(42);
  });
});

describe("transaction helpers", () => {
  test("writeTemplateDraftState writes through the caller's connection and reports the linkage change", async () => {
    seedTemplateDraft();
    const conn = { id: "tx" };
    const locked = await service.lockDraftForUpdate(conn, 7);
    expect(repo.findByIdForUpdate).toHaveBeenCalledWith(conn, 7);
    const out = await service.writeTemplateDraftState(conn, locked, {
      payload: { ...locked.payload, data: DATA },
      serverOwnedMeta: { templateExtraction: { ...TE, runId: 10 }, documentIntelligence: SERVER_EVIDENCE, validation: { status: "WARNING" } },
      recruitmentId: 41
    });
    expect(out).toEqual({ previousRecruitmentId: null, recruitmentId: 41 });
    expect(repo.updateDraft.mock.calls[0][1]).toMatchObject({ conn, withRecruitmentLinkage: true, recruitmentId: 41 });
    expect(repo.__rows.get(7).payload.templateExtraction.runId).toBe(10);
  });

  test("writeTemplateDraftState refuses an unknown recruitment and a published draft", async () => {
    seedTemplateDraft();
    const locked = await service.lockDraftForUpdate({}, 7);
    await expect(
      service.writeTemplateDraftState({}, locked, { payload: locked.payload, serverOwnedMeta: {}, recruitmentId: 999 })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      service.writeTemplateDraftState({}, { ...locked, status: "published" }, { payload: locked.payload })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(repo.updateDraft).not.toHaveBeenCalled();
  });

  test("markDraftPublishedInTransaction uses the transaction connection", async () => {
    const conn = { id: "tx" };
    await service.markDraftPublishedInTransaction(conn, 7, { publishedSlug: "s", publishedPageId: 5 });
    expect(repo.markPublished).toHaveBeenCalledWith(7, { publishedSlug: "s", publishedPageId: 5 }, conn);
  });
});

describe("repository: unreadable payloads are flagged, not silently emptied", () => {
  const real = jest.requireActual("../server/repositories/generatorDraft.repository");

  test.each([
    ["malformed JSON", "{not json", true],
    ["JSON null", "null", true],
    ["JSON array", "[1,2]", true],
    ["JSON string", "\"text\"", true],
    ["valid object", "{\"title\":\"ok\"}", false]
  ])("%s", (_label, payload, invalid) => {
    const row = real.parseDraftRow({ id: 1, payload });
    expect(Boolean(row.payloadInvalid)).toBe(invalid);
    expect(row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)).toBe(true);
  });
});
