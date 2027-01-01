/**
 * Generator parked drafts — collapsible sidebar + generator page bar.
 */
(function () {
  if (window.__generatorDraftsMounted) return;
  window.__generatorDraftsMounted = true;

  const MAX_LABEL = 20;
  let openSidebarSection = null;
  let openBarSection = "all";
  let barListFilters = { type: "all", mode: "all", draftId: "", recruitmentId: "" };
  let barDraftCache = { drafts: [], published: [] };

  const SIDEBAR_PANEL_HTML = `
  <div class="sidebar-drafts" id="sidebarGeneratorDrafts" aria-label="Generator parked drafts">
    <div class="sidebar-drafts__head">
      <span class="sidebar-drafts__title">Parked drafts</span>
      <span class="sidebar-drafts__count" id="sidebarDraftCount">Total 0</span>
      <span class="sidebar-drafts__capacity" id="sidebarDraftCapacity" title="Unpublished draft capacity">0 / 20</span>
    </div>
    <p class="sidebar-drafts__error" id="sidebarDraftsError" hidden></p>
    <div class="sidebar-drafts__section" data-draft-section="draft">
      <button type="button" class="sidebar-drafts__toggle" data-draft-toggle="draft" aria-expanded="false">
        <span class="sidebar-drafts__toggle-label">Unpublished</span>
        <span class="sidebar-drafts__badge" id="sidebarDraftBadgeDraft">0</span>
        <span class="sidebar-drafts__chevron" aria-hidden="true">▾</span>
      </button>
      <div class="sidebar-drafts__body" id="sidebarDraftBodyDraft" hidden>
        <ul class="sidebar-drafts__list" id="sidebarDraftListDraft" role="list"></ul>
        <p class="sidebar-drafts__section-empty" id="sidebarDraftEmptyDraft" hidden>No unpublished drafts.</p>
      </div>
    </div>
    <div class="sidebar-drafts__section sidebar-drafts__section--published" data-draft-section="published">
      <button type="button" class="sidebar-drafts__toggle" data-draft-toggle="published" aria-expanded="false">
        <span class="sidebar-drafts__toggle-label">Published</span>
        <span class="sidebar-drafts__badge is-muted" id="sidebarDraftBadgePublished">0</span>
        <span class="sidebar-drafts__chevron" aria-hidden="true">▾</span>
      </button>
      <div class="sidebar-drafts__body" id="sidebarDraftBodyPublished" hidden>
        <ul class="sidebar-drafts__list" id="sidebarDraftListPublished" role="list"></ul>
        <p class="sidebar-drafts__section-empty" id="sidebarDraftEmptyPublished" hidden>No published-from-draft pages yet.</p>
      </div>
    </div>
    <p class="sidebar-drafts__empty" id="sidebarDraftsEmpty">No parked drafts yet. Use <strong>Save draft</strong> in the generator.</p>
  </div>`;

  function el(id) {
    return document.getElementById(id);
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatWhen(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function isDraftsHash() {
    return String(window.location.hash || "").toLowerCase() === "#drafts";
  }

  function truncate(s, n) {
    const t = String(s || "").trim();
    if (t.length <= n) return t;
    return `${t.slice(0, n - 1)}…`;
  }

  function isGeneratorPage() {
    return /\/generator/i.test(String(window.location.pathname || ""));
  }

  function buildDraftLink(row, mode) {
    if (mode === "published") {
      const page = publishedPageOf(row);
      return page && page.state === "live"
        ? `/${encodeURIComponent(String(page.slug || "").replace(/^\/+/, ""))}`
        : "/";
    }
    return generatorHref(row);
  }

  /** Draft Review on the Generator, with this draft and its recruitment. Never Template Builder. */
  function reviewHref(row) {
    const id = encodeURIComponent(row.id);
    const rid = Number(row.recruitmentId);
    const recruitment = Number.isInteger(rid) && rid > 0 ? `&recruitmentId=${encodeURIComponent(rid)}` : "";
    const reviewNum = Number(row && row.reviewId);
    const review = Number.isInteger(reviewNum) && reviewNum > 0 ? `&reviewId=${encodeURIComponent(reviewNum)}` : "";
    return `/generator?draftId=${id}${recruitment}&review=draft${review}`;
  }

  /** The same draft in the Generator — formatting, preview and Manual Publish. */
  function generatorHref(row) {
    const supplied = String((row && row.generatorHref) || "");
    if (/^\/generator\?draftId=\d+(?:&reviewId=[1-9]\d{0,11})?$/.test(supplied)) return supplied;
    const reviewNum = Number(row && row.reviewId);
    const review = Number.isInteger(reviewNum) && reviewNum > 0 ? `&reviewId=${encodeURIComponent(reviewNum)}` : "";
    return `/generator?draftId=${encodeURIComponent(row.id)}${review}`;
  }

  /** Published review record: the same Generator Draft Review, not the full draft list. */
  function draftReviewRecordHref(row) {
    return reviewHref(row);
  }

  function ensureSidebarPanel() {
    if (el("sidebarGeneratorDrafts")) return true;

    const generatorLink =
      document.querySelector('#sidebar a[href="/generator"]') ||
      document.querySelector('#sidebar a[data-nav-path="/generator"]');
    const nav = document.querySelector("#sidebar .sidebar-nav") || document.getElementById("sidebar");
    if (!nav) return false;

    const wrap = document.createElement("div");
    wrap.innerHTML = SIDEBAR_PANEL_HTML.trim();
    const panel = wrap.firstElementChild;
    if (!panel) return false;

    if (generatorLink) {
      generatorLink.insertAdjacentElement("afterend", panel);
    } else {
      nav.appendChild(panel);
    }
    bindSidebarAccordion(panel);
    return true;
  }

  function ensureGeneratorBar() {
    if (!isGeneratorPage()) return null;
    let bar = el("generatorDraftsBar");
    if (bar) return bar;

    const host =
      document.getElementById("drafts") ||
      document.querySelector(".generator-hero") ||
      document.querySelector(".admin-workflow-banner") ||
      document.querySelector(".main-container");
    if (!host) return null;

    bar = document.createElement("aside");
    bar.id = "generatorDraftsBar";
    bar.className = "generator-drafts-bar";
    bar.hidden = true;
    bar.setAttribute("aria-label", "Saved Draft Management");
    bar.innerHTML = `
      <div class="generator-drafts-workspace">
      <div class="generator-drafts-bar__head generator-drafts-bar__head--static">
        <div class="generator-drafts-bar__heading">
          <strong class="generator-drafts-bar__title">Saved drafts</strong>
          <p class="generator-drafts-bar__description">Find a saved recruitment draft, check its status, and open it in the Generator for preview and Manual Publish.</p>
        </div>
        <span class="generator-drafts-bar__count" id="generatorDraftsBarTotal">0 total</span>
        <span class="generator-drafts-bar__capacity" id="generatorDraftsBarCapacity" title="Unpublished drafts that can be kept at one time">0 of 20 unpublished slots used</span>
      </div>
      <div class="generator-drafts-bar__panel" id="generatorDraftsBarPanel">
        <div class="generator-drafts-bar__toolbar ws-toolbar">
          <div class="generator-drafts-bar__filters" role="tablist" aria-label="Publication status">
            <button type="button" class="generator-drafts-bar__filter is-active" data-draft-filter="all" aria-selected="true">All</button>
            <button type="button" class="generator-drafts-bar__filter" data-draft-filter="draft" aria-selected="false">
              Not published <span class="generator-drafts-bar__badge" id="generatorDraftsBarBadgeDraft">0</span>
            </button>
            <button type="button" class="generator-drafts-bar__filter" data-draft-filter="published" aria-selected="false">
              Published <span class="generator-drafts-bar__badge is-muted" id="generatorDraftsBarBadgePublished">0</span>
            </button>
          </div>
          <div class="generator-drafts-bar__filter-grid">
            <label class="generator-drafts-bar__field">
              <span>Draft type</span>
              <select id="generatorDraftsTypeFilter" data-draft-type-filter>
                <option value="all">All Types</option>
                <option value="recruitment">Recruitment</option>
              </select>
            </label>
            <label class="generator-drafts-bar__field">
              <span>Creation mode</span>
              <select id="generatorDraftsModeFilter" data-draft-mode-filter title="Manual and Automatic match the stored creation method only. AI Generated and Unknown / Legacy stay in All Modes.">
                <option value="all">All Modes</option>
                <option value="manual">Manual</option>
                <option value="automatic">Automatic</option>
              </select>
            </label>
            <label class="generator-drafts-bar__field">
              <span>Draft ID</span>
              <input id="generatorDraftsIdSearch" type="search" inputmode="numeric" autocomplete="off" spellcheck="false" placeholder="Exact ID" data-draft-search="id" aria-label="Draft ID">
            </label>
            <label class="generator-drafts-bar__field">
              <span>Recruitment ID</span>
              <input id="generatorDraftsRecruitmentSearch" type="search" inputmode="numeric" autocomplete="off" spellcheck="false" placeholder="Exact ID" data-draft-search="recruitment" aria-label="Recruitment ID">
            </label>
            <button type="button" class="generator-drafts-bar__clear" id="generatorDraftsClearFilters">Clear filters</button>
          </div>
          <p class="generator-drafts-bar__shown" id="generatorDraftsBarShown" aria-live="polite"></p>
        </div>
        <div class="generator-drafts-bar__table-wrap">
          <table class="generator-drafts-bar__table">
            <thead>
              <tr>
                <th scope="col">Draft ID</th>
                <th scope="col">Draft Type</th>
                <th scope="col">Source / Recruitment ID</th>
                <th scope="col">Creation Mode</th>
                <th scope="col">Title</th>
                <th scope="col">Publication Status</th>
                <th scope="col">Updated</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody id="generatorDraftsBarTableBody"></tbody>
          </table>
        </div>
        <div class="generator-drafts-bar__section-empty admin-empty-state" id="generatorDraftsBarEmpty">Loading saved drafts…</div>
      </div>
      </div>`;

    if (host.classList.contains("main-container")) {
      host.insertBefore(bar, host.firstChild);
    } else {
      host.insertAdjacentElement("afterend", bar);
    }
    bindBarCollapse(bar);
    bindBarFilters(bar);
    return bar;
  }

  function setBarListOpen(bar, open) {
    if (!bar) return;
    const panel = el("generatorDraftsBarPanel");
    const toggle = el("generatorDraftsBarCollapse");
    if (panel) panel.hidden = !open;
    if (toggle) toggle.setAttribute("aria-expanded", open ? "true" : "false");
    bar.classList.toggle("is-list-open", Boolean(open));
  }

  function bindBarCollapse(bar) {
    if (!bar || bar.dataset.collapseBound === "1") return;
    bar.dataset.collapseBound = "1";
    const toggle = el("generatorDraftsBarCollapse");
    if (!toggle) return;
    /* /generator#drafts opens the list immediately; other hashes stay closed until click. */
    setBarListOpen(bar, isDraftsHash());
    toggle.addEventListener("click", (e) => {
      e.preventDefault();
      const open = toggle.getAttribute("aria-expanded") !== "true";
      setBarListOpen(bar, open);
    });
  }

  function setSectionOpen(root, section, open, prefix) {
    const isSidebar = prefix === "sidebar";
    const bodyId =
      section === "draft"
        ? isSidebar
          ? "sidebarDraftBodyDraft"
          : "generatorDraftsBarBodyDraft"
        : isSidebar
          ? "sidebarDraftBodyPublished"
          : "generatorDraftsBarBodyPublished";
    const body = el(bodyId);
    const toggle = root.querySelector(`[data-draft-toggle="${section}"]`);
    const wrap = root.querySelector(`[data-draft-section="${section}"]`);

    if (body) body.hidden = !open;
    if (toggle) toggle.setAttribute("aria-expanded", open ? "true" : "false");
    if (wrap) wrap.classList.toggle("is-open", open);
  }

  function closeAllSections(root, prefix) {
    ["draft", "published"].forEach((section) => setSectionOpen(root, section, false, prefix));
    if (prefix === "sidebar") openSidebarSection = null;
    else openBarSection = null;
  }

  function toggleSection(root, section, prefix) {
    const current = prefix === "sidebar" ? openSidebarSection : openBarSection;
    const willOpen = current !== section;
    closeAllSections(root, prefix);
    if (willOpen) {
      setSectionOpen(root, section, true, prefix);
      if (prefix === "sidebar") openSidebarSection = section;
      else openBarSection = section;
    }
  }

  function bindSidebarAccordion(panel) {
    if (!panel || panel.dataset.accordionBound === "1") return;
    panel.dataset.accordionBound = "1";
    panel.querySelectorAll("[data-draft-toggle]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleSection(panel, btn.getAttribute("data-draft-toggle"), "sidebar");
      });
    });
  }

  function statusFilter() {
    return openBarSection === "draft" || openBarSection === "published" ? openBarSection : "all";
  }

  function barFiltersActive() {
    return statusFilter() !== "all" || barListFilters.type !== "all" || barListFilters.mode !== "all" || Boolean(String(barListFilters.draftId || "").trim()) || Boolean(String(barListFilters.recruitmentId || "").trim());
  }

  function currentBarFilters() {
    return {
      status: statusFilter(),
      type: barListFilters.type || "all",
      mode: barListFilters.mode || "all",
      draftId: String(barListFilters.draftId || "").trim(),
      recruitmentId: String(barListFilters.recruitmentId || "").trim()
    };
  }

  /** Recruitment when a recruitment id is stored; otherwise a general page. Never invents an id. */
  function draftTypeKey(row) {
    return row && row.recruitmentId != null ? "recruitment" : "standalone";
  }

  /** General Page drafts are managed under General Pages → Drafts, not /generator#drafts. */
  function recruitmentDraftRows(rows) {
    return (Array.isArray(rows) ? rows : []).filter((row) => draftTypeKey(row) === "recruitment");
  }

  /**
   * Manual / Automatic only when the server stored that creation method.
   * ai_generated and unknown stay unclassified — they are not guessed into either mode.
   */
  function creationModeKey(row) {
    const method = row && row.creation && typeof row.creation === "object" ? row.creation.method : "";
    if (method === "manual") return "manual";
    if (method === "automated") return "automatic";
    return "unclassified";
  }

  function draftRowMatches(row, listMode, filters) {
    const f = filters || {};
    const status = f.status || "all";
    if (status === "draft" && listMode !== "draft") return false;
    if (status === "published" && listMode !== "published") return false;
    const type = f.type || "all";
    if (type !== "all" && draftTypeKey(row) !== type) return false;
    const mode = f.mode || "all";
    if (mode !== "all" && creationModeKey(row) !== mode) return false;
    const draftId = String(f.draftId != null ? f.draftId : "").trim();
    if (draftId && String(row && row.id != null ? row.id : "") !== draftId) return false;
    const recruitmentId = String(f.recruitmentId != null ? f.recruitmentId : "").trim();
    if (recruitmentId && String(row && row.recruitmentId != null ? row.recruitmentId : "") !== recruitmentId) return false;
    return true;
  }

  function syncBarFilterControls() {
    const bar = el("generatorDraftsBar");
    if (!bar) return;
    const status = statusFilter();
    bar.querySelectorAll("[data-draft-filter]").forEach((elBtn) => {
      const active = elBtn.getAttribute("data-draft-filter") === status;
      elBtn.classList.toggle("is-active", active);
      elBtn.setAttribute("aria-selected", active ? "true" : "false");
    });
    const type = el("generatorDraftsTypeFilter");
    if (type) type.value = barListFilters.type || "all";
    const mode = el("generatorDraftsModeFilter");
    if (mode) mode.value = barListFilters.mode || "all";
    const draftId = el("generatorDraftsIdSearch");
    if (draftId && draftId.value !== barListFilters.draftId) draftId.value = barListFilters.draftId;
    const recruitmentId = el("generatorDraftsRecruitmentSearch");
    if (recruitmentId && recruitmentId.value !== barListFilters.recruitmentId) recruitmentId.value = barListFilters.recruitmentId;
    const clear = el("generatorDraftsClearFilters");
    if (clear) clear.disabled = !barFiltersActive();
  }

  function resetBarListFilters() {
    openBarSection = "all";
    barListFilters = { type: "all", mode: "all", draftId: "", recruitmentId: "" };
    syncBarFilterControls();
    renderBarTable(barDraftCache.drafts, barDraftCache.published);
  }

  function bindBarFilters(bar) {
    if (!bar || bar.dataset.filtersBound === "1") return;
    bar.dataset.filtersBound = "1";
    bar.querySelectorAll("[data-draft-filter]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        openBarSection = btn.getAttribute("data-draft-filter") || "all";
        syncBarFilterControls();
        renderBarTable(barDraftCache.drafts, barDraftCache.published);
      });
    });
    const type = el("generatorDraftsTypeFilter");
    if (type) {
      type.addEventListener("change", () => {
        barListFilters.type = type.value || "all";
        syncBarFilterControls();
        renderBarTable(barDraftCache.drafts, barDraftCache.published);
      });
    }
    const mode = el("generatorDraftsModeFilter");
    if (mode) {
      mode.addEventListener("change", () => {
        barListFilters.mode = mode.value || "all";
        syncBarFilterControls();
        renderBarTable(barDraftCache.drafts, barDraftCache.published);
      });
    }
    const draftId = el("generatorDraftsIdSearch");
    if (draftId) {
      draftId.addEventListener("input", () => {
        barListFilters.draftId = draftId.value;
        syncBarFilterControls();
        renderBarTable(barDraftCache.drafts, barDraftCache.published);
      });
    }
    const recruitmentId = el("generatorDraftsRecruitmentSearch");
    if (recruitmentId) {
      recruitmentId.addEventListener("input", () => {
        barListFilters.recruitmentId = recruitmentId.value;
        syncBarFilterControls();
        renderBarTable(barDraftCache.drafts, barDraftCache.published);
      });
    }
    const clear = el("generatorDraftsClearFilters");
    if (clear) {
      clear.addEventListener("click", (e) => {
        e.preventDefault();
        resetBarListFilters();
      });
    }
  }

  function bindBarAccordion(bar) {
    // Legacy accordion removed — filters replace toggles.
    bindBarFilters(bar);
  }

  /** Server-checked page of a published draft: live / trash / missing / unknown. */
  function publishedPageOf(row) {
    const page = row && row.publishedPage;
    return page && page.state ? page : null;
  }

  /** Workflow recorded on the draft by the server (manual workflow vs monitoring); never guessed on the client. */
  function originBadgeHtml(origin) {
    const o = origin && typeof origin === "object" ? origin : null;
    const group = o && (o.group === "manual" || o.group === "automation") ? o.group : "unknown";
    const text =
      group === "manual"
        ? `Workflow: ${o.label || "Manual"}`
        : group === "automation"
          ? `Workflow: ${o.label || "Monitoring"}`
          : "Unknown origin";
    const title =
      group === "unknown"
        ? "No workflow origin is recorded on this draft."
        : `Workflow read from the draft record (${o.evidence || "recorded field"}).`;
    return `<span class="adm-origin-badge adm-origin-badge--${group}" title="${escapeHtml(title)}">${escapeHtml(text)}</span>`;
  }

  const CREATION_BADGE = { ai_generated: "ai", manual: "manual", automated: "automation", unknown: "unknown" };

  /** How the draft was created (AI Generated / Manual / Automated / Unknown / Legacy), as recorded by the server. */
  function creationBadgeHtml(creation) {
    const c = creation && typeof creation === "object" && CREATION_BADGE[creation.method] ? creation : { method: "unknown", label: "Unknown / Legacy" };
    const text = `${c.label || "Unknown / Legacy"}${c.channelLabel ? ` · ${c.channelLabel}` : ""}${c.aiConversionLater ? " · AI Conversion used later" : ""}`;
    const title =
      c.method === "unknown"
        ? "No reliable creation record is stored for this draft (older draft). It is not guessed."
        : c.legacy
          ? `Read from the draft's stored ${c.evidence || "provenance"} (saved before creation records existed).`
          : "Recorded by the server when the draft was created.";
    return `<span class="adm-origin-badge adm-origin-badge--${CREATION_BADGE[c.method]} adm-creation-badge" title="${escapeHtml(title)}">${escapeHtml(text)}</span>`;
  }

  const REVIEW_BADGE = { complete: "is-review-complete", changed_after_review: "is-review-changed", in_review: "is-review-open", not_reviewed: "is-review-none" };

  function reviewBadgeHtml(review) {
    const r = review && typeof review === "object" && REVIEW_BADGE[review.status] ? review : { status: "not_reviewed", label: "Not reviewed" };
    const title = r.by ? `${r.label} · ${r.by}${r.at ? ` · ${formatWhen(r.at)}` : ""}` : r.label;
    return `<span class="generator-drafts-bar__review ${REVIEW_BADGE[r.status]}" title="${escapeHtml(title)}">${escapeHtml(r.label)}</span>`;
  }

  function barRowState(row, isPublished) {
    if (isPublished) {
      const page = publishedPageOf(row);
      const state = page ? page.state : null;
      if (state === "live") {
        return { label: "Published", next: "" };
      }
      if (state === "trash") {
        return {
          label: "Published · page in Trash",
          next: "Its page is in Trash and not public. Restore it from Trash before editing or viewing it."
        };
      }
      if (state === "missing") {
        return {
          label: "Published · page deleted",
          next: "Its published page was permanently deleted. This draft is kept as read-only history."
        };
      }
      return {
        label: "Published",
        next: page ? "The page status could not be checked — reload before editing." : "Read-only history; no published page is recorded."
      };
    }
    const workspaceStatus = String(row.latestWorkspaceStatus || row.latest_workspace_status || "").toLowerCase();
    if (row.inOpenWorkspace || row.in_open_workspace) {
      return {
        label: "Not published · pending update",
        next: "Finish or discard the pending update in Recruitment Detail before deleting this draft."
      };
    }
    if (workspaceStatus === "discarded") {
      return {
        label: "Not published · discarded update",
        next: "Kept for the recruitment's next stage. Not an active Generator draft."
      };
    }
    if (row.publishedAt || row.published_at) {
      return {
        label: "Not published · stage history",
        next: "Previously published and reopened for a later stage. Kept as history; cannot be deleted."
      };
    }
    const updatesLivePage =
      String(row.generatorMode || "").toUpperCase() === "UPDATE" || Boolean(row.publicPageSlug);
    if (updatesLivePage) {
      return {
        label: "Not published · update",
        next: ""
      };
    }
    return {
      label: "Not published",
      next: ""
    };
  }

  function draftCanDelete(row, isPublished) {
    if (isPublished) return false;
    if (typeof row.canDelete === "boolean") return row.canDelete;
    return false;
  }

  function creationModePillHtml(creation) {
    const c = creation && typeof creation === "object" && CREATION_BADGE[creation.method] ? creation : { method: "unknown", label: "Unknown / Legacy" };
    const key = c.method === "automated" ? "automatic" : CREATION_BADGE[c.method] || "unknown";
    const label = c.method === "manual" ? "Manual" : c.method === "automated" ? "Automatic" : c.label || "Unknown / Legacy";
    const title =
      c.method === "unknown"
        ? "No reliable creation record is stored for this draft. It is not classified as Manual or Automatic."
        : `Stored creation method: ${c.label || c.method}${c.channelLabel ? ` · ${c.channelLabel}` : ""}.`;
    return `<span class="generator-drafts-bar__pill generator-drafts-bar__pill--${key}" title="${escapeHtml(title)}">${escapeHtml(label)}</span>`;
  }

  function appendCell(tr, label, className, node) {
    const td = document.createElement("td");
    td.className = className;
    td.dataset.label = label;
    if (typeof node === "string") td.innerHTML = node;
    else td.appendChild(node);
    tr.appendChild(td);
    return td;
  }

  function renderBarTableRow(row, listMode) {
    const tr = document.createElement("tr");
    tr.className = "generator-drafts-bar__row";
    tr.dataset.draftStatus = listMode;
    tr.dataset.draftType = draftTypeKey(row);
    const modeKey = creationModeKey(row);
    if (modeKey !== "unclassified") tr.dataset.creationMode = modeKey;
    if (row.id != null) tr.dataset.draftId = String(row.id);
    const title = row.title || "Untitled";
    const created = formatWhen(row.created_at || row.createdAt);
    const updated = formatWhen(row.updated_at || row.updatedAt);
    const isPublished = listMode === "published" || String(row.status || "").toLowerCase() === "published";
    const state = barRowState(row, isPublished);
    const isRecruitment = draftTypeKey(row) === "recruitment";
    const eventText = row.recruitmentEventId ? `Event: ${row.eventLabel || "event"} (#${row.recruitmentEventId})` : "";
    let sourceHtml = `<span class="generator-drafts-bar__source-empty">—</span>`;
    if (row.recruitmentId != null) {
      sourceHtml = `<span class="generator-drafts-bar__source-id">#${escapeHtml(String(row.recruitmentId))}</span>`;
      if (row.recruitmentTitle) sourceHtml += `<span class="generator-drafts-bar__source-title">${escapeHtml(row.recruitmentTitle)}</span>`;
      if (eventText) sourceHtml += `<span class="generator-drafts-bar__source-event">${escapeHtml(eventText)}</span>`;
    }

    const idCell = appendCell(
      tr,
      "Draft ID",
      "generator-drafts-bar__cell-id",
      `<span class="generator-drafts-bar__draft-id"${row.id != null ? ` title="Draft ID: ${escapeHtml(String(row.id))}"` : ""}>${row.id != null ? escapeHtml(String(row.id)) : "—"}</span>`
    );
    if (row.id != null) idCell.title = `Draft ID: ${row.id}`;
    appendCell(
      tr,
      "Draft Type",
      "generator-drafts-bar__cell-type",
      `<span class="generator-drafts-bar__type generator-drafts-bar__type--${isRecruitment ? "recruitment" : "standalone"}">${isRecruitment ? "Recruitment" : "General Page"}</span>`
    );
    appendCell(tr, "Source / Recruitment ID", "generator-drafts-bar__cell-source", `<div class="generator-drafts-bar__source">${sourceHtml}</div>`);
    appendCell(
      tr,
      "Creation Mode",
      "generator-drafts-bar__cell-mode",
      `<div class="generator-drafts-bar__row-origin">${creationModePillHtml(row.creation)}${creationBadgeHtml(row.creation)}${originBadgeHtml(row.origin)}</div>`
    );
    const titleNode = document.createElement("div");
    titleNode.className = "generator-drafts-bar__title-block";
    titleNode.innerHTML = `<strong class="generator-drafts-bar__row-title" title="${escapeHtml(title)}">${escapeHtml(title)}</strong>${state.next ? `<p class="admin-next-step">${escapeHtml(state.next)}</p>` : ""}`;
    appendCell(tr, "Title", "generator-drafts-bar__cell-title", titleNode);
    appendCell(
      tr,
      "Publication Status",
      "generator-drafts-bar__cell-status",
      `<div class="generator-drafts-bar__card-status"><span class="generator-drafts-bar__status ${isPublished ? "is-published" : "is-draft"}">${escapeHtml(state.label)}</span>${reviewBadgeHtml(row.review)}</div>`
    );
    appendCell(
      tr,
      "Created",
      "generator-drafts-bar__cell-dates",
      `<div class="generator-drafts-bar__card-dates"><span class="generator-drafts-bar__date">Created ${escapeHtml(created || "—")}</span><span class="generator-drafts-bar__date">Updated ${escapeHtml(updated || "—")}</span></div>`
    );

    const actions = document.createElement("div");
    actions.className = "generator-drafts-bar__actions";

    const page = isPublished ? publishedPageOf(row) : null;
    const liveSlug = page && page.state === "live" ? page.slug : null;
    const recruitmentBound = row.recruitmentId != null || (page && page.recruitmentId != null);

    if (row.recruitmentId != null) {
      const recruitmentBtn = document.createElement("a");
      recruitmentBtn.className = "generator-drafts-bar__btn";
      recruitmentBtn.href = `/admin/recruitments?recruitment_id=${encodeURIComponent(row.recruitmentId)}`;
      recruitmentBtn.textContent = "Open Recruitment";
      actions.appendChild(recruitmentBtn);
    }

    if (!isPublished) {
      const generatorBtn = document.createElement("a");
      generatorBtn.className = "generator-drafts-bar__btn generator-drafts-bar__btn--open";
      generatorBtn.href = generatorHref(row);
      generatorBtn.dataset.draftAction = "generator";
      generatorBtn.textContent = "Open in Generator";
      actions.appendChild(generatorBtn);
    } else if (liveSlug) {
      if (!recruitmentBound) {
        const openLive = document.createElement("a");
        openLive.className = "generator-drafts-bar__btn generator-drafts-bar__btn--open";
        openLive.href = `/generator?slug=${encodeURIComponent(liveSlug)}`;
        openLive.textContent = "Edit live page";
        actions.appendChild(openLive);
      }

      const publicPageBtn = document.createElement("a");
      publicPageBtn.className = "generator-drafts-bar__btn";
      publicPageBtn.href = `/${encodeURIComponent(String(liveSlug).replace(/^\/+/, ""))}`;
      publicPageBtn.target = "_blank";
      publicPageBtn.rel = "noopener";
      publicPageBtn.textContent = "View public page";
      actions.appendChild(publicPageBtn);
    } else if (page && page.state === "trash") {
      const trashBtn = document.createElement("a");
      trashBtn.className = "generator-drafts-bar__btn";
      trashBtn.href = "/admin/general-pages?view=trash";
      trashBtn.textContent = "Open Trash";
      actions.appendChild(trashBtn);
    }

    if (isPublished && row.id != null) {
      const recordBtn = document.createElement("a");
      recordBtn.className = "generator-drafts-bar__btn";
      recordBtn.href = draftReviewRecordHref(row);
      recordBtn.dataset.draftAction = "review-record";
      recordBtn.textContent = "Review record";
      recordBtn.title = "Open Draft Review for this draft";
      actions.appendChild(recordBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "generator-drafts-bar__btn generator-drafts-bar__btn--delete";
    delBtn.textContent = "Delete";
    delBtn.title = draftCanDelete(row, isPublished)
      ? "Permanently delete this unpublished draft"
      : "Open the delete guide. This draft is kept when history blocks deletion.";
    delBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      deleteDraft(row);
    });
    actions.appendChild(delBtn);

    appendCell(tr, "Actions", "generator-drafts-bar__cell-actions", actions);
    return tr;
  }

  function renderBarTable(drafts, published) {
    const body = el("generatorDraftsBarTableBody");
    const emptyEl = el("generatorDraftsBarEmpty");
    const wrap = body ? body.closest(".generator-drafts-bar__table-wrap") : null;
    if (!body) return;
    body.innerHTML = "";

    const filters = currentBarFilters();
    const source = [];
    (Array.isArray(drafts) ? drafts : []).forEach((row) => source.push({ row, listMode: "draft" }));
    (Array.isArray(published) ? published : []).forEach((row) => source.push({ row, listMode: "published" }));
    const matched = source.filter((item) => draftRowMatches(item.row, item.listMode, filters));
    matched.forEach((item) => body.appendChild(renderBarTableRow(item.row, item.listMode)));

    const shown = el("generatorDraftsBarShown");
    if (shown) {
      shown.textContent = matched.length === source.length ? `${source.length} shown` : `${matched.length} of ${source.length} shown`;
    }

    const empty = matched.length === 0;
    body.hidden = empty;
    if (wrap) wrap.hidden = empty;
    if (emptyEl) {
      emptyEl.hidden = !empty;
      if (empty) {
        const narrowed = barFiltersActive() && source.length > 0;
        const copy = narrowed
          ? { title: "No drafts match the selected filters", text: "Clear filters to see the full saved draft list." }
          : filters.status === "published"
            ? { title: "No published drafts yet", text: "" }
            : filters.status === "draft"
              ? { title: "No unpublished drafts", text: "" }
              : { title: "No saved drafts yet", text: "" };
        emptyEl.innerHTML = `<strong>${escapeHtml(copy.title)}</strong><span>${escapeHtml(copy.text || "Save a draft from Preview & Publish, then return here to open it in the Generator.")}</span>`;
      }
    }
  }

  async function apiRequest(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (String(url).includes("/api/admin") && typeof window.getAdminCsrfToken === "function") {
      try {
        headers["X-CSRF-Token"] = await window.getAdminCsrfToken();
      } catch (err) {
        console.warn("[generator-drafts] CSRF token failed", err);
      }
    }
    if (typeof options.body === "string" && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }

    const res = await fetch(url, {
      credentials: "include",
      ...options,
      headers
    });

    const ct = res.headers.get("content-type") || "";
    let body = null;
    if (ct.includes("application/json")) {
      try {
        body = await res.json();
      } catch {
        body = null;
      }
    }

    if (!res.ok) {
      const message =
        (body && (body.message || body.error)) || `Request failed (${res.status})`;
      return {
        ok: false,
        message,
        status: res.status,
        code: body && body.code,
        blockers: body && body.blockers,
        recommendedAction: body && body.recommendedAction
      };
    }

    if (body && body.success === true && body.data != null) {
      return { ok: true, data: body.data };
    }
    if (body && body.success === false) {
      return { ok: false, message: body.message || "Request failed" };
    }
    return { ok: true, data: body };
  }

  async function fetchDrafts() {
    const res = await apiRequest("/api/admin/generator-drafts");
    if (!res.ok) {
      console.warn("[generator-drafts] list failed", res.message);
      return { error: res.message || "Could not load drafts" };
    }
    return { data: res.data || null };
  }

  function loadDeleteGuide() {
    if (window.AdminDeleteGuide) return Promise.resolve(window.AdminDeleteGuide);
    return new Promise((resolve) => {
      const done = () => resolve(window.AdminDeleteGuide || null);
      const existing = document.getElementById("adminDeleteGuideScript");
      if (existing) {
        if (window.AdminDeleteGuide) done();
        else existing.addEventListener("load", done, { once: true });
        return;
      }
      const script = document.createElement("script");
      script.id = "adminDeleteGuideScript";
      script.src = "/js/admin-delete-guide.js?v=2";
      script.onload = done;
      script.onerror = () => resolve(null);
      document.head.appendChild(script);
    });
  }

  async function deleteDraft(rowOrId, title) {
    const row = rowOrId && typeof rowOrId === "object" ? rowOrId : { id: rowOrId, title };
    const id = row.id;
    const label = row.title || title || "Untitled";
    const isPublished = String(row.status || "").toLowerCase() === "published";
    const guideApi = await loadDeleteGuide();
    if (!draftCanDelete(row, isPublished)) {
      if (guideApi) {
        await guideApi.open(guideApi.buildDraftGuide(row));
        return;
      }
      window.alert(row.deleteBlockedReason || "This draft cannot be deleted.");
      return;
    }
    if (guideApi) {
      const choice = await guideApi.open(guideApi.buildDraftGuide(Object.assign({}, row, { canDelete: true, title: label })));
      if (choice !== "permanent_delete") return;
    }
    const ok = window.confirm(
      `Delete this unpublished draft?\n\n"${label}" (Draft ID: ${id})\n\nOnly a draft that was never published and is not in an open or discarded update can be deleted. The delete is written to the audit log. Published pages and review history are not affected.`
    );
    if (!ok) return;
    const delRes = await apiRequest(`/api/admin/generator-drafts/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
    if (!delRes.ok) {
      if (guideApi) {
        await guideApi.open(guideApi.buildDraftGuide({
          id,
          title: label,
          canDelete: false,
          deleteBlockedCode: delRes.code,
          deleteBlockedReason: delRes.message,
          recruitmentId: row.recruitmentId
        }));
        return;
      }
      window.alert(delRes.message || "Could not delete draft.");
      return;
    }
    refreshGeneratorDraftsSidebar();
  }

  function renderDraftRow(row, listMode, ui) {
    const li = document.createElement("li");
    const title = truncate(row.title || "Untitled", 48);
    const when = formatWhen(row.updated_at || row.updatedAt || row.created_at || row.createdAt);
    const href = buildDraftLink(row, listMode);
    const isBar = ui === "bar";
    const itemClass = isBar ? "generator-drafts-bar__item" : "sidebar-drafts__item";
    const actionsClass = isBar ? "generator-drafts-bar__actions" : "sidebar-drafts__actions";
    const isPublished = listMode === "published" || String(row.status || "").toLowerCase() === "published";

    li.className = itemClass;

    const main = document.createElement("div");
    main.className = isBar ? "generator-drafts-bar__row" : "sidebar-drafts__row";

    const titleEl = document.createElement("span");
    titleEl.className = isBar ? "generator-drafts-bar__row-title" : "sidebar-drafts__link-title";
    titleEl.textContent = title;
    titleEl.title = row.title || "Untitled";

    const meta = document.createElement("span");
    meta.className = isBar ? "generator-drafts-bar__row-meta" : "sidebar-drafts__link-meta";
    const status = String(row.status || row.workflow_state || (isPublished ? "Published" : "Draft")).trim();
    const recruitment = row.recruitmentTitle
      ? row.recruitmentTitle
      : row.recruitmentId
        ? `Recruitment ID: ${row.recruitmentId}`
        : "NOT BOUND";
    const eventName = row.eventLabel || "—";
    const page = isPublished ? publishedPageOf(row) : null;
    const pageGone = Boolean(page && page.state !== "live");
    const recruitmentBound = row.recruitmentId != null || (page && page.recruitmentId != null);
    const pageSlug = pageGone
      ? page.state === "trash"
        ? "(in Trash)"
        : page.state === "missing"
          ? "(deleted)"
          : "(not checked)"
      : row.publicPageSlug ||
        row.publishedSlug ||
        row.published_slug ||
        (row.publicPageAmbiguous ? "(ambiguous)" : "—");
    const pageIsLabel = pageSlug === "—" || /^\(/.test(pageSlug);
    const generatorMode = String(row.generatorMode || (pageIsLabel ? "CREATE" : "UPDATE")).toUpperCase();
    const extraction =
      row.extractionCode ||
      row.extractionStatus ||
      (row.conversionRequired ? "conversion_required" : "—");
    const validation = row.validationStatus || "—";
    const nextAction =
      row.nextAction ||
      (isPublished
        ? "Immutable history"
        : !row.recruitmentId
          ? "Resolve Recruitment"
          : "Review Draft → Generator Preview → Manual Publish");
    const creation = row.creation && row.creation.label ? `${row.creation.label}${row.creation.channelLabel ? ` · ${row.creation.channelLabel}` : ""}` : "Unknown / Legacy";
    const review = row.review && row.review.label ? row.review.label : "Not reviewed";
    meta.innerHTML = [
      row.id != null ? `<span>Draft ID: ${escapeHtml(String(row.id))}</span>` : "",
      `<span>Created as: ${escapeHtml(creation)}</span>`,
      `<span>Review: ${escapeHtml(review)}</span>`,
      `<span>Recruitment: ${escapeHtml(recruitment)}</span>`,
      `<span>Event: ${escapeHtml(eventName)}</span>`,
      `<span>Public Page: ${escapeHtml(pageIsLabel ? pageSlug : "/" + String(pageSlug).replace(/^\//, ""))}</span>`,
      `<span>Mode: ${escapeHtml(generatorMode)}</span>`,
      `<span>Status: ${escapeHtml(status)}</span>`,
      `<span>Extraction: ${escapeHtml(String(extraction))}</span>`,
      `<span>Validation: ${escapeHtml(String(validation))}</span>`,
      `<span>Next Action: ${escapeHtml(nextAction)}</span>`,
      when ? `<span>${escapeHtml(when)}</span>` : ""
    ]
      .filter(Boolean)
      .join(" · ");

    main.appendChild(titleEl);
    main.appendChild(meta);

    const actions = document.createElement("div");
    actions.className = actionsClass;

    if (row.recruitmentId != null) {
      const recruitmentBtn = document.createElement("a");
      recruitmentBtn.className = isBar ? "generator-drafts-bar__btn" : "sidebar-drafts__btn";
      recruitmentBtn.href = `/admin/recruitments?recruitment_id=${encodeURIComponent(row.recruitmentId)}`;
      recruitmentBtn.textContent = "Open Recruitment";
      actions.appendChild(recruitmentBtn);
    }

    if (!isPublished) {
      const openBtn = document.createElement("a");
      openBtn.className = isBar
        ? "generator-drafts-bar__btn generator-drafts-bar__btn--open"
        : "sidebar-drafts__btn sidebar-drafts__btn--open";
      openBtn.href = href;
      openBtn.dataset.draftAction = "generator";
      openBtn.textContent = isBar ? "Open in Generator" : "Generator";
      actions.appendChild(openBtn);
    } else if (page && page.state === "live") {
      const slug = page.slug;
      const openLive = document.createElement("a");
      openLive.className = isBar
        ? "generator-drafts-bar__btn generator-drafts-bar__btn--open"
        : "sidebar-drafts__btn sidebar-drafts__btn--open";
      if (recruitmentBound) {
        openLive.href = `/${encodeURIComponent(String(slug).replace(/^\/+/, ""))}`;
        openLive.target = "_blank";
        openLive.rel = "noopener";
        openLive.textContent = "View public page";
      } else {
        openLive.href = `/generator?slug=${encodeURIComponent(slug)}`;
        openLive.textContent = "Edit live page";
      }
      actions.appendChild(openLive);
    }

    if (!isPublished && (row.publicPageSlug || row.publishedSlug || row.published_slug)) {
      const slug = row.publicPageSlug || row.publishedSlug || row.published_slug;
      const pageBtn = document.createElement("a");
      pageBtn.className = isBar ? "generator-drafts-bar__btn" : "sidebar-drafts__btn";
      pageBtn.href = `/${encodeURIComponent(slug)}`;
      pageBtn.target = "_blank";
      pageBtn.rel = "noopener";
      pageBtn.textContent = "Open Public Page";
      actions.appendChild(pageBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = isBar
      ? "generator-drafts-bar__btn generator-drafts-bar__btn--delete"
      : "sidebar-drafts__btn sidebar-drafts__btn--delete";
    delBtn.textContent = "Delete";
    delBtn.title = draftCanDelete(row, isPublished)
      ? "Permanently delete this unpublished draft"
      : "Open the delete guide. This draft is kept when history blocks deletion.";
    delBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      deleteDraft(row);
    });
    actions.appendChild(delBtn);

    li.appendChild(main);
    li.appendChild(actions);
    return li;
  }

  function fillList(listEl, emptyEl, rows, mode, ui) {
    if (!listEl) return;
    listEl.innerHTML = "";
    const hasRows = rows.length > 0;
    if (emptyEl) emptyEl.hidden = hasRows;
    rows.forEach((row) => listEl.appendChild(renderDraftRow(row, mode, ui)));
  }

  function restoreOpenSections(panel, bar) {
    if (panel && openSidebarSection) {
      setSectionOpen(panel, openSidebarSection, true, "sidebar");
    }
    if (bar) {
      bindBarFilters(bar);
      syncBarFilterControls();
    }
  }

  function renderPanel(data, errorMessage) {
    ensureSidebarPanel();
    const panel = el("sidebarGeneratorDrafts");
    if (!panel) return;
    bindSidebarAccordion(panel);

    const errEl = el("sidebarDraftsError");
    if (errEl) {
      if (errorMessage) {
        errEl.textContent = errorMessage;
        errEl.hidden = false;
      } else {
        errEl.textContent = "";
        errEl.hidden = true;
      }
    }

    const drafts = recruitmentDraftRows(data?.drafts);
    const published = recruitmentDraftRows(data?.published);
    const draftCount = data?.draftCount != null ? Number(data.draftCount) : drafts.length;
    const maxDrafts = data?.maxDrafts != null ? Number(data.maxDrafts) : MAX_LABEL;
    const total = drafts.length + published.length;

    const countEl = el("sidebarDraftCount");
    if (countEl) countEl.textContent = `Total ${total}`;

    const capacityEl = el("sidebarDraftCapacity");
    if (capacityEl) {
      const used = Number.isFinite(draftCount) ? draftCount : drafts.length;
      const max = Number.isFinite(maxDrafts) && maxDrafts > 0 ? maxDrafts : MAX_LABEL;
      capacityEl.textContent = `${used} / ${max}`;
      capacityEl.classList.toggle("is-near-limit", used >= Math.max(1, Math.floor(max * 0.8)));
      capacityEl.title = `Unpublished drafts ${used} of ${max} capacity`;
    }

    const navDrafts = document.getElementById("navDraftsLink");
    if (navDrafts) {
      let badge = document.getElementById("navDraftsBadge");
      if (!badge) {
        badge = document.createElement("span");
        badge.id = "navDraftsBadge";
        badge.className = "nav-badge";
        navDrafts.appendChild(badge);
      }
      badge.textContent = String(drafts.length);
      badge.hidden = drafts.length === 0;
    }

    const badgeDraft = el("sidebarDraftBadgeDraft");
    if (badgeDraft) badgeDraft.textContent = String(drafts.length);

    const badgePub = el("sidebarDraftBadgePublished");
    if (badgePub) badgePub.textContent = String(published.length);

    fillList(el("sidebarDraftListDraft"), el("sidebarDraftEmptyDraft"), drafts, "draft", "sidebar");
    fillList(el("sidebarDraftListPublished"), el("sidebarDraftEmptyPublished"), published, "published", "sidebar");

    const empty = el("sidebarDraftsEmpty");
    if (empty) {
      const showEmpty = !errorMessage && total === 0;
      empty.hidden = !showEmpty;
      panel.classList.toggle("is-empty", showEmpty);
    }

    panel.classList.toggle("has-drafts", drafts.length > 0);
    panel.classList.toggle("has-published", published.length > 0);
    panel.hidden = false;

    restoreOpenSections(panel, null);
  }

  function renderGeneratorBar(data) {
    const bar = ensureGeneratorBar();
    if (!bar) return;
    bindBarFilters(bar);

    const drafts = recruitmentDraftRows(data?.drafts);
    const published = recruitmentDraftRows(data?.published);
    barDraftCache = { drafts, published };
    const draftCount = data?.draftCount != null ? Number(data.draftCount) : drafts.length;
    const maxDrafts = data?.maxDrafts != null ? Number(data.maxDrafts) : MAX_LABEL;
    const total = drafts.length + published.length;

    const totalEl = el("generatorDraftsBarTotal");
    if (totalEl) totalEl.textContent = `${total} total`;

    const capacityEl = el("generatorDraftsBarCapacity");
    if (capacityEl) {
      const used = Number.isFinite(draftCount) ? draftCount : drafts.length;
      const max = Number.isFinite(maxDrafts) && maxDrafts > 0 ? maxDrafts : MAX_LABEL;
      const nearLimit = used >= Math.max(1, Math.floor(max * 0.8));
      capacityEl.textContent = used >= max
        ? `${used} of ${max} unpublished slots used — publish or delete a draft to save a new one`
        : `${used} of ${max} unpublished slots used`;
      capacityEl.classList.toggle("is-near-limit", nearLimit);
      capacityEl.title = `Up to ${max} unpublished drafts can be kept at one time`;
    }

    const badgeDraft = el("generatorDraftsBarBadgeDraft");
    if (badgeDraft) badgeDraft.textContent = String(drafts.length);

    const badgePub = el("generatorDraftsBarBadgePublished");
    if (badgePub) badgePub.textContent = String(published.length);

    const usedSlots = Number.isFinite(draftCount) ? draftCount : drafts.length;
    const slotMax = Number.isFinite(maxDrafts) && maxDrafts > 0 ? maxDrafts : MAX_LABEL;
    const kpiPairs = [
      ["wsGenKpiUnpublished", drafts.length],
      ["wsGenKpiPublished", published.length],
      ["wsGenKpiTotal", total],
      ["wsGenKpiSlots", usedSlots],
      ["wsDraftKpiUnpublished", drafts.length],
      ["wsDraftKpiPublished", published.length],
      ["wsDraftKpiTotal", total],
      ["wsDraftKpiSlots", usedSlots]
    ];
    kpiPairs.forEach(([id, value]) => {
      const node = el(id);
      if (node) node.textContent = String(value);
    });
    const slotHint = `${usedSlots} of ${slotMax} unpublished slots`;
    ["wsGenKpiSlotsHint", "wsDraftKpiSlotsHint"].forEach((id) => {
      const node = el(id);
      if (node) node.textContent = slotHint;
    });
    if (window.AdminIcons && typeof window.AdminIcons.hydrate === "function") {
      window.AdminIcons.hydrate(bar);
    }

    const hashDrafts = isDraftsHash();
    if (hashDrafts && (!openBarSection || openBarSection === "all")) {
      openBarSection = "all";
    }

    syncBarFilterControls();
    renderBarTable(drafts, published);

    const focusedDraft = new URLSearchParams(window.location.search || "").get("draftId");
    const showList = hashDrafts && !focusedDraft;
    bar.hidden = !showList && (total === 0 || Boolean(focusedDraft));
    if (showList) {
      bar.hidden = false;
      setBarListOpen(bar, true);
    } else if (focusedDraft) {
      bar.hidden = true;
      setBarListOpen(bar, false);
    }
  }

  async function refreshGeneratorDraftsSidebar() {
    ensureSidebarPanel();
    const panel = el("sidebarGeneratorDrafts");
    if (panel) panel.classList.add("is-loading");

    try {
      const result = await fetchDrafts();
      if (result.error) {
        renderPanel({ drafts: [], published: [], draftCount: 0, maxDrafts: MAX_LABEL }, result.error);
        renderGeneratorBar({ drafts: [], published: [] });
        const emptyEl = el("generatorDraftsBarEmpty");
        if (emptyEl) {
          emptyEl.innerHTML = `<strong>Could not load drafts</strong>${escapeHtml(result.error)} — refresh the page to try again.`;
        }
        return;
      }
      const data = result.data || { drafts: [], published: [], draftCount: 0, maxDrafts: MAX_LABEL };
      renderPanel(data, "");
      renderGeneratorBar(data);
    } catch (err) {
      console.warn("[generator-drafts] refresh failed", err);
      renderPanel({ drafts: [], published: [] }, "Could not load drafts. Refresh the page.");
    } finally {
      if (panel) panel.classList.remove("is-loading");
    }
  }

  function generatorContextIntro() {
    const params = new URLSearchParams(window.location.search || "");
    const draftId = params.get("draftId");
    const slug = params.get("slug");
    const badge = el("generatorModeBadge");
    const badgeClass = badge ? badge.className : "";
    if (/\bis-historical\b/.test(badgeClass)) {
      return `Draft ID: ${draftId || "—"} is already published, so it is read-only here. Start a new page or a new Manual Update to change it.`;
    }
    if (/\bis-recruitment-locked\b/.test(badgeClass)) {
      return `/${String(slug || "").replace(/^\/+/, "")} belongs to a recruitment. Update it from Recruitment Detail (Add Stage / Update Existing Stage); direct edit is disabled.`;
    }
    return "";
  }

  function syncWorkspaceHeading() {
    if (!isGeneratorPage()) return;
    const drafts = isDraftsHash();
    const titleEl = el("generatorPageTitle");
    const introEl = el("generatorPageIntro");
    if (titleEl) titleEl.textContent = drafts ? "My Drafts" : "Preview & Publish";
    if (introEl) {
      introEl.textContent = drafts
        ? "Review saved recruitment drafts, filter the list, and open a draft in the Generator."
        : generatorContextIntro() || "Set the page identity and post details, adjust settings, then edit content before Preview and Manual Publish.";
      introEl.hidden = !introEl.textContent;
    }
    const quick = /(?:^|[?&])quick=(?:1|true)(?:&|$)/i.test(String(window.location.search || ""));
    if (!quick) document.title = drafts ? "Drafts | Sarkari Suchna Admin" : "Generator | Sarkari Suchna Admin";
  }

  function watchGeneratorMode() {
    const badge = el("generatorModeBadge");
    if (!badge || typeof MutationObserver !== "function") return;
    new MutationObserver(syncWorkspaceHeading).observe(badge, {
      attributes: true,
      attributeFilter: ["class"],
      childList: true,
      characterData: true,
      subtree: true
    });
  }

  function init() {
    ensureSidebarPanel();
    ensureGeneratorBar();
    syncWorkspaceHeading();
    watchGeneratorMode();
    refreshGeneratorDraftsSidebar();
    window.refreshGeneratorDraftsSidebar = refreshGeneratorDraftsSidebar;
    window.addEventListener("hashchange", syncWorkspaceHeading);
    window.addEventListener("hashchange", () => {
      if (!isGeneratorPage()) return;
      const bar = el("generatorDraftsBar");
      if (!bar) return;
      if (isDraftsHash()) {
        openBarSection = "all";
        barListFilters = { type: "all", mode: "all", draftId: "", recruitmentId: "" };
        bar.hidden = false;
        setBarListOpen(bar, true);
        syncBarFilterControls();
        renderBarTable(barDraftCache.drafts, barDraftCache.published);
      }
    });
  }

  function scheduleInit() {
    if (document.getElementById("sidebar") || isGeneratorPage()) {
      init();
      return;
    }
    window.setTimeout(scheduleInit, 120);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scheduleInit);
  } else {
    scheduleInit();
  }

  document.addEventListener("adminNavHydrated", () => {
    ensureSidebarPanel();
    refreshGeneratorDraftsSidebar();
  });
})();
