/**
 * SEO Diagnostics Center. Read-only operator UI.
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

  const MODULE_LABELS = {
    technical: "Technical SEO",
    indexing: "Sitemap and indexing",
    on_page: "On-page SEO",
    structured_data: "Structured data",
    content: "Content SEO",
    performance: "Performance and mobile",
    internal_linking: "Internal linking",
    search_console: "Search Console"
  };

  let report = null;
  let issueSeverity = "";
  let openSlug = "";

  function message(text, isError) {
    const el = byId("seoMessage");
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
    if (response.status === 204) return { success: true };
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("text/csv")) return response;
    const body = await response.json().catch(() => null);
    if (!response.ok || !body || body.success === false) {
      throw new Error(body?.message || `Request failed (${response.status})`);
    }
    return body;
  }

  function pill(severity, text) {
    return `<span class="seo-pill seo-pill--${escapeHtml(severity)}">${escapeHtml(text || severity)}</span>`;
  }

  function groupsFor(moduleId, severity) {
    return (report?.issueGroups || []).filter((group) => {
      if (moduleId && group.module !== moduleId) return false;
      if (severity && group.severity !== severity) return false;
      return true;
    });
  }

  function renderGroups(groups) {
    if (!groups.length) return "<p class='seo-empty'>Nothing in this view.</p>";
    return `<div class="seo-issues">${groups
      .slice(0, 40)
      .map(
        (group) => `<article class="seo-issue">
          <div>${pill(group.severity, group.severity)} ${escapeHtml(group.title)} <small>× ${escapeHtml(group.count)}</small></div>
          <p>${escapeHtml(group.explanation)}</p>
          <p class="seo-fix"><strong>Suggested fix.</strong> ${escapeHtml(group.recommendedFix)}</p>
          ${
            group.samples && group.samples.length
              ? `<p>Examples: ${group.samples.map((slug) => `<code>${escapeHtml(slug)}</code>`).join(", ")}</p>`
              : ""
          }
        </article>`
      )
      .join("")}</div>`;
  }

  function renderScore() {
    const summary = report.summary || {};
    const score = summary.healthScore;
    const ring = byId("seoScoreRing");
    const value = byId("seoScoreValue");
    const band = score == null ? "unknown" : score >= 80 ? "good" : score >= 60 ? "fair" : "poor";
    if (ring) {
      ring.dataset.band = band;
      ring.style.setProperty("--score", score == null ? 0 : score);
    }
    if (value) value.textContent = score == null ? "—" : String(score);
    const when = report.generatedAt ? `Snapshot ${new Date(report.generatedAt).toLocaleString()}` : "Snapshot";
    const scope = report.scan?.truncated ? " Showing the newest pages within the scan limit." : "";
    byId("seoGeneratedAt").textContent = `${when}.${scope} ${summary.healthScoreBasis || ""}`.trim();
    byId("seoKpiGrid").innerHTML = [
      ["Total pages", summary.totalPages, ""],
      ["Critical", summary.critical, "seo-kpi--critical"],
      ["Warnings", summary.warning, "seo-kpi--warning"],
      ["Passed", summary.passed, "seo-kpi--passed"],
      ["Not measured", summary.unavailable, ""]
    ]
      .map(
        ([label, number, extra]) =>
          `<div class="seo-kpi ${extra}"><span class="seo-kpi__label">${escapeHtml(label)}</span><strong>${escapeHtml(
            number == null ? "—" : number
          )}</strong></div>`
      )
      .join("");
  }

  function renderChart() {
    const host = byId("seoModuleChart");
    if (!host) return;
    host.innerHTML = (report.modules || [])
      .map((mod) => {
        const total = mod.critical + mod.warning + mod.passed || 1;
        return `<div class="seo-bar">
          <div class="seo-bar__label"><span>${escapeHtml(mod.label)}</span><span>${escapeHtml(mod.critical)} critical · ${escapeHtml(
            mod.warning
          )} warnings</span></div>
          <div class="seo-bar__track">
            <span class="critical" style="width:${(mod.critical / total) * 100}%"></span>
            <span class="warning" style="width:${(mod.warning / total) * 100}%"></span>
            <span class="passed" style="width:${(mod.passed / total) * 100}%"></span>
          </div>
        </div>`;
      })
      .join("");
    const kinds = byId("seoKindCards");
    if (kinds) {
      kinds.innerHTML = (report.kinds || [])
        .map(
          (kind) => `<button type="button" class="seo-kind" data-kind="${escapeHtml(kind.id)}">
            <small>${escapeHtml(kind.label)}</small>
            <strong>${escapeHtml(kind.pages)}</strong>
            <small>${escapeHtml(kind.critical)} critical · ${escapeHtml(kind.warning)} warnings</small>
          </button>`
        )
        .join("");
    }
  }

  function renderModuleCard(hostId, moduleId, intro) {
    const host = byId(hostId);
    if (!host) return;
    host.innerHTML = `<h2>${escapeHtml(MODULE_LABELS[moduleId] || moduleId)}</h2><p class="seo-note">${escapeHtml(
      intro
    )}</p>${renderGroups(groupsFor(moduleId))}`;
  }

  function renderIndexing() {
    const host = byId("seoIndexingCard");
    if (!host) return;
    const sitemap = report.sitemap || {};
    const validation = sitemap.validation || {};
    host.innerHTML = `<h2>Sitemap and indexing</h2>
      <div class="seo-metric-row">
        <div class="seo-metric"><span>Sitemap files</span><strong>${escapeHtml(sitemap.fileCount ?? 0)}</strong></div>
        <div class="seo-metric"><span>URLs in files</span><strong>${escapeHtml(sitemap.urlCount ?? 0)}</strong></div>
        <div class="seo-metric"><span>Missing expected URLs</span><strong>${escapeHtml(validation.missingCount ?? "—")}</strong></div>
        <div class="seo-metric"><span>Duplicate URLs</span><strong>${escapeHtml(validation.duplicateCount ?? "—")}</strong></div>
      </div>
      <p class="seo-note">A URL in the sitemap is not treated as indexed by Google. Google index status is shown only when Search Console returns it.</p>
      ${renderGroups(groupsFor("indexing"))}`;
  }

  function renderPerformance() {
    const host = byId("seoPerformanceCard");
    if (!host) return;
    const performance = report.performance || {};
    const samples = performance.samples || [];
    const sampleHtml = samples.length
      ? `<div class="seo-table-wrap"><table class="seo-table"><thead><tr><th>URL</th><th>LCP</th><th>INP</th><th>CLS</th><th>Note</th></tr></thead><tbody>${samples
          .map((sample) => {
            const field = sample.field || {};
            return `<tr>
              <td data-label="URL">${escapeHtml(sample.url || sample.slug || "—")}</td>
              <td data-label="LCP">${escapeHtml(field.lcpMs == null ? "—" : `${field.lcpMs} ms`)}</td>
              <td data-label="INP">${escapeHtml(field.inpMs == null ? "—" : `${field.inpMs} ms`)}</td>
              <td data-label="CLS">${escapeHtml(field.cls == null ? "—" : field.cls)}</td>
              <td data-label="Note">${escapeHtml(sample.error || "Field data from PageSpeed")}</td>
            </tr>`;
          })
          .join("")}</tbody></table></div>`
      : `<p class="seo-note">${escapeHtml(performance.reason || "Core Web Vitals were not measured.")}</p>`;
    host.innerHTML = `<h2>Performance and mobile</h2>${sampleHtml}${renderGroups(groupsFor("performance"))}`;
  }

  function renderSearchConsole() {
    const host = byId("seoSearchConsole");
    if (!host) return;
    const gsc = report.searchConsole || {};
    if (!gsc.measured) {
      host.innerHTML = `<h2>Google Search Console</h2>
        <p>${pill("unavailable", "Not connected")}</p>
        <p>${escapeHtml(gsc.error || "Credentials are not configured, so clicks, impressions, CTR and position are hidden.")}</p>
        <ol class="seo-setup">${(gsc.setup || []).map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>`;
      return;
    }
    const metrics = gsc.metrics || {};
    const ctr = metrics.ctr == null ? "—" : `${(Number(metrics.ctr) * 100).toFixed(1)}%`;
    host.innerHTML = `<h2>Google Search Console</h2>
      <p>${pill("passed", "Connected")} <span class="seo-muted">${escapeHtml(gsc.siteUrl || "")} · ${escapeHtml(
        gsc.range ? `${gsc.range.startDate} to ${gsc.range.endDate}` : ""
      )}</span></p>
      <div class="seo-metric-row">
        <div class="seo-metric"><span>Clicks</span><strong>${escapeHtml(metrics.clicks ?? "—")}</strong></div>
        <div class="seo-metric"><span>Impressions</span><strong>${escapeHtml(metrics.impressions ?? "—")}</strong></div>
        <div class="seo-metric"><span>CTR</span><strong>${escapeHtml(ctr)}</strong></div>
        <div class="seo-metric"><span>Position</span><strong>${escapeHtml(
          metrics.position == null ? "—" : Number(metrics.position).toFixed(1)
        )}</strong></div>
      </div>
      <div class="seo-table-wrap"><table class="seo-table"><thead><tr><th>Page</th><th>Clicks</th><th>Impressions</th><th>CTR</th><th>Position</th></tr></thead><tbody>
        ${(gsc.pages || [])
          .map(
            (row) => `<tr>
              <td data-label="Page">${escapeHtml(row.page)}</td>
              <td data-label="Clicks">${escapeHtml(row.clicks)}</td>
              <td data-label="Impressions">${escapeHtml(row.impressions)}</td>
              <td data-label="CTR">${escapeHtml(`${(Number(row.ctr) * 100).toFixed(1)}%`)}</td>
              <td data-label="Position">${escapeHtml(Number(row.position).toFixed(1))}</td>
            </tr>`
          )
          .join("") || `<tr><td colspan="5">Search Console returned no page rows for this range.</td></tr>`}
      </tbody></table></div>`;
  }

  function filteredPages() {
    const query = String(byId("seoPageSearch")?.value || "").trim().toLowerCase();
    const kind = String(byId("seoKindFilter")?.value || "");
    return (report.pages || []).filter((page) => {
      if (kind && page.kind !== kind) return false;
      if (!query) return true;
      return `${page.title} ${page.slug}`.toLowerCase().includes(query);
    });
  }

  function renderPages() {
    const body = byId("seoPageTable")?.querySelector("tbody");
    if (!body) return;
    const rows = filteredPages();
    body.innerHTML = rows.length
      ? rows
          .map(
            (page) => `<tr data-slug="${escapeHtml(page.slug)}" class="${page.slug === openSlug ? "is-open" : ""}">
              <td data-label="Page"><strong>${escapeHtml(page.title || page.slug)}</strong><br><small>/${escapeHtml(page.slug)}</small></td>
              <td data-label="Type">${escapeHtml(page.kindLabel || page.kind)}</td>
              <td data-label="Critical">${escapeHtml(page.counts?.critical ?? 0)}</td>
              <td data-label="Warnings">${escapeHtml(page.counts?.warning ?? 0)}</td>
              <td data-label="Passed">${escapeHtml(page.counts?.passed ?? 0)}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="5">No pages match this filter.</td></tr>`;
    const detail = byId("seoPageDetail");
    const selected = (report.pages || []).find((page) => page.slug === openSlug);
    if (!detail) return;
    if (!selected) {
      detail.innerHTML = "";
      return;
    }
    detail.innerHTML = `<h3>${escapeHtml(selected.title || selected.slug)}</h3>${(selected.checks || [])
      .map(
        (item) => `<article class="seo-issue">
          <div>${pill(item.severity, item.severity)} ${escapeHtml(item.title)}</div>
          <p>${escapeHtml(item.explanation)}</p>
          <p class="seo-fix">${escapeHtml(item.recommendedFix)}</p>
          <p><small>${escapeHtml(item.evidence || "")}</small></p>
        </article>`
      )
      .join("")}`;
  }

  function renderIssues() {
    const query = String(byId("seoIssueSearch")?.value || "").trim().toLowerCase();
    const groups = (report.issueGroups || []).filter((group) => {
      if (issueSeverity && group.severity !== issueSeverity) return false;
      if (!query) return true;
      return `${group.title} ${group.explanation} ${(group.samples || []).join(" ")}`.toLowerCase().includes(query);
    });
    const host = byId("seoIssueList");
    if (host) host.innerHTML = renderGroups(groups);
  }

  function renderHistory(scans) {
    const body = byId("seoScanHistory")?.querySelector("tbody");
    if (!body) return;
    const rows = Array.isArray(scans) ? scans : [];
    body.innerHTML = rows.length
      ? rows
          .map((scan) => {
            const summary = scan.summary || {};
            return `<tr>
              <td data-label="When">${escapeHtml(scan.generatedAt ? new Date(scan.generatedAt).toLocaleString() : "—")}</td>
              <td data-label="Mode">${escapeHtml(scan.mode || "—")}${scan.probe ? " · probe" : ""}</td>
              <td data-label="Pages">${escapeHtml(scan.pageCount ?? "—")}</td>
              <td data-label="Health">${escapeHtml(summary.healthScore == null ? "—" : summary.healthScore)}</td>
              <td data-label="Report"><a class="seo-link" href="/api/admin/seo-diagnostics/scans/${escapeHtml(scan.id)}/csv">CSV</a></td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="5">No saved scans yet. A refresh shows a live snapshot and does not add history.</td></tr>`;
  }

  function renderReport(data) {
    report = data || {};
    renderScore();
    renderChart();
    renderModuleCard("seoTechnicalCard", "technical", "Canonical, HTTPS, robots, noindex, and live HTTP status when a probe was used.");
    renderIndexing();
    renderModuleCard("seoOnPageCard", "on_page", "Titles, descriptions, H1, headings, image alt text, and URLs from published HTML.");
    renderModuleCard("seoSchemaCard", "structured_data", "Organization, WebSite, BreadcrumbList, Article, and JobPosting as parsed from JSON-LD.");
    renderModuleCard("seoContentCard", "content", "Duplicate titles, thin pages, missing recruitment facts, and passed last dates.");
    renderPerformance();
    renderModuleCard("seoLinksCard", "internal_linking", "Broken links, pages with no outbound links, and orphans on a full scan.");
    renderSearchConsole();
    renderPages();
    renderIssues();
  }

  async function loadCenter(fresh) {
    const snapshot = await api(`/api/admin/seo-diagnostics/center${fresh ? "?fresh=1" : ""}`);
    renderReport(snapshot.data || {});
    const history = await api("/api/admin/seo-diagnostics/scans");
    renderHistory(history.data || []);
  }

  async function runScan(mode) {
    const slugs = String(byId("seoSelectedSlugs")?.value || "")
      .split(/[\s,]+/)
      .map((slug) => slug.trim())
      .filter(Boolean);
    const payload = {
      mode,
      days: Number(byId("seoUpdatedDays")?.value || 14),
      slugs,
      probe: Boolean(byId("seoProbe")?.checked)
    };
    message("Scan running. This is read-only.");
    const result = await api("/api/admin/seo-diagnostics/scans", { method: "POST", body: payload });
    renderReport(result.data || {});
    const history = await api("/api/admin/seo-diagnostics/scans");
    renderHistory(history.data || []);
    message("Scan saved. Nothing on the public site was changed.");
  }

  function bindCenter() {
    byId("seoTabs")?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-seo-tab]");
      if (!button) return;
      const tab = button.getAttribute("data-seo-tab");
      document.querySelectorAll("[data-seo-tab]").forEach((item) => {
        const active = item === button;
        item.classList.toggle("is-active", active);
        item.setAttribute("aria-selected", active ? "true" : "false");
      });
      document.querySelectorAll("[data-seo-panel]").forEach((panel) => {
        const active = panel.getAttribute("data-seo-panel") === tab;
        panel.hidden = !active;
        panel.classList.toggle("is-active", active);
      });
    });
    byId("seoKindCards")?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-kind]");
      if (!button) return;
      const select = byId("seoKindFilter");
      if (select) select.value = button.getAttribute("data-kind");
      document.querySelector('[data-seo-tab="pages"]')?.click();
      renderPages();
    });
    byId("seoPageSearch")?.addEventListener("input", renderPages);
    byId("seoKindFilter")?.addEventListener("change", renderPages);
    byId("seoPageTable")?.addEventListener("click", (event) => {
      const row = event.target.closest("tr[data-slug]");
      if (!row) return;
      openSlug = row.getAttribute("data-slug");
      renderPages();
    });
    byId("seoIssueFilters")?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-severity]");
      if (!button) return;
      issueSeverity = button.getAttribute("data-severity") || "";
      byId("seoIssueFilters").querySelectorAll("button").forEach((item) => item.classList.toggle("is-active", item === button));
      renderIssues();
    });
    byId("seoIssueSearch")?.addEventListener("input", renderIssues);
    byId("seoFullScan")?.addEventListener("click", () => runScan("full").catch((err) => message(err.message, true)));
    byId("seoUpdatedScan")?.addEventListener("click", () => runScan("updated").catch((err) => message(err.message, true)));
    byId("seoSelectedScan")?.addEventListener("click", () => runScan("selected").catch((err) => message(err.message, true)));
  }

  function renderList(el, rows, mapper) {
    if (!el) return;
    if (!rows || !rows.length) {
      el.innerHTML = "<li class='seo-empty'>None detected</li>";
      return;
    }
    el.innerHTML = rows.slice(0, 40).map(mapper).join("");
  }

  function renderPanel(data) {
    renderList(
      byId("seoMissingMetadata"),
      data.missingMetadata,
      (row) =>
        `<li><strong>${escapeHtml(row.slug || "—")}</strong> — ${escapeHtml(row.label)}<br><small>${escapeHtml(
          row.detail || ""
        )}</small></li>`
    );
    renderList(
      byId("seoMissingSchema"),
      data.missingSchema,
      (row) => `<li><strong>${escapeHtml(row.slug || "—")}</strong> — ${escapeHtml(row.detail || row.label)}</li>`
    );
    renderList(
      byId("seoMissingDescriptions"),
      data.missingDescriptions,
      (row) => `<li><strong>${escapeHtml(row.slug || "—")}</strong> — ${escapeHtml(row.detail || row.label)}</li>`
    );
    renderList(
      byId("seoBrokenLinks"),
      data.brokenInternalLinks,
      (row) =>
        `<li><strong>${escapeHtml(row.slug || "—")}</strong> → ${escapeHtml(row.href || "")}<br><small>${escapeHtml(
          row.detail || ""
        )}</small></li>`
    );
    renderList(
      byId("seoDuplicateTitles"),
      data.duplicateTitles,
      (row) =>
        `<li><strong>${escapeHtml(row.title)}</strong> × ${escapeHtml(row.count)}<br><small>${escapeHtml(
          (row.slugs || []).join(", ")
        )}</small></li>`
    );
    const sitemap = data.sitemap || {};
    const summary = byId("seoSitemapSummary");
    if (summary) {
      summary.innerHTML = `<p>URLs: ${escapeHtml(sitemap.summary?.urlCount ?? "—")} · Missing: ${escapeHtml(
        sitemap.summary?.missingCount ?? "—"
      )} · Duplicates: ${escapeHtml(sitemap.summary?.duplicateCount ?? "—")} · Canonical issues: ${escapeHtml(
        sitemap.summary?.canonicalIssueCount ?? "—"
      )}</p>`;
    }
    renderList(
      byId("seoSitemapMissing"),
      sitemap.missing,
      (row) => `<li><strong>${escapeHtml(row.path)}</strong> <small>${escapeHtml(row.kind || "")}</small></li>`
    );
  }

  function renderFeatureReport(data) {
    const el = byId("seoFeatureReport");
    if (!el) return;
    const completed = (data.completedPackages || [])
      .map((item) => `<li>${escapeHtml(item.packageCode || item.packageId)} — ${escapeHtml(item.name || item.packageName || "")}</li>`)
      .join("");
    el.innerHTML = `<p><strong>Verdict:</strong> ${escapeHtml(data.verdict || "—")}</p><ul>${completed}</ul>`;
  }

  async function loadPanel() {
    try {
      const panel = await api("/api/admin/seo-diagnostics?limit=40");
      renderPanel(panel.data || {});
      const reportSection = byId("featureCompletionReport");
      if (reportSection && !reportSection.hasAttribute("hidden") && byId("seoFeatureReport")) {
        const featureReport = await api("/api/admin/seo-diagnostics/feature-completion-report");
        renderFeatureReport(featureReport.data || {});
      }
      message("");
    } catch (err) {
      message(err.message, true);
    }
  }

  async function inspectPage(event) {
    event.preventDefault();
    const slug = String(byId("seoPageSlug").value || "")
      .trim()
      .replace(/^\//, "")
      .replace(/\.html$/i, "");
    if (!slug) return;
    const host = byId("seoPageResults");
    host.innerHTML = "<p>Loading…</p>";
    try {
      const [diagnostics, checklist, freshness, links, validation] = await Promise.all([
        api(`/api/admin/seo-diagnostics/page/${encodeURIComponent(slug)}`),
        api(`/api/admin/seo-pipeline/pages/${encodeURIComponent(slug)}/editorial-checklist`),
        api(`/api/admin/seo-pipeline/pages/${encodeURIComponent(slug)}/freshness`),
        api(`/api/admin/seo-pipeline/pages/${encodeURIComponent(slug)}/link-suggestions`),
        api(`/api/admin/seo-pipeline/pages/${encodeURIComponent(slug)}/validation`)
      ]);
      const pageDiagnostics = diagnostics.data || {};
      const checklistData = checklist.data?.checklist || {};
      const freshnessData = freshness.data?.freshness || {};
      const suggestions = links.data?.suggestions || {};
      const validationData = validation.data?.validation || {};
      host.innerHTML = `
        <div class="seo-page-block"><h3>Validation summary</h3><p>${escapeHtml(validationData.passed ?? 0)}/${escapeHtml(
          validationData.total ?? 0
        )} passed (advisory)</p></div>
        <div class="seo-page-block"><h3>Editorial checklist</h3><p>${escapeHtml(checklistData.progressLabel || "—")}</p></div>
        <div class="seo-page-block"><h3>Freshness</h3><p>Created ${escapeHtml(freshnessData.createdDate || "—")} · Updated ${escapeHtml(
          freshnessData.updatedDate || "—"
        )} · Last review ${escapeHtml(freshnessData.lastReviewDate || "—")} · Status ${escapeHtml(
          freshnessData.freshnessLabel || "—"
        )}</p></div>
        <div class="seo-page-block"><h3>Internal linking suggestions</h3><ul>
          ${(suggestions.relatedDepartments || []).map((row) => `<li>Department: ${escapeHtml(row.label)}</li>`).join("")}
          ${(suggestions.relatedPages || []).map((row) => `<li>Page: ${escapeHtml(row.title || row.slug)}</li>`).join("")}
        </ul></div>
        <div class="seo-page-block"><h3>Page diagnostics</h3><p>Missing metadata: ${escapeHtml(
          (pageDiagnostics.missingMetadata || []).length
        )} · Broken links: ${escapeHtml((pageDiagnostics.brokenInternalLinks || []).length)}</p></div>`;
      message(`Inspected /${slug}.`);
    } catch (err) {
      host.innerHTML = "";
      message(err.message, true);
    }
  }

  async function markReviewed() {
    const slug = String(byId("seoPageSlug").value || "")
      .trim()
      .replace(/^\//, "")
      .replace(/\.html$/i, "");
    if (!slug) {
      message("Enter a page slug first.", true);
      return;
    }
    try {
      const today = new Date().toISOString().slice(0, 10);
      await api(`/api/admin/seo-pipeline/pages/${encodeURIComponent(slug)}/review`, {
        method: "POST",
        body: { lastReviewDate: today }
      });
      message(`Recorded review date ${today} for /${slug}.`);
      byId("seoPageForm").requestSubmit();
    } catch (err) {
      message(err.message, true);
    }
  }

  bindCenter();
  byId("seoRefreshBtn")?.addEventListener("click", () => {
    loadCenter(true).catch((err) => message(err.message, true));
    loadPanel();
  });
  byId("seoPageForm")?.addEventListener("submit", inspectPage);
  byId("seoMarkReviewedBtn")?.addEventListener("click", markReviewed);
  loadCenter(false).catch((err) => message(err.message, true));
  loadPanel();
})();
