/* Recruitment Detail — Actions → Stage Update (Combined Update Draft), History → Stage / Published Version
 * History (read only) and the read-only integrity report. Publishing stays the Generator's Manual Publish
 * of the update's draft. */
(function () {
  "use strict";

  const STAGES = [
    ["admit_card", "Admit Card"],
    ["answer_key", "Answer Key"],
    ["objection", "Answer Key Objection"],
    ["result", "Result"],
    ["final_result", "Final Result"],
    ["exam_date", "Exam Date"],
    ["city_intimation", "Exam City Intimation"],
    ["correction", "Corrigendum"],
    ["dv", "Document Verification"],
    ["medical", "Medical"],
    ["joining", "Joining"],
    ["notification", "Notification (first page / re-issue)"]
  ];
  const STAGE_LABEL = { ...Object.fromEntries(STAGES), notification: "Notification" };

  let current = null;

  const byId = (id) => document.getElementById(id);

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function label(type) {
    return STAGE_LABEL[type] || String(type || "").replace(/_/g, " ");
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
      err.pendingUpdate = body && body.pendingUpdate;
      err.generatorHref = body && body.generatorHref;
      throw err;
    }
    return body.data;
  }

  function setStatus(text, cls) {
    const el = byId("rupStatus");
    if (!el) return;
    el.textContent = text;
    el.className = `rom-status${cls ? ` ${cls}` : ""}`;
  }

  function note(html, isError) {
    const el = byId("rupNote");
    if (!el) return;
    el.hidden = !html;
    el.innerHTML = html || "";
    el.classList.toggle("is-warn", Boolean(isError));
  }

  function canonicalPage(pages) {
    const live = (pages || []).filter((p) => p && p.slug && Number(p.deleted || 0) === 0);
    return live.length === 1 ? live[0] : null;
  }

  function activeStageType(events) {
    const active = (events || []).filter((e) => String(e.status) === "active");
    active.sort((a, b) => (Number(b.sequence_order) - Number(a.sequence_order)) || Number(b.id) - Number(a.id));
    return active[0] ? active[0].event_type : null;
  }

  function eventRef(no, id) {
    return no != null ? `Event ${esc(no)} (ID #${esc(id)})` : `Event #${esc(id)}`;
  }

  function pendingHtml(ws) {
    const ready = ws.status === "ready_for_review";
    return `
      <div class="rup-pending" data-workspace-id="${esc(ws.id)}">
        <p><strong>Pending update #${esc(ws.id)}</strong> — ${esc(label(ws.eventType))} · ${esc(ws.status.replace(/_/g, " "))}</p>
        <p class="rom-overview-meta">Draft #${esc(ws.draftId)} · Stage ${eventRef(ws.eventNo, ws.recruitmentEventId)} (pending until publish) · ${ws.mode === "combined" ? "full page (live page + new stage)" : "update merged onto the live page at publish"} · started ${esc(when(ws.createdAt))}${ws.createdBy ? ` by ${esc(ws.createdBy)}` : ""}</p>
        <div class="rom-form-actions rom-actions-row">
          <a class="header-action-btn" href="${esc(ws.generatorHref)}">Continue Pending Update</a>
          ${
            ready
              ? `<button type="button" class="header-action-btn rom-secondary" data-rup-action="reopen">Back to editing</button>`
              : `<button type="button" class="header-action-btn rom-secondary" data-rup-action="submit-review">Submit for Review</button>`
          }
          <button type="button" class="header-action-btn rom-danger" data-rup-action="discard-open">Discard Pending Update</button>
        </div>
        <form class="rom-link-form rup-discard" id="rupDiscardForm" hidden>
          <label class="rom-span-2">Reason (required, 10+ characters — kept in the audit log)
            <textarea id="rupDiscardReason" rows="2" maxlength="500"></textarea>
          </label>
          <p class="rom-overview-meta">Discarding closes the update and cancels its pending stage event. The live page and the current stage are not changed; the draft content is kept.</p>
          <button type="submit" class="header-action-btn rom-danger">Discard</button>
          <button type="button" class="header-action-btn rom-secondary" data-rup-action="discard-cancel">Keep</button>
        </form>
      </div>`;
  }

  function startFormHtml(page, activeType) {
    const options = STAGES.filter(([type]) => page || type === "notification")
      .map(([type, text]) => `<option value="${type}">${esc(text)}</option>`)
      .join("");
    return `
      <form class="rom-link-form" id="rupStartForm">
        <label>Stage
          <select id="rupStage" required>${options}</select>
        </label>
        <label class="rup-content" id="rupContentField" hidden>Notification content${page ? " (optional — merged into the live page)" : " (required — the official notice text for the first page)"}
          <textarea id="rupContent" rows="8" maxlength="500000" placeholder="[Section: Short Information]&#10;…&#10;&#10;[Section: Important Dates]&#10;Application Start : DD/MM/YYYY"></textarea>
        </label>
        <button type="submit" class="header-action-btn" data-rup-mode="add">Add Stage</button>
        ${
          activeType && page
            ? `<button type="button" class="header-action-btn rom-secondary" data-rup-action="update-existing" data-stage="${esc(activeType)}">Update Existing Stage (${esc(label(activeType))})</button>`
            : ""
        }
        <a class="header-action-btn rom-secondary" id="rupWorkbenchLink" href="#">Upload Official PDF (Manual Workbench)</a>
        ${page ? "" : '<p class="rom-overview-meta rom-span-2">No published page yet — only Notification is available.</p>'}
      </form>`;
  }

  async function render() {
    const panel = byId("recruitmentUpdatesPanel");
    const body = byId("rupBody");
    if (!panel || !body) return;
    if (!current || !current.recruitment || !current.recruitment.id) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    const rid = current.recruitment.id;
    const page = canonicalPage(current.pages);
    let data;
    try {
      data = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/update-workspaces`);
    } catch (err) {
      body.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
      setStatus("Unavailable", "is-warn");
      return;
    }
    if (!data.storeReady) {
      setStatus("Not migrated", "is-warn");
      body.innerHTML = '<p class="rom-validation is-warn">Combined Update Drafts need db/migrations/2026-11-04-recruitment-unified-publish.sql (not applied on this database).</p>';
      return;
    }
    const open = data.open;
    const trashed = !page && current.canonicalPage && current.canonicalPage.status === "in_trash" ? current.canonicalPage.page : null;
    setStatus(open ? `Pending: ${label(open.eventType)}` : trashed ? "Page in Trash" : "No pending update", open ? "is-pending" : trashed ? "is-warn" : "");
    const start = trashed
      ? `<p class="rom-validation is-warn">The canonical page <strong>/${esc(trashed.slug)}</strong> is in Trash. Restore it below in Canonical Page before adding a stage — a second page is never created for this recruitment.</p>`
      : startFormHtml(page, activeStageType(current.events));
    body.innerHTML = `${open ? pendingHtml(open) : start}<p id="rupNote" class="rom-validation" hidden role="status"></p>`;
    const workbench = byId("rupWorkbenchLink");
    const stageSel = byId("rupStage");
    const contentField = byId("rupContentField");
    const syncWorkbench = () => {
      if (workbench && stageSel) workbench.href = `/admin/template-builder?recruitmentId=${encodeURIComponent(rid)}&stage=${encodeURIComponent(stageSel.value)}`;
      if (contentField && stageSel) contentField.hidden = stageSel.value !== "notification";
    };
    if (stageSel) stageSel.addEventListener("change", syncWorkbench);
    syncWorkbench();
  }

  async function startStage(eventType, updateText = "") {
    const rid = current && current.recruitment && current.recruitment.id;
    if (!rid) return;
    if (eventType === "notification" && !updateText && !canonicalPage(current.pages)) {
      note("Paste the notification content first — the first page is built from it.", true);
      return;
    }
    note("Starting the update…");
    try {
      const out = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/update-workspaces`, {
        method: "POST",
        body: { event_type: eventType, source: "recruitment_detail", ...(updateText ? { update_text: updateText } : {}) }
      });
      window.location.href = out.generatorHref || `/generator?draftId=${encodeURIComponent(out.draftId)}`;
    } catch (err) {
      const pending = err.pendingUpdate
        ? ` <a href="${esc(err.pendingUpdate.generatorHref)}">Continue pending update #${esc(err.pendingUpdate.id)}</a>`
        : err.generatorHref
          ? ` <a href="${esc(err.generatorHref)}">Open the recruitment's draft</a>`
          : "";
      note(`${esc(err.message)}${pending}`, true);
    }
  }

  async function workspaceAction(action, extra) {
    const ws = document.querySelector(".rup-pending[data-workspace-id]");
    const id = ws && ws.getAttribute("data-workspace-id");
    if (!id) return;
    try {
      const out = await api(`/api/admin/update-workspaces/${encodeURIComponent(id)}/${action}`, { method: "POST", body: extra || {} });
      await render();
      if (action === "submit-review" && out && out.readiness) {
        const r = out.readiness;
        const blockers = Array.isArray(r.checks) ? r.checks.filter((c) => c && c.ok === false) : [];
        note(
          blockers.length
            ? `Submitted for review. Checks still open: ${blockers.map((c) => esc(c.label || c.code || "check")).join(", ")}.`
            : "Submitted for review. Open the draft in the Generator for Preview and Manual Publish.",
          blockers.length > 0
        );
      } else if (action === "discard") {
        note(`Update discarded.${out && out.eventCancelled ? " Its pending stage event was cancelled." : ""} The live page was not changed.`);
      }
    } catch (err) {
      note(esc(err.message), true);
    }
  }

  async function showStageHistory() {
    const host = byId("rupStageHistory");
    const rid = current && current.recruitment && current.recruitment.id;
    if (!host || !rid) return;
    host.innerHTML = "<p>Loading…</p>";
    try {
      const h = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/lifecycle-history`);
      const events = (h.stageHistory || [])
        .map((e) => `<tr><td>${eventRef(e.event_no, e.id)}</td><td>${esc(label(e.event_type))}</td><td>${esc(e.status)}</td><td>${esc(when(e.created_at))}</td></tr>`)
        .join("");
      const updates = ((h.updates && h.updates.history) || [])
        .map(
          (w) =>
            `<tr><td>#${esc(w.id)}</td><td>${esc(label(w.eventType))}${w.recruitmentEventId ? ` · ${eventRef(w.eventNo, w.recruitmentEventId)}` : ""}</td><td>${esc(w.status.replace(/_/g, " "))}</td><td>Draft #${esc(w.draftId)}${w.publishedPageVersionId ? ` · replaced version #${esc(w.publishedPageVersionId)}` : ""}${w.discardReason ? ` · ${esc(w.discardReason)}` : ""}</td></tr>`
        )
        .join("");
      host.innerHTML = `
        <h3>Stage events</h3>
        <div class="rom-table-wrap"><table class="rom-table"><thead><tr><th>Event</th><th>Stage</th><th>Status</th><th>Created</th></tr></thead><tbody>${events || '<tr><td colspan="4">No events</td></tr>'}</tbody></table></div>
        <h3>Stage updates (Combined Update Drafts)</h3>
        <div class="rom-table-wrap"><table class="rom-table"><thead><tr><th>Update</th><th>Stage</th><th>Status</th><th>Detail</th></tr></thead><tbody>${updates || '<tr><td colspan="4">No updates yet</td></tr>'}</tbody></table></div>`;
    } catch (err) {
      host.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
    }
  }

  async function showVersionHistory() {
    const host = byId("rupVersionHistory");
    const rid = current && current.recruitment && current.recruitment.id;
    if (!host || !rid) return;
    host.innerHTML = "<p>Loading…</p>";
    try {
      const v = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/page-versions`);
      if (!v.storeReady) {
        host.innerHTML = '<p class="rom-validation is-warn">Page version history needs the 2026-11-04 migration.</p>';
        return;
      }
      const rows = (v.versions || [])
        .map(
          (x) =>
            `<tr><td>v${esc(x.versionNo)} (#${esc(x.id)})${x.snapshotReason && x.snapshotReason !== "pre_publish_update" ? `<br><small>${esc(String(x.snapshotReason).replace(/_/g, " "))}</small>` : ""}</td><td>/${esc(x.slug)}</td><td>${esc(x.previousEventType ? label(x.previousEventType) : "—")} → ${esc(x.replacedByEventType ? label(x.replacedByEventType) : "—")}</td><td>${esc(when(x.createdAt))}${x.actor ? ` · ${esc(x.actor)}` : ""}</td><td><code>${esc(String(x.contentSha256).slice(0, 12))}</code></td><td><button type="button" class="rom-view-link" data-rup-compare="${esc(x.id)}">Compare with live page</button></td></tr>`
        )
        .join("");
      host.innerHTML = `
        <div class="rom-table-wrap"><table class="rom-table"><thead><tr><th>Version</th><th>Page</th><th>Stage before → after</th><th>Replaced</th><th>Hash</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="6">No earlier versions yet</td></tr>'}</tbody></table></div>
        <div id="rupCompare"></div>`;
    } catch (err) {
      host.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
    }
  }

  async function compareVersion(id) {
    const host = byId("rupCompare");
    if (!host) return;
    host.innerHTML = "<p>Comparing…</p>";
    try {
      const c = await api(`/api/admin/page-versions/${encodeURIComponent(id)}/compare?against=current`);
      const lines = Array.isArray(c.lines)
        ? c.lines
            .filter((l) => l.op !== "same")
            .slice(0, 400)
            .map((l) => `<div class="rup-diff rup-diff--${esc(l.op)}">${l.op === "added" ? "+" : "−"} ${esc(l.text)}</div>`)
            .join("")
        : "<p>Too long for a line comparison; see the section summary.</p>";
      host.innerHTML = `
        <h4>${esc(c.base.label)} → ${esc(c.target.label)} ${c.identical ? "(identical)" : ""}</h4>
        <p class="rom-overview-meta">Sections added: ${esc((c.sections.added || []).join(", ") || "none")} · changed: ${esc((c.sections.modified || []).join(", ") || "none")} · removed: ${esc((c.sections.removed || []).join(", ") || "none")}</p>
        <div class="rup-diff-box">${lines || "<p>No line differences.</p>"}</div>`;
    } catch (err) {
      host.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
    }
  }

  /* ---------------------------- integrity report ---------------------------- */

  function integrityShell() {
    const host = byId("rupIntegrityBody");
    if (!host || host.dataset.ready) return;
    host.dataset.ready = "1";
    host.innerHTML = `
      <div class="rom-form-actions rom-actions-row">
        <button type="button" class="header-action-btn" data-rup-integrity="report">Run read-only report</button>
        <a class="header-action-btn rom-secondary" href="/api/admin/recruitment-integrity/report?format=csv">Export CSV</a>
        <button type="button" class="header-action-btn rom-secondary" data-rup-integrity="dry-run">Backfill dry run</button>
      </div>
      <div id="rupIntegrityResult"></div>`;
  }

  async function runIntegrity(kind) {
    const out = byId("rupIntegrityResult");
    if (!out) return;
    out.innerHTML = "<p>Loading…</p>";
    try {
      if (kind === "report") {
        const r = await api("/api/admin/recruitment-integrity/report");
        const rows = (r.rows || [])
          .map(
            (x) =>
              `<tr><td>${esc(x.issue)}</td><td>${esc(x.severity)}</td><td><code>${esc(JSON.stringify(x.ids))}</code></td><td>${esc(x.detail)}</td><td>${esc(x.suggestedAction)}</td></tr>`
          )
          .join("");
        out.innerHTML = `<p class="rom-overview-meta">Generated ${esc(when(r.generatedAt))} · read-only · ${esc((r.rows || []).length)} finding(s)</p>
          <div class="rom-table-wrap"><table class="rom-table"><thead><tr><th>Issue</th><th>Severity</th><th>Records</th><th>Detail</th><th>Suggested action</th></tr></thead><tbody>${rows || '<tr><td colspan="5">No findings</td></tr>'}</tbody></table></div>`;
      } else {
        const d = await api("/api/admin/recruitment-integrity/backfill/dry-run");
        const rows = (d.proposals || [])
          .map(
            (p) =>
              `<tr><td>${esc(p.summary)}</td><td><code>${esc(JSON.stringify(p.before))}</code> → <code>${esc(JSON.stringify(p.after))}</code></td><td>${
                d.enabled
                  ? `<button type="button" class="header-action-btn rom-secondary" data-rup-apply="${esc(p.proposalKey)}" data-before="${esc(JSON.stringify(p.before))}">Apply…</button>`
                  : "Backfill OFF"
              }</td></tr>`
          )
          .join("");
        const manual = (d.manualReview || []).map((m) => `<li>${esc(m.proposalKey)} — ${esc(m.reason)}</li>`).join("");
        out.innerHTML = `<p class="rom-overview-meta">Dry run — nothing was changed. Backfill is <strong>${d.enabled ? "ON" : "OFF"}</strong> (${esc(d.flag || "")}).</p>
          <div class="rom-table-wrap"><table class="rom-table"><thead><tr><th>Proposal</th><th>Before → after</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="3">No unambiguous proposals</td></tr>'}</tbody></table></div>
          ${manual ? `<h4>Left for manual review (ambiguous)</h4><ul>${manual}</ul>` : ""}`;
      }
    } catch (err) {
      out.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
    }
  }

  async function applyProposal(key, before) {
    const reason = window.prompt(`Apply backfill ${key}?\nType the reason (10+ characters). This is recorded with your account and can be rolled back.`);
    if (!reason) return;
    try {
      await api("/api/admin/recruitment-integrity/backfill/apply", {
        method: "POST",
        body: { proposalKey: key, expectedBefore: JSON.parse(before), confirm: true, reason }
      });
      await runIntegrity("dry-run");
    } catch (err) {
      const out = byId("rupIntegrityResult");
      if (out) out.insertAdjacentHTML("afterbegin", `<p class="rom-validation is-warn">${esc(err.message)}</p>`);
    }
  }

  /* --------------------------------- wiring --------------------------------- */

  function historyTabOpen() {
    const panel = document.querySelector('#romAccordionGroup details[data-rom-acc="history"]');
    return Boolean(panel && panel.open);
  }

  // History is read only and loaded each time its tab opens, so it reflects the latest publish.
  function loadHistory() {
    showStageHistory();
    showVersionHistory();
  }

  function clearHistory() {
    ["rupStageHistory", "rupVersionHistory"].forEach((id) => {
      const host = byId(id);
      if (host) host.innerHTML = "";
    });
  }

  document.addEventListener("recruitment:selected", (e) => {
    current = e.detail || null;
    render();
    if (current && current.recruitment && current.recruitment.id && historyTabOpen()) loadHistory();
    else clearHistory();
  });

  document.addEventListener("recruitment:tab", (e) => {
    if (e.detail && e.detail.tab === "history" && current && current.recruitment && current.recruitment.id) loadHistory();
  });

  document.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const action = t.getAttribute("data-rup-action");
    if (action === "update-existing") startStage(t.getAttribute("data-stage"));
    else if (action === "submit-review" || action === "reopen") workspaceAction(action);
    else if (action === "discard-open" || action === "discard-cancel") {
      const form = byId("rupDiscardForm");
      if (form) form.hidden = action === "discard-cancel";
    }
    if (t.hasAttribute("data-rup-compare")) compareVersion(t.getAttribute("data-rup-compare"));
    if (t.hasAttribute("data-rup-integrity")) runIntegrity(t.getAttribute("data-rup-integrity"));
    if (t.hasAttribute("data-rup-apply")) applyProposal(t.getAttribute("data-rup-apply"), t.getAttribute("data-before"));
  });

  document.addEventListener("submit", (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.id === "rupStartForm") {
      e.preventDefault();
      const stage = byId("rupStage");
      const content = stage && stage.value === "notification" ? String((byId("rupContent") || {}).value || "").trim() : "";
      if (stage && stage.value) startStage(stage.value, content);
    } else if (form.id === "rupDiscardForm") {
      e.preventDefault();
      const reason = String((byId("rupDiscardReason") || {}).value || "").trim();
      if (reason.length < 10) {
        note("Give a reason of at least 10 characters.", true);
        return;
      }
      workspaceAction("discard", { reason });
    }
  });

  const integrity = byId("recruitmentIntegrityPanel");
  if (integrity) integrity.addEventListener("toggle", () => integrity.open && integrityShell());
})();
