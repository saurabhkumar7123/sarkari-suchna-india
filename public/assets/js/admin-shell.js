(function () {
  const dashboardMobileMq = window.matchMedia("(max-width: 768px)");

  if (document.body) {
    document.body.classList.add("admin-saas-v2");
    // Sync early <html class="dark"> boot with body.dark before first paint of late styles/scripts
    if (document.documentElement.classList.contains("dark") || localStorage.getItem("darkMode") === "true") {
      document.body.classList.add("dark");
      document.documentElement.classList.add("dark");
    }
  }

  /** Feature flag: set localStorage.adminEnhancementsOff=1 to disable new UX modules. */
  window.AdminEnhancements = {
    isEnabled() {
      return window.__ADMIN_ENHANCEMENTS_ENABLED !== false && localStorage.getItem("adminEnhancementsOff") !== "1";
    }
  };

  let sidebarBackdropEl = null;
  let lastFetchFailure = null;
  let errorBannerEl = null;

  function ensureErrorBanner() {
    if (errorBannerEl && document.body.contains(errorBannerEl)) return errorBannerEl;
    const main =
      document.getElementById("standaloneAdminShell") ||
      document.querySelector(".main") ||
      document.querySelector(".main-container") ||
      document.body;
    errorBannerEl = document.createElement("div");
    errorBannerEl.id = "adminGlobalErrorBanner";
    errorBannerEl.className = "admin-global-error-banner";
    errorBannerEl.setAttribute("role", "alert");
    errorBannerEl.innerHTML = `
      <span class="admin-global-error-banner__msg" id="adminGlobalErrorMsg"></span>
      <div class="admin-global-error-banner__actions">
        <button type="button" id="adminGlobalErrorRetry">Retry</button>
        <button type="button" id="adminGlobalErrorDismiss">Dismiss</button>
      </div>
    `;
    main.insertBefore(errorBannerEl, main.firstChild);
    document.getElementById("adminGlobalErrorDismiss")?.addEventListener("click", hideGlobalErrorBanner);
    document.getElementById("adminGlobalErrorRetry")?.addEventListener("click", () => {
      hideGlobalErrorBanner();
      if (lastFetchFailure && typeof lastFetchFailure.retry === "function") {
        lastFetchFailure.retry();
      } else {
        window.location.reload();
      }
    });
    return errorBannerEl;
  }

  function showGlobalErrorBanner(opts) {
    if (!window.AdminEnhancements.isEnabled()) return;
    const status = opts && opts.status ? Number(opts.status) : 0;
    const url = opts && opts.url ? String(opts.url) : "";
    let msg =
      "Could not reach the server. Check your connection and try again.";
    if (status === 429) {
      msg = "Too many requests. Please wait a moment and try again.";
    } else if (status === 401 || status === 403) {
      msg = "Session may have expired. Please log in again, then retry.";
    } else if (status === 404) {
      msg = "Requested resource was not found.";
    } else if (status >= 500) {
      msg = "Server error. Try again in a moment or check logs.";
    } else if (status > 0) {
      msg = `Request failed (${status}). Please try again.`;
    }
    const banner = ensureErrorBanner();
    const msgEl = document.getElementById("adminGlobalErrorMsg");
    if (msgEl) msgEl.textContent = msg;
    banner.classList.add("is-visible");
    console.warn("[admin] API request failed", { status, url });
  }

  function hideGlobalErrorBanner() {
    if (errorBannerEl) errorBannerEl.classList.remove("is-visible");
  }

  async function tryRefreshSession() {
    if (typeof window.getAdminCsrfToken !== "function") return false;
    try {
      const token = await window.getAdminCsrfToken();
      const res = await fetch("/api/admin/refresh", {
        method: "POST",
        credentials: "include",
        headers: { "X-CSRF-Token": token }
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function adminSafeFetch(url, options = {}, _retried) {
    const quiet = Boolean(options && options.quiet);
    const fetchOptions = { ...(options || {}) };
    delete fetchOptions.quiet;
    try {
      const headers = { ...(fetchOptions.headers || {}) };
      if (String(url).includes("/api/admin") && typeof window.getAdminCsrfToken === "function") {
        try {
          headers["X-CSRF-Token"] = await window.getAdminCsrfToken();
        } catch (err) {
          console.error("[CSRF]", err);
        }
      }
      if (typeof fetchOptions.body === "string" && !headers["Content-Type"]) {
        headers["Content-Type"] = "application/json";
      }
      const res = await fetch(url, {
        credentials: "include",
        ...fetchOptions,
        headers
      });
      if (res.status === 401 && !_retried && String(url).includes("/api/admin")) {
        const refreshed = await tryRefreshSession();
        if (refreshed) return adminSafeFetch(url, options, true);
        if (!quiet) window.location.href = "/login?reason=expired";
        return null;
      }
      if (!res.ok) {
        lastFetchFailure = { url, status: res.status, retry: null };
        if (!quiet) showGlobalErrorBanner({ status: res.status, url });
        else console.warn("[admin] quiet request failed", { status: res.status, url });
        return { __httpError: true, status: res.status, url };
      }
      if (!quiet) hideGlobalErrorBanner();
      window.AdminIdleSession?.touch?.();
      const ct = res.headers.get("content-type") || "";
      if (ct.includes("application/json")) return await res.json();
      return await res.text();
    } catch (err) {
      console.error("fetch failed", url, err);
      lastFetchFailure = { url, status: 0, retry: null };
      if (!quiet) showGlobalErrorBanner({ status: 0, url });
      return quiet ? { __httpError: true, status: 0, url } : null;
    }
  }

  function isMobileSidebarMode() {
    return dashboardMobileMq.matches;
  }

  function ensureSidebarBackdrop() {
    if (sidebarBackdropEl && document.body.contains(sidebarBackdropEl)) return sidebarBackdropEl;
    const el = document.createElement("div");
    el.id = "dashboardSidebarBackdrop";
    el.className = "dashboard-sidebar-backdrop";
    el.setAttribute("aria-hidden", "true");
    el.addEventListener("click", () => setSidebarOpen(false));
    document.body.appendChild(el);
    sidebarBackdropEl = el;
    return sidebarBackdropEl;
  }

  function syncMobileToggleButton() {
    const toggle = document.getElementById("sidebarToggle");
    const sidebar = document.getElementById("sidebar");
    if (!toggle || !sidebar) return;
    const open = sidebar.classList.contains("active");
    const mobile = isMobileSidebarMode();
    const icon = toggle.querySelector(".toggle-btn__icon");
    const label = toggle.querySelector(".toggle-btn__label");
    const setToggleIcon = (name) => {
      if (!icon) return;
      if (window.AdminIcons && typeof window.AdminIcons.set === "function") {
        window.AdminIcons.set(icon, name, { size: 18 });
      } else {
        icon.textContent = name === "x" ? "✕" : "☰";
      }
    };
    if (mobile) {
      setToggleIcon(open ? "x" : "menu");
      if (label) label.textContent = open ? "Close" : "Menu";
    } else if (icon && !icon.querySelector("svg") && !String(icon.textContent || "").trim()) {
      setToggleIcon("menu");
    } else if (icon && !icon.querySelector("svg")) {
      setToggleIcon("menu");
    }
    toggle.setAttribute("aria-label", open ? "Close navigation" : "Open navigation");
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
  }

  function setSidebarOpen(open) {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;
    const wasOpen = sidebar.classList.contains("active");
    const isOpen = Boolean(open);
    const mobile = isMobileSidebarMode();
    sidebar.classList.toggle("active", isOpen);
    const lock = isOpen && mobile;
    document.body.classList.toggle("dashboard-sidebar-open", lock);
    document.documentElement.classList.toggle("dashboard-sidebar-open", lock);
    if (mobile) {
      sidebar.setAttribute("aria-hidden", isOpen ? "false" : "true");
      const backdrop = ensureSidebarBackdrop();
      backdrop.classList.toggle("active", isOpen);
    } else {
      sidebar.removeAttribute("aria-hidden");
      if (sidebarBackdropEl) sidebarBackdropEl.classList.remove("active");
      document.body.classList.remove("dashboard-sidebar-open");
      document.documentElement.classList.remove("dashboard-sidebar-open");
    }
    syncMobileToggleButton();
    if (!isOpen && wasOpen && mobile) {
      const toggle = document.getElementById("sidebarToggle");
      if (toggle) toggle.focus();
    }
  }

  function syncCollapsedNavTooltips() {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;
    const collapsed = sidebar.classList.contains("collapsed") && !isMobileSidebarMode();
    sidebar.querySelectorAll("a[href], .sidebar-nav-btn").forEach((el) => {
      const label = el.querySelector(".nav-text")?.textContent?.trim();
      if (collapsed && label) {
        el.setAttribute("title", label);
        el.setAttribute("aria-label", label);
      } else {
        el.removeAttribute("title");
        if (el.id !== "darkModeToggle" && el.id !== "logoutLink" && el.id !== "sidebarCollapseBtn") {
          el.removeAttribute("aria-label");
        }
      }
    });
  }

  function syncRailActiveState() {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;
    sidebar.querySelectorAll(".nav-group[data-nav-group]").forEach((group) => {
      group.classList.add("is-open");
      group.classList.remove("is-collapsed");
    });
  }

  function expandSidebarFromRailIfNeeded() {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar || isMobileSidebarMode()) return;
    if (!sidebar.classList.contains("collapsed")) return;
    setSidebarCollapsed(false);
  }

  function ensureActiveVisibleInCollapsed() {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;
    const active = sidebar.querySelector("a.active");
    if (!active) return;
    const group = active.closest(".nav-group");
    if (group) setNavGroupOpen(group, true);
    if (typeof active.scrollIntoView === "function") {
      try {
        active.scrollIntoView({ block: "nearest", inline: "nearest" });
      } catch (_) {
        /* ignore */
      }
    }
  }

  /** Lightweight swipe-left to close mobile drawer. */
  function bindSidebarSwipeClose() {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar || sidebar.dataset.swipeBound === "1") return;
    sidebar.dataset.swipeBound = "1";
    let startX = 0;
    let startY = 0;
    let tracking = false;

    sidebar.addEventListener(
      "touchstart",
      (e) => {
        if (!isMobileSidebarMode() || !sidebar.classList.contains("active")) return;
        const t = e.changedTouches && e.changedTouches[0];
        if (!t) return;
        startX = t.clientX;
        startY = t.clientY;
        tracking = true;
      },
      { passive: true }
    );

    sidebar.addEventListener(
      "touchend",
      (e) => {
        if (!tracking) return;
        tracking = false;
        if (!isMobileSidebarMode() || !sidebar.classList.contains("active")) return;
        const t = e.changedTouches && e.changedTouches[0];
        if (!t) return;
        const dx = t.clientX - startX;
        const dy = t.clientY - startY;
        if (dx < -56 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          setSidebarOpen(false);
        }
      },
      { passive: true }
    );
  }

  function setNavGroupOpen(group, open) {
    if (!group) return;
    group.classList.toggle("is-collapsed", !open);
    group.classList.toggle("is-open", Boolean(open));
  }

  function applyNavGroupStateFromStorage() {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;
    sidebar.querySelectorAll(".nav-group[data-nav-group]").forEach((group) => {
      setNavGroupOpen(group, true);
    });
    syncRailActiveState();
  }

  function expandNavGroupForActiveLink() {
    const active = document.querySelector("#sidebar a.active");
    if (!active) return;
    const group = active.closest(".nav-group");
    if (group) setNavGroupOpen(group, true);
  }

  function bindNavGroupToggles() {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;
    if (sidebar.dataset.navGroupsBound === "1") return;
    sidebar.dataset.navGroupsBound = "1";
    const closeBtn = document.getElementById("sidebarCloseBtn");
    if (closeBtn && closeBtn.dataset.shellBound !== "1") {
      closeBtn.dataset.shellBound = "1";
      closeBtn.addEventListener("click", () => setSidebarOpen(false));
    }
  }

  function syncSidebarCollapseButton() {
    const sidebar = document.getElementById("sidebar");
    const btn = document.getElementById("sidebarCollapseBtn");
    if (!sidebar || !btn) return;
    const collapsed = sidebar.classList.contains("collapsed");
    btn.classList.toggle("is-collapsed", collapsed);
    btn.setAttribute("aria-expanded", collapsed ? "false" : "true");
    const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
    btn.setAttribute("aria-label", label);
    btn.setAttribute("title", label);
  }

  function setSidebarCollapsed(collapsed) {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;
    if (isMobileSidebarMode()) return;
    const next = Boolean(collapsed);
    sidebar.classList.toggle("collapsed", next);
    document.body.classList.toggle("sidebar-collapsed", next);
    try {
      localStorage.setItem("dashboardSidebarCollapsed", next ? "1" : "0");
    } catch (_) {
      /* ignore */
    }
    syncSidebarCollapseButton();
    syncCollapsedNavTooltips();
    if (next) ensureActiveVisibleInCollapsed();
  }

  function toggleSidebarCollapsed() {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;
    setSidebarCollapsed(!sidebar.classList.contains("collapsed"));
  }

  function applySidebarStateFromStorage() {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;
    let stored = "0";
    try {
      stored = localStorage.getItem("dashboardSidebarCollapsed") || "0";
    } catch (_) {
      stored = "0";
    }
    if (!isMobileSidebarMode() && stored === "1") {
      sidebar.classList.add("collapsed");
      document.body.classList.add("sidebar-collapsed");
    } else {
      sidebar.classList.remove("collapsed");
      document.body.classList.remove("sidebar-collapsed");
    }
    syncSidebarCollapseButton();
    syncCollapsedNavTooltips();
  }

  function normalizeNavPath(value) {
    let raw = String(value || "").toLowerCase();
    const q = raw.indexOf("?");
    if (q >= 0) raw = raw.slice(0, q);
    return raw.replace(/\/$/, "") || "/";
  }

  function currentLocationHash() {
    return String(window.location.hash || "").replace(/^#/, "");
  }

  function splitHref(href) {
    const raw = String(href || "");
    const idx = raw.indexOf("#");
    if (idx < 0) return { path: raw, hash: "" };
    return { path: raw.slice(0, idx), hash: raw.slice(idx + 1) };
  }

  function listAttr(linkEl, name) {
    const raw = linkEl.getAttribute(name);
    return raw == null ? null : raw.split(",").map((s) => s.trim());
  }

  /** Paths a sidebar link answers for exactly: its own href path plus data-nav-paths. */
  function linkClaimsPath(linkEl, p) {
    const parts = splitHref(linkEl.getAttribute("href") || "");
    if (parts.path.includes("?")) return false;
    if (normalizeNavPath(parts.path) === p) return true;
    return (listAttr(linkEl, "data-nav-paths") || []).some((x) => x && normalizeNavPath(x) === p);
  }

  function pathClaimedByOtherLink(linkEl, p) {
    const sidebar = linkEl.closest("#sidebar");
    if (!sidebar) return false;
    return Array.from(sidebar.querySelectorAll("a[href]")).some((other) => other !== linkEl && linkClaimsPath(other, p));
  }

  function isNavLinkActive(linkEl, path) {
    const href = linkEl.getAttribute("href") || "";
    if (linkEl.classList.contains("sidebar-view-site") || linkEl.classList.contains("sidebar-account-link") || href === "/") return false;
    const parts = splitHref(href);
    // Query-string deep-links (e.g. ?status=needs_matching) are shortcuts, not canonical active destinations.
    // Needs Matching is selected via in-page filters; only Review Center stays active on RRQ.
    if (parts.path.includes("?")) return false;
    const h = normalizeNavPath(parts.path);
    const p = normalizeNavPath(path);
    if (!h || h === "#") return false;
    if (h === "/admin/dashboard" && p === "/dashboard") return true;
    if ((listAttr(linkEl, "data-nav-paths") || []).some((x) => x && normalizeNavPath(x) === p)) return true;
    // ACC / Monitoring entries stay active on nested URLs that no other sidebar link names.
    if (h === "/admin/automation-control-center" && (p === h || p.startsWith(`${h}/`))) return p === h || !pathClaimedByOtherLink(linkEl, p);
    if (h === "/admin/monitoring" && (p === h || p.startsWith(`${h}/`))) return p === h || !pathClaimedByOtherLink(linkEl, p);
    if (h !== p) return false;
    const hash = currentLocationHash();
    const hashes = listAttr(linkEl, "data-nav-hashes");
    if (hashes) return hashes.some((prefix) => (prefix === "" ? hash === "" : hash.startsWith(prefix)));
    if (parts.hash) return hash === parts.hash;
    const sidebar = linkEl.closest("#sidebar");
    if (sidebar && hash) {
      const claimed = Array.from(sidebar.querySelectorAll("a[href*='#']")).some((other) => {
        if (other === linkEl) return false;
        const otherParts = splitHref(other.getAttribute("href") || "");
        return normalizeNavPath(otherParts.path) === p && otherParts.hash === hash;
      });
      if (claimed) return false;
    }
    return true;
  }

  function applyWorkspaceHash() {
    const hash = currentLocationHash();
    document.body.setAttribute("data-admin-hash", hash);
    document.querySelectorAll(".admin-workspace-target").forEach((el) => {
      el.classList.remove("admin-workspace-target");
    });
    if (!hash) return;
    const el = document.getElementById(hash);
    if (!el) return;
    el.classList.add("admin-workspace-target");
    const reduced =
      window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.setTimeout(() => {
      if (typeof el.scrollIntoView !== "function") return;
      try {
        el.scrollIntoView({ block: "start", behavior: reduced ? "auto" : "smooth" });
      } catch (_) {
        /* ignore */
      }
    }, 40);
  }

  const ADMIN_AREAS = {
    manual: { label: "Manual Workbench" },
    automation: { label: "Automation Center" },
    shared: { label: "Shared Workspace" },
    system: { label: "Audit & System" }
  };

  /** Page header eyebrow names the sidebar area of the active link (presentation only). */
  function syncAdminArea() {
    const active = document.querySelector("#sidebar a.active");
    const group = active ? active.closest("[data-nav-area]") : null;
    const area = group ? group.getAttribute("data-nav-area") : "";
    document.body.setAttribute("data-admin-area", area || "");
    const info = ADMIN_AREAS[area];
    let tag = document.querySelector("[data-adm-area-tag]");
    if (!info) {
      if (tag) tag.hidden = true;
      return;
    }
    if (!tag) {
      const eyebrow = document.querySelector(
        ".admin-header .admin-page-head__eyebrow, .acc-workspace-head__eyebrow, .mon-workspace-head__eyebrow"
      );
      // An eyebrow with an id is page-managed (e.g. Template Builder breadcrumbs): add a tag beside it.
      if (eyebrow && !eyebrow.id) {
        tag = eyebrow;
      } else {
        const anchor = eyebrow || document.querySelector(".admin-header h1, .admin-header .admin-title");
        if (!anchor || !anchor.parentNode) return;
        tag = document.createElement("p");
        tag.className = "admin-page-head__eyebrow";
        anchor.parentNode.insertBefore(tag, anchor);
      }
      tag.setAttribute("data-adm-area-tag", "");
      tag.classList.add("adm-area-tag");
    }
    tag.hidden = false;
    tag.setAttribute("data-area", area);
    tag.textContent = "";
    const dot = document.createElement("span");
    dot.className = "adm-area-tag__dot";
    dot.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.textContent = info.label;
    tag.append(dot, label);
  }

  function markActiveSidebarLink() {
    const links = Array.from(document.querySelectorAll("#sidebar a[href]"));
    const path = window.location.pathname;
    links.forEach((a) => {
      const active = isNavLinkActive(a, path);
      a.classList.toggle("active", active);
      if (active) {
        a.setAttribute("aria-current", "page");
      } else {
        a.removeAttribute("aria-current");
      }
    });
    syncAdminArea();
  }

  function applyDarkModeClass(isDark) {
    document.body.classList.toggle("dark", isDark);
    document.documentElement.classList.toggle("dark", isDark);
    localStorage.setItem("darkMode", isDark ? "true" : "false");
  }

  function toggleDarkMode() {
    applyDarkModeClass(!document.body.classList.contains("dark"));
    syncDarkModeToggleButton();
  }

  function syncDarkModeToggleButton() {
    const isDark = document.body.classList.contains("dark");
    const btn = document.getElementById("darkModeToggle");
    if (btn) {
      const label = btn.querySelector(".nav-text");
      if (label) label.textContent = isDark ? "Light Mode" : "Dark Mode";
      btn.setAttribute("aria-label", isDark ? "Switch to light mode" : "Switch to dark mode");
    }
    const topBtn = document.getElementById("topbarDarkModeToggle");
    if (topBtn) {
      topBtn.setAttribute("aria-label", isDark ? "Switch to light mode" : "Switch to dark mode");
      topBtn.setAttribute("title", isDark ? "Light mode" : "Dark mode");
      topBtn.textContent = isDark ? "Light" : "Dark";
    }
  }

  async function logout() {
    await adminSafeFetch("/api/admin/logout", { method: "POST" });
    window.location.href = "/login";
  }

  function upgradeMobileToggleButton() {
    const toggle = document.getElementById("sidebarToggle");
    if (!toggle || toggle.dataset.shellUpgraded === "1") return;
    toggle.dataset.shellUpgraded = "1";
    toggle.innerHTML = '<span class="toggle-btn__icon" aria-hidden="true">☰</span><span class="toggle-btn__label">Menu</span>';
    toggle.setAttribute("aria-label", "Open navigation");
  }

  function hoistAdminTopbar() {
    if (!document.getElementById("sidebar") && !document.getElementById("sidebarToggle")) return;
    let bar = document.getElementById("adminAppTopbar");
    if (!bar) {
      bar = document.createElement("header");
      bar.id = "adminAppTopbar";
      bar.className = "admin-app-topbar";
      bar.setAttribute("role", "banner");
      document.body.insertBefore(bar, document.body.firstChild);
    }
    const toggle = document.getElementById("sidebarToggle");
    if (toggle && toggle.parentElement !== bar) {
      bar.insertBefore(toggle, bar.firstChild);
    }
    // Breadcrumb identity slot removed — do not leave an empty flex placeholder.
    bar.querySelectorAll("#adminTopbarIdentity, .admin-breadcrumbs").forEach((node) => node.remove());
    document.body.classList.add("admin-has-topbar");
  }

  function bindRailKeyboard() {
    /* Classic sidebar: no numbered rail keyboard surface. */
  }

  /** Re-bind sidebar controls after admin-layout injects sidebar on standalone pages. */
  function bindShellEvents() {
    upgradeMobileToggleButton();
    if (window.AdminNav && typeof window.AdminNav.hydrate === "function") {
      window.AdminNav.hydrate();
    }
    const toggle = document.getElementById("sidebarToggle");
    if (toggle && toggle.dataset.shellBound !== "1") {
      toggle.dataset.shellBound = "1";
      toggle.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
      });
      toggle.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const sidebar = document.getElementById("sidebar");
        if (!sidebar) return;
        setSidebarOpen(!sidebar.classList.contains("active"));
      });
    }
    const closeBtn = document.getElementById("sidebarCloseBtn");
    if (closeBtn && closeBtn.dataset.shellBound !== "1") {
      closeBtn.dataset.shellBound = "1";
      closeBtn.addEventListener("click", () => setSidebarOpen(false));
    }
    const collapse = document.getElementById("sidebarCollapseBtn");
    if (collapse && collapse.dataset.shellBound !== "1") {
      collapse.dataset.shellBound = "1";
      collapse.addEventListener("click", () => toggleSidebarCollapsed());
    }
    const dark = document.getElementById("darkModeToggle");
    if (dark && dark.dataset.shellBound !== "1") {
      dark.dataset.shellBound = "1";
      dark.addEventListener("click", () => toggleDarkMode());
    }
    const topDark = document.getElementById("topbarDarkModeToggle");
    if (topDark && topDark.dataset.shellBound !== "1") {
      topDark.dataset.shellBound = "1";
      topDark.addEventListener("click", () => toggleDarkMode());
    }
    const logoutLink = document.getElementById("logoutLink");
    if (logoutLink && logoutLink.dataset.shellBound !== "1") {
      logoutLink.dataset.shellBound = "1";
      logoutLink.addEventListener("click", (e) => {
        e.preventDefault();
        logout();
      });
    }
    hoistAdminTopbar();
    if (isMobileSidebarMode()) {
      const sidebar = document.getElementById("sidebar");
      if (sidebar && !sidebar.classList.contains("active")) {
        sidebar.setAttribute("aria-hidden", "true");
      }
    }
    markActiveSidebarLink();
    applyWorkspaceHash();
    applyNavGroupStateFromStorage();
    expandNavGroupForActiveLink();
    bindNavGroupToggles();
    bindRailKeyboard();
    bindSidebarSwipeClose();
    syncSidebarCollapseButton();
    syncCollapsedNavTooltips();
    ensureActiveVisibleInCollapsed();
    syncRailActiveState();
    syncDarkModeToggleButton();
    syncMobileToggleButton();
    if (typeof window.refreshGeneratorDraftsSidebar === "function") {
      window.refreshGeneratorDraftsSidebar();
    }
    if (typeof window.AdminShellRebind === "function" && bindShellEvents._rebindPending) {
      bindShellEvents._rebindPending = false;
    }
  }

  bindShellEvents._rebindPending = false;

  applyDarkModeClass(localStorage.getItem("darkMode") === "true");
  syncDarkModeToggleButton();

  document.addEventListener("pointerdown", (e) => {
    if (!isMobileSidebarMode()) return;
    const sidebar = document.getElementById("sidebar");
    const toggle = document.getElementById("sidebarToggle");
    if (!sidebar || !sidebar.classList.contains("active")) return;
    const target = e.target;
    if (sidebar.contains(target) || (toggle && toggle.contains(target))) return;
    setSidebarOpen(false);
  });

  window.addEventListener("hashchange", () => {
    markActiveSidebarLink();
    expandNavGroupForActiveLink();
    syncRailActiveState();
    applyWorkspaceHash();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const cmd = document.getElementById("adminCmdOverlay");
    if (cmd && cmd.classList.contains("is-open")) return;
    const sidebar = document.getElementById("sidebar");
    if (!sidebar || !sidebar.classList.contains("active")) return;
    setSidebarOpen(false);
  });

  dashboardMobileMq.addEventListener("change", () => {
    if (!isMobileSidebarMode()) {
      setSidebarOpen(false);
      applySidebarStateFromStorage();
    } else {
      const sidebar = document.getElementById("sidebar");
      if (sidebar) {
        sidebar.classList.remove("collapsed");
        document.body.classList.remove("sidebar-collapsed");
      }
      syncSidebarCollapseButton();
      syncCollapsedNavTooltips();
    }
    syncMobileToggleButton();
  });

  document.addEventListener("click", (e) => {
    if (!isMobileSidebarMode()) return;
    const sidebar = document.getElementById("sidebar");
    if (!sidebar || !sidebar.classList.contains("active")) return;
    const link = e.target.closest("#sidebar a[href]");
    if (!link) return;
    setSidebarOpen(false);
  });

  applySidebarStateFromStorage();
  bindShellEvents();
  syncMobileToggleButton();

  window.adminSafeFetch = adminSafeFetch;
  window.AdminShellRebind = bindShellEvents;
  window.AdminHoistTopbar = hoistAdminTopbar;
  window.showGlobalErrorBanner = showGlobalErrorBanner;
  window.hideGlobalErrorBanner = hideGlobalErrorBanner;

  (function loadGeneratorDraftsSidebar() {
    if (!document.getElementById("sidebar")) return;
    if (document.getElementById("adminGeneratorDraftsScript")) return;
    const s = document.createElement("script");
    s.id = "adminGeneratorDraftsScript";
    s.src = "/js/admin-generator-drafts.js?v=26";
    s.defer = true;
    s.onload = () => {
      if (typeof window.refreshGeneratorDraftsSidebar === "function") {
        window.refreshGeneratorDraftsSidebar();
      }
    };
    document.body.appendChild(s);
  })();
})();
