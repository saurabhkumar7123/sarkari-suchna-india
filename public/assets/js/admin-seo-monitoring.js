/**
 * Admin SEO Monitoring. Read-only except explicit Refresh / Sync actions.
 * Connection, indexing and sitemap status come only from stored API snapshots.
 */
(function () {
  "use strict";

  const byId = (id) => document.getElementById(id);
  const escapeHtml = (value) =>
    String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const CATEGORY_LABELS = {
    indexed: "Indexed",
    discovered_not_indexed: "Discovered – currently not indexed",
    crawled_not_indexed: "Crawled – currently not indexed",
    excluded_noindex: "Excluded by noindex",
    duplicate_canonical: "Duplicate / canonical issue",
    redirect: "Redirect issue",
    not_found: "Not found",
    unknown_not_inspected: "Unknown / not inspected",
    unavailable: "Unavailable"
  };

  function message(text, isError) {
    const el = byId("seoMonitorMessage");
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || "";
    el.classList.toggle("is-error", Boolean(isError));
  }

  async function api(url, options) {
    const opts = { ...(options || {}) };
    if (opts.body && typeof opts.body !== "string") {
      opts.headers = { ...(opts.headers || {}), "Content-Type": "application/json" };
      opts.body = JSON.stringify(opts.body);
    }
    const response =
      typeof window.fetchAdminWithCsrf === "function"
        ? await window.fetchAdminWithCsrf(url, opts)
        : await fetch(url, { credentials: "include", ...opts });
    if (response.status === 401) {
      window.location.href = "/login?reason=expired";
      throw new Error("Admin session expired");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.success === false) {
      throw new Error(data.message || "Request failed");
    }
    return data.data;
  }

  function kpi(label, value) {
    return `<div class="seo-kpi"><strong>${escapeHtml(value)}</strong><span>${escapeHtml(label)}</span></div>`;
  }

  function when(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  }

  function eventItems(rows) {
    if (!rows || !rows.length) return "<li>None recorded yet.</li>";
    return rows
      .map((row) => `<li>${escapeHtml(row.slug || row.url || "URL")} · ${escapeHtml(when(row.created_at))}</li>`)
      .join("");
  }

  function indexedLabel(row) {
    if (row.google_indexed === 1 || row.google_indexed === true) return "Confirmed by URL Inspection";
    if (row.inspection_status === "inspected") return "Not confirmed";
    return "Not inspected";
  }

  function metricValue(value, suffix) {
    if (value == null || value === "") return "—";
    return `${value}${suffix || ""}`;
  }

  function statusClass(state) {
    if (state === "Connected") return "is-connected";
    if (state === "Error") return "is-error";
    return "is-disconnected";
  }

  function renderIntegrationCards(data) {
    const gscHost = byId("seoMonitorGscConnection");
    const ga4Host = byId("seoMonitorGa4Connection");
    const gsc = data.searchConsole || {};
    const ga4 = data.ga4 || {};
    const gscState = gsc.connectionState || gsc.connectionLabel || "Not Connected";
    const ga4State = ga4.connectionState || ga4.connectionLabel || "Not Connected";
    if (gscHost) {
      gscHost.innerHTML = `
        <h3>Google Search Console</h3>
        <div class="seo-status-pill ${statusClass(gscState)}">${escapeHtml(gscState)}</div>
        <div>OAuth client: ${gsc.configured ? "Configured" : "Not configured"}</div>
        <div>Google account: ${escapeHtml(gsc.googleAccount || (gsc.oauthConnected ? "Connected" : "Not connected"))}</div>
        <div>Property: ${escapeHtml(gsc.siteUrl || "https://www.sarkarisuchnaindia.com/")}</div>
        ${gsc.accessError || gsc.lastRefreshError || gsc.readError ? `<div>Error: ${escapeHtml(gsc.accessError || gsc.lastRefreshError || gsc.readError)}</div>` : ""}
      `;
    }
    if (ga4Host) {
      ga4Host.innerHTML = `
        <h3>Google Analytics 4</h3>
        <div class="seo-status-pill ${statusClass(ga4State)}">${escapeHtml(ga4State)}</div>
        <div>Property ID: ${escapeHtml(ga4.propertyId || "538207871")}</div>
        <div>Measurement ID: ${escapeHtml(ga4.measurementId || "G-BP0FYV1KDE")}</div>
        <div>Service account: ${escapeHtml(ga4.clientEmail || "Not configured")}</div>
        ${ga4.connectionState === "Connected" ? "" : ga4.accessError || ga4.readError ? `<div>Error: ${escapeHtml(ga4.accessError || ga4.readError)}</div>` : ""}
        ${ga4.historicalError ? `<div>Historical GA4 error: ${escapeHtml(ga4.historicalError)}</div>` : ""}
      `;
    }
  }

  function renderGa4(data) {
    const statusHost = byId("seoMonitorGa4Status");
    const host = byId("seoMonitorGa4");
    const ga4 = data.ga4 || {};
    const lastSuccess = data.lastSuccessfulGa4Sync || {};
    const lastFailed = data.lastFailedGa4Sync || {};
    const lastSync = data.lastGa4Sync || {};
    if (statusHost) {
      statusHost.innerHTML = `
        <div>GA4 property ID: ${escapeHtml(ga4.propertyId || "not set")}</div>
        <div>Measurement ID: ${escapeHtml(ga4.measurementId || "G-BP0FYV1KDE")} · tracking snippet unchanged</div>
        <div>Authentication: ${escapeHtml(ga4.authMethod || "not_configured")} · browser login does not grant API access</div>
        <div>Service account: ${escapeHtml(ga4.clientEmail || "not configured")}</div>
        <div>API connection: ${escapeHtml(ga4.connectionState || ga4.connectionLabel || "Not Connected")}</div>
        <div>Last GA4 sync attempt: ${lastSync.at ? escapeHtml(when(lastSync.at)) : "—"}</div>
        <div>Last successful GA4 sync: ${lastSuccess.at ? escapeHtml(when(lastSuccess.at)) : "None recorded"}</div>
        <div>Last failed GA4 sync: ${lastFailed.at ? escapeHtml(when(lastFailed.at)) : "None recorded"}</div>
        ${lastFailed.error ? `<div>Historical GA4 error: ${escapeHtml(lastFailed.error)}</div>` : ""}
        ${ga4.connectionState !== "Connected" && ga4.accessError ? `<div>GA4 access error: ${escapeHtml(ga4.accessError)}</div>` : ""}
        ${ga4.missing && ga4.missing.length ? `<div>Missing GA4 configuration: ${escapeHtml(ga4.missing.join(", "))}</div>` : ""}
      `;
    }
    if (!host) return;
    const perf = data.ga4Performance || {};
    if (!perf.measured) {
      host.innerHTML = `<p>${escapeHtml(
        perf.error || "GA4 has not returned analytics data. Connection is not assumed from browser login."
      )}</p>`;
      return;
    }
    const metrics = perf.metrics || {};
    const range = perf.range ? `${perf.range.startDate} to ${perf.range.endDate}` : "";
    host.innerHTML = `
      <p class="seo-muted">${escapeHtml(perf.propertyId || ga4.propertyId || "")}${range ? ` · ${escapeHtml(range)}` : ""}</p>
      <div class="seo-metric-row">
        <div class="seo-metric"><span>Visitors</span><strong>${escapeHtml(metricValue(metrics.visitors))}</strong></div>
        <div class="seo-metric"><span>Sessions</span><strong>${escapeHtml(metricValue(metrics.sessions))}</strong></div>
        <div class="seo-metric"><span>Page views</span><strong>${escapeHtml(metricValue(metrics.pageViews))}</strong></div>
      </div>
      <div class="seo-table-wrap"><table class="seo-table"><thead><tr><th>Top page</th><th>Page views</th><th>Visitors</th></tr></thead><tbody>
        ${(perf.pages || [])
          .map(
            (row) => `<tr>
              <td>${escapeHtml(row.pagePath)}</td>
              <td>${escapeHtml(metricValue(row.pageViews))}</td>
              <td>${escapeHtml(metricValue(row.visitors))}</td>
            </tr>`
          )
          .join("") || `<tr><td colspan="3">GA4 returned no page rows for this range.</td></tr>`}
      </tbody></table></div>
      <div class="seo-table-wrap"><table class="seo-table"><thead><tr><th>Traffic source</th><th>Sessions</th><th>Visitors</th></tr></thead><tbody>
        ${(perf.sources || [])
          .map(
            (row) => `<tr>
              <td>${escapeHtml(row.channel)}</td>
              <td>${escapeHtml(metricValue(row.sessions))}</td>
              <td>${escapeHtml(metricValue(row.visitors))}</td>
            </tr>`
          )
          .join("") || `<tr><td colspan="3">GA4 returned no traffic-source rows for this range.</td></tr>`}
      </tbody></table></div>`;
  }

  function ctrLabel(value) {
    if (value == null || value === "") return "—";
    return `${(Number(value) * 100).toFixed(1)}%`;
  }

  function positionLabel(value) {
    if (value == null || value === "") return "—";
    return Number(value).toFixed(1);
  }

  function metricRows(rows, key, emptyText) {
    return (rows || [])
      .map(
        (row) => `<tr>
          <td>${escapeHtml(row[key])}</td>
          <td>${escapeHtml(metricValue(row.clicks))}</td>
          <td>${escapeHtml(metricValue(row.impressions))}</td>
          <td>${escapeHtml(ctrLabel(row.ctr))}</td>
          <td>${escapeHtml(positionLabel(row.position))}</td>
        </tr>`
      )
      .join("") || `<tr><td colspan="5">${escapeHtml(emptyText)}</td></tr>`;
  }

  function dailyChart(rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return `<p class="seo-muted">Search Console returned no daily rows for this range.</p>`;
    const max = Math.max(...list.map((row) => Number(row.clicks) || 0), 1);
    return `<div class="seo-daily-chart" role="img" aria-label="Daily Search Console clicks">${list
      .map((row) => {
        const height = Math.max(2, Math.round(((Number(row.clicks) || 0) / max) * 110));
        return `<span title="${escapeHtml(row.date)}: ${escapeHtml(metricValue(row.clicks))} clicks" style="height:${height}px"></span>`;
      })
      .join("")}</div>`;
  }

  function renderPerformance(data, livePerf) {
    const statusHost = byId("seoMonitorGscStatus");
    const host = byId("seoMonitorPerformance");
    const gsc = data.searchConsole || {};
    const lastSuccess = data.lastSuccessfulGoogleSync || {};
    const lastFailed = data.lastFailedGoogleSync || {};
    const connectBtn = byId("seoMonitorGscConnectBtn");
    const disconnectBtn = byId("seoMonitorGscDisconnectBtn");
    if (connectBtn) connectBtn.hidden = Boolean(gsc.oauthConnected);
    if (disconnectBtn) disconnectBtn.hidden = !gsc.oauthConnected;
    if (statusHost) {
      statusHost.innerHTML = `
        <div>Search Console connection: ${escapeHtml(gsc.connectionState || gsc.connectionLabel || "Not Connected")}</div>
        <div>OAuth connected: ${gsc.oauthConnected ? "Yes" : "No"}</div>
        <div>Connected Google account: ${escapeHtml(gsc.googleAccount || (gsc.oauthConnected ? "Connected; Google did not return an account email for the granted scope" : "Not connected"))}</div>
        <div>Verified property: ${escapeHtml(gsc.siteUrl || "https://www.sarkarisuchnaindia.com/")}</div>
        <div>Last successful synchronization: ${lastSuccess.at ? escapeHtml(when(lastSuccess.at)) : "None recorded"}</div>
        <div>Last failed Search Console sync: ${lastFailed.at ? escapeHtml(when(lastFailed.at)) : "None recorded"}</div>
        ${lastFailed.error ? `<div>Last Search Console error: ${escapeHtml(lastFailed.error)}</div>` : ""}
        ${gsc.accessError ? `<div>API connection or permission error: ${escapeHtml(gsc.accessError)}</div>` : ""}
        ${gsc.lastRefreshError ? `<div>Token refresh error: ${escapeHtml(gsc.lastRefreshError)}</div>` : ""}
      `;
    }
    if (!host) return;
    const perf = livePerf || data.searchConsolePerformance || {};
    if (!perf.measured) {
      host.innerHTML = `<p>${escapeHtml(
        perf.error || "Search Console has not returned performance data. Connection is not assumed from browser login."
      )}</p>`;
      return;
    }
    const metrics = perf.metrics || {};
    const range = perf.range ? `${perf.range.startDate} to ${perf.range.endDate}` : "";
    const emptyNote = perf.empty || (metrics && metrics.empty)
      ? `<p class="seo-muted">Search Console returned no rows for this range. Totals below are measured empty results, not unavailable data.</p>`
      : "";
    host.innerHTML = `
      <p class="seo-muted">${escapeHtml(perf.siteUrl || "")}${range ? ` · ${escapeHtml(range)}` : ""}${
        perf.fromCache ? " · cached" : ""
      }</p>
      ${emptyNote}
      <div class="seo-metric-row">
        <div class="seo-metric"><span>Clicks</span><strong>${escapeHtml(metricValue(metrics.clicks))}</strong></div>
        <div class="seo-metric"><span>Impressions</span><strong>${escapeHtml(metricValue(metrics.impressions))}</strong></div>
        <div class="seo-metric"><span>CTR</span><strong>${escapeHtml(ctrLabel(metrics.ctr))}</strong></div>
        <div class="seo-metric"><span>Average position</span><strong>${escapeHtml(positionLabel(metrics.position))}</strong></div>
      </div>
      <h3>Daily search performance</h3>
      ${dailyChart(perf.daily)}
      <div class="seo-table-wrap"><table class="seo-table"><thead><tr><th>Query</th><th>Clicks</th><th>Impressions</th><th>CTR</th><th>Position</th></tr></thead><tbody>
        ${metricRows(perf.queries, "query", "Search Console returned no query rows for this range.")}
      </tbody></table></div>
      <div class="seo-table-wrap"><table class="seo-table"><thead><tr><th>Page</th><th>Clicks</th><th>Impressions</th><th>CTR</th><th>Position</th></tr></thead><tbody>
        ${metricRows(perf.pages, "page", "Search Console returned no page rows for this range.")}
      </tbody></table></div>
      <div class="seo-table-wrap"><table class="seo-table"><thead><tr><th>Device</th><th>Clicks</th><th>Impressions</th><th>CTR</th><th>Position</th></tr></thead><tbody>
        ${metricRows(perf.devices, "device", "Search Console returned no device rows for this range.")}
      </tbody></table></div>
      <div class="seo-table-wrap"><table class="seo-table"><thead><tr><th>Country</th><th>Clicks</th><th>Impressions</th><th>CTR</th><th>Position</th></tr></thead><tbody>
        ${metricRows(perf.countries, "country", "Search Console returned no country rows for this range.")}
      </tbody></table></div>`;
  }

  function renderSitemaps(data) {
    const host = byId("seoMonitorSitemaps");
    if (!host) return;
    const listed = data.googleSitemaps || {};
    const submission = data.sitemapSubmission || {};
    const rows = Array.isArray(listed.sitemaps) ? listed.sitemaps : [];
    const summary = `<p>Sitemap registered with Google: ${
      submission.submitted ? "Yes, listed by Search Console" : "Not yet listed for this property"
    }${submission.sitemapUrl ? ` · ${escapeHtml(submission.sitemapUrl)}` : ""}${
      submission.lastSubmitted || submission.at ? ` · last submitted ${escapeHtml(when(submission.lastSubmitted || submission.at))}` : ""
    }${submission.lastDownloaded ? ` · last downloaded ${escapeHtml(when(submission.lastDownloaded))}` : ""}</p>`;
    if (listed.error) {
      host.innerHTML = `${summary}<p>${escapeHtml(listed.error)}</p>`;
      return;
    }
    if (!rows.length) {
      host.innerHTML = `${summary}<p>Search Console has not returned a sitemap list for this property yet.</p>`;
      return;
    }
    host.innerHTML = `${summary}<div class="seo-table-wrap"><table class="seo-table"><thead><tr><th>Sitemap</th><th>Last submitted</th><th>Last downloaded</th><th>Pending</th><th>Errors</th><th>Warnings</th></tr></thead><tbody>
      ${rows
        .map(
          (row) => `<tr>
            <td>${escapeHtml(row.path || row.feedpath || "")}</td>
            <td>${escapeHtml(when(row.lastSubmitted))}</td>
            <td>${escapeHtml(when(row.lastDownloaded))}</td>
            <td>${row.isPending ? "Yes" : "No"}</td>
            <td>${escapeHtml(row.errors == null ? "—" : row.errors)}</td>
            <td>${escapeHtml(row.warnings == null ? "—" : row.warnings)}</td>
          </tr>`
        )
        .join("")}
    </tbody></table></div>`;
  }

  function renderLogs(rows) {
    const tbody = byId("seoMonitorApiLogs") && byId("seoMonitorApiLogs").querySelector("tbody");
    if (!tbody) return;
    tbody.innerHTML = rows && rows.length
      ? rows
          .map(
            (row) => `<tr>
              <td>${escapeHtml(when(row.created_at))}</td>
              <td>${escapeHtml(row.api_name || "—")}</td>
              <td>${escapeHtml(row.operation || "—")}</td>
              <td>${escapeHtml(row.http_status == null ? "—" : row.http_status)}</td>
              <td>${row.ok ? "OK" : "Error"}</td>
              <td>${escapeHtml(row.error_message || "—")}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="6">No Google API log rows stored yet.</td></tr>`;
  }

  function render(data, livePerf) {
    const totals = data.totals || {};
    const gsc = data.searchConsole || {};
    const ga4 = data.ga4 || {};
    const lastSuccess = data.lastSuccessfulGoogleSync || {};
    byId("seoMonitorKpis").innerHTML = [
      kpi("Public indexable pages", totals.publicIndexablePages ?? "—"),
      kpi("Sitemap URLs", totals.sitemapUrls ?? "—"),
      kpi("GA4", ga4.connectionState || ga4.connectionLabel || "Not Connected"),
      kpi("Search Console", gsc.connectionState || gsc.connectionLabel || "Not Connected"),
      kpi("Last sitemap generation", data.lastSitemapGeneration && data.lastSitemapGeneration.at ? when(data.lastSitemapGeneration.at) : "—"),
      kpi("Last successful Google sync", lastSuccess.at ? when(lastSuccess.at) : "—"),
      kpi("Last monitoring update", data.lastMonitoringUpdate && data.lastMonitoringUpdate.at ? when(data.lastMonitoringUpdate.at) : "—")
    ].join("");

    const submission = data.sitemapSubmission || {};
    byId("seoMonitorStatus").innerHTML = `
      <div>Search Console property: ${escapeHtml(gsc.siteUrl || "not set")}</div>
      <div>Property type: ${escapeHtml(gsc.propertyTypeLabel || "Not set")}</div>
      <div>Authentication: ${escapeHtml(gsc.authMethod || "not_configured")} · OAuth 2.0 · browser login does not grant API access</div>
      <div>Connected Google account: ${escapeHtml(gsc.googleAccount || (gsc.oauthConnected ? "Connected; Google did not return an account email for the granted scope" : "not connected"))}</div>
      <div>API connection: ${escapeHtml(gsc.connectionState || gsc.connectionLabel || "Not Connected")}</div>
      <div>Property permission: ${escapeHtml(gsc.permissionLabel || "Unknown until Search Console returns it")}</div>
      <div>Sitemap feed: ${escapeHtml(gsc.sitemapFeedUrl || "https://www.sarkarisuchnaindia.com/sitemap.xml")}</div>
      <div>Sitemap registered with Google: ${submission.submitted ? "Yes, listed by Search Console" : "Not yet listed for this property"}</div>
      <div>Sitemap last downloaded: ${submission.lastDownloaded ? escapeHtml(when(submission.lastDownloaded)) : "—"}</div>
      <div>Sitemap submission ready: No. This OAuth integration requests read-only Search Console access.</div>
      <div>URL Inspection ready: ${gsc.urlInspectionReady ? "Yes, Full or Owner permission returned" : "No, waiting for Full or Owner permission"}</div>
      <div>Last Google API attempt: ${data.lastGoogleSync && data.lastGoogleSync.at ? escapeHtml(when(data.lastGoogleSync.at)) : "—"}</div>
      <div>Last successful synchronization: ${lastSuccess.at ? escapeHtml(when(lastSuccess.at)) : "None recorded"}</div>
      <div>Last failed Search Console sync: ${data.lastFailedGoogleSync && data.lastFailedGoogleSync.at ? escapeHtml(when(data.lastFailedGoogleSync.at)) : "None recorded"}</div>
      <div>Indexing API: ${escapeHtml(gsc.indexingApiStatus || "Disabled / Not Used")}</div>
      <div>Monitoring tables: ${data.tablesReady ? "Ready" : "Migration 2026-12-30-seo-monitoring.sql is not applied yet"}</div>
      ${data.lastGoogleSync && data.lastGoogleSync.error ? `<div>Last sync error: ${escapeHtml(data.lastGoogleSync.error)}</div>` : ""}
      ${gsc.accessError ? `<div>Access error: ${escapeHtml(gsc.accessError)}</div>` : ""}
      ${data.lastSitemapError && data.lastSitemapError.error ? `<div>Last sitemap error: ${escapeHtml(data.lastSitemapError.error)}</div>` : ""}
      ${gsc.missing && gsc.missing.length ? `<div>Missing configuration: ${escapeHtml(gsc.missing.join(", "))}</div>` : ""}
    `;

    const setup = byId("seoMonitorSetup");
    if (setup) {
      const gscSteps = !gsc.connected && Array.isArray(gsc.setup) ? gsc.setup : [];
      const ga4Steps = !ga4.connected && Array.isArray(ga4.setup) ? ga4.setup : [];
      const steps = [...gscSteps, ...ga4Steps.filter((step) => !gscSteps.includes(step))];
      setup.hidden = !steps.length;
      setup.innerHTML = steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("");
    }

    renderIntegrationCards(data);
    renderGa4(data);
    renderPerformance(data, livePerf);
    renderSitemaps(data);
    renderLogs(data.apiLogs || []);

    byId("seoMonitorPublished").innerHTML = eventItems(data.recentlyPublished);
    byId("seoMonitorUpdated").innerHTML = eventItems(data.recentlyUpdated);
    byId("seoMonitorRemoved").innerHTML = eventItems(data.visibilityChanges);

    const counts = (data.urls && data.urls.categories) || {};
    byId("seoMonitorCategories").innerHTML = Object.keys(CATEGORY_LABELS)
      .map((key) => kpi(CATEGORY_LABELS[key], counts[key] || 0))
      .join("");

    const rows = (data.urls && data.urls.rows) || [];
    const tbody = byId("seoMonitorUrlTable").querySelector("tbody");
    tbody.innerHTML = rows.length
      ? rows
          .map(
            (row) => `<tr>
              <td>${escapeHtml(row.url)}</td>
              <td>${row.in_sitemap ? "Yes" : "No"}</td>
              <td>Not used</td>
              <td>${escapeHtml(CATEGORY_LABELS[row.inspection_category] || row.inspection_category || "Unknown / not inspected")}</td>
              <td>${escapeHtml(indexedLabel(row))}</td>
              <td>${escapeHtml(when(row.inspection_last_crawl))}</td>
              <td>${escapeHtml(row.inspection_reason || "—")}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="7">No monitored URLs stored yet. Publish a page or refresh the sitemap.</td></tr>`;
  }

  let latestDashboard = null;

  function rangeDates() {
    const days = Number((byId("seoMonitorGscRange") && byId("seoMonitorGscRange").value) || 28);
    const end = new Date();
    end.setUTCDate(end.getUTCDate() - 3);
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - (Number.isFinite(days) ? days : 28) + 1);
    return {
      startDate: start.toISOString().slice(0, 10),
      endDate: end.toISOString().slice(0, 10)
    };
  }

  function oauthReturnMessage() {
    const params = new URLSearchParams(window.location.search);
    const status = params.get("gsc");
    if (status === "connected") return { text: "Google Search Console connected. Use Refresh Data to load Search Console metrics.", error: false };
    if (status === "cancelled") return { text: "Google Search Console authorization was cancelled.", error: true };
    if (status === "error") return { text: params.get("reason") || "Google Search Console authorization failed.", error: true };
    return null;
  }

  async function load(livePerf) {
    message("Loading monitoring snapshot…");
    const data = await api("/api/admin/seo-monitoring");
    latestDashboard = data;
    render(data, livePerf);
    const returned = oauthReturnMessage();
    message(returned ? returned.text : "", returned ? returned.error : false);
  }

  async function loadRange(refresh) {
    if (!latestDashboard) await load();
    const range = rangeDates();
    message(refresh ? "Refreshing Search Console data…" : "Loading Search Console range…");
    const perf = await api(
      `/api/admin/seo-monitoring/gsc/performance?startDate=${encodeURIComponent(range.startDate)}&endDate=${encodeURIComponent(
        range.endDate
      )}${refresh ? "&refresh=1" : ""}`
    );
    render(latestDashboard, perf);
    if (!perf.measured) message(perf.error || "Search Console data is unavailable.", true);
    else message("");
  }

  byId("seoMonitorRefreshBtn").addEventListener("click", () => {
    load().catch((err) => message(err.message, true));
  });
  byId("seoMonitorSyncBtn").addEventListener("click", async () => {
    try {
      message("Refreshing GA4 and Search Console…");
      await api("/api/admin/seo-monitoring/sync", { method: "POST", body: {} });
      await load();
      if (latestDashboard && latestDashboard.searchConsole && latestDashboard.searchConsole.oauthConnected) {
        await loadRange(true);
      }
    } catch (err) {
      message(err.message, true);
    }
  });
  byId("seoMonitorGscConnectBtn").addEventListener("click", async () => {
    try {
      message("Starting Google Search Console authorization…");
      const data = await api("/api/admin/seo-monitoring/gsc/connect", { method: "POST", body: {} });
      if (!data.authorizationUrl) throw new Error("Authorization URL was not returned");
      window.location.href = data.authorizationUrl;
    } catch (err) {
      message(err.message, true);
    }
  });
  byId("seoMonitorGscDisconnectBtn").addEventListener("click", async () => {
    try {
      message("Disconnecting Google Search Console…");
      await api("/api/admin/seo-monitoring/gsc/disconnect", { method: "POST", body: {} });
      await load();
    } catch (err) {
      message(err.message, true);
    }
  });
  byId("seoMonitorGscRangeBtn").addEventListener("click", () => {
    loadRange(false).catch((err) => message(err.message, true));
  });

  load().catch((err) => message(err.message, true));
})();
