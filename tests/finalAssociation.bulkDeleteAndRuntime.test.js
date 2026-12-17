"use strict";

/**
 * Risk C (final) — bulk recruitment delete / single event delete (B3), dormant runtime linkage
 * writes (B4) and a static inventory of every SQL statement that sets or clears an association.
 * Nothing is deleted for real: repositories are in-memory and MySQL is the audit fake.
 */

const fs = require("fs");
const path = require("path");

jest.mock("../server/config/db", () => require("./helpers/associationAuditDbFake").db);
jest.mock("../server/lib/enterprise/base/schemaGuard", () => require("./helpers/associationAuditDbFake").schemaGuard);
jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => ({})) }));

// R41 keeps history (event, live page, monitored update). R42 is empty, so permanent delete
// removes only that recruitment row. Drafts and reviews in the store are unlinked until a
// test attaches them; attaching either one blocks the delete.
const mockStore = {
  recruitments: new Map(),
  events: new Map(),
  pages: new Map(),
  updates: new Map(),
  drafts: new Map(),
  reviews: new Map(),
  reset() {
    this.recruitments = new Map([
      [41, { id: 41, title: "R41", lifecycle_state: "open" }],
      [42, { id: 42, title: "R42", lifecycle_state: "closed", trashed_at: "2026-12-15T00:00:00" }]
    ]);
    this.events = new Map([[90, { id: 90, recruitment_id: 41, event_type: "admit_card", status: "active" }]]);
    this.pages = new Map([[600, { id: 600, recruitment_id: 41, recruitment_event_id: 90, deleted: 0 }]]);
    this.updates = new Map([[6, { id: 6, recruitment_id: 41, recruitment_event_id: 90 }]]);
    this.drafts = new Map([
      [8, { id: 8, recruitment_id: null, status: "draft" }],
      [9, { id: 9, recruitment_id: null, status: "draft" }]
    ]);
    this.reviews = new Map([[13, { id: 13, recruitment_id: null, status: "rejected", logical_status: null }]]);
  },
  linked(map, rid) {
    const eventIds = [...this.events.values()].filter((e) => e.recruitment_id === rid).map((e) => e.id);
    return [...map.values()].filter((r) => r.recruitment_id === rid || (r.recruitment_event_id != null && eventIds.includes(r.recruitment_event_id)));
  },
  blockerRows(rid) {
    const pick = (rows, keys) => rows.map((r) => Object.fromEntries(["id", ...keys].map((k) => [k, r[k]])));
    return {
      events: pick(this.linked(this.events, rid), ["status"]),
      pages: pick(this.linked(this.pages, rid), ["deleted"]),
      drafts: pick(this.linked(this.drafts, rid), ["status"]),
      reviews: pick(this.linked(this.reviews, rid), ["status", "logical_status"]),
      updates: pick(this.linked(this.updates, rid), []),
      workspaces: [],
      pageVersions: []
    };
  }
};
const mockLater = (conn, fn) => conn.__writes.push(fn);

jest.mock("../server/repositories/recruitment.repository", () => ({
  tableExists: jest.fn(async () => true),
  getRecruitmentById: jest.fn(async (id) => mockStore.recruitments.get(Number(id)) || null),
  getRecruitmentsByIds: jest.fn(async (ids) => ids.map((id) => mockStore.recruitments.get(Number(id))).filter(Boolean)),
  findRecruitmentByIdForUpdate: jest.fn(async (_c, id) => mockStore.recruitments.get(Number(id)) || null),
  lockDependentLinkIds: jest.fn(async (_c, rid) => {
    const ids = (map) => mockStore.linked(map, Number(rid)).map((r) => r.id);
    return { events: ids(mockStore.events), pages: ids(mockStore.pages), drafts: ids(mockStore.drafts), reviews: ids(mockStore.reviews), updates: ids(mockStore.updates) };
  }),
  findDeleteBlockerRows: jest.fn(async (_executor, rid) => mockStore.blockerRows(Number(rid))),
  findTrashMarker: jest.fn(async (_executor, id) => {
    const row = mockStore.recruitments.get(Number(id));
    return row && row.trashed_at ? { recruitment_id: Number(id), trashed_at: row.trashed_at } : null;
  }),
  lockEventDependentLinkIds: jest.fn(async () => ({ pages: [600], drafts: [8], reviews: [13], updates: [6] })),
  detachEventDraftAndReviewLinks: jest.fn(async (_conn, _eventId, locked) => ({
    drafts: (locked && locked.drafts) || [],
    reviews: (locked && locked.reviews) || []
  })),
  deleteRecruitmentById: jest.fn(async (id, conn) => {
    const row = mockStore.recruitments.get(Number(id));
    if (!row) return null;
    mockLater(conn, () => {
      mockStore.recruitments.delete(Number(id));
      // ON DELETE SET NULL on generator_drafts / recruitment_review_queue
      for (const map of [mockStore.drafts, mockStore.reviews]) map.forEach((r) => r.recruitment_id === Number(id) && (r.recruitment_id = null));
    });
    return row;
  })
}));
jest.mock("../server/repositories/recruitmentEvent.repository", () => ({
  tableExists: jest.fn(async () => true),
  findRecruitmentEventByIdForUpdate: jest.fn(async (_c, id) => mockStore.events.get(Number(id)) || null),
  getRecruitmentEventById: jest.fn(async (id) => mockStore.events.get(Number(id)) || null),
  updateRecruitmentEvent: jest.fn(),
  deleteRecruitmentEvent: jest.fn(async (id, conn) => {
    const row = mockStore.events.get(Number(id));
    mockLater(conn, () => mockStore.events.delete(Number(id)));
    return row || null;
  }),
  deleteEventsByRecruitmentId: jest.fn(async (rid, conn) => {
    mockLater(conn, () => [...mockStore.events.values()].filter((e) => e.recruitment_id === rid).forEach((e) => mockStore.events.delete(e.id)));
    return 1;
  })
}));
jest.mock("../server/repositories/recruitmentPageLink.repository", () => ({
  clearLinkagesByRecruitmentId: jest.fn(async (rid, conn) => {
    mockLater(conn, () => [...mockStore.pages.values()].filter((p) => p.recruitment_id === rid).forEach((p) => Object.assign(p, { recruitment_id: null, recruitment_event_id: null })));
    return 1;
  })
}));
jest.mock("../server/repositories/recruitmentUpdateLink.repository", () => ({
  clearLinkagesByRecruitmentId: jest.fn(async (rid, _events, conn) => {
    mockLater(conn, () => mockStore.updates.forEach((u) => u.recruitment_id === rid && Object.assign(u, { recruitment_id: null, recruitment_event_id: null })));
    return 1;
  }),
  clearEventLinkage: jest.fn(async (eid, conn) => {
    mockLater(conn, () => mockStore.updates.forEach((u) => u.recruitment_event_id === eid && Object.assign(u, { recruitment_event_id: null })));
    return 1;
  })
}));
jest.mock("../server/repositories/recruitmentOpsMetadata.repository", () => ({ removeAssignment: jest.fn(), setAssignment: jest.fn() }));
jest.mock("../server/repositories/editorialReview.repository", () => ({ deleteReview: jest.fn() }));
jest.mock("../server/repositories/sharedPreview.repository", () => ({ deletePreviewRecord: jest.fn() }));
jest.mock("../server/services/recruitment.service", () => ({
  LIFECYCLE_STATES: ["announced", "open", "closed"],
  normalizeLifecycleState: (v) => v
}));
jest.mock("../server/services/adminActivity.service", () => ({ recordActivity: jest.fn(async () => {}) }));
jest.mock("../server/services/sharedPreview.service", () => ({ refreshAfterChange: jest.fn(async () => {}) }));

const auditDb = require("./helpers/associationAuditDbFake");
const recruitmentRepo = require("../server/repositories/recruitment.repository");
const opsMeta = require("../server/repositories/recruitmentOpsMetadata.repository");
const editorialReview = require("../server/repositories/editorialReview.repository");
const sharedPreview = require("../server/repositories/sharedPreview.repository");
const bulk = require("../server/services/recruitmentBulk.service");
const eventService = require("../server/services/recruitmentEvent.service");

const ADMIN = { actor: "editor", actorId: "3", requestId: "req-7", ip: "127.0.0.1", userAgent: "jest", workflow: "recruitments.bulk_action" };

const originalGetConnection = auditDb.db.getConnection.getMockImplementation();
beforeEach(() => {
  jest.clearAllMocks();
  auditDb.reset();
  mockStore.reset();
  auditDb.db.getConnection.mockImplementation(async () => {
    const conn = await originalGetConnection();
    conn.__writes = [];
    const commit = conn.commit.getMockImplementation();
    conn.commit.mockImplementation(async () => {
      conn.__writes.forEach((w) => w());
      await commit();
    });
    return conn;
  });
});

describe("B3 — bulk recruitment delete", () => {
  const DELETE_42 = { action: "delete", ids: [42], confirm: true, confirm_ids: "42", reason: "Duplicate recruitment entry" };

  test("one transaction: lock, re-check, delete a closed trashed recruitment, audit row", async () => {
    const out = await bulk.executeBulk(DELETE_42, "editor", ADMIN);
    expect(out.summary).toMatchObject({ ok: 1, failed: 0 });
    expect(mockStore.recruitments.has(42)).toBe(false);
    expect(mockStore.recruitments.has(41)).toBe(true);
    expect(mockStore.drafts.get(8).recruitment_id).toBeNull();
    expect(mockStore.reviews.get(13).recruitment_id).toBeNull();
    expect(auditDb.state.transactions).toEqual([expect.objectContaining({ committed: true, released: true })]);
    // Preflight unlocked on the pool, re-check locked on the delete transaction.
    expect(recruitmentRepo.findDeleteBlockerRows.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [42, { lock: false }],
      [42, { lock: true }]
    ]);
    expect(recruitmentRepo.findDeleteBlockerRows.mock.calls[1][0]).not.toBe(auditDb.db);
    const [row] = auditDb.state.audits;
    expect(row).toMatchObject({ actor: "editor", entity_type: "recruitment", entity_id: 42, action: "recruitment.delete", request_id: "req-7" });
    expect(row.detail.previous).toMatchObject({
      recruitmentId: 42,
      events: { count: 0, ids: [] },
      pages: { count: 0, ids: [] },
      drafts: { count: 0, ids: [] },
      reviewItems: { count: 0, ids: [] },
      monitoredUpdates: { count: 0, ids: [] }
    });
    expect(row.detail).toMatchObject({
      next: null,
      reason: "Duplicate recruitment entry",
      effects: expect.objectContaining({ reviewsDeleted: 0, pageVersionsDeleted: 0 })
    });
    // Ids and counts only: no titles, content or personal data in the audit detail.
    expect(JSON.stringify(row.detail)).not.toContain("R42");
    expect(opsMeta.removeAssignment).toHaveBeenCalledWith(42);
    expect(editorialReview.deleteReview).toHaveBeenCalledWith(42);
    expect(sharedPreview.deletePreviewRecord).toHaveBeenCalledWith(42);
  });

  test("history refuses the whole batch with 409 before any transaction: live page, linked event, monitored update", async () => {
    const err = await bulk.executeBulk({ ...DELETE_42, ids: [42, 41], confirm_ids: "41, 42" }, "editor", ADMIN).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 409, code: "recruitment_delete_blocked" });
    expect(err.blocked).toEqual([
      {
        id: 41,
        blockers: [
          expect.objectContaining({ code: "recruitment_not_closed" }),
          expect.objectContaining({ code: "live_page", label: "live page", ids: [600] }),
          expect.objectContaining({ code: "recruitment_not_in_trash" })
        ]
      }
    ]);
    expect(err.message).toMatch(/Bulk Archive/);
    expect(auditDb.db.getConnection).not.toHaveBeenCalled();
    expect(mockStore.recruitments.has(41)).toBe(true);
    expect(mockStore.recruitments.has(42)).toBe(true);
    expect(mockStore.pages.get(600).recruitment_id).toBe(41);
    expect(auditDb.state.audits).toEqual([]);
  });

  test("an open recruitment is refused before any owned row is removed", async () => {
    const row = mockStore.recruitments.get(42);
    row.lifecycle_state = "open";
    delete row.trashed_at;
    mockStore.drafts.get(8).recruitment_id = 42;
    mockStore.reviews.get(13).recruitment_id = 42;
    const err = await bulk.executeBulk(DELETE_42, "editor", ADMIN).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 409, code: "recruitment_delete_blocked" });
    expect(err.blocked[0].blockers.map((item) => item.code)).toEqual(["recruitment_not_closed", "recruitment_not_in_trash"]);
    expect(mockStore.recruitments.has(42)).toBe(true);
    expect(mockStore.drafts.get(8).recruitment_id).toBe(42);
    expect(mockStore.reviews.get(13).recruitment_id).toBe(42);
    expect(auditDb.db.getConnection).not.toHaveBeenCalled();
  });

  test("a live page still blocks a closed recruitment that is already in trash", async () => {
    mockStore.pages.set(601, { id: 601, recruitment_id: 42, deleted: 0 });
    const err = await bulk.executeBulk(DELETE_42, "editor", ADMIN).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 409, code: "recruitment_delete_blocked" });
    expect(err.blocked[0].blockers).toEqual([expect.objectContaining({ code: "live_page", ids: [601] })]);
    expect(mockStore.recruitments.has(42)).toBe(true);
    expect(auditDb.db.getConnection).not.toHaveBeenCalled();
  });

  test("a live page linked after the preflight is caught by the locked re-check: rollback, nothing deleted", async () => {
    recruitmentRepo.findDeleteBlockerRows.mockImplementationOnce(async (_e, rid) => mockStore.blockerRows(Number(rid)));
    recruitmentRepo.findDeleteBlockerRows.mockImplementationOnce(async (_e, rid) => {
      mockStore.pages.set(602, { id: 602, recruitment_id: 42, deleted: 0 });
      return mockStore.blockerRows(Number(rid));
    });
    const out = await bulk.executeBulk(DELETE_42, "editor", ADMIN);
    expect(out.results).toEqual([expect.objectContaining({ id: 42, status: "failed", code: "recruitment_delete_blocked" })]);
    expect(mockStore.recruitments.has(42)).toBe(true);
    expect(mockStore.drafts.get(8).recruitment_id).toBeNull();
    expect(mockStore.pages.get(602).recruitment_id).toBe(42);
    expect(auditDb.state.transactions).toEqual([expect.objectContaining({ committed: false, rolledBack: true })]);
    expect(auditDb.state.audits).toEqual([]);
    const auditRepo = require("../server/repositories/enterprise/auditEnterprise.repository");
    expect(auditRepo.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: "association_change_rejected", detail: expect.objectContaining({ code: "recruitment_delete_blocked" }) }));
    expect(opsMeta.removeAssignment).not.toHaveBeenCalled();
  });

  test("typed ids must repeat the selection exactly; a reason of at least 10 characters is required", async () => {
    for (const confirm_ids of [undefined, "", "41", "42, 43", "42 abc", [41]]) {
      await expect(bulk.executeBulk({ ...DELETE_42, confirm_ids }, "editor", ADMIN)).rejects.toMatchObject({ statusCode: 400, code: "recruitment_delete_ids_mismatch" });
    }
    for (const reason of [undefined, "", "   short  "]) {
      await expect(bulk.executeBulk({ ...DELETE_42, reason }, "editor", { ...ADMIN, reason })).rejects.toMatchObject({ statusCode: 400, code: "recruitment_delete_reason_required" });
    }
    expect(recruitmentRepo.getRecruitmentsByIds).not.toHaveBeenCalled();
    expect(auditDb.db.getConnection).not.toHaveBeenCalled();
    await expect(bulk.executeBulk({ ...DELETE_42, confirm_ids: ["#42"] }, "editor", ADMIN)).resolves.toMatchObject({ summary: { ok: 1 } });
  });

  test("archive stays the non-destructive path for a recruitment with history", async () => {
    recruitmentRepo.patchRecruitment = jest.fn(async (id, patch) => ({ ...mockStore.recruitments.get(id), ...patch }));
    const out = await bulk.executeBulk({ action: "archive", ids: [41], confirm: true }, "editor", ADMIN);
    expect(out.summary).toMatchObject({ ok: 1, failed: 0 });
    expect(recruitmentRepo.patchRecruitment).toHaveBeenCalledWith(41, { lifecycle_state: "closed" });
    expect(recruitmentRepo.findDeleteBlockerRows).not.toHaveBeenCalled();
    expect(mockStore.recruitments.has(41)).toBe(true);
  });

  test("audit insert failure rolls the whole delete back and leaves the side stores alone", async () => {
    auditDb.state.failAuditInsert = Object.assign(new Error("ER_DISK_FULL: The table 'automation_audit_log' is full"), { code: "ER_DISK_FULL" });
    const out = await bulk.executeBulk(DELETE_42, "editor", ADMIN);
    expect(out.results).toEqual([{ id: 42, status: "failed", reason: "failed" }]);
    expect(mockStore.recruitments.has(42)).toBe(true);
    expect(mockStore.drafts.get(8).recruitment_id).toBeNull();
    expect(mockStore.reviews.get(13).recruitment_id).toBeNull();
    expect(auditDb.state.transactions).toEqual([expect.objectContaining({ committed: false, rolledBack: true })]);
    expect(opsMeta.removeAssignment).not.toHaveBeenCalled();
    expect(editorialReview.deleteReview).not.toHaveBeenCalled();
    expect(sharedPreview.deletePreviewRecord).not.toHaveBeenCalled();
  });

  test("no actor: the batch is refused before any lookup or write", async () => {
    await expect(bulk.executeBulk(DELETE_42, "editor", null)).rejects.toMatchObject({ statusCode: 500, code: "association_audit_actor_missing" });
    expect(recruitmentRepo.getRecruitmentsByIds).not.toHaveBeenCalled();
    expect(auditDb.db.getConnection).not.toHaveBeenCalled();
  });

  test("audit table missing: nothing is deleted (503 per item, fail closed)", async () => {
    auditDb.state.auditTableExists = false;
    const out = await bulk.executeBulk(DELETE_42, "editor", ADMIN);
    expect(out.results[0]).toMatchObject({ status: "failed", code: "association_audit_unavailable" });
    expect(mockStore.recruitments.has(42)).toBe(true);
    expect(auditDb.db.getConnection).not.toHaveBeenCalled();
  });

  test("a recruitment that disappeared before the lock is reported not_found without an audit row", async () => {
    recruitmentRepo.findRecruitmentByIdForUpdate.mockResolvedValueOnce(null);
    const out = await bulk.executeBulk(DELETE_42, "editor", ADMIN);
    expect(out.results).toEqual([{ id: 42, status: "failed", reason: "not_found" }]);
    expect(auditDb.state.audits).toEqual([]);
  });

  test("explicit confirmation, id limits and validation still apply before anything else", async () => {
    await expect(bulk.executeBulk({ ...DELETE_42, confirm: false }, "editor", ADMIN)).rejects.toMatchObject({ statusCode: 400 });
    await expect(bulk.executeBulk({ ...DELETE_42, ids: ["x"] }, "editor", ADMIN)).rejects.toMatchObject({ statusCode: 400 });
    await expect(bulk.executeBulk({ ...DELETE_42, ids: Array.from({ length: 51 }, (_, i) => i + 1) }, "editor", ADMIN)).rejects.toMatchObject({ statusCode: 400 });
    expect(auditDb.db.getConnection).not.toHaveBeenCalled();
  });

  test("controller: actor from req.user, reason from the body, a body 'actor' is ignored", async () => {
    const { bulkRecruitmentsHandler } = require("../server/controllers/admin/adminProductivity.controller");
    const res = { json: jest.fn() };
    await bulkRecruitmentsHandler(
      { body: { ...DELETE_42, reason: "Created twice by mistake", actor: "attacker" }, user: { username: "editor" }, id: "req-9", headers: {} },
      res
    );
    expect(auditDb.state.audits).toEqual([expect.objectContaining({ actor: "editor", request_id: "req-9" })]);
    expect(auditDb.state.audits[0].detail.reason).toBe("Created twice by mistake");
  });

  test("controller: a blocked delete is a 409 with the blocking ids per recruitment", async () => {
    const { bulkRecruitmentsHandler } = require("../server/controllers/admin/adminProductivity.controller");
    const res = { statusCode: 200 };
    res.status = jest.fn((c) => ((res.statusCode = c), res));
    res.json = jest.fn((b) => ((res.body = b), res));
    await bulkRecruitmentsHandler({ body: { ...DELETE_42, ids: [41], confirm_ids: "41" }, user: { username: "editor" }, id: "req-10", headers: {} }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: "recruitment_delete_blocked", blocked: [expect.objectContaining({ id: 41 })] });
    expect(mockStore.recruitments.has(41)).toBe(true);
  });

  test("Joi: bulk payload accepts an optional reason up to 500 characters and typed confirm_ids", () => {
    const { recruitmentBulkSchema } = require("../server/validations/admin.validation");
    expect(recruitmentBulkSchema.validate({ action: "delete", ids: [1], confirm: true, reason: "  Duplicate entry  " }).value.reason).toBe("Duplicate entry");
    expect(recruitmentBulkSchema.validate({ action: "delete", ids: [1], confirm: true, reason: "x".repeat(501) }).error).toBeTruthy();
    expect(recruitmentBulkSchema.validate({ action: "delete", ids: [1, 2], confirm: true, confirm_ids: "1, 2" }).error).toBeUndefined();
    expect(recruitmentBulkSchema.validate({ action: "delete", ids: [1], confirm: true, confirm_ids: [1] }).error).toBeUndefined();
    expect(recruitmentBulkSchema.validate({ action: "delete", ids: [1], confirm: true, confirm_ids: { 1: true } }).error).toBeTruthy();
  });

  test("classification: owned drafts and reviews do not block; close, offline and trash still do", () => {
    const rows = {
      events: [],
      pages: [],
      drafts: [{ id: 1, status: "draft" }],
      reviews: [
        { id: 2, status: "rejected", logical_status: null },
        { id: 3, status: "dismissed", logical_status: "rejected" }
      ],
      updates: [{ id: 7 }]
    };
    expect(bulk.classifyDeleteBlockers(rows, { lifecycle_state: "open" }).map((item) => item.code)).toEqual([
      "recruitment_not_closed",
      "recruitment_not_in_trash"
    ]);
    expect(bulk.classifyDeleteBlockers({ ...rows, pages: [{ id: 8, deleted: 0 }] }, { lifecycle_state: "closed", trashed_at: "2026-12-15" }).map((item) => item.code)).toEqual([
      "live_page"
    ]);
    expect(bulk.classifyDeleteBlockers(rows, { lifecycle_state: "closed", trashed_at: "2026-12-15" })).toEqual([]);
  });
});

describe("B3 — hard-delete history SQL", () => {
  test("ids and status columns only; FOR UPDATE only when locked; event links included; absent columns skipped", async () => {
    const real = jest.requireActual("../server/repositories/recruitment.repository");
    const run = async (lock) => {
      const sql = [];
      const conn = {
        query: jest.fn(async (q, params) => {
          sql.push([q.replace(/\s+/g, " ").trim(), params]);
          if (/information_schema\.columns/.test(q)) {
            if (params[0] === "recruitment_events") return [[{ c: "recruitment_id" }, { c: "status" }]];
            if (params[0] === "pages") return [[{ c: "recruitment_id" }, { c: "recruitment_event_id" }, { c: "deleted" }, { c: "content" }]];
            if (params[0] === "updates") return [[]];
            return [[{ c: "recruitment_id" }, { c: "recruitment_event_id" }, { c: "status" }, { c: "review_status" }, { c: "payload_json" }]];
          }
          if (/FROM recruitment_events/.test(q)) return [[{ id: 90, status: "active" }]];
          if (/FROM pages/.test(q)) return [[{ id: "600", deleted: 0 }]];
          return [[]];
        })
      };
      const out = await real.findDeleteBlockerRows(conn, 41, { lock });
      return { out, selects: sql.filter(([q]) => /^SELECT id/.test(q)) };
    };
    const locked = await run(true);
    expect(locked.out).toEqual({
      events: [{ id: 90, status: "active" }],
      pages: [{ id: 600, deleted: 0 }],
      drafts: [],
      reviews: [],
      updates: [],
      workspaces: [],
      pageVersions: []
    });
    expect(locked.selects.every(([q]) => / FOR UPDATE$/.test(q))).toBe(true);
    expect(locked.selects.find(([q]) => /FROM pages/.test(q))).toEqual([
      "SELECT id, deleted AS deleted FROM pages WHERE recruitment_id = ? OR recruitment_event_id IN (?) ORDER BY id FOR UPDATE",
      [41, 90]
    ]);
    expect(locked.selects.find(([q]) => /FROM recruitment_review_queue/.test(q))[0]).toContain(
      "SELECT id, review_status AS status, JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.logical_status')) AS logical_status FROM recruitment_review_queue"
    );
    expect(locked.selects.some(([q]) => /FROM updates/.test(q))).toBe(false);
    expect(locked.selects.some(([q]) => /content/.test(q))).toBe(false);
    const unlocked = await run(false);
    expect(unlocked.selects.some(([q]) => /FOR UPDATE/.test(q))).toBe(false);
  });
});

describe("B3 — single lifecycle event delete", () => {
  // A pending event without history (its page link is history, so it is not linked here).
  const pendingWithoutHistory = () => {
    mockStore.events.get(90).status = "pending";
    recruitmentRepo.lockEventDependentLinkIds.mockResolvedValueOnce({ pages: [], drafts: [8], reviews: [13], updates: [6] });
  };

  test("audited with the detached rows; updates are cleared explicitly", async () => {
    pendingWithoutHistory();
    await eventService.deleteRecruitmentEvent(90, { ...ADMIN, workflow: "recruitments.event_delete" });
    expect(mockStore.events.has(90)).toBe(false);
    expect(mockStore.updates.get(6).recruitment_event_id).toBeNull();
    expect(auditDb.state.audits[0]).toMatchObject({ entity_type: "recruitment_event", entity_id: 90, action: "recruitment_event.delete", actor: "editor" });
    expect(auditDb.state.audits[0].detail.previous).toMatchObject({ recruitmentId: 41, pages: [], drafts: [8], reviewItems: [13], monitoredUpdates: [6] });
    expect(auditDb.state.audits[0].detail.effects).toMatchObject({ detachedDrafts: [8], detachedReviews: [13] });
    expect(recruitmentRepo.detachEventDraftAndReviewLinks).toHaveBeenCalledWith(expect.anything(), 90, expect.objectContaining({ drafts: [8], reviews: [13] }));
  });

  test("a published (active) stage event is kept: 409, nothing deleted or cleared", async () => {
    await expect(eventService.deleteRecruitmentEvent(90, ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "recruitment_event_has_history" });
    expect(mockStore.events.has(90)).toBe(true);
    expect(mockStore.updates.get(6).recruitment_event_id).toBe(90);
  });

  test("audit failure rolls back; no actor fails closed", async () => {
    pendingWithoutHistory();
    auditDb.state.failAuditInsert = new Error("audit down");
    await expect(eventService.deleteRecruitmentEvent(90, ADMIN)).rejects.toThrow("audit down");
    expect(mockStore.events.has(90)).toBe(true);
    expect(mockStore.updates.get(6).recruitment_event_id).toBe(90);
    await expect(eventService.deleteRecruitmentEvent(90)).rejects.toMatchObject({ code: "association_audit_actor_missing" });
  });

  test("an event cannot be moved to another recruitment (would carry its drafts/pages/review items)", async () => {
    await expect(eventService.updateRecruitmentEvent(90, { recruitment_id: 42, status: "active" })).rejects.toMatchObject({
      statusCode: 409,
      code: "recruitment_event_move_not_allowed"
    });
  });
});

describe("B3 — dependent-row locking SQL", () => {
  test("ids only, FOR UPDATE, event links included, tables without linkage columns skipped", async () => {
    const real = jest.requireActual("../server/repositories/recruitment.repository");
    const sql = [];
    const conn = {
      query: jest.fn(async (q, params) => {
        sql.push([q.replace(/\s+/g, " ").trim(), params]);
        if (/information_schema\.columns/.test(q)) {
          if (params[0] === "recruitment_events") return [[{ c: "recruitment_id" }]];
          if (params[0] === "updates") return [[]];
          return [[{ c: "recruitment_id" }, { c: "recruitment_event_id" }]];
        }
        if (/FROM recruitment_events/.test(q)) return [[{ id: 90 }, { id: 91 }]];
        if (/FROM pages/.test(q)) return [[{ id: 600 }]];
        return [[]];
      })
    };
    const out = await real.lockDependentLinkIds(conn, 41);
    expect(out).toEqual({ events: [90, 91], pages: [600], drafts: [], reviews: [], updates: [] });
    const selects = sql.filter(([q]) => /^SELECT id FROM/.test(q));
    expect(selects.every(([q]) => / FOR UPDATE$/.test(q))).toBe(true);
    expect(selects.find(([q]) => /FROM pages/.test(q))).toEqual([
      "SELECT id FROM pages WHERE recruitment_id = ? OR recruitment_event_id IN (?, ?) ORDER BY id FOR UPDATE",
      [41, 90, 91]
    ]);
    expect(selects.some(([q]) => /FROM updates/.test(q))).toBe(false);
  });
});

describe("B4 — dormant runtime linkage writes are audited and cannot move existing bindings", () => {
  const runtimeSrc = fs.readFileSync(path.join(__dirname, "..", "server", "lib", "recruitment", "productionRuntime", "index.js"), "utf8");

  test("no direct repository linkage write remains in the runtime; no recruitment binding call at all", () => {
    expect(runtimeSrc).not.toMatch(/generatorDraftRepository|updateDraftLinkage\s*\(/);
    expect(runtimeSrc).not.toMatch(/bindDraftRecruitmentLinkage|bindReviewItemRecruitment|persistStrongMatchLinkage|createAnnouncementRecruitment/);
    expect(runtimeSrc).not.toMatch(/recruitment\.upsertExtended/);
    expect(runtimeSrc).toMatch(/audit: automationAuditContext\("production_runtime\.draft_save"\)/);
    expect(runtimeSrc).toMatch(/audit: automationAuditContext\("production_runtime\.review_queue"\)/);
    expect(runtimeSrc).toMatch(/audit: automationAuditContext\("production_runtime\.review_draft_link"\)/);
  });

  test("strong-match linkage and announcement create refuse and write nothing", async () => {
    jest.resetModules();
    const calls = { update: 0, draft: 0, review: 0, event: 0, create: 0 };
    jest.doMock("../server/services/recruitmentEvent.service", () => ({
      listRecruitmentEvents: jest.fn(async () => ({ data: [] })),
      createRecruitmentEvent: jest.fn(async (i) => (calls.event++, { id: 100, ...i }))
    }));
    jest.doMock("../server/services/recruitmentUpdateLink.service", () => ({ linkUpdate: jest.fn(async () => (calls.update++, {})) }));
    jest.doMock("../server/services/generatorDraft.service", () => ({ bindDraftRecruitmentLinkage: jest.fn(async () => (calls.draft++, {})) }));
    jest.doMock("../server/services/recruitmentReview.service", () => ({ bindReviewItemRecruitment: jest.fn(async () => (calls.review++, {})) }));
    jest.doMock("../server/services/recruitment.service", () => ({ createRecruitment: jest.fn(async () => (calls.create++, { id: 77 })) }));
    jest.doMock("../server/services/pageCandidateLookup.service", () => ({ lookupPageCandidatesForRuntime: jest.fn() }));
    const lifecycle = require("../server/services/recruitmentLifecycle.service");
    const { systemAuditContext } = require("../server/services/associationAudit.service");
    await expect(
      lifecycle.persistStrongMatchLinkage({
        updateId: 6,
        recruitmentId: 41,
        eventType: "admit_card",
        draftId: 8,
        reviewId: 13,
        audit: systemAuditContext("production_runtime.strong_match")
      })
    ).rejects.toMatchObject({ statusCode: 403, code: "automation_recruitment_write_forbidden" });
    const created = await lifecycle.createAnnouncementRecruitment({
      notice: { title: "SSC CGL 2026" },
      eventType: "notification",
      matchLevel: "NO_MATCH",
      identity: { organization: "SSC", examName: "CGL", recruitmentYear: 2026 },
      documentEvidence: { extractionReliable: true }
    });
    expect(created).toEqual({ created: false, reason: "human_approval_required", recruitment: null });
    expect(calls).toEqual({ update: 0, draft: 0, review: 0, event: 0, create: 0 });
    for (const p of [
      "../server/services/recruitmentEvent.service",
      "../server/services/recruitmentUpdateLink.service",
      "../server/services/generatorDraft.service",
      "../server/services/recruitmentReview.service",
      "../server/services/recruitment.service",
      "../server/services/pageCandidateLookup.service"
    ])
      jest.dontMock(p);
  });

  test("automation stays dormant and Auto-Publish blocked under the default (test) configuration", () => {
    const flags = jest.requireActual("../server/config/automationFlags");
    expect(flags.isAutomationDormant()).toBe(true);
    expect(flags.isAutoPublishBlocked()).toBe(true);
  });
});

describe("static inventory: every SQL write of an association column is a known, audited repository function", () => {
  const root = path.join(__dirname, "..", "server");
  function walk(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) return d.name === "node_modules" ? [] : walk(p);
      return d.name.endsWith(".js") ? [p] : [];
    });
  }
  const files = walk(root);
  const rel = (p) => path.relative(path.join(__dirname, ".."), p).split(path.sep).join("/");

  test("UPDATE … SET <association column> appears only in the inventoried repositories", () => {
    const found = {};
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8");
      // Within one SQL string literal (backtick / double quote delimit statements; single quotes may be values).
      const matches = src.match(/\bUPDATE\s+\w+\s+SET\b[^`"]{0,200}?\b(recruitment_id|recruitment_event_id|draft_id|update_id)\s*=/gi) || [];
      if (matches.length) found[rel(f)] = matches.length;
    }
    expect(found).toEqual({
      "server/repositories/generatorDraft.repository.js": 3, // updateDraft (withRecruitmentLinkage), updateDraftLinkage, reopenDraftForStage (next stage of the recruitment's draft; audited by its callers)
      "server/repositories/page.repository.js": 2, // takeRecruitmentPageOffline / restoreRecruitmentPage: recruitment_id only in WHERE (binding never changed)
      "server/repositories/recruitmentEvent.repository.js": 1, // updateRecruitmentEvent: recruitment_id only in WHERE (never moved)
      "server/repositories/recruitmentPageLink.repository.js": 3, // setPageLinkage, setPageLinkageGuarded, clearLinkagesByRecruitmentId
      "server/repositories/recruitmentReview.repository.js": 2, // bindRecruitmentId (both shapes)
      "server/repositories/recruitmentUpdateLink.repository.js": 3, // setUpdateLinkage, clearEventLinkage, clearLinkagesByRecruitmentId
      "server/repositories/templateBuilder.repository.js": 2, // extraction_template_runs.draft_id (TB audit table)
      // Permanent delete unlinks updates, reviews and shared drafts, and clears event ids on kept pages, inside the audited transaction.
      "server/services/recruitmentOwnedDelete.service.js": 5
    });
  });

  test("the repository linkage writers are called only from the audited services", () => {
    const writers = {
      // + Combined Update Draft stage bind and human-approved backfill (both audit in the same transaction).
      "updateDraftLinkage(": [
        "server/services/generatorDraft.service.js",
        "server/services/recruitmentIntegrity.service.js",
        "server/services/recruitmentUpdateWorkspace.service.js"
      ],
      "setPageLinkage(": ["server/services/recruitmentPageLink.service.js"],
      // Manual Publish transaction and backfill apply / rollback (compare-and-set, audited in the same transaction).
      "setPageLinkageGuarded(": ["server/services/recruitmentIntegrity.service.js", "server/services/recruitmentPublishTransaction.service.js"],
      "bindRecruitmentId(": ["server/services/recruitmentReview.service.js"],
      "setUpdateLinkage(": ["server/services/recruitmentUpdateLink.service.js"],
      "clearUpdateLinkage(": ["server/services/recruitmentUpdateLink.service.js"],
      "clearEventLinkage(": ["server/services/recruitmentEvent.service.js"],
      "clearLinkagesByRecruitmentId(": [],
      // Needs Matching no longer creates a recruitment, so lifecycle does not roll one back.
      // Permanent delete may remove only events the history guard accepts. History left behind throws.
      "deleteEventsByRecruitmentId(": ["server/services/recruitmentOwnedDelete.service.js"],
      "deleteRecruitmentById(": [
        "server/services/recruitmentBulk.service.js",
        "server/services/recruitmentPermanentDelete.service.js"
      ]
    };
    for (const [call, allowed] of Object.entries(writers)) {
      const callers = files
        .filter((f) => !/[\\/]repositories[\\/]/.test(f))
        .filter((f) => fs.readFileSync(f, "utf8").includes(`.${call}`))
        .map(rel)
        .sort();
      expect({ call, callers }).toEqual({ call, callers: [...allowed].sort() });
    }
  });
});
