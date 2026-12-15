let monitoringSites = [];
let monitorActionInFlight = false;
let sitesSearchQuery = "";

function getFilteredMonitoringSites() {
  const q = sitesSearchQuery.trim().toLowerCase();
  if (!q) return monitoringSites.slice();
  return monitoringSites.filter((s) => {
    const name = String(s && s.name ? s.name : "").toLowerCase();
    const url = String(s && s.url ? s.url : "").toLowerCase();
    return name.includes(q) || url.includes(q);
  });
}

function renderMonitoringStats() {
  const el = document.getElementById("monitoringStats");
  if (!el) return;
  const total = monitoringSites.length;
  if (!total) {
    el.hidden = true;
    return;
  }
  const active = monitoringSites.filter((s) => Number(s && s.active) === 1).length;
  const broken = monitoringSites.filter((s) => Number(s && s.broken) === 1).length;
  const filtered = getFilteredMonitoringSites().length;
  const q = sitesSearchQuery.trim();
  el.hidden = false;
  el.innerHTML = `
    <span class="saas-stat"><strong>${total}</strong> sites</span>
    <span class="saas-stat saas-stat--success"><strong>${active}</strong> active</span>
    <span class="saas-stat saas-stat--warn"><strong>${broken}</strong> broken</span>
    ${q ? `<span class="saas-stat saas-stat--accent"><strong>${filtered}</strong> matching</span>` : ""}
  `;
}

function syncSitesSearchClear() {
  const input = document.getElementById("sitesSearch");
  const btn = document.getElementById("sitesSearchClear");
  if (!input || !btn) return;
  btn.classList.toggle("is-hidden", !input.value.trim());
}

function escapeAttr(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

function setMonitoringMessage(message, type = "") {
  const el = document.getElementById("monitoringMessage");
  if (!el) return;
  el.classList.remove("is-error", "is-success");
  if (type === "error") el.classList.add("is-error");
  if (type === "success") el.classList.add("is-success");
  el.textContent = message || "";
}

function formatMonitorTime(value) {
  if (!value) return "Never";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "Never";
  const diffMs = Date.now() - d.getTime();
  if (diffMs < 0) return d.toLocaleString();
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hr ago`;
  const day = Math.floor(hr / 24);
  return `${day} day${day === 1 ? "" : "s"} ago`;
}

function renderSitesTable(data) {
  const host = document.getElementById("sitesTable");
  if (!host || host.hidden || host.getAttribute("aria-hidden") === "true") return;
  const list = Array.isArray(data) ? data : getFilteredMonitoringSites();
  if (!list.length) {
    host.innerHTML = sitesSearchQuery.trim()
      ? '<div class="saas-empty-state"><div class="icon">🔍</div><h4>No matching sites</h4><p>Try another search term.</p></div>'
      : '<p class="empty-msg">No monitored sites found.</p>';
    return;
  }
  host.innerHTML = `<div class="monitor-table monitor-table--sites"><div class="monitor-head"><div>Source</div><div>Official URL</div><div>Status</div><div>Last checked</div><div>Last change</div><div>Failures</div><div>Actions</div></div></div>`;
  const table = host.querySelector(".monitor-table");
  const frag = document.createDocumentFragment();
  list.forEach((site) => {
    const row = document.createElement("div");
    row.className = "monitor-row";
    const isActive = Number(site && site.active) === 1;
    const isBroken = Number(site && site.broken) === 1;
    const statusText = isBroken ? "Broken" : isActive ? "Active" : "Inactive";
    const statusClass = isBroken ? "is-broken" : isActive ? "is-active" : "is-disabled";
    const lastCheckedAt =
      (site &&
        (site.lastCheckedAt ||
          site.last_checked_at ||
          site.lastChecked ||
          site.checkedAt)) ||
      null;
    const lastChangeAt =
      (site &&
        (site.lastChangeAt ||
          site.last_change_at ||
          site.lastChanged ||
          site.last_changed_at ||
          site.updated_at)) ||
      null;
    const failCount =
      Number(
        site &&
          (site.failCount ||
            site.failureCount ||
            site.consecutiveFailures ||
            site.fail_count ||
            0)
      ) || 0;
    row.innerHTML = `
      <div class="monitor-site" data-label="Source"><strong>${escapeAttr(site && site.name ? site.name : "Unnamed source")}</strong></div>
      <div data-label="Official URL"><span class="monitor-site-url">${escapeAttr(site && site.url ? site.url : "")}</span></div>
      <div data-label="Status"><span class="monitor-status ${statusClass}"><span class="monitor-status-dot"></span>${statusText}</span></div>
      <div data-label="Last checked">${escapeAttr(lastCheckedAt ? formatMonitorTime(lastCheckedAt) : "Never")}</div>
      <div data-label="Last change">${escapeAttr(lastChangeAt ? formatMonitorTime(lastChangeAt) : "—")}</div>
      <div data-label="Failures">${failCount}</div>
      <div class="monitor-row-actions" data-label="Actions">
        <button type="button" data-action="restore-site" data-site-id="${Number(site.id) || 0}">Restore</button>
        <button type="button" data-action="disable-site" data-site-id="${Number(site.id) || 0}">Disable</button>
      </div>`;
    frag.appendChild(row);
  });
  table.appendChild(frag);
  renderMonitoringStats();
}

async function loadSites() {
  const host = document.getElementById("sitesTable");
  if (host && !host.hidden && host.getAttribute("aria-hidden") !== "true") {
    host.innerHTML = '<p class="empty-msg">Loading monitored sites...</p>';
  }
  const res = await window.adminSafeFetch("/api/admin/sites");
  if (!res || !res.success || !Array.isArray(res.data)) {
    monitoringSites = [];
    renderSitesTable([]);
    setMonitoringMessage("Failed to load monitored sites.", "error");
    return;
  }
  monitoringSites = res.data;
  const set = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(value);
  };
  set("totalSites", monitoringSites.length);
  set("activeSites", monitoringSites.filter((s) => Number(s && s.active) === 1).length);
  set("brokenSites", monitoringSites.filter((s) => Number(s && s.broken) === 1).length);
  renderSitesTable(getFilteredMonitoringSites());
  setMonitoringMessage(`Loaded ${monitoringSites.length} monitored sites.`, "success");
}

async function loadQueueStatus() {
  const res = await window.adminSafeFetch("/api/admin/queue/status");
  const set = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(value);
  };
  if (!res || !res.success || !res.data) return set("queueWaiting", 0), set("queueActive", 0), set("queueFailed", 0);
  set("queueWaiting", Number(res.data.waiting) || 0);
  set("queueActive", Number(res.data.active) || 0);
  set("queueFailed", Number(res.data.failed) || 0);
}

function renderQueueFailedList(items) {
  const box = document.getElementById("queueFailedList");
  if (!box) return;
  if (!Array.isArray(items) || items.length === 0) {
    box.innerHTML = '<p class="empty-msg">No failed queue jobs.</p>';
    return;
  }
  box.innerHTML = `
    <div class="monitor-table">
      <div class="monitor-head">
        <div>Job ID</div>
        <div>Type</div>
        <div>Status</div>
        <div>Error</div>
        <div>Last Attempt</div>
        <div>Actions</div>
      </div>
      ${items.slice(0, 30).map((item) => {
        const failCount = Number(item.failCount || 1);
        const failBadge = failCount > 1 ? `<span class="badge monitor-fail-count">x${failCount}</span>` : "";
        return `
          <div class="monitor-row">
            <div>${escapeAttr(item.id || "-")}</div>
            <div>${escapeAttr(item.type || "check-site")}</div>
            <div><span class="monitor-status is-broken"><span class="monitor-status-dot"></span>Failed</span> ${failBadge}</div>
            <div title="${escapeAttr(item.error || "")}" class="monitor-error-cell">${escapeAttr(item.error || "unknown")}</div>
            <div>${escapeAttr(formatMonitorTime(item.timestamp))}</div>
            <div class="monitor-row-actions">
              <button type="button" data-action="retry-failed-job" data-job-id="${escapeAttr(item.id || "")}">Retry</button>
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

async function loadSystemHealth() {
  const res = await window.adminSafeFetch("/api/admin/system-health");
  const set = (id, text, ok) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    const card = el.closest(".admin-health-item");
    if (card) {
      card.classList.remove("is-ok", "is-bad", "is-warn");
      if (ok === true) card.classList.add("is-ok");
      else if (ok === false) card.classList.add("is-bad");
      else if (ok === "warn") card.classList.add("is-warn");
    }
  };
  if (!res || !res.success || !res.data) {
    set("healthDbStatus", "Unavailable", false);
    set("healthRedisStatus", "Unavailable", false);
    set("healthDiskStatus", "Unavailable", false);
    set("healthTelegramStatus", "Unavailable", false);
    return;
  }
  const d = res.data;
  set("healthDbStatus", d.database ? "Connected" : "Down", d.database);
  set("healthRedisStatus", d.redis ? `OK · ${d.queue.failed} failed` : "Down", d.redis);
  const disk = d.disk || {};
  set(
    "healthDiskStatus",
    disk.uploadsDirExists ? `${disk.pdfCount || 0} PDFs · mem ${disk.memoryUsedPct || 0}%` : "Missing uploads dir",
    disk.uploadsDirExists ? true : "warn"
  );
  set(
    "healthTelegramStatus",
    d.telegram && d.telegram.configurationValid
      ? "Configured · delivery unverified"
      : d.telegram && d.telegram.configured
        ? "Configuration invalid"
        : "Not configured",
    d.telegram && d.telegram.configurationValid ? "warn" : false
  );
}

async function loadRecentUpdates() {
  const box = document.getElementById("recentUpdatesList");
  if (!box) return;
  const res = await window.adminSafeFetch("/api/admin/updates?limit=24");
  const rows = res && res.success && Array.isArray(res.data) ? res.data : [];
  window.__adminDetectedUpdates = rows;
  renderDetectedUpdates(rows);
}

function classifyUpdate(r) {
  const reviewStatus = String(r.review_status || "").toLowerCase();
  if (reviewStatus === "needs_matching" || Boolean(r.needs_matching)) return "needs-matching";
  if (reviewStatus === "approved" || reviewStatus === "rejected" || reviewStatus === "under_review") {
    return "reviewed";
  }
  if (reviewStatus === "frozen") return "reviewed";
  if (reviewStatus === "pending" && (r.draft_id || r.draftId)) return "drafted";
  if (reviewStatus === "pending") return "needs-draft";

  const raw = String(r.status || r.processing_status || r.draft_status || "detected").toLowerCase();
  const matchState = String(r.match_status || r.matching_status || r.recruitment_match_status || "").toLowerCase();
  const needsMatching =
    matchState === "needs_matching" ||
    /needs[_-]?matching/.test(raw) ||
    Boolean(r.needs_matching);
  if (needsMatching) return "needs-matching";
  const hasDraft = Boolean(r.draft_id || r.draftId || r.draft_status || /draft/.test(raw));
  const reviewed = Boolean(/review|approved|published/.test(raw));
  if (reviewed) return "reviewed";
  if (hasDraft) return "drafted";
  return "needs-draft";
}

function formatLinkedId(value) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  return text ? text : null;
}

function buildUpdateMiniFlow(stage) {
  const needsMatching = stage === "needs-matching";
  const steps = needsMatching
    ? [
        { id: "detected", label: "Detected" },
        { id: "needs-matching", label: "Needs Matching" },
        { id: "review", label: "Review" },
        { id: "approve", label: "Approve" },
        { id: "publish", label: "Manual Publish" }
      ]
    : [
        { id: "detected", label: "Detected" },
        { id: "draft", label: "Draft" },
        { id: "review", label: "Review" },
        { id: "approve", label: "Approve" },
        { id: "publish", label: "Manual Publish" }
      ];
  const current =
    stage === "needs-matching"
      ? "needs-matching"
      : stage === "reviewed"
        ? "review"
        : stage === "drafted"
          ? "draft"
          : "detected";
  const currentIdx = Math.max(0, steps.findIndex((s) => s.id === current));
  return `<div class="admin-mini-flow" aria-label="Update pipeline">${steps
    .map((s, i) => {
      const cls = i < currentIdx ? "is-done" : i === currentIdx ? "is-current" : "is-muted";
      const arrow = i < steps.length - 1 ? `<span aria-hidden="true">→</span>` : "";
      return `<span class="admin-mini-flow__step ${cls}">${s.label}</span>${arrow}`;
    })
    .join("")}</div>`;
}

function isIgnoredUpdate(r) {
  return String((r && r.operator_status) || "").toLowerCase() === "ignored";
}

function updateMatchesFilter(_r, filter) {
  return !filter || filter === "all";
}

function showUpdateActionMessage(message, type) {
  const el = document.getElementById("detectedUpdateActionMessage");
  if (!el) return;
  el.hidden = !message;
  el.textContent = message || "";
  el.classList.toggle("is-error", type === "error");
}

async function postUpdateAction(url, body) {
  const headers = { "Content-Type": "application/json" };
  if (typeof window.getAdminCsrfToken === "function") {
    headers["X-CSRF-Token"] = await window.getAdminCsrfToken();
  }
  const response = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers,
    body: JSON.stringify(body || {})
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (response.status === 401) {
    window.location.href = "/login?reason=expired";
    return null;
  }
  return { ok: response.ok, status: response.status, body: payload };
}

function renderDetectedUpdates(rows) {
  const box = document.getElementById("recentUpdatesList");
  if (!box) return;
  const filterBtn = document.querySelector("[data-update-filter].is-active");
  const filter = filterBtn ? filterBtn.getAttribute("data-update-filter") : "all";
  const list = (Array.isArray(rows) ? rows : []).filter((r) => updateMatchesFilter(r, filter));
  if (!list.length) {
    box.innerHTML = '<p class="empty-msg">No detections yet.</p>';
    return;
  }
  box.innerHTML = list
    .map((r) => {
      const title = escapeAttr(r.summary || r.title || "Update detected");
      const when = formatMonitorTime(r.detected_at || r.detectedAt || r.created_at || r.createdAt);
      const hrefRaw = r.url || r.link || "";
      const href = hrefRaw ? escapeAttr(hrefRaw) : "";
      const siteHrefRaw = r.site_url || r.siteUrl || "";
      const siteHref = siteHrefRaw ? escapeAttr(siteHrefRaw) : "";
      const isPdf = Boolean(hrefRaw && /\.pdf(\?|#|$)/i.test(String(hrefRaw)));
      const classificationRaw = r.classification || r.event_type || r.category || r.recruitmentEventType || "";
      const classification = classificationRaw ? escapeAttr(classificationRaw) : "";
      const confidenceRaw = r.confidence ?? r.ai_confidence ?? r.aiConfidence;
      const confidence =
        confidenceRaw !== undefined && confidenceRaw !== null && String(confidenceRaw).trim() !== ""
          ? escapeAttr(String(confidenceRaw))
          : "";
      const sourceName = r.site_name || r.siteName || r.source_name || r.sourceName || r.source || "";
      const sourceId = formatLinkedId(r.site_id ?? r.siteId ?? r.source_id ?? r.sourceId);
      const updateId = formatLinkedId(r.id);
      const draftId = formatLinkedId(r.draft_id ?? r.draftId);
      const reviewId = formatLinkedId(r.review_id ?? r.reviewId);
      const recruitmentId = formatLinkedId(r.recruitment_id ?? r.recruitmentId);
      const ignored = isIgnoredUpdate(r);
      const stage = classifyUpdate(r);
      const stageLabel = ignored
        ? "Ignored"
        : stage === "needs-matching"
          ? "Needs Matching"
          : stage === "reviewed"
            ? "Reviewed"
            : stage === "drafted"
              ? "Drafted"
              : "Needs Draft";
      const statusTone = ignored
        ? "muted"
        : stage === "needs-matching"
          ? "warning"
          : stage === "reviewed"
            ? "success"
            : stage === "drafted"
              ? "info"
              : "muted";
      const statusIco =
        stage === "needs-matching" ? "!" : stage === "reviewed" ? "✓" : stage === "drafted" ? "●" : "○";
      const reviewStatusLabel = ignored
        ? "Ignored"
        : r.review_status
          ? String(r.review_status).replace(/_/g, " ")
          : stageLabel;
      const reviewParams = new URLSearchParams();
      if (updateId) reviewParams.set("update_id", updateId);
      if (reviewId) reviewParams.set("id", String(reviewId));
      if (ignored) reviewParams.set("status", "ignored");
      else if (stage === "needs-matching") reviewParams.set("status", "needs_matching");
      const reviewHref = reviewParams.toString()
        ? `/admin/recruitment-review-queue?${reviewParams.toString()}`
        : `/admin/recruitment-review-queue`;
      const identityBits = [];
      if (updateId) identityBits.push(`<span>Update ID: <strong>${escapeAttr(updateId)}</strong></span>`);
      if (sourceName) identityBits.push(`<span>Source: <strong>${escapeAttr(String(sourceName))}</strong></span>`);
      if (sourceId) identityBits.push(`<span>Source ID: <strong>${escapeAttr(sourceId)}</strong></span>`);
      const linkCell = (label, value) =>
        `<div class="detected-update__link-cell"><span class="detected-update__link-label">${label}</span><strong class="detected-update__link-value">${
          value ? escapeAttr(value) : "Not linked"
        }</strong></div>`;
      return `<article class="detected-update">
        <div class="detected-update__head">
          <h3 class="detected-update__title">${title}</h3>
          <span class="admin-status admin-status--${statusTone}"><span class="admin-status__ico" aria-hidden="true">${statusIco}</span>${escapeAttr(reviewStatusLabel)}</span>
        </div>
        ${identityBits.length ? `<div class="detected-update__identity">${identityBits.join("")}</div>` : ""}
        <div class="detected-update__links" aria-label="Linked workflow objects">
          ${linkCell("Update", updateId)}
          ${linkCell("Draft", draftId)}
          ${linkCell("Review", reviewId)}
          ${linkCell("Recruitment", recruitmentId)}
        </div>
        ${buildUpdateMiniFlow(stage)}
        <div class="detected-update__meta">
          ${classification ? `<span class="badge">Event: ${classification}</span>` : ""}
          ${confidence ? `<span class="badge">Confidence: ${confidence}</span>` : ""}
          ${when ? `<span class="detected-update__when">Created: ${escapeAttr(when)}</span>` : ""}
        </div>
        <div class="detected-update__actions">
          ${siteHref ? `<a class="header-action-btn" href="${siteHref}" target="_blank" rel="noopener">Site</a>` : ""}
          ${href ? `<a class="header-action-btn" href="${href}" target="_blank" rel="noopener">${isPdf ? "PDF" : "Notice"}</a>` : ""}
          <a class="header-action-btn du-action--primary" href="${reviewHref}">Open Review</a>
          ${
            ignored
              ? `<button type="button" class="header-action-btn" data-update-action="restore" data-update-id="${escapeAttr(updateId || "")}">Restore</button>`
              : `<button type="button" class="header-action-btn" data-update-action="ignore" data-update-id="${escapeAttr(updateId || "")}">Ignore</button>`
          }
          <button type="button" class="header-action-btn header-action-btn--danger" data-update-action="delete" data-update-id="${escapeAttr(updateId || "")}">Delete permanently</button>
        </div>
      </article>`;
    })
    .join("");
}

function getMonPageId() {
  const raw = document.body && document.body.getAttribute("data-mon-page");
  return String(raw || "sources").trim() || "sources";
}

const LEGACY_MONITORING_HASH_REDIRECTS = {
  recentUpdates: "/admin/monitoring/updates",
  monitoringActivity: "/admin/monitoring/activity"
};

function redirectLegacyMonitoringHash() {
  if (getMonPageId() !== "sources") return false;
  const path = String(window.location.pathname || "");
  if (!/^\/admin\/monitoring\/?$/.test(path)) return false;
  const hashId = String(window.location.hash || "").replace(/^#/, "");
  const dest = LEGACY_MONITORING_HASH_REDIRECTS[hashId];
  if (!dest) return false;
  window.location.replace(dest);
  return true;
}

function syncMonitoringWorkspaceTabs() {
  const page = getMonPageId();
  const tab = page === "updates" ? "detections" : page === "activity" ? "activity" : "sources";
  document.querySelectorAll(".admin-workspace-tabs [data-mon-tab], .mon-switcher__option").forEach((el) => {
    const monTab = el.getAttribute("data-mon-tab");
    let active = false;
    if (monTab) {
      active = monTab === tab;
    } else {
      const href = el.getAttribute("href") || "";
      active =
        (page === "sources" && /\/admin\/monitoring\/?$/.test(href)) ||
        (page === "updates" && href.includes("/admin/monitoring/updates")) ||
        (page === "activity" && href.includes("/admin/monitoring/activity"));
    }
    el.classList.toggle("is-active", active);
    if (active) el.setAttribute("aria-current", "page");
    else el.removeAttribute("aria-current");
  });
}

function bindMonSwitcher() {
  const root = document.querySelector("[data-mon-switcher]");
  if (!root) return;

  const bar = root.querySelector(".mon-switcher__bar");
  if (bar) bar.remove();
  const menu = document.getElementById("monSwitcherMenu");
  if (menu) menu.hidden = false;

  root.querySelectorAll("a.mon-switcher__option").forEach((link) => {
    link.addEventListener("click", () => {
      try {
        sessionStorage.setItem("monContentEnter", "1");
      } catch (_) {
        /* ignore */
      }
    });
  });
}

function playMonContentEnter() {
  const content = document.getElementById("monContent");
  if (!content) return;
  let shouldEnter = false;
  try {
    shouldEnter = sessionStorage.getItem("monContentEnter") === "1";
    sessionStorage.removeItem("monContentEnter");
  } catch (_) {
    shouldEnter = false;
  }
  if (!shouldEnter) return;
  const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced) return;
  content.classList.remove("is-entering");
  void content.offsetWidth;
  content.classList.add("is-entering");
  window.setTimeout(() => content.classList.remove("is-entering"), 220);
}

async function refreshMonitoringAll(triggerBtn) {
  const page = getMonPageId();
  const run = () => {
    const tasks = [];
    if (page === "sources") {
      tasks.push(loadSites(), loadQueueStatus(), loadSystemHealth());
    } else if (page === "updates") {
      tasks.push(loadRecentUpdates());
    } else if (page === "activity") {
      tasks.push(loadQueueFailedJobs(), loadQueueStatus());
    } else {
      tasks.push(loadSites(), loadQueueStatus(), loadSystemHealth());
    }
    return Promise.all(tasks).then(() => window.AdminPageToolbar?.markUpdated?.());
  };
  if (window.AdminUI && window.AdminUI.withLoading && triggerBtn) {
    return window.AdminUI.withLoading(triggerBtn, run, "Refreshing...");
  }
  return run();
}

window.adminPageRefreshHandler = refreshMonitoringAll;

async function loadQueueFailedJobs() {
  const sortEl = document.getElementById("failedSort");
  const sort = sortEl ? String(sortEl.value || "latest") : "latest";
  const res = await window.adminSafeFetch(`/api/admin/queue/failed?limit=30&sort=${encodeURIComponent(sort)}`);
  renderQueueFailedList(res && res.success && Array.isArray(res.data) ? res.data : []);
}

async function retryFailedJobById(jobId, triggerBtn) {
  const id = String(jobId || "").trim();
  if (!id) return;
  const run = async () => {
    const res = await window.adminSafeFetch(`/api/admin/queue/retry/${encodeURIComponent(id)}`, { method: "POST" });
    if (!res || !res.success) {
      window.AdminUI?.toastError("Something went wrong");
      return setMonitoringMessage("Retry failed for selected job.", "error");
    }
    window.AdminUI?.toastSuccess("Action completed successfully");
    setMonitoringMessage("Job retry queued.", "success");
    await Promise.all([loadQueueStatus(), loadQueueFailedJobs()]);
  };
  if (window.AdminUI && window.AdminUI.withLoading && triggerBtn) {
    await window.AdminUI.withLoading(triggerBtn, run, "Retrying...");
  } else {
    await run();
  }
}

async function restoreSiteById(siteId) {
  if (!Number.isFinite(siteId) || siteId <= 0 || monitorActionInFlight) return;
  monitorActionInFlight = true;
  const res = await window.adminSafeFetch(`/api/admin/sites/${siteId}/restore`, { method: "PATCH" });
  monitorActionInFlight = false;
  if (!res || !res.success) {
    window.AdminUI?.toastError("Restore failed");
    return setMonitoringMessage(
      "Restore failed. A source becomes active again only after it passes the same checks as Enable: public host, robots.txt and a working selector on the exact URL. Use Verify in the source manager to see what fails. Active does not grant live monitoring permission.",
      "error"
    );
  }
  window.AdminUI?.toastSuccess("Action completed successfully");
  setMonitoringMessage("Site restored.", "success");
  await loadSites();
}

async function disableSiteById(siteId, triggerBtn) {
  if (!Number.isFinite(siteId) || siteId <= 0 || monitorActionInFlight) return;
  const ok = await (window.AdminUI && window.AdminUI.confirmDelete
    ? window.AdminUI.confirmDelete({ title: "Disable site", count: 1 })
    : Promise.resolve(window.confirm("Disable this site?")));
  if (!ok) return;
  monitorActionInFlight = true;
  const doDisable = async () => {
    const res = await window.adminSafeFetch(`/api/admin/sites/${siteId}/disable`, { method: "POST" });
    if (!res || !res.success) {
      window.AdminUI?.toastError("Something went wrong");
      setMonitoringMessage("Disable failed.", "error");
      return;
    }
    window.AdminUI?.toastSuccess("Action completed successfully");
    setMonitoringMessage("Site disabled.", "success");
    await loadSites();
  };
  try {
    if (window.AdminUI && window.AdminUI.withLoading && triggerBtn) {
      await window.AdminUI.withLoading(triggerBtn, doDisable, "Disabling...");
    } else {
      await doDisable();
    }
  } finally {
    monitorActionInFlight = false;
  }
}

async function runManualMonitoringCheck(triggerBtn) {
  setMonitoringMessage("Triggering manual check...");
  const run = async () => {
    const res = await window.adminSafeFetch("/api/admin/run-check", { method: "POST" });
    if (!res || !res.success) {
      window.AdminUI?.toastError("Something went wrong");
      return setMonitoringMessage("Manual check failed.", "error");
    }
    await Promise.all([loadSites(), loadQueueStatus(), loadQueueFailedJobs()]);
    window.AdminUI?.toastSuccess("Action completed successfully");
    setMonitoringMessage("Manual check completed.", "success");
  };
  if (window.AdminUI && window.AdminUI.withLoading && triggerBtn) {
    await window.AdminUI.withLoading(triggerBtn, run, "Running...");
  } else {
    await run();
  }
}

async function retryFailedQueueJobs(triggerBtn) {
  const run = async () => {
    const res = await window.adminSafeFetch("/api/admin/queue/retry", { method: "POST" });
    if (!res || !res.success) {
      window.AdminUI?.toastError("Something went wrong");
      return setMonitoringMessage("Retry failed jobs action failed.", "error");
    }
    await Promise.all([loadQueueStatus(), loadQueueFailedJobs()]);
    window.AdminUI?.toastSuccess("Action completed successfully");
    setMonitoringMessage("Retry queued.", "success");
  };
  if (window.AdminUI && window.AdminUI.withLoading && triggerBtn) {
    await window.AdminUI.withLoading(triggerBtn, run, "Retrying...");
  } else {
    await run();
  }
}

async function clearQueueJobs(triggerBtn) {
  const ok = await (window.AdminUI && window.AdminUI.typedConfirm
    ? window.AdminUI.typedConfirm({
        title: "Clear queue jobs",
        warnText: "This cannot be undone",
        details: "Waiting and failed queue jobs will be removed."
      })
    : Promise.resolve(window.confirm("Clear waiting and failed queue jobs?")));
  if (!ok) return;
  const run = async () => {
    const res = await window.adminSafeFetch("/api/admin/queue/clear", { method: "POST" });
    if (!res || !res.success) {
      window.AdminUI?.toastError("Something went wrong");
      return setMonitoringMessage("Clear queue failed.", "error");
    }
    await Promise.all([loadQueueStatus(), loadQueueFailedJobs()]);
    window.AdminUI?.toastSuccess("Action completed successfully");
    setMonitoringMessage("Queue cleared.", "success");
  };
  if (window.AdminUI && window.AdminUI.withLoading && triggerBtn) {
    await window.AdminUI.withLoading(triggerBtn, run, "Clearing...");
  } else {
    await run();
  }
}

document.getElementById("runCheckBtn")?.addEventListener("click", (e) => runManualMonitoringCheck(e.currentTarget));
document.getElementById("refreshSitesBtn")?.addEventListener("click", (e) => refreshMonitoringAll(e.currentTarget));
document.getElementById("accRefreshBtn")?.addEventListener("click", (e) => {
  // Shared Refresh on /admin/monitoring also refreshes ops KPIs/queue/health.
  if (document.body && document.body.getAttribute("data-mon-page") === "sources") {
    refreshMonitoringAll(e.currentTarget).catch(() => {});
  }
});
document.getElementById("retryFailedBtn")?.addEventListener("click", (e) => retryFailedQueueJobs(e.currentTarget));
document.getElementById("clearQueueBtn")?.addEventListener("click", (e) => clearQueueJobs(e.currentTarget));
document.getElementById("sitesTable")?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-action][data-site-id]");
  if (!btn) return;
  const action = btn.getAttribute("data-action");
  const siteId = Number(btn.getAttribute("data-site-id"));
  if (action === "restore-site") restoreSiteById(siteId);
  if (action === "disable-site") disableSiteById(siteId, btn);
});
document.getElementById("queueFailedList")?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-action='retry-failed-job'][data-job-id]");
  if (!btn) return;
  const jobId = btn.getAttribute("data-job-id");
  retryFailedJobById(jobId, btn);
});
document.getElementById("failedSort")?.addEventListener("change", () => loadQueueFailedJobs());
document.querySelectorAll("[data-update-filter]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("[data-update-filter]").forEach((el) => el.classList.remove("is-active"));
    btn.classList.add("is-active");
    showUpdateActionMessage("");
    renderDetectedUpdates(window.__adminDetectedUpdates || []);
  });
});

document.getElementById("recentUpdatesList")?.addEventListener("click", (event) => {
  const btn = event.target.closest("button[data-update-action][data-update-id]");
  if (!btn) return;
  const action = btn.getAttribute("data-update-action");
  const updateId = btn.getAttribute("data-update-id");
  if (action === "ignore") ignoreUpdateById(updateId, btn);
  if (action === "restore") restoreUpdateById(updateId, btn);
  if (action === "delete") deleteUpdateById(updateId, btn);
});

async function ignoreUpdateById(updateId, triggerBtn) {
  const id = String(updateId || "").trim();
  if (!id) return;
  if (!window.confirm("Ignore this update? It leaves the Review Queue. The record stays in Detection History and can be restored here.")) {
    return;
  }
  const run = async () => {
    const res = await postUpdateAction(`/api/admin/updates/${encodeURIComponent(id)}/ignore`, {});
    if (!res) return;
    if (!res.ok || !res.body || res.body.success !== true) {
      const message = (res.body && res.body.message) || "Could not ignore this update.";
      window.AdminUI?.toastError(message);
      showUpdateActionMessage(message, "error");
      return;
    }
    window.AdminUI?.toastSuccess("Update ignored. Restore it from Detection History.");
    showUpdateActionMessage("Update ignored. It is hidden from the Review Queue and stays in Detection History. Restore it here.");
    await loadRecentUpdates();
  };
  if (window.AdminUI && window.AdminUI.withLoading && triggerBtn) {
    await window.AdminUI.withLoading(triggerBtn, run, "Ignoring...");
  } else {
    await run();
  }
}

async function restoreUpdateById(updateId, triggerBtn) {
  const id = String(updateId || "").trim();
  if (!id) return;
  const run = async () => {
    const res = await postUpdateAction(`/api/admin/updates/${encodeURIComponent(id)}/restore`, {});
    if (!res) return;
    if (!res.ok || !res.body || res.body.success !== true) {
      const message = (res.body && res.body.message) || "Could not restore this update.";
      window.AdminUI?.toastError(message);
      showUpdateActionMessage(message, "error");
      return;
    }
    window.AdminUI?.toastSuccess("Update restored.");
    showUpdateActionMessage("Update restored. It is back on the active list and in the Review Queue.");
    await loadRecentUpdates();
  };
  if (window.AdminUI && window.AdminUI.withLoading && triggerBtn) {
    await window.AdminUI.withLoading(triggerBtn, run, "Restoring...");
  } else {
    await run();
  }
}

async function fetchUpdateDeleteCheck(id) {
  const response = await fetch(`/api/admin/updates/${encodeURIComponent(id)}/delete-check`, {
    method: "GET",
    credentials: "include",
    headers: { Accept: "application/json" }
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (response.status === 401) {
    window.location.href = "/login?reason=expired";
    return null;
  }
  return { ok: response.ok, status: response.status, body: payload };
}

async function deleteUpdateById(updateId, triggerBtn) {
  const id = String(updateId || "").trim();
  if (!id) return;
  const row = (window.__adminDetectedUpdates || []).find((item) => String(item && item.id) === id) || null;
  let checkRes = null;
  try {
    checkRes = await fetchUpdateDeleteCheck(id);
  } catch {
    checkRes = null;
  }
  if (!checkRes) return;
  const check = checkRes.body && checkRes.body.data ? checkRes.body.data : null;
  if (!checkRes.ok || !check || typeof check.canDelete !== "boolean") {
    const message = (checkRes.body && checkRes.body.message) || "Could not check whether this update can be deleted. Nothing was deleted.";
    window.AdminUI?.toastError(message);
    showUpdateActionMessage(message, "error");
    return;
  }
  if (window.AdminDeleteGuide) {
    const choice = await window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildUpdateGuide({
      row,
      title: check.title || (row && (row.title || row.summary)),
      updateId: id,
      recruitmentId: check.recruitmentId,
      blockers: Array.isArray(check.blockers) ? check.blockers : [],
      allowed: check.canDelete === true,
      dependencyChecked: true,
      recommendedAction: check.recommendedAction || (check.canDelete === true ? "permanent_delete" : "ignore"),
      preserves: check.preserves
    }));
    if (choice === "ignore") {
      await ignoreUpdateById(id, triggerBtn);
      return;
    }
    if (choice !== "permanent_delete" || check.canDelete !== true) return;
  } else if (check.canDelete !== true) {
    const message = check.message || "This update was not deleted.";
    window.AdminUI?.toastError(message);
    showUpdateActionMessage(message, "error");
    return;
  }
  const typed = window.prompt(
    "Permanently delete this update? Type the update id to confirm. A review linked only to this update is deleted with it. A recruitment, draft, publish page, standalone page, or newer revision keeps the update.",
    ""
  );
  if (typed == null) return;
  if (String(typed).trim() !== id) {
    const message = "The update id did not match. Nothing was deleted.";
    window.AdminUI?.toastError(message);
    showUpdateActionMessage(message, "error");
    return;
  }
  const run = async () => {
    const res = await postUpdateAction(`/api/admin/updates/${encodeURIComponent(id)}/permanent-delete`, {
      confirm: true,
      confirmUpdateId: Number(id)
    });
    if (!res) return;
    if (!res.ok || !res.body || res.body.success !== true) {
      const body = res.body || {};
      if (window.AdminDeleteGuide && (Array.isArray(body.blockers) || body.code === "update_linked")) {
        const choice = await window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildUpdateGuide({
          row,
          title: (row && (row.title || row.summary)) || id,
          updateId: id,
          recruitmentId: body.recruitmentId || (check && check.recruitmentId) || null,
          blockers: body.blockers || [],
          allowed: false,
          dependencyChecked: true,
          recommendedAction: body.recommendedAction || "ignore"
        }));
        if (choice === "ignore") await ignoreUpdateById(id, triggerBtn);
        return;
      }
      const message = body.message || "This update was not deleted.";
      window.AdminUI?.toastError(message);
      showUpdateActionMessage(message, "error");
      return;
    }
    window.AdminUI?.toastSuccess("Update permanently deleted.");
    showUpdateActionMessage("Update permanently deleted.");
    await loadRecentUpdates();
  };
  if (window.AdminUI && window.AdminUI.withLoading && triggerBtn) {
    await window.AdminUI.withLoading(triggerBtn, run, "Deleting...");
  } else {
    await run();
  }
}

let sitesSearchDebounce = null;
document.getElementById("sitesSearch")?.addEventListener("input", (e) => {
  sitesSearchQuery = e.target.value;
  syncSitesSearchClear();
  if (sitesSearchDebounce) clearTimeout(sitesSearchDebounce);
  sitesSearchDebounce = setTimeout(() => renderSitesTable(getFilteredMonitoringSites()), 180);
});
document.getElementById("sitesSearchClear")?.addEventListener("click", () => {
  const input = document.getElementById("sitesSearch");
  if (!input) return;
  input.value = "";
  sitesSearchQuery = "";
  syncSitesSearchClear();
  renderSitesTable(getFilteredMonitoringSites());
});

if (redirectLegacyMonitoringHash()) {
  /* navigation in progress */
} else {
  bindMonSwitcher();
  playMonContentEnter();
  syncMonitoringWorkspaceTabs();
  refreshMonitoringAll();
}