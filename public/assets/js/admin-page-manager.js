let activePages = [];
let currentPage = 1;
let totalPageCount = 1;
let totalItemCount = 0;
let pageLimit = 20;
let sortOrder = "desc";
let currentFilters = { search: "", category: "", status: "", expiry: "" };
let selectedSlugs = new Set();
let lastMetaStatuses = [];
let versionsDialogState = null;

/** Listing status = homepage/listing section stored in pages.status (lowercase canonical values). */
const LISTING_STATUS_PRIMARY = [
  { value: "latest job", label: "Latest Jobs" },
  { value: "admit card", label: "Admit Cards" },
  { value: "answer key", label: "Answer Keys" },
  { value: "result", label: "Results" }
];
const LISTING_STATUS_EXTRA_LABELS = {
  document: "Documents",
  admission: "Admissions",
  syllabus: "Syllabus"
};
const EXPIRY_OPTIONS = [
  { value: "", label: "Any date" },
  { value: "closing_soon", label: "Closing ≤3d" },
  { value: "expired", label: "Expired live" },
  { value: "no_last_date", label: "No last date" }
];

function escapeAttr(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

function escapeHtmlText(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function normalizeStatusLabel(status) {
  const label = String(status || "").trim();
  return label || "unknown";
}

function labelizeEventType(value) {
  return String(value || "")
    .trim()
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function listingStatusLabel(value) {
  const v = String(value || "").trim().toLowerCase();
  const primary = LISTING_STATUS_PRIMARY.find((o) => o.value === v);
  if (primary) return primary.label;
  if (LISTING_STATUS_EXTRA_LABELS[v]) return LISTING_STATUS_EXTRA_LABELS[v];
  return labelizeEventType(v);
}

function expiryLabel(value) {
  const opt = EXPIRY_OPTIONS.find((o) => o.value === value);
  return opt ? opt.label : value;
}

/**
 * Event is sole lifecycle stage authority.
 * Never derive stage from page.status / page.title / listing section.
 */
function resolveAuthoritativeStageLabel(page) {
  const eventType = String(page && page.authoritativeEventType || "").trim();
  if (eventType) return labelizeEventType(eventType);
  // No valid active/pending Event — neutral, do not guess from page.status.
  return "Not established";
}

function pageNeedsRecruitmentRepair(page) {
  const rid = page && page.recruitment_id != null ? Number(page.recruitment_id) : 0;
  if (!Number.isInteger(rid) || rid <= 0) return true;
  const linkage = String(page.recruitmentLinkage || "").toLowerCase();
  if (linkage === "unbound" || linkage === "orphan") return true;
  if (page.recruitmentOrphan) return true;
  if (linkage === "bound") return false;
  // Legacy payloads without recruitmentLinkage.
  if (page.recruitmentTitle || page.recruitmentBound) return false;
  return true;
}

function getStatusBadgeClass(status) {
  const s = normalizeStatusLabel(status).toLowerCase();
  if (s === "new" || s === "latest job" || s === "new form" || s === "form") return "status-new";
  if (s === "result") return "status-result";
  if (s === "admit" || s === "admit card") return "status-admit";
  if (s === "answer" || s === "answer key") return "status-answer";
  if (s === "syllabus") return "status-syllabus";
  if (s === "admission") return "status-admission";
  return "badge-custom";
}

function hasActiveFilters() {
  return Boolean(currentFilters.search || currentFilters.category || currentFilters.status || currentFilters.expiry);
}

function buildPagesQuery() {
  const params = new URLSearchParams();
  params.set("page", String(currentPage));
  params.set("limit", "20");
  params.set("sort", sortOrder === "asc" ? "asc" : "desc");
  if (currentFilters.search) params.set("q", currentFilters.search);
  if (currentFilters.status) params.set("status", currentFilters.status);
  if (currentFilters.category === "__notag") params.set("notag", "1");
  else if (currentFilters.category) params.set("category", currentFilters.category);
  if (currentFilters.expiry) params.set("expiry", currentFilters.expiry);
  return params.toString();
}

function pageListSkeletonHtml() {
  return `<div class="page-table page-table--skeleton" aria-hidden="true">
    <div class="page-head"><div><input type="checkbox" disabled></div><div>Title</div><div>Tag</div><div>Listing status</div><div>Updated</div><div>Actions</div></div>
    ${Array.from({ length: 6 }).map(() => '<div class="page-row skeleton-row"><div></div><div></div><div></div><div></div><div></div><div></div></div>').join("")}
  </div>`;
}

function formatPageDate(value) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

function formatDateTime(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

function pageUpdatedAt(page) {
  return page.content_updated_at || page.updated_at || page.created_at || null;
}

// ================= FILTERS =================

function applyFilterChange() {
  currentPage = 1;
  loadPageManager();
}

function chipHtml(attr, value, label, active) {
  return `<button type="button" class="pm-chip${active ? " is-active" : ""}" ${attr}="${escapeAttr(value)}" aria-pressed="${active ? "true" : "false"}">${escapeHtmlText(label)}</button>`;
}

function renderListingStatusChips() {
  const host = document.getElementById("listingStatusChips");
  if (!host) return;
  const known = new Set(LISTING_STATUS_PRIMARY.map((o) => o.value));
  const extras = [];
  const addExtra = (raw) => {
    const v = String(raw || "").trim().toLowerCase();
    if (!v || known.has(v)) return;
    known.add(v);
    extras.push({ value: v, label: listingStatusLabel(v) });
  };
  lastMetaStatuses.forEach(addExtra);
  addExtra(currentFilters.status);
  const options = [{ value: "", label: "All" }, ...LISTING_STATUS_PRIMARY, ...extras];
  host.innerHTML = options
    .map((o) => chipHtml("data-listing-status", o.value, o.label, currentFilters.status === o.value))
    .join("");
}

function renderExpiryFilterChips() {
  const host = document.getElementById("expiryFilterChips");
  if (!host) return;
  host.innerHTML = EXPIRY_OPTIONS
    .map((o) => chipHtml("data-expiry", o.value, o.label, currentFilters.expiry === o.value))
    .join("");
}

function renderActiveFilters() {
  const host = document.getElementById("pmActiveFilters");
  if (!host) return;
  const items = [];
  if (currentFilters.search) items.push({ key: "search", label: `Search: “${currentFilters.search}”` });
  if (currentFilters.category) {
    items.push({ key: "category", label: `Tag: ${currentFilters.category === "__notag" ? "No tag" : currentFilters.category}` });
  }
  if (currentFilters.status) items.push({ key: "status", label: `Listing status: ${listingStatusLabel(currentFilters.status)}` });
  if (currentFilters.expiry) items.push({ key: "expiry", label: `Last date: ${expiryLabel(currentFilters.expiry)}` });
  if (!items.length) {
    host.hidden = true;
    host.innerHTML = "";
    return;
  }
  host.hidden = false;
  host.innerHTML = `<span class="pm-filters__label">Active</span>${items
    .map(
      (it) =>
        `<button type="button" class="pm-active-chip" data-clear-filter="${escapeAttr(it.key)}" aria-label="Remove filter ${escapeAttr(it.label)}">${escapeHtmlText(it.label)}<span aria-hidden="true">×</span></button>`
    )
    .join("")}<button type="button" class="pm-link-btn" data-pm-reset>Reset all</button>`;
}

function renderFilterUi() {
  renderListingStatusChips();
  renderExpiryFilterChips();
  renderActiveFilters();
}

function clearFilter(key) {
  if (key === "search") {
    currentFilters.search = "";
    const input = document.getElementById("searchPage");
    if (input) input.value = "";
    document.getElementById("pageSearchClear")?.classList.add("is-hidden");
  } else if (key === "category") {
    currentFilters.category = "";
    const sel = document.getElementById("categoryFilter");
    if (sel) sel.value = "";
  } else if (key === "status") {
    currentFilters.status = "";
  } else if (key === "expiry") {
    currentFilters.expiry = "";
  }
}

function resetAllFilters() {
  ["search", "category", "status", "expiry"].forEach(clearFilter);
  applyFilterChange();
}

function populateFiltersFromMeta(meta) {
  const prevCat = currentFilters.category;
  const m = meta && typeof meta === "object" ? meta : {};
  const categories = Array.isArray(m.categories) ? m.categories : [];
  lastMetaStatuses = Array.isArray(m.statuses) ? m.statuses : [];
  const catSel = document.getElementById("categoryFilter");
  if (catSel) {
    catSel.innerHTML = `<option value="">All tags</option><option value="__notag">No tag</option>`;
    categories.forEach((cat) => {
      const opt = document.createElement("option");
      opt.value = cat;
      opt.textContent = cat;
      catSel.appendChild(opt);
    });
    const cvals = ["", "__notag", ...categories];
    catSel.value = cvals.includes(prevCat) ? prevCat : "";
  }
}

function formatLastDateBadge(page) {
  const raw = page.lastDate || page.last_date || "";
  if (!raw) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const day = new Date(d);
  day.setHours(0, 0, 0, 0);
  const diff = Math.round((day - today) / (24 * 60 * 60 * 1000));
  if (diff < 0) return `<span class="page-quality-flag page-quality-flag--danger">Expired</span>`;
  if (diff <= 3) return `<span class="page-quality-flag page-quality-flag--warn">Closes ${diff === 0 ? "today" : `in ${diff}d`}</span>`;
  return "";
}

function renderQualityFlags(page) {
  const flags = Array.isArray(page.qualityFlags) ? page.qualityFlags : [];
  const parts = flags
    .slice(0, 2)
    .map((f) => `<span class="page-quality-flag">${escapeHtmlText(f.label || f.code || "")}</span>`)
    .join("");
  return formatLastDateBadge(page) + parts;
}

// ================= BULK ACTIONS (only when rows are selected) =================

function slugPreview(slugs, max = 4) {
  const shown = slugs.slice(0, max).map((s) => `/${s}`).join(", ");
  return slugs.length > max ? `${shown} (+${slugs.length - max} more)` : shown;
}

function confirmMoveSlugsToTrash(slugs) {
  const n = slugs.length;
  const plural = n === 1 ? "page" : "pages";
  if (!(window.AdminUI && window.AdminUI.simpleConfirm)) {
    return Promise.resolve(window.confirm(`Move ${n} live ${plural} to Trash? Public URLs stop working until restored from Trash.`));
  }
  return window.AdminUI.simpleConfirm({
    title: `Move ${n} live ${plural} to Trash?`,
    warnText: "The public URL goes offline immediately. You can restore from Trash.",
    details: `${slugPreview(slugs)} will be taken off the public site and moved to Trash. Version history is kept.`,
    confirmLabel: n === 1 ? "Move to Trash" : `Move ${n} to Trash`,
    variant: "danger"
  });
}

function renderBulkBar() {
  const bar = document.getElementById("bulkActionBar");
  const head = document.getElementById("pmListHead");
  const panel = document.querySelector(".page-list-panel");
  if (!bar) return;
  const count = selectedSlugs.size;
  panel?.classList.toggle("has-selection", count > 0);
  if (!count) {
    bar.hidden = true;
    bar.innerHTML = "";
    if (head) head.hidden = false;
    return;
  }
  if (head) head.hidden = true;
  bar.hidden = false;
  bar.innerHTML = `
    <p class="pm-bulk__count" aria-live="polite"><strong>${count}</strong> selected</p>
    <div class="pm-bulk__actions bulk-action-bar__actions">
      <button type="button" class="pm-btn" id="bulkExportBtn" title="Download the selected slugs as a text file">Export slugs</button>
      <button type="button" class="pm-btn" id="bulkRegenerateBtn" title="Rebuild public HTML from stored content (confirmation required)">Regenerate HTML</button>
      <button type="button" class="pm-btn pm-btn--danger" id="bulkDeleteBtn" title="Take the selected live pages offline and move them to Trash (confirmation required)">Move to Trash</button>
      <button type="button" class="pm-btn pm-btn--ghost" id="bulkClearBtn">Clear selection</button>
    </div>
  `;
  document.getElementById("bulkClearBtn")?.addEventListener("click", () => {
    selectedSlugs.clear();
    renderPages(activePages);
  });
  document.getElementById("bulkExportBtn")?.addEventListener("click", () => {
    const slugs = Array.from(selectedSlugs);
    const blob = new Blob([slugs.join("\n")], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "selected-slugs.txt";
    a.click();
    URL.revokeObjectURL(a.href);
    window.AdminUI?.toastSuccess(`Exported ${slugs.length} slug(s)`);
  });
  document.getElementById("bulkRegenerateBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const slugs = Array.from(selectedSlugs);
    if (!slugs.length) return;
    const n = slugs.length;
    const ok = await (window.AdminUI && window.AdminUI.simpleConfirm
      ? window.AdminUI.simpleConfirm({
          title: `Regenerate HTML for ${n} live page${n === 1 ? "" : "s"}?`,
          warnText: "Live pages are rewritten immediately. No version snapshot is taken for this action.",
          details: `Rebuilds the public HTML of ${slugPreview(slugs)} from each page's stored source text using the current page template. Titles, URLs, listing status and dates are not changed.`,
          confirmLabel: `Regenerate ${n}`
        })
      : Promise.resolve(window.confirm(`Regenerate ${n} page(s)?`)));
    if (!ok) return;
    const run = async () => {
      const data = await window.adminSafeFetch("/api/admin/pages/bulk-regenerate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slugs, confirm: true })
      });
      if (!data || !data.success) {
        window.AdminUI?.toastError((data && data.message) || "Regenerate failed");
        return;
      }
      const summary = data.data && data.data.summary ? data.data.summary : {};
      window.AdminUI?.toastSuccess(`Regenerated ${summary.ok || 0}/${summary.requested || n}`);
      selectedSlugs.clear();
      await loadPageManager();
    };
    if (window.AdminUI && window.AdminUI.withLoading) await window.AdminUI.withLoading(btn, run, "Regenerating...");
    else await run();
  });
  document.getElementById("bulkDeleteBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const slugs = Array.from(selectedSlugs);
    if (!slugs.length) return;
    const ok = await confirmMoveSlugsToTrash(slugs);
    if (!ok) return;
    const run = async () => {
      let failed = 0;
      for (const slug of slugs) {
        const data = await window.adminSafeFetch(`/api/admin/pages/${encodeURIComponent(slug)}`, { method: "DELETE" });
        if (!data || !data.success) failed += 1;
      }
      if (failed) {
        window.AdminUI?.toastError(`Moved ${slugs.length - failed}/${slugs.length} to Trash. Some failed.`);
      } else {
        window.AdminUI?.toastSuccess(`Moved ${slugs.length} page(s) to Trash`);
      }
      selectedSlugs.clear();
      await loadPageManager();
    };
    if (window.AdminUI && window.AdminUI.withLoading) await window.AdminUI.withLoading(btn, run, "Moving...");
    else await run();
  });
}

// ================= STATS / PAGINATION =================

function renderPageManagerStats(pagination) {
  const el = document.getElementById("pageManagerStats");
  if (!el) return;
  const total = Number(pagination && pagination.total) || 0;
  if (!total) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.innerHTML = `
    <span class="saas-stat"><strong>${total}</strong> pages</span>
    <span class="saas-stat saas-stat--accent"><strong>${currentPage}</strong> / ${Math.max(1, Number(pagination.totalPages) || 1)} page</span>
  `;
}

function renderPagination(pagination) {
  const total = Number(pagination.total) || 0;
  totalItemCount = total;
  pageLimit = Number(pagination.limit) || 20;
  totalPageCount = Math.max(1, Number(pagination.totalPages) || 1);
  if (total === 0) totalPageCount = 1;

  renderPageManagerStats(pagination);

  const prev = document.getElementById("prevBtn");
  const next = document.getElementById("nextBtn");
  const nums = document.getElementById("pageNumbers");
  const summary = document.getElementById("paginationSummary");
  const nav = document.getElementById("pageManagerPagination");

  if (nav) {
    nav.classList.toggle("is-hidden", total === 0);
  }

  if (summary) {
    if (!total) {
      summary.textContent = "No pages match the current filters.";
    } else {
      const start = (currentPage - 1) * pageLimit + 1;
      const end = Math.min(currentPage * pageLimit, total);
      summary.textContent = `Showing ${start}–${end} of ${total} · Page ${currentPage} of ${totalPageCount}`;
    }
  }

  if (prev) prev.disabled = currentPage <= 1 || total === 0;
  if (next) next.disabled = currentPage >= totalPageCount || total === 0;
  if (!nums) return;
  nums.innerHTML = "";
  if (total === 0 || totalPageCount <= 1) return;

  const maxButtons = 7;
  let startPage = Math.max(1, currentPage - 3);
  let endPage = Math.min(totalPageCount, startPage + maxButtons - 1);
  startPage = Math.max(1, endPage - maxButtons + 1);
  for (let i = startPage; i <= endPage; i++) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = String(i);
    if (i === currentPage) b.classList.add("is-active");
    b.addEventListener("click", () => {
      if (currentPage === i) return;
      currentPage = i;
      loadPageManager({ scrollToTop: true });
    });
    nums.appendChild(b);
  }
}

function scrollPageListIntoView() {
  document.querySelector(".page-list-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

// ================= PAGE LIST =================

function makeActionGroup(modifier, ...nodes) {
  const group = document.createElement("span");
  group.className = `pm-actions__group pm-actions__group--${modifier}`;
  group.append(...nodes);
  return group;
}

function renderPages(pages) {
  const box = document.getElementById("pageList");
  if (!box) return;
  if (!pages.length) {
    selectedSlugs.clear();
    renderBulkBar();
    box.innerHTML = hasActiveFilters()
      ? `<div class="pm-empty"><strong>No pages match these filters</strong><p>Try a different listing status, tag or last-date filter.</p><button type="button" class="pm-btn" data-pm-reset>Reset filters</button></div>`
      : `<div class="admin-empty-state pm-empty"><strong>No published pages yet</strong><p>Pages appear here after their first publish from Generator.</p><a class="pm-btn" href="/generator">Open Generator</a></div>`;
    return;
  }
  const pageSlugs = pages.map((p) => String(p.slug || "").trim()).filter(Boolean);
  selectedSlugs = new Set(Array.from(selectedSlugs).filter((slug) => pageSlugs.includes(slug)));
  const allSelected = pageSlugs.length > 0 && pageSlugs.every((slug) => selectedSlugs.has(slug));
  const someSelected = !allSelected && pageSlugs.some((slug) => selectedSlugs.has(slug));
  box.innerHTML = `<div class="page-table-wrap"><div class="page-table"><div class="page-head"><div><input type="checkbox" id="selectAllPages" aria-label="Select all pages in this list"${allSelected ? " checked" : ""}></div><div>Page</div><div>Tag</div><div>Listing status</div><div>Updated</div><div>Actions</div></div></div></div>`;
  const selectAll = document.getElementById("selectAllPages");
  if (selectAll) selectAll.indeterminate = someSelected;
  const table = box.querySelector(".page-table");
  const frag = document.createDocumentFragment();
  pages.forEach((p) => {
    const row = document.createElement("div");
    const url = p.url || "/" + (p.slug || "");
    const slug = p.slug || "";
    // Listing section only — never treat as lifecycle stage.
    const statusLabel = normalizeStatusLabel(p.status);
    const statusClass = getStatusBadgeClass(statusLabel);
    const isChecked = selectedSlugs.has(slug);
    row.className = `page-row${isChecked ? " is-selected" : ""}`;
    const views = Number(p.views) || 0;
    const needsRepair = pageNeedsRecruitmentRepair(p);
    const recruitmentLabel =
      p.recruitmentTitle ||
      (!needsRepair && p.recruitment_id ? `Recruitment ID: ${p.recruitment_id}` : "");
    const stageLabel = needsRepair ? "—" : resolveAuthoritativeStageLabel(p);
    const pageId = Number(p.id);
    const hasPageId = Number.isInteger(pageId) && pageId > 0;
    const pageIdLabel = hasPageId ? `Page ID: ${pageId}` : "";
    const recruitmentMeta = needsRepair
      ? `<span class="page-row-meta page-row-meta--warn">REPAIR REQUIRED</span><span class="page-row-meta">Recruitment: Not Bound</span><span class="page-row-meta">Canonical Page: /${escapeAttr(slug)}</span>`
      : `<span class="page-row-meta">${
          !needsRepair && p.recruitment_id
            ? `Recruitment ID: ${escapeAttr(p.recruitment_id)}${p.recruitmentTitle ? ` · ${escapeAttr(p.recruitmentTitle)}` : ""}`
            : recruitmentLabel
              ? `Recruitment: ${escapeAttr(recruitmentLabel)}`
              : "Recruitment: —"
        }</span><span class="page-row-meta" title="Event authority (not listing status)">Current Stage: ${escapeAttr(stageLabel)}</span><span class="page-row-meta">Canonical Page: /${escapeAttr(slug)}</span>`;
    const mobileMeta = `<span class="pm-row-mobile-meta"><span class="badge ${statusClass}">${escapeAttr(statusLabel)}</span><span>${escapeAttr(p.category || "No tag")}</span><span>${escapeAttr(formatPageDate(pageUpdatedAt(p)))}</span></span>`;
    row.innerHTML = `<div><input type="checkbox" class="row-select" data-slug="${escapeAttr(slug)}" aria-label="Select ${escapeAttr(p.title || slug)}"${isChecked ? " checked" : ""}></div><div class="pm-cell-page"><span class="page-row-title" title="${escapeAttr(p.title || "")}">${escapeAttr(p.title)}</span><span class="page-row-slug" title="/${escapeAttr(slug)}">/${escapeAttr(slug)}</span>${
      pageIdLabel ? `<span class="page-row-id">${escapeAttr(pageIdLabel)}</span>` : ""
    }${mobileMeta}${recruitmentMeta}<span class="page-row-flags">${renderQualityFlags(p)}</span></div><div>${escapeAttr(p.category || "-")}</div><div><span class="badge ${statusClass}" title="Homepage/listing section only">${escapeAttr(statusLabel)}</span></div><div><span class="page-row-meta">${escapeAttr(formatPageDate(pageUpdatedAt(p)))}</span>${p.lastDate ? `<span class="page-row-meta">Last: ${escapeAttr(p.lastDate)}</span>` : ""}${views ? `<span class="page-row-meta">${views} views</span>` : ""}</div><div class="row-actions pm-actions"></div>`;
    const actions = row.querySelector(".row-actions");

    const edit = document.createElement("a");
    edit.href = "/generator?slug=" + encodeURIComponent(slug);
    edit.className = "row-action-btn row-action-btn--edit";
    edit.textContent = "Edit";
    const view = document.createElement("a");
    view.href = url;
    view.target = "_blank";
    view.rel = "noopener";
    view.className = "row-action-btn row-action-btn--view";
    view.textContent = "View";
    actions.append(makeActionGroup("live", edit, view));

    // History is read-only until a specific version is chosen inside the dialog.
    const context = [];
    if (!needsRepair && p.recruitment_id) {
      const openRec = document.createElement("a");
      openRec.href = `/admin/recruitments?recruitment_id=${encodeURIComponent(p.recruitment_id)}`;
      openRec.className = "row-action-btn";
      openRec.textContent = "Open Recruitment";
      context.push(openRec);
    } else {
      const repair = document.createElement("a");
      repair.href = "/admin/recruitments";
      repair.className = "row-action-btn row-action-btn--repair";
      repair.textContent = "Bind Recruitment";
      repair.title = "Human decision required — does not auto-bind";
      context.push(repair);
    }
    if (hasPageId) {
      const versionsBtn = document.createElement("button");
      versionsBtn.type = "button";
      versionsBtn.className = "row-action-btn row-action-btn--versions";
      versionsBtn.textContent = "Versions";
      versionsBtn.title = "View saved versions of this live page";
      versionsBtn.setAttribute("aria-haspopup", "dialog");
      versionsBtn.addEventListener("click", async () => {
        await openPageVersionHistory(p, versionsBtn);
      });
      context.push(versionsBtn);
    }
    actions.append(makeActionGroup("context", ...context));

    const del = document.createElement("button");
    del.type = "button";
    del.className = "row-action-btn row-action-btn--delete";
    del.textContent = "Trash";
    del.title = "Take this live page offline and move it to Trash (confirmation required)";
    del.addEventListener("click", async () => {
      await deletePage(slug, del);
    });
    actions.append(makeActionGroup("danger", del));
    frag.appendChild(row);
  });
  table.appendChild(frag);
  selectAll?.addEventListener("change", (e) => {
    const checked = Boolean(e.target && e.target.checked);
    pageSlugs.forEach((slug) => {
      if (checked) selectedSlugs.add(slug);
      else selectedSlugs.delete(slug);
    });
    renderPages(activePages);
  });
  box.querySelectorAll(".row-select").forEach((cb) => {
    cb.addEventListener("change", (e) => {
      const slug = String(e.target && e.target.getAttribute("data-slug") || "").trim();
      if (!slug) return;
      if (e.target.checked) selectedSlugs.add(slug);
      else selectedSlugs.delete(slug);
      renderPages(activePages);
    });
  });
  renderBulkBar();
}

async function deletePage(slug, triggerEl) {
  const confirmed = await confirmMoveSlugsToTrash([slug]);
  if (!confirmed) return;
  const run = async () => {
    const data = await window.adminSafeFetch(`/api/admin/pages/${encodeURIComponent(slug)}`, { method: "DELETE" });
    if (data && data.success) {
      selectedSlugs.delete(slug);
      window.AdminUI?.toastSuccess("Moved to Trash");
      await loadPageManager();
    } else {
      window.AdminUI?.toastError("Something went wrong");
    }
  };
  if (window.AdminUI && window.AdminUI.withLoading && triggerEl) {
    await window.AdminUI.withLoading(triggerEl, run, "Moving...");
  } else {
    await run();
  }
}

// ================= VERSION HISTORY (restore only from a chosen snapshot) =================

function snapshotReasonLabel(summary) {
  const s = String(summary || "").trim();
  if (!s) return "Saved snapshot";
  const pre = s.match(/^pre_restore_from_v(\d+)$/i);
  if (pre) return `Saved automatically before v${pre[1]} was restored`;
  if (s === "manual_publish_overwrite") return "Saved automatically before a manual publish replaced the page";
  if (s === "overwrite") return "Saved automatically before the page was overwritten";
  return labelizeEventType(s);
}

function versionNumberOf(row) {
  const v = row && (row.version != null ? row.version : row.version_number);
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function comparableText(v) {
  return String(v == null ? "" : v).trim().toLowerCase();
}

function snapshotDiffFromLive(snap, live) {
  const diffs = [];
  if (comparableText(snap.title) !== comparableText(live.title)) diffs.push("Title");
  if (comparableText(snap.status) !== comparableText(live.status)) diffs.push("Listing status");
  if (comparableText(snap.category) !== comparableText(live.category)) diffs.push("Tag");
  const snapDate = snap.last_date ? formatPageDate(snap.last_date) : "—";
  const liveDate = live.lastDate || live.last_date ? formatPageDate(live.lastDate || live.last_date) : "—";
  if (snapDate !== liveDate) diffs.push("Last date");
  return diffs;
}

function versionFieldsHtml({ title, status, category, lastDate }) {
  return `<dl class="pm-version__fields">
    <div><dt>Title</dt><dd>${escapeHtmlText(title || "—")}</dd></div>
    <div><dt>Listing status</dt><dd>${escapeHtmlText(status || "—")}</dd></div>
    <div><dt>Tag</dt><dd>${escapeHtmlText(category || "—")}</dd></div>
    <div><dt>Last date</dt><dd>${escapeHtmlText(lastDate ? formatPageDate(lastDate) : "—")}</dd></div>
  </dl>`;
}

function ensureVersionsDialog() {
  let host = document.getElementById("pmVersionsDialog");
  if (host) return host;
  host = document.createElement("div");
  host.id = "pmVersionsDialog";
  host.className = "pm-versions";
  host.hidden = true;
  host.innerHTML = `
    <div class="pm-versions__backdrop" data-pm-close></div>
    <section class="pm-versions__panel" role="dialog" aria-modal="true" aria-labelledby="pmVersionsTitle">
      <header class="pm-versions__head">
        <div class="pm-versions__heading">
          <p class="pm-versions__eyebrow">Version history · live page</p>
          <h2 class="pm-versions__title" id="pmVersionsTitle"></h2>
          <p class="pm-versions__sub" id="pmVersionsSub"></p>
        </div>
        <button type="button" class="pm-versions__close" data-pm-close aria-label="Close version history">×</button>
      </header>
      <div class="pm-versions__body" id="pmVersionsBody"></div>
      <footer class="pm-versions__foot"><button type="button" class="pm-btn pm-btn--ghost" data-pm-close>Close</button></footer>
    </section>`;
  document.body.appendChild(host);
  host.addEventListener("click", (e) => {
    if (e.target.closest("[data-pm-close]")) {
      closeVersionsDialog();
      return;
    }
    const restoreBtn = e.target.closest("[data-pm-restore]");
    if (restoreBtn) confirmAndRestoreVersion(Number(restoreBtn.getAttribute("data-pm-restore")), restoreBtn);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || host.hidden) return;
    // Escape belongs to the restore confirmation while it is open.
    if (document.body.classList.contains("admin-confirm-open")) return;
    closeVersionsDialog();
  });
  return host;
}

function closeVersionsDialog() {
  const host = document.getElementById("pmVersionsDialog");
  if (!host || host.hidden) return;
  host.hidden = true;
  document.body.classList.remove("pm-versions-open");
  const trigger = versionsDialogState && versionsDialogState.trigger;
  versionsDialogState = null;
  if (trigger && document.body.contains(trigger)) trigger.focus();
}

function renderVersionsBody() {
  const body = document.getElementById("pmVersionsBody");
  const st = versionsDialogState;
  if (!body || !st) return;
  const live = st.page;
  const liveCard = `<article class="pm-version pm-version--live">
      <div class="pm-version__head"><span class="pm-version__badge pm-version__badge--live">Live now</span><span class="pm-version__when">Updated ${escapeHtmlText(formatPageDate(pageUpdatedAt(live)))}</span></div>
      ${versionFieldsHtml({ title: live.title, status: live.status, category: live.category, lastDate: live.lastDate || live.last_date })}
    </article>`;
  const note = `<p class="pm-versions__note">A snapshot is saved automatically each time this live page is replaced (manual publish or restore). Viewing history changes nothing; restoring requires choosing a version and confirming.</p>`;
  if (!st.rows.length) {
    body.innerHTML = `${note}${liveCard}<div class="pm-versions__empty"><strong>No previous versions yet</strong><p>This page has not been replaced since snapshots began, so there is nothing to restore.</p></div>`;
    return;
  }
  const items = st.rows
    .map((row) => {
      const ver = versionNumberOf(row);
      if (!ver) return "";
      const snap = row.snapshot_json || row.snapshot || {};
      const when = formatDateTime(row.created_at || row.createdAt);
      const author = row.author ? ` · by ${escapeHtmlText(row.author)}` : "";
      const diffs = snapshotDiffFromLive(snap, live);
      const diffHtml = diffs.length
        ? `<p class="pm-version__diff">Differs from live: ${diffs.map((d) => `<span>${escapeHtmlText(d)}</span>`).join("")}</p>`
        : `<p class="pm-version__diff pm-version__diff--same">Same title, listing status, tag and last date as live — page content may still differ.</p>`;
      return `<li class="pm-versions__item pm-version">
        <div class="pm-version__head"><span class="pm-version__badge">v${ver}</span><span class="pm-version__when">${escapeHtmlText(when || "Unknown time")}${author}</span></div>
        <p class="pm-version__reason">${escapeHtmlText(snapshotReasonLabel(row.change_summary || row.changeSummary))}</p>
        ${versionFieldsHtml({ title: snap.title, status: snap.status, category: snap.category, lastDate: snap.last_date })}
        ${diffHtml}
        <div class="pm-version__actions"><button type="button" class="pm-btn pm-btn--restore" data-pm-restore="${ver}">Restore this version…</button></div>
      </li>`;
    })
    .join("");
  const more = st.total > st.rows.length ? ` · showing latest ${st.rows.length} of ${st.total}` : "";
  body.innerHTML = `${note}${liveCard}<h3 class="pm-versions__list-title">Previous versions (${st.total})${more}</h3><ol class="pm-versions__list">${items}</ol>`;
}

/**
 * Opens read-only history for a live page. Restore is offered per snapshot only,
 * with explicit typed confirmation; the server snapshots the current page first
 * and never deletes history.
 */
async function openPageVersionHistory(page, trigger) {
  const pageId = Number(page && page.id);
  const slug = String((page && page.slug) || "").trim();
  if (!Number.isInteger(pageId) || pageId <= 0) {
    window.AdminUI?.toastError("Page id missing — cannot list versions");
    return;
  }
  const host = ensureVersionsDialog();
  versionsDialogState = { page, pageId, slug, rows: [], total: 0, trigger: trigger || null };
  document.getElementById("pmVersionsTitle").textContent = page.title || `/${slug}`;
  document.getElementById("pmVersionsSub").textContent = `/${slug} · Page ID: ${pageId}`;
  document.getElementById("pmVersionsBody").innerHTML = `<p class="pm-versions__loading">Loading version history…</p>`;
  host.hidden = false;
  document.body.classList.add("pm-versions-open");
  host.querySelector(".pm-versions__close")?.focus();

  const list = await window.adminSafeFetch(
    `/api/admin/enterprise-persistence/versions/page/${encodeURIComponent(pageId)}?limit=20`
  );
  if (!versionsDialogState || versionsDialogState.pageId !== pageId) return;
  if (!list || !list.success) {
    document.getElementById("pmVersionsBody").innerHTML = `<p class="pm-versions__error">${escapeHtmlText((list && list.message) || "Could not load version history.")}</p>`;
    return;
  }
  const rows = Array.isArray(list.data)
    ? list.data
    : Array.isArray(list.data && list.data.data)
      ? list.data.data
      : Array.isArray(list.data && list.data.rows)
        ? list.data.rows
        : [];
  const total = Number(list.data && list.data.pagination && list.data.pagination.total) || rows.length;
  versionsDialogState.rows = rows.filter((r) => versionNumberOf(r));
  versionsDialogState.total = Math.max(total, versionsDialogState.rows.length);
  renderVersionsBody();
}

async function confirmAndRestoreVersion(version, triggerEl) {
  const st = versionsDialogState;
  if (!st || !Number.isInteger(version) || version <= 0) return;
  const row = st.rows.find((r) => versionNumberOf(r) === version);
  if (!row) return;
  const { pageId, slug } = st;
  const snap = row.snapshot_json || row.snapshot || {};
  const when = formatDateTime(row.created_at || row.createdAt);
  const details =
    `The live public page /${slug} (Page ID: ${pageId}) will be overwritten with version ${version}` +
    `${when ? ` saved ${when}` : ""}${snap.title ? ` (“${snap.title}”)` : ""}. ` +
    "Its title, page content, listing status, tag and last date are replaced by that snapshot. " +
    "The current live version is saved as a new snapshot first, so you can switch back from this history. Nothing is deleted.";
  const ok = await (window.AdminUI && window.AdminUI.typedConfirm
    ? window.AdminUI.typedConfirm({
        title: `Restore version ${version} to the live page?`,
        warnText: "This changes the live public page immediately.",
        details,
        requireText: "RESTORE",
        confirmLabel: `Restore v${version} to live`,
        variant: "safe"
      })
    : Promise.resolve(window.confirm(`${details}\n\nRestore v${version} now?`)));
  if (!ok) return;
  const run = async () => {
    const result = await window.adminSafeFetch(
      `/api/admin/enterprise-persistence/versions/page/${encodeURIComponent(pageId)}/restore/${encodeURIComponent(version)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true })
      }
    );
    if (result && result.success) {
      window.AdminUI?.toastSuccess(`Restored /${slug} to v${version}`);
      closeVersionsDialog();
      await loadPageManager();
    } else {
      window.AdminUI?.toastError((result && result.message) || "Restore failed");
    }
  };
  if (window.AdminUI && window.AdminUI.withLoading && triggerEl) {
    await window.AdminUI.withLoading(triggerEl, run, "Restoring...");
  } else {
    await run();
  }
}

// ================= LOAD =================

async function loadPageManager(opts = {}) {
  const box = document.getElementById("pageList");
  if (!box) return;
  renderFilterUi();
  box.innerHTML = pageListSkeletonHtml();
  const data = await window.adminSafeFetch(`/api/admin/pages?${buildPagesQuery()}`);
  if (!data || !data.success) {
    box.innerHTML = `<p class="dashboard-error">Could not load pages.</p>`;
    renderPagination({ total: 0, totalPages: 0, limit: pageLimit });
    return;
  }
  activePages = data.data || [];
  const pagination = data.pagination || { totalPages: 1, page: 1, total: 0, limit: pageLimit };
  const total = Number(pagination.total) || 0;
  if (activePages.length === 0 && currentPage > 1 && total > 0) {
    currentPage = Math.max(1, currentPage - 1);
    return loadPageManager(opts);
  }
  if (pagination.page) {
    currentPage = Math.max(1, Number(pagination.page) || 1);
  }
  populateFiltersFromMeta(data.meta);
  renderFilterUi();
  renderPages(activePages);
  renderPagination(pagination);
  if (opts.scrollToTop) scrollPageListIntoView();
  window.AdminPageToolbar?.markUpdated?.();
}

function initSearch() {
  let searchTimer;
  let suggestTimer;
  const searchPageEl = document.getElementById("searchPage");
  const suggestBox = document.getElementById("searchSuggestions");
  if (!searchPageEl) return;
  searchPageEl.addEventListener("input", function () {
    clearTimeout(searchTimer);
    clearTimeout(suggestTimer);
    const raw = this.value;
    const v = raw.trim();
    document.getElementById("pageSearchClear")?.classList.toggle("is-hidden", !v);
    suggestTimer = setTimeout(async () => {
      if (!suggestBox) return;
      if (v.length < 2) return (suggestBox.innerHTML = "");
      try {
        const res = await fetch(`/api/search-suggest?q=${encodeURIComponent(v)}`);
        if (!res.ok) return;
        const data = await res.json();
        if (!Array.isArray(data)) return (suggestBox.innerHTML = "");
        const escQ = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        suggestBox.innerHTML = data.slice(0, 12).map((item) => {
          const u = (item.url || "#").replace(/"/g, "&quot;");
          const t = String(item.title || "");
          const marked = escQ ? escapeAttr(t).replace(new RegExp(`(${escQ})`, "gi"), "<mark>$1</mark>") : escapeAttr(t);
          return `<div class="suggest-row"><a href="${u}">${marked}</a></div>`;
        }).join("");
      } catch {
        suggestBox.innerHTML = "";
      }
    }, 220);
    searchTimer = setTimeout(() => {
      currentFilters.search = raw.trim();
      applyFilterChange();
    }, 400);
  });
}

document.getElementById("prevBtn")?.addEventListener("click", () => {
  if (currentPage > 1) {
    currentPage--;
    loadPageManager({ scrollToTop: true });
  }
});
document.getElementById("nextBtn")?.addEventListener("click", () => {
  if (currentPage < totalPageCount) {
    currentPage++;
    loadPageManager({ scrollToTop: true });
  }
});
document.getElementById("managerRefreshBtn")?.addEventListener("click", () => loadPageManager());

document.getElementById("listingStatusChips")?.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-listing-status]");
  if (!btn) return;
  const value = btn.getAttribute("data-listing-status") || "";
  if (value === currentFilters.status) return;
  currentFilters.status = value;
  applyFilterChange();
});

document.getElementById("expiryFilterChips")?.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-expiry]");
  if (!btn) return;
  const value = btn.getAttribute("data-expiry") || "";
  if (value === currentFilters.expiry) return;
  currentFilters.expiry = value;
  applyFilterChange();
});

document.getElementById("categoryFilter")?.addEventListener("change", (e) => {
  currentFilters.category = e.target.value;
  applyFilterChange();
});

document.getElementById("pmActiveFilters")?.addEventListener("click", (event) => {
  const chip = event.target.closest("[data-clear-filter]");
  if (!chip) return;
  clearFilter(chip.getAttribute("data-clear-filter"));
  applyFilterChange();
});

document.querySelector(".page-manager")?.addEventListener("click", (event) => {
  if (event.target.closest("[data-pm-reset]")) resetAllFilters();
});

document.getElementById("sortOrder")?.addEventListener("change", (e) => {
  sortOrder = e.target.value === "asc" ? "asc" : "desc";
  applyFilterChange();
});

document.getElementById("pageSearchClear")?.addEventListener("click", () => {
  clearFilter("search");
  applyFilterChange();
});

initSearch();
window.adminPageRefreshHandler = () => loadPageManager();

(function initFiltersFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const expiry = params.get("expiry");
  if (expiry && ["closing_soon", "expired", "no_last_date"].includes(expiry)) {
    currentFilters.expiry = expiry;
  }
  const status = params.get("status");
  if (status) currentFilters.status = status.trim().toLowerCase();
  const q = params.get("q");
  if (q) {
    currentFilters.search = q;
    const input = document.getElementById("searchPage");
    if (input) input.value = q;
    document.getElementById("pageSearchClear")?.classList.remove("is-hidden");
  }
})();

loadPageManager();
