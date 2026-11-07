"use strict";

/**
 * Repository-level, fail-closed recruitment binding: an event is stored only with the recruitment
 * it belongs to (checked inside the same statement), and never without a recruitment.
 */

const { normalizeBinding, eventBelongsCondition } = require("../server/repositories/recruitmentBindingGuard");

describe("normalizeBinding", () => {
  test("event without recruitment → 409; invalid ids → 400; empty values are null", () => {
    expect(() => normalizeBinding(null, 5)).toThrow(expect.objectContaining({ statusCode: 409, code: "recruitment_event_binding_conflict" }));
    expect(() => normalizeBinding("abc", null)).toThrow(expect.objectContaining({ statusCode: 400, code: "invalid_recruitment_id" }));
    expect(() => normalizeBinding(3, -1)).toThrow(expect.objectContaining({ statusCode: 400, code: "invalid_recruitment_event_id" }));
    expect(normalizeBinding("", undefined)).toEqual({ recruitmentId: null, recruitmentEventId: null });
    expect(normalizeBinding("7", "9")).toEqual({ recruitmentId: 7, recruitmentEventId: 9 });
  });

  test("the SQL condition passes an absent event and otherwise requires the pair", () => {
    const c = eventBelongsCondition({ recruitmentId: 7, recruitmentEventId: 9 });
    expect(c.sql).toMatch(/\? IS NULL OR EXISTS \(SELECT 1 FROM recruitment_events .* WHERE .*\.id = \? AND .*\.recruitment_id = \?\)/);
    expect(c.params).toEqual([9, 9, 7]);
  });
});

function loadWithDb(modulePath, responder) {
  let mod;
  const query = jest.fn(async (sql, params) => responder(String(sql), params));
  jest.isolateModules(() => {
    jest.doMock("../server/config/db", () => ({ query }));
    mod = require(modulePath);
  });
  return { mod, query };
}

describe("generator draft linkage writes", () => {
  const columns = [{ column_name: "recruitment_id" }, { column_name: "recruitment_event_id" }];

  test("updateDraftLinkage checks the event in the UPDATE and reports a mismatch as 409", async () => {
    const { mod, query } = loadWithDb("../server/repositories/generatorDraft.repository", (sql) => {
      if (/information_schema/.test(sql)) return [columns];
      if (/^\s*UPDATE generator_drafts/.test(sql)) return [{ affectedRows: 0 }];
      if (/FROM recruitment_events WHERE id = \?/.test(sql)) return [[{ recruitment_id: 99 }]];
      return [[]];
    });
    await expect(mod.updateDraftLinkage(4, { recruitmentId: 7, recruitmentEventId: 9 })).rejects.toMatchObject({ statusCode: 409, code: "recruitment_event_binding_conflict" });
    const update = query.mock.calls.find((c) => /UPDATE generator_drafts/.test(c[0]));
    expect(update[0]).toMatch(/status = 'draft' AND \(\? IS NULL OR EXISTS/);
    // The draft of an open update workspace keeps exactly the workspace's binding (same statement).
    expect(update[0]).toMatch(/NOT EXISTS \(SELECT 1 FROM recruitment_update_workspaces w WHERE w\.draft_id = generator_drafts\.id AND w\.open_recruitment_id IS NOT NULL/);
    expect(update[1]).toEqual([7, 9, 4, 9, 9, 7, 7, 9]);
  });

  test("updateDraftLinkage refuses an event without a recruitment before any write", async () => {
    const { mod, query } = loadWithDb("../server/repositories/generatorDraft.repository", (sql) => (/information_schema/.test(sql) ? [columns] : [{ affectedRows: 1 }]));
    await expect(mod.updateDraftLinkage(4, { recruitmentId: null, recruitmentEventId: 9 })).rejects.toMatchObject({ code: "recruitment_event_binding_conflict" });
    expect(query.mock.calls.some((c) => /UPDATE generator_drafts/.test(c[0]))).toBe(false);
  });

  test("a closed (published) draft simply does not match: false, no error", async () => {
    const { mod } = loadWithDb("../server/repositories/generatorDraft.repository", (sql) => {
      if (/information_schema/.test(sql)) return [columns];
      if (/UPDATE generator_drafts/.test(sql)) return [{ affectedRows: 0 }];
      if (/FROM recruitment_events/.test(sql)) return [[{ recruitment_id: 7 }]];
      return [[]];
    });
    await expect(mod.updateDraftLinkage(4, { recruitmentId: 7, recruitmentEventId: 9 })).resolves.toBe(false);
  });

  test("insertDraft with linkage inserts only when the event belongs to the recruitment", async () => {
    const { mod, query } = loadWithDb("../server/repositories/generatorDraft.repository", (sql) => {
      if (/information_schema/.test(sql)) return [columns];
      if (/INSERT INTO generator_drafts/.test(sql)) return [{ affectedRows: 0, insertId: 0 }];
      if (/FROM recruitment_events/.test(sql)) return [[]];
      return [[]];
    });
    await expect(mod.insertDraft({ title: "t", payload: {}, recruitmentId: 7, recruitmentEventId: 9, withRecruitmentLinkage: true })).rejects.toMatchObject({ code: "recruitment_event_binding_conflict" });
    expect(query.mock.calls.find((c) => /INSERT INTO generator_drafts/.test(c[0]))[0]).toMatch(/SELECT \?, \?, \?, 'draft', \?, \? FROM DUAL WHERE/);
  });
});

describe("review item binding writes", () => {
  test("bindRecruitmentId with an event checks the pair in the UPDATE", async () => {
    const { mod, query } = loadWithDb("../server/repositories/recruitmentReview.repository", (sql) => {
      if (/UPDATE recruitment_review_queue/.test(sql)) return [{ affectedRows: 0 }];
      if (/FROM recruitment_events WHERE id = \?/.test(sql)) return [[{ recruitment_id: 2 }]];
      return [[]];
    });
    await expect(mod.bindRecruitmentId(13, 7, 9)).rejects.toMatchObject({ code: "recruitment_event_binding_conflict" });
    const update = query.mock.calls.find((c) => /UPDATE recruitment_review_queue/.test(c[0]));
    expect(update[1]).toEqual([7, 9, 13, 9, 9, 7]);
  });

  test("bindRecruitmentId without an event clears an event that belongs to another recruitment", async () => {
    const { mod, query } = loadWithDb("../server/repositories/recruitmentReview.repository", (sql) =>
      /UPDATE recruitment_review_queue/.test(sql) ? [{ affectedRows: 0 }] : [[]]
    );
    await expect(mod.bindRecruitmentId(13, 7)).resolves.toBeNull();
    const update = query.mock.calls.find((c) => /UPDATE recruitment_review_queue/.test(c[0]));
    expect(update[0]).toMatch(/recruitment_event_id = CASE[\s\S]*rbg_e\.recruitment_id = \?[\s\S]*ELSE NULL/);
    expect(update[1]).toEqual([7, 7, 13]);
  });
});
