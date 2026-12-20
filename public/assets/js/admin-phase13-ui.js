/**
 * Phase 13 — Admin workspace presentation helpers.
 * KPI hydration, contextual action menus, ACC navigation, and listing chrome.
 * Uses existing APIs only. Does not publish, scan, delete, or change automation.
 */
(function () {
  "use strict";

  if (window.AdminPhase13) return;

  const ACC_PAGES = [
    { id: "overview", href: "/admin/automation-control-center", label: "Overview", icon: "layout-dashboard", group: "Operate" },
    { id: "flow-status", href: "/admin/automation-control-center/flow-status", label: "Flow Status", icon: "git-branch", group: "Operate" },
    { id: "pipeline", href: "/admin/automation-control-center/pipeline", label: "Pipeline", icon: "layers", group: "Operate" },
    { id: "health", href: "/admin/automation-control-center/health", label: "Health", icon: "heart-pulse", group: "Operate" },
    { id: "bot-health", href: "/admin/automation-control-center/bot-health", label: "Bot Health", icon: "bot", group: "Operate" },
    { id: "gemini-api", href: "/admin/automation-control-center/gemini-api", label: "Gemini API", icon: "sparkles", group: "AI" },
    { id: "openai-draft", href: "/admin/automation-control-center/openai-draft", label: "OpenAI Draft", icon: "file-text", group: "AI" },
    { id: "controls", href: "/admin/automation-control-center/controls", label: "Controls", icon: "settings", group: "Control" },
    { id: "advanced", href: "/admin/automation-control-center/advanced", label: "Advanced", icon: "sliders", group: "Control" },
    { id: "queue", href: "/admin/automation-control-center/queue", label: "Queue", icon: "inbox", group: "Records" },
    { id: "logs", href: "/admin/automation-control-center/logs", label: "Logs", icon: "scroll-text", group: "Records" },
    { id: "insights", href: "/admin/automation-control-center/insights", label: "Insights", icon: "activity", group: "Records" },
    { id: "recruitments", href: "/admin/automation-control-center/recruitments", label: "Recruitments", icon: "briefcase", group: "Records" },
    { id: "reviews", href: "/admin/automation-control-center/reviews", label: "Reviews", icon: "clipboard-check", group: "Records" },
    { id: "drafts", href: "/admin/automation-control-center/drafts", label: "Drafts", icon: "files", group: "Records" }
  ];

  function icon(name) {
    if (window.AdminIcons && typeof window.AdminIcons.svg === "function") {
      return window.AdminIcons.svg(name, { size: 16 });
    }
    return "";
  }

  function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value == null || value === "" ? "—" : String(value);
  }

  async function getJson(url) {
    if (typeof window.adminSafeFetch === "function") {
      const body = await window.adminSafeFetch(url, { credentials: "same-origin", quiet: true });
      if (!body || body.__httpError) return null;
      return body;
    }
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) return null;
    return res.json();
  }

  function kpiCard(opts) {
    return `<article class="ws-kpi ${opts.tone || ""}">
      <span class="ws-kpi__label"><span class="ws-kpi__icon" aria-hidden="true">${icon(opts.icon || "circle-dot")}</span>${opts.label}</span>
      <strong id="${opts.id}">—</strong>
      ${opts.hint ? `<span class="ws-kpi__hint">${opts.hint}</span>` : ""}
    </article>`;
  }

  function ensureHost(selector, html, before) {
    if (document.querySelector(selector)) return document.querySelector(selector);
    const wrap = document.createElement("div");
    wrap.innerHTML = html;
    const node = wrap.firstElementChild;
    if (before && before.parentNode) before.parentNode.insertBefore(node, before);
    return node;
  }

  const MENU_GAP = 6;
  const MENU_PAD = 8;
  let openMenu = null;

  function menuPanel(menu) {
    if (!menu) return null;
    return menu._wsPanel || menu.querySelector(".ws-action-menu__panel");
  }

  function menuToggle(menu) {
    return menu ? menu.querySelector(".ws-action-menu__toggle") : null;
  }

  function restorePanel(menu) {
    const panel = menuPanel(menu);
    if (!panel) return;
    panel.classList.remove("is-open", "is-dropup");
    panel.style.top = "";
    panel.style.left = "";
    panel.style.right = "";
    panel.style.maxHeight = "";
    panel.style.visibility = "";
    if (panel.parentNode !== menu) menu.appendChild(panel);
  }

  function closeMenu(menu) {
    if (!menu) return;
    restorePanel(menu);
    menu.classList.remove("is-open");
    const toggle = menuToggle(menu);
    if (toggle) toggle.setAttribute("aria-expanded", "false");
    if (openMenu === menu) openMenu = null;
  }

  function closeMenus(except) {
    document.querySelectorAll(".ws-action-menu.is-open").forEach((menu) => {
      if (menu !== except) closeMenu(menu);
    });
    document.querySelectorAll("body > .ws-action-menu__panel").forEach((panel) => {
      const owner = panel._wsMenu;
      if (!owner || !owner.isConnected || owner === except) {
        if (!owner || !owner.isConnected) panel.remove();
        return;
      }
      if (owner !== except) closeMenu(owner);
    });
    if (!except) openMenu = null;
  }

  function positionMenu(menu) {
    const toggle = menuToggle(menu);
    const panel = menuPanel(menu);
    if (!toggle || !panel) return;
    const rect = toggle.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    panel.style.visibility = "hidden";
    panel.style.display = "flex";
    panel.style.maxHeight = `${Math.max(120, vh - MENU_PAD * 2)}px`;
    const pw = Math.min(panel.offsetWidth || 196, vw - MENU_PAD * 2);
    const ph = Math.min(panel.offsetHeight || 0, vh - MENU_PAD * 2);
    const spaceBelow = vh - rect.bottom - MENU_GAP - MENU_PAD;
    const spaceAbove = rect.top - MENU_GAP - MENU_PAD;
    const openUp = spaceBelow < ph && spaceAbove > spaceBelow;
    let top = openUp ? rect.top - MENU_GAP - ph : rect.bottom + MENU_GAP;
    top = Math.max(MENU_PAD, Math.min(top, vh - MENU_PAD - ph));
    let left = rect.right - pw;
    if (left < MENU_PAD) left = MENU_PAD;
    if (left + pw > vw - MENU_PAD) left = Math.max(MENU_PAD, vw - MENU_PAD - pw);
    panel.style.top = `${Math.round(top)}px`;
    panel.style.left = `${Math.round(left)}px`;
    panel.style.right = "auto";
    panel.style.visibility = "visible";
    panel.classList.toggle("is-dropup", openUp);
  }

  function openActionMenu(menu) {
    const toggle = menuToggle(menu);
    const panel = menuPanel(menu);
    if (!toggle || !panel) return;
    closeMenus(menu);
    menu._wsPanel = panel;
    panel._wsMenu = menu;
    document.body.appendChild(panel);
    menu.classList.add("is-open");
    panel.classList.add("is-open");
    toggle.setAttribute("aria-expanded", "true");
    openMenu = menu;
    positionMenu(menu);
  }

  function onMenuViewportChange() {
    if (!openMenu || !openMenu.isConnected) {
      closeMenus();
      return;
    }
    const toggle = menuToggle(openMenu);
    if (!toggle) {
      closeMenus();
      return;
    }
    const rect = toggle.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
      closeMenus();
      return;
    }
    positionMenu(openMenu);
  }

  function bindActionMenus(root) {
    (root || document).querySelectorAll(".ws-action-menu__toggle").forEach((btn) => {
      if (btn.dataset.wsBound === "1") return;
      btn.dataset.wsBound = "1";
      btn.setAttribute("aria-haspopup", "true");
      btn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const menu = btn.closest(".ws-action-menu");
        if (!menu) return;
        if (menu.classList.contains("is-open")) closeMenu(menu);
        else openActionMenu(menu);
      });
    });
    (root || document).querySelectorAll(".ws-action-menu").forEach((menu) => {
      const panel = menu.querySelector(".ws-action-menu__panel");
      if (panel) {
        menu._wsPanel = panel;
        panel._wsMenu = menu;
      }
      const host = (panel || menu).querySelector(".rm-sp-actions");
      if (host) host.dataset.wsMenu = "1";
    });
  }

  function wrapActionMenus(root) {
    (root || document).querySelectorAll(".rm-sp-actions").forEach((host) => {
      if (host.closest(".ws-action-menu") || host.closest(".ws-action-menu__panel") || host.dataset.wsMenu === "1") return;
      host.dataset.wsMenu = "1";
      const menu = document.createElement("div");
      menu.className = "ws-action-menu";
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "ws-action-menu__toggle";
      toggle.setAttribute("aria-label", "Page actions");
      toggle.setAttribute("aria-expanded", "false");
      toggle.innerHTML = icon("more-horizontal") || "•••";
      const panel = document.createElement("div");
      panel.className = "ws-action-menu__panel";
      host.parentNode.insertBefore(menu, host);
      menu.append(toggle, panel);
      panel.appendChild(host);
      menu._wsPanel = panel;
      panel._wsMenu = menu;
    });
    bindActionMenus(root);
  }

  function enhanceAccNav() {
    const page = document.body.getAttribute("data-acc-page");
    if (!page) return;
    let nav = document.querySelector("[data-acc-switcher]");
    const main = document.querySelector(".acc-main");
    if (!nav && main) {
      nav = document.createElement("nav");
      nav.className = "acc-switcher acc-switcher--ops";
      nav.setAttribute("aria-label", "Automation Control Center sections");
      nav.setAttribute("data-acc-switcher", "");
      const head = main.querySelector(".acc-workspace-head");
      if (head) head.insertAdjacentElement("afterend", nav);
      else main.insertBefore(nav, main.firstChild);
    }
    if (!nav) return;
    nav.classList.add("acc-switcher--ops", "acc-switcher--phase15");
    let menu = nav.querySelector("#accSwitcherMenu") || nav.querySelector(".acc-switcher__menu");
    if (!menu) {
      menu = document.createElement("div");
      menu.className = "acc-switcher__menu";
      menu.id = "accSwitcherMenu";
      nav.appendChild(menu);
    }
    menu.hidden = false;
    const groups = [];
    ACC_PAGES.forEach((item) => {
      const last = groups[groups.length - 1];
      if (!last || last.name !== item.group) groups.push({ name: item.group, items: [item] });
      else last.items.push(item);
    });
    menu.innerHTML = groups
      .map((group) => {
        const links = group.items
          .map((item) => {
            const active = item.id === page || (page === "overview" && item.id === "overview");
            return `<a class="acc-switcher__option${active ? " is-active" : ""}" href="${item.href}"${
              active ? ' aria-current="page"' : ""
            }>${icon(item.icon)}<span>${item.label}</span></a>`;
          })
          .join("");
        return `<div class="acc-switcher__group" data-acc-group="${group.name}"><span class="acc-switcher__group-label">${group.name}</span>${links}</div>`;
      })
      .join("");
  }

  async function hydrateRecruitmentKpis() {
    const host = document.getElementById("wsRecruitmentKpis");
    if (!host) return;
    const readTotal = async (query) => {
      const body = await getJson(`/api/admin/recruitments?page=1&limit=1${query}`);
      return Number(body && body.pagination && body.pagination.total) || 0;
    };
    try {
      const [total, upcoming, closed, open, examScheduled, postExam, results] = await Promise.all([
        readTotal(""),
        readTotal("&lifecycle_state=announced"),
        readTotal("&lifecycle_state=closed"),
        readTotal("&lifecycle_state=open"),
        readTotal("&lifecycle_state=exam_scheduled"),
        readTotal("&lifecycle_state=post_exam"),
        readTotal("&lifecycle_state=results")
      ]);
      setText("wsKpiActive", open + examScheduled + postExam + results);
      setText("wsKpiUpcoming", upcoming);
      setText("wsKpiClosed", closed);
      const rows = document.querySelectorAll("#recruitmentRows tr[data-id]");
      let drafts = 0;
      rows.forEach((row) => {
        if (row.querySelector(".rom-public-title--none")) drafts += 1;
      });
      setText("wsKpiDraft", rows.length ? drafts : 0);
      const hint = document.getElementById("wsKpiDraftHint");
      if (hint) hint.textContent = rows.length ? "Unpublished in this list" : "No unpublished rows in this list";
      setText("wsKpiTotalHint", `${total} recruitment${total === 1 ? "" : "s"}`);
    } catch (_) {
      ["wsKpiActive", "wsKpiUpcoming", "wsKpiClosed", "wsKpiDraft"].forEach((id) => setText(id, "—"));
    }
  }

  async function hydratePublishedKpis() {
    if (!document.getElementById("wsPublishedKpis")) return;
    try {
      const [live, trash] = await Promise.all([
        getJson("/api/admin/pages?page=1&limit=1"),
        getJson("/api/admin/trash?page=1&limit=1")
      ]);
      const liveTotal = Number(live && live.pagination && live.pagination.total) || 0;
      const trashTotal = Number(trash && trash.pagination && trash.pagination.total) || 0;
      setText("wsKpiLive", liveTotal);
      setText("wsKpiTrash", trashTotal);
      setText("wsKpiRecruitmentPages", liveTotal);
      setText("wsKpiUpdated", trashTotal + liveTotal);
    } catch (_) {
      ["wsKpiLive", "wsKpiTrash", "wsKpiRecruitmentPages", "wsKpiUpdated"].forEach((id) => setText(id, "—"));
    }
  }

  async function hydrateReviewKpis() {
    if (!document.getElementById("wsReviewKpis")) return;
    const readTotal = async (status) => {
      const body = await getJson(`/api/admin/recruitment-review-queue?page=1&limit=1&status=${encodeURIComponent(status)}`);
      return Number(body && body.pagination && body.pagination.total) || 0;
    };
    try {
      const [pending, matched, unmatched, duplicate] = await Promise.all([
        readTotal("pending"),
        readTotal("link_existing"),
        readTotal("needs_matching"),
        readTotal("duplicate")
      ]);
      setText("wsKpiPending", pending);
      setText("wsKpiMatched", matched);
      setText("wsKpiUnmatched", unmatched);
      setText("wsKpiDuplicate", duplicate);
    } catch (_) {
      ["wsKpiPending", "wsKpiMatched", "wsKpiUnmatched", "wsKpiDuplicate"].forEach((id) => setText(id, "—"));
    }
  }

  function mountRecruitmentKpis() {
    const section = document.getElementById("rmRecruitmentsSection");
    if (!section || document.getElementById("wsRecruitmentKpis")) return;
    const grid = document.createElement("div");
    grid.id = "wsRecruitmentKpis";
    grid.className = "ws-kpi-grid";
    grid.setAttribute("aria-label", "Recruitment summary");
    grid.innerHTML = [
      kpiCard({ id: "wsKpiActive", label: "Active", icon: "check-circle", tone: "ws-kpi--active" }),
      kpiCard({ id: "wsKpiUpcoming", label: "Upcoming", icon: "calendar", tone: "ws-kpi--upcoming" }),
      kpiCard({ id: "wsKpiClosed", label: "Closed", icon: "pause", tone: "ws-kpi--closed" }),
      kpiCard({ id: "wsKpiDraft", label: "Draft", icon: "file-text", tone: "ws-kpi--draft", hint: "Unpublished in this list" })
    ].join("");
    const hint = grid.querySelector(".ws-kpi--draft .ws-kpi__hint");
    if (hint) hint.id = "wsKpiDraftHint";
    section.insertBefore(grid, section.firstChild);
  }

  function mountPublishedKpis() {
    const section = document.getElementById("standalonePagesSection");
    if (!section || document.getElementById("wsPublishedKpis")) return;
    const grid = document.createElement("div");
    grid.id = "wsPublishedKpis";
    grid.className = "ws-kpi-grid";
    grid.setAttribute("aria-label", "Publishing summary");
    grid.innerHTML = [
      kpiCard({ id: "wsKpiLive", label: "Live pages", icon: "newspaper", tone: "ws-kpi--live" }),
      kpiCard({ id: "wsKpiTrash", label: "Trash", icon: "trash", tone: "ws-kpi--trash" }),
      kpiCard({ id: "wsKpiRecruitmentPages", label: "Published", icon: "check-circle", tone: "ws-kpi--upcoming" }),
      kpiCard({ id: "wsKpiUpdated", label: "All records", icon: "clock", tone: "ws-kpi--draft" })
    ].join("");
    section.insertBefore(grid, section.firstChild);
  }

  function setGeneratorKpis(unpublished, published, total, slots, hint) {
    setText("wsGenKpiUnpublished", unpublished);
    setText("wsGenKpiPublished", published);
    setText("wsGenKpiTotal", total);
    setText("wsGenKpiSlots", slots);
    setText("wsDraftKpiUnpublished", unpublished);
    setText("wsDraftKpiPublished", published);
    setText("wsDraftKpiTotal", total);
    setText("wsDraftKpiSlots", slots);
    if (hint) {
      setText("wsGenKpiSlotsHint", hint);
      setText("wsDraftKpiSlotsHint", hint);
    }
  }

  async function hydrateGeneratorKpis() {
    if (!document.body.classList.contains("generator-page")) return;
    try {
      const body = await getJson("/api/admin/generator-drafts");
      const data = body && body.data ? body.data : body;
      if (!data) {
        setGeneratorKpis("—", "—", "—", "—");
        return;
      }
      const drafts = Array.isArray(data.drafts) ? data.drafts.filter((row) => row && row.recruitmentId != null) : [];
      const published = Array.isArray(data.published) ? data.published.filter((row) => row && row.recruitmentId != null) : [];
      const used = data.draftCount != null ? Number(data.draftCount) : drafts.length;
      const max = data.maxDrafts != null ? Number(data.maxDrafts) : 20;
      setGeneratorKpis(
        drafts.length,
        published.length,
        drafts.length + published.length,
        Number.isFinite(used) ? used : drafts.length,
        Number.isFinite(max) && max > 0 ? `${used} of ${max} unpublished slots` : "Unpublished capacity"
      );
    } catch (_) {
      setGeneratorKpis("—", "—", "—", "—");
    }
  }

  function mountReviewKpis() {
    const section = document.querySelector(".rrq");
    if (!section || document.getElementById("wsReviewKpis")) return;
    const grid = document.createElement("div");
    grid.id = "wsReviewKpis";
    grid.className = "ws-kpi-grid";
    grid.setAttribute("aria-label", "Review summary");
    grid.innerHTML = [
      kpiCard({ id: "wsKpiPending", label: "Pending", icon: "clock", tone: "ws-kpi--pending" }),
      kpiCard({ id: "wsKpiMatched", label: "Matched", icon: "check-circle", tone: "ws-kpi--matched" }),
      kpiCard({ id: "wsKpiUnmatched", label: "Unmatched", icon: "git-compare", tone: "ws-kpi--unmatched" }),
      kpiCard({ id: "wsKpiDuplicate", label: "Duplicate", icon: "files", tone: "ws-kpi--duplicate" })
    ].join("");
    section.insertBefore(grid, section.firstChild);
  }

  function observeListings() {
    const targets = ["spRows", "gpDraftRows", "recruitmentRows", "rrqTableBody", "generatorDraftsBarTableBody", "accSourceRows"];
    targets.forEach((id) => {
      const host = document.getElementById(id);
      if (!host || host.dataset.wsObserved === "1") return;
      host.dataset.wsObserved = "1";
      const observer = new MutationObserver(() => {
        if (!openMenu || !openMenu.isConnected) closeMenus();
        wrapActionMenus(host);
        bindActionMenus(host);
        if (id === "recruitmentRows") hydrateRecruitmentKpis();
      });
      observer.observe(host, { childList: true, subtree: true });
    });
  }

  let reviewFiltersApplied = false;

  function reviewFiltersActive() {
    const search = document.getElementById("filterSearch")?.value.trim() || "";
    const status = document.getElementById("filterStatus")?.value || "";
    const eventType = document.getElementById("filterEventType")?.value || "";
    const recruitmentId = document.getElementById("filterRecruitmentId")?.value || "";
    return Boolean(search || status || eventType || recruitmentId);
  }

  function captureReviewFiltersApplied() {
    reviewFiltersApplied = reviewFiltersActive();
  }

  function setKpiHidden(id, hidden) {
    const el = document.getElementById(id);
    if (!el) return;
    el.hidden = hidden;
    el.setAttribute("aria-hidden", hidden ? "true" : "false");
  }

  function syncListingKpis() {
    if (document.getElementById("wsReviewKpis")) {
      const detail =
        document.body.classList.contains("rrq-detail-active") || document.body.dataset.rrqMode === "detail";
      document.body.classList.toggle("rrq-filters-active", Boolean(reviewFiltersApplied && !detail));
      setKpiHidden("wsReviewKpis", Boolean(detail || reviewFiltersApplied));
    }
    if (document.getElementById("wsRecruitmentKpis")) {
      const detail = document.body.classList.contains("rom-recruitment-detail-active");
      setKpiHidden("wsRecruitmentKpis", detail);
    }
  }

  function bindListingKpiVisibility() {
    if (!document.getElementById("wsReviewKpis") && !document.getElementById("wsRecruitmentKpis")) return;
    const later = () =>
      setTimeout(() => {
        captureReviewFiltersApplied();
        syncListingKpis();
      }, 0);
    document.getElementById("rrqFilters")?.addEventListener("submit", later);
    document.getElementById("resetFiltersBtn")?.addEventListener("click", later);
    document.getElementById("rrqStatusChips")?.addEventListener("click", later);
    window.addEventListener("popstate", later);
    const observer = new MutationObserver(syncListingKpis);
    observer.observe(document.body, { attributes: true, attributeFilter: ["class", "data-rrq-mode"] });
    captureReviewFiltersApplied();
    syncListingKpis();
  }

  function markTrashView() {
    const trashTab = document.querySelector('[data-sp-view="trash"]');
    const liveTab = document.querySelector('[data-sp-view="live"]');
    const sync = () => {
      const trash = trashTab && trashTab.classList.contains("is-active");
      document.body.classList.toggle("ws-trash-view", Boolean(trash));
    };
    trashTab && trashTab.addEventListener("click", () => setTimeout(sync, 0));
    liveTab && liveTab.addEventListener("click", () => setTimeout(sync, 0));
    sync();
  }

  function init() {
    enhanceAccNav();
    mountRecruitmentKpis();
    mountPublishedKpis();
    mountReviewKpis();
    observeListings();
    wrapActionMenus(document);
    bindActionMenus(document);
    markTrashView();
    bindListingKpiVisibility();
    hydrateRecruitmentKpis();
    hydratePublishedKpis();
    hydrateReviewKpis();
    hydrateGeneratorKpis();
    document.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.closest(".ws-action-menu__toggle")) return;
      closeMenus();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeMenus();
    });
    window.addEventListener("resize", onMenuViewportChange);
    window.addEventListener("scroll", onMenuViewportChange, true);
    if (window.AdminIcons && typeof window.AdminIcons.hydrate === "function") {
      window.AdminIcons.hydrate(document);
    }
  }

  window.AdminPhase13 = {
    init,
    wrapActionMenus,
    hydrateRecruitmentKpis,
    hydratePublishedKpis,
    hydrateReviewKpis,
    hydrateGeneratorKpis
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
