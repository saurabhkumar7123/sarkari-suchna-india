"use strict";

/**
 * Deleted / orphaned records across modules:
 *   Review Center — a review item whose Generator draft was deleted (item #39 / draft #37 shape),
 *                   its separate source run identity, and published items whose page is gone.
 *   Generator     — published drafts report whether their page is live / in Trash / deleted.
 *   Page Manager  — permanent delete is a Trash-only operation.
 * No MySQL, no network.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

/** Review item #39 as stored locally: needs matching, Template Builder origin, draft #37. */
const item39 = () => ({
  id: 39,
  status: "needs_matching",
  decision: "none",
  recruitment_id: null,
  event_type: "admit_card",
  raw_notice: { origin: "template_builder", runId: 2, sampleName: "Notice_30012026.pdf" },
  processor_output: { origin: "template_builder", draftId: 37, templateRunId: 2, publishPolicy: "human_publish_required" }
});

describe("Review Center detail: deleted draft, separate source run", () => {
  let controller;
  let reviews;
  let drafts;
  let tbRepo;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock("../server/services/recruitmentReview.service", () => ({ getReviewItemById: jest.fn(), listReviewItems: jest.fn() }));
    jest.doMock("../server/services/generatorDraft.service", () => ({ getDraftById: jest.fn(), resolvePublishedPageStates: jest.fn() }));
    jest.doMock("../server/repositories/templateBuilder.repository", () => ({ getRun: jest.fn() }));
    reviews = require("../server/services/recruitmentReview.service");
    drafts = require("../server/services/generatorDraft.service");
    tbRepo = require("../server/repositories/templateBuilder.repository");
    controller = require("../server/controllers/admin/recruitmentReviewQueue.controller");
  });

  afterAll(() => {
    jest.dontMock("../server/services/recruitmentReview.service");
    jest.dontMock("../server/services/generatorDraft.service");
    jest.dontMock("../server/repositories/templateBuilder.repository");
  });

  async function detail(id = "39") {
    const res = mockRes();
    await controller.getRecruitmentReviewQueueHandler({ params: { id } }, res);
    return res.json.mock.calls[0][0].data;
  }

  test("item #39: draft #37 is reported deleted, never as editable; the run is its own record", async () => {
    reviews.getReviewItemById.mockResolvedValue(item39());
    drafts.getDraftById.mockRejectedValue(Object.assign(new Error("Draft not found"), { statusCode: 404 }));
    tbRepo.getRun.mockResolvedValue({ id: 2, status: "draft_created", sampleName: "Notice_30012026.pdf", archivedAt: "2026-10-28T08:42:14.000Z" });
    const data = await detail();
    expect(data.id).toBe(39);
    expect(data.linked_draft).toEqual({ id: 37, status: "missing", title: null });
    expect(data.template_extraction).toEqual({ draftId: 37, unavailable: true, draftDeleted: true });
    expect(data.source_run).toMatchObject({ id: 2, state: "archived", status: "draft_created" });
    expect(data.source_run.id).not.toBe(data.id);
    expect(data.workflow).toMatchObject({ orphaned: true, publishAllowed: false });
    expect(data.workflow.meaning).toContain("draft #37");
    expect(data.workflow.nextAction).toMatch(/Reject with a reason/);
    expect(tbRepo.getRun).toHaveBeenCalledWith(2, { withPayload: false });
  });

  test("after Run #2 is permanently deleted the item still loads and says the run is deleted", async () => {
    reviews.getReviewItemById.mockResolvedValue(item39());
    drafts.getDraftById.mockRejectedValue(Object.assign(new Error("Draft not found"), { statusCode: 404 }));
    tbRepo.getRun.mockResolvedValue(null);
    const data = await detail();
    expect(data.source_run).toEqual({ id: 2, state: "deleted" });
    expect(data.workflow.orphaned).toBe(true);
  });

  test("a draft that fails to load (not 404) is 'unavailable', not 'deleted'", async () => {
    reviews.getReviewItemById.mockResolvedValue(item39());
    drafts.getDraftById.mockRejectedValue(new Error("ER_CON_COUNT_ERROR"));
    tbRepo.getRun.mockRejectedValue(new Error("db down"));
    const data = await detail();
    expect(data.linked_draft.status).toBe("unavailable");
    expect(data.source_run).toEqual({ id: 2, state: "unknown" });
    expect(data.workflow.orphaned).toBeUndefined();
  });

  test("a rejected (closed) orphan is not flagged as needing action", async () => {
    reviews.getReviewItemById.mockResolvedValue({ ...item39(), status: "rejected" });
    drafts.getDraftById.mockRejectedValue(Object.assign(new Error("Draft not found"), { statusCode: 404 }));
    tbRepo.getRun.mockResolvedValue(null);
    const data = await detail();
    expect(data.workflow.orphaned).toBeUndefined();
    expect(data.workflow.publishAllowed).toBe(false);
  });

  test("published item whose page was deleted: published history, no 'Open public page' guidance", async () => {
    reviews.getReviewItemById.mockResolvedValue({ id: 41, status: "resolved", processor_output: { draftId: 42 } });
    drafts.getDraftById.mockResolvedValue({ id: 42, status: "published", published_slug: "local-test-rrb", published_page_id: 8 });
    drafts.resolvePublishedPageStates.mockResolvedValue([{ state: "missing", slug: "local-test-rrb", pageId: 8 }]);
    const data = await detail("41");
    expect(data.status).toBe("published");
    expect(data.linked_draft.publishedPage).toEqual({ state: "missing", slug: "local-test-rrb", pageId: 8 });
    expect(data.workflow.publishedPageState).toBe("missing");
    expect(data.workflow.nextAction).not.toMatch(/Open public page/);
    expect(data.source_run).toBeNull();
  });

  test("published item with a live page keeps the public page guidance", async () => {
    reviews.getReviewItemById.mockResolvedValue({ id: 41, status: "resolved", processor_output: { draftId: 42 } });
    drafts.getDraftById.mockResolvedValue({ id: 42, status: "published", published_slug: "live-slug", published_page_id: 8 });
    drafts.resolvePublishedPageStates.mockResolvedValue([{ state: "live", slug: "live-slug", pageId: 8 }]);
    const data = await detail("41");
    expect(data.workflow.nextAction).toContain("Open public page /live-slug");
  });
});

describe("Generator: published drafts report the real state of their page", () => {
  let svc;
  let pageRepo;
  let draftRepo;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock("../server/repositories/page.repository", () => ({ selectPageStates: jest.fn() }));
    jest.doMock("../server/repositories/generatorDraft.repository", () => ({
      tableExists: jest.fn(async () => true),
      listDrafts: jest.fn(),
      countByStatus: jest.fn(async () => 0)
    }));
    pageRepo = require("../server/repositories/page.repository");
    draftRepo = require("../server/repositories/generatorDraft.repository");
    svc = require("../server/services/generatorDraft.service");
  });

  afterAll(() => {
    jest.dontMock("../server/repositories/page.repository");
    jest.dontMock("../server/repositories/generatorDraft.repository");
  });

  const published = (id, slug, pageId) => ({ id, status: "published", published_slug: slug, published_page_id: pageId });

  test("live / trash / missing (deleted page or slug reused by another page)", async () => {
    pageRepo.selectPageStates.mockResolvedValue([
      { id: 1, slug: "live-page", deleted: false, recruitmentId: 41 },
      { id: 2, slug: "trashed-page", deleted: true },
      { id: 9, slug: "reused-slug", deleted: false }
    ]);
    const states = await svc.resolvePublishedPageStates([
      published(10, "live-page", 1),
      published(11, "trashed-page", 2),
      published(12, "gone-page", 3),
      published(13, "reused-slug", 4),
      { id: 14, status: "published", published_slug: null, published_page_id: null }
    ]);
    expect(states).toEqual([
      { state: "live", slug: "live-page", pageId: 1, recruitmentId: 41 },
      { state: "trash", slug: "trashed-page", pageId: 2 },
      { state: "missing", slug: "gone-page", pageId: 3 },
      { state: "missing", slug: "reused-slug", pageId: 4 },
      null
    ]);
    expect(pageRepo.selectPageStates).toHaveBeenCalledWith({ ids: [1, 2, 3, 4], slugs: ["live-page", "trashed-page", "gone-page", "reused-slug"] });
  });

  test("a failed page lookup is 'unknown' (no page actions), not 'live'", async () => {
    pageRepo.selectPageStates.mockRejectedValue(new Error("db down"));
    expect(await svc.resolvePublishedPageStates([published(10, "x", 1)])).toEqual([{ state: "unknown", slug: "x", pageId: 1 }]);
  });

  test("no published drafts: no page query at all (empty state)", async () => {
    expect(await svc.resolvePublishedPageStates([])).toEqual([]);
    expect(pageRepo.selectPageStates).not.toHaveBeenCalled();
  });

  test("the draft list attaches publishedPage to published rows only", async () => {
    draftRepo.listDrafts.mockImplementation(async ({ status }) => (status === "published" ? [published(5, "gone", 7)] : [{ id: 6, status: "draft" }]));
    pageRepo.selectPageStates.mockResolvedValue([]);
    const out = await svc.listDrafts({});
    expect(out.published[0].publishedPage).toEqual({ state: "missing", slug: "gone", pageId: 7 });
    expect(out.drafts[0].publishedPage).toBeUndefined();
    expect(out.drafts[0].canDelete).toBe(true);
    expect(out.published[0].canDelete).toBe(false);
    expect(draftRepo.listDrafts).toHaveBeenCalledWith(expect.objectContaining({ status: "draft", excludeDiscardedUpdates: true }));
  });
});

describe("Generator drafts UI: page actions only for a live page", () => {
  const js = read("public/assets/js/admin-generator-drafts.js");
  const fnBody = (name) => {
    const start = js.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    return js.slice(start, js.indexOf("\n  function ", start + 10));
  };

  test("Edit live page / View public page are built only from a server-confirmed live page", () => {
    const row = fnBody("renderBarTableRow");
    expect(row).toContain('const liveSlug = page && page.state === "live" ? page.slug : null;');
    expect(row).toContain("const recruitmentBound = row.recruitmentId != null || (page && page.recruitmentId != null);");
    expect(row).not.toMatch(/row\.published_slug \|\| row\.publishedSlug \|\| row\.publicPageSlug/);
    const recruitmentGuard = row.indexOf("if (!recruitmentBound) {");
    const editAction = row.indexOf('openLive.textContent = "Edit live page"');
    expect(recruitmentGuard).toBeGreaterThan(-1);
    expect(editAction).toBeGreaterThan(recruitmentGuard);
    expect(row).toContain('trashBtn.href = "/admin/general-pages?view=trash"');
  });

  test("published recruitment pages stay public-only in the mobile/sidebar listing", () => {
    const row = fnBody("renderDraftRow");
    expect(row).toContain("const recruitmentBound = row.recruitmentId != null || (page && page.recruitmentId != null);");
    expect(row).toContain("if (recruitmentBound) {");
    expect(row).toContain('openLive.textContent = "View public page";');
    expect(row).toContain('openLive.href = `/generator?slug=${encodeURIComponent(slug)}`;');
    expect(row).toContain('openLive.textContent = "Edit live page";');
  });

  test("row states explain Trash and deleted pages", () => {
    const state = fnBody("barRowState");
    expect(state).toContain("Published · page in Trash");
    expect(state).toContain("Published · page deleted");
  });

  test("sidebar rows do not link a deleted page", () => {
    const row = fnBody("renderDraftRow");
    expect(row).toContain('} else if (page && page.state === "live") {');
    expect(row).toContain('"(deleted)"');
  });
});

describe("Review Center UI: record identity and stale links", () => {
  const js = read("public/assets/js/admin-recruitment-review-queue.js");

  test("edit / publish links use only a live draft id", () => {
    expect(js).toMatch(/function liveDraftId\(item\)[\s\S]*linked\.status === "missing" \|\| linked\.status === "unavailable"\)\) return null;/);
    const sync = js.slice(js.indexOf("function syncManualPublishLink("), js.indexOf("function syncActionAvailability("));
    expect(sync).toContain("const draftId = liveDraftId(item);");
    expect(sync).toContain('if (status === "rejected" || status === "frozen" || draftGone)');
    expect(js).not.toMatch(/\(item && item\.linked_draft && item\.linked_draft\.id\) \|\| resolveDraftId\(item\)/);
  });

  test("the header names the Review Center item and links the separate source run", () => {
    expect(js).toContain('<span class="rrq-meta-label">Review Center item</span>');
    expect(js).toContain("Template Builder Run #${id} — retired");
    expect(js).not.toContain("/admin/template-builder#run=");
    expect(js).toMatch(/run\.state === "deleted"\) return `Run #\$\{id\} — deleted/);
  });

  test("published actions link the page only when it is live; no page-version UI", () => {
    const pub = js.slice(js.indexOf("function renderPublishedActions("), js.indexOf("function syncManualPublishLink("));
    expect(pub).toContain('const pageHref = pub.slug && pageLive ?');
    expect(pub).not.toContain("(versions)");
  });
});

describe("Template Builder UI: run record and stale draft links", () => {
  const js = read("public/assets/js/admin-template-builder.js");

  test("run details show linked records by real state and the lifecycle actions", () => {
    expect(js).toMatch(/function linkedDraftNode\(run[\s\S]*d\.state === "deleted"/);
    const card = js.slice(js.indexOf("function runRecordCard("), js.indexOf("const DRAFT_UNSAVED_TEXT"));
    expect(card.length).toBeGreaterThan(100);
    expect(card).toContain("`${API}/runs/${run.id}/delete-check`");
    expect(card).toContain("runHistoryActions(run, done, say)");
    expect(card).toContain("not a Review Center item");
    const render = js.slice(js.indexOf("function renderRun("), js.indexOf("function runRecordCard("));
    expect(render).toContain('if (draftLive) headActions.push(linkButton(`Open Draft #${draftLink.id}`');
    expect(render).not.toContain("if (run.draftId) headActions.push");
  });
});

describe("Generator ?slug= for a page that is not live", () => {
  test("a 404 drops the slug and explains, instead of opening an empty 'edit live page' form", () => {
    const js = read("public/assets/js/generator.js");
    const load = js.slice(js.indexOf("async function loadPageFromURL("), js.indexOf("const page = data.body.data;", js.indexOf("async function loadPageFromURL(")));
    expect(load).toContain("if (data.status === 404) showPageNotLive(slug);");
    const show = js.slice(js.indexOf("function showPageNotLive("), js.indexOf("async function loadPageFromURL("));
    expect(show).toContain('url.searchParams.delete("slug")');
    expect(show).toContain('href="/admin/general-pages?view=trash"');
  });
});

describe("Standalone Pages: permanent delete only from Trash", () => {
  test("repository DELETE requires the Trash flag (and an unbound row)", async () => {
    jest.resetModules();
    jest.dontMock("../server/repositories/page.repository");
    jest.doMock("../server/config/db", () => ({ query: jest.fn(async () => [{ affectedRows: 0 }]) }));
    const db = require("../server/config/db");
    const repo = require("../server/repositories/page.repository");
    await repo.hardDeleteStandaloneById(5);
    expect(db.query).toHaveBeenCalledWith("DELETE FROM pages WHERE id = ? AND deleted = 1 AND recruitment_id IS NULL", [5]);
    expect(repo.hardDeleteBySlug).toBeUndefined();
    jest.dontMock("../server/config/db");
  });

  test("a live page gets 409 'move it to Trash first'; the row is deleted before its file is unlinked", () => {
    const src = read("server/services/standalonePageActions.service.js");
    const body = src.slice(src.indexOf("async function permanentDelete("), src.indexOf("module.exports"));
    expect(body).toContain('"page_not_in_trash"');
    expect(body.indexOf("hardDeleteStandaloneById(locked.id, conn)")).toBeGreaterThan(-1);
    expect(body.indexOf("hardDeleteStandaloneById(locked.id, conn)")).toBeLessThan(body.indexOf("file: (locked) => removeJobsFile"));
  });
});
