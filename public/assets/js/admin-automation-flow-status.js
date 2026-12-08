(function () {
  "use strict";

  var payload = null;

  function qs(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function badgeClass(status) {
    var value = String(status || "").toUpperCase();
    if (value === "OK" || value === "COMPLETE" || value === "WORKING") return "is-healthy";
    if (value === "BLOCKED") return "is-blocked";
    if (value === "FAILED") return "is-error";
    if (value === "PENDING" || value === "WAITING") return "is-unknown";
    return "is-disabled";
  }

  function formatTime(value) {
    if (!value) return "—";
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return escapeHtml(value);
    return escapeHtml(date.toLocaleString());
  }

  function stageCell(stage) {
    var reason = stage && stage.reason ? stage.reason : "No reason recorded";
    var status = stage && stage.status ? stage.status : "FAILED";
    return (
      '<td data-label="' + escapeHtml(stage && stage.label ? stage.label : "Stage") + '">' +
      '<div class="acc-flow-stage">' +
      '<span class="acc-health-badge ' + badgeClass(status) + '">' + escapeHtml(status) + "</span>" +
      '<span class="acc-flow-reason">' + escapeHtml(reason) + "</span>" +
      "</div></td>"
    );
  }

  function visibleSources() {
    var sources = payload && Array.isArray(payload.sources) ? payload.sources : [];
    var query = String((qs("accFlowSearch") && qs("accFlowSearch").value) || "").trim().toLowerCase();
    var filter = String((qs("accFlowFilter") && qs("accFlowFilter").value) || "");
    return sources.filter(function (source) {
      var overall = source.overall && source.overall.status ? source.overall.status : "";
      if (filter && overall !== filter) return false;
      if (!query) return true;
      return [source.name, source.url, source.id, overall].join(" ").toLowerCase().indexOf(query) !== -1;
    });
  }

  function render() {
    var counts = (payload && payload.counts) || {};
    qs("accFlowCountSources").textContent = counts.sources || 0;
    qs("accFlowCountComplete").textContent = counts.complete || 0;
    qs("accFlowCountWorking").textContent = counts.working || 0;
    qs("accFlowCountWaiting").textContent = counts.waiting || 0;
    qs("accFlowCountBlocked").textContent = counts.blocked || 0;
    qs("accFlowCountFailed").textContent = counts.failed || 0;

    var runtime = payload && payload.runtime ? payload.runtime : {};
    var collection = runtime.collection || {};
    var problems = Object.keys(collection)
      .filter(function (key) { return collection[key] && collection[key] !== "ok"; })
      .map(function (key) { return key + ": " + collection[key]; });
    var checked = payload && payload.generatedAt ? " Checked " + new Date(payload.generatedAt).toLocaleString() + "." : "";
    qs("accFlowRuntime").textContent =
      "Read-only snapshot." + checked +
      (runtime.allowlist && runtime.allowlist.valid === false ? " LIVE allowlist: " + (runtime.allowlist.reason || "invalid") + "." : "") +
      (runtime.allowlist && runtime.allowlist.missingSourceIds && runtime.allowlist.missingSourceIds.length
        ? " LIVE allowlist id(s) not in the registry: " + runtime.allowlist.missingSourceIds.join(", ") + "."
        : "") +
      (runtime.schedulerLock && runtime.schedulerLock.held !== true ? " Scheduler lock is not held." : "") +
      (runtime.queue && runtime.queue.available !== true ? " LIVE queue: " + (runtime.queue.reason || "unavailable") + "." : "") +
      (problems.length ? " Data gaps: " + problems.join("; ") + "." : "");

    var rows = visibleSources();
    var body = qs("accFlowRows");
    if (!payload) {
      body.innerHTML = '<tr><td colspan="11" class="acc-empty">Waiting for flow status.</td></tr>';
      return;
    }
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="11" class="acc-empty">No sources match this view.</td></tr>';
      return;
    }
    body.innerHTML = rows.map(function (source) {
      var byId = {};
      (source.stages || []).forEach(function (item) { byId[item.id] = item; });
      var overall = source.overall || { status: "FAILED", summary: "Overall status missing" };
      return (
        "<tr>" +
        '<td data-label="Source"><strong>' + escapeHtml(source.name || "Source") + "</strong>" +
        '<div class="acc-flow-reason">#' + escapeHtml(source.id) + (source.active ? " · active" : " · inactive") + "</div>" +
        (source.url ? '<div class="acc-flow-reason">' + escapeHtml(source.url) + "</div>" : "") +
        "</td>" +
        '<td data-label="Overall"><div class="acc-flow-stage">' +
        '<span class="acc-health-badge ' + badgeClass(overall.status) + '">' + escapeHtml(overall.status || "FAILED") + "</span>" +
        '<span class="acc-flow-reason">' + escapeHtml(overall.summary || "") + "</span></div></td>" +
        stageCell(byId.registry) +
        stageCell(byId.eligibility) +
        stageCell(byId.scheduler) +
        stageCell(byId.crawler) +
        stageCell(byId.worker) +
        stageCell(byId.pipeline) +
        stageCell(byId.review) +
        '<td data-label="Last checked">' + formatTime(source.lastCheckedAt) + "</td>" +
        '<td data-label="Next expected check">' + formatTime(source.nextCheckAt) + "</td>" +
        "</tr>"
      );
    }).join("");
  }

  async function load() {
    var body = qs("accFlowRows");
    body.innerHTML = '<tr><td colspan="11" class="acc-empty">Loading flow status…</td></tr>';
    if (typeof window.adminSafeFetch !== "function") {
      body.innerHTML = '<tr><td colspan="11" class="acc-empty">Authenticated admin fetch is unavailable.</td></tr>';
      return;
    }
    var json = await window.adminSafeFetch("/api/admin/automation-control-center/flow-status", {
      method: "GET",
      headers: { Accept: "application/json" }
    });
    if (!json || json.__httpError || json.success !== true || !json.data) {
      var message = (json && (json.message || json.error))
        || (json && json.__httpError
          ? ("Flow status request failed (" + json.status + ")")
          : "Flow status request failed");
      payload = null;
      body.innerHTML = '<tr><td colspan="11" class="acc-empty">' + escapeHtml(message) + "</td></tr>";
      return;
    }
    payload = json.data;
    render();
  }

  function bind() {
    document.querySelectorAll("[data-acc-switcher] a.acc-switcher__option").forEach(function (link) {
      link.addEventListener("click", function () {
        try { sessionStorage.setItem("accContentEnter", "1"); } catch (err) { /* ignore */ }
      });
    });
    qs("accFlowRefreshBtn").addEventListener("click", function () {
      load().catch(function (err) {
        qs("accFlowRows").innerHTML = '<tr><td colspan="11" class="acc-empty">' + escapeHtml(err && err.message ? err.message : "Refresh failed") + "</td></tr>";
      });
    });
    qs("accFlowSearch").addEventListener("input", render);
    qs("accFlowFilter").addEventListener("change", render);
  }

  bind();
  load().catch(function (err) {
    qs("accFlowRows").innerHTML = '<tr><td colspan="11" class="acc-empty">' + escapeHtml(err && err.message ? err.message : "Flow status failed") + "</td></tr>";
  });
})();
