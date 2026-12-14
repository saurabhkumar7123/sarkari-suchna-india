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
    ["notification", "Notification (first page / re-issue)"],
    ["short_notification", "Short Notification (first page)"]
  ];
  const STAGE_LABEL = { ...Object.fromEntries(STAGES), notification: "Notification", short_notification: "Short Notification" };
  const ANNOUNCEMENT_STAGES = ["notification", "short_notification"];

  let current = null;
  /** GET /recruitments/:id/stage-options of the open recruitment (live event status, draft, compatibility). */
  let stageOptions = null;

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
          <a class="header-action-btn header-action-btn--primary" href="${esc(withCombinedPreview(ws.generatorHref))}">Continue Pending Update</a>
          ${
            ready
              ? `<button type="button" class="header-action-btn rom-secondary" data-rup-action="reopen">Back to editing</button>`
              : `<button type="button" class="header-action-btn rom-secondary" data-rup-action="submit-review">Submit for Review</button>`
          }
          <button type="button" class="header-action-btn header-action-btn--danger rom-danger" data-rup-action="discard-open">Discard Pending Update</button>
        </div>
        <form class="rom-link-form rup-discard" id="rupDiscardForm" hidden>
          <label class="rom-span-2">Reason (required, 10+ characters — kept in the audit log)
            <textarea id="rupDiscardReason" rows="2" maxlength="500"></textarea>
          </label>
          <p class="rom-overview-meta">Discarding closes the update and cancels its pending stage event. The live page and the current stage are not changed; the draft content is kept.</p>
          <button type="submit" class="header-action-btn header-action-btn--danger rom-danger">Discard</button>
          <button type="button" class="header-action-btn rom-secondary" data-rup-action="discard-cancel">Keep</button>
        </form>
      </div>`;
  }

  /** The recruitment's open draft that is not a recruitment update yet (Template Builder / Generator work). */
  function unlinkedDraft() {
    const d = stageOptions && stageOptions.draft;
    return d && d.status === "draft" && !d.registered ? d : null;
  }

  function withCombinedPreview(href) {
    const raw = String(href || "").trim();
    if (!raw) return raw;
    try {
      const url = new URL(raw, window.location.origin);
      if (!url.searchParams.get("preview")) url.searchParams.set("preview", "combined");
      return `${url.pathname}${url.search}`;
    } catch {
      return raw;
    }
  }

  function stageFile() {
    const input = byId("rupStageFile");
    return input && input.files && input.files.length === 1 ? input.files[0] : null;
  }

  function showExtractMethod(method) {
    ["App", "Api", "Openai"].forEach((key) => {
      const panel = byId(`rupExtract${key}`);
      if (panel) panel.hidden = key.toLowerCase() !== method;
    });
    if (method === "app") refreshGeminiPrompt();
    if (method === "api") syncGeminiApiButton();
    if (method === "openai") loadOpenAiStatus();
  }

  function refreshGeminiPrompt() {
    const file = stageFile();
    const stage = byId("rupStage");
    const name = byId("rupStageFileName");
    const link = byId("rupGeminiAppLink");
    const prompt = byId("rupGeminiPrompt");
    const rid = current && current.recruitment && current.recruitment.id;
    if (name) {
      name.textContent = file
        ? `${file.name} stays on this computer until you confirm a Gemini API send.`
        : "No file selected. Attach the same PDF or image in the Gemini App or Web.";
    }
    if (link && rid) {
      const params = new URLSearchParams();
      params.set("recruitmentId", String(rid));
      if (stage && stage.value) params.set("stage", stage.value);
      link.href = `/admin/gemini?${params.toString()}`;
    }
    if (!prompt || !window.GeminiExternalPrompt || typeof window.GeminiExternalPrompt.buildPrompt !== "function") return;
    const pdf = file && (file.type === "application/pdf" || /\.pdf$/i.test(file.name));
    prompt.value = window.GeminiExternalPrompt.buildPrompt({
      kind: file && !pdf ? "image" : "pdf",
      fileName: file ? file.name : "",
      label: stage && stage.value ? label(stage.value) : ""
    });
  }

  function syncGeminiApiButton() {
    const button = byId("rupGeminiApiExtract");
    if (!button) return;
    const confirm = byId("rupGeminiApiConfirm");
    button.disabled = !(stageFile() && confirm && confirm.checked);
  }

  async function postForm(url, form) {
    const response =
      typeof window.fetchAdminWithCsrf === "function"
        ? await window.fetchAdminWithCsrf(url, { method: "POST", body: form })
        : await fetch(url, { method: "POST", credentials: "include", body: form });
    if (response.status === 401) {
      window.location.href = "/login?reason=expired";
      throw new Error("Admin session expired");
    }
    const body = await response.json().catch(() => null);
    if (!response.ok || !body || body.success === false) {
      throw new Error((body && body.message) || `Request failed (${response.status})`);
    }
    return body.data;
  }

  async function loadOpenAiStatus() {
    const host = byId("rupOpenAiStatus");
    if (!host) return;
    host.textContent = "Reading the existing OpenAI settings…";
    try {
      const data = await api("/api/admin/openai-draft/status");
      const state = data.statusLabel || "बंद";
      const reason = data.reason || "OpenAI draft processing is off.";
      host.textContent = `${state}. ${reason} This form does not send the file to OpenAI. Auto-Publish stays off.`;
    } catch (err) {
      host.textContent = err.message;
    }
  }

  async function extractWithGeminiApi() {
    const file = stageFile();
    const confirm = byId("rupGeminiApiConfirm");
    if (!file || (byId("rupStageFile") && byId("rupStageFile").files.length !== 1)) {
      note("Choose one PDF or image. Nothing was sent.", true);
      return;
    }
    if (!confirm || !confirm.checked) {
      note("Confirm the Gemini API send before this file is processed. Nothing was sent.", true);
      return;
    }
    const pdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
    const form = new FormData();
    form.set("file", file);
    form.set("kind", pdf ? "pdf" : "image");
    note("Sending the one selected file to the existing Gemini API…");
    try {
      const data = await postForm("/api/admin/gemini/process", form);
      const session = data && data.session ? data.session : {};
      const box = byId("rupContent");
      if (box) box.value = session.pastedText || "";
      const errors = session.validation && Array.isArray(session.validation.errors) ? session.validation.errors : [];
      const detail = errors
        .map((row) => (row && (row.message || row.code)) || "")
        .filter(Boolean)
        .slice(0, 4)
        .join("; ");
      note(
        detail
          ? `Response preview is ready. Correct it, then Add Stage updates the existing draft. ${esc(detail)} Nothing was published.`
          : "Response preview is ready. Correct it, then Add Stage updates this recruitment's existing draft. Nothing was published."
      );
    } catch (err) {
      note(esc(err.message), true);
    }
  }

  function startFormHtml(page, activeType) {
    const draft = unlinkedDraft();
    const options = STAGES.filter(([type]) => page || ANNOUNCEMENT_STAGES.includes(type))
      .map(([type, text]) => `<option value="${type}">${esc(text)}</option>`)
      .join("");
    const contentHint = page
      ? "Optional. Mapped into the existing draft’s sections, including this stage’s date and link rows."
      : draft
        ? `Optional. Leave empty to use the recruitment's Draft #${esc(draft.id)}.`
        : "Required for a first page when this recruitment has no draft yet.";
    return `
      <form class="rom-link-form" id="rupStartForm">
        <label>Stage
          <select id="rupStage" required>${options}</select>
        </label>
        <label class="rom-span-2">PDF or image
          <input id="rupStageFile" type="file" accept="application/pdf,image/png,image/jpeg,image/webp,image/gif,.pdf,.png,.jpg,.jpeg,.webp">
        </label>
        <p id="rupStageFileName" class="rom-overview-meta rom-span-2">No file selected. Attach the same PDF or image in the Gemini App or Web.</p>
        <div class="rom-form-actions rom-actions-row rom-span-2" id="rupExtractChoices">
          <button type="button" class="header-action-btn" data-rup-extract="app">Gemini App/Web</button>
          <button type="button" class="header-action-btn" data-rup-extract="api">Gemini API</button>
          <button type="button" class="header-action-btn rom-secondary" data-rup-extract="openai">OpenAI</button>
        </div>
        <div id="rupExtractApp" class="rup-extract rom-span-2" hidden>
          <p class="rom-overview-meta">Uses the existing Gemini App prompt. The file is not uploaded and this button does not call the Gemini API. Paste the reply into the correction box.</p>
          <p><a id="rupGeminiAppLink" href="/admin/gemini">Open Gemini App prompt</a> · <a href="https://gemini.google.com/" target="_blank" rel="noopener noreferrer">Open Gemini</a></p>
          <label>Prompt
            <textarea id="rupGeminiPrompt" rows="6" readonly></textarea>
          </label>
          <button type="button" class="header-action-btn rom-secondary" data-rup-extract="copy-prompt">Copy Prompt</button>
        </div>
        <div id="rupExtractApi" class="rup-extract rom-span-2" hidden>
          <p class="rom-overview-meta">Uses the existing Gemini API. Only the one selected file is sent, and only after you confirm. The reply fills the correction box. It does not create a second draft.</p>
          <label>
            <input id="rupGeminiApiConfirm" type="checkbox"> I confirm sending this one selected file to the Gemini API
          </label>
          <button type="button" class="header-action-btn" id="rupGeminiApiExtract" disabled>Extract selected file</button>
        </div>
        <div id="rupExtractOpenai" class="rup-extract rom-span-2" hidden>
          <p id="rupOpenAiStatus" class="rom-overview-meta">Reading the existing OpenAI settings…</p>
          <p><a href="/admin/automation-control-center/openai-draft">OpenAI settings</a></p>
        </div>
        <label class="rup-content rom-span-2" id="rupContentField">Response preview and correction — ${esc(contentHint)}
          <textarea id="rupContent" rows="8" maxlength="500000" placeholder="[Section: Important Dates]&#10;Admit Card : DD/MM/YYYY&#10;&#10;[Section: Important Links]&#10;Admit Card = https://example.gov.in/admit-card"></textarea>
        </label>
        <button type="submit" class="header-action-btn header-action-btn--primary" data-rup-mode="add">Add Stage</button>
        ${
          activeType && page
            ? `<button type="button" class="header-action-btn rom-secondary" data-rup-action="update-existing" data-stage="${esc(activeType)}">Update Existing Stage (${esc(label(activeType))})</button>`
            : ""
        }
        <a class="header-action-btn rom-secondary" id="rupWorkbenchLink" href="/generator">Open Generator</a>
        <p class="rom-overview-meta rom-span-2">Add Stage writes into this recruitment’s existing draft and canonical page. Generator order: Combined Preview → Verify → Save Draft → Manual Publish. Auto-Publish is off.</p>
        <p class="rom-overview-meta rom-span-2">Need a pending stage event first? Use <strong>Event Timeline → + Create Stage Event</strong> below.</p>
        ${page ? "" : '<p class="rom-overview-meta rom-span-2">No published page yet — only Notification / Short Notification can start the first page.</p>'}
      </form>`;
  }

  function eventRefOf(e) {
    return eventRef(e.eventNo, e.id);
  }

  /** Existing pending events + new stage events, each disabled with its reason when the draft cannot take it. */
  function stageChoiceHtml(opts) {
    const pending = (opts.events || []).filter((e) => e.status === "pending");
    const firstEvent = pending.find((e) => e.attachable);
    const firstNew = (opts.stages || []).find((s) => s.available && s.compatible);
    const preferred = firstEvent ? `event:${firstEvent.id}` : firstNew ? `new:${firstNew.eventType}` : "";
    const existing = pending
      .map(
        (e) =>
          `<option value="event:${esc(e.id)}"${e.attachable ? "" : " disabled"}${preferred === `event:${e.id}` ? " selected" : ""}>${eventRefOf(e)} · ${esc(e.label)} · Pending${e.attachable ? "" : " — not available"}</option>`
      )
      .join("");
    const fresh = (opts.stages || [])
      .map((s) => {
        const ok = s.available && s.compatible;
        return `<option value="new:${esc(s.eventType)}"${ok ? "" : " disabled"}${preferred === `new:${s.eventType}` ? " selected" : ""}>New ${esc(s.label)} event${ok ? "" : " — not available"}</option>`;
      })
      .join("");
    const blocked = [
      ...pending.filter((e) => !e.attachable).map((e) => `${eventRefOf(e)} · ${esc(e.label)}: ${esc(e.reason)}`),
      ...(opts.stages || []).filter((s) => !(s.available && s.compatible)).map((s) => `${esc(s.label)}: ${esc(s.reason)}`)
    ];
    return `
      <label>Stage event
        <select id="rupLinkChoice">
          ${existing ? `<optgroup label="Existing pending stage events">${existing}</optgroup>` : ""}
          <optgroup label="Create a new pending stage event">${fresh}</optgroup>
        </select>
      </label>
      <button type="submit" class="header-action-btn header-action-btn--primary"${preferred ? "" : " disabled"}>Link draft &amp; open Generator</button>
      ${blocked.length ? `<details class="rup-why rom-span-2"><summary>Why some stage events are not available (${blocked.length})</summary><ul>${blocked.map((b) => `<li>${b}</li>`).join("")}</ul></details>` : ""}`;
  }

  /** Link the recruitment's existing draft (e.g. a NEW_RECRUITMENT Template Builder draft) to a stage event. */
  function linkDraftHtml(opts) {
    const draft = unlinkedDraft();
    if (!draft) return "";
    const bound = opts.boundEvent;
    const boundText = bound
      ? `${esc(bound.label)} · ${eventRefOf(bound)} · ${esc(bound.statusLabel)}${bound.stale ? " (stale — link a pending event)" : ""}`
      : "none";
    const stages = (draft.declaredStages || []).map((s) => String(s).replace(/_/g, " ")).join(", ");
    return `
      <div class="rup-link-draft">
        <p><strong>Draft #${esc(draft.id)}</strong> — ${esc(draft.title || "Untitled")} is this recruitment's draft but not a recruitment update yet.</p>
        <p class="rom-overview-meta">Template: ${esc(draft.templateName || "—")}${stages ? ` · document: ${esc(stages)}` : ""} · Stage event: ${boundText}</p>
        <form class="rom-link-form" id="rupLinkDraftForm" data-draft-id="${esc(draft.id)}">
          ${stageChoiceHtml(opts)}
        </form>
        <p class="rom-overview-meta">After linking, open the draft from <strong>Draft &amp; Manual Publish → Open in Generator</strong>.</p>
      </div>`;
  }

  function stageEventsHtml(opts) {
    const events = (opts && opts.events) || [];
    if (!events.length) {
      return '<p class="rom-overview-meta">No stage events yet. Create one in <strong>Event Timeline</strong>, or create while linking the draft above.</p>';
    }
    return `
      <details class="rup-stage-events-details">
        <summary>Stage events (live status) · ${events.length}</summary>
        <div class="rom-table-wrap"><table class="rup-stage-events"><thead><tr><th>Event</th><th>Stage</th><th>Status</th><th>Used by</th></tr></thead><tbody>${events
          .map(
            (e) =>
              `<tr${e.boundToDraft ? ' class="is-bound"' : ""}><td>${eventRefOf(e)}</td><td>${esc(e.label)}</td><td>${esc(e.statusLabel)}</td><td>${
                e.update ? `Update #${esc(e.update.id)} (${esc(String(e.update.status).replace(/_/g, " "))})` : e.boundToDraft ? `Draft #${esc(opts.draft.id)}` : "—"
              }</td></tr>`
          )
          .join("")}</tbody></table></div>
      </details>`;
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
    try {
      stageOptions = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/stage-options`);
    } catch {
      stageOptions = null;
    }
    if (!current || !current.recruitment || current.recruitment.id !== rid) return;
    const open = data.open;
    const trashed = !page && current.canonicalPage && current.canonicalPage.status === "in_trash" ? current.canonicalPage.page : null;
    setStatus(open ? `Pending: ${label(open.eventType)}` : trashed ? "Page in Trash" : "No pending update", open ? "is-pending" : trashed ? "is-warn" : "");
    const start = trashed
      ? `<p class="rom-validation is-warn">The canonical page <strong>/${esc(trashed.slug)}</strong> is in Trash. Restore it below in Canonical Page before adding a stage — a second page is never created for this recruitment.</p>`
      : `${stageOptions ? linkDraftHtml(stageOptions) : ""}${startFormHtml(page, activeStageType(current.events))}`;
    body.innerHTML = `${open ? pendingHtml(open) : start}${stageOptions ? stageEventsHtml(stageOptions) : ""}<p id="rupNote" class="rom-validation" hidden role="status"></p>`;
    const workbench = byId("rupWorkbenchLink");
    if (workbench) {
      const draft = unlinkedDraft();
      workbench.href = draft && draft.id ? withCombinedPreview(`/generator?draftId=${encodeURIComponent(draft.id)}`) : "/generator";
    }
    byId("rupStage")?.addEventListener("change", refreshGeminiPrompt);
    byId("rupStageFile")?.addEventListener("change", () => {
      refreshGeminiPrompt();
      syncGeminiApiButton();
    });
    byId("rupGeminiApiConfirm")?.addEventListener("change", syncGeminiApiButton);
    refreshGeminiPrompt();
  }

  async function startStage(eventType, updateText = "") {
    const rid = current && current.recruitment && current.recruitment.id;
    if (!rid) return;
    if (ANNOUNCEMENT_STAGES.includes(eventType) && !updateText && !canonicalPage(current.pages) && !unlinkedDraft()) {
      note(
        "This recruitment has no draft yet. Paste the notification content, or create the draft in the Generator, then link it to a stage event here.",
        true
      );
      return;
    }
    note(unlinkedDraft() && !updateText ? `Linking Draft #${esc(unlinkedDraft().id)} to a new ${esc(label(eventType))} event…` : "Starting the update…");
    try {
      const out = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/update-workspaces`, {
        method: "POST",
        body: { event_type: eventType, source: "recruitment_detail", ...(updateText ? { update_text: updateText } : {}) }
      });
      window.location.href = withCombinedPreview(out.generatorHref || `/generator?draftId=${encodeURIComponent(out.draftId)}`);
    } catch (err) {
      const pending = err.pendingUpdate
        ? ` <a href="${esc(err.pendingUpdate.generatorHref)}">Continue pending update #${esc(err.pendingUpdate.id)}</a>`
        : err.generatorHref
          ? ` <a href="${esc(err.generatorHref)}">Open the recruitment's draft</a>`
          : "";
      note(`${esc(err.message)}${pending}`, true);
    }
  }

  async function linkDraft(form) {
    const rid = current && current.recruitment && current.recruitment.id;
    const draftId = form.getAttribute("data-draft-id");
    const [kind, value] = String((byId("rupLinkChoice") || {}).value || "").split(":");
    if (!rid || !draftId || !value) return note("Choose a stage event first.", true);
    note(`Linking Draft #${esc(draftId)}…`);
    try {
      const out = await api(`/api/admin/generator-drafts/${encodeURIComponent(draftId)}/attach-stage`, {
        method: "POST",
        body: { recruitment_id: Number(rid), ...(kind === "event" ? { recruitment_event_id: Number(value) } : { event_type: value }) }
      });
      window.location.href = withCombinedPreview(out.generatorHref || `/generator?draftId=${encodeURIComponent(out.draftId || draftId)}`);
    } catch (err) {
      const pending = err.pendingUpdate ? ` <a href="${esc(err.pendingUpdate.generatorHref)}">Continue pending update #${esc(err.pendingUpdate.id)}</a>` : "";
      await render();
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
        <p class="rom-overview-meta">Page versions are protected history. They stay with the page and are not deleted. <button type="button" class="rom-row-btn rom-row-btn--edit" data-history-rules="page_version">Why delete is blocked</button></p>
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
        <button type="button" class="header-action-btn header-action-btn--primary" data-rup-integrity="report">Run read-only report</button>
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
                  ? `<button type="button" class="header-action-btn header-action-btn--primary" data-rup-apply="${esc(p.proposalKey)}" data-before="${esc(JSON.stringify(p.before))}">Apply…</button>`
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
    const reason =
      window.AdminUI && typeof window.AdminUI.reasonConfirm === "function"
        ? await window.AdminUI.reasonConfirm({
            title: `Apply backfill ${key}?`,
            details: "This is recorded with your account and can be rolled back.",
            warnText: "",
            minLength: 10,
            confirmLabel: "Apply",
            variant: "default"
          })
        : window.prompt(`Apply backfill ${key}?\nReason (10+ characters). This is recorded with your account and can be rolled back.`);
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
    const extract = t.getAttribute("data-rup-extract");
    if (extract === "copy-prompt") {
      const prompt = byId("rupGeminiPrompt");
      const text = prompt ? prompt.value : "";
      if (text && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(
          () => note("Prompt copied. Attach the same PDF or image in the Gemini App or Web, then paste the reply below."),
          () => note("Select the prompt and copy it, then paste the Gemini reply below.", true)
        );
      } else {
        note("Select the prompt and copy it, then paste the Gemini reply below.", true);
      }
      return;
    }
    if (extract === "app" || extract === "api" || extract === "openai") {
      showExtractMethod(extract);
      return;
    }
    if (t.id === "rupGeminiApiExtract") {
      extractWithGeminiApi();
      return;
    }
    if (action === "update-existing") {
      const content = String((byId("rupContent") || {}).value || "").trim();
      startStage(t.getAttribute("data-stage"), content);
    }
    else if (action === "create-event") {
      const stage = byId("rupStage");
      document.dispatchEvent(new CustomEvent("recruitment:create-stage-event", { detail: { eventType: stage ? stage.value : null } }));
    } else if (action === "submit-review" || action === "reopen") workspaceAction(action);
    else if (action === "discard-open" || action === "discard-cancel") {
      const form = byId("rupDiscardForm");
      if (form) form.hidden = action === "discard-cancel";
    }
    if (t.hasAttribute("data-rup-compare")) compareVersion(t.getAttribute("data-rup-compare"));
    if (t.hasAttribute("data-history-rules") && window.AdminDeleteGuide) {
      const rid = current && current.recruitment && current.recruitment.id;
      window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildHistoryGuide({
        kind: "page_version",
        parentLabel: rid ? `Recruitment #${rid}` : "The published page",
        title: "Published version history"
      }));
    }
    if (t.hasAttribute("data-rup-integrity")) runIntegrity(t.getAttribute("data-rup-integrity"));
    if (t.hasAttribute("data-rup-apply")) applyProposal(t.getAttribute("data-rup-apply"), t.getAttribute("data-before"));
  });

  document.addEventListener("submit", (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.id === "rupStartForm") {
      e.preventDefault();
      const stage = byId("rupStage");
      const content = String((byId("rupContent") || {}).value || "").trim();
      if (stage && stage.value) startStage(stage.value, content);
    } else if (form.id === "rupLinkDraftForm") {
      e.preventDefault();
      linkDraft(form);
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
