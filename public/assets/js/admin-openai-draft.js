(function () {
  "use strict";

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
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  }

  function depList(deps) {
    return Object.keys(deps || {}).map(function (key) {
      var item = deps[key];
      return "<li><strong>" + escapeHtml(item.label || key) + ":</strong> " +
        (item.ready ? "तैयार" : "अभी नहीं") + " — " + escapeHtml(item.nextAction || "") + "</li>";
    }).join("");
  }

  function render(data) {
    qs("openaiDraftState").textContent = data.statusLabel || "बंद";
    qs("openaiDraftState").className = "acc-state " + (data.effectiveProcessing ? "is-on" : "is-off");
    qs("openaiDraftReason").textContent = data.reason || "";
    qs("openaiDraftNext").textContent = data.nextAction || "";
    qs("openaiDraftKeyLine").textContent = data.keyConfigured
      ? "कुंजी सेट है (" + (data.keySource === "environment" ? "सर्वर एनवायरनमेंट" : "सर्वर फ़ाइल") + "), आखिरी 4: " + (data.keyLast4 || "••••")
      : "कुंजी सेट नहीं है।";
    qs("openaiDraftSwitch").checked = data.processingEnabled === true;
    qs("openaiDraftSwitchLabel").textContent = data.processingEnabled ? "स्विच चालू, असरदार प्रोसेसिंग " + (data.effectiveProcessing ? "चालू" : "बंद") : "स्विच बंद";
    var model = qs("openaiDraftModel");
    model.innerHTML = (data.models || []).map(function (item) {
      return '<option value="' + escapeHtml(item) + '">' + escapeHtml(item) + "</option>";
    }).join("");
    model.value = data.model || "";
    qs("openaiDraftInputLimit").value = data.limits && data.limits.maxInputChars ? data.limits.maxInputChars : 120000;
    qs("openaiDraftOutputLimit").value = data.limits && data.limits.maxOutputTokens ? data.limits.maxOutputTokens : 2048;
    qs("openaiDraftConnection").textContent = (data.connectionStatus || "not_tested") + " · " + formatTime(data.connectionCheckedAt);
    qs("openaiDraftConnectionMessage").textContent = data.connectionMessage || "अभी जाँच नहीं हुई। जाँच OpenAI को कॉल नहीं करती जब पेड AI लॉक हो।";
    qs("openaiDraftLast").textContent = data.lastExecution
      ? formatTime(data.lastExecution.at) + " — " + (data.lastExecution.outcome || "") + " — " + (data.lastExecution.message || "")
      : "अभी कोई प्रोसेसिंग नहीं चली।";
    qs("openaiDraftDeps").innerHTML = depList(data.dependencies);
  }

  async function load() {
    var json = await window.adminSafeFetch("/api/admin/openai-draft/status", {
      method: "GET",
      headers: { Accept: "application/json" }
    });
    if (!json || json.__httpError || json.success !== true) {
      qs("openaiDraftMessage").textContent = "OpenAI सेटिंग नहीं पढ़ी जा सकी।";
      return;
    }
    render(json.data || {});
    var logs = await window.adminSafeFetch("/api/admin/openai-draft/logs", {
      method: "GET",
      headers: { Accept: "application/json" },
      quiet: true
    });
    var entries = logs && logs.data && logs.data.entries ? logs.data.entries : [];
    qs("openaiDraftLog").innerHTML = entries.length
      ? entries.map(function (entry) {
        return "<tr><td>" + escapeHtml(formatTime(entry.at)) + "</td><td>" + escapeHtml(entry.outcome) +
          "</td><td>" + escapeHtml(entry.message) + "</td></tr>";
      }).join("")
      : '<tr><td colspan="3">अभी कोई लॉग नहीं।</td></tr>';
  }

  async function post(url, body) {
    var json = await window.adminSafeFetch(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body || {})
    });
    qs("openaiDraftMessage").textContent = (json && (json.message || (json.data && json.data.reason))) || "सेव नहीं हुआ।";
    if (json && json.data) render(json.data);
    var key = qs("openaiDraftKey");
    if (key) key.value = "";
    return json;
  }

  qs("openaiDraftRefresh").addEventListener("click", function () { load(); });
  qs("openaiDraftConfigForm").addEventListener("submit", function (event) {
    event.preventDefault();
    post("/api/admin/openai-draft/config", {
      processingEnabled: qs("openaiDraftSwitch").checked === true,
      model: qs("openaiDraftModel").value,
      limits: {
        maxInputChars: Number(qs("openaiDraftInputLimit").value),
        maxOutputTokens: Number(qs("openaiDraftOutputLimit").value)
      }
    });
  });
  qs("openaiDraftKeyForm").addEventListener("submit", function (event) {
    event.preventDefault();
    post("/api/admin/openai-draft/config/key", { apiKey: qs("openaiDraftKey").value });
  });
  qs("openaiDraftTest").addEventListener("click", function () {
    post("/api/admin/openai-draft/test", {});
  });
  load().catch(function () {
    qs("openaiDraftMessage").textContent = "OpenAI सेटिंग नहीं पढ़ी जा सकी।";
  });
})();
