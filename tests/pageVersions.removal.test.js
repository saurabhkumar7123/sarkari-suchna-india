"use strict";

/**
 * Page Manager page-version feature removed: Versions action, history dialog, restore API and the
 * snapshot writer on manual-publish overwrite. Stored entity_versions rows are kept, and history
 * of other entity types (recruitment, draft) is still served. Edit / View / Bind Recruitment /
 * Trash and public page viewing keep working.
 * Real app with a mocked session store and mocked services — no MySQL writes, no files changed.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

function serverSources(dir = path.join(ROOT, "server")) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...serverSources(abs));
    else if (entry.name.endsWith(".js")) out.push({ rel: path.relative(ROOT, abs), src: fs.readFileSync(abs, "utf8") });
  }
  return out;
}

describe("page-version code is gone", () => {
  // The Page Manager screen itself is retired; its successor is Recruitment Manager → Standalone Pages.
  test("Standalone Pages (successor of Page Manager) have no version rollback, history dialog restore or version API call", () => {
    expect(exists("public/assets/js/admin-page-manager.js")).toBe(false);
    const js = read("public/assets/js/admin-standalone-pages.js");
    for (const s of ["openPageVersionHistory", "confirmAndRestoreVersion", "versionsDialogState", "pmVersionsDialog", "data-pm-restore", "enterprise-persistence/versions"]) {
      expect(js).not.toContain(s);
    }
    // Read-only history (immutable page_versions + compare with live); Restore is a Trash action only.
    expect(js).toContain("/api/admin/pages/${encodeURIComponent(slug)}/versions");
    expect(js).toContain("/api/admin/page-versions/${encodeURIComponent(versionId)}/compare?against=current");
    expect(js).toContain('link("Edit", `/generator?slug=${s}`');
    expect(js).toContain('const view = link("View", `/${slug}`');
    expect(js).toContain('button("Trash", `data-sp-trash=');
    expect(read("public/assets/js/admin-recruitment-operations.js")).not.toContain("/api/admin/page-linkages");
  });

  test("no version dialog styles remain and the retired Page Manager assets are gone", () => {
    for (const rel of ["public/assets/css/admin/recruitment-manager.css", "public/assets/css/admin/admin-enhancements.css"]) {
      expect(read(rel)).not.toMatch(/pm-versions|pm-version__|pmVersionsDialog|row-action-btn--versions|row-action-btn--restore/);
    }
    expect(exists("private/admin-page-manager.html")).toBe(false);
    expect(exists("public/assets/css/admin/admin-page-manager.css")).toBe(false);
    expect(read("private/admin-recruitments.html")).toContain("/js/admin-standalone-pages.js?v=4");
  });

  test("dedicated backend modules, route and controller are removed; nothing requires them", () => {
    expect(exists("server/lib/recruitment/pageRestore.js")).toBe(false);
    expect(exists("server/lib/recruitment/pageSnapshot.js")).toBe(false);
    expect(read("server/api/admin/enterprisePersistence.routes.js")).not.toMatch(/versions\/page|restorePageVersion/);
    expect(read("server/controllers/admin/enterprisePersistence.controller.js")).not.toContain("restorePageVersion");
    const offenders = serverSources().filter(({ src }) => /pageRestore|pageSnapshot|snapshotPublishedPage|restorePageFromVersion/.test(src));
    expect(offenders.map((o) => o.rel)).toEqual([]);
  });

  test("shared version history is kept: no code deletes entity_versions and the table migration is unchanged", () => {
    expect(read("server/lib/enterprise/versionHistory/VersionHistoryService.js")).not.toMatch(/DELETE\s+FROM/i);
    expect(read("db/migrations/2026-07-20-amp4a2-enterprise-persistence.sql")).toContain("CREATE TABLE IF NOT EXISTS `entity_versions`");
    for (const repo of ["recruitmentEnterprise", "draftEnterprise"]) {
      expect(read(`server/repositories/enterprise/${repo}.repository.js`)).toContain("versionHistoryService.createVersion");
    }
  });
});

describe("real app: removed page-version API and the live-page actions that stay", () => {
  let request;
  let app;
  let token;
  const versionHistory = {
    listVersions: jest.fn(async () => ({ data: [{ version: 1 }], pagination: { page: 1, limit: 20, total: 1 } })),
    getVersion: jest.fn(async ({ version }) => ({ version: Number(version), snapshot_json: { v: Number(version) } })),
    compareVersions: jest.fn(() => ({ leftVersion: 1, rightVersion: 2, changes: [] })),
    createVersion: jest.fn()
  };
  const pageRepo = {
    findRowBySlug: jest.fn(async (slug) => ({ id: 9, slug, deleted: 0, recruitment_id: slug === "zz-recruitment-page" ? 7 : null })),
    softDeleteStandaloneById: jest.fn(async () => ({ affectedRows: 1 }))
  };
  const assertStandaloneMutable = jest.fn(async () => ({ classification: "legacy_unclassified", standaloneMutable: true }));
  // The write-time check runs on the Trash transaction's connection under the page row lock.
  const lockStandaloneMutable = jest.fn(async (_conn, id) => ({
    row: { id: Number(id), slug: "zz-page-versions-removal-probe", deleted: 0, recruitment_id: null, content: "<html>x</html>" },
    ownership: { classification: "legacy_unclassified", standaloneMutable: true }
  }));
  const trashConn = {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    query: jest.fn(async () => [[]])
  };
  const fileUnlink = jest.fn(async () => {});
  const linkPage = jest.fn(async (body) => ({ id: 42, slug: body.slug, recruitment_id: Number(body.recruitment_id), recruitment_event_id: null }));

  beforeAll(() => {
    jest.resetModules();
    jest.doMock("../server/controllers/admin/auth.controller", () => ({
      ...jest.requireActual("../server/controllers/admin/auth.controller"),
      isSessionActive: async (sid) => sid === "test-session",
      touchSessionActivity: async () => {}
    }));
    jest.doMock("../server/services/enterprise/enterprisePersistence.service", () => {
      const actual = jest.requireActual("../server/services/enterprise/enterprisePersistence.service");
      return { ...actual, defaultService: { ...actual.defaultService, versionHistory } };
    });
    jest.doMock("../server/repositories/page.repository", () => ({
      ...jest.requireActual("../server/repositories/page.repository"),
      findRowBySlug: pageRepo.findRowBySlug,
      softDeleteStandaloneById: pageRepo.softDeleteStandaloneById
    }));
    jest.doMock("../server/services/pageOwnership.service", () => ({
      ...jest.requireActual("../server/services/pageOwnership.service"),
      assertStandaloneMutable,
      lockStandaloneMutable
    }));
    jest.doMock("../server/services/file.service", () => ({ ...jest.requireActual("../server/services/file.service"), unlink: fileUnlink }));
    jest.doMock("../server/services/cache.services", () => ({ ...jest.requireActual("../server/services/cache.services"), invalidatePageCaches: jest.fn(async () => {}) }));
    jest.doMock("../server/services/adminActivity.service", () => ({ ...jest.requireActual("../server/services/adminActivity.service"), recordActivity: jest.fn(async () => {}) }));
    jest.doMock("../server/services/recruitmentPageLink.service", () => ({ ...jest.requireActual("../server/services/recruitmentPageLink.service"), linkPage }));
    jest.doMock("../server/services/sharedPreview.service", () => ({ ...jest.requireActual("../server/services/sharedPreview.service"), refreshAfterChange: jest.fn(async () => {}) }));
    jest.doMock("../server/services/pageViews.service", () => ({ ...jest.requireActual("../server/services/pageViews.service"), trackJobPageView: jest.fn(async () => {}) }));
    request = require("supertest");
    app = require("../server/app");
    jest.spyOn(require("../server/config/db"), "getConnection").mockResolvedValue(trashConn);
    token = require("jsonwebtoken").sign({ sid: "test-session", type: "access", username: "admin" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  });

  beforeEach(() => {
    for (const f of [...Object.values(versionHistory), pageRepo.findRowBySlug, pageRepo.softDeleteStandaloneById, assertStandaloneMutable, lockStandaloneMutable, fileUnlink, linkPage, trashConn.commit]) f.mockClear();
  });

  async function session() {
    const res = await request(app).get("/api/admin/csrf-token").set("Cookie", `access_token=${token}`);
    expect(res.status).toBe(200);
    const secret = (res.headers["set-cookie"] || []).map((c) => c.split(";")[0]).find((c) => c.startsWith("_csrf="));
    return { csrf: res.body.csrfToken, cookie: `access_token=${token}; ${secret}` };
  }

  test("without a session the old endpoints answer 401", async () => {
    expect((await request(app).get("/api/admin/enterprise-persistence/versions/page/3")).status).toBe(401);
    expect((await request(app).post("/api/admin/enterprise-persistence/versions/page/3/restore/1").send({ confirm: true })).status).toBe(401);
  });

  test("the restore endpoint no longer exists (404) and never reads a snapshot", async () => {
    const { csrf, cookie } = await session();
    const res = await request(app).post("/api/admin/enterprise-persistence/versions/page/3/restore/1").set("Cookie", cookie).set("x-csrf-token", csrf).send({ confirm: true });
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(versionHistory.getVersion).not.toHaveBeenCalled();
  });

  test.each([["page"], ["PAGE"], [" Page "]])("page history (%p) is not served by the shared list / compare endpoints", async (entityType) => {
    const { cookie } = await session();
    const type = encodeURIComponent(entityType);
    const list = await request(app).get(`/api/admin/enterprise-persistence/versions/${type}/3`).set("Cookie", cookie);
    expect(list.status).toBe(404);
    expect(list.body).toEqual({ success: false, message: "Page version history is not available" });
    const compare = await request(app).get(`/api/admin/enterprise-persistence/versions/${type}/3/compare/1/2`).set("Cookie", cookie);
    expect(compare.status).toBe(404);
    expect(versionHistory.listVersions).not.toHaveBeenCalled();
    expect(versionHistory.getVersion).not.toHaveBeenCalled();
  });

  test("recruitment / draft history (a separate system) is still served", async () => {
    const { cookie } = await session();
    const list = await request(app).get("/api/admin/enterprise-persistence/versions/recruitment/7?limit=5").set("Cookie", cookie);
    expect(list.status).toBe(200);
    expect(versionHistory.listVersions).toHaveBeenCalledWith(expect.objectContaining({ entityType: "recruitment", entityId: "7" }));
    const compare = await request(app).get("/api/admin/enterprise-persistence/versions/draft/9/compare/1/2").set("Cookie", cookie);
    expect(compare.status).toBe(200);
    expect(versionHistory.getVersion).toHaveBeenCalledWith(expect.objectContaining({ entityType: "draft", entityId: "9" }));
  });

  test("Trash still moves a standalone page to Trash (ownership-checked); without CSRF it is refused", async () => {
    const { csrf, cookie } = await session();
    const slug = "zz-page-versions-removal-probe";
    const refused = await request(app).delete(`/api/admin/pages/${slug}`).set("Cookie", cookie);
    expect(refused.status).toBe(403);
    expect(pageRepo.softDeleteStandaloneById).not.toHaveBeenCalled();
    expect(lockStandaloneMutable).not.toHaveBeenCalled();
    const res = await request(app).delete(`/api/admin/pages/${slug}`).set("Cookie", cookie).set("x-csrf-token", csrf);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(assertStandaloneMutable).toHaveBeenCalledWith(expect.objectContaining({ slug }), "trash");
    expect(lockStandaloneMutable).toHaveBeenCalledWith(trashConn, 9, "trash");
    expect(pageRepo.softDeleteStandaloneById).toHaveBeenCalledWith(9, trashConn);
    expect(fileUnlink).toHaveBeenCalledWith(path.join(process.cwd(), "generated", "jobs", `${slug}.html`));
    expect(fileUnlink.mock.invocationCallOrder[0]).toBeLessThan(trashConn.commit.mock.invocationCallOrder[0]);
  });

  test("the manual page ↔ recruitment link API is removed (404); the link service is never reached", async () => {
    const { csrf, cookie } = await session();
    const res = await request(app).post("/api/admin/page-linkages").set("Cookie", cookie).set("x-csrf-token", csrf).send({ slug: "ssc-cgl-2026", recruitment_id: 7 });
    expect(res.status).toBe(404);
    expect(linkPage).not.toHaveBeenCalled();
  });

  test("the retired Page Manager URL redirects to Recruitment Manager behind the session (no separate UI)", async () => {
    const anonymous = await request(app).get("/admin/page-manager");
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.location).toMatch(/^\/login/);
    const res = await request(app).get("/admin/page-manager?q=zz-standalone&expiry=expired").set("Cookie", `access_token=${token}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/admin/recruitments?section=standalone&q=zz-standalone&expiry=expired&scope=all");
    expect(res.text).not.toContain("admin-page-manager.js");
    const owned = await request(app).get("/admin/page-manager?q=zz-recruitment-page").set("Cookie", `access_token=${token}`);
    expect(owned.status).toBe(302);
    expect(owned.headers.location).toBe("/admin/recruitments?recruitment_id=7#canonicalPageLifecycle");
  });

  test("a canonical public page is still served from generated/jobs", async () => {
    const dir = path.join(ROOT, "generated", "jobs");
    const page = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => /^[a-z0-9-]+\.html$/.test(f)) : null;
    if (!page) return;
    const res = await request(app).get(`/${page.replace(/\.html$/, "")}`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/html/);
  });
});
