"use strict";

/**
 * The separate Page Manager (Published Pages) is retired; its contracts now hold for its successor,
 * Recruitment Manager → Standalone Pages: one consolidated filter toolbar, live-page-only row
 * actions that follow the server's ownership classification, and a contextual bulk toolbar that
 * uses only confirmation-gated endpoints. Runs the real browser script in a vm with a minimal DOM
 * stub (no network, no DB). Every former Page Manager suite is mapped below; the retired files
 * themselves must be gone.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const html = read("private/admin-published-pages.html");
const spJs = read("public/assets/js/admin-standalone-pages.js");
const rmCss = read("public/assets/css/admin/recruitment-manager.css");
const publishedPagesCss = read("public/assets/css/admin/published-pages.css");

const LEGACY_ROW = {
  id: 3,
  slug: "board-exam-calendar",
  title: "Board Exam Calendar",
  status: "latest job",
  category: "Central",
  recruitment_id: null,
  updated_at: "2026-09-26T10:25:36.000Z",
  ownership: { classification: "legacy_unclassified", label: "Legacy (unclassified)", managedIn: "standalone", standaloneMutable: true, formerRecruitmentIds: [] }
};
const RECRUITMENT_ROW = {
  ...LEGACY_ROW,
  id: 4,
  slug: "ssc-cht-2026",
  recruitment_id: 7,
  ownership: {
    classification: "recruitment",
    label: "Recruitment page",
    managedIn: "recruitment",
    standaloneMutable: false,
    recruitmentId: 7,
    recruitmentDetailHref: "/admin/recruitments?recruitment_id=7#canonicalPageLifecycle"
  }
};
const FORMER_ROW = {
  ...LEGACY_ROW,
  id: 5,
  slug: "upsc-ese-2025-old",
  ownership: { classification: "former_recruitment", label: "Former recruitment — review", managedIn: "review", standaloneMutable: false, formerRecruitmentIds: [12] }
};

function loadStandalone({ search = "", pathName = "/admin/published-pages", rows = [], total = rows.length } = {}) {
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
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        addEventListener() {},
        setAttribute() {}
      });
    }
    return els.get(id);
  };
  const listeners = {};
  const fetches = [];
  const body = { dataset: { rmSection: "recruitments" }, setAttribute() {}, classList: { toggle() {} } };
  const document = {
    body,
    getElementById: el,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => (listeners[type] = listeners[type] || []).push(fn),
    createElement: () => ({ click() {} })
  };
  function HTMLInputElement() {}
  const ctx = {
    document,
    console,
    URL,
    URLSearchParams,
    Blob: function Blob() {},
    location: new URL(`http://localhost${pathName}${search}`),
    history: { state: null, replaceState() {} },
    fetchAdminWithCsrf: async (url, opts) => {
      fetches.push({ url, opts: opts || null });
      return { status: 200, ok: true, json: async () => ({ success: true, data: rows, pagination: { total }, meta: { categories: ["Central"] } }) };
    },
    Element: function Element() {},
    HTMLInputElement
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(spJs, ctx, { filename: "admin-standalone-pages.js" });
  /** Tick a row checkbox the way the browser would (delegated change event). */
  const check = (slug, on = true) => {
    const target = Object.create(HTMLInputElement.prototype);
    Object.assign(target, { checked: on, id: "", classList: { contains: (c) => c === "sp-row-check" }, getAttribute: () => slug });
    for (const fn of listeners.change || []) fn({ target });
  };
  return { ctx, el, fetches, check };
}

const flush = () => new Promise((r) => setImmediate(r));
const actionLabels = (rowHtml) => [...rowHtml.matchAll(/class="rom-row-btn[^"]*"[^>]*>([^<]+)</g)].map((m) => m[1]);
const rowHtml = (ui, slug) => {
  const all = ui.el("spRows").innerHTML;
  const start = all.indexOf(`<tr data-slug="${slug}"`);
  return all.slice(start, all.indexOf("</tr>", start));
};

describe("the separate Page Manager screen is retired", () => {
  test("its files are gone and nothing serves or links them", () => {
    for (const rel of ["private/admin-page-manager.html", "public/assets/js/admin-page-manager.js", "public/assets/css/admin/admin-page-manager.css"]) {
      expect([rel, fs.existsSync(path.join(root, rel))]).toEqual([rel, false]);
    }
    expect(read("server/app.js")).not.toContain('sendPrivatePage(res, "admin-page-manager.html")');
    for (const f of fs.readdirSync(path.join(root, "private")).filter((n) => n.endsWith(".html"))) {
      expect([f, /admin-page-manager\.(js|css)/.test(read(`private/${f}`))]).toEqual([f, false]);
    }
  });
});

describe("Standalone Pages — one consolidated filter toolbar (was: Page Manager filters)", () => {
  test("Published Pages adopts scoped Admin DS components and keeps responsive row metadata", async () => {
    expect(html).toContain('class="main admin-ds published-pages-page"');
    expect(html).toContain('class="rom-table-wrap admin-ds-table-wrap"');
    expect(html).toContain('class="rom-table rm-sp-table admin-ds-table"');
    expect(publishedPagesCss).toContain("@media (max-width: 720px)");
    expect(publishedPagesCss).toContain('.rm-sp-table td[data-label]::before');

    const ui = loadStandalone({ rows: [LEGACY_ROW] });
    await flush();
    const row = rowHtml(ui, LEGACY_ROW.slug);
    expect(row).toContain('data-label="Listing status"');
    expect(row).toContain("admin-ds-badge admin-ds-badge--info rm-sp-status");
    expect(row).toContain('data-label="Actions"');
  });

  test("HTML has a single filter toolbar with labelled, distinct dimensions", () => {
    expect((html.match(/id="spFilters"/g) || []).length).toBe(1);
    for (const id of ["spSearch", "spScope", "spCategory", "spStatus", "spExpiry", "spSort"]) {
      expect([id, (html.match(new RegExp(`id="${id}"`, "g")) || []).length]).toEqual([id, 1]);
    }
    expect(html).toContain('<option value="">All tags</option><option value="__notag">No tag</option>');
    expect(html).toContain('<option value="">Any date</option>');
  });

  test("duplicate status controls are gone: one listing-status select with canonical values and one 'All'", () => {
    const statusStart = html.indexOf('<select id="spStatus"');
    const status = html.slice(statusStart, html.indexOf("</select>", statusStart));
    const values = [...status.matchAll(/<option value="([^"]*)">([^<]+)</g)].map((m) => [m[1], m[2]]);
    expect(values.slice(0, 6)).toEqual([
      ["", "All"],
      ["latest job", "Latest Jobs"],
      ["admit card", "Admit Cards"],
      ["answer key", "Answer Keys"],
      ["result", "Results"],
      ["syllabus", "Syllabus"]
    ]);
    expect(values.filter(([v]) => v === "").length).toBe(1);
    expect(html).not.toMatch(/id="statusFilter"|id="statusFilterChips"|id="publishedCategoryChips"/);
  });

  test("filter dimensions map to independent API params (URL ?status= normalised)", async () => {
    const ui = loadStandalone({ search: "?q=ssc&category=UP&status=Admit%20Card&expiry=expired" });
    await flush();
    const q = new URLSearchParams(ui.fetches[0].url.split("?")[1]);
    expect(q.get("status")).toBe("admit card");
    expect(q.get("category")).toBe("UP");
    expect(q.get("expiry")).toBe("expired");
    expect(q.get("q")).toBe("ssc");
    expect(q.get("scope")).toBe("all");
    const tagless = loadStandalone({ search: "?category=__notag&expiry=bogus" });
    await flush();
    const q2 = new URLSearchParams(tagless.fetches[0].url.split("?")[1]);
    expect(q2.get("notag")).toBe("1");
    expect(q2.get("category")).toBe(null);
    expect(q2.get("expiry")).toBe(null);
  });

  test("the empty state and Clear reset the filters", async () => {
    const ui = loadStandalone({ rows: [] });
    await flush();
    expect(ui.el("spRows").innerHTML).toContain("No pages match these filters.");
    expect(html).toContain('id="spClearBtn"');
    expect(spJs).toContain('state.filters = { q: "", scope: DEFAULT_SCOPE, category: "", status: "", expiry: "", sort: "desc" };');
    expect(spJs).toContain('const DEFAULT_SCOPE = "all";');
  });
});

describe("Standalone Pages — row actions are live-page actions that follow the server classification", () => {
  test("a standalone-mutable live row on Published Pages exposes Edit / View / History — no Trash, Versions or Restore", async () => {
    const ui = loadStandalone({ rows: [LEGACY_ROW] });
    await flush();
    const labels = actionLabels(rowHtml(ui, LEGACY_ROW.slug));
    expect(labels).toEqual(["Edit in Generator", "View", "History", "Confirm as General Page"]);
    expect(labels).not.toContain("Trash");
    expect(labels).not.toContain("Versions");
    expect(labels).not.toContain("Restore");
    expect(rowHtml(ui, LEGACY_ROW.slug)).toContain("Page ID: 3");
  });

  test("General Pages live rows keep Move to Trash", async () => {
    const ui = loadStandalone({ pathName: "/admin/general-pages", rows: [LEGACY_ROW] });
    await flush();
    expect(actionLabels(rowHtml(ui, LEGACY_ROW.slug))).toEqual(["Edit in Generator", "View", "History", "Trash", "Confirm as General Page"]);
    expect(ui.fetches[0].url).toContain("scope=standalone");
  });

  test("a recruitment row only links to its Recruitment Details; a former-recruitment row waits for review", async () => {
    const ui = loadStandalone({ search: "?scope=all", rows: [RECRUITMENT_ROW, FORMER_ROW] });
    await flush();
    expect(actionLabels(rowHtml(ui, RECRUITMENT_ROW.slug))).toEqual(["View", "Open Recruitment Details"]);
    expect(rowHtml(ui, RECRUITMENT_ROW.slug)).toContain('href="/admin/recruitments?recruitment_id=7#canonicalPageLifecycle"');
    expect(actionLabels(rowHtml(ui, FORMER_ROW.slug))).toEqual(["View", "History", "Former Recruitment #12", "Confirm as General Page"]);
    for (const slug of [RECRUITMENT_ROW.slug, FORMER_ROW.slug]) {
      expect(rowHtml(ui, slug)).not.toMatch(/data-sp-trash|data-sp-restore|data-sp-purge|\/generator\?slug=|sp-row-check/);
    }
  });

  test("Restore / Delete permanently appear only in General Pages Trash", async () => {
    const ui = loadStandalone({ pathName: "/admin/general-pages", search: "?view=trash", rows: [{ ...LEGACY_ROW, deleted: 1 }] });
    await flush();
    expect(ui.fetches[0].url).toMatch(/^\/api\/admin\/trash\?/);
    expect(ui.fetches[0].url).toContain("scope=standalone");
    expect(actionLabels(rowHtml(ui, LEGACY_ROW.slug))).toEqual(["Restore", "History", "Delete permanently", "Confirm as General Page"]);
  });

  test("Published Pages ?view=trash leaves for General Pages Trash", async () => {
    const ui = loadStandalone({ search: "?view=trash", rows: [{ ...LEGACY_ROW, deleted: 1 }] });
    await flush();
    expect(ui.ctx.location.href).toBe("http://localhost/admin/general-pages?view=trash");
    expect(ui.fetches).toEqual([]);
  });

  test("shared typedConfirm keeps the danger variant by default for existing callers", () => {
    const adminUiSource = read("public/assets/js/admin-ui.js");
    expect(adminUiSource).toContain('variant: String(options.variant || "danger")');
    expect(adminUiSource).not.toContain("Type <kbd>");
    expect(adminUiSource).not.toMatch(/requireText:\s*String\(options\.requireText/);
    expect(spJs).toContain("Delete permanently");
    expect(spJs).not.toContain('requireText: "DELETE"');
  });
});

describe("Standalone Pages — contextual bulk toolbar", () => {
  test("the toolbar is hidden with no selection and shows the count when standalone rows are selected", async () => {
    const ui = loadStandalone({ rows: [LEGACY_ROW, RECRUITMENT_ROW] });
    await flush();
    expect(ui.el("spBulkBar").hidden).toBe(true);
    ui.check(LEGACY_ROW.slug);
    expect(ui.el("spBulkBar").hidden).toBe(false);
    expect(ui.el("spSelectedCount").textContent).toBe("1 selected");
    const bar = html.slice(html.indexOf('id="spBulkBar"'), html.indexOf("</div>", html.indexOf('id="spBulkBar"')));
    for (const label of ["Export slugs", "Clear selection"]) expect(bar).toContain(label);
    expect(bar).toContain('id="spBulkRegenerate"');
    expect(bar).not.toMatch(/Move to Trash|Restore|Delete permanently/);
    const generalHtml = read("private/admin-general-pages.html");
    const generalBar = generalHtml.slice(generalHtml.indexOf('id="spBulkBar"'), generalHtml.indexOf("</div>", generalHtml.indexOf('id="spBulkBar"')));
    expect(generalBar).toContain("Move to Trash");
    // Only standalone-mutable rows are selectable at all.
    expect(rowHtml(ui, RECRUITMENT_ROW.slug)).not.toContain("sp-row-check");
  });

  test("the bulk bar lives inside the Standalone Pages panel, not appended to <body>", () => {
    const panel = html.slice(html.indexOf('id="standalonePagesSection"'));
    expect(panel).toContain('id="spBulkBar"');
    expect(spJs).not.toMatch(/document\.body\.appendChild/);
  });

  test("bulk actions use only existing, confirmation-gated endpoints", () => {
    expect(spJs).toContain('api("/api/admin/pages/bulk-regenerate", { method: "POST", body: { slugs, confirm: true } })');
    expect(spJs).toContain("Live pages are rewritten immediately. The replaced HTML is kept as a page version first.");
    const bulkTrash = spJs.slice(spJs.indexOf("async function moveToTrash("), spJs.indexOf("async function restore("));
    expect(bulkTrash).toContain("await confirmAction(");
    expect(bulkTrash).not.toMatch(/\/permanent/);
  });

  test("selected rows keep their checkbox state on re-render", async () => {
    const ui = loadStandalone({ rows: [LEGACY_ROW] });
    await flush();
    ui.check(LEGACY_ROW.slug);
    ui.el("spBulkClear");
    expect(spJs).toMatch(/const checked = state\.selected\.has\(row\.slug\) \? " checked" : ""/);
  });
});

describe("Standalone Pages — responsive CSS guards", () => {
  test("the Recruitment Manager stylesheet is loaded and stacks the table on narrow screens", () => {
    expect(html).toContain("/css/admin/recruitment-manager.css");
    expect(rmCss).toContain("@media (max-width: 720px)");
    expect(rmCss).toMatch(/\.rm-sp-table thead \{\s*display: none;/);
    expect(rmCss).toContain("overflow-wrap: anywhere");
    expect(rmCss).not.toMatch(/\.pm-versions|pmVersionsDialog|row-action-btn--versions/);
  });
});

describe("Standalone Pages — Trash row actions are not stolen by the view attribute", () => {
  test("the section panel uses data-sp-current-view so closest('[data-sp-view]') cannot match it", () => {
    expect(spJs).toContain('panel.setAttribute("data-sp-current-view", state.view)');
    expect(spJs).not.toMatch(/panel\.dataset\.spView\s*=/);
    expect(spJs).toContain('const VIEW_TAB_SEL = "#spViewTabs [data-sp-view]"');
    expect(spJs).toContain("t.closest(VIEW_TAB_SEL)");
    expect(rmCss).toContain('.rm-standalone[data-sp-current-view="trash"] [data-sp-live-only]');
    expect(rmCss).not.toContain('.rm-standalone[data-sp-view="trash"]');
  });

  test("Trash mutations and History are gated against duplicate in-flight requests", () => {
    expect(spJs).toContain("async function runExclusive(key, fn)");
    expect(spJs).toContain('await runExclusive(`restore:${slug}`');
    expect(spJs).toContain('await runExclusive(`purge:${slug}`');
    expect(spJs).toContain('await runExclusive(`classify:${slug}`');
    expect(spJs).toContain('await runExclusive(`history:${slug}`');
  });
});
