/* General Pages (/admin/general-pages) and Published Pages (/admin/published-pages).
 * Recruitments stays on /admin/recruitments. Each route is its own page.
 * Published Pages lists live pages only. Trash, Restore and Permanent Delete stay off this route.
 * General Pages lists unbound pages, unpublished drafts, and General Pages Trash.
 * Actions follow the server ownership classification. Draft and page records are not rewritten here.
 * /generator#drafts stays limited to recruitment drafts. */
(function () {
  "use strict";

  const PAGE_LIMIT = 20;
  const SCOPES = ["standalone", "needs_review", "recruitment", "all"];
  const DEFAULT_SCOPE = "all";
  const STATUS_LABELS = {
    "latest job": "Latest Jobs",
    "admit card": "Admit Cards",
    "answer key": "Answer Keys",
    result: "Results",
    syllabus: "Syllabus",
    admission: "Admissions",
    document: "Documents"
  };
  const REGENERATE_REASONS = {
    not_found: "not found or in Trash",
    page_changed: "page was published again meanwhile — not overwritten",
    html_write_failed: "HTML file not written — use HTML recovery",
    page_slug_unsafe: "unsafe stored slug",
    recruitment_page: "recruitment page — managed in Recruitment Details",
    classification_review_required: "has recruitment history — review first",
    ownership_unavailable: "ownership could not be verified",
    version_store_unavailable: "page version store missing — nothing overwritten"
  };

  const state = {
    loaded: false,
    draftsLoaded: false,
    view: "live",
    generalView: "pages",
    page: 1,
    total: 0,
    rows: [],
    generalDrafts: [],
    selected: new Set(),
    filters: { q: "", scope: DEFAULT_SCOPE, category: "", status: "", expiry: "", sort: "desc" },
    busy: new Set()
  };

  const byId = (id) => document.getElementById(id);
  const recruitmentsRefresh = window.adminPageRefreshHandler;
  const VIEW_TAB_SEL = "#spViewTabs [data-sp-view]";

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function when(value) {
    if (!value) return "—";
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
  }

  async function api(url, options = {}) {
    const opts = { ...options };
    if (opts.body && typeof opts.body !== "string") {
      opts.headers = { ...(opts.headers || {}), "Content-Type": "application/json" };
      opts.body = JSON.stringify(opts.body);
    }
    const response =
      typeof window.fetchAdminWithCsrf === "function" ? await window.fetchAdminWithCsrf(url, opts) : await fetch(url, { credentials: "include", ...opts });
    if (response.status === 401) {
      window.location.href = "/login?reason=expired";
      throw new Error("Admin session expired");
    }
    const body = await response.json().catch(() => null);
    if (!response.ok || !body || body.success === false) {
      const err = new Error((body && body.message) || `Request failed (${response.status})`);
      err.code = body && body.code;
      err.blockers = body && body.blockers;
      err.recommendedAction = body && body.recommendedAction;
      err.recruitmentDetailHref = body && body.recruitmentDetailHref;
      throw err;
    }
    return body;
  }

  function note(text, isError) {
    const el = byId("spMessage");
    if (el) {
      el.hidden = !text;
      el.textContent = text || "";
      el.classList.toggle("is-error", Boolean(isError));
    }
    if (!text || !window.AdminUI) return;
    if (isError && typeof window.AdminUI.toastError === "function") window.AdminUI.toastError(text);
    else if (!isError && typeof window.AdminUI.toastSuccess === "function") window.AdminUI.toastSuccess(text);
  }

  /** One in-flight mutation per key — blocks double-clicks and repeated API calls. */
  async function runExclusive(key, fn) {
    const id = String(key || "");
    if (!id || state.busy.has(id)) return { skipped: true };
    state.busy.add(id);
    try {
      return { skipped: false, result: await fn() };
    } finally {
      state.busy.delete(id);
    }
  }

  function syncViewTabs() {
    document.querySelectorAll(VIEW_TAB_SEL).forEach((tab) => {
      const on = tab.getAttribute("data-sp-view") === state.view;
      tab.classList.toggle("is-active", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
    });
  }

  function syncPanelViewAttr() {
    const panel = byId("standalonePagesSection");
    // Use data-sp-current-view — never data-sp-view — so row-action clicks are not stolen by
    // closest("[data-sp-view]") matching the section panel.
    if (panel) panel.setAttribute("data-sp-current-view", state.view);
  }

  /* ------------------------------ route switch ------------------------------ */

  function routeKind() {
    const path = String((window.location && window.location.pathname) || "").replace(/\/+$/, "") || "/";
    if (path === "/admin/general-pages" || path.endsWith("/admin/general-pages.html")) return "general";
    if (path === "/admin/published-pages" || path.endsWith("/admin/published-pages.html")) return "standalone";
    return "recruitments";
  }

  function currentSection() {
    return routeKind();
  }

  function sectionFromName(name) {
    if (name === "general") return "general";
    if (name === "standalone" || name === "published") return "standalone";
    return "recruitments";
  }

  function navigateTo(url) {
    const loc = window.location;
    if (loc && typeof loc.assign === "function") {
      loc.assign(url);
      return;
    }
    if (!loc) return;
    try {
      loc.href = new URL(url, loc.href).href;
    } catch (_err) {
      loc.href = url;
    }
  }

  function generalTrashHref() {
    return "/admin/general-pages?view=trash";
  }

  function pageHref(section) {
    if (section === "general") {
      if (state.generalView === "drafts") return "/admin/general-pages?view=drafts";
      if (state.view === "trash") return generalTrashHref();
      return "/admin/general-pages";
    }
    if (section === "standalone") {
      const params = new URLSearchParams();
      if (document.body.dataset.rmPagesAll === "1") params.set("view", "all");
      for (const key of ["q", "scope", "category", "status", "expiry"]) {
        const value = state.filters[key];
        if (value && !(key === "scope" && value === DEFAULT_SCOPE)) params.set(key, value);
      }
      const qs = params.toString();
      return `/admin/published-pages${qs ? `?${qs}` : ""}`;
    }
    return "/admin/recruitments";
  }

  function syncUrl() {
    const url = new URL(window.location.href);
    const section = currentSection();
    url.searchParams.delete("section");
    if (section === "standalone") {
      if (document.body.dataset.rmPagesAll === "1") url.searchParams.set("view", "all");
      else url.searchParams.delete("view");
      for (const key of ["q", "scope", "category", "status", "expiry"]) {
        const value = state.filters[key];
        if (value && !(key === "scope" && value === DEFAULT_SCOPE)) url.searchParams.set(key, value);
        else url.searchParams.delete(key);
      }
    } else if (section === "general") {
      if (state.generalView === "drafts") url.searchParams.set("view", "drafts");
      else if (state.view === "trash") url.searchParams.set("view", "trash");
      else url.searchParams.delete("view");
      for (const key of ["q", "scope", "category", "status", "expiry"]) url.searchParams.delete(key);
    } else {
      for (const key of ["view", "scope", "category", "status", "expiry", "q"]) url.searchParams.delete(key);
    }
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }

  function syncSidebar() {
    const section = currentSection();
    const mode = document.body.dataset.romMode || "list";
    document.querySelectorAll("[data-rm-nav], [data-rm-section-tab], #spViewTabs [data-sp-view]").forEach((el) => {
      el.classList.remove("is-active");
      if (el.hasAttribute("aria-selected")) el.setAttribute("aria-selected", "false");
    });
    const mark = (sel) => {
      document.querySelectorAll(sel).forEach((el) => {
        el.classList.add("is-active");
        if (el.hasAttribute("aria-selected")) el.setAttribute("aria-selected", "true");
      });
    };
    if (section === "general" && state.generalView === "drafts") mark('[data-rm-nav="general-drafts"]');
    else if (section === "general" && state.view === "trash") mark('[data-rm-nav="general-trash"]');
    else if (section === "general") mark('[data-rm-nav="general-all"]');
    else if (section === "standalone" && state.filters.scope === "all" && document.body.dataset.rmPagesAll === "1") mark('[data-rm-nav="published-all"]');
    else if (section === "standalone") mark('#spViewTabs [data-sp-view="live"]');
    else if (mode === "create") mark('[data-rm-nav="recruitment-new"]');
    else if (mode === "view" || mode === "edit") mark('[data-rm-nav="recruitment-detail"]');
    else mark('[data-rm-nav="recruitments-all"]');
  }

  function setPageChrome(section) {
    const title = byId("romPageTitle");
    const eyebrow = byId("romPageEyebrow");
    const heading = byId("spHeading");
    let breadcrumbs = "Recruitments,All Recruitments";
    let pageTitle = "All Recruitments";
    if (section === "general" && state.generalView === "drafts") {
      breadcrumbs = "General Pages,Drafts";
      pageTitle = "Drafts";
    } else if (section === "general" && state.view === "trash") {
      breadcrumbs = "General Pages,Trash";
      pageTitle = "Trash";
    } else if (section === "general") {
      breadcrumbs = "General Pages,All General Pages";
      pageTitle = "All General Pages";
    } else if (section === "standalone") {
      breadcrumbs = "Published Pages,Live Pages";
      pageTitle = "Published Pages";
    }
    document.body.setAttribute("data-admin-breadcrumbs", breadcrumbs);
    if (section !== "recruitments") {
      if (eyebrow) eyebrow.textContent = breadcrumbs.split(",")[0];
      if (title) title.textContent = pageTitle;
    }
    if (heading) heading.textContent = section === "general" ? (state.view === "trash" ? "Trash" : "All General Pages") : pageTitle;
  }

  function setSection(name, { updateUrl = true } = {}) {
    const section = sectionFromName(name);
    if (section !== routeKind()) {
      navigateTo(pageHref(section));
      return false;
    }
    document.body.dataset.rmSection = section;
    document.body.dataset.rmGeneralView = section === "general" ? state.generalView : "";
    document.querySelectorAll("[data-rm-section-tab]").forEach((tab) => {
      const on = tab.getAttribute("data-rm-section-tab") === section;
      tab.classList.toggle("is-active", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
    });
    const panel = byId("standalonePagesSection");
    const drafts = byId("generalPageDrafts");
    if (panel) panel.hidden = section === "recruitments" || (section === "general" && state.generalView === "drafts");
    if (drafts) drafts.hidden = !(section === "general" && state.generalView === "drafts");
    setPageChrome(section);
    window.adminPageRefreshHandler =
      section === "general" && state.generalView === "drafts"
        ? () => loadGeneralDrafts()
        : section === "recruitments"
          ? recruitmentsRefresh
          : () => load();
    syncSidebar();
    if (updateUrl) syncUrl();
    if (section === "general" && state.generalView === "drafts") {
      if (!state.draftsLoaded) loadGeneralDrafts();
    } else if (section !== "recruitments" && !state.loaded) {
      load();
    }
    return true;
  }

  /* --------------------------------- listing --------------------------------- */

  function listQuery() {
    const params = new URLSearchParams({ page: String(state.page), limit: String(PAGE_LIMIT) });
    if (currentSection() === "general") {
      params.set("scope", "standalone");
      if (state.view !== "trash") params.set("sort", "desc");
      return params.toString();
    }
    const f = state.filters;
    if (f.q) params.set("q", f.q);
    params.set("scope", f.scope);
    params.set("sort", f.sort === "asc" ? "asc" : "desc");
    if (f.status) params.set("status", f.status);
    if (f.category === "__notag") params.set("notag", "1");
    else if (f.category) params.set("category", f.category);
    if (f.expiry) params.set("expiry", f.expiry);
    return params.toString();
  }

  function ownershipBadge(own) {
    const o = own || { classification: "unresolved", label: "Ownership unresolved" };
    let detail = "";
    if (o.classification === "recruitment" && o.recruitmentId)
      detail = `Recruitment #${o.recruitmentId}${o.recruitmentTitle ? ` · ${o.recruitmentTitle}` : ""}`;
    else if (o.classification === "recruitment_orphan") detail = `Recruitment #${o.recruitmentId} no longer exists`;
    else if (o.classification === "former_recruitment") detail = `History with recruitment #${(o.formerRecruitmentIds || []).join(", #")}`;
    else if (o.classification === "standalone" && o.standaloneDecision) detail = `Confirmed by ${o.standaloneDecision.decidedBy || "admin"}`;
    else if (o.classification === "legacy_unclassified") detail = "No recruitment history";
    const label = o.classification === "standalone" ? "General Page" : o.label || o.classification;
    return `<span class="rm-own rm-own--${esc(o.classification)}">${esc(label)}</span>${detail ? `<span class="rm-sp-meta">${esc(detail)}</span>` : ""}`;
  }

  function button(label, attrs, cls = "rom-row-btn") {
    return `<button type="button" class="${cls}" ${attrs}>${esc(label)}</button>`;
  }

  function link(label, href, extra = "", cls = "rom-row-btn") {
    return `<a class="${cls}" href="${esc(href)}" ${extra}>${esc(label)}</a>`;
  }

  function recruitmentHref(own) {
    return own.recruitmentDetailHref || `/admin/recruitments?recruitment_id=${encodeURIComponent(own.recruitmentId)}#canonicalPageLifecycle`;
  }

  function generalTrashView() {
    return currentSection() === "general" && state.view === "trash";
  }

  function generalLiveView() {
    return currentSection() === "general" && state.view !== "trash";
  }

  /** Actions offered for a row — derived only from the server's ownership classification. */
  function rowActions(row) {
    const own = row.ownership || {};
    const slug = String(row.slug || "");
    const s = encodeURIComponent(slug);
    const view = link("View", `/${slug}`, 'target="_blank" rel="noopener"', "rom-row-btn rom-row-btn--view");
    const history = button("History", `data-sp-history="${esc(slug)}"`);
    const trashView = generalTrashView();
    if (own.managedIn === "recruitment") {
      const label = trashView ? "In Trash — open Recruitment Details" : "Open Recruitment Details";
      return [trashView ? "" : view, link(label, recruitmentHref(own), "", "rom-row-btn rom-row-btn--edit")].filter(Boolean);
    }
    const confirm =
      own.classification === "legacy_unclassified" || own.classification === "former_recruitment"
        ? button("Confirm as General Page", `data-sp-classify="${esc(slug)}"`, "rom-row-btn rom-row-btn--primary")
        : "";
    if (!own.standaloneMutable) {
      const former = (own.formerRecruitmentIds || [])[0];
      return [
        trashView ? "" : view,
        history,
        former ? link(`Former Recruitment #${former}`, `/admin/recruitments?recruitment_id=${encodeURIComponent(former)}#canonicalPageLifecycle`) : "",
        confirm
      ].filter(Boolean);
    }
    if (trashView) {
      return [
        button("Restore", `data-sp-restore="${esc(slug)}"`, "rom-row-btn rom-row-btn--success"),
        history,
        button("Delete permanently", `data-sp-purge="${esc(slug)}"`, "rom-row-btn is-danger rom-row-btn--danger"),
        confirm
      ].filter(Boolean);
    }
    const live = [
      link("Edit in Generator", `/generator?slug=${s}`, 'title="Open in the Generator — Preview and Manual Publish happen there"', "rom-row-btn rom-row-btn--edit"),
      view,
      history
    ];
    if (generalLiveView()) live.push(button("Trash", `data-sp-trash="${esc(slug)}"`, "rom-row-btn is-danger rom-row-btn--danger"));
    live.push(confirm);
    return live.filter(Boolean);
  }

  function selectable(row) {
    return state.view === "live" && row.ownership && row.ownership.standaloneMutable === true;
  }

  function renderRows() {
    const host = byId("spRows");
    if (!host) return;
    const rows = state.rows;
    state.selected = new Set([...state.selected].filter((slug) => rows.some((r) => r.slug === slug && selectable(r))));
    if (!rows.length) {
      host.innerHTML = `<tr><td colspan="6" class="rom-empty admin-ds-empty">${
        generalTrashView() ? "No general pages in Trash." : "No pages match these filters."
      }</td></tr>`;
      renderBulkBar();
      return;
    }
    host.innerHTML = rows
      .map((row) => {
        const own = row.ownership || {};
        const can = selectable(row);
        const checked = state.selected.has(row.slug) ? " checked" : "";
        const status = String(row.status || "").toLowerCase();
        return `<tr data-slug="${esc(row.slug)}" class="${can ? "" : "rm-sp-row--locked"}">
          <td>${can ? `<input type="checkbox" class="sp-row-check" data-slug="${esc(row.slug)}" aria-label="Select ${esc(row.title || row.slug)}"${checked}>` : ""}</td>
          <td data-label="Page"><span class="rm-sp-title" title="${esc(row.title || "")}">${esc(row.title || row.slug)}</span><span class="rm-sp-slug">/${esc(row.slug)}</span><span class="rm-sp-meta">Page ID: ${esc(row.id)}${row.category ? ` · ${esc(row.category)}` : ""}</span></td>
          <td data-label="Ownership">${ownershipBadge(own)}</td>
          <td data-label="Listing status"><span class="admin-ds-badge admin-ds-badge--info rm-sp-status">${esc(STATUS_LABELS[status] || row.status || "—")}</span>${row.lastDate ? `<span class="rm-sp-meta">Last: ${esc(row.lastDate)}</span>` : ""}</td>
          <td data-label="Updated">${esc(when(row.content_updated_at || row.updated_at || row.created_at))}</td>
          <td data-label="Actions"><div class="ws-action-menu"><button type="button" class="ws-action-menu__toggle" aria-label="Page actions" aria-expanded="false">•••</button><div class="ws-action-menu__panel"><div class="rm-sp-actions">${rowActions(row).join("")}</div></div></div></td>
        </tr>`;
      })
      .join("");
    renderBulkBar();
  }

  function renderPagination() {
    const pages = Math.max(1, Math.ceil(state.total / PAGE_LIMIT));
    const label = byId("spPageLabel");
    if (label) label.textContent = `Page ${state.page} of ${pages} · ${state.total} page${state.total === 1 ? "" : "s"}`;
    const prev = byId("spPrev");
    const next = byId("spNext");
    if (prev) prev.disabled = state.page <= 1;
    if (next) next.disabled = state.page >= pages;
  }

  function renderBulkBar() {
    const bar = byId("spBulkBar");
    const count = state.selected.size;
    if (bar) bar.hidden = count === 0 || state.view !== "live";
    const label = byId("spSelectedCount");
    if (label) label.textContent = `${count} selected`;
    const all = byId("spSelectAll");
    if (all) {
      const candidates = state.rows.filter(selectable);
      all.disabled = state.view !== "live" || candidates.length === 0;
      all.checked = candidates.length > 0 && candidates.every((r) => state.selected.has(r.slug));
      all.indeterminate = count > 0 && !all.checked;
    }
  }

  function populateCategories(meta) {
    const sel = byId("spCategory");
    if (!sel || !meta || !Array.isArray(meta.categories)) return;
    const prev = state.filters.category;
    sel.innerHTML = `<option value="">All tags</option><option value="__notag">No tag</option>${meta.categories
      .map((c) => `<option value="${esc(c)}">${esc(c)}</option>`)
      .join("")}`;
    sel.value = ["", "__notag", ...meta.categories].includes(prev) ? prev : "";
  }

  async function load() {
    state.loaded = true;
    const host = byId("spRows");
    if (host) host.innerHTML = '<tr><td colspan="6" class="rom-empty admin-ds-loading">Loading…</td></tr>';
    syncPanelViewAttr();
    try {
      const url = generalTrashView() ? `/api/admin/trash?${listQuery()}` : `/api/admin/pages?${listQuery()}`;
      const body = await api(url);
      state.rows = Array.isArray(body.data) ? body.data : [];
      state.total = Number(body.pagination && body.pagination.total) || 0;
      if (!state.rows.length && state.page > 1 && state.total > 0) {
        state.page -= 1;
        return load();
      }
      if (!generalTrashView()) populateCategories(body.meta);
    } catch (err) {
      state.rows = [];
      state.total = 0;
      note(err.message || "Could not load pages.", true);
    }
    renderRows();
    renderPagination();
    window.AdminPageToolbar?.markUpdated?.();
  }

  /* --------------------------------- actions --------------------------------- */

  async function confirmAction(options, fallbackText) {
    if (window.AdminUI && typeof window.AdminUI.simpleConfirm === "function") return window.AdminUI.simpleConfirm(options);
    return window.confirm(fallbackText);
  }

  function refusalText(err) {
    const extra = err.recruitmentDetailHref ? " Open the recruitment's Details to manage this page." : "";
    return `${err.message || "Request failed"}${extra}`;
  }

  async function moveToTrash(slugs) {
    if (!generalLiveView()) return;
    const key = `trash:${slugs.slice().sort().join(",")}`;
    await runExclusive(key, async () => {
      const n = slugs.length;
      const ok = await confirmAction(
        {
          title: `Move ${n} general page${n === 1 ? "" : "s"} to Trash?`,
          warnText: "The public URL goes offline immediately. You can restore from General Pages → Trash.",
          details: slugs.slice(0, 5).map((s) => `/${s}`).join(", ") + (n > 5 ? ` (+${n - 5} more)` : ""),
          confirmLabel: n === 1 ? "Move to Trash" : `Move ${n} to Trash`,
          variant: "danger"
        },
        `Move ${n} page(s) to Trash?`
      );
      if (!ok) return;
      const failed = [];
      for (const slug of slugs) {
        try {
          await api(`/api/admin/pages/${encodeURIComponent(slug)}`, { method: "DELETE" });
        } catch (err) {
          failed.push(`/${slug}: ${refusalText(err)}`);
        }
      }
      state.selected.clear();
      await load();
      note(failed.length ? `Moved ${n - failed.length}/${n} to Trash. ${failed.join(" · ")}` : `Moved ${n} page(s) to Trash.`, failed.length > 0);
    });
  }

  async function restore(slug) {
    if (!generalTrashView()) return;
    await runExclusive(`restore:${slug}`, async () => {
      const ok = await confirmAction(
        {
          title: "Restore this page?",
          warnText: "",
          details: `/${slug} returns to the public site with the HTML it had when it was moved to Trash.`,
          confirmLabel: "Restore",
          variant: "safe"
        },
        `Restore /${slug}?`
      );
      if (!ok) return;
      let feedback = null;
      try {
        const body = await api(`/api/admin/pages/${encodeURIComponent(slug)}/restore`, { method: "PATCH", body: {} });
        const d = body.data || {};
        feedback = {
          text:
            d.htmlWritten === false
              ? `/${slug} was restored, but its HTML file could not be written — run HTML recovery.`
              : `/${slug} restored${d.htmlSource === "rebuilt_from_source_text" ? " (no stored HTML — rebuilt from its source text)" : " with its stored published HTML"}.`,
          isError: d.htmlWritten === false
        };
      } catch (err) {
        feedback = { text: refusalText(err), isError: true };
      }
      await load();
      if (feedback) note(feedback.text, feedback.isError);
    });
  }

  async function purge(slug) {
    if (!generalTrashView()) return;
    await runExclusive(`purge:${slug}`, async () => {
      const row = state.rows.find((item) => item.slug === slug) || {};
      const own = row.ownership || {};
      if (window.AdminDeleteGuide) {
        const guide = window.AdminDeleteGuide.buildStandaloneGuide({
          slug,
          title: row.title,
          pageId: row.id,
          inTrash: generalTrashView(),
          managedByRecruitment: own.managedIn === "recruitment",
          recruitmentId: own.recruitmentId
        });
        const choice = await window.AdminDeleteGuide.open(guide);
        if (choice === "trash_first") {
          await moveToTrash([slug]);
          return;
        }
        if (choice !== "permanent_delete" || !guide.allowed) return;
      }
      const confirmed =
        window.AdminUI && typeof window.AdminUI.typedConfirm === "function"
          ? await window.AdminUI.typedConfirm({
              title: "Delete permanently",
              warnText: "Permanent action — the page row cannot be recovered. A snapshot is stored as a page version, then the audit row, then the page. Recruitment pages are refused.",
              details: `/${slug} must already be in Trash and classified as a general page. Page versions and audit logs are kept.`,
              confirmLabel: "Delete permanently"
            })
          : window.confirm(`Permanently delete /${slug}?`);
      if (!confirmed) return;
      let feedback = null;
      try {
        await api(`/api/admin/pages/${encodeURIComponent(slug)}/permanent`, { method: "DELETE" });
        feedback = { text: `/${slug} was deleted permanently.`, isError: false };
      } catch (err) {
        if (window.AdminDeleteGuide && (Array.isArray(err.blockers) || err.recommendedAction)) {
          const choice = await window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildStandaloneGuide({
            slug,
            title: row.title,
            pageId: row.id,
            recruitmentId: own.recruitmentId,
            blockers: err.blockers || [],
            recommendedAction: err.recommendedAction
          }));
          if (choice === "trash_first") {
            await moveToTrash([slug]);
            return;
          }
          feedback = null;
        } else {
          feedback = { text: refusalText(err), isError: true };
        }
      }
      await load();
      if (feedback) note(feedback.text, feedback.isError);
    });
  }

  async function regenerate(slugs) {
    const n = slugs.length;
    const ok = await confirmAction(
      {
        title: `Regenerate HTML for ${n} general page${n === 1 ? "" : "s"}?`,
        warnText: "Live pages are rewritten immediately. The replaced HTML is kept as a page version first.",
        details: `Rebuilds the public HTML of ${slugs.slice(0, 4).map((s) => `/${s}`).join(", ")}${n > 4 ? ` (+${n - 4} more)` : ""} from each page's stored source text. Recruitment pages are never regenerated here.`,
        confirmLabel: `Regenerate ${n}`
      },
      `Regenerate ${n} page(s)?`
    );
    if (!ok) return;
    let feedback = null;
    try {
      const body = await api("/api/admin/pages/bulk-regenerate", { method: "POST", body: { slugs, confirm: true } });
      const summary = (body.data && body.data.summary) || {};
      const failed = ((body.data && body.data.results) || []).filter((r) => r && r.status !== "ok");
      feedback = {
        text: failed.length
          ? `Regenerated ${summary.ok || 0}/${summary.requested || n}. Not regenerated: ${failed
              .slice(0, 5)
              .map((r) => `/${r.slug} (${REGENERATE_REASONS[r.reason] || r.reason || "failed"})`)
              .join(", ")}`
          : `Regenerated ${summary.ok || 0}/${summary.requested || n}.`,
        isError: failed.length > 0
      };
    } catch (err) {
      feedback = { text: refusalText(err), isError: true };
    }
    state.selected.clear();
    await load();
    if (feedback) note(feedback.text, feedback.isError);
  }

  async function confirmStandalone(slug) {
    await runExclusive(`classify:${slug}`, async () => {
      const row = state.rows.find((r) => r.slug === slug);
      const own = (row && row.ownership) || {};
      const history = (own.formerRecruitmentIds || []).length ? ` It has history with recruitment #${own.formerRecruitmentIds.join(", #")}.` : "";
      let reason = null;
      if (window.AdminUI && typeof window.AdminUI.reasonConfirm === "function") {
        reason = await window.AdminUI.reasonConfirm({
          title: "Confirm as General Page",
          details: `/${slug} will be treated as a General Page (not part of any recruitment).${history}`,
          warnText: "This decision is recorded with your account and can affect ownership filters.",
          minLength: 10,
          inputLabel: "Reason (10+ characters — kept in the audit log)",
          inputPlaceholder: "Why is this page confirmed as standalone?",
          confirmLabel: "Confirm as General Page",
          variant: "default"
        });
      } else {
        reason = window.prompt(
          `Confirm /${slug} as a General Page (not part of any recruitment)?${history}\nType the reason (10+ characters). It is recorded with your account.`
        );
      }
      if (!reason) return;
      if (String(reason).trim().length < 10) {
        note("A reason of at least 10 characters is required.", true);
        return;
      }
      let feedback = null;
      try {
        await api(`/api/admin/pages/${encodeURIComponent(slug)}/classification`, {
          method: "POST",
          body: { classification: "standalone", reason: String(reason).trim(), confirm: true }
        });
        feedback = { text: `/${slug} is confirmed as a General Page.`, isError: false };
      } catch (err) {
        feedback = { text: refusalText(err), isError: true };
      }
      await load();
      if (feedback) note(feedback.text, feedback.isError);
    });
  }

  async function showHistory(slug) {
    await runExclusive(`history:${slug}`, async () => {
      const host = byId("spHistory");
      if (!host) return;
      host.hidden = false;
      host.innerHTML = "<p>Loading…</p>";
      host.scrollIntoView({ block: "nearest", behavior: "smooth" });
      try {
        const body = await api(`/api/admin/pages/${encodeURIComponent(slug)}/versions`);
        const d = body.data || {};
        if (!d.storeReady) {
          host.innerHTML = `<h3>History of /${esc(slug)}</h3><p class="rom-validation is-warn">Page version history needs db/migrations/2026-11-04-recruitment-unified-publish.sql.</p>`;
          return;
        }
        const rows = (d.versions || [])
          .map(
            (v) =>
              `<tr><td>v${esc(v.versionNo)} (#${esc(v.id)})</td><td>${esc(String(v.snapshotReason || "").replace(/_/g, " "))}</td><td>${esc(when(v.createdAt))}${v.actor ? ` · ${esc(v.actor)}` : ""}</td><td><code>${esc(String(v.contentSha256 || "").slice(0, 12))}</code></td><td>${
                d.page && !d.page.deleted ? button("Compare with live", `data-sp-compare="${esc(v.id)}"`) : ""
              }</td></tr>`
          )
          .join("");
        host.innerHTML = `
        <h3>History of /${esc(slug)} <button type="button" class="rom-row-btn rom-row-btn--edit" data-sp-history-close>Close</button></h3>
        <p class="rom-overview-meta">Page versions and the audit row are protected. They are not deleted. <button type="button" class="rom-row-btn rom-row-btn--edit" data-history-rules="page_version" data-history-parent="/${esc(slug)}">Why delete is blocked</button></p>
        <div class="rom-table-wrap"><table class="rom-table"><thead><tr><th>Version</th><th>Reason</th><th>Replaced</th><th>Hash</th><th></th></tr></thead><tbody>${
          rows || '<tr><td colspan="5">No earlier versions</td></tr>'
        }</tbody></table></div>
        <div id="spCompare"></div>`;
      } catch (err) {
        host.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
        note(refusalText(err), true);
      }
    });
  }

  async function compare(versionId) {
    const host = byId("spCompare");
    if (!host) return;
    host.innerHTML = "<p>Comparing…</p>";
    try {
      const body = await api(`/api/admin/page-versions/${encodeURIComponent(versionId)}/compare?against=current`);
      const c = body.data || {};
      const lines = Array.isArray(c.lines)
        ? c.lines
            .filter((l) => l.op !== "same")
            .slice(0, 400)
            .map((l) => `<div class="rup-diff rup-diff--${esc(l.op)}">${l.op === "added" ? "+" : "−"} ${esc(l.text)}</div>`)
            .join("")
        : "<p>Too long for a line comparison.</p>";
      host.innerHTML = `<h4>${esc(c.base && c.base.label)} → ${esc(c.target && c.target.label)} ${c.identical ? "(identical)" : ""}</h4><div class="rup-diff-box">${
        lines || "<p>No line differences.</p>"
      }</div>`;
    } catch (err) {
      host.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
    }
  }

  /* ---------------------------- general page drafts ---------------------------- */

  function isUnpublishedGeneralDraft(row) {
    if (!row || String(row.status || "").toLowerCase() === "published") return false;
    return row.recruitmentId == null && row.recruitment_id == null;
  }

  function generalDraftOpenHref(row) {
    const reviewNum = Number(row && row.reviewId);
    const review = Number.isInteger(reviewNum) && reviewNum > 0 ? `&reviewId=${encodeURIComponent(reviewNum)}` : "";
    return `/generator?draftId=${encodeURIComponent(row.id)}${review}`;
  }

  function renderGeneralDrafts() {
    const host = byId("gpDraftRows");
    if (!host) return;
    const rows = state.generalDrafts;
    if (!rows.length) {
      host.innerHTML = '<tr><td colspan="3" class="rom-empty">No unpublished General Page drafts.</td></tr>';
      return;
    }
    host.innerHTML = rows
      .map((row) => {
        const id = esc(row.id);
        const updated = when(row.updated_at || row.updatedAt || row.created_at || row.createdAt);
        return `<tr data-draft-id="${id}">
          <td><span class="rm-sp-title">${esc(row.title || "Untitled")}</span><span class="rm-sp-meta">Draft ID: ${id}</span></td>
          <td>${esc(updated)}</td>
          <td><div class="rm-sp-actions">
            ${link("Open in Generator", generalDraftOpenHref(row), "", "rom-row-btn rom-row-btn--edit")}
            ${link("Preview", `${generalDraftOpenHref(row)}&preview=1`, "", "rom-row-btn")}
            ${link("Publish", `${generalDraftOpenHref(row)}#manual-publish`, "", "rom-row-btn rom-row-btn--primary")}
            ${button("Delete", `data-gp-delete="${id}"`, "rom-row-btn is-danger rom-row-btn--danger")}
          </div></td>
        </tr>`;
      })
      .join("");
  }

  async function loadGeneralDrafts() {
    state.draftsLoaded = true;
    const host = byId("gpDraftRows");
    if (host) host.innerHTML = '<tr><td colspan="3" class="rom-empty">Loading…</td></tr>';
    try {
      const body = await api("/api/admin/generator-drafts");
      const data = body.data || {};
      const drafts = Array.isArray(data.drafts) ? data.drafts : [];
      state.generalDrafts = drafts.filter(isUnpublishedGeneralDraft);
    } catch (err) {
      state.generalDrafts = [];
      const el = byId("gpMessage");
      if (el) {
        el.hidden = false;
        el.textContent = err.message || "Could not load drafts.";
        el.classList.add("is-error");
      }
    }
    renderGeneralDrafts();
  }

  async function deleteGeneralDraft(id) {
    await runExclusive(`gp-delete:${id}`, async () => {
      const row = state.generalDrafts.find((item) => String(item.id) === String(id)) || { id, title: "Untitled" };
      const ok = await confirmAction(
        {
          title: "Delete this unpublished General Page draft?",
          warnText: "The draft record is removed. Published pages, recruitment drafts, and public URLs are not changed.",
          details: `${row.title || "Untitled"} (Draft ID: ${id})`,
          confirmLabel: "Delete",
          variant: "danger"
        },
        `Delete draft #${id}?`
      );
      if (!ok) return;
      let feedback = null;
      try {
        await api(`/api/admin/generator-drafts/${encodeURIComponent(id)}`, { method: "DELETE" });
        feedback = { text: `Draft #${id} deleted.`, isError: false };
      } catch (err) {
        feedback = { text: err.message || "Could not delete draft.", isError: true };
      }
      await loadGeneralDrafts();
      if (feedback) {
        const el = byId("gpMessage");
        if (el) {
          el.hidden = false;
          el.textContent = feedback.text;
          el.classList.toggle("is-error", feedback.isError);
        }
      }
    });
  }

  function openAllRecruitments() {
    const ops = window.AdminRecruitmentOperations;
    if (ops && typeof ops.closeRecruitmentDetail === "function" && ops.getUiMode && ops.getUiMode() !== "list") {
      ops.closeRecruitmentDetail({ replaceUrl: true });
    }
    document.body.dataset.rmPagesAll = "";
    setSection("recruitments");
  }

  function startNewRecruitment() {
    const ops = window.AdminRecruitmentOperations;
    if (ops && typeof ops.closeRecruitmentDetail === "function" && ops.getUiMode && ops.getUiMode() !== "list") {
      ops.closeRecruitmentDetail({ replaceUrl: true });
    }
    document.body.dataset.rmPagesAll = "";
    if (setSection("recruitments", { updateUrl: false }) === false) return;
    if (ops && typeof ops.newRecruitment === "function") ops.newRecruitment();
    else byId("newRecruitmentBtn")?.click();
    syncSidebar();
  }

  function openRecruitmentDetails() {
    document.body.dataset.rmPagesAll = "";
    setSection("recruitments");
    const ops = window.AdminRecruitmentOperations;
    const mode = ops && ops.getUiMode ? ops.getUiMode() : document.body.dataset.romMode || "list";
    if (mode === "list") {
      const el = byId("operationsMessage");
      if (el) {
        el.hidden = false;
        el.textContent = "Open a recruitment from All Recruitments to see its details.";
      }
    }
  }

  function showGeneralPages() {
    state.generalView = "pages";
    state.view = "live";
    state.page = 1;
    document.body.dataset.rmPagesAll = "";
    if (setSection("general") === false) return;
    load();
  }

  function showGeneralTrash() {
    state.generalView = "pages";
    state.view = "trash";
    state.page = 1;
    state.selected.clear();
    document.body.dataset.rmPagesAll = "";
    syncPanelViewAttr();
    if (setSection("general") === false) return;
    load();
  }

  function showGeneralDrafts() {
    state.generalView = "drafts";
    state.view = "live";
    document.body.dataset.rmPagesAll = "";
    if (setSection("general") === false) return;
    loadGeneralDrafts();
  }

  function showPublished(view, { allPages = false } = {}) {
    state.generalView = "pages";
    state.view = "live";
    state.page = 1;
    state.selected.clear();
    if (allPages) {
      state.filters.scope = "all";
      document.body.dataset.rmPagesAll = "1";
      writeFiltersToForm();
    } else {
      document.body.dataset.rmPagesAll = "";
    }
    syncViewTabs();
    syncPanelViewAttr();
    if (setSection("standalone", { updateUrl: false }) === false) return;
    syncUrl();
    load();
  }

  /* ---------------------------------- wiring ---------------------------------- */

  function readFiltersFromForm() {
    state.filters.q = String((byId("spSearch") || {}).value || "").trim();
    state.filters.scope = SCOPES.includes((byId("spScope") || {}).value) ? byId("spScope").value : DEFAULT_SCOPE;
    state.filters.category = String((byId("spCategory") || {}).value || "");
    state.filters.status = String((byId("spStatus") || {}).value || "");
    state.filters.expiry = String((byId("spExpiry") || {}).value || "");
    state.filters.sort = (byId("spSort") || {}).value === "asc" ? "asc" : "desc";
  }

  function writeFiltersToForm() {
    const set = (id, value) => {
      const el = byId(id);
      if (el) el.value = value;
    };
    set("spSearch", state.filters.q);
    set("spScope", state.filters.scope);
    set("spStatus", state.filters.status);
    set("spExpiry", state.filters.expiry);
    set("spSort", state.filters.sort);
  }

  function setView(view) {
    if (currentSection() === "general") {
      if (view === "trash") showGeneralTrash();
      else showGeneralPages();
      return;
    }
    showPublished("live");
  }

  document.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const nav = t.closest("[data-rm-nav]");
    if (nav) {
      const name = nav.getAttribute("data-rm-nav");
      if (name === "recruitments-all") openAllRecruitments();
      else if (name === "recruitment-new") startNewRecruitment();
      else if (name === "recruitment-detail") openRecruitmentDetails();
      else if (name === "general-all") showGeneralPages();
      else if (name === "general-drafts") showGeneralDrafts();
      else if (name === "general-trash") showGeneralTrash();
      else if (name === "published-all") showPublished("live", { allPages: true });
      return;
    }
    const sectionTab = t.closest("[data-rm-section-tab]");
    if (sectionTab && !sectionTab.hasAttribute("data-sp-view") && !sectionTab.hasAttribute("data-rm-nav")) {
      const tab = sectionTab.getAttribute("data-rm-section-tab");
      if (tab === "general") showGeneralPages();
      else if (tab === "standalone") showPublished("live");
      else openAllRecruitments();
      return;
    }
    // Only the Live/Trash tab buttons — not the section panel (which uses data-sp-current-view).
    const viewTab = t.closest(VIEW_TAB_SEL);
    if (viewTab) {
      setView(viewTab.getAttribute("data-sp-view"));
      return;
    }
    const attr = (name) => (t.closest(`[${name}]`) || null)?.getAttribute(name);
    if (attr("data-gp-delete")) deleteGeneralDraft(attr("data-gp-delete"));
    else if (attr("data-sp-trash")) moveToTrash([attr("data-sp-trash")]);
    else if (attr("data-sp-restore")) restore(attr("data-sp-restore"));
    else if (attr("data-sp-purge")) purge(attr("data-sp-purge"));
    else if (attr("data-sp-classify")) confirmStandalone(attr("data-sp-classify"));
    else if (attr("data-sp-history")) showHistory(attr("data-sp-history"));
    else if (attr("data-history-rules") && window.AdminDeleteGuide) {
      const parent = attr("data-history-parent") || "The published page";
      window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildHistoryGuide({
        kind: "page_version",
        parentLabel: parent,
        title: parent.indexOf("/") === 0 ? `History of ${parent}` : "Published version history"
      }));
    }
    else if (attr("data-sp-compare")) compare(attr("data-sp-compare"));
    else if (t.closest("[data-sp-history-close]")) {
      const host = byId("spHistory");
      if (host) {
        host.hidden = true;
        host.innerHTML = "";
      }
    }
  });

  document.addEventListener("change", (e) => {
    const t = e.target;
    if (!(t instanceof HTMLInputElement)) return;
    if (t.classList.contains("sp-row-check")) {
      const slug = t.getAttribute("data-slug");
      if (t.checked) state.selected.add(slug);
      else state.selected.delete(slug);
      renderBulkBar();
    } else if (t.id === "spSelectAll") {
      state.rows.filter(selectable).forEach((r) => (t.checked ? state.selected.add(r.slug) : state.selected.delete(r.slug)));
      renderRows();
    }
  });

  byId("spFilters")?.addEventListener("submit", (e) => {
    e.preventDefault();
    readFiltersFromForm();
    state.page = 1;
    document.body.dataset.rmPagesAll = "";
    showPublished("live");
  });
  byId("spClearBtn")?.addEventListener("click", () => {
    state.filters = { q: "", scope: DEFAULT_SCOPE, category: "", status: "", expiry: "", sort: "desc" };
    writeFiltersToForm();
    const cat = byId("spCategory");
    if (cat) cat.value = "";
    state.page = 1;
    syncUrl();
    load();
  });
  byId("spPrev")?.addEventListener("click", () => {
    if (state.page > 1) {
      state.page -= 1;
      load();
    }
  });
  byId("spNext")?.addEventListener("click", () => {
    if (state.page * PAGE_LIMIT < state.total) {
      state.page += 1;
      load();
    }
  });
  byId("spBulkTrash")?.addEventListener("click", () => moveToTrash([...state.selected]));
  byId("spBulkRegenerate")?.addEventListener("click", () => regenerate([...state.selected]));
  byId("spBulkClear")?.addEventListener("click", () => {
    state.selected.clear();
    renderRows();
  });
  byId("spBulkExport")?.addEventListener("click", () => {
    const slugs = [...state.selected];
    const blob = new Blob([slugs.join("\n")], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "standalone-page-slugs.txt";
    a.click();
    URL.revokeObjectURL(a.href);
  });

  (function init() {
    const params = new URLSearchParams(window.location.search);
    const here = routeKind();
    const sectionParam = String(params.get("section") || "");
    const wantsRecruitment = params.get("recruitment_id") || params.get("id") || params.get("mode");
    if (here === "recruitments" && !wantsRecruitment && (sectionParam === "general" || sectionParam === "standalone" || sectionParam === "published")) {
      if (sectionParam === "general") {
        navigateTo(params.get("view") === "drafts" ? "/admin/general-pages?view=drafts" : "/admin/general-pages");
      } else if (params.get("view") === "trash") {
        navigateTo(generalTrashHref());
      } else {
        params.delete("section");
        if (params.get("view") === "live" || params.get("view") === "trash") params.delete("view");
        const qs = params.toString();
        navigateTo(`/admin/published-pages${qs ? `?${qs}` : ""}`);
      }
      return;
    }
    const scope = params.get("scope");
    if (scope && SCOPES.includes(scope)) state.filters.scope = scope;
    for (const key of ["q", "status", "expiry", "category"]) if (params.get(key)) state.filters[key] = String(params.get(key)).trim();
    state.filters.status = state.filters.status.toLowerCase();
    if (!["", "closing_soon", "expired", "no_last_date"].includes(state.filters.expiry)) state.filters.expiry = "";
    const viewParam = params.get("view");
    if (here === "standalone" && viewParam === "trash") {
      navigateTo(generalTrashHref());
      return;
    }
    if (here === "general") {
      state.generalView = viewParam === "drafts" ? "drafts" : "pages";
      state.view = viewParam === "trash" ? "trash" : "live";
    } else if (here === "standalone") {
      state.view = "live";
      if (viewParam === "all") document.body.dataset.rmPagesAll = "1";
    }
    syncViewTabs();
    syncPanelViewAttr();
    writeFiltersToForm();
    setSection(here, { updateUrl: false });
  })();

  window.AdminStandalonePages = { setSection, reload: load, syncNav: syncSidebar };
})();
