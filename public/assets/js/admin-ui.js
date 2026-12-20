(function () {
  if (window.AdminUI) return;

  const CONFIRM_CSS_ID = "adminConfirmCssLink";
  const TOAST_HOST_ID = "adminToastHost";
  const MODAL_HOST_ID = "adminConfirmModalHost";
  const MODAL_Z_INDEX = "99999";

  const VARIANT_META = {
    danger: { icon: "trash", btnClass: "admin-dialog__btn--danger" },
    safe: { icon: "undo", btnClass: "admin-dialog__btn--safe" },
    default: { icon: "info", btnClass: "admin-dialog__btn--primary" }
  };

  function dialogIcon(name) {
    if (window.AdminIcons && typeof window.AdminIcons.svg === "function") {
      return window.AdminIcons.svg(name, { size: 22 });
    }
    return "";
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatConfirmLabel(label) {
    const text = String(label || "Confirm").trim() || "Confirm";
    return text.replace(/^✓\s*/, "") || "Confirm";
  }

  function getStandaloneSidebarLeft() {
    if (!document.body.classList.contains("standalone-admin-page")) return 0;
    if (window.matchMedia("(max-width: 768px)").matches) return 0;
    const sidebar = document.getElementById("sidebar");
    if (sidebar) {
      const width = sidebar.getBoundingClientRect().width;
      if (width > 0) return Math.round(width);
    }
    return document.body.classList.contains("sidebar-collapsed") ? 72 : 338;
  }

  function layoutModalHost(host) {
    const left = getStandaloneSidebarLeft();
    host.style.position = "fixed";
    host.style.top = "0";
    host.style.right = "0";
    host.style.bottom = "0";
    host.style.left = `${left}px`;
    host.style.width = "auto";
    host.style.zIndex = MODAL_Z_INDEX;
  }

  function ensureConfirmCss() {
    if (document.getElementById(CONFIRM_CSS_ID)) return;
    const link = document.createElement("link");
    link.id = CONFIRM_CSS_ID;
    link.rel = "stylesheet";
    link.href = "/css/admin/admin-confirm.css?v=7";
    document.head.appendChild(link);
  }

  function ensureStyles() {
    if (document.querySelector('link[href*="/css/admin/admin-confirm.css"]')) return;
    ensureConfirmCss();
  }

  function ensureToastHost() {
    let host = document.getElementById(TOAST_HOST_ID);
    if (host) return host;
    host = document.createElement("div");
    host.id = TOAST_HOST_ID;
    document.body.appendChild(host);
    return host;
  }

  function toast(message, type = "info", timeout = 2600) {
    ensureStyles();
    const host = ensureToastHost();
    const el = document.createElement("div");
    el.className = `admin-toast ${type}`;
    el.textContent = String(message || "");
    host.appendChild(el);
    requestAnimationFrame(() => el.classList.add("show"));
    setTimeout(() => {
      el.classList.remove("show");
      setTimeout(() => el.remove(), 180);
    }, timeout);
  }

  function ensureModalHost() {
    let host = document.getElementById(MODAL_HOST_ID);
    if (!host) {
      host = document.createElement("div");
      host.id = MODAL_HOST_ID;
    }
    document.body.appendChild(host);
    return host;
  }

  function closeModal() {
    const host = document.getElementById(MODAL_HOST_ID);
    if (!host) return;
    host.classList.remove("show");
    host.innerHTML = "";
    host.removeAttribute("style");
    document.body.classList.remove("admin-confirm-open");
    document.removeEventListener("keydown", closeModal._onKeydown);
  }

  function resolveVariant(options) {
    if (options.variant) return String(options.variant);
    if (options.warnText === "") return "safe";
    return "default";
  }

  /**
   * Shared confirmation modal.
   * - Click Confirm / Cancel (no "type WORD to confirm" gate).
   * - Optional reason textarea when minLength > 0 (reasonConfirm).
   * - Optional onConfirm(async): keeps modal open, disables Confirm (loading),
   *   closes only after success; Cancel/close abort without running the action.
   */
  function confirmModal(options = {}) {
    ensureStyles();
    const host = ensureModalHost();
    layoutModalHost(host);

    const title = String(options.title || "Confirm action");
    const details = String(options.details || "");
    const warnText = String(options.warnText || "");
    const minLength = Math.max(0, Number(options.minLength) || 0);
    const inputLabel = String(options.inputLabel || "");
    const inputPlaceholder = String(options.inputPlaceholder || "");
    const confirmLabel = formatConfirmLabel(options.confirmLabel || "Confirm");
    const loadingLabel = String(options.loadingLabel || "Working…");
    const isReason = minLength > 0;
    const hasInput = isReason;
    const variant = resolveVariant(options);
    const meta = VARIANT_META[variant] || VARIANT_META.default;
    const reasonLabel = inputLabel || `Reason (${minLength}+ characters)`;
    const onConfirm = typeof options.onConfirm === "function" ? options.onConfirm : null;

    return new Promise((resolve) => {
      host.innerHTML = `
        <div class="admin-dialog" role="dialog" aria-modal="true" aria-labelledby="adminDialogTitle" data-variant="${escapeHtml(variant)}">
          <button type="button" class="admin-dialog__close" id="adminConfirmClose" aria-label="Close">${dialogIcon("x") || "×"}</button>
          <div class="admin-dialog__icon" aria-hidden="true">${dialogIcon(meta.icon)}</div>
          <h3 class="admin-dialog__title" id="adminDialogTitle">${escapeHtml(title)}</h3>
          ${details ? `<p class="admin-dialog__message">${escapeHtml(details)}</p>` : ""}
          ${warnText ? `<p class="admin-dialog__alert">${escapeHtml(warnText)}</p>` : ""}
          ${isReason ? `
            <div class="admin-dialog__typed admin-dialog__typed--reason">
              <label class="admin-dialog__typed-label" for="adminConfirmInput">${escapeHtml(reasonLabel)}</label>
              <textarea class="admin-dialog__input admin-dialog__textarea" id="adminConfirmInput" rows="3" maxlength="500" placeholder="${escapeHtml(inputPlaceholder || reasonLabel)}" autocomplete="off" spellcheck="true"></textarea>
              <p class="admin-dialog__hint" id="adminConfirmHint" aria-live="polite">0 / ${minLength} characters minimum</p>
            </div>
          ` : ""}
          <div class="admin-dialog__actions">
            <button type="button" class="admin-dialog__btn admin-dialog__btn--ghost" id="adminConfirmCancel">Cancel</button>
            <button type="button" class="admin-dialog__btn ${meta.btnClass}" id="adminConfirmOk" ${hasInput ? "disabled" : ""}>${escapeHtml(confirmLabel)}</button>
          </div>
        </div>
      `;

      host.classList.add("show");
      document.body.classList.add("admin-confirm-open");

      const dialog = host.querySelector(".admin-dialog");
      const input = document.getElementById("adminConfirmInput");
      const hint = document.getElementById("adminConfirmHint");
      const cancelBtn = document.getElementById("adminConfirmCancel");
      const closeBtn = document.getElementById("adminConfirmClose");
      const okBtn = document.getElementById("adminConfirmOk");
      let settled = false;
      let busy = false;

      const finish = (state) => {
        if (settled || busy) return;
        settled = true;
        closeModal();
        resolve(state);
      };

      const setBusy = (next) => {
        busy = next;
        if (!okBtn) return;
        okBtn.disabled = next || (isReason && String(input?.value || "").trim().length < minLength);
        if (cancelBtn) cancelBtn.disabled = next;
        if (closeBtn) closeBtn.disabled = next;
        okBtn.classList.toggle("admin-btn-loading", next);
        okBtn.textContent = next ? loadingLabel : confirmLabel;
      };

      closeModal._onKeydown = (e) => {
        if (e.key === "Escape" && !busy) finish(false);
      };
      document.addEventListener("keydown", closeModal._onKeydown);

      if (input) {
        input.focus();
        input.addEventListener("input", () => {
          if (busy) return;
          const value = String(input.value || "").trim();
          const valid = value.length >= minLength;
          okBtn.disabled = !valid;
          input.classList.toggle("is-valid", valid);
          if (hint) {
            hint.textContent = valid
              ? `${value.length} characters — ready to confirm`
              : `${value.length} / ${minLength} characters minimum`;
          }
        });
      } else {
        okBtn?.focus();
      }

      const runConfirm = async () => {
        if (busy || settled || !okBtn || okBtn.disabled) return;
        let reasonValue = null;
        if (isReason) {
          reasonValue = String(input?.value || "").trim();
          if (reasonValue.length < minLength) return;
        }
        if (!onConfirm) {
          finish(isReason ? reasonValue : true);
          return;
        }
        setBusy(true);
        try {
          await onConfirm(isReason ? reasonValue : true);
          settled = true;
          closeModal();
          resolve(isReason ? reasonValue : true);
        } catch (err) {
          setBusy(false);
          const msg = err && err.message ? err.message : "Something went wrong";
          toast(msg, "error");
        }
      };

      cancelBtn?.addEventListener("click", () => finish(false));
      closeBtn?.addEventListener("click", () => finish(false));
      okBtn?.addEventListener("click", () => {
        void runConfirm();
      });
      host.addEventListener("click", (e) => {
        if (e.target === host) finish(false);
      }, { once: true });
      dialog?.addEventListener("click", (e) => e.stopPropagation());
    });
  }

  function simpleConfirm(options = {}) {
    return confirmModal({
      title: String(options.title || "Confirm"),
      warnText: options.warnText !== undefined ? String(options.warnText) : "This action cannot be undone",
      details: String(options.details || ""),
      confirmLabel: String(options.confirmLabel || "Confirm"),
      loadingLabel: options.loadingLabel,
      onConfirm: options.onConfirm,
      variant: options.variant
    });
  }

  /**
   * Compatibility alias for former "Type WORD to confirm" dialogs.
   * requireText is ignored; confirmation is a two-step Cancel / ✓ Confirm modal.
   */
  function typedConfirm(options = {}) {
    return confirmModal({
      title: String(options.title || "Confirm action"),
      warnText: String(options.warnText || "This cannot be undone."),
      details: String(options.details || ""),
      confirmLabel: String(options.confirmLabel || "Confirm"),
      loadingLabel: options.loadingLabel,
      onConfirm: options.onConfirm,
      variant: String(options.variant || "danger")
    });
  }

  /** Free-text reason dialog. Resolves to trimmed reason string, or false if cancelled. */
  function reasonConfirm(options = {}) {
    const minLength = Math.max(1, Number(options.minLength) || 10);
    return confirmModal({
      title: String(options.title || "Confirm"),
      warnText: options.warnText !== undefined ? String(options.warnText) : "",
      details: String(options.details || ""),
      minLength,
      inputLabel: String(options.inputLabel || `Reason (${minLength}+ characters)`),
      inputPlaceholder: String(options.inputPlaceholder || ""),
      confirmLabel: String(options.confirmLabel || "Confirm"),
      loadingLabel: options.loadingLabel,
      onConfirm: options.onConfirm,
      variant: options.variant || "default"
    });
  }

  function confirmDelete(options = {}) {
    const count = Number(options.count) || 1;
    const confirmLabel = String(options.confirmLabel || "Confirm");
    return simpleConfirm({
      title: String(options.title || "Confirm delete"),
      warnText: "Permanent action — data cannot be recovered.",
      details: count > 1
        ? `You are deleting ${count} items.`
        : "Please confirm you want to delete this item.",
      confirmLabel,
      loadingLabel: options.loadingLabel,
      onConfirm: options.onConfirm,
      variant: "danger"
    });
  }

  function confirmMoveToTrash(options = {}) {
    const count = Number(options.count) || 1;
    return simpleConfirm({
      title: String(options.title || (count > 1 ? "Move pages to trash" : "Move page to trash")),
      warnText: "You can restore from Trash anytime.",
      details: count > 1
        ? `${count} selected pages will be hidden from the site.`
        : "This page will be hidden from the site and moved to Trash.",
      confirmLabel: String(options.confirmLabel || "Move to trash"),
      variant: "danger"
    });
  }

  async function withLoading(button, action, loadingText = "Processing...") {
    if (!button || typeof action !== "function") {
      return action();
    }
    const prevText = button.textContent;
    button.disabled = true;
    button.classList.add("admin-btn-loading");
    button.textContent = loadingText;
    try {
      return await action();
    } finally {
      button.disabled = false;
      button.classList.remove("admin-btn-loading");
      button.textContent = prevText;
    }
  }

  window.AdminUI = {
    escapeHtml,
    toastSuccess: (message) => toast(message || "Action completed successfully", "success"),
    toastError: (message) => toast(message || "Something went wrong", "error"),
    toastInfo: (message) => toast(message || "", "info"),
    simpleConfirm,
    typedConfirm,
    reasonConfirm,
    confirmDelete,
    confirmMoveToTrash,
    withLoading,
    formatConfirmLabel
  };
})();
