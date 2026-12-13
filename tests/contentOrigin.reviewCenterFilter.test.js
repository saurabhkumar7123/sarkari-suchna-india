"use strict";

/**
 * Evidence-based origin of Review Center items and Generator drafts, the additive `origin` list
 * filter, and the read-only / explicit-create contract of reviews opened from Detected Changes.
 */

jest.mock("../server/config/db", () => ({ query: jest.fn(), getConnection: jest.fn() }));

const fs = require("fs");
const path = require("path");
const {
  classifyReviewOrigin,
  classifyDraftOrigin,
  reviewOriginWhereSql,
  ORIGIN_FILTER_VALUES
} = require("../server/lib/recruitment/contentOrigin");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

/* Shapes written today by the four saveReviewItem callers (mapped by recruitmentReview.repository). */
const TEMPLATE_BUILDER_ROW = {
  id: 1,
  update_id: null,
  raw_notice: { origin: "template_builder", runId: 4 },
  processor_output: { origin: "template_builder", draftId: 9, publishPolicy: "human_publish_required", templateRunId: 4 }
};
const MANUAL_UPDATE_ROW = { id: 2, update_id: null, raw_notice: null, processor_output: { draftId: 10, origin: "manual" } };
const RUNTIME_ROW = {
  id: 3,
  update_id: 55,
  raw_notice: { title: "Admit card" },
  processor_output: { draftId: 11, draftSource: "structured_verified", needsMatching: { reason: "x" } }
};
const OPENED_FROM_UPDATE_ROW = {
  id: 4,
  update_id: 56,
  raw_notice: { updateId: 56, siteId: 2 },
  processor_output: { origin: "manual_open_review", publishPolicy: "human_publish_required" }
};

describe("classifyReviewOrigin", () => {
  test.each([
    ["Template Builder", TEMPLATE_BUILDER_ROW, "manual", "template_builder"],
    ["Template Builder (raw_notice only)", { update_id: null, raw_notice: { origin: "template_builder" }, processor_output: {} }, "manual", "template_builder"],
    ["Manual Update", MANUAL_UPDATE_ROW, "manual", "manual_update"],
    ["Monitoring runtime", RUNTIME_ROW, "automation", "monitoring"],
    ["review opened by an admin from a detected update", OPENED_FROM_UPDATE_ROW, "automation", "monitoring_admin_review"],
    ["lean row with no markers", { id: 5, update_id: null, raw_notice: null, processor_output: null }, "unknown", "unknown"],
    ["update_id 0", { update_id: 0, processor_output: {} }, "unknown", "unknown"],
    ["unrecognised origin string", { update_id: null, processor_output: { origin: "something_else" } }, "unknown", "unknown"],
    ["non-object input", null, "unknown", "unknown"]
  ])("%s", (_name, row, group, kind) => {
    const o = classifyReviewOrigin(row);
    expect(o.group).toBe(group);
    expect(o.kind).toBe(kind);
    if (group === "unknown") {
      expect(o.label).toBe("Unknown origin");
      expect(o.evidence).toBeNull();
    } else {
      expect(typeof o.evidence).toBe("string");
    }
  });
});

describe("classifyDraftOrigin", () => {
  test.each([
    ["Template Builder (server-owned templateExtraction)", { templateExtraction: { reviewState: "ok" } }, "manual", "template_builder"],
    ["Template Builder wins over a conflicting updateId", { templateExtraction: {}, updateId: 5 }, "manual", "template_builder"],
    ["Manual Update", { origin: "manual_update", data: "x" }, "manual", "manual_update"],
    ["Monitoring (updateId + automation draftSource)", { updateId: 7, draftSource: "deterministic_verified_fallback" }, "automation", "monitoring"],
    ["Monitoring (automation draftSource only)", { draftSource: "sparse_seed" }, "automation", "monitoring"],
    ["Generator AI convert (manual-only draftSource)", { draftSource: "unverified_legacy_convert" }, "manual", "generator"],
    ["plain Generator save — nothing recorded", { title: "x", data: "y" }, "unknown", "unknown"],
    ["missing payload", undefined, "unknown", "unknown"]
  ])("%s", (_name, payload, group, kind) => {
    const o = classifyDraftOrigin(payload);
    expect([o.group, o.kind]).toEqual([group, kind]);
  });
});

describe("reviewOriginWhereSql", () => {
  const exprs = { processorExpr: "@P", rawExpr: "@R" };

  test("only the three documented groups produce SQL, without bound parameters", () => {
    expect(ORIGIN_FILTER_VALUES).toEqual(["manual", "automation", "unknown"]);
    for (const g of ORIGIN_FILTER_VALUES) {
      const sql = reviewOriginWhereSql(g, exprs);
      expect(sql).toEqual(expect.any(String));
      expect(sql).not.toContain("?");
    }
    expect(reviewOriginWhereSql("all", exprs)).toBeNull();
    expect(reviewOriginWhereSql("'; DROP TABLE x; --", exprs)).toBeNull();
  });

  test("manual marker without update_id = manual; update_id without marker = automation; both or neither = unknown", () => {
    const marker = "(COALESCE(@P, '') IN ('template_builder', 'manual') OR (COALESCE(@P, '') = '' AND COALESCE(@R, '') = 'template_builder'))";
    const monitoring = "(update_id IS NOT NULL AND update_id > 0)";
    expect(reviewOriginWhereSql("manual", exprs)).toBe(`(${marker} AND NOT ${monitoring})`);
    expect(reviewOriginWhereSql("automation", exprs)).toBe(`(NOT ${marker} AND ${monitoring})`);
    expect(reviewOriginWhereSql("unknown", exprs)).toBe(`((${marker} AND ${monitoring}) OR (NOT ${marker} AND NOT ${monitoring}))`);
  });
});

describe("Review Center list — additive origin query", () => {
  const { recruitmentReviewQueueListQuerySchema } = require("../server/validations/admin.validation");

  test("validation accepts the three origins, rejects others, and stays optional", () => {
    for (const v of ["manual", "automation", "unknown", "MANUAL"]) {
      expect(recruitmentReviewQueueListQuerySchema.validate({ origin: v }).error).toBeUndefined();
    }
    expect(recruitmentReviewQueueListQuerySchema.validate({ origin: "template" }).error).toBeDefined();
    const { error, value } = recruitmentReviewQueueListQuerySchema.validate({ status: "pending" });
    expect(error).toBeUndefined();
    expect(value.origin).toBeUndefined();
  });

  let db;

  function mockSchema({ rich }) {
    db = require("../server/config/db");
    const columns = ["id", "update_id", "recruitment_id", "recruitment_event_id", "review_status", "confidence_level", "payload_json", "created_at", "updated_at"];
    if (rich) columns.push("event_type", "match_result_json", "confidence", "source_url", "title", "raw_notice_json", "normalized_notice_json", "processor_output_json", "decision", "notes");
    db.query.mockImplementation(async (sql) => {
      if (/information_schema\.columns/.test(sql)) return [columns.map((c) => ({ columnName: c }))];
      if (/information_schema\.tables/.test(sql)) return [[{ ok: 1 }]];
      if (/COUNT\(\*\)/.test(sql)) return [[{ total: 0 }]];
      return [[]];
    });
  }

  function listSql() {
    const call = db.query.mock.calls.find(([sql]) => /COUNT\(\*\)/.test(sql));
    return call[0];
  }

  beforeEach(() => {
    jest.resetModules();
  });

  test.each([true, false])("rich=%s: no origin → no origin clause (default list unchanged)", async (rich) => {
    mockSchema({ rich });
    const repo = require("../server/repositories/recruitmentReview.repository");
    await repo.list({ page: 1, limit: 20 });
    expect(listSql()).not.toMatch(/template_builder|update_id IS NOT NULL/);
  });

  test("rich schema reads the rich column first and falls back to payload_json, as mapRow does", async () => {
    mockSchema({ rich: true });
    const repo = require("../server/repositories/recruitmentReview.repository");
    await repo.list({ origin: "automation" });
    const sql = listSql();
    expect(sql).toContain("CASE WHEN processor_output_json IS NULL THEN JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.processor_output.origin')) ELSE JSON_UNQUOTE(JSON_EXTRACT(processor_output_json, '$.origin')) END");
    expect(sql).toContain("CASE WHEN raw_notice_json IS NULL THEN JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.raw_notice.origin'))");
    expect(sql).toContain("AND (NOT (");
    expect(sql).toContain("(update_id IS NOT NULL AND update_id > 0)");
  });

  test("lean schema reads origin from payload_json only", async () => {
    mockSchema({ rich: false });
    const repo = require("../server/repositories/recruitmentReview.repository");
    await repo.list({ origin: "manual" });
    const sql = listSql();
    expect(sql).toContain("COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.processor_output.origin')), '') IN ('template_builder', 'manual')");
    expect(sql).not.toContain("processor_output_json");
  });

  test("the same WHERE is used for COUNT and the page query, so totals match the filtered list", async () => {
    mockSchema({ rich: true });
    const repo = require("../server/repositories/recruitmentReview.repository");
    await repo.list({ origin: "unknown", status: "pending" });
    const count = listSql();
    const page = db.query.mock.calls.map(([sql]) => sql).find((sql) => /FROM recruitment_review_queue/.test(sql) && /LIMIT/.test(sql) && !/COUNT/.test(sql));
    const whereOf = (sql) => sql.slice(sql.indexOf("WHERE 1=1")).split(/ORDER BY|$/)[0].trim();
    expect(whereOf(page)).toBe(whereOf(count));
  });
});

describe("Review Center controller — origin on rows; detected updates stay read-only", () => {
  let controller;
  let reviewService;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock("../server/services/recruitmentReview.service", () => ({
      listReviewItems: jest.fn(),
      getReviewItemByUpdateId: jest.fn(),
      ensureReviewFromUpdate: jest.fn(),
      saveReviewItem: jest.fn(),
      getReviewItemById: jest.fn(),
      listReviewItemsForDraft: jest.fn()
    }));
    jest.doMock("../server/services/generatorDraft.service", () => ({
      getDraftById: jest.fn().mockResolvedValue(null),
      resolvePublishedPageStates: jest.fn().mockResolvedValue([])
    }));
    reviewService = require("../server/services/recruitmentReview.service");
    controller = require("../server/controllers/admin/recruitmentReviewQueue.controller");
  });

  afterEach(() => {
    jest.dontMock("../server/services/recruitmentReview.service");
    jest.dontMock("../server/services/generatorDraft.service");
  });

  function res() {
    const r = {};
    r.status = jest.fn().mockReturnValue(r);
    r.json = jest.fn().mockReturnValue(r);
    return r;
  }

  test("list passes origin to the service and attaches the derived origin to each row", async () => {
    reviewService.listReviewItems.mockResolvedValue({ data: [TEMPLATE_BUILDER_ROW, RUNTIME_ROW, { id: 9, update_id: null }], pagination: { total: 3 } });
    const r = res();
    await controller.listRecruitmentReviewQueueHandler({ query: { origin: "automation", page: 1 } }, r);
    expect(reviewService.listReviewItems).toHaveBeenCalledWith(expect.objectContaining({ origin: "automation" }));
    const body = r.json.mock.calls[0][0];
    expect(body.data.map((row) => row.origin.group)).toEqual(["manual", "automation", "unknown"]);
    expect(body.pagination).toEqual({ total: 3 });
  });

  test("GET by-update only reads: it never creates or saves a review item", async () => {
    reviewService.getReviewItemByUpdateId.mockResolvedValue(null);
    const r = res();
    await controller.getRecruitmentReviewByUpdateHandler({ params: { updateId: "56" } }, r);
    expect(r.status).toHaveBeenCalledWith(404);
    expect(reviewService.ensureReviewFromUpdate).not.toHaveBeenCalled();
    expect(reviewService.saveReviewItem).not.toHaveBeenCalled();
  });

  test("explicit Create review goes through the canonical ensure-from-update service with an audit context", async () => {
    reviewService.ensureReviewFromUpdate.mockResolvedValue({ created: true, item: OPENED_FROM_UPDATE_ROW });
    const r = res();
    await controller.ensureRecruitmentReviewFromUpdateHandler(
      { body: { update_id: 56 }, params: {}, query: {}, user: { username: "admin", id: 1 }, headers: {}, ip: "127.0.0.1" },
      r
    );
    expect(reviewService.ensureReviewFromUpdate).toHaveBeenCalledWith(56, expect.objectContaining({ workflow: "review_center.open_from_update" }));
    const body = r.json.mock.calls[0][0];
    expect(body.created).toBe(true);
    expect(body.data.origin.kind).toBe("monitoring_admin_review");
  });

  test("routes: ensure-from-update stays POST + rate limited; by-update stays GET", () => {
    const routes = read("server/api/admin/recruitmentReviewQueue.routes.js");
    expect(routes).toMatch(/router\.post\(\s*"\/recruitment-review-queue\/ensure-from-update",\s*adminSensitiveLimiter/);
    expect(routes).toMatch(/router\.get\(\s*"\/recruitment-review-queue\/by-update\/:updateId"/);
  });
});

describe("Review Center and My Drafts clients use the server origin and never infer it", () => {
  test("Review Center shows the server origin on each row and does not apply an origin list filter", () => {
    const js = read("public/assets/js/admin-recruitment-review-queue.js");
    const html = read("private/admin-recruitment-review-queue.html");
    expect(js).not.toContain('params.set("origin"');
    expect(js).not.toContain("originFilter");
    expect(html).not.toContain("rrqOriginChips");
    expect(js).toContain("originBadgeHtml");
    expect(js).toContain('"Unknown origin"');
    expect(js).not.toMatch(/processor_output\.origin|draftSource/);
  });

  test("My Drafts shows the server origin badge", () => {
    const js = read("public/assets/js/admin-generator-drafts.js");
    expect(js).toContain("originBadgeHtml(row.origin)");
    expect(js).toContain('"Unknown origin"');
    expect(js).not.toMatch(/templateExtraction|draftSource/);
  });

  test("draft list summaries carry the evidence-based origin", () => {
    expect(read("server/controllers/admin/generatorDraft.controller.js")).toContain("origin: classifyDraftOrigin(payload)");
  });
});
