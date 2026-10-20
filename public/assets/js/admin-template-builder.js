/**
 * Template Builder admin UI (/admin/template-builder).
 *
 * Views (hash routes): #templates · #new · #template=<ref> · #process · #run=<id> ·
 * #draft=<id> · #suggestions · #activity. All PDF-derived text is inserted with
 * textContent — never innerHTML. Mutations go through fetchAdminWithCsrf.
 */
(function () {
  "use strict";

  const API = "/api/admin/template-builder";
  const state = { meta: null, list: { page: 1 }, runs: {}, view: null };

  const STATE_TEXT = {
    extracted: "Extracted (unverified)",
    unverified: "Not checkable in PDF",
    missing: "Missing",
    uncertain: "Uncertain",
    conflicting: "Conflicting",
    manually_corrected: "Manually corrected",
    verified: "Verified",
    exception: "Exception"
  };
  const METHOD_TEXT = {
    deterministic_pipeline: "Deterministic extraction",
    ai_grounded: "Local AI (grounded)",
    template_alias: "Template label match",
    vacancy_table: "Vacancy table",
    deterministic_classifier: "Classifier",
    source_configuration: "Source configuration",
    manual: "Manual"
  };
  const EXCEPTION_TEXT = {
    not_stated_in_notice: "Not stated in this notice",
    not_applicable_to_document: "Not applicable to this document",
    stated_in_separate_document: "Stated in a separate official document"
  };

  /* ------------------------------------------------------------------ */
  /* helpers                                                            */
  /* ------------------------------------------------------------------ */

  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    const p = props || {};
    if (p.className) node.className = p.className;
    if (p.text != null) node.textContent = String(p.text);
    if (p.attrs) for (const [k, v] of Object.entries(p.attrs)) if (v != null && v !== false) node.setAttribute(k, v === true ? "" : String(v));
    if (p.on) for (const [k, fn] of Object.entries(p.on)) node.addEventListener(k, fn);
    if (p.value != null) node.value = p.value;
    if (p.checked != null) node.checked = Boolean(p.checked);
    if (p.disabled) node.disabled = true;
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  /** replaceChildren() turns null into the text "null"; optional sections are passed as null. */
  function setChildren(el, ...nodes) {
    el.replaceChildren(...nodes.flat().filter((n) => n != null && n !== false));
  }

  function fmtDate(v) {
    if (!v) return "—";
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
  }

  function safeHttpUrl(value) {
    try {
      const u = new URL(String(value));
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
    } catch {
      return null;
    }
  }

  function familyLabel(key) {
    const f = state.meta && state.meta.families.find((x) => x.key === key);
    return f ? f.label : key || "—";
  }

  async function api(method, path, body, opts = {}) {
    const init = { method, headers: {} };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = method === "GET" ? await fetch(path, { credentials: "include", cache: "no-store" }) : await window.fetchAdminWithCsrf(path, init);
    } catch {
      return { ok: false, status: 0, body: { message: "Network error — is the local server running?" } };
    }
    if (res.status === 401 && !opts.allow401) {
      window.location.href = "/login";
      return { ok: false, status: 401, body: {} };
    }
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok && json.success !== false, status: res.status, body: json };
  }

  function errorText(r) {
    const b = (r && r.body) || {};
    const parts = [b.message || b.error || `Request failed (${r.status})`];
    if (Array.isArray(b.errors)) parts.push(b.errors.map((e) => `${e.path || e.field}: ${e.message}`).join("; "));
    return parts.join(" — ");
  }

  function message(text, kind) {
    const el = document.getElementById("tbMessage");
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = "";
      return;
    }
    el.hidden = false;
    el.className = `tb-message tb-message--${kind || "info"}`;
    el.textContent = text;
  }

  function toast(text, kind) {
    if (window.AdminUI) (kind === "error" ? window.AdminUI.toastError : window.AdminUI.toastSuccess)(text);
    else message(text, kind);
  }

  async function confirmTyped(title, details, word, label) {
    if (window.AdminUI && window.AdminUI.typedConfirm) return window.AdminUI.typedConfirm({ title, details, requireText: word, confirmLabel: label, warnText: "This is recorded in the audit log." });
    return window.prompt(`${title}\n${details}\nType ${word} to confirm`) === word;
  }

  function busy(button, fn) {
    if (!button) return fn();
    if (window.AdminUI && window.AdminUI.withLoading) return window.AdminUI.withLoading(button, fn, "Working…");
    return fn();
  }

  function card(title, ...children) {
    return h("section", { className: "tb-card" }, title ? h("h3", { className: "tb-card__title", text: title }) : null, ...children);
  }

  function dl(rows) {
    const list = h("dl", { className: "tb-kv" });
    for (const [k, v] of rows) {
      if (v === undefined) continue;
      list.appendChild(h("dt", { text: k }));
      list.appendChild(h("dd", null, v instanceof Node ? v : v == null || v === "" ? "—" : String(v)));
    }
    return list;
  }

  function badge(text, kind) {
    return h("span", { className: `tb-badge tb-badge--${kind || "neutral"}`, text });
  }

  function emptyRow(cols, text) {
    return h("tr", null, h("td", { className: "tb-empty", attrs: { colspan: cols }, text }));
  }

  /* ------------------------------------------------------------------ */
  /* routing                                                            */
  /* ------------------------------------------------------------------ */

  const VIEWS = ["Templates", "Template", "Process", "Run", "Draft", "Suggestions", "Activity"];

  function show(view) {
    for (const v of VIEWS) {
      const el = document.getElementById(`tbView${v}`);
      if (el) el.hidden = v !== view;
    }
    const tab = { Templates: "templates", Template: "templates", Process: "process", Run: "process", Draft: "process", Suggestions: "suggestions", Activity: "activity" }[view];
    document.querySelectorAll(".tb-tab").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
    state.view = view;
  }

  function go(hash) {
    if (window.location.hash === hash) route();
    else window.location.hash = hash;
  }

  async function route() {
    message("");
    const hash = decodeURIComponent(window.location.hash.replace(/^#/, ""));
    const [key, value] = hash.split("=");
    if (key === "template" && value) return openTemplate(value);
    if (key === "new") return openNewTemplate(value || "");
    if (key === "run" && value) return openRun(value);
    if (key === "draft" && value) return openDraft(value);
    if (key === "process") return openProcess();
    if (key === "suggestions") return openSuggestions();
    if (key === "activity") return openActivity();
    return openTemplates();
  }

  /* ------------------------------------------------------------------ */
  /* status strip                                                       */
  /* ------------------------------------------------------------------ */

  function renderStatus() {
    const el = document.getElementById("tbStatus");
    if (!el || !state.meta) return;
    const m = state.meta;
    const ai = m.aiAssist || {};
    setChildren(el, 
      h(
        "div",
        { className: "tb-status__row" },
        badge(ai.available ? `AI assistance: local model ${ai.model || ""}` : `AI assistance: unavailable (${ai.reason || "not configured"})`, ai.available ? "info" : "neutral"),
        badge(ai.available ? "Values: deterministic + grounded local AI" : "Values: deterministic extraction only", "neutral"),
        badge(m.automation && m.automation.dormant ? "Automation: dormant" : "Automation: check Control Center", m.automation && m.automation.dormant ? "ok" : "warn"),
        badge(m.automation && m.automation.autoPublishBlocked ? "Auto-Publish: locked OFF" : "Auto-Publish: CHECK", m.automation && m.automation.autoPublishBlocked ? "ok" : "danger"),
        badge(m.tablesReady ? "Storage: ready" : "Storage: migration not applied", m.tablesReady ? "ok" : "danger")
      ),
      m.tablesReady ? null : h("p", { className: "tb-small tb-small--warn", text: "Run `npm run migrate:template-builder:local` (local database only) to enable saving templates and previews. Built-in templates can still be viewed." })
    );
  }

  /* ------------------------------------------------------------------ */
  /* templates list                                                     */
  /* ------------------------------------------------------------------ */

  function kindLabel(t) {
    if (t.system) return "Universal (built-in)";
    return t.scope === "source_profile" ? "Source profile" : "Universal";
  }

  function statusBadge(t) {
    if (t.system) return t.overriddenByActiveUniversal ? badge("built-in (overridden)", "neutral") : badge("active (built-in)", "ok");
    return badge(t.status, t.status === "active" ? "ok" : t.status === "disabled" ? "danger" : "warn");
  }

  function lastTestText(t) {
    if (!t.lastTest) return t.system ? "—" : "Not tested";
    return `${t.lastTest.eligible ? "Eligible" : "Not eligible"} · ${fmtDate(t.lastTest.at)}`;
  }

  async function openTemplates() {
    show("Templates");
    const tbody = document.getElementById("tbTemplateRows");
    setChildren(tbody, emptyRow(9, "Loading…"));
    const q = new URLSearchParams({
      search: document.getElementById("tbSearch").value.trim(),
      family: document.getElementById("tbFilterFamily").value,
      scope: document.getElementById("tbFilterScope").value,
      status: document.getElementById("tbFilterStatus").value,
      page: String(state.list.page || 1),
      limit: "25"
    });
    const r = await api("GET", `${API}/templates?${q}`);
    if (!r.ok) {
      setChildren(tbody, emptyRow(9, errorText(r)));
      return;
    }
    const data = r.body.data;
    const rows = [...data.system, ...data.templates];
    if (!rows.length) {
      setChildren(tbody, emptyRow(9, "No templates match these filters. Create one with “New template”, or clear the filters."));
    } else {
      setChildren(tbody, 
        ...rows.map((t) =>
          h(
            "tr",
            null,
            h("td", null, h("a", { attrs: { href: `#template=${t.ref.replace(/^db:/, "")}` }, text: t.name }), h("div", { className: "tb-small", text: t.templateKey })),
            h("td", { text: t.system ? "All sources" : t.sourceName || t.sourceHost || "All sources" }),
            h("td", { text: familyLabel(t.documentFamily) }),
            h("td", { text: kindLabel(t) }),
            h("td", { text: t.system ? t.versionLabel : t.activeVersionNo ? `v${t.activeVersionNo} active${t.latestVersionNo > t.activeVersionNo ? ` · v${t.latestVersionNo} draft` : ""}` : t.latestVersionNo ? `v${t.latestVersionNo}${t.status === "disabled" ? " · retired" : " draft"}` : "—" }),
            h("td", null, statusBadge(t)),
            h("td", { text: lastTestText(t) }),
            h("td", { text: fmtDate(t.updatedAt) }),
            h(
              "td",
              { className: "tb-actions" },
              h("a", { className: "tb-link-btn", attrs: { href: `#template=${t.ref.replace(/^db:/, "")}` }, text: t.system ? "View / test" : "Edit" }),
              h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Duplicate", on: { click: () => duplicate(t) } })
            )
          )
        )
      );
    }
    renderPager(data.pagination);
    if (!data.tablesReady) message("Saved templates are unavailable until the local migration is applied; built-in templates are shown.", "warn");
  }

  function renderPager(p) {
    const el = document.getElementById("tbPager");
    if (!el || !p) return;
    const pages = Math.max(1, Math.ceil((p.total || 0) / (p.limit || 25)));
    setChildren(el, 
      h("button", { className: "tb-link-btn", attrs: { type: "button" }, disabled: p.page <= 1, text: "← Previous", on: { click: () => ((state.list.page = p.page - 1), openTemplates()) } }),
      h("span", { className: "tb-small", text: ` Page ${p.page} of ${pages} · ${p.total} saved template(s) ` }),
      h("button", { className: "tb-link-btn", attrs: { type: "button" }, disabled: p.page >= pages, text: "Next →", on: { click: () => ((state.list.page = p.page + 1), openTemplates()) } })
    );
  }

  async function duplicate(t) {
    const name = window.prompt("Name for the copy", `${t.name} (copy)`);
    if (!name) return;
    const r = await api("POST", `${API}/templates/${encodeURIComponent(t.ref.replace(/^db:/, ""))}/duplicate`, { name });
    if (!r.ok) return toast(errorText(r), "error");
    toast("Draft copy created — it is not active until tested and activated.");
    go(`#template=${r.body.data.template.id}`);
  }

  /* ------------------------------------------------------------------ */
  /* new template                                                       */
  /* ------------------------------------------------------------------ */

  function familyOptions(selected) {
    return state.meta.families.map((f) => h("option", { attrs: { value: f.key, selected: f.key === selected }, text: `${f.label} (${f.documentTypes.join(", ")})` }));
  }

  function openNewTemplate(prefill) {
    show("Template");
    const view = document.getElementById("tbViewTemplate");
    const name = h("input", { attrs: { type: "text", maxlength: 200, required: true, placeholder: "e.g. SSC notification — CHSL layout" } });
    const family = h("select", null, familyOptions(prefill || "NEW_RECRUITMENT"));
    const scope = h("select", null, h("option", { attrs: { value: "universal" }, text: "Universal (all sources)" }), h("option", { attrs: { value: "source_profile" }, text: "Source-specific profile (one official source)" }));
    const sourceName = h("input", { attrs: { type: "text", maxlength: 200, placeholder: "Official website name" } });
    const sourceUrl = h("input", { attrs: { type: "url", maxlength: 2000, placeholder: "https://… (must be a source configured in Monitoring)" } });
    const status = h("p", { className: "tb-small" });
    const submit = h("button", { className: "header-action-btn", attrs: { type: "submit" }, text: "Create draft template" });
    const form = h(
      "form",
      { className: "tb-form", on: { submit: onSubmit } },
      h("label", { className: "tb-field" }, "Template name", name),
      h("label", { className: "tb-field" }, "Document type", family),
      h("label", { className: "tb-field" }, "Kind", scope),
      h("label", { className: "tb-field" }, "Official website name", sourceName),
      h("label", { className: "tb-field" }, "Official URL", sourceUrl),
      h("p", { className: "tb-small", text: "A typed URL is not trusted on its own: a source profile is only allowed when its host matches a source configured in Monitoring. The new template starts from the universal base fields and is a draft until tested and activated." }),
      h("div", { className: "tb-buttons" }, submit, h("a", { className: "tb-link-btn", attrs: { href: "#templates" }, text: "Cancel" })),
      status
    );
    setChildren(view, card("New template", form));
    async function onSubmit(e) {
      e.preventDefault();
      await busy(submit, async () => {
        const r = await api("POST", `${API}/templates`, { name: name.value.trim(), documentFamily: family.value, scope: scope.value, sourceName: sourceName.value.trim() || null, sourceUrl: sourceUrl.value.trim() || null });
        if (!r.ok) {
          status.textContent = errorText(r);
          status.className = "tb-small tb-small--warn";
          return;
        }
        toast("Draft template created");
        go(`#template=${r.body.data.template.id}`);
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* template editor                                                    */
  /* ------------------------------------------------------------------ */

  function cloneDef(def) {
    return JSON.parse(JSON.stringify(def || { fields: [], tableRules: { validateTotals: true, headerAliases: [] }, extractionHints: "" }));
  }

  function linesOf(text) {
    return String(text || "")
      .split(/\n|,(?![^()]*\))/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function fieldEditorRow(field, readOnly, onRemove) {
    const types = state.meta.fieldTypes;
    const v = field.validation || (field.validation = {});
    const bind = (el, set) => {
      el.addEventListener("change", () => set(el));
      return el;
    };
    const dis = readOnly ? { disabled: true } : {};
    const tr = h(
      "tr",
      { className: field.enabled ? "" : "tb-row--disabled" },
      h("td", null, bind(h("input", { attrs: { type: "checkbox", "aria-label": `Use ${field.key}` }, checked: field.enabled, ...dis }), (el) => ((field.enabled = el.checked), tr.classList.toggle("tb-row--disabled", !el.checked)))),
      h("td", null, bind(h("input", { attrs: { type: "text", maxlength: 120 }, value: field.label, ...dis }), (el) => (field.label = el.value.trim())), h("code", { className: "tb-key", text: field.key })),
      h("td", null, bind(h("select", dis, types.map((t) => h("option", { attrs: { value: t, selected: t === field.type }, text: t }))), (el) => (field.type = el.value))),
      h(
        "td",
        null,
        bind(h("select", dis, h("option", { attrs: { value: "required", selected: field.requirement === "required" }, text: "Required" }), h("option", { attrs: { value: "optional", selected: field.requirement !== "required" }, text: "Optional" })), (el) => (field.requirement = el.value)),
        bind(h("input", { attrs: { type: "text", maxlength: 64, placeholder: "one-of group", title: "Fields sharing a group: at least one is required" }, value: field.requiredGroup || "", ...dis }), (el) => (field.requiredGroup = el.value.trim() || null))
      ),
      h("td", null, bind(h("select", dis, state.meta.fieldSources.map((s) => h("option", { attrs: { value: s, selected: s === field.source }, text: s }))), (el) => (field.source = el.value))),
      h("td", null, bind(h("textarea", { attrs: { rows: 2, maxlength: 2400, placeholder: "PDF labels, one per line" }, value: (field.aliases || []).join("\n"), ...dis }), (el) => (field.aliases = linesOf(el.value).slice(0, 20)))),
      h("td", null, bind(h("textarea", { attrs: { rows: 2, maxlength: 500 }, value: field.hints || "", ...dis }), (el) => (field.hints = el.value))),
      h(
        "td",
        { className: "tb-validation" },
        bind(h("input", { attrs: { type: "text", maxlength: 200, placeholder: "regex pattern" }, value: v.pattern || "", ...dis }), (el) => (v.pattern = el.value || null)),
        bind(h("input", { attrs: { type: "number", placeholder: "min" }, value: v.min != null ? v.min : "", ...dis }), (el) => (v.min = el.value === "" ? null : Number(el.value))),
        bind(h("input", { attrs: { type: "number", placeholder: "max" }, value: v.max != null ? v.max : "", ...dis }), (el) => (v.max = el.value === "" ? null : Number(el.value))),
        bind(h("input", { attrs: { type: "text", placeholder: "allowed hosts (URL)" }, value: (v.allowedHosts || []).join(", "), ...dis }), (el) => (v.allowedHosts = linesOf(el.value)))
      ),
      h("td", null, !readOnly && onRemove ? h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Remove", on: { click: onRemove } }) : null)
    );
    return tr;
  }

  async function openTemplate(ref) {
    show("Template");
    const view = document.getElementById("tbViewTemplate");
    setChildren(view, card(null, h("p", { text: "Loading template…" })));
    const r = await api("GET", `${API}/templates/${encodeURIComponent(ref)}`);
    if (!r.ok) {
      setChildren(view, card("Template", h("p", { className: "tb-small tb-small--warn", text: errorText(r) }), h("a", { attrs: { href: "#templates" }, text: "← Back to templates" })));
      return;
    }
    const { template, versions, tests, audit } = r.body.data;
    const system = Boolean(template.system);
    const draftVersion = versions.find((x) => x.state === "draft");
    const activeVersion = versions.find((x) => x.state === "active");
    const editing = draftVersion || activeVersion || versions[0] || template.version;
    const def = cloneDef(editing.definition);
    const readOnly = system;

    const header = card(
      template.name,
      dl([
        ["Kind", kindLabel(template)],
        ["Document type", `${familyLabel(template.documentFamily)} (${(template.documentTypes || (state.meta.families.find((f) => f.key === template.documentFamily) || {}).documentTypes || []).join(", ")})`],
        ["Source", system ? "All sources" : template.scope === "source_profile" ? h("span", null, template.sourceName || template.sourceHost || "—", template.sourceUrl && safeHttpUrl(template.sourceUrl) ? h("span", { className: "tb-small", text: ` · ${template.sourceHost}` }) : null) : "All sources"],
        ["Status", system ? "Built-in, always available as the universal fallback" : `${template.status}${template.activeVersionNo ? ` · active v${template.activeVersionNo}` : ""}`],
        ["Editing", system ? `read-only ${editing.label || ""}` : draftVersion ? `draft v${draftVersion.versionNo}` : `v${editing.versionNo} (${editing.state}) — saving creates a new draft version`]
      ]),
      h(
        "div",
        { className: "tb-buttons" },
        h("a", { className: "tb-link-btn", attrs: { href: "#templates" }, text: "← Templates" }),
        h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: system ? "Duplicate to edit" : "Duplicate", on: { click: () => duplicate(template) } })
      )
    );

    const metaCard = system ? null : metaEditor(template);

    const fieldsBody = h("tbody");
    const renderRows = () => setChildren(fieldsBody, ...def.fields.map((f, i) => fieldEditorRow(f, readOnly, readOnly ? null : () => (def.fields.splice(i, 1), renderRows()))));
    renderRows();
    const fieldsTable = h(
      "div",
      { className: "tb-table-wrap" },
      h(
        "table",
        { className: "tb-table tb-table--editor" },
        h("thead", null, h("tr", null, ...["Use", "Field", "Type", "Required", "Source", "PDF labels (aliases)", "Extraction hints", "Validation", ""].map((t) => h("th", { attrs: { scope: "col" }, text: t })))),
        fieldsBody
      )
    );
    const addControls = readOnly ? null : addFieldControls(def, renderRows, template.documentFamily);
    const validateTotals = h("input", { attrs: { type: "checkbox" }, checked: def.tableRules && def.tableRules.validateTotals !== false, disabled: readOnly, on: { change: (e) => (def.tableRules.validateTotals = e.target.checked) } });
    const headerAliases = h("textarea", { attrs: { rows: 2, maxlength: 2400, placeholder: "Table header labels, one per line" }, value: ((def.tableRules && def.tableRules.headerAliases) || []).join("\n"), disabled: readOnly, on: { change: (e) => (def.tableRules.headerAliases = linesOf(e.target.value).slice(0, 30)) } });
    const hints = h("textarea", { attrs: { rows: 3, maxlength: 2000, placeholder: "Notes for reviewers / a future approved AI provider. Hints never override validation." }, value: def.extractionHints || "", disabled: readOnly, on: { change: (e) => (def.extractionHints = e.target.value) } });
    const changeNote = h("input", { attrs: { type: "text", maxlength: 1000, placeholder: "What changed (optional)" }, disabled: readOnly });
    const saveStatus = h("p", { className: "tb-small" });
    const saveBtn = h("button", { className: "header-action-btn", attrs: { type: "button" }, text: draftVersion ? `Save draft v${draftVersion.versionNo}` : "Save as new draft version", disabled: readOnly, on: { click: () => save() } });

    async function save() {
      await busy(saveBtn, async () => {
        const r2 = await api("PUT", `${API}/templates/${template.id}/draft`, { definition: def, versionId: draftVersion ? draftVersion.id : null, changeNote: changeNote.value.trim() || null });
        if (!r2.ok) {
          saveStatus.textContent = errorText(r2);
          saveStatus.className = "tb-small tb-small--warn";
          return;
        }
        toast("Draft saved — test it before activation");
        openTemplate(String(template.id));
      });
    }

    const editorCard = card(
      readOnly ? "Fields (built-in — duplicate to change)" : "Fields",
      h("p", { className: "tb-small", text: "Required fields block publication until a reviewer verifies, corrects or records an allowed exception. Fields sharing a one-of group need only one value. Missing values stay empty — nothing is invented." }),
      fieldsTable,
      addControls,
      h("div", { className: "tb-grid2" }, h("label", { className: "tb-field" }, h("span", null, validateTotals, " Validate vacancy table totals / subtotals"), headerAliases), h("label", { className: "tb-field" }, "Extraction hints", hints)),
      readOnly ? null : h("div", { className: "tb-buttons" }, changeNote, saveBtn),
      saveStatus
    );

    setChildren(view, header, metaCard, editorCard, testCard(template, versions, editing), versionsCard(template, versions), testsCard(tests), auditCard(audit));
  }

  function addFieldControls(def, rerender, family) {
    const present = new Set(def.fields.map((f) => f.key));
    const reg = h("select", null, h("option", { attrs: { value: "" }, text: "Add a registry field…" }), state.meta.registry.filter((x) => !present.has(x.key)).map((x) => h("option", { attrs: { value: x.key }, text: `${x.label} (${x.key}${x.families.includes(family) ? "" : " · other document types"})` })));
    const customKey = h("input", { attrs: { type: "text", maxlength: 64, placeholder: "custom_field_key" } });
    const customLabel = h("input", { attrs: { type: "text", maxlength: 120, placeholder: "Custom field label" } });
    return h(
      "div",
      { className: "tb-buttons" },
      reg,
      h("button", {
        className: "tb-link-btn",
        attrs: { type: "button" },
        text: "Add",
        on: {
          click: () => {
            const e = state.meta.registry.find((x) => x.key === reg.value);
            if (!e) return;
            def.fields.push({ key: e.key, label: e.label, type: e.type, source: e.source, sourceKey: e.key, requirement: "optional", requiredGroup: null, enabled: true, aliases: [...e.aliases], hints: e.hint || "", validation: {} });
            rerender();
          }
        }
      }),
      customKey,
      customLabel,
      h("button", {
        className: "tb-link-btn",
        attrs: { type: "button" },
        text: "Add custom field",
        on: {
          click: () => {
            const key = customKey.value.trim();
            if (!/^[a-z][a-z0-9_]{1,63}$/.test(key) || def.fields.some((f) => f.key === key)) return toast("Custom key: lowercase letters, digits and _ (unique)", "error");
            def.fields.push({ key, label: customLabel.value.trim() || key, type: "text", source: "facts", sourceKey: key, requirement: "optional", requiredGroup: null, enabled: true, aliases: [], hints: "", validation: {} });
            rerender();
            toast("Add at least one PDF label (alias) for the custom field, or set its source to manual.");
          }
        }
      })
    );
  }

  function metaEditor(template) {
    const name = h("input", { attrs: { type: "text", maxlength: 200 }, value: template.name });
    const sourceName = h("input", { attrs: { type: "text", maxlength: 200 }, value: template.sourceName || "" });
    const sourceUrl = h("input", { attrs: { type: "url", maxlength: 2000 }, value: template.sourceUrl || "", disabled: template.scope !== "source_profile" });
    const status = h("p", { className: "tb-small" });
    const btn = h("button", {
      className: "tb-link-btn",
      attrs: { type: "button" },
      text: "Save details",
      on: {
        click: () =>
          busy(btn, async () => {
            const r = await api("PATCH", `${API}/templates/${template.id}`, { name: name.value.trim(), sourceName: sourceName.value.trim() || null, sourceUrl: template.scope === "source_profile" ? sourceUrl.value.trim() || null : null, rowVersion: template.rowVersion });
            if (!r.ok) return (status.textContent = errorText(r));
            toast("Details saved");
            openTemplate(String(template.id));
          })
      }
    });
    return card("Details", h("div", { className: "tb-grid3" }, h("label", { className: "tb-field" }, "Name", name), h("label", { className: "tb-field" }, "Official website name", sourceName), h("label", { className: "tb-field" }, "Official URL (profiles)", sourceUrl)), h("div", { className: "tb-buttons" }, btn), status);
  }

  function docTypeSelect(selected, autoLabel) {
    return h("select", null, h("option", { attrs: { value: "" }, text: autoLabel || "Detect automatically" }), state.meta.documentTypes.map((t) => h("option", { attrs: { value: t, selected: t === selected }, text: t })));
  }

  function testCard(template, versions, editing) {
    const file = h("input", { attrs: { type: "file", accept: ".pdf,application/pdf" } });
    const fromRun = h("input", { attrs: { type: "number", min: 1, placeholder: "or reuse sample from run #" } });
    const sourceUrl = h("input", { attrs: { type: "url", maxlength: 2000, placeholder: "Official URL of this PDF (optional)" }, value: template.sourceUrl || "" });
    const docType = docTypeSelect("", "Detect document type automatically");
    const versionSel = template.system ? null : h("select", null, versions.map((v) => h("option", { attrs: { value: v.id, selected: editing && v.id === editing.id }, text: `v${v.versionNo} (${v.state})` })));
    const status = h("p", { className: "tb-small" });
    const btn = h("button", {
      className: "header-action-btn",
      attrs: { type: "button" },
      text: "Run test",
      on: {
        click: () =>
          busy(btn, async () => {
            if (!file.files[0] && !fromRun.value) return (status.textContent = "Choose a sample PDF or an earlier run number.");
            const fd = new FormData();
            if (file.files[0]) fd.append("pdf", file.files[0]);
            if (fromRun.value) fd.append("fromRunId", fromRun.value);
            if (versionSel) fd.append("versionId", versionSel.value);
            if (sourceUrl.value.trim()) fd.append("sourceUrl", sourceUrl.value.trim());
            if (docType.value) fd.append("documentTypeOverride", docType.value);
            const r = await api("POST", `${API}/templates/${encodeURIComponent(template.ref.replace(/^db:/, ""))}/test`, fd);
            if (!r.ok) return (status.textContent = errorText(r));
            go(`#run=${r.body.data.id}`);
          })
      }
    });
    return card(
      "Test template",
      h("p", { className: "tb-small", text: "Runs the selected version against a real sample PDF. Results show only what the PDF contains — nothing is filled with sample values. Save the draft first; activation needs a passing test of the exact saved definition." }),
      h("div", { className: "tb-grid3" }, h("label", { className: "tb-field" }, "Sample PDF", file), h("label", { className: "tb-field" }, "Earlier sample", fromRun), h("label", { className: "tb-field" }, "Official URL", sourceUrl), h("label", { className: "tb-field" }, "Document type", docType), versionSel ? h("label", { className: "tb-field" }, "Version", versionSel) : null),
      h("div", { className: "tb-buttons" }, btn),
      status
    );
  }

  function versionsCard(template, versions) {
    if (template.system) return null;
    const a = h("select", null, versions.map((v) => h("option", { attrs: { value: v.id }, text: `v${v.versionNo} (${v.state})` })));
    const b = h("select", null, versions.map((v, i) => h("option", { attrs: { value: v.id, selected: i === 0 }, text: `v${v.versionNo} (${v.state})` })));
    if (versions[1]) a.value = String(versions[1].id);
    const diffOut = h("div", { className: "tb-diff" });
    const compare = h("button", {
      className: "tb-link-btn",
      attrs: { type: "button" },
      text: "Compare",
      on: {
        click: async () => {
          const r = await api("GET", `${API}/templates/${template.id}/compare?from=${a.value}&to=${b.value}`);
          if (!r.ok) return setChildren(diffOut, h("p", { text: errorText(r) }));
          const d = r.body.data.diff;
          setChildren(diffOut, 
            h("p", { text: `v${r.body.data.from.versionNo} → v${r.body.data.to.versionNo}: ${d.added.length} added, ${d.removed.length} removed, ${d.changed.length} changed${d.tableRulesChanged ? ", table rules changed" : ""}${d.hintsChanged ? ", hints changed" : ""}` }),
            h("ul", { className: "tb-list" }, ...d.added.map((k) => h("li", { text: `+ ${k}` })), ...d.removed.map((k) => h("li", { text: `− ${k}` })), ...d.changed.map((c) => h("li", { text: `~ ${c.key}: ${c.changes.map((x) => `${x.prop} ${JSON.stringify(x.from)} → ${JSON.stringify(x.to)}`).join("; ")}` })))
          );
        }
      }
    });
    const rows = versions.map((v) =>
      h(
        "tr",
        null,
        h("td", { text: `v${v.versionNo}` }),
        h("td", null, badge(v.state, v.state === "active" ? "ok" : v.state === "draft" ? "warn" : "neutral")),
        h("td", { text: `${fmtDate(v.createdAt)}${v.createdBy ? ` · ${v.createdBy}` : ""}` }),
        h("td", { text: v.changeNote || "—" }),
        h("td", null, v.lastTestRunId ? h("a", { attrs: { href: `#run=${v.lastTestRunId}` }, text: `run #${v.lastTestRunId}` }) : "not tested"),
        h("td", { text: v.activatedAt ? `${fmtDate(v.activatedAt)} · ${v.activatedBy || ""}` : "—" }),
        h("td", { className: "tb-actions" }, v.state !== "active" ? h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Activate…", on: { click: () => activate(template, v) } }) : h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Disable…", on: { click: () => disable(template) } }))
      )
    );
    return card(
      "Versions",
      h("div", { className: "tb-table-wrap" }, h("table", { className: "tb-table" }, h("thead", null, h("tr", null, ...["Version", "State", "Created", "Change note", "Last test", "Activated", ""].map((t) => h("th", { attrs: { scope: "col" }, text: t })))), h("tbody", null, rows))),
      versions.length > 1 ? h("div", { className: "tb-buttons" }, "Compare ", a, " with ", b, compare) : null,
      diffOut
    );
  }

  async function activate(template, version) {
    const ok = await confirmTyped(
      `Activate ${template.name} v${version.versionNo}?`,
      `${template.activeVersionNo ? `v${template.activeVersionNo} is active now and will be superseded (kept in history). ` : ""}New PDFs of this document type${template.scope === "source_profile" ? ` from ${template.sourceHost}` : ""} will use this version. Drafts are still reviewed and published by a person.`,
      "ACTIVATE",
      "Activate"
    );
    if (!ok) return;
    const r = await api("POST", `${API}/templates/${template.id}/activate`, { versionId: version.id, expectedActiveVersionId: template.activeVersionId || null, confirm: true });
    if (!r.ok) return toast(errorText(r), "error");
    toast(`v${version.versionNo} is active`);
    openTemplate(String(template.id));
  }

  async function disable(template) {
    const ok = await confirmTyped(`Disable ${template.name}?`, "PDFs will fall back to the universal template for this document type. History is kept.", "DISABLE", "Disable");
    if (!ok) return;
    const r = await api("POST", `${API}/templates/${template.id}/disable`, { confirm: true });
    if (!r.ok) return toast(errorText(r), "error");
    toast("Template disabled");
    openTemplate(String(template.id));
  }

  function testsCard(tests) {
    if (!tests || !tests.length) return card("Test history", h("p", { className: "tb-small", text: "No tests yet." }));
    return card(
      "Test history",
      h(
        "div",
        { className: "tb-table-wrap" },
        h(
          "table",
          { className: "tb-table" },
          h("thead", null, h("tr", null, ...["Run", "When", "Sample", "Document type", "Missing required", "Evidence", "Activation"].map((t) => h("th", { attrs: { scope: "col" }, text: t })))),
          h(
            "tbody",
            null,
            tests.map((t) => h("tr", null, h("td", null, h("a", { attrs: { href: `#run=${t.id}` }, text: `#${t.id}` })), h("td", { text: fmtDate(t.createdAt) }), h("td", { text: t.sampleName || t.sampleSha256.slice(0, 12) }), h("td", { text: t.documentType || "—" }), h("td", { text: String(t.missingRequiredCount) }), h("td", { text: t.evidenceCoverage != null ? `${t.evidenceCoverage}%` : "—" }), h("td", null, badge(t.activationEligible ? "eligible" : "not eligible", t.activationEligible ? "ok" : "warn"))))
          )
        )
      )
    );
  }

  function auditCard(rows) {
    if (!rows || !rows.length) return null;
    return card("Audit history", h("ul", { className: "tb-list" }, rows.slice(0, 30).map((a) => h("li", { text: `${fmtDate(a.createdAt)} · ${a.actor || "?"} · ${a.action}${a.entity === "version" ? ` (version #${a.entityId})` : ""}` }))));
  }

  /* ------------------------------------------------------------------ */
  /* process PDF                                                        */
  /* ------------------------------------------------------------------ */

  async function openProcess() {
    show("Process");
    const view = document.getElementById("tbViewProcess");
    const sourceName = h("input", { attrs: { type: "text", maxlength: 200, placeholder: "e.g. Staff Selection Commission" } });
    const sourceUrl = h("input", { attrs: { type: "url", maxlength: 2000, placeholder: "Official URL of the PDF or notice page" } });
    const docType = docTypeSelect("", "Detect automatically");
    const file = h("input", { attrs: { type: "file", accept: ".pdf,application/pdf", required: true } });
    const confirmBox = h("input", { attrs: { type: "checkbox" } });
    const status = h("p", { className: "tb-small", attrs: { "aria-live": "polite" } });
    const btn = h("button", { className: "header-action-btn", attrs: { type: "submit" }, text: "Process PDF" });
    const form = h(
      "form",
      { className: "tb-form", on: { submit: onSubmit } },
      h("div", { className: "tb-grid3" }, h("label", { className: "tb-field" }, "Official website name", sourceName), h("label", { className: "tb-field" }, "Official URL", sourceUrl), h("label", { className: "tb-field" }, "Document type", docType), h("label", { className: "tb-field" }, "PDF", file)),
      h("label", { className: "tb-check" }, confirmBox, " Process this PDF now (extraction + preview only — no draft is created yet)"),
      h("div", { className: "tb-buttons" }, btn),
      status
    );
    const recent = h("tbody", null, emptyRow(7, "Loading…"));
    setChildren(view, 
      card("Process an official PDF", h("p", { className: "tb-small", text: "1. Select the PDF and press Process. 2. Check the preview and correct values. 3. Create the draft — it goes to the Generator and the Review Center. Publishing is a separate Manual Publish." }), form),
      card("Recent previews", h("div", { className: "tb-table-wrap" }, h("table", { className: "tb-table" }, h("thead", null, h("tr", null, ...["Run", "When", "PDF", "Document type", "Status", "Blocks", "Draft"].map((t) => h("th", { attrs: { scope: "col" }, text: t })))), recent)))
    );
    async function onSubmit(e) {
      e.preventDefault();
      if (!file.files[0]) return (status.textContent = "Choose a PDF file.");
      if (!confirmBox.checked) return (status.textContent = "Tick the confirmation box to process this PDF.");
      await busy(btn, async () => {
        status.textContent = "Extracting text, tables and links… large or scanned PDFs can take a while.";
        const fd = new FormData();
        fd.append("pdf", file.files[0]);
        fd.append("confirm", "true");
        if (sourceName.value.trim()) fd.append("sourceName", sourceName.value.trim());
        if (sourceUrl.value.trim()) fd.append("sourceUrl", sourceUrl.value.trim());
        if (docType.value) fd.append("documentTypeOverride", docType.value);
        const r = await api("POST", `${API}/runs`, fd);
        if (!r.ok) return (status.textContent = errorText(r));
        go(`#run=${r.body.data.id}`);
      });
    }
    const r = await api("GET", `${API}/runs?purpose=generator_preview&limit=25`);
    if (!r.ok) return setChildren(recent, emptyRow(7, errorText(r)));
    const rows = r.body.data || [];
    setChildren(recent, 
      ...(rows.length
        ? rows.map((x) => h("tr", null, h("td", null, h("a", { attrs: { href: `#run=${x.id}` }, text: `#${x.id}` })), h("td", { text: fmtDate(x.createdAt) }), h("td", { text: x.sampleName || "—" }), h("td", { text: x.documentType || "—" }), h("td", null, badge(x.status.replace(/_/g, " "), x.status === "draft_created" ? "ok" : x.status === "discarded" ? "neutral" : "warn")), h("td", { text: String(x.blockCount) }), h("td", null, x.draftId ? h("a", { attrs: { href: `#draft=${x.draftId}` }, text: `#${x.draftId}` }) : "—")))
        : [emptyRow(7, "No previews yet.")])
    );
  }

  /* ------------------------------------------------------------------ */
  /* run (preview / test result)                                        */
  /* ------------------------------------------------------------------ */

  function valueNode(f) {
    if (f.type === "table") return h("span", { text: Array.isArray(f.value) ? `${f.value.length} table(s) — see Tables` : "—" });
    if (f.value == null) return h("span", { className: "tb-muted", text: f.state === "exception" ? `— (${EXCEPTION_TEXT[f.correction && f.correction.reason] || "exception"})` : "—" });
    if (Array.isArray(f.value)) return h("ul", { className: "tb-list tb-list--tight" }, f.value.slice(0, 12).map((r) => h("li", { text: r.label ? `${r.label}: ${r.value}` : r.value })));
    const url = f.type === "url" ? safeHttpUrl(f.value) : null;
    return url ? h("a", { attrs: { href: url, target: "_blank", rel: "noopener noreferrer" }, text: f.value }) : h("span", { text: f.value });
  }

  function fieldActionPanel(f, submit) {
    const box = h("div", { className: "tb-field-actions" });
    const out = h("p", { className: "tb-small" });
    const run = (body) => submit(body).then((err) => (out.textContent = err || ""));
    const buttons = h("div", { className: "tb-buttons" });
    if (["extracted", "unverified"].includes(f.state)) {
      buttons.appendChild(h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Verify against PDF", on: { click: () => run({ action: "verify" }) } }));
    }
    (f.alternatives || []).forEach((a, i) => buttons.appendChild(h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: `Choose “${String(a.value).slice(0, 40)}” (p${a.page || "?"})`, on: { click: () => run({ action: "choose", alternativeIndex: i }) } })));
    if (f.correction) buttons.appendChild(h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Undo correction", on: { click: () => run({ action: "clear" }) } }));
    box.appendChild(buttons);
    if (f.type !== "table") {
      const isList = f.type === "list";
      const value = h(isList ? "textarea" : "input", { attrs: isList ? { rows: 3, placeholder: "label: value — one row per line" } : { type: "text", maxlength: 2000, placeholder: `Correct value (${f.type})` }, value: isList ? (Array.isArray(f.value) ? f.value.map((r) => (r.label ? `${r.label}: ${r.value}` : r.value)).join("\n") : "") : f.value != null ? String(f.value) : "" });
      const page = h("input", { attrs: { type: "number", min: 1, placeholder: "page" }, value: f.page || "" });
      const evidence = h("input", { attrs: { type: "text", maxlength: 400, placeholder: "Text on that page that shows the value" }, value: f.evidence || "" });
      const note = h("input", { attrs: { type: "text", maxlength: 500, placeholder: "Note (optional)" } });
      box.appendChild(
        h(
          "div",
          { className: "tb-inline-form" },
          value,
          page,
          evidence,
          note,
          h("button", {
            className: "tb-link-btn",
            attrs: { type: "button" },
            text: "Save correction",
            on: {
              click: () => {
                const v = isList
                  ? value.value
                      .split("\n")
                      .map((l) => l.trim())
                      .filter(Boolean)
                      .map((l) => {
                        const m = l.match(/^([^:：]{1,160})[:：]\s*(.+)$/u);
                        return m ? { label: m[1].trim(), value: m[2].trim() } : { label: null, value: l };
                      })
                  : value.value;
                run({ action: "set", value: v, page: page.value ? Number(page.value) : null, evidence: evidence.value || null, note: note.value || null });
              }
            }
          })
        )
      );
    }
    const reason = h("select", null, state.meta.exceptionReasons.map((x) => h("option", { attrs: { value: x }, text: EXCEPTION_TEXT[x] || x })));
    const exNote = h("input", { attrs: { type: "text", maxlength: 500, placeholder: "Why (10+ characters, audited)" } });
    box.appendChild(h("div", { className: "tb-inline-form" }, reason, exNote, h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Record exception", on: { click: () => run({ action: "exception", reason: reason.value, note: exNote.value }) } })));
    box.appendChild(out);
    return box;
  }

  function fieldsTable(result, submitField, submitAlias, onPage) {
    const tbody = h("tbody");
    for (const f of result.fields.filter((x) => x.enabled !== false)) {
      const actionsRow = h("tr", { className: "tb-actions-row", attrs: { hidden: true } });
      const toggle = h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Review…", on: { click: () => (actionsRow.hidden = !actionsRow.hidden) } });
      const row = h(
        "tr",
        { className: `tb-frow tb-frow--${f.state}` },
        h("td", null, h("span", { text: f.label }), h("code", { className: "tb-key", text: f.key })),
        h("td", null, valueNode(f)),
        h("td", { text: f.type }),
        h("td", { text: f.requirement === "required" ? (f.requiredGroup ? `Required · one of ${f.requiredGroup}` : "Required") : "Optional" }),
        h("td", null, f.page ? h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: `p${f.page}`, on: { click: () => onPage(f.page, f.evidence) } }) : "—"),
        h("td", { className: "tb-evidence", text: f.evidence || "—" }),
        h("td", { text: METHOD_TEXT[f.method] || f.method || "—" }),
        h(
          "td",
          null,
          h("span", { className: `tb-state tb-state--${f.state}`, text: STATE_TEXT[f.state] || f.state }),
          f.typeErrors && f.typeErrors.length ? h("div", { className: "tb-small tb-small--warn", text: `type: ${f.typeErrors.join(", ")}` }) : null,
          ...(f.warnings || []).slice(0, 3).map((w) => h("div", { className: "tb-small", text: w })),
          f.method === "ai_grounded" && f.confidence ? h("div", { className: "tb-small", text: `model confidence: ${f.confidence} (not proof)` }) : null,
          f.correction && f.correction.by ? h("div", { className: "tb-small", text: `${f.correction.action} by ${f.correction.by} · ${fmtDate(f.correction.at)}` }) : null
        ),
        h("td", null, toggle)
      );
      actionsRow.appendChild(
        h(
          "td",
          { attrs: { colspan: 9 } },
          fieldActionPanel(f, (body) => submitField(f.key, body)),
          submitAlias && f.type !== "table" && f.type !== "list"
            ? (() => {
                const alias = h("input", { attrs: { type: "text", maxlength: 120, placeholder: "PDF label that identifies this field (mapping)" } });
                return h("div", { className: "tb-inline-form" }, alias, h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Add label mapping & rerun", on: { click: () => submitAlias(f.key, alias.value) } }));
              })()
            : null
        )
      );
      tbody.appendChild(row);
      tbody.appendChild(actionsRow);
    }
    return h("div", { className: "tb-table-wrap" }, h("table", { className: "tb-table tb-table--fields" }, h("thead", null, h("tr", null, ...["Field", "Value", "Type", "Required", "Page", "PDF evidence", "Method", "Validation", ""].map((t) => h("th", { attrs: { scope: "col" }, text: t })))), tbody));
  }

  function blocksNode(result) {
    const blocks = result.publicationBlocks || [];
    const warns = result.publicationWarnings || [];
    return h(
      "div",
      { className: `tb-gate ${blocks.length ? "tb-gate--blocked" : "tb-gate--ok"}` },
      h("strong", { text: blocks.length ? `Publication blocked until resolved (${blocks.length})` : "No template-level block — a person still reviews and publishes" }),
      blocks.length ? h("ul", { className: "tb-list" }, blocks.map((b) => h("li", { text: b.message }))) : null,
      warns.length ? h("ul", { className: "tb-list tb-list--warn" }, warns.map((w) => h("li", { text: w.message }))) : null
    );
  }

  function summaryNode(run, result) {
    const s = result.summary;
    const ex = result.extraction;
    const t = result.template;
    const c = result.classification;
    const tableWarnings = (result.tables || []).flatMap((x) => (x.issues || []).filter((i) => i.severity !== "info"));
    return dl([
      ["Purpose", run.purpose === "template_test" ? "Template test" : "Generator preview"],
      ["Status", run.status.replace(/_/g, " ")],
      ["PDF", `${run.sampleName || "sample.pdf"} · ${ex.pageCount} page(s) · sha256 ${run.sampleSha256.slice(0, 12)}…`],
      ["Document type", `${c.documentType}${c.overridden ? ` (set manually; classifier said ${c.classifiedType})` : ""} · ${c.family || "no template family"} · classifier confidence ${c.confidence}`],
      ["Template", t ? `${t.name}${t.versionNo ? ` v${t.versionNo}` : t.versionLabel ? ` ${t.versionLabel}` : ""} — ${result.selection.level === "built_in" ? "built-in universal" : result.selection.level}${result.selection.reason ? ` (${result.selection.reason.replace(/_/g, " ")})` : ""}` : "none"],
      ["Source", `${result.source.url || "no official URL"} — ${result.source.authorized ? `configured official source${result.source.siteName ? ` (${result.source.siteName})` : ""}` : `not trusted (${(result.source.reason || "unknown").replace(/_/g, " ")})`}`],
      ["Extraction", `${ex.reliable ? "readable" : "UNRELIABLE"}${ex.documentKind ? ` · ${ex.documentKind}` : ""}${ex.ocrPages.length ? ` · OCR on p${ex.ocrPages.join(", p")}` : ""}${ex.languages.length ? ` · ${ex.languages.join("/")}` : ""}${ex.reasons.length ? ` · ${ex.reasons.join(", ")}` : ""}${result.extractionNote ? ` · ${result.extractionNote}` : ""}`],
      ["Values from", result.ai.factsSource === "ai" ? "local AI, grounded against the PDF" : `deterministic extraction (AI: ${result.ai.available ? "available" : `unavailable — ${result.ai.reason || "not configured"}`})`],
      ["Evidence coverage", s.evidenceCoverage != null ? `${s.evidenceCoverage}% (${s.withEvidence}/${s.withValue} values with page + PDF text)` : "no values"],
      ["Missing required", s.missingRequired.length ? s.missingRequired.map((g) => g.keys.join(" / ")).join("; ") : "none"],
      ["Type errors", s.typeErrors.length ? s.typeErrors.map((x) => `${x.key}: ${x.errors.join(", ")}`).join("; ") : "none"],
      ["Conflicts", s.conflicts.length ? s.conflicts.join(", ") : "none"],
      ["Table warnings", tableWarnings.length ? tableWarnings.map((x) => x.message).join(" · ") : "none"],
      ["Review state", result.reviewState ? result.reviewState.replace(/_/g, " ") : undefined],
      ["Duplicate", result.duplicate && result.duplicate.isDuplicate ? `same PDF as ${result.duplicate.draftId ? `draft #${result.duplicate.draftId}` : `update #${result.duplicate.updateId}`}${result.duplicate.confirmedBy ? ` (confirmed by ${result.duplicate.confirmedBy})` : ""}` : undefined],
      ["Activation", result.activation ? `${result.activation.eligible ? "ELIGIBLE" : "NOT eligible"}${result.activation.blockers.length ? ` — ${result.activation.blockers.join("; ")}` : ""}${result.activation.warnings.length ? ` · warnings: ${result.activation.warnings.join("; ")}` : ""}` : undefined],
      ["Configuration", result.configurationError || undefined]
    ]);
  }

  function matchingNode(result, submitMatch, title) {
    const m = result.matching;
    const rid = h("input", { attrs: { type: "number", min: 1, placeholder: "Recruitment ID" } });
    const note = h("input", { attrs: { type: "text", maxlength: 500, placeholder: "Note (required for “new”)" } });
    const out = h("p", { className: "tb-small" });
    const run = (body) => submitMatch(body).then((err) => (out.textContent = err || ""));
    return card(
      title || "Recruitment association",
      h("p", { className: `tb-match tb-match--${m.blocksPublication ? "blocked" : "ok"}`, text: `${m.status.replace(/_/g, " ")} — ${m.message || ""}` }),
      dl([
        ["Match level", m.matchLevel || "—"],
        ["Identity used (from the PDF only)", m.identityEvidence ? Object.entries(m.identityEvidence).filter(([, v]) => v != null).map(([k, v]) => `${k}: ${v}`).join(" · ") || "none" : "none"],
        ["Associated recruitment", m.recruitmentId ? `#${m.recruitmentId}` : "empty"]
      ]),
      m.candidates.length
        ? h("ul", { className: "tb-list" }, m.candidates.map((c) => h("li", null, h("span", { text: `#${c.recruitmentId || c.id} ${c.title || ""} — ${c.level || "?"}${c.score != null ? ` (score ${c.score})` : ""}` }), c.matchedSignals.length ? h("div", { className: "tb-small", text: `matched: ${c.matchedSignals.join(", ")}` }) : null, c.conflictingSignals.length ? h("div", { className: "tb-small tb-small--warn", text: `conflicting: ${c.conflictingSignals.join(", ")}` }) : null, submitMatch && c.recruitmentId ? h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Select this recruitment", on: { click: () => run({ action: "select", recruitmentId: c.recruitmentId, note: note.value || null }) } }) : null)))
        : h("p", { className: "tb-small", text: "No candidate recruitments." }),
      submitMatch
        ? h(
            "div",
            { className: "tb-inline-form" },
            rid,
            note,
            h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Select recruitment", on: { click: () => rid.value && run({ action: "select", recruitmentId: Number(rid.value), note: note.value || null }) } }),
            result.classification.family === "NEW_RECRUITMENT" ? h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Confirm new recruitment", on: { click: () => run({ action: "confirm_new", note: note.value }) } }) : null,
            m.resolution ? h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Clear selection", on: { click: () => run({ action: "clear" }) } }) : null
          )
        : null,
      out
    );
  }

  function tablesNode(result) {
    const nodes = [];
    for (const t of result.tables || []) {
      nodes.push(
        h(
          "div",
          { className: `tb-vtable ${t.ok ? "tb-vtable--ok" : "tb-vtable--warn"}` },
          h("p", null, h("strong", { text: `Page ${t.page}: ${t.ok ? "row and column totals agree" : "not validated — rows are not used as facts"}` }), t.grandTotal != null ? ` · grand total ${t.grandTotal}` : "", t.header ? h("div", { className: "tb-small", text: t.header }) : null),
          h("div", { className: "tb-table-wrap" }, h("table", { className: "tb-table tb-table--compact" }, h("thead", null, h("tr", null, h("th", { text: "Row" }), ...(t.categories || []).map((c) => h("th", { text: c })), h("th", { text: "Row total" }))), h("tbody", null, t.rows.map((r) => h("tr", null, h("td", { text: r.label || "—" }), ...r.numbers.map((n) => h("td", { text: String(n) })), h("td", { text: r.total != null ? String(r.total) : "—" })))))),
          (t.issues || []).filter((x) => x.severity !== "info").length ? h("ul", { className: "tb-list tb-list--warn" }, t.issues.filter((x) => x.severity !== "info").map((x) => h("li", { text: `${x.severity}: ${x.message}` }))) : null
        )
      );
    }
    for (const t of result.rawTables || []) {
      nodes.push(
        h(
          "details",
          { className: "tb-rawtable" },
          h("summary", { text: `Page ${t.page}: extracted table ${t.rowCount} × ${t.columnCount}${t.columnPositions ? ` · column x: ${t.columnPositions.join(", ")}` : " · column positions unknown"}` }),
          h("div", { className: "tb-table-wrap" }, h("table", { className: "tb-table tb-table--compact" }, h("tbody", null, t.rows.map((r) => h("tr", null, r.map((c) => h("td", { text: c || "" })))))))
        )
      );
    }
    return nodes.length ? card("Tables", ...nodes) : null;
  }

  function highlight(text, evidence) {
    const pre = h("pre", { className: "tb-page-text" });
    const src = String(text || "");
    const ev = String(evidence || "").replace(/\s+/g, " ").trim();
    if (!ev) {
      pre.textContent = src;
      return pre;
    }
    const flat = src.replace(/\s+/g, " ");
    let idx = flat.toLowerCase().indexOf(ev.toLowerCase());
    let len = ev.length;
    if (idx < 0 && ev.length > 40) {
      idx = flat.toLowerCase().indexOf(ev.slice(0, 40).toLowerCase());
      len = 40;
    }
    if (idx < 0) {
      pre.textContent = flat;
      pre.appendChild(h("div", { className: "tb-small tb-small--warn", text: "Evidence text not found verbatim on this page." }));
      return pre;
    }
    pre.appendChild(document.createTextNode(flat.slice(0, idx)));
    pre.appendChild(h("mark", { text: flat.slice(idx, idx + len) }));
    pre.appendChild(document.createTextNode(flat.slice(idx + len)));
    return pre;
  }

  function pageViewer(run) {
    const out = h("div", { className: "tb-page-view" });
    const nav = h(
      "div",
      { className: "tb-buttons tb-page-nav" },
      (run.pages || []).map((p) => h("button", { className: "tb-link-btn", attrs: { type: "button", title: `${p.chars} chars${p.ocrUsed ? " · OCR" : ""}${p.status ? ` · ${p.status}` : ""}` }, text: `p${p.page}${p.ocrUsed ? "·OCR" : ""}`, on: { click: () => open(p.page, null) } }))
    );
    async function open(pageNo, evidence) {
      setChildren(out, h("p", { className: "tb-small", text: `Loading page ${pageNo}…` }));
      const r = await api("GET", `${API}/runs/${run.id}/pages/${pageNo}`);
      if (!r.ok) return setChildren(out, h("p", { text: errorText(r) }));
      const pdfLink = run.sampleAvailable ? h("a", { attrs: { href: `${API}/runs/${run.id}/sample.pdf#page=${pageNo}`, target: "_blank", rel: "noopener" }, text: `Open the PDF at page ${pageNo}` }) : h("span", { className: "tb-small", text: "Original PDF not stored" });
      setChildren(out, h("p", null, h("strong", { text: `Page ${pageNo} — extracted text` }), " · ", pdfLink, r.body.data.quality && r.body.data.quality.ocrUsed ? h("span", { className: "tb-small tb-small--warn", text: " · read by OCR" }) : null), highlight(r.body.data.text, evidence));
      out.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    return { node: card("PDF pages · evidence viewer", run.pages && run.pages.length ? nav : h("p", { className: "tb-small", text: "No extracted pages (the PDF could not be read)." }), out), open };
  }

  async function openRun(id) {
    show("Run");
    const view = document.getElementById("tbViewRun");
    setChildren(view, card(null, h("p", { text: "Loading preview…" })));
    const r = await api("GET", `${API}/runs/${encodeURIComponent(id)}`);
    if (!r.ok) return setChildren(view, card("Preview", h("p", { className: "tb-small tb-small--warn", text: errorText(r) })));
    renderRun(r.body.data);
  }

  function renderRun(run) {
    const view = document.getElementById("tbViewRun");
    const result = run.result;
    if (!result) return setChildren(view, card("Preview", h("p", { text: "This run has no result." })));
    const editable = run.status === "previewed";
    const viewer = pageViewer(run);
    const post = async (path, body) => {
      const r = await api("POST", `${API}/runs/${run.id}${path}`, { revision: run.revision, ...body });
      if (!r.ok) {
        toast(errorText(r), "error");
        return errorText(r);
      }
      toast("Updated — extraction and validation were re-run");
      renderRun(r.body.data);
      if (r.body.data.profileSuggestion && r.body.data.profileSuggestion.suggested) message("A source-profile suggestion is waiting in “Profile suggestions”.", "info");
      return null;
    };
    const docType = docTypeSelect(run.documentTypeOverride || "", "Use detected type");
    const header = card(
      run.purpose === "template_test" ? `Template test #${run.id}` : `Preview #${run.id}`,
      summaryNode(run, result),
      blocksNode(result),
      editable
        ? h(
            "div",
            { className: "tb-buttons" },
            h("label", { className: "tb-field" }, "Document type", docType),
            h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Apply document type", on: { click: () => post("/document-type", { documentType: docType.value || null }) } }),
            h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Re-run validation", on: { click: () => post("/revalidate", {}) } }),
            run.sampleAvailable ? h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Re-run extraction", on: { click: () => post("/rerun-extraction", {}) } }) : null,
            !result.extraction.reliable
              ? h("button", {
                  className: "tb-link-btn",
                  attrs: { type: "button" },
                  text: "Acknowledge extraction limits…",
                  on: {
                    click: () => {
                      const note = window.prompt("How were the values checked against the PDF? (10+ characters, audited)");
                      if (note) post("/acknowledge-extraction", { note });
                    }
                  }
                })
              : null,
            h("button", {
              className: "tb-link-btn",
              attrs: { type: "button" },
              text: "Discard preview",
              on: {
                click: async () => {
                  const r = await api("POST", `${API}/runs/${run.id}/discard`, {});
                  if (!r.ok) return toast(errorText(r), "error");
                  go("#process");
                }
              }
            }),
            run.purpose === "generator_preview" ? h("button", { className: "header-action-btn", attrs: { type: "button" }, text: "Create draft…", on: { click: () => createDraft(run) } }) : null
          )
        : h(
            "p",
            null,
            run.draftId ? h("a", { attrs: { href: `#draft=${run.draftId}` }, text: `Draft #${run.draftId} — checks and corrections` }) : `This ${run.purpose === "template_test" ? "test" : "preview"} is ${run.status.replace(/_/g, " ")}.`,
            run.draftId ? " · " : null,
            run.draftId ? h("a", { attrs: { href: `/generator?draftId=${run.draftId}` }, text: "Open in Generator" }) : null,
            run.reviewId ? " · " : null,
            run.reviewId ? h("a", { attrs: { href: `/admin/recruitment-review-queue?id=${run.reviewId}` }, text: `Review Center item #${run.reviewId}` }) : null
          ),
      run.purpose === "template_test" && result.template && result.template.id ? h("p", null, h("a", { attrs: { href: `#template=${result.template.id}` }, text: "← Back to the template" })) : null
    );
    const fields = card(
      "Extracted fields",
      h("p", { className: "tb-small", text: "Each value shows its PDF page and the original text it was read from. Uncertain and conflicting values are kept out of the draft. Corrections keep the previous value in the audit log." }),
      fieldsTable(result, editable ? (key, body) => post(`/fields/${encodeURIComponent(key)}`, body) : () => Promise.resolve("This preview is closed; correct the draft instead."), editable ? (key, alias) => post(`/mapping/${encodeURIComponent(key)}`, { alias }) : null, (page, evidence) => viewer.open(page, evidence))
    );
    setChildren(view, header, fields, matchingNode(result, editable ? (body) => post("/match", body) : null), tablesNode(result), viewer.node);
  }

  async function createDraft(run) {
    const blocks = run.result.publicationBlocks || [];
    const ok = await confirmTyped(
      "Create a draft from this preview?",
      `The draft goes to the Generator and the Review Center. ${blocks.length ? `${blocks.length} item(s) will block publishing until resolved.` : "A person still reviews and publishes it."} Nothing is published.`,
      "CREATE",
      "Create draft"
    );
    if (!ok) return;
    let r = await api("POST", `${API}/runs/${run.id}/create-draft`, { revision: run.revision, confirm: true });
    if (!r.ok && r.body && r.body.code === "DUPLICATE_NOTICE") {
      const again = await confirmTyped("Duplicate notice", `${r.body.message}`, "DUPLICATE", "Create another draft");
      if (!again) return;
      const note = window.prompt("Why is another draft needed for the same PDF? (10+ characters, audited)");
      if (!note) return;
      const fresh = await api("GET", `${API}/runs/${run.id}`);
      const revision = fresh.ok && fresh.body && fresh.body.data ? fresh.body.data.revision : run.revision;
      r = await api("POST", `${API}/runs/${run.id}/create-draft`, { revision, confirm: true, confirmDuplicate: true, note });
    }
    if (!r.ok) return toast(errorText(r), "error");
    toast(r.body.data.created ? `Draft #${r.body.data.draftId} created and queued for review` : r.body.data.message);
    go(`#draft=${r.body.data.draftId}`);
  }

  /* ------------------------------------------------------------------ */
  /* draft checks                                                       */
  /* ------------------------------------------------------------------ */

  async function openDraft(id) {
    show("Draft");
    const view = document.getElementById("tbViewDraft");
    setChildren(view, card(null, h("p", { text: "Loading draft checks…" })));
    const r = await api("GET", `${API}/drafts/${encodeURIComponent(id)}`);
    if (!r.ok) return setChildren(view, card("Draft", h("p", { className: "tb-small tb-small--warn", text: errorText(r) })));
    renderDraft(r.body.data);
  }

  function renderDraft(d) {
    const view = document.getElementById("tbViewDraft");
    const te = d.templateExtraction;
    const editable = d.status === "draft";
    const rerender = h("input", { attrs: { type: "checkbox" } });
    const post = async (body) => {
      const send = (extra) => api("POST", `${API}/drafts/${d.draftId}/corrections`, { ...body, ...(d.runRevision ? { revision: d.runRevision } : {}), rerenderBody: rerender.checked, ...extra });
      let r = await send({});
      if (!r.ok && r.body && r.body.code === "MANUAL_EDITS_WOULD_BE_REPLACED") {
        const replace = await confirmTyped(
          "Replace the edited Generator body?",
          `${r.body.message} The current body is saved in the draft history (server-side) before it is replaced.`,
          "REPLACE",
          "Re-render and replace"
        );
        if (!replace) return "Not re-rendered: the Generator body keeps its manual edits.";
        r = await send({ confirmReplaceManualEdits: true });
      }
      if (!r.ok) {
        toast(errorText(r), "error");
        return errorText(r);
      }
      toast("Draft checks updated");
      renderDraft(r.body.data);
      return null;
    };
    const overview = h("div");
    window.SSITemplateReview.render(overview, { ...te, draftId: d.draftId, recruitmentId: d.recruitmentId, gate: d.gate, reviewNotesStatus: d.reviewNotesStatus || null });
    const result = { fields: te.fields.map((f) => ({ ...f, alternatives: f.alternatives || [], warnings: f.warnings || [] })), template: te.template };
    setChildren(view, 
      card(
        `Draft #${d.draftId} — Template Builder checks`,
        h("p", null, h("a", { attrs: { href: `/generator?draftId=${d.draftId}` }, text: "Open in Generator" }), " · ", h("a", { attrs: { href: `#run=${te.runId}` }, text: `Source preview #${te.runId}` }), " · ", h("a", { attrs: { href: "/admin/recruitment-review-queue" }, text: "Review Center" })),
        editable ? h("label", { className: "tb-check" }, rerender, " Also re-render the draft body from the corrected fields (replaces the Generator text; manual edits need a separate confirmation)") : h("p", { className: "tb-small", text: "Published drafts are history and cannot be corrected." }),
        overview
      ),
      editable ? card("Correct fields", fieldsTable(result, (key, body) => post({ kind: "field", key, ...body }), null, () => go(`#run=${te.runId}`))) : null,
      editable && te.extraction && te.extraction.reliable === false
        ? card(
            "Unreliable extraction",
            h("p", { className: "tb-small", text: "Publishing stays blocked until every required field is verified or corrected and you record how the values were checked." }),
            h("button", {
              className: "tb-link-btn",
              attrs: { type: "button" },
              text: "Acknowledge extraction limits…",
              on: {
                click: () => {
                  const note = window.prompt("How were the values checked against the PDF? (10+ characters, audited)");
                  if (note) post({ kind: "acknowledge_extraction", note });
                }
              }
            })
          )
        : null,
      editable ? matchingNode({ matching: te.matching, classification: te.classification }, (body) => post({ kind: "match", action: body.action, recruitmentId: body.recruitmentId, note: body.note }), "Resolve the recruitment association") : null
    );
  }

  /* ------------------------------------------------------------------ */
  /* suggestions + activity                                             */
  /* ------------------------------------------------------------------ */

  async function openSuggestions() {
    show("Suggestions");
    const view = document.getElementById("tbViewSuggestions");
    setChildren(view, card(null, h("p", { text: "Loading suggestions…" })));
    const r = await api("GET", `${API}/suggestions`);
    if (!r.ok) return setChildren(view, card("Profile suggestions", h("p", { className: "tb-small tb-small--warn", text: errorText(r) })));
    const rows = r.body.data || [];
    setChildren(view, 
      card(
        "Source-profile suggestions",
        h("p", { className: "tb-small", text: "Suggested only when several PDFs from one configured official source share a layout and the universal template had gaps there. Accepting creates a DRAFT profile — it still has to be tested and activated." }),
        rows.length
          ? h(
              "div",
              { className: "tb-suggestions" },
              rows.map((s) => {
                const ev = s.evidence || {};
                const note = h("input", { attrs: { type: "text", maxlength: 1000, placeholder: "Decision note (optional)" } });
                const decide = async (decision) => {
                  const r2 = await api("POST", `${API}/suggestions/${s.id}/decision`, { decision, note: note.value || null });
                  if (!r2.ok) return toast(errorText(r2), "error");
                  toast(decision === "accept" ? "Draft source profile created" : "Suggestion rejected");
                  if (decision === "accept" && r2.body.data.createdTemplateId) go(`#template=${r2.body.data.createdTemplateId}`);
                  else openSuggestions();
                };
                return h(
                  "div",
                  { className: "tb-card tb-card--inner" },
                  h("p", null, h("strong", { text: `${s.sourceHost} · ${familyLabel(s.documentFamily)}` }), " ", badge(s.status, s.status === "pending" ? "warn" : s.status === "accepted" ? "ok" : "neutral")),
                  dl([
                    ["Recurring layout", `${ev.recurrence || "?"} PDFs share fingerprint ${String(s.layoutFingerprint).slice(0, 10)}…`],
                    ["Runs", (ev.runIds || []).map((x) => `#${x}`).join(", ") || "—"],
                    ["Required fields missed by the universal template", (ev.recurringMissingRequired || []).join(", ") || "none"],
                    ["Fields corrected by reviewers", Object.entries(ev.correctedFields || {}).map(([k, n]) => `${k} ×${n}`).join(", ") || "none"],
                    ["Suggested PDF labels", Object.entries(ev.suggestedAliases || {}).map(([k, list]) => `${k}: ${list.join(" | ")}`).join(" · ") || "none"],
                    ["Decision", s.decidedBy ? `${s.status} by ${s.decidedBy} · ${fmtDate(s.decidedAt)}${s.createdTemplateId ? ` · template #${s.createdTemplateId}` : ""}` : undefined]
                  ]),
                  s.status === "pending" ? h("div", { className: "tb-inline-form" }, note, h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Accept (create draft profile)", on: { click: () => decide("accept") } }), h("button", { className: "tb-link-btn", attrs: { type: "button" }, text: "Reject", on: { click: () => decide("reject") } })) : null
                );
              })
            )
          : h("p", { className: "tb-empty", text: "No suggestions. The universal templates are handling the PDFs processed so far." })
      )
    );
  }

  async function openActivity() {
    show("Activity");
    const view = document.getElementById("tbViewActivity");
    setChildren(view, card(null, h("p", { text: "Loading…" })));
    const r = await api("GET", `${API}/audit?limit=100`);
    if (!r.ok) return setChildren(view, card("Activity", h("p", { className: "tb-small tb-small--warn", text: errorText(r) })));
    const rows = r.body.data || [];
    setChildren(view, 
      card(
        "Template Builder audit log",
        rows.length
          ? h("div", { className: "tb-table-wrap" }, h("table", { className: "tb-table" }, h("thead", null, h("tr", null, ...["When", "Who", "Action", "Entity", "Template"].map((t) => h("th", { attrs: { scope: "col" }, text: t })))), h("tbody", null, rows.map((a) => h("tr", null, h("td", { text: fmtDate(a.createdAt) }), h("td", { text: a.actor || "—" }), h("td", { text: a.action }), h("td", null, a.entity === "run" ? h("a", { attrs: { href: `#run=${a.entityId}` }, text: `run #${a.entityId}` }) : a.entity === "draft" ? h("a", { attrs: { href: `#draft=${a.entityId}` }, text: `draft #${a.entityId}` }) : `${a.entity} #${a.entityId}`), h("td", null, a.templateId ? h("a", { attrs: { href: `#template=${a.templateId}` }, text: `#${a.templateId}` }) : "—"))))))
          : h("p", { className: "tb-empty", text: "No activity yet." })
      )
    );
  }

  /* ------------------------------------------------------------------ */
  /* boot                                                               */
  /* ------------------------------------------------------------------ */

  async function boot() {
    const r = await api("GET", `${API}/meta`);
    if (!r.ok) {
      message(errorText(r), "error");
      return;
    }
    state.meta = r.body.data;
    renderStatus();
    const fam = document.getElementById("tbFilterFamily");
    state.meta.families.forEach((f) => fam.appendChild(h("option", { attrs: { value: f.key }, text: f.label })));
    let searchTimer = null;
    document.getElementById("tbSearch").addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => ((state.list.page = 1), openTemplates()), 300);
    });
    ["tbFilterFamily", "tbFilterScope", "tbFilterStatus"].forEach((id) => document.getElementById(id).addEventListener("change", () => ((state.list.page = 1), openTemplates())));
    document.querySelectorAll(".tb-tab").forEach((b) => b.addEventListener("click", () => go(`#${b.dataset.tab}`)));
    document.getElementById("tbNewTemplateBtn").addEventListener("click", () => go("#new"));
    document.getElementById("tbProcessBtn").addEventListener("click", () => go("#process"));
    window.addEventListener("hashchange", route);
    route();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
