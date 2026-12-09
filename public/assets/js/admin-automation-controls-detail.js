(function () {
  "use strict";

  /**
   * Renders the Controls page component cards from
   * GET /api/admin/automation-control-center/controls/components.
   * Pure rendering: every value comes from the backend payload.
   * ON/OFF buttons reuse the existing data-control-key handler (PATCH /controls).
   */

  const NOT_RECORDED = "Not recorded";

  const COMPONENT_ORDER = [
    "monitoring",
    "scheduler",
    "crawler",
    "worker",
    "recruitmentPipeline",
    "aiDraft",
    "notificationGateway",
    "telegram"
  ];

  const SETTINGS_SECTIONS = [
    {
      anchor: "accSettingsMonitoring",
      title: "1. Monitoring Settings",
      lead: "Official-source monitoring. Open Monitoring to manage sources. This is the existing monitoring control.",
      componentIds: ["monitoring"],
      links: [
        { href: "/admin/automation-control-center/pipeline#acc-step-registry", label: "Open this step" },
        { href: "/admin/automation-control-center/advanced#monitoring", label: "Configure Advanced Settings" },
        { href: "/admin/monitoring", label: "Open Monitoring" }
      ]
    },
    {
      anchor: "accSettingsApproval",
      title: "2. Approval Settings",
      lead: "There is no extra approval switch. An admin YES or NO is required in Review Center before Gemini processing. Auto-Publish stays LOCKED.",
      componentIds: [],
      links: [
        { href: "/admin/automation-control-center/pipeline#acc-step-review", label: "Open this step" },
        { href: "/admin/automation-control-center/advanced#approval", label: "Configure Advanced Settings" },
        { href: "/admin/recruitment-review-queue", label: "Open Review Center" },
        { href: "/admin/monitoring/updates", label: "Open Detected Updates" }
      ]
    },
    {
      anchor: "accSettingsGemini",
      title: "3. AI / Gemini Settings",
      lead: "AI Draft is Gemini Processing. It does not run without Admin YES. Gemini App / Web and Gemini API stay separate. Drafts from both open in Recruitment Manager.",
      componentIds: ["aiDraft"],
      links: [
        { href: "/admin/automation-control-center/advanced#gemini", label: "Configure Advanced Settings" },
        { href: "/admin/automation-control-center/gemini-api", label: "Open Gemini API" },
        { href: "/admin/gemini", label: "Open Gemini App / Web" }
      ]
    },
    {
      anchor: "accSettingsRecruitment",
      title: "4. Recruitment Settings",
      lead: "Recruitment matching uses this existing control. One recruitment keeps one canonical page.",
      componentIds: ["recruitmentPipeline"],
      links: [
        { href: "/admin/automation-control-center/pipeline#acc-step-pipeline", label: "Open this step" },
        { href: "/admin/automation-control-center/advanced#recruitment", label: "Configure Advanced Settings" },
        { href: "/admin/recruitments", label: "Open Recruitment Manager" },
        { href: "/admin/automation-control-center/recruitments", label: "Open recruitment snapshot" }
      ]
    },
    {
      anchor: "accSettingsNotification",
      title: "5. Notification Settings",
      lead: "Telegram delivery stays here. The notification gateway must be ON before Telegram can send.",
      componentIds: ["notificationGateway", "telegram"],
      links: [
        { href: "/admin/automation-control-center/pipeline#acc-step-telegram", label: "Open this step" },
        { href: "/admin/automation-control-center/advanced#notification", label: "Configure Advanced Settings" }
      ]
    },
    {
      anchor: "accSettingsAdvanced",
      title: "6. Advanced / System Health",
      lead: "Scheduler, LIVE Crawler, and Worker. Redis and BullMQ messages stay in this section.",
      componentIds: ["scheduler", "crawler", "worker"],
      advanced: true,
      links: [
        { href: "/admin/automation-control-center/pipeline#acc-step-scheduler", label: "Open this step" },
        { href: "/admin/automation-control-center/advanced#health", label: "Configure Advanced Settings" }
      ]
    }
  ];

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function relativeTime(iso) {
    const time = Date.parse(iso);
    if (!Number.isFinite(time)) return "";
    const diff = Date.now() - time;
    const future = diff < 0;
    const abs = Math.abs(diff);
    const min = Math.round(abs / 60000);
    let text;
    if (min < 1) text = "just now";
    else if (min < 60) text = `${min} min`;
    else if (min < 60 * 48) text = `${Math.round(min / 60)} h`;
    else text = `${Math.round(min / 1440)} d`;
    if (text === "just now") return text;
    return future ? `in ${text}` : `${text} ago`;
  }

  function formatTime(iso) {
    if (!iso) return NOT_RECORDED;
    const time = Date.parse(iso);
    if (!Number.isFinite(time)) return String(iso);
    let absolute;
    try {
      absolute = new Date(time).toLocaleString();
    } catch {
      absolute = String(iso);
    }
    const rel = relativeTime(iso);
    return rel ? `${absolute} (${rel})` : absolute;
  }

  function formatValue(item) {
    if (!item) return "";
    if (item.kind === "time") return formatTime(item.value);
    if (item.value === undefined || item.value === null || item.value === "") return NOT_RECORDED;
    return String(item.value);
  }

  function stateClass(status) {
    const s = String(status || "OFF").toUpperCase();
    if (s.includes("LOCK") || s.includes("BLOCK") || s.includes("MISSING") || s.includes("CONFIGURATION")) return "is-locked";
    if (s === "ON" || s === "LIVE" || s === "REQUIRED" || s === "MANUAL") return "is-ready";
    if (s === "DORMANT" || s === "PENDING" || s === "ARMED" || s === "NOT RUNNING" || s === "UNKNOWN") return "is-pending";
    if (s === "ERROR" || s === "FAILED") return "is-error";
    return "is-off";
  }

  function healthClass(level) {
    const s = String(level || "UNKNOWN").toUpperCase();
    if (s === "HEALTHY") return "is-healthy";
    if (s === "DEGRADED") return "is-degraded";
    if (s === "BLOCKED" || s === "ERROR") return "is-blocked";
    if (s === "LOCKED") return "is-locked";
    if (s === "OFF" || s === "DISABLED") return "is-disabled";
    return "is-unknown";
  }

  function renderDl(items, className) {
    const rows = (items || []).filter(Boolean);
    if (!rows.length) return `<p class="acc-note">${NOT_RECORDED}</p>`;
    return `<dl class="${className || "acc-comp-dl"}">${rows
      .map(
        (item) => `<div>
          <dt>${escapeHtml(item.label)}</dt>
          <dd>${escapeHtml(formatValue(item))}${item.note ? `<span class="acc-comp-dl__note">${escapeHtml(item.note)}</span>` : ""}</dd>
        </div>`
      )
      .join("")}</dl>`;
  }

  function renderFlowChips(steps, modifier) {
    if (!Array.isArray(steps) || !steps.length) return "";
    return `<ol class="acc-comp-flow ${modifier || ""}" aria-label="Flow">${steps
      .map((step) => `<li>${escapeHtml(step)}</li>`)
      .join("")}</ol>`;
  }

  function renderDependencies(component) {
    const deps = Array.isArray(component.dependencies) ? component.dependencies : [];
    if (!deps.length) return `<p class="acc-note">No dependencies.</p>`;
    return `<ul class="acc-comp-deps">${deps
      .map(
        (dep) => `<li class="${dep.on ? "is-on" : "is-off"}" data-dependency-status="${escapeHtml(dep.status || (dep.on ? "Ready" : "Disabled"))}">
          <span class="acc-comp-deps__dot" aria-hidden="true"></span>
          <span class="acc-comp-deps__label">${escapeHtml(dep.label)}</span>
          <strong>${escapeHtml(dep.status || (dep.on ? "Ready" : "Disabled"))}</strong>
          ${dep.note ? `<span class="acc-comp-dl__note">${escapeHtml(dep.note)}</span>` : ""}
        </li>`
      )
      .join("")}</ul>`;
  }

  function renderPrerequisites(component) {
    const dependencies = (Array.isArray(component.dependencies) ? component.dependencies : [])
      .filter((dependency) => dependency.required !== false);
    const summary = dependencies.length
      ? dependencies.map((dependency) => `${dependency.label} (${dependency.status || (dependency.on ? "Ready" : "Disabled")})`).join(" · ")
      : "None";
    return `<p class="acc-comp__prerequisites"><strong>Prerequisites:</strong> ${escapeHtml(summary)}</p>`;
  }

  function isQueueInfraText(value) {
    return /redis|bullmq|\bbull:/i.test(String(value || ""));
  }

  function queueRowBlob(row) {
    if (!row) return "";
    return [row.label, row.value, row.note, row.message, row.status, row.id].filter((part) => part != null && part !== "").join(" ");
  }

  function stashQueueRow(row, sink, componentName) {
    if (!sink || !row) return;
    const label = row.label || row.message || row.id || "Queue";
    const detail = [row.value, row.status, row.note].filter((part) => part != null && part !== "").join(" — ");
    sink.push({
      level: row.level || (row.on === false ? "warning" : "info"),
      message: `${componentName}: ${label}${detail ? ` — ${detail}` : ""}`
    });
  }

  function withoutQueueRows(rows, hideQueue, sink, componentName) {
    const list = Array.isArray(rows) ? rows : [];
    if (!hideQueue) return list;
    return list.filter((row) => {
      if (!isQueueInfraText(queueRowBlob(row))) return true;
      stashQueueRow(row, sink, componentName);
      return false;
    });
  }

  function renderQueueInfra(items) {
    if (!items.length) {
      return `<div class="acc-queue-infra"><h4>Redis / BullMQ</h4><p class="acc-note">No Redis or BullMQ errors recorded.</p></div>`;
    }
    return `<div class="acc-queue-infra"><h4>Redis / BullMQ</h4><ul class="acc-comp-issues">${items
      .map(
        (issue) => `<li class="is-${escapeHtml(issue.level || "info")}"><span>${escapeHtml(issue.message)}</span></li>`
      )
      .join("")}</ul></div>`;
  }

  function renderIssues(component) {
    const issues = Array.isArray(component.issues) ? component.issues : [];
    if (!issues.length) return `<p class="acc-note">No errors or warnings recorded.</p>`;
    return `<ul class="acc-comp-issues">${issues
      .slice(0, 10)
      .map(
        (issue) => `<li class="is-${escapeHtml(issue.level || "info")}">
          <span>${escapeHtml(issue.message)}</span>
          ${issue.at ? `<time>${escapeHtml(formatTime(issue.at))}</time>` : ""}
        </li>`
      )
      .join("")}</ul>`;
  }

  function renderToggle(component, displayBlockedBy) {
    if (component.locked || !component.inputKey) return "";
    const enabled = component.enabled === true;
    const blockedBy = Array.isArray(component.blockedBy) ? component.blockedBy : [];
    const shown = Array.isArray(displayBlockedBy) ? displayBlockedBy : blockedBy;
    if (component.environmentForceDisabled) {
      const reason = `Server force-OFF: AUTOMATION_FORCE_DISABLE_${component.flag}`;
      return `<button type="button" class="header-action-btn acc-comp__toggle" disabled aria-disabled="true" title="${escapeHtml(reason)}">Forced OFF</button>
        <span class="acc-comp__toggle-reason">${escapeHtml(reason)}; remove the server override before changing this control.</span>`;
    }
    if (!enabled && blockedBy.length) {
      const reason = shown.length ? `Requires: ${shown.join(", ")}` : "Blocked by queue health. See Advanced.";
      return `<button type="button" class="header-action-btn acc-comp__toggle" disabled aria-disabled="true" title="${escapeHtml(reason)}">Turn ON</button>
        <span class="acc-comp__toggle-reason">${escapeHtml(reason)}</span>`;
    }
    return `<button type="button" class="header-action-btn acc-comp__toggle ${enabled ? "header-action-btn--ghost" : "header-action-btn--primary"}"
      data-control-key="${escapeHtml(component.inputKey)}"
      data-control-next="${enabled ? "false" : "true"}"
      data-control-name="${escapeHtml(component.name)}"
      data-control-effect="${escapeHtml(enabled ? component.explanation?.ifDisabled || "" : component.explanation?.ifEnabled || "")}">${enabled ? "Turn OFF" : "Turn ON"}</button>`;
  }

  function renderActions(component) {
    const links = (component.actions || [])
      .filter((action) => action.kind === "link" && action.href)
      .map((action) => `<a class="header-action-btn header-action-btn--ghost" href="${escapeHtml(action.href)}">${escapeHtml(action.label)}</a>`)
      .join("");
    return `${links}<button type="button" class="header-action-btn header-action-btn--ghost" data-acc-detail-refresh>Refresh status</button>`;
  }

  function renderInstructions(component) {
    const steps = Array.isArray(component.instructions) ? component.instructions : [];
    if (steps.length !== 6) return "";
    const labels = [
      "यह क्या करता है?",
      "ON करने से पहले क्या जरूरी है?",
      "इसे ON कैसे करें?",
      "ON होने की पुष्टि कैसे करें?",
      "OFF कैसे करें और इसका क्या प्रभाव होगा?",
      "काम न करने पर क्या करें?"
    ];
    return `<details class="acc-comp__instructions">
      <summary>सरल Step-by-Step निर्देश</summary>
      <ol>${steps.map((step, index) => `<li><strong>${labels[index]}</strong><span>${escapeHtml(step)}</span></li>`).join("")}</ol>
    </details>`;
  }

  function sourceLiveLabel(row) {
    if (row.liveEligible) return "ELIGIBLE";
    if (!row.active) return "INACTIVE";
    return "BLOCKED";
  }

  function renderSourceFocus(sources, jobs) {
    if (!Array.isArray(sources) || !sources.length) {
      return `<p class="acc-note acc-note--warn">No LIVE-eligible source.</p>`;
    }
    return sources
      .map((row) => {
        const lastJob = (jobs || []).find((job) => job.siteId === row.id);
        return `<div class="acc-comp-source">
          <h5>Source #${escapeHtml(row.id)} · ${escapeHtml(row.name)} <span class="acc-health-badge ${healthClass(row.healthStatus)}">${escapeHtml(row.healthStatus)}</span></h5>
          ${renderDl([
            { label: "LIVE eligibility", value: `${sourceLiveLabel(row)}${row.eligibilityReason ? ` (${row.eligibilityReason})` : ""}` },
            { label: "Purpose", value: row.purposeLabel || row.purpose },
            { label: "Source host", value: row.officialHost },
            { label: "Selector", value: row.selector || "Missing" },
            { label: "Selector status", value: row.selectorStatus },
            { label: "Baseline", value: `${row.baselinePresent ? "Stored" : "Not stored"} · mode ${row.baselineMode}` },
            { label: "Last checked", value: row.lastCheckedAt, kind: "time" },
            { label: "Last result", value: lastJob ? `${lastJob.outcome.label}${lastJob.outcome.detail ? ` · ${lastJob.outcome.detail}` : ""}` : null },
            { label: "Last change detected", value: row.lastChangeAt, kind: "time" },
            { label: "Fetch permission", value: row.hostApproved ? "Approved public host · exact URL binding" : "Host not approved" },
            { label: "Method", value: "GET only" },
            {
              label: "Redirect policy",
              value: row.redirectPolicy
                ? `${row.redirectPolicy.follow ? `Follow ≤${row.redirectPolicy.maxHops}` : "No follow"}${row.redirectPolicy.sameHostFamilyOnly ? " · same host family" : ""}`
                : null
            },
            {
              label: "Robots",
              value: row.robotsPolicy ? `${row.robotsPolicy.mustComply ? "Must comply" : "Not enforced"} · bypass ${row.robotsPolicy.bypassAllowed ? "allowed" : "not allowed"}` : null
            },
            { label: "Poll interval", value: row.pollIntervalMinutes != null ? `${row.pollIntervalMinutes} min · priority ${row.priority}` : null },
            { label: "Failures", value: `${row.failCount}${row.inBackoff ? ` · backoff until ${formatTime(row.nextRetryAt)}` : ""}` },
            { label: "Last error", value: row.lastError || "None" }
          ])}
        </div>`;
      })
      .join("");
  }

  function renderSourcesTable(sources) {
    if (!Array.isArray(sources) || !sources.length) return `<p class="acc-note">No monitored sources.</p>`;
    return `<div class="acc-comp-table-wrap" tabindex="0" role="region" aria-label="Monitored sources">
      <table class="acc-comp-table">
        <thead><tr>
          <th>Source</th><th>LIVE</th><th>Active</th><th>Health</th><th>Purpose</th><th>Selector</th>
          <th>Baseline</th><th>Last checked</th><th>Last change</th><th>Fails</th><th>Poll</th>
        </tr></thead>
        <tbody>${sources
          .map(
            (row) => `<tr class="${row.liveEligible ? "is-eligible" : ""}">
            <td><strong>#${escapeHtml(row.id)}</strong> ${escapeHtml(row.name)}<div class="acc-muted-meta">${escapeHtml(row.officialHost || "")}</div></td>
            <td><span class="acc-state ${row.liveEligible ? "is-ready" : row.active ? "is-locked" : "is-off"}">${escapeHtml(sourceLiveLabel(row))}</span></td>
            <td>${row.active ? "Yes" : "No"}</td>
            <td><span class="acc-health-badge ${healthClass(row.healthStatus)}">${escapeHtml(row.healthStatus)}</span></td>
            <td>${escapeHtml(row.purposeLabel || row.purpose || "—")}</td>
            <td>${escapeHtml(row.selectorStatus)}</td>
            <td>${row.baselinePresent ? "Stored" : "—"}</td>
            <td>${escapeHtml(row.lastCheckedAt ? formatTime(row.lastCheckedAt) : "—")}</td>
            <td>${escapeHtml(row.lastChangeAt ? formatTime(row.lastChangeAt) : "—")}</td>
            <td>${escapeHtml(row.failCount)}</td>
            <td>${escapeHtml(row.pollIntervalMinutes != null ? `${row.pollIntervalMinutes}m` : "—")}</td>
          </tr>`
          )
          .join("")}</tbody>
      </table>
    </div>`;
  }

  function renderPollTable(sources) {
    if (!Array.isArray(sources) || !sources.length) return `<p class="acc-note">No eligible sources to schedule.</p>`;
    return `<div class="acc-comp-table-wrap" tabindex="0" role="region" aria-label="Eligible source polling">
      <table class="acc-comp-table">
        <thead><tr><th>Source</th><th>Priority</th><th>Poll interval</th><th>Last checked</th><th>Next poll due</th><th>Backoff</th></tr></thead>
        <tbody>${sources
          .map(
            (row) => `<tr>
            <td><strong>#${escapeHtml(row.id)}</strong> ${escapeHtml(row.name)}</td>
            <td>${escapeHtml(row.priority)}</td>
            <td>${escapeHtml(row.pollIntervalMinutes)} min</td>
            <td>${escapeHtml(formatTime(row.lastCheckedAt))}</td>
            <td>${escapeHtml(row.nextPollDueAt ? formatTime(row.nextPollDueAt) : "Due now")}</td>
            <td>${row.inBackoff ? escapeHtml(formatTime(row.nextRetryAt)) : "No"}</td>
          </tr>`
          )
          .join("")}</tbody>
      </table>
    </div>`;
  }

  function renderJobsTable(jobs, label) {
    if (!Array.isArray(jobs) || !jobs.length) return `<p class="acc-note">No retained job history.</p>`;
    return `<div class="acc-comp-table-wrap" tabindex="0" role="region" aria-label="${escapeHtml(label || "Recent jobs")}">
      <table class="acc-comp-table">
        <thead><tr><th>Finished</th><th>Source</th><th>State</th><th>Result</th><th>Duration</th><th>Attempts</th><th>Telegram</th></tr></thead>
        <tbody>${jobs
          .map(
            (job) => `<tr>
            <td>${escapeHtml(formatTime(job.finishedOn || job.queuedAt))}</td>
            <td>${job.siteId != null ? `#${escapeHtml(job.siteId)}` : "—"}</td>
            <td>${escapeHtml(job.state)}</td>
            <td>${escapeHtml(job.outcome?.label || "—")}${job.outcome?.detail ? `<div class="acc-muted-meta">${escapeHtml(job.outcome.detail)}</div>` : ""}</td>
            <td>${job.durationMs != null ? `${escapeHtml((job.durationMs / 1000).toFixed(1))}s` : "—"}</td>
            <td>${escapeHtml(job.attemptsMade)}</td>
            <td>${job.telegramAttempted ? (job.telegramSent ? "Sent" : "Not sent") : "—"}</td>
          </tr>`
          )
          .join("")}</tbody>
      </table>
    </div>`;
  }

  function renderChannels(channels) {
    if (!Array.isArray(channels) || !channels.length) return "";
    return `<ul class="acc-comp-channels">${channels
      .map(
        (c) => `<li class="${c.enabled ? "is-on" : "is-off"}" data-channel-ready="${c.infrastructureReady ? "true" : "false"}">
        <strong>${escapeHtml(c.channel)}</strong>
        <span>${c.enabled ? "Enabled" : c.implemented ? "Disabled" : "Not implemented"} · ${
          c.implemented
            ? !c.configurationValid
              ? c.infrastructureReason === "configuration_format_invalid"
                ? "Configuration invalid"
                : "Configuration missing"
              : c.deliveryVerified
                ? "Delivery verified"
                : "Configuration valid · delivery unverified"
            : "Not implemented"
        }</span>
      </li>`
      )
      .join("")}</ul>`;
  }

  function renderComponentExtras(id, component, details) {
    const crawlerJobs = details.components?.crawler?.jobs || [];
    if (id === "monitoring") {
      const all = Array.isArray(details.sources) ? details.sources : [];
      return `<section class="acc-comp-section acc-comp-section--wide">
          <h4>LIVE-eligible source status</h4>
          ${renderSourceFocus(component.focusSources, crawlerJobs)}
        </section>
        <details class="acc-comp-sub acc-comp-section--wide">
          <summary>View monitored sources (${escapeHtml(all.length)})</summary>
          ${renderSourcesTable(all)}
        </details>`;
    }
    if (id === "crawler" || id === "worker") {
      return `<details class="acc-comp-sub acc-comp-section--wide">
          <summary>Recent LIVE jobs (${escapeHtml((component.jobs || []).length)})</summary>
          ${renderJobsTable(component.jobs, "Recent LIVE jobs")}
        </details>`;
    }
    if (id === "scheduler") {
      return `<section class="acc-comp-section acc-comp-section--wide">
          <h4>Eligible source priority / polling</h4>
          ${renderPollTable(component.focusSources)}
        </section>`;
    }
    if (id === "notificationGateway") {
      return `<section class="acc-comp-section acc-comp-section--wide">
          <h4>Channels</h4>
          ${renderChannels(component.channels)}
          ${component.historyNote ? `<p class="acc-note">${escapeHtml(component.historyNote)}</p>` : ""}
        </section>`;
    }
    return "";
  }

  function renderComponentCard(id, component, details, openIds, options) {
    const hideQueue = Boolean(options && options.hideQueue);
    const sink = options && options.sink;
    const status = component.status || (component.enabled ? "ON" : "OFF");
    const health = component.health || { level: "UNKNOWN" };
    const componentName = component.name || id;
    const blockedBy = withoutQueueRows(
      (Array.isArray(component.blockedBy) ? component.blockedBy : []).map((label) => ({ label })),
      hideQueue,
      sink,
      componentName
    ).map((row) => row.label);
    const showDependencyWarning = blockedBy.length > 0;
    const summary = withoutQueueRows(component.summary, hideQueue, sink, componentName);
    const view = {
      ...component,
      summary,
      config: withoutQueueRows(component.config, hideQueue, sink, componentName),
      activity: withoutQueueRows(component.activity, hideQueue, sink, componentName),
      dependencies: withoutQueueRows(component.dependencies, hideQueue, sink, componentName),
      issues: withoutQueueRows(component.issues, hideQueue, sink, componentName),
      blockedBy
    };
    let reason = health.reason;
    if (hideQueue && isQueueInfraText(reason)) {
      stashQueueRow({ message: reason, level: "warning" }, sink, componentName);
      reason = "Queue health is in Advanced.";
    }
    const isOpen = openIds && openIds.has(id);
    return `<article class="acc-comp" data-control-id="${escapeHtml(id)}" data-health="${escapeHtml(health.level)}" data-status="${escapeHtml(status)}">
      <header class="acc-comp__head">
        <div class="acc-comp__title">
          <h3>${escapeHtml(component.name)}</h3>
          <p>${escapeHtml(component.explanation?.what || component.purpose || "")}</p>
        </div>
        <div class="acc-comp__badges">
          <strong class="acc-state ${stateClass(status)}" aria-label="Status ${escapeHtml(status)}">${escapeHtml(status)}</strong>
          ${health.level && health.level !== status
            ? `<span class="acc-health-badge ${healthClass(health.level)}" aria-label="Health ${escapeHtml(health.level)}">${escapeHtml(health.level)}</span>`
            : ""}
        </div>
      </header>
      ${renderDl(summary, "acc-comp-summary")}
      ${renderPrerequisites(view)}
      ${reason && health.level !== "HEALTHY" ? `<p class="acc-comp__reason" role="status">${escapeHtml(reason)}</p>` : ""}
      ${
        showDependencyWarning
          ? `<p class="acc-note acc-note--warn acc-comp__dep-warn" role="status">Prerequisite issue: ${escapeHtml(blockedBy.join(", "))}</p>`
          : ""
      }
      ${component.environmentForceDisabled ? `<p class="acc-note acc-note--warn" role="status">This control is forced OFF by server configuration. Its saved flag is not changed by this override.</p>` : ""}
      ${component.policyNote ? `<p class="acc-comp__policy">${escapeHtml(component.policyNote)}</p>` : ""}
      <div class="acc-comp__actions">
        ${renderToggle(component, blockedBy)}
        ${renderActions(component)}
      </div>
      ${renderInstructions(component)}
      <details class="acc-comp__more" data-acc-comp-details="${escapeHtml(id)}"${isOpen ? " open" : ""}>
        <summary>Configuration, activity &amp; dependencies</summary>
        <div class="acc-comp__grid">
          <section class="acc-comp-section acc-comp-section--wide acc-comp-section--explain">
            <h4>What happens</h4>
            ${renderFlowChips(component.flow)}
            <dl class="acc-comp-dl">
              <div><dt>If ON</dt><dd>${escapeHtml(component.explanation?.ifEnabled || component.enableEffect || "")}</dd></div>
              <div><dt>If OFF</dt><dd>${escapeHtml(component.explanation?.ifDisabled || component.disableEffect || "")}</dd></div>
              ${component.flag ? `<div><dt>Control flag</dt><dd><code>${escapeHtml(component.flag)}</code></dd></div>` : ""}
            </dl>
          </section>
          <section class="acc-comp-section">
            <h4>Configuration</h4>
            ${renderDl(view.config)}
          </section>
          <section class="acc-comp-section">
            <h4>Recent activity</h4>
            ${renderDl(view.activity)}
          </section>
          <section class="acc-comp-section">
            <h4>Dependencies</h4>
            ${renderDependencies(view)}
          </section>
          <section class="acc-comp-section">
            <h4>Errors &amp; warnings</h4>
            ${renderIssues(view)}
          </section>
          ${renderComponentExtras(id, component, details)}
        </div>
      </details>
    </article>`;
  }

  function renderSettingsLinks(section) {
    const links = Array.isArray(section.links) ? section.links : [];
    if (!links.length) return "";
    return `<p class="acc-settings-section__links">${links
      .map(
        (link) =>
          `<a class="header-action-btn header-action-btn--ghost" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>`
      )
      .join("")}</p>`;
  }

  function renderComponents(host, details, openIds) {
    if (!host) return;
    const components = details && details.components ? details.components : null;
    if (!components) {
      host.innerHTML = `<p class="acc-empty">Component status unavailable.</p>`;
      return;
    }
    const placed = new Set(SETTINGS_SECTIONS.flatMap((section) => section.componentIds));
    const leftover = COMPONENT_ORDER.filter((id) => components[id] && !placed.has(id));
    const sink = [];
    host.innerHTML = SETTINGS_SECTIONS.map((section) => {
      const ids = section.componentIds.filter((id) => components[id]);
      if (section.advanced) ids.push(...leftover);
      const cards = ids
        .map((id) =>
          renderComponentCard(id, components[id], details, openIds, {
            hideQueue: !section.advanced,
            sink: section.advanced ? null : sink
          })
        )
        .join("");
      const empty = !cards && section.componentIds.length ? `<p class="acc-empty">Status unavailable.</p>` : "";
      return `<section class="acc-settings-section${section.advanced ? " acc-settings-section--advanced" : ""}" id="${escapeHtml(section.anchor)}">
        <h3 class="acc-settings-section__title">${escapeHtml(section.title)}</h3>
        <p class="acc-note">${escapeHtml(section.lead)}</p>
        ${renderSettingsLinks(section)}
        ${cards}${empty}
        ${section.advanced ? renderQueueInfra(sink) : ""}
      </section>`;
    }).join("");
  }

  function renderFlow(host, details) {
    if (!host) return;
    const stages = Array.isArray(details && details.pipeline) ? details.pipeline : [];
    if (!stages.length) {
      host.innerHTML = `<p class="acc-empty">Pipeline status unavailable.</p>`;
      return;
    }
    host.innerHTML = `<ol class="acc-dep-flow" aria-label="Automation dependency flow">${stages
      .map(
        (stage) => `<li class="acc-dep-flow__step" data-stage="${escapeHtml(stage.id)}">
        <span class="acc-dep-flow__label">${escapeHtml(stage.label)}</span>
        <strong class="acc-state ${stateClass(stage.state)}">${escapeHtml(stage.state)}</strong>
        ${stage.detail ? `<span class="acc-dep-flow__detail">${escapeHtml(stage.detail)}</span>` : ""}
      </li>`
      )
      .join("")}</ol>`;
  }

  function renderAutoPublish(host, details) {
    if (!host) return;
    const ap = details && details.components ? details.components.autoPublish : null;
    if (!ap) return;
    host.innerHTML = `<dl class="acc-comp-dl acc-autopublish-dl">
        <div><dt>Status</dt><dd><strong class="acc-state is-locked">${escapeHtml(ap.status)}</strong></dd></div>
        <div><dt>Current state</dt><dd><strong class="acc-state is-off">${escapeHtml(ap.currentState)}</strong></dd></div>
        <div><dt>Human approval</dt><dd><strong class="acc-state is-ready">${escapeHtml(ap.humanApproval)}</strong></dd></div>
      </dl>
      <p class="acc-autopublish-msg">${escapeHtml(ap.message)}</p>`;
  }

  function renderMeta(host, details) {
    if (!host || !details) return;
    const failed = Object.entries(details.collection || {}).filter(([, v]) => v !== "ok");
    const masterOn = details.masterEnabled === true;
    const enabled = Object.entries(details.flags || {})
      .filter(([key, value]) => value === true && key !== "AUTO_PUBLISH_ENABLED" && key !== "AUTOMATION_MASTER_ENABLED")
      .map(([key]) => key);
    const activeWarning = enabled.length
      ? `Current ON controls: ${enabled.join(", ")}. Turning Automation ON promotes mode to LIVE and may activate them.`
      : "Turning Automation ON promotes mode to LIVE but does not change any component control.";
    const forceWarning = details.masterForceDisabled
      ? `<span class="is-warn">Automation is forced OFF by server environment setting AUTOMATION_FORCE_DISABLE_MASTER.</span>`
      : "";
    const emergencyWarning = details.emergencyStop
      ? `<span class="is-warn">${details.emergencyStopEnvOverride
        ? "Emergency Stop is forced by server environment; remove AUTOMATION_EMERGENCY_STOP there before clearing it."
        : "Emergency Stop is active; clear it from the Automation Control Center overview before turning Automation ON."}</span>`
      : "";
    const corruptWarning = details.controlPlaneSource === "defaults_corrupt_file"
      ? `<span class="is-warn">Saved control state could not be read; safe defaults are shown. Check the control-plane file before enabling anything.</span>`
      : "";
    const masterButton = details.masterForceDisabled || details.emergencyStop
      ? `<button type="button" class="header-action-btn" disabled aria-disabled="true">Automation ON unavailable</button>`
      : `<button type="button" class="header-action-btn ${masterOn ? "header-action-btn--ghost" : "header-action-btn--primary"}"
          data-control-key="masterEnabled" data-control-next="${masterOn ? "false" : "true"}"
          data-control-name="Automation"
          data-control-effect="${escapeHtml(masterOn ? "Stops new automation work; individual component settings remain unchanged." : activeWarning)}">
          Turn Automation ${masterOn ? "OFF" : "ON"}
        </button>`;
    host.innerHTML = `<span class="acc-controls-meta__step">
        <strong>Automation</strong>
      <span>ON/OFF for the whole automation. This is the existing master control. Emergency Stop must be clear. Turning Automation ON requires confirmation and can promote mode to LIVE. It does not publish pages. Auto-Publish stays LOCKED. Gemini processing still waits for Admin YES.</span>
      </span>
      <span>Automation <strong>${masterOn ? "ON" : "OFF"}</strong></span>
      ${masterButton}<a class="header-action-btn header-action-btn--ghost" href="/admin/automation-control-center/advanced#master">Configure Advanced Settings</a>${forceWarning}${emergencyWarning}${corruptWarning}
      <details class="acc-inline-advanced">
        <summary>Technical status</summary>
        <span>Mode <strong>${escapeHtml(details.mode)}</strong></span>
        <span>Master <strong>${masterOn ? "ON" : "OFF"}</strong></span>
        <span>LIVE allowlist <strong>${escapeHtml(details.allowlist?.valid ? `[${details.allowlist.sourceIds.join(", ")}]` : "INVALID")}</strong></span>
        ${failed.length ? `<span class="is-warn">Partial data: ${escapeHtml(failed.map(([k]) => k).join(", "))} unavailable</span>` : ""}
      </details>`;
  }

  window.AccControlsDetail = {
    COMPONENT_ORDER,
    renderComponents,
    renderFlow,
    renderAutoPublish,
    renderMeta,
    formatTime
  };
})();
