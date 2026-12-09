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

  function formatTime(value) {
    if (!value) return "—";
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString();
  }

  function tone(status) {
    if (status === "READY") return "is-healthy";
    if (status === "LOCKED" || status === "NEEDS_APPROVAL") return "is-unknown";
    if (status === "OFF" || status === "NOT_RUNNING" || status === "NOT_CONFIGURED") return "is-disabled";
    return "is-blocked";
  }

  var STEP_LINKS = {
    registry: [
      ["/admin/monitoring", "Edit websites"],
      ["/admin/automation-control-center/advanced#monitoring", "Advanced settings"],
      ["/admin/automation-control-center/logs", "Logs"]
    ],
    permission: [
      ["/admin/automation-control-center/flow-status", "Website permission"],
      ["/admin/automation-control-center/advanced#monitoring", "Advanced settings"],
      ["/admin/automation-control-center/logs", "Logs"]
    ],
    scheduler: [
      ["/admin/automation-control-center/controls#accSettingsAdvanced", "Settings"],
      ["/admin/automation-control-center/advanced#health", "Advanced settings"],
      ["/admin/automation-control-center/logs", "Logs"]
    ],
    queue: [
      ["/admin/automation-control-center/queue", "Queue"],
      ["/admin/automation-control-center/advanced#health", "Advanced settings"],
      ["/admin/automation-control-center/logs", "Logs"]
    ],
    worker: [
      ["/admin/automation-control-center/controls#accSettingsAdvanced", "Settings"],
      ["/admin/automation-control-center/advanced#health", "Advanced settings"],
      ["/admin/automation-control-center/logs", "Logs"]
    ],
    liveCheck: [
      ["/admin/automation-control-center/controls#accSettingsAdvanced", "Settings"],
      ["/admin/automation-control-center/advanced#health", "Advanced settings"],
      ["/admin/automation-control-center/logs", "Logs"]
    ],
    detection: [
      ["/admin/monitoring/updates", "Detected updates"],
      ["/admin/automation-control-center/advanced#monitoring", "Advanced settings"],
      ["/admin/monitoring/activity", "Logs"]
    ],
    pipeline: [
      ["/admin/automation-control-center/controls#accSettingsRecruitment", "Settings"],
      ["/admin/automation-control-center/advanced#recruitment", "Advanced settings"],
      ["/admin/automation-control-center/recruitments", "Recruitments"],
      ["/admin/automation-control-center/logs", "Logs"]
    ],
    openai: [
      ["/admin/automation-control-center/openai-draft", "OpenAI settings"],
      ["/admin/automation-control-center/logs", "Logs"]
    ],
    review: [
      ["/admin/automation-control-center/reviews", "Reviews"],
      ["/admin/recruitment-review-queue", "Review Center"],
      ["/admin/automation-control-center/drafts", "Drafts"],
      ["/admin/automation-control-center/advanced#approval", "Advanced settings"],
      ["/admin/automation-control-center/logs", "Logs"]
    ],
    publish: [
      ["/generator", "Manual publish"]
    ],
    telegram: [
      ["/admin/automation-control-center/controls#accSettingsNotification", "Settings"],
      ["/admin/automation-control-center/advanced#notification", "Advanced settings"],
      ["/admin/automation-control-center/logs", "Logs"]
    ]
  };

  function stepLinks(stage) {
    var links = STEP_LINKS[stage.id] || [["/admin/automation-control-center/logs", "Logs"]];
    return '<p class="acc-step-links">' + links.map(function (link) {
      return '<a class="header-action-btn header-action-btn--ghost" href="' + escapeHtml(link[0]) + '">' + escapeHtml(link[1]) + "</a>";
    }).join("") + "</p>";
  }

  function render() {
    var status = (payload && payload.status) || {};
    var cards = status.cards || [];
    qs("accPipeCards").innerHTML = cards.map(function (item) {
      return '<article class="acc-op-card"><p>' + escapeHtml(item.hindi || item.label) + "</p><strong>" +
        escapeHtml(item.value) + "</strong><span>" + escapeHtml(item.label) + "</span><small>" +
        escapeHtml(item.reason || "") + "</small></article>";
    }).join("");
    var counts = status.counts || {};
    qs("accPipeMeta").textContent =
      "पंजीकृत " + (counts.registered || 0) +
      " · चालू " + (counts.active || 0) +
      " · अनुमति " + (counts.monitoringAllowed || 0) +
      " · आखिरी जाँच " + formatTime(status.lastCheck) +
      " · अगली जाँच " + formatTime(status.nextCheck) +
      ". कोई लाइव जाँच शुरू नहीं हुई।";

    var stages = payload && payload.pipeline && payload.pipeline.stages ? payload.pipeline.stages : [];
    qs("accPipeStages").innerHTML = stages.map(function (stage, index) {
      var locked = stage.id === "publish";
      return '<li class="acc-op-stage" id="acc-step-' + escapeHtml(stage.id) + '"><span class="acc-health-badge ' + tone(stage.status) + '">' +
        escapeHtml(stage.statusLabel || stage.status) + "</span><div><strong>" + (index + 1) + ". " +
        escapeHtml(stage.hindi || stage.label) + "</strong>" +
        "<p><strong>Status:</strong> " + escapeHtml(stage.statusLabel || stage.status) + "</p>" +
        "<p><strong>Problem:</strong> " + escapeHtml(stage.reason || "No problem recorded.") + "</p>" +
        "<p><strong>Solution:</strong> " + escapeHtml(stage.nextAction || "No action needed.") + "</p>" +
        "<p>Blocked websites: " + escapeHtml(stage.blockedCount) + ".</p>" +
        (locked ? "<p><strong>Auto-Publish:</strong> LOCKED. Publish only from Preview &amp; Publish.</p>" : "") +
        stepLinks(stage) +
        "</div></li>";
    }).join("");

    var readiness = (payload && payload.readiness) || {};
    var notReady = readiness.notReady || [];
    qs("accPipeReadiness").innerHTML =
      "<p>तैयार: " + escapeHtml((readiness.ready || []).join(", ") || "कोई चरण पूरी तरह तैयार नहीं") + "</p>" +
      (notReady.length
        ? "<ul>" + notReady.map(function (item) {
          return "<li><strong>" + escapeHtml(item.label) + "</strong> — " + escapeHtml(item.reason) +
            " " + escapeHtml(item.nextAction || "") + "</li>";
        }).join("") + "</ul>"
        : "<p>रुका हुआ चरण नहीं है।</p>") +
      "<p>" + escapeHtml((readiness.needsAdministratorApproval || []).join(" ")) + "</p>";

    var allow = (payload && payload.allowlist) || {};
    var sources = allow.registeredSources || [];
    var phantoms = allow.phantomEntries || [];
    qs("accPipeAllowlist").innerHTML =
      "<p>" + escapeHtml(allow.reasonPlain || "") + "</p>" +
      (sources.length
        ? "<ul>" + sources.map(function (source) {
          return "<li>" + escapeHtml(source.name || "Website") + " #" + escapeHtml(source.id) +
            (source.allowed ? " — अनुमति है" : " — अनुमति नहीं") + "</li>";
        }).join("") + "</ul>"
        : "<p>कोई पंजीकृत वेबसाइट नहीं मिली।</p>") +
      (phantoms.length
        ? '<p>गलत नंबर: ' + escapeHtml(phantoms.join(", ")) + "</p>" +
          '<button type="button" class="header-action-btn" id="accPipePhantomBtn">इन गलत नंबरों को हटाएँ</button>'
        : "<p>गलत नंबर नहीं मिला।</p>");
    var button = qs("accPipePhantomBtn");
    if (button) {
      button.addEventListener("click", function () {
        if (!window.confirm("सिर्फ वे नंबर हटेंगे जो किसी वेबसाइट से मेल नहीं खाते। कोई वेबसाइट डिलीट नहीं होगी।")) return;
        window.adminSafeFetch("/api/admin/automation-control-center/monitoring-permission/phantoms", {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({ confirm: "REMOVE_PHANTOM_IDS", sourceIds: phantoms })
        }).then(function (json) {
          qs("accPipeMessage").textContent = (json && (json.message || (json.data && json.data.reasonPlain))) || "पूरा नहीं हुआ।";
          if (json && json.success) load();
        });
      });
    }
  }

  async function load() {
    qs("accPipeMessage").textContent = "लोड हो रहा है…";
    var json = await window.adminSafeFetch("/api/admin/automation-control-center/operator", {
      method: "GET",
      headers: { Accept: "application/json" }
    });
    if (!json || json.__httpError || json.success !== true || !json.data) {
      qs("accPipeMessage").textContent = "स्थिति नहीं पढ़ी जा सकी।";
      return;
    }
    payload = json.data;
    qs("accPipeMessage").textContent = "यह सिर्फ पढ़ी हुई स्थिति है। लाइव जाँच, ड्राफ्ट, पब्लिश या टेलीग्राम नहीं चला।";
    render();
  }

  qs("accPipeRefresh").addEventListener("click", function () {
    load().catch(function () {
      qs("accPipeMessage").textContent = "रीफ्रेश पूरा नहीं हुआ।";
    });
  });
  load().catch(function () {
    qs("accPipeMessage").textContent = "स्थिति नहीं पढ़ी जा सकी।";
  });
})();
