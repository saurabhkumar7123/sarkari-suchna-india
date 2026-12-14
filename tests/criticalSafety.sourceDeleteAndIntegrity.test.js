"use strict";

/**
 * Source deletion never cascades monitoring history, needs a signed-in actor + typed confirmation,
 * re-checks dependencies under the row lock and audits in the same transaction. The integrity
 * report and the retention plan are read-only.
 */

const fs = require("fs");
const path = require("path");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const ACTOR = { actor: "admin", actorId: "1", ip: "127.0.0.1", userAgent: "jest", requestId: "req-1" };

describe("sourceDeletion.service", () => {
  let svc;
  let conn;
  let state;
  let refusals;

  function load({ auditTable = true } = {}) {
    jest.resetModules();
    refusals = [];
    state = { site: { id: 3, name: "SSC", url: "https://ssc.gov.in/", is_active: 0 }, updates: 0, reviews: 0, deleteAffected: 1 };
    conn = {
      beginTransaction: jest.fn(async () => {}),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
      release: jest.fn(),
      query: jest.fn(async (sql) => {
        if (/FROM monitored_sites WHERE id = \? LIMIT 1 FOR UPDATE/.test(sql)) return [[state.site].filter(Boolean)];
        if (/COUNT\(\*\) AS n FROM updates/.test(sql)) return [[{ n: state.updates }]];
        if (/recruitment_review_queue q JOIN updates/.test(sql)) return [[{ n: state.reviews }]];
        if (/^DELETE FROM monitored_sites/.test(sql.trim())) return [{ affectedRows: state.deleteAffected }];
        if (/INSERT INTO automation_audit_log/.test(sql)) return [{ insertId: 1 }];
        throw new Error(`unexpected SQL ${sql}`);
      })
    };
    jest.doMock("../server/config/db", () => ({ getConnection: jest.fn(async () => conn), query: jest.fn() }));
    jest.doMock("../server/lib/enterprise/base/schemaGuard", () => ({ tableExists: jest.fn(async () => auditTable) }));
    jest.doMock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async (e) => refusals.push(e)) }));
    svc = require("../server/services/updates/sourceDeletion.service");
  }

  afterAll(() => {
    for (const p of ["../server/config/db", "../server/lib/enterprise/base/schemaGuard", "../server/repositories/enterprise/auditEnterprise.repository"]) jest.dontMock(p);
    jest.resetModules();
  });

  const sqlOf = () => conn.query.mock.calls.map(([q]) => q.replace(/\s+/g, " ").trim());

  test("a source without history is deleted with its audit row in the same transaction", async () => {
    load();
    const out = await svc.deleteSourcePermanently(3, { actor: ACTOR, confirm: true, confirmSourceId: "3", reason: "duplicate test source" });
    expect(out).toMatchObject({ deleted: true, sourceId: 3 });
    const sql = sqlOf();
    expect(sql.findIndex((q) => q.startsWith("SELECT id, name, url, is_active FROM monitored_sites"))).toBeLessThan(sql.findIndex((q) => q.startsWith("DELETE FROM monitored_sites")));
    expect(sql.find((q) => q.startsWith("DELETE FROM monitored_sites"))).toMatch(/AND NOT EXISTS \(SELECT 1 FROM updates WHERE site_id = \?\)/);
    const auditCall = conn.query.mock.calls.find(([q]) => /INSERT INTO automation_audit_log/.test(q));
    expect(auditCall[1][0]).toBe("admin");
    expect(JSON.parse(auditCall[1][2])).toMatchObject({ reason: "duplicate test source", dependents: { updates: 0, reviewItems: 0 } });
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(conn.rollback).not.toHaveBeenCalled();
  });

  test("monitoring history blocks the delete (409), nothing deleted, refusal audited", async () => {
    load();
    state.updates = 12;
    state.reviews = 2;
    await expect(svc.deleteSourcePermanently(3, { actor: ACTOR, confirm: true, confirmSourceId: 3 })).rejects.toMatchObject({
      statusCode: 409,
      code: "source_has_history",
      dependents: { updates: 12, reviewItems: 2 }
    });
    expect(sqlOf().some((q) => q.startsWith("DELETE"))).toBe(false);
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
    expect(refusals).toEqual([expect.objectContaining({ eventType: "source_delete_refused", status: "rejected", actor: "admin", detail: expect.objectContaining({ code: "source_has_history" }) })]);
  });

  test("history added concurrently (DELETE guard matches nothing) → 409 source_changed, rolled back", async () => {
    load();
    state.deleteAffected = 0;
    await expect(svc.deleteSourcePermanently(3, { actor: ACTOR, confirm: true, confirmSourceId: 3 })).rejects.toMatchObject({ statusCode: 409, code: "source_changed" });
    expect(sqlOf().some((q) => /INSERT INTO automation_audit_log/.test(q))).toBe(false);
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
  });

  test.each([
    [{ actor: null, confirm: true, confirmSourceId: 3 }, 401, "actor_required"],
    [{ actor: { actor: "" }, confirm: true, confirmSourceId: 3 }, 401, "actor_required"],
    [{ actor: ACTOR }, 400, "confirmation_required"],
    [{ actor: ACTOR, confirm: "true", confirmSourceId: 3 }, 400, "confirmation_required"],
    [{ actor: ACTOR, confirm: true, confirmSourceId: 4 }, 400, "confirmation_required"]
  ])("refused before any database write: %p → %i %s", async (input, status, code) => {
    load();
    await expect(svc.deleteSourcePermanently(3, input)).rejects.toMatchObject({ statusCode: status, code });
    expect(conn.query).not.toHaveBeenCalled();
  });

  test("invalid id → 400; unknown source → 404; missing audit table → 503 (fail closed)", async () => {
    load();
    await expect(svc.deleteSourcePermanently("3 OR 1=1", { actor: ACTOR, confirm: true, confirmSourceId: 3 })).rejects.toMatchObject({ statusCode: 400 });
    state.site = null;
    await expect(svc.deleteSourcePermanently(3, { actor: ACTOR, confirm: true, confirmSourceId: 3 })).rejects.toMatchObject({ statusCode: 404 });
    load({ auditTable: false });
    await expect(svc.deleteSourcePermanently(3, { actor: ACTOR, confirm: true, confirmSourceId: 3 })).rejects.toMatchObject({ statusCode: 503 });
    expect(conn.query).not.toHaveBeenCalled();
  });

  test("shared per-source stores (policies / rules / check history) are never written by a delete", () => {
    const src = read("server/services/updates/sourceDeletion.service.js");
    expect(src).not.toMatch(/sourceGovernancePolicy|sourceCheckHistory|writeFile|unlink/);
  });
});

describe("source delete endpoints", () => {
  test("the legacy DELETE /sites/:id is retired (410) and writes nothing", async () => {
    jest.resetModules();
    jest.doMock("../server/services/queue/siteQueue", () => ({
      siteCheckQueue: { getJobCounts: jest.fn(async () => ({})), add: jest.fn(async () => ({})), on: jest.fn() },
      heavyTaskQueue: { on: jest.fn() },
      queueConnection: { on: jest.fn(), quit: jest.fn(async () => {}), disconnect: jest.fn() },
      getQueueCompatibility: jest.fn(async () => ({ supported: true, version: "7.0.0" })),
      getQueueConnectionError: () => null
    }));
    jest.doMock("../server/config/redis", () => {
      const client = {
        on: jest.fn(function on() { return client; }),
        connect: jest.fn(async () => {}),
        quit: jest.fn(async () => {}),
        disconnect: jest.fn(),
        isOpen: false,
        isReady: false,
        get: jest.fn(async () => null)
      };
      client.ensureRedis = jest.fn(async () => {});
      return client;
    });
    jest.doMock("../server/services/adminActivity.service", () => ({ recordActivity: jest.fn(async () => {}) }));
    try {
      const realRepo = require("../server/services/updates/updates.repository");
      expect(realRepo.deleteSite).toBeUndefined();
      const getSiteById = jest.spyOn(realRepo, "getSiteById");
      const { deleteSiteHandler } = require("../server/controllers/admin/updates.controller");
      const res = { status: jest.fn(() => res) };
      await new Promise((resolve) => {
        res.json = jest.fn(() => (resolve(), res));
        deleteSiteHandler({ params: { id: "3" }, user: { username: "admin" }, headers: {} }, res, resolve);
      });
      expect(res.status).toHaveBeenCalledWith(410);
      expect(res.json.mock.calls[0][0]).toMatchObject({ code: "legacy_source_delete_retired" });
      expect(getSiteById).not.toHaveBeenCalled();
    } finally {
      jest.dontMock("../server/services/adminActivity.service");
      jest.dontMock("../server/services/queue/siteQueue");
      jest.dontMock("../server/config/redis");
      jest.restoreAllMocks();
      jest.resetModules();
    }
  });

  test("no unguarded DELETE FROM monitored_sites remains in the server", () => {
    const walk = (dir) =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
        const p = path.join(dir, d.name);
        return d.isDirectory() ? walk(p) : d.name.endsWith(".js") ? [p] : [];
      });
    const hits = walk(path.join(__dirname, "..", "server")).filter((p) => /DELETE FROM monitored_sites/.test(fs.readFileSync(p, "utf8")));
    expect(hits.map((p) => path.relative(path.join(__dirname, ".."), p).split(path.sep).join("/"))).toEqual(["server/services/updates/sourceDeletion.service.js"]);
  });

  test("the Source Manager delete passes the signed-in actor (never the body) and the typed confirmation", async () => {
    jest.resetModules();
    const deleteSourceById = jest.fn(async () => ({ deleted: true, source: { id: 3 } }));
    jest.doMock("../server/services/automationControlCenter.service", () => ({ deleteSourceById }));
    jest.doMock("../server/services/adminActivity.service", () => ({ recordActivity: jest.fn(async () => {}) }));
    const ctl = require("../server/controllers/admin/automationControlCenter.controller");
    const res = { json: jest.fn() };
    await ctl.deleteSourceHandler(
      { params: { id: "3" }, body: { confirm: true, confirmSourceId: 3, actor: "attacker", reason: "dup" }, user: { username: "editor", id: 2 }, headers: {}, ip: "127.0.0.1" },
      res
    );
    expect(deleteSourceById).toHaveBeenCalledWith("3", expect.objectContaining({ confirm: true, confirmSourceId: 3, reason: "dup", actor: expect.objectContaining({ actor: "editor" }) }));
    jest.dontMock("../server/services/automationControlCenter.service");
    jest.dontMock("../server/services/adminActivity.service");
    jest.resetModules();
  });

  test("the Source Manager UI sends the confirmation with DELETE", () => {
    const js = read("public/assets/js/admin-automation-control-center.js");
    expect(js).toMatch(/method: "DELETE",\s*body: JSON\.stringify\(\{ confirm: true, confirmSourceId: Number\(id\) \}\)/);
  });
});

describe("retention is report-only", () => {
  test("the scheduler only plans retention; it never calls the cleanup", () => {
    const src = read("server/services/updates/updateScheduler.js");
    expect(src).not.toMatch(/cleanupOldUpdates/);
    expect(src).toMatch(/planUpdateRetention\(CLEANUP_DAYS\)/);
  });

  test("planUpdateRetention issues a single SELECT and reports referenced rows as protected", async () => {
    jest.resetModules();
    const db = { query: jest.fn(async () => [[{ eligible: 9, referenced: 9 }]]) };
    jest.doMock("../server/config/db", () => db);
    const repo = require("../server/services/updates/updates.repository");
    const plan = await repo.planUpdateRetention(30);
    expect(plan).toEqual({ mode: "report_only", retentionDays: 30, eligible: 9, referenced: 9, removable: 0, deleted: 0 });
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][0]).toMatch(/^\s*SELECT/);
    expect(db.query.mock.calls[0][0]).not.toMatch(/DELETE|UPDATE|INSERT/);
    jest.dontMock("../server/config/db");
    jest.resetModules();
  });

  test("explicit cleanup excludes referenced updates (review item / recruitment link) when it deletes", async () => {
    jest.resetModules();
    const db = { query: jest.fn(async (sql) => (/^\s*SELECT/.test(sql) ? [[{ id: 4 }, { id: 5 }]] : [{ affectedRows: 2 }])) };
    jest.doMock("../server/config/db", () => db);
    const repo = require("../server/services/updates/updates.repository");
    expect(await repo.cleanupOldUpdates(30)).toBe(2);
    const [select, del] = db.query.mock.calls.map((c) => c[0].replace(/\s+/g, " "));
    expect(select).toMatch(/u\.recruitment_id IS NOT NULL/);
    expect(select).toMatch(/supersedes_update_id = u\.id/);
    expect(select).toMatch(/duplicate_of_update_id = u\.id/);
    expect(select).toMatch(/generator_drafts/);
    expect(del).toMatch(/DELETE u FROM updates u/);
    expect(del).toMatch(/newer\.supersedes_update_id = u\.id/);
    expect(del).toMatch(/u\.recruitment_id IS NULL/);
    expect(del).toMatch(/u\.recruitment_event_id IS NULL/);
    expect(del).toMatch(/duplicate_of_update_id = u\.id/);
    expect(del).toMatch(/generator_drafts/);
    jest.dontMock("../server/config/db");
    jest.resetModules();
  });
});

describe("stale-reference integrity report", () => {
  const { buildStaleReferenceReport, STATES } = require("../server/lib/integrity/staleReferenceReport");

  test("empty database: no findings, zero totals", () => {
    const r = buildStaleReferenceReport({ now: new Date("2026-10-28T00:00:00Z") });
    expect(r.findings).toEqual([]);
    expect(r.readOnly).toBe(true);
    expect(Object.values(r.totals).every((n) => n === 0)).toBe(true);
  });

  test("Draft #37 / Review #39 / Run #2: deleted (audited) vs missing (no evidence), open vs closed items", () => {
    const r = buildStaleReferenceReport({
      runs: [{ id: 3, draft_id: 38, review_id: 40 }],
      archivedRunIds: [3],
      reviews: [
        { id: 39, status: "needs_matching", processor_output: JSON.stringify({ draftId: 37, templateRunId: 2 }) },
        { id: 40, status: "pending", processor_output: { draftId: 38, templateRunId: 3 } },
        { id: 41, status: "rejected", processor_output: { draftId: 99 } }
      ],
      drafts: [],
      evidence: { deletedRunIds: [2], deletedDraftIds: [37, 38] }
    });
    const by = (kind, id) => r.findings.find((f) => f.kind === kind && f.id === id);
    expect(by("review_draft_reference", 39)).toMatchObject({ severity: "action_required", ref: { id: 37, state: STATES.DELETED } });
    expect(by("review_run_reference", 39)).toMatchObject({ severity: "info", ref: { id: 2, state: STATES.DELETED } });
    expect(by("review_run_reference", 40)).toMatchObject({ ref: { id: 3, state: STATES.ARCHIVED } });
    expect(by("review_draft_reference", 41)).toMatchObject({ severity: "info", ref: { id: 99, state: STATES.MISSING } });
    expect(by("run_draft_reference", 3)).toMatchObject({ archived: true, ref: { id: 38, state: STATES.DELETED } });
    expect(r.totals).toMatchObject({ reviewItems: 3, openReviewItems: 2, archivedRuns: 1 });
  });

  test("published drafts: trash, permanently deleted, missing, and a newer page reusing the slug", () => {
    const r = buildStaleReferenceReport({
      drafts: [
        { id: 1, status: "published", published_page_id: 1, published_slug: "a", published_at: "2026-10-01T00:00:00Z" },
        { id: 2, status: "published", published_page_id: 2, published_slug: "b", published_at: "2026-10-01T00:00:00Z" },
        { id: 3, status: "published", published_page_id: 3, published_slug: "c", published_at: "2026-10-01T00:00:00Z" },
        { id: 4, status: "published", published_page_id: null, published_slug: "d", published_at: "2026-10-01T00:00:00Z" },
        { id: 5, status: "published", published_page_id: 5, published_slug: "e", published_at: "2026-10-01T00:00:00Z" }
      ],
      pages: [
        { id: 1, slug: "a", deleted: 1, created_at: "2026-09-01T00:00:00Z" },
        { id: 9, slug: "d", deleted: 0, created_at: "2026-10-20T00:00:00Z" },
        { id: 5, slug: "e", deleted: 0, created_at: "2026-09-30T00:00:00Z" }
      ],
      evidence: { permanentlyDeletedPageSlugs: ["b"] },
      pagesAutoIncrement: 4
    });
    const ref = (id) => (r.findings.find((f) => f.kind === "published_draft_page_reference" && f.id === id) || {}).ref;
    expect(ref(1)).toMatchObject({ state: STATES.TRASH });
    expect(ref(2)).toMatchObject({ state: STATES.DELETED });
    expect(ref(3)).toMatchObject({ state: STATES.MISSING });
    expect(ref(4)).toMatchObject({ state: STATES.MISSING });
    expect(ref(5)).toBeUndefined();
    expect(r.findings.find((f) => f.kind === "page_id_reuse_risk")).toMatchObject({ severity: "warning" });
  });

  test("open draft whose Template Builder run is gone, and a soft-delete that was never applied", () => {
    const r = buildStaleReferenceReport({
      drafts: [{ id: 7, status: "draft", payload: { templateExtraction: { runId: 12 } } }],
      recruitments: [{ id: 41 }],
      softDeletes: [
        { entity_type: "recruitment", entity_id: 41, restored_at: null, permanent_deleted_at: null },
        { entity_type: "recruitment", entity_id: 42, restored_at: "2026-10-01", permanent_deleted_at: null }
      ]
    });
    expect(r.findings.map((f) => [f.kind, f.id, f.severity])).toEqual([
      ["open_draft_run_reference", 7, "action_required"],
      ["soft_delete_not_applied", 41, "warning"]
    ]);
  });

  test("the report script is read-only and local-only", () => {
    const src = read("scripts/integrity-report-readonly.js");
    expect(src).toMatch(/START TRANSACTION READ ONLY/);
    expect(src).toMatch(/SET SESSION TRANSACTION READ ONLY/);
    expect(src).toMatch(/LOCAL_HOSTS\.has\(host\)/);
    expect(src).not.toMatch(/\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM|DROP |TRUNCATE|ALTER TABLE)\b/i);
    expect(src).not.toMatch(/writeFileSync|appendFileSync|unlinkSync/);
  });
});
