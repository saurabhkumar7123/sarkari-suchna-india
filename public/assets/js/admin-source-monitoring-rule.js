/**
 * Official Source Manager — "Monitoring rule & check history" section of the source details dialog.
 *
 * Source type, detection method and limits per source; what each check can and cannot compare;
 * a "Test the rule" panel (no network) and the check history (previous vs current, change reason,
 * first / last detection, errors). Text is inserted with textContent only.
 */
(function () {
  "use strict";

  const API = "/api/admin/automation-control-center/sources";
  const STATUS_LABEL = { used: "Used", unavailable: "Not available", not_used: "Not used", supporting: "Supporting", info: "" };
  const HISTORY_LABEL = { changed: "Change detected", no_change: "No change", baseline: "Starting point", error: "Error", blocked: "Blocked" };

  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    const p = props || {};
    if (p.className) node.className = p.className;
    if (p.text != null) node.textContent = String(p.text);
    if (p.attrs) for (const [k, v] of Object.entries(p.attrs)) if (v != null && v !== false) node.setAttribute(k, v === true ? "" : String(v));
    if (p.on) for (const [k, fn] of Object.entries(p.on)) node.addEventListener(k, fn);
    if (p.value != null) node.value = p.value;
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  async function request(method, url, body) {
    let res;
    try {
      res =
        method === "GET"
          ? await fetch(url, { credentials: "include", cache: "no-store" })
          : await window.fetchAdminWithCsrf(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    } catch {
      return { ok: false, status: 0, body: { message: "Network error" } };
    }
    if (res.status === 401) {
      window.location.href = "/login";
      return { ok: false, status: 401, body: {} };
    }
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok && json.success !== false, status: res.status, body: json };
  }

  function fmt(v) {
    if (!v) return "—";
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
  }

  function itemText(item) {
    if (!item) return "—";
    if (item.title || item.link) return `${item.title || "—"}${item.link ? ` · ${item.link}` : ""}`;
    if (item.contentHash) return `fingerprint ${item.contentHash.slice(0, 12)}…${item.byteLength != null ? ` (${item.byteLength} bytes)` : ""}`;
    return "—";
  }

  function render(section, data) {
    const opts = data.options;
    const edit = { ...data.rule };
    let dirty = false;
    const msg = h("p", { className: "smr-msg", attrs: { role: "status", hidden: true } });
    const say = (text, kind) => {
      msg.hidden = !text;
      msg.className = `smr-msg smr-msg--${kind || "info"}`;
      msg.textContent = text || "";
    };
    const dirtyFlag = h("span", { className: "smr-dirty", text: "Unsaved changes", attrs: { hidden: true } });
    const markDirty = () => {
      dirty = true;
      dirtyFlag.hidden = false;
    };

    const typeSelect = h("select", { attrs: { "aria-label": "Source type" } }, opts.sourceTypes.map((t) => h("option", { value: t.key, text: t.label, attrs: { selected: t.key === edit.sourceType ? true : null } })));
    const typeHelp = h("span", { className: "smr-help" });
    const methodSelect = h("select", { attrs: { "aria-label": "Detection method" } });
    const sizeInput = h("input", { attrs: { type: "number", min: "16", max: String(opts.limits.maxResponseKbCeiling), step: "16", placeholder: `default ${opts.limits.maxResponseKbDefault}` }, value: edit.maxResponseKb != null ? String(edit.maxResponseKb) : "" });
    const timeInput = h("input", { attrs: { type: "number", min: "3", max: String(opts.limits.timeoutSecondsCeiling), step: "1", placeholder: `default ${opts.limits.timeoutSecondsDefault}` }, value: edit.timeoutSeconds != null ? String(edit.timeoutSeconds) : "" });
    const errors = h("ul", { className: "smr-errors", attrs: { hidden: true } });

    function fillMethods() {
      const type = opts.sourceTypes.find((t) => t.key === typeSelect.value) || opts.sourceTypes[0];
      typeHelp.textContent = type.help;
      if (!type.methods.includes(edit.detectionMethod)) edit.detectionMethod = type.methods[0];
      methodSelect.replaceChildren(
        ...type.methods.map((m) => {
          const meta = opts.methods.find((x) => x.key === m) || { label: m };
          return h("option", { value: m, text: meta.label, attrs: { selected: m === edit.detectionMethod ? true : null } });
        })
      );
    }
    fillMethods();
    typeSelect.addEventListener("change", () => {
      edit.sourceType = typeSelect.value;
      fillMethods();
      markDirty();
    });
    methodSelect.addEventListener("change", () => {
      edit.detectionMethod = methodSelect.value;
      markDirty();
    });
    sizeInput.addEventListener("input", markDirty);
    timeInput.addEventListener("input", markDirty);

    const save = async () => {
      const body = {
        sourceType: typeSelect.value,
        detectionMethod: methodSelect.value,
        maxResponseKb: sizeInput.value === "" ? null : Number(sizeInput.value),
        timeoutSeconds: timeInput.value === "" ? null : Number(timeInput.value)
      };
      const ui = window.AdminUI || {};
      const ok = typeof ui.simpleConfirm === "function"
        ? await ui.simpleConfirm({ title: "Save monitoring rule?", details: "The next check of this source uses the new rule. A new fingerprint is recorded as a starting point, not as a change.", confirmLabel: "Save rule" })
        : window.confirm("Save monitoring rule?");
      if (!ok) return;
      const r = await request("PUT", `${API}/${data.sourceId}/monitoring-rule`, body);
      if (!r.ok) {
        errors.hidden = false;
        errors.replaceChildren(...(r.body.errors || [r.body.message || "Could not save"]).map((e) => h("li", { text: e })));
        return;
      }
      errors.hidden = true;
      dirty = false;
      dirtyFlag.hidden = true;
      say(r.body.data.note, "success");
      load(section, data.sourceId);
    };
    const cancel = () => {
      if (dirty && !window.confirm("Discard your unsaved changes?")) return;
      load(section, data.sourceId);
    };

    const capabilities = h(
      "div",
      { className: "smr-capabilities" },
      data.capabilities.map((c) =>
        h(
          "article",
          { className: `smr-capability smr-cap--${c.status}` },
          h("h5", { className: "smr-capability__title", text: c.label }),
          h("span", { className: "smr-capability__status", text: STATUS_LABEL[c.status] != null ? STATUS_LABEL[c.status] : c.status }),
          h("p", { className: "smr-capability__note", text: c.note || "" })
        )
      )
    );

    // Test panel (no network)
    const prevA = h("input", { attrs: { type: "text", maxlength: "500" } });
    const prevB = h("input", { attrs: { type: "text", maxlength: "1000" } });
    const curA = h("input", { attrs: { type: "text", maxlength: "500" } });
    const curB = h("input", { attrs: { type: "text", maxlength: "1000" } });
    const testOut = h("div", { className: "smr-test-out" });
    const testLabels = h("p", { className: "smr-help" });
    const syncTestLabels = () => {
      const listing = methodSelect.value === "listing_title_link";
      testLabels.textContent = listing
        ? "Type the previous and the current newest item (title and link)."
        : "Paste previous and current text (or a SHA-256 fingerprint) — the same text gives the same fingerprint.";
      prevA.placeholder = listing ? "Previous title" : "Previous text or fingerprint";
      curA.placeholder = listing ? "Current title" : "Current text or fingerprint";
      prevB.placeholder = listing ? "Previous link" : "(not used)";
      curB.placeholder = listing ? "Current link" : "(not used)";
      prevB.disabled = curB.disabled = !listing;
    };
    syncTestLabels();
    methodSelect.addEventListener("change", syncTestLabels);
    typeSelect.addEventListener("change", syncTestLabels);
    const runTest = async () => {
      const listing = methodSelect.value === "listing_title_link";
      const side = (a, b) => (listing ? { title: a.value, link: b.value } : /^[a-f0-9]{64}$/i.test(a.value.trim()) ? { contentHash: a.value.trim() } : { content: a.value });
      const r = await request("POST", `${API}/monitoring-rule/preview`, {
        rule: { sourceType: typeSelect.value, detectionMethod: methodSelect.value, maxResponseKb: null, timeoutSeconds: null },
        previous: prevA.value || prevB.value ? side(prevA, prevB) : null,
        current: side(curA, curB)
      });
      if (!r.ok) {
        testOut.replaceChildren(h("p", { className: "smr-errors", text: (r.body.errors || [r.body.message]).join(" · ") }));
        return;
      }
      const d = r.body.data;
      testOut.replaceChildren(
        h("p", null, h("strong", { text: HISTORY_LABEL[d.status] || d.status }), d.changeKind ? ` · ${d.changeKind.replace(/_/g, " ")}` : ""),
        h("p", { className: "smr-help", text: d.reason }),
        h("p", { className: "smr-help", text: d.contentCompared ? "Content was compared." : "Content was NOT compared — only the listing title/link." })
      );
    };

    const hist = (data.history || []).length
      ? h(
          "table",
          { className: "smr-table" },
          h("thead", null, h("tr", null, h("th", { text: "Checked" }), h("th", { text: "Result" }), h("th", { text: "Why" }), h("th", { text: "Previous" }), h("th", { text: "Current" }), h("th", { text: "First / last detection" }))),
          h(
            "tbody",
            null,
            data.history.map((e) =>
              h(
                "tr",
                { className: `smr-h--${e.status}` },
                h("td", { text: `${fmt(e.checkedAt)}${e.repeats > 1 ? ` (+${e.repeats - 1} same, last ${fmt(e.lastCheckedAt)})` : ""}` }),
                h("td", { text: `${HISTORY_LABEL[e.status] || e.status}${e.changeKind ? ` · ${e.changeKind.replace(/_/g, " ")}` : ""}${e.contentCompared ? "" : e.status === "changed" ? " · content not compared" : ""}` }),
                h("td", { text: e.error ? `${e.reason} (${e.error})` : e.reason || "—" }),
                h("td", { text: itemText(e.previous) }),
                h("td", { text: itemText(e.current) }),
                h("td", { text: e.firstDetectedAt ? `${fmt(e.firstDetectedAt)} / ${fmt(e.lastDetectedAt)}${e.detections > 1 ? ` (seen ${e.detections}×, one event)` : ""}` : "—" })
              )
            )
          )
        )
      : h("p", { className: "smr-help", text: "No checks recorded yet. Run a check to see the result here." });

    const compareSection = document.getElementById("accSourceCompareContent");
    section.replaceChildren(
      h("h4", { className: "smr-h", text: "Monitoring rule" }),
      h("p", { className: "smr-help", text: data.safety.note }),
      msg,
      h(
        "div",
        { className: "smr-row" },
        h("label", { className: "smr-field" }, h("span", { text: "Source type" }), typeSelect, typeHelp),
        h("label", { className: "smr-field" }, h("span", { text: "How a change is detected" }), methodSelect),
        h("label", { className: "smr-field" }, h("span", { text: "Max download (KB)" }), sizeInput),
        h("label", { className: "smr-field" }, h("span", { text: "Time limit (seconds)" }), timeInput)
      ),
      errors,
      h(
        "div",
        { className: "smr-row" },
        h("button", { className: "header-action-btn header-action-btn--primary", text: "Save rule", attrs: { type: "button" }, on: { click: save } }),
        h("button", { className: "header-action-btn", text: "Cancel", attrs: { type: "button" }, on: { click: cancel } }),
        dirtyFlag,
        data.storedMeta && data.storedMeta.updatedBy ? h("span", { className: "smr-help", text: `Last saved by ${data.storedMeta.updatedBy} · ${fmt(data.storedMeta.updatedAt)}` }) : h("span", { className: "smr-help", text: data.rule.configured ? "" : "Default rule (listing title + link)." })
      ),
      h("details", { className: "smr-test" }, h("summary", { text: "Test the rule (no website is checked)" }), testLabels, h("div", { className: "smr-row" }, prevA, prevB), h("div", { className: "smr-row" }, curA, curB), h("button", { className: "header-action-btn", text: "Run test", attrs: { type: "button" }, on: { click: runTest } }), testOut),
      h("h4", { className: "smr-h", text: "Check history" }),
      h("div", { className: "smr-table-wrap" }, hist)
    );
    compareSection.replaceChildren(
      h("h4", { className: "smr-h", text: "What this rule can compare" }),
      h("p", { className: "smr-help", text: "Each item shows whether this rule uses, supports, or cannot compare that kind of content." }),
      capabilities
    );
  }

  async function load(section, sourceId) {
    const compareSection = document.getElementById("accSourceCompareContent");
    section.replaceChildren(h("p", { className: "smr-help", text: "Loading monitoring rule…" }));
    compareSection.replaceChildren(h("p", { className: "smr-help", text: "Loading comparison capabilities…" }));
    const r = await request("GET", `${API}/${encodeURIComponent(sourceId)}/monitoring`);
    if (!r.ok) {
      section.replaceChildren(h("p", { className: "smr-errors", text: r.body.message || "Monitoring rule could not be loaded." }));
      compareSection.replaceChildren(h("p", { className: "smr-errors", text: r.body.message || "Comparison capabilities could not be loaded." }));
      return;
    }
    render(section, r.body.data);
  }

  function setupDetailTabs() {
    const tabs = Array.from(document.querySelectorAll("[data-source-detail-tab]"));
    const activate = (tab, focus) => {
      tabs.forEach((item) => {
        const selected = item === tab;
        item.setAttribute("aria-selected", String(selected));
        item.tabIndex = selected ? 0 : -1;
        const panel = document.getElementById(item.getAttribute("aria-controls"));
        if (panel) panel.hidden = !selected;
      });
      if (focus) tab.focus();
      const dialog = document.getElementById("accSourceDetailDialog");
      if (dialog) dialog.scrollTop = 0;
    };
    tabs.forEach((tab, index) => {
      tab.addEventListener("click", () => activate(tab, false));
      tab.addEventListener("keydown", (event) => {
        let next = null;
        if (event.key === "ArrowRight") next = tabs[(index + 1) % tabs.length];
        if (event.key === "ArrowLeft") next = tabs[(index + tabs.length - 1) % tabs.length];
        if (event.key === "Home") next = tabs[0];
        if (event.key === "End") next = tabs[tabs.length - 1];
        if (next) {
          event.preventDefault();
          activate(next, true);
        }
      });
    });
    document.addEventListener("accSourceDetailOpened", () => {
      if (tabs[0]) activate(tabs[0], false);
    });
  }
  setupDetailTabs();

  document.addEventListener("accSourceDetailOpened", (e) => {
    const section = document.getElementById("accSourceRuleSection");
    const id = e && e.detail && e.detail.sourceId;
    if (section && id != null) load(section, id);
  });
})();
