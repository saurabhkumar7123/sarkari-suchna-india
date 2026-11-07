"use strict";

/**
 * Draft provenance (origin, updateId, update_id, draftSource) is recorded by server workflows.
 * A client save (Generator → POST /api/admin/generator-drafts) can neither add, change nor drop it;
 * server workflows still write it.
 */

jest.mock("../server/repositories/generatorDraft.repository", () => ({
  tableExists: jest.fn(async () => true),
  linkageColumnsExist: jest.fn(async () => true),
  countByStatus: jest.fn(async () => 0),
  findById: jest.fn(),
  insertDraft: jest.fn(async () => 11),
  updateDraft: jest.fn(async () => true)
}));

const repo = require("../server/repositories/generatorDraft.repository");
const drafts = require("../server/services/generatorDraft.service");

const BODY = { title: "SSC CGL 2026 Notification", data: "Short information about the recruitment." };

beforeEach(() => {
  jest.clearAllMocks();
  repo.findById.mockImplementation(async (id) => ({ id, status: "draft", recruitment_id: null, recruitment_event_id: null, payload: {} }));
});

describe("client saves cannot set provenance on a new draft", () => {
  test("origin / updateId / update_id / draftSource from the browser are dropped", async () => {
    await drafts.saveDraft({
      payload: { ...BODY, origin: "manual_update", updateId: 77, update_id: 77, draftSource: "structured_verified" },
      rejectRecruitmentRebind: true,
      audit: { actor: "editor" }
    });
    const saved = repo.insertDraft.mock.calls[0][0].payload;
    for (const key of drafts.CLIENT_LOCKED_PROVENANCE_KEYS) expect(saved).not.toHaveProperty(key);
    expect(saved.title).toBe(BODY.title);
  });

  test("server workflows (no client flag) still record provenance", async () => {
    await drafts.saveDraft({ payload: { ...BODY, origin: "manual_update" } });
    expect(repo.insertDraft.mock.calls[0][0].payload.origin).toBe("manual_update");
  });
});

describe("client saves keep the stored provenance of an existing draft", () => {
  const stored = { ...BODY, updateId: 88, draftSource: "sparse_seed", origin: undefined };

  test("a relabel attempt is ignored and a dropped value is restored", async () => {
    repo.findById.mockResolvedValue({ id: 4, status: "draft", recruitment_id: null, recruitment_event_id: null, payload: stored });
    await drafts.saveDraft({
      id: 4,
      payload: { ...BODY, data: "Edited body text by a person.", origin: "manual_update", updateId: null, draftSource: "unverified_legacy_convert" },
      rejectRecruitmentRebind: true,
      audit: { actor: "editor" }
    });
    const saved = repo.updateDraft.mock.calls[0][1].payload;
    expect(saved.updateId).toBe(88);
    expect(saved.draftSource).toBe("sparse_seed");
    expect(saved).not.toHaveProperty("origin");
    expect(saved.data).toBe("Edited body text by a person.");
  });
});
