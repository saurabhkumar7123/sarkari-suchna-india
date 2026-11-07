"use strict";

/**
 * generatorDraft.service — server-owned draft metadata (templateExtraction).
 * A client save through the generic draft endpoint can neither inject, replace nor drop the
 * Template Builder field states that gate Manual Publish. Repository mocked; no MySQL.
 */

jest.mock("../server/repositories/generatorDraft.repository", () => {
  const rows = new Map();
  let seq = 0;
  return {
    __rows: rows,
    tableExists: jest.fn(async () => true),
    linkageColumnsExist: jest.fn(async () => true),
    countByStatus: jest.fn(async () => 0),
    findById: jest.fn(async (id) =>
      rows.has(Number(id)) ? JSON.parse(JSON.stringify(rows.get(Number(id)))) : null
    ),
    insertDraft: jest.fn(async ({ title, payload }) => {
      const id = ++seq;
      rows.set(id, {
        id,
        title,
        status: "draft",
        payload: JSON.parse(JSON.stringify(payload)),
        recruitment_id: null
      });
      return id;
    }),
    updateDraft: jest.fn(async (id, { title, payload }) => {
      const row = rows.get(Number(id));
      Object.assign(row, { title, payload: JSON.parse(JSON.stringify(payload)) });
      return true;
    })
  };
});
jest.mock("../server/config/recruitmentLifecycle", () => ({
  isRecruitmentEditorialAttachmentEnabled: () => false
}));

const repo = require("../server/repositories/generatorDraft.repository");
const {
  saveDraft,
  SERVER_OWNED_DRAFT_META_KEYS
} = require("../server/services/generatorDraft.service");

const TE = {
  runId: 9,
  fields: [{ key: "application_last_date", state: "extracted", requirement: "required" }],
  rules: [{ key: "application_last_date", requirement: "required", enabled: true }]
};

beforeEach(() => repo.__rows.clear());

test("templateExtraction is server-owned", () => {
  expect(SERVER_OWNED_DRAFT_META_KEYS).toContain("templateExtraction");
});

test("a client cannot inject templateExtraction on a new draft", async () => {
  const forged = {
    ...TE,
    fields: [{ key: "application_last_date", state: "verified", requirement: "required" }]
  };
  const row = await saveDraft({
    payload: { title: "Forged draft", data: "x".repeat(30), templateExtraction: forged }
  });
  expect(row.payload.templateExtraction).toBeUndefined();
});

test("the trusted service sets it; a later client save keeps it and cannot replace or drop it", async () => {
  const created = await saveDraft({
    payload: { title: "Template draft", data: "y".repeat(30) },
    serverOwnedMeta: { templateExtraction: TE }
  });
  expect(created.payload.templateExtraction).toEqual(TE);
  const resaved = await saveDraft({
    id: created.id,
    payload: { title: "Template draft (edited)", data: "z".repeat(30) }
  });
  expect(resaved.payload.templateExtraction).toEqual(TE);
  const forged = await saveDraft({
    id: created.id,
    payload: {
      title: "Template draft",
      data: "z".repeat(30),
      templateExtraction: { fields: [], rules: [] }
    }
  });
  expect(forged.payload.templateExtraction).toEqual(TE);
  const updated = await saveDraft({
    id: created.id,
    payload: { title: "Template draft", data: "z".repeat(30) },
    serverOwnedMeta: { templateExtraction: { ...TE, runId: 10 } }
  });
  expect(updated.payload.templateExtraction.runId).toBe(10);
});

test("drafts without template state are unchanged", async () => {
  const row = await saveDraft({
    payload: { title: "Plain draft", data: "p".repeat(30), category: "x" }
  });
  expect(row.payload).toEqual({ title: "Plain draft", data: "p".repeat(30), category: "x" });
});
