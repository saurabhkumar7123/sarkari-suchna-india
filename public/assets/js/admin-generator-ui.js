/**
 * Generator-only UI: sticky publish bar, top toolbar Search popover,
 * show Live Preview only after Preview action.
 * Presentation only — does not replace generator.js handlers.
 */
(function () {
  function setPreviewCloseVisible(visible) {
    const closeBtn = document.getElementById("mobilePreviewCloseBtn");
    if (!closeBtn) return;
    closeBtn.hidden = !visible;
    if (!visible) closeBtn.textContent = "Close";
  }

  function showGeneratorPreview() {
    document.body.classList.add("generator-preview-visible");
    const panel = document.getElementById("gen-step-preview");
    if (panel) {
      panel.classList.remove("is-preview-collapsed");
      panel.setAttribute("aria-hidden", "false");
    }
    setPreviewCloseVisible(true);
  }

  function hideGeneratorPreview() {
    document.body.classList.remove("generator-preview-visible");
    document.body.classList.remove("generator-mobile-preview-open");
    document.body.classList.remove("generator-mobile-preview-from-fs");
    const panel = document.getElementById("gen-step-preview");
    if (panel) {
      panel.classList.add("is-preview-collapsed");
      panel.setAttribute("aria-hidden", "true");
    }
    setPreviewCloseVisible(false);
  }

  window.showGeneratorPreview = showGeneratorPreview;
  window.hideGeneratorPreview = hideGeneratorPreview;

  function ensurePreviewClosedByDefault() {
    if (String(window.location.hash || "") === "#gen-step-preview") {
      showGeneratorPreview();
      return;
    }
    hideGeneratorPreview();
  }

  ensurePreviewClosedByDefault();

  /* Reveal Live Preview after existing Preview actions (handlers unchanged). */
  ["previewBtn", "editorFsPreviewBtn"].forEach((id) => {
    const btn = document.getElementById(id);
    if (!btn || btn.dataset.previewRevealBound === "1") return;
    btn.dataset.previewRevealBound = "1";
    btn.addEventListener("click", showGeneratorPreview);
  });

  const previewCloseBtn = document.getElementById("mobilePreviewCloseBtn");
  if (previewCloseBtn && previewCloseBtn.dataset.previewCloseBound !== "1") {
    previewCloseBtn.dataset.previewCloseBound = "1";
    previewCloseBtn.addEventListener("click", hideGeneratorPreview);
  }

  window.addEventListener("hashchange", () => {
    if (String(window.location.hash || "") === "#gen-step-preview") {
      showGeneratorPreview();
    }
  });

  /* Top toolbar popovers (Search). Hidden on /generator#drafts. */
  function isDraftsHash() {
    return String(window.location.hash || "").toLowerCase() === "#drafts";
  }

  const toolbar = document.getElementById("generatorToolbar");
  const tools = [
    {
      root: document.getElementById("pageSearchPanel"),
      toggle: document.getElementById("pageSearchToggle"),
      body: document.getElementById("pageSearchBody"),
      close: document.getElementById("pageSearchClose"),
      focusTarget: () => document.getElementById("pageSearch")
    }
  ].filter((tool) => tool.root && tool.toggle && tool.body);

  function isToolOpen(tool) {
    return !tool.body.hidden;
  }

  function setToolOpen(tool, open, options = {}) {
    const next = Boolean(open);
    if (next) {
      tools.forEach((other) => {
        if (other !== tool && isToolOpen(other)) setToolOpen(other, false);
      });
    }
    tool.body.hidden = !next;
    tool.toggle.setAttribute("aria-expanded", next ? "true" : "false");
    tool.root.classList.toggle("is-open", next);
    if (next) {
      const target = tool.focusTarget();
      if (target) window.setTimeout(() => target.focus(), 0);
    } else if (options.restoreFocus) {
      tool.toggle.focus();
    }
  }

  function closeAllTools(options) {
    tools.forEach((tool) => {
      if (isToolOpen(tool)) setToolOpen(tool, false, options);
    });
  }

  function syncToolbarForHash() {
    if (!toolbar) return;
    const onDrafts = isDraftsHash();
    toolbar.hidden = onDrafts;
    if (onDrafts) closeAllTools();
  }

  syncToolbarForHash();
  window.addEventListener("hashchange", syncToolbarForHash);

  if (toolbar && toolbar.dataset.toolsBound !== "1") {
    toolbar.dataset.toolsBound = "1";

    tools.forEach((tool) => {
      tool.toggle.addEventListener("click", (ev) => {
        if (isDraftsHash()) return;
        ev.preventDefault();
        setToolOpen(tool, !isToolOpen(tool));
      });
      tool.close?.addEventListener("click", (ev) => {
        ev.preventDefault();
        setToolOpen(tool, false, { restoreFocus: true });
      });
    });

    document.addEventListener("click", (ev) => {
      tools.forEach((tool) => {
        if (isToolOpen(tool) && !tool.root.contains(ev.target)) setToolOpen(tool, false);
      });
    });

    document.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape") return;
      const open = tools.find(isToolOpen);
      if (!open) return;
      ev.preventDefault();
      setToolOpen(open, false, { restoreFocus: true });
    });

    const suggestions = document.getElementById("pageSuggestions");
    const searchTool = tools.find((tool) => tool.root.id === "pageSearchPanel");
    suggestions?.addEventListener("click", (ev) => {
      const item = ev.target.closest("#pageSuggestions > div");
      if (searchTool && item && typeof item.onclick === "function") {
        window.setTimeout(() => setToolOpen(searchTool, false), 0);
      }
    });
  }

  if (!window.AdminEnhancements || !window.AdminEnhancements.isEnabled()) return;

  const bar = document.querySelector(".action-bar");
  if (bar) {
    bar.classList.add("is-sticky-publish");
    document.body.classList.add("has-sticky-publish-bar");
    document.getElementById("stickyDraftStatus")?.remove();
  }
})();
