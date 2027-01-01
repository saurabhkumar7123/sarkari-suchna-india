const params = new URLSearchParams(window.location.search);
const slug = params.get("slug");

function escapeAttr(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Phase PI-1: broadcast generator lifecycle so the advisory workspace panel can
 * follow along. Listeners are read-only — dispatching must never change flow.
 */
function emitGeneratorEvent(name, detail) {
  try {
    document.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
  } catch {
    /* CustomEvent unsupported — the workspace panel simply stays idle */
  }
}

function getActionBtnLabel(btn) {
  if (!btn) return "";
  const mobile = btn.querySelector(".action-btn__label--mobile");
  const desktop = btn.querySelector(".action-btn__label--desktop");
  if (window.matchMedia("(max-width: 768px)").matches && mobile) {
    return mobile.textContent.trim();
  }
  if (desktop) return desktop.textContent.trim();
  const any = btn.querySelector(".action-btn__label");
  if (any) return any.textContent.trim();
  return btn.textContent.trim();
}

function setActionBtnLabel(btn, text) {
  if (!btn) return;
  const labels = btn.querySelectorAll(".action-btn__label");
  if (labels.length) {
    labels.forEach((el) => {
      el.textContent = text;
    });
    return;
  }
  btn.textContent = text;
}

function restoreActionBtnLabels(btn) {
  if (!btn) return;
  const desktop = btn.querySelector(".action-btn__label--desktop");
  const mobile = btn.querySelector(".action-btn__label--mobile");
  if (desktop && btn.dataset.labelDesktop) desktop.textContent = btn.dataset.labelDesktop;
  if (mobile && btn.dataset.labelMobile) mobile.textContent = btn.dataset.labelMobile;
  if (!desktop && !mobile) {
    const fallback = btn.dataset.labelDesktop || btn.dataset.labelMobile;
    if (fallback) setActionBtnLabel(btn, fallback);
  }
}

function setDeleteButtonVisible(visible) {
  const delBtn = document.getElementById("deleteBtn");
  if (delBtn) delBtn.classList.toggle("is-hidden", !visible);
}

const HISTORICAL_DRAFT_BADGE = "PUBLISHED / HISTORICAL DRAFT · read-only";
/** Set while /generator?draftId= points at an already-published draft (history view). */
let historicalDraftView = null;
/** Set when ?draftId= was requested but that draft did not load. Save Draft stays off. */
let requestedDraftLoadBlock = null;

function historicalDraftBlockHtml() {
  const view = historicalDraftView || {};
  return `Draft #${escapeAttr(view.id || "")} is published history and cannot be saved or published again. <a href="/generator">Start a new page</a> or create a new Manual Update from the recruitment.`;
}

/** A live page owned by a recruitment, opened with ?slug=: it changes only through its Combined Update Draft. */
let recruitmentPageEditBlocked = null;

function recruitmentPageBlockHtml(page) {
  const rid = encodeURIComponent(page.recruitment_id);
  const slug = String(page.slug || "").replace(/^\/+/, "");
  return (
    `/${escapeAttr(slug)} is the public page of Recruitment #${escapeAttr(page.recruitment_id)}${page.recruitmentTitle ? ` (${escapeAttr(page.recruitmentTitle)})` : ""}. ` +
    `It is updated only through a Combined Update Draft bound to that recruitment and its stage, so the stage history and the page versions stay complete. ` +
    `<a href="/admin/recruitments?recruitment_id=${rid}#recruitmentUpdatesPanel"><strong>Open Recruitment Detail → Add Stage / Update Existing Stage / Continue Pending Update</strong></a>` +
    ` · <a href="/${escapeAttr(slug)}" target="_blank" rel="noopener noreferrer">View published page</a>`
  );
}

function showRecruitmentPageDirectEditBlocked(page) {
  recruitmentPageEditBlocked = page;
  setGeneratorModeBadge("RECRUITMENT PAGE · direct edit disabled", "is-recruitment-locked");
  const publishBtn = document.getElementById("savePageBtn");
  if (publishBtn) {
    publishBtn.disabled = true;
    publishBtn.title = "Recruitment pages are updated from Recruitment Detail (Combined Update Draft).";
  }
  const draftBtn = document.getElementById("saveDraftBtn");
  if (draftBtn) draftBtn.disabled = true;
  setGeneratorFeedback("error", "Direct edit is not available for a recruitment page", { detailsHtml: recruitmentPageBlockHtml(page) });
}

/** The draft shown in the "Linked recruitment update" panel (null when no saved draft is open). */
let updateContextRow = null;
/** Recruitment chosen in the panel for a draft that is not bound to one yet. */
let updateContextChosenRecruitmentId = null;
let generatorStageConfirmed = false;
let generatorStageOptionsCache = null;

function stageEventRefText(ev) {
  return ev.eventNo != null ? `Event ${ev.eventNo} (ID #${ev.id})` : `Event #${ev.id}`;
}

/**
 * The Generator's only recruitment / stage-event binding UI: recruitment, stage event with its live
 * status, draft, live page, update status, template and pending changes; Validate / Submit for
 * Review; Attach stage event (an existing pending event or a new one) while the draft is not an open
 * recruitment update. A draft save never changes the binding.
 */
function renderUpdateContext(row) {
  const host = document.getElementById("generatorUpdateContext");
  if (!host) return;
  if (!row || row.id == null) {
    updateContextRow = null;
    host.hidden = true;
    host.innerHTML = "";
    return;
  }
  if (!updateContextRow || String(updateContextRow.id) !== String(row.id)) updateContextChosenRecruitmentId = null;
  updateContextRow = row;
  const rid = row.recruitmentId != null ? row.recruitmentId : null;
  const ws = row.updateWorkspace || null;
  const payload = row.payload && typeof row.payload === "object" ? row.payload : {};
  const page = row.linkedPublicPage && row.linkedPublicPage.page ? row.linkedPublicPage.page : null;
  const pin = payload.draftTemplate || null;
  const te = payload.templateExtraction && payload.templateExtraction.template ? payload.templateExtraction.template : null;
  const template = pin
    ? `${pin.name || pin.ref}${pin.versionNo != null ? ` · v${pin.versionNo}` : pin.builtinVersion ? ` · built-in ${pin.builtinVersion}` : ""}`
    : te
      ? `${te.name || te.ref || "Template Builder"}${te.versionNo != null ? ` · v${te.versionNo}` : ""}`
      : "—";
  const diff = row.sectionDiff || {};
  const added = Array.isArray(diff.added) ? diff.added : [];
  const modified = Array.isArray(diff.modified) ? diff.modified : [];
  const closed = ws && !ws.open;
  const status = ws
    ? `${ws.status.replace(/_/g, " ")}${closed ? " — attach a stage event to start the next update" : ""}`
    : rid
      ? "not a recruitment update yet — attach a stage event below; Manual Publish is refused until then"
      : "not linked to a recruitment";
  host.classList.toggle("is-closed", Boolean(closed));
  host.hidden = false;
  host.innerHTML = `
    <h3 class="ssi-dc-panel__heading">Linked recruitment update</h3>
    <dl>
      <dt>Recruitment</dt><dd>${
        rid
          ? `${escapeAttr(row.recruitmentTitle || "Recruitment")} · #${escapeAttr(rid)} — <a href="/admin/recruitments?recruitment_id=${encodeURIComponent(rid)}#recruitmentUpdatesPanel">Recruitment Detail</a>`
          : "<strong>Not linked</strong> — choose the recruitment below"
      }</dd>
      <dt>Stage / event</dt><dd id="generatorUpdateContextEvent">${row.recruitmentEventId ? `Event #${escapeAttr(row.recruitmentEventId)} · checking status…` : "<strong>No stage event — Manual Publish is refused until one is attached</strong>"}</dd>
      <dt>Draft</dt><dd>#${escapeAttr(row.id)}${ws ? ` · Update #${escapeAttr(ws.id)} (${ws.mode === "combined" ? "full page: live content + new stage" : "update merged at publish"})` : ""}</dd>
      <dt>Live page</dt><dd>${page && page.slug ? `<a href="/${escapeAttr(page.slug)}" target="_blank" rel="noopener noreferrer">/${escapeAttr(page.slug)}</a> (page #${escapeAttr(page.id)})` : "No published page yet (the first Notification creates the recruitment's canonical page)"}</dd>
      <dt>Status</dt><dd>${escapeAttr(status)}</dd>
      <dt>Template</dt><dd>${escapeAttr(template)}</dd>
      <dt>Pending changes</dt><dd>${page ? `Sections new: ${escapeAttr(added.join(", ") || "none")} · changed: ${escapeAttr(modified.join(", ") || "none")} (vs the published page)` : "—"}</dd>
    </dl>
    ${
      ws && ws.open
        ? `<div class="rom-form-actions">
            <a class="header-action-btn header-action-btn--sm" href="${escapeAttr(draftReviewHref(row.id, row.recruitmentId))}&amp;focus=checks">Validate in Draft Review</a>
            ${
              ws.status === "ready_for_review"
                ? `<button type="button" class="header-action-btn header-action-btn--sm" data-gen-update="reopen">Back to editing</button>`
                : `<button type="button" class="header-action-btn header-action-btn--sm" data-gen-update="submit-review">Submit for Review</button>`
            }
          </div>`
        : ""
    }
    <div id="generatorStageOptions" class="gen-stage-options">${rid || updateContextChosenRecruitmentId ? "<p>Loading stage events…</p>" : ""}</div>
    <p id="generatorUpdateContextNote" class="ssi-dc-panel__note" hidden></p>`;
  if (closed) {
    const publishBtn = document.getElementById("savePageBtn");
    if (publishBtn) {
      publishBtn.disabled = true;
      publishBtn.title = `Update #${ws.id} was ${ws.status}. Attach a stage event to start a new update.`;
    }
  }
  host.dataset.draftId = String(row.id);
  host.dataset.workspaceId = ws && ws.open ? String(ws.id) : "";
  host.dataset.recruitmentId = rid ? String(rid) : "";
  loadStageOptions();
}

/** Recruitment chooser of an unbound draft (binding happens only with the stage attach). */
async function renderRecruitmentChooser(target) {
  const res = await safeFetch("/api/admin/recruitments?limit=50");
  const rows = res.ok && res.body && Array.isArray(res.body.data) ? res.body.data : [];
  const current = updateContextChosenRecruitmentId ? String(updateContextChosenRecruitmentId) : "";
  return `<label>Recruitment
      <select id="generatorStageRecruitment">
        <option value="">— Choose recruitment —</option>
        ${rows.map((r) => `<option value="${escapeAttr(r.id)}"${String(r.id) === current ? " selected" : ""}>${escapeAttr(formatRecruitmentOptionLabel(r))} · #${escapeAttr(r.id)}</option>`).join("")}
      </select>
    </label>${target ? "" : '<p class="ssi-dc-panel__note">Choose the recruitment, then the stage event this draft publishes.</p>'}`;
}

function homepageSectionLabel(status) {
  return String(status || "")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function generatorContentName() {
  const meta = window.__generatorDraftMeta || {};
  return (
    String((document.getElementById("title") || {}).value || "").trim() ||
    String(meta.title || "").trim() ||
    String(meta.recruitmentTitle || "").trim() ||
    "Draft content"
  );
}

function generatorSelectedStageInfo(opts, selected) {
  if (!opts || !selected) return null;
  const [kind, value] = String(selected).split(":");
  if (kind === "event") {
    const event = (opts.events || []).find((row) => String(row.id) === String(value));
    if (!event) return null;
    return {
      label: event.label || "Stage",
      homepageSectionLabel: event.homepageSectionLabel || homepageSectionLabel(event.homepageSection || "") || "None"
    };
  }
  const stage = (opts.stages || []).find((row) => String(row.eventType) === String(value));
  if (!stage) return null;
  return {
    label: stage.label || "Stage",
    homepageSectionLabel: stage.homepageSectionLabel || homepageSectionLabel(stage.homepageSection || "") || "None"
  };
}

function generatorStagePreviewHtml(opts, selected) {
  const info = generatorSelectedStageInfo(opts, selected);
  if (!info) return '<div id="generatorStagePreview" class="rup-stage-preview" hidden></div>';
  return `<div id="generatorStagePreview" class="rup-stage-preview">
      <dl>
        <div><dt>Selected Stage</dt><dd>${escapeAttr(info.label)}</dd></div>
        <div><dt>Homepage Section</dt><dd>${escapeAttr(info.homepageSectionLabel)}</dd></div>
        <div><dt>Content</dt><dd>${escapeAttr(generatorContentName())}</dd></div>
      </dl>
      <label class="rup-stage-preview__confirm"><input id="generatorStageConfirm" type="checkbox"${generatorStageConfirmed ? " checked" : ""}> I confirm this is the correct stage for this content</label>
    </div>`;
}

function syncGeneratorStageAttachButton() {
  const selected = String((document.getElementById("generatorStageChoice") || {}).value || "");
  const attachBtn = document.querySelector('[data-gen-update="attach-stage"]');
  if (attachBtn) attachBtn.disabled = !(selected && generatorStageConfirmed);
}

function generatorStageCardsHtml(opts) {
  const selected = String((document.getElementById("generatorStageChoice") || {}).value || "");
  const pendingEvents = (opts.events || []).filter((e) => e.status === "pending");
  const existing = pendingEvents
    .map((e) => {
      const value = `event:${e.id}`;
      const ok = Boolean(e.attachable);
      return `<button type="button" class="rup-stage-card${selected === value ? " is-selected" : ""}${ok ? "" : " is-blocked"}" data-gen-stage-choice="${escapeAttr(value)}"${ok ? "" : " disabled"}>
        <span class="rup-stage-card__title">${escapeAttr(e.label)}</span>
        <span class="rup-stage-card__check" aria-hidden="true">${selected === value ? "✓" : ""}</span>
      </button>`;
    })
    .join("");
  const stages = (opts.stages || [])
    .map((s) => {
      const value = `new:${s.eventType}`;
      const ok = Boolean(s.available && s.compatible);
      const current = Boolean(s.current);
      return `<button type="button" class="rup-stage-card${selected === value ? " is-selected" : ""}${current ? " is-current" : ""}${s.published && !current ? " is-published" : ""}${s.upcoming ? " is-upcoming" : ""}${ok ? "" : " is-blocked"}" data-gen-stage-choice="${escapeAttr(value)}"${ok ? "" : " disabled"}>
        <span class="rup-stage-card__title">${escapeAttr(s.label)}</span>
        ${current ? '<span class="rup-stage-card__current">CURRENT</span>' : ""}
        <span class="rup-stage-card__check" aria-hidden="true">${selected === value ? "✓" : ""}</span>
      </button>`;
    })
    .join("");
  return `
    <div class="rup-stage-select">
      <strong>Select Stage</strong>
      <input type="hidden" id="generatorStageChoice" value="${escapeAttr(selected)}">
      ${existing ? `<p class="ssi-dc-panel__note">Existing pending stage events</p><div class="rup-stage-cards">${existing}</div>` : ""}
      <p class="ssi-dc-panel__note">Create a new pending stage event</p>
      <div class="rup-stage-cards">${stages}</div>
      ${generatorStagePreviewHtml(opts, selected)}
    </div>
    <button type="button" class="header-action-btn header-action-btn--sm" data-gen-update="attach-stage"${selected && generatorStageConfirmed ? "" : " disabled"}>Attach stage event</button>`;
}

function stageChoiceHtml(opts) {
  return generatorStageCardsHtml(opts);
}

function stageEventsTableHtml(opts) {
  const events = opts.events || [];
  if (!events.length) return '<p class="ssi-dc-panel__note">This recruitment has no stage events yet.</p>';
  return `<table class="gen-stage-events"><thead><tr><th>Event</th><th>Stage</th><th>Status (live)</th><th></th></tr></thead><tbody>${events
    .map(
      (e) =>
        `<tr${e.boundToDraft ? ' class="is-bound"' : ""}><td>${escapeAttr(stageEventRefText(e))}</td><td>${escapeAttr(e.label)}</td><td>${escapeAttr(e.statusLabel)}</td><td>${
          e.boundToDraft ? "this draft" : e.update ? `update #${escapeAttr(e.update.id)} (${escapeAttr(e.update.status.replace(/_/g, " "))})` : ""
        }</td></tr>`
    )
    .join("")}</tbody></table>`;
}

/** Live stage events of the draft's recruitment; re-read on every render and when the tab regains focus. */
async function loadStageOptions() {
  const host = document.getElementById("generatorUpdateContext");
  const target = document.getElementById("generatorStageOptions");
  const row = updateContextRow;
  if (!host || !target || !row) return;
  const rid = row.recruitmentId != null ? row.recruitmentId : updateContextChosenRecruitmentId;
  const ws = row.updateWorkspace || null;
  const chooser = row.recruitmentId == null && recruitmentContextEnabled ? await renderRecruitmentChooser(rid) : "";
  if (!rid) {
    target.innerHTML = chooser || '<p class="ssi-dc-panel__note">Recruitments are not available on this server.</p>';
    return;
  }
  const query = row.recruitmentId == null ? `?recruitment_id=${encodeURIComponent(rid)}` : "";
  const res = await safeFetch(`/api/admin/generator-drafts/${encodeURIComponent(row.id)}/stage-options${query}`);
  if (updateContextRow !== row) return;
  if (!res.ok || !res.body || !res.body.data) {
    target.innerHTML = `${chooser}<p class="ssi-dc-panel__warn">${escapeAttr((res.body && res.body.message) || `Stage events could not be loaded (${res.status}).`)}</p>`;
    return;
  }
  const opts = res.body.data;
  generatorStageOptionsCache = opts;
  const evEl = document.getElementById("generatorUpdateContextEvent");
  const bound = opts.boundEvent;
  if (evEl && bound) {
    evEl.innerHTML = bound.stale
      ? `<strong>${escapeAttr(bound.label)} · ${escapeAttr(stageEventRefText(bound))} — ${escapeAttr(bound.statusLabel)}.</strong> This binding is stale: attach a pending stage event below.`
      : `${escapeAttr(bound.label)} · ${escapeAttr(stageEventRefText(bound))} · <strong>${escapeAttr(bound.statusLabel)}</strong>`;
  }
  const boundStage = bound && !bound.stale ? (opts.stages || []).find((s) => s.eventType === bound.eventType) : null;
  window.__generatorDraftMeta = {
    ...(window.__generatorDraftMeta || {}),
    eventLabel: bound && !bound.stale ? `${bound.label} (${bound.statusLabel})` : null,
    eventType: bound && !bound.stale ? bound.eventType : null,
    homepageSection: boundStage ? boundStage.homepageSection : (opts.currentStage && opts.currentStage.homepageSection) || null,
    homepageSectionLabel: boundStage
      ? boundStage.homepageSectionLabel
      : (opts.currentStage && opts.currentStage.homepageSectionLabel) || null
  };
  const mappedHomepageSection = boundStage && boundStage.homepageSection ? String(boundStage.homepageSection) : "";
  if (mappedHomepageSection === "admit card" || mappedHomepageSection === "answer key" || mappedHomepageSection === "result") {
    applyStatusToForm(mappedHomepageSection);
  }
  const openUpdate = opts.openUpdate;
  const otherOpen = openUpdate && (!ws || !ws.open || openUpdate.id !== ws.id) ? openUpdate : null;
  const attach =
    ws && ws.open
      ? ""
      : otherOpen
        ? `<p class="ssi-dc-panel__warn">Recruitment #${escapeAttr(rid)} already has a pending ${escapeAttr(otherOpen.eventLabel || otherOpen.eventType)} update (#${escapeAttr(otherOpen.id)}, draft #${escapeAttr(otherOpen.draftId)}). <a href="${escapeAttr(otherOpen.generatorHref)}">Continue it</a>, or discard it in Recruitment Detail before attaching another stage.</p>`
        : `<div class="rom-form-actions gen-stage-options__attach">${stageChoiceHtml(opts)}</div>
           <p class="ssi-dc-panel__note">Attaching binds this draft to the recruitment and the chosen pending stage event and makes it the recruitment's update. The event becomes active only through Manual Publish. Need an event first? <a href="/admin/recruitments?recruitment_id=${encodeURIComponent(rid)}#recruitmentUpdatesPanel">Add Stage in Recruitment Detail</a>.</p>`;
  target.innerHTML = `${chooser}<h4 class="ssi-dc-panel__subheading">Stage events of this recruitment</h4>${stageEventsTableHtml(opts)}${attach}`;
}

async function handleUpdateContextAction(action) {
  const host = document.getElementById("generatorUpdateContext");
  const noteEl = document.getElementById("generatorUpdateContextNote");
  const say = (html) => {
    if (!noteEl) return;
    noteEl.hidden = !html;
    noteEl.innerHTML = html || "";
  };
  if (!host) return;
  if (action === "submit-review" || action === "reopen") {
    const res = await safeFetch(`/api/admin/update-workspaces/${encodeURIComponent(host.dataset.workspaceId)}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    if (!res.ok) return say(escapeAttr((res.body && res.body.message) || `Request failed (${res.status})`));
    say(action === "submit-review" ? "Submitted for review. Saving the draft again puts it back into editing." : "Back to editing.");
    await loadGeneratorDraftFromURL();
    return;
  }
  if (action === "attach-stage") {
    const choice = String((document.getElementById("generatorStageChoice") || {}).value || "");
    const rid = Number(host.dataset.recruitmentId || updateContextChosenRecruitmentId || 0);
    const [kind, value] = choice.split(":");
    if (!rid || !value) return say("Choose the recruitment and a stage event first.");
    if (!generatorStageConfirmed) return say("Confirm the selected stage, homepage section and content before attaching.");
    const res = await safeFetch(`/api/admin/generator-drafts/${encodeURIComponent(host.dataset.draftId)}/attach-stage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recruitment_id: rid, ...(kind === "event" ? { recruitment_event_id: Number(value) } : { event_type: value }) })
    });
    if (!res.ok) {
      const b = res.body || {};
      const pending = b.pendingUpdate && b.pendingUpdate.generatorHref ? ` <a href="${escapeAttr(b.pendingUpdate.generatorHref)}">Open pending update #${escapeAttr(b.pendingUpdate.id)}</a>` : "";
      say(`${escapeAttr(b.message || `Request failed (${res.status})`)}${pending}`);
      return loadStageOptions();
    }
    const out = (res.body && res.body.data) || {};
    if (out.generatorHref && out.draftId != null && String(out.draftId) !== String(host.dataset.draftId)) {
      window.location.href = out.generatorHref;
      return;
    }
    await loadGeneratorDraftFromURL();
  }
}

document.addEventListener("click", (e) => {
  const stageCard = e.target instanceof Element ? e.target.closest("[data-gen-stage-choice]") : null;
  if (stageCard && !stageCard.disabled) {
    const input = document.getElementById("generatorStageChoice");
    const next = stageCard.getAttribute("data-gen-stage-choice") || "";
    if (input && input.value !== next) generatorStageConfirmed = false;
    if (input) input.value = next;
    document.querySelectorAll("[data-gen-stage-choice]").forEach((card) => {
      const on = card === stageCard;
      card.classList.toggle("is-selected", on);
      const mark = card.querySelector(".rup-stage-card__check");
      if (mark) mark.textContent = on ? "✓" : "";
    });
    const previewHost = document.getElementById("generatorStagePreview");
    const previewHtml = generatorStagePreviewHtml(generatorStageOptionsCache, next);
    if (previewHost) previewHost.outerHTML = previewHtml;
    else {
      const select = document.querySelector("#generatorStageOptions .rup-stage-select");
      if (select) select.insertAdjacentHTML("beforeend", previewHtml);
    }
    syncGeneratorStageAttachButton();
    return;
  }
  const t = e.target instanceof Element ? e.target.closest("[data-gen-update]") : null;
  if (t) handleUpdateContextAction(t.getAttribute("data-gen-update"));
});

document.addEventListener("change", (e) => {
  const t = e.target instanceof Element ? e.target : null;
  if (!t) return;
  if (t.id === "generatorStageConfirm") {
    generatorStageConfirmed = Boolean(t.checked);
    syncGeneratorStageAttachButton();
    return;
  }
  if (t.id !== "generatorStageRecruitment") return;
  updateContextChosenRecruitmentId = t.value ? Number(t.value) : null;
  generatorStageConfirmed = false;
  loadStageOptions();
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && updateContextRow) loadStageOptions();
});

function setGeneratorModeBadge(text, stateClass) {
  const badge = document.getElementById("generatorModeBadge");
  if (!badge) return;
  badge.classList.remove("is-edit", "is-create", "is-historical", "is-recruitment-locked");
  if (stateClass) badge.classList.add(stateClass);
  badge.textContent = text;
}

function setPageUrlLocked(locked) {
  const url = document.getElementById("pageUrl");
  const modeBadge = document.getElementById("generatorModeBadge");
  const modeHint = document.getElementById("urlModeHint");
  if (!url) return;
  url.readOnly = !!locked;
  url.setAttribute("aria-readonly", locked ? "true" : "false");
  url.title = locked
    ? "URL slug cannot be changed after publish. Delete (→ Trash) and create a new page for a new URL."
    : "";
  if (locked) historicalDraftView = null;
  if (modeBadge && historicalDraftView) {
    setGeneratorModeBadge(HISTORICAL_DRAFT_BADGE, "is-historical");
  } else if (modeBadge) {
    modeBadge.classList.remove("is-historical");
    modeBadge.classList.toggle("is-edit", !!locked);
    modeBadge.classList.toggle("is-create", !locked);
    modeBadge.textContent = locked
      ? "UPDATE EXISTING PAGE · slug locked"
      : "CREATE NEW CONTENT · slug editable";
  }
  if (modeHint) {
    modeHint.textContent = locked
      ? "Edit mode: URL is locked to prevent broken links."
      : "Create mode: URL can be edited before first save.";
  }
}

function setGeneratorFeedback(type, message, options = {}) {
  const box = document.getElementById("result");
  if (!box) return;
  const safeType = String(type || "info").toLowerCase();
  const colorMap = {
    success: { bg: "#ecfdf5", border: "#bbf7d0", text: "#065f46" },
    error: { bg: "#fef2f2", border: "#fecaca", text: "#991b1b" },
    info: { bg: "#eff6ff", border: "#bfdbfe", text: "#1e3a8a" }
  };
  const palette = colorMap[safeType] || colorMap.info;
  const details = options.detailsHtml ? `<div class="feedback-details">${options.detailsHtml}</div>` : "";
  box.style.display = "block";
  box.style.background = palette.bg;
  box.style.borderColor = palette.border;
  box.style.color = palette.text;
  box.innerHTML = `<strong>${String(message || "").trim()}</strong>${details}`;
  if (safeType === "error") bumpAdminMetric("actionsFailed");
}

let generatorLastSavedAt = null;
let generatorSaveInFlight = false;
/** Set when the server committed the page but could not write its HTML: a second publish would duplicate it. */
let generatorPublishLockedAfterCommit = null;

function formatSaveClock(date) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    }).format(date);
  } catch {
    return date.toLocaleTimeString();
  }
}

function setSaveState(state, reason) {
  const el = document.getElementById("generatorSaveState");
  if (!el) return;
  el.classList.remove("is-saving", "is-saved", "is-error");
  if (state === "saving") {
    el.classList.add("is-saving");
    el.textContent = "Saving…";
    return;
  }
  if (state === "saved") {
    generatorLastSavedAt = new Date();
    el.classList.add("is-saved");
    el.textContent = `Saved ✓ · Last saved: ${formatSaveClock(generatorLastSavedAt)}`;
    return;
  }
  if (state === "error") {
    el.classList.add("is-error");
    const detail = String(reason || "").trim();
    el.textContent = detail ? `Save failed — ${detail}` : "Save failed";
    return;
  }
  if (state === "refused") {
    el.classList.add("is-error");
    el.textContent = String(reason || "Manual Publish refused");
    return;
  }
  if (generatorLastSavedAt) {
    el.classList.add("is-saved");
    el.textContent = `Last saved: ${formatSaveClock(generatorLastSavedAt)}`;
  } else {
    el.textContent = "Not saved";
  }
}

async function confirmManualPublishSummary(payload) {
  const meta = window.__generatorDraftMeta || {};
  const recruitment = meta.recruitmentTitle || "None (unbound)";
  const eventLabel = meta.eventLabel || "None";
  const homepageSection = meta.homepageSectionLabel || homepageSectionLabel(payload.status || meta.homepageSection || "");
  const draftTitle = String(payload.title || "").trim() || "Untitled";
  if (meta.recruitmentId != null && (!meta.eventLabel || meta.eventLabel === "None")) {
    setGeneratorFeedback("error", "Manual Publish blocked — stage required", {
      detailsHtml: "Select and attach the correct stage before publishing. Nothing was published."
    });
    return false;
  }
  const liveSlug = normalizeSlugKey(payload.oldSlug || "");
  const isUpdate = Boolean(liveSlug);
  const hasCanonical =
    Boolean(liveSlug) &&
    window.__generatorLinkedPublicPage &&
    window.__generatorLinkedPublicPage.status === "unique";
  const modeLine = isUpdate
    ? hasCanonical || liveSlug
      ? `Updating existing public page (/${liveSlug})`
      : `Updating existing public page (/${liveSlug})`
    : "Creating new public page";
  const combinedPublish = hasCanonical && Boolean(payload.generatorDraftId);
  const recruitmentIdLabel =
    combinedPublish && meta.recruitmentId != null ? ` (#${meta.recruitmentId})` : "";
  const lines = [
    modeLine,
    `Recruitment: ${recruitment}${recruitmentIdLabel}`,
    `Draft / Public Page Title: ${draftTitle}`,
    `Selected Stage: ${eventLabel}`,
    `Homepage Section: ${homepageSection || "None"}`,
    `Content: ${draftTitle}`,
    liveSlug ? `Public slug (permanent): /${liveSlug}` : "Public slug: will be created on publish",
    combinedPublish
      ? "Content: Combined Preview — existing page sections are kept + this update is added"
      : "",
    "",
    "This is Manual Publish. Auto Publish is disabled."
  ];

  if (window.AdminUI && typeof window.AdminUI.simpleConfirm === "function") {
    return window.AdminUI.simpleConfirm({
      title: isUpdate ? "Confirm Manual Publish / Update" : "Confirm Manual Publish",
      details: lines.filter(Boolean).join(" · "),
      warnText: isUpdate
        ? "Updates the existing permanent public page. Auto Publish stays disabled."
        : "Creates a new public page now. Auto Publish stays disabled.",
      confirmLabel: isUpdate ? "Update existing page" : "Manual Publish",
      variant: "default"
    });
  }
  return window.confirm(`${lines.join("\n")}\n\nManual Publish now?`);
}

/**
 * A recruitment's published page keeps its live title unless the publish carries an explicit
 * title change (confirmTitleChange + titleChangeReason); its slug and canonical URL never change.
 */
async function confirmPublicTitleChange(payload) {
  const liveTitle = String(window.__generatorLivePageTitle || "").trim();
  const meta = window.__generatorDraftMeta || {};
  const newTitle = String(payload.title || "").trim();
  if (!liveTitle || !payload.oldSlug || meta.recruitmentId == null || !newTitle || newTitle === liveTitle) {
    return true;
  }
  const liveSlug = normalizeSlugKey(payload.oldSlug);
  const details = `Current title: “${liveTitle}” · New title: “${newTitle}” · Page URL /${liveSlug} and canonical URL stay the same.`;
  const confirmed =
    window.AdminUI && typeof window.AdminUI.simpleConfirm === "function"
      ? await window.AdminUI.simpleConfirm({
          title: "Change Public Page Title?",
          details,
          warnText: "The published page heading, breadcrumb and homepage / section / search listings will show the new title.",
          confirmLabel: "Change title and publish",
          variant: "default"
        })
      : window.confirm(`Change Public Page Title?\n\n${details.replace(/ · /g, "\n")}`);
  if (!confirmed) {
    document.getElementById("title").value = liveTitle;
    setGeneratorFeedback("info", "Title change cancelled — nothing was published", {
      detailsHtml: `Public page title restored to “${escapeAttr(liveTitle)}”. Click Manual Publish again to publish without changing the title.`
    });
    return false;
  }
  payload.confirmTitleChange = true;
  payload.titleChangeReason = `Public Page Title edited in Generator: “${liveTitle}” → “${newTitle}”`.slice(0, 500);
  return true;
}

let allPages = [];
let pagesLoaded = false;
let recentPages = JSON.parse(localStorage.getItem("recentPages") || "[]");
let categoryTags = [];
let eventDate = "";
let eventTime = "";

function parseEventDateTimeValue(rawValue) {
  const raw = String(rawValue || "").trim();
  if (!raw) return { date: "", time: "" };
  const [date = "", time = ""] = raw.replace(" ", "T").split("T");
  return {
    date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "",
    time: /^\d{2}:\d{2}/.test(time) ? time.slice(0, 5) : ""
  };
}

function syncEventDateTimeState(rawValue) {
  console.log("RAW INPUT:", String(rawValue || ""));
  const parsed = parseEventDateTimeValue(rawValue);
  eventDate = parsed.date;
  eventTime = parsed.time;
  const eventDateTime = eventDate && eventTime ? `${eventDate}T${eventTime}` : "";
  console.log("Date:", eventDate);
  console.log("Time:", eventTime);
  console.log("FINAL SENT:", eventDateTime);
  return eventDateTime;
}

function setEventTimeInputValue(rawValue) {
  const input = document.getElementById("eventTime");
  const normalized = syncEventDateTimeState(rawValue);
  if (input) input.value = normalized;
}

// ================= SAFE FETCH =================
/** Always resolves: use .ok / .status / .body (JSON or text). */
async function safeFetch(url, options = {}) {
  try {
    const hdrs = { ...(options.headers || {}) };
    if (String(url).includes("/api/admin") && typeof window.getAdminCsrfToken === "function") {
      try {
        hdrs["X-CSRF-Token"] = await window.getAdminCsrfToken();
      } catch (err) {
        console.error("[CSRF]", err);
      }
    }
    if (typeof options.body === "string" && !hdrs["Content-Type"]) {
      hdrs["Content-Type"] = "application/json";
    }
    const res = await fetch(url, {
      credentials: "include",
      ...options,
      headers: hdrs
    });
    const status = res.status;
    const ct = res.headers.get("content-type") || "";
    let body = null;
    if (ct.includes("application/json")) {
      try {
        body = await res.json();
      } catch (e) {
        console.error("[safeFetch] JSON parse error", url, e);
        body = null;
      }
    } else if (options.parse === "text") {
      body = await res.text();
    } else {
      body = await res.text();
    }
    if (!res.ok) {
      console.error("API error:", status, url, body);
    }
    return { ok: res.ok, status, body };
  } catch (err) {
    console.error("Fetch error:", err);
    return { ok: false, status: 0, body: null, networkError: err && err.message ? String(err.message) : "network" };
  }
}

const DRAFT_STORAGE_KEY = "generatorDraft_v1";
const ADMIN_METRICS_KEY = "adminUxMetrics_v1";

function readAdminUxMetrics() {
  try {
    const raw = localStorage.getItem(ADMIN_METRICS_KEY);
    if (!raw) return { publishesSuccess: 0, actionsFailed: 0 };
    const parsed = JSON.parse(raw);
    return {
      publishesSuccess: Number(parsed && parsed.publishesSuccess) || 0,
      actionsFailed: Number(parsed && parsed.actionsFailed) || 0
    };
  } catch {
    return { publishesSuccess: 0, actionsFailed: 0 };
  }
}

function writeAdminUxMetrics(next) {
  try {
    localStorage.setItem(
      ADMIN_METRICS_KEY,
      JSON.stringify({
        publishesSuccess: Math.max(0, Number(next && next.publishesSuccess) || 0),
        actionsFailed: Math.max(0, Number(next && next.actionsFailed) || 0)
      })
    );
  } catch {
    // ignore
  }
}

function bumpAdminMetric(key) {
  const current = readAdminUxMetrics();
  current[key] = (Number(current[key]) || 0) + 1;
  writeAdminUxMetrics(current);
}

function setInlineFieldError(fieldId, message) {
  const errorEl = document.getElementById(`${fieldId}Error`);
  const input = document.getElementById(fieldId);
  if (errorEl) errorEl.textContent = String(message || "").trim();
  if (input) input.setAttribute("aria-invalid", message ? "true" : "false");
}

function validateFieldNow(fieldId) {
  const el = document.getElementById(fieldId);
  if (!el) return true;
  const val = String(el.value || "").trim();
  if (fieldId === "title") {
    if (!val || val.length < 5) {
      setInlineFieldError("title", "Minimum 5 characters required.");
      return false;
    }
    setInlineFieldError("title", "");
    return true;
  }
  if (fieldId === "pageUrl") {
    const oldSlug = String(document.getElementById("oldSlug")?.value || "").trim();
    if (!oldSlug) {
      setInlineFieldError("pageUrl", "");
      return true;
    }
    if (!val || !/^\/?[a-z0-9-]+(\.html)?$/i.test(val)) {
      setInlineFieldError("pageUrl", "Edit mode: keep existing URL format.");
      return false;
    }
    setInlineFieldError("pageUrl", "");
    return true;
  }
  if (fieldId === "lastDate") {
    if (val && !isValidLastDateInput(val)) {
      setInlineFieldError("lastDate", "Use valid DD/MM/YYYY or YYYY-MM-DD.");
      return false;
    }
    setInlineFieldError("lastDate", "");
    return true;
  }
  return true;
}

/**
 * Breaking News is managed in Homepage Management. Generator only preserves
 * loaded values on draft/publish so edits here do not wipe placement.
 */
let preservedBreaking = { breaking: false, breakingOrder: 0 };

function setPreservedBreaking(breaking, breakingOrder) {
  const order =
    breakingOrder === "" || breakingOrder == null ? 0 : Number(breakingOrder);
  preservedBreaking = {
    breaking: Boolean(breaking),
    breakingOrder: Number.isFinite(order) && order >= 0 ? order : 0
  };
}

let smallBoxSlotOccupancy = {};

function isDesktopOnlySmallBoxSlot(slot) {
  const n = Number(slot);
  return Number.isInteger(n) && n >= 7 && n <= 8;
}

function defaultSmallBoxSlotHint() {
  return "";
}

function setSmallBoxSlotFormValue(slot) {
  const el = document.getElementById("smallBoxSlot");
  if (!el) return;
  if (slot == null || slot === "" || slot === "normal") {
    el.value = "";
  } else {
    el.value = String(slot);
  }
  updateSmallBoxSlotHint();
}

async function loadSmallBoxSlotOccupancy() {
  try {
    const res = await fetch("/api/admin/small-box-slots", { credentials: "include" });
    if (!res.ok) return;
    const json = await res.json();
    const rows = Array.isArray(json.data) ? json.data : [];
    smallBoxSlotOccupancy = {};
    rows.forEach((row) => {
      if (row && row.slot != null) {
        smallBoxSlotOccupancy[String(row.slot)] = row.title || row.slug || "";
      }
    });
    updateSmallBoxSlotHint();
  } catch (err) {
    console.warn("small box slot occupancy load failed", err);
  }
}

function updateSmallBoxSlotHint() {
  const hint = document.getElementById("smallBoxSlotHint");
  const select = document.getElementById("smallBoxSlot");
  if (!hint || !select) return;
  const slot = select.value;
  if (!slot) {
    hint.textContent = defaultSmallBoxSlotHint();
    return;
  }
  const occupant = smallBoxSlotOccupancy[slot];
  const currentSlug = (document.getElementById("oldSlug")?.value || "").trim();
  const currentTitle = (document.getElementById("title")?.value || "").trim();
  const isSelf =
    occupant &&
    currentTitle &&
    String(occupant).trim().toLowerCase() === currentTitle.trim().toLowerCase();
  if (occupant && !isSelf) {
    hint.textContent = `Slot ${slot} is currently: ${occupant}. Saving will move it to Normal.`;
  } else if (isDesktopOnlySmallBoxSlot(slot)) {
    hint.textContent = `Slot ${slot} is desktop only (hidden on mobile).`;
  } else {
    hint.textContent = `Slot ${slot} will appear in homepage small boxes.`;
  }
}

/** Refresh visual section builder after #data changes programmatically. */
function syncSectionEditorFromData() {
  if (typeof window.sectionEditor?.syncFromTextarea === "function") {
    window.sectionEditor.syncFromTextarea();
  }
  emitGeneratorEvent("generator:content-change", { source: "sync" });
}

/** Compile visual sections into #data before save/preview. */
function flushSectionEditorBeforeRead() {
  if (typeof window.sectionEditor?.flushToTextarea === "function") {
    window.sectionEditor.flushToTextarea();
  }
  emitGeneratorEvent("generator:content-change", { source: "flush" });
}

function normalizeSlugKey(value) {
  return String(value || "")
    .trim()
    .replace(/^\/+/, "")
    .replace(/\.html$/i, "")
    .toLowerCase();
}

function normalizeTagValue(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function syncCategoryHiddenInput() {
  const hidden = document.getElementById("category");
  if (!hidden) return;
  hidden.value = categoryTags.join(", ");
}

function renderCategoryTags() {
  const host = document.getElementById("tagChips");
  if (!host) return;
  host.innerHTML = "";
  categoryTags.forEach((tag) => {
    const pill = document.createElement("span");
    pill.className = "tag-chip";
    pill.textContent = tag;

    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "tag-chip-remove";
    rm.textContent = "×";
    rm.setAttribute("aria-label", `Remove ${tag}`);
    rm.addEventListener("click", () => {
      categoryTags = categoryTags.filter((t) => t !== tag);
      renderCategoryTags();
      syncCategoryHiddenInput();
    });

    pill.appendChild(rm);
    host.appendChild(pill);
  });
}

function setCategoryTagsFromString(value) {
  categoryTags = Array.from(
    new Set(
      String(value || "")
        .split(",")
        .map(normalizeTagValue)
        .filter(Boolean)
    )
  );
  renderCategoryTags();
  syncCategoryHiddenInput();
}

function setupCategoryTagInput() {
  const input = document.getElementById("categoryTagInput");
  const hidden = document.getElementById("category");
  if (!input || !hidden) return;

  setCategoryTagsFromString(hidden.value || "");

  const commitInputTag = () => {
    const v = normalizeTagValue(input.value);
    if (!v) return;
    if (!categoryTags.includes(v)) {
      categoryTags.push(v);
      renderCategoryTags();
      syncCategoryHiddenInput();
    }
    input.value = "";
  };

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      commitInputTag();
    }
    if (e.key === "Backspace" && !input.value && categoryTags.length) {
      categoryTags.pop();
      renderCategoryTags();
      syncCategoryHiddenInput();
    }
  });

  input.addEventListener("blur", commitInputTag);
}

function clearDraftStorage() {
  try {
    localStorage.removeItem(DRAFT_STORAGE_KEY);
    localStorage.setItem("generatorPendingDrafts", "0");
  } catch {
    // ignore
  }
}

function getGeneratorDraftId() {
  const raw = String(document.getElementById("generatorDraftId")?.value || "").trim();
  const id = parseInt(raw, 10);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function linkedReviewIdValue(explicit) {
  const candidates = [
    explicit,
    new URLSearchParams(window.location.search).get("reviewId"),
    window.__generatorDraftMeta && window.__generatorDraftMeta.reviewId
  ];
  for (const value of candidates) {
    const raw = String(value == null ? "" : value).trim();
    if (/^[1-9]\d{0,11}$/.test(raw)) return raw;
  }
  return "";
}

function reviewReturnHref() {
  const reviewId = linkedReviewIdValue();
  return reviewId ? `/admin/recruitment-review-queue?id=${encodeURIComponent(reviewId)}` : "";
}

function draftReviewHref(draftId, recruitmentId, reviewId) {
  const id = encodeURIComponent(draftId);
  let raw = recruitmentId;
  if (raw == null || raw === "") {
    const meta = window.__generatorDraftMeta;
    if (meta && meta.recruitmentId != null) raw = meta.recruitmentId;
  }
  if (raw == null || raw === "") raw = urlRecruitmentId();
  const rid = Number(raw);
  const recruitment = Number.isInteger(rid) && rid > 0 ? `&recruitmentId=${encodeURIComponent(rid)}` : "";
  const linkedReview = linkedReviewIdValue(reviewId);
  const review = linkedReview ? `&reviewId=${encodeURIComponent(linkedReview)}` : "";
  return `/generator?draftId=${id}${recruitment}&review=draft${review}`;
}

/** Link to Draft Review: the source evidence, field checks and every Manual Publish check of the saved draft live there. */
function renderDraftReviewLink(row) {
  const box = document.getElementById("generatorDraftReviewLink");
  const text = document.getElementById("generatorDraftReviewLinkText");
  const link = document.getElementById("generatorDraftReviewLinkHref");
  if (!box || !text || !link) return;
  const id = row && row.id != null ? row.id : null;
  if (id == null) {
    box.hidden = true;
    syncRecruitmentWorkflowChrome(null);
    return;
  }
  const review = row.review && row.review.label ? row.review.label : "Not reviewed";
  const creation = row.creation && row.creation.label ? row.creation.label : null;
  text.textContent = `Draft #${id} · Review: ${review}${creation ? ` · Created as: ${creation}` : ""}. Source evidence, field checks and every Manual Publish check are in Draft Review.`;
  const linkedReview =
    row.payload && row.payload.reviewLinkage && row.payload.reviewLinkage.reviewId
      ? row.payload.reviewLinkage.reviewId
      : row.reviewId;
  link.href = draftReviewHref(id, row.recruitmentId, linkedReview);
  box.hidden = false;
  syncRecruitmentWorkflowChrome(row);
}

function setToolLabel(id, desktop, mobile) {
  const el = document.getElementById(id);
  if (!el) return;
  el.setAttribute("data-label-desktop", desktop);
  el.setAttribute("data-label-mobile", mobile);
  const desk = el.querySelector(".action-btn__label--desktop");
  const mob = el.querySelector(".action-btn__label--mobile");
  if (desk) desk.textContent = desktop;
  if (mob) mob.textContent = mobile;
}

/** Recruitment drafts keep one page: Combined Preview, then Verify, Save Draft, and Manual Publish. */
function syncRecruitmentWorkflowChrome(row) {
  const verify = document.getElementById("generatorVerifyLink");
  const publish = document.getElementById("savePageBtn");
  const rid = Number(row && (row.recruitmentId != null ? row.recruitmentId : row.recruitment_id));
  const isRecruitment = Number.isInteger(rid) && rid > 0 && row && row.id != null;
  setToolLabel("previewBtn", isRecruitment ? "Combined Preview" : "Preview", "Preview");
  if (verify) {
    if (!isRecruitment) {
      verify.hidden = true;
      verify.removeAttribute("href");
    } else {
      const linkedReview =
        row.payload && row.payload.reviewLinkage && row.payload.reviewLinkage.reviewId
          ? row.payload.reviewLinkage.reviewId
          : row.reviewId;
      verify.hidden = false;
      verify.href = draftReviewHref(row.id, rid, linkedReview);
      verify.title = "Verify the saved draft. This does not publish.";
    }
  }
  if (publish && isRecruitment) publish.title = "Manual Publish. Auto-Publish is off.";
}

/**
 * Build the optional generatorDraftId field for /api/admin/pages.
 * Joi accepts number | string (incl. ""), but NOT null — omit when unset.
 */
function buildGeneratorDraftIdPayloadField(draftId) {
  const id =
    draftId == null || draftId === ""
      ? null
      : Number.isInteger(draftId)
        ? draftId
        : parseInt(String(draftId).trim(), 10);
  if (Number.isInteger(id) && id > 0) {
    return { generatorDraftId: id };
  }
  return {};
}

function setGeneratorDraftId(id) {
  const el = document.getElementById("generatorDraftId");
  if (!el) return;
  el.value = id != null && id !== "" ? String(id) : "";
  syncSaveDraftButtonState();
  updateRecruitmentContextCard();
}

function isEditingLivePage() {
  return Boolean(normalizeSlugKey(document.getElementById("oldSlug")?.value || ""));
}

function collectGeneratorDraftPayload() {
  flushSectionEditorBeforeRead();
  return {
    title: inputValueById("title"),
    post_name: inputValueById("post_name"),
    total_posts: inputValueById("total_posts"),
    advertisement_no: inputValueById("advertisement_no"),
    status: document.getElementById("status")?.value || "",
    customStatus: document.getElementById("customStatus")?.value || "",
    category: inputValueById("category"),
    structuredQualification: document.getElementById("structuredQualification")?.value || "",
    structuredState: document.getElementById("structuredState")?.value || "",
    structuredDepartment: document.getElementById("structuredDepartment")?.value || "",
    pageUrl: inputValueById("pageUrl"),
    data: document.getElementById("data")?.value || "",
    breaking: preservedBreaking.breaking,
    breakingOrder: preservedBreaking.breakingOrder || "",
    eventTime: document.getElementById("eventTime")?.value || "",
    lastDate: document.getElementById("lastDate")?.value || "",
    smallBoxSlot: document.getElementById("smallBoxSlot")?.value || "",
    badges: collectBadgesFromForm(),
    draftTemplate: window.GeneratorDraftTemplate?.currentPin?.()
  };
}

let recruitmentContextEnabled = false;

/**
 * Capability probe for the recruitment chooser of the "Linked recruitment update" panel.
 * MUST NOT call /recruitments/:id/events with a placeholder/default ID (e.g. 1).
 */
async function probeEditorialAttachmentFlag() {
  try {
    const res = await safeFetch("/api/admin/recruitments?limit=1");
    if (res.status === 503) return false;
    return Boolean(res.ok);
  } catch {
    return false;
  }
}

function formatRecruitmentOptionLabel(row) {
  const title = String(row.title || "Untitled").trim();
  const dept = row.department ? ` · ${row.department}` : "";
  const year = row.cycle_year ? ` (${row.cycle_year})` : "";
  return `${title}${dept}${year}`;
}

function updateRecruitmentContextCard() {
  const card = document.getElementById("generatorContextCard");
  const draftId = getGeneratorDraftId();
  const meta = window.__generatorDraftMeta || {};
  const linkedPage = window.__generatorLinkedPublicPage || null;
  const pageOwn = window.__generatorPageOwnership || null;
  const draftTitle =
    String(document.getElementById("title")?.value || "").trim() ||
    meta.title ||
    (draftId ? `Draft #${draftId}` : "Untitled (not saved)");
  const live = isEditingLivePage();
  const liveSlug = normalizeSlugKey(document.getElementById("oldSlug")?.value || "");
  const pageBound = Boolean(
    pageOwn &&
      pageOwn.recruitmentBound &&
      pageOwn.recruitmentId != null &&
      Number(pageOwn.recruitmentId) > 0
  );
  const linked =
    meta.recruitmentId != null ||
    Boolean(meta.recruitmentTitle) ||
    pageBound;

  const recName =
    meta.recruitmentTitle ||
    (pageBound ? pageOwn.recruitmentTitle : null) ||
    "None (parent identity)";
  const eventName =
    meta.eventLabel ||
    (pageBound && pageOwn.authoritativeEventType
      ? String(pageOwn.authoritativeEventType).replace(/_/g, " ")
      : null) ||
    "None (lifecycle stage)";

  let publicPageLabel = "No canonical page yet";
  if (linkedPage && linkedPage.status === "unique" && linkedPage.page && linkedPage.page.slug) {
    publicPageLabel = `/${linkedPage.page.slug}`;
  } else if (linkedPage && linkedPage.status === "ambiguous") {
    publicPageLabel = "Multiple linked pages — resolve canonical mapping";
  } else if (live && liveSlug) {
    publicPageLabel = `/${liveSlug}`;
  }

  let modeLabel = "CREATE NEW CANONICAL PAGE";
  let modeTitle = "NEW RECRUITMENT CONTENT";
  // Existing published canonical slug ⇒ always UPDATE (never CREATE).
  if (live) {
    modeLabel = "UPDATE EXISTING PAGE";
    modeTitle = draftId
      ? linked
        ? "UPDATE EXISTING RECRUITMENT · EDITING DRAFT (update only)"
        : "EDITING DRAFT"
      : "EDITING LIVE PAGE";
  } else if (draftId && linkedPage && linkedPage.status === "unique") {
    modeLabel = "UPDATE EXISTING PAGE";
    modeTitle = "UPDATE EXISTING RECRUITMENT · EDITING DRAFT (update only)";
  } else if (draftId) {
    modeLabel = "CREATE NEW CANONICAL PAGE";
    modeTitle = "CREATE NEW RECRUITMENT · EDITING DRAFT";
  } else if (linked) {
    modeTitle = "NEW RECRUITMENT CONTENT";
    modeLabel = "CREATE NEW CANONICAL PAGE";
  }

  const setText = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  };
  setText("generatorContextModeTitle", modeTitle);
  const recruitmentDisplayId =
    (meta.recruitmentId != null ? String(meta.recruitmentId) : "") ||
    (pageBound && pageOwn.recruitmentId != null ? String(pageOwn.recruitmentId) : "");
  setText(
    "generatorContextRecruitment",
    linked
      ? recruitmentDisplayId
        ? `${recName} (#${recruitmentDisplayId})`
        : recName
      : "NOT BOUND"
  );
  setText(
    "generatorContextEvent",
    meta.recruitmentEventId != null ? `${eventName} (#${meta.recruitmentEventId})` : eventName
  );
  setText(
    "generatorContextDraft",
    draftId ? `${draftTitle} (#${draftId})` : "No parked draft (unsaved content)"
  );
  setText("generatorContextPublicPage", publicPageLabel);
  setText("generatorContextStatus", modeLabel);

  const isUpdateMode = modeLabel === "UPDATE EXISTING PAGE";
  setText(
    "generatorContextExtraction",
    meta.extractionCode || meta.extractionStatus || "—"
  );
  setText("generatorContextValidation", meta.validationStatus || "—");
  setText(
    "generatorContextNextAction",
    isUpdateMode
      ? "Preview → HUMAN MANUAL PUBLISH (UPDATE same slug)"
      : "Preview → HUMAN MANUAL PUBLISH (CREATE canonical page)"
  );

  const slugLockEl = document.getElementById("generatorContextSlugLock");
  if (slugLockEl) {
    slugLockEl.hidden = !isUpdateMode;
    if (isUpdateMode) {
      slugLockEl.textContent = liveSlug
        ? `SLUG LOCKED: /${liveSlug}`
        : "SLUG LOCKED — UPDATE EXISTING PAGE only";
    }
  }

  const ownershipExtra = document.getElementById("generatorContextOwnershipExtra");
  if (ownershipExtra) {
    const bits = [];
    if (meta.updateId) bits.push(`Source update #${meta.updateId}`);
    if (meta.reviewId) bits.push(`Review #${meta.reviewId}`);
    if (meta.conversionRequired) bits.push("Conversion required");
    if (linkedPage && linkedPage.status === "ambiguous") {
      bits.push("REPAIR REQUIRED: ambiguous canonical pages");
    }
    if (live && pageOwn && (pageOwn.recruitmentLinkage === "unbound" || pageOwn.recruitmentOrphan)) {
      bits.push(
        pageOwn.recruitmentOrphan
          ? "REPAIR REQUIRED: linked recruitment missing"
          : "REPAIR REQUIRED: page not linked to a Recruitment"
      );
    }
    ownershipExtra.textContent = bits.join(" · ");
    ownershipExtra.hidden = bits.length === 0;
  }

  const bindEl = document.getElementById("generatorBindingVisual");
  if (bindEl) {
    bindEl.innerHTML = linked
      ? `<span class="gen-bind__node">Draft (content)</span><span class="gen-bind__arrow" aria-hidden="true">↓</span><span class="gen-bind__mid">linked to</span><span class="gen-bind__arrow" aria-hidden="true">↓</span><span class="gen-bind__node">${escapeAttr(recName)}</span>`
      : `<span class="gen-bind__node">Draft (content)</span><span class="gen-bind__arrow" aria-hidden="true">↓</span><span class="gen-bind__mid">Not linked to Recruitment</span>`;
  }
  if (card) card.hidden = false;
}

function clearRecruitmentContext() {
  window.__generatorPageOwnership = null;
  if (window.__generatorDraftMeta) {
    window.__generatorDraftMeta.recruitmentId = null;
    window.__generatorDraftMeta.recruitmentEventId = null;
    window.__generatorDraftMeta.recruitmentTitle = null;
    window.__generatorDraftMeta.eventLabel = null;
  }
  renderUpdateContext(null);
  updateRecruitmentContextCard();
}

/**
 * Apply canonical page↔recruitment ownership from GET /api/admin/pages/:slug.
 * Same source as Page Manager — does NOT auto-bind or guess from title/slug text.
 */
async function applyCanonicalPageOwnershipFromAdminPage(page) {
  if (!page || typeof page !== "object") return;

  const rid = page.recruitment_id != null ? Number(page.recruitment_id) : null;
  const eid = page.recruitment_event_id != null ? Number(page.recruitment_event_id) : null;
  const linkage = String(page.recruitmentLinkage || "").toLowerCase();
  const bound =
    page.recruitmentBound === true ||
    (linkage === "bound" && Number.isInteger(rid) && rid > 0);
  const orphan =
    page.recruitmentOrphan === true ||
    linkage === "orphan" ||
    (Number.isInteger(rid) && rid > 0 && !bound && !page.recruitmentTitle);

  window.__generatorPageOwnership = {
    recruitmentId: Number.isInteger(rid) && rid > 0 ? rid : null,
    recruitmentEventId: Number.isInteger(eid) && eid > 0 ? eid : null,
    recruitmentTitle: bound ? page.recruitmentTitle || null : null,
    recruitmentLinkage:
      linkage ||
      (Number.isInteger(rid) && rid > 0 ? (orphan ? "orphan" : "bound") : "unbound"),
    recruitmentBound: Boolean(bound),
    recruitmentOrphan: Boolean(orphan),
    authoritativeEventType: bound ? page.authoritativeEventType || null : null
  };

  window.__generatorDraftMeta = {
    ...(window.__generatorDraftMeta || {}),
    recruitmentTitle: bound ? page.recruitmentTitle || null : null,
    eventLabel:
      bound && page.authoritativeEventType
        ? String(page.authoritativeEventType).replace(/_/g, " ")
        : null
  };

  updateRecruitmentContextCard();
}

/**
 * Manual Publish repeats the loaded draft's stored binding, so a tab whose draft was rebound
 * meanwhile is refused instead of publishing under a stale recruitment / event.
 */
function storedRecruitmentBindingForPublish() {
  const meta = window.__generatorDraftMeta || {};
  if (!getGeneratorDraftId() || meta.recruitmentId == null) return {};
  return {
    recruitment_id: Number(meta.recruitmentId),
    ...(meta.recruitmentEventId != null ? { recruitment_event_id: Number(meta.recruitmentEventId) } : {})
  };
}

async function initRecruitmentContext() {
  recruitmentContextEnabled = await probeEditorialAttachmentFlag();
  updateRecruitmentContextCard();
}

function applyGeneratorDraftPayload(payload) {
  const d = payload && typeof payload === "object" ? payload : {};
  if (document.getElementById("title")) document.getElementById("title").value = d.title || "";
  if (document.getElementById("post_name")) document.getElementById("post_name").value = d.post_name || "";
  if (document.getElementById("total_posts")) document.getElementById("total_posts").value = d.total_posts || "";
  if (document.getElementById("advertisement_no")) {
    document.getElementById("advertisement_no").value = d.advertisement_no || "";
  }
  if (document.getElementById("data")) {
    const raw = d.data || d.content || d.text || "";
    document.getElementById("data").value =
      window.SectionEditorModel && typeof window.SectionEditorModel.normalizeEditorText === "function"
        ? window.SectionEditorModel.normalizeEditorText(raw)
        : raw;
  }
  syncSectionEditorFromData();
  if (typeof window.sectionEditor?.preferVisualIfSafe === "function") {
    window.sectionEditor.preferVisualIfSafe();
  }
  if (document.getElementById("category")) {
    document.getElementById("category").value = d.category || "";
    setCategoryTagsFromString(d.category || "");
  }
  setNormalizedSelectValue("structuredQualification", d.structuredQualification);
  setNormalizedSelectValue("structuredState", d.structuredState);
  setNormalizedSelectValue("structuredDepartment", d.structuredDepartment);
  if (document.getElementById("pageUrl")) document.getElementById("pageUrl").value = d.pageUrl || "";
  if (document.getElementById("customStatus")) {
    document.getElementById("customStatus").value = d.customStatus || "";
  }
  if (document.getElementById("status")) {
    document.getElementById("status").value = d.status || "";
  }
  applyStatusToForm(d.customStatus || d.status || "");
  setPreservedBreaking(d.breaking, d.breakingOrder);
  setEventTimeInputValue(d.eventTime || "");
  if (document.getElementById("lastDate") && d.lastDate) {
    document.getElementById("lastDate").value = d.lastDate;
  }
  setSmallBoxSlotFormValue(d.smallBoxSlot != null ? d.smallBoxSlot : "");
  applyBadgesToForm(Array.isArray(d.badges) ? d.badges : []);
  document.getElementById("oldSlug").value = "";
  document.getElementById("pageId").value = "";
  setDeleteButtonVisible(false);
  setPageUrlLocked(false);
  updateSlugPreview();
  updateEditorStats();
  scheduleContentAnalysis();
}

/**
 * Live-page edits (no server draft) publish via Save / Update only. An open server draft —
 * including an UPDATE draft bound to an existing canonical page — always saves to that draft.
 */
function isDraftSaveBlocked() {
  return (isEditingLivePage() && !getGeneratorDraftId()) || Boolean(recruitmentPageEditBlocked) || Boolean(requestedDraftLoadBlock);
}

function syncSaveDraftButtonState() {
  const btn = document.getElementById("saveDraftBtn");
  if (!btn) return;
  const blocked = isDraftSaveBlocked() || Boolean(historicalDraftView);
  btn.disabled = blocked;
  btn.title = requestedDraftLoadBlock
    ? "This draft did not load. Save Draft will not create a new unlinked draft."
    : historicalDraftView
    ? "Published history is read-only. Start a new page or create a new Manual Update."
    : recruitmentPageEditBlocked
    ? "Recruitment pages are updated from Recruitment Detail (Combined Update Draft); no draft is created here."
    : blocked
    ? "Draft save is only for new unpublished pages. This page is already live — use Save / Update."
    : "";
}

async function saveGeneratorDraftToServer() {
  if (historicalDraftView) {
    setGeneratorFeedback("error", "Cannot save draft", { detailsHtml: historicalDraftBlockHtml() });
    return;
  }
  if (requestedDraftLoadBlock) {
    setGeneratorFeedback("error", "Save Draft is off", {
      detailsHtml: `Draft #${escapeAttr(requestedDraftLoadBlock.draftId)} did not load. A new unlinked draft was not created.`
    });
    return;
  }
  if (recruitmentPageEditBlocked) {
    setGeneratorFeedback("error", "Direct edit is not available for a recruitment page", { detailsHtml: recruitmentPageBlockHtml(recruitmentPageEditBlocked) });
    return;
  }
  if (isDraftSaveBlocked()) {
    setGeneratorFeedback("error", "Cannot save draft", {
      detailsHtml: "This page is already live. Use <strong>Save / Update</strong>, or open Page Generator for a new page."
    });
    return;
  }

  const payload = collectGeneratorDraftPayload();
  const titleLen = String(payload.title || "").trim().length;
  const dataLen = String(payload.data || "").trim().length;
  if (titleLen < 3 && dataLen < 20) {
    setGeneratorFeedback("error", "Draft too empty", {
      detailsHtml: "Add a title (3+ characters) or content (20+ characters) before saving a draft."
    });
    return;
  }

  const draftId = getGeneratorDraftId();
  const btn = document.getElementById("saveDraftBtn");
  if (btn) {
    btn.disabled = true;
    setActionBtnLabel(btn, "Saving…");
  }
  setSaveState("saving");

  try {
    const body = {
      payload,
      contentOrigin: { aiConversions: [] }
    };
    if (draftId != null) body.id = draftId;

    const fetchRes = await safeFetch("/api/admin/generator-drafts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });

    if (!fetchRes.ok) {
      const msg =
        (fetchRes.body && (fetchRes.body.message || fetchRes.body.error)) ||
        fetchRes.networkError ||
        `Request failed (${fetchRes.status})`;
      setSaveState("error", String(msg));
      setGeneratorFeedback("error", "Draft save failed", { detailsHtml: String(msg) });
      return;
    }

    const saved = fetchRes.body && fetchRes.body.data ? fetchRes.body.data : {};
    const savedId = saved.id != null ? saved.id : draftId;
    if (savedId != null) setGeneratorDraftId(savedId);
    renderDraftReviewLink(savedId != null ? { ...saved, id: savedId } : null);
    window.__generatorDraftMeta = {
      ...(window.__generatorDraftMeta || {}),
      title: saved.title || payload.title || ""
    };
    // Keep form content — do not clear after save (browser backup ≠ server draft).
    clearDraftStorage();
    saveDraftToStorage();
    setSaveState("saved");
    emitGeneratorEvent("generator:draft-saved", { draftId: savedId != null ? Number(savedId) : null });
    updateRecruitmentContextCard();
    // A newly saved draft can now be linked to a recruitment and its stage event.
    if (savedId != null && draftId == null && !isEditingLivePage()) renderUpdateContext({ ...saved, id: savedId });
    const openParams = new URLSearchParams();
    if (savedId) openParams.set("draftId", String(savedId));
    const openReviewId = linkedReviewIdValue();
    if (openReviewId) openParams.set("reviewId", openReviewId);
    const openRecruitmentId = urlRecruitmentId();
    if (openRecruitmentId) openParams.set("recruitmentId", String(openRecruitmentId));
    const openHref = savedId ? `/generator?${openParams.toString()}` : "/generator";
    const updateOnly =
      isEditingLivePage() &&
      window.__generatorExistingPageContent != null &&
      !(window.__generatorDraftMeta && window.__generatorDraftMeta.mergeApplied);
    setGeneratorFeedback(
      "success",
      `Draft saved${savedId ? ` · Draft #${savedId}` : ""}${saved.title ? `: ${saved.title}` : ""}`,
      {
        detailsHtml:
          `${
            updateOnly
              ? "Saved update-only content to the same draft. Recruitment, event and Review Queue links are unchanged; Preview shows existing page + this update. "
              : "Server draft kept open for editing. "
          }Browser backup is separate from the saved draft. <a href="${escapeAttr(openHref)}"><strong>Open saved draft</strong></a>${savedId ? ` (Draft #${escapeAttr(savedId)})` : ""}.${
            savedId ? ` Check it in <a href="${escapeAttr(draftReviewHref(savedId))}"><strong>Draft Review</strong></a> before Manual Publish.` : ""
          }`
      }
    );
    window.AdminUI?.toastSuccess?.(`Draft saved${savedId ? ` · #${savedId}` : ""}`);
    if (typeof window.refreshGeneratorDraftsSidebar === "function") {
      window.refreshGeneratorDraftsSidebar();
    }
    try {
      const url = new URL(window.location.href);
      if (savedId) {
        url.searchParams.set("draftId", String(savedId));
        url.searchParams.delete("generatorDraftId");
        window.history.replaceState({}, "", url.toString());
      }
    } catch {
      /* ignore history errors */
    }
  } catch (err) {
    console.error("Draft save error:", err);
    setSaveState("error", "Network error while saving draft.");
    setGeneratorFeedback("error", "Draft save failed", {
      detailsHtml: "Network error while saving draft."
    });
  } finally {
    syncSaveDraftButtonState();
    if (btn) restoreActionBtnLabels(btn);
  }
}

function urlRecruitmentId() {
  const n = Number(new URLSearchParams(window.location.search).get("recruitmentId"));
  return Number.isInteger(n) && n > 0 ? n : null;
}

function recruitmentQueryMismatch(actualId) {
  const wanted = urlRecruitmentId();
  if (wanted == null) return false;
  const actual = actualId != null && actualId !== "" ? Number(actualId) : null;
  return actual !== wanted;
}

function showRecruitmentDraftMismatch(draftId) {
  requestedDraftLoadBlock = { draftId: String(draftId || "") };
  resetGeneratorForm();
  setGeneratorDraftId("");
  setGeneratorFeedback("error", "This draft is not linked to that recruitment", {
    detailsHtml: `Draft #${escapeAttr(draftId)} does not belong to Recruitment #${escapeAttr(urlRecruitmentId())}. Open it again from Review Center. Save Draft stays off so a new unlinked draft is not created.`
  });
}

function reviewReturnDetails(sentence) {
  const href = reviewReturnHref();
  const reviewId = linkedReviewIdValue();
  const link = href
    ? `<a href="${escapeAttr(href)}"><strong>Return to Review #${escapeAttr(reviewId)}</strong></a>`
    : "Return to the review from Review Center";
  return `${sentence} ${link}. Save Draft stays off so a blank form cannot create an unlinked draft.`;
}

function draftLoadFailureCopy(status, body, networkError) {
  const code = Number(status) || 0;
  if (networkError || code === 0) {
    return {
      title: "Network error while loading the draft",
      detailsHtml: reviewReturnDetails("The draft could not be loaded because the network request failed. This is not a missing draft.")
    };
  }
  if (code === 404) {
    return {
      title: null,
      detailsHtml: null
    };
  }
  if (code === 401 || code === 403) {
    return {
      title: "You cannot open this draft",
      detailsHtml: reviewReturnDetails("Sign in again with permission to open this draft. It was not treated as a missing draft.")
    };
  }
  if (code === 429) {
    return {
      title: "Too many requests while loading the draft",
      detailsHtml: reviewReturnDetails("Wait, then reload this same draft. No other draft was opened.")
    };
  }
  if (code >= 500) {
    return {
      title: "The server could not load this draft",
      detailsHtml: reviewReturnDetails("A server error stopped the load. This is not a missing draft. Reload this page to try the same draft again.")
    };
  }
  const message = body && (body.message || body.error);
  return {
    title: "This draft could not be loaded",
    detailsHtml: reviewReturnDetails(
      message ? String(message) : `The draft request failed (${code}). It was not treated as a missing draft.`
    )
  };
}

function blockUnloadedDraft(draftId, title, detailsHtml) {
  requestedDraftLoadBlock = { draftId: String(draftId || "") };
  resetGeneratorForm();
  setGeneratorDraftId("");
  syncSaveDraftButtonState();
  setGeneratorFeedback("error", title, { detailsHtml });
}

/** ?preview=combined or ?preview=1 opens the existing Preview after the draft editor is ready. */
function openCombinedPreviewFromQuery() {
  const preview = new URLSearchParams(window.location.search).get("preview");
  if ((preview !== "combined" && preview !== "1" && preview !== "page") || getGeneratorDraftId() == null) return;
  document.getElementById("previewBtn")?.click();
  const panel = document.getElementById("gen-step-preview");
  if (panel && typeof panel.scrollIntoView === "function") {
    try {
      panel.scrollIntoView({ block: "start" });
    } catch {
      /* ignore */
    }
  }
}

async function loadGeneratorDraftFromURL() {
  const search = new URLSearchParams(window.location.search);
  const draftId = search.get("draftId") || search.get("generatorDraftId");
  if (!draftId) return false;

  try {
    const data = await safeFetch("/api/admin/generator-drafts/" + encodeURIComponent(draftId));
    if (!data.ok || !data.body || !data.body.success || !data.body.data) {
      const publishedMeta = data.body && data.body.data;
      if (
        publishedMeta &&
        String(publishedMeta.status || "").toLowerCase() === "published"
      ) {
        const liveSlug = publishedMeta.publishedSlug || null;
        const rid = publishedMeta.recruitmentId != null ? publishedMeta.recruitmentId : null;
        if (recruitmentQueryMismatch(rid)) {
          showRecruitmentDraftMismatch(publishedMeta.id);
          return true;
        }
        historicalDraftView = { id: publishedMeta.id, slug: liveSlug, recruitmentId: rid };
        resetGeneratorForm();
        setGeneratorModeBadge(HISTORICAL_DRAFT_BADGE, "is-historical");
        syncSaveDraftButtonState();
        const publishBtn = document.getElementById("savePageBtn");
        if (publishBtn) {
          publishBtn.disabled = true;
          publishBtn.title = "Published history is read-only — Manual Publish is not available for this draft.";
        }
        const links = [];
        if (liveSlug) {
          links.push(
            `<a href="/${escapeAttr(String(liveSlug).replace(/^\/+/, ""))}" target="_blank" rel="noopener noreferrer"><strong>Open published page</strong></a>`
          );
          links.push(
            rid
              ? `<a href="/admin/recruitments?recruitment_id=${encodeURIComponent(rid)}#canonicalPageLifecycle">Recruitment Details (canonical page, versions)</a>`
              : `<a href="/admin/published-pages?q=${encodeURIComponent(liveSlug)}">Published Pages (history)</a>`
          );
        } else {
          links.push(`<a href="/admin/recruitments">Recruitment Manager</a>`);
        }
        if (rid) {
          links.push(
            `<a href="/admin/recruitments?recruitment_id=${encodeURIComponent(rid)}">New Manual Update for this recruitment</a>`
          );
        }
        setGeneratorFeedback("info", `Draft already published · Draft #${escapeAttr(publishedMeta.id)}`, {
          detailsHtml: `This draft is history (read-only) and cannot be edited or published again. ${links.join(" · ")}`
        });
        return true;
      }
      const failure = draftLoadFailureCopy(data.status, data.body, data.networkError);
      if (failure.title) {
        blockUnloadedDraft(draftId, failure.title, failure.detailsHtml);
        return true;
      }
      const reviewId = linkedReviewIdValue(search.get("reviewId"));
      const reviewHref = reviewId
        ? `/admin/recruitment-review-queue?id=${encodeURIComponent(reviewId)}`
        : "";
      const returnLink = reviewHref
        ? `<a href="${escapeAttr(reviewHref)}"><strong>Return to Review #${escapeAttr(reviewId)}</strong></a>`
        : "Return to the review from Review Center";
      const stageRid = urlRecruitmentId();
      const stageHref = stageRid
        ? `/admin/recruitments?recruitment_id=${encodeURIComponent(stageRid)}#recruitmentUpdatesPanel`
        : "";
      const nextLink = stageHref
        ? `<a href="${escapeAttr(stageHref)}"><strong>Recruitment Detail → Add Stage</strong></a>`
        : returnLink;
      blockUnloadedDraft(
        draftId,
        `Draft #${escapeAttr(draftId)} is missing`,
        `This draft is not in the Generator. Continue with ${nextLink}. Add Stage updates that recruitment's existing draft. Save Draft stays off so a blank form cannot create an unlinked draft.`
      );
      return true;
    }

    requestedDraftLoadBlock = null;
    const row = data.body.data;
    if (recruitmentQueryMismatch(row.recruitmentId)) {
      showRecruitmentDraftMismatch(row.id);
      return true;
    }
    clearDraftStorage();
    resetGeneratorForm();
    applyGeneratorDraftPayload(row.payload || {});
    setGeneratorDraftId(row.id);
    renderDraftReviewLink(row);
    window.GeneratorDraftTemplate?.onDraftLoaded?.(row);
    window.__generatorLinkedPublicPage = row.linkedPublicPage || null;
    window.__generatorExistingPageContent =
      row.existingPageContent != null ? String(row.existingPageContent) : null;
    window.__generatorExistingPageSlug =
      row.linkedPublicPage &&
      row.linkedPublicPage.page &&
      row.linkedPublicPage.page.slug
        ? String(row.linkedPublicPage.page.slug).replace(/^\/+|\.html$/gi, "")
        : null;
    window.__generatorSectionDiff = row.sectionDiff || null;
    window.__generatorTemplateBuilderDraftId = isTemplateBuilderPayload(row.payload) ? row.id : null;
    window.__generatorDraftMeta = {
      title: row.title || "",
      recruitmentId: row.recruitmentId != null ? row.recruitmentId : null,
      recruitmentEventId: row.recruitmentEventId != null ? row.recruitmentEventId : null,
      recruitmentTitle: row.recruitmentTitle || null,
      eventLabel: row.eventLabel || null,
      updateId:
        row.payload && (row.payload.updateId || row.payload.update_id)
          ? row.payload.updateId || row.payload.update_id
          : null,
      reviewId:
        row.payload && row.payload.reviewLinkage && row.payload.reviewLinkage.reviewId
          ? row.payload.reviewLinkage.reviewId
          : null,
      extractionStatus:
        row.payload && row.payload.extractionQuality && row.payload.extractionQuality.status
          ? row.payload.extractionQuality.status
          : null,
      extractionCode:
        row.payload && row.payload.extractionQuality && row.payload.extractionQuality.code
          ? row.payload.extractionQuality.code
          : null,
      validationStatus:
        row.payload && row.payload.validation && row.payload.validation.status
          ? row.payload.validation.status
          : null,
      conversionRequired: Boolean(row.payload && row.payload.conversionRequired),
      generatorMode:
        (row.payload && row.payload.generatorMode) ||
        (row.payload && row.payload.mergeContext && row.payload.mergeContext.generatorMode) ||
        null,
      mergeApplied: Boolean(row.payload && row.payload.mergeApplied),
      sourceUrl:
        (row.payload && (row.payload.pageUrl || row.payload.sourceUrl || row.payload.source_url)) ||
        null
    };

    // UPDATE drafts stay update-only in the editor; the existing page is merged only in
    // Combined Preview and on Manual Publish (never copied into the draft).
    const hydrate = applyLinkedPublicPageToGenerator(row.linkedPublicPage);
    if (hydrate.mode === "update") {
      fillBlankFieldsFromExistingPage(row.existingPageMeta);
    }
    window.__generatorLivePageTitle =
      hydrate.mode === "update" && row.existingPageMeta && row.existingPageMeta.title != null
        ? String(row.existingPageMeta.title)
        : null;
    updateRecruitmentContextCard();
    renderUpdateContext(row);
    const combinedUpdate = Boolean(row.updateWorkspace && row.updateWorkspace.mode === "combined");
    if (hydrate.blocked) {
      setGeneratorFeedback("error", "Cannot safely update yet", {
        detailsHtml: escapeAttr(hydrate.message || "Resolve linked public pages before publishing.")
      });
    } else if (hydrate.mode === "update") {
      const diff = row.sectionDiff || {};
      const addedN = Array.isArray(diff.added) ? diff.added.length : 0;
      const modN = Array.isArray(diff.modified) ? diff.modified.length : 0;
      const legacyMerged = Boolean(row.payload && row.payload.mergeApplied);
      setGeneratorModeBadge(
        combinedUpdate
          ? "UPDATE EXISTING RECRUITMENT · Combined Update Draft · slug locked"
          : legacyMerged
            ? "UPDATE EXISTING RECRUITMENT · slug locked"
            : "UPDATE EXISTING RECRUITMENT · update-only draft · slug locked",
        "is-edit"
      );
      setGeneratorFeedback(
        "info",
        `Draft #${row.id} loaded: ${row.title || "Untitled"} — UPDATE EXISTING RECRUITMENT`,
        {
          detailsHtml: `${
            combinedUpdate
              ? "Combined Update Draft: the editor holds the <strong>full page</strong> — the published content plus this stage. A stage date or link can stay empty when the official notice does not give one. Older content can be corrected too."
              : legacyMerged
                ? "Editor holds pre-merged content (older draft format)."
                : "Editor shows <strong>only this update</strong>."
          } Public slug <strong>/${escapeAttr(hydrate.slug)}</strong> stays permanent. Preview shows the complete page (NEW ${addedN}, CHANGED ${modN}). Save Draft keeps Draft #${escapeAttr(row.id)}; Manual Publish writes the Combined Preview to the same page and keeps the replaced content as a page version.`
        }
      );
    } else {
      setGeneratorFeedback("info", `Draft loaded: ${row.title || "Untitled"}`, {
        detailsHtml: `${escapeAttr(row.title || "Untitled")} — edit and publish, or save draft again to park updates.`
      });
    }
    return true;
  } catch (err) {
    console.error("Generator draft load error:", err);
    const search = new URLSearchParams(window.location.search);
    const draftId = search.get("draftId") || search.get("generatorDraftId");
    blockUnloadedDraft(
      draftId,
      "This draft could not be loaded",
      reviewReturnDetails("The draft request failed before the form could be filled. This is not a missing draft.")
    );
    return true;
  }
}

/**
 * UPDATE drafts publish onto the existing canonical page; keep its metadata where the
 * draft left a field blank (server applies the same rule on Manual Publish).
 */
function fillBlankFieldsFromExistingPage(meta) {
  if (!meta || typeof meta !== "object") return;
  const fillText = (id, value) => {
    const el = document.getElementById(id);
    if (el && !String(el.value || "").trim() && value) el.value = String(value);
  };
  fillText("post_name", meta.post_name);
  fillText("total_posts", meta.total_posts);
  fillText("advertisement_no", meta.advertisement_no);
  const categoryEl = document.getElementById("category");
  if (categoryEl && !String(categoryEl.value || "").trim() && meta.category) {
    categoryEl.value = String(meta.category);
    setCategoryTagsFromString(String(meta.category));
  }
  const fillSelect = (id, value) => {
    const el = document.getElementById(id);
    if (el && !String(el.value || "").trim() && value) setNormalizedSelectValue(id, value);
  };
  fillSelect("structuredQualification", meta.qualification);
  fillSelect("structuredState", meta.state);
  fillSelect("structuredDepartment", meta.department);
  if (meta.status && !String(resolveStatusForSave() || "").trim()) {
    applyStatusToForm(String(meta.status));
  }
}

/**
 * When a bound draft has exactly one linked public page, enter update mode
 * (oldSlug + locked URL) while preserving draft form content.
 */
function applyLinkedPublicPageToGenerator(linkedPublicPage) {
  window.__generatorPublishBlock = null;
  const resolution = linkedPublicPage && typeof linkedPublicPage === "object" ? linkedPublicPage : null;
  if (!resolution || resolution.status === "none") {
    return { mode: "create", blocked: false, slug: null, message: null };
  }
  if (resolution.status === "ambiguous") {
    window.__generatorPublishBlock = {
      code: "ambiguous_pages",
      message:
        resolution.message ||
        "Multiple public pages are linked to this recruitment. Keep one primary page before publishing."
    };
    return {
      mode: "blocked",
      blocked: true,
      slug: null,
      message: window.__generatorPublishBlock.message
    };
  }
  if (resolution.status === "unique" && resolution.page && resolution.page.slug) {
    const slug = String(resolution.page.slug)
      .trim()
      .replace(/^\/+|\.html$/gi, "");
    const oldSlugEl = document.getElementById("oldSlug");
    const pageIdEl = document.getElementById("pageId");
    const pageUrlEl = document.getElementById("pageUrl");
    if (oldSlugEl) oldSlugEl.value = slug;
    if (pageIdEl) pageIdEl.value = resolution.page.id != null ? String(resolution.page.id) : "";
    if (pageUrlEl) pageUrlEl.value = `/${slug}`;
    setPageUrlLocked(true);
    setDeleteButtonVisible(true);
    updateSlugPreview();
    syncSaveDraftButtonState();
    return { mode: "update", blocked: false, slug, message: null };
  }
  return { mode: "create", blocked: false, slug: null, message: null };
}

function resetGeneratorForm() {
  renderDraftReviewLink(null);
  const setVal = (id, val = "") => {
    const el = document.getElementById(id);
    if (el) el.value = val;
  };
  setVal("title", "");
  setVal("post_name", "");
  setVal("total_posts", "");
  setVal("advertisement_no", "");
  setVal("data", "");
  setVal("status", "");
  setVal("customStatus", "");
  setVal("category", "");
  setVal("structuredQualification", "");
  setVal("structuredState", "");
  setVal("structuredDepartment", "");
  setVal("pageUrl", "");
  setVal("pageId", "");
  setVal("oldSlug", "");
  setVal("generatorDraftId", "");
  setEventTimeInputValue("");
  setVal("lastDate", "");
  setSmallBoxSlotFormValue("");
  window.__generatorLivePageTitle = null;
  setPreservedBreaking(false, 0);
  setDeleteButtonVisible(false);
  const frame = document.getElementById("previewFrame");
  if (frame) frame.srcdoc = "";
  setPageUrlLocked(false);
  updateSlugPreview();
  setCategoryTagsFromString("");
  applyBadgesToForm([]);
  clearRecruitmentContext();
  updateEditorStats();
  syncSectionEditorFromData();
  syncSaveDraftButtonState();
  window.GeneratorDraftTemplate?.reset?.();
}

function createSlugFromTitle(title) {
  return String(title || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function updateSlugPreview() {
  const el = document.getElementById("slugPreview");
  const title = document.getElementById("title");
  if (!el || !title) return;
  const oldSlug = (document.getElementById("oldSlug") && document.getElementById("oldSlug").value.trim()) || "";
  if (oldSlug) {
    el.textContent = oldSlug;
    return;
  }
  const s = createSlugFromTitle(title.value);
  el.textContent = s || "—";
}

function saveDraftToStorage() {
  try {
    const oldSlugValue = normalizeSlugKey(document.getElementById("oldSlug")?.value || "");
    const pageIdValue = String(document.getElementById("pageId")?.value || "").trim();
    const payload = {
      scope: oldSlugValue || pageIdValue ? "edit" : "new",
      oldSlug: oldSlugValue,
      pageId: pageIdValue,
      title: document.getElementById("title") && document.getElementById("title").value,
      post_name: document.getElementById("post_name") && document.getElementById("post_name").value,
      total_posts: document.getElementById("total_posts") && document.getElementById("total_posts").value,
      advertisement_no: document.getElementById("advertisement_no") && document.getElementById("advertisement_no").value,
      data: document.getElementById("data") && document.getElementById("data").value,
      status: document.getElementById("status") && document.getElementById("status").value,
      customStatus: document.getElementById("customStatus") && document.getElementById("customStatus").value,
      category: document.getElementById("category") && document.getElementById("category").value,
      structuredQualification:
        document.getElementById("structuredQualification") &&
        document.getElementById("structuredQualification").value,
      structuredState: document.getElementById("structuredState") && document.getElementById("structuredState").value,
      structuredDepartment:
        document.getElementById("structuredDepartment") &&
        document.getElementById("structuredDepartment").value,
      eventTime: document.getElementById("eventTime") && document.getElementById("eventTime").value,
      lastDate: document.getElementById("lastDate") && document.getElementById("lastDate").value,
      pageUrl: document.getElementById("pageUrl") && document.getElementById("pageUrl").value,
      badges: collectBadgesFromForm(),
      savedAt: Date.now()
    };
    localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(payload));
    localStorage.setItem("generatorPendingDrafts", "1");
  } catch (e) {
    console.warn("draft save failed", e);
  }
}

function restoreDraftFromStorage() {
  if (slug) return false;
  try {
    const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return false;
    const d = JSON.parse(raw);
    if (!d || typeof d !== "object") return false;
    const draftScope = String(d.scope || "").toLowerCase();
    const draftOldSlug = normalizeSlugKey(d.oldSlug || "");
    if (!(draftScope === "new" && !draftOldSlug)) {
      clearDraftStorage();
      return false;
    }
    if (document.getElementById("title") && d.title) document.getElementById("title").value = d.title;
    if (document.getElementById("post_name") && d.post_name != null)
      document.getElementById("post_name").value = d.post_name;
    if (document.getElementById("total_posts") && d.total_posts != null)
      document.getElementById("total_posts").value = d.total_posts;
    if (document.getElementById("advertisement_no") && d.advertisement_no != null)
      document.getElementById("advertisement_no").value = d.advertisement_no;
    if (document.getElementById("data") && d.data) document.getElementById("data").value = d.data;
    syncSectionEditorFromData();
    if (document.getElementById("category")) {
      document.getElementById("category").value = d.category || "";
      setCategoryTagsFromString(d.category || "");
    }
    setNormalizedSelectValue("structuredQualification", d.structuredQualification);
    setNormalizedSelectValue("structuredState", d.structuredState);
    setNormalizedSelectValue("structuredDepartment", d.structuredDepartment);
    setEventTimeInputValue(d.eventTime || "");
    if (document.getElementById("lastDate") && d.lastDate) document.getElementById("lastDate").value = d.lastDate;
    if (document.getElementById("pageUrl") && d.pageUrl) document.getElementById("pageUrl").value = d.pageUrl;
    if (d.customStatus && document.getElementById("customStatus")) {
      document.getElementById("customStatus").value = d.customStatus;
    }
    if (d.status && document.getElementById("status")) {
      document.getElementById("status").value = d.status;
    }
    applyStatusToForm(d.customStatus || d.status || "");
    applyBadgesToForm(d.badges);
    updateSlugPreview();
    return true;
  } catch (e) {
    console.warn("draft restore failed", e);
    clearDraftStorage();
    return false;
  }
}

setInterval(saveDraftToStorage, 5000);

window.addEventListener("DOMContentLoaded", async () => {
  const dataTa = document.querySelector("#data");
  if (dataTa) {
    dataTa.addEventListener("input", () => {
      updateEditorStats();
      scheduleContentAnalysis();
    });
  }
  updateEditorStats();

  const t = document.getElementById("title");
  if (t) {
    t.addEventListener("input", () => {
      updateSlugPreview();
      validateFieldNow("title");
      updateRecruitmentContextCard();
    });
  }
  const pu = document.getElementById("pageUrl");
  if (pu) {
    pu.addEventListener("input", () => {
      updateSlugPreview();
      validateFieldNow("pageUrl");
    });
  }
  const lastDateInput = document.getElementById("lastDate");
  if (lastDateInput) {
    lastDateInput.addEventListener("input", () => validateFieldNow("lastDate"));
  }
  const eventTimeInput = document.getElementById("eventTime");
  if (eventTimeInput) {
    const syncEventField = () => {
      const normalized = syncEventDateTimeState(eventTimeInput.value);
      if (eventTimeInput.value !== normalized) eventTimeInput.value = normalized;
    };
    eventTimeInput.addEventListener("input", syncEventField);
    eventTimeInput.addEventListener("change", syncEventField);
    syncEventField();
  }
  const statusSelect = document.getElementById("status");
  const customStatusInput = document.getElementById("customStatus");
  if (statusSelect && customStatusInput) {
    statusSelect.addEventListener("change", () => {
      if (statusSelect.value !== "__custom__") customStatusInput.value = "";
    });
    customStatusInput.addEventListener("input", () => {
      statusSelect.value = "__custom__";
    });
  }
  const smallBoxSlot = document.getElementById("smallBoxSlot");
  if (smallBoxSlot) {
    smallBoxSlot.addEventListener("change", updateSmallBoxSlotHint);
  }
  await loadSmallBoxSlotOccupancy();
  setupCategoryTagInput();
  setupBadgeCheckboxes();
  await initRecruitmentContext();
  setSaveState("idle");

  if (slug) {
    await loadPageFromURL();
  } else if (await loadGeneratorDraftFromURL()) {
    /* server draft loaded */
  } else {
    const restored = restoreDraftFromStorage();
    if (!restored) {
      resetGeneratorForm();
    }
  }

  if (typeof window.sectionEditor?.init === "function") {
    window.sectionEditor.init();
  }
  openCombinedPreviewFromQuery();
  if (String(window.location.hash || "").replace(/^#/, "") === "manual-publish") {
    const publishBtn = document.getElementById("savePageBtn");
    if (publishBtn) {
      if (typeof publishBtn.focus === "function") publishBtn.focus();
      if (typeof publishBtn.scrollIntoView === "function") {
        try {
          publishBtn.scrollIntoView({ block: "center" });
        } catch {
          /* ignore */
        }
      }
    }
  }
  if (slug && typeof window.sectionEditor?.preferVisualIfSafe === "function") {
    window.sectionEditor.preferVisualIfSafe();
  }
  scheduleContentAnalysis();
  syncSaveDraftButtonState();
  document.getElementById("saveDraftBtn")?.addEventListener("click", () => {
    saveGeneratorDraftToServer();
  });
});

function updateEditorStats() {
  const ta = document.getElementById("data");
  const wordsEl = document.getElementById("wordCount");
  const charsEl = document.getElementById("charCount");
  if (!ta) return;
  const text = String(ta.value || "");
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  if (wordsEl) wordsEl.textContent = `${words} words`;
  if (charsEl) charsEl.textContent = `${text.length} chars`;
}

const PREDEFINED_STATUSES = new Set([
  "latest job",
  "admit card",
  "result",
  "answer key",
  "document",
  "admission",
  "syllabus"
]);

function applyStatusToForm(raw) {
  const select = document.getElementById("status");
  const customIn = document.getElementById("customStatus");
  if (!select || !customIn) return;
  let s = String(raw ?? "").trim().toLowerCase();
  if (s === "new form") s = "latest job";
  if (PREDEFINED_STATUSES.has(s)) {
    select.value = s;
    customIn.value = "";
    return;
  }
  if (s && s !== "other") {
    select.value = "__custom__";
    customIn.value = String(raw).trim();
  } else {
    select.value = "";
    customIn.value = "";
  }
}

/** Sends raw selection to server; server normalizes to canonical DB value. */
function resolveStatusForSave() {
  const custom = document.getElementById("customStatus").value.trim();
  const sel = document.getElementById("status").value;
  if (custom) return custom;
  if (sel === "__custom__") return "";
  return sel.trim();
}

/** Phase 3: Manual homepage badges. Server whitelist enforces final values. */
const ALLOWED_BADGE_CODES = ["NEW", "OUT", "START", "SOON"];
const BADGE_CODE_ALIASES = { DECLARED: "OUT" };
const MAX_BADGES_PER_PAGE = 2;

function normalizeBadgeCodeForForm(code) {
  const c = String(code || "").trim().toUpperCase();
  if (!c) return "";
  return BADGE_CODE_ALIASES[c] || c;
}

function collectBadgesFromForm() {
  const boxes = document.querySelectorAll(".badge-checkbox");
  const out = [];
  const seen = new Set();
  boxes.forEach((box) => {
    if (!box.checked) return;
    const code = String(box.value || "").trim().toUpperCase();
    if (!code || seen.has(code)) return;
    if (!ALLOWED_BADGE_CODES.includes(code)) return;
    if (out.length >= MAX_BADGES_PER_PAGE) return;
    seen.add(code);
    out.push(code);
  });
  return out;
}

function syncBadgesHiddenInput() {
  const hidden = document.getElementById("badgesJson");
  if (!hidden) return;
  hidden.value = JSON.stringify(collectBadgesFromForm());
}

function applyBadgesToForm(value) {
  let arr = [];
  if (Array.isArray(value)) {
    arr = value;
  } else if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {
      arr = [];
    }
  }
  const wanted = new Set(
    arr
      .map((c) => normalizeBadgeCodeForForm(c))
      .filter((c) => ALLOWED_BADGE_CODES.includes(c))
      .slice(0, MAX_BADGES_PER_PAGE)
  );
  document.querySelectorAll(".badge-checkbox").forEach((box) => {
    box.checked = wanted.has(String(box.value || "").trim().toUpperCase());
  });
  syncBadgesHiddenInput();
}

function enforceBadgesMaxLimit() {
  const boxes = Array.from(document.querySelectorAll(".badge-checkbox"));
  const checked = boxes.filter((b) => b.checked);
  if (checked.length > MAX_BADGES_PER_PAGE) {
    const overflow = checked.slice(MAX_BADGES_PER_PAGE);
    overflow.forEach((b) => (b.checked = false));
  }
  syncBadgesHiddenInput();
}

function setupBadgeCheckboxes() {
  document.querySelectorAll(".badge-checkbox").forEach((box) => {
    box.addEventListener("change", enforceBadgesMaxLimit);
  });
  syncBadgesHiddenInput();
}

function normalizeOptionalSelectValue(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized || null;
}

function normalizeSelectKey(value) {
  return String(value || "").trim().toLowerCase();
}

/** Match server generator normalizeStatus: strip ZW*, NBSP → space, lower, collapse spaces. */
function normalizeClientStatus(raw) {
  return String(raw ?? "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\u00A0/g, " ")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

function isLatestJobStatusValue(rawStatus) {
  const s = normalizeClientStatus(rawStatus);
  return s === "latest job" || s === "new form";
}

/** Matches server parseLastDateInputToIso: DD/MM/YYYY (flexible digits), YYYY-MM-DD, unicode slashes. */
function isValidLastDateInput(value) {
  let raw = String(value ?? "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim();
  if (!raw) return false;
  raw = raw.replace(/[\u2044\u2215\uff0f／]/g, "/");
  raw = raw.replace(/\./g, "/");
  raw = raw.replace(/\s+/g, "");

  let m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
  }

  const parts = raw.split("/");
  if (parts.length !== 3) return false;
  const day = Number(parts[0]);
  const month = Number(parts[1]);
  const year = Number(parts[2]);
  if (
    !Number.isInteger(day) ||
    !Number.isInteger(month) ||
    !Number.isInteger(year) ||
    year < 1000 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/** DD/MM/YYYY (or existing YYYY-MM-DD) → YYYY-MM-DD for `<input type="date">`. */
function lastDateDdMmYyyyToIso(value) {
  if (value == null || value === "") return "";
  const raw = String(value).replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
  if (!raw) return "";
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    const y = Number(iso[1]);
    const mo = Number(iso[2]);
    const d = Number(iso[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return "";
    return `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  const norm = raw.replace(/[\u2044\u2215\uff0f／]/g, "/").replace(/\./g, "/").replace(/\s+/g, "");
  const parts = norm.split("/");
  if (parts.length !== 3) return "";
  const day = Number(parts[0]);
  const month = Number(parts[1]);
  const year = Number(parts[2]);
  if (
    !Number.isFinite(day) ||
    !Number.isFinite(month) ||
    !Number.isFinite(year) ||
    year < 1000 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return "";
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function setNormalizedSelectValue(selectId, rawValue) {
  const select = document.getElementById(selectId);
  if (!select) return;

  let normalized = normalizeSelectKey(rawValue);
  if (selectId === "structuredDepartment" && (normalized === "defence" || normalized === "defense")) {
    normalized = "army";
  }
  if (selectId === "structuredDepartment" && normalized === "banking") {
    normalized = "bank";
  }
  if (!normalized) {
    select.value = "";
    return;
  }

  const matchingOption = Array.from(select.options).find(
    (option) => normalizeSelectKey(option.value) === normalized
  );
  select.value = matchingOption ? matchingOption.value : "";
}

// ================= LOAD PAGES =================
async function loadExistingPages() {
  try {
    const json = await safeFetch("/api/admin/pages?page=1&limit=100");
    allPages = json.ok && json.body && json.body.data ? json.body.data : [];
  } catch (err) {
    console.error("Pages load error:", err);
    allPages = [];
  } finally {
    pagesLoaded = true;
  }
}

loadExistingPages();

async function checkDuplicateBeforeSave(payload) {
  const params = new URLSearchParams();
  params.set("title", payload.title || "");
  const exclude = payload.oldSlug || payload.slug || "";
  if (exclude) params.set("slug", exclude);
  if (payload.department) params.set("department", payload.department);
  if (payload.state) params.set("state", payload.state);

  const res = await safeFetch(`/api/admin/pages/duplicate-check?${params.toString()}`);
  if (!res.ok || !res.body || !res.body.success) return true;

  const matches = res.body.data && Array.isArray(res.body.data.matches) ? res.body.data.matches : [];
  if (!matches.length) return true;

  const listHtml = matches
    .slice(0, 4)
    .map((m) => `• ${m.title} (/${m.slug})`)
    .join("<br>");

  if (window.AdminUI && typeof window.AdminUI.confirm === "function") {
    return window.AdminUI.confirm({
      title: "Similar page found",
      message: `This may duplicate an existing page. Continue anyway?<br><br>${listHtml}`,
      confirmLabel: "Save anyway",
      cancelLabel: "Review"
    });
  }
  return window.confirm("Similar pages found. Save anyway?");
}

/** ?slug= names a page that is not live (permanently deleted, or in Trash): there is nothing to edit. */
function showPageNotLive(rawSlug) {
  const clean = String(rawSlug || "").replace(/^\/+/, "");
  const url = new URL(window.location.href);
  url.searchParams.delete("slug");
  history.replaceState(null, "", url.pathname + url.search + url.hash);
  const intro = document.getElementById("generatorPageIntro");
  if (intro) {
    intro.textContent = "";
    intro.hidden = true;
  }
  setGeneratorFeedback("error", `Page /${clean} is not live`, {
    detailsHtml: `It was deleted, or it is in Trash, so it can't be edited here. Restore it from <a href="/admin/general-pages?view=trash">Trash</a> to edit it, or start a new page below.`
  });
}

async function loadPageFromURL(){

  const params = new URLSearchParams(window.location.search);
  const slug = params.get("slug");

  if(!slug) return;

  try{
    const data = await safeFetch("/api/admin/pages/" + encodeURIComponent(slug));

    if (!data.ok || !data.body || !data.body.success || !data.body.data) {
      if (data.status === 404) showPageNotLive(slug);
      return;
    }

    const page = data.body.data;

    // The server refuses a direct edit of a recruitment page; do not load it into the editor.
    if (page.recruitment_id != null && Number(page.recruitment_id) > 0) {
      showRecruitmentPageDirectEditBlocked(page);
      return;
    }

    console.log("lastDate from API:", page.lastDate);

    document.getElementById("title").value = page.title || "";
    const postNameEl = document.getElementById("post_name");
    if (postNameEl) postNameEl.value = page.post_name != null ? String(page.post_name) : "";
    const totalPostsEl = document.getElementById("total_posts");
    if (totalPostsEl) totalPostsEl.value = page.total_posts != null ? String(page.total_posts) : "";
    const advertisementNoEl = document.getElementById("advertisement_no");
    if (advertisementNoEl) advertisementNoEl.value = page.advertisement_no != null ? String(page.advertisement_no) : "";
    applyStatusToForm(page.status || "");
    document.getElementById("category").value = page.category || "";
    setCategoryTagsFromString(page.category || "");
    setNormalizedSelectValue("structuredQualification", page.qualification);
    setNormalizedSelectValue("structuredState", page.state);
    setNormalizedSelectValue("structuredDepartment", page.department);
    document.getElementById("pageUrl").value = page.url || "";
    document.getElementById("data").value =
      window.SectionEditorModel && typeof window.SectionEditorModel.normalizeEditorText === "function"
        ? window.SectionEditorModel.normalizeEditorText(page.rawText || "")
        : page.rawText || "";
    document.getElementById("oldSlug").value = (page.slug || "").replace(/^\//, "");
    document.getElementById("pageId").value = page.id || "";

    setPreservedBreaking(page.breaking, page.breakingOrder);
    setEventTimeInputValue(page.eventTime || "");
    const lastDateInput = document.querySelector('input[name="lastDate"]');
    if (lastDateInput) lastDateInput.value = lastDateDdMmYyyyToIso(page.lastDate);
    setSmallBoxSlotFormValue(page.smallBoxSlot != null ? page.smallBoxSlot : "");
    applyBadgesToForm(page.badges);

    setDeleteButtonVisible(true);
    setPageUrlLocked(true);
    updateSlugPreview();
    await loadSmallBoxSlotOccupancy();
    // Canonical ownership from pages.recruitment_id (same source as Page Manager).
    await applyCanonicalPageOwnershipFromAdminPage(page);
    // Critical: refresh CREATE/UPDATE card after oldSlug is set for ?slug= loads.
    updateRecruitmentContextCard();
    syncSaveDraftButtonState();

  }catch(err){
    console.error("Auto load error:", err);
  }
}

// ================= SEARCH =================
const pageSearchInput = document.getElementById("pageSearch");
const pageSuggestionBox = document.getElementById("pageSuggestions");
let pageActiveIndex = -1;
let searchTimeout;

function highlightText(text, query){
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(${escaped})`, "gi");
  return text.replace(regex, `<mark>$1</mark>`);
}

if (pageSearchInput && pageSuggestionBox) {
  pageSearchInput.addEventListener("input", function(){

    clearTimeout(searchTimeout);

    searchTimeout = setTimeout(()=>{

      if(!pagesLoaded){
        pageSuggestionBox.innerHTML = "<div class='suggestion-msg'>Loading pages...</div>";
        pageSuggestionBox.style.display = "block";
        return;
      }

      const value = pageSearchInput.value.toLowerCase().trim();
      pageSuggestionBox.innerHTML = "";
      pageActiveIndex = -1;

      if(!value){
        if(recentPages.length){

          const title = document.createElement("div");
          title.textContent = "Recent Pages";
          title.style.fontWeight = "bold";
          title.style.padding = "6px 10px";
          pageSuggestionBox.appendChild(title);

          recentPages.forEach(p=>{
            const div = document.createElement("div");
            div.textContent = p.title;
            div.onclick = ()=>selectPage(p);
            pageSuggestionBox.appendChild(div);
          });

          pageSuggestionBox.style.display = "block";
        } else {
          pageSuggestionBox.style.display = "none";
        }
        return;
      }

      let filtered = allPages.filter(p=>{
        const text = (p.title || p.name || p.slug || "").toLowerCase();
        return text.includes(value);
      });

      filtered.sort((a,b)=>{

        const aTitle = (a.title || a.name || a.slug || "").toLowerCase();
        const bTitle = (b.title || b.name || b.slug || "").toLowerCase();

        if(aTitle === value && bTitle !== value) return -1;
        if(bTitle === value && aTitle !== value) return 1;

        if(aTitle.startsWith(value) && !bTitle.startsWith(value)) return -1;
        if(bTitle.startsWith(value) && !aTitle.startsWith(value)) return 1;

        return 0;
      });

      if(filtered.length === 0){
        pageSuggestionBox.innerHTML = "<div class='suggestion-msg'>No matches found. Try a title or slug keyword.</div>";
        pageSuggestionBox.style.display = "block";
        return;
      }

      filtered.slice(0,20).forEach(p=>{
        const div = document.createElement("div");

        const title = p.title || p.name || p.slug || "No title";
        const slugText = p.slug || (p.url ? String(p.url).replace(/^\/+/, "") : "n/a");
        const statusText = String(p.status || "unknown").toLowerCase();
        const updatedRaw = p.updated_at || p.updatedAt || p.date || p.created_at || p.createdAt || "";
        const updatedDate = updatedRaw ? new Date(updatedRaw) : null;
        const updatedText =
          updatedDate && !Number.isNaN(updatedDate.getTime()) ? updatedDate.toLocaleDateString() : "n/a";
        div.className = "suggest-item";
        div.innerHTML = `
          <div class="suggest-main">${highlightText(title, value)}</div>
          <div class="suggest-meta">slug: ${escapeAttr(slugText)} | status: ${escapeAttr(statusText)} | updated: ${escapeAttr(updatedText)}</div>
        `;

        div.onclick = ()=>selectPage(p);
        pageSuggestionBox.appendChild(div);
      });

      pageSuggestionBox.style.display = "block";

    }, 280);
  });

  document.addEventListener("click", function(e){
    if(!e.target.closest(".search-select")){
      pageSuggestionBox.style.display = "none";
    }
  });

  pageSearchInput.addEventListener("focus", function(){
    if(!this.value && recentPages.length){

      pageSuggestionBox.innerHTML = "";

      recentPages.forEach(p=>{
        const div = document.createElement("div");
        div.textContent = p.title || p.slug;
        div.onclick = ()=>selectPage(p);
        pageSuggestionBox.appendChild(div);
      });

      pageSuggestionBox.style.display = "block";
    }
  });
}

// ================= SELECT PAGE =================
async function selectPage(p){

 document.getElementById("pageSearch").value = p.title || p.slug;
  pageSuggestionBox.style.display = "none";
  setTimeout(()=>{
  pageSuggestionBox.style.display = "none";
}, 0);

  const fileName =
    p.slug ||
    (p.url ? String(p.url).split("/").filter(Boolean).pop().replace(/\.html$/i, "") : "");

  const dataRes = await safeFetch("/api/admin/pages/" + encodeURIComponent(fileName));

  if (dataRes.ok && dataRes.body && dataRes.body.success && dataRes.body.data) {
    const page = dataRes.body.data;

    console.log("lastDate from API:", page.lastDate);

    document.getElementById("title").value = page.title || "";
    const postNameEl = document.getElementById("post_name");
    if (postNameEl) postNameEl.value = page.post_name != null ? String(page.post_name) : "";
    const totalPostsEl = document.getElementById("total_posts");
    if (totalPostsEl) totalPostsEl.value = page.total_posts != null ? String(page.total_posts) : "";
    const advertisementNoEl = document.getElementById("advertisement_no");
    if (advertisementNoEl) advertisementNoEl.value = page.advertisement_no != null ? String(page.advertisement_no) : "";
    applyStatusToForm(page.status || "");
    document.getElementById("category").value = page.category || "";
    setCategoryTagsFromString(page.category || "");
    setNormalizedSelectValue("structuredQualification", page.qualification);
    setNormalizedSelectValue("structuredState", page.state);
    setNormalizedSelectValue("structuredDepartment", page.department);
    document.getElementById("pageUrl").value = page.url || "";
    document.getElementById("data").value =
      window.SectionEditorModel && typeof window.SectionEditorModel.normalizeEditorText === "function"
        ? window.SectionEditorModel.normalizeEditorText(page.rawText || "")
        : page.rawText || "";
    syncSectionEditorFromData();
    if (typeof window.sectionEditor?.preferVisualIfSafe === "function") {
      window.sectionEditor.preferVisualIfSafe();
    }
    document.getElementById("oldSlug").value = (page.slug || "").replace(/^\//, "");
    document.getElementById("pageId").value = page.id || "";
    setPreservedBreaking(page.breaking, page.breakingOrder);
    setEventTimeInputValue(page.eventTime || "");
    const lastDateInputEdit = document.querySelector('input[name="lastDate"]');
    if (lastDateInputEdit) lastDateInputEdit.value = lastDateDdMmYyyyToIso(page.lastDate);
    setSmallBoxSlotFormValue(page.smallBoxSlot != null ? page.smallBoxSlot : "");
    applyBadgesToForm(page.badges);
    setDeleteButtonVisible(true);
    setPageUrlLocked(true);
    setGeneratorDraftId("");
    await loadSmallBoxSlotOccupancy();
    await applyCanonicalPageOwnershipFromAdminPage(page);
    updateRecruitmentContextCard();
  }

  recentPages = recentPages.filter(r => r.url !== p.url);
  recentPages.unshift(p);
  if(recentPages.length > 5) recentPages = recentPages.slice(0,5);

  localStorage.setItem("recentPages", JSON.stringify(recentPages));
}

function getStatusTone(status){
  const s = (status || "").toLowerCase();

  if (s === "latest job" || s.includes("latest job") || s === "new form" || s.includes("new form")) return "job";
  if (s === "admission" || s.startsWith("admission")) return "admission";
  if (s.includes("result")) return "result";
  if (s.includes("admit card") || s === "admit") return "admit";
  if (s.includes("answer key") || s === "answer") return "answer";
  if (s.includes("syllabus")) return "syllabus";
  if (s.includes("document")) return "document";

  return "default";
}

function inputValueById(id) {
  const el = document.getElementById(id);
  return el ? String(el.value).trim() : "";
}

// ================= GENERATE PAGE =================
function htmlRecoveryRequiredHtml(info) {
  const data = (info && info.data) || {};
  const recovery = data.recovery || {};
  const slug = data.slug ? String(data.slug) : "";
  return (
    `${escapeAttr(String((info && info.message) || "The page was saved but its HTML file was not written."))}` +
    (slug
      ? `<br><button type="button" class="header-action-btn header-action-btn--sm" data-html-recovery-slug="${escapeAttr(slug)}" data-html-recovery-sha="${escapeAttr(data.expectedContentSha256 || "")}">Check HTML and recover…</button>` +
        ` <span id="generatorHtmlRecoveryNote" role="status"></span>`
      : "") +
    `<br>Status: <code>GET ${escapeAttr(recovery.statusUrl || "")}</code>` +
    `<br>Recovery (rewrites the file from the saved page, does not publish again): <code>POST ${escapeAttr(recovery.recoverUrl || "")}</code> with <code>{"confirm": true}</code>`
  );
}

/**
 * HTML recovery from the publish failure message: reads html-status, asks for confirmation, then
 * POST html-recovery with confirm + the content hash of the failed publish (refused by the server
 * when the page was published again meanwhile). Never publishes.
 */
document.addEventListener("click", async (event) => {
  const btn = event.target && event.target.closest ? event.target.closest("[data-html-recovery-slug]") : null;
  if (!btn) return;
  const slug = btn.getAttribute("data-html-recovery-slug") || "";
  const sha = btn.getAttribute("data-html-recovery-sha") || "";
  const note = document.getElementById("generatorHtmlRecoveryNote");
  const say = (text) => {
    if (note) note.textContent = text;
  };
  const base = `/api/admin/pages/${encodeURIComponent(slug)}`;
  btn.disabled = true;
  try {
    const status = await safeFetch(`${base}/html-status`, { method: "GET" });
    if (!status.ok || !status.body || !status.body.data) {
      say(`HTML status could not be read (${status.status}). Nothing was changed.`);
      return;
    }
    const st = status.body.data;
    if (!st.recoveryNeeded) {
      say(`HTML file is ${String(st.state).replace(/_/g, " ")} — no recovery needed.`);
      return;
    }
    if (!window.confirm(`/${slug}: the HTML file is ${String(st.state).replace(/_/g, " ")}.\n\nRewrite it from the saved page (page #${st.page && st.page.id})? This does not publish again.`)) {
      say("Recovery cancelled. Nothing was changed.");
      return;
    }
    const res = await safeFetch(`${base}/html-recovery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true, ...(sha ? { expectedContentSha256: sha } : {}) })
    });
    if (!res.ok) {
      say(`Recovery refused: ${(res.body && res.body.message) || `request failed (${res.status})`}`);
      return;
    }
    const d = res.body && res.body.data ? res.body.data : {};
    say(`HTML ${d.recovered ? "recovered" : "already in sync"} (${String(d.state || "").replace(/_/g, " ")}). Reload the page before any further change.`);
  } finally {
    btn.disabled = false;
  }
});

const REJECTED_EVIDENCE_LABELS = {
  same_monitored_update: "same monitored update",
  same_source_url: "same source URL",
  same_content_fingerprint: "same content"
};

function rejectedContentBlockHtml(body) {
  const info = body && body.rejectedContent ? body.rejectedContent : {};
  const matches = Array.isArray(info.matches) ? info.matches : [];
  const items = matches
    .map((m) => {
      const kinds = (m.evidence || []).map((e) => REJECTED_EVIDENCE_LABELS[e.kind] || e.kind).join(", ");
      return `<li><a href="/admin/recruitment-review-queue?id=${encodeURIComponent(m.reviewId)}">Review item #${escapeAttr(m.reviewId)}</a> — ${escapeAttr(m.strength)} match (${escapeAttr(kinds)})</li>`;
    })
    .join("");
  const min = Number(info.overrideReasonMinLength) || 15;
  return (
    `${escapeAttr(body && body.message ? body.message : "This content matches a rejected review item.")}` +
    (items ? `<ul>${items}</ul>` : "") +
    (matches.length
      ? `<button type="button" class="header-action-btn header-action-btn--ghost" data-rejected-content-override data-min-length="${min}">Publish anyway with a written reason…</button>`
      : "")
  );
}

document.addEventListener("click", (event) => {
  const btn = event.target && event.target.closest ? event.target.closest("[data-rejected-content-override]") : null;
  if (!btn) return;
  const min = Number(btn.getAttribute("data-min-length")) || 15;
  const reason = window.prompt(
    `This content matches a review item the Review Center rejected. Publishing it anyway is recorded in the audit log with your name.\n\nReason (at least ${min} characters):`,
    ""
  );
  if (reason == null) return;
  if (reason.trim().length < min) {
    setGeneratorFeedback("error", "Override reason too short", {
      detailsHtml: `The override reason must be at least ${min} characters. Nothing was published.`
    });
    return;
  }
  pendingRejectedContentOverrideReason = reason.trim();
  generatePage().finally(() => {
    pendingRejectedContentOverrideReason = null;
  });
});

/** One-shot: sent with the next Manual Publish request only. */
let pendingRejectedContentOverrideReason = null;

async function generatePage(){
  if (generatorSaveInFlight) return;
  if (historicalDraftView) {
    setGeneratorFeedback("error", "Manual Publish blocked", { detailsHtml: historicalDraftBlockHtml() });
    return;
  }
  if (generatorPublishLockedAfterCommit) {
    setGeneratorFeedback("error", "Publish blocked — page already saved", {
      detailsHtml: htmlRecoveryRequiredHtml(generatorPublishLockedAfterCommit) + "<br>Reload the page after recovery."
    });
    return;
  }
  if (recruitmentPageEditBlocked) {
    setGeneratorFeedback("error", "Direct edit is not available for a recruitment page", { detailsHtml: recruitmentPageBlockHtml(recruitmentPageEditBlocked) });
    return;
  }
  flushSectionEditorBeforeRead();
  const titleOk = validateFieldNow("title");
  const lastDateOk = validateFieldNow("lastDate");
  const pageUrlOk = validateFieldNow("pageUrl");
  if (!titleOk || !lastDateOk || !pageUrlOk) {
    setGeneratorFeedback("error", "Validation failed", {
      detailsHtml: "Please fix highlighted fields."
    });
    return;
  }

  const rawStatus = resolveStatusForSave();
  if (!rawStatus || !String(rawStatus).trim()) {
    setGeneratorFeedback("error", "Validation failed", {
      detailsHtml: "Please select a section or enter a custom status."
    });
    return;
  }

  const lastDateInput = (document.getElementById("lastDate").value || "").trim() || null;
  const statusNormalized = normalizeClientStatus(rawStatus);

  const contentValue = document.getElementById("data").value.trim();
  const pageUrlValue = document.getElementById("pageUrl").value.trim();
  const qualificationValue = normalizeOptionalSelectValue(document.getElementById("structuredQualification").value);
  const stateValue = normalizeOptionalSelectValue(document.getElementById("structuredState").value);
  const departmentValue = normalizeOptionalSelectValue(document.getElementById("structuredDepartment").value);
  const eventTimeRaw = syncEventDateTimeState(document.getElementById("eventTime").value);

  const payload = {
    title: document.getElementById("title").value.trim(),
    slug: pageUrlValue || "",
    post_name: String(document.getElementById("post_name")?.value ?? ""),
    total_posts: String(document.getElementById("total_posts")?.value ?? ""),
    advertisement_no: String(document.getElementById("advertisement_no")?.value ?? ""),
    status: rawStatus,
    category: document.getElementById("category").value.trim(),
    qualification: qualificationValue || null,
    state: stateValue || null,
    department: departmentValue || null,
    pageUrl: pageUrlValue || "",
    content: contentValue,
    text: contentValue,
    smallBoxSlot: document.getElementById("smallBoxSlot")?.value ?? "",
    breaking: preservedBreaking.breaking,
    breakingOrder: preservedBreaking.breakingOrder,
    eventTime: eventTimeRaw || null,
    lastDate: lastDateInput || null,
    badges: collectBadgesFromForm(),
    id: document.getElementById("pageId").value.trim(),
    oldSlug: document.getElementById("oldSlug").value.trim(),
    ...buildGeneratorDraftIdPayloadField(getGeneratorDraftId()),
    ...storedRecruitmentBindingForPublish(),
    ...(pendingRejectedContentOverrideReason ? { rejectedContentOverrideReason: pendingRejectedContentOverrideReason } : {})
  };
  pendingRejectedContentOverrideReason = null;

  // ✅ strong validation
  if(!payload.title || payload.title.length < 5){
    setInlineFieldError("title", "Minimum 5 characters required.");
    setGeneratorFeedback("error", "Validation failed", {
      detailsHtml: "Title minimum 5 characters required."
    });
    return;
  }

  if(!payload.content || payload.content.length < 20){
    setGeneratorFeedback("error", "Validation failed", {
      detailsHtml: "Content too short (minimum 20 characters)."
    });
    return;
  }

  if (window.__generatorPublishBlock && !payload.oldSlug) {
    const block = window.__generatorPublishBlock;
    const linked = window.__generatorLinkedPublicPage;
    const suggested =
      (linked && linked.suggestedPage && linked.suggestedPage.slug) ||
      (linked && linked.page && linked.page.slug) ||
      null;
    setGeneratorFeedback("error", "Publish blocked — existing public page", {
      detailsHtml:
        `${escapeAttr(block.message || "This recruitment already has a published page.")}` +
        (suggested
          ? `<br><a href="/generator?slug=${encodeURIComponent(suggested)}">Open existing page /${escapeAttr(suggested)}</a>`
          : "")
    });
    return;
  }

  // Bound draft + known unique page but somehow still create mode → refuse locally.
  const linkedPage = window.__generatorLinkedPublicPage;
  if (
    !payload.oldSlug &&
    linkedPage &&
    linkedPage.status === "unique" &&
    linkedPage.page &&
    linkedPage.page.slug
  ) {
    const existingSlug = linkedPage.page.slug;
    setGeneratorFeedback("error", "Publish blocked — existing public page", {
      detailsHtml:
        `This recruitment already has a published page. Open the existing page/update context before publishing.<br>` +
        `<a href="/generator?slug=${encodeURIComponent(existingSlug)}">Open /${escapeAttr(existingSlug)}</a>`
    });
    return;
  }

  if (payload.lastDate && !isValidLastDateInput(payload.lastDate)) {
    setInlineFieldError("lastDate", "Use valid DD/MM/YYYY or YYYY-MM-DD.");
    setGeneratorFeedback("error", "Validation failed", {
      detailsHtml: "Last Date must be a valid date (DD/MM/YYYY or YYYY-MM-DD)."
    });
    return;
  }
  if (statusNormalized !== "latest job" && statusNormalized !== "new form") {
    payload.lastDate = null;
  }

  const canSave = await checkDuplicateBeforeSave(payload);
  if (!canSave) return;

  const confirmed = await confirmManualPublishSummary(payload);
  if (!confirmed) return;
  if (!(await confirmPublicTitleChange(payload))) return;

  // The server publishes a new page only from a saved draft (draft + Review Center gates).
  if (!payload.generatorDraftId && !payload.oldSlug) {
    await saveGeneratorDraftToServer();
    const savedDraftId = getGeneratorDraftId();
    if (!savedDraftId) return;
    Object.assign(payload, buildGeneratorDraftIdPayloadField(savedDraftId));
  }

  console.log("FRONTEND PAYLOAD:", payload);
  console.warn("FRONTEND STATUS FLOW:", {
    selectedStatus: document.getElementById("status")?.value,
    resolvedStatus: rawStatus,
    sentStatus: payload.status
  });
  console.warn("FRONTEND POSITION FLOW:", {
    selectedSmallBoxSlot: document.getElementById("smallBoxSlot")?.value,
    sentSmallBoxSlot: payload.smallBoxSlot
  });
  console.log("Submitting lastDate:", payload.lastDate);
  console.log("Submitting post_name / total_posts / advertisement_no:", payload.post_name, payload.total_posts, payload.advertisement_no);
  console.log("Submitting status (raw):", JSON.stringify(rawStatus), "normalized:", JSON.stringify(statusNormalized));
  console.log("[generator] save payload keys:", Object.keys(payload));

  const btn = document.getElementById("savePageBtn");
  const previewBtn = document.getElementById("previewBtn");
  generatorSaveInFlight = true;
  setSaveState("saving");
  if (btn) {
    btn.disabled = true;
    setActionBtnLabel(btn, "Saving…");
  }
  if (previewBtn) previewBtn.disabled = true;

  try {
    const fetchRes = await safeFetch("/api/admin/pages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    if (!fetchRes.ok) {
      const b = fetchRes.body && typeof fetchRes.body === "object" ? fetchRes.body : {};
      console.error("FULL ERROR:", b);
      if (b.committed === true && (b.code === "page_html_write_failed_after_commit" || b.code === "publish_post_commit_error")) {
        generatorPublishLockedAfterCommit = b;
        setSaveState("error", "Page saved — not fully published");
        setGeneratorFeedback("error", "RECOVERY REQUIRED — page saved, publish incomplete", {
          detailsHtml: htmlRecoveryRequiredHtml(b)
        });
        return;
      }
      let reason = "";
      if (Array.isArray(b.errors) && b.errors.length) {
        reason = b.errors.map((e) => `${e.field}: ${e.message}`).join("; ");
        setSaveState("error", reason);
        setGeneratorFeedback("error", "Save failed", {
          detailsHtml: b.errors
            .map((e) => `${e.field}: ${e.message}`)
            .join("<br>")
        });
      } else if (["template_validation_blocks_publish", "stage_update_date_conflict", "draft_template_placeholders"].includes(String(b.code || ""))) {
        reason = "Manual Publish blocked";
        showManualPublishBlocked(b, payload.generatorDraftId || getGeneratorDraftId());
      } else if (b.code === "rejected_content_review_required" || b.code === "rejected_content_override_reason_invalid") {
        reason = String(b.message || "").trim();
        setSaveState("error", "Matches rejected content — review required");
        setGeneratorFeedback("error", "Manual Publish blocked — matches a rejected review item", {
          detailsHtml: rejectedContentBlockHtml(b)
        });
      } else if (/^date_(conflict|review)_/.test(String(b.code || ""))) {
        reason = String(b.message || "").trim();
        setSaveState("error", "Date conflict — human review required");
        const conflictDraftId = payload.generatorDraftId || getGeneratorDraftId();
        setGeneratorFeedback("error", "Manual Publish blocked — Date Conflict, Human Review Required", {
          detailsHtml:
            escapeAttr(reason || "Important Dates values disagree with the published page.") +
            (conflictDraftId ? `<br><a href="${escapeAttr(draftReviewHref(conflictDraftId))}&amp;focus=publish_checks"><strong>Decide in Draft Review → Manual Publish checks</strong></a> (save this draft first if you changed it).` : "")
        });
      } else if (/^review_(item_|state_unavailable)/.test(String(b.code || ""))) {
        reason = String(b.message || "").trim();
        setSaveState("refused", "Manual Publish refused — Review Center decision needed (draft is saved)");
        const reviewId = Array.isArray(b.reviewIds) && b.reviewIds.length ? Number(b.reviewIds[0]) : null;
        const tbDraftId = window.__generatorTemplateBuilderDraftId;
        const tbAssociationFix =
          b.code === "review_item_needs_matching" && tbDraftId != null && String(tbDraftId) === String(payload.generatorDraftId || getGeneratorDraftId())
            ? `<br><a href="${escapeAttr(draftReviewHref(tbDraftId))}&amp;focus=association">Select the recruitment on Draft #${escapeAttr(tbDraftId)}</a> — this also resolves the older review item.`
            : "";
        setGeneratorFeedback("error", "Manual Publish refused — nothing was published", {
          detailsHtml:
            escapeAttr(reason || `Request failed (${fetchRes.status})`) +
            tbAssociationFix +
            (Number.isInteger(reviewId) && reviewId > 0
              ? `<br><a href="/admin/recruitment-review-queue?id=${encodeURIComponent(reviewId)}">Open review item #${reviewId} in the Review Center</a>`
              : "")
        });
      } else {
        reason = String(b.message || b.error || fetchRes.networkError || "").trim();
        setSaveState("error", reason || `Request failed (${fetchRes.status})`);
        const extra =
          (b.recruitmentDetailHref
            ? `<br><a href="${escapeAttr(b.recruitmentDetailHref)}#recruitmentUpdatesPanel">Open Recruitment Detail (Recruitment Updates)</a>`
            : b.generatorHref || b.existingSlug
              ? `<br><a href="${escapeAttr(
                  b.generatorHref ||
                    `/generator?slug=${encodeURIComponent(b.existingSlug)}`
                )}">Open existing page</a>`
              : "") +
          (b.pendingUpdate && b.pendingUpdate.generatorHref
            ? `<br><a href="${escapeAttr(b.pendingUpdate.generatorHref)}">Open pending update #${escapeAttr(b.pendingUpdate.id)}</a>`
            : "") +
          (Array.isArray(b.placeholders) && b.placeholders.length
            ? `<br>Empty rows: ${b.placeholders.map((p) => escapeAttr(`${p.title}: ${p.label}`)).join(", ")}`
            : "");
        setGeneratorFeedback("error", "Save failed", {
          detailsHtml: (reason || `Request failed (${fetchRes.status})`) + extra
        });
      }
      return;
    }

    const dataRes = fetchRes.body;
    const resolvedUrl = String(dataRes?.url || dataRes?.data?.url || "").trim();
    const resolvedId = dataRes?.id != null ? dataRes.id : dataRes?.data?.id;
    const parserWarnings = Array.isArray(dataRes?.warnings)
      ? dataRes.warnings
      : Array.isArray(dataRes?.data?.warnings)
        ? dataRes.data.warnings
        : [];
    const savedAnalysis = dataRes?.contentAnalysis || dataRes?.data?.contentAnalysis;
    if (savedAnalysis) {
      renderContentAnalysis(savedAnalysis);
    }

    if (!dataRes || !resolvedUrl) {
      console.error("FULL RESPONSE:", fetchRes);
      let errMsg = "";
      if (dataRes && typeof dataRes === "object") {
        errMsg = String(dataRes.message || dataRes.error || "").trim();
      }
      setSaveState("error", errMsg || "Invalid response");
      setGeneratorFeedback("error", "Save failed", {
        detailsHtml: errMsg || "Error: Invalid response"
      });
      return;
    }

    const isCreate = !payload.oldSlug;
    const openDraftId = getGeneratorDraftId();
    clearDraftStorage();
    setSaveState("saved");

    const lifecycleNote =
      dataRes?.lifecycleNote ||
      dataRes?.data?.lifecycleNote ||
      null;
    const repairNeeded =
      dataRes?.repairNeeded === true ||
      dataRes?.data?.repairNeeded === true ||
      (dataRes?.data?.atomicFinalize && dataRes.data.atomicFinalize.repairNeeded === true);
    const repairHint =
      (dataRes?.data?.atomicFinalize && dataRes.data.atomicFinalize.repairHint) ||
      null;
    const finalizeErrors =
      (dataRes?.data?.atomicFinalize && Array.isArray(dataRes.data.atomicFinalize.errors)
        ? dataRes.data.atomicFinalize.errors
        : []) || [];

    if (openDraftId) {
      if (typeof window.refreshGeneratorDraftsSidebar === "function") {
        window.refreshGeneratorDraftsSidebar();
      }
      setGeneratorDraftId("");
    }

    if (repairNeeded) {
      const errorSteps = finalizeErrors
        .map((e) => (e && e.step ? e.step : String(e)))
        .filter(Boolean)
        .join(", ");
      setGeneratorFeedback("error", "REPAIR REQUIRED — lifecycle finalize incomplete", {
        detailsHtml:
          `${escapeAttr(lifecycleNote || "Page write succeeded but lifecycle finalize failed.")}` +
          (errorSteps ? `<br><strong>Failed steps:</strong> ${escapeAttr(errorSteps)}` : "") +
          (repairHint ? `<br>${escapeAttr(repairHint)}` : "") +
          `<br><strong>Do not claim success.</strong> Verify draft published status, page↔recruitment link, event activation, and stage projection. Retry must be safe/idempotent — do not create a second page.` +
          (resolvedUrl
            ? `<br><a href="${escapeAttr(resolvedUrl)}" target="_blank" rel="noopener">Open published page</a> · <a href="/admin/recruitments">Open Recruitment Manager</a>`
            : "")
      });
      if (window.AdminUI && window.AdminUI.toastError) {
        window.AdminUI.toastError("Publish incomplete — repair required");
      }
      if (!isCreate) {
        const newSlug = String(resolvedUrl).replace(/^\//, "").replace(/\.html$/i, "");
        document.getElementById("oldSlug").value = newSlug;
        document.getElementById("pageUrl").value = resolvedUrl.startsWith("/")
          ? resolvedUrl
          : "/" + resolvedUrl;
        if (resolvedId != null && resolvedId !== "") {
          document.getElementById("pageId").value = String(resolvedId);
        }
        setDeleteButtonVisible(true);
        setPageUrlLocked(true);
        updateSlugPreview();
        updateRecruitmentContextCard();
      }
      return;
    }

    if (isCreate) {
      bumpAdminMetric("publishesSuccess");
      showSuccess(resolvedUrl, payload.status, payload.title, { isUpdate: false });
      await loadSmallBoxSlotOccupancy();
      if (parserWarnings.length) {
        setGeneratorFeedback("info", "Saved with parsing warnings", {
          detailsHtml: parserWarnings.map((w) => `• ${escapeAttr(String(w))}`).join("<br>")
        });
      } else if (lifecycleNote) {
        setGeneratorFeedback("success", "HUMAN MANUAL PUBLISH complete", {
          detailsHtml: escapeAttr(lifecycleNote)
        });
      }
      resetGeneratorForm();
      updateRecruitmentContextCard();
      return;
    }

    const newSlug = String(resolvedUrl).replace(/^\//, "").replace(/\.html$/i, "");
    document.getElementById("oldSlug").value = newSlug;
    document.getElementById("pageUrl").value = resolvedUrl.startsWith("/") ? resolvedUrl : "/" + resolvedUrl;
    if (resolvedId != null && resolvedId !== "") document.getElementById("pageId").value = String(resolvedId);

    const savedTitle = String(dataRes?.title || dataRes?.data?.title || "").trim();
    const savedContent = String(dataRes?.content || dataRes?.data?.content || "").trim();
    const savedPostName = String(dataRes?.post_name || dataRes?.data?.post_name || "").trim();
    const savedCategory = String(dataRes?.category || dataRes?.data?.category || "").trim();
    if (savedTitle) {
      document.getElementById("title").value = savedTitle;
      if (window.__generatorLivePageTitle != null) window.__generatorLivePageTitle = savedTitle;
    }
    if (savedContent) {
      window.__generatorExistingPageContent = savedContent;
      window.__generatorExistingPageSlug = newSlug;
      window.__generatorSectionDiff = null;
      document.getElementById("data").value = savedContent;
      if (window.sectionEditor && typeof window.sectionEditor.syncFromTextarea === "function") {
        window.sectionEditor.syncFromTextarea();
      }
    }
    if (savedPostName && document.getElementById("post_name")) {
      document.getElementById("post_name").value = savedPostName;
    }
    if (savedCategory && document.getElementById("category")) {
      document.getElementById("category").value = savedCategory;
    }

    setDeleteButtonVisible(true);
    setPageUrlLocked(true);
    updateSlugPreview();
    updateRecruitmentContextCard();

    showSuccess(resolvedUrl, payload.status, payload.title, { isUpdate: true });
    await loadSmallBoxSlotOccupancy();
    if (window.AdminUI && window.AdminUI.toastSuccess) {
      window.AdminUI.toastSuccess("Page published successfully");
    }
    bumpAdminMetric("publishesSuccess");
    if (parserWarnings.length) {
      setGeneratorFeedback("info", "Saved with parsing warnings", {
        detailsHtml: parserWarnings.map((w) => `• ${escapeAttr(String(w))}`).join("<br>")
      });
    } else if (lifecycleNote) {
      setGeneratorFeedback("success", "HUMAN MANUAL PUBLISH complete", {
        detailsHtml: escapeAttr(lifecycleNote)
      });
    }
  } catch (err) {
    console.error("GENERATOR ERROR:", err);
    if (window.AdminUI && window.AdminUI.toastError) {
      window.AdminUI.toastError("Something went wrong");
    }
    setSaveState("error", "Server error while saving page.");
    setGeneratorFeedback("error", "Save failed", {
      detailsHtml: "Server error while saving page."
    });
  } finally {
    generatorSaveInFlight = false;
    if (btn) {
      btn.disabled = false;
      restoreActionBtnLabels(btn);
    }
    if (previewBtn) previewBtn.disabled = false;
  }
}

// ================= SUCCESS MESSAGE =================  
function showSuccess(url, status, publicTitle, opts = {}) {
  const tone = getStatusTone(status);
  const titleShown =
    String(publicTitle || document.getElementById("title")?.value || "").trim() || "(see published page)";
  const meta = window.__generatorDraftMeta || {};
  const recruitmentName = meta.recruitmentTitle || titleShown;
  const isUpdate = Boolean(opts && opts.isUpdate);
  const headline = isUpdate
    ? `Published update to ${recruitmentName} — existing page updated.`
    : `Published ${recruitmentName} — new public page created.`;
  setGeneratorFeedback("success", headline, {
    detailsHtml: `
      <b>Public page title:</b> ${escapeAttr(titleShown)}<br>
      <b>Status:</b>
      <span class="gen-status-pill" data-tone="${tone}">
        ${(status || "N/A").toUpperCase()}
      </span>
      URL:<div class="filename">${url}</div>
      <a href="${url}" target="_blank" rel="noopener">Open Page</a>${
        meta.recruitmentId != null
          ? ` · <a href="/admin/recruitments?recruitment_id=${encodeURIComponent(meta.recruitmentId)}#canonicalPageLifecycle">Recruitment #${escapeAttr(meta.recruitmentId)} — canonical page &amp; stage history</a>`
          : ""
      }
    `
  });
}

// ================= DELETE =================
document.getElementById("deleteBtn").addEventListener("click", async function () {
  const oldSlug = (document.getElementById("oldSlug") && document.getElementById("oldSlug").value) || "";
  const pageUrl = document.getElementById("pageUrl").value || "";
  const slug =
    String(oldSlug)
      .trim()
      .replace(/^\/+|\.html$/gi, "") ||
    String(pageUrl)
      .split("/")
      .filter(Boolean)
      .pop()
      .replace(/\.html$/i, "")
      .trim();

  if (!slug) {
    setGeneratorFeedback("error", "Delete failed", {
      detailsHtml: "No page selected."
    });
    return;
  }

  const canDelete = await (window.AdminUI && window.AdminUI.simpleConfirm
    ? window.AdminUI.simpleConfirm({
        title: "Move page to Trash",
        warnText: "The public URL goes offline until the page is restored from Trash.",
        details: "Move this page to Trash? Permanent delete is a separate step in Trash."
      })
    : Promise.resolve(confirm("Move this page to Trash? (You can restore from Trash later.)")));
  if (!canDelete) return;

  const data = await safeFetch(`/api/admin/pages/${encodeURIComponent(slug)}`, {
    method: "DELETE"
  });

  if (data.ok && data.body && data.body.success) {
    window.AdminUI?.toastSuccess("Action completed successfully");
    setGeneratorFeedback("success", "Page moved to Trash.");
    window.location.href = "/generator";
  } else {
    window.AdminUI?.toastError("Something went wrong");
    const b = data.body && typeof data.body === "object" ? data.body : {};
    setGeneratorFeedback("error", "Delete failed", {
      detailsHtml: String(b.message || b.error || "").trim() || "Could not move to trash"
    });
  }
});

// ================= CONTENT ANALYSIS (Phase 1 — same rules as publish) =================
let contentAnalysisTimer = null;
let contentAnalysisRequestId = 0;

function renderModeLabel(mode) {
  const map = {
    table_forced: "Table (forced | table)",
    table_auto_safe: "Table (auto CSV)",
    table_auto_numbered: "Table (auto numbered)",
    mixed_blocks: "Mixed (text + table blocks)",
    lines: "Lines (paragraph / key-value / links)"
  };
  return map[mode] || mode;
}

function renderContentAnalysis(analysis) {
  const panel = document.getElementById("contentAnalysisPanel");
  const body = document.getElementById("contentAnalysisBody");
  const summaryEl = document.getElementById("contentAnalysisSummary");
  /* Panel is optional UI — analysis API may still run for callers that use it. */
  if (!panel || !body) return;

  if (!analysis || !analysis.sections) {
    panel.hidden = true;
    return;
  }

  const summary = analysis.summary || {};
  if (summaryEl) {
    const pv = analysis.parserVersion ? ` · parser ${analysis.parserVersion}` : "";
    const mx =
      summary.mixedSectionCount > 0 ? ` · ${summary.mixedSectionCount} mixed` : "";
    const mb = analysis.mixedBlocksEnabled ? " · mixed blocks on" : "";
    summaryEl.textContent = `${summary.sectionCount || 0} section(s), ${summary.tableSectionCount || 0} table(s), ${summary.forcedTableCount || 0} forced${mx}${pv}${mb}`;
  }

  const globalWarnings = Array.isArray(analysis.warnings) ? analysis.warnings : [];
  let html = "";

  for (const sec of analysis.sections) {
    const badges = [];
    if (sec.forceTable) badges.push('<span class="content-analysis-badge content-analysis-badge--forced">| table</span>');
    if (sec.isMixedSection) {
      badges.push('<span class="content-analysis-badge content-analysis-badge--mixed">mixed</span>');
    } else if (sec.willRenderAsTable) {
      badges.push('<span class="content-analysis-badge content-analysis-badge--table">table</span>');
    } else {
      badges.push('<span class="content-analysis-badge content-analysis-badge--lines">lines</span>');
    }

    const tableInfo = sec.table
      ? `Rows: ${sec.table.rowCount}, Cols: ${sec.table.columnCount}`
      : "";

    html += `<div class="content-analysis-section">
      <h4>${escapeAttr(sec.name || "Section")}</h4>
      <div class="content-analysis-meta">
        <span>Mode: <strong>${escapeAttr(renderModeLabel(sec.renderMode))}</strong></span>
        ${tableInfo ? `<span>${escapeAttr(tableInfo)}</span>` : ""}
        ${sec.blockCount ? `<span>${sec.blockCount} block(s)</span>` : ""}
        <span>${badges.join(" ")}</span>
      </div>`;

    if (Array.isArray(sec.blocks) && sec.blocks.length) {
      html += `<ul class="content-analysis-blocks">`;
      for (const b of sec.blocks) {
        const label = b.type === "table" ? "table" : "text";
        const detail =
          b.type === "table"
            ? ` (${b.rowCount || 0} rows × ${b.columnCount || 0} cols)`
            : ` (${b.lineCount || 0} lines)`;
        html += `<li><span class="content-analysis-badge content-analysis-badge--${label}">${escapeAttr(label)}</span>${escapeAttr(detail)}</li>`;
      }
      html += `</ul>`;
    }

    if (sec.table && sec.table.rowIssues && sec.table.rowIssues.length) {
      html += `<ul class="content-analysis-warnings">`;
      for (const issue of sec.table.rowIssues) {
        html += `<li class="severity-warn">${escapeAttr(issue.message)}</li>`;
      }
      html += `</ul>`;
    }
    html += `</div>`;
  }

  if (globalWarnings.length) {
    html += `<ul class="content-analysis-warnings">`;
    for (const w of globalWarnings) {
      const sev = w.severity === "error" ? "error" : w.severity === "info" ? "info" : "warn";
      const prefix = w.section ? `[${w.section}] ` : "";
      html += `<li class="severity-${sev}">${escapeAttr(prefix + w.message)}</li>`;
    }
    html += `</ul>`;
  }

  body.innerHTML = html || '<p class="content-analysis-meta">No issues detected.</p>';
  panel.hidden = false;
}

async function runContentAnalysis() {
  const ta = document.getElementById("data");
  const text = ta ? String(ta.value || "").trim() : "";
  const panel = document.getElementById("contentAnalysisPanel");
  if (!text) {
    if (panel) panel.hidden = true;
    return;
  }

  const reqId = ++contentAnalysisRequestId;
  try {
    const hdrs = { "Content-Type": "application/json" };
    if (typeof window.getAdminCsrfToken === "function") {
      hdrs["X-CSRF-Token"] = await window.getAdminCsrfToken();
    }
    const res = await fetch("/api/admin/pages/analyze-content", {
      method: "POST",
      credentials: "include",
      headers: hdrs,
      body: JSON.stringify({ text })
    });
    if (reqId !== contentAnalysisRequestId) return;
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || !body.success) return;
    renderContentAnalysis(body.data);
  } catch (err) {
    console.error("Content analysis error:", err);
  }
}

function scheduleContentAnalysis() {
  clearTimeout(contentAnalysisTimer);
  contentAnalysisTimer = setTimeout(() => runContentAnalysis(), 550);
}

// ================= PREVIEW =================
let previewTimer;

async function resolveExistingPageTextForPreview(oldSlug) {
  const slug = String(oldSlug || "")
    .trim()
    .replace(/^\/+|\.html$/gi, "");
  if (!slug) return null;
  if (
    window.__generatorExistingPageContent &&
    window.__generatorExistingPageSlug === slug
  ) {
    return window.__generatorExistingPageContent;
  }
  try {
    const data = await safeFetch("/api/admin/pages/" + encodeURIComponent(slug));
    if (data.ok && data.body && data.body.success && data.body.data) {
      const raw = data.body.data.rawText != null ? String(data.body.data.rawText) : "";
      window.__generatorExistingPageContent = raw;
      window.__generatorExistingPageSlug = slug;
      return raw;
    }
  } catch (err) {
    console.warn("Combined preview: could not load existing page", err);
  }
  return null;
}

function updateCombinedPreviewChrome(isCombined, sectionDiff) {
  const hint = document.querySelector(".preview-panel .preview-hint");
  if (hint) {
    if (isCombined) {
      const added = (sectionDiff && sectionDiff.added && sectionDiff.added.length) || 0;
      const modified = (sectionDiff && sectionDiff.modified && sectionDiff.modified.length) || 0;
      hint.textContent = `Combined Preview — existing + pending update (NEW ${added} · CHANGED ${modified})`;
      hint.classList.add("preview-hint--combined");
    } else {
      hint.textContent = "";
      hint.classList.remove("preview-hint--combined");
    }
  }
}

function updatePreview(){

  flushSectionEditorBeforeRead();
  clearTimeout(previewTimer);
  const previewBtn = document.getElementById("previewBtn");
  if (previewBtn) {
    previewBtn.disabled = true;
    setActionBtnLabel(previewBtn, "Rendering...");
  }

  previewTimer = setTimeout(async ()=>{

    const oldSlugEl = document.getElementById("oldSlug");
    const oldSlug = oldSlugEl ? String(oldSlugEl.value || "").trim() : "";
    const editorText = document.getElementById("data").value.trim();
    const payload = {
      title: document.getElementById("title").value.trim(),
      post_name: String(document.getElementById("post_name")?.value ?? ""),
      total_posts: String(document.getElementById("total_posts")?.value ?? ""),
      advertisement_no: String(document.getElementById("advertisement_no")?.value ?? ""),
      text: editorText
    };

    let isCombined = false;
    let sectionDiff = window.__generatorSectionDiff || null;

    if (oldSlug) {
      const existingText =
        (window.__generatorExistingPageContent != null &&
        window.__generatorExistingPageSlug === oldSlug.replace(/^\/+|\.html$/gi, "")
          ? window.__generatorExistingPageContent
          : null) || (await resolveExistingPageTextForPreview(oldSlug));
      if (existingText != null && String(existingText).trim()) {
        payload.existingText = existingText;
        payload.combinePreview = true;
        payload.oldSlug = oldSlug.replace(/^\/+|\.html$/gi, "");
        payload.mergeAlreadyApplied = Boolean(
          window.__generatorDraftMeta &&
            window.__generatorDraftMeta.mergeApplied
        );
        isCombined = true;
        if (window.__generatorSectionDiff) {
          payload.sectionDiff = window.__generatorSectionDiff;
        }
      }
    }

    if (isCombined && getGeneratorDraftId() != null) {
      const checks = await fetchCombinedPublishPreview(editorText);
      if (checks && checks.applies && typeof checks.combinedText === "string") {
        payload.text = checks.combinedText;
        payload.mergeAlreadyApplied = true;
        sectionDiff = checks.sectionDiff || sectionDiff;
      }
    }

    try{

      const previewHeaders = {
        "Content-Type":"application/json",
      };
      if (typeof window.getAdminCsrfToken === "function") {
        previewHeaders["X-CSRF-Token"] = await window.getAdminCsrfToken();
      }
      const res = await fetch("/api/preview-page",{
        method:"POST",
        headers: previewHeaders,
        credentials: "include",
        body:JSON.stringify(payload)
      });

      const html = await res.text();
      document.getElementById("previewFrame").srcdoc = html;
      if (res.headers && res.headers.get("X-Combined-Preview") === "1") {
        isCombined = true;
      }
      updateCombinedPreviewChrome(isCombined, sectionDiff);

    }catch(err){
      console.error("Preview error:", err);
    } finally {
      if (previewBtn) {
        previewBtn.disabled = false;
        restoreActionBtnLabels(previewBtn);
      }
    }

  }, 400);
}


function isTemplateBuilderPayload(payload) {
  return Boolean(payload && (payload.templateExtraction || payload.origin === "template_builder" || payload.draftSource === "template_builder"));
}

/** A publish refused by a draft gate: the draft is saved; nothing was published. The checks are fixed in Draft Review. */
function showManualPublishBlocked(b, draftId) {
  const blocks = Array.isArray(b.blocks) ? b.blocks : [];
  setSaveState("refused", "Manual Publish blocked — draft saved");
  const reviewLink = draftId
    ? ` <a href="${escapeAttr(draftReviewHref(draftId))}&amp;focus=${b.code === "template_validation_blocks_publish" ? "template_checks" : "checks"}"><strong>Open Draft Review</strong></a> to see and fix every open check.`
    : "";
  if (b.code === "template_validation_blocks_publish") {
    setGeneratorFeedback("error", "Manual Publish blocked", {
      detailsHtml:
        `Draft #${escapeAttr(draftId || "")} is saved; nothing was published. ${blocks.length ? `${blocks.length} Template Builder check(s) are open.` : "Template Builder checks are open."}` +
        reviewLink
    });
    return;
  }
  const title = b.code === "stage_update_date_conflict" ? "Manual Publish blocked — two values for one date" : "Manual Publish blocked — empty template rows";
  setGeneratorFeedback("error", title, {
    detailsHtml:
      `<ul>${blocks.map((x) => `<li>${escapeAttr(x && x.message ? x.message : String(x))}</li>`).join("")}</ul>` +
      `Draft #${escapeAttr(draftId || "")} is saved; nothing was published.` +
      reviewLink
  });
}

/** Combined page text (existing page + this update, with recorded date / link decisions) for Preview; null when not a saved draft. */
async function fetchCombinedPublishPreview(editorText) {
  const draftId = getGeneratorDraftId();
  if (draftId == null) return null;
  const res = await safeFetch(`/api/admin/generator-drafts/${encodeURIComponent(draftId)}/publish-preview`, {
    method: "POST",
    body: JSON.stringify({ text: editorText, lastDate: String(document.getElementById("lastDate")?.value || "").trim() })
  });
  if (!res.ok || !res.body || !res.body.success || !res.body.data) return null;
  return res.body.data;
}

/* CSP: wire action bar without inline handlers */
document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("previewBtn")?.addEventListener("click", () => updatePreview());
  document.getElementById("savePageBtn")?.addEventListener("click", () => generatePage());
});
