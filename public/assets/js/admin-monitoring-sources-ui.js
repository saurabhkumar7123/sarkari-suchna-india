(function () {
  "use strict";

  /**
   * Monitoring Source Manager (/admin/monitoring) presentation helpers.
   * Pure rendering from existing ACC source/verify/run-check payloads — no API calls here.
   * There is intentionally no force-activate, ignore-robots, or skip-host control.
   */

  const CHECK_ORDER = [
    ["urlSyntax", "URL Syntax"],
    ["officialHost", "Source Host"],
    ["privateHost", "Private Host"],
    ["duplicate", "Duplicate"],
    ["robots", "Robots / Policy"],
    ["reachable", "Reachable"],
    ["httpStatus", "HTTP Status"],
    ["redirect", "Redirect"],
    ["selector", "Selector"],
    ["relevantContent", "Relevant Content"]
  ];

  const RUN_CHECK_REASONS = {
    ok: "New items found on the monitored page.",
    no_change: "Monitored content is unchanged since the last check.",
    baseline_established: "First check — baseline recorded for future comparisons.",
    no_relevant_items: "No recruitment/notice items matched on the page.",
    title_too_short: "Content changed, but new item titles were too short to use.",
    selector_miss: "Selector not found on the page.",
    empty_text: "Selector matched but contained no text.",
    robots_denied: "Blocked by robots/policy — page was not fetched.",
    policy_rejection: "Blocked by source policy.",
    policy_blocked: "Blocked by source policy.",
    access_denied: "Source denied access (HTTP 401/403).",
    timeout: "Request timed out.",
    network: "Network error while fetching the page."
  };

  const ROBOTS_DETAILS = {
    robots_allow: "robots.txt allows monitoring this page.",
    robots_not_found: "No robots.txt published (HTTP 404) — monitoring is allowed by default.",
    robots_empty: "robots.txt is empty — no restrictions apply."
  };

  const BLOCKING_CHECK_TEXT = {
    officialHost: "the source-host check (the address is not a public http(s) host)",
    privateHost: "the private-host safety rule",
    duplicate: "the duplicate-URL rule",
    robots: "the robots / source policy"
  };

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function humanizeCode(code) {
    const text = String(code || "").replace(/[_-]+/g, " ").trim();
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
  }

  function formatTime(value) {
    if (value == null || value === "") return "—";
    const time = Date.parse(value);
    if (!Number.isFinite(time)) return String(value);
    try {
      return new Date(time).toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return new Date(time).toISOString();
    }
  }

  function badge(label, tone, title) {
    return `<span class="mon-badge mon-badge--${escapeHtml(tone || "neutral")}"${
      title ? ` title="${escapeHtml(title)}"` : ""
    }>${escapeHtml(label)}</span>`;
  }

  function stateLabel(source) {
    const op = String(source?.operationalState || "").toUpperCase();
    if (source?.enabled) return op && op !== "DRAFT" && op !== "DISABLED" ? op : "ACTIVE";
    if (op === "BLOCKED" || op === "ERROR") return op;
    return "INACTIVE";
  }

  function stateBadge(source) {
    const label = stateLabel(source);
    const tone = label === "ACTIVE" ? "success" : label === "BLOCKED" || label === "ERROR" ? "danger" : "neutral";
    return badge(label, tone, source?.enabled ? "Monitoring is enabled" : "Monitoring is not enabled");
  }

  function gradeTone(grade) {
    const g = String(grade || "").toUpperCase();
    if (g === "GREEN") return "success";
    if (g === "YELLOW") return "warning";
    if (g === "RED" || g === "BLOCKED") return "danger";
    return "neutral";
  }

  function gradeBadge(grade) {
    const g = String(grade || "").toUpperCase() || "—";
    return badge(g, gradeTone(g), "Source quality grade");
  }

  /** Grade shown as secondary info when activation is blocked, so it does not compete with the blocked state. */
  function infoGradeBadge(grade) {
    const g = String(grade || "").toUpperCase() || "—";
    return badge(`Grade ${g}`, "neutral", "Backend quality grade (informational) — activation is still blocked");
  }

  function healthLabel(source) {
    const gov = String(source?.governanceHealthStatus || "").toUpperCase();
    if (gov) return gov;
    return String(source?.healthStatus || "unknown").toUpperCase();
  }

  function healthBadge(source) {
    const label = healthLabel(source);
    const tone =
      label === "HEALTHY"
        ? "success"
        : label === "DEGRADED" || label === "WARNING" || label === "SLOW"
          ? "warning"
          : label === "ERROR" || label === "BLOCKED" || label === "OFFLINE"
            ? "danger"
            : "neutral";
    return badge(label, tone, "Source health");
  }

  function monitoringUrl(source) {
    return String(source?.monitoringUrl || source?.notificationUrl || source?.approvedUrl || "");
  }

  function pollLabel(source) {
    const minutes =
      source?.pollIntervalMinutes != null ? source.pollIntervalMinutes : source?.governance?.pollIntervalMinutes;
    return minutes != null ? `${minutes} min` : "—";
  }

  function failureCount(source) {
    const n = source?.health?.consecutiveFailures ?? source?.failCount ?? 0;
    return Number(n) || 0;
  }

  function classifyCheck(item) {
    if (!item) return "NOT_CHECKED";
    if (/^not checked$/i.test(String(item.detail || "").trim())) return "NOT_CHECKED";
    const status = String(item.status || "").toUpperCase();
    if (status === "PASS") return "PASS";
    if (status === "BLOCKED") return "BLOCKED";
    return "FAIL";
  }

  /** Human-facing check detail; bare machine codes (e.g. robots_not_found) are translated, raw code kept for tooltips. */
  function checkDetail(key, item) {
    const raw = String(item?.detail || "").trim();
    if (!/^[a-z]+(_[a-z]+)+$/.test(raw)) return { text: raw, code: "" };
    if (ROBOTS_DETAILS[raw]) return { text: ROBOTS_DETAILS[raw], code: raw };
    const label = humanizeCode(raw.replace(/^robots_/, ""));
    return { text: key === "robots" ? `robots.txt: ${label.toLowerCase()}.` : `${label}.`, code: raw };
  }

  function failedChecks(report) {
    const checks = report?.checks || {};
    return CHECK_ORDER.filter(([key]) => {
      const cls = classifyCheck(checks[key]);
      return cls === "FAIL" || cls === "BLOCKED";
    }).map(([key, label]) => ({ key, label }));
  }

  function officialHostFailed(report) {
    const cls = classifyCheck(report?.checks?.officialHost);
    return cls === "FAIL" || cls === "BLOCKED";
  }

  function blockedByText(report) {
    const first = failedChecks(report)[0];
    if (!first) return "";
    return BLOCKING_CHECK_TEXT[first.key] || `the ${first.label} check`;
  }

  /** nextEligibleCheck is only set while a retry/backoff hold is active; otherwise the normal poll cycle applies. */
  function nextCheckLabel(source) {
    if (!source) return "—";
    if (source.nextEligibleCheck) return formatTime(source.nextEligibleCheck);
    if (!source.enabled) return "Not scheduled — monitoring disabled";
    const poll = pollLabel(source);
    return poll !== "—" ? `Next scheduler cycle (every ${poll})` : "Next scheduler cycle";
  }

  function dl(rows) {
    return `<dl class="mon-dl">${rows
      .map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${value}</dd></div>`)
      .join("")}</dl>`;
  }

  function urlLink(url) {
    if (!url) return "—";
    return `<a class="mon-url" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>`;
  }

  /* —— Verification —— */

  function verificationSummary(entry, options = {}) {
    const report = entry && entry.report;
    if (!report) {
      return `<div class="mon-verify-summary is-empty">
        <span>${escapeHtml(options.emptyText || "Not verified in this session.")}</span>
      </div>`;
    }
    const scope = entry.scope === "form" ? " · unsaved form values" : "";
    return `<div class="mon-verify-summary">
      <div class="mon-verify-summary__main">
        <span class="mon-verify-summary__label">Last verification</span>
        ${badge(report.safeToActivate ? "SAFE TO ACTIVATE" : "ACTIVATION BLOCKED", report.safeToActivate ? "success" : "danger")}
        ${report.safeToActivate ? gradeBadge(report.qualityGrade) : infoGradeBadge(report.qualityGrade)}
        <span class="mon-verify-summary__time">Verified at ${escapeHtml(formatTime(report.verifiedAt))}${escapeHtml(scope)}</span>
      </div>
      ${
        options.detailsButton === false
          ? ""
          : `<button type="button" class="mon-link-btn" data-mon-open-verify="1">View verification details</button>`
      }
    </div>`;
  }

  function renderVerifyRunning(target) {
    return `<div class="mon-running" role="status" aria-live="polite">
      <span class="mon-spinner" aria-hidden="true"></span>
      <div>
        <strong>Verifying source…</strong>
        <p>Running public-host, private-network, duplicate, robots/policy, redirect, and selector checks on the server.</p>
        ${target ? `<p class="mon-running__url">${escapeHtml(target)}</p>` : ""}
      </div>
    </div>`;
  }

  function renderVerifyError(message) {
    return `<div class="mon-panel mon-panel--danger" role="alert">
      <strong>Verification could not be completed</strong>
      <p>${escapeHtml(message || "Request failed.")}</p>
    </div>`;
  }

  function renderVerifyResult(report) {
    if (!report) return renderVerifyError("No verification report returned.");
    const safe = report.safeToActivate === true;
    const grade = String(report.qualityGrade || (safe ? "GREEN" : "YELLOW")).toUpperCase();
    const checks = report.checks || {};
    const rows = CHECK_ORDER.map(([key, label]) => {
      const cls = classifyCheck(checks[key]);
      const statusText = cls === "NOT_CHECKED" ? "NOT CHECKED" : cls;
      const tone = cls === "PASS" ? "pass" : cls === "NOT_CHECKED" ? "neutral" : "fail";
      const mark = cls === "PASS" ? "✓" : cls === "NOT_CHECKED" ? "–" : "✕";
      const detail =
        cls === "NOT_CHECKED" ? { text: "Skipped — an earlier check stopped verification.", code: "" } : checkDetail(key, checks[key]);
      return `<li class="mon-check mon-check--${tone}" data-check="${escapeHtml(key)}">
        <span class="mon-check__mark" aria-hidden="true">${mark}</span>
        <span class="mon-check__name">${escapeHtml(label)}</span>
        <span class="mon-check__status">${escapeHtml(statusText)}</span>
        <span class="mon-check__detail"${
          detail.code ? ` title="Code: ${escapeHtml(detail.code)}" data-code="${escapeHtml(detail.code)}"` : ""
        }>${escapeHtml(detail.text)}</span>
      </li>`;
    }).join("");
    const reasons = Array.isArray(report.reasons) ? report.reasons.filter(Boolean) : [];
    const blockedBy = safe ? "" : blockedByText(report);
    return `
      <section class="mon-verify-hero ${safe ? "is-safe" : "is-unsafe"}" aria-label="Verification outcome">
        <div class="mon-verify-hero__main">
          <span class="mon-verify-hero__label">Safe to activate</span>
          <strong class="mon-verify-hero__value">${safe ? "YES" : "NO"}</strong>
        </div>
        ${
          safe
            ? ""
            : `<p class="mon-verify-hero__why">Activation is blocked${
                blockedBy ? ` by ${escapeHtml(blockedBy)}` : ""
              }. The source cannot be enabled until this passes.</p>`
        }
        <div class="mon-verify-hero__meta">
          ${
            safe
              ? `<span>Quality ${gradeBadge(grade)}</span>`
              : `<span>Status ${badge("ACTIVATION BLOCKED", "danger")}</span><span class="mon-muted">${infoGradeBadge(grade)}</span>`
          }
          <span>Verified at <strong>${escapeHtml(formatTime(report.verifiedAt))}</strong></span>
          ${report.httpStatus != null ? `<span>HTTP <strong>${escapeHtml(report.httpStatus)}</strong></span>` : ""}
        </div>
        <p class="mon-verify-hero__url">${urlLink(report.exactUrl)}</p>
      </section>
      ${
        reasons.length
          ? `<section class="mon-panel mon-panel--danger mon-block-reasons" role="alert">
              <strong>BLOCKED</strong>
              <ul>${reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
            </section>`
          : ""
      }
      <section aria-label="Verification checks">
        <h4 class="mon-section-title">Checks</h4>
        <ul class="mon-checklist">${rows}</ul>
      </section>
      ${
        report.preview
          ? `<details class="mon-preview"><summary>Extracted preview</summary><p>${escapeHtml(report.preview)}</p></details>`
          : ""
      }
      <p class="mon-safety-note">No force-activate / ignore-robots control. ${
        safe
          ? "Enabling re-runs these checks on the server."
          : "Source stays inactive — refine the exact page URL or selector and verify again."
      }</p>`;
  }

  function verifyToast(report) {
    if (report && report.safeToActivate) {
      return { variant: "success", message: "Source verified successfully — GREEN, safe to activate." };
    }
    const reason = (report?.reasons && report.reasons[0]) || report?.message || "Verification failed.";
    return { variant: "warning", message: `Activation blocked — not safe to activate. ${reason}` };
  }

  /* —— View (read-only) —— */

  function renderSourceView(source, context = {}) {
    if (!source) return `<p class="mon-muted">Source not found.</p>`;
    const url = monitoringUrl(source);
    const failures = failureCount(source);
    const lastCheck = context.lastCheck;
    const lastError = source.lastError || source.health?.lastError || "";
    return `
      <div class="mon-status-strip">
        <div><span>State</span>${stateBadge(source)}</div>
        <div><span>Grade</span>${gradeBadge(source.qualityGrade)}</div>
        <div><span>Health</span>${healthBadge(source)}</div>
        <div><span>Failures</span><strong class="${failures > 0 ? "is-danger" : ""}">${escapeHtml(failures)}</strong></div>
      </div>
      <div class="mon-view-grid">
        <section class="mon-card-section">
          <h4 class="mon-section-title">Source identity</h4>
          ${dl([
            ["Organization", escapeHtml(source.name || "—")],
            ["Monitoring URL", urlLink(url)],
            ["Purpose", escapeHtml(source.purposeLabel || source.purpose || "—")],
            ["Source classification", escapeHtml((source.sourceClass && source.sourceClass.label) || "—")],
            ["Source host", escapeHtml(source.officialHost || source.officialDomain || "—")]
          ])}
        </section>
        <section class="mon-card-section">
          <h4 class="mon-section-title">Monitoring configuration</h4>
          ${dl([
            ["CSS selector", source.selector ? `<code>${escapeHtml(source.selector)}</code>` : "—"],
            ["Poll interval", escapeHtml(pollLabel(source))],
            ["Priority", escapeHtml(source.priority || "P1")],
            ["Next check", escapeHtml(nextCheckLabel(source))],
            ["Last detected change", escapeHtml(formatTime(source.lastDetectedChange))]
          ])}
        </section>
        <section class="mon-card-section">
          <h4 class="mon-section-title">Latest verification</h4>
          ${verificationSummary(context.verification, {
            emptyText: "Not verified in this session. Use Verify to run all safety checks."
          })}
        </section>
        <section class="mon-card-section">
          <h4 class="mon-section-title">Latest check</h4>
          ${
            lastCheck
              ? checkSummaryLine(lastCheck)
              : dl([
                  ["Checked at", escapeHtml(formatTime(source.lastCheckedAt || source.lastVisit))],
                  ["Selector status", escapeHtml(humanizeCode(source.selectorStatus || source.health?.selectorStatus) || "—")],
                  ["Last error", lastError ? `<span class="is-danger">${escapeHtml(lastError)}</span>` : "None"]
                ])
          }
        </section>
      </div>
      <p class="mon-safety-note">Public-host, private-network, duplicate, robots/policy, and redirect checks are fail-closed on Verify and Enable. There is no bypass control. A saved source is not monitored until verification passes and an administrator grants permission.</p>`;
  }

  /* —— Run Check —— */

  function classifyRunCheck(outcome) {
    if (!outcome || outcome.error) return "FAILED";
    const r = outcome.data?.result || {};
    if (r.policySkip) return "BLOCKED";
    if (r.invalid) return "FAILED";
    if (r.establishBaseline) return "BASELINE";
    if (r.changed) return "CHANGED";
    return "NO_CHANGE";
  }

  const RUN_CHECK_HEADLINES = {
    FAILED: { title: "CHECK FAILED", tone: "danger" },
    BLOCKED: { title: "CHECK BLOCKED BY POLICY", tone: "danger" },
    BASELINE: { title: "CHECK COMPLETED — BASELINE RECORDED", tone: "info" },
    CHANGED: { title: "CHANGE DETECTED", tone: "warning" },
    NO_CHANGE: { title: "NO CHANGE DETECTED", tone: "success" }
  };

  function runCheckReasonText(outcome) {
    if (outcome?.error) return String(outcome.error);
    const reason = outcome?.data?.result?.reason;
    return RUN_CHECK_REASONS[reason] || humanizeCode(reason) || "Check finished.";
  }

  function checkSummaryLine(outcome) {
    const kind = classifyRunCheck(outcome);
    const head = RUN_CHECK_HEADLINES[kind];
    return `<div class="mon-check-summary">
      ${badge(head.title, head.tone)}
      <span>${escapeHtml(runCheckReasonText(outcome))}</span>
      <small>${escapeHtml(formatTime(outcome.checkedAt))}</small>
    </div>`;
  }

  function renderCheckRunning(source) {
    return `<div class="mon-running" role="status" aria-live="polite">
      <span class="mon-spinner" aria-hidden="true"></span>
      <div>
        <strong>Running check…</strong>
        <p>Fetching the exact configured URL once (GET only). This can take a few seconds.</p>
        ${monitoringUrl(source) ? `<p class="mon-running__url">${escapeHtml(monitoringUrl(source))}</p>` : ""}
      </div>
    </div>`;
  }

  function renderCheckResult(outcome) {
    const kind = classifyRunCheck(outcome);
    const head = RUN_CHECK_HEADLINES[kind];
    const r = outcome?.data?.result || {};
    const source = outcome?.source || null;
    const http = r.httpStatus != null ? String(r.httpStatus) : "—";
    let reachable = "Unknown";
    if (r.httpStatus != null) reachable = r.httpStatus >= 200 && r.httpStatus < 400 ? "Yes" : "No";
    else if (!outcome?.error && !r.invalid && !r.policySkip) reachable = "Yes";
    else if (r.reason === "network" || r.reason === "timeout") reachable = "No";
    let selectorResult = "Matched";
    if (outcome?.error) selectorResult = "Not evaluated";
    else if (r.reason === "selector_miss") selectorResult = "Not found";
    else if (r.reason === "empty_text") selectorResult = "Matched, empty";
    else if (r.invalid || r.policySkip) selectorResult = "Not evaluated";
    let relevant = "Not evaluated by Run Check";
    if (r.reason === "no_relevant_items") relevant = "None found";
    else if (r.reason === "ok") relevant = "New relevant items";
    let changeText = "No change";
    if (kind === "CHANGED") changeText = "Change detected";
    else if (kind === "BASELINE") changeText = "Baseline recorded (first check)";
    else if (kind === "FAILED" || kind === "BLOCKED") changeText = "Not determined";
    const failed = kind === "FAILED" || kind === "BLOCKED";
    const headline = runCheckReasonText(outcome);
    const errorText = failed ? headline : source?.lastError || "None";
    const rows = [
      ["Checked at", escapeHtml(formatTime(source?.lastCheckedAt || outcome?.checkedAt))],
      ["HTTP status", escapeHtml(http)],
      ["Reachable", escapeHtml(reachable)],
      ["Selector result", escapeHtml(selectorResult)],
      ["Relevant content", escapeHtml(relevant)],
      ["Change", escapeHtml(changeText)],
      ["Failure count", escapeHtml(source ? failureCount(source) : "—")],
      ["Next check", escapeHtml(nextCheckLabel(source))]
    ];
    if (errorText !== headline) {
      rows.push(["Error", errorText && errorText !== "None" ? `<span class="is-danger">${escapeHtml(errorText)}</span>` : "None"]);
    }
    return `
      <section class="mon-result-head mon-result-head--${head.tone}" role="status">
        <strong>${escapeHtml(head.title)}</strong>
        <span>${escapeHtml(headline)}</span>
      </section>
      ${dl(rows)}
      ${
        kind === "CHANGED"
          ? `<p class="mon-safety-note">A change was detected on the official page. Nothing was published — detected changes never auto-publish.</p>`
          : ""
      }`;
  }

  function runCheckToast(outcome) {
    const kind = classifyRunCheck(outcome);
    const reason = runCheckReasonText(outcome);
    if (kind === "FAILED") return { variant: "error", message: `Source check failed — ${reason}` };
    if (kind === "BLOCKED") return { variant: "error", message: `Source check blocked — ${reason}` };
    if (kind === "CHANGED") return { variant: "warning", message: "Source check completed — change detected (not published)." };
    if (kind === "BASELINE") return { variant: "info", message: "Source check completed — baseline recorded." };
    return { variant: "success", message: "Source check completed — no change detected." };
  }

  /* —— Enable / Disable confirmation —— */

  function renderStateConfirm(source, enable, verification) {
    const report = verification && verification.report;
    let verifyText = "Not verified in this session.";
    if (report) {
      const grade = String(report.qualityGrade || "").toUpperCase() || "—";
      verifyText = report.safeToActivate
        ? `${grade} · safe to activate · ${formatTime(report.verifiedAt)}`
        : `Activation blocked · not safe to activate (grade ${grade}) · ${formatTime(report.verifiedAt)}`;
    }
    return `
      ${dl([
        ["Source", escapeHtml(`${source.name || "—"} (#${source.id})`)],
        ["URL", urlLink(monitoringUrl(source))],
        ["Current state", stateBadge(source)],
        ["Verification", escapeHtml(verifyText)]
      ])}
      <p class="mon-safety-note">${
        enable
          ? "The server re-runs public-host, robots/policy, redirect, and selector checks before enabling. If any check fails, the source stays inactive — there is no override."
          : "The scheduler stops checking this URL. The source configuration is kept and can be enabled again after verification."
      }</p>`;
  }

  function renderDeleteConfirm(source) {
    return `
      ${dl([
        ["Source", escapeHtml(`${source.name || "—"} (#${source.id})`)],
        ["URL", urlLink(monitoringUrl(source))],
        ["Current state", stateBadge(source)]
      ])}
      <div class="mon-panel mon-panel--danger">
        <strong>Permanent action</strong>
        <p>This removes the source configuration. It cannot be undone. To pause monitoring instead, use Disable.</p>
      </div>`;
  }

  function renderStateError(mode, message, blocked) {
    const titles = {
      enable: blocked ? "Cannot enable this source." : "Monitoring could not be enabled.",
      disable: "Monitoring could not be disabled.",
      delete: "Source could not be deleted."
    };
    const title = titles[mode] || titles.enable;
    return `<div class="mon-panel mon-panel--danger" role="alert">
      <strong>${escapeHtml(title)}</strong>
      <p><span class="mon-muted">Reason:</span> ${escapeHtml(message || "Request failed.")}</p>
      ${
        mode === "enable" && blocked
          ? `<p class="mon-muted">Safety validation blocked activation. The source remains inactive. Edit the URL or selector, then verify again.</p>`
          : ""
      }
    </div>`;
  }

  /* —— Toasts (top layer so they stay visible above modal dialogs) —— */

  const TOAST_LABELS = { success: "Success", info: "Info", warning: "Warning", error: "Error" };

  function ensureToastHost() {
    let host = document.getElementById("monToastHost");
    if (host) return host;
    host = document.createElement("div");
    host.id = "monToastHost";
    host.className = "mon-toast-host";
    if ("popover" in host) host.setAttribute("popover", "manual");
    document.body.appendChild(host);
    return host;
  }

  function raiseToastHost(host) {
    if (typeof host.showPopover !== "function") return;
    try {
      if (host.matches(":popover-open")) host.hidePopover();
      host.showPopover();
    } catch {
      /* non-top-layer fallback: fixed positioning still applies */
    }
  }

  /** On narrow screens toasts sit at the top; open dialogs shrink by this amount so their footer stays reachable. */
  function syncToastSpace(host) {
    const root = document.documentElement;
    const narrow = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 760px)").matches;
    const space = narrow && host.children.length ? Math.ceil(host.getBoundingClientRect().height) + 8 : 0;
    root.style.setProperty("--mon-toast-space", `${space}px`);
  }

  function showToast(variant, message) {
    const kind = TOAST_LABELS[variant] ? variant : "info";
    const host = ensureToastHost();
    const el = document.createElement("div");
    el.className = `mon-toast mon-toast--${kind}`;
    el.setAttribute("role", kind === "error" || kind === "warning" ? "alert" : "status");
    el.innerHTML = `<span class="mon-toast__label">${escapeHtml(TOAST_LABELS[kind])}</span>
      <span class="mon-toast__msg">${escapeHtml(message)}</span>
      <button type="button" class="mon-toast__close" aria-label="Dismiss">×</button>`;
    const remove = () => {
      el.remove();
      syncToastSpace(host);
      if (!host.children.length && typeof host.hidePopover === "function") {
        try {
          host.hidePopover();
        } catch {
          /* already hidden */
        }
      }
    };
    el.querySelector(".mon-toast__close").addEventListener("click", remove);
    host.appendChild(el);
    raiseToastHost(host);
    syncToastSpace(host);
    setTimeout(remove, kind === "error" || kind === "warning" ? 8000 : 4500);
    return el;
  }

  window.MonSourceUI = {
    CHECK_ORDER,
    escapeHtml,
    formatTime,
    badge,
    stateLabel,
    stateBadge,
    gradeBadge,
    healthBadge,
    healthLabel,
    monitoringUrl,
    pollLabel,
    failureCount,
    classifyCheck,
    checkDetail,
    failedChecks,
    officialHostFailed,
    nextCheckLabel,
    verificationSummary,
    renderVerifyRunning,
    renderVerifyError,
    renderVerifyResult,
    verifyToast,
    renderSourceView,
    classifyRunCheck,
    renderCheckRunning,
    renderCheckResult,
    runCheckToast,
    renderStateConfirm,
    renderDeleteConfirm,
    renderStateError,
    showToast,
    raiseToastHost
  };
})();
