(function () {
  "use strict";

  const FALLBACK_SETTINGS = {
    thresholds: { confidenceThreshold: 82, riskThreshold: 58 },
    rules: {
      reviewRules: "Route low-confidence records to manual review.",
      draftRules: "Draft generation follows AUTO_DRAFT_ENABLED runtime flag.",
      recoveryRules: "History recovery persists to enterprise repositories.",
      departmentRules: "Prioritize official domains and preserve traceability."
    },
    runtimeFlags: {}
  };

  const state = {
    dashboard: null,
    sources: [],
    sourcesPagination: { page: 1, limit: 50, total: 0 },
    recruitments: [],
    reviews: [],
    drafts: [],
    workflow: [],
    audit: [],
    settings: FALLBACK_SETTINGS,
    selectedRecruitmentId: null,
    selectedReviewId: null,
    workflowSelected: new Set(),
    lastVerifyReport: null,
    detailSourceId: null,
    editSourceId: null,
    sourceDetail: null,
    sourceBusy: new Map(),
    verifyReports: {},
    lastChecks: {},
    verifyContext: null,
    checkContext: null,
    stateDialog: null,
    stateDialogBusy: false,
    formVerifyBusy: false,
    saveBusy: false,
    flashSourceId: null,
    flashTimer: null,
    lastDryRun: null,
    auditFilter: "",
    auditSearch: "",
    controlDetails: null
  };

  const LEGACY_HASH_REDIRECTS = {
    accDrafts: "/admin/automation-control-center/drafts",
    accPublishingControls: "/admin/automation-control-center/controls",
    accAudit: "/admin/automation-control-center/logs",
    accSettings: "/admin/automation-control-center/controls",
    accSources: "/admin/monitoring",
    accInsights: "/admin/automation-control-center/insights",
    accWorkflow: "/admin/automation-control-center/queue",
    accReview: "/admin/automation-control-center/reviews",
    accRecruitments: "/admin/automation-control-center/recruitments",
    accMonitoring: "/admin/automation-control-center/health",
    accDashboard: "/admin/automation-control-center"
  };

  function getAccPageId() {
    return document.body.getAttribute("data-acc-page") || "overview";
  }

  function redirectLegacyAccHash() {
    if (getAccPageId() !== "overview") return false;
    const hashId = (window.location.hash || "").replace(/^#/, "");
    const dest = LEGACY_HASH_REDIRECTS[hashId];
    if (!dest) return false;
    window.location.replace(dest);
    return true;
  }

  function qs(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function toastSuccess(message) {
    window.AdminUI?.toastSuccess?.(message);
  }

  function toastError(message) {
    window.AdminUI?.toastError?.(message);
  }

  async function apiFetch(url, options) {
    if (typeof window.adminSafeFetch !== "function") {
      throw new Error("Authenticated admin fetch is unavailable");
    }
    const response = await window.adminSafeFetch(url, options || {});
    if (!response || response.success !== true) {
      throw new Error((response && response.message) || "Request failed");
    }
    return response.data;
  }

  function setText(id, value) {
    const el = qs(id);
    if (el) el.textContent = String(value ?? "");
  }

  function renderPolicyLists(hardRestrictions) {
    const canEl = qs("accBotCanList");
    const cannotEl = qs("accBotCannotList");
    if (!canEl || !cannotEl) return;
    const can = (hardRestrictions && hardRestrictions.botCan) || [
      "Read approved public URLs",
      "Use permitted GET requests",
      "Detect changes",
      "Perform permitted internal processing",
      "Create audit records",
      "Prepare internal results and drafts"
    ];
    const cannot = (hardRestrictions && hardRestrictions.botCannot) || [
      "POST, PUT, PATCH, DELETE requests to external websites",
      "Login",
      "Bypass CAPTCHA",
      "Bypass authentication",
      "Bypass robots / security",
      "Crawl recursively",
      "Send monitoring requests through HTTP_PROXY, HTTPS_PROXY, or ALL_PROXY",
      "Accept a detected login wall or CAPTCHA challenge as a content update",
      "Visit unapproved hosts",
      "Follow unsafe redirects",
      "Modify external websites",
      "Auto-publish"
    ];
    canEl.innerHTML = can.map((item) => `<li>${escapeHtml(item)}</li>`).join("");
    cannotEl.innerHTML = cannot.map((item) => `<li>${escapeHtml(item)}</li>`).join("");
  }

  function formatShortTime(value) {
    if (!value) return "—";
    try {
      return new Date(value).toLocaleString();
    } catch {
      return String(value);
    }
  }

  function healthBadgeClass(status) {
    const s = String(status || "UNKNOWN").toUpperCase();
    if (s === "HEALTHY") return "is-healthy";
    if (s === "DEGRADED" || s === "UNKNOWN") return s === "UNKNOWN" ? "is-unknown" : "is-degraded";
    if (s === "ERROR" || s === "BLOCKED") return s === "BLOCKED" ? "is-blocked" : "is-error";
    if (s === "DISABLED") return "is-disabled";
    if (s === "healthy") return "is-healthy";
    if (s === "warning") return "is-degraded";
    if (s === "offline") return "is-error";
    return "is-unknown";
  }

  function resolveGovernanceStatus(row) {
    if (row && row.governanceHealthStatus) return String(row.governanceHealthStatus).toUpperCase();
    const legacy = String((row && row.healthStatus) || "").toLowerCase();
    if (legacy === "healthy") return "HEALTHY";
    if (legacy === "warning") return "DEGRADED";
    if (legacy === "offline") return "ERROR";
    if (row && row.enabled === false) return "DISABLED";
    return "UNKNOWN";
  }

  function renderSourceHealthTable(rows) {
    const body = qs("accSourceHealthRows");
    if (!body) return;
    const list = Array.isArray(rows) ? rows.slice(0, 25) : [];
    if (!list.length) {
      body.innerHTML = `<tr class="acc-table-empty-row"><td colspan="6">No sources loaded.</td></tr>`;
      return;
    }
    body.innerHTML = list
      .map((row) => {
        const status = resolveGovernanceStatus(row);
        const name = escapeHtml(row.name || `Source ${row.id}`);
        const host = escapeHtml(row.officialHost || row.officialDomain || "");
        const interval = row.pollIntervalMinutes != null ? `${row.pollIntervalMinutes}m` : "—";
        return `<tr>
          <td data-label="Source"><strong>${name}</strong><div class="acc-note">${host}</div></td>
          <td data-label="Status"><span class="acc-health-badge ${healthBadgeClass(status)}">${escapeHtml(status)}</span></td>
          <td data-label="Interval">${escapeHtml(interval)}</td>
          <td data-label="Last check">${escapeHtml(formatShortTime(row.lastCheckedAt || row.lastVisit))}</td>
          <td data-label="Last change">${escapeHtml(formatShortTime(row.lastDetectedChange))}</td>
          <td data-label="Last error">${escapeHtml(row.lastError || "—")}</td>
        </tr>`;
      })
      .join("");
  }

  function renderAuditSummary(auditRows) {
    const rows = Array.isArray(auditRows) ? auditRows : [];
    const blocks = state.dashboard?.securityBlocks || {};
    const counts = blocks.counts || {};
    if (Object.keys(counts).length) {
      setText("accAuditBlocked", Number(blocks.total) || 0);
      setText("accAuditRedirects", counts.UNSAFE_REDIRECT || 0);
      setText("accAuditPolicy", counts.POLICY_REJECTION || 0);
      const errors = rows.filter((r) => String(r.filterBucket || r.category || "").toUpperCase() === "ERROR").length;
      setText("accAuditErrors", errors || "0");
    } else if (!rows.length) {
      setText("accAuditBlocked", "Not available");
      setText("accAuditRedirects", "Not available");
      setText("accAuditPolicy", "Not available");
      setText("accAuditErrors", "Not available");
      return;
    } else {
      const textOf = (row) => `${row.event || ""} ${row.category || ""} ${row.summary || ""}`.toUpperCase();
      const blocked = rows.filter((r) => /BLOCK|UNSAFE|POLICY|KILL/.test(textOf(r))).length;
      const redirects = rows.filter((r) => /REDIRECT/.test(textOf(r))).length;
      const policy = rows.filter((r) => /POLICY|UNAPPROVED|INVALID/.test(textOf(r))).length;
      const errors = rows.filter((r) => /ERROR|FAIL/.test(textOf(r))).length;
      setText("accAuditBlocked", blocked);
      setText("accAuditRedirects", redirects);
      setText("accAuditPolicy", policy);
      setText("accAuditErrors", errors);
    }
    renderSecurityBlocks();
  }

  function renderSecurityBlocks() {
    const host = qs("accSecurityBlockCounts");
    if (!host) return;
    const counts = state.dashboard?.securityBlocks?.counts || {};
    host.querySelectorAll("[data-block]").forEach((el) => {
      const key = el.getAttribute("data-block");
      el.textContent = String(counts[key] != null ? counts[key] : 0);
    });
    const body = qs("accSecurityBlockRows");
    if (!body) return;
    const recent = state.dashboard?.securityBlocks?.recent || [];
    if (!recent.length) {
      body.innerHTML = `<tr class="acc-table-empty-row"><td colspan="5">No security block events.</td></tr>`;
      return;
    }
    body.innerHTML = recent
      .map(
        (row) => `
      <tr>
        <td data-label="Time">${escapeHtml(row.time || "-")}</td>
        <td data-label="Event">${escapeHtml(row.event || "-")}</td>
        <td data-label="Result">${escapeHtml(row.result || "-")}</td>
        <td data-label="Reason">${escapeHtml(row.reason || "-")}</td>
        <td data-label="Source">${escapeHtml(row.source || row.entity || "-")}</td>
      </tr>`
      )
      .join("");
  }

  function renderLiveReadiness() {
    const host = qs("accLiveReadyChecks");
    const readiness = state.dashboard?.liveReadiness;
    if (!host || !readiness) return;
    const checks = Array.isArray(readiness.checks) ? readiness.checks : [];
    if (checks.length) {
      host.innerHTML = checks
        .map((check) => {
          const pass = check.status === "PASS";
          const value =
            check.id === "green_sources"
              ? String(check.count != null ? check.count : check.detail || "0")
              : check.status;
          return `<article class="acc-live-ready-item ${pass ? "is-pass" : "is-fail"}" title="${escapeHtml(check.detail || "")}">
            <span>${escapeHtml(check.label)}</span>
            <strong>${escapeHtml(value)}</strong>
          </article>`;
        })
        .join("");
    }
    const verdict = readiness.verdict || "NOT READY";
    setText("accLiveReadyVerdictLabel", verdict);
    setText("accLiveReadyVerdictNote", readiness.note || "Does not activate LIVE.");
    const verdictEl = qs("accLiveReadyVerdict");
    if (verdictEl) {
      verdictEl.classList.toggle("is-ready", readiness.readyForHumanApproval === true);
      verdictEl.classList.toggle("is-not-ready", readiness.readyForHumanApproval !== true);
    }
  }

  function renderDryRunResults(override) {
    const last = override || state.lastDryRun || state.dashboard?.lastDryRun;
    const meta = qs("accDryRunResultsMeta");
    const body = qs("accDryRunResultRows");
    if (!body) return;
    if (!last || !last.available || !Array.isArray(last.results) || !last.results.length) {
      if (meta) meta.textContent = last?.note || "No dry-run execution recorded yet.";
      body.innerHTML = `<tr class="acc-table-empty-row"><td colspan="11">No dry-run results.</td></tr>`;
      return;
    }
    if (meta) {
      meta.textContent = `${last.note || "DRY-RUN is NOT LIVE."} · ${last.count || last.results.length} result(s)${
        last.ranAt ? ` · ${last.ranAt}` : ""
      }`;
    }
    body.innerHTML = last.results
      .map((row) => {
        const check = row.check || {};
        return `
      <tr>
        <td data-label="Source">${escapeHtml(row.sourceName || row.source || row.siteId || "-")}</td>
        <td data-label="Mode">${escapeHtml(row.mode || "DRY_RUN")}</td>
        <td data-label="Method">${escapeHtml(row.requestMethod || "GET")}</td>
        <td data-label="Website contacted">${row.websiteContacted === false ? "No" : "Yes"}</td>
        <td data-label="Result">${escapeHtml(row.result || check.reason || (check.changed ? "CHANGED" : "OK"))}</td>
        <td data-label="Selector">${escapeHtml(row.selector || row.health?.selectorStatus || "-")}</td>
        <td data-label="Health">${escapeHtml(row.health?.healthStatus || row.health || "-")}</td>
        <td data-label="Published">${row.published === true ? "Yes" : "No"}</td>
        <td data-label="Draft">${row.draft === true || row.draftCreated === true ? "Yes" : "No"}</td>
        <td data-label="Telegram">${row.telegram === true || row.telegramSent === true ? "Yes" : "No"}</td>
        <td data-label="Audit event">${escapeHtml(row.auditEvent || "DRY_RUN_EXECUTION")}</td>
      </tr>`;
      })
      .join("");
  }

  function formatHealthLabel(value) {
    return String(value || "unknown").replace(/^\w/, (char) => char.toUpperCase());
  }

  function buildDepartmentOptions(selectId, rows, extractor) {
    const select = qs(selectId);
    if (!select) return;
    const current = select.value;
    const values = [...new Set((rows || []).map(extractor).filter(Boolean))].sort();
    select.innerHTML = `<option value="">All</option>${values
      .map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`)
      .join("")}`;
    select.value = current;
  }

  async function loadSnapshot() {
    try {
      const snapshot = await apiFetch("/api/admin/automation-control-center");
      state.dashboard = snapshot.dashboard || null;
      state.sources = Array.isArray(snapshot.sources) ? snapshot.sources : [];
      state.sourcesPagination = {
        page: 1,
        limit: 50,
        total: state.sources.length
      };
      state.recruitments = Array.isArray(snapshot.recruitments) ? snapshot.recruitments : [];
      state.reviews = Array.isArray(snapshot.reviews) ? snapshot.reviews : [];
      state.drafts = Array.isArray(snapshot.drafts) ? snapshot.drafts : [];
      state.workflow = Array.isArray(snapshot.workflow) ? snapshot.workflow : [];
      state.audit = Array.isArray(snapshot.audit) ? snapshot.audit : [];
      state.settings = snapshot.settings || FALLBACK_SETTINGS;
      state.lastDryRun = snapshot.dashboard?.lastDryRun || null;
      if (getAccPageId() === "sources") {
        await loadSourcesPage(state.sourcesPagination.page);
      }
    } catch (err) {
      toastError(err.message || "ACC APIs are unavailable");
      return false;
    }
    return true;
  }

  async function loadControlDetails() {
    if (getAccPageId() !== "controls") return;
    try {
      state.controlDetails = await apiFetch("/api/admin/automation-control-center/controls/components");
    } catch (err) {
      state.controlDetails = null;
      toastError(err.message || "Component status unavailable");
      return false;
    }
    return true;
  }

  async function loadSourcesPage(page) {
    const search = (qs("accSourceSearch")?.value || "").trim();
    const health = qs("accSourceHealthFilter")?.value || "";
    const enabled = qs("accSourceEnabledFilter")?.value || "";
    const limit = state.sourcesPagination.limit || 50;
    const params = new URLSearchParams({
      page: String(Math.max(1, Number(page) || 1)),
      limit: String(limit)
    });
    if (search) params.set("search", search);
    if (health) params.set("health", health);
    if (enabled) params.set("enabled", enabled);
    const response = await (async () => {
      if (typeof window.adminSafeFetch !== "function") {
        throw new Error("Authenticated admin fetch is unavailable");
      }
      return window.adminSafeFetch(`/api/admin/automation-control-center/sources?${params.toString()}`);
    })();
    if (!response || response.success !== true) {
      throw new Error((response && response.message) || "Failed to load sources");
    }
    state.sources = Array.isArray(response.data) ? response.data : [];
    state.sourcesPagination = {
      page: Number(response.pagination?.page || page || 1),
      limit: Number(response.pagination?.limit || limit),
      total: Number(response.pagination?.total || state.sources.length)
    };
  }

  function renderDashboard() {
    const flags = state.dashboard?.flags || {};
    const runtime = state.dashboard?.runtime || {};
    const sourcesOnline = state.sources.filter((item) => item.healthStatus === "healthy").length;
    const sourcesOffline = state.sources.filter((item) => item.healthStatus === "offline").length;
    const processing = state.workflow.filter((item) => !["approved", "rejected"].includes(String(item.status || "").toLowerCase())).length;
    const avgConfidence = state.recruitments.length
      ? Math.round(state.recruitments.reduce((sum, item) => sum + Number(item.confidence || 0), 0) / state.recruitments.length)
      : 0;

    setText("accTotalSources", state.sources.length);
    setText("accSourcesOnline", sourcesOnline);
    setText("accSourcesOffline", sourcesOffline);
    setText("accRecruitmentsProcessing", processing);
    setText("accDraftQueue", state.drafts.length);
    setText("accReviewQueue", state.reviews.length);
    setText("accTodayUpdates", Number(state.dashboard?.operatorOverview?.monitoring?.updatesDetected ?? state.audit.length) || 0);
    setText("accPendingReviews", state.reviews.length);
    setText("accPublishedToday", 0);
    setText("accAverageConfidence", `${avgConfidence}%`);
    setText("accSystemHealth", state.dashboard ? "Integrated" : "Unavailable");
    setText(
      "accAutomationHealth",
      runtime.activationReady ? "Production Ready" : state.dashboard?.isDormant ? "Dormant" : "Restricted"
    );
    setText("accAutomationHealthSub", runtime.activationDecision || "Live runtime status");
    setText("accLastScanHero", `Last scan: ${state.sources[0]?.lastVisit || "Manual only"}`);
    setText("accNextScanHero", runtime.workerActive ? "Worker runtime armed" : "Next planned scan: Not scheduled");
    setText("accRuntimeModeLabel", `Runtime: ${state.dashboard?.isDormant ? "Dormant" : "Live"}`);
    setText("accActivationDecision", `Activation: ${runtime.activationDecision || "NO-GO"}`);
    setText(
      "accPipelineFlagLabel",
      `RECRUITMENT_PIPELINE_ENABLED = ${flags.RECRUITMENT_PIPELINE_ENABLED ? "ON" : "OFF"}`
    );
    setText("accWorkerStatusPill", `Worker: ${runtime.workerActive ? "Active" : "Off"}`);
    setText("accPipelineStatusPill", `Pipeline: ${runtime.pipelineActive ? "Active" : "Off"}`);
    setText("accPublishStatusPill", `Publishing: ${runtime.autoPublishBlocked === false ? "Enabled" : "Manual only"}`);
    setText("accTelegramStatusPill", `Telegram: ${runtime.telegramActive ? "Active" : "Off"}`);
    renderPublishingControls();
    renderManualWorkflow();
    renderActiveSources();
    renderRecentPipelineActivity();
    renderOperatorOverview();
    renderSimpleWorkflow();
    renderOverviewCards();
  }

  function isQueueInfraText(value) {
    return /redis|bullmq|\bbull:/i.test(String(value || ""));
  }

  function pipelineStage(id) {
    const stages = state.controlDetails && state.controlDetails.pipeline;
    if (!Array.isArray(stages)) return null;
    return stages.find((row) => row.id === id) || null;
  }

  function workflowCount(id) {
    const workflow = Array.isArray(state.dashboard?.manualWorkflow) ? state.dashboard.manualWorkflow : [];
    const stage = workflow.find((row) => row.id === id);
    return stage ? stage.count : null;
  }

  function renderSimpleWorkflow() {
    if (!qs("accSimpleWorkflow")) return;
    const op = state.dashboard?.operatorOverview || {};
    const flags = state.dashboard?.flags || {};
    const monitoring = op.monitoring || {};
    const monStage = pipelineStage("monitoring");
    const monitoringOn = monStage
      ? monStage.state === "ON"
      : flags.PRODUCTION_MONITORING_ENABLED === true || String(monitoring.status || "").toUpperCase() === "ON";
    setStateBadge("accSimpleMonitoring", monitoringOn ? "ON" : "OFF");

    const detected = workflowCount("detected");
    const detectedCount = detected == null ? Number(monitoring.updatesDetected ?? 0) || 0 : detected;
    setText("accSimpleDetected", String(detectedCount));

    setStateBadge("accSimpleApproval", "YES required");

    const aiStage = pipelineStage("aiDraft");
    const geminiOn = aiStage ? aiStage.state === "ON" : flags.AUTO_DRAFT_ENABLED === true;
    setStateBadge("accSimpleGemini", geminiOn ? "ON" : "OFF");

    const matchStage = pipelineStage("match");
    const matchingOn = matchStage ? matchStage.state === "ON" : flags.RECRUITMENT_PIPELINE_ENABLED === true;
    setStateBadge("accSimpleMatching", matchingOn ? "ON" : "OFF");

    const reviews = workflowCount("reviewQueue");
    const reviewCount = reviews == null ? Number(op.draftQueue?.needsReview ?? 0) || 0 : reviews;
    setText("accSimpleDraftReview", String(reviewCount));
    setStateBadge("accSimplePublish", "LOCKED");
  }

  function na(value) {
    if (value === undefined || value === null || value === "") return "Not available";
    return String(value);
  }

  function toneClass(tone) {
    const t = String(tone || "off").toLowerCase();
    if (t === "on" || t === "ready" || t === "green") return "is-on";
    if (t === "blocked" || t === "lock" || t === "locked") return "is-blocked";
    if (t === "warn" || t === "warning" || t === "yellow" || t === "pending") return "is-warn";
    if (t === "error") return "is-error";
    if (t === "safe" || t === "dormant") return "is-safe";
    return "is-off";
  }

  function applyPillTone(el, state) {
    if (!el) return;
    el.classList.remove("is-on", "is-off", "is-blocked", "is-warn", "is-error", "is-safe");
    const normalized = String(state || "OFF").toUpperCase();
    if (normalized.includes("BLOCK") || normalized.includes("LOCK")) el.classList.add("is-blocked");
    else if (normalized === "ON" || normalized === "RUNNING" || normalized === "ONLINE" || normalized === "AVAILABLE") el.classList.add("is-on");
    else if (normalized.includes("DORMANT") || normalized.includes("SAFE")) el.classList.add("is-safe");
    else if (normalized === "YELLOW" || normalized === "WARNING" || normalized === "PENDING") el.classList.add("is-warn");
    else if (normalized === "ERROR") el.classList.add("is-error");
    else el.classList.add("is-off");
  }

  function formatShortTime(value) {
    if (!value || value === "Not available") return "Not available";
    const time = Date.parse(value);
    if (!Number.isFinite(time)) return String(value);
    try {
      return new Date(time).toLocaleString();
    } catch {
      return String(value);
    }
  }

  function renderOperatorOverview() {
    if (getAccPageId() !== "overview") return;
    const op = state.dashboard?.operatorOverview;
    if (!op) {
      setText("accOverallState", "Not available");
      return;
    }

    const overall = op.overall || {};
    const strip = op.statusStrip || {};
    const safety = op.safety || {};
    const flags = state.dashboard?.flags || {};
    const runtime = state.dashboard?.runtime || {};

    setText("accOverallState", overall.state || "Not available");
    const overallDot = qs("accOverallDot");
    if (overallDot) {
      overallDot.classList.remove("is-safe", "is-off", "is-blocked", "is-on", "is-warn");
      overallDot.classList.add(toneClass(overall.tone || "safe"));
    }

    const monitoringItem = strip.monitoring || {};
    const schedulerItem = strip.scheduler || {};
    const aiItem = strip.aiDraft || {};
    const autoPublishItem = strip.autoPublish || {};
    const telegramItem = strip.telegram || {};
    const workerItem = strip.worker || {};
    const gatewayItem = strip.notificationGateway || {};
    const reviewPipelineOn = flags.RECRUITMENT_PIPELINE_ENABLED === true;

    setText("accTopMonitoringState", monitoringItem.state || "OFF");
    setText("accTopMonitoringStateMirror", monitoringItem.state || "OFF");
    applyPillTone(document.querySelector('.acc-status-tile[data-status="monitoring"]'), monitoringItem.state);

    const schedulerState = schedulerItem.state || "OFF";
    setText("accTopSchedulerState", schedulerState);
    setStateBadge("accSchedulerStatusBadge", schedulerState);
    applyPillTone(document.querySelector('.acc-status-tile[data-status="scheduler"]'), schedulerState);

    setText("accTopAiState", aiItem.state || "OFF");
    applyPillTone(document.querySelector('.acc-status-tile[data-status="ai"]'), aiItem.state);

    setText("accTopReviewPipelineState", reviewPipelineOn ? "ON" : "OFF");
    applyPillTone(document.querySelector('.acc-status-tile[data-status="review-pipeline"]'), reviewPipelineOn ? "ON" : "OFF");

    const telegramState = telegramItem.state || "OFF";
    setText("accTopTelegramState", telegramState);
    setStateBadge("accTelegramStatusBadge", telegramState);
    applyPillTone(document.querySelector('.acc-status-tile[data-status="telegram"]'), telegramState);

    const gatewayState = gatewayItem.state || "OFF";
    setText("accTopGatewayState", gatewayState);
    applyPillTone(document.querySelector('.acc-status-tile[data-status="gateway"]'), gatewayState);

    const workerState = workerItem.state || "OFF";
    setText("accTopWorkerState", workerState);
    applyPillTone(document.querySelector('.acc-status-tile[data-status="worker"]'), workerState);

    const autoPublishState = autoPublishItem.state === "BLOCKED" || autoPublishItem.state === "LOCKED"
      ? "LOCKED"
      : (autoPublishItem.state || "LOCKED");
    setText("accTopAutoPublishState", autoPublishState);
    setStateBadge("accAutoPublishStatusBadge", "LOCKED OFF");
    applyPillTone(document.querySelector('.acc-status-tile[data-status="auto-publish"]'), "LOCKED");

    setText(
      "accSafetyActivation",
      state.dashboard?.isDormant && !safety.dryRun
        ? "OFF / DORMANT"
        : safety.dryRun
          ? "DRY RUN"
          : (safety.automationActivation || "OFF")
    );
    const modeLabel = safety.mode || (safety.dryRun ? "DRY_RUN" : "DORMANT");
    setText("accSafetyMode", modeLabel);
    const masterLabel = safety.masterEnabled ? "ON" : "OFF";
    const emergencyLabel = safety.emergencyStop ? "ACTIVE" : "READY";
    const liveLabel =
      safety.live === true && safety.masterEnabled === true && !safety.emergencyStop ? "ON" : "OFF";
    setText("accSafetyMaster", masterLabel);
    setText("accSafetyMasterMirror", masterLabel);
    setText("accMasterControlState", masterLabel);
    const masterBtn = qs("accBtnMasterToggle");
    if (masterBtn) {
      const blocked = safety.emergencyStop === true;
      masterBtn.disabled = blocked;
      masterBtn.textContent = blocked ? "Automation ON unavailable" : (safety.masterEnabled ? "Set Automation OFF" : "Set Automation ON");
      masterBtn.setAttribute("data-control-next", safety.masterEnabled ? "false" : "true");
      masterBtn.setAttribute(
        "data-control-effect",
        safety.masterEnabled
          ? "Stops new automation work. Individual settings stay as they are. It does not publish."
          : "Can promote mode to LIVE. It does not publish pages. Auto-Publish stays LOCKED."
      );
    }
    setText("accSafetyLive", liveLabel);
    setText("accSafetyEmergency", emergencyLabel);
    setText("accSafetyEmergencyMirror", emergencyLabel);
    setText("accEmergencyControlState", emergencyLabel);
    setText(
      "accEmergencyExplain",
      safety.emergencyStop
        ? "ACTIVE — blocks monitoring execution, dry-run batches, scheduler, and worker automation."
        : "READY — engages to block monitoring execution, dry-run batches, scheduler, and worker automation."
    );
    setText("accSafetyAutoPublish", "LOCKED / HUMAN REQUIRED");
    setText("accSafetyHumanPublish", "REQUIRED");
    setText("accSafetyMutation", safety.productionMutation || "BLOCKED");
    setText("accPublishingModeStatus", "MANUAL REVIEW ONLY");
    setText("accPublishingModeBadge", "Publishing Mode: MANUAL REVIEW ONLY");
    setText("accDryRunStateBadge", safety.dryRun ? "ACTIVE" : "INACTIVE");
    setStateBadge("accDryRunStateBadge", safety.dryRun ? "ON" : "OFF");

    qs("accModeChipDormant")?.classList.toggle("is-active", modeLabel === "DORMANT" && !safety.dryRun && !safety.live);
    qs("accModeChipDryRun")?.classList.toggle("is-active", modeLabel === "DRY_RUN" || safety.dryRun === true);
    // LIVE chip never lights as an ordinary mode; only when backend reports true live execution.
    const liveArmed = safety.live === true && safety.masterEnabled === true && !safety.emergencyStop;
    qs("accModeChipLive")?.classList.toggle("is-active", liveArmed);
    qs("accModeChipLive")?.classList.toggle("is-locked", !liveArmed);

    renderPolicyLists(safety.hardRestrictions);
    renderSourceHealthTable(state.sources || []);
    renderAuditSummary(state.audit || []);
    renderLiveReadiness();
    renderDryRunResults();
    const sources = Array.isArray(state.sources) ? state.sources : [];
    setText("accOpsSourceTotal", sources.length);
    // Prefer governance health when present so legacy "healthy" cannot inflate both Healthy and Degraded.
    setText(
      "accOpsSourceHealthy",
      sources.filter((s) => {
        const gov = String(s.governanceHealthStatus || "").trim().toUpperCase();
        if (gov) return gov === "HEALTHY";
        return String(s.healthStatus || "").toLowerCase() === "healthy";
      }).length
    );
    setText(
      "accOpsSourceDegraded",
      sources.filter((s) => {
        const gov = String(s.governanceHealthStatus || "").trim().toUpperCase();
        if (gov) return gov === "DEGRADED" || gov === "UNKNOWN";
        return String(s.healthStatus || "").toLowerCase() === "warning";
      }).length
    );
    setText(
      "accOpsSourceDisabled",
      sources.filter((s) => !s.enabled || String(s.governanceHealthStatus || "").toUpperCase() === "DISABLED").length
    );

    const actionsHost = qs("accHumanActionList");
    if (actionsHost) {
      const actions = buildHumanActionCards(op);
      if (!actions.length) {
        actionsHost.innerHTML = `<p class="acc-empty">Nothing requires your action right now.</p>`;
      } else {
        actionsHost.innerHTML = actions.map((action) => `
          <article class="acc-action-card">
            <div>
              <strong>${escapeHtml(action.what)}</strong>
              <span class="acc-action-card__why">${escapeHtml(action.why)}</span>
            </div>
            <a href="${escapeHtml(action.href)}" class="header-action-btn">${escapeHtml(action.action)}</a>
          </article>
        `).join("");
      }
    }

    const monitoring = op.monitoring || {};
    setText("accMonEnabled", monitoring.sourcesEnabled ?? 0);
    setText("accMonHealthy", monitoring.sourcesHealthy ?? 0);
    setText("accMonWarning", monitoring.sourcesWarning ?? 0);
    setText("accMonBlocked", monitoring.sourcesBlocked ?? 0);
    setText("accMonLastCycle", formatShortTime(monitoring.lastCycle));
    setText("accMonUpdates", monitoring.updatesDetected ?? 0);

    const sourceRows = qs("accMonitoringSourceRows");
    if (sourceRows) {
      const rows = Array.isArray(monitoring.sources) ? monitoring.sources : [];
      if (!rows.length) {
        sourceRows.innerHTML = `<tr><td colspan="6" class="acc-empty">No source data returned.</td></tr>`;
      } else {
        sourceRows.innerHTML = rows.map((row) => `
          <tr>
            <td><a href="${escapeHtml(row.href || "/admin/monitoring")}">${escapeHtml(row.name || "Source")}</a></td>
            <td>${escapeHtml(na(row.organization))}</td>
            <td><span class="acc-state ${toneClass(row.tone)}">${escapeHtml(row.status || "OFF")}</span></td>
            <td>${escapeHtml(formatShortTime(row.lastChecked))}</td>
            <td>${escapeHtml(formatShortTime(row.lastChange))}</td>
            <td>${escapeHtml(na(row.reason))}</td>
          </tr>
        `).join("");
      }
    }

    const updatesHost = qs("accRecentUpdatesList");
    if (updatesHost) {
      const updateEvents = (Array.isArray(op.activityTimeline) ? op.activityTimeline : [])
        .filter((event) => event.component === "Updates" || /update/i.test(event.title || ""))
        .slice(0, 8);
      if (!updateEvents.length) {
        updatesHost.innerHTML = `<li class="acc-empty">No recent updates.</li>`;
      } else {
        updatesHost.innerHTML = updateEvents.map((event) => `
          <li>
            <strong>${escapeHtml(event.detail || event.title || "Update")}</strong>
            <span>${escapeHtml(formatShortTime(event.at))} · ${escapeHtml(event.outcome || "")}</span>
            <a href="${escapeHtml(event.href || "/admin/monitoring/updates")}">Open</a>
          </li>
        `).join("");
      }
    }

    const drafts = op.draftQueue || {};
    const workflow = Array.isArray(state.dashboard?.manualWorkflow) ? state.dashboard.manualWorkflow : [];
    const countById = (id) => {
      const stage = workflow.find((row) => row.id === id);
      return stage ? stage.count : null;
    };
    setText("accPipeSourceCount", monitoring.sourcesEnabled ?? "—");
    setText("accPipeUpdateCount", monitoring.updatesDetected ?? countById("detected") ?? 0);
    setText("accPipeExtractCount", "Not available");
    setText("accPipeAiCount", "Not available");
    setText("accPipeMatchCount", drafts.needsReview ?? 0);
    setText("accPipeDraftCount", drafts.waiting ?? countById("draft") ?? 0);
    setText("accPipeReviewCount", drafts.needsReview ?? countById("reviewQueue") ?? 0);
    setText("accPipeApproveCount", drafts.approved ?? countById("manualApproval") ?? 0);
    setText("accPipeGeneratorCount", drafts.waiting ?? 0);
    setText("accPipePublishCount", drafts.published ?? countById("manualPublish") ?? 0);

    const ai = op.ai || {};
    setStateBadge("accAiConversionState", ai.conversion || "OFF");
    setText("accAiLatestExtraction", na(ai.latestExtraction));
    setText("accAiLatestConversion", formatShortTime(ai.latestConversion));
    setText("accAiSuccessful", na(ai.successful));
    setText("accAiWeak", na(ai.weak));
    setText("accAiBlocked", na(ai.blocked));
    setText("accAiNeedsManual", na(ai.needsManualStructure));

    const scheduler = op.scheduler || {};
    setStateBadge("accSchedulerCardStatus", scheduler.status || "OFF");
    setText("accSchedulerDetailStatus", scheduler.status || "OFF");
    setText("accSchedulerLastRun", formatShortTime(scheduler.lastRun));
    setText("accSchedulerNextRun", scheduler.nextRun || "Not available");
    const cycles = na(scheduler.cyclesCompleted);
    const errors = na(scheduler.errors);
    setText(
      "accSchedulerCyclesErrors",
      cycles === "Not available" && errors === "Not available"
        ? "Not available"
        : `${cycles} / ${errors}`
    );

    const telegram = op.telegram || {};
    setText("accTelegramDeliveryState", telegram.delivery || "OFF");
    setText("accGatewayState", gatewayState);
    setText("accTelegramPending", na(telegram.pendingNotifications));
    setText("accTelegramSent", na(telegram.sent));
    setText("accTelegramFailed", na(telegram.failed));
    setText("accTelegramLastError", na(telegram.lastError));

    setStateBadge("accWorkerCardState", workerState);
    setText("accWorkerDetailStatus", workerState);
    setText("accWorkerHeartbeat", na(workerItem.lastHeartbeat));
    setText("accWorkerLastJob", na(workerItem.lastJob));
    const workerError = na(workerItem.lastError);
    state.queueInfraNote = isQueueInfraText(workerError) ? workerError : "";
    setText("accWorkerLastError", state.queueInfraNote ? "See Advanced" : workerError);

    renderErrorGroups(Array.isArray(op.errorsWarnings) ? op.errorsWarnings : []);

    const advanced = op.advanced || {};
    setText("accAdvCycleId", na(advanced.lastCycleId));
    setText("accAdvActivation", safety.activationDecision || advanced.readiness?.decision || runtime.activationDecision || "NO-GO");
    const flagsEl = qs("accAdvFlags");
    if (flagsEl) {
      flagsEl.textContent = JSON.stringify(advanced.flags || flags || {}, null, 2);
    }
    const refsHost = qs("accAdvRefs");
    if (refsHost) {
      const refs = Array.isArray(advanced.refs) ? advanced.refs : [];
      if (!refs.length) {
        refsHost.innerHTML = `<tr><td colspan="6" class="acc-empty">No entity IDs available.</td></tr>`;
      } else {
        refsHost.innerHTML = refs.map((ref) => `
          <tr>
            <td>${escapeHtml(ref.title || "")}</td>
            <td>${escapeHtml(ref.recruitmentId != null ? `Recruitment ID: ${ref.recruitmentId}` : "—")}</td>
            <td>${escapeHtml(ref.updateId != null ? `Update ID: ${ref.updateId}` : "—")}</td>
            <td>${escapeHtml(ref.reviewId != null ? `Review ID: ${ref.reviewId}` : "—")}</td>
            <td>${escapeHtml(ref.draftId != null ? `Draft ID: ${ref.draftId}` : "—")}</td>
            <td>${escapeHtml(ref.event || "—")}</td>
          </tr>
        `).join("");
      }
    }
  }

  function buildHumanActionCards(op) {
    const cards = [];
    const seen = new Set();
    const push = (key, card) => {
      if (seen.has(key)) return;
      seen.add(key);
      cards.push(card);
    };

    const refs = Array.isArray(op?.advanced?.refs) ? op.advanced.refs : [];
    for (const ref of refs) {
      if (ref.reviewId != null) {
        push(`review-${ref.reviewId}`, {
          what: ref.title || `Review ID: ${ref.reviewId}`,
          why: "Needs review",
          action: "Open Review",
          href: "/admin/recruitment-review-queue"
        });
      } else if (ref.draftId != null) {
        push(`draft-${ref.draftId}`, {
          what: `Draft ID: ${ref.draftId}`,
          why: ref.title ? `${ref.title} — awaiting generator / manual publish path` : "Draft waiting",
          action: "Open Generator",
          href: `/generator?draftId=${encodeURIComponent(ref.draftId)}`
        });
      } else if (ref.updateId != null) {
        push(`update-${ref.updateId}`, {
          what: `Update ID: ${ref.updateId}`,
          why: ref.title ? `${ref.title} — needs review` : "Needs review",
          action: "Open Review",
          href: "/admin/monitoring/updates"
        });
      }
    }

    for (const action of Array.isArray(op?.humanActions) ? op.humanActions : []) {
      push(action.id || action.label, {
        what: action.label || "Action required",
        why: "Requires human attention",
        action: action.cta || "Open",
        href: action.href || "#"
      });
    }
    return cards.slice(0, 12);
  }

  function renderErrorGroups(rows) {
    const groups = { critical: [], warning: [], info: [], queue: [] };
    if (state.queueInfraNote) {
      groups.queue.push(`<li><strong>Worker</strong><span>${escapeHtml(state.queueInfraNote)}</span></li>`);
    }
    for (const row of rows) {
      const status = String(row.status || "").toUpperCase();
      const item = `
        <li>
          <strong>${escapeHtml(row.component || "System")}</strong>
          <span>${escapeHtml(row.message || "")}</span>
          <em>${escapeHtml(formatShortTime(row.at))}</em>
          ${row.href ? `<a href="${escapeHtml(row.href)}">Open</a>` : ""}
        </li>`;
      if (isQueueInfraText(`${row.component || ""} ${row.message || ""}`)) {
        groups.queue.push(item);
        continue;
      }
      if (status === "ERROR" || status === "CRITICAL") groups.critical.push(item);
      else if (status === "WARNING" || status === "BLOCKED" || status === "YELLOW") groups.warning.push(item);
      else groups.info.push(item);
    }
    const fill = (id, list) => {
      const host = qs(id);
      if (!host) return;
      host.innerHTML = list.length ? list.join("") : `<li class="acc-empty">None</li>`;
    };
    fill("accErrorsCritical", groups.critical);
    fill("accErrorsWarning", groups.warning);
    fill("accErrorsInfo", groups.info);
    fill("accAdvancedQueueErrorList", groups.queue);
  }

  function renderOverviewCards() {
    setText("accOverviewSourcesMeta", `${state.sources.length} sources`);
    setText("accOverviewRecruitmentsMeta", `${state.recruitments.length} tracked`);
    setText("accOverviewReviewsMeta", `${state.reviews.length} pending`);
    setText("accOverviewDraftsMeta", `${state.drafts.length} drafts`);
    setText("accOverviewQueueMeta", `${state.workflow.length} items`);
    const health = qs("accSystemHealth")?.textContent || (state.dashboard ? "Integrated" : "Unknown");
    setText("accOverviewHealthMeta", health);
    const flags = state.settings?.runtimeFlags || state.dashboard?.flags || {};
    const onCount = Object.values(flags).filter(Boolean).length;
    setText("accOverviewFlagsMeta", onCount ? `${onCount} flags ON` : "Flags OFF");
  }

  function stateClass(status) {
    const normalized = String(status || "OFF").toUpperCase();
    if (normalized.includes("LOCK") || normalized.includes("BLOCK")) return "is-locked";
    if (normalized === "REQUIRED" || normalized === "MANUAL" || normalized === "YES REQUIRED") return "is-pending";
    if (normalized === "ON" || normalized === "READY" || normalized === "AVAILABLE" || normalized === "ONLINE" || normalized === "RUNNING" || normalized === "GREEN") return "is-ready";
    if (normalized === "PENDING" || normalized === "YELLOW" || normalized === "WARNING" || normalized === "DORMANT" || normalized === "ARMED") return "is-pending";
    if (normalized === "ERROR" || normalized === "FAILED") return "is-error";
    return "is-off";
  }

  function setStateBadge(id, status) {
    const el = qs(id);
    if (!el) return;
    const label = String(status || "OFF");
    el.textContent = label;
    el.classList.remove("is-off", "is-on", "is-locked", "is-pending", "is-ready", "is-error");
    el.classList.add(stateClass(label));
  }

  function setSwitch(id, labelId, enabled) {
    const button = qs(id);
    const on = enabled === true;
    if (button) {
      button.setAttribute("aria-checked", on ? "true" : "false");
      button.classList.toggle("is-on", on);
    }
    setText(labelId, on ? "ON" : "OFF");
  }

  function renderPublishingControls() {
    const controls = state.dashboard?.publishingControls || {};
    const scheduler = controls.scheduler || {};
    const telegram = controls.telegram || {};
    const autoPublish = controls.autoPublish || { status: "LOCKED OFF", locked: true };
    const publishingMode = controls.publishingMode || "MANUAL REVIEW ONLY";
    const schedulerStatus = scheduler.status || "OFF";
    const telegramStatus = telegram.status || "OFF";

    const components = Array.isArray(controls.components) ? controls.components : [];
    const activeCount = components.filter((c) => c && c.locked !== true && c.enabled === true).length;
    const automationLabel = controls.dormant
      ? "OFF"
      : activeCount === 0
        ? "OFF"
        : state.dashboard?.runtime?.activationReady
          ? "ON"
          : "PARTIAL";

    setStateBadge("accSchedulerStatusBadge", schedulerStatus);
    setStateBadge("accTelegramStatusBadge", telegramStatus);
    setStateBadge("accAutoPublishStatusBadge", autoPublish.status || "LOCKED OFF");
    setText("accPublishingModeStatus", publishingMode);
    setText("accPublishingModeBadge", `Publishing Mode: ${publishingMode}`);
    setStateBadge("accSafetyAutomationState", automationLabel);
    const gate = controls.safetyGate || {};
    setText("accSafetyGateState", gate.label || (gate.active === false ? "INACTIVE" : "ACTIVE"));
    setText("accLockPanelStatus", "LOCKED");

    setSwitch("accSchedulerToggle", "accSchedulerToggleLabel", scheduler.enabled === true);
    setText("accSchedulerCurrentStatus", schedulerStatus);
    setStateBadge("accSchedulerStateLabel", schedulerStatus);

    setSwitch("accTelegramToggle", "accTelegramToggleLabel", telegram.enabled === true);
    setText("accTelegramCurrentStatus", telegramStatus);
    setText("accTelegramConfiguredStatus", telegram.configurationStatus || (telegram.configured ? "Configured" : "Not configured"));
    setStateBadge("accTelegramStateLabel", telegramStatus);

    renderOperatorControlCards(controls);
  }

  const CONTROL_GROUPS = [
    { id: "monitoring", anchor: "accSettingsMonitoring", label: "1. Monitoring Settings", ids: ["monitoring"] },
    {
      id: "approval",
      anchor: "accSettingsApproval",
      label: "2. Approval Settings",
      ids: [],
      note: "There is no extra approval switch. Choose YES or NO in Review Center before Gemini processing. Auto-Publish stays LOCKED."
    },
    { id: "gemini", anchor: "accSettingsGemini", label: "3. AI / Gemini Settings", ids: ["aiDraft"] },
    { id: "recruitment", anchor: "accSettingsRecruitment", label: "4. Recruitment Settings", ids: ["recruitmentPipeline"] },
    { id: "notify", anchor: "accSettingsNotification", label: "5. Notification Settings", ids: ["notificationGateway", "telegram"] },
    { id: "advanced", anchor: "accSettingsAdvanced", label: "6. Advanced / System Health", ids: ["scheduler", "crawler", "worker"] }
  ];

  function renderOneControlCard(component) {
    const locked = component.locked === true;
    const enabled = component.enabled === true;
    const status = component.status || (enabled ? "ON" : "OFF");
    const deps = Array.isArray(component.dependencies) && component.dependencies.length
      ? component.dependencies.join(", ")
      : "None";
    const unavailableNote = component.unavailableBecause
      ? `<p class="acc-note acc-note--warn" role="status">${escapeHtml(component.unavailableBecause)}</p>`
      : "";
    const configured = component.configurationStatus
      ? `<div><dt>Configuration</dt><dd>${escapeHtml(component.configurationStatus)}</dd></div>`
      : "";
    const effective = component.armed === true || String(status).toUpperCase() === "ON"
      ? "Effective"
      : enabled
        ? "Configured (not effective)"
        : "Off";
    let action = "";
    if (locked) {
      action = `<div class="acc-locked-badge" aria-label="Locked"><strong>LOCKED</strong></div>`;
    } else {
      const nextOn = !enabled;
      const label = enabled ? "Turn OFF" : "Turn ON";
      action = `<button type="button" class="header-action-btn ${enabled ? "header-action-btn--ghost" : "header-action-btn--primary"}" data-control-key="${escapeHtml(component.inputKey || "")}" data-control-next="${nextOn ? "true" : "false"}" data-control-name="${escapeHtml(component.name || "")}">${label}</button>`;
    }
    return `
      <article class="acc-control-card ${locked ? "acc-control-card--locked" : ""}" data-control-id="${escapeHtml(component.id || "")}">
        <div class="acc-control-card__head">
          <div>
            <h3>${escapeHtml(component.name || "")}</h3>
            <p>${escapeHtml(component.purpose || "")}</p>
          </div>
          <strong class="acc-state ${stateClass(status)}" aria-label="Status ${escapeHtml(status)}">${escapeHtml(status)}</strong>
        </div>
        <dl class="acc-control-meta">
          <div><dt>Dependencies</dt><dd>${escapeHtml(deps)}</dd></div>
          <div><dt>If enabled</dt><dd>${escapeHtml(component.enableEffect || "—")}</dd></div>
          <div><dt>If disabled</dt><dd>${escapeHtml(component.disableEffect || "—")}</dd></div>
          <div><dt>Runtime</dt><dd>${escapeHtml(effective)}</dd></div>
          ${configured}
        </dl>
        ${unavailableNote}
        <div class="acc-control-card__actions">${action}</div>
      </article>
    `;
  }

  function renderOperatorControlCards(controls) {
    const host = qs("accOperatorControls");
    if (!host) return;
    const detailRenderer = window.AccControlsDetail;
    if (state.controlDetails && detailRenderer) {
      const openIds = new Set(
        Array.from(host.querySelectorAll("details[data-acc-comp-details][open]")).map((el) =>
          el.getAttribute("data-acc-comp-details")
        )
      );
      detailRenderer.renderComponents(host, state.controlDetails, openIds);
      detailRenderer.renderFlow(qs("accDependencyFlow"), state.controlDetails);
      detailRenderer.renderAutoPublish(qs("accAutoPublishDetail"), state.controlDetails);
      detailRenderer.renderMeta(qs("accControlsMeta"), state.controlDetails);
      return;
    }
    const components = Array.isArray(controls.components) ? controls.components : [];
    const actionable = components.filter((component) => component && component.id !== "autoPublish");
    if (!actionable.length) {
      host.innerHTML = `<p class="acc-empty">Control components unavailable.</p>`;
      return;
    }

    const byId = new Map(actionable.map((component) => [component.id, component]));
    const used = new Set();
    const sections = [];

    CONTROL_GROUPS.forEach((group) => {
      const rows = group.ids.map((id) => byId.get(id)).filter(Boolean);
      rows.forEach((row) => used.add(row.id));
      if (!rows.length && !group.note) return;
      sections.push({ id: group.id, anchor: group.anchor, label: group.label, note: group.note || "", rows });
    });

    const leftover = actionable.filter((component) => !used.has(component.id));
    if (leftover.length) {
      const advanced = sections.find((section) => section.id === "advanced");
      if (advanced) advanced.rows.push(...leftover);
      else {
        sections.push({
          id: "advanced",
          anchor: "accSettingsAdvanced",
          label: "6. Advanced / System Health",
          note: "",
          rows: leftover
        });
      }
    }

    host.innerHTML = sections.map((section) => `
      <section class="acc-settings-section${section.id === "advanced" ? " acc-settings-section--advanced" : ""}" id="${escapeHtml(section.anchor || "")}" aria-label="${escapeHtml(section.label)}">
        <h3 class="acc-settings-section__title">${escapeHtml(section.label)}</h3>
        ${section.note ? `<p class="acc-note">${escapeHtml(section.note)}</p>` : ""}
        <div class="acc-control-group__grid">
          ${section.rows.map((component) => renderOneControlCard(component)).join("")}
        </div>
      </section>
    `).join("");
  }

  async function confirmEnable(title, details) {
    if (window.AdminUI && typeof window.AdminUI.simpleConfirm === "function") {
      return window.AdminUI.simpleConfirm({
        title,
        details,
        warnText: "This requires explicit confirmation.",
        confirmLabel: "Confirm",
        variant: "danger"
      });
    }
    return window.confirm(`${title}\n\n${details}`);
  }

  async function toggleControlPayload(payload, confirmTitle, confirmDetails) {
    const ok = await confirmEnable(confirmTitle, confirmDetails);
    if (!ok) return;
    const data = await apiFetch("/api/admin/automation-control-center/controls", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!state.dashboard) state.dashboard = {};
    state.dashboard.publishingControls = data;
    if (data && data.flags) {
      if (!state.dashboard.flags) state.dashboard.flags = {};
      Object.assign(state.dashboard.flags, data.flags);
    }
    renderPublishingControls();
    const refreshed = await Promise.all([loadSnapshot(), loadControlDetails()]);
    renderAll();
    if (refreshed.some((ok) => ok === false)) {
      toastError("Control saved, but status refresh failed. Use Refresh to confirm the saved state.");
      return;
    }
    toastSuccess("Control updated.");
  }

  async function toggleControl(kind, nextEnabled) {
    const payload = kind === "scheduler"
      ? { schedulerEnabled: nextEnabled }
      : { telegramEnabled: nextEnabled };
    const title = kind === "scheduler"
      ? (nextEnabled ? "Turn Scheduler ON?" : "Turn Scheduler OFF?")
      : (nextEnabled ? "Turn Telegram ON?" : "Turn Telegram OFF?");
    const details = kind === "scheduler"
      ? (nextEnabled
        ? "This arms scheduler activation. Effective cycles still need Monitoring + Live crawler. It will not publish pages automatically."
        : "This disarms scheduler activation.")
      : (nextEnabled
        ? "This arms Telegram delivery. Notification Gateway must already be ON. It will not publish pages."
        : "This stops Telegram delivery authorization.");
    await toggleControlPayload(payload, title, details);
  }

  async function onSchedulerToggle() {
    const currentlyOn = qs("accSchedulerToggle")?.getAttribute("aria-checked") === "true";
    await toggleControl("scheduler", !currentlyOn);
  }

  async function onTelegramToggle() {
    const currentlyOn = qs("accTelegramToggle")?.getAttribute("aria-checked") === "true";
    await toggleControl("telegram", !currentlyOn);
  }

  async function onOperatorControlClick(event) {
    if (event.target.closest("[data-acc-detail-refresh]")) {
      await loadControlDetails();
      renderPublishingControls();
      if (state.controlDetails) toastSuccess("Component status refreshed.");
      return;
    }
    const button = event.target.closest("[data-control-key]");
    if (!button || button.disabled) return;
    const key = button.getAttribute("data-control-key");
    const next = button.getAttribute("data-control-next") === "true";
    const name = button.getAttribute("data-control-name") || "Control";
    const effect = button.getAttribute("data-control-effect") || "";
    if (!key) return;
    const payload = { [key]: next };
    const title = next ? `Turn ${name} ON?` : `Turn ${name} OFF?`;
    const enabledComponents = Object.values(state.controlDetails?.components || {})
      .filter((component) => component.enabled === true && component.id !== "autoPublish")
      .map((component) => component.name);
    let details;
    if (key === "masterEnabled" && next) {
      payload.mode = "LIVE";
      payload.promoteToLive = true;
      details = `${effect} The individual controls will not be changed. ${
        enabledComponents.length
          ? `These are already ON and may become active: ${enabledComponents.join(", ")}.`
          : "No automation starts until you separately turn ON its component control."
      } This explicitly promotes the mode to LIVE. Auto-Publish stays LOCKED. Gemini processing still waits for Admin YES.`;
    } else if (key === "masterEnabled") {
      details = `${effect} Individual component settings will remain as they are and could resume if Master is enabled later. A job already in progress may finish.`;
    } else if (next) {
      details = `${effect ? `${effect} ` : ""}This will set ${key}=true. It will not publish pages automatically. Auto-Publish remains LOCKED/OFF.`;
      if (key === "notificationGatewayEnabled" && state.controlDetails?.flags?.TELEGRAM_DELIVERY_ENABLED === true) {
        details += " Telegram is already ON; enabling the Gateway may allow outbound Telegram notifications.";
      }
    } else {
      details = `${effect ? `${effect} ` : ""}This will set ${key}=false. Turning OFF does not change other component settings.`;
    }
    await toggleControlPayload(payload, title, details);
  }

  function renderManualWorkflow() {
    const host = qs("accManualWorkflow");
    if (!host) return;
    const stages = Array.isArray(state.dashboard?.manualWorkflow) ? state.dashboard.manualWorkflow : [];
    host.innerHTML = stages.map((stage) => `
      <li class="acc-flow__step">
        <span class="acc-state ${stateClass(stage.status)}">${escapeHtml(stage.status || "OFF")}</span>
        <span class="acc-flow__label">${escapeHtml(stage.label || "")}</span>
        <strong class="acc-flow__count">${escapeHtml(stage.count ?? 0)}</strong>
      </li>
    `).join("");
  }

  function renderActiveSources() {
    const host = qs("accActiveSources");
    const countEl = qs("accActiveSourceCount");
    const sources = Array.isArray(state.dashboard?.activeOfficialSources)
      ? state.dashboard.activeOfficialSources
      : [];
    const count = Number.isInteger(state.dashboard?.activeOfficialSourceCount)
      ? state.dashboard.activeOfficialSourceCount
      : sources.length;
    if (countEl) countEl.textContent = `Active official sources: ${count}`;
    if (!host) return;
    if (!sources.length) {
      host.innerHTML = `<p class="acc-empty">No active official sources returned by the backend.</p>`;
      return;
    }
    host.innerHTML = sources.map((source) => `
      <article class="acc-source-pill">
        <strong>${escapeHtml(source.name || "Source")}</strong>
        <span class="acc-state is-ready">${escapeHtml(source.status || "ACTIVE")}</span>
      </article>
    `).join("");
  }

  function renderRecentPipelineActivity() {
    const panel = qs("accRecentActivityPanel");
    const host = qs("accRecentActivity");
    const recent = state.dashboard?.recentPipelineActivity;
    if (!panel || !host) return;
    if (!recent || typeof recent !== "object") {
      panel.hidden = true;
      host.innerHTML = "";
      return;
    }
    const rows = [
      ["lastMonitoring", "Last monitoring event"],
      ["lastDetectedUpdate", "Last detected update"],
      ["lastDraft", "Last draft"],
      ["lastReview", "Last review"],
      ["lastTelegramDelivery", "Last Telegram delivery"]
    ].filter(([key]) => recent[key] && (recent[key].at || recent[key].summary));
    if (!rows.length) {
      panel.hidden = true;
      host.innerHTML = "";
      return;
    }
    panel.hidden = false;
    host.innerHTML = rows.map(([key, label]) => `
      <div>
        <dt>${escapeHtml(label)}</dt>
        <dd>${escapeHtml(recent[key].summary || "-")}<small>${escapeHtml(recent[key].at || "")}</small></dd>
      </div>
    `).join("");
  }

  function renderCharts() {
    if (typeof Chart === "undefined") return;
    const chartDefs = [
      ["accDailyDetectionChart", "line", ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], [4, 5, 3, 6, 4, 5, 2], "#2563eb"],
      ["accDepartmentDistributionChart", "doughnut", ["SSC", "UPSC", "State", "Railway"], [28, 22, 30, 20], "#14b8a6"],
      ["accConfidenceTrendChart", "bar", ["W1", "W2", "W3", "W4"], [74, 79, 82, 86], "#7c3aed"],
      ["accWorkflowTrendChart", "line", ["Detected", "Matching", "Validated", "Review"], [3, 2, 1, 1], "#0ea5e9"],
      ["accInsightsConfidenceChart", "line", ["R1", "R2", "R3", "R4"], [68, 73, 77, 84], "#f59e0b"]
    ];
    chartDefs.forEach(([id, type, labels, points, color]) => {
      const el = qs(id);
      if (!el || el.dataset.chartReady === "1") return;
      el.dataset.chartReady = "1";
      new Chart(el, {
        type,
        data: {
          labels,
          datasets: [{ label: "Value", data: points, borderColor: color, backgroundColor: color, tension: 0.35 }]
        },
        options: { responsive: true, maintainAspectRatio: false }
      });
    });
  }

  function renderSources() {
    const rows = state.sources || [];
    const body = qs("accSourceRows");
    const empty = qs("accSourceEmpty");
    if (!body || !empty) return;
    empty.hidden = rows.length > 0;
    const ui = window.MonSourceUI;
    const fmt = (value) => (ui ? ui.formatTime(value) : String(value || "—"));
    body.innerHTML = rows.map((source) => {
      const host = source.officialHost || source.officialDomain || "";
      const lastChecked = fmt(source.lastCheckedAt || source.lastVisit);
      const pollInterval = ui
        ? ui.pollLabel(source)
        : source.pollIntervalMinutes != null
          ? `${source.pollIntervalMinutes} min`
          : "—";
      const siteId = source.id != null ? String(source.id) : "—";
      const pill = (text) => `<span class="acc-pill">${escapeHtml(text)}</span>`;
      return `
      <article class="mon-source-card${state.flashSourceId === source.id ? " is-just-updated" : ""}" data-source-id="${escapeHtml(source.id)}" role="listitem">
        <div class="mon-source-card__row mon-source-card__row--primary">
          <div class="mon-source-card__field mon-source-card__field--org">
            <span class="mon-source-card__label">Organization</span>
            <strong class="mon-cell-clamp" title="${escapeHtml(source.name || "")}">${escapeHtml(source.name || "—")}</strong>
          </div>
          <div class="mon-source-card__field mon-source-card__field--host">
            <span class="mon-source-card__label">Host</span>
            <span class="mon-cell-clamp" title="${escapeHtml(host)}">${escapeHtml(host || "—")}</span>
          </div>
          <div class="mon-source-card__field">
            <span class="mon-source-card__label">Classification</span>
            <span>${escapeHtml((source.sourceClass && source.sourceClass.label) || "—")}</span>
          </div>
          <div class="mon-source-card__field">
            <span class="mon-source-card__label">State</span>
            ${ui ? ui.stateBadge(source) : pill(source.enabled ? "ACTIVE" : "INACTIVE")}
          </div>
          <div class="mon-source-card__field">
            <span class="mon-source-card__label">Grade</span>
            ${ui ? ui.gradeBadge(source.qualityGrade) : pill(source.qualityGrade || "—")}
          </div>
          <div class="mon-source-card__field">
            <span class="mon-source-card__label">Health</span>
            ${ui ? ui.healthBadge(source) : pill(source.governanceHealthStatus || formatHealthLabel(source.healthStatus))}
          </div>
          <div class="mon-source-card__field">
            <span class="mon-source-card__label">Poll</span>
            <span>${escapeHtml(pollInterval)}</span>
          </div>
          <div class="mon-source-card__field">
            <span class="mon-source-card__label">Priority</span>
            <span>${escapeHtml(source.priority || "P1")}</span>
          </div>
          <div class="mon-source-card__field mon-source-card__field--last-checked">
            <span class="mon-source-card__label">Last Checked</span>
            <span class="mon-cell-clamp" title="${escapeHtml(lastChecked)}">${escapeHtml(lastChecked)}</span>
          </div>
        </div>
        <div class="mon-source-card__row mon-source-card__row--meta">
          <div class="mon-source-card__field">
            <span class="mon-source-card__label">Site ID</span>
            <span>${escapeHtml(siteId)}</span>
          </div>
          <div class="mon-source-card__field">
            <span class="mon-source-card__label">Last Detected</span>
            <span class="mon-cell-clamp">${escapeHtml(fmt(source.lastDetectedChange))}</span>
          </div>
          <div class="mon-source-card__field">
            <span class="mon-source-card__label">Eligibility</span>
            <span>${ui ? ui.stateBadge(source) : source.enabled ? "Enabled" : "Disabled"}</span>
          </div>
        </div>
        <div class="mon-source-card__row mon-source-card__row--actions acc-source-actions" aria-label="Actions for ${escapeHtml(source.name || `source ${siteId}`)}">
          ${renderSourceActionButtons(source, { includeView: true })}
        </div>
      </article>`;
    }).join("");
    syncSourceBusyUi();
    const total = Number(state.sourcesPagination.total || 0);
    const page = Number(state.sourcesPagination.page || 1);
    const limit = Number(state.sourcesPagination.limit || 50);
    const maxPage = Math.max(1, Math.ceil(total / limit) || 1);
    setText("accSourcesPageLabel", `Page ${page} / ${maxPage} (${total} sources)`);
    const prev = qs("accSourcesPrevBtn");
    const next = qs("accSourcesNextBtn");
    if (prev) prev.disabled = page <= 1;
    if (next) next.disabled = page >= maxPage;
  }

  function deriveDomainFromUrl(url) {
    try {
      return new URL(String(url || "")).hostname;
    } catch {
      return "";
    }
  }

  function previewSourceClass(url) {
    let host = "";
    try {
      host = new URL(String(url || "")).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return "Unclassified";
    }
    if (!host) return "Unclassified";
    if (/(^|\.)((gov\.in)|(nic\.in)|(mil\.in)|(gov))$/.test(host) || host.endsWith(".gov")) return "Government";
    const otherOfficial = ["nta.ac.in", "ibps.in", "sbi.co.in", "indianarmy.nic.in"];
    if (otherOfficial.some((item) => host === item || host.endsWith(`.${item}`))) {
      return host.endsWith(".nic.in") || host.endsWith(".gov.in") ? "Government" : "Other Official Public Source";
    }
    return "Private / Company";
  }

  function updateExactUrlPreview() {
    const url = (qs("accFormMonitoringUrl")?.value || "").trim();
    const el = qs("accExactUrlPreview");
    if (el) el.textContent = url ? `Exact URL preview: ${url}` : "Exact URL preview: —";
    const classification = qs("accFormSourceClass");
    if (classification) classification.value = url ? previewSourceClass(url) : "—";
  }

  /* —— Official Source Manager: View / Edit / Verify / Enable-Disable / Run Check —— */

  const SOURCE_API = "/api/admin/automation-control-center/sources";
  const SOURCE_BUSY_LABELS = {
    verify: "Verifying…",
    enable: "Enabling…",
    disable: "Disabling…",
    "run-check": "Checking…"
  };

  function sourceUi() {
    return window.MonSourceUI || null;
  }

  function findSource(id) {
    if (id == null || id === "") return null;
    const fromList = state.sources.find((item) => String(item.id) === String(id));
    if (fromList) return fromList;
    return state.sourceDetail && String(state.sourceDetail.id) === String(id) ? state.sourceDetail : null;
  }

  function monToast(variant, message) {
    const ui = sourceUi();
    if (ui) ui.showToast(variant, message);
    else if (variant === "error" || variant === "warning") toastError(message);
    else toastSuccess(message);
  }

  function sourceApiError(message, status) {
    const err = new Error(message);
    err.status = status;
    return err;
  }

  /**
   * Source actions read the JSON error body so the backend's actual (safe) reason reaches the UI;
   * adminSafeFetch drops the body on non-2xx responses.
   */
  async function sourceApi(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (typeof window.getAdminCsrfToken === "function") {
      try {
        headers["X-CSRF-Token"] = await window.getAdminCsrfToken();
      } catch {
        /* server rejects without a token */
      }
    }
    if (typeof options.body === "string" && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    let res;
    try {
      res = await fetch(url, { credentials: "include", ...options, headers });
    } catch {
      throw sourceApiError("Network error — the server could not be reached.", 0);
    }
    if (res.status === 401 && typeof window.adminSafeFetch === "function") {
      const retry = await window.adminSafeFetch(url, options);
      if (retry && retry.success === true) return retry.data;
      throw sourceApiError("Session expired. Please sign in again.", 401);
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok || !body || body.success !== true) {
      throw sourceApiError((body && body.message) || `Request failed (HTTP ${res.status}).`, res.status);
    }
    return body.data;
  }

  function showDialog(id) {
    const dialog = qs(id);
    if (dialog && !dialog.open) dialog.showModal();
    return dialog;
  }

  function hideDialog(id) {
    const dialog = qs(id);
    if (dialog && dialog.open) dialog.close();
  }

  function isSourceBusy(id) {
    return state.sourceBusy.has(String(id));
  }

  function setSourceBusy(id, action) {
    if (action) state.sourceBusy.set(String(id), action);
    else state.sourceBusy.delete(String(id));
    syncSourceBusyUi();
  }

  function syncSourceBusyUi() {
    document.querySelectorAll("button[data-source-id][data-action]").forEach((button) => {
      const id = button.getAttribute("data-source-id");
      const action = button.getAttribute("data-action");
      const label = button.getAttribute("data-label") || button.textContent;
      const busyAction = state.sourceBusy.get(String(id));
      const mutating = action !== "view" && action !== "edit";
      const active = Boolean(busyAction) && busyAction === action;
      button.disabled = button.hasAttribute("data-locked") || Boolean(busyAction && mutating);
      button.classList.toggle("is-loading", active);
      button.setAttribute("aria-busy", active ? "true" : "false");
      button.textContent = active ? SOURCE_BUSY_LABELS[busyAction] || label : label;
    });
  }

  function renderSourceActionButtons(source, options = {}) {
    const id = escapeHtml(source.id);
    const runLocked = !source.enabled;
    const view = options.includeView
      ? `<div class="mon-action-group mon-action-group--primary">
          <button type="button" class="header-action-btn header-action-btn--sm mon-btn-view" data-source-id="${id}" data-action="view" data-label="View" title="Read-only source details">View</button>
        </div>`
      : "";
    const toggle = source.enabled
      ? `<button type="button" class="header-action-btn header-action-btn--sm mon-btn-disable" data-source-id="${id}" data-action="disable" data-label="Disable" title="Stop monitoring this source">Disable</button>`
      : `<button type="button" class="header-action-btn header-action-btn--sm mon-btn-enable" data-source-id="${id}" data-action="enable" data-label="Enable" title="Re-check safety and start monitoring">Enable</button>`;
    const tools = `<div class="mon-action-group" role="group" aria-label="Source tools">
        <button type="button" class="header-action-btn header-action-btn--sm" data-source-id="${id}" data-action="edit" data-label="Edit" title="Edit source configuration">Edit</button>
        <button type="button" class="header-action-btn header-action-btn--sm" data-source-id="${id}" data-action="verify" data-label="Verify" title="Run safety verification">Verify</button>
        <button type="button" class="header-action-btn header-action-btn--sm" data-source-id="${id}" data-action="run-check" data-label="Run Check"${
          runLocked
            ? ' data-locked="1" disabled title="Enable monitoring before running a check"'
            : ' title="Fetch the exact URL once now"'
        }>Run Check</button>
      </div>`;
    const stateAction = `<div class="mon-action-group mon-action-group--state">${toggle}</div>`;
    if (options.includeView) {
      return `${view}
        <details class="mon-source-actions">
          <summary class="header-action-btn header-action-btn--sm mon-source-actions__summary" aria-label="More actions for ${escapeHtml(source.name || `source ${id}`)}">More actions</summary>
          <div class="mon-source-actions__menu" role="group" aria-label="Additional source actions">${tools}${stateAction}</div>
        </details>`;
    }
    return `${tools}${stateAction}`;
  }

  function handleSourceAction(id, action, options = {}) {
    if (!id || !action) return;
    if (action === "view") {
      openSourceDetail(id);
      return;
    }
    if (action === "edit") {
      openSourceDialog(id);
      return;
    }
    if (isSourceBusy(id)) {
      monToast("info", "Another action is still running for this source.");
      return;
    }
    const fail = (err) => monToast("error", err?.message || "Action failed");
    if (action === "verify") verifySourceById(id, options).catch(fail);
    if (action === "enable") openSourceStateDialog(id, "enable");
    if (action === "disable") openSourceStateDialog(id, "disable");
    if (action === "run-check") runSourceCheck(id).catch(fail);
  }

  async function refreshSourcesAfterAction(id, options = {}) {
    const page = Number(state.sourcesPagination.page || 1);
    const [listResult, fresh] = await Promise.all([
      loadSourcesPage(page).then(
        () => true,
        (err) => err
      ),
      options.removed ? Promise.resolve(null) : sourceApi(`${SOURCE_API}/${encodeURIComponent(id)}`).catch(() => null)
    ]);
    if (listResult !== true) {
      monToast("warning", `Source list could not refresh: ${listResult?.message || "request failed"}`);
    }
    if (fresh) {
      state.sourceDetail = fresh;
      const index = state.sources.findIndex((item) => String(item.id) === String(fresh.id));
      if (index >= 0) state.sources[index] = fresh;
    }
    state.flashSourceId = options.removed ? null : Number(id);
    renderSources();
    refreshOpenSourceDialogs(id);
    clearTimeout(state.flashTimer);
    state.flashTimer = setTimeout(() => {
      state.flashSourceId = null;
      document.querySelectorAll(".mon-source-card.is-just-updated").forEach((el) => el.classList.remove("is-just-updated"));
    }, 2400);
    return fresh;
  }

  function refreshOpenSourceDialogs(id) {
    if (qs("accSourceDetailDialog")?.open && String(state.detailSourceId) === String(id)) {
      renderSourceDetail(id);
    }
    if (qs("accSourceDialog")?.open && String(state.editSourceId) === String(id)) {
      const source = findSource(id);
      const ui = sourceUi();
      if (source && ui) {
        qs("accFormHealthStatus").value = ui.healthLabel(source);
        qs("accFormPollInterval").value = ui.pollLabel(source);
      }
      renderEditVerifySummary();
    }
  }

  function renderEditVerifySummary() {
    const host = qs("accEditVerifySummary");
    const ui = sourceUi();
    if (!host) return;
    const entry = state.lastVerifyReport
      ? { report: state.lastVerifyReport, scope: "form" }
      : state.editSourceId != null
        ? state.verifyReports[String(state.editSourceId)]
        : null;
    if (!entry || !ui) {
      host.hidden = true;
      host.innerHTML = "";
      return;
    }
    host.hidden = false;
    host.innerHTML = ui.verificationSummary(entry);
  }

  function openSourceDialog(id) {
    const source = id != null ? findSource(id) : null;
    const ui = sourceUi();
    state.editSourceId = source ? source.id : null;
    state.lastVerifyReport = null;
    setText("accSourceDialogTitle", source ? `Edit ${source.name || "source"}` : "Add monitoring source");
    qs("accSourceId").value = source?.id || "";
    qs("accFormSourceName").value = source?.name || "";
    qs("accFormSourcePriority").value = source?.priority || "P1";
    const monitoringUrl = source?.monitoringUrl || source?.notificationUrl || "";
    qs("accFormMonitoringUrl").value = monitoringUrl;
    qs("accFormSelector").value = source?.selector || "";
    if (qs("accFormPurpose")) qs("accFormPurpose").value = source?.purpose || "";
    qs("accFormSourceDomain").value = source?.officialDomain || deriveDomainFromUrl(monitoringUrl);
    if (qs("accFormSourceClass")) {
      qs("accFormSourceClass").value = source?.sourceClass?.label || (monitoringUrl ? previewSourceClass(monitoringUrl) : "—");
    }
    qs("accFormHealthStatus").value = source ? (ui ? ui.healthLabel(source) : source.healthStatus || "") : "n/a until saved";
    if (qs("accFormPollInterval")) {
      qs("accFormPollInterval").value = source && ui ? ui.pollLabel(source) : "Set by policy";
    }
    if (qs("accFormEnabled")) {
      qs("accFormEnabled").value = source ? (source.enabled ? "true" : "false") : "false";
    }
    qs("accDeleteSourceBtn").hidden = !source;
    renderEditVerifySummary();
    updateExactUrlPreview();
    showDialog("accSourceDialog");
  }

  function closeSourceDialog() {
    hideDialog("accSourceDialog");
  }

  function openSourceDetail(id) {
    const source = findSource(id);
    if (!source) {
      monToast("error", "Source not found — refresh the list.");
      return;
    }
    state.detailSourceId = source.id;
    renderSourceDetail(source.id);
    const detailDialog = qs("accSourceDetailDialog");
    if (detailDialog) detailDialog.dataset.sourceId = String(source.id);
    showDialog("accSourceDetailDialog");
    document.dispatchEvent(new CustomEvent("accSourceDetailOpened", { detail: { sourceId: source.id } }));
  }

  function renderSourceDetail(id) {
    const source = findSource(id);
    const ui = sourceUi();
    if (!source || !ui) return;
    setText("accSourceDetailTitle", source.name || `Source #${source.id}`);
    setText("accSourceDetailSub", `Site ID ${source.id} · ${source.officialHost || source.officialDomain || "—"}`);
    const actions = qs("accSourceDetailActions");
    if (actions) actions.innerHTML = renderSourceActionButtons(source, { includeView: false });
    const body = qs("accSourceDetailBody");
    if (body) {
      body.innerHTML = ui.renderSourceView(source, {
        verification: state.verifyReports[String(source.id)],
        lastCheck: state.lastChecks[String(source.id)]
      });
    }
    syncSourceBusyUi();
  }

  function closeSourceDetail() {
    hideDialog("accSourceDetailDialog");
  }

  /* Verify: dedicated result screen (not the edit form). */

  function openVerifyDialog(context) {
    const ui = sourceUi();
    state.verifyContext = context;
    const source = context.sourceId != null ? findSource(context.sourceId) : null;
    const formUrl = (qs("accFormMonitoringUrl")?.value || "").trim();
    setText(
      "accSourceVerifyTitle",
      context.mode === "form" ? (qs("accFormSourceName")?.value || "").trim() || "Unsaved source" : source?.name || `Source #${context.sourceId}`
    );
    setText(
      "accSourceVerifySub",
      context.mode === "form"
        ? `Checking the values in the edit form (not saved yet) · ${formUrl || "—"}`
        : `Site ID ${source?.id ?? context.sourceId} · ${ui && source ? ui.monitoringUrl(source) : ""}`
    );
    const editBtn = qs("accVerifyEditBtn");
    if (editBtn) editBtn.hidden = Boolean(context.fromEdit) || context.sourceId == null;
    const back = qs("accVerifyBackBtn");
    if (back) back.textContent = context.fromEdit ? "Back to edit" : context.fromView ? "Back to details" : "Back";
    syncVerifyOpenSite(context.mode === "saved" ? state.verifyReports[String(context.sourceId)]?.report : null);
    showDialog("accSourceVerifyDialog");
  }

  function syncVerifyOpenSite(report) {
    const btn = qs("accVerifyOpenSiteBtn");
    const ui = sourceUi();
    if (btn) btn.hidden = Boolean(report && ui && ui.officialHostFailed(report));
  }

  function isVerifyContext(mode, sourceId) {
    const ctx = state.verifyContext;
    return Boolean(ctx && qs("accSourceVerifyDialog")?.open && ctx.mode === mode && String(ctx.sourceId ?? "") === String(sourceId ?? ""));
  }

  function setVerifyBody(html) {
    const body = qs("accSourceVerifyBody");
    if (body) body.innerHTML = html;
  }

  function setVerifyDialogBusy(busy) {
    const again = qs("accVerifyAgainBtn");
    if (again) {
      again.disabled = busy;
      again.classList.toggle("is-loading", busy);
      again.textContent = busy ? "Verifying…" : "Verify Again";
    }
  }

  function showStoredVerification(context, entry) {
    const ui = sourceUi();
    if (!entry || !entry.report || !ui) return;
    openVerifyDialog(context);
    setVerifyBody(ui.renderVerifyResult(entry.report));
    syncVerifyOpenSite(entry.report);
    setVerifyDialogBusy(false);
  }

  async function verifySourceById(id, options = {}) {
    const ui = sourceUi();
    if (!ui || isSourceBusy(id)) return null;
    const source = findSource(id);
    openVerifyDialog({ mode: "saved", sourceId: id, fromView: Boolean(options.fromView) });
    setVerifyBody(ui.renderVerifyRunning(source ? ui.monitoringUrl(source) : ""));
    setVerifyDialogBusy(true);
    setSourceBusy(id, "verify");
    try {
      const report = await sourceApi(`${SOURCE_API}/${encodeURIComponent(id)}/verify`, { method: "POST" });
      state.verifyReports[String(id)] = { report, scope: "saved" };
      if (isVerifyContext("saved", id)) {
        setVerifyBody(ui.renderVerifyResult(report));
        syncVerifyOpenSite(report);
      }
      const toast = ui.verifyToast(report);
      monToast(toast.variant, toast.message);
      refreshOpenSourceDialogs(id);
      return report;
    } catch (err) {
      if (isVerifyContext("saved", id)) setVerifyBody(ui.renderVerifyError(err.message));
      monToast("error", `Verification could not be completed — ${err.message}`);
      return null;
    } finally {
      setSourceBusy(id, null);
      setVerifyDialogBusy(false);
    }
  }

  /* Enable / Disable / Delete: confirmation dialog with real backend result. */

  const STATE_DIALOG_COPY = {
    enable: {
      title: "Enable monitoring for this source?",
      confirm: "Enable monitoring",
      busy: "Enabling…",
      success: "Monitoring enabled successfully.",
      btnClass: "header-action-btn--primary"
    },
    disable: {
      title: "Disable monitoring for this source?",
      confirm: "Disable monitoring",
      busy: "Disabling…",
      success: "Monitoring disabled successfully.",
      btnClass: "mon-btn-warn"
    },
    delete: {
      title: "Delete this source?",
      confirm: "Delete source",
      busy: "Deleting…",
      success: "Source deleted.",
      btnClass: "header-action-btn--danger"
    }
  };

  function openSourceStateDialog(id, mode) {
    const ui = sourceUi();
    const source = findSource(id);
    if (!source || !ui) {
      monToast("error", "Source not found — refresh the list.");
      return;
    }
    const copy = STATE_DIALOG_COPY[mode];
    state.stateDialog = { id: source.id, mode };
    setText("accSourceStateTitle", copy.title);
    const body = qs("accSourceStateBody");
    if (body) {
      body.innerHTML =
        mode === "delete"
          ? ui.renderDeleteConfirm(source)
          : ui.renderStateConfirm(source, mode === "enable", state.verifyReports[String(source.id)]);
    }
    const result = qs("accSourceStateResult");
    if (result) {
      result.hidden = true;
      result.innerHTML = "";
    }
    qs("accSourceStateVerifyBtn").hidden = true;
    qs("accSourceStateEditBtn").hidden = true;
    const cancel = qs("accSourceStateCancelBtn");
    cancel.textContent = "Cancel";
    cancel.disabled = false;
    const confirm = qs("accSourceStateConfirmBtn");
    confirm.className = `header-action-btn ${copy.btnClass}`;
    confirm.textContent = copy.confirm;
    confirm.hidden = false;
    confirm.disabled = false;
    showDialog("accSourceStateDialog");
    (mode === "enable" ? confirm : cancel).focus();
  }

  async function confirmSourceStateAction() {
    const ctx = state.stateDialog;
    const ui = sourceUi();
    if (!ctx || !ui || state.stateDialogBusy) return;
    const { id, mode } = ctx;
    const copy = STATE_DIALOG_COPY[mode];
    const confirm = qs("accSourceStateConfirmBtn");
    const cancel = qs("accSourceStateCancelBtn");
    state.stateDialogBusy = true;
    confirm.disabled = true;
    cancel.disabled = true;
    confirm.classList.add("is-loading");
    confirm.textContent = copy.busy;
    if (mode !== "delete") setSourceBusy(id, mode);
    try {
      if (mode === "delete") {
        await sourceApi(`${SOURCE_API}/${encodeURIComponent(id)}`, {
          method: "DELETE",
          body: JSON.stringify({ confirm: true, confirmSourceId: Number(id) })
        });
      } else {
        await sourceApi(`${SOURCE_API}/${encodeURIComponent(id)}/${mode}`, { method: "POST" });
      }
      state.stateDialogBusy = false;
      hideDialog("accSourceStateDialog");
      if (mode === "delete") {
        hideDialog("accSourceDialog");
        hideDialog("accSourceDetailDialog");
        delete state.verifyReports[String(id)];
        delete state.lastChecks[String(id)];
      }
      monToast("success", copy.success);
      if (mode !== "delete") setSourceBusy(id, null);
      await refreshSourcesAfterAction(id, { removed: mode === "delete" });
    } catch (err) {
      const blocked = mode === "enable" && [400, 409, 422].includes(Number(err.status));
      const result = qs("accSourceStateResult");
      if (result) {
        result.hidden = false;
        result.innerHTML = ui.renderStateError(mode, err.message, blocked);
      }
      confirm.textContent = "Try again";
      confirm.hidden = blocked;
      qs("accSourceStateVerifyBtn").hidden = !blocked;
      qs("accSourceStateEditBtn").hidden = !blocked;
      cancel.textContent = "Close";
      const prefix = {
        enable: blocked ? "Cannot enable this source" : "Monitoring could not be enabled",
        disable: "Monitoring could not be disabled",
        delete: "Source could not be deleted"
      }[mode];
      monToast("error", `${prefix} — ${err.message}`);
    } finally {
      state.stateDialogBusy = false;
      confirm.disabled = false;
      cancel.disabled = false;
      confirm.classList.remove("is-loading");
      if (mode !== "delete") setSourceBusy(id, null);
    }
  }

  /* Run Check: live single GET of the exact configured URL. */

  function setCheckDialogBusy(busy) {
    const again = qs("accCheckAgainBtn");
    if (again) {
      again.disabled = busy;
      again.classList.toggle("is-loading", busy);
      again.textContent = busy ? "Running…" : "Run again";
    }
  }

  async function runSourceCheck(id) {
    const ui = sourceUi();
    if (!ui || isSourceBusy(id)) return;
    const source = findSource(id);
    if (source && !source.enabled) {
      monToast("warning", "Enable monitoring before running a check.");
      return;
    }
    state.checkContext = { id };
    setText("accSourceCheckTitle", source?.name || `Source #${id}`);
    setText("accSourceCheckSub", `Site ID ${id}${source ? ` · ${ui.monitoringUrl(source)}` : ""}`);
    const body = qs("accSourceCheckBody");
    if (body) body.innerHTML = ui.renderCheckRunning(source);
    setCheckDialogBusy(true);
    showDialog("accSourceCheckDialog");
    setSourceBusy(id, "run-check");
    let outcome;
    try {
      const data = await sourceApi(`${SOURCE_API}/${encodeURIComponent(id)}/run-check`, { method: "POST" });
      outcome = { data, checkedAt: new Date().toISOString() };
    } catch (err) {
      outcome = { error: err.message || "Run check failed", checkedAt: new Date().toISOString() };
    }
    setSourceBusy(id, null);
    const fresh = await refreshSourcesAfterAction(id);
    outcome.source = fresh || findSource(id);
    state.lastChecks[String(id)] = outcome;
    if (state.checkContext && String(state.checkContext.id) === String(id) && qs("accSourceCheckDialog")?.open) {
      const host = qs("accSourceCheckBody");
      if (host) host.innerHTML = ui.renderCheckResult(outcome);
    }
    setCheckDialogBusy(false);
    refreshOpenSourceDialogs(id);
    const toast = ui.runCheckToast(outcome);
    monToast(toast.variant, toast.message);
  }

  function setFormVerifyBusy(busy) {
    state.formVerifyBusy = busy;
    const btn = qs("accVerifySourceBtn");
    if (btn) {
      btn.disabled = busy;
      btn.classList.toggle("is-loading", busy);
      btn.textContent = busy ? "Verifying…" : "Verify URL";
    }
    setVerifyDialogBusy(busy);
  }

  async function verifyFromDialog() {
    const ui = sourceUi();
    const monitoringUrl = (qs("accFormMonitoringUrl")?.value || "").trim();
    const selector = (qs("accFormSelector")?.value || "").trim();
    if (!monitoringUrl) {
      monToast("warning", "Enter the exact monitoring URL before verifying.");
      return null;
    }
    if (!selector) {
      monToast("warning", "CSS selector is required before Verify.");
      return null;
    }
    if (!ui || state.formVerifyBusy) return null;
    const id = qs("accSourceId")?.value || null;
    openVerifyDialog({ mode: "form", sourceId: id, fromEdit: true });
    setVerifyBody(ui.renderVerifyRunning(monitoringUrl));
    setFormVerifyBusy(true);
    try {
      const report = await sourceApi(`${SOURCE_API}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          monitoringUrl,
          selector,
          excludeId: id || undefined,
          checkDuplicates: true
        })
      });
      state.lastVerifyReport = report;
      const saved = id ? findSource(id) : null;
      if (saved && ui.monitoringUrl(saved) === monitoringUrl && String(saved.selector || "") === selector) {
        state.verifyReports[String(id)] = { report, scope: "saved" };
      }
      if (isVerifyContext("form", id)) {
        setVerifyBody(ui.renderVerifyResult(report));
        syncVerifyOpenSite(report);
      }
      renderEditVerifySummary();
      const toast = ui.verifyToast(report);
      monToast(toast.variant, toast.message);
      return report;
    } catch (err) {
      if (isVerifyContext("form", id)) setVerifyBody(ui.renderVerifyError(err.message));
      monToast("error", `Verification could not be completed — ${err.message}`);
      return null;
    } finally {
      setFormVerifyBusy(false);
    }
  }

  function openOfficialSite(url) {
    const domain = deriveDomainFromUrl(url);
    if (!domain) {
      monToast("warning", "Enter a monitoring URL first so the source host can be derived.");
      return;
    }
    const protocol = String(url).startsWith("http://") ? "http:" : "https:";
    window.open(`${protocol}//${domain}/`, "_blank", "noopener,noreferrer");
  }

  async function openOfficialSiteFromDialog() {
    const url = (qs("accFormMonitoringUrl")?.value || "").trim();
    openOfficialSite(url || (qs("accFormSourceDomain")?.value ? `https://${qs("accFormSourceDomain").value.trim()}/` : ""));
  }

  function verifyContextUrl() {
    const ctx = state.verifyContext;
    if (!ctx) return "";
    if (ctx.mode === "form") return (qs("accFormMonitoringUrl")?.value || "").trim();
    const source = findSource(ctx.sourceId);
    return source ? sourceUi()?.monitoringUrl(source) || "" : "";
  }

  function setSaveBusy(busy) {
    state.saveBusy = busy;
    const btn = qs("accSaveSourceBtn");
    if (btn) {
      btn.disabled = busy;
      btn.classList.toggle("is-loading", busy);
      btn.textContent = busy ? "Saving…" : "Save Source";
    }
  }

  async function saveSourceFromDialog(event) {
    event.preventDefault();
    if (state.saveBusy || state.formVerifyBusy) return;
    const id = qs("accSourceId").value;
    const existing = id ? findSource(id) : null;
    const monitoringUrl = qs("accFormMonitoringUrl").value.trim();
    const enabled = qs("accFormEnabled")?.value === "true";
    const payload = {
      name: qs("accFormSourceName").value.trim(),
      priority: qs("accFormSourcePriority").value,
      monitoringUrl,
      notificationUrl: monitoringUrl,
      selector: qs("accFormSelector").value.trim(),
      purpose: qs("accFormPurpose")?.value || "",
      enabled
    };
    if (!payload.selector) {
      monToast("warning", "CSS selector is required.");
      return;
    }
    if (/^body$/i.test(payload.selector) && enabled) {
      monToast("warning", "Selector 'body' cannot be activated. Choose a stable notice/list selector.");
      return;
    }
    if (enabled) {
      const report = state.lastVerifyReport;
      const sameUrl = report && report.exactUrl === monitoringUrl;
      if (!report || !report.safeToActivate || !sameUrl) {
        const fresh = await verifyFromDialog();
        if (!fresh || !fresh.safeToActivate) {
          monToast("error", "Cannot save as active — verification did not pass. Save inactive or fix the URL/selector.");
          return;
        }
      }
    }
    setSaveBusy(true);
    try {
      const saved = await sourceApi(id ? `${SOURCE_API}/${encodeURIComponent(id)}` : SOURCE_API, {
        method: id ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      hideDialog("accSourceVerifyDialog");
      closeSourceDialog();
      let message = "Source saved.";
      if (!id) message = enabled ? "Source added and monitoring enabled." : "Source added (inactive).";
      else if (enabled && existing && !existing.enabled) message = "Source saved and monitoring enabled.";
      else if (!enabled && existing && existing.enabled) message = "Source saved and monitoring disabled.";
      monToast("success", message);
      await refreshSourcesAfterAction(saved?.id ?? id);
    } catch (err) {
      monToast("error", `Source could not be saved — ${err.message}`);
    } finally {
      setSaveBusy(false);
    }
  }

  function renderRecruitments() {
    buildDepartmentOptions("accRecruitmentDepartmentFilter", state.recruitments, (row) => row.department);
    const rows = state.recruitments.filter((item) => {
      const search = (qs("accRecruitmentSearch")?.value || "").trim().toLowerCase();
      const department = qs("accRecruitmentDepartmentFilter")?.value || "";
      const stage = qs("accRecruitmentStageFilter")?.value || "";
      if (department && item.department !== department) return false;
      if (stage && String(item.lifecycle_state || "") !== stage) return false;
      if (!search) return true;
      return [item.title, item.department, item.slug].join(" ").toLowerCase().includes(search);
    });
    const stageSelect = qs("accRecruitmentStageFilter");
    if (stageSelect) {
      const current = stageSelect.value;
      const values = [...new Set(state.recruitments.map((item) => item.lifecycle_state).filter(Boolean))];
      stageSelect.innerHTML = `<option value="">All</option>${values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join("")}`;
      stageSelect.value = current;
    }
    const body = qs("accRecruitmentRows");
    if (!body) return;
    body.innerHTML = rows.map((item) => `
      <tr data-recruitment-id="${item.id}">
        <td data-label="Recruitment" class="acc-recruitment-title"><strong>${escapeHtml(item.title)}</strong></td>
        <td data-label="Organization">${escapeHtml(item.department || "-")}</td>
        <td data-label="Stage">${escapeHtml(item.lifecycle_state || "-")}</td>
        <td data-label="Confidence">${escapeHtml(item.confidence || 0)}%</td>
        <td data-label="Status"><span class="acc-pill">${escapeHtml(item.status || "tracked")}</span></td>
        <td data-label="Updated">${escapeHtml(item.updated_at || "-")}</td>
      </tr>
    `).join("");
  }

  function renderRecruitmentDetail(id) {
    const empty = qs("accRecruitmentDetailEmpty");
    const detail = qs("accRecruitmentDetail");
    if (!empty || !detail) return;
    const item = state.recruitments.find((row) => Number(row.id) === Number(id));
    if (!item) return;
    state.selectedRecruitmentId = item.id;
    qs("accRecruitmentDetailEmpty").hidden = true;
    qs("accRecruitmentDetail").hidden = false;
    setText("accRecruitmentDetailMeta", item.title);
    setText("accRecruitmentCurrentStage", item.lifecycle_state || "-");
    setText("accRecruitmentConfidence", `${item.confidence || 0}%`);
    setText("accRecruitmentStatus", item.status || "tracked");
    setText("accRecruitmentPrediction", item.lifecycle_state || "tracked");
    qs("accRecruitmentMissingInfo").innerHTML = `<span class="acc-chip is-warning">Server persistence active</span>`;
    qs("accRecruitmentTimeline").innerHTML = `<li>Created: ${escapeHtml(item.created_at || "-")}</li><li>Updated: ${escapeHtml(item.updated_at || "-")}</li>`;
    qs("accRecruitmentReviewNotes").textContent = item.advertisement_no || "No review notes recorded.";
    qs("accRecruitmentHistory").innerHTML = `<div class="acc-history-item"><small>Slug</small><strong>${escapeHtml(item.slug || "-")}</strong></div>`;
  }

  function reviewStatusLabel(row) {
    return String(row?.status || row?.logical_status || "").toLowerCase();
  }

  function reviewOpenHref(item) {
    const updateId = item.update_id || item.updateId;
    if (updateId) {
      return `/admin/recruitment-review-queue?update_id=${encodeURIComponent(updateId)}`;
    }
    if (item.id) {
      return `/admin/recruitment-review-queue?review_id=${encodeURIComponent(item.id)}`;
    }
    return "/admin/recruitment-review-queue";
  }

  function renderReviewList() {
    const host = qs("accReviewList");
    if (!host) return;
    const rows = Array.isArray(state.reviews) ? state.reviews : [];
    const matching = rows.filter((row) => reviewStatusLabel(row) === "needs_matching").length;
    const under = rows.filter((row) => ["pending", "under_review"].includes(reviewStatusLabel(row))).length;
    const approved = rows.filter((row) => reviewStatusLabel(row) === "approved").length;
    const frozen = rows.filter((row) => reviewStatusLabel(row) === "frozen").length;
    const rejected = rows.filter((row) => ["rejected", "dismissed"].includes(reviewStatusLabel(row))).length;

    setText("accPageKpiTotal", rows.length);
    setText("accReviewKpiMatching", matching);
    setText("accReviewKpiUnder", under);
    setText("accReviewKpiApproved", approved);
    setText("accReviewKpiFrozen", frozen);
    setText("accReviewKpiRejected", rejected);
    setText("accReviewCountMeta", `${rows.length} item${rows.length === 1 ? "" : "s"} in snapshot`);

    const actionable = rows.filter((row) =>
      ["pending", "under_review", "needs_matching", "frozen"].includes(reviewStatusLabel(row))
    ).slice(0, 12);

    if (!actionable.length) {
      host.innerHTML = `<tr><td colspan="6" class="acc-empty">Nothing requires your action right now.</td></tr>`;
      return;
    }

    host.innerHTML = actionable.map((item) => {
      const status = item.status || "pending";
      const recruitment =
        item.recruitment_title ||
        item.recruitmentTitle ||
        (item.recruitment_id || item.recruitmentId
          ? `Recruitment ID: ${item.recruitment_id || item.recruitmentId}`
          : "Not linked");
      const created = item.created_at || item.createdAt || item.updated_at || item.updatedAt || "Not available";
      return `
        <tr>
          <td data-label="Title"><strong>${escapeHtml(item.title || `Review ${item.id}`)}</strong></td>
          <td data-label="Event">${escapeHtml(item.event_type || item.eventType || "—")}</td>
          <td data-label="Recruitment">${escapeHtml(recruitment)}</td>
          <td data-label="Status"><span class="acc-pill">${escapeHtml(status)}</span></td>
          <td data-label="Created">${escapeHtml(formatShortTime(created))}</td>
          <td data-label="Action"><a class="header-action-btn" href="${escapeHtml(reviewOpenHref(item))}">Open Review</a></td>
        </tr>
      `;
    }).join("");
  }

  function renderReviewDetail() {
    /* ACC Reviews is a snapshot only — full decision UI lives on Review Queue. */
  }

  function healthFlagLabel(on) {
    return on === true ? "ON" : on === false ? "OFF" : "Not available";
  }

  function renderHealthTables() {
    const flags = state.dashboard?.flags || {};
    const runtime = state.dashboard?.runtime || {};
    const readiness = state.dashboard?.readiness || {};
    const controls = state.dashboard?.publishingControls || {};
    const components = Array.isArray(controls.components) ? controls.components : [];
    const byId = Object.fromEntries(components.map((c) => [c.id, c]));
    const gatewayChannels = Array.isArray(state.dashboard?.notificationGateway)
      ? state.dashboard.notificationGateway
      : [];
    const telegramChannel = gatewayChannels.find((row) => row && row.channel === "telegram");

    const appHost = qs("accHealthAppRows");
    if (appHost) {
      const enterprise = state.dashboard?.enterprise;
      const appStatus = state.dashboard ? "Healthy" : "Unavailable";
      const apiStatus = state.dashboard ? "Healthy" : "Unavailable";
      const dbStatus = enterprise && enterprise.database
        ? (enterprise.database.ok === false ? "Error" : "Healthy")
        : state.dashboard
          ? "Not available"
          : "Unavailable";
      appHost.innerHTML = `
        <tr><td data-label="Component">App</td><td data-label="Status"><span class="acc-state ${stateClass(appStatus)}">${escapeHtml(appStatus)}</span></td><td data-label="Last known">${escapeHtml(state.dashboard ? "Dashboard snapshot loaded" : "Not available")}</td></tr>
        <tr><td data-label="Component">API</td><td data-label="Status"><span class="acc-state ${stateClass(apiStatus)}">${escapeHtml(apiStatus)}</span></td><td data-label="Last known">${escapeHtml(state.dashboard ? "ACC APIs responding" : "Not available")}</td></tr>
        <tr><td data-label="Component">Database</td><td data-label="Status"><span class="acc-state ${stateClass(dbStatus)}">${escapeHtml(dbStatus)}</span></td><td data-label="Last known">${escapeHtml(enterprise?.database?.detail || "Not available")}</td></tr>
      `;
    }

    const runtimeHost = qs("accHealthRuntimeRows");
    if (runtimeHost) {
      const rows = [
        {
          name: "Scheduler",
          configured: healthFlagLabel(flags.SCHEDULER_ACTIVATION_ENABLED),
          effective: runtime.schedulerArmed ? "Armed" : "Off",
          notes: byId.scheduler?.unavailableBecause || readiness.decision || "Not available"
        },
        {
          name: "Worker",
          configured: healthFlagLabel(flags.WORKER_ACTIVATION_ENABLED),
          effective: runtime.workerActive ? "Online" : "Off",
          notes: byId.worker?.unavailableBecause || "Not available"
        },
        {
          name: "Monitoring",
          configured: healthFlagLabel(flags.PRODUCTION_MONITORING_ENABLED),
          effective: flags.PRODUCTION_MONITORING_ENABLED && flags.LIVE_CRAWLER_ENABLED ? "Authorized" : "Off",
          notes: "Official sources managed on /admin/monitoring"
        },
        {
          name: "AI processing",
          configured: healthFlagLabel(flags.AUTO_DRAFT_ENABLED),
          effective: byId.aiDraft?.status || healthFlagLabel(flags.AUTO_DRAFT_ENABLED),
          notes: byId.aiDraft?.unavailableBecause || "Not available"
        }
      ];
      runtimeHost.innerHTML = rows.map((row) => `
        <tr>
          <td data-label="Component">${escapeHtml(row.name)}</td>
          <td data-label="Configured"><span class="acc-state ${stateClass(row.configured)}">${escapeHtml(row.configured)}</span></td>
          <td data-label="Effective"><span class="acc-state ${stateClass(row.effective)}">${escapeHtml(row.effective)}</span></td>
          <td data-label="Notes">${escapeHtml(row.notes || "Not available")}</td>
        </tr>
      `).join("");
    }

    const notifyHost = qs("accHealthNotifyRows");
    if (notifyHost) {
      const gatewayStatus = healthFlagLabel(flags.NOTIFICATION_GATEWAY_ENABLED);
      const telegramStatus = runtime.telegramActive
        ? "ON"
        : flags.TELEGRAM_DELIVERY_ENABLED
          ? (byId.telegram?.status || "BLOCKED")
          : "OFF";
      notifyHost.innerHTML = `
        <tr>
          <td data-label="Component">Gateway</td>
          <td data-label="Status"><span class="acc-state ${stateClass(gatewayStatus)}">${escapeHtml(gatewayStatus)}</span></td>
          <td data-label="Last known">${escapeHtml(gatewayChannels.length ? `${gatewayChannels.length} channel(s)` : "Not available")}</td>
        </tr>
        <tr>
          <td data-label="Component">Telegram</td>
          <td data-label="Status"><span class="acc-state ${stateClass(telegramStatus)}">${escapeHtml(telegramStatus)}</span></td>
          <td data-label="Last known">${escapeHtml(telegramChannel?.detail || byId.telegram?.unavailableBecause || byId.telegram?.configurationStatus || "Not available")}</td>
        </tr>
      `;
    }

    const advanced = qs("accHealthAdvancedBody");
    if (advanced) {
      const payload = {
        activationDecision: runtime.activationDecision || readiness.decision || "Not available",
        activationReady: runtime.activationReady === true,
        blockers: Array.isArray(readiness.blockers) ? readiness.blockers : [],
        isDormant: state.dashboard?.isDormant === true,
        autoPublishBlocked: runtime.autoPublishBlocked !== false
      };
      advanced.textContent = state.dashboard
        ? JSON.stringify(payload, null, 2)
        : "Not available";
    }
  }

  function renderMonitoring() {
    renderHealthTables();
    const host = qs("accMonitorGrid");
    if (!host) return;
    if (host.tagName === "TBODY") {
      if (!state.sources.length) {
        host.innerHTML = `<tr><td colspan="4" class="acc-empty">No source health data in the current snapshot.</td></tr>`;
        return;
      }
      host.innerHTML = state.sources.slice(0, 40).map((source) => `
        <tr>
          <td data-label="Source"><strong>${escapeHtml(source.name || `Source ${source.id}`)}</strong><div class="acc-muted-meta">${escapeHtml(source.officialDomain || "—")}</div></td>
          <td data-label="Health"><span class="acc-pill">${escapeHtml(formatHealthLabel(source.healthStatus))}</span></td>
          <td data-label="Last check">${escapeHtml(formatShortTime(source.lastVisit || source.lastCheckedAt || "Not available"))}</td>
          <td data-label="State">${escapeHtml(source.enabled ? "Enabled" : "Disabled")}</td>
        </tr>
      `).join("");
      return;
    }
    host.innerHTML = state.sources.map((source) => `
      <article class="acc-monitor-card">
        <div class="acc-monitor-card__head">
          <div><h3>${escapeHtml(source.name)}</h3><p>${escapeHtml(source.department || "-")}</p></div>
          <span class="acc-pill">${escapeHtml(formatHealthLabel(source.healthStatus))}</span>
        </div>
        <div class="acc-monitor-card__stats">
          <div><span>Source host</span><strong>${escapeHtml(source.officialDomain || "-")}</strong></div>
          <div><span>Classification</span><strong>${escapeHtml((source.sourceClass && source.sourceClass.label) || "-")}</strong></div>
          <div><span>Response Time</span><strong>${escapeHtml(source.responseTime || 0)} ms</strong></div>
          <div><span>Last Visit</span><strong>${escapeHtml(source.lastVisit || "-")}</strong></div>
          <div><span>Activation</span><strong>${escapeHtml(source.enabled ? (state.dashboard?.runtime?.workerActive ? "Worker armed" : "Enabled source") : "Disabled")}</strong></div>
        </div>
      </article>
    `).join("");
  }

  function renderDraftViewer() {
    const nav = qs("accDraftNav");
    const preview = qs("accDraftPreview");
    if (!nav || !preview) return;
    if (!state.drafts.length) {
      nav.innerHTML = `<p class="acc-empty">No automation drafts in the current snapshot.</p>`;
      preview.innerHTML = `<p class="acc-empty">Open Generator Drafts to create or edit drafts. Publishing remains manual-only.</p>`;
      return;
    }
    nav.innerHTML = state.drafts.map((draft, index) => `
      <details ${index === 0 ? "open" : ""}>
        <summary>${escapeHtml(draft.title || `Draft ${draft.id}`)}</summary>
        <p>${escapeHtml(draft.slug_hint || "draft")}</p>
      </details>
    `).join("");
    preview.innerHTML = state.drafts.map((draft) => `
      <section id="draft-${escapeHtml(draft.id)}">
        <h4>${escapeHtml(draft.title || `Draft ${draft.id}`)}</h4>
        <p><strong>Status:</strong> ${escapeHtml(draft.status || "draft")}</p>
        <p><strong>Published slug:</strong> ${escapeHtml(draft.published_slug || "-")}</p>
      </section>
    `).join("");
  }

  function renderWorkflow() {
    const body = qs("accWorkflowRows");
    if (!body) return;
    if (!state.workflow.length) {
      body.innerHTML = `<tr class="acc-table-empty-row"><td colspan="8"><div class="acc-empty">No workflow queue items in the current snapshot.</div></td></tr>`;
      return;
    }
    body.innerHTML = state.workflow.map((item) => `
      <tr>
        <td data-label="Select"><input type="checkbox" data-workflow-id="${escapeHtml(item.id)}" ${state.workflowSelected.has(item.id) ? "checked" : ""}></td>
        <td data-label="Item">${escapeHtml(item.item || "-")}</td>
        <td data-label="Status"><span class="acc-pill">${escapeHtml(item.status || "-")}</span></td>
        <td data-label="Priority">${escapeHtml(item.priority || "-")}</td>
        <td data-label="Department">${escapeHtml(item.department || "-")}</td>
        <td data-label="Source">${escapeHtml(item.source || "-")}</td>
        <td data-label="Updated">${escapeHtml(item.updatedAt || "-")}</td>
        <td data-label="Retry">${escapeHtml(item.retry || "No")}</td>
      </tr>
    `).join("");
  }

  function getFilteredAuditRows() {
    let rows = Array.isArray(state.audit) ? state.audit.slice() : [];
    const filter = String(state.auditFilter || qs("accAuditCategoryFilter")?.value || "")
      .trim()
      .toUpperCase();
    const search = String(state.auditSearch || qs("accAuditSearch")?.value || "")
      .trim()
      .toLowerCase();
    if (filter && filter !== "ALL") {
      rows = rows.filter((row) => String(row.filterBucket || row.category || "").toUpperCase() === filter);
    }
    if (search) {
      rows = rows.filter((row) =>
        `${row.event || ""} ${row.entity || ""} ${row.summary || ""} ${row.source || ""} ${row.reason || ""}`
          .toLowerCase()
          .includes(search)
      );
    }
    return rows;
  }

  function renderAudit() {
    const body = qs("accAuditRows");
    if (!body) return;
    const rows = getFilteredAuditRows();
    if (!rows.length) {
      body.innerHTML = `<tr class="acc-table-empty-row"><td colspan="9"><div class="acc-empty">No automation audit events in the current snapshot.</div></td></tr>`;
      return;
    }
    body.innerHTML = rows
      .map(
        (item) => `
      <tr>
        <td data-label="Time">${escapeHtml(item.time || "-")}</td>
        <td data-label="Source">${escapeHtml(item.source || item.entity || "-")}</td>
        <td data-label="Event">${escapeHtml(item.event || "-")}</td>
        <td data-label="Method">${escapeHtml(item.method || "-")}</td>
        <td data-label="Result">${escapeHtml(item.result || "-")}</td>
        <td data-label="Reason">${escapeHtml(item.reason || "-")}</td>
        <td data-label="Duration">${item.durationMs != null ? `${escapeHtml(item.durationMs)} ms` : "—"}</td>
        <td data-label="Mode">${escapeHtml(item.mode || "-")}</td>
        <td data-label="Filter">${escapeHtml(formatAuditFilterBucket(item))}</td>
      </tr>
    `
      )
      .join("");
  }

  function formatAuditFilterBucket(item) {
    const bucket = String(item?.filterBucket || "").trim().toUpperCase();
    if (bucket && bucket !== "ALL") return bucket;
    const category = String(item?.category || "").trim().toUpperCase();
    if (category && category !== "ALL" && category !== "SYSTEM") return category;
    return "—";
  }

  function renderInsights() {
    const metrics = [
      ["accDepartmentAccuracyBars", [{ label: "Repository health", value: state.dashboard?.enterprise?.repositories ? 100 : 0 }, { label: "Manual approvals", value: 100 }], "%"],
      ["accFailureCategoryBars", [{ label: "Activation blockers", value: state.dashboard?.readiness?.blockers?.length || 0 }, { label: "Active flags", value: Object.values(state.dashboard?.flags || {}).filter(Boolean).length }], ""]
    ];
    metrics.forEach(([id, rows, suffix]) => {
      const host = qs(id);
      if (!host) return;
      host.innerHTML = rows.map((row) => `
        <div class="acc-bar">
          <div class="acc-bar__meta"><span>${escapeHtml(row.label)}</span><strong>${escapeHtml(row.value)}${suffix}</strong></div>
          <div class="acc-bar__track"><div class="acc-bar__fill" data-fill="${Math.max(0, Math.min(100, Number(row.value) || 0))}"></div></div>
        </div>
      `).join("");
      host.querySelectorAll(".acc-bar__fill[data-fill]").forEach((fill) => {
        fill.style.width = `${fill.dataset.fill}%`;
      });
    });
    const listTargets = {
      accRecoveryAnalytics: "History recovery persists through enterprise recruitment repository.",
      accValidationAnalytics: "Validation runs through production workflow orchestration.",
      accRecommendationAnalytics: "Recommendations route to review queue; auto-publish remains blocked."
    };
    Object.keys(listTargets).forEach((id) => {
      const host = qs(id);
      if (!host) return;
      host.innerHTML = `<div><strong>${escapeHtml(id)}</strong><br><span>${escapeHtml(listTargets[id])}</span></div>`;
    });
  }

  function renderSettings() {
    const conf = qs("accSettingConfidenceThreshold");
    const risk = qs("accSettingRiskThreshold");
    if (conf) conf.value = state.settings.thresholds?.confidenceThreshold ?? 82;
    if (risk) risk.value = state.settings.thresholds?.riskThreshold ?? 58;
    const review = qs("accSettingReviewRules");
    const draft = qs("accSettingDraftRules");
    const recovery = qs("accSettingRecoveryRules");
    const department = qs("accSettingDepartmentRules");
    if (review) review.value = state.settings.rules?.reviewRules ?? "";
    if (draft) draft.value = state.settings.rules?.draftRules ?? "";
    if (recovery) recovery.value = state.settings.rules?.recoveryRules ?? "";
    if (department) department.value = state.settings.rules?.departmentRules ?? "";
    const flags = state.settings.runtimeFlags || {};
    const flagList = qs("accFlagList");
    if (!flagList) return;
    flagList.innerHTML = Object.keys(flags).map((key) => `
      <div class="acc-flag ${flags[key] ? "is-locked" : "is-off"}">
        <div><strong>${escapeHtml(key.replace(/_/g, " "))}</strong><br><small>${escapeHtml(key)}</small></div>
        <span>${flags[key] ? "ON" : "OFF"}</span>
      </div>
    `).join("");
  }

  async function saveSettingsForm(event) {
    event.preventDefault();
    await apiFetch("/api/admin/automation-control-center/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        confidenceThreshold: Number(qs("accSettingConfidenceThreshold").value || 82),
        riskThreshold: Number(qs("accSettingRiskThreshold").value || 58),
        reviewRules: qs("accSettingReviewRules").value.trim(),
        draftRules: qs("accSettingDraftRules").value.trim(),
        recoveryRules: qs("accSettingRecoveryRules").value.trim(),
        departmentRules: qs("accSettingDepartmentRules").value.trim()
      })
    });
    await loadSnapshot();
    renderSettings();
    toastSuccess("ACC settings saved on the server.");
  }

  function renderPageKpis() {
    const page = getAccPageId();
    const sourcesOnline = state.sources.filter((item) => item.healthStatus === "healthy").length;
    const sourcesOffline = state.sources.filter((item) => item.healthStatus === "offline").length;
    const processing = state.workflow.filter((item) => !["approved", "rejected"].includes(String(item.status || "").toLowerCase())).length;
    const done = state.workflow.filter((item) => ["approved", "rejected"].includes(String(item.status || "").toLowerCase())).length;
    const avgConfidence = state.recruitments.length
      ? Math.round(state.recruitments.reduce((sum, item) => sum + Number(item.confidence || 0), 0) / state.recruitments.length)
      : 0;
    const flags = state.settings?.runtimeFlags || state.dashboard?.flags || {};
    const onFlags = Object.values(flags).filter(Boolean).length;
    const runtime = state.dashboard?.runtime || {};

    if (page === "recruitments") {
      setText("accPageKpiTotal", state.recruitments.length);
      setText("accPageKpiConfidence", `${avgConfidence}%`);
      setText("accPageKpiProcessing", processing);
    }
    if (page === "reviews") setText("accPageKpiTotal", state.reviews.length);
    if (page === "drafts") setText("accPageKpiTotal", state.drafts.length);
    if (page === "queue") {
      setText("accPageKpiTotal", state.workflow.length);
      setText("accPageKpiPending", processing);
      setText("accPageKpiDone", done);
    }
    if (page === "insights") {
      setText("accPageKpiConfidence", `${avgConfidence}%`);
      setText("accPageKpiFlags", onFlags);
    }
    if (page === "health") {
      const overall = !state.dashboard
        ? "Unavailable"
        : state.dashboard.isDormant
          ? "Healthy"
          : runtime.activationReady
            ? "Healthy"
            : sourcesOffline > 0
              ? "Degraded"
              : "Healthy";
      setText("accPageKpiHealth", overall);
      setText(
        "accHealthOverallExplain",
        !state.dashboard
          ? "Health data unavailable."
          : state.dashboard.isDormant
            ? "Dormant"
            : runtime.activationReady
              ? "Ready"
              : "Restricted"
      );
      const dot = qs("accHealthOverallDot");
      if (dot) {
        dot.classList.remove("is-safe", "is-warn", "is-error");
        if (overall === "Unavailable" || overall === "Degraded") dot.classList.add("is-warn");
        else if (overall === "Error") dot.classList.add("is-error");
        else dot.classList.add("is-safe");
      }
      setText("accPageKpiHealthy", sourcesOnline);
      setText("accPageKpiOffline", sourcesOffline);
      setText(
        "accPageKpiAutomation",
        runtime.activationReady ? "Ready" : state.dashboard?.isDormant ? "Dormant" : "Restricted"
      );
    }
    if (page === "logs") setText("accPageKpiTotal", state.audit.length);
  }

  function renderAll() {
    const page = getAccPageId();
    renderDashboard();
    renderPageKpis();
    if (page === "sources") renderSources();
    if (page === "recruitments") {
      renderRecruitments();
      if (state.recruitments[0]) renderRecruitmentDetail(state.recruitments[0].id);
    }
    if (page === "reviews") {
      renderReviewList();
    }
    if (page === "drafts") renderDraftViewer();
    if (page === "queue") renderWorkflow();
    if (page === "insights") renderInsights();
    if (page === "health") renderMonitoring();
    if (page === "logs") renderAudit();
    if (page === "controls") renderSettings();
    if (page === "insights") renderCharts();
  }

  function bindSourceManagerEvents() {
    const report = (err) => monToast("error", err?.message || "Action failed");
    qs("accAddSourceBtn")?.addEventListener("click", () => openSourceDialog());
    qs("accCloseSourceDialog")?.addEventListener("click", closeSourceDialog);
    qs("accCancelSourceDialog")?.addEventListener("click", closeSourceDialog);
    qs("accOpenOfficialSiteBtn")?.addEventListener("click", () => {
      openOfficialSiteFromDialog().catch(report);
    });
    qs("accVerifySourceBtn")?.addEventListener("click", () => {
      verifyFromDialog().catch(report);
    });
    qs("accSourceForm")?.addEventListener("submit", (event) => {
      saveSourceFromDialog(event).catch(report);
    });
    qs("accDeleteSourceBtn")?.addEventListener("click", () => {
      if (state.editSourceId != null) openSourceStateDialog(state.editSourceId, "delete");
    });
    qs("accEditVerifySummary")?.addEventListener("click", (event) => {
      if (!event.target.closest("[data-mon-open-verify]")) return;
      const entry = state.lastVerifyReport
        ? { report: state.lastVerifyReport, scope: "form" }
        : state.verifyReports[String(state.editSourceId)];
      showStoredVerification(
        { mode: state.lastVerifyReport ? "form" : "saved", sourceId: state.editSourceId, fromEdit: true },
        entry
      );
    });

    qs("accCloseSourceDetailDialog")?.addEventListener("click", closeSourceDetail);
    qs("accSourceDetailBackBtn")?.addEventListener("click", closeSourceDetail);
    qs("accSourceDetailBody")?.addEventListener("click", (event) => {
      if (!event.target.closest("[data-mon-open-verify]")) return;
      const id = state.detailSourceId;
      showStoredVerification({ mode: "saved", sourceId: id, fromView: true }, state.verifyReports[String(id)]);
    });

    const onSourceActionClick = (event) => {
      const button = event.target.closest("button[data-source-id][data-action]");
      if (!button || button.disabled) return;
      const fromView = Boolean(button.closest("#accSourceDetailDialog"));
      button.closest("details.mon-source-actions")?.removeAttribute("open");
      handleSourceAction(button.getAttribute("data-source-id"), button.getAttribute("data-action"), { fromView });
    };
    qs("accSourceRows")?.addEventListener("click", onSourceActionClick);
    qs("accSourceDetailActions")?.addEventListener("click", onSourceActionClick);

    const closeVerify = () => hideDialog("accSourceVerifyDialog");
    qs("accCloseSourceVerifyDialog")?.addEventListener("click", closeVerify);
    qs("accVerifyBackBtn")?.addEventListener("click", closeVerify);
    qs("accVerifyEditBtn")?.addEventListener("click", () => {
      const id = state.verifyContext?.sourceId;
      closeVerify();
      if (id != null) openSourceDialog(id);
    });
    qs("accVerifyOpenSiteBtn")?.addEventListener("click", () => openOfficialSite(verifyContextUrl()));
    qs("accVerifyAgainBtn")?.addEventListener("click", () => {
      const ctx = state.verifyContext;
      if (!ctx) return;
      if (ctx.mode === "form") verifyFromDialog().catch(report);
      else verifySourceById(ctx.sourceId, { fromView: ctx.fromView }).catch(report);
    });

    const closeState = () => {
      if (!state.stateDialogBusy) hideDialog("accSourceStateDialog");
    };
    qs("accCloseSourceStateDialog")?.addEventListener("click", closeState);
    qs("accSourceStateCancelBtn")?.addEventListener("click", closeState);
    qs("accSourceStateConfirmBtn")?.addEventListener("click", () => {
      confirmSourceStateAction().catch(report);
    });
    qs("accSourceStateVerifyBtn")?.addEventListener("click", () => {
      const id = state.stateDialog?.id;
      closeState();
      if (id != null) verifySourceById(id, { fromView: qs("accSourceDetailDialog")?.open }).catch(report);
    });
    qs("accSourceStateEditBtn")?.addEventListener("click", () => {
      const id = state.stateDialog?.id;
      closeState();
      if (id != null) openSourceDialog(id);
    });

    const closeCheck = () => hideDialog("accSourceCheckDialog");
    qs("accCloseSourceCheckDialog")?.addEventListener("click", closeCheck);
    qs("accCheckCloseBtn")?.addEventListener("click", closeCheck);
    qs("accCheckViewBtn")?.addEventListener("click", () => {
      const id = state.checkContext?.id;
      closeCheck();
      if (id != null && !(qs("accSourceDetailDialog")?.open && String(state.detailSourceId) === String(id))) {
        openSourceDetail(id);
      }
    });
    qs("accCheckAgainBtn")?.addEventListener("click", () => {
      const id = state.checkContext?.id;
      if (id != null) runSourceCheck(id).catch(report);
    });

    const onClose = {
      accSourceDialog: () => {
        state.editSourceId = null;
        state.lastVerifyReport = null;
      },
      accSourceDetailDialog: () => {
        state.detailSourceId = null;
      },
      accSourceVerifyDialog: () => {
        state.verifyContext = null;
      },
      accSourceCheckDialog: () => {
        state.checkContext = null;
      },
      accSourceStateDialog: () => {
        state.stateDialog = null;
      }
    };
    Object.entries(onClose).forEach(([id, handler]) => {
      const dialog = qs(id);
      if (!dialog) return;
      // "close" is dispatched asynchronously; a dialog closed and reopened in the same task must keep its new state.
      dialog.addEventListener("close", () => {
        if (!dialog.open) handler();
      });
      dialog.addEventListener("cancel", (event) => {
        if (id === "accSourceStateDialog" && state.stateDialogBusy) event.preventDefault();
      });
    });
  }

  function bindEvents() {
    qs("accRefreshBtn")?.addEventListener("click", async () => {
      await Promise.all([loadSnapshot(), loadControlDetails()]);
      renderAll();
      toastSuccess("ACC refreshed.");
    });

    qs("accBtnDryRunEnable")?.addEventListener("click", () => {
      apiFetch("/api/admin/automation-control-center/controls", {
        method: "PATCH",
        body: JSON.stringify({ dryRunEnabled: true })
      })
        .then(() => loadSnapshot())
        .then(() => {
          renderAll();
          toastSuccess("Dry-run mode enabled (read-only; no publish/Telegram).");
        })
        .catch((err) => toastError(err.message || "Dry-run enable failed"));
    });
    qs("accBtnDryRunDisable")?.addEventListener("click", () => {
      apiFetch("/api/admin/automation-control-center/controls", {
        method: "PATCH",
        body: JSON.stringify({ dryRunEnabled: false })
      })
        .then(() => loadSnapshot())
        .then(() => {
          renderAll();
          toastSuccess("Dry-run mode disabled.");
        })
        .catch((err) => toastError(err.message || "Dry-run disable failed"));
    });
    qs("accBtnDryRunBatch")?.addEventListener("click", () => {
      apiFetch("/api/admin/automation-control-center/dry-run/run", {
        method: "POST",
        body: JSON.stringify({ limit: 2 })
      })
        .then((data) => {
          const mapped = {
            available: true,
            ranAt: new Date().toISOString(),
            count: data && data.count != null ? data.count : (data?.results || []).length,
            note: "DRY-RUN is NOT LIVE. Nothing was published or delivered.",
            results: Array.isArray(data?.results)
              ? data.results.map((row) => ({
                  source: row.sourceName || row.siteId,
                  sourceName: row.sourceName,
                  siteId: row.siteId,
                  mode: data.mode || "DRY_RUN",
                  requestMethod: "GET",
                  websiteContacted: true,
                  result: row.check?.invalid
                    ? "INVALID"
                    : row.check?.changed
                      ? "CHANGED"
                      : "OK",
                  selector: row.health?.selectorStatus || null,
                  health: row.health,
                  published: false,
                  draft: false,
                  telegram: false,
                  draftCreated: row.draftCreated === true,
                  telegramSent: row.telegramSent === true,
                  auditEvent: "DRY_RUN_EXECUTION",
                  check: row.check
                }))
              : []
          };
          state.lastDryRun = mapped;
          renderDryRunResults(mapped);
          toastSuccess(`Dry-run complete: ${mapped.count} source(s). Nothing published.`);
          return loadSnapshot();
        })
        .then(() => renderAll())
        .catch((err) => toastError(err.message || "Dry-run batch failed"));
    });
    qs("accBtnEmergencyStop")?.addEventListener("click", () => {
      if (!window.confirm("Engage Emergency Stop? This disables master and forces DORMANT across this host. Monitoring execution will be blocked.")) {
        return;
      }
      apiFetch("/api/admin/automation-control-center/emergency-stop", { method: "POST", body: "{}" })
        .then(() => loadSnapshot())
        .then(() => {
          renderAll();
          toastSuccess("Emergency stop ACTIVE.");
        })
        .catch((err) => toastError(err.message || "Emergency stop failed"));
    });
    qs("accBtnClearEmergency")?.addEventListener("click", () => {
      if (!window.confirm("Restore from Emergency Stop? Master remains OFF until explicitly enabled. LIVE stays locked.")) {
        return;
      }
      apiFetch("/api/admin/automation-control-center/emergency-stop/clear", { method: "POST", body: "{}" })
        .then(() => loadSnapshot())
        .then(() => {
          renderAll();
          toastSuccess("Emergency stop cleared (master remains OFF until explicitly enabled).");
        })
        .catch((err) => toastError(err.message || "Clear emergency stop failed"));
    });

    qs("accAuditSearch")?.addEventListener("input", (event) => {
      state.auditSearch = event.target.value || "";
      renderAudit();
    });
    qs("accAuditCategoryFilter")?.addEventListener("change", (event) => {
      state.auditFilter = event.target.value || "";
      renderAudit();
    });
    qs("accSourceSearch")?.addEventListener("input", () => {
      loadSourcesPage(1).then(renderSources).catch((err) => toastError(err.message || "Filter failed"));
    });
    qs("accSourceEnabledFilter")?.addEventListener("change", () => {
      loadSourcesPage(1).then(renderSources).catch((err) => toastError(err.message || "Filter failed"));
    });
    qs("accSourceHealthFilter")?.addEventListener("change", () => {
      loadSourcesPage(1).then(renderSources).catch((err) => toastError(err.message || "Filter failed"));
    });
    qs("accSourcesPrevBtn")?.addEventListener("click", () => {
      const page = Math.max(1, Number(state.sourcesPagination.page || 1) - 1);
      loadSourcesPage(page).then(renderSources).catch((err) => toastError(err.message || "Page failed"));
    });
    qs("accSourcesNextBtn")?.addEventListener("click", () => {
      const page = Number(state.sourcesPagination.page || 1) + 1;
      loadSourcesPage(page).then(renderSources).catch((err) => toastError(err.message || "Page failed"));
    });
    qs("accFormMonitoringUrl")?.addEventListener("input", (event) => {
      if (qs("accFormSourceDomain")) {
        qs("accFormSourceDomain").value = deriveDomainFromUrl(event.target.value);
      }
      updateExactUrlPreview();
    });
    bindSourceManagerEvents();
    ["accRecruitmentSearch", "accRecruitmentDepartmentFilter", "accRecruitmentStageFilter"].forEach((id) => {
      qs(id)?.addEventListener(id.includes("Search") ? "input" : "change", renderRecruitments);
    });
    qs("accRecruitmentRows")?.addEventListener("click", (event) => {
      const row = event.target.closest("tr[data-recruitment-id]");
      if (row) renderRecruitmentDetail(Number(row.getAttribute("data-recruitment-id")));
    });
    qs("accReviewList")?.addEventListener("click", () => {
      /* Snapshot rows use Open Review links — no in-page decision UI. */
    });
    qs("accDraftSearch")?.addEventListener("input", renderDraftViewer);
    qs("accPrintDraftBtn")?.addEventListener("click", () => window.print());
    qs("accWorkflowRows")?.addEventListener("change", (event) => {
      const checkbox = event.target.closest("[data-workflow-id]");
      if (!checkbox) return;
      const id = checkbox.getAttribute("data-workflow-id");
      if (checkbox.checked) state.workflowSelected.add(id);
      else state.workflowSelected.delete(id);
    });
    qs("accBulkRetryBtn")?.addEventListener("click", () => toastSuccess("Retry placeholder recorded. No workflow executed."));
    qs("accExportAuditBtn")?.addEventListener("click", () => toastSuccess("Audit export placeholder prepared. No publication performed."));
    qs("accSettingsForm")?.addEventListener("submit", (event) => {
      saveSettingsForm(event).catch((err) => toastError(err.message || "Settings save failed"));
    });
    qs("accSchedulerToggle")?.addEventListener("click", () => {
      onSchedulerToggle().catch((err) => toastError(err.message || "Scheduler control failed"));
    });
    qs("accTelegramToggle")?.addEventListener("click", () => {
      onTelegramToggle().catch((err) => toastError(err.message || "Telegram control failed"));
    });
    qs("accOperatorControls")?.addEventListener("click", (event) => {
      onOperatorControlClick(event).catch((err) => toastError(err.message || "Control update failed"));
    });
    qs("accControlsMeta")?.addEventListener("click", (event) => {
      onOperatorControlClick(event).catch((err) => toastError(err.message || "Master control update failed"));
    });
    qs("accMasterControlMount")?.addEventListener("click", (event) => {
      onOperatorControlClick(event).catch((err) => toastError(err.message || "Master control update failed"));
    });
  }

  function openRequestedSourceEditor() {
    if (getAccPageId() !== "sources") return;
    const params = new URLSearchParams(window.location.search || "");
    const id = params.get("editSource");
    if (!id || !qs("accSourceDialog")) return;
    const source = findSource(id);
    if (!source) {
      monToast("error", "That website is not in the current list. Refresh Official Sources and try Edit again.");
      return;
    }
    openSourceDialog(source.id);
  }

  function bindAccSwitcher() {
    const root = document.querySelector("[data-acc-switcher]");
    if (!root) return;

    const bar = root.querySelector(".acc-switcher__bar");
    if (bar) bar.remove();
    const menu = qs("accSwitcherMenu");
    if (menu) menu.hidden = false;

    root.querySelectorAll("a.acc-switcher__option").forEach((link) => {
      link.addEventListener("click", () => {
        try {
          sessionStorage.setItem("accContentEnter", "1");
        } catch (_) {
          /* ignore */
        }
      });
    });
  }

  function bindAccInternalNavHints() {
    document.querySelectorAll(".acc-main a[href*='/admin/automation-control-center']").forEach((link) => {
      link.addEventListener("click", () => {
        try {
          sessionStorage.setItem("accContentEnter", "1");
        } catch (_) {
          /* ignore */
        }
      });
    });
  }

  function playAccContentEnter() {
    const content = qs("accContent");
    if (!content) return;
    let shouldEnter = false;
    try {
      shouldEnter = sessionStorage.getItem("accContentEnter") === "1";
      sessionStorage.removeItem("accContentEnter");
    } catch (_) {
      shouldEnter = false;
    }
    if (!shouldEnter) return;
    const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) return;
    content.classList.remove("is-entering");
    // Force reflow so animation restarts reliably after navigation.
    void content.offsetWidth;
    content.classList.add("is-entering");
    window.setTimeout(() => content.classList.remove("is-entering"), 220);
  }

  async function init() {
    if (redirectLegacyAccHash()) return;
    bindAccSwitcher();
    bindAccInternalNavHints();
    playAccContentEnter();
    bindEvents();
    await Promise.all([loadSnapshot(), loadControlDetails()]);
    renderAll();
    openRequestedSourceEditor();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      init().catch((err) => toastError(err.message || "ACC init failed"));
    });
  } else {
    init().catch((err) => toastError(err.message || "ACC init failed"));
  }
})();
