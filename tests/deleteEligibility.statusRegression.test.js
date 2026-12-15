"use strict";

/**
 * Status never grants or refuses permanent delete.
 * A linked update's recruitment, event, draft, canonical page, or standalone page
 * blocks the review. An update is offered for permanent delete only after the
 * backend dependency check.
 */

const fs = require("fs");
const path = require("path");

const deleteDependency = require("../server/services/deleteDependency.service");
const guide = require("../public/assets/js/admin-delete-guide.js");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

const REVIEW_STATUSES = [
  "needs_matching",
  "pending",
  "rejected",
  "under_review",
  "approved",
  "frozen",
  "new_recruitment_required",
  "resolved",
  "dismissed"
];

function executor(scenario) {
  return {
    query: async (sql, params) => {
      const text = String(sql);
      const values = (params || []).map((value) => String(value));
      if (/information_schema/.test(text)) {
        if (scenario.successors && values.includes("supersedes_update_id")) return [[{ ok: 1 }]];
        if (scenario.duplicateColumn && values.includes("duplicate_of_update_id")) return [[{ ok: 1 }]];
        return [[]];
      }
      if (/FROM updates WHERE id = \?/.test(text)) return [scenario.update ? [scenario.update] : []];
      if (/supersedes_update_id = \?/.test(text)) return [(scenario.successors || []).map((id) => ({ id }))];
      if (/FROM recruitment_review_queue WHERE update_id/.test(text)) return [scenario.reviewsByUpdate || []];
      if (/duplicate_of_update_id = \?/.test(text)) return [scenario.duplicateReviews || []];
      if (/FROM pages/.test(text)) {
        if (text.includes("$.reviewLinkage.reviewId")) return [scenario.reviewPages || []];
        if (text.includes("$.reviewLinkage.updateId")) return [scenario.updatePages || []];
        return [[]];
      }
      if (/FROM generator_drafts/.test(text)) {
        if (text.includes("$.reviewLinkage.reviewId") && scenario.reviewDraftId && values.includes("4")) {
          return [[{ id: scenario.reviewDraftId }]];
        }
        if (text.includes("$.reviewLinkage.updateId") && scenario.updateDraftId && values.includes(String(scenario.update && scenario.update.id))) {
          return [[{ id: scenario.updateDraftId }]];
        }
        return [[]];
      }
      return [[]];
    }
  };
}

function fingerprint(decision) {
  return {
    allowed: decision.allowed,
    pairedUpdateId: decision.pairedUpdateId || null,
    codes: (decision.blockers || []).map((item) => item.code)
  };
}

const exclusiveReview = { id: 4, update_id: 9, recruitment_id: null, recruitment_event_id: null };
const cleanUpdate = { id: 9, recruitment_id: null, recruitment_event_id: null };

function scenario(extra) {
  return Object.assign(
    {
      update: null,
      reviewsByUpdate: [],
      row: { id: 4, update_id: null, recruitment_id: null, recruitment_event_id: null }
    },
    extra
  );
}

describe("review delete ignores status and inherits update dependencies", () => {
  const cases = [
    {
      name: "unlinked review",
      scenario: scenario({}),
      expect: { allowed: true, pairedUpdateId: null, codes: [] }
    },
    {
      name: "review linked to a recruitment",
      scenario: scenario({ row: { id: 4, update_id: null, recruitment_id: 3, recruitment_event_id: null } }),
      expect: { allowed: false, pairedUpdateId: null, codes: ["linked_recruitment"] }
    },
    {
      name: "review linked to an event",
      scenario: scenario({ row: { id: 4, update_id: null, recruitment_id: null, recruitment_event_id: 6 } }),
      expect: { allowed: false, pairedUpdateId: null, codes: ["linked_recruitment_event"] }
    },
    {
      name: "review linked only to a deletable update",
      scenario: scenario({
        update: cleanUpdate,
        reviewsByUpdate: [exclusiveReview],
        row: { id: 4, update_id: 9, recruitment_id: null, recruitment_event_id: null }
      }),
      expect: { allowed: true, pairedUpdateId: 9, codes: [] }
    },
    {
      name: "linked update still belongs to a recruitment",
      scenario: scenario({
        update: { id: 9, recruitment_id: 3, recruitment_event_id: null },
        reviewsByUpdate: [exclusiveReview],
        row: { id: 4, update_id: 9, recruitment_id: null, recruitment_event_id: null }
      }),
      expect: { allowed: false, pairedUpdateId: null, codes: ["linked_recruitment"] }
    },
    {
      name: "linked update still belongs to an event",
      scenario: scenario({
        update: { id: 9, recruitment_id: null, recruitment_event_id: 6 },
        reviewsByUpdate: [exclusiveReview],
        row: { id: 4, update_id: 9, recruitment_id: null, recruitment_event_id: null }
      }),
      expect: { allowed: false, pairedUpdateId: null, codes: ["linked_recruitment_event"] }
    },
    {
      name: "draft names the update through reviewLinkage",
      scenario: scenario({
        update: cleanUpdate,
        updateDraftId: 21,
        reviewsByUpdate: [exclusiveReview],
        row: { id: 4, update_id: 9, recruitment_id: null, recruitment_event_id: null }
      }),
      expect: { allowed: false, pairedUpdateId: null, codes: ["linked_draft"] }
    },
    {
      name: "draft names the review through reviewLinkage",
      scenario: scenario({ reviewDraftId: 22 }),
      expect: { allowed: false, pairedUpdateId: null, codes: ["linked_draft"] }
    },
    {
      name: "linked update is on a canonical page",
      scenario: scenario({
        update: cleanUpdate,
        updatePages: [{ id: 30, recruitment_id: 8 }],
        reviewsByUpdate: [exclusiveReview],
        row: { id: 4, update_id: 9, recruitment_id: null, recruitment_event_id: null }
      }),
      expect: { allowed: false, pairedUpdateId: null, codes: ["linked_publish_page"] }
    },
    {
      name: "linked update is on a standalone page",
      scenario: scenario({
        update: cleanUpdate,
        updatePages: [{ id: 31, recruitment_id: null }],
        reviewsByUpdate: [exclusiveReview],
        row: { id: 4, update_id: 9, recruitment_id: null, recruitment_event_id: null }
      }),
      expect: { allowed: false, pairedUpdateId: null, codes: ["linked_standalone_page"] }
    },
    {
      name: "linked update has a newer revision",
      scenario: scenario({
        update: cleanUpdate,
        successors: [11],
        reviewsByUpdate: [exclusiveReview],
        row: { id: 4, update_id: 9, recruitment_id: null, recruitment_event_id: null }
      }),
      expect: { allowed: false, pairedUpdateId: null, codes: ["superseded_by"] }
    },
    {
      name: "linked update is a duplicate original",
      scenario: scenario({
        update: cleanUpdate,
        duplicateColumn: true,
        duplicateReviews: [{ id: 8, update_id: null, recruitment_id: null, recruitment_event_id: null }],
        reviewsByUpdate: [exclusiveReview],
        row: { id: 4, update_id: 9, recruitment_id: null, recruitment_event_id: null }
      }),
      expect: { allowed: false, pairedUpdateId: null, codes: ["duplicate_original"] }
    },
    {
      name: "update is shared with another exclusive review",
      scenario: scenario({
        update: cleanUpdate,
        reviewsByUpdate: [
          exclusiveReview,
          { id: 5, update_id: 9, recruitment_id: null, recruitment_event_id: null }
        ],
        row: { id: 4, update_id: 9, recruitment_id: null, recruitment_event_id: null }
      }),
      expect: { allowed: true, pairedUpdateId: null, codes: [] }
    }
  ];

  test.each(cases)("$name is the same for every review status", async ({ scenario: spec, expect: expected }) => {
    const seen = [];
    for (const status of REVIEW_STATUSES) {
      const row = Object.assign({}, spec.row, { status, operator_status: status === "rejected" ? "ignored" : "active" });
      const decision = await deleteDependency.inspectReview(executor(spec), 4, row);
      const mark = fingerprint(decision);
      expect(mark).toEqual(expected);
      expect(decision.blockers.some((item) => /status/i.test(item.code))).toBe(false);
      seen.push(JSON.stringify(mark));
    }
    expect(new Set(seen).size).toBe(1);
  });

  test("a missing linked update is not paired, and the review status still does not decide", async () => {
    const spec = scenario({
      update: null,
      row: { id: 4, update_id: 9, recruitment_id: null, recruitment_event_id: null }
    });
    for (const status of ["needs_matching", "pending", "rejected"]) {
      const decision = await deleteDependency.inspectReview(executor(spec), 4, { ...spec.row, status });
      expect(fingerprint(decision)).toEqual({ allowed: true, pairedUpdateId: null, codes: [] });
    }
  });

  test("dependency checks read reviewLinkage ids", () => {
    expect(deleteDependency.updatePayloadReferenceSql("gd.payload", "?")).toContain("$.reviewLinkage.updateId");
    expect(deleteDependency.reviewPayloadReferenceSql("payload", "?")).toContain("$.reviewLinkage.reviewId");
    expect(deleteDependency.updateStillReferencedSql("u")).toContain("$.reviewLinkage.updateId");
    const disposition = read("server/services/updates/updateDisposition.service.js");
    expect(disposition).toContain("updatePayloadReferenceSql");
    expect(disposition).toContain("UPDATE_PAYLOAD_ID_PATHS");
  });
});

describe("retention keeps an update named only by reviewLinkage", () => {
  afterEach(() => {
    jest.dontMock("../server/config/db");
    jest.resetModules();
  });

  test("the retention report and the explicit cleanup both match $.reviewLinkage.updateId", async () => {
    jest.resetModules();
    const db = { query: jest.fn(async () => [[{ id: 4 }], { affectedRows: 0 }]) };
    db.query.mockImplementation(async (sql) => (/^\s*SELECT/.test(sql) ? [[{ id: 4 }]] : [{ affectedRows: 0 }]));
    jest.doMock("../server/config/db", () => db);
    const repo = require("../server/services/updates/updates.repository");
    await repo.planUpdateRetention(30);
    await repo.cleanupOldUpdates(30);
    const sql = db.query.mock.calls.map((call) => call[0]).join("\n");
    expect(sql).toContain("$.reviewLinkage.updateId");
    expect(sql.match(/\$\.reviewLinkage\.updateId/g).length).toBeGreaterThanOrEqual(2);
    expect(sql).not.toMatch(/DELETE[\s\S]*review_status|operator_status\s*=/);
  });
});

describe("monitoring update delete check does not use status or the cached row", () => {
  afterEach(() => {
    jest.dontMock("../server/config/db");
    jest.dontMock("../server/lib/enterprise/base/schemaGuard");
    jest.resetModules();
  });

  function load(state) {
    jest.resetModules();
    const query = jest.fn(async (sql, params) => {
      const text = String(sql);
      const values = (params || []).map((value) => String(value));
      if (/information_schema/.test(text)) {
        if (/column_name IN \('recruitment_id'/.test(text)) {
          return [[{ columnName: "recruitment_id" }, { columnName: "recruitment_event_id" }]];
        }
        return [[]];
      }
      if (/FROM updates WHERE id = \?/.test(text)) return [[state.row].filter(Boolean)];
      if (/FROM recruitment_review_queue WHERE update_id/.test(text)) return [state.reviews || []];
      if (/FROM generator_drafts/.test(text)) {
        if (text.includes("$.reviewLinkage.updateId") && state.draftId && values.includes(String(state.row && state.row.id))) {
          return [[{ id: state.draftId }]];
        }
        return [[]];
      }
      if (/FROM pages/.test(text)) return [state.pages || []];
      return [[]];
    });
    jest.doMock("../server/config/db", () => ({ query, getConnection: jest.fn() }));
    jest.doMock("../server/lib/enterprise/base/schemaGuard", () => ({ tableExists: jest.fn(async () => true) }));
    return require("../server/services/updates/updateDisposition.service");
  }

  test("ignored and active rows follow the same dependency result", async () => {
    const unlinked = { id: 9, title: "Notice", recruitment_id: null, recruitment_event_id: null };
    const ignored = await load({ row: { ...unlinked, operator_status: "ignored" } }).getUpdateDeleteCheck(9);
    const active = await load({ row: { ...unlinked, operator_status: "active" } }).getUpdateDeleteCheck(9);
    expect(ignored.canDelete).toBe(true);
    expect(active.canDelete).toBe(true);
    expect(ignored.blockers).toEqual([]);

    const linked = { id: 9, title: "Notice", recruitment_id: 3, recruitment_event_id: null };
    const ignoredLinked = await load({ row: { ...linked, operator_status: "ignored" } }).getUpdateDeleteCheck(9);
    const activeLinked = await load({ row: { ...linked, operator_status: "active" } }).getUpdateDeleteCheck(9);
    expect(ignoredLinked.canDelete).toBe(false);
    expect(activeLinked.canDelete).toBe(false);
    expect(ignoredLinked.blockers.map((item) => item.code)).toContain("linked_recruitment");
    expect(activeLinked.blockers.map((item) => item.code)).toEqual(ignoredLinked.blockers.map((item) => item.code));
  });

  test("a draft stored only on reviewLinkage blocks the check", async () => {
    const decision = await load({
      row: { id: 9, title: "Notice", recruitment_id: null, recruitment_event_id: null, operator_status: "active" },
      draftId: 21
    }).getUpdateDeleteCheck(9);
    expect(decision.canDelete).toBe(false);
    expect(decision.blockers.map((item) => item.code)).toContain("linked_draft");
  });

  test("the updates route exposes the dependency check before permanent delete", () => {
    const routes = read("server/api/admin/updates.routes.js");
    expect(routes.indexOf('router.get("/updates/:id/delete-check"')).toBeGreaterThan(-1);
    expect(routes.indexOf('router.get("/updates/:id/delete-check"')).toBeLessThan(
      routes.indexOf('router.post("/updates/:id/permanent-delete"')
    );
  });
});

describe("Review Center linkage panel follows recruitment_id for every status", () => {
  const src = read("public/assets/js/admin-recruitment-review-queue.js");
  const start = src.indexOf("function recruitmentLinkageVisible");
  const end = src.indexOf("function renderLinkage");
  const visible = new Function(`${src.slice(start, end)}; return recruitmentLinkageVisible;`)();

  test.each(REVIEW_STATUSES)("%s shows the panel only when a recruitment id exists", (status) => {
    expect(visible({ status, recruitment_id: 12 })).toBe(true);
    expect(visible({ status, recruitment_id: "8" })).toBe(true);
    expect(visible({ status, recruitment_id: null })).toBe(false);
    expect(visible({ status })).toBe(false);
    expect(visible({ status, recruitment_id: "" })).toBe(false);
    expect(visible({ status, recruitment_id: 0 })).toBe(false);
  });

  test("renderLinkage uses that rule and does not hide Needs Matching or Rejected", () => {
    const linkage = src.slice(src.indexOf("function renderLinkage"), src.indexOf("function syncStatusChips"));
    expect(linkage).toContain("recruitmentLinkageVisible(item)");
    expect(linkage).not.toContain("needs_matching");
    expect(linkage).not.toContain("rejected");
  });
});

describe("update delete guide refuses cached permission", () => {
  test("a clean cached row does not offer permanent delete", () => {
    const html = guide.renderGuideHtml(guide.buildUpdateGuide({
      updateId: 9,
      title: "Cached notice",
      row: { id: 9, title: "Cached notice" },
      recommendedAction: "permanent_delete"
    }));
    expect(html).not.toContain('data-dag-action="permanent_delete"');
    expect(html).toContain("cached update row");
  });

  test("a cached recruitment link does not block once the dependency check allows delete", () => {
    const html = guide.renderGuideHtml(guide.buildUpdateGuide({
      updateId: 9,
      dependencyChecked: true,
      allowed: true,
      blockers: [],
      row: { id: 9, recruitment_id: 3, recruitment_event_id: 4, draft_id: 8 },
      recommendedAction: "permanent_delete"
    }));
    expect(html).toContain('data-dag-action="permanent_delete"');
  });

  test("a dependency blocker is kept when the cached row looks unlinked", () => {
    const html = guide.renderGuideHtml(guide.buildUpdateGuide({
      updateId: 9,
      dependencyChecked: true,
      allowed: false,
      blockers: [{ code: "linked_draft", label: "draft", ids: [21], count: 1, reason: "Update 9 is stored on draft 21." }],
      row: { id: 9, recruitment_id: null, recruitment_event_id: null },
      recommendedAction: "ignore"
    }));
    expect(html).not.toContain('data-dag-action="permanent_delete"');
    expect(html).toContain("draft");
    expect(html).toContain('data-dag-action="ignore"');
  });
});
