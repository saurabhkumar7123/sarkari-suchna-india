/* Recruitment Details → Canonical Public Page. Information → Published Page shows the read-only state
 * (live / In Trash, URL, versions, pending update, HTML file); Actions → Canonical Page holds the only
 * Take Offline / Restore / HTML recovery controls for a recruitment page. Content changes stay
 * Add Stage → Combined Update Draft → Generator → Manual Publish. */
(function () {
  "use strict";

  const STATUS_TEXT = {
    live: ["Live", "is-published"],
    in_trash: ["In Trash", "is-in_trash"],
    none: ["Not published yet", ""],
    ambiguous: ["Repair: several pages", "is-warn"]
  };
  const HTML_TEXT = {
    in_sync: "In sync with the published page",
    html_missing: "File missing — recover it from the published page",
    html_stale: "File differs from the published page — recover it",
    db_content_missing: "No stored HTML on the page row",
    unknown: "Could not be checked"
  };

  let current = null;
  let canonical = null;
  let openForm = null;
  let pendingNote = null;

  const byId = (id) => document.getElementById(id);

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
    return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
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
      throw err;
    }
    return body.data;
  }

  function setStatus(status) {
    const el = byId("rmCanonicalStatus");
    if (!el) return;
    const [text, cls] = STATUS_TEXT[status] || ["—", ""];
    el.textContent = text;
    el.className = `rom-status${cls ? ` ${cls}` : ""}`;
  }

  function formHtml(kind, c) {
    const restore = kind === "restore";
    return `
      <form class="rm-canonical__form" data-rm-form="${kind}">
        <p class="rom-overview-meta">${
          restore
            ? `/${esc(c.page.slug)} returns to the public site with exactly the HTML it had when it went offline. Slug, versions and stage events are unchanged.`
            : `/${esc(c.page.slug)} leaves the public site (404) and moves to Trash. Content, slug, version history and the recruitment / stage binding are kept; Restore brings it back unchanged.`
        }</p>
        <label>Reason (required, 10+ characters — kept in the audit log)
          <textarea name="reason" maxlength="500" required></textarea>
        </label>
        <div class="rom-form-actions">
          <button type="submit" class="header-action-btn${restore ? " header-action-btn--primary rom-success" : " rom-warn"}">${restore ? "Restore page" : "Take Offline"}</button>
          <button type="button" class="header-action-btn rom-secondary" data-rm-action="cancel">Cancel</button>
        </div>
      </form>`;
  }

  function renderInfo(c) {
    const rows = [];
    if (c.page) {
      rows.push(["Page", `/${esc(c.page.slug)} · Page ID ${esc(c.page.id)}`]);
      rows.push(["Public URL", c.status === "live" ? `<code>${esc(c.page.publicUrl)}</code>` : "Offline while the page is in Trash"]);
      rows.push(["Binding", `Recruitment #${esc(c.recruitmentId)}${c.page.recruitmentEventId ? ` · stage event #${esc(c.page.recruitmentEventId)}` : ""}`]);
      rows.push([
        "Published versions",
        c.versionStoreReady
          ? `${esc(c.versions.count)} earlier version${c.versions.count === 1 ? "" : "s"}${c.versions.latest ? ` · latest v${esc(c.versions.latest.versionNo)} (${esc(when(c.versions.latest.createdAt))})` : ""} — see History → Published Version History`
          : "Version store not migrated"
      ]);
    }
    rows.push([
      "Pending update",
      c.openUpdate
        ? `#${esc(c.openUpdate.id)} · ${esc(c.openUpdate.eventType)} · ${esc(String(c.openUpdate.status).replace(/_/g, " "))} — continue it in Actions → Stage Update`
        : "None"
    ]);
    if (c.html) rows.push(["HTML file", esc(HTML_TEXT[c.html.state] || c.html.state)]);

    const parts = [];
    if (c.status === "in_trash") {
      parts.push(
        `<div class="rm-canonical__trash"><strong>In Trash.</strong> This is still the canonical page of the recruitment — it is not missing or unbound. Add Stage and a new first page are blocked until it is restored (Actions → Canonical Page).</div>`
      );
    }
    if (c.status === "ambiguous") {
      parts.push(
        `<p class="rom-validation is-warn">Several pages are bound to this recruitment (${esc(
          [...c.livePages, ...c.trashedPages].map((p) => `/${p.slug}${p.inTrash ? " (Trash)" : ""}`).join(", ")
        )}). Add Stage and Manual Publish stay blocked until exactly one canonical page remains — check the Data integrity report on the Recruitments list (manual review; pages are never moved automatically).</p>`
      );
    }
    if (c.status === "none") {
      parts.push('<p class="rom-overview-meta">No page yet.</p>');
    }
    parts.push(`<dl class="rm-canonical__grid">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`);
    return parts.join("");
  }

  function renderActions(c, note, isError) {
    const parts = [];
    const buttons = [];
    if (c.status === "live") {
      buttons.push(
        c.actions.takeOffline.allowed
          ? `<button type="button" class="header-action-btn rom-warn" data-rm-action="take-offline">Take Offline</button>`
          : `<button type="button" class="header-action-btn rom-secondary" disabled title="${esc(c.actions.takeOffline.reason || "")}">Take Offline</button>`
      );
      if (c.actions.htmlRecovery.allowed) buttons.push(`<button type="button" class="header-action-btn header-action-btn--primary" data-rm-action="recover">Recover HTML file</button>`);
      else buttons.push(`<button type="button" class="header-action-btn rom-secondary" data-rm-action="html-check">Re-check HTML file</button>`);
    }
    if (c.status === "in_trash") {
      buttons.push(
        c.actions.restore.allowed
          ? `<button type="button" class="header-action-btn header-action-btn--primary rom-success" data-rm-action="restore">Restore</button>`
          : `<button type="button" class="header-action-btn rom-secondary" disabled title="${esc(c.actions.restore.reason || "")}">Restore</button>`
      );
    }
    buttons.push(`<button type="button" class="header-action-btn header-action-btn--ghost" data-rm-action="delete-rules">Permanent delete is blocked</button>`);
    if (buttons.length) parts.push(`<div class="rom-form-actions rom-actions-row">${buttons.join("")}</div>`);
    const blocked =
      (c.status === "live" && !c.actions.takeOffline.allowed && c.actions.takeOffline.reason) ||
      (c.status === "in_trash" && !c.actions.restore.allowed && c.actions.restore.reason);
    if (blocked) parts.push(`<p class="rom-overview-meta">${esc(blocked)}</p>`);
    if (c.status === "none") parts.push('<p class="rom-overview-meta">No published page yet — nothing to take offline or restore.</p>');
    if (c.status === "ambiguous") parts.push('<p class="rom-overview-meta">Several pages are bound — see Information → Published Page. No page action is offered until one canonical page remains.</p>');
    if (openForm && c.page) parts.push(formHtml(openForm, c));
    if (note) parts.push(`<p class="rom-validation${isError ? " is-warn" : ""}" role="status">${esc(note)}</p>`);
    return parts.join("");
  }

  function render(note, isError) {
    const host = byId("rmCanonicalLifecycle");
    const actionsHost = byId("rmCanonicalActions");
    if (!host) return;
    const setActions = (html) => {
      if (actionsHost) actionsHost.innerHTML = html;
    };
    if (!current || !current.id) {
      host.innerHTML = "";
      setActions("");
      setStatus(null);
      return;
    }
    if (!canonical) {
      setStatus(null);
      const loading = `<p class="rom-validation${note ? " is-warn" : ""}">${esc(note || "Loading canonical page…")}</p>`;
      host.innerHTML = loading;
      setActions(loading);
      return;
    }
    setStatus(canonical.status);
    host.innerHTML = renderInfo(canonical);
    setActions(renderActions(canonical, note, isError));
  }

  async function refresh(note, isError) {
    if (!current || !current.id) return render();
    try {
      canonical = await api(`/api/admin/recruitments/${encodeURIComponent(current.id)}/canonical-page`);
      render(note, isError);
    } catch (err) {
      canonical = null;
      render(err.message, true);
    }
  }

  async function submit(kind, reason) {
    if (!canonical || !canonical.page) return;
    const endpoint = kind === "restore" ? "restore" : "take-offline";
    try {
      const data = await api(`/api/admin/recruitments/${encodeURIComponent(current.id)}/canonical-page/${endpoint}`, {
        method: "POST",
        body: { page_id: canonical.page.id, reason, confirm: true }
      });
      openForm = null;
      canonical = data;
      const msg =
        kind === "restore"
          ? data.restore && data.restore.htmlWritten === false
            ? "Restored, but the HTML file could not be written — use Recover HTML file."
            : "Restored with its stored published HTML."
          : "The page is offline (in Trash). Restore brings it back unchanged.";
      pendingNote = { text: msg, isError: Boolean(data.restore && data.restore.htmlWritten === false) };
      render(pendingNote.text, pendingNote.isError);
      document.dispatchEvent(new CustomEvent("recruitment:reload"));
    } catch (err) {
      render(err.message, true);
    }
  }

  async function recover() {
    if (!canonical || !canonical.page) return;
    try {
      const out = await api(`/api/admin/recruitments/${encodeURIComponent(current.id)}/canonical-page/html-recovery`, {
        method: "POST",
        body: { page_id: canonical.page.id, ...(canonical.html && canonical.html.expectedContentSha256 ? { expectedContentSha256: canonical.html.expectedContentSha256 } : {}) }
      });
      await refresh(out && out.recovered ? "HTML file rewritten from the published page." : "HTML file was already in sync.");
    } catch (err) {
      render(err.message, true);
    }
  }

  document.addEventListener("recruitment:selected", (e) => {
    const detail = e.detail || {};
    const next = detail.recruitment || null;
    if (!next || !current || String(next.id) !== String(current.id)) openForm = null;
    const keepNote = pendingNote && current && next && String(next.id) === String(current.id) ? pendingNote : null;
    pendingNote = null;
    current = next;
    canonical = detail.canonicalPage || null;
    if (!current) return render();
    if (canonical) render(keepNote && keepNote.text, keepNote && keepNote.isError);
    else refresh(keepNote && keepNote.text, keepNote && keepNote.isError);
  });

  document.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target.closest("[data-rm-action]") : null;
    if (!t || !byId("rmCanonicalActions")?.contains(t)) return;
    const action = t.getAttribute("data-rm-action");
    if (action === "take-offline" || action === "restore") {
      openForm = action;
      render();
      byId("rmCanonicalActions")?.querySelector("textarea")?.focus();
    } else if (action === "cancel") {
      openForm = null;
      render();
    } else if (action === "recover") recover();
    else if (action === "html-check") refresh("HTML file status re-checked.");
    else if (action === "delete-rules") openDeleteRules();
  });

  async function openDeleteRules() {
    if (!window.AdminDeleteGuide || !current) return;
    const c = canonical || {};
    const choice = await window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildCanonicalGuide({
      pageId: c.page && c.page.id,
      slug: c.page && c.page.slug,
      title: c.page && c.page.slug ? `/${c.page.slug}` : "Canonical page",
      status: c.status || "none",
      recruitmentId: current.id,
      takeOfflineAllowed: Boolean(c.actions && c.actions.takeOffline && c.actions.takeOffline.allowed)
    }));
    if (choice === "take_offline" && c.status === "live" && c.actions && c.actions.takeOffline && c.actions.takeOffline.allowed) {
      openForm = "take-offline";
      render();
      byId("rmCanonicalActions")?.querySelector("textarea")?.focus();
    }
  }

  document.addEventListener("submit", (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || !form.hasAttribute("data-rm-form")) return;
    e.preventDefault();
    const reason = String((form.elements.namedItem("reason") || {}).value || "").trim();
    if (reason.length < 10) {
      let hint = form.querySelector(".rom-validation");
      if (!hint) {
        hint = document.createElement("p");
        hint.className = "rom-validation is-warn";
        hint.setAttribute("role", "alert");
        form.appendChild(hint);
      }
      hint.textContent = "Give a reason of at least 10 characters.";
      return;
    }
    submit(form.getAttribute("data-rm-form"), reason);
  });
})();
