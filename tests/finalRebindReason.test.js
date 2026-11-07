"use strict";

/**
 * Recruitment ↔ page / draft association after the Recruitments-page linking forms were removed:
 * a page is linked only by Manual Publish and is never moved to another recruitment; a draft save
 * never rebinds a draft; bindings fail closed without an authenticated actor.
 * Isolated fixtures only: in-memory pages / drafts and the in-memory audit table.
 */

const fs = require("fs");
const path = require("path");

jest.mock("../server/config/db", () => require("./helpers/associationAuditDbFake").db);
jest.mock("../server/lib/enterprise/base/schemaGuard", () => require("./helpers/associationAuditDbFake").schemaGuard);
jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => ({})) }));
jest.mock("../server/services/adminActivity.service", () => ({ recordActivity: jest.fn(async () => {}) }));
jest.mock("../server/services/sharedPreview.service", () => ({ refreshAfterChange: jest.fn(async () => {}) }));
jest.mock("../server/repositories/recruitment.repository", () => ({
  getRecruitmentById: jest.fn(async (id) => ([41, 42].includes(Number(id)) ? { id: Number(id) } : null))
}));
jest.mock("../server/repositories/recruitmentEvent.repository", () => ({
  getRecruitmentEventById: jest.fn(async (id) => ({ 90: { id: 90, recruitment_id: 41 }, 92: { id: 92, recruitment_id: 42 } })[Number(id)] || null)
}));
jest.mock("../server/repositories/recruitmentPageLink.repository", () => {
  const pages = new Map();
  const clone = (x) => (x ? { ...x } : null);
  return {
    __pages: pages,
    linkageColumnsExist: jest.fn(async () => true),
    findPageLinkageById: jest.fn(async (id) => clone(pages.get(id))),
    findPageLinkageBySlug: jest.fn(async (slug) => clone([...pages.values()].find((p) => p.slug === slug))),
    findPageLinkageByIdForUpdate: jest.fn(async (_c, id) => clone(pages.get(id))),
    findOtherRecruitmentPagesForUpdate: jest.fn(async (_c, rid, excludeId) =>
      [...pages.values()].filter((p) => Number(p.recruitment_id) === Number(rid) && Number(p.id) !== Number(excludeId)).map(clone)
    ),
    setPageLinkage: jest.fn(async (id, l, conn) => {
      conn.__writes.push(() => Object.assign(pages.get(id), l));
      return { ...pages.get(id), ...l };
    })
  };
});
jest.mock("../server/repositories/generatorDraft.repository", () => {
  const rows = new Map();
  const clone = (x) => (x ? JSON.parse(JSON.stringify(x)) : null);
  return {
    __rows: rows,
    tableExists: jest.fn(async () => true),
    linkageColumnsExist: jest.fn(async () => true),
    findById: jest.fn(async (id) => clone(rows.get(Number(id)))),
    findByIdForUpdate: jest.fn(async (_c, id) => clone(rows.get(Number(id)))),
    updateDraft: jest.fn(async () => true),
    updateDraftLinkage: jest.fn(async () => true)
  };
});
jest.mock("../server/config/recruitmentLifecycle", () => ({ isRecruitmentEditorialAttachmentEnabled: () => true }));

const auditDb = require("./helpers/associationAuditDbFake");
const pageRepo = require("../server/repositories/recruitmentPageLink.repository");
const draftRepo = require("../server/repositories/generatorDraft.repository");
const pageLinkService = require("../server/services/recruitmentPageLink.service");

const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const exists = (p) => fs.existsSync(path.join(__dirname, "..", p));
const PUBLISH_AUDIT = { actor: "editor", workflow: "manual_publish.finalize", allowRebind: false };

const originalGetConnection = auditDb.db.getConnection.getMockImplementation();
beforeEach(() => {
  jest.clearAllMocks();
  auditDb.reset();
  pageRepo.__pages.clear();
  // Page 600 is owned by recruitment 41; page 601 is unbound.
  pageRepo.__pages.set(600, { id: 600, slug: "ssc-cgl-2026", recruitment_id: 41, recruitment_event_id: 90 });
  pageRepo.__pages.set(601, { id: 601, slug: "fresh-page", recruitment_id: null, recruitment_event_id: null });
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

describe("server-side rule", () => {
  test("1. a page owned by another recruitment is never moved (with or without a reason)", async () => {
    for (const reason of [undefined, "Page belongs to the 2026 cycle"]) {
      await expect(
        pageLinkService.linkPage({ slug: "ssc-cgl-2026", recruitment_id: 42, recruitment_event_id: 92, ...(reason ? { reason } : {}) }, PUBLISH_AUDIT)
      ).rejects.toMatchObject({ statusCode: 409, code: "page_owned_by_other_recruitment" });
    }
    expect(pageRepo.setPageLinkage).not.toHaveBeenCalled();
    expect(pageRepo.__pages.get(600)).toMatchObject({ recruitment_id: 41, recruitment_event_id: 90 });
    expect(auditDb.state.audits).toEqual([]);
  });

  test("2. publish linkage still works: an unbound page is linked, a stage event change is audited", async () => {
    // Recruitment 41 already has its canonical page (600): a second page is refused, not attached.
    await expect(pageLinkService.linkPage({ slug: "fresh-page", recruitment_id: 41 }, PUBLISH_AUDIT)).rejects.toMatchObject({
      statusCode: 409,
      code: "recruitment_has_canonical_page"
    });
    expect(pageRepo.__pages.get(601).recruitment_id).toBe(null);
    await pageLinkService.linkPage({ slug: "fresh-page", recruitment_id: 42 }, PUBLISH_AUDIT);
    expect(pageRepo.__pages.get(601).recruitment_id).toBe(42);
    await pageLinkService.linkPage({ slug: "ssc-cgl-2026", recruitment_id: 41, recruitment_event_id: null }, PUBLISH_AUDIT);
    expect(auditDb.state.audits.map((a) => a.action)).toEqual(["page.recruitment.link", "page.recruitment.event_change"]);
    expect(auditDb.state.audits[0]).toMatchObject({ actor: "editor", entity_type: "page", entity_id: 601 });
  });

  test("3. audit insert failure rolls the link back", async () => {
    auditDb.state.failAuditInsert = new Error("audit insert failed");
    await expect(pageLinkService.linkPage({ slug: "fresh-page", recruitment_id: 42 }, PUBLISH_AUDIT)).rejects.toThrow();
    expect(pageRepo.__pages.get(601).recruitment_id).toBe(null);
    expect(auditDb.state.transactions).toEqual([expect.objectContaining({ committed: false, rolledBack: true })]);
  });

  test("4. an ordinary draft save cannot rebind a draft", async () => {
    const draftService = require("../server/services/generatorDraft.service");
    draftRepo.__rows.set(8, { id: 8, title: "D", status: "draft", recruitment_id: 41, recruitment_event_id: null, payload: { title: "D", data: "q".repeat(40) } });
    await expect(
      draftService.saveDraft({ id: 8, payload: { title: "D", data: "q".repeat(40) }, recruitmentId: 42, rejectRecruitmentRebind: true, audit: { actor: "editor" } })
    ).rejects.toMatchObject({ statusCode: 409, code: "draft_recruitment_rebind_not_allowed" });
    expect(draftRepo.updateDraft).not.toHaveBeenCalled();
    expect(draftRepo.updateDraftLinkage).not.toHaveBeenCalled();
  });

  test("5. the internal draft binding fails closed without an audit context (no 'system:unattributed' fallback)", async () => {
    const draftService = require("../server/services/generatorDraft.service");
    draftRepo.__rows.set(9, { id: 9, title: "D", status: "draft", recruitment_id: null, recruitment_event_id: null, payload: {} });
    await expect(draftService.bindDraftRecruitmentLinkage(9, { recruitmentId: 41 })).rejects.toMatchObject({ statusCode: 500, code: "association_audit_actor_missing" });
    await expect(draftService.bindDraftRecruitmentLinkage(9, { recruitmentId: 41 }, null)).rejects.toMatchObject({ code: "association_audit_actor_missing" });
    expect(draftRepo.updateDraftLinkage).not.toHaveBeenCalled();
    expect(auditDb.db.getConnection).not.toHaveBeenCalled();
  });
});

describe("error responses carry a safe code the UI can act on", () => {
  const errorHandler = require("../server/middleware/errorHandler.middleware");
  function run(err) {
    const res = { statusCode: 0, body: null };
    res.status = (c) => ((res.statusCode = c), res);
    res.json = (b) => ((res.body = b), res);
    errorHandler(err, { originalUrl: "/api/admin/generator-drafts", method: "POST", id: "r" }, res, () => {});
    return res;
  }
  test("application refusal codes are included for 4xx", () => {
    const out = run(Object.assign(new Error("Page #600 belongs to recruitment #41; it is not moved to recruitment #42."), { statusCode: 409, code: "page_owned_by_other_recruitment" }));
    expect(out.body).toMatchObject({ success: false, code: "page_owned_by_other_recruitment", message: expect.stringContaining("not moved") });
  });
  test("driver codes and 5xx codes are not sent", () => {
    expect(run(Object.assign(new Error("dup"), { statusCode: 409, code: "ER_DUP_ENTRY" })).body.code).toBeUndefined();
    expect(run(Object.assign(new Error("x"), { statusCode: 500, code: "association_audit_failed" })).body.code).toBeUndefined();
  });
});

describe("Recruitments page has no page / draft linking path", () => {
  const html = read("private/admin-recruitments.html");
  const js = read("public/assets/js/admin-recruitment-operations.js");
  const css = read("public/assets/css/admin/recruitment-operations.css");

  test("no page link form, rebind reason field or draft bind form; the routes and controller are gone", () => {
    for (const id of ["pageLinkForm", "pageLinkSlug", "pageLinkReason", "validatePageBtn", "pageLinkRows", "draftBindForm", "draftBindSelect", "draftBindingRows"]) {
      expect(html).not.toContain(`id="${id}"`);
    }
    expect(js).not.toMatch(/page-linkages|draft-binding\/(attach|detach|replace)|draft-bindings\/available-drafts|REBIND_REASON_MIN/);
    expect(css).not.toContain(".rom-rebind-reason");
    expect(exists("server/api/admin/recruitmentPageLink.routes.js")).toBe(false);
    expect(exists("server/controllers/admin/recruitmentPageLink.controller.js")).toBe(false);
    expect(read("server/api/admin/protected.routes.js")).not.toContain("recruitmentPageLink.routes");
  });

  test("api() keeps the server's safe code; no stack traces are rendered", () => {
    expect(js).toMatch(/err\.code = typeof body\?\.code === "string" \? body\.code : null;/);
    expect(js).not.toMatch(/\.stack\b/);
  });
});
