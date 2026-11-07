"use strict";

/**
 * generatorDraft.service — Draft Review content edits and creation records.
 * The same draft row is edited (no duplicate), only content fields change, server-owned metadata
 * (Template Builder state, creation origin, AI conversions, review sign-off) cannot be forged or
 * dropped by any client save, and a save based on an older read is refused. Repository mocked.
 */

jest.mock("../server/repositories/generatorDraft.repository", () => {
  const rows = new Map();
  let seq = 0;
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const api = {
    __rows: rows,
    __reset() {
      rows.clear();
      seq = 0;
    },
    tableExists: jest.fn(async () => true),
    linkageColumnsExist: jest.fn(async () => true),
    countByStatus: jest.fn(async () => 0),
    findById: jest.fn(async (id) => (rows.has(Number(id)) ? clone(rows.get(Number(id))) : null)),
    findByIdForUpdate: jest.fn(async (_c, id) => (rows.has(Number(id)) ? clone(rows.get(Number(id))) : null)),
    withLockedDraft: jest.fn(async (id, fn) => fn({ locked: true }, rows.has(Number(id)) ? clone(rows.get(Number(id))) : null)),
    insertDraft: jest.fn(async ({ title, payload }) => {
      const id = ++seq;
      rows.set(id, { id, title, status: "draft", payload: clone(payload), recruitment_id: null, recruitment_event_id: null });
      return id;
    }),
    updateDraft: jest.fn(async (id, { title, payload }) => {
      const row = rows.get(Number(id));
      if (!row || row.status !== "draft") return false;
      Object.assign(row, { title, payload: clone(payload) });
      return true;
    })
  };
  return api;
});
jest.mock("../server/config/recruitmentLifecycle", () => ({ isRecruitmentEditorialAttachmentEnabled: () => false }));

const repo = require("../server/repositories/generatorDraft.repository");
const service = require("../server/services/generatorDraft.service");
const { classifyDraftCreation } = require("../server/lib/recruitment/draftCreation");

const BODY = "[Section: Short Information]\nSSC has released the notification.\n\n[Section: Important Dates]\nLast Date : 30/11/2026";
const TE = { runId: 9, factsSource: "deterministic", fields: [{ key: "application_last_date", state: "verified" }], rules: [] };

function seed(payload, extra = {}) {
  const id = repo.__rows.size + 100;
  repo.__rows.set(id, { id, title: payload.title || "t", status: "draft", payload: JSON.parse(JSON.stringify(payload)), recruitment_id: null, recruitment_event_id: null, ...extra });
  return id;
}

beforeEach(() => {
  repo.__reset();
  jest.clearAllMocks();
});

describe("saveDraftContentEdit (Draft Review corrections)", () => {
  test("updates the same draft row; only the listed content fields change, everything else is kept", async () => {
    const stored = {
      title: "SSC CGL 2026",
      data: BODY,
      status: "latest job",
      category: "ssc",
      badges: ["NEW"],
      templateExtraction: TE,
      validation: { status: "WARNING" },
      documentIntelligence: { reviewEvidence: { fields: [] }, templateBuilder: true },
      origin: "template_builder",
      draftSource: "template_builder",
      creationOrigin: { method: "manual", channel: "template_builder" },
      draftReview: { status: "complete", by: "alice", contentSha: "x" },
      dateConflictResolutions: [{ conflictId: "dc-1" }]
    };
    const id = seed(stored);
    const revision = service.payloadRevision(repo.__rows.get(id).payload);
    const row = await service.saveDraftContentEdit({ id, fields: { title: "SSC CGL 2026 Notification", lastDate: "30/11/2026", data: `${BODY}\nFee : 100` }, expectedRevision: revision });
    expect(row.id).toBe(id);
    expect(repo.insertDraft).not.toHaveBeenCalled();
    expect(repo.__rows.size).toBe(1);
    const p = repo.__rows.get(id).payload;
    expect(p.title).toBe("SSC CGL 2026 Notification");
    expect(p.lastDate).toBe("30/11/2026");
    expect(p.data).toContain("Fee : 100");
    for (const key of ["status", "category", "badges", "templateExtraction", "validation", "documentIntelligence", "origin", "draftSource", "creationOrigin", "draftReview", "dateConflictResolutions"])
      expect([key, p[key]]).toEqual([key, stored[key]]);
    expect(repo.withLockedDraft).toHaveBeenCalledTimes(1);
  });

  test("fields outside the content list are ignored", async () => {
    const id = seed({ title: "Plain draft", data: BODY });
    const revision = service.payloadRevision(repo.__rows.get(id).payload);
    await expect(service.saveDraftContentEdit({ id, fields: { draftReview: { status: "complete" }, creationOrigin: { method: "ai_generated" } }, expectedRevision: revision })).rejects.toMatchObject({ statusCode: 400, code: "no_changes" });
    await service.saveDraftContentEdit({ id, fields: { title: "Plain draft 2", templateExtraction: TE, recruitment_id: 5 }, expectedRevision: revision });
    const p = repo.__rows.get(id).payload;
    expect(p.title).toBe("Plain draft 2");
    expect(p.templateExtraction).toBeUndefined();
    expect(p.recruitment_id).toBeUndefined();
  });

  test("a save based on an older read is refused and nothing is written", async () => {
    const id = seed({ title: "Draft", data: BODY });
    const stale = service.payloadRevision({ title: "older", data: BODY });
    await expect(service.saveDraftContentEdit({ id, fields: { title: "Mine" }, expectedRevision: stale })).rejects.toMatchObject({ statusCode: 409, code: "STALE_DRAFT_REVISION" });
    expect(repo.updateDraft).not.toHaveBeenCalled();
  });

  test("a change between the read and the row lock is caught under the lock", async () => {
    const id = seed({ title: "Draft", data: BODY });
    const revision = service.payloadRevision(repo.__rows.get(id).payload);
    repo.withLockedDraft.mockImplementationOnce(async (lockedId, fn) => fn({}, { ...repo.__rows.get(lockedId), payload: { title: "Changed elsewhere", data: BODY } }));
    await expect(service.saveDraftContentEdit({ id, fields: { title: "Mine" }, expectedRevision: revision })).rejects.toMatchObject({ code: "STALE_DRAFT_REVISION" });
    expect(repo.updateDraft).not.toHaveBeenCalled();
    expect(repo.__rows.get(id).payload.title).toBe("Draft");
  });

  test("published history, missing drafts and malformed revisions are refused", async () => {
    const pub = seed({ title: "Done", data: BODY }, { status: "published" });
    const revision = service.payloadRevision(repo.__rows.get(pub).payload);
    await expect(service.saveDraftContentEdit({ id: pub, fields: { title: "Edit" }, expectedRevision: revision })).rejects.toMatchObject({ statusCode: 409, code: "draft_already_published" });
    await expect(service.saveDraftContentEdit({ id: 999, fields: { title: "Edit" }, expectedRevision: revision })).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.saveDraftContentEdit({ id: pub, fields: { title: "Edit" }, expectedRevision: "abc" })).rejects.toMatchObject({ statusCode: 400, code: "invalid_revision" });
    await expect(service.saveDraftContentEdit({ id: "x1", fields: { title: "Edit" }, expectedRevision: revision })).rejects.toMatchObject({ statusCode: 400 });
  });

  test("a body edit marks an automated conversion as human-edited (not verified)", async () => {
    const id = seed({ title: "Draft", data: BODY, conversionReview: { status: "CONVERTED", verified: false } });
    const revision = service.payloadRevision(repo.__rows.get(id).payload);
    await service.saveDraftContentEdit({ id, fields: { data: `${BODY}\nCorrected` }, expectedRevision: revision });
    expect(repo.__rows.get(id).payload.conversionReview).toMatchObject({ currentState: "HUMAN_EDITED_UNVERIFIED", verified: false, humanReviewRequired: true });
  });
});

describe("server-owned review metadata cannot be forged through a client save", () => {
  test("creationOrigin, aiConversions and draftReview sent by a client are dropped on create and kept on update", async () => {
    const created = await service.saveDraft({
      payload: { title: "Forged", data: BODY, creationOrigin: { method: "ai_generated", channel: "generator" }, aiConversions: [{ issuedAt: "x" }], draftReview: { status: "complete", by: "attacker" } },
      rejectRecruitmentRebind: true
    });
    expect(created.payload.creationOrigin).toBeUndefined();
    expect(created.payload.aiConversions).toBeUndefined();
    expect(created.payload.draftReview).toBeUndefined();

    const id = seed({ title: "Real", data: BODY, creationOrigin: { method: "manual", channel: "generator" }, draftReview: { status: "complete", by: "alice" } });
    const resaved = await service.saveDraft({ id, payload: { title: "Real", data: BODY, draftReview: { status: "reopened" }, creationOrigin: { method: "ai_generated" } }, rejectRecruitmentRebind: true });
    expect(resaved.payload.draftReview).toEqual({ status: "complete", by: "alice" });
    expect(resaved.payload.creationOrigin).toEqual({ method: "manual", channel: "generator" });
  });
});

describe("Generator saves record how a new draft was created", () => {
  test("typed / extracted content with no AI Conversion → Manual", async () => {
    const row = await service.saveDraft({ payload: { title: "Typed draft", data: BODY }, rejectRecruitmentRebind: true, generatorContentOrigin: { aiConversions: [] } });
    expect(classifyDraftCreation(row.payload)).toMatchObject({ method: "manual", channel: "generator", legacy: false });
  });

  test("a stale editor that still declares AI Conversion runs → Unknown; nothing is recorded as AI Generated", async () => {
    const row = await service.saveDraft({ payload: { title: "Stale editor", data: BODY }, generatorContentOrigin: { aiConversions: [{ receipt: "eyJ2IjoxfQ.c2ln", reviewFlags: [] }] } });
    expect(classifyDraftCreation(row.payload)).toMatchObject({ method: "unknown", channel: "generator", evidence: "creationOrigin:ai_conversion_unverified" });
    expect(row.payload.aiConversions).toBeUndefined();
  });

  test("an older editor that declares nothing → Unknown / Legacy, not Manual", async () => {
    const row = await service.saveDraft({ payload: { title: "Old editor", data: BODY }, generatorContentOrigin: null });
    expect(classifyDraftCreation(row.payload)).toMatchObject({ method: "unknown", label: "Unknown / Legacy" });
  });

  test("an existing draft keeps its creation record and stored AI Conversion history; a save cannot add or drop entries", async () => {
    const history = [{ issuedAt: "2026-11-01T04:00:00.000Z", resultSha256: "abc", reviewFlags: [], recordedAt: "2026-11-01T04:00:01.000Z" }];
    const id = seed({ title: "AI before retirement", data: BODY, creationOrigin: { method: "ai_generated", channel: "generator", evidence: "ai_conversion_receipt" }, aiConversions: history });
    const row = await service.saveDraft({
      id,
      payload: { title: "AI before retirement", data: `${BODY}\nEdited`, aiConversions: [] },
      generatorContentOrigin: { aiConversions: [{ receipt: "eyJ2IjoxfQ.c2ln", reviewFlags: [] }] }
    });
    expect(row.payload.creationOrigin).toEqual({ method: "ai_generated", channel: "generator", evidence: "ai_conversion_receipt" });
    expect(row.payload.aiConversions).toEqual(history);
    expect(classifyDraftCreation(row.payload)).toMatchObject({ method: "ai_generated", channel: "generator" });
    const manual = seed({ title: "Manual first", data: BODY, creationOrigin: { method: "manual", channel: "generator" }, aiConversions: history });
    const reopened = await service.saveDraft({ id: manual, payload: { title: "Manual first", data: BODY }, generatorContentOrigin: { aiConversions: [] } });
    expect(classifyDraftCreation(reopened.payload)).toMatchObject({ method: "manual", aiConversionLater: { count: 1 } });
  });

  test("callers that do not opt in (Template Builder, automation) are unchanged", async () => {
    const row = await service.saveDraft({ payload: { title: "Plain", data: BODY } });
    expect(row.payload).toEqual({ title: "Plain", data: BODY });
  });
});
