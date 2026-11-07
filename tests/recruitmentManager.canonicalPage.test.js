"use strict";

/**
 * Recruitment Details → Canonical Page lifecycle (state, Take Offline, Restore, HTML recovery) and
 * the "one canonical page per recruitment" guards that keep a trashed page from being replaced:
 *   - state reports a trashed canonical page as "in_trash", never as missing / unbound
 *   - Take Offline / Restore flip only pages.deleted under the recruitment + page locks, with an
 *     audit row; content, slug, recruitment / event binding and page_versions stay unchanged
 *   - Add Stage and the first-page publish are refused while the canonical page is in Trash
 * No MySQL, no files.
 */

const path = require("path");
const fs = require("fs");
const vm = require("vm");

jest.mock("../server/repositories/page.repository", () => ({
  takeRecruitmentPageOffline: jest.fn(),
  restoreRecruitmentPage: jest.fn(),
  findAdminPageBySlug: jest.fn()
}));
jest.mock("../server/repositories/recruitment.repository", () => ({
  getRecruitmentById: jest.fn(),
  findRecruitmentByIdForUpdate: jest.fn()
}));
jest.mock("../server/repositories/recruitmentPageLink.repository", () => ({
  listAllPagesByRecruitmentId: jest.fn(),
  findOtherRecruitmentPagesForUpdate: jest.fn()
}));
jest.mock("../server/repositories/recruitmentUpdateWorkspace.repository", () => ({
  tableExists: jest.fn(async () => true),
  findOpenByRecruitmentId: jest.fn()
}));
jest.mock("../server/repositories/pageVersion.repository", () => ({
  tableExists: jest.fn(async () => true),
  listByPageId: jest.fn(async () => [{ id: 5, versionNo: 3, createdAt: "2026-11-01T00:00:00.000Z" }])
}));
jest.mock("../server/repositories/pageOwnership.repository", () => ({ lockPageById: jest.fn() }));
jest.mock("../server/services/associationAudit.service", () => {
  const actual = jest.requireActual("../server/services/associationAudit.service");
  return { ...actual, runAuditedAssociationChange: jest.fn(), recordAssociationChange: jest.fn(async () => ({})) };
});
jest.mock("../server/services/pageHtmlRecovery.service", () => ({
  inspectPageHtml: jest.fn(async () => ({ state: "in_sync", recoveryNeeded: false, expectedContentSha256: "a".repeat(64) })),
  recoverPageHtml: jest.fn(async () => ({ recovered: true }))
}));
jest.mock("../generator/pipeline/generatePage", () => ({
  JOBS_DIR: "/tmp/jobs",
  htmlSha256: jest.fn(() => "f".repeat(64)),
  writeJobHtmlFileAtomic: jest.fn(async () => ({}))
}));
jest.mock("../server/services/file.service", () => ({ unlink: jest.fn(async () => {}) }));
jest.mock("../server/services/cache.services", () => ({ invalidatePageCaches: jest.fn(async () => {}) }));
jest.mock("../server/lib/sitemapGenerator", () => ({ writeSitemapFile: jest.fn(async () => {}) }));
jest.mock("../server/config/db", () => ({ query: jest.fn(), getConnection: jest.fn() }));

const pageRepository = require("../server/repositories/page.repository");
const recruitmentRepository = require("../server/repositories/recruitment.repository");
const linkRepo = require("../server/repositories/recruitmentPageLink.repository");
const workspaceRepo = require("../server/repositories/recruitmentUpdateWorkspace.repository");
const ownershipRepo = require("../server/repositories/pageOwnership.repository");
const associationAudit = require("../server/services/associationAudit.service");
const pageHtmlRecovery = require("../server/services/pageHtmlRecovery.service");
const pipeline = require("../generator/pipeline/generatePage");
const fileService = require("../server/services/file.service");
const lifecycle = require("../server/services/recruitmentPageLifecycle.service");

const RID = 7;
const PAGE = { id: 21, slug: "ssc-cgl-2026", title: "SSC CGL 2026", recruitment_id: RID, recruitment_event_id: 70, deleted: 0, content: "<html>combined</html>", raw_text: "text" };
const ADMIN = { actor: "admin", workflow: "test" };
const REASON = "Notice withdrawn by the board today";

let conn;
let locked;

afterEach(() => new Promise((resolve) => setImmediate(resolve)));

beforeEach(() => {
  jest.clearAllMocks();
  locked = { ...PAGE };
  conn = { query: jest.fn(async (sql) => (/FROM recruitment_events/.test(sql) ? [[{ id: 70, recruitment_id: RID }]] : [[]])) };
  associationAudit.runAuditedAssociationChange.mockImplementation(async (_meta, work) => work(conn));
  recruitmentRepository.getRecruitmentById.mockResolvedValue({ id: RID, title: "SSC CGL 2026" });
  recruitmentRepository.findRecruitmentByIdForUpdate.mockResolvedValue({ id: RID });
  ownershipRepo.lockPageById.mockImplementation(async () => (locked ? { ...locked } : null));
  linkRepo.listAllPagesByRecruitmentId.mockResolvedValue([{ ...PAGE }]);
  linkRepo.findOtherRecruitmentPagesForUpdate.mockResolvedValue([]);
  workspaceRepo.findOpenByRecruitmentId.mockResolvedValue(null);
  pageRepository.takeRecruitmentPageOffline.mockResolvedValue(true);
  pageRepository.restoreRecruitmentPage.mockResolvedValue(true);
});

describe("canonical page state", () => {
  test("a live page: public preview, versions, HTML status, Take Offline allowed", async () => {
    const s = await lifecycle.getCanonicalPageState(RID);
    expect(s).toMatchObject({ status: "live", page: { id: 21, slug: PAGE.slug, inTrash: false, publicUrl: `/${PAGE.slug}` }, versions: { count: 1 } });
    expect(s.actions.takeOffline.allowed).toBe(true);
    expect(s.actions.restore.allowed).toBe(false);
    expect(s.html).toMatchObject({ state: "in_sync", recoveryNeeded: false });
  });

  test("a trashed page is reported In Trash (not missing / unbound), restorable, still bound to its event", async () => {
    linkRepo.listAllPagesByRecruitmentId.mockResolvedValue([{ ...PAGE, deleted: 1 }]);
    const s = await lifecycle.getCanonicalPageState(RID);
    expect(s.status).toBe("in_trash");
    expect(s.page).toMatchObject({ id: 21, inTrash: true, recruitmentId: RID, recruitmentEventId: 70 });
    expect(s.actions.restore.allowed).toBe(true);
    expect(s.html).toBeNull();
    expect(pageHtmlRecovery.inspectPageHtml).not.toHaveBeenCalled();
  });

  test("a pending update blocks Take Offline; two bound pages are reported as ambiguous", async () => {
    workspaceRepo.findOpenByRecruitmentId.mockResolvedValue({ id: 9, status: "editing", eventType: "admit_card", draftId: 4, basePageId: 21 });
    const s = await lifecycle.getCanonicalPageState(RID);
    expect(s.actions.takeOffline).toMatchObject({ allowed: false });
    expect(s.openUpdate).toMatchObject({ id: 9, basePageId: 21, generatorHref: "/generator?draftId=4" });
    linkRepo.listAllPagesByRecruitmentId.mockResolvedValue([{ ...PAGE }, { ...PAGE, id: 22, slug: "ssc-cgl-2026-copy" }]);
    expect((await lifecycle.getCanonicalPageState(RID)).status).toBe("ambiguous");
  });
});

describe("Take Offline", () => {
  test("moves only the canonical page to Trash, with an audit row; content and binding are untouched", async () => {
    const out = await lifecycle.takeOffline(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN });
    expect(recruitmentRepository.findRecruitmentByIdForUpdate).toHaveBeenCalledWith(conn, RID);
    expect(pageRepository.takeRecruitmentPageOffline).toHaveBeenCalledWith(conn, 21, RID);
    expect(associationAudit.recordAssociationChange).toHaveBeenCalledWith(
      conn,
      expect.objectContaining({
        entityType: "page",
        entityId: 21,
        action: "page.recruitment.take_offline",
        previous: { recruitmentId: RID, recruitmentEventId: 70 },
        next: { recruitmentId: RID, recruitmentEventId: 70 },
        reason: REASON
      })
    );
    expect(fileService.unlink).toHaveBeenCalledWith(path.join("/tmp/jobs", `${PAGE.slug}.html`));
    expect(conn.query.mock.calls.some(([sql]) => /UPDATE pages|page_versions/.test(sql))).toBe(false);
    expect(out.status).toBe("live");
  });

  test("refused while a pending update could publish onto the page (nothing changed)", async () => {
    workspaceRepo.findOpenByRecruitmentId.mockResolvedValue({ id: 9, status: "ready_for_review", eventType: "result", draftId: 4, basePageId: 21 });
    await expect(lifecycle.takeOffline(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).rejects.toMatchObject({ statusCode: 409, code: "pending_update_open" });
    expect(pageRepository.takeRecruitmentPageOffline).not.toHaveBeenCalled();
    expect(fileService.unlink).not.toHaveBeenCalled();
  });

  test("the public file is removed inside the locked transaction (before commit), never after it", async () => {
    const committed = jest.fn();
    associationAudit.runAuditedAssociationChange.mockImplementation(async (_meta, work) => {
      const out = await work(conn);
      committed();
      return out;
    });
    await lifecycle.takeOffline(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN });
    expect(fileService.unlink.mock.invocationCallOrder[0]).toBeLessThan(committed.mock.invocationCallOrder[0]);
    expect(pageRepository.takeRecruitmentPageOffline.mock.invocationCallOrder[0]).toBeLessThan(fileService.unlink.mock.invocationCallOrder[0]);
  });

  test("a file that cannot be removed rolls the change back (page stays live); a failed commit puts the file back", async () => {
    fileService.unlink.mockRejectedValueOnce(Object.assign(new Error("EPERM"), { code: "EPERM" }));
    await expect(lifecycle.takeOffline(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).rejects.toMatchObject({ statusCode: 500, code: "page_html_file_failed" });
    expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();

    associationAudit.runAuditedAssociationChange.mockImplementation(async (_meta, work) => {
      await work(conn);
      throw new Error("commit failed");
    });
    await expect(lifecycle.takeOffline(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).rejects.toThrow("commit failed");
    expect(pipeline.writeJobHtmlFileAtomic).toHaveBeenCalledWith(PAGE.slug, PAGE.content);
  });

  test("an already missing file is fine (ENOENT)", async () => {
    fileService.unlink.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "ENOENT" }));
    await expect(lifecycle.takeOffline(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).resolves.toBeTruthy();
  });

  test("a page of another recruitment, a missing reason or a missing confirmation is refused", async () => {
    locked = { ...PAGE, recruitment_id: 99 };
    await expect(lifecycle.takeOffline(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).rejects.toMatchObject({ code: "page_not_recruitment_canonical" });
    await expect(lifecycle.takeOffline(RID, { pageId: 21, reason: "short", confirm: true, audit: ADMIN })).rejects.toMatchObject({ code: "association_reason_required" });
    await expect(lifecycle.takeOffline(RID, { pageId: 21, reason: REASON, audit: ADMIN })).rejects.toMatchObject({ code: "confirmation_required" });
    await expect(lifecycle.takeOffline(RID, { pageId: 21, reason: REASON, confirm: true, audit: {} })).rejects.toMatchObject({ statusCode: 401 });
    expect(pageRepository.takeRecruitmentPageOffline).not.toHaveBeenCalled();
  });
});

describe("Restore", () => {
  beforeEach(() => {
    locked = { ...PAGE, deleted: 1 };
    linkRepo.listAllPagesByRecruitmentId.mockResolvedValue([{ ...PAGE }]);
  });

  test("restores the same page with exactly its stored HTML; binding and history unchanged", async () => {
    const out = await lifecycle.restore(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN });
    expect(pageRepository.restoreRecruitmentPage).toHaveBeenCalledWith(conn, 21, RID);
    expect(pipeline.writeJobHtmlFileAtomic).toHaveBeenCalledWith(PAGE.slug, PAGE.content);
    expect(associationAudit.recordAssociationChange).toHaveBeenCalledWith(
      conn,
      expect.objectContaining({ action: "page.recruitment.restore", previous: { recruitmentId: RID, recruitmentEventId: 70 }, next: { recruitmentId: RID, recruitmentEventId: 70 } })
    );
    expect(conn.query.mock.calls.some(([sql]) => /UPDATE pages|INSERT INTO page_versions/.test(sql))).toBe(false);
    expect(out.restore).toEqual({ htmlWritten: true });
  });

  test("the stored HTML is written inside the locked transaction; if it cannot be written the page stays in Trash", async () => {
    const committed = jest.fn();
    associationAudit.runAuditedAssociationChange.mockImplementation(async (_meta, work) => {
      const out = await work(conn);
      committed();
      return out;
    });
    await lifecycle.restore(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN });
    expect(pipeline.writeJobHtmlFileAtomic.mock.invocationCallOrder[0]).toBeLessThan(committed.mock.invocationCallOrder[0]);

    pipeline.writeJobHtmlFileAtomic.mockRejectedValueOnce(new Error("disk full"));
    await expect(lifecycle.restore(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).rejects.toMatchObject({ statusCode: 500, code: "page_html_write_failed" });
  });

  test("a failed commit after the file was written removes the file again (the page is still in Trash)", async () => {
    associationAudit.runAuditedAssociationChange.mockImplementation(async (_meta, work) => {
      await work(conn);
      throw new Error("commit failed");
    });
    await expect(lifecycle.restore(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).rejects.toThrow("commit failed");
    expect(fileService.unlink).toHaveBeenCalledWith(path.join("/tmp/jobs", `${PAGE.slug}.html`));
  });

  test("refused when another live page is bound (would be a second canonical page)", async () => {
    linkRepo.findOtherRecruitmentPagesForUpdate.mockResolvedValue([{ id: 30, slug: "ssc-cgl-2026-new", deleted: 0 }]);
    await expect(lifecycle.restore(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).rejects.toMatchObject({ statusCode: 409, code: "canonical_page_conflict" });
    expect(pageRepository.restoreRecruitmentPage).not.toHaveBeenCalled();
  });

  test("refused when the stage event no longer belongs to the recruitment, or no stored HTML exists", async () => {
    conn.query.mockImplementation(async (sql) => (/FROM recruitment_events/.test(sql) ? [[{ id: 70, recruitment_id: 99 }]] : [[]]));
    await expect(lifecycle.restore(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).rejects.toMatchObject({ code: "page_event_binding_invalid" });
    locked = { ...PAGE, deleted: 1, content: "  " };
    await expect(lifecycle.restore(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).rejects.toMatchObject({ code: "page_content_missing" });
    expect(pageRepository.restoreRecruitmentPage).not.toHaveBeenCalled();
    expect(pipeline.writeJobHtmlFileAtomic).not.toHaveBeenCalled();
  });

  test("a pending update for a different page blocks Restore; one for this page does not", async () => {
    workspaceRepo.findOpenByRecruitmentId.mockResolvedValue({ id: 9, status: "editing", eventType: "notification", basePageId: null });
    await expect(lifecycle.restore(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).rejects.toMatchObject({ code: "pending_update_conflict" });
    workspaceRepo.findOpenByRecruitmentId.mockResolvedValue({ id: 9, status: "editing", eventType: "admit_card", basePageId: 21 });
    await expect(lifecycle.restore(RID, { pageId: 21, reason: REASON, confirm: true, audit: ADMIN })).resolves.toBeTruthy();
  });

  test("HTML recovery is only for the live canonical page of this recruitment", async () => {
    linkRepo.listAllPagesByRecruitmentId.mockResolvedValue([{ ...PAGE, deleted: 1 }]);
    await expect(lifecycle.recoverHtml(RID, { pageId: 21 })).rejects.toMatchObject({ code: "page_deleted" });
    await expect(lifecycle.recoverHtml(RID, { pageId: 99 })).rejects.toMatchObject({ code: "page_not_recruitment_canonical" });
    linkRepo.listAllPagesByRecruitmentId.mockResolvedValue([{ ...PAGE }]);
    await lifecycle.recoverHtml(RID, { pageId: 21 });
    expect(pageHtmlRecovery.recoverPageHtml).toHaveBeenCalledWith(PAGE.slug, { expectedContentSha256: undefined });
  });
});

describe("no second page while the canonical page is in Trash", () => {
  test("Add Stage (Combined Update Draft start) is refused — also for a first Notification", async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock("../server/repositories/recruitmentUpdateWorkspace.repository", () => ({
        tableExists: jest.fn(async () => true),
        findOpenByRecruitmentId: jest.fn(async () => null)
      }));
      jest.doMock("../server/repositories/recruitment.repository", () => ({ getRecruitmentById: jest.fn(async () => ({ id: RID, title: "SSC CGL 2026" })) }));
      jest.doMock("../server/services/recruitmentPageLink.service", () => ({
        resolveCanonicalPublicPage: jest.fn(async () => ({ status: "none", page: null, pages: [] })),
        findTrashedRecruitmentPages: jest.fn(async () => [{ id: 21, slug: PAGE.slug }])
      }));
      const workspace = require("../server/services/recruitmentUpdateWorkspace.service");
      for (const eventType of ["notification", "admit_card"]) {
        await expect(workspace.startStageUpdate({ recruitmentId: RID, eventType, audit: ADMIN, source: "recruitment_detail" })).rejects.toMatchObject({
          statusCode: 409,
          code: "canonical_page_in_trash"
        });
      }
    });
  });
});

describe("Recruitment Details UI (real scripts, minimal DOM)", () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

  test("the canonical page card renders In Trash with Restore only (no Take Offline / Edit)", async () => {
    const els = new Map();
    const el = (id) => {
      if (!els.has(id)) els.set(id, { id, innerHTML: "", textContent: "", className: "", contains: () => true, querySelector: () => null });
      return els.get(id);
    };
    const listeners = {};
    const document = {
      getElementById: el,
      addEventListener: (type, fn) => ((listeners[type] = listeners[type] || []).push(fn)),
      dispatchEvent: () => true
    };
    const ctx = { document, window: {}, console, CustomEvent: function CustomEvent(type, init) { this.type = type; this.detail = init && init.detail; }, Element: function Element() {}, HTMLFormElement: function HTMLFormElement() {} };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(read("public/assets/js/admin-recruitment-page-lifecycle.js"), ctx);
    const state = {
      recruitmentId: RID,
      status: "in_trash",
      page: { id: 21, slug: PAGE.slug, inTrash: true, recruitmentEventId: 70, publicUrl: `/${PAGE.slug}` },
      livePages: [],
      trashedPages: [{ id: 21, slug: PAGE.slug, inTrash: true }],
      openUpdate: null,
      versionStoreReady: true,
      versions: { count: 2, latest: { versionNo: 2, createdAt: null } },
      html: null,
      actions: { takeOffline: { allowed: false }, restore: { allowed: true }, htmlRecovery: { allowed: false } }
    };
    listeners["recruitment:selected"].forEach((fn) => fn({ detail: { recruitment: { id: RID }, canonicalPage: state } }));
    const html = el("rmCanonicalLifecycle").innerHTML;
    const actions = el("rmCanonicalActions").innerHTML;
    expect(el("rmCanonicalStatus").textContent).toBe("In Trash");
    expect(html).toContain("This is still the canonical page of the recruitment — it is not missing or unbound.");
    expect(html).toContain("Offline while the page is in Trash");
    expect(html).toContain("stage event #70");
    // Information → Published Page is read only; Restore lives only in Actions → Canonical Page.
    expect(html).not.toContain("data-rm-action");
    expect(actions).toContain('data-rm-action="restore"');
    expect(actions).not.toContain('data-rm-action="take-offline"');
  });

  test("Recruitment Details no longer links a direct Generator edit of the recruitment page", () => {
    const ops = read("public/assets/js/admin-recruitment-operations.js");
    expect(ops).not.toContain('href="/generator?slug=${encodeURIComponent(page.slug)}">Edit Page');
    expect(ops).toContain('status: "in_trash"');
    expect(ops).toContain("canonical-page");
    const html = read("private/admin-recruitments.html");
    expect(html).toContain('id="canonicalPageLifecycle"');
    expect(html).toContain('id="rmCanonicalLifecycle"');
    expect(html).toContain('id="rmCanonicalActions"');
    expect(html).toContain("/js/admin-recruitment-page-lifecycle.js?v=4");
  });
});
