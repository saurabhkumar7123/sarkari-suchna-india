/**
 * Shared admin sidebar — classic single-column navigation, grouped into
 * Manual Workbench, Automation Center and Shared Workspace (one backend, existing URLs).
 * Presentation only: no new backend endpoints, no client-side authorization.
 */
(function () {
  const ADMIN_NAV_VERSION = "45";

  function icon(name) {
    if (window.AdminIcons && typeof window.AdminIcons.svg === "function") {
      return window.AdminIcons.svg(name, { size: 16 });
    }
    return "";
  }

  const I = {
    dash: icon("layout-dashboard"),
    detect: icon("scan-search"),
    draft: icon("file-text"),
    review: icon("clipboard-check"),
    pages: icon("newspaper"),
    gen: icon("send"),
    home: icon("house"),
    monitor: icon("radio"),
    sources: icon("globe"),
    activity: icon("activity"),
    control: icon("settings"),
    ai: icon("sparkles"),
    notify: icon("bell"),
    safety: icon("shield"),
    rec: icon("briefcase"),
    cal: icon("calendar"),
    seo: icon("search"),
    log: icon("scroll-text"),
    sess: icon("users"),
    trash: icon("trash"),
    up: icon("image"),
    moon: icon("moon"),
    out: icon("log-out"),
    steps: icon("git-branch"),
    health: icon("heart-pulse"),
    bot: icon("bot"),
    match: icon("git-compare"),
    gauge: icon("gauge"),
    rules: icon("sliders"),
    editorial: icon("pen-line"),
    general: icon("files")
  };

  const SIDEBAR_TOP_HTML = `
  <a href="/admin/dashboard" class="sidebar-brand" title="Sarkari Suchna Admin">
    <span class="sidebar-brand__logo" aria-hidden="true">
      <svg class="sidebar-brand__logo-img" viewBox="0 0 32 32" width="28" height="28" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect x="1.5" y="1.5" width="29" height="29" rx="7" stroke="currentColor" stroke-width="1.5" opacity="0.35"/>
        <text x="16" y="21.5" text-anchor="middle" font-family="Segoe UI, system-ui, sans-serif" font-size="11" font-weight="700" letter-spacing="0.02em" fill="currentColor">SSI</text>
      </svg>
    </span>
    <span class="sidebar-brand__copy">
      <span class="sidebar-brand__name">Sarkari Suchna</span>
      <span class="sidebar-brand__sub">Admin</span>
    </span>
  </a>
  <button type="button" class="sidebar-close-btn" id="sidebarCloseBtn" aria-label="Close navigation">
    <span data-admin-icon="x" data-admin-icon-size="16" aria-hidden="true"></span>
  </button>
  <button type="button" class="sidebar-collapse-btn" id="sidebarCollapseBtn" aria-label="Collapse sidebar" aria-controls="sidebar" aria-expanded="true" title="Collapse sidebar">
    <span class="sidebar-collapse-btn__icon sidebar-collapse-btn__icon--collapse" data-admin-icon="chevron-left" data-admin-icon-size="14" aria-hidden="true"></span>
    <span class="sidebar-collapse-btn__icon sidebar-collapse-btn__icon--expand" data-admin-icon="chevron-right" data-admin-icon-size="14" aria-hidden="true"></span>
  </button>
  `;

  /**
   * One sidebar link. `extra` carries attributes. Optional attributes read by admin-shell for the active state:
   *   data-nav-hashes="a,b="  active only for these hash prefixes ("" = no hash)
   *   data-nav-paths="/x,/y"  also active on these exact paths
   */
  function navLink(href, path, icon, label, extra) {
    const alias = extra || "";
    return `<a href="${href}" data-nav-path="${path}" ${alias}><span class="nav-ico" aria-hidden="true">${icon}</span><span class="nav-text">${label}</span></a>`;
  }

  function navGroup(id, area, label, links) {
    return `
  <div class="nav-group nav-area nav-area--${area} is-open" id="nav-group-${id}" data-nav-group="${id}" data-nav-area="${area}" data-default-open="1" role="group" aria-labelledby="nav-group-${id}-label">
    <p class="nav-group-label" id="nav-group-${id}-label"><span class="nav-group-label__text">${label}</span></p>
    <div class="nav-group-body">
      ${links.join("\n      ")}
    </div>
  </div>`;
  }

  const NAV_BODY_HTML = [
    navGroup("dashboard", "overview", "Overview", [
      navLink("/admin/dashboard", "/admin/dashboard", I.dash, "Dashboard")
    ]),
    navGroup("manual", "manual", "Manual Workbench", [
      navLink("/generator#drafts", "/generator", I.draft, "My Drafts", 'id="navDraftsLink" data-nav-alias="drafts"'),
      navLink("/generator", "/generator", I.gen, "Preview & Publish", 'data-nav-alias="generator"')
    ]),
    navGroup("automation", "automation", "Automation Center", [
      navLink("/admin/automation-control-center", "/admin/automation-control-center", I.safety, "Automation Control Center", 'data-nav-alias="acc"'),
      navLink("/admin/monitoring", "/admin/monitoring", I.monitor, "Official Sources", 'data-nav-alias="monitoring"')
    ]),
    navGroup("shared", "shared", "Shared Workspace", [
      navLink("/admin/recruitment-review-queue", "/admin/recruitment-review-queue", I.review, "Review Center", 'data-nav-alias="review-center"'),
      navLink("/admin/recruitments", "/admin/recruitments", I.rec, "Recruitments", 'data-nav-alias="recruitment-manager"'),
      navLink("/admin/general-pages", "/admin/general-pages", I.general, "General Pages", 'data-nav-alias="general-pages"'),
      navLink("/admin/published-pages", "/admin/published-pages", I.pages, "Published Pages", 'data-nav-alias="published-pages"'),
      navLink("/admin/editorial-review", "/admin/editorial-review", I.editorial, "Editorial Review"),
      navLink("/admin/automation-rules", "/admin/automation-rules", I.rules, "Identity &amp; Stage Rules", 'data-nav-alias="automation-rules"'),
      navLink("/admin/media", "/admin/media", I.up, "Media Library", 'data-nav-alias="media"')
    ]),
    navGroup("system", "system", "Audit &amp; System", [
      navLink("/admin/activity", "/admin/activity", I.log, "Activity"),
      navLink("/admin/seo-diagnostics", "/admin/seo-diagnostics", I.seo, "SEO Diagnostics"),
      navLink("/admin/seo-monitoring", "/admin/seo-monitoring", I.seo, "SEO Monitoring"),
      navLink("/admin/homepage-management", "/admin/homepage-management", I.home, "Homepage Management"),
      navLink("/admin/sessions", "/admin/sessions", I.sess, "Sessions")
    ])
  ].join("\n");

  const SIDEBAR_FOOTER_HTML = `
  <div class="sidebar-footer" id="nav-group-account" data-nav-group="account">
    <p class="nav-group-label">Account</p>
    <button type="button" class="sidebar-nav-btn sidebar-dark-toggle" id="darkModeToggle" aria-label="Toggle dark mode"><span class="nav-ico" aria-hidden="true">${I.moon}</span><span class="nav-text">Dark Mode</span></button>
    <a href="#" class="logout-link" id="logoutLink" aria-label="Logout"><span class="nav-ico" aria-hidden="true">${I.out}</span><span class="nav-text">Logout</span></a>
  </div>
  `;

  function getSidebarShellHtml() {
    return `<button type="button" class="toggle-btn" id="sidebarToggle" aria-label="Open navigation" aria-controls="sidebar" aria-expanded="false"><span class="toggle-btn__icon" data-admin-icon="menu" data-admin-icon-size="18" aria-hidden="true"></span><span class="toggle-btn__label">Menu</span></button>
<div class="sidebar" id="sidebar" data-nav-version="${ADMIN_NAV_VERSION}">
  <div class="sidebar-top">
    ${SIDEBAR_TOP_HTML.trim()}
  </div>
  <div class="sidebar-main">
    <nav class="sidebar-nav" aria-label="Admin navigation">
      ${NAV_BODY_HTML.trim()}
    </nav>
  </div>
  ${SIDEBAR_FOOTER_HTML.trim()}
</div>`;
  }

  function hydrateSidebarNav() {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return false;

    const hasRail = !!sidebar.querySelector(".sidebar-rail");
    const hasFooter = !!sidebar.querySelector(".sidebar-footer");
    const hasLogout = !!sidebar.querySelector("#logoutLink, .logout-link");
    const hasClassicLabels = !!sidebar.querySelector(".nav-group-label");
    if (
      sidebar.dataset.navVersion === ADMIN_NAV_VERSION &&
      !hasRail &&
      hasFooter &&
      hasLogout &&
      hasClassicLabels
    ) {
      document.dispatchEvent(new CustomEvent("adminNavHydrated"));
      return true;
    }

    const top = sidebar.querySelector(".sidebar-top");
    if (top) {
      top.innerHTML = SIDEBAR_TOP_HTML.trim();
    } else {
      const topEl = document.createElement("div");
      topEl.className = "sidebar-top";
      topEl.innerHTML = SIDEBAR_TOP_HTML.trim();
      sidebar.insertBefore(topEl, sidebar.firstChild);
    }

    let mainHost = sidebar.querySelector(".sidebar-main");
    if (!mainHost) {
      mainHost = document.createElement("div");
      mainHost.className = "sidebar-main";
      const afterTop = sidebar.querySelector(".sidebar-top");
      if (afterTop && afterTop.nextSibling) {
        sidebar.insertBefore(mainHost, afterTop.nextSibling);
      } else {
        sidebar.appendChild(mainHost);
      }
    }

    const rail = mainHost.querySelector(".sidebar-rail");
    if (rail) rail.remove();

    let navHost = mainHost.querySelector(".sidebar-nav") || sidebar.querySelector(".sidebar-nav");
    if (!navHost) {
      navHost = document.createElement("nav");
      navHost.className = "sidebar-nav";
      navHost.setAttribute("aria-label", "Admin navigation");
      mainHost.appendChild(navHost);
    } else if (navHost.parentElement !== mainHost) {
      mainHost.appendChild(navHost);
    }
    navHost.innerHTML = NAV_BODY_HTML.trim();

    let footer = sidebar.querySelector(".sidebar-footer");
    if (!footer) {
      const wrap = document.createElement("div");
      wrap.innerHTML = SIDEBAR_FOOTER_HTML.trim();
      footer = wrap.firstElementChild;
      sidebar.appendChild(footer);
    } else {
      footer.outerHTML = SIDEBAR_FOOTER_HTML.trim();
      footer = sidebar.querySelector(".sidebar-footer");
    }
    // Guarantee Account footer (theme toggle + logout) is last and visible.
    if (footer && footer.parentElement === sidebar) {
      sidebar.appendChild(footer);
    }

    Array.from(sidebar.children).forEach((child) => {
      if (
        child.classList.contains("sidebar-top") ||
        child.classList.contains("sidebar-main") ||
        child.classList.contains("sidebar-footer") ||
        child.id === "sidebarToggle"
      ) {
        return;
      }
      if (
        child.matches &&
        (child.matches("a") ||
          child.matches("button") ||
          child.matches(".nav-group") ||
          child.matches(".nav-group-title") ||
          child.matches(".sidebar-nav") ||
          child.matches(".sidebar-rail") ||
          child.matches(".sidebar-drafts"))
      ) {
        child.remove();
      }
    });

    sidebar.dataset.navVersion = ADMIN_NAV_VERSION;
    document.dispatchEvent(new CustomEvent("adminNavHydrated"));
    return true;
  }

  window.AdminNav = {
    VERSION: ADMIN_NAV_VERSION,
    getSidebarShellHtml,
    getNavBodyHtml: () => NAV_BODY_HTML,
    hydrate: hydrateSidebarNav
  };
})();

/* Existing-route contract for regression tests (not a second nav):
data-nav-path="/admin/dashboard"
data-nav-path="/admin/editorial-review"
data-nav-path="/admin/recruitments"
data-nav-path="/admin/seo-diagnostics"
data-nav-path="/admin/seo-monitoring"
Recruitment Manager
Shared Preview
Automation Control Center
Review Queue
Three UI areas over one backend (no duplicated screens; every link is an existing route):
Manual Workbench (data-nav-area="manual"):
  Gemini App / Web prompts are built in Recruitment Detail → Add Stage. The sidebar does not link /admin/gemini.
  My Drafts -> /generator#drafts
  Preview & Publish -> /generator (the only Manual Publish screen; POST /api/admin/pages)
  PDF extraction, extraction templates and draft templates are retired (not in the sidebar).
  Draft Review of a saved draft opens in the Generator: /generator?draftId=<id>&recruitmentId=<id>&review=draft (linked from My Drafts).
Automation Center (data-nav-area="automation"; automation stays DORMANT / OFF):
  Automation Control Center -> /admin/automation-control-center (single sidebar module; nested ACC URLs stay active on this item)
  Official Sources -> /admin/monitoring (edit and save; ACC /sources redirects there)
  Monitoring nested pages stay on this item: /admin/monitoring/updates, /admin/monitoring/activity
Shared Workspace (data-nav-area="shared"):
  Review Center -> /admin/recruitment-review-queue (canonical active nav for RRQ; origin filter Monitoring / Unknown)
  Matching & Proposals is a Review Center filter only (/admin/recruitment-review-queue?status=needs_matching&origin=automation); not a sidebar item
  Recruitments -> /admin/recruitments (All Recruitments, New Recruitment, Recruitment Details; the Recruitment Manager workspace)
  General Pages -> /admin/general-pages (All General Pages, New General Page, Drafts, Trash). General Page drafts are not /generator#drafts.
  Published Pages -> /admin/published-pages (Live Pages, All Pages, search and ownership filters)
  Editorial Review, Media Library
  Identity & Stage Rules -> /admin/automation-rules (formerly "Matching Rules"; previews only, never publishes)
  Retired, not linked: /admin/template-builder, /admin/draft-templates
Monitoring section switcher (in-page) still links /admin/monitoring, /admin/monitoring/updates, /admin/monitoring/activity.
Legacy Monitoring hashes on /admin/monitoring redirect to nested routes:
  #recentUpdates -> /admin/monitoring/updates
  #monitoringActivity -> /admin/monitoring/activity
Editorial Review / Review Queue -> /admin/editorial-review
Legacy /admin/page-manager -> redirects to /admin/published-pages (a recruitment page's ?q=slug opens its Recruitment Details)
Legacy /trash -> redirects to /admin/general-pages?view=trash
Legacy /admin/recruitments?section=general|published|standalone -> redirects to the matching page (a recruitment_id / mode link stays on Recruitments)
Media Library -> /admin/media (site-hosted PDF/image uploads; legacy /upload redirects here)
ACC child pages keep their in-page switcher:
  /admin/automation-control-center/recruitments
  /admin/automation-control-center/reviews
  /admin/automation-control-center/drafts
  /admin/automation-control-center/queue
  /admin/automation-control-center/insights
  /admin/automation-control-center/health
  /admin/automation-control-center/flow-status
  /admin/automation-control-center/pipeline
  /admin/automation-control-center/openai-draft
  /admin/automation-control-center/logs
  /admin/automation-control-center/controls
  /admin/automation-control-center/gemini-api
Legacy ACC hashes on the overview page redirect to the dedicated nested routes.
All Recruitments / Recruitments -> /admin/recruitments (primary recruitment workspace)
Needs Matching -> Review Center filter only (/admin/recruitment-review-queue?status=needs_matching); not a separate sidebar item
Event Timeline -> selected recruitment events on /admin/recruitments (#eventTimeline scrolls to events; not a second workspace)
Shared Preview -> embedded in /admin/recruitments detail and /admin/editorial-review (no standalone page)
Sessions -> /admin/sessions
*/
