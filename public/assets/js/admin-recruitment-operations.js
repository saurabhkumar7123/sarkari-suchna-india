(function () {
  "use strict";

  const PAGE_SIZE = 20;
  const EVENT_TYPES = [
    "notification", "short_notification", "correction", "exam_date", "city_intimation",
    "admit_card", "answer_key", "objection", "result", "final_result", "dv", "medical", "joining"
  ];
  const FILTER_SURFACE = "recruitments";
  let listPage = 1;
  let listTotal = 0;
  let selected = null;
  let events = [];
  let linkedPages = [];
  let linkedUpdates = [];
  let linkedReviews = [];
  let draftBinding = null;
  let canonicalState = null;
  const selectedIds = new Set();
  let identityEditMode = false;
  let listView = "live";
  const IDENTITY_FIELD_IDS = [
    "recruitmentTitle",
    "recruitmentSlug",
    "recruitmentDepartment",
    "recruitmentPostName",
    "recruitmentAdvertisement",
    "recruitmentCycleYear"
  ];

  const byId = (id) => document.getElementById(id);
  const escapeHtml = (value) => String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const labelize = (value) => String(value || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  // A recruitment is either Open or Closed; the stage comes from the Event Timeline.
  const isClosed = (row) => String(row?.lifecycle_state || "").toLowerCase() === "closed";
  const isRecruitmentInTrash = (row) => Boolean(row && (row.inTrash === true || row.in_trash === true || row.trashed_at));
  const openCloseLabel = (row) => (isClosed(row) ? "Closed" : "Open");
  const lifecycleKey = (row) => String(row?.lifecycle_state || "announced").toLowerCase();
  const isUnpublished = (row) => !Array.isArray(row?.public_titles) || row.public_titles.length === 0;
  const recruitmentStatusMeta = (row) => {
    if (isRecruitmentInTrash(row)) return { key: "closed", label: "In Trash" };
    if (isClosed(row)) return { key: "closed", label: "Closed" };
    if (lifecycleKey(row) === "announced") return { key: "upcoming", label: "Upcoming" };
    if (isUnpublished(row)) return { key: "draft", label: "Draft" };
    return { key: "active", label: "Active" };
  };
  const openCloseHtml = (row) => {
    const meta = recruitmentStatusMeta(row);
    return `<span class="rom-status is-${isClosed(row) ? "closed" : "open"} ws-badge ws-badge--${meta.key}">${meta.label}</span>`;
  };
  // Event status is set by the workflow (Manual Publish, discarded update) and is shown as history only.
  const EVENT_HISTORY_NOTES = {
    active: "Published (current stage)",
    superseded: "Published earlier",
    cancelled: "Cancelled (update discarded)",
    pending: "Not published yet"
  };
  const eventHistoryNote = (event) => EVENT_HISTORY_NOTES[String(event?.status || "").toLowerCase()] || "Not published yet";
  // Labels for events the server refused to delete. Eligibility itself comes from canDelete.
  const EVENT_PROTECTION_REASONS = {
    active: "Current published stage",
    superseded: "Earlier published stage",
    cancelled: "Discarded stage update"
  };
  const EVENT_BLOCK_REASONS = {
    event_published_stage: "Published stage history",
    event_pages: "A page names this stage",
    event_published_drafts: "A published draft names this stage",
    event_workspace: "An update names this stage",
    event_page_versions: "A page version names this stage",
    event_not_pending: "Stage history is kept"
  };
  const eventProtectionCopy = (event) => {
    const status = String(event?.status || "").toLowerCase();
    const code = String(event?.deleteBlockedCode || "");
    const historyStatus = status === "active" || status === "superseded" || status === "cancelled";
    const reason = EVENT_PROTECTION_REASONS[status]
      || EVENT_BLOCK_REASONS[code]
      || "Stage history is kept";
    return {
      badge: historyStatus || code === "event_published_stage" || code === "event_not_pending" ? "Protected History" : "Protected",
      reason
    };
  };
  // Events are numbered 1, 2, 3 … within each recruitment; the global id stays visible for support.
  const eventRef = (event) => (event && event.event_no != null ? `Event ${Number(event.event_no)} (ID #${event.id})` : `Event #${event && event.id}`);
  const truncateText = (value, max) => {
    const text = String(value || "").trim();
    if (!text) return "";
    if (text.length <= max) return text;
    return `${text.slice(0, Math.max(0, max - 1))}…`;
  };
  let syncingUrl = false;
  let accordionWired = false;

  function message(text, isError) {
    const el = byId("operationsMessage");
    el.hidden = !text;
    el.textContent = text || "";
    el.classList.toggle("is-error", Boolean(isError));
  }

  function notifyLocal(type, text, href) {
    window.AdminOpsNotifications?.push({ type, text, href: href || "/admin/recruitments" });
  }

  function currentFilters() {
    return {
      search: byId("recruitmentSearch").value.trim(),
      cycle_year: byId("recruitmentYearFilter").value
    };
  }

  function applyFiltersToForm(filters) {
    if (!filters) return;
    byId("recruitmentSearch").value = filters.search || "";
    byId("recruitmentYearFilter").value = filters.cycle_year || "";
  }

  function persistCurrentFilters() {
    window.AdminOpsSearch?.persistFilters(FILTER_SURFACE, currentFilters());
  }

  function renderRecentSearches() {
    const host = byId("recruitmentRecentSearches");
    if (!host || !window.AdminOpsSearch) return;
    const recent = window.AdminOpsSearch.recentSearches(8).filter((r) => r.context === FILTER_SURFACE || r.context === "global");
    host.innerHTML = recent.map((r) => `<option value="${escapeHtml(r.query)}"></option>`).join("");
  }

  function renderSavedFilters() {
    const bar = byId("savedFiltersBar");
    const list = byId("savedFiltersList");
    if (!bar || !list || !window.AdminOpsSearch) return;
    const saved = window.AdminOpsSearch.listSavedFilters(FILTER_SURFACE);
    if (!saved.length) {
      bar.hidden = true;
      list.innerHTML = "";
      return;
    }
    bar.hidden = false;
    list.innerHTML = saved.map((f) =>
      `<span class="rom-saved-chip" data-saved-id="${escapeHtml(f.id)}">${escapeHtml(f.name)}
        <button type="button" data-delete-saved="${escapeHtml(f.id)}" aria-label="Remove saved filter">×</button>
      </span>`
    ).join("");
    list.querySelectorAll("[data-saved-id]").forEach((chip) => {
      chip.addEventListener("click", (e) => {
        if (e.target.closest("[data-delete-saved]")) return;
        const entry = saved.find((f) => f.id === chip.dataset.savedId);
        if (!entry) return;
        applyFiltersToForm(entry.filters);
        listPage = 1;
        loadRecruitments();
      });
    });
    list.querySelectorAll("[data-delete-saved]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        window.AdminOpsSearch.deleteSavedFilter(btn.dataset.deleteSaved);
        renderSavedFilters();
      });
    });
  }

  function updateBulkBar() {
    const bar = byId("recruitmentBulkBar");
    const count = selectedIds.size;
    // Contextual: only show bulk toolbar when at least one row is selected.
    if (bar) bar.hidden = count === 0;
    const label = byId("bulkSelectedCount");
    if (label) label.textContent = `${count} selected`;
    const selectAll = byId("bulkSelectAll");
    if (selectAll) {
      const boxes = Array.from(document.querySelectorAll(".rom-row-check"));
      selectAll.checked = boxes.length > 0 && boxes.every((b) => b.checked);
      selectAll.indeterminate = count > 0 && !selectAll.checked;
    }
  }

  function getUiMode() {
    const detail = byId("recruitmentDetailPanel");
    const detailVisible = detail && !detail.hidden;
    if (!detailVisible) return "list";
    const hasId = Boolean(byId("recruitmentId")?.value || selected?.id);
    if (!hasId) return "create";
    if (identityEditMode) return "edit";
    return "view";
  }

  function truncateTitle(value, max) {
    const text = String(value || "").trim();
    if (!text) return "Recruitment";
    if (text.length <= max) return text;
    return `${text.slice(0, Math.max(0, max - 1))}…`;
  }

  function syncUiContext() {
    const mode = getUiMode();
    document.body.dataset.romMode = mode;
    document.body.classList.toggle("rom-mode-list", mode === "list");
    document.body.classList.toggle("rom-mode-create", mode === "create");
    document.body.classList.toggle("rom-mode-view", mode === "view");
    document.body.classList.toggle("rom-mode-edit", mode === "edit");
    if (window.AdminStandalonePages && typeof window.AdminStandalonePages.syncNav === "function") {
      window.AdminStandalonePages.syncNav();
    }
    const pageWorkspace = document.body.dataset.rmSection && document.body.dataset.rmSection !== "recruitments";

    const pageTitle = byId("romPageTitle") || document.querySelector(".admin-title");
    const pageEyebrow = byId("romPageEyebrow");
    const pageSub = byId("romPageSub");
    const newBtn = byId("newRecruitmentBtn");
    const tabs = byId("romDetailTabs");
    const detailHeader = byId("romDetailHeader");
    const editBtn = byId("editRecruitmentIdentityBtn");
    const openCloseBtn = byId("recruitmentOpenCloseBtn");
    const moveToTrashBtn = byId("recruitmentMoveToTrashBtn");
    const restoreBtn = byId("recruitmentRestoreBtn");
    const permanentDeleteBtn = byId("recruitmentPermanentDeleteBtn");
    const cancelBtn = byId("cancelRecruitmentBtn");
    const saveBtn = byId("saveRecruitmentBtn");
    const formActions = byId("recruitmentIdentityEditActions");
    const lastUpdated = byId("adminLastUpdated");
    const countText = byId("recruitmentCount")?.textContent || `${listTotal} recruitment${listTotal === 1 ? "" : "s"}`;

    if (formActions) {
      formActions.hidden = true;
      formActions.setAttribute("aria-hidden", "true");
    }

    if (mode === "list") {
      if (pageWorkspace) return;
      if (pageEyebrow) {
        pageEyebrow.hidden = true;
        pageEyebrow.textContent = "Recruitments";
      }
      if (pageTitle) pageTitle.textContent = "Recruitments";
      if (pageSub) {
        pageSub.hidden = false;
        pageSub.textContent = countText;
      }
      if (newBtn) newBtn.hidden = false;
      if (tabs) tabs.hidden = true;
      if (detailHeader) detailHeader.hidden = true;
      if (editBtn) editBtn.hidden = true;
      if (openCloseBtn) openCloseBtn.hidden = true;
      if (moveToTrashBtn) moveToTrashBtn.hidden = true;
      if (restoreBtn) restoreBtn.hidden = true;
      if (permanentDeleteBtn) permanentDeleteBtn.hidden = true;
      if (cancelBtn) cancelBtn.hidden = true;
      if (saveBtn) saveBtn.hidden = true;
      if (lastUpdated) lastUpdated.hidden = false;
      syncRecruitmentListViews();
      return;
    }

    // Detail modes: page header (#romPageHeader) is hidden — identity lives in .rom-detail-header.
    if (pageWorkspace) return;
    if (pageEyebrow) {
      pageEyebrow.hidden = true;
      pageEyebrow.textContent = "Recruitments";
    }
    if (newBtn) newBtn.hidden = true;
    if (lastUpdated) lastUpdated.hidden = true;
    if (detailHeader) detailHeader.hidden = false;

    if (mode === "create") {
      if (pageTitle) pageTitle.textContent = "New Recruitment";
      if (pageSub) pageSub.hidden = true;
      if (tabs) tabs.hidden = true;
      if (editBtn) editBtn.hidden = true;
      if (openCloseBtn) openCloseBtn.hidden = true;
      if (moveToTrashBtn) moveToTrashBtn.hidden = true;
      if (restoreBtn) restoreBtn.hidden = true;
      if (permanentDeleteBtn) permanentDeleteBtn.hidden = true;
      if (cancelBtn) cancelBtn.hidden = false;
      if (saveBtn) {
        saveBtn.hidden = false;
        saveBtn.textContent = "Save";
      }
      openAccordionSection("overview");
      return;
    }

    const name = selected?.title || byId("romDetailTitle")?.textContent || "Recruitment";
    if (pageTitle) {
      pageTitle.textContent = truncateTitle(name, 64);
      pageTitle.title = name;
    }
    if (pageSub) pageSub.hidden = true;

    if (mode === "view") {
      if (tabs) tabs.hidden = false;
      if (editBtn) editBtn.hidden = false;
      const inTrash = isRecruitmentInTrash(selected);
      if (openCloseBtn) {
        const closed = isClosed(selected);
        openCloseBtn.hidden = inTrash;
        openCloseBtn.textContent = closed ? "Reopen" : "Close";
        openCloseBtn.classList.toggle("rom-warn", !closed);
        openCloseBtn.classList.toggle("rom-success", closed);
        openCloseBtn.classList.remove("rom-danger");
      }
      if (moveToTrashBtn) moveToTrashBtn.hidden = !canMoveSelectedRecruitmentToTrash();
      if (restoreBtn) restoreBtn.hidden = !inTrash;
      if (permanentDeleteBtn) permanentDeleteBtn.hidden = !inTrash;
      if (cancelBtn) cancelBtn.hidden = true;
      if (saveBtn) saveBtn.hidden = true;
      return;
    }

    // edit — identity-only; hide workflow tabs / archive / new
    if (tabs) tabs.hidden = true;
    if (editBtn) editBtn.hidden = true;
    if (openCloseBtn) openCloseBtn.hidden = true;
    if (moveToTrashBtn) moveToTrashBtn.hidden = true;
    if (restoreBtn) restoreBtn.hidden = true;
    if (permanentDeleteBtn) permanentDeleteBtn.hidden = true;
    if (cancelBtn) cancelBtn.hidden = false;
    if (saveBtn) {
      saveBtn.hidden = false;
      saveBtn.textContent = "Save";
    }
    openAccordionSection("overview");
  }

  async function api(url, options) {
    const opts = { ...(options || {}) };
    const method = String(opts.method || "GET").toUpperCase();
    if (opts.body && typeof opts.body !== "string") {
      opts.headers = { ...(opts.headers || {}), "Content-Type": "application/json" };
      opts.body = JSON.stringify(opts.body);
    }
    const response = typeof window.fetchAdminWithCsrf === "function"
      ? await window.fetchAdminWithCsrf(url, opts)
      : await fetch(url, { credentials: "include", ...opts });
    if (response.status === 401) {
      window.location.href = "/login?reason=expired";
      throw new Error("Admin session expired");
    }
    const body = await response.json().catch(() => null);
    if (!response.ok || !body || body.success === false) {
      const err = new Error(body?.message || `Request failed (${response.status})`);
      err.status = response.status;
      err.code = typeof body?.code === "string" ? body.code : null;
      err.blockers = Array.isArray(body?.blockers) ? body.blockers : null;
      err.blocked = Array.isArray(body?.blocked) ? body.blocked : null;
      err.recommendedAction = body?.recommendedAction || null;
      throw err;
    }
    return body;
  }

  function listQuery() {
    const params = new URLSearchParams({ page: String(listPage), limit: String(PAGE_SIZE) });
    const filters = currentFilters();
    if (filters.search) params.set("search", filters.search);
    if (filters.cycle_year) params.set("cycle_year", filters.cycle_year);
    params.set("in_trash", listView === "trash" ? "1" : "0");
    return params.toString();
  }

  // Published Public Page Titles only — pages.title values already attached as public_titles.
  // A blank stored title stays blank (shown as —). Slug and Recruitment Name are never used here.
  function publicTitleCell(row) {
    const titles = Array.isArray(row?.public_titles) ? row.public_titles : [];
    if (!titles.length) {
      return '<span class="rom-public-title rom-public-title--none">Not Published</span>';
    }
    const items = titles.map((title) => {
      const text = title == null ? "" : String(title);
      const visible = text.trim() ? text.trim() : "—";
      return `<li class="rom-public-title" title="${escapeHtml(text.trim())}">${escapeHtml(visible)}</li>`;
    }).join("");
    return `<ul class="rom-public-titles">${items}</ul>`;
  }

  function syncRecruitmentTableHead() {
    const head = byId("recruitmentRows")?.closest("table")?.querySelector("thead tr");
    if (!head) return;
    head.innerHTML = `<th class="rom-check-col"></th><th class="rom-id-col">Recruitment ID</th><th>Recruitment Name</th><th>Public Title</th><th>Organization</th><th>Exam / post</th><th>Year</th><th>Status</th><th>Actions</th>`;
  }

  function renderRecruitments(rows) {
    const host = byId("recruitmentRows");
    const trashView = listView === "trash";
    const colCount = 9;
    syncRecruitmentTableHead();
    if (!rows.length) {
      host.innerHTML = `<tr><td colspan="${colCount}" class="rom-empty">${trashView ? "Trash is empty." : "No recruitments found."}</td></tr>`;
      updateBulkBar();
      return;
    }
    host.innerHTML = rows.map((row) => {
      const checked = selectedIds.has(Number(row.id)) ? "checked" : "";
      const titleFull = String(row.title || "");
      const titleShort = truncateText(titleFull, 72);
      const canTrash = !trashView && isClosed(row) && !isRecruitmentInTrash(row);
      const actions = trashView
        ? `<td data-label="Actions"><div class="rom-row-actions">
            <button type="button" class="header-action-btn header-action-btn--primary rom-success" data-trash-restore="${escapeHtml(row.id)}">Restore</button>
            <button type="button" class="header-action-btn header-action-btn--danger rom-danger" data-trash-delete="${escapeHtml(row.id)}">Permanent Delete</button>
          </div></td>`
        : `<td data-label="Actions"><div class="rom-row-actions">${
            canTrash
              ? `<button type="button" class="header-action-btn rom-warn" data-list-trash="${escapeHtml(row.id)}">Move to Trash</button>`
              : ""
          }</div></td>`;
      return `<tr data-id="${row.id}" class="${selected?.id === row.id ? "is-selected" : ""}">
      <td><input type="checkbox" class="rom-row-check" data-bulk-id="${row.id}" ${checked} aria-label="Select ${escapeHtml(row.title)}"></td>
      <td class="rom-id-cell" data-label="Recruitment ID"><span class="rom-rec-id" title="Recruitment ID">${escapeHtml(row.id)}</span></td>
      <td data-label="Recruitment Name"><div class="ws-identity"><strong class="ws-identity__title" title="${escapeHtml(titleFull)}">${escapeHtml(titleShort || "—")}</strong><span class="ws-identity__meta"><span>${escapeHtml(row.slug || "—")}</span><span>ID ${escapeHtml(row.id)}</span></span></div></td>
      <td class="rom-public-title-cell" data-label="Public Title">${publicTitleCell(row)}</td>
      <td data-label="Organization">${escapeHtml(row.department || "—")}</td>
      <td data-label="Exam / post">${escapeHtml(row.post_name || "—")}</td>
      <td data-label="Year">${escapeHtml(row.cycle_year || "—")}</td>
      <td data-label="Status">${openCloseHtml(row)}</td>
      ${actions}
    </tr>`;
    }).join("");
    host.querySelectorAll("tr[data-id]").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest(".rom-row-check") || e.target.closest("[data-trash-restore]") || e.target.closest("[data-trash-delete]") || e.target.closest("[data-list-trash]")) return;
        selectRecruitment(row.dataset.id);
      });
    });
    host.querySelectorAll("[data-trash-restore]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = Number(btn.getAttribute("data-trash-restore"));
        const row = rows.find((item) => Number(item.id) === id);
        restoreRecruitmentFromTrash(id, (row && row.title) || `Recruitment ID: ${id}`);
      });
    });
    host.querySelectorAll("[data-trash-delete]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        permanentDeleteRecruitment(Number(btn.getAttribute("data-trash-delete")));
      });
    });
    host.querySelectorAll("[data-list-trash]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = Number(btn.getAttribute("data-list-trash"));
        const row = rows.find((item) => Number(item.id) === id);
        moveRecruitmentToTrashFromList(row || { id, title: `Recruitment ID: ${id}` });
      });
    });
    host.querySelectorAll(".rom-row-check").forEach((box) => {
      box.addEventListener("change", () => {
        const id = Number(box.dataset.bulkId);
        if (box.checked) selectedIds.add(id);
        else selectedIds.delete(id);
        updateBulkBar();
      });
      box.addEventListener("click", (e) => e.stopPropagation());
    });
    updateBulkBar();
  }

  async function loadRecruitments() {
    try {
      const filters = currentFilters();
      if (filters.search) window.AdminOpsSearch?.rememberSearch(filters.search, FILTER_SURFACE);
      persistCurrentFilters();
      renderRecentSearches();
      const body = await api(`/api/admin/recruitments?${listQuery()}`);
      listTotal = Number(body.pagination?.total) || 0;
      renderRecruitments(body.data || []);
      const pages = Math.max(1, Math.ceil(listTotal / PAGE_SIZE));
      byId("recruitmentCount").textContent = listView === "trash"
        ? `${listTotal} recruitment${listTotal === 1 ? "" : "s"} in Trash`
        : `${listTotal} recruitment${listTotal === 1 ? "" : "s"}`;
      const pageSub = byId("romPageSub");
      if (pageSub && getUiMode() === "list") pageSub.textContent = byId("recruitmentCount").textContent;
      byId("recruitmentPageLabel").textContent = `Page ${listPage} of ${pages}`;
      byId("recruitmentPrev").disabled = listPage <= 1;
      byId("recruitmentNext").disabled = listPage >= pages;
      if (getUiMode() === "list") syncUiContext();
    } catch (err) {
      message(err.message, true);
    }
  }

  async function confirmBulk(action, count) {
    const titles = {
      archive: `Close ${count} recruitment(s)?`,
      restore: `Reopen ${count} closed recruitment(s)?`,
      category_update: `Update category/department for ${count} recruitment(s)?`,
      assignment: `Assign ${count} recruitment(s)?`,
      delete: `Permanently delete ${count} recruitment(s)? This cannot be undone.`
    };
    const title = titles[action] || `Apply ${action} to ${count} item(s)?`;
    if (window.AdminUI?.simpleConfirm) {
      return window.AdminUI.simpleConfirm({
        title: "Confirm bulk action",
        details: title,
        warnText: action === "delete" ? "Permanent action — data cannot be recovered." : "Please confirm this bulk operation.",
        confirmLabel: action === "delete" ? "Delete" : "Confirm",
        variant: action === "delete" ? "danger" : "default"
      });
    }
    if (window.AdminUI?.confirmDelete && action === "delete") {
      return window.AdminUI.confirmDelete({ title: "Confirm bulk delete", count });
    }
    return window.confirm(title);
  }

  async function applyBulkAction() {
    const action = byId("bulkActionSelect").value;
    const ids = Array.from(selectedIds);
    if (!action) {
      message("Choose a bulk action first.", true);
      return;
    }
    if (!ids.length) {
      message("Select at least one recruitment.", true);
      return;
    }

    const payload = { action, ids, confirm: true };

    if (action === "restore") {
      payload.lifecycle_state = "open";
    }
    if (action === "category_update") {
      const category = window.prompt("Category / department value:", "");
      if (category == null) return;
      payload.category = category.trim();
    }
    if (action === "assignment") {
      const assignee = window.prompt("Assignee label:", "");
      if (!assignee || !assignee.trim()) return;
      payload.assignee = assignee.trim();
    }
    if (action === "delete" && window.AdminDeleteGuide) {
      try {
        const checks = await Promise.all(ids.map(async (id) => {
          const body = await api(`/api/admin/recruitments/${id}/delete-check`);
          return body.data;
        }));
        if (checks.some((check) => !check.canDelete)) {
          await window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildRecruitmentBatchGuide(checks));
          return;
        }
      } catch (err) {
        message(err.message, true);
        return;
      }
    }

    const ok = await confirmBulk(action, ids.length);
    if (!ok) return;

    if (action === "delete") {
      const reason =
        window.AdminUI && typeof window.AdminUI.reasonConfirm === "function"
          ? await window.AdminUI.reasonConfirm({
              title: `Reason for permanently deleting ${ids.length} recruitment(s)`,
              details: `Selected IDs: ${ids.join(", ")}. Permanent delete works only when a recruitment has no events, pages, drafts, reviews, workspaces, monitored updates or page versions. Use Bulk Archive when any of those exist. Nothing linked is detached.`,
              warnText: "Permanent action — data cannot be recovered. This reason is kept in the audit log.",
              minLength: 10,
              confirmLabel: "Delete permanently",
              variant: "danger"
            })
          : (() => {
              const typed = window.prompt("Reason for the permanent delete (at least 10 characters, kept in the audit log):", "");
              return typed == null || !String(typed).trim() ? false : String(typed).trim();
            })();
      if (!reason) return;
      // Backend still requires confirm_ids matching the selection; supply them after UI confirmation.
      payload.confirm_ids = ids.join(", ");
      payload.reason = String(reason).trim();
    }

    try {
      const body = await api("/api/admin/recruitments/bulk", { method: "POST", body: payload });
      const summary = body.data?.summary || {};
      const actionLabel = { archive: "close", restore: "reopen" }[action] || action;
      message(`Bulk ${actionLabel}: ${summary.ok || 0} ok, ${summary.skipped || 0} skipped, ${summary.failed || 0} failed.`);
      notifyLocal(
        window.AdminOpsNotifications?.TYPES?.BULK_ACTION || "bulk_action",
        `Bulk ${actionLabel} completed (${summary.ok || 0}/${summary.requested || ids.length})`,
        "/admin/recruitments"
      );
      selectedIds.clear();
      byId("bulkActionSelect").value = "";
      if (action === "delete" && selected && ids.includes(Number(selected.id))) {
        closeRecruitmentDetail({ replaceUrl: true });
      }
      await loadRecruitments();
    } catch (err) {
      if (action === "delete" && err && err.code === "recruitment_delete_blocked" && window.AdminDeleteGuide && Array.isArray(err.blocked) && err.blocked.length) {
        const checks = err.blocked.map((row) => ({
          recruitmentId: row.id,
          title: `Recruitment ID: ${row.id}`,
          canDelete: false,
          recommendedAction: "archive",
          blockers: row.blockers || []
        }));
        await window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildRecruitmentBatchGuide(checks));
        return;
      }
      message(err.message, true);
    }
  }

  function syncListDetailChrome(detailVisible) {
    const layout = document.querySelector(".rom-layout");
    const listPanel = document.querySelector(".rom-list-panel");
    if (layout) {
      layout.classList.toggle("rom-layout--list-only", !detailVisible);
      layout.classList.toggle("rom-layout--detail-only", detailVisible);
    }
    document.body.classList.toggle("rom-recruitment-detail-active", detailVisible);
    if (listPanel) {
      listPanel.hidden = detailVisible;
      listPanel.setAttribute("aria-hidden", detailVisible ? "true" : "false");
    }
    syncUiContext();
  }

  function setEditorVisible(visible, { keepSection } = {}) {
    const empty = byId("recruitmentEmpty");
    const editor = byId("recruitmentEditor");
    const detail = byId("recruitmentDetailPanel") || document.querySelector(".rom-detail-panel");
    if (empty) {
      empty.hidden = true;
      empty.setAttribute("aria-hidden", "true");
    }
    if (editor) editor.hidden = !visible;
    if (detail) detail.hidden = !visible;
    syncListDetailChrome(visible);
    if (visible && keepSection) {
      openAccordionSection(keepSection);
    } else if (visible) {
      resetAccordionToOverview();
      const header = byId("romDetailHeader");
      if (header && !header.hidden) header.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function accordionSections() {
    return Array.from(document.querySelectorAll("#romAccordionGroup details.rom-acc[data-rom-acc]"));
  }

  function syncDetailTabs(activeName) {
    const tabs = document.querySelectorAll("#romDetailTabs [data-rom-tab]");
    tabs.forEach((tab) => {
      const on = tab.getAttribute("data-rom-tab") === activeName;
      tab.classList.toggle("is-active", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
    });
  }

  function openAccordionSection(name) {
    const sections = accordionSections();
    if (!sections.length) return;
    const known = sections.some((el) => el.getAttribute("data-rom-acc") === name);
    const target = known ? name : "overview";
    sections.forEach((el) => {
      el.open = el.getAttribute("data-rom-acc") === target;
    });
    syncDetailTabs(target);
    document.dispatchEvent(new CustomEvent("recruitment:tab", { detail: { tab: target } }));
  }

  function resetAccordionToOverview() {
    openAccordionSection("overview");
  }

  function wireExclusiveAccordion() {
    if (accordionWired) return;
    const group = byId("romAccordionGroup");
    if (!group) return;
    accordionWired = true;
    group.addEventListener("click", (event) => {
      const summary = event.target && event.target.closest
        ? event.target.closest("summary.rom-acc__summary")
        : null;
      if (!summary || !group.contains(summary)) return;
      const section = summary.closest("details.rom-acc");
      if (!section) return;
      // Browser toggles open state after this click handler; enforce exclusivity next tick.
      setTimeout(() => {
        if (!section.open) return;
        const name = section.getAttribute("data-rom-acc") || "overview";
        accordionSections().forEach((el) => {
          if (el !== section) el.open = false;
        });
        syncDetailTabs(name);
        document.dispatchEvent(new CustomEvent("recruitment:tab", { detail: { tab: name } }));
      }, 0);
    });
  }

  function wireDetailTabs() {
    const nav = byId("romDetailTabs");
    if (!nav || nav.dataset.wired === "1") return;
    nav.dataset.wired = "1";
    nav.addEventListener("click", (event) => {
      const tab = event.target && event.target.closest ? event.target.closest("[data-rom-tab]") : null;
      if (!tab || !nav.contains(tab)) return;
      event.preventDefault();
      // Workflow tabs belong to VIEW only — not create/edit identity flows.
      if (getUiMode() !== "view") return;
      openAccordionSection(tab.getAttribute("data-rom-tab") || "overview");
    });
  }

  function syncRecruitmentUrl(id, { replace, mode } = {}) {
    if (syncingUrl) return;
    const url = new URL(window.location.href);
    if (id) {
      url.searchParams.delete("id");
      url.searchParams.delete("mode");
      url.searchParams.set("recruitment_id", String(id));
    } else if (mode === "create") {
      url.searchParams.delete("recruitment_id");
      url.searchParams.delete("id");
      url.searchParams.set("mode", "create");
    } else {
      url.searchParams.delete("recruitment_id");
      url.searchParams.delete("id");
      url.searchParams.delete("mode");
    }
    if (listView === "trash") url.searchParams.set("view", "trash");
    else url.searchParams.delete("view");
    const next = `${url.pathname}${url.search}${url.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (next === current) return;
    syncingUrl = true;
    try {
      const state = { recruitmentId: id || null, mode: id ? "view" : (mode || "list") };
      if (replace) window.history.replaceState(state, "", next);
      else window.history.pushState(state, "", next);
    } finally {
      syncingUrl = false;
    }
  }

  function updateDetailHeader(row) {
    const idLabel = byId("romDetailIdLabel");
    const titleEl = byId("romDetailTitle");
    const metaEl = byId("romDetailMetaLine");
    const statusEl = byId("romDetailStatusText");
    const advancedHint = byId("romAdvancedIdHint");
    if (!row?.id) {
      if (idLabel) idLabel.textContent = "New Recruitment";
      if (titleEl) titleEl.textContent = "Create recruitment record";
      if (metaEl) metaEl.textContent = "";
      if (statusEl) {
        statusEl.textContent = "—";
        statusEl.className = "rom-status";
      }
      if (advancedHint) advancedHint.textContent = "—";
      return;
    }
    const org = row.department || "—";
    const post = row.post_name || "—";
    const year = row.cycle_year || "—";
    if (idLabel) idLabel.textContent = `Recruitment ID: ${row.id}`;
    if (titleEl) {
      const full = row.title || `Recruitment ID: ${row.id}`;
      titleEl.textContent = full;
      titleEl.title = full;
    }
    if (metaEl) metaEl.textContent = `${org} · ${post} · ${year}`;
    if (statusEl) {
      statusEl.textContent = isRecruitmentInTrash(row) ? "In Trash" : openCloseLabel(row);
      statusEl.className = `rom-status is-${isClosed(row) || isRecruitmentInTrash(row) ? "closed" : "open"}`;
    }
    if (advancedHint) advancedHint.textContent = String(row.id);
  }

  function closeRecruitmentDetail({ replaceUrl } = {}) {
    selected = null;
    events = [];
    linkedPages = [];
    linkedUpdates = [];
    linkedReviews = [];
    draftBinding = null;
    canonicalState = null;
    setEditorVisible(false);
    fillRecruitmentForm(null);
    setIdentityEditMode(false);
    renderEvents();
    renderLifecycleLinks();
    renderDraftBinding();
    if (window.AdminSharedPreview) window.AdminSharedPreview.clear();
    syncRecruitmentUrl(null, { replace: Boolean(replaceUrl) });
    loadRecruitments();
  }

  function canonicalPageResolution() {
    if (!linkedPages.length) {
      // The detail API lists live pages only; a canonical page in Trash is still this recruitment's page.
      if (canonicalState && canonicalState.status === "in_trash" && canonicalState.page) {
        return { status: "in_trash", page: canonicalState.page, message: "IN TRASH (offline)" };
      }
      return { status: "none", page: null, message: "Not linked" };
    }
    if (linkedPages.length === 1) {
      return { status: "unique", page: linkedPages[0], message: "PUBLISHED" };
    }
    return {
      status: "ambiguous",
      page: linkedPages[0],
      message: `${linkedPages.length} pages linked — resolve canonical mapping`
    };
  }

  function selectAuthoritativeEventClient(eventList) {
    const list = Array.isArray(eventList) ? eventList.filter(Boolean) : [];
    const excluded = new Set(["superseded", "cancelled"]);
    const eligible = list.filter((e) => !excluded.has(String(e.status || "").toLowerCase()));
    const byNewest = (a, b) => {
      const sa = Number(a.sequence_order);
      const sb = Number(b.sequence_order);
      const seqA = Number.isFinite(sa) ? sa : -1;
      const seqB = Number.isFinite(sb) ? sb : -1;
      if (seqB !== seqA) return seqB - seqA;
      return (Number(b.id) || 0) - (Number(a.id) || 0);
    };
    for (const preferred of ["active", "pending"]) {
      const matches = eligible
        .filter((e) => String(e.status || "").toLowerCase() === preferred)
        .sort(byNewest);
      if (matches.length) return matches[0];
    }
    return null;
  }

  function currentStageLabel() {
    const active = selectAuthoritativeEventClient(events);
    if (active) return labelize(active.event_type);
    return labelize(selected?.lifecycle_state || "announced");
  }

  function computeRepairState() {
    if (!selected?.id) return null;
    const canonical = canonicalPageResolution();
    const activeEvent = selectAuthoritativeEventClient(events);
    const unpublished = (draftBinding && draftBinding.drafts
      ? draftBinding.drafts
      : []
    ).filter((d) => String(d.status || "").toLowerCase() !== "published");

    if (canonical.status === "in_trash") {
      return {
        reason: "page_in_trash",
        title: "Canonical page is in Trash (offline)",
        detail:
          "The public URL is offline but the page, its slug, version history and stage events are kept. No second page is created: Add Stage is blocked until the page is restored.",
        action: "Restore it in Actions → Canonical Page (reason required).",
        recruitment: selected.title || `Recruitment ID: ${selected.id}`,
        event: activeEvent ? labelize(activeEvent.event_type) : "—",
        draft: unpublished[0] ? unpublished[0].title || `Draft ID: ${unpublished[0].id}` : "—",
        page: `/${canonical.page.slug} (in Trash)`
      };
    }
    if (canonical.status === "ambiguous") {
      return {
        reason: "ambiguous_page",
        title: "REPAIR REQUIRED — ambiguous canonical pages",
        detail:
          "Multiple pages linked. Never guess. Human must select the single canonical public page before publish/update.",
        action: "Check the Data integrity report on the Recruitments list (manual review). Pages are never moved automatically.",
        recruitment: selected.title || `Recruitment ID: ${selected.id}`,
        event: activeEvent ? labelize(activeEvent.event_type) : "—",
        draft: unpublished[0] ? unpublished[0].title || `Draft ID: ${unpublished[0].id}` : "—",
        page: canonical.page ? `/${canonical.page.slug}` : "—"
      };
    }
    if (canonical.status === "none") {
      const hasDownstream = events.some((e) =>
        ["admit_card", "answer_key", "result", "final_result", "correction"].includes(
          String(e.event_type || "").toLowerCase()
        )
      );
      if (hasDownstream) {
        return {
          reason: "missing_page",
          title: "REPAIR REQUIRED — missing canonical page",
          detail:
            "Admit Card / Result / Answer Key updates are BLOCKED until the canonical Notification page is linked. Do not create a status-only page.",
          action: "Publish the Notification from this recruitment's draft (Generator → Manual Publish); that publish creates or links the canonical page.",
          recruitment: selected.title || `Recruitment ID: ${selected.id}`,
          event: activeEvent ? labelize(activeEvent.event_type) : "—",
          draft: unpublished[0] ? unpublished[0].title || `Draft ID: ${unpublished[0].id}` : "—",
          page: "Not linked"
        };
      }
    }
    return null;
  }

  function renderRepairBanner() {
    const host = byId("lifecycleRepairBanner");
    if (!host) return;
    const repair = computeRepairState();
    if (!repair) {
      host.hidden = true;
      host.innerHTML = "";
      return;
    }
    host.hidden = false;
    host.innerHTML = `
      <div class="rom-repair-banner__head"><strong>${escapeHtml(repair.title)}</strong></div>
      <p class="rom-repair-banner__reason"><strong>Reason:</strong> ${escapeHtml(repair.reason)}</p>
      <p>${escapeHtml(repair.detail)}</p>
      <div class="rom-bind">
        <div class="rom-bind__row"><span class="rom-bind__label">Current Recruitment</span><span class="rom-bind__value">${escapeHtml(repair.recruitment)}</span></div>
        <div class="rom-bind__row"><span class="rom-bind__label">Current Event</span><span class="rom-bind__value">${escapeHtml(repair.event)}</span></div>
        <div class="rom-bind__row"><span class="rom-bind__label">Current Draft</span><span class="rom-bind__value">${escapeHtml(repair.draft)}</span></div>
        <div class="rom-bind__row"><span class="rom-bind__label">Current Page</span><span class="rom-bind__value">${escapeHtml(repair.page)}</span></div>
        <div class="rom-bind__row"><span class="rom-bind__label">Required action</span><span class="rom-bind__value">${escapeHtml(repair.action)}</span></div>
      </div>`;
  }

  function renderLifecycleOverview() {
    const host = byId("recruitmentLifecycleOverview");
    if (!host) return;
    if (!selected?.id) {
      host.hidden = true;
      updateDetailHeader(null);
      return;
    }
    host.hidden = false;
    updateDetailHeader(selected);
    const titleEl = byId("lifecycleOverviewTitle");
    const metaEl = byId("lifecycleOverviewMeta");
    const statusEl = byId("lifecycleOverviewStatus");
    if (titleEl) titleEl.textContent = selected.title || "Recruitment";
    if (metaEl) {
      const org = selected.department || "—";
      const year = selected.cycle_year || "—";
      metaEl.textContent = `Organization: ${org} · Year: ${year} · Recruitment ID: ${selected.id}`;
    }
    if (statusEl) {
      statusEl.textContent = openCloseLabel(selected);
      statusEl.className = `rom-status is-${isClosed(selected) ? "closed" : "open"}`;
    }

    const canonical = canonicalPageResolution();
    const pageEl = byId("lifecycleCanonicalPage");
    const pageStatusEl = byId("lifecycleCanonicalStatus");
    if (pageEl) {
      if (canonical.status === "none") {
        pageEl.textContent = "Not linked";
        pageEl.removeAttribute("title");
      } else if (canonical.status === "in_trash") {
        const slug = `/${canonical.page.slug}`;
        pageEl.textContent = `${truncateText(slug, 48)} — In Trash`;
        pageEl.title = `${slug} — In Trash`;
      } else {
        const slug = `/${canonical.page.slug}`;
        pageEl.textContent = truncateText(slug, 56);
        pageEl.title = slug;
      }
    }
    if (pageStatusEl) {
      pageStatusEl.textContent =
        canonical.status === "unique"
          ? "Status: PUBLISHED"
          : canonical.status === "in_trash"
            ? "Status: IN TRASH — offline; slug, versions and stage events are kept"
            : canonical.status === "ambiguous"
              ? canonical.message
              : "Status: —";
      pageStatusEl.classList.toggle("is-warn", canonical.status === "ambiguous" || canonical.status === "in_trash");
    }

    const glanceDraft = byId("romGlanceDraft");
    const glanceDraftMeta = byId("romGlanceDraftMeta");
    if (glanceDraft) {
      const binding = draftBinding || {};
      const list = binding.drafts || [];
      const primary = list.find((d) => Number(d.id) === Number(binding.primaryDraftId)) || list[0];
      glanceDraft.textContent = primary ? `Draft ID: ${primary.id}` : "No draft";
      glanceDraft.title = primary?.title || "";
      if (glanceDraftMeta) {
        const status = labelize(primary?.status || "draft");
        const workflow = binding.workflowStateLabel || "Draft Created";
        glanceDraftMeta.textContent = primary
          ? (status.toLowerCase() === String(workflow).toLowerCase() ? workflow : `${status} · ${workflow}`)
          : "Created in the Generator or Draft Review";
      }
    }

    const stageEl = byId("lifecycleCurrentStage");
    if (stageEl) {
      const auth = selectAuthoritativeEventClient(events);
      stageEl.textContent = auth
        ? `${labelize(auth.event_type)} (${eventRef(auth)} · ${eventHistoryNote(auth)})`
        : `${currentStageLabel()} (cached projection)`;
    }

    renderRepairBanner();

    const checklist = byId("lifecycleStageChecklist");
    if (checklist) {
      const milestoneTypes = ["notification", "admit_card", "answer_key", "result", "final_result"];
      const present = new Map(
        events.map((e) => [String(e.event_type || "").toLowerCase(), e])
      );
      const rows = milestoneTypes.map((type) => {
        const ev = present.get(type);
        const done = Boolean(ev);
        const mark = done ? "✓" : "○";
        const status = ev ? eventHistoryNote(ev) : "not started";
        const idMeta = ev ? ` · ${eventRef(ev)}` : "";
        return `<li class="${done ? "is-done" : "is-pending"}"><span class="rom-stage-mark">${mark}</span> ${escapeHtml(labelize(type))} <small>${escapeHtml(status)}${escapeHtml(idMeta)}</small></li>`;
      });
      const extras = events.filter(
        (e) => !milestoneTypes.includes(String(e.event_type || "").toLowerCase())
      );
      extras.forEach((ev) => {
        rows.push(
          `<li class="is-done"><span class="rom-stage-mark">✓</span> ${escapeHtml(labelize(ev.event_type))} <small>${escapeHtml(eventHistoryNote(ev))} · ${escapeHtml(eventRef(ev))}</small></li>`
        );
      });
      checklist.innerHTML = rows.join("") || '<li class="rom-empty">No events yet</li>';
    }

    const binding = draftBinding || {};
    const drafts = binding.drafts || [];
    const pending = drafts.filter((d) => String(d.status || "draft").toLowerCase() === "draft");
    const published = drafts.filter((d) => String(d.status || "").toLowerCase() === "published");
    const pendingHost = byId("lifecyclePendingDrafts");
    const publishedHost = byId("lifecyclePublishedHistory");
    if (pendingHost) {
      pendingHost.innerHTML = pending.length
        ? pending
            .map((d) => {
              const event = events.find((e) => Number(e.id) === Number(d.recruitmentEventId));
              const titleFull = d.title || "Untitled draft";
              return `<article class="rom-draft-chip">
                <p class="rom-rel-ids"><span>Draft ID: ${escapeHtml(d.id)}</span>${event ? `<span>${escapeHtml(eventRef(event))}</span>` : ""}</p>
                <strong title="${escapeHtml(titleFull)}">${escapeHtml(truncateText(titleFull, 64))}</strong>
                <span>Event: ${escapeHtml(event ? labelize(event.event_type) : "—")}</span>
                <span class="rom-overview-meta">Status: ${escapeHtml(d.status || "draft")}</span>
              </article>`;
            })
            .join("")
        : '<p class="rom-empty">No pending drafts</p>';
    }
    if (publishedHost) {
      publishedHost.innerHTML = published.length
        ? published
            .map((d) => {
              const titleFull = d.title || "Untitled";
              return `<article class="rom-draft-chip is-published">
                <p class="rom-rel-ids"><span>Draft ID: ${escapeHtml(d.id)}</span></p>
                <strong title="${escapeHtml(titleFull)}">${escapeHtml(truncateText(titleFull, 64))}</strong>
                <span class="rom-overview-meta">Published history</span>
              </article>`;
            })
            .join("")
        : linkedUpdates.length
          ? linkedUpdates
              .slice(0, 5)
              .map((u) => {
                const titleFull = u.title || "Update";
                const updateId = u.id != null ? u.id : u.update_id;
                return `<article class="rom-draft-chip is-published"><p class="rom-rel-ids">${updateId != null ? `<span>Update ID: ${escapeHtml(updateId)}</span>` : ""}</p><strong title="${escapeHtml(titleFull)}">${escapeHtml(truncateText(titleFull, 64))}</strong><span class="rom-overview-meta">${escapeHtml(labelize(u.recruitmentEventType || u.recruitment_event_type || "update"))}</span></article>`;
              })
              .join("")
          : '<p class="rom-empty">No published history yet</p>';
    }
  }

  function setIdentityEditMode(editing) {
    identityEditMode = Boolean(editing);
    const form = byId("recruitmentForm");
    const hasId = Boolean(byId("recruitmentId")?.value);
    const isCreate = !hasId;

    if (form) {
      form.classList.toggle("rom-form--readonly", !identityEditMode);
      form.dataset.identityMode = identityEditMode ? (isCreate ? "create" : "edit") : "view";
    }

    IDENTITY_FIELD_IDS.forEach((id) => {
      const el = byId(id);
      if (!el) return;
      if (el.tagName === "SELECT") {
        el.disabled = !identityEditMode;
      } else {
        el.readOnly = !identityEditMode;
      }
    });

    syncUiContext();
  }

  function enterIdentityEditMode() {
    if (!byId("recruitmentId")?.value && !selected?.id) {
      setIdentityEditMode(true);
      return;
    }
    openAccordionSection("overview");
    setIdentityEditMode(true);
    byId("recruitmentTitle")?.focus();
  }

  function cancelIdentityEdit() {
    if (selected?.id) {
      fillRecruitmentForm(selected);
      setIdentityEditMode(false);
      return;
    }
    closeRecruitmentDetail({ replaceUrl: true });
  }

  function fillRecruitmentForm(row) {
    byId("recruitmentId").value = row?.id || "";
    byId("recruitmentTitle").value = row?.title || "";
    byId("recruitmentSlug").value = row?.slug || "";
    byId("recruitmentDepartment").value = row?.department || "";
    byId("recruitmentPostName").value = row?.post_name || "";
    byId("recruitmentAdvertisement").value = row?.advertisement_no || "";
    byId("recruitmentCycleYear").value = row?.cycle_year || "";
    byId("recruitmentFormTitle").textContent = row?.id ? "Recruitment details" : "New Recruitment";
    const overview = byId("recruitmentLifecycleOverview");
    if (overview) overview.hidden = !row?.id;
    updateDetailHeader(row);
    // Existing recruitment → read-only by default. New recruitment → editable.
    setIdentityEditMode(!row?.id);
  }

  function updateWorkflow() {
    // Workflow step chrome was removed; keep a no-op so callers stay safe.
    const steps = document.querySelectorAll("[data-workflow-step]");
    if (!steps.length) return;
    let current = "recruitment";
    if (selected?.id) {
      if (!events.length) current = "events";
      else if (!linkedPages.length) current = "links";
      else if (draftBinding && draftBinding.drafts && draftBinding.drafts.length) current = "review";
      else current = "links";
    }
    const order = ["recruitment", "events", "links", "review"];
    const index = order.indexOf(current);
    steps.forEach((el) => {
      const step = el.getAttribute("data-workflow-step");
      const i = order.indexOf(step);
      el.classList.toggle("is-complete", i >= 0 && i < index);
      el.classList.toggle("is-current", i === index);
    });
  }

  // Any further pending draft (legacy, before Single Draft) still opens from Actions.
  function renderOtherDraftActions(drafts, primary) {
    const host = byId("romOtherDraftActions");
    if (!host) return;
    const others = (drafts || []).filter(
      (d) => String(d.status || "draft").toLowerCase() === "draft" && (!primary || Number(d.id) !== Number(primary.id))
    );
    host.hidden = others.length === 0;
    host.innerHTML = others.length
      ? `<p class="rom-overview-meta">Other pending drafts of this recruitment:</p><div class="rom-form-actions rom-actions-row">${others
          .map(
            (d) =>
              `<a class="header-action-btn rom-secondary" href="/generator?draftId=${encodeURIComponent(d.id)}" title="${escapeHtml(d.title || "")}">Open Draft (Draft ID: ${escapeHtml(d.id)})</a>`
          )
          .join("")}</div>`
      : "";
  }

  function renderDraftBinding() {
    const statusEl = byId("draftBindingStatus");
    const workflowEl = byId("draftWorkflowLine");
    const openReview = byId("openEditorialReviewBtn");
    const bindVisual = byId("romBindingVisual");
    const openGen = byId("openBoundDraftGeneratorBtn");
    const summary = byId("romDraftSummary");
    if (!selected?.id) {
      statusEl.textContent = "No Draft";
      statusEl.className = "rom-status";
      workflowEl.textContent = "Workflow: —";
      openReview.href = "/admin/editorial-review";
      if (summary) summary.textContent = "No recruitment draft yet.";
      if (openGen) {
        openGen.href = "/generator";
        openGen.textContent = "Open Generator";
      }
      renderOtherDraftActions([], null);
      if (bindVisual) {
        bindVisual.innerHTML = `
          <div class="rom-bind__row"><span class="rom-bind__label">Draft</span><span class="rom-bind__value">—</span></div>
          <div class="rom-bind__row"><span class="rom-bind__label">Recruitment</span><span class="rom-bind__value">—</span></div>
          <div class="rom-bind__row"><span class="rom-bind__label">Event</span><span class="rom-bind__value">—</span></div>
          <div class="rom-bind__row"><span class="rom-bind__label">Canonical Public Page</span><span class="rom-bind__value">—</span></div>
          <div class="rom-bind__row"><span class="rom-bind__label">Status</span><span class="rom-bind__value">Not linked</span></div>`;
      }
      renderLifecycleOverview();
      return;
    }
    const binding = draftBinding || {};
    const status = binding.bindingStatus || "no_draft";
    statusEl.textContent = binding.bindingStatusLabel || "No Draft";
    statusEl.className = `rom-status is-${status}`;
    workflowEl.textContent = `Workflow: ${binding.workflowStateLabel || "Draft Created"}`;
    openReview.href = `/admin/editorial-review?recruitment_id=${encodeURIComponent(selected.id)}`;

    const drafts = binding.drafts || [];
    const primary = drafts.find((d) => Number(d.id) === Number(binding.primaryDraftId)) || drafts[0];
    const canonical = canonicalPageResolution();
    const primaryEvent = primary
      ? events.find((e) => Number(e.id) === Number(primary.recruitmentEventId))
      : null;
    if (openGen) {
      if (primary && primary.id) {
        openGen.href = `/generator?draftId=${encodeURIComponent(primary.id)}`;
        openGen.textContent = "Open Generator";
      } else {
        openGen.href = "/generator";
        openGen.textContent = "Open Generator";
      }
    }
    if (summary) {
      if (primary && primary.id) {
        summary.innerHTML = `<p><strong>Draft ID: ${escapeHtml(primary.id)}</strong> — ${escapeHtml(primary.title || "Untitled")}</p><p class="rom-overview-meta">Status: ${escapeHtml(labelize(primary.status || "draft"))}</p>`;
      } else {
        summary.textContent = "No recruitment draft yet. Add Stage creates one only when this recruitment has none.";
      }
    }
    renderOtherDraftActions(drafts, primary);
    if (bindVisual) {
      const draftLabel = primary
        ? `${truncateText(primary.title || "Untitled", 48)} (Draft ID: ${primary.id})`
        : "—";
      const eventLabel = primaryEvent
        ? `${labelize(primaryEvent.event_type)} (${eventRef(primaryEvent)})`
        : "—";
      const pageLabel =
        canonical.status === "none"
          ? "Not linked"
          : `/${canonical.page.slug}${canonical.status === "ambiguous" ? " (ambiguous)" : ""}`;
      const statusLabel = primary
        ? labelize(primary.status || "draft")
        : "Not linked";
      bindVisual.innerHTML = `
        <div class="rom-bind__row"><span class="rom-bind__label">Recruitment</span><span class="rom-bind__value">Recruitment ID: ${escapeHtml(selected.id)} · ${escapeHtml(truncateText(selected.title || "Recruitment", 48))}</span></div>
        <div class="rom-bind__row"><span class="rom-bind__label">Draft</span><span class="rom-bind__value" title="${escapeHtml(primary?.title || "")}">${escapeHtml(draftLabel)}</span></div>
        <div class="rom-bind__row"><span class="rom-bind__label">Event</span><span class="rom-bind__value">${escapeHtml(eventLabel)}</span></div>
        <div class="rom-bind__row"><span class="rom-bind__label">Canonical Public Page</span><span class="rom-bind__value">${escapeHtml(pageLabel)}</span></div>
        <div class="rom-bind__row"><span class="rom-bind__label">Status</span><span class="rom-bind__value">${escapeHtml(statusLabel)}</span></div>`;
    }
    renderLifecycleOverview();
    updateWorkflow();
  }

  async function loadDraftBinding() {
    if (!selected?.id) {
      draftBinding = null;
      renderDraftBinding();
      return;
    }
    try {
      const body = await api(`/api/admin/recruitments/${selected.id}/draft-binding`);
      draftBinding = body.data;
      renderDraftBinding();
    } catch (err) {
      draftBinding = null;
      renderDraftBinding();
      message(err.message, true);
    }
  }

  function renderEvents() {
    const host = byId("eventTimeline");
    if (!events.length) {
      host.innerHTML = '<li class="rom-empty">No lifecycle events yet.</li>';
      renderLifecycleOverview();
      updateWorkflow();
      return;
    }
    host.innerHTML = events.map((event) => {
      const done = ["active", "superseded"].includes(String(event.status || "").toLowerCase());
      const deletable = event.canDelete === true;
      const protection = deletable ? null : eventProtectionCopy(event);
      const deleteControl = deletable
        ? `<button type="button" class="rom-row-btn is-danger rom-row-btn--danger" data-delete-event="${escapeHtml(event.id)}">Delete</button>`
        : `<span class="rom-protect">
            <span class="rom-protect__badge">${escapeHtml(protection.badge)}</span>
            <button type="button" class="rom-row-btn rom-row-btn--history" data-view-event-history="${escapeHtml(event.id)}">View History</button>
            <span class="rom-protect__reason">${escapeHtml(protection.reason)}</span>
          </span>`;
      return `<li data-event-id="${event.id}" class="${done ? "is-done" : "is-pending"}${deletable ? "" : " is-protected"}">
      <span class="rom-timeline__order" title="Stage order ${escapeHtml(event.sequence_order)}">${done ? "✓" : "○"} ${escapeHtml(event.event_no != null ? event.event_no : event.sequence_order)}</span>
      <span><strong>${escapeHtml(labelize(event.event_type))}</strong><br><small class="rom-overview-meta">${escapeHtml(eventHistoryNote(event))} · ${escapeHtml(eventRef(event))}</small></span>
      <span class="rom-row-actions">
        <button type="button" class="rom-row-btn rom-row-btn--edit" data-edit-event="${escapeHtml(event.id)}">Edit</button>
        ${deleteControl}
      </span>
    </li>`;
    }).join("");
    host.querySelectorAll("[data-edit-event]").forEach((button) => button.addEventListener("click", () => editEvent(button.dataset.editEvent)));
    host.querySelectorAll("[data-delete-event]").forEach((button) => button.addEventListener("click", () => deleteEvent(button.dataset.deleteEvent)));
    host.querySelectorAll("[data-view-event-history]").forEach((button) => button.addEventListener("click", () => viewEventHistory(button.dataset.viewEventHistory)));
    renderLifecycleOverview();
    updateWorkflow();
  }

  function renderLifecycleLinks() {
    const updateRows = byId("lifecycleUpdateRows");
    const reviewRows = byId("lifecycleReviewRows");
    if (updateRows) {
      if (!linkedUpdates.length) {
        updateRows.innerHTML = '<tr><td colspan="4" class="rom-empty">No linked updates.</td></tr>';
      } else {
        updateRows.innerHTML = linkedUpdates
          .map((row) => {
            const updateId = row.id != null ? row.id : row.update_id;
            const titleFull = row.title || "—";
            return `<tr>
            <td><span class="rom-rec-id">Update ID: ${escapeHtml(updateId != null ? updateId : "—")}</span><br><small>${escapeHtml(labelize(row.recruitmentEventType || row.recruitment_event_type || "update"))}</small></td>
            <td><strong title="${escapeHtml(titleFull)}">${escapeHtml(truncateText(titleFull, 56))}</strong></td>
            <td>${escapeHtml(labelize(row.recruitmentEventType || row.recruitment_event_type || "—"))}</td>
            <td>${escapeHtml(row.siteName || row.site_id || "—")}</td>
          </tr>`;
          })
          .join("");
      }
    }
    if (reviewRows) {
      if (!linkedReviews.length) {
        reviewRows.innerHTML = '<tr><td colspan="4" class="rom-empty">No linked reviews.</td></tr>';
      } else {
        reviewRows.innerHTML = linkedReviews
          .map((row) => {
            const reviewId = row.id != null ? row.id : row.review_id;
            const titleFull = row.title || row.update_title || "—";
            return `<tr>
            <td><span class="rom-rec-id">Review ID: ${escapeHtml(reviewId != null ? reviewId : "—")}</span><br><small>${escapeHtml(labelize(row.event_type || "Review"))}</small></td>
            <td><span class="rrq-status is-${escapeHtml(String(row.status || "").toLowerCase())}">${escapeHtml(
              row.status || "—"
            )}</span></td>
            <td>${escapeHtml(labelize(row.event_type || "—"))}</td>
            <td title="${escapeHtml(titleFull)}">${escapeHtml(truncateText(titleFull, 48))}</td>
          </tr>`;
          })
          .join("");
      }
    }
  }

  function focusEventTimeline() {
    openAccordionSection("actions");
    const section = byId("recruitmentEventsSection") || byId("eventTimeline");
    if (!section) return;
    section.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function handleEventTimelineHash() {
    const hash = String(window.location.hash || "").replace(/^#/, "");
    if (hash === "canonicalPageLifecycle" && selected?.id) {
      // A page in Trash is opened here to be restored; otherwise the link is for viewing the page.
      const inTrash = canonicalPageResolution().status === "in_trash";
      openAccordionSection(inTrash ? "actions" : "overview");
      byId(inTrash ? "rmCanonicalActionsCard" : "canonicalPageLifecycle")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (hash !== "eventTimeline") return;
    if (selected?.id) {
      focusEventTimeline();
      return;
    }
    message("Select a recruitment to view its Event Timeline.", false);
  }

  async function selectRecruitment(id, { syncUrl, keepSection } = {}) {
    try {
      const body = await api(`/api/admin/recruitments/${id}/detail?limit=50`);
      selected = body.data.recruitment;
      events = body.data.events || [];
      linkedPages = body.data.pages || [];
      linkedUpdates = body.data.updates || [];
      linkedReviews = body.data.reviews || [];
      canonicalState = await api(`/api/admin/recruitments/${encodeURIComponent(id)}/canonical-page`)
        .then((res) => (res && res.data) || null)
        .catch(() => null);
      if (!keepSection) hideManualUpdateFeedback();
      setEditorVisible(true, { keepSection });
      fillRecruitmentForm(selected);
      renderEvents();
      renderLifecycleLinks();
      await loadDraftBinding();
      await loadRecruitments();
      if (window.AdminSharedPreview) await window.AdminSharedPreview.show(selected.id);
      document.dispatchEvent(
        new CustomEvent("recruitment:selected", { detail: { recruitment: selected, events, pages: linkedPages, canonicalPage: canonicalState } })
      );
      if (syncUrl !== false) syncRecruitmentUrl(selected.id);
      if (String(window.location.hash || "").replace(/^#/, "") === "eventTimeline") {
        focusEventTimeline();
      }
    } catch (err) {
      message(err.message, true);
    }
  }

  function newRecruitment() {
    // Create flow is list-only — never start from an open existing recruitment detail.
    if (selected?.id) return;
    selected = null;
    events = [];
    linkedPages = [];
    linkedUpdates = [];
    linkedReviews = [];
    draftBinding = null;
    canonicalState = null;
    setEditorVisible(true);
    fillRecruitmentForm(null);
    setIdentityEditMode(true);
    renderEvents();
    renderLifecycleLinks();
    renderDraftBinding();
    if (window.AdminSharedPreview) window.AdminSharedPreview.clear();
    document.dispatchEvent(new CustomEvent("recruitment:selected", { detail: { recruitment: null, events: [], pages: [] } }));
    syncRecruitmentUrl(null, { replace: false, mode: "create" });
    byId("recruitmentTitle").focus();
  }

  function recruitmentPayload() {
    return {
      title: byId("recruitmentTitle").value.trim(),
      slug: byId("recruitmentSlug").value.trim(),
      department: byId("recruitmentDepartment").value.trim() || null,
      post_name: byId("recruitmentPostName").value.trim() || null,
      advertisement_no: byId("recruitmentAdvertisement").value.trim() || null,
      cycle_year: byId("recruitmentCycleYear").value || null
    };
  }

  async function saveRecruitment(event) {
    event.preventDefault();
    if (!identityEditMode) return;
    try {
      const id = byId("recruitmentId").value;
      const payload = recruitmentPayload();
      const body = await api(id ? `/api/admin/recruitments/${id}` : "/api/admin/recruitments", {
        method: id ? "PUT" : "POST", body: payload
      });
      const name = payload.title || body.data?.title || "Recruitment";
      if (id) {
        message(`Recruitment updated successfully — ${name}.`);
      } else {
        message(
          `Recruitment created successfully — ${name}.`
        );
      }
      await selectRecruitment(body.data.id);
      setIdentityEditMode(false);
    } catch (err) {
      message(`Failed: ${err.message}`, true);
    }
  }

  async function toggleRecruitmentOpenClose() {
    if (!selected?.id) return;
    const title = selected.title || `Recruitment ID: ${selected.id}`;
    const closing = !isClosed(selected);
    const verb = closing ? "Close" : "Reopen";
    const details = closing
      ? `"${title}" will be marked Closed. Events, drafts, pages and history are kept. You can reopen it later.`
      : `"${title}" will be marked Open again. Events, drafts, pages and history are unchanged.`;
    let confirmed = false;
    if (window.AdminUI?.simpleConfirm) {
      confirmed = await window.AdminUI.simpleConfirm({
        title: `${verb} recruitment?`,
        warnText: `Are you sure you want to ${verb.toLowerCase()} this recruitment?`,
        details,
        confirmLabel: verb,
        variant: closing ? "danger" : "default"
      });
    } else {
      confirmed = window.confirm(`${verb} recruitment?\n\n${details}`);
    }
    if (!confirmed) return;
    try {
      await api(`/api/admin/recruitments/${selected.id}`, { method: "PUT", body: { lifecycle_state: closing ? "closed" : "open" } });
      message(closing ? "Recruitment closed. Events, drafts, pages and history were kept." : "Recruitment reopened.");
      await selectRecruitment(selected.id, { keepSection: "actions" });
    } catch (err) {
      message(`Failed: ${err.message}`, true);
    }
  }

  function formatDependentCounts(d) {
    const rows = [
      ["Stage events", d.events],
      ["Drafts", d.drafts],
      ["Published / linked pages", d.pages],
      ["  · live", d.pagesLive],
      ["  · in trash", d.pagesTrash],
      ["Page versions (kept)", d.pageVersions],
      ["Update workspaces", d.workspaces],
      ["Review items (kept)", d.reviews],
      ["Monitored updates (kept)", d.updates]
    ];
    return rows.map(([label, n]) => `${label}: ${Number(n) || 0}`).join("\n");
  }

  function canMoveSelectedRecruitmentToTrash() {
    if (!selected?.id || isRecruitmentInTrash(selected) || !isClosed(selected)) return false;
    const canonical = canonicalPageResolution();
    return canonical.status !== "unique" && canonical.status !== "ambiguous";
  }

  function syncRecruitmentListViews() {
    document.querySelectorAll("[data-recruitment-view]").forEach((btn) => {
      const active = btn.getAttribute("data-recruitment-view") === listView;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  function setRecruitmentListView(view) {
    const next = view === "trash" ? "trash" : "live";
    if (listView === next && getUiMode() === "list") {
      syncRecruitmentListViews();
      return;
    }
    listView = next;
    listPage = 1;
    selectedIds.clear();
    syncRecruitmentListViews();
    const url = new URL(window.location.href);
    if (listView === "trash") url.searchParams.set("view", "trash");
    else url.searchParams.delete("view");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    loadRecruitments();
  }

  async function confirmSmall(options) {
    if (window.AdminUI?.simpleConfirm) return window.AdminUI.simpleConfirm(options);
    return window.confirm(`${options.title || "Confirm"}\n\n${options.details || ""}`);
  }

  async function moveRecruitmentToTrash(id, title, { stayOnList = false } = {}) {
    const confirmed = await confirmSmall({
      title: "Move recruitment to Trash?",
      details: `Recruitment ID: ${id}\nTitle: ${title}\n\nThe recruitment stays closed. Restore keeps its id, slug and page versions.`,
      warnText: "You can Restore it from Trash.",
      confirmLabel: "Move to Trash",
      variant: "danger"
    });
    if (!confirmed) return;
    try {
      await api(`/api/admin/recruitments/${id}/trash`, {
        method: "POST",
        body: { confirm: true, reason: "Moved to Trash from Recruitment Details" }
      });
      message(`Recruitment ID: ${id} is in Trash. Restore or Permanent Delete are available there.`);
      listView = "trash";
      if (stayOnList) {
        syncRecruitmentListViews();
        const url = new URL(window.location.href);
        url.searchParams.set("view", "trash");
        window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
        await loadRecruitments();
        return;
      }
      await selectRecruitment(id, { keepSection: "actions" });
    } catch (err) {
      message(`Failed: ${err.message}`, true);
    }
  }

  async function moveRecruitmentToTrashFromList(row) {
    const id = Number(row && row.id);
    if (!id) return;
    if (!isClosed(row) || isRecruitmentInTrash(row)) {
      message("Close this recruitment before moving it to Trash.", true);
      return;
    }
    try {
      const canonical = await api(`/api/admin/recruitments/${encodeURIComponent(id)}/canonical-page`);
      if (canonical.status === "unique" || canonical.status === "ambiguous") {
        message("Take the canonical page offline from Recruitment Details before moving this recruitment to Trash.", true);
        return;
      }
    } catch (err) {
      message(`Failed: ${err.message}`, true);
      return;
    }
    await moveRecruitmentToTrash(id, (row && row.title) || `Recruitment ID: ${id}`, { stayOnList: true });
  }

  async function restoreRecruitmentFromTrash(id, title) {
    const confirmed = await confirmSmall({
      title: "Restore recruitment from Trash?",
      details: `Recruitment ID: ${id}\nTitle: ${title}\n\nRestore removes the trash marker only. The id, canonical URL, slug and page versions stay.`,
      warnText: "The recruitment stays closed after Restore.",
      confirmLabel: "Restore",
      variant: "default"
    });
    if (!confirmed) return;
    try {
      await api(`/api/admin/recruitments/${id}/restore-from-trash`, {
        method: "POST",
        body: { confirm: true, reason: "Restored from Trash in Recruitment Details" }
      });
      message(`Recruitment ID: ${id} was restored. Its id, slug and page versions were kept.`);
      listView = "live";
      if (selected && Number(selected.id) === Number(id)) {
        await selectRecruitment(id, { keepSection: "actions" });
      } else {
        await loadRecruitments();
      }
    } catch (err) {
      message(`Failed: ${err.message}`, true);
    }
  }

  async function permanentDeleteRecruitment(requestedId) {
    const id = Number(requestedId || selected?.id);
    if (!Number.isInteger(id) || id <= 0) return;
    let check;
    try {
      const body = await api(`/api/admin/recruitments/${id}/delete-check`);
      check = body.data;
    } catch (err) {
      message(`Failed: ${err.message}`, true);
      return;
    }
    const title = check.title || (selected && Number(selected.id) === id ? selected.title : "") || `Recruitment ID: ${id}`;
    const summary = formatDependentCounts(check.dependents || {});
    if (!check.inTrash) {
      message("Permanent Delete is available only after this recruitment is in Trash.", true);
      return;
    }
    if (!check.canDelete) {
      const dependencyText = (check.blockers || []).map((item) => item.reason).filter(Boolean).join("\n");
      const blockedDetails =
        `Recruitment ID: ${check.recruitmentId}\nTitle: ${title}\n\n${check.message || "Permanent delete is blocked."}\n\n${summary}` +
        (dependencyText ? `\n\n${dependencyText}` : "") +
        "\n\nNothing was deleted.";
      window.alert(blockedDetails);
      return;
    }
    const details =
      `Recruitment ID: ${check.recruitmentId}\nTitle: ${title}\n\nThis recruitment is closed and in Trash.\n${summary}\n\n` +
      "Permanent delete removes the canonical page, drafts and other records that belong only to this recruitment. Updates and reviews are unlinked, not deleted. Page versions and audit logs stay. Another recruitment's rows are not deleted.";
    const confirmed = await confirmSmall({
      title: `Permanently delete recruitment ID: ${id}?`,
      details,
      warnText: "This cannot be undone. Audit history stays.",
      confirmLabel: "Permanent Delete",
      variant: "danger"
    });
    if (!confirmed) return;
    try {
      await api(`/api/admin/recruitments/${id}/permanent-delete`, {
        method: "POST",
        body: { confirm: true, confirmRecruitmentId: id, reason: "Permanent delete confirmed in Recruitment Details" }
      });
      message(`Recruitment ID: ${id} (“${title}”) was permanently deleted.`);
      if (selected && Number(selected.id) === id) closeRecruitmentDetail({ replaceUrl: true });
      await loadRecruitments();
    } catch (err) {
      const blockers = Array.isArray(err.blockers) ? err.blockers.map((item) => item.reason).filter(Boolean).join("\n") : "";
      message(`Failed: ${err.message}${blockers ? `\n${blockers}` : ""}`, true);
    }
  }

  function showEventForm(event) {
    byId("eventForm").hidden = false;
    byId("eventId").value = event?.id || "";
    byId("eventType").value = event?.event_type || "notification";
    byId("eventOrder").value = event?.sequence_order ?? (events.length ? Math.max(...events.map((item) => Number(item.sequence_order) || 0)) + 1 : 0);
    const current = String(event?.status || "pending").toLowerCase();
    // A published stage keeps its position in the stage order (the server refuses the change too).
    const orderLocked = current === "active" || current === "superseded";
    byId("eventOrder").disabled = orderLocked;
    byId("eventOrder").title = orderLocked ? "Published stage history keeps its order." : "";
    if (byId("eventReason")) byId("eventReason").value = "";
  }

  function editEvent(id) {
    showEventForm(events.find((event) => String(event.id) === String(id)));
  }

  // Standard stage order (server stageCompatibility.EVENT_SEQUENCE) for a newly created event.
  const STAGE_SEQUENCE = {
    notification: 10, short_notification: 12, correction: 20, exam_date: 30, city_intimation: 35, admit_card: 40,
    answer_key: 50, objection: 55, result: 60, final_result: 70, dv: 80, medical: 85, joining: 90
  };

  function syncNewEventOrder() {
    if (byId("eventId").value) return;
    const order = STAGE_SEQUENCE[byId("eventType").value];
    if (order != null) byId("eventOrder").value = order;
  }

  async function saveEvent(event) {
    event.preventDefault();
    try {
      const id = byId("eventId").value;
      const payload = {
        event_type: byId("eventType").value,
        sequence_order: byId("eventOrder").value,
        reason: byId("eventReason") ? byId("eventReason").value.trim() : ""
      };
      await api(id ? `/api/admin/recruitment-events/${id}` : `/api/admin/recruitments/${selected.id}/events`, {
        method: id ? "PUT" : "POST", body: payload
      });
      byId("eventForm").hidden = true;
      message(
        id
          ? "Event updated successfully."
          : "Stage event created (pending). Link the recruitment's draft to it in Actions → Stage Update, or in the Generator → Linked recruitment update."
      );
      await selectRecruitment(selected.id, { keepSection: "actions" });
    } catch (err) {
      message(`Failed: ${err.message}`, true);
    }
  }

  async function viewEventHistory(id) {
    const event = events.find((item) => String(item.id) === String(id));
    if (!event) return;
    if (!window.AdminDeleteGuide) {
      message(eventProtectionCopy(event).reason, false);
      return;
    }
    await window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildEventGuide({
      event,
      updates: linkedUpdates,
      recruitmentId: selected && selected.id,
      blockers: Array.isArray(event.deleteBlockers) ? event.deleteBlockers : [],
      allowed: false,
      recommendedAction: "keep"
    }));
  }

  async function deleteEvent(id) {
    const event = events.find((item) => String(item.id) === String(id));
    // Delete is offered only after the server marks the event eligible. A protected row uses View History.
    if (!event || event.canDelete !== true) return;
    const ok =
      window.AdminUI && typeof window.AdminUI.simpleConfirm === "function"
        ? await window.AdminUI.simpleConfirm({
            title: "Delete lifecycle event?",
            warnText: "Only a pending event with no page, published draft, workspace or page version can be deleted. Published stage history is kept.",
            details: `Event #${id} is checked for those dependencies before anything is removed. A blocked delete removes nothing.`,
            confirmLabel: "Delete event",
            variant: "danger"
          })
        : window.confirm(
            "Delete this lifecycle event? Only a pending event without history can be deleted; published stage history is kept."
          );
    if (!ok) return;
    try {
      await api(`/api/admin/recruitment-events/${id}`, { method: "DELETE" });
      message("Event deleted successfully.");
      await selectRecruitment(selected.id, { keepSection: "actions" });
    } catch (err) {
      if (window.AdminDeleteGuide && (Array.isArray(err.blockers) || err.code === "recruitment_event_has_history" || err.code === "recruitment_event_has_update_history")) {
        await window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildEventGuide({
          event,
          updates: linkedUpdates,
          recruitmentId: selected && selected.id,
          blockers: err.blockers || [],
          allowed: false,
          recommendedAction: err.recommendedAction || "keep"
        }));
        return;
      }
      message(`Failed: ${err.message}`, true);
    }
  }

  let manualUpdateRequestId = null;
  let manualUpdateInFlight = false;

  function newManualUpdateRequestId() {
    const rand =
      window.crypto && typeof window.crypto.randomUUID === "function"
        ? window.crypto.randomUUID().replace(/-/g, "")
        : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
    return `mu_${rand}`.slice(0, 80);
  }

  function hideManualUpdateFeedback() {
    const box = byId("manualUpdateFeedback");
    if (box) {
      box.hidden = true;
      box.innerHTML = "";
      box.classList.remove("is-success", "is-error");
    }
  }

  function showManualUpdateFeedback({ ok, title, lines, actions }) {
    const box = byId("manualUpdateFeedback");
    if (!box) return;
    box.classList.toggle("is-success", Boolean(ok));
    box.classList.toggle("is-error", !ok);
    box.setAttribute("role", ok ? "status" : "alert");
    box.innerHTML = `
      <p class="rom-mu-feedback__title">${escapeHtml(title)}</p>
      ${(lines || []).map((line) => `<p class="rom-mu-feedback__line">${escapeHtml(line)}</p>`).join("")}
      ${
        actions && actions.length
          ? `<div class="rom-mu-feedback__actions">${actions
              .map(
                (a) =>
                  `<a class="header-action-btn${a.secondary ? " rom-secondary" : ""}" href="${escapeHtml(a.href)}">${escapeHtml(a.label)}</a>`
              )
              .join("")}</div>`
          : ""
      }`;
    box.hidden = false;
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  async function createManualUpdate(event) {
    event.preventDefault();
    if (!selected?.id || manualUpdateInFlight) return;
    const form = byId("manualUpdateForm");
    const submitBtn = form ? form.querySelector('button[type="submit"]') : null;
    const eventType = byId("manualUpdateEventType").value;
    const title = byId("manualUpdateTitle").value.trim();
    if (!manualUpdateRequestId) manualUpdateRequestId = newManualUpdateRequestId();
    manualUpdateInFlight = true;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Creating…";
    }
    hideManualUpdateFeedback();
    const recruitmentId = selected.id;
    try {
      const body = await api(`/api/admin/recruitments/${recruitmentId}/manual-update`, {
        method: "POST",
        body: { event_type: eventType, title, client_request_id: manualUpdateRequestId }
      });
      manualUpdateRequestId = null;
      form?.reset();
      const data = (body && body.data) || {};
      const draftId = data.draft && data.draft.id != null ? data.draft.id : null;
      const reviewId = data.review && data.review.id != null ? data.review.id : null;
      await selectRecruitment(recruitmentId, { keepSection: "actions" });
      const actions = [];
      if (draftId) {
        actions.push({
          label: "Open Draft",
          href: reviewId
            ? `/generator?draftId=${encodeURIComponent(draftId)}&reviewId=${encodeURIComponent(reviewId)}`
            : `/generator?draftId=${encodeURIComponent(draftId)}`
        });
      }
      actions.push({
        label: "Open Review Queue",
        href: reviewId
          ? `/admin/recruitment-review-queue?id=${encodeURIComponent(reviewId)}`
          : `/admin/recruitment-review-queue?recruitment_id=${encodeURIComponent(recruitmentId)}`,
        secondary: true
      });
      showManualUpdateFeedback({
        ok: true,
        title: body.duplicate ? "Manual Update already created" : "Manual Update Draft created",
        lines: [
          `Draft ID: ${draftId != null ? draftId : "—"} · ${labelize(eventType)}`,
          reviewId
            ? `Sent to Recruitment Review Queue (Review ID: ${reviewId}).`
            : "Sent to Recruitment Review Queue.",
          body.duplicate
            ? "This request was already submitted — no duplicate draft was created."
            : "The draft holds only this update. Combined Preview shows the existing page + this update."
        ],
        actions
      });
      window.AdminUI?.toastSuccess?.(
        body.duplicate ? "Manual Update already created" : `Manual Update Draft ID: ${draftId} created`
      );
    } catch (err) {
      showManualUpdateFeedback({
        ok: false,
        title: "Manual Update was not created",
        lines: [err.message || "Request failed", "Nothing was published. Fix the issue and try again."]
      });
    } finally {
      manualUpdateInFlight = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Create manual update";
      }
    }
  }

  byId("eventType").innerHTML = EVENT_TYPES.map((type) => `<option value="${type}">${escapeHtml(labelize(type))}</option>`).join("");
  byId("newRecruitmentBtn").addEventListener("click", newRecruitment);
  byId("closeRecruitmentDetailBtn")?.addEventListener("click", () => closeRecruitmentDetail());
  byId("recruitmentForm").addEventListener("submit", saveRecruitment);
  byId("recruitmentOpenCloseBtn").addEventListener("click", toggleRecruitmentOpenClose);
  byId("recruitmentMoveToTrashBtn")?.addEventListener("click", () => {
    if (!selected?.id) return;
    moveRecruitmentToTrash(selected.id, selected.title || `Recruitment ID: ${selected.id}`);
  });
  byId("recruitmentRestoreBtn")?.addEventListener("click", () => {
    if (!selected?.id) return;
    restoreRecruitmentFromTrash(selected.id, selected.title || `Recruitment ID: ${selected.id}`);
  });
  byId("recruitmentPermanentDeleteBtn")?.addEventListener("click", () => permanentDeleteRecruitment());
  document.querySelectorAll("[data-recruitment-view]").forEach((btn) => {
    btn.addEventListener("click", () => setRecruitmentListView(btn.getAttribute("data-recruitment-view")));
  });
  byId("editRecruitmentIdentityBtn")?.addEventListener("click", () => enterIdentityEditMode());
  byId("cancelRecruitmentBtn").addEventListener("click", () => cancelIdentityEdit());
  byId("eventType").addEventListener("change", syncNewEventOrder);
  byId("cancelEventBtn").addEventListener("click", () => { byId("eventForm").hidden = true; });
  byId("eventForm").addEventListener("submit", saveEvent);
  byId("manualUpdateForm")?.addEventListener("submit", createManualUpdate);
  ["manualUpdateEventType", "manualUpdateTitle"].forEach((id) => {
    byId(id)?.addEventListener("input", () => {
      if (!manualUpdateInFlight) manualUpdateRequestId = null;
    });
  });
  byId("recruitmentFilters").addEventListener("submit", (event) => { event.preventDefault(); listPage = 1; loadRecruitments(); });
  byId("clearFiltersBtn").addEventListener("click", () => {
    byId("recruitmentFilters").reset();
    window.AdminOpsSearch?.clearFilters(FILTER_SURFACE);
    listPage = 1;
    loadRecruitments();
  });
  byId("saveFilterBtn")?.addEventListener("click", () => {
    const name = window.prompt("Name this filter:");
    if (!name || !name.trim()) return;
    window.AdminOpsSearch?.saveFilter(name.trim(), FILTER_SURFACE, currentFilters());
    renderSavedFilters();
    window.AdminUI?.toastSuccess("Filter saved");
  });
  byId("bulkApplyBtn")?.addEventListener("click", applyBulkAction);
  byId("bulkSelectAll")?.addEventListener("change", (e) => {
    const on = e.target.checked;
    document.querySelectorAll(".rom-row-check").forEach((box) => {
      box.checked = on;
      const id = Number(box.dataset.bulkId);
      if (on) selectedIds.add(id);
      else selectedIds.delete(id);
    });
    updateBulkBar();
  });
  byId("recruitmentPrev").addEventListener("click", () => { if (listPage > 1) { listPage -= 1; loadRecruitments(); } });
  byId("recruitmentNext").addEventListener("click", () => { if (listPage * PAGE_SIZE < listTotal) { listPage += 1; loadRecruitments(); } });

  window.adminPageRefreshHandler = loadRecruitments;
  // Canonical page lifecycle actions (Take Offline / Restore) reload the open recruitment.
  document.addEventListener("recruitment:reload", () => {
    if (selected?.id) selectRecruitment(selected.id, { syncUrl: false, keepSection: "actions" });
  });
  wireExclusiveAccordion();
  wireDetailTabs();
  syncListDetailChrome(false);
  const params = new URLSearchParams(window.location.search);
  if (String(params.get("view") || "").toLowerCase() === "trash") listView = "trash";
  syncRecruitmentListViews();
  if (params.get("search")) {
    byId("recruitmentSearch").value = params.get("search");
  }
  const restored = window.AdminOpsSearch?.loadFilters(FILTER_SURFACE);
  if (restored && !params.get("search")) applyFiltersToForm(restored);
  renderSavedFilters();
  renderRecentSearches();
  renderDraftBinding();
  const deepRecruitmentId = params.get("recruitment_id") || params.get("id");
  const createModeRequested = String(params.get("mode") || "").toLowerCase() === "create";
  loadRecruitments().then(async () => {
    if (deepRecruitmentId) {
      try {
        await selectRecruitment(deepRecruitmentId, { syncUrl: false });
        syncRecruitmentUrl(deepRecruitmentId, { replace: true });
      } catch (err) {
        message(err.message || "Could not open recruitment", true);
      }
    } else if (createModeRequested) {
      newRecruitment();
      syncRecruitmentUrl(null, { replace: true, mode: "create" });
    }
    await handleEventTimelineHash();
  });
  window.addEventListener("hashchange", handleEventTimelineHash);
  window.addEventListener("popstate", async () => {
    const nextParams = new URLSearchParams(window.location.search);
    listView = String(nextParams.get("view") || "").toLowerCase() === "trash" ? "trash" : "live";
    syncRecruitmentListViews();
    const nextId = nextParams.get("recruitment_id") || nextParams.get("id");
    const nextCreate = String(nextParams.get("mode") || "").toLowerCase() === "create";
    if (nextId) {
      if (!selected || String(selected.id) !== String(nextId)) {
        await selectRecruitment(nextId, { syncUrl: false });
      } else {
        setIdentityEditMode(false);
        syncUiContext();
      }
      return;
    }
    if (nextCreate) {
      if (getUiMode() !== "create") newRecruitment();
      return;
    }
    if (selected || getUiMode() !== "list") {
      selected = null;
      events = [];
      linkedPages = [];
      linkedUpdates = [];
      linkedReviews = [];
      draftBinding = null;
      canonicalState = null;
      setEditorVisible(false);
      fillRecruitmentForm(null);
      setIdentityEditMode(false);
      renderEvents();
      renderLifecycleLinks();
      renderDraftBinding();
      if (window.AdminSharedPreview) window.AdminSharedPreview.clear();
      await loadRecruitments();
      syncUiContext();
    }
  });

  window.AdminRecruitmentOperations = {
    newRecruitment,
    closeRecruitmentDetail,
    getUiMode
  };
})();
