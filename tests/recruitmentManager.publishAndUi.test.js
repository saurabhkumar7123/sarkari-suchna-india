"use strict";

/**
 * Recruitment Manager — Generator safety net and the unified UI:
 *   - an unbound page with recruitment history cannot be edited directly in the Generator
 *   - a recruitment whose canonical page is in Trash never gets a second (first) page at publish
 *   - Standalone Pages actions follow the server classification (recruitment rows only link to
 *     Recruitment Details; former-recruitment rows wait for review)
 *   - the old /trash and /admin/page-manager screens are not linked anymore
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { loadManualPublish, unloadManualPublish, plainDraft } = require("./helpers/manualPublishHarness");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const SLUG = "board-exam-calendar";

describe("Generator publish guards", () => {
  let h;
  beforeEach(() => {
    h = loadManualPublish();
  });
  afterAll(() => unloadManualPublish());

  test("direct edit of an unbound page with recruitment history is refused inside the transaction", async () => {
    const row = { id: 600, slug: SLUG, status: "latest job", recruitment_id: null, recruitment_event_id: null, raw_text: "x" };
    h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
    h.pageRepository.findPublicRowBySlug.mockResolvedValue(row);
    h.ownership.classifyPageRow.mockResolvedValue({
      pageId: 600,
      slug: SLUG,
      classification: "former_recruitment",
      managedIn: "review",
      standaloneMutable: false,
      recruitmentId: null,
      formerRecruitmentIds: [41]
    });
    const res = await h.publish({ oldSlug: SLUG, id: 600 });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "page_classification_review_required", formerRecruitmentIds: [41] });
    expect(h.ownership.lockStandaloneMutable).toHaveBeenCalledWith(h.conn, 600, "edit");
    expect(h.conn.rollback).toHaveBeenCalled();
    h.expectNoSideEffects();
  });

  test("a legacy standalone page keeps its direct-edit workflow", async () => {
    h.pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 600 });
    h.pageRepository.findPublicRowBySlug.mockResolvedValue({ id: 600, slug: SLUG, status: "latest job", recruitment_id: null, recruitment_event_id: null, raw_text: "x" });
    const res = await h.publish({ oldSlug: SLUG, id: 600 });
    expect(res.statusCode).toBe(200);
    expect(h.pageRepository.updatePageBySlug).toHaveBeenCalledTimes(1);
  });

  test("a recruitment whose canonical page is in Trash cannot publish a new first page", async () => {
    h.addEvent({ id: 85, recruitment_id: 50, event_type: "notification", status: "pending", sequence_order: 10 });
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 50, recruitment_event_id: 85 }));
    h.pageLink.findTrashedRecruitmentPages.mockResolvedValue([{ id: 610, slug: "ssc-chsl-2026" }]);
    const res = await h.publish({ generatorDraftId: 77, pageUrl: "ssc-chsl-2026-new" });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "canonical_page_in_trash", trashedPageId: 610, recruitmentDetailHref: "/admin/recruitments?recruitment_id=50" });
    h.expectNoSideEffects();
  });

  test("the trashed-page check fails closed", async () => {
    h.addEvent({ id: 85, recruitment_id: 50, event_type: "notification", status: "pending", sequence_order: 10 });
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 50, recruitment_event_id: 85 }));
    h.pageLink.findTrashedRecruitmentPages.mockRejectedValue(new Error("db down"));
    const res = await h.publish({ generatorDraftId: 77, pageUrl: "ssc-chsl-2026-new" });
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe("canonical_page_state_unavailable");
    h.expectNoSideEffects();
  });
});

describe("Standalone Pages UI (real script, minimal DOM)", () => {
  function load(href = "http://localhost/admin/published-pages") {
    const els = new Map();
    const el = (id) => {
      if (!els.has(id)) {
        els.set(id, {
          id,
          hidden: false,
          value: "",
          innerHTML: "",
          textContent: "",
          dataset: {},
          checked: false,
          disabled: false,
          indeterminate: false,
          classList: { toggle() {}, add() {}, remove() {} },
          addEventListener() {},
          setAttribute() {}
        });
      }
      return els.get(id);
    };
    const fetches = [];
    const body = { dataset: { rmSection: "recruitments" }, setAttribute() {}, classList: { toggle() {} } };
    const document = { body, getElementById: el, querySelectorAll: () => [], addEventListener() {}, createElement: () => ({ click() {} }) };
    const location = new URL(href);
    const ctx = {
      document,
      console,
      URL,
      URLSearchParams,
      Blob: function Blob() {},
      location,
      history: { state: null, replaceState() {} },
      fetchAdminWithCsrf: async (url) => {
        fetches.push(url);
        return { status: 200, ok: true, json: async () => ({ success: true, data: [], pagination: { total: 0 }, meta: { categories: [] } }) };
      },
      Element: function Element() {},
      HTMLInputElement: function HTMLInputElement() {}
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(read("public/assets/js/admin-standalone-pages.js"), ctx);
    return { ctx, el, fetches, body };
  }

  const flush = () => new Promise((r) => setImmediate(r));

  test("Published Pages loads on its own route and lists pages with their ownership", async () => {
    const ui = load("http://localhost/admin/published-pages");
    await flush();
    expect(ui.body.dataset.rmSection).toBe("standalone");
    expect(ui.fetches[0]).toMatch(/^\/api\/admin\/pages\?/);
    expect(ui.fetches[0]).toContain("scope=all");
  });

  test("?scope=standalone still narrows the list to unbound pages", async () => {
    const ui = load("http://localhost/admin/published-pages?scope=standalone");
    await flush();
    expect(ui.fetches[0]).toContain("scope=standalone");
  });

  test("Published Pages ?view=trash redirects to General Pages Trash", async () => {
    const ui = load("http://localhost/admin/published-pages?view=trash");
    await flush();
    expect(ui.ctx.location.href).toBe("http://localhost/admin/general-pages?view=trash");
    expect(ui.fetches).toEqual([]);
  });

  test("General Pages ?view=trash lists only standalone Trash", async () => {
    const ui = load("http://localhost/admin/general-pages?view=trash");
    await flush();
    expect(ui.fetches[0]).toMatch(/^\/api\/admin\/trash\?/);
    expect(ui.fetches[0]).toContain("scope=standalone");
  });

  test("a recruitment deep link stays on Recruitments", async () => {
    const ui = load("http://localhost/admin/recruitments?section=published&recruitment_id=7");
    await flush();
    expect(ui.ctx.location.pathname).toBe("/admin/recruitments");
    expect(ui.body.dataset.rmSection).toBe("recruitments");
    expect(ui.fetches).toEqual([]);
  });

  test("legacy section query leaves Recruitments for the matching page", () => {
    const general = load("http://localhost/admin/recruitments?section=general&view=drafts");
    expect(general.ctx.location.href).toBe("http://localhost/admin/general-pages?view=drafts");
    const published = load("http://localhost/admin/recruitments?section=standalone&view=trash&q=abc");
    expect(published.ctx.location.href).toBe("http://localhost/admin/general-pages?view=trash");
  });

  test("row actions follow the server classification", () => {
    const src = read("public/assets/js/admin-standalone-pages.js");
    const fn = src.slice(src.indexOf("function rowActions("), src.indexOf("function selectable("));
    // Recruitment rows: View + Open Recruitment Details only (no Edit / Trash / Restore / History).
    expect(fn).toMatch(/if \(own\.managedIn === "recruitment"\) \{[\s\S]*?return \[trashView \? "" : view, link\(label, recruitmentHref\(own\)(?:, [^[\]]+)?\)\]/);
    // Locked rows (former recruitment / unresolved) never get Edit / Trash / Restore / Delete.
    const locked = fn.slice(fn.indexOf("if (!own.standaloneMutable)"), fn.indexOf("if (trashView)"));
    expect(locked).not.toMatch(/data-sp-trash|data-sp-restore|data-sp-purge|\/generator\?slug=/);
    expect(src).toContain('return state.view === "live" && row.ownership && row.ownership.standaloneMutable === true;');
  });
});

describe("one Recruitment Manager — no duplicate Page Manager / Trash screens", () => {
  test("sidebar and command palette link Recruitment Manager, never the retired screens", () => {
    const nav = read("public/assets/js/admin-nav.js");
    expect(nav).not.toMatch(/navLink\("\/admin\/page-manager"|navLink\("\/trash"/);
    const palette = read("public/assets/js/admin-command-palette.js");
    expect(palette).not.toContain('href: "/admin/page-manager"');
    expect(palette).not.toContain('href: "/trash"');
    expect(palette).toContain('href: "/admin/published-pages"');
    expect(palette).toContain('href: "/admin/general-pages"');
    expect(palette).not.toContain("/admin/recruitments?section=");
  });

  test("no live admin page links the retired Page Manager", () => {
    const retired = new Set(["admin-page-manager.html", "trash.html", "dashboard.html"]);
    for (const f of fs.readdirSync(path.join(__dirname, "..", "private")).filter((n) => n.endsWith(".html") && !retired.has(n))) {
      expect([f, read(`private/${f}`).includes('href="/admin/page-manager')]).toEqual([f, false]);
    }
    for (const js of ["generator.js", "admin-recruitment-review-queue.js", "admin-command-palette.js", "admin-nav.js", "admin-recruitment-operations.js"]) {
      expect([js, /href="\/admin\/page-manager|`\/admin\/page-manager/.test(read(`public/assets/js/${js}`))]).toEqual([js, false]);
    }
  });

  test("Recruitments, General Pages and Published Pages are separate pages", () => {
    const html = read("private/admin-recruitments.html");
    const general = read("private/admin-general-pages.html");
    const published = read("private/admin-published-pages.html");
    expect(html).toContain(">Recruitments</p>");
    expect(html).not.toContain(">General Pages</p>");
    expect(html).not.toContain('id="standalonePagesSection"');
    expect(html).toContain('data-rm-section-tab="recruitments"');
    expect(general).toContain(">General Pages</p>");
    expect(general).toContain('data-rm-nav="general-all"');
    expect(general).toContain('data-rm-nav="general-drafts"');
    expect(general).toContain("+ New General Page");
    expect(general).toContain('id="generalPageDrafts"');
    expect(published).toContain(">Published Pages</p>");
    expect(published).toContain('data-rm-section-tab="standalone"');
    expect(published).not.toContain('data-sp-view="trash"');
    expect(general).toContain('data-rm-nav="general-trash"');
    expect(published).toContain('id="spFilters"');
    expect(published).toContain('data-rm-nav="published-all"');
    for (const page of [html, general, published]) {
      expect(page).toContain("/js/admin-standalone-pages.js?v=12");
    }
  });

  test("routes: general and published pages are independent; old section links redirect", () => {
    const app = read("server/app.js");
    expect(app).not.toContain('sendPrivatePage(res, "admin-page-manager.html")');
    expect(app).toContain('sendPrivatePage(res, "admin-general-pages.html")');
    expect(app).toContain('sendPrivatePage(res, "admin-published-pages.html")');
    expect(app).toContain("/admin/general-pages?view=trash");
    expect(app).not.toContain("/admin/published-pages?view=trash");
    expect(app).not.toContain("/admin/recruitments?section=");
    expect(app).toContain("#canonicalPageLifecycle");
  });
});
