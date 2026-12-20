/**
 * Admin icon system — one 24×24 stroke set for the Admin shell and shared UI.
 * Presentation only. Inline SVG, no icon-font or package dependency.
 *
 * Usage:
 *   AdminIcons.svg("search")
 *   <span data-admin-icon="refresh" data-admin-icon-size="18"></span>
 */
(function () {
  if (window.AdminIcons) return;

  const STROKE = 1.75;
  const PATHS = {
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.3"/><path d="M21 4v6h-6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    "check-circle": '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>',
    "alert-triangle": '<path d="M12 3.8 21.2 20H2.8L12 3.8z"/><path d="M12 9v5M12 17h.01"/>',
    "alert-circle": '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>',
    "x-circle": '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>',
    "help-circle": '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.8.4-1.1.9-1.1 1.8"/><path d="M12 17h.01"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M8 3.5v3M16 3.5v3M3.5 10h17"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.2 5.2l1.4 1.4M17.4 17.4l1.4 1.4M18.8 5.2l-1.4 1.4M6.6 17.4l-1.4 1.4"/>',
    moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z"/>',
    "layout-dashboard": '<rect x="3.5" y="3.5" width="7.5" height="7.5" rx="1.4"/><rect x="13" y="3.5" width="7.5" height="4.5" rx="1.4"/><rect x="13" y="10" width="7.5" height="10.5" rx="1.4"/><rect x="3.5" y="13" width="7.5" height="7.5" rx="1.4"/>',
    "file-text": '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
    files: '<path d="M8 7V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-2"/><rect x="4" y="7" width="12" height="14" rx="2"/>',
    send: '<path d="M21 3 10.5 13.5"/><path d="M21 3 14.5 21l-4-7.5L3 10.5 21 3z"/>',
    house: '<path d="M4 11.5 12 4l8 7.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1z"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
    radio: '<circle cx="12" cy="12" r="2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14"/>',
    activity: '<path d="M3 12h4l2.5-6 5 12L17 12h4"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 3.5v2.2M12 18.3v2.2M4.8 6.5l1.6 1.6M17.6 15.9l1.6 1.6M3.5 12h2.2M18.3 12h2.2M4.8 17.5l1.6-1.6M17.6 8.1l1.6-1.6"/>',
    sliders: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
    sparkles: '<path d="M12 3.5 13.4 8 18 9.5 13.4 11 12 15.5 10.6 11 6 9.5 10.6 8z"/><path d="M18.5 15.5 19.2 17.5 21.2 18.2 19.2 18.9 18.5 20.9 17.8 18.9 15.8 18.2 17.8 17.5z"/>',
    bot: '<rect x="5" y="8" width="14" height="11" rx="3"/><path d="M12 4v4M9 13h.01M15 13h.01M9 17h6"/>',
    shield: '<path d="M12 3 20 6.5v5.2c0 4.4-3.2 7.6-8 9.3-4.8-1.7-8-4.9-8-9.3V6.5z"/>',
    briefcase: '<rect x="3.5" y="7.5" width="17" height="12" rx="2"/><path d="M8 7.5V6a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v1.5M3.5 12.5h17"/>',
    "clipboard-check": '<rect x="6" y="5" width="12" height="16" rx="2"/><path d="M9 5V4a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 4v1"/><path d="m9.5 13 1.8 1.8 3.7-3.8"/>',
    "pen-line": '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/>',
    "scroll-text": '<path d="M8 4h10a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H8"/><path d="M8 4a2 2 0 0 0-2 2v1h4"/><path d="M10 11h6M10 15h4"/>',
    image: '<rect x="3.5" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m20.5 16-4.8-4.8L7 20"/>',
    users: '<circle cx="9" cy="8" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="17" cy="9" r="2.4"/><path d="M16 19a4.6 4.6 0 0 1 4.5-4.2"/>',
    "log-out": '<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4"/><path d="M14 12H4M16 8l4 4-4 4"/>',
    upload: '<path d="M12 16V5"/><path d="m8 8.5 4-4 4 4"/><path d="M5 19h14"/>',
    "git-branch": '<circle cx="6" cy="6" r="2.2"/><circle cx="18" cy="8" r="2.2"/><circle cx="6" cy="18" r="2.2"/><path d="M6 8.2v7.6M8.2 6h5.2A4.6 4.6 0 0 1 18 10.6V5.8"/>',
    "git-compare": '<circle cx="6" cy="6" r="2.2"/><circle cx="18" cy="18" r="2.2"/><path d="M6 8.2V16a2 2 0 0 0 2 2h7.8M18 15.8V8a2 2 0 0 0-2-2H8.2"/>',
    "scan-search": '<path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/><circle cx="11" cy="11" r="3"/><path d="m16 16-2.2-2.2"/>',
    "heart-pulse": '<path d="M12 20s-7-4.4-7-9.2A3.8 3.8 0 0 1 12 8a3.8 3.8 0 0 1 7 2.8C19 15.6 12 20 12 20z"/><path d="M4.5 12h3l1.5-3 2.5 6 1.5-3H19"/>',
    gauge: '<path d="M5.2 16.5A8 8 0 1 1 18.8 16.5"/><path d="M12 13.5 16 9"/><circle cx="12" cy="13.5" r="1.2"/>',
    newspaper: '<path d="M5 5h11a2 2 0 0 1 2 2v12H7a2 2 0 0 1-2-2z"/><path d="M18 8h1.5A1.5 1.5 0 0 1 21 9.5V17a2 2 0 0 1-2 2"/><path d="M8 9h6M8 13h6M8 17h3"/>',
    "chevron-left": '<path d="m14.5 6-6 6 6 6"/>',
    "chevron-right": '<path d="m9.5 6 6 6-6 6"/>',
    "chevron-down": '<path d="m6 9.5 6 6 6-6"/>',
    "more-horizontal": '<circle cx="6" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18" cy="12" r="1.2"/>',
    filter: '<path d="M4 6h16l-6 7.2V19l-4 2v-7.8z"/>',
    inbox: '<path d="M4 13h4l1.5 3h5L16 13h4"/><path d="M4 13 6.2 5.8A2 2 0 0 1 8.1 4.5h7.8a2 2 0 0 1 1.9 1.3L20 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/>',
    loader: '<path d="M12 3v3M12 18v3M4.9 6.5l2.1 2.1M17 15.4l2.1 2.1M3 12h3M18 12h3M4.9 17.5l2.1-2.1M17 8.6l2.1-2.1"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
    trash: '<path d="M4 7h16M9 7V5h6v2M8 7v12h8V7"/>',
    undo: '<path d="M8 8H4V4"/><path d="M4.8 15.5A8 8 0 1 0 6 7.2L4 8"/>',
    eye: '<path d="M2.5 12S6 6.5 12 6.5 21.5 12 21.5 12 18 17.5 12 17.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.6"/>',
    bell: '<path d="M6 16.5h12l-1.2-1.6V10a4.8 4.8 0 0 0-9.6 0v4.9z"/><path d="M10 18.2a2 2 0 0 0 4 0"/>',
    "list-checks": '<path d="M10 7h10M10 12h10M10 17h10"/><path d="m4 7 1.4 1.4L8 5.8M4 12l1.4 1.4L8 10.8M4 17l1.4 1.4L8 15.8"/>',
    layers: '<path d="m12 4 8.5 4.5L12 13 3.5 8.5z"/><path d="m4 12.5 8 4.2 8-4.2"/><path d="m4 16.5 8 4.2 8-4.2"/>',
    "circle-dot": '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none"/>',
    pause: '<path d="M8 6v12M16 6v12"/>',
    play: '<path d="M8 6.5v11l9-5.5z"/>'
  };

  const ALIASES = {
    dash: "layout-dashboard",
    detect: "scan-search",
    draft: "file-text",
    review: "clipboard-check",
    pages: "newspaper",
    gen: "send",
    home: "house",
    monitor: "radio",
    sources: "globe",
    control: "settings",
    ai: "sparkles",
    notify: "bell",
    safety: "shield",
    rec: "briefcase",
    cal: "calendar",
    seo: "search",
    log: "scroll-text",
    sess: "users",
    up: "upload",
    out: "log-out",
    close: "x",
    warning: "alert-triangle",
    danger: "alert-circle",
    success: "check-circle",
    empty: "inbox"
  };

  function resolve(name) {
    const key = String(name || "").trim();
    return PATHS[key] ? key : ALIASES[key] || "";
  }

  function svg(name, opts) {
    const options = opts || {};
    const resolved = resolve(name);
    const inner = PATHS[resolved];
    if (!inner) return "";
    const size = Number(options.size) > 0 ? Number(options.size) : 16;
    const cls = options.className ? ` class="${String(options.className)}"` : ' class="admin-icon"';
    return (
      `<svg${cls} viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">` +
      inner +
      "</svg>"
    );
  }

  function set(el, name, opts) {
    if (!el) return;
    const size = (opts && opts.size) || Number(el.getAttribute("data-admin-icon-size")) || 16;
    el.innerHTML = svg(name, { size: size, className: "admin-icon" });
    el.setAttribute("data-admin-icon", resolve(name) || name);
  }

  function replacePunctuation(el, name, size) {
    if (!el || el.querySelector("svg")) return;
    const text = String(el.textContent || "").trim();
    if (!text) return;
    set(el, name, { size: size || 16 });
  }

  function hydrate(root) {
    const scope = root && root.querySelectorAll ? root : typeof document !== "undefined" ? document : null;
    if (!scope || typeof scope.querySelectorAll !== "function") return;
    scope.querySelectorAll("[data-admin-icon]").forEach((el) => {
      const name = el.getAttribute("data-admin-icon");
      if (!name) return;
      if (el.querySelector("svg.admin-icon") && el.getAttribute("data-admin-icon-ready") === name) return;
      set(el, name);
      el.setAttribute("data-admin-icon-ready", resolve(name) || name);
    });

    scope.querySelectorAll(".toggle-btn__icon").forEach((el) => {
      if (!el.querySelector("svg")) replacePunctuation(el, "menu", 18);
    });
    scope.querySelectorAll(".sidebar-close-btn span, .acc-dialog__close, .admin-dialog__close, .saas-search-clear, .upload-search-clear").forEach((el) => {
      const text = String(el.textContent || "").trim();
      if (text === "×" || text === "✕" || text === "x" || text === "X") {
        el.innerHTML = svg("x", { size: 16 });
      }
    });
  }

  function boot() {
    hydrate(document);
  }

  window.AdminIcons = {
    STROKE: STROKE,
    names: Object.keys(PATHS),
    svg: svg,
    set: set,
    hydrate: hydrate,
    resolve: resolve
  };

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", boot);
    } else {
      boot();
    }
    document.addEventListener("adminNavHydrated", boot);
  }
})();
