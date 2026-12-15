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
    var active = String((qs("accFlowActive") && qs("accFlowActive").value) || "");
    var permission = String((qs("accFlowPermission") && qs("accFlowPermission").value) || "");
    var draft = String((qs("accFlowDraft") && qs("accFlowDraft").value) || "");
    return sources.filter(function (source) {
      var overall = source.overall && source.overall.status ? source.overall.status : "";
      var journey = source.journey || {};
      var permission = source.permission || {};
      var allowed = permission.granted === true || (journey.steps || []).some(function (step) {
        return step.id === "monitoringAllowed" && step.state === "done";
      });
      var kind = journey.draft && journey.draft.kind ? journey.draft.kind : "none";
      if (filter && overall !== filter) return false;
      if (active === "active" && source.active !== true) return false;
      if (active === "inactive" && source.active === true) return false;
      if (permission === "allowed" && !allowed) return false;
      if (permission === "blocked" && allowed) return false;
      if (draft && kind !== draft) return false;
      if (!query) return true;
      return [source.name, source.url, source.id, overall, journey.currentStage].join(" ").toLowerCase().indexOf(query) !== -1;
    });
  }

  function permissionBadgeClass(state) {
    if (state === "active") return "is-healthy";
    if (state === "blocked") return "is-blocked";
    if (state === "granted_not_live") return "is-unknown";
    return "is-disabled";
  }

  function stepMarkup(step) {
    var state = step.state || "pending";
    var badge = state === "done" ? "is-healthy" : state === "blocked" ? "is-blocked" : "is-unknown";
    var word = state === "done" ? "Done" : state === "blocked" ? "Blocked" : "Pending";
    return '<li class="acc-journey-step is-' + escapeHtml(state) + '">' +
      '<span class="acc-health-badge ' + badge + '">' + word + "</span>" +
      "<strong>" + escapeHtml(step.label) + "</strong><span>" + escapeHtml(step.detail || "") + "</span></li>";
  }

  function cardMarkup(source) {
    var journey = source.journey || {};
    var draft = journey.draft || { kind: "none", label: "कोई ड्राफ्ट नहीं" };
    var verification = source.verification;
    var permission = source.permission || {};
    var sourceClass = (source.sourceClass && source.sourceClass.label) || (permission.sourceClass && permission.sourceClass.label) || "";
    var errors = (journey.errors || []).map(function (item) {
      return escapeHtml(item.stage) + ": " + escapeHtml(item.reason);
    }).join("<br>");
    var problem = errors || escapeHtml(journey.currentDetail || "No problem recorded.");
    var actions = "";
    if (permission.canGrant === true) {
      actions += '<button type="button" class="header-action-btn" data-permission="grant">Allow monitoring</button>';
    }
    if (permission.canRevoke === true) {
      actions += '<button type="button" class="header-action-btn header-action-btn--ghost" data-permission="revoke">Remove permission</button>';
    }
    actions += '<button type="button" class="header-action-btn header-action-btn--ghost" data-activity="1">History</button>' +
      '<a class="header-action-btn header-action-btn--ghost" href="/admin/monitoring?editSource=' + encodeURIComponent(source.id) + '">Edit and save</a>' +
      '<a class="header-action-btn header-action-btn--ghost" href="/admin/automation-control-center/advanced#monitoring">Advanced settings</a>';
    var nextCheck = permission.state === "active" && source.nextCheckAt
      ? "<p><strong>Next scheduled check:</strong> " + formatTime(source.nextCheckAt) + "</p>"
      : "";
    return '<article class="acc-journey-card" data-source-id="' + escapeHtml(source.id) + '">' +
      "<header><strong>" + escapeHtml(source.name || "Website") + "</strong><span>#" + escapeHtml(source.id) +
      (source.active ? " · Active" : " · Inactive") +
      (sourceClass ? " · " + escapeHtml(sourceClass) : "") + "</span></header>" +
      '<p class="acc-permission-status"><span class="acc-health-badge ' + permissionBadgeClass(permission.state) + '">' +
      escapeHtml(permission.statusLabel || "Monitoring Not Allowed") + "</span> " +
      escapeHtml(permission.explanation || "") + "</p>" +
      "<p><strong>Details:</strong> " + escapeHtml(source.url || "No URL") + "</p>" +
      nextCheck +
      "<p><strong>Current stage:</strong> " + escapeHtml(journey.currentStage || "—") + ". " + escapeHtml(journey.currentDetail || "") + "</p>" +
      "<p><strong>Problem:</strong> " + problem + "</p>" +
      "<p><strong>Solution:</strong> " + escapeHtml(journey.nextAction || "No action needed.") + "</p>" +
      "<p><strong>Draft:</strong> " + escapeHtml(draft.label) + "</p>" +
      "<p><strong>Last activity:</strong> " + formatTime(journey.lastActivity) + "</p>" +
      '<ol class="acc-journey-steps">' + (journey.steps || []).map(stepMarkup).join("") + "</ol>" +
      "<p><strong>Verification:</strong> " + (verification ? escapeHtml(verification.resultLabel) + " · " + formatTime(verification.verifiedAt) + " · " + escapeHtml(verification.reason || "") : "Not recorded") + "</p>" +
      '<div class="acc-journey-actions">' + actions + "</div>" +
      '<div class="acc-journey-activity" hidden></div>' +
      "</article>";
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
    var cards = qs("accFlowCards");
    if (cards) {
      cards.innerHTML = rows.length ? rows.map(cardMarkup).join("") : '<p class="acc-empty">No websites match this view.</p>';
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
    ["accFlowSearch"].forEach(function (id) {
      var node = qs(id);
      if (node) node.addEventListener("input", render);
    });
    ["accFlowFilter", "accFlowActive", "accFlowPermission", "accFlowDraft"].forEach(function (id) {
      var node = qs(id);
      if (node) node.addEventListener("change", render);
    });
    var cards = qs("accFlowCards");
    if (cards) {
      cards.addEventListener("click", function (event) {
        var button = event.target.closest("button");
        if (!button) return;
        var card = button.closest(".acc-journey-card");
        if (!card) return;
        var id = card.getAttribute("data-source-id");
        if (button.getAttribute("data-permission")) {
          var allow = button.getAttribute("data-permission") === "grant";
          var prompt = allow
            ? "अनुमति सिर्फ सफल सत्यापन, चालू वेबसाइट और मंज़ूर URL पर मिलेगी। जाँच अभी शुरू नहीं होगी।"
            : "इस वेबसाइट की ऑटोमैटिक जाँच अनुमति हटाई जाएगी। वेबसाइट डिलीट नहीं होगी।";
          if (!window.confirm(prompt)) return;
          window.adminSafeFetch("/api/admin/automation-control-center/sources/" + id + "/monitoring-permission", {
            method: "POST",
            headers: { Accept: "application/json", "Content-Type": "application/json" },
            body: JSON.stringify({ allow: allow, confirm: allow ? "GRANT_MONITORING" : "REVOKE_MONITORING" })
          }).then(function (json) {
            window.alert((json && (json.message || (json.data && json.data.reasonPlain))) || "पूरा नहीं हुआ।");
            if (json && json.success) load();
          });
          return;
        }
        if (button.getAttribute("data-activity")) {
          var host = card.querySelector(".acc-journey-activity");
          window.adminSafeFetch("/api/admin/automation-control-center/sources/" + id + "/activity", {
            method: "GET",
            headers: { Accept: "application/json" }
          }).then(function (json) {
            var data = json && json.data ? json.data : null;
            if (!data) {
              host.hidden = false;
              host.textContent = "इतिहास नहीं पढ़ा जा सका।";
              return;
            }
            var lines = (data.checks || []).map(function (item) {
              var advanced = item.advanced || {};
              return "<p><strong>" + formatTime(item.checkedAt) + "</strong> " + escapeHtml(item.plain) +
                " अगला कदम: " + escapeHtml(item.nextAction) +
                "</p><details><summary>Advanced Details</summary><p>HTTP " +
                escapeHtml(advanced.httpStatus == null ? "—" : advanced.httpStatus) + " · " +
                escapeHtml(advanced.error || advanced.reason || "") + "</p></details>";
            }).join("");
            var verification = data.verification;
            host.hidden = false;
            host.innerHTML = (verification
              ? "<p>" + escapeHtml(verification.resultLabel) + " · " + formatTime(verification.verifiedAt) + " · " + escapeHtml(verification.reason || "") + "</p>"
              : "<p>सत्यापन दर्ज नहीं है।</p>") + (lines || "<p>जाँच इतिहास नहीं है।</p>");
          });
        }
      });
    }
  }

  bind();
  load().catch(function (err) {
    qs("accFlowRows").innerHTML = '<tr><td colspan="11" class="acc-empty">' + escapeHtml(err && err.message ? err.message : "Flow status failed") + "</td></tr>";
  });
})();
