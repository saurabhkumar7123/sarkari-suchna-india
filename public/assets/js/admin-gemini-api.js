(function () {
  "use strict";

  const state = { status: null, session: null, acknowledge: false };

  function el(id) { return document.getElementById(id); }

  function message(text, kind) {
    const node = el("geminiApiMessage");
    if (!node) return;
    node.textContent = text || "";
    node.dataset.kind = kind || "";
  }

  async function api(url, options) {
    const response = await window.fetchAdminWithCsrf(url, options || {});
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.success === false) {
      const err = new Error(data.message || "Gemini API request failed");
      err.code = data.code;
      err.body = data;
      throw err;
    }
    return data;
  }

  function connectionLabel(status) {
    if (!status || status.connectionStatus === "unknown") return "Not tested";
    if (status.connectionStatus === "connected") return "Connected";
    return "Failed";
  }

  function paintConnection(status) {
    const node = el("geminiApiConnection");
    if (!node) return;
    const label = connectionLabel(status);
    node.textContent = label;
    node.className = "acc-state " + (label === "Connected" ? "is-ready" : label === "Failed" ? "is-off" : "is-locked");
  }

  function paint(status) {
    state.status = status || null;
    const s = status || {};
    paintConnection(s);
    const line = el("geminiApiStatusLine");
    if (line) {
      line.textContent = [
        s.apiEnabled ? "API: ON" : "API: OFF",
        s.keyConfigured ? "Key saved" : "Key not configured",
        "Requests sent: " + (s.callsSent || 0),
        s.connectionMessage || "No connection test yet",
        s.autoPublishLocked ? "Auto-Publish: LOCKED" : "Auto-Publish: CHECK"
      ].join(" · ");
    }
    const keyMeta = el("geminiApiKeyMeta");
    if (keyMeta) keyMeta.textContent = s.keyConfigured ? "Key saved · ending " + (s.keyLast4 || "····") : "Key: not configured";
    const enabled = el("geminiApiEnabled");
    if (enabled) enabled.checked = s.apiEnabled === true;
    const model = el("geminiApiModel");
    if (model) {
      const current = model.value;
      model.replaceChildren();
      (s.models || []).forEach((name) => {
        const option = document.createElement("option");
        option.value = name;
        option.textContent = name;
        if (name === (s.model || current)) option.selected = true;
        model.appendChild(option);
      });
    }
    const processing = s.processing || {};
    const extraction = s.extraction || {};
    if (el("geminiApiPdf")) el("geminiApiPdf").checked = processing.pdfEnabled !== false;
    if (el("geminiApiImage")) el("geminiApiImage").checked = processing.imageEnabled !== false;
    if (el("geminiApiMaxMb") && document.activeElement !== el("geminiApiMaxMb")) el("geminiApiMaxMb").value = processing.maxFileMb || 12;
    if (el("geminiApiOutputLimit") && document.activeElement !== el("geminiApiOutputLimit")) el("geminiApiOutputLimit").value = extraction.outputLimit || 8192;
    if (el("geminiApiTimeout") && document.activeElement !== el("geminiApiTimeout")) el("geminiApiTimeout").value = Math.round((extraction.timeoutMs || 60000) / 1000);
    if (el("geminiApiTemperature") && document.activeElement !== el("geminiApiTemperature")) el("geminiApiTemperature").value = extraction.temperature != null ? extraction.temperature : 0;
  }

  function settingsBody() {
    const timeoutSeconds = Number(el("geminiApiTimeout").value);
    return {
      apiEnabled: el("geminiApiEnabled").checked === true,
      model: el("geminiApiModel").value,
      processing: {
        pdfEnabled: el("geminiApiPdf").checked === true,
        imageEnabled: el("geminiApiImage").checked === true,
        maxFileMb: Number(el("geminiApiMaxMb").value)
      },
      extraction: {
        outputLimit: Number(el("geminiApiOutputLimit").value),
        timeoutMs: Math.round(timeoutSeconds * 1000),
        temperature: Number(el("geminiApiTemperature").value)
      }
    };
  }

  function cell(text) {
    const td = document.createElement("td");
    td.textContent = text == null || text === "" ? "—" : String(text);
    return td;
  }

  function fillTable(bodyId, rows, columns, emptyText) {
    const body = el(bodyId);
    if (!body) return;
    body.replaceChildren();
    if (!rows.length) {
      const tr = document.createElement("tr");
      const td = cell(emptyText);
      td.colSpan = columns;
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    rows.forEach((row) => {
      const tr = document.createElement("tr");
      row.forEach((value) => tr.appendChild(cell(value)));
      body.appendChild(tr);
    });
  }

  function paintLogs(rows) {
    const list = Array.isArray(rows) ? rows : [];
    fillTable("geminiApiUsageBody", list.map((row) => [
      row.at,
      row.outcome,
      row.network ? "Sent" : "Not sent",
      row.model,
      row.message
    ]), 5, "No API requests yet.");
    const errors = list.filter((row) => row.outcome !== "test_ok" && row.outcome !== "process_ok" && row.outcome !== "sent");
    fillTable("geminiApiErrorBody", errors.map((row) => [row.at, row.outcome, row.message]), 3, "No error logs.");
  }

  function paintJobs(rows) {
    const list = Array.isArray(rows) ? rows : [];
    fillTable("geminiApiJobsBody", list.map((row) => [
      row.title || row.fileName || row.id,
      row.status,
      row.draftId ? "Draft #" + row.draftId : "No draft",
      row.lastError && row.lastError.message ? row.lastError.message : ""
    ]), 4, "No Gemini API documents yet.");
  }

  function paintSession(session) {
    state.session = session || null;
    state.acknowledge = false;
    const form = el("geminiApiDraftForm");
    const summary = el("geminiApiProcessSummary");
    if (!form || !summary) return;
    if (!session) {
      form.hidden = true;
      summary.textContent = "";
      return;
    }
    form.hidden = false;
    const title = session.structured && session.structured.recruitment ? session.structured.recruitment.title : session.title;
    const warnings = session.validation && Array.isArray(session.validation.warnings) ? session.validation.warnings.length : 0;
    summary.textContent = [
      "Session " + session.id,
      "Status: " + session.status,
      title ? "Title: " + title : "Title not found",
      session.validation && session.validation.ok ? "Validation passed" : "Validation needs attention",
      warnings ? warnings + " warning(s)" : ""
    ].filter(Boolean).join(" · ");
  }

  async function reload() {
    const [status, logs, jobs] = await Promise.all([
      api("/api/admin/gemini/status"),
      api("/api/admin/gemini/logs"),
      api("/api/admin/gemini/processing")
    ]);
    paint(status.data);
    paintLogs(logs.data);
    paintJobs(jobs.data);
  }

  async function saveSettings() {
    const data = await api("/api/admin/gemini/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(settingsBody())
    });
    paint(data.data);
    message("Gemini API settings saved.", "ok");
  }

  const keyForm = el("geminiApiKeyForm");
  const settingsForm = el("geminiApiSettingsForm");
  const processForm = el("geminiApiProcessForm");
  if (!keyForm || !settingsForm || !window.fetchAdminWithCsrf) return;

  keyForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const data = await api("/api/admin/gemini/config/key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: el("geminiApiKey").value })
      });
      el("geminiApiKey").value = "";
      paint(data.data);
      message(data.message || "API key saved.", "ok");
    } catch (err) {
      message(err.message, "error");
    }
  });

  el("geminiApiClearKey").addEventListener("click", async () => {
    try {
      const data = await api("/api/admin/gemini/config/key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: "" })
      });
      el("geminiApiKey").value = "";
      paint(data.data);
      message("Saved API key cleared.", "ok");
    } catch (err) {
      message(err.message, "error");
    }
  });

  settingsForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await saveSettings();
    } catch (err) {
      message(err.message, "error");
    }
  });

  el("geminiApiTest").addEventListener("click", async () => {
    try {
      await saveSettings();
      const data = await api("/api/admin/gemini/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      paint(data.data);
      await reload();
      message(data.message || "Connected.", "ok");
    } catch (err) {
      message(err.message, "error");
      try { await reload(); } catch (loadErr) { /* status refresh is optional after a failed test */ }
    }
  });

  processForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const file = el("geminiApiFile").files && el("geminiApiFile").files[0];
    if (!file) {
      message("Choose a PDF or image first.", "error");
      return;
    }
    await saveSettings();
    const body = new FormData();
    body.append("kind", el("geminiApiKind").value);
    body.append("file", file);
    try {
      const data = await api("/api/admin/gemini/process", { method: "POST", body });
      paintSession(data.data && data.data.session);
      await reload();
      message(data.message || "Processing finished.", "ok");
    } catch (err) {
      paintSession(null);
      message(err.message, "error");
      try { await reload(); } catch (loadErr) { /* history refresh is optional */ }
    }
  });

  el("geminiApiApprove").addEventListener("click", async () => {
    if (!state.session) return;
    try {
      const data = await api("/api/admin/gemini/sessions/" + state.session.id + "/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve", note: "Approved from Gemini API" })
      });
      paintSession(data.data);
      await reload();
      message("Approved for a Generator draft. Nothing was published.", "ok");
    } catch (err) {
      message(err.message, "error");
    }
  });

  el("geminiApiCreateDraft").addEventListener("click", async () => {
    if (!state.session) return;
    const recruitmentId = el("geminiApiRecruitmentId").value.trim();
    try {
      const data = await api("/api/admin/gemini/sessions/" + state.session.id + "/draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          acknowledgeDuplicates: state.acknowledge === true,
          recruitmentId: recruitmentId || null
        })
      });
      paintSession(data.data && data.data.session);
      await reload();
      message((data.message || "Draft created.") + (data.data && data.data.generatorHref ? " Open " + data.data.generatorHref : ""), "ok");
    } catch (err) {
      if (err.code === "gemini_duplicate" || err.code === "gemini_weak_identity") {
        state.acknowledge = true;
        message(err.message + " Click Create Generator draft again to confirm.", "error");
        return;
      }
      message(err.message, "error");
    }
  });

  el("geminiApiRefresh").addEventListener("click", () => {
    reload().then(() => message("Gemini API status refreshed.", "ok")).catch((err) => message(err.message, "error"));
  });

  reload().catch((err) => message(err.message || "Gemini API settings could not be loaded.", "error"));
})();
