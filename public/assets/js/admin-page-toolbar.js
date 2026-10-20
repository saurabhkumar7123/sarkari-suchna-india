/**
 * Shared admin page toolbar — refresh wiring, plus the "Updated HH:MM:SS" label
 * on pages that opt in with <body data-admin-last-updated="1"> (Dashboard only).
 */
(function () {
  if (!window.AdminEnhancements || !window.AdminEnhancements.isEnabled()) return;

  let lastUpdatedAt = null;

  function showsLastUpdatedLabel() {
    return !!(document.body && document.body.dataset.adminLastUpdated === "1");
  }

  function formatUpdated(d) {
    if (!d) return "Not loaded yet";
    return `Updated ${d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
  }

  function ensureLastUpdatedEl() {
    if (!showsLastUpdatedLabel()) return null;
    let el = document.getElementById("adminLastUpdated");
    if (el) return el;
    const host = document.querySelector(".admin-header-actions") || document.querySelector(".admin-right");
    if (!host) return null;
    el = document.createElement("span");
    el.id = "adminLastUpdated";
    el.className = "admin-last-updated";
    el.setAttribute("aria-live", "polite");
    host.insertBefore(el, host.firstChild);
    return el;
  }

  function markUpdated() {
    lastUpdatedAt = new Date();
    const el = ensureLastUpdatedEl();
    if (el) el.textContent = formatUpdated(lastUpdatedAt);
    window.AdminIdleSession?.touch?.();
  }

  function wireRefreshButtons() {
    const selectors = [
      "#dashboardRefreshBtn",
      "#refreshSitesBtn",
      "#trashRefreshBtn",
    "#trashRefreshBtn2",
    "#refreshActivityBtn",
    "#managerRefreshBtn",
    "#homepageMgmtRefreshBtn",
    ".header-action-btn[data-admin-refresh]"
    ];
    selectors.forEach((sel) => {
      document.querySelectorAll(sel).forEach((btn) => {
        if (btn.dataset.toolbarBound === "1") return;
        btn.dataset.toolbarBound = "1";
        btn.addEventListener("click", () => {
          setTimeout(markUpdated, 0);
        });
      });
    });
  }

  function init() {
    ensureLastUpdatedEl();
    wireRefreshButtons();
    if (typeof window.adminPageRefreshHandler === "function") {
      markUpdated();
    }
  }

  window.AdminPageToolbar = {
    markUpdated,
    init,
    wireRefreshButtons
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
