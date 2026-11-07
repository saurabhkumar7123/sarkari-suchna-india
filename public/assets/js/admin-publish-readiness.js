/**
 * Generator — read-only "Publish readiness" panel for the saved draft.
 * Calls GET /api/admin/generator-drafts/:id/publish-readiness. Display only: it never enables,
 * disables or performs Manual Publish; the server re-checks everything at publish time.
 */
(function () {
  "use strict";

  const PANEL_ID = "generatorPublishReadiness";
  const STATE_TEXT = {
    pass: "Passed",
    blocked: "Blocked",
    needs_human: "Needs a decision",
    not_checked: "Not checked",
    not_applicable: "Not applicable"
  };
  const OVERALL_TEXT = {
    blocked: { title: "Blocked — Manual Publish will refuse" },
    needs_human_review: { title: "Needs a human decision" },
    not_checked: { title: "Readiness unknown — some checks could not run" },
    ready_by_checked_gates: { title: "Checked gates passed — not a publish permission" }
  };
  /** A result older than this is re-checked (window focus / timer); edits mark it stale at once. */
  const STALE_AFTER_MS = 120000;

  const EDITOR_AREAS = "#gen-step-basic, #gen-step-content";
  const NOT_EDITOR = "#generatorPublishReadiness, #generatorPublishChecks, #pageSearchPanel";

  let lastDraftId = null;
  let lastCheckedAt = 0;
  let inFlight = false;
  let unsavedSinceCheck = false;
  let recheckQueued = false;

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function currentDraftId() {
    const raw = String(document.getElementById("generatorDraftId")?.value || "").trim();
    const id = parseInt(raw, 10);
    return Number.isInteger(id) && id > 0 && String(id) === raw ? id : null;
  }

  function els() {
    return {
      panel: document.getElementById(PANEL_ID),
      body: document.getElementById(`${PANEL_ID}Body`),
      refresh: document.getElementById(`${PANEL_ID}Refresh`)
    };
  }

  function renderMessage(html) {
    const { body } = els();
    if (body) body.innerHTML = html;
    renderUnsaved();
  }

  /** Banner shown while the editor holds edits the readiness result did not see. */
  function renderUnsaved() {
    const { body } = els();
    if (!body) return;
    let banner = body.querySelector(".adm-readiness__unsaved");
    if (!unsavedSinceCheck) {
      if (banner) banner.remove();
      return;
    }
    if (!banner) {
      banner = document.createElement("p");
      banner.className = "adm-readiness__unsaved";
      banner.setAttribute("role", "status");
      banner.innerHTML =
        "<strong>Unsaved edits.</strong> This result is for the last saved draft. Save draft, then check again.";
      body.insertBefore(banner, body.firstChild);
    }
  }

  function markUnsaved(event) {
    const target = event && event.target;
    if (!target || typeof target.closest !== "function") return;
    if (!target.closest(EDITOR_AREAS) || target.closest(NOT_EDITOR)) return;
    if (!lastDraftId || unsavedSinceCheck) return;
    unsavedSinceCheck = true;
    renderUnsaved();
  }

  function render(data) {
    const overall = OVERALL_TEXT[data.overall] || OVERALL_TEXT.not_checked;
    const checks = Array.isArray(data.checks) ? data.checks : [];
    const notChecked = Array.isArray(data.notChecked) ? data.notChecked : [];
    const approval = data.approval || {};
    const items = Array.isArray(approval.reviewItems) ? approval.reviewItems : [];
    const when = data.evaluatedAt ? new Date(data.evaluatedAt) : null;
    renderMessage(`
      <div class="adm-readiness__overall is-${esc(data.overall)}" role="status">
        <strong>${esc(overall.title)}</strong>
      </div>
      <ul class="adm-readiness__checks">
        ${checks
          .map(
            (c) => `<li class="adm-readiness__check is-${esc(c.state)}">
              <span class="adm-readiness__state">${esc(STATE_TEXT[c.state] || c.state)}</span>
              <span class="adm-readiness__label">${esc(c.label)}</span>
              <span class="adm-readiness__msg">${esc(c.message || "")}${c.href ? ` <a href="${esc(c.href)}">Open draft checks</a>` : ""}</span>
            </li>`
          )
          .join("")}
      </ul>
      <p class="adm-readiness__note">${
        approval.requiredByServer === true
          ? "<strong>Approve is required for this draft</strong> (it comes from monitoring). "
          : approval.requiredByServer === false
            ? "Approve is not required for this draft. "
            : ""
      }${esc(approval.note || "")}${
        items.length ? ` Linked review items: ${items.map((r) => `#${esc(r.id)} ${esc(r.status || "—")}`).join(", ")}.` : ""
      }</p>
      <details class="adm-readiness__more">
        <summary>Checked only at Manual Publish (${notChecked.length})</summary>
        <ul>${notChecked.map((n) => `<li><strong>${esc(n.label)}</strong> — ${esc(n.detail)}</li>`).join("")}</ul>
      </details>
      <p class="adm-readiness__meta">Saved draft #${esc(data.draftId)}${
        when && !Number.isNaN(when.getTime()) ? ` · checked ${esc(when.toLocaleString())}` : ""
      }</p>
    `);
  }

  async function check(force) {
    const { panel, refresh } = els();
    if (!panel) return;
    const id = currentDraftId();
    if (!id) {
      panel.hidden = true;
      lastDraftId = null;
      return;
    }
    if (inFlight) {
      if (force) recheckQueued = true;
      return;
    }
    if (!force && id === lastDraftId) return;
    if (id !== lastDraftId) unsavedSinceCheck = false;
    lastDraftId = id;
    panel.hidden = false;
    inFlight = true;
    if (refresh) refresh.disabled = true;
    renderMessage('<p class="adm-readiness__loading">Checking the saved draft…</p>');
    try {
      const res =
        typeof window.adminSafeFetch === "function"
          ? await window.adminSafeFetch(`/api/admin/generator-drafts/${id}/publish-readiness`, { quiet: true })
          : null;
      if (res && res.success && res.data) {
        lastCheckedAt = Date.now();
        render(res.data);
      } else {
        const status = res && res.status ? ` (${res.status})` : "";
        renderMessage(
          `<p class="adm-readiness__error" role="alert">Readiness could not be checked${esc(status)}.</p>`
        );
      }
    } finally {
      inFlight = false;
      if (refresh) refresh.disabled = false;
      if (recheckQueued) {
        recheckQueued = false;
        check(true);
      }
    }
  }

  function init() {
    const { refresh } = els();
    if (refresh) refresh.addEventListener("click", () => check(true));
    document.addEventListener("input", markUnsaved, true);
    document.addEventListener("change", markUnsaved, true);
    document.addEventListener("generator:draft-saved", () => {
      unsavedSinceCheck = false;
      check(true);
    });
    check(false);
    const recheckIfStale = () => {
      if (lastDraftId && lastCheckedAt && Date.now() - lastCheckedAt > STALE_AFTER_MS) check(true);
    };
    window.addEventListener("focus", recheckIfStale);
    window.setInterval(() => {
      if (currentDraftId() !== lastDraftId) check(false);
      else recheckIfStale();
    }, 1500);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
