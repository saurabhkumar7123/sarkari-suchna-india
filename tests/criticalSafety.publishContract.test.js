"use strict";

/**
 * Manual Publish fails closed: missing / forged / stale draft ids, drafts aimed at the wrong page,
 * Review Center decisions recorded mid-publish and client flags never get content published
 * around the gates. Trashed slugs are never reused for a new page, and published history never
 * binds to a newer page that reuses a slug or id.
 */

const request = require("supertest");
const { loadManualPublish, unloadManualPublish, plainDraft, BODY_TEXT } = require("./helpers/manualPublishHarness");

const REVIEW_SERVICE = "../server/services/recruitmentReview.service";

describe("Manual Publish without generatorDraftId", () => {
  let h;
  beforeEach(() => {
    h = loadManualPublish();
  });
  afterAll(() => unloadManualPublish());

  test("a new page without a draft is refused (409) and nothing is written", async () => {
    const res = await h.publish();
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_required_for_new_page");
    expect(h.db.getConnection).not.toHaveBeenCalled();
    h.expectNoSideEffects();
  });

  test("client flags cannot switch the gates off", async () => {
    const res = await h.publish({ confirm: true, force: true, skipReview: true, bypassGates: true, publishMode: "direct", reviewApproved: true });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_required_for_new_page");
    h.expectNoSideEffects();
  });

  test.each([[undefined], [""], ["abc"], ["0"], ["-4"], ["12; DROP"]])("direct edit with page id %p → 409 page_id_required", async (id) => {
    const res = await h.publish({ oldSlug: "ssc-chsl-2026", ...(id === undefined ? {} : { id }) });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("page_id_required");
    h.expectNoSideEffects();
  });

  test("stale page id (the slug now belongs to another page) → 400 page_identity_mismatch, rolled back", async () => {
    h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 601 });
    const res = await h.publish({ oldSlug: "ssc-chsl-2026", id: 600 });
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe("page_identity_mismatch");
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
  });

  test("a page that is no longer live → 404, nothing written", async () => {
    h.pageRepository.findActiveIdBySlug.mockResolvedValue(null);
    const res = await h.publish({ oldSlug: "ssc-chsl-2026", id: 600 });
    expect(res.statusCode).toBe(404);
    h.expectNoSideEffects();
  });

  test("direct edit of the live page with its id follows the normal path (stopped before commit)", async () => {
    h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ id: 600, slug: "ssc-chsl-2026", recruitment_id: null });
    h.stopBeforeCommit();
    const res = await h.publish({ oldSlug: "ssc-chsl-2026", id: 600 });
    expect(h.pageRepository.updatePageBySlug).toHaveBeenCalled();
    expect(h.pageRepository.insertPage).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(500);
    expect(h.conn.commit).not.toHaveBeenCalled();
  });
});

describe("forged, stale or mismatched draft ids", () => {
  let h;
  beforeEach(() => {
    h = loadManualPublish();
  });
  afterAll(() => unloadManualPublish());

  test.each([["77abc"], ["0"], ["-1"], [{ id: 77 }], ["1e3"]])("generatorDraftId %p → 400, nothing written", async (draftId) => {
    const res = await h.publish({ generatorDraftId: draftId });
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe("invalid_draft_id");
    h.expectNoSideEffects();
  });

  test("a draft id that does not exist (deleted) → 404, nothing written", async () => {
    h.drafts.getDraftById.mockResolvedValue(null);
    const res = await h.publish({ generatorDraftId: 37 });
    expect(res.statusCode).toBe(404);
    expect(res.body.code).toBe("draft_not_found");
    h.expectNoSideEffects();
  });

  test("an already published draft (stale tab) → 409", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ status: "published" }));
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_already_published");
    h.expectNoSideEffects();
  });

  test("draft deleted after the first check (gone under the lock) → 404, rolled back", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft());
    h.drafts.lockDraftForUpdate.mockResolvedValue(null);
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(404);
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
  });

  test("a draft prepared for page #700 cannot be published onto page #600", async () => {
    h.drafts.getDraftById.mockResolvedValue(
      plainDraft({ payload: { title: "Manual", data: BODY_TEXT, mergeContext: { canonicalPage: { status: "unique", slug: "other-page", pageId: 700 } } } })
    );
    h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ id: 600, slug: "ssc-chsl-2026", recruitment_id: null });
    const res = await h.publish({ generatorDraftId: 77, oldSlug: "ssc-chsl-2026", id: 600 });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "draft_target_page_mismatch", pageId: 600, expectedPageId: 700 });
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
  });

  test("an unbound draft cannot overwrite a recruitment's page", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft());
    h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ id: 600, slug: "ssc-chsl-2026", recruitment_id: 41 });
    const res = await h.publish({ generatorDraftId: 77, oldSlug: "ssc-chsl-2026", id: 600 });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "draft_page_recruitment_mismatch", pageRecruitmentId: 41 });
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
  });
});

describe("Review Center decision is re-read under the draft lock (concurrent Reject / Freeze)", () => {
  let h;
  let listItems;
  beforeEach(() => {
    listItems = jest.fn();
    h = loadManualPublish();
    jest.doMock(REVIEW_SERVICE, () => ({
      listReviewItemsForDraft: listItems,
      listReviewItemsForPage: jest.fn(async () => []),
      listRejectedReviewEvidence: jest.fn(async () => [])
    }));
    h.drafts.getDraftById.mockResolvedValue(plainDraft());
  });
  afterAll(() => {
    jest.dontMock(REVIEW_SERVICE);
    unloadManualPublish();
  });

  test.each([
    ["rejected", "review_item_rejected"],
    ["frozen", "review_item_frozen"],
    ["needs_matching", "review_item_needs_matching"]
  ])("item becomes %s between the first check and the lock → 409, rolled back", async (status, code) => {
    listItems.mockResolvedValueOnce([{ id: 90, status: "approved" }]).mockResolvedValueOnce([{ id: 90, status }]);
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code, reviewIds: [90] });
    expect(listItems).toHaveBeenCalledTimes(2);
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
  });

  test("review state unreadable at lock time → 503, rolled back (fail closed)", async () => {
    listItems.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("db gone"));
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe("review_state_unavailable");
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
  });

  test("an approved item stays publishable (stopped before commit)", async () => {
    listItems.mockResolvedValue([{ id: 90, status: "approved" }]);
    h.stopBeforeCommit();
    const res = await h.publish({ generatorDraftId: 77 });
    expect(h.pageRepository.insertPage).toHaveBeenCalled();
    expect(res.statusCode).toBe(500);
    expect(h.conn.commit).not.toHaveBeenCalled();
  });
});

describe("Trash keeps its slug", () => {
  let h;
  beforeEach(() => {
    h = loadManualPublish();
    h.drafts.getDraftById.mockResolvedValue(plainDraft());
  });
  afterAll(() => unloadManualPublish());

  test("a new page cannot take the URL of a page in Trash → 409 slug_in_trash, rolled back", async () => {
    h.pageRepository.getUniqueSlug.mockRejectedValue(Object.assign(new Error("The URL /ssc-chsl-2026 belongs to a page in Trash"), { statusCode: 409, code: "slug_in_trash", trashedPageId: 5 }));
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "slug_in_trash", trashedPageId: 5 });
    expect(h.pageRepository.getUniqueSlug).toHaveBeenCalledWith("ssc-chsl-2026", h.conn, { explicit: true });
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
  });
});

describe("page.repository.getUniqueSlug (live + Trash)", () => {
  const { getUniqueSlug } = jest.requireActual("../server/repositories/page.repository");
  const connWith = (rows) => ({
    query: jest.fn(async (_sql, [slug]) => [rows[slug] ? [rows[slug]] : []])
  });

  test("auto slug skips a trashed slug (Restore keeps its URL)", async () => {
    const conn = connWith({ "ssc-cgl": { id: 5, deleted: 1 } });
    expect(await getUniqueSlug("ssc-cgl", conn)).toBe("ssc-cgl-1");
  });

  test("an explicit URL held by a trashed page is refused with the page id", async () => {
    const conn = connWith({ "ssc-cgl": { id: 5, deleted: 1 } });
    await expect(getUniqueSlug("ssc-cgl", conn, { explicit: true })).rejects.toMatchObject({ statusCode: 409, code: "slug_in_trash", trashedPageId: 5 });
  });

  test("a live holder is suffixed as before; a free slug is used as is (empty database)", async () => {
    expect(await getUniqueSlug("ssc-cgl", connWith({ "ssc-cgl": { id: 6, deleted: 0 } }), { explicit: true })).toBe("ssc-cgl-1");
    expect(await getUniqueSlug("ssc-cgl", connWith({}))).toBe("ssc-cgl");
  });
});

describe("published history never binds to a newer page", () => {
  let svc;
  let pageRepo;
  beforeEach(() => {
    jest.resetModules();
    jest.doMock("../server/repositories/page.repository", () => ({ selectPageStates: jest.fn() }));
    pageRepo = require("../server/repositories/page.repository");
    svc = require("../server/services/generatorDraft.service");
  });
  afterAll(() => {
    jest.dontMock("../server/repositories/page.repository");
    jest.resetModules();
  });

  const published = (id, slug, pageId, at = "2026-10-01T10:00:00.000Z") => ({ id, status: "published", published_slug: slug, published_page_id: pageId, published_at: at });

  test("same id and slug but created after the publish (id reused after a table rebuild) → missing", async () => {
    pageRepo.selectPageStates.mockResolvedValue([{ id: 1, slug: "ssc-cgl", deleted: false, createdAt: "2026-10-20T00:00:00.000Z" }]);
    expect(await svc.resolvePublishedPageStates([published(10, "ssc-cgl", 1)])).toEqual([{ state: "missing", slug: "ssc-cgl", pageId: 1 }]);
  });

  test("legacy slug-only history and a new page reusing the slug → missing", async () => {
    pageRepo.selectPageStates.mockResolvedValue([{ id: 9, slug: "ssc-cgl", deleted: false, createdAt: "2026-10-20T00:00:00.000Z" }]);
    expect(await svc.resolvePublishedPageStates([published(10, "ssc-cgl", null)])).toEqual([{ state: "missing", slug: "ssc-cgl", pageId: null }]);
  });

  test("the page this draft created (same transaction) stays live; its Trash state is reported", async () => {
    pageRepo.selectPageStates.mockResolvedValue([
      { id: 1, slug: "ssc-cgl", deleted: false, createdAt: "2026-10-01T10:00:00.000Z" },
      { id: 2, slug: "ssc-chsl", deleted: true, createdAt: "2026-09-01T00:00:00.000Z" }
    ]);
    expect(await svc.resolvePublishedPageStates([published(10, "ssc-cgl", 1), published(11, "ssc-chsl", 2)])).toEqual([
      { state: "live", slug: "ssc-cgl", pageId: 1 },
      { state: "trash", slug: "ssc-chsl", pageId: 2 }
    ]);
  });
});

describe("mark-published is retired", () => {
  test("410, draft and review items untouched", async () => {
    jest.resetModules();
    const draftService = { markDraftPublished: jest.fn(), getDraftById: jest.fn() };
    const reviewService = { markReviewItemsPublishedForDraft: jest.fn() };
    jest.doMock("../server/services/generatorDraft.service", () => draftService);
    jest.doMock(REVIEW_SERVICE, () => reviewService);
    jest.doMock("../server/services/adminActivity.service", () => ({ recordActivity: jest.fn(async () => {}) }));
    const { markGeneratorDraftPublished } = require("../server/controllers/admin/generatorDraft.controller");
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    await markGeneratorDraftPublished(
      { params: { id: "40" }, body: { publishedSlug: "ssc-cgl", publishedPageId: 7, force: true }, user: { username: "admin" }, headers: {} },
      res
    );
    expect(res.status).toHaveBeenCalledWith(410);
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: false, code: "mark_published_retired" });
    expect(draftService.markDraftPublished).not.toHaveBeenCalled();
    expect(reviewService.markReviewItemsPublishedForDraft).not.toHaveBeenCalled();
    for (const p of ["../server/services/generatorDraft.service", REVIEW_SERVICE, "../server/services/adminActivity.service"]) jest.dontMock(p);
    jest.resetModules();
  });
});

describe("unauthorized requests", () => {
  const app = require("../server/app");
  test.each([
    ["post", "/api/admin/pages"],
    ["post", "/api/admin/generator-drafts/40/mark-published"],
    ["delete", "/api/admin/sites/3"],
    ["delete", "/api/admin/automation-control-center/sources/3"]
  ])("%s %s without a session → 401", async (method, url) => {
    const res = await request(app)[method](url).send({ confirm: true, confirmSourceId: 3, generatorDraftId: 77, actor: "attacker" });
    expect(res.status).toBe(401);
  });
});
