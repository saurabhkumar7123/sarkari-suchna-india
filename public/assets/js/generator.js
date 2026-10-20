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

function historicalDraftBlockHtml() {
  const view = historicalDraftView || {};
  return `Draft #${escapeAttr(view.id || "")} is published history and cannot be saved or published again. <a href="/generator">Start a new page</a> or create a new Manual Update from the recruitment.`;
}

function setGeneratorModeBadge(text, stateClass) {
  const badge = document.getElementById("generatorModeBadge");
  if (!badge) return;
  badge.classList.remove("is-edit", "is-create", "is-historical");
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
  if (generatorLastSavedAt) {
    el.classList.add("is-saved");
    el.textContent = `Last saved: ${formatSaveClock(generatorLastSavedAt)}`;
  } else {
    el.textContent = "Not saved yet — Manual Publish or Save draft when ready (no server autosave)";
  }
}

async function confirmManualPublishSummary(payload) {
  const recSelect = document.getElementById("draftRecruitmentId");
  const evtSelect = document.getElementById("draftRecruitmentEventId");
  const meta = window.__generatorDraftMeta || {};
  const recruitment =
    meta.recruitmentTitle || selectedOptionLabel(recSelect, "None (unbound)");
  const eventLabel =
    meta.eventLabel || selectedOptionLabel(evtSelect, "None");
  const draftTitle = String(payload.title || "").trim() || "Untitled";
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
    `Event: ${eventLabel}`,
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

function updateBreakingOrderVisibility() {
  const breaking = document.getElementById("breaking");
  const group = document.getElementById("breakingOrderGroup");
  const card = document.getElementById("breakingToggleCard");
  const input = document.getElementById("breakingOrder");
  if (!breaking || !group || !input) return;
  const enabled = !!breaking.checked;
  group.style.opacity = enabled ? "1" : ".55";
  if (card) card.classList.toggle("is-disabled", !enabled);
  input.disabled = !enabled;
  if (!enabled) input.value = "";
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

/**
 * Merge server/AI output into #data without wiping good text with empty/short junk.
 * If textarea was empty, allow shorter pasted/extract content (≥1 non-whitespace).
 */
function safeSet(el, val) {
  if (!el) return "";
  const prev = String(el.value ?? "").trim();
  const next = typeof val === "string" ? val.trim() : "";
  if (!next) return prev;
  if (!prev) return next;
  if (next.length < 20) return prev;
  return next;
}

function setDataFromServer(el, val) {
  if (!el) return;
  const next = typeof val === "string" ? val.trim() : "";
  if (!next) {
    console.error("[PDF extract] Refusing to set #data — empty text from API");
    return;
  }
  el.value = next;
  syncSectionEditorFromData();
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

let aiConvertInProgress = false;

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
    breaking: Boolean(document.getElementById("breaking")?.checked),
    breakingOrder: document.getElementById("breakingOrder")?.value || "",
    eventTime: document.getElementById("eventTime")?.value || "",
    lastDate: document.getElementById("lastDate")?.value || "",
    smallBoxSlot: document.getElementById("smallBoxSlot")?.value || "",
    badges: collectBadgesFromForm()
  };
}

let recruitmentContextEnabled = false;

/**
 * Capability probe for recruitment context selectors.
 * MUST NOT call /recruitments/:id/events with a placeholder/default ID (e.g. 1).
 * Events are loaded only after a real recruitment ID is selected or resolved from
 * draft/page ownership.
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

function setRecruitmentContextSectionVisible(visible) {
  const section = document.getElementById("generatorRecruitmentContext");
  if (!section) return;
  section.hidden = !visible;
  section.classList.toggle("is-hidden", !visible);
  const selectors = document.getElementById("generatorRecruitmentSelectors");
  if (selectors) {
    selectors.hidden = !visible;
  }
}

function formatRecruitmentOptionLabel(row) {
  const title = String(row.title || "Untitled").trim();
  const dept = row.department ? ` · ${row.department}` : "";
  const year = row.cycle_year ? ` (${row.cycle_year})` : "";
  return `${title}${dept}${year}`;
}

function formatEventOptionLabel(row) {
  const type = String(row.event_type || "event").replace(/_/g, " ");
  const status = row.status ? ` · ${row.status}` : "";
  return `${type}${status}`;
}

function selectedOptionLabel(selectEl, emptyLabel) {
  if (!selectEl || !selectEl.value) return emptyLabel;
  const opt = selectEl.options[selectEl.selectedIndex];
  return (opt && opt.textContent ? opt.textContent.trim() : selectEl.value) || emptyLabel;
}

function updateRecruitmentContextCard() {
  const card = document.getElementById("generatorContextCard");
  if (!card) return;
  const recSelect = document.getElementById("draftRecruitmentId");
  const evtSelect = document.getElementById("draftRecruitmentEventId");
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
    Boolean(recSelect && recSelect.value) ||
    Boolean(meta.recruitmentTitle) ||
    pageBound;

  const recName =
    meta.recruitmentTitle ||
    (pageBound ? pageOwn.recruitmentTitle : null) ||
    selectedOptionLabel(recSelect, "None (parent identity)");
  const eventName =
    meta.eventLabel ||
    (pageBound && pageOwn.authoritativeEventType
      ? String(pageOwn.authoritativeEventType).replace(/_/g, " ")
      : null) ||
    selectedOptionLabel(evtSelect, "None (lifecycle stage)");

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
    (recSelect && recSelect.value) ||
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
    evtSelect && evtSelect.value ? `${eventName} (#${evtSelect.value})` : eventName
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
  card.hidden = false;
}

async function loadRecruitmentOptions() {
  const select = document.getElementById("draftRecruitmentId");
  if (!select) return;
  const res = await safeFetch("/api/admin/recruitments?limit=50");
  if (!res.ok || !res.body || !res.body.success) return;
  const rows = Array.isArray(res.body.data) ? res.body.data : [];
  const current = select.value;
  select.innerHTML = '<option value="">— None —</option>';
  for (const row of rows) {
    const opt = document.createElement("option");
    opt.value = String(row.id);
    opt.textContent = formatRecruitmentOptionLabel(row);
    select.appendChild(opt);
  }
  if (current && [...select.options].some((opt) => opt.value === current)) {
    select.value = current;
  }
}

async function loadRecruitmentEventOptions(recruitmentId) {
  const eventSelect = document.getElementById("draftRecruitmentEventId");
  if (!eventSelect) return;
  eventSelect.innerHTML = '<option value="">— None —</option>';
  if (!recruitmentId) {
    eventSelect.disabled = true;
    return;
  }
  eventSelect.disabled = false;
  const res = await safeFetch(
    `/api/admin/recruitments/${encodeURIComponent(recruitmentId)}/events?limit=50`
  );
  if (!res.ok || !res.body || !res.body.success) return;
  const rows = Array.isArray(res.body.data) ? res.body.data : [];
  for (const row of rows) {
    const opt = document.createElement("option");
    opt.value = String(row.id);
    opt.textContent = formatEventOptionLabel(row);
    eventSelect.appendChild(opt);
  }
}

function clearRecruitmentContextSelectors() {
  const rec = document.getElementById("draftRecruitmentId");
  const evt = document.getElementById("draftRecruitmentEventId");
  if (rec) rec.value = "";
  if (evt) {
    evt.value = "";
    evt.disabled = true;
  }
  window.__generatorPageOwnership = null;
  if (window.__generatorDraftMeta) {
    window.__generatorDraftMeta.recruitmentTitle = null;
    window.__generatorDraftMeta.eventLabel = null;
  }
  updateRecruitmentContextCard();
}

async function applyRecruitmentContextFromDraft(row) {
  if (!recruitmentContextEnabled || !row) return;
  const recruitmentId = row.recruitmentId != null ? String(row.recruitmentId) : "";
  const eventId = row.recruitmentEventId != null ? String(row.recruitmentEventId) : "";
  const recSelect = document.getElementById("draftRecruitmentId");
  if (!recSelect) return;
  if (recruitmentId && ![...recSelect.options].some((opt) => opt.value === recruitmentId)) {
    const opt = document.createElement("option");
    opt.value = recruitmentId;
    opt.textContent = `Linked recruitment (${recruitmentId})`;
    recSelect.appendChild(opt);
  }
  recSelect.value = recruitmentId;
  await loadRecruitmentEventOptions(recruitmentId || null);
  const evtSelect = document.getElementById("draftRecruitmentEventId");
  if (!evtSelect) return;
  if (eventId && ![...evtSelect.options].some((opt) => opt.value === eventId)) {
    const opt = document.createElement("option");
    opt.value = eventId;
    opt.textContent = `Linked event (${eventId})`;
    evtSelect.appendChild(opt);
  }
  evtSelect.value = eventId;
  updateRecruitmentContextCard();
}

/**
 * Apply canonical page↔recruitment ownership from GET /api/admin/pages/:slug.
 * Same source as Page Manager — does NOT auto-bind or guess from title/slug text.
 * Events API is called only for a real positive recruitment ID when bound.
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

  if (bound && Number.isInteger(rid) && rid > 0 && recruitmentContextEnabled) {
    const recSelect = document.getElementById("draftRecruitmentId");
    if (recSelect && page.recruitmentTitle) {
      const existing = [...recSelect.options].find((opt) => opt.value === String(rid));
      if (existing) {
        existing.textContent = page.recruitmentTitle;
      } else {
        const opt = document.createElement("option");
        opt.value = String(rid);
        opt.textContent = page.recruitmentTitle;
        recSelect.appendChild(opt);
      }
    }
    await applyRecruitmentContextFromDraft({
      recruitmentId: rid,
      recruitmentEventId: Number.isInteger(eid) && eid > 0 ? eid : null
    });
  } else if (!bound && recruitmentContextEnabled) {
    const rec = document.getElementById("draftRecruitmentId");
    const evt = document.getElementById("draftRecruitmentEventId");
    if (rec) rec.value = "";
    if (evt) {
      evt.value = "";
      evt.disabled = true;
      evt.innerHTML = '<option value="">— None —</option>';
    }
  }

  updateRecruitmentContextCard();
}

function collectRecruitmentContextForDraftSave() {
  if (!recruitmentContextEnabled) return {};
  const recSelect = document.getElementById("draftRecruitmentId");
  const evtSelect = document.getElementById("draftRecruitmentEventId");
  if (!recSelect || !recSelect.value) return {};
  const rid = parseInt(recSelect.value, 10);
  const out = {
    recruitment_id: Number.isInteger(rid) && rid > 0 ? rid : String(recSelect.value).trim()
  };
  if (evtSelect && evtSelect.value) {
    const eid = parseInt(evtSelect.value, 10);
    out.recruitment_event_id =
      Number.isInteger(eid) && eid > 0 ? eid : String(evtSelect.value).trim();
  }
  return out;
}

async function initRecruitmentContextSelector() {
  recruitmentContextEnabled = await probeEditorialAttachmentFlag();
  setRecruitmentContextSectionVisible(recruitmentContextEnabled);
  updateRecruitmentContextCard();
  if (!recruitmentContextEnabled) return;

  const recSelect = document.getElementById("draftRecruitmentId");
  if (recSelect) {
    recSelect.addEventListener("change", async () => {
      const id = recSelect.value || "";
      await loadRecruitmentEventOptions(id || null);
      if (!id) {
        const evtSelect = document.getElementById("draftRecruitmentEventId");
        if (evtSelect) evtSelect.value = "";
      }
      updateRecruitmentContextCard();
      if (id) {
        setGeneratorFeedback("success", "Recruitment linked for this draft", {
          detailsHtml: `Binding does not publish. Next: save draft or publish manually.`
        });
      }
    });
  }
  const evtSelect = document.getElementById("draftRecruitmentEventId");
  if (evtSelect) {
    evtSelect.addEventListener("change", () => updateRecruitmentContextCard());
  }

  await loadRecruitmentOptions();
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
  if (document.getElementById("breaking")) document.getElementById("breaking").checked = Boolean(d.breaking);
  if (document.getElementById("breakingOrder")) {
    document.getElementById("breakingOrder").value = d.breakingOrder != null ? String(d.breakingOrder) : "";
  }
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
  syncAiConvertButton();
  updateBreakingOrderVisibility();
  updateEditorStats();
  scheduleContentAnalysis();
}

/**
 * Live-page edits (no server draft) publish via Save / Update only. An open server draft —
 * including an UPDATE draft bound to an existing canonical page — always saves to that draft.
 */
function isDraftSaveBlocked() {
  return isEditingLivePage() && !getGeneratorDraftId();
}

function syncSaveDraftButtonState() {
  const btn = document.getElementById("saveDraftBtn");
  if (!btn) return;
  const blocked = isDraftSaveBlocked() || Boolean(historicalDraftView);
  btn.disabled = blocked;
  btn.title = historicalDraftView
    ? "Published history is read-only. Start a new page or create a new Manual Update."
    : blocked
    ? "Draft save is only for new unpublished pages. This page is already live — use Save / Update."
    : getGeneratorDraftId()
      ? "Update this server draft (same Draft ID — keeps your form open, not the same as browser backup)"
      : "Save as a server draft (keeps your form open — not the same as browser backup)";
}

async function saveGeneratorDraftToServer() {
  if (historicalDraftView) {
    setGeneratorFeedback("error", "Cannot save draft", { detailsHtml: historicalDraftBlockHtml() });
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
      ...collectRecruitmentContextForDraftSave()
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
    window.__generatorDraftMeta = {
      ...(window.__generatorDraftMeta || {}),
      title: saved.title || payload.title || ""
    };
    // Keep form content — do not clear after save (browser backup ≠ server draft).
    clearDraftStorage();
    saveDraftToStorage();
    setSaveState("saved");
    updateRecruitmentContextCard();
    const openHref = savedId
      ? `/generator?draftId=${encodeURIComponent(savedId)}`
      : "/generator#drafts";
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
          }Browser backup is separate from the saved draft. <a href="${escapeAttr(openHref)}"><strong>Open saved draft</strong></a>${savedId ? ` (Draft #${escapeAttr(savedId)})` : ""}.`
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

async function loadGeneratorDraftFromURL() {
  const draftId =
    new URLSearchParams(window.location.search).get("draftId") ||
    new URLSearchParams(window.location.search).get("generatorDraftId");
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
            `<a href="/admin/page-manager?q=${encodeURIComponent(liveSlug)}">Page Manager (versions / corrections)</a>`
          );
        } else {
          links.push(`<a href="/admin/page-manager">Page Manager</a>`);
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
      setGeneratorFeedback("error", "Could not load draft", {
        detailsHtml: (data.body && data.body.message) || "Draft not found."
      });
      return false;
    }

    const row = data.body.data;
    clearDraftStorage();
    resetGeneratorForm();
    applyGeneratorDraftPayload(row.payload || {});
    await applyRecruitmentContextFromDraft(row);
    setGeneratorDraftId(row.id);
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
    renderManualPublishChecks(
      row.dateConflictCheck
        ? { ...row.dateConflictCheck, editorMatchesSavedDraft: true, reviewNotesStatus: row.reviewNotesStatus || null }
        : { reviewNotesStatus: row.reviewNotesStatus || null }
    );
    window.__generatorDraftMeta = {
      title: row.title || "",
      recruitmentId: row.recruitmentId != null ? row.recruitmentId : null,
      recruitmentTitle: row.recruitmentTitle || null,
      eventLabel: row.eventLabel || null,
      updateId:
        row.payload && (row.payload.updateId || row.payload.update_id)
          ? row.payload.updateId || row.payload.update_id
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
    updateRecruitmentContextCard();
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
        legacyMerged
          ? "UPDATE EXISTING RECRUITMENT · slug locked"
          : "UPDATE EXISTING RECRUITMENT · update-only draft · slug locked",
        "is-edit"
      );
      setGeneratorFeedback(
        "info",
        `Draft #${row.id} loaded: ${row.title || "Untitled"} — UPDATE EXISTING RECRUITMENT`,
        {
          detailsHtml: `${
            legacyMerged
              ? "Editor holds pre-merged content (older draft format)."
              : "Editor shows <strong>only this update</strong>."
          } Public slug <strong>/${escapeAttr(hydrate.slug)}</strong> stays permanent. Preview shows existing page + this update (NEW ${addedN}, CHANGED ${modN}). Save Draft keeps Draft #${escapeAttr(row.id)}; Manual Publish writes the Combined Preview to the same page.`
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
    setGeneratorFeedback("error", "Failed to load draft");
    return false;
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

async function markGeneratorDraftPublishedOnServer(draftId, publishedSlug, publishedPageId) {
  if (!draftId) return;
  try {
    await safeFetch(`/api/admin/generator-drafts/${encodeURIComponent(draftId)}/mark-published`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        publishedSlug: publishedSlug || "",
        publishedPageId: publishedPageId != null ? publishedPageId : null
      })
    });
    if (typeof window.refreshGeneratorDraftsSidebar === "function") {
      window.refreshGeneratorDraftsSidebar();
    }
  } catch (err) {
    console.warn("mark draft published failed", err);
  }
}

function resetGeneratorForm() {
  if (aiConvertInProgress) return;
  renderManualPublishChecks(null);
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
  setVal("breakingOrder", "");
  setEventTimeInputValue("");
  setVal("lastDate", "");
  setSmallBoxSlotFormValue("");
  const breaking = document.getElementById("breaking");
  if (breaking) breaking.checked = false;
  setDeleteButtonVisible(false);
  const frame = document.getElementById("previewFrame");
  if (frame) frame.srcdoc = "";
  setPageUrlLocked(false);
  updateSlugPreview();
  syncAiConvertButton();
  setCategoryTagsFromString("");
  applyBadgesToForm([]);
  clearRecruitmentContextSelectors();
  updateEditorStats();
  updateBreakingOrderVisibility();
  syncSectionEditorFromData();
  syncSaveDraftButtonState();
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
    syncAiConvertButton();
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
  const pdfExtractForm = document.getElementById("pdfExtractForm");
  if (pdfExtractForm) {
    pdfExtractForm.addEventListener("submit", (e) => {
      e.preventDefault();
    });
  }
  setupPdfUploadUi();

  const dataTa = document.querySelector("#data");
  if (dataTa) {
    dataTa.addEventListener("input", () => {
      syncAiConvertButton();
      updateEditorStats();
      scheduleContentAnalysis();
    });
  }
  syncAiConvertButton();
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
  const breaking = document.getElementById("breaking");
  if (breaking) {
    breaking.addEventListener("change", updateBreakingOrderVisibility);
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
  updateBreakingOrderVisibility();
  const smallBoxSlot = document.getElementById("smallBoxSlot");
  if (smallBoxSlot) {
    smallBoxSlot.addEventListener("change", updateSmallBoxSlotHint);
  }
  await loadSmallBoxSlotOccupancy();
  setupCategoryTagInput();
  setupBadgeCheckboxes();
  await initRecruitmentContextSelector();
  setSaveState("idle");

  if (slug) {
    await loadPageFromURL();
  } else if (initPdfDraftFromUrl()) {
    /* pdf draft loaded */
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

function setEditorActionsBusy(busy) {
  const ids = ["savePageBtn", "aiConvertBtn", "previewBtn", "saveDraftBtn"];
  ids.forEach((id) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.disabled = !!busy;
  });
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
  if (selectId === "structuredState" && normalized === "all india") {
    normalized = "central";
  }
  if (selectId === "structuredDepartment" && normalized === "defence") {
    normalized = "army";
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

function titleFromPdfName(name) {
  return String(name || "")
    .replace(/\.pdf$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function initPdfDraftFromUrl() {
  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get("fromPdf") !== "1") return false;

  const pdfName = urlParams.get("pdfName") || "";
  const pdfUrl = urlParams.get("pdfUrl") || "";
  const titleEl = document.getElementById("title");
  if (titleEl && !titleEl.value.trim() && pdfName) {
    titleEl.value = titleFromPdfName(pdfName);
    updateSlugPreview();
  }

  let banner = document.getElementById("generatorPdfDraftBanner");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "generatorPdfDraftBanner";
    banner.className = "generator-pdf-draft-banner";
    const host = document.querySelector(".generator-hero") || document.querySelector(".main-container");
    if (host) host.insertAdjacentElement("afterend", banner);
  }
  if (!banner) return true;

  const safeUrl = pdfUrl && /^https?:\/\//i.test(pdfUrl) ? pdfUrl : "";
  const nameEsc = pdfName.replace(/</g, "&lt;");
  banner.innerHTML = `
    <div class="generator-pdf-draft-banner__copy">
      <strong>PDF draft</strong>
      <span>${pdfName ? `From: ${nameEsc}` : "Open this PDF in generator"} — set section & last date, then extract or paste content.</span>
    </div>
    <div class="generator-pdf-draft-banner__actions">
      ${safeUrl ? `<a class="header-action-btn" href="${safeUrl}" target="_blank" rel="noopener">Download PDF</a>` : ""}
    </div>
  `;
  return true;
}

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

async function loadPageFromURL(){

  const params = new URLSearchParams(window.location.search);
  const slug = params.get("slug");

  if(!slug) return;

  try{
    const data = await safeFetch("/api/admin/pages/" + encodeURIComponent(slug));

    if (!data.ok || !data.body || !data.body.success || !data.body.data) return;

    const page = data.body.data;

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

    document.getElementById("breaking").checked = !!page.breaking;
    document.getElementById("breakingOrder").value = page.breakingOrder || "";
    setEventTimeInputValue(page.eventTime || "");
    const lastDateInput = document.querySelector('input[name="lastDate"]');
    if (lastDateInput) lastDateInput.value = lastDateDdMmYyyyToIso(page.lastDate);
    setSmallBoxSlotFormValue(page.smallBoxSlot != null ? page.smallBoxSlot : "");
    applyBadgesToForm(page.badges);

    setDeleteButtonVisible(true);
    setPageUrlLocked(true);
    updateSlugPreview();
    syncAiConvertButton();
    updateBreakingOrderVisibility();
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
    document.getElementById("breaking").checked = !!page.breaking;
    document.getElementById("breakingOrder").value = page.breakingOrder || "";
    setEventTimeInputValue(page.eventTime || "");
    const lastDateInputEdit = document.querySelector('input[name="lastDate"]');
    if (lastDateInputEdit) lastDateInputEdit.value = lastDateDdMmYyyyToIso(page.lastDate);
    setSmallBoxSlotFormValue(page.smallBoxSlot != null ? page.smallBoxSlot : "");
    applyBadgesToForm(page.badges);
    setDeleteButtonVisible(true);
    setPageUrlLocked(true);
    setGeneratorDraftId("");
    syncAiConvertButton();
    updateBreakingOrderVisibility();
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
  const recovery = (info && info.data && info.data.recovery) || {};
  return (
    `${escapeAttr(String((info && info.message) || "The page was saved but its HTML file was not written."))}` +
    `<br>Status: <code>GET ${escapeAttr(recovery.statusUrl || "")}</code>` +
    `<br>Recovery (rewrites the file from the saved page, does not publish again): <code>POST ${escapeAttr(recovery.recoverUrl || "")}</code> with <code>{"confirm": true}</code>`
  );
}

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
  const breakingOrderRaw = document.getElementById("breakingOrder").value;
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
    breaking: document.getElementById("breaking").checked,
    breakingOrder: breakingOrderRaw === "" ? 0 : Number(breakingOrderRaw) || 0,
    eventTime: eventTimeRaw || null,
    lastDate: lastDateInput || null,
    badges: collectBadgesFromForm(),
    id: document.getElementById("pageId").value.trim(),
    oldSlug: document.getElementById("oldSlug").value.trim(),
    ...buildGeneratorDraftIdPayloadField(getGeneratorDraftId()),
    ...collectRecruitmentContextForDraftSave()
  };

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
  const aiBtn = document.getElementById("aiConvertBtn");
  const previewBtn = document.getElementById("previewBtn");
  generatorSaveInFlight = true;
  setSaveState("saving");
  if (btn) {
    btn.disabled = true;
    setActionBtnLabel(btn, "Saving…");
  }
  if (aiBtn) aiBtn.disabled = true;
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
      } else if (/^date_(conflict|review)_/.test(String(b.code || ""))) {
        reason = String(b.message || "").trim();
        setSaveState("error", "Date conflict — human review required");
        setGeneratorFeedback("error", "Manual Publish blocked — Date Conflict, Human Review Required", {
          detailsHtml: escapeAttr(reason || "Important Dates values disagree with the published page.")
        });
        fetchManualPublishChecks(String(document.getElementById("data")?.value || "").trim()).catch(() => {});
        document.getElementById("generatorPublishChecks")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      } else {
        reason = String(b.message || b.error || fetchRes.networkError || "").trim();
        setSaveState("error", reason || `Request failed (${fetchRes.status})`);
        const extra =
          b.generatorHref || b.existingSlug
            ? `<br><a href="${escapeAttr(
                b.generatorHref ||
                  `/generator?slug=${encodeURIComponent(b.existingSlug)}`
              )}">Open existing page</a>`
            : "";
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
      const alreadyMarked =
        dataRes &&
        dataRes.data &&
        dataRes.data.draftMarkedPublished === true;
      if (!alreadyMarked && !repairNeeded) {
        const newSlug = String(resolvedUrl).replace(/^\//, "").replace(/\.html$/i, "");
        await markGeneratorDraftPublishedOnServer(openDraftId, newSlug, resolvedId);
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
    if (savedTitle) document.getElementById("title").value = savedTitle;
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
    syncAiConvertButton();
  }
}

// ================= SUCCESS MESSAGE =================  
function showSuccess(url, status, publicTitle, opts = {}) {
  const tone = getStatusTone(status);
  const titleShown =
    String(publicTitle || document.getElementById("title")?.value || "").trim() || "(see published page)";
  const meta = window.__generatorDraftMeta || {};
  const recSelect = document.getElementById("draftRecruitmentId");
  const recruitmentName =
    meta.recruitmentTitle ||
    selectedOptionLabel(recSelect, "") ||
    titleShown;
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
      <a href="${url}" target="_blank" rel="noopener">Open Page</a>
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
        title: "Move page to trash",
        warnText: "This action cannot be undone",
        details: "Move this page to trash?"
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
      hint.textContent = "Rendered output (same pipeline as publish)";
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
      const checks = await fetchManualPublishChecks(editorText);
      if (checks && checks.applies && typeof checks.combinedText === "string") {
        payload.text = checks.combinedText;
        payload.mergeAlreadyApplied = true;
        sectionDiff = checks.sectionDiff || sectionDiff;
      }
    }

    try{

      const res = await fetch("/api/preview-page",{
        method:"POST",
        headers:{
          "Content-Type":"application/json",
        },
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


// ================= AI =================
/** Keep AI button always clickable: disabled buttons do not fire click — users saw "Convert with AI" dead. Use guards inside aiConvert(). */
function syncAiConvertButton() {
  const btn = document.getElementById("aiConvertBtn");
  const ta = document.querySelector("#data");
  if (!btn || !ta) return;
  if (aiConvertInProgress) {
    btn.disabled = true;
    return;
  }
  btn.disabled = false;
  const hasText = String(ta.value || "").trim().length > 0;
  btn.title = hasText ? "" : "Add content first (minimum 50 characters) before AI conversion.";
  btn.classList.toggle("ai-convert-needs-text", !hasText);
}

const AI_MIN_INPUT_LEN = 20;
const AI_REQUIRED_BEFORE_AI = 50;
const AI_ACCEPT_MIN_LEN = 50;

/**
 * Normalize section blocks (same logic as server finalize).
 * @param {string} aiResult — API / rule output
 * @param {string} [originalSource] — raw textarea before convert (for pattern detection)
 */
function ensureSections(aiResult, originalSource) {
  const src = String(originalSource ?? aiResult ?? "")
    .replace(/\{\{TEXT\}\}/gi, "")
    .replace(/\$\{text\}/gi, "")
    .trim();
  const ai = String(aiResult ?? "")
    .replace(/\{\{TEXT\}\}/gi, "")
    .replace(/\$\{text\}/gi, "")
    .trim();
  const u = typeof window !== "undefined" && window.__jobSectionUtil;
  if (u && typeof u.finalizeStructuredJobOutput === "function") {
    return u.finalizeStructuredJobOutput(ai, src);
  }
  const t = ai || src;
  if (!t) {
    return `[Section: Short Information]
—

[Section: Important Dates]
—

[Section: Application Fee]
—

[Section: Vacancy]
—

[Section: Important Links]
—

[Section: Important Questions]
—
`;
  }
  if (/\[Section:/i.test(t)) return t;
  const body = t.length ? t : "—";
  return `[Section: Short Information]
${body}
`;
}

/** Manual Publish checks: Important Dates conflicts + review-notes status, computed by the server. */
function renderManualPublishChecks(data) {
  const panel = document.getElementById("generatorPublishChecks");
  const body = document.getElementById("generatorPublishChecksBody");
  if (!panel || !body) return;
  const shown = Boolean(
    window.SSIDateConflicts &&
      data &&
      window.SSIDateConflicts.render(body, data, { onResolve: resolveGeneratorDateConflict, onSetFormDate: setGeneratorFormDate })
  );
  if (!shown) body.replaceChildren();
  panel.hidden = !shown;
}

function publishChecksFromServer(d) {
  if (!d) return null;
  return d.applies
    ? {
        available: true,
        conflicts: d.conflicts,
        equivalents: d.equivalents,
        labelUpdates: d.labelUpdates,
        gate: d.gate,
        editorMatchesSavedDraft: d.editorMatchesSavedDraft,
        reviewNotesStatus: d.reviewNotesStatus
      }
    : { reviewNotesStatus: d.reviewNotesStatus };
}

/** Combined content + date conflicts for the current editor text; null when not a saved draft. */
async function fetchManualPublishChecks(editorText) {
  const draftId = getGeneratorDraftId();
  if (draftId == null) return null;
  const res = await safeFetch(`/api/admin/generator-drafts/${encodeURIComponent(draftId)}/publish-preview`, {
    method: "POST",
    body: JSON.stringify({ text: editorText, lastDate: String(document.getElementById("lastDate")?.value || "").trim() })
  });
  if (!res.ok || !res.body || !res.body.success || !res.body.data) {
    renderManualPublishChecks({ available: false });
    return null;
  }
  renderManualPublishChecks(publishChecksFromServer(res.body.data));
  return res.body.data;
}

/** Reviewer-chosen value for a hidden form date (only Last Date); re-runs the publish checks. */
async function setGeneratorFormDate(field, iso) {
  if (field !== "lastDate") return "Only Last Date can be set here.";
  const input = document.getElementById("lastDate");
  if (!input) return "Last Date field not found.";
  input.value = iso || "";
  await fetchManualPublishChecks(String(document.getElementById("data")?.value || "").trim());
  return null;
}

/** @returns {Promise<string|null>} error text, or null when recorded */
async function resolveGeneratorDateConflict(decision) {
  const draftId = getGeneratorDraftId();
  if (draftId == null) return "Open the saved draft first.";
  const res = await safeFetch(`/api/admin/generator-drafts/${encodeURIComponent(draftId)}/date-conflicts/resolve`, {
    method: "POST",
    body: JSON.stringify(decision)
  });
  if (!res.ok || !res.body || !res.body.success) {
    return (res.body && res.body.message) || res.networkError || `Request failed (${res.status})`;
  }
  window.AdminUI?.toastSuccess?.(res.body.data.unchanged ? "Decision was already recorded" : "Date conflict decision recorded");
  updatePreview();
  return null;
}

async function aiConvert() {
  console.log("[AI] aiConvert() invoked");
  const ta = document.getElementById("data");
  const rawText = ta ? ta.value : "";
  const payloadText = String(rawText)
    .replace(/\{\{TEXT\}\}/gi, "")
    .replace(/\$\{text\}/gi, "")
    .trim();

  console.log("[AI] BEFORE length:", payloadText.length);

  if (!payloadText || payloadText.length < AI_REQUIRED_BEFORE_AI) {
    console.error("❌ Empty/weak text before AI — length:", payloadText.length);
    setGeneratorFeedback("error", "AI conversion blocked", {
      detailsHtml: payloadText
        ? "Add at least 50 characters in Page Content before AI conversion."
        : "Extract or paste PDF text first."
    });
    return;
  }

  const prompt = `
You are a highly accurate job data extraction engine.

GOAL:
Extract ALL real information from RAW TEXT and fill structured sections completely.

----------------------------------------

CRITICAL RULES:

1. DO NOT leave "—" if ANY related data exists
2. SEARCH entire text deeply before marking "—"
3. EXTRACT even if data is scattered
4. DO NOT summarize — extract exact values
5. DO NOT generate fake data

----------------------------------------

EXTRACTION LOGIC:

- Advertisement No → find patterns like "Advt", "Advertisement No"
- Qualification → find education lines
- Age Limit → find numbers with years
- Dates → find all date patterns (dd/mm/yyyy, words, etc.)
- Vacancy → find numbers + categories
- Selection → find steps like exam, test, interview
- Links → find URLs

----------------------------------------

OUTPUT FORMAT (STRICT):

[Section: Short Information]
<brief real summary>

[Section: Eligibility]
Qualification: <must extract>
Age Limit: <must extract>
State: <must extract if mentioned>

[Section: Important Dates]
Notification Date : <extract>
Application Start Date : <extract>
Last Date : <extract>
Exam Date : <extract>

[Section: Selection Process]
<extract steps line by line>

[Section: Vacancy]
<extract real numbers and categories>

[Section: Important Links]
<extract real URLs>

[Section: Important Questions]
<extract if present>

----------------------------------------

STRICT:

- If data exists anywhere → MUST extract it
- Only use "—" when truly absent
- Read entire text before output

----------------------------------------

RAW TEXT:
"""
${payloadText}
"""
`;
  console.log("🔥 FINAL PROMPT PREVIEW:", prompt.slice(0, 300));
  console.log("[AI] SENT length:", payloadText.length);

  const prev = payloadText;
  const aiBtn = document.getElementById("aiConvertBtn");

  aiConvertInProgress = true;
  setEditorActionsBusy(true);
  if (aiBtn) setActionBtnLabel(aiBtn, "Converting...");
  emitGeneratorEvent("generator:ai-start", { inputLength: payloadText.length });
  try {
    const body = JSON.stringify({
      text: payloadText,
      content: payloadText
    });
    console.log("[AI] POST /api/ai-parse keys: text+content same length:", payloadText.length);

    const res = await fetch("/api/ai-parse", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body
    });

    if (!res.ok) {
      const errBody = await res.text();
      console.error("[AI] HTTP error:", res.status, errBody);
      emitGeneratorEvent("generator:ai-error", { status: res.status, message: `AI conversion failed (${res.status})` });
      setGeneratorFeedback("error", "AI conversion failed");
      return;
    }

    const data = await res.json();
    let aiOut =
      data && typeof data.result === "string" ? data.result.trim() : data && typeof data.text === "string"
        ? data.text.trim()
        : "";

    console.log("[AI] RESPONSE length:", aiOut.length);
    if (data && typeof data === "object") {
      console.log("[AI] response keys:", Object.keys(data));
    }

    if (/^(Input too short|No usable data found)$/i.test(String(aiOut || "").trim())) {
      aiOut = "";
    }

    const next = ensureSections(aiOut || "", prev);

    ta.value = safeSet(ta, next);
    syncSectionEditorFromData();
    if (!aiOut || aiOut.length <= AI_ACCEPT_MIN_LEN) {
      console.warn("[AI] Weak or empty API text — structured sections merged from input");
    }
    console.log("[AI] FINAL length:", String(ta.value || "").trim().length);
    emitGeneratorEvent("generator:ai-success", { payload: data });
    syncAiConvertButton();
    updateEditorStats();
  } catch (err) {
    console.error("[AI] error:", err);
    emitGeneratorEvent("generator:ai-error", { networkError: true, message: err && err.message ? err.message : "" });
    setGeneratorFeedback("error", "AI conversion failed");
  } finally {
    aiConvertInProgress = false;
    if (aiBtn) {
      restoreActionBtnLabels(aiBtn);
    }
    setEditorActionsBusy(false);
    syncAiConvertButton();
  }
}

window.aiConvert = aiConvert;

// ================= PDF =================
// Open app via nginx (e.g. http://localhost:8080/generator) so POST /api/... goes through proxy — not :3000 directly.
// PDF extract is POST-only (multipart). Do not open this URL in a browser tab — GET is not defined (404 is normal).
// Backend: app.use("/api/admin", file.routes) + POST "/pdf/extract" → full path must be /api/admin/pdf/extract
const PDF_EXTRACT_URL = "/api/admin/pdf/extract";

function setPdfUploadStatus(message, isError = false) {
  const status = document.getElementById("pdfUploadStatus");
  if (!status) return;
  status.textContent = String(message || "").trim();
  status.classList.toggle("is-error", Boolean(isError));
}

function formatPdfFileSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function updatePdfSelectedFileName(file) {
  const nameEl = document.getElementById("pdfSelectedName");
  const sizeEl = document.getElementById("pdfFileSize");
  const bar = document.getElementById("pdfExtractBar");
  if (bar) bar.classList.toggle("pdf-extract-bar--has-file", Boolean(file));
  if (!nameEl) return;
  if (!file) {
    nameEl.textContent = "No file selected";
    if (sizeEl) sizeEl.textContent = "—";
    return;
  }
  nameEl.textContent = file.name;
  nameEl.title = file.name;
  if (sizeEl) sizeEl.textContent = formatPdfFileSize(file.size);
}

function setupPdfUploadUi() {
  const input = document.getElementById("pdfFile");
  const zone = document.getElementById("pdfDropZone");
  const bar = document.getElementById("pdfExtractBar");
  if (!input || !zone) return;

  const setDragActive = (on) => {
    zone.classList.toggle("drag-active", on);
    bar?.classList.toggle("drag-active", on);
  };

  input.addEventListener("change", () => {
    const picked = input.files && input.files[0] ? input.files[0] : null;
    updatePdfSelectedFileName(picked);
    setPdfUploadStatus("");
    emitGeneratorEvent("generator:pdf-selected", { file: picked });
  });

  const bindDrag = (el) => {
    if (!el) return;
    ["dragenter", "dragover"].forEach((evt) => {
      el.addEventListener(evt, (e) => {
        e.preventDefault();
        setDragActive(true);
      });
    });
    ["dragleave", "drop"].forEach((evt) => {
      el.addEventListener(evt, (e) => {
        e.preventDefault();
        setDragActive(false);
      });
    });
    el.addEventListener("drop", (e) => {
      const dt = e.dataTransfer;
      if (!dt || !dt.files || !dt.files.length) return;
      const file = dt.files[0];
      if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
        setPdfUploadStatus("PDF only", true);
        return;
      }
      input.files = dt.files;
      updatePdfSelectedFileName(file);
      setPdfUploadStatus("Ready to extract");
      emitGeneratorEvent("generator:pdf-selected", { file });
    });
  };

  bindDrag(zone);
  bindDrag(bar);
}

async function extractPDF() {
  const file = document.getElementById("pdfFile").files[0];
  const uploadBtn = document.getElementById("pdfUploadBtn");
  if (!file) {
    setGeneratorFeedback("error", "PDF extract failed", { detailsHtml: "Choose a PDF first." });
    setPdfUploadStatus("Choose PDF first", true);
    return;
  }

  const runExtract = async () => {
  const formData = new FormData();
  formData.append("pdf", file);

  console.info("Uploading PDF, size:", file.size);
  setPdfUploadStatus("Extracting…");
  if (uploadBtn) uploadBtn.disabled = true;
  emitGeneratorEvent("generator:extract-start", { fileName: file.name, fileSizeBytes: file.size });

  try {
    const hdrs = {};
    if (typeof window.getAdminCsrfToken === "function") {
      hdrs["X-CSRF-Token"] = await window.getAdminCsrfToken();
    }
    const res = await fetch(PDF_EXTRACT_URL, {
      method: "POST",
      credentials: "include",
      body: formData,
      headers: hdrs
    });

    const contentType = res.headers.get("content-type") || "";
    const raw = await res.text();
    let data = {};
    const looksJson = contentType.includes("application/json");
    const rawTrim = raw ? raw.trim() : "";
    if (rawTrim.startsWith("{") || (looksJson && raw)) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = {};
      }
    }

    const backendMsg = [data.error, data.message].find((s) => typeof s === "string" && s.trim());
    const failureDetail = {
      status: res.status,
      message: backendMsg || "",
      contentType,
      fileName: file.name,
      fileSizeBytes: file.size
    };

    if (res.status === 413) {
      emitGeneratorEvent("generator:extract-error", failureDetail);
      setGeneratorFeedback("error", "PDF upload blocked", {
        detailsHtml: backendMsg || "Upload blocked by server/proxy size limit"
      });
      setPdfUploadStatus(backendMsg || "Upload blocked by size limit", true);
      return;
    }

    if (res.status === 401) {
      emitGeneratorEvent("generator:extract-error", failureDetail);
      setGeneratorFeedback("error", "Login required", {
        detailsHtml: "Please login at /login and reopen the generator (session/cookie missing)."
      });
      setPdfUploadStatus("Login required", true);
      return;
    }

    const rawExtract =
      typeof data.text === "string"
        ? data.text
        : typeof data.result === "string"
          ? data.result
          : typeof data.data === "string"
            ? data.data
            : "";
    const text = String(rawExtract || "").trim();
    if (!res.ok || !text) {
      emitGeneratorEvent("generator:extract-error", failureDetail);
      if (backendMsg) {
        setGeneratorFeedback("error", "PDF extract failed", { detailsHtml: backendMsg });
        setPdfUploadStatus(backendMsg, true);
        return;
      }
      if (!looksJson && res.status === 413) {
        setGeneratorFeedback("error", "PDF upload blocked", {
          detailsHtml: "Upload blocked by server/proxy size limit"
        });
        setPdfUploadStatus("Upload blocked by size limit", true);
        return;
      }
      setGeneratorFeedback("error", "PDF extract failed", {
        detailsHtml: looksJson
          ? "No readable text found. Please try another PDF."
          : "Server returned a non-JSON response — status " + res.status
      });
      setPdfUploadStatus("Extraction failed", true);
      return;
    }

    const dataEl = document.getElementById("data");
    if (dataEl && text) {
      setDataFromServer(dataEl, text);
    } else if (!text) {
      console.error("[PDF extract] No text in response — keys:", Object.keys(data));
    }
    console.log("[PDF extract] assigned to #data, length:", dataEl ? String(dataEl.value || "").length : 0);
    syncAiConvertButton();
    setPdfUploadStatus("Extracted ✓");
    if (data.extractionNote) {
      console.info("[PDF extract]", data.extractionNote);
    }
    emitGeneratorEvent("generator:extract-success", {
      text,
      extractionNote: data.extractionNote || "",
      fileName: file.name,
      fileSizeBytes: file.size
    });
    document.getElementById("data")?.scrollIntoView({ behavior: "smooth", block: "center" });
    window.AdminUI?.toastSuccess?.("PDF text added to editor");
  } catch (e) {
    console.error(e);
    emitGeneratorEvent("generator:extract-error", {
      networkError: true,
      message: e && e.message ? e.message : "",
      fileName: file.name,
      fileSizeBytes: file.size
    });
    setGeneratorFeedback("error", "Network error", {
      detailsHtml: "Network error. Please try again."
    });
    setPdfUploadStatus("Network error", true);
  } finally {
    if (uploadBtn) uploadBtn.disabled = false;
  }
  };

  if (window.AdminUI && window.AdminUI.withLoading && uploadBtn) {
    await window.AdminUI.withLoading(uploadBtn, runExtract, "Extracting…");
  } else {
    await runExtract();
  }
}

/* CSP: wire action bar + PDF button without inline handlers */
document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("previewBtn")?.addEventListener("click", () => updatePreview());
  document.getElementById("aiConvertBtn")?.addEventListener("click", () => aiConvert());
  document.getElementById("savePageBtn")?.addEventListener("click", () => generatePage());
  document.getElementById("pdfUploadBtn")?.addEventListener("click", () => extractPDF());
});
