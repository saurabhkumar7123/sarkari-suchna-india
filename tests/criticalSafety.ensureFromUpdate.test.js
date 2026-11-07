"use strict";

/**
 * Review Center ?update_id= links are read-only; a review item for a monitored update is created only
 * by an explicit "Create review" action (create: true), and concurrent creates for the same update are
 * serialized by a MySQL named lock so only one row is ever created. Existing items are reused.
 * MySQL is an in-memory model of GET_LOCK / RELEASE_LOCK; nothing touches a real database.
 */

const fs = require("fs");
const path = require("path");

const mockState = {
  reviews: [],
  locks: new Map(),
  waiters: new Map(),
  forceLockTimeout: false,
  failCreate: null,
  beforeCreate: null,
  connections: [],
  reset() {
    this.reviews = [];
    this.locks = new Map();
    this.waiters = new Map();
    this.forceLockTimeout = false;
    this.failCreate = null;
    this.beforeCreate = null;
    this.connections = [];
  }
};

function mockConnection() {
  const conn = {
    id: mockState.connections.length + 1,
    released: false,
    queries: [],
    release: jest.fn(() => {
      conn.released = true;
    }),
    query: jest.fn(async (sql, params = []) => {
      conn.queries.push(sql);
      if (/GET_LOCK/.test(sql)) {
        const [name] = params;
        if (mockState.forceLockTimeout) return [[{ got: 0 }]];
        if (!mockState.locks.has(name)) {
          mockState.locks.set(name, conn.id);
          return [[{ got: 1 }]];
        }
        await new Promise((resolve) => {
          if (!mockState.waiters.has(name)) mockState.waiters.set(name, []);
          mockState.waiters.get(name).push(() => {
            mockState.locks.set(name, conn.id);
            resolve();
          });
        });
        return [[{ got: 1 }]];
      }
      if (/RELEASE_LOCK/.test(sql)) {
        const [name] = params;
        if (mockState.locks.get(name) !== conn.id) return [[{ released: 0 }]];
        mockState.locks.delete(name);
        const next = (mockState.waiters.get(name) || []).shift();
        if (next) next();
        return [[{ released: 1 }]];
      }
      return [[]];
    })
  };
  mockState.connections.push(conn);
  return conn;
}

jest.mock("../server/config/db", () => ({
  getConnection: jest.fn(async () => mockConnection()),
  query: jest.fn(async (sql, params) => {
    if (/FROM updates u/.test(sql)) {
      return [[{ id: params[0], site_id: 3, title: "UPPSC Mains Admit Card", link: "https://uppsc.up.nic.in/admit-card-mains.pdf", created_at: "2026-10-28T10:00:00.000Z", recruitment_id: null, recruitment_event_id: null, site_name: "UPPSC", site_url: "https://uppsc.up.nic.in" }]];
    }
    return [[]];
  })
}));
jest.mock("../server/services/updates/updates.repository", () => ({ linkageColumnsExist: jest.fn(async () => false) }));
jest.mock("../server/repositories/recruitmentReview.repository", () => ({
  tableExists: jest.fn(async () => true),
  findByUpdateId: jest.fn(async (id) => [...mockState.reviews].reverse().find((r) => r.update_id === Number(id)) || null),
  create: jest.fn(async (row) => {
    if (mockState.beforeCreate) await mockState.beforeCreate();
    if (mockState.failCreate) throw mockState.failCreate;
    const created = { id: 100 + mockState.reviews.length, ...row };
    mockState.reviews.push(created);
    return created;
  })
}));

const db = require("../server/config/db");
const reviewRepo = require("../server/repositories/recruitmentReview.repository");
const reviews = require("../server/services/recruitmentReview.service");

beforeEach(() => {
  jest.clearAllMocks();
  mockState.reset();
});

describe("ensureReviewFromUpdate — explicit create, serialized per update", () => {
  test("an existing review item is reused: no lock, no create", async () => {
    mockState.reviews.push({ id: 7, update_id: 21, status: "rejected" });
    const out = await reviews.ensureReviewFromUpdate(21);
    expect(out).toEqual({ item: expect.objectContaining({ id: 7 }), created: false });
    expect(db.getConnection).not.toHaveBeenCalled();
    expect(reviewRepo.create).not.toHaveBeenCalled();
  });

  test("no item yet: named lock taken, re-checked, one Needs Matching row created, lock released, connection returned", async () => {
    const out = await reviews.ensureReviewFromUpdate(21);
    expect(out.created).toBe(true);
    expect(out.item).toMatchObject({ update_id: 21, status: "needs_matching", processor_output: expect.objectContaining({ origin: "manual_open_review", publishPolicy: "human_publish_required" }) });
    const [conn] = mockState.connections;
    expect(conn.query.mock.calls.map(([q, p]) => [q, p])).toEqual([
      ["SELECT GET_LOCK(?, ?) AS got", ["ssi:review_from_update:21", 10]],
      ["SELECT RELEASE_LOCK(?) AS released", ["ssi:review_from_update:21"]]
    ]);
    expect(reviewRepo.findByUpdateId).toHaveBeenCalledTimes(2);
    expect(conn.released).toBe(true);
    expect(mockState.locks.size).toBe(0);
  });

  test("two concurrent requests for the same update create exactly one row; the second reuses it", async () => {
    let releaseCreate;
    const createGate = new Promise((r) => (releaseCreate = r));
    mockState.beforeCreate = () => createGate;
    const first = reviews.ensureReviewFromUpdate(21);
    const second = reviews.ensureReviewFromUpdate(21);
    for (let i = 0; i < 50 && !(mockState.waiters.get("ssi:review_from_update:21") || []).length; i += 1) await new Promise((r) => setImmediate(r));
    // Both passed the unlocked read with no row; the second now waits on the named lock.
    expect((mockState.waiters.get("ssi:review_from_update:21") || []).length).toBe(1);
    expect(reviewRepo.create).toHaveBeenCalledTimes(1);
    releaseCreate();
    const [a, b] = await Promise.all([first, second]);
    expect(mockState.reviews).toHaveLength(1);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(a.item.id).toBe(b.item.id);
    expect(mockState.connections.every((c) => c.released)).toBe(true);
    expect(mockState.locks.size).toBe(0);
  });

  test("different updates do not wait for each other", async () => {
    const [a, b] = await Promise.all([reviews.ensureReviewFromUpdate(21), reviews.ensureReviewFromUpdate(22)]);
    expect(a.created && b.created).toBe(true);
    expect(mockState.reviews.map((r) => r.update_id).sort()).toEqual([21, 22]);
  });

  test("lock not obtained in time → 409 review_create_busy, nothing created, connection returned", async () => {
    mockState.forceLockTimeout = true;
    await expect(reviews.ensureReviewFromUpdate(21)).rejects.toMatchObject({ statusCode: 409, code: "review_create_busy" });
    expect(reviewRepo.create).not.toHaveBeenCalled();
    const [conn] = mockState.connections;
    expect(conn.queries.some((q) => /RELEASE_LOCK/.test(q))).toBe(false);
    expect(conn.released).toBe(true);
  });

  test("a failed create still releases the lock", async () => {
    mockState.failCreate = new Error("ER_NO_REFERENCED_ROW_2");
    await expect(reviews.ensureReviewFromUpdate(21)).rejects.toThrow("ER_NO_REFERENCED_ROW_2");
    expect(mockState.locks.size).toBe(0);
    expect(mockState.connections[0].released).toBe(true);
  });

  test("invalid update id is refused before any lock", async () => {
    await expect(reviews.ensureReviewFromUpdate("abc")).rejects.toMatchObject({ statusCode: 400 });
    expect(db.getConnection).not.toHaveBeenCalled();
  });
});

describe("ensure-from-update request contract", () => {
  const { recruitmentReviewQueueEnsureFromUpdateSchema: schema } = require("../server/validations/admin.validation");

  test("create: true is required — a bare update_id (an opened link) is refused", () => {
    expect(schema.validate({ update_id: 21 }).error).toBeTruthy();
    expect(schema.validate({ update_id: 21, create: false }).error).toBeTruthy();
    expect(schema.validate({ update_id: 21, create: "yes" }).error).toBeTruthy();
    expect(schema.validate({ update_id: 21, create: true }).error).toBeUndefined();
  });
});

describe("Review Center page load is read-only", () => {
  const js = fs.readFileSync(path.join(__dirname, "../public/assets/js/admin-recruitment-review-queue.js"), "utf8");
  const html = fs.readFileSync(path.join(__dirname, "../private/admin-recruitment-review-queue.html"), "utf8");
  const between = (start, end) => js.slice(js.indexOf(start), js.indexOf(end, js.indexOf(start)));

  test("opening ?update_id= only GETs by-update; no POST happens on load", () => {
    const onLoad = between("async function openFocusedReviewFromUrl", "function showCreateFromUpdate");
    expect(onLoad).toContain("/by-update/");
    expect(onLoad).not.toContain("ensure-from-update");
    expect(onLoad).not.toMatch(/method:\s*"POST"/);
    expect(onLoad).toContain("showCreateFromUpdate(deep.updateId)");
  });

  test("the create request is sent only from the Create review button, with create: true", () => {
    const create = between("async function createReviewFromUpdate", "function showFocusedReview");
    expect(create).toContain("ensure-from-update");
    expect(create).toContain("create: true");
    expect(js.match(/ensure-from-update/g)).toHaveLength(1);
    expect(js).toContain('getElementById("rrqCreateFromUpdateBtn")?.addEventListener("click", createReviewFromUpdate)');
    expect(html).toMatch(/<div id="rrqCreateFromUpdate"[^>]*hidden/);
    expect(html).toContain('id="rrqCreateFromUpdateBtn"');
  });
});
