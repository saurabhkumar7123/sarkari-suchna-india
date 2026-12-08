(function () {
  "use strict";

  var API = "/api/admin/automation-control-center/advanced-settings";
  var catalog = null;
  var activeSection = "all";
  var inflight = false;
  var pending = null;
  var dialogCommit = false;

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function status(message) {
    var node = document.getElementById("advStatus");
    if (node) node.textContent = message || "";
  }

  async function request(url, options) {
    var headers = { Accept: "application/json", ...(options && options.headers ? options.headers : {}) };
    if (options && options.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    if (typeof window.getAdminCsrfToken === "function" && options && options.method && options.method !== "GET") {
      headers["X-CSRF-Token"] = await window.getAdminCsrfToken();
    }
    var res = await fetch(url, {
      credentials: "include",
      method: (options && options.method) || "GET",
      headers: headers,
      body: options && options.body ? options.body : undefined
    });
    var payload = null;
    try {
      payload = await res.json();
    } catch (err) {
      payload = null;
    }
    if (!res.ok || !payload || payload.success !== true) {
      var error = new Error((payload && payload.message) || "Request failed.");
      error.status = res.status;
      error.payload = payload || {};
      throw error;
    }
    return payload.data;
  }

  function badgeClass(access) {
    if (access === "EDITABLE") return "is-edit";
    if (access === "LOCKED") return "is-lock";
    if (access === "NOT CONFIGURED") return "is-missing";
    if (access === "UNAVAILABLE") return "is-off";
    return "is-read";
  }

  function findField(id) {
    return (catalog.fields || []).find(function (row) { return row.id === id; }) || null;
  }

  function parseDraft(row, raw) {
    if (row.fieldType === "boolean") {
      if (raw !== "true" && raw !== "false") {
        return { ok: false, message: row.label + ": यह value allowed range में नहीं है. मान्य: ON या OFF." };
      }
      return { ok: true, value: raw === "true", message: "Configuration valid है." };
    }
    if (row.fieldType === "integer") {
      if (raw === "") return { ok: false, message: row.label + ": यह field भरना जरूरी है." };
      if (!/^(0|[1-9]\d*)$/.test(raw)) {
        return { ok: false, message: row.label + ": कृपया सही numeric value भरें." };
      }
      var integer = Number(raw);
      if (!Number.isInteger(integer) || integer < row.min || integer > row.max) {
        return { ok: false, message: row.label + ": यह value allowed range में नहीं है. मान्य सीमा: " + row.allowedText };
      }
      return { ok: true, value: integer, message: "Configuration valid है." };
    }
    if (row.fieldType === "number") {
      if (raw === "") return { ok: false, message: row.label + ": यह field भरना जरूरी है." };
      if (!/^(0|[1-9]\d*)(\.\d)?$/.test(raw)) {
        return { ok: false, message: row.label + ": कृपया सही numeric value भरें." };
      }
      var number = Number(raw);
      var tenth = Math.abs(number * 10 - Math.round(number * 10)) < 1e-8;
      if (!Number.isFinite(number) || number < row.min || number > row.max || !tenth) {
        return { ok: false, message: row.label + ": यह value allowed range में नहीं है. मान्य सीमा: " + row.allowedText };
      }
      return { ok: true, value: number, message: "Configuration valid है." };
    }
    if (row.fieldType === "enum") {
      var match = (row.options || []).find(function (option) { return String(option.value) === String(raw); });
      if (!match) {
        var numericOptions = (row.options || []).length > 0 && (row.options || []).every(function (option) { return typeof option.value === "number"; });
        if (numericOptions && !/^(0|[1-9]\d*)$/.test(raw)) {
          return { ok: false, message: row.label + ": कृपया सही numeric value भरें." };
        }
        return { ok: false, message: row.label + ": यह value allowed range में नहीं है. मान्य: " + row.allowedText };
      }
      return { ok: true, value: match.value, message: "Configuration valid है." };
    }
    if (row.fieldType === "secret") {
      if (!raw) return { ok: false, message: row.label + ": यह field भरना जरूरी है." };
      if (raw !== raw.trim()) return { ok: false, message: row.label + ": Key के आगे या पीछे space नहीं होना चाहिए. कुछ भी save नहीं हुआ." };
      if (raw.length < 8 || raw.length > 256) {
        return { ok: false, message: row.label + ": यह value allowed range में नहीं है. मान्य सीमा: " + row.allowedText };
      }
      return { ok: true, value: raw, message: "Configuration valid है." };
    }
    return { ok: false, message: row.label + ": यह field edit नहीं हो सकता." };
  }

  function editorHtml(row) {
    if (row.fieldType === "action") return "";
    if (row.fieldType === "boolean") {
      var current = row.currentValue === true ? "true" : "false";
      return '<label>New value<select data-input>' +
        '<option value="true"' + (current === "true" ? " selected" : "") + '>ON</option>' +
        '<option value="false"' + (current === "false" ? " selected" : "") + '>OFF</option>' +
        "</select></label>";
    }
    if (row.fieldType === "enum") {
      var known = (row.options || []).some(function (option) { return option.value === row.currentValue; });
      var placeholder = known ? "" : '<option value="" selected disabled>' + esc(row.displayValue) + " (current)</option>";
      var options = (row.options || []).map(function (option) {
        var selected = option.value === row.currentValue ? " selected" : "";
        return '<option value="' + esc(option.value) + '"' + selected + ">" + esc(option.label) + "</option>";
      }).join("");
      return "<label>New value<select data-input>" + placeholder + options + "</select></label>";
    }
    if (row.fieldType === "secret") {
      return '<label>Editable value<input data-input type="password" autocomplete="new-password" placeholder="New key" spellcheck="false"></label>';
    }
    var numeric = row.fieldType === "integer" || row.fieldType === "number";
    return '<label>New value<input data-input type="text" inputmode="' + (numeric ? "decimal" : "text") + '" value="' + esc(row.currentValue == null ? "" : row.currentValue) + '" spellcheck="false"></label>';
  }

  function draftLabel(row, parsed, raw) {
    if (!parsed.ok) return raw === "" ? "—" : raw;
    if (row.fieldType === "boolean") return parsed.value ? "ON" : "OFF";
    if (row.fieldType === "enum") {
      var chosen = (row.options || []).find(function (option) { return option.value === parsed.value; });
      return chosen ? chosen.label : String(parsed.value);
    }
    if (row.fieldType === "secret") return "New key";
    if (row.suffix) return parsed.value + " " + row.suffix;
    return String(parsed.value);
  }

  function cardHtml(row) {
    var editable = row.access === "EDITABLE" && row.fieldType !== "action";
    var action = row.fieldType === "action";
    var saved = row.savedDisplay || row.displayValue;
    return '<article class="adv-card" data-field-id="' + esc(row.id) + '" data-section="' + esc(row.section) + '">' +
      '<header class="adv-card__head"><h3>' + esc(row.label) + '</h3><span class="adv-badge ' + badgeClass(row.access) + '">' + esc(row.access) + "</span></header>" +
      '<p class="adv-related">Related control: ' + esc(row.relatedControl || row.section) + "</p>" +
      (row.description ? "<p>" + esc(row.description) + "</p>" : "") +
      '<dl class="adv-meta"><div><dt>Current value</dt><dd>' + esc(row.displayValue) + "</dd></div>" +
      "<div><dt>Saved value</dt><dd>" + esc(saved) + "</dd></div>" +
      (editable ? '<div><dt>New value</dt><dd data-new-value>' + esc(saved) + "</dd></div>" : "") +
      (row.min != null ? "<div><dt>Minimum</dt><dd>" + esc(row.min) + "</dd></div>" : "") +
      (row.max != null ? "<div><dt>Maximum</dt><dd>" + esc(row.max) + "</dd></div>" : "") +
      "<div><dt>Allowed</dt><dd>" + esc(row.allowedText || "—") + "</dd></div>" +
      "<div><dt>Effect</dt><dd>" + esc(row.effect || "—") + "</dd></div>" +
      "<div><dt>Restart</dt><dd>" + esc(row.restart || "—") + "</dd></div>" +
      "<div><dt>Status</dt><dd>" + esc(row.access) + "</dd></div></dl>" +
      (row.accessReason ? '<p class="adv-reason">' + esc(row.accessReason) + "</p>" : "") +
      (row.href ? '<p><a href="' + esc(row.href) + '">Open</a></p>' : "") +
      (editable ? editorHtml(row) : "") +
      '<p class="adv-validation" data-validation>' + esc(row.validationStatus || "") + "</p>" +
      (editable
        ? '<div class="adv-actions"><button type="button" class="header-action-btn" data-save disabled>Save</button><button type="button" class="header-action-btn header-action-btn--ghost" data-cancel>Cancel</button></div>'
        : "") +
      (action && row.id === "backend.redis.test"
        ? '<div class="adv-actions"><button type="button" class="header-action-btn" data-redis-test>Test connection</button></div>'
        : "") +
      (action && row.id === "gemini.connectionTest"
        ? '<div class="adv-actions"><button type="button" class="header-action-btn" data-gemini-test>Test connection</button></div>'
        : "") +
      (action && row.id === "logs.diagnostic"
        ? '<div class="adv-actions"><button type="button" class="header-action-btn" data-report>Build report</button></div>'
        : "") +
      "<details><summary>Technical details</summary><p>" + esc(row.details || "No extra detail.") + "</p>" +
      (row.api ? "<p>API: " + esc(row.api.method) + " " + esc(row.api.path) + "</p>" : "<p>No save API.</p>") +
      "</details></article>";
  }

  function renderSafety() {
    var safety = catalog.safety || {};
    var node = document.getElementById("advSafety");
    node.innerHTML =
      '<span class="adv-badge ' + (safety.automationMaster ? "is-lock" : "is-read") + '">Master ' + (safety.automationMaster ? "ON" : "OFF") + "</span>" +
      '<span class="adv-badge is-read">Mode ' + esc(safety.mode || "—") + "</span>" +
      '<span class="adv-badge ' + (safety.emergencyStop ? "is-lock" : "is-read") + '">Emergency Stop ' + (safety.emergencyStop ? "ON" : "OFF") + "</span>" +
      '<span class="adv-badge is-lock">Auto-Publish LOCKED</span>' +
      '<span class="adv-badge is-lock">Admin YES required</span>';
  }

  function renderNav() {
    var nav = document.getElementById("advNav");
    var buttons = [{ id: "all", title: "All" }].concat(catalog.sections || []);
    nav.innerHTML = buttons.map(function (section) {
      var pressed = (section.id || "all") === activeSection;
      return '<button type="button" data-section="' + esc(section.id) + '"' + (pressed ? ' aria-current="true"' : "") + ">" + esc(section.title || "All") + "</button>";
    }).join("");
  }

  function visible(row, query) {
    if (activeSection !== "all" && row.section !== activeSection) return false;
    if (!query) return true;
    var hay = (row.label + " " + row.section + " " + (row.relatedControl || "") + " " + (row.group || "") + " " + row.access + " " + row.displayValue + " " + (row.description || "")).toLowerCase();
    return hay.indexOf(query) !== -1;
  }

  function renderFields() {
    var query = String((document.getElementById("advSearch") || {}).value || "").trim().toLowerCase();
    var rows = (catalog.fields || []).filter(function (row) {
      return row.visible !== false && visible(row, query);
    });
    var host = document.getElementById("advFields");
    if (!rows.length) {
      host.innerHTML = '<p class="acc-note">No settings match this search.</p>';
      renderLogs();
      return;
    }
    var chunks = [];
    var current = null;
    rows.forEach(function (row) {
      if (!current || current.id !== row.section) {
        var section = (catalog.sections || []).find(function (item) { return item.id === row.section; });
        current = { id: row.section, section: section || null, group: "", cards: [] };
        chunks.push(current);
      }
      var groupHtml = "";
      if (row.group && row.group !== current.group) {
        groupHtml = '<h3 class="adv-subgroup">' + esc(row.group) + "</h3>";
        current.group = row.group;
      }
      current.cards.push(groupHtml + cardHtml(row));
    });
    host.innerHTML = chunks.map(function (chunk) {
      var title = chunk.section ? chunk.section.title : chunk.id;
      var summary = chunk.section && chunk.section.summary ? '<p class="acc-note">' + esc(chunk.section.summary) + "</p>" : "";
      var back = chunk.section && chunk.section.controlsHref
        ? '<a class="header-action-btn header-action-btn--ghost" href="' + esc(chunk.section.controlsHref) + '">Back to Controls</a>'
        : "";
      return '<section class="adv-group" id="' + esc(chunk.id) + '">' +
        '<div class="adv-group__head"><h2>' + esc(title) + "</h2>" + back + "</div>" +
        summary +
        chunk.cards.join("") +
        "</section>";
    }).join("");
    renderLogs();
  }

  function renderLogs() {
    var box = document.getElementById("advDiagnostics");
    var logs = catalog.diagnostics && Array.isArray(catalog.diagnostics.geminiLogs) ? catalog.diagnostics.geminiLogs : [];
    box.hidden = false;
    var host = document.getElementById("advGeminiLogs");
    if (!logs.length) {
      host.innerHTML = '<p class="acc-note">No Gemini usage rows.</p>';
      return;
    }
    host.innerHTML = "<ul class=\"adv-log-list\">" + logs.map(function (row) {
      return "<li><strong>" + esc(row.outcome || "log") + "</strong> " + esc(row.at || "") + " " + esc(row.message || "") + "</li>";
    }).join("") + "</ul>";
  }

  function render() {
    renderSafety();
    renderNav();
    renderFields();
  }

  function setCardMessage(card, message, ok) {
    var node = card.querySelector("[data-validation]");
    if (!node) return;
    node.textContent = message || "";
    node.classList.toggle("is-bad", ok === false);
    node.classList.toggle("is-ok", ok === true);
  }

  function onEdit(card) {
    var row = findField(card.getAttribute("data-field-id"));
    var input = card.querySelector("[data-input]");
    var save = card.querySelector("[data-save]");
    if (!row || !input || !save) return;
    var parsed = parseDraft(row, input.value);
    var dirty = parsed.ok && parsed.value !== row.currentValue;
    if (row.fieldType === "secret") dirty = parsed.ok;
    var slot = card.querySelector("[data-new-value]");
    if (slot) slot.textContent = draftLabel(row, parsed, input.value);
    setCardMessage(card, parsed.message, parsed.ok);
    save.disabled = inflight || !parsed.ok || !dirty;
  }

  function resetCard(card) {
    var row = findField(card.getAttribute("data-field-id"));
    var input = card.querySelector("[data-input]");
    if (!row || !input) return;
    if (row.fieldType === "boolean") input.value = row.currentValue === true ? "true" : "false";
    else if (row.fieldType === "secret") input.value = "";
    else if (row.fieldType === "enum") input.value = row.currentValue || "";
    else input.value = row.currentValue == null ? "" : String(row.currentValue);
    var slot = card.querySelector("[data-new-value]");
    if (slot) slot.textContent = row.savedDisplay || row.displayValue;
    var save = card.querySelector("[data-save]");
    if (save) save.disabled = true;
    setCardMessage(card, row.fieldType === "secret" ? "" : "Configuration valid है.", row.fieldType !== "secret");
  }

  function unlockCards() {
    document.querySelectorAll("[data-field-id]").forEach(function (card) { onEdit(card); });
  }

  function showDialog(confirmation, onYes) {
    var dialog = document.getElementById("advDialog");
    var body = document.getElementById("advDialogBody");
    body.innerHTML = confirmation.map(function (row) {
      return "<p><strong>" + esc(row.label) + "</strong><br>Old: " + esc(row.oldDisplay) + "<br>New: " + esc(row.newDisplay) +
        "<br>" + esc(row.impact || "") + "</p>";
    }).join("");
    pending = onYes;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "open");
  }

  function closeDialog() {
    var dialog = document.getElementById("advDialog");
    if (typeof dialog.close === "function" && dialog.open) dialog.close();
    else dialog.removeAttribute("open");
  }

  async function saveField(card) {
    if (inflight) return;
    var row = findField(card.getAttribute("data-field-id"));
    var input = card.querySelector("[data-input]");
    var parsed = parseDraft(row, input.value);
    if (!parsed.ok) {
      setCardMessage(card, parsed.message, false);
      return;
    }
    inflight = true;
    card.querySelector("[data-save]").disabled = true;
    status("Checking " + row.label + "…");
    try {
      await request(API, {
        method: "PUT",
        body: JSON.stringify({ confirm: false, changes: [{ id: row.id, value: parsed.value }] })
      });
      status("Server returned success without confirmation. Nothing else was sent.");
    } catch (err) {
      var payload = err.payload || {};
      if (err.status === 409 && payload.code === "confirmation_required") {
        status("Confirmation required. Nothing is saved yet.");
        showDialog(payload.confirmation || [], async function () {
          inflight = true;
          status("Saving " + row.label + "…");
          try {
            var saved = await request(API, {
              method: "PUT",
              body: JSON.stringify({ confirm: true, changes: [{ id: row.id, value: parsed.value }] })
            });
            catalog = saved.catalog || catalog;
            render();
            status(saved.message || "Configuration save हो गई.");
          } catch (saveErr) {
            status((saveErr.payload && saveErr.payload.message) || saveErr.message);
            unlockCards();
          } finally {
            inflight = false;
          }
        });
        return;
      }
      var fields = payload.fields || [];
      var message = (fields[0] && fields[0].message) || payload.message || err.message;
      setCardMessage(card, message, false);
      status(message);
    } finally {
      if (!pending) inflight = false;
    }
  }

  async function redisTest() {
    if (inflight) return;
    inflight = true;
    status("Redis PING… configuration is not changed.");
    try {
      var data = await request(API + "/actions/redis-test", { method: "POST", body: "{}" });
      status(data.message || "Redis test finished.");
    } catch (err) {
      status((err.payload && err.payload.message) || err.message);
    } finally {
      inflight = false;
    }
  }

  async function geminiTest() {
    if (inflight) return;
    showDialog([{
      label: "Gemini connection test",
      oldDisplay: "Not sent",
      newDisplay: "One real Gemini request",
      impact: "यह Telegram message नहीं भेजता और publish नहीं करता. API OFF हो तो request नहीं जाएगी."
    }], async function () {
      inflight = true;
      status("Gemini test requested…");
      try {
        var data = await request("/api/admin/gemini/test", { method: "POST", body: "{}" });
        status((data && data.connectionMessage) || "Gemini test finished.");
        catalog = await request(API, { method: "GET" });
        render();
      } catch (err) {
        status((err.payload && err.payload.message) || err.message);
      } finally {
        inflight = false;
      }
    });
  }

  function buildReport() {
    var lines = ["Advanced Settings diagnostic report", "Generated: " + (catalog.generatedAt || "")];
    var safety = catalog.safety || {};
    lines.push("Master: " + (safety.automationMaster ? "ON" : "OFF"));
    lines.push("Mode: " + (safety.mode || ""));
    lines.push("Auto-Publish: LOCKED");
    lines.push("Manual approval: YES");
    (catalog.fields || []).forEach(function (row) {
      lines.push(row.section + " | " + row.label + " | " + row.access + " | " + row.displayValue);
    });
    var pre = document.getElementById("advReport");
    pre.hidden = false;
    pre.textContent = lines.join("\n");
    status("Diagnostic report built from the loaded catalog. No setting was changed.");
  }

  function sectionFromHash() {
    var hash = String(location.hash || "").replace(/^#/, "");
    if (!hash || !catalog) return "";
    var known = (catalog.sections || []).some(function (section) { return section.id === hash; });
    return known ? hash : "";
  }

  function showSection(sectionId, updateHash) {
    activeSection = sectionId || "all";
    if (updateHash) {
      if (activeSection === "all") history.replaceState(null, "", location.pathname + location.search);
      else history.replaceState(null, "", "#" + activeSection);
    }
    renderNav();
    renderFields();
    if (activeSection !== "all") {
      var node = document.getElementById(activeSection);
      if (node && typeof node.scrollIntoView === "function") node.scrollIntoView({ block: "start" });
    }
  }

  document.getElementById("advNav").addEventListener("click", function (event) {
    var button = event.target.closest("[data-section]");
    if (!button) return;
    showSection(button.getAttribute("data-section"), true);
  });

  document.getElementById("advSearch").addEventListener("input", function () {
    renderFields();
  });

  document.getElementById("advFields").addEventListener("input", function (event) {
    var card = event.target.closest("[data-field-id]");
    if (card) onEdit(card);
  });
  document.getElementById("advFields").addEventListener("change", function (event) {
    var card = event.target.closest("[data-field-id]");
    if (card) onEdit(card);
  });
  document.getElementById("advFields").addEventListener("click", function (event) {
    var card = event.target.closest("[data-field-id]");
    if (!card) return;
    if (event.target.closest("[data-save]")) saveField(card);
    if (event.target.closest("[data-cancel]")) resetCard(card);
    if (event.target.closest("[data-redis-test]")) redisTest();
    if (event.target.closest("[data-gemini-test]")) geminiTest();
    if (event.target.closest("[data-report]")) buildReport();
  });

  document.getElementById("advDialog").addEventListener("close", function () {
    var action = pending;
    var commit = dialogCommit;
    pending = null;
    dialogCommit = false;
    inflight = false;
    if (commit && typeof action === "function") {
      action();
      return;
    }
    status("Save cancelled. Last saved configuration is unchanged.");
    unlockCards();
  });
  document.getElementById("advDialogCancel").addEventListener("click", function () {
    dialogCommit = false;
    closeDialog();
  });
  document.getElementById("advDialogForm").addEventListener("submit", function (event) {
    event.preventDefault();
    dialogCommit = true;
    closeDialog();
  });

  document.getElementById("advRefreshBtn").addEventListener("click", function () {
    load(true);
  });

  async function load() {
    status("Loading Advanced Settings…");
    try {
      catalog = await request(API, { method: "GET" });
      var hashed = sectionFromHash();
      if (hashed) activeSection = hashed;
      render();
      if (hashed) {
        var node = document.getElementById(hashed);
        if (node && typeof node.scrollIntoView === "function") node.scrollIntoView({ block: "start" });
      }
      status("Loaded. Unsaved edits were cleared.");
    } catch (err) {
      status((err.payload && err.payload.message) || err.message || "Advanced Settings could not be loaded.");
    }
  }

  window.addEventListener("hashchange", function () {
    if (!catalog) return;
    showSection(sectionFromHash() || "all", false);
  });

  load();
})();
