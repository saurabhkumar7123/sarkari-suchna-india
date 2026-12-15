(function () {
  const REFRESH_MS = 60000;
  const STATE_LABELS = {
    healthy: "Healthy",
    warning: "Warning",
    critical: "Critical",
    offline: "Offline",
    unknown: "Unknown",
    not_measured: "Not Measured",
    not_available: "Not Available",
    insufficient: "Insufficient Data",
    under_pressure: "Under Pressure",
    idle: "Idle"
  };

  const page = document.getElementById("bhPage");
  if (!page) return;

  const els = {
    refresh: document.getElementById("bhRefreshBtn"),
    meta: document.getElementById("bhMeta"),
    error: document.getElementById("bhError"),
    headline: document.getElementById("bhHeadline"),
    title: document.getElementById("bhHeadlineTitle"),
    summary: document.getElementById("bhHeadlineSummary"),
    sections: document.getElementById("bhSections"),
    env: document.getElementById("bhEnv")
  };

  let timer = null;
  let loading = false;
  let lastData = null;

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function stateLabel(state) {
    return STATE_LABELS[state] || "Unknown";
  }

  function formatTime(value) {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return value ? String(value) : "Not Available";
    return new Date(ms).toLocaleString();
  }

  function displayOf(item) {
    if (!item) return "Not Available";
    if (item.kind === "time" && item.value) return formatTime(item.value);
    return item.display || "Not Available";
  }

  function pill(state) {
    const key = state || "unknown";
    return `<span class="bh-pill bh-state bh-state--${escapeHtml(key)}">${escapeHtml(stateLabel(key))}</span>`;
  }

  function cardHtml(item) {
    if (!item || typeof item !== "object") return "";
    const source = item.source ? `<details><summary>Where this comes from</summary><div>${escapeHtml(item.source)}${item.freshness ? ` · ${escapeHtml(item.freshness)}` : ""}</div></details>` : "";
    return `<article class="bh-card bh-state bh-state--${escapeHtml(item.state || "unknown")}">
      <header><h3>${escapeHtml(item.label)}</h3>${pill(item.state)}</header>
      <strong>${escapeHtml(displayOf(item))}</strong>
      ${item.note ? `<small>${escapeHtml(item.note)}</small>` : ""}
      ${source}
    </article>`;
  }

  function grid(cards) {
    return `<div class="bh-grid">${(Array.isArray(cards) ? cards : []).map(cardHtml).join("")}</div>`;
  }

  function table(columns, rows, empty) {
    if (!rows || !rows.length) return `<p class="bh-empty">${escapeHtml(empty)}</p>`;
    const head = columns.map((col) => `<th>${escapeHtml(col.label)}</th>`).join("");
    const body = rows.map((row) => `<tr>${columns.map((col) => {
      const cell = col.html ? col.html(row) : escapeHtml(col.value(row) || "—");
      return `<td data-label="${escapeHtml(col.label)}">${cell || "—"}</td>`;
    }).join("")}</tr>`).join("");
    return `<div class="bh-table-wrap"><table class="bh-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
  }

  function renderEnvironment(environment) {
    if (!els.env) return;
    const label = environment && typeof environment.label === "string" ? environment.label.trim() : "";
    if (!label) {
      els.env.hidden = true;
      els.env.textContent = "";
      els.env.className = "bh-env";
      els.env.removeAttribute("title");
      return;
    }
    els.env.hidden = false;
    els.env.textContent = label;
    els.env.className = environment.local === true ? "bh-env bh-env--local" : "bh-env bh-env--other";
    els.env.title = environment.nodeEnv ? "NODE_ENV=" + environment.nodeEnv : "Running environment";
  }

  function renderMeasured(section) {
    const groups = Array.isArray(section.groups) ? section.groups : [];
    const sites = section.sites || {};
    const rows = sites.rows;
    const siteTable = rows == null
      ? `<p class="bh-empty">${escapeHtml(sites.intro || "Insufficient Data")}</p>`
      : table(
        [
          { label: "Source ID", value: (row) => row.siteId },
          { label: "Website", value: (row) => row.name },
          { label: "Domain", value: (row) => row.domain },
          { label: "Last check", value: (row) => (row.lastCheckAt ? formatTime(row.lastCheckAt) : "Insufficient Data") },
          { label: "Last duration", value: (row) => row.lastDuration },
          { label: "Average duration", value: (row) => row.averageDuration },
          { label: "P95 duration", value: (row) => row.p95Duration },
          { label: "Status", value: (row) => row.status }
        ],
        rows,
        "No enabled source is configured."
      );
    return `<section class="bh-section" aria-labelledby="bh-measuredCapacity">
      <div><h2 id="bh-measuredCapacity">${escapeHtml(section.title || "Real monitoring performance")}</h2>
      ${section.intro ? `<p>${escapeHtml(section.intro)}</p>` : ""}</div>
      ${groups.map((group) => `<div class="bh-subsection"><h3>${escapeHtml(group.title || "")}</h3>${grid(group.cards)}</div>`).join("")}
      <div class="bh-subsection"><h3>${escapeHtml(sites.title || "Website-wise performance")}</h3>
      ${sites.intro ? `<p>${escapeHtml(sites.intro)}</p>` : ""}${siteTable}</div>
    </section>`;
  }

  function render(data) {
    lastData = data;
    renderEnvironment(data.environment);
    const headline = data.headline || { state: "unknown", title: "Unknown", summary: "Health data was not returned." };
    els.headline.className = `bh-status bh-state bh-state--${headline.state || "unknown"}`;
    els.title.textContent = headline.title || stateLabel(headline.state);
    els.summary.textContent = headline.summary || "";
    const when = data.collectedAt ? formatTime(data.collectedAt) : "Not Available";
    const cacheNote = data.fromCache ? "Cached reading" : "Fresh reading";
    els.meta.textContent = `${cacheNote} · Last updated ${when}. Refresh does not start or stop the bot.`;

    const sections = data.sections || {};
    const order = [
      ["overall", "Overall Bot Health"],
      ["measuredCapacity", "Real Monitoring Performance"],
      ["websites", "Website Monitoring Capacity"],
      ["monitoring", "Monitoring Health"],
      ["worker", "Worker & Queue Health"],
      ["scheduler", "Scheduler Health"],
      ["server", "Server Health"]
    ];
    const html = [];
    function pushSection(label, build) {
      try {
        const piece = build();
        if (piece) html.push(piece);
      } catch (err) {
        html.push(`<section class="bh-section"><h2>${escapeHtml(label)}</h2><p class="bh-empty">This section could not be shown. Other readings on this page are still available.</p></section>`);
      }
    }
    for (const [key, fallbackTitle] of order) {
      const section = sections[key];
      if (!section) continue;
      if (key === "measuredCapacity") {
        pushSection(section.title || fallbackTitle, () => renderMeasured(section));
        continue;
      }
      pushSection(section.title || fallbackTitle, () => `<section class="bh-section" aria-labelledby="bh-${key}">
        <div><h2 id="bh-${key}">${escapeHtml(section.title || fallbackTitle)}</h2>
        ${section.intro ? `<p>${escapeHtml(section.intro)}</p>` : ""}</div>
        ${grid(section.cards)}
      </section>`);
    }
    if (sections.monitoring) {
      pushSection("Recent monitoring activity", () => `<section class="bh-section"><h2>Recent monitoring activity</h2>${table(
        [
          { label: "When", value: (row) => formatTime(row.at) },
          { label: "What happened", value: (row) => row.label },
          { label: "Website", value: (row) => row.website },
          { label: "Address", value: (row) => row.websiteUrl },
          { label: "Detail", value: (row) => row.detail }
        ],
        sections.monitoring.activity,
        "No retained monitoring activity."
      )}</section>`);
    }
    if (sections.problems) {
      pushSection(sections.problems.title || "Problems & Alerts", () => `<section class="bh-section"><div><h2>${escapeHtml(sections.problems.title || "Problems")}</h2>
        ${sections.problems.intro ? `<p>${escapeHtml(sections.problems.intro)}</p>` : ""}</div>${table(
          [
            { label: "Problem", value: (row) => row.name },
            { label: "Severity", value: (row) => stateLabel(row.severity === "offline" ? "offline" : row.severity) },
            { label: "Component", value: (row) => row.component },
            { label: "Website", value: (row) => row.website },
            { label: "First detected", value: (row) => (row.firstDetected ? formatTime(row.firstDetected) : "Not Available") },
            { label: "Last detected", value: (row) => (row.lastDetected ? formatTime(row.lastDetected) : "Not Available") },
            { label: "Message", value: (row) => row.message },
            { label: "What to do", value: (row) => row.action },
            { label: "Open", html: (row) => row.href ? `<a href="${escapeHtml(row.href)}">Open</a>` : "—" }
          ],
          sections.problems.items,
          "No problem was found in this reading."
        )}</section>`);
    }
    if (sections.activity) {
      pushSection(sections.activity.title || "Recent Bot Activity", () => `<section class="bh-section"><div><h2>${escapeHtml(sections.activity.title || "Recent activity")}</h2>
        ${sections.activity.intro ? `<p>${escapeHtml(sections.activity.intro)}</p>` : ""}</div>${table(
          [
            { label: "When", value: (row) => formatTime(row.at) },
            { label: "Event", value: (row) => row.label },
            { label: "Component", value: (row) => row.component },
            { label: "Website", value: (row) => row.website },
            { label: "Detail", value: (row) => row.detail }
          ],
          sections.activity.items,
          "No retained bot activity."
        )}</section>`);
    }
    const links = Array.isArray(data.links) ? data.links : [];
    if (links.length) {
      pushSection("Open a detail page", () => `<section class="bh-section"><h2>Open a detail page</h2><div class="bh-links">${links
        .map((link) => `<a class="header-action-btn" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>`)
        .join("")}</div></section>`);
    }
    els.sections.innerHTML = html.join("");
  }

  function showError(message) {
    els.error.hidden = false;
    els.error.textContent = message;
  }

  function clearError() {
    els.error.hidden = true;
    els.error.textContent = "";
  }

  async function load(fresh) {
    if (loading) return;
    loading = true;
    if (els.refresh) {
      els.refresh.setAttribute("aria-busy", "true");
      els.refresh.textContent = "Refreshing…";
    }
    try {
      if (typeof window.adminSafeFetch !== "function") {
        showError("Authenticated admin fetch is unavailable. Nothing was started or stopped.");
        if (!lastData) {
          els.title.textContent = "Unknown";
          els.summary.textContent = "Required data has not loaded, so this is not marked healthy.";
        }
        return;
      }
      // adminSafeFetch already parses JSON (or returns an error object). It is not a Fetch Response.
      const body = await window.adminSafeFetch(`/api/admin/automation-control-center/bot-health${fresh ? "?fresh=1" : ""}`);
      const failed = !body || typeof body !== "object" || body.__httpError || body.success !== true || !body.data;
      if (failed) {
        const message = (body && (body.message || body.error))
          || (body && body.__httpError
            ? `Bot health could not be loaded (${body.status || "request failed"}). Nothing was started or stopped.`
            : "Bot health could not be loaded. Nothing was started or stopped.");
        showError(message);
        if (!lastData) {
          els.title.textContent = "Unknown";
          els.summary.textContent = message;
        }
        return;
      }
      clearError();
      if (body.data.loadError) showError(body.data.loadError);
      render(body.data);
    } catch (err) {
      showError(err && err.message ? err.message : "Bot health could not be loaded.");
    } finally {
      loading = false;
      if (els.refresh) {
        els.refresh.removeAttribute("aria-busy");
        els.refresh.textContent = "Refresh";
      }
    }
  }

  function schedule() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      load(false);
    }, REFRESH_MS);
  }

  els.refresh?.addEventListener("click", () => load(true));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") load(false);
  });
  schedule();
  load(true);
})();
