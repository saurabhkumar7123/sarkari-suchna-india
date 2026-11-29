/**
 * Draft Templates admin UI (/admin/draft-templates).
 *
 * Exclusive views, one per URL hash:
 *   #list                     saved + built-in templates (management only)
 *   #template=<ref>           one template: built-in (read-only) or custom (edit, versions)
 *   #new=<STAGE>              create a blank template (3-step wizard)
 *   #customize=builtin:<STAGE> create an editable copy of that built-in (same wizard)
 *   #duplicate=<id>           create a copy of a saved custom template (same wizard)
 * Text from templates is inserted with textContent / value — never innerHTML.
 * Mutations go through fetchAdminWithCsrf.
 */
(function () {
  "use strict";

  const API = "/api/admin/draft-templates";
  const ROUTE_RE = /^#(template|new|customize|duplicate)=([A-Za-z0-9_:]+)$/;
  const CREATE_MODES = new Set(["new", "customize", "duplicate"]);
  const STEPS = [
    { key: "basics", no: "1", label: "Name & stage" },
    { key: "sections", no: "2", label: "Sections" },
    { key: "preview", no: "3", label: "Preview & save" }
  ];

  const state = {
    meta: null,
    list: null,
    current: null,
    dirty: false,
    errors: [],
    filters: { q: "", stage: "", kind: "all", status: "active" },
    step: "basics",
    previewTab: "rendered",
    viewingVersion: null,
    flash: null,
    expanded: new WeakSet(),
    sectionsTouched: false,
    nameTouched: false,
    mode: "list",
    origin: null,
    nextStep: null,
    fixMessageShown: false,
    lastHash: null,
    busy: false,
    saving: false
  };

  /* ------------------------------------------------------------------ */
  /* helpers                                                             */
  /* ------------------------------------------------------------------ */

  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    const p = props || {};
    if (p.id) node.id = p.id;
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

  function setChildren(el, ...nodes) {
    el.replaceChildren(...nodes.flat().filter((n) => n != null && n !== false));
  }

  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function fmtDate(v) {
    if (!v) return "—";
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
  }

  async function api(method, path, body) {
    const init = { method, headers: {} };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = method === "GET" ? await fetch(path, { credentials: "include", cache: "no-store" }) : await window.fetchAdminWithCsrf(path, init);
    } catch {
      return { ok: false, status: 0, body: { message: "Network error — is the local server running?" } };
    }
    if (res.status === 401) {
      window.location.href = "/login";
      return { ok: false, status: 401, body: {} };
    }
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok && json.success !== false, status: res.status, body: json };
  }

  function errorText(r) {
    const b = (r && r.body) || {};
    return b.message || b.error || `Request failed (${r.status})`;
  }

  function message(text, kind) {
    const el = document.getElementById("dtMessage");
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

  function badge(text, kind, title) {
    return h("span", { className: `tb-badge${kind ? ` tb-badge--${kind}` : ""}`, text, attrs: { title: title || null } });
  }

  function btn(text, className, onClick, extra) {
    const e = extra || {};
    return h("button", { id: e.id, className: `header-action-btn${className ? ` ${className}` : ""}`, text, attrs: { type: "button", title: e.title || null, "aria-label": e.label || null }, disabled: e.disabled, on: { click: onClick } });
  }

  function stageLabel(key) {
    const s = state.meta && state.meta.stages.find((x) => x.key === key);
    return s ? s.label : key;
  }

  function stageIndex(key) {
    const i = state.meta ? state.meta.stages.findIndex((x) => x.key === key) : -1;
    return i < 0 ? 99 : i;
  }

  function typeInfo(key) {
    return (state.meta && state.meta.sectionTypes.find((t) => t.key === key)) || { key, label: key, rows: false, columns: false, pairs: false, leaf: true };
  }

  function bindingLabel(key) {
    const b = state.meta && state.meta.bindings.find((x) => x.key === key);
    return b ? b.label : key;
  }

  function hint(text) {
    return h("span", { className: "dt-hint", text });
  }

  function field(label, control, opts) {
    const o = opts || {};
    return h("label", { className: `tb-field dt-field${o.className ? ` ${o.className}` : ""}` }, h("span", { className: "dt-field__label", text: label }), control, o.hint ? hint(o.hint) : null);
  }

  function confirmDiscard(details) {
    return window.AdminUI.simpleConfirm({ title: "Discard unsaved changes?", details: details || "The template you were editing has unsaved changes.", warnText: "", confirmLabel: "Discard", variant: "danger" });
  }

  /* ------------------------------------------------------------------ */
  /* list view                                                           */
  /* ------------------------------------------------------------------ */

  function renderStatus() {
    const el = document.getElementById("dtStatus");
    if (!el || !state.meta) return;
    setChildren(
      el,
      h(
        "div",
        { className: "tb-status__row" },
        state.meta.ready ? badge("Saved templates: enabled", "ok") : badge("Saved templates: migration not applied — built-ins only (read-only)", "warn"),
        badge("Never publishes — Manual Publish stays a person", "info"),
        badge("No facts are added by a template", "info"),
        badge("Separate from PDF extraction templates", "info")
      )
    );
  }

  function listRows() {
    const L = state.list;
    if (!L) return [];
    const rows = [];
    for (const b of L.builtins || []) {
      rows.push({ ref: b.ref, name: b.name, description: "Ready-made layout. Read-only — use Customize to make an editable copy.", stage: b.stage, builtin: true, status: "builtin", sectionCount: b.sectionCount, isDefault: Boolean(L.defaults[b.stage] && L.defaults[b.stage].ref === b.ref) });
    }
    for (const t of L.templates || []) rows.push({ ...t, builtin: false });
    return rows;
  }

  function filteredRows() {
    const f = state.filters;
    const q = f.q.trim().toLowerCase();
    return listRows()
      .filter((r) => !f.stage || r.stage === f.stage)
      .filter((r) => f.kind === "all" || (f.kind === "builtin" ? r.builtin : !r.builtin))
      .filter((r) => (f.status === "all" ? true : f.status === "archived" ? r.status === "archived" : r.status !== "archived"))
      .filter((r) => !q || `${r.name} ${r.description || ""} ${stageLabel(r.stage)}`.toLowerCase().includes(q))
      .sort((a, b) => stageIndex(a.stage) - stageIndex(b.stage) || Number(b.isDefault) - Number(a.isDefault) || Number(b.builtin) - Number(a.builtin) || String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  }

  function filtersActive() {
    const f = state.filters;
    return Boolean(f.q.trim() || f.stage || f.kind !== "all" || f.status !== "active");
  }

  function clearFilters() {
    state.filters = { q: "", stage: "", kind: "all", status: "active" };
    syncFilterControls();
    renderList();
  }

  function syncFilterControls() {
    const f = state.filters;
    const set = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = v;
    };
    set("dtSearch", f.q);
    set("dtStageFilter", f.stage);
    set("dtKindFilter", f.kind);
    set("dtStatusFilter", f.status);
  }

  function rowActions(r) {
    const open = btn(r.builtin || r.status === "archived" ? "View" : "Open", "header-action-btn--sm", () => navigate(`template=${r.ref}`), { label: `Open ${r.name}` });
    if (r.builtin) return [open, btn("Customize", "header-action-btn--sm header-action-btn--ghost", () => navigate(`customize=${r.ref}`), { disabled: !state.meta.ready, title: "Make an editable copy of this built-in template", label: `Customize ${r.name}` })];
    return [
      open,
      btn("Duplicate", "header-action-btn--sm header-action-btn--ghost", () => navigate(`duplicate=${r.ref}`), { disabled: !state.meta.ready, title: "Start a new template from a copy of this one" }),
      btn("Delete", "header-action-btn--sm header-action-btn--danger dt-delete-btn", (e) => deleteTemplate(r, e.currentTarget), {
        disabled: !state.meta.ready,
        label: `Permanently delete ${r.name}`,
        title: "Permanently delete this template and its versions (checked against drafts first)"
      })
    ];
  }

  function listRow(r) {
    const status = r.builtin ? badge("Read-only", "info", "Built-in templates cannot be edited") : r.status === "archived" ? badge("Archived", "danger") : badge("Active", "ok");
    const version = r.builtin
      ? h("span", null, "Built-in", h("span", { className: "dt-cell-sub", text: `${r.sectionCount} sections` }))
      : h("span", null, `v${r.currentVersionNo || "?"}`, h("span", { className: "dt-cell-sub", text: `${r.versionCount || 0} saved version${r.versionCount === 1 ? "" : "s"}` }));
    const updated = r.builtin ? h("span", { className: "tb-muted", text: "—" }) : h("span", null, fmtDate(r.updatedAt), r.updatedBy ? h("span", { className: "dt-cell-sub", text: `by ${r.updatedBy}` }) : null);
    return h(
      "tr",
      { className: r.status === "archived" ? "is-archived" : "" },
      h(
        "td",
        { className: "dt-cell-name", attrs: { "data-label": "Template" } },
        h("button", { className: "dt-name-link", text: r.name, attrs: { type: "button" }, on: { click: () => navigate(`template=${r.ref}`) } }),
        h("span", { className: "dt-cell-sub" }, r.builtin ? "Built-in" : "Custom", r.description ? ` · ${r.description}` : "")
      ),
      h("td", { attrs: { "data-label": "Stage" } }, badge(stageLabel(r.stage), "info")),
      h("td", { attrs: { "data-label": "Version" } }, version),
      h("td", { attrs: { "data-label": "Default" } }, r.isDefault ? badge("✓ Default", "ok", "The Generator uses this template for this stage") : h("span", { className: "tb-muted", text: "—" })),
      h("td", { attrs: { "data-label": "Status" } }, status),
      h("td", { attrs: { "data-label": "Last updated" } }, updated),
      h("td", { className: "dt-cell-actions", attrs: { "data-label": "Actions" } }, h("div", { className: "dt-row-actions" }, rowActions(r)))
    );
  }

  function renderListNotice() {
    const host = document.getElementById("dtListNotice");
    if (!host || !state.list) return;
    const notices = [];
    if (!state.meta.ready) {
      notices.push(
        h(
          "div",
          { className: "dt-callout dt-callout--warn" },
          h("strong", { text: "Saving is turned off." }),
          h("span", { text: " The draft templates table is not set up on this server, so only the built-in templates can be viewed and previewed." })
        )
      );
    } else if (!(state.list.templates || []).length) {
      notices.push(
        h(
          "div",
          { className: "dt-callout" },
          h("div", null, h("strong", { text: "No custom templates yet." }), h("span", { text: " The built-in templates below are used for every stage. Create your own to change which sections a draft gets and in what order." })),
          btn("+ New template", "header-action-btn--primary header-action-btn--sm", () => startNew())
        )
      );
    }
    setChildren(host, notices);
  }

  function renderList() {
    const host = document.getElementById("dtList");
    if (!host || !state.meta || !state.list) return;
    renderListNotice();
    const rows = filteredRows();
    const all = listRows();
    const custom = all.filter((r) => !r.builtin).length;
    const count = document.getElementById("dtListCount");
    if (count) count.textContent = `Showing ${rows.length} of ${all.length} templates · ${all.length - custom} built-in · ${custom} custom`;
    if (!rows.length) {
      setChildren(
        host,
        h(
          "div",
          { className: "dt-empty" },
          h("p", { className: "dt-empty__title", text: filtersActive() ? "No templates match your search or filters." : "No templates to show." }),
          h("p", { className: "dt-empty__text", text: filtersActive() ? "Clear the filters to see every template, or create a new one." : "Create a new template to get started." }),
          h("div", { className: "dt-empty__actions" }, filtersActive() ? btn("Clear filters", "", clearFilters) : null, btn("+ New template", "header-action-btn--primary", () => startNew()))
        )
      );
      return;
    }
    setChildren(
      host,
      h(
        "div",
        { className: "dt-table-wrap" },
        h(
          "table",
          { className: "dt-table" },
          h("thead", null, h("tr", null, ["Template", "Stage", "Version", "Default", "Status", "Last updated", ""].map((t) => h("th", { text: t, attrs: { scope: "col" } })))),
          h("tbody", null, rows.map(listRow))
        )
      )
    );
  }

  async function loadList() {
    const r = await api("GET", API);
    if (!r.ok) {
      message(errorText(r), "error");
      return;
    }
    state.list = r.body.data;
    renderList();
  }

  function showView(view) {
    const list = document.getElementById("dtListView");
    const detail = document.getElementById("dtDetailView");
    if (list) list.hidden = view !== "list";
    if (detail) detail.hidden = view !== "detail";
    const nb = document.getElementById("dtNewBtn");
    if (nb) nb.hidden = view !== "list";
    document.body.setAttribute("data-dt-view", view);
    document.body.setAttribute("data-dt-mode", state.mode);
  }

  const LIST_HEAD = { title: "Draft Templates" };

  /** Page header for the current workflow: the list keeps the plain header, every other view gets breadcrumbs. */
  function setPageHead(ctx) {
    const crumbs = document.getElementById("dtCrumbs");
    const title = document.getElementById("dtPageTitle");
    const intro = document.getElementById("dtPageIntro");
    const head = ctx || LIST_HEAD;
    if (title) title.textContent = head.title;
    if (intro) {
      intro.textContent = head.intro || "";
      intro.hidden = !head.intro;
    }
    if (crumbs) {
      const trail = ctx ? [{ text: "Draft Templates", href: "#list" }, ...(ctx.crumbs || [])] : [];
      setChildren(
        crumbs,
        trail.flatMap((c, i) => [
          i ? h("span", { className: "dt-crumbs__sep", text: "›", attrs: { "aria-hidden": "true" } }) : null,
          c.href ? h("a", { className: "dt-crumbs__link", text: c.text, attrs: { href: c.href } }) : h("span", { className: "dt-crumbs__here", text: c.text, attrs: { "aria-current": "page" } })
        ])
      );
      crumbs.hidden = !ctx;
    }
    document.title = ctx ? `${head.title} · Draft Templates` : "Draft Templates";
  }

  function detailHeadContext() {
    const cur = state.current;
    const o = state.origin || {};
    if (state.mode === "new") {
      return { title: "New template", crumbs: [{ text: "New template" }] };
    }
    if (state.mode === "customize") {
      return {
        title: `Customize “${o.name}”`,
        crumbs: [{ text: o.name, href: `#template=${o.ref}` }, { text: "Customize" }]
      };
    }
    if (state.mode === "duplicate") {
      return {
        title: `Duplicate “${o.name}”`,
        crumbs: [{ text: o.name, href: `#template=${o.ref}` }, { text: "Duplicate" }]
      };
    }
    if (cur.builtin) return { title: cur.name, crumbs: [{ text: cur.name }], intro: "Built-in · read-only" };
    return { title: cur.name, crumbs: [{ text: cur.name }] };
  }

  async function showList(force) {
    if (!force && state.dirty && !(await confirmDiscard())) return false;
    state.current = null;
    state.mode = "list";
    state.origin = null;
    state.dirty = false;
    state.viewingVersion = null;
    state.errors = [];
    message(state.flash ? state.flash.text : "", state.flash ? state.flash.kind : null);
    state.flash = null;
    const detail = document.getElementById("dtDetailView");
    if (detail) setChildren(detail);
    setPageHead(null);
    showView("list");
    renderList();
    window.scrollTo(0, 0);
    return true;
  }

  function startNew() {
    navigate(`new=${state.filters.stage || (state.current && state.current.stage) || "NEW_VACANCY"}`);
  }

  function isCreating() {
    return CREATE_MODES.has(state.mode);
  }

  /* ------------------------------------------------------------------ */
  /* editor model                                                        */
  /* ------------------------------------------------------------------ */

  function allIds(def) {
    const ids = new Set();
    for (const s of def.sections) {
      ids.add(s.id);
      for (const c of s.children || []) ids.add(c.id);
    }
    return ids;
  }

  function makeId(title, def) {
    let base = String(title || "section")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40);
    if (!/^[a-z]/.test(base)) base = `section_${base}`.replace(/_+$/, "");
    if (base.length < 2) base = "section";
    const ids = allIds(def);
    let id = base;
    for (let n = 2; ids.has(id); n += 1) id = `${base}_${n}`;
    return id;
  }

  function newSection(type, def, title) {
    const t = title || typeInfo(type).label.replace(/\s*\(.*\)$/, "");
    const sec = {
      id: makeId(t, def),
      title: t,
      type,
      enabled: true,
      optional: false,
      binding: null,
      hint: "",
      rows: [],
      columns: [],
      pairs: [],
      ordered: false,
      children: []
    };
    return applyTypeDefaults(sec, def);
  }

  function applyTypeDefaults(sec, def) {
    const info = typeInfo(sec.type);
    if (!info.rows) sec.rows = [];
    else if (!sec.rows.length) sec.rows = sec.type === "links" ? ["Official Website"] : ["Label"];
    if (!info.columns) sec.columns = [];
    else if (sec.columns.length < 2) sec.columns = ["Column 1", "Column 2"];
    if (!info.pairs) sec.pairs = [];
    else if (!Array.isArray(sec.pairs) || !sec.pairs.length) sec.pairs = [{ q: "", a: "" }];
    if (sec.type !== "list") sec.ordered = false;
    if (sec.type === "subsections") {
      if (!sec.children || !sec.children.length) {
        sec.children = [];
        sec.children.push(newSection("key_value", def, "Subsection"));
      }
    } else sec.children = [];
    return sec;
  }

  function move(arr, i, delta) {
    const j = i + delta;
    if (j < 0 || j >= arr.length) return false;
    const [item] = arr.splice(i, 1);
    arr.splice(j, 0, item);
    return true;
  }

  function readOnly() {
    return Boolean(state.current && (state.current.builtin || state.current.status === "archived" || state.viewingVersion));
  }

  function updateDirtyUi() {
    const flag = document.getElementById("dtDirtyFlag");
    if (flag) flag.hidden = !state.dirty;
    const bar = document.getElementById("dtSaveBar");
    if (bar) bar.hidden = !state.dirty || readOnly();
    document.querySelectorAll(".dt-discard-btn").forEach((b) => {
      b.disabled = !state.dirty && state.current && state.current.id != null;
    });
  }

  function markDirty() {
    state.dirty = true;
    updateDirtyUi();
  }

  /** Every definition edit: dirty flag + debounced server validation (inline errors) + preview. */
  function sectionsChanged(rerender) {
    state.sectionsTouched = true;
    clearStepNote("sections");
    markDirty();
    if (rerender) renderSections();
    scheduleValidate();
  }

  /* ------------------------------------------------------------------ */
  /* section editor                                                      */
  /* ------------------------------------------------------------------ */

  function labelListEditor(sec, key, path, title, help) {
    const ro = readOnly();
    const list = sec[key];
    const rerender = () => sectionsChanged(true);
    return h(
      "div",
      { className: "dt-labels", attrs: { "data-path": `${path}.${key}` } },
      h("p", { className: "dt-labels__title", text: title }),
      help ? hint(help) : null,
      h(
        "ol",
        { className: "dt-labels__list" },
        list.map((label, i) =>
          h(
            "li",
            { className: "dt-labels__row" },
            h("input", {
              value: label,
              attrs: { type: "text", maxlength: 120, "data-path": `${path}.${key}.${i}`, "aria-label": `${title} ${i + 1}` },
              disabled: ro,
              on: {
                input: (e) => {
                  list[i] = e.target.value;
                  sectionsChanged(false);
                }
              }
            }),
            ro
              ? null
              : h(
                  "span",
                  { className: "dt-icon-btns" },
                  h("button", { className: "dt-icon-btn", text: "↑", attrs: { type: "button", "aria-label": "Move up", title: "Move up" }, disabled: i === 0, on: { click: () => move(list, i, -1) && rerender() } }),
                  h("button", { className: "dt-icon-btn", text: "↓", attrs: { type: "button", "aria-label": "Move down", title: "Move down" }, disabled: i === list.length - 1, on: { click: () => move(list, i, 1) && rerender() } }),
                  h("button", { className: "dt-icon-btn dt-icon-btn--danger", text: "✕", attrs: { type: "button", "aria-label": "Remove", title: "Remove" }, on: { click: () => (list.splice(i, 1), rerender()) } })
                )
          )
        )
      ),
      ro ? null : h("button", { className: "dt-add-link", text: key === "columns" ? "+ Add column" : "+ Add row", attrs: { type: "button" }, on: { click: () => (list.push(key === "columns" ? `Column ${list.length + 1}` : "New row"), rerender()) } })
    );
  }

  function qaPairsEditor(sec, path) {
    const ro = readOnly();
    if (!Array.isArray(sec.pairs)) sec.pairs = [];
    const list = sec.pairs;
    const rerender = () => sectionsChanged(true);
    return h(
      "div",
      { className: "dt-labels dt-qa-pairs", attrs: { "data-path": `${path}.pairs` } },
      h("p", { className: "dt-labels__title", text: "Question & Answer pairs" }),
      h(
        "ol",
        { className: "dt-labels__list" },
        list.map((pair, i) =>
          h(
            "li",
            { className: "dt-labels__row dt-qa-pair" },
            h("label", { className: "dt-field-label", text: `Question ${i + 1}` }),
            h("input", {
              value: pair.q || "",
              attrs: {
                type: "text",
                maxlength: 300,
                "data-path": `${path}.pairs.${i}.q`,
                placeholder: "What is the last date for online application…?",
                "aria-label": `Question ${i + 1}`
              },
              disabled: ro,
              on: {
                input: (e) => {
                  list[i] = { ...list[i], q: e.target.value };
                  sectionsChanged(false);
                }
              }
            }),
            h("label", { className: "dt-field-label", text: "Answer" }),
            h("textarea", {
              value: pair.a || "",
              attrs: {
                rows: 2,
                maxlength: 1000,
                "data-path": `${path}.pairs.${i}.a`,
                placeholder: "The last date for online application Form is …",
                "aria-label": `Answer ${i + 1}`
              },
              disabled: ro,
              on: {
                input: (e) => {
                  list[i] = { ...list[i], a: e.target.value };
                  sectionsChanged(false);
                }
              }
            }),
            ro
              ? null
              : h(
                  "span",
                  { className: "dt-icon-btns" },
                  h("button", { className: "dt-icon-btn", text: "↑", attrs: { type: "button", "aria-label": "Move up", title: "Move up" }, disabled: i === 0, on: { click: () => move(list, i, -1) && rerender() } }),
                  h("button", { className: "dt-icon-btn", text: "↓", attrs: { type: "button", "aria-label": "Move down", title: "Move down" }, disabled: i === list.length - 1, on: { click: () => move(list, i, 1) && rerender() } }),
                  h("button", { className: "dt-icon-btn dt-icon-btn--danger", text: "✕", attrs: { type: "button", "aria-label": "Remove", title: "Remove" }, on: { click: () => (list.splice(i, 1), rerender()) } })
                )
          )
        )
      ),
      ro ? null : h("button", { className: "dt-add-link", text: "+ Add question", attrs: { type: "button" }, on: { click: () => (list.push({ q: "", a: "" }), rerender()) } })
    );
  }

  function sectionBody(sec, path, def) {
    const ro = readOnly();
    const info = typeInfo(sec.type);
    const parts = [];
    if (sec.type === "paragraph" || sec.type === "list" || sec.type === "subsections") {
      parts.push(
        field(
          "Editor hint (optional)",
          h("textarea", { value: sec.hint || "", attrs: { rows: 2, maxlength: 500, "data-path": `${path}.hint`, placeholder: "e.g. Mention who can apply and the last date." }, disabled: ro, on: { input: (e) => ((sec.hint = e.target.value), sectionsChanged(false)) } }),
          { className: "dt-field--wide", hint: "Never published." }
        )
      );
    }
    if (sec.type === "list") {
      parts.push(
        h(
          "label",
          { className: "dt-inline-check" },
          h("input", { attrs: { type: "checkbox" }, checked: sec.ordered, disabled: ro, on: { change: (e) => ((sec.ordered = e.target.checked), sectionsChanged(false)) } }),
          " Numbered list (steps)"
        )
      );
    }
    if (info.rows) {
      parts.push(
        labelListEditor(
          sec,
          "rows",
          path,
          sec.type === "links" ? "Link labels" : "Row labels"
        )
      );
    }
    if (info.pairs) parts.push(qaPairsEditor(sec, path));
    if (info.columns) parts.push(labelListEditor(sec, "columns", path, "Table columns", "At least 2. No commas or quotes."));
    if (sec.type === "subsections") {
      parts.push(
        h(
          "div",
          { className: "dt-children" },
          h("p", { className: "dt-labels__title", text: `Subsections (${sec.children.length})` }),
          sec.children.map((child, j) => sectionCard(child, j, sec.children, `${path}.children.${j}`, def, true)),
          ro
            ? null
            : h(
                "div",
                { className: "dt-add-child" },
                h("select", { attrs: { "aria-label": "Subsection type" }, className: "dt-child-type" }, state.meta.sectionTypes.filter((t) => t.leaf).map((t) => h("option", { value: t.key, text: t.label }))),
                h("button", {
                  className: "header-action-btn header-action-btn--sm",
                  text: "+ Add subsection",
                  attrs: { type: "button" },
                  on: {
                    click: (e) => {
                      const type = e.currentTarget.parentNode.querySelector(".dt-child-type").value;
                      sec.children.push(newSection(type, def));
                      sectionsChanged(true);
                    }
                  }
                })
              )
        )
      );
    }
    return parts;
  }

  function sectionSummary(sec) {
    const info = typeInfo(sec.type);
    const bits = [info.label.replace(/\s*\(.*\)$/, "")];
    if (info.rows) bits.push(`${sec.rows.length} ${sec.type === "links" ? "link" : "row"}${sec.rows.length === 1 ? "" : "s"}`);
    if (info.pairs) bits.push(`${(sec.pairs || []).length} question${(sec.pairs || []).length === 1 ? "" : "s"}`);
    if (info.columns) bits.push(`${sec.columns.length} columns`);
    if (sec.type === "subsections") bits.push(`${sec.children.length} subsection${sec.children.length === 1 ? "" : "s"}`);
    return bits.join(" · ");
  }

  async function removeSection(sec, index, arr, isChild, def) {
    if (!isChild && def.sections.length <= 1) return message("A template needs at least one section.", "warn");
    if (isChild && arr.length <= 1) return message("A Subsections section needs at least one subsection.", "warn");
    const ok = await window.AdminUI.simpleConfirm({
      title: `Remove “${sec.title || "Untitled section"}”?`,
      details: "The section is removed from this template only. Nothing changes until you save, and Cancel brings it back.",
      warnText: "",
      confirmLabel: "Remove",
      variant: "danger"
    });
    if (!ok) return undefined;
    arr.splice(index, 1);
    sectionsChanged(true);
    return undefined;
  }

  function sectionCard(sec, index, arr, path, def, isChild) {
    const ro = readOnly();
    const open = isChild || state.expanded.has(sec);
    const rerender = () => sectionsChanged(true);
    const titleText = h("span", { className: "dt-section__name", text: sec.title || "Untitled section" });
    const typeSelect = h(
      "select",
      {
        attrs: { "data-path": `${path}.type` },
        disabled: ro,
        on: {
          change: (e) => {
            sec.type = e.target.value;
            applyTypeDefaults(sec, def);
            rerender();
          }
        }
      },
      state.meta.sectionTypes.filter((t) => !isChild || t.leaf).map((t) => h("option", { value: t.key, text: t.label, attrs: { selected: t.key === sec.type } }))
    );
    const bindingSelect = h(
      "select",
      { attrs: { "data-path": `${path}.binding` }, disabled: ro, on: { change: (e) => ((sec.binding = e.target.value || null), sectionsChanged(true)) } },
      h("option", { value: "", text: "— Written by a person —" }),
      state.meta.bindings.map((b) => h("option", { value: b.key, text: b.label, attrs: { selected: b.key === sec.binding } }))
    );
    const handle = !ro && !isChild ? h("span", { className: "dt-drag", text: "⠿", attrs: { title: "Drag to reorder", "aria-hidden": "true", draggable: "true" } }) : null;
    const toggle = () => {
      if (state.expanded.has(sec)) state.expanded.delete(sec);
      else state.expanded.add(sec);
      renderSections();
    };
    const tags = h(
      "span",
      { className: "dt-section__tags" },
      h("span", { className: "dt-section__type", text: sectionSummary(sec) }),
      sec.binding ? badge(`Auto: ${bindingLabel(sec.binding)}`, "info", "Filled from verified PDF facts") : badge("Written by a person", null),
      sec.optional ? badge("Only if applicable", "warn") : null,
      sec.enabled ? null : badge("Turned off", "danger", "Not added to new drafts")
    );
    const card = h(
      "article",
      {
        className: `dt-section${sec.enabled ? "" : " is-disabled"}${isChild ? " dt-section--child" : ""}${open ? " is-open" : ""}`,
        attrs: { "data-path": path, "data-index": index }
      },
      h(
        "header",
        { className: "dt-section__head" },
        handle,
        h("span", { className: "dt-section__no", text: `${index + 1}` }),
        h(
          isChild ? "div" : "button",
          isChild ? { className: "dt-section__summary" } : { className: "dt-section__summary", attrs: { type: "button", "aria-expanded": open ? "true" : "false", title: open ? "Collapse" : "Edit this section" }, on: { click: toggle } },
          titleText,
          tags
        ),
        h(
          "span",
          { className: "dt-section__controls" },
          h(
            "label",
            { className: "dt-switch", attrs: { title: "Turned-off sections are not added to new drafts; existing text is never deleted" } },
            h("input", { attrs: { type: "checkbox", "aria-label": `Include ${sec.title} in drafts` }, checked: sec.enabled, disabled: ro, on: { change: (e) => ((sec.enabled = e.target.checked), rerender()) } }),
            h("span", { className: "dt-switch__label", text: "Included" })
          ),
          ro
            ? null
            : h(
                "span",
                { className: "dt-icon-btns" },
                h("button", { className: "dt-icon-btn", text: "↑", attrs: { type: "button", "aria-label": `Move ${sec.title} up`, title: "Move up" }, disabled: index === 0, on: { click: () => move(arr, index, -1) && rerender() } }),
                h("button", { className: "dt-icon-btn", text: "↓", attrs: { type: "button", "aria-label": `Move ${sec.title} down`, title: "Move down" }, disabled: index === arr.length - 1, on: { click: () => move(arr, index, 1) && rerender() } }),
                h("button", { className: "dt-icon-btn dt-icon-btn--danger", text: "✕", attrs: { type: "button", "aria-label": `Remove ${sec.title}`, title: "Remove section" }, on: { click: () => removeSection(sec, index, arr, isChild, def) } })
              ),
          isChild ? null : h("button", { className: "dt-icon-btn dt-expand-btn", text: open ? "Close" : ro ? "View" : "Edit", attrs: { type: "button", "aria-expanded": open ? "true" : "false" }, on: { click: toggle } })
        )
      ),
      open
        ? h(
            "div",
            { className: "dt-section__body" },
            h(
              "div",
              { className: "dt-section__grid" },
              field(
                "Section title",
                h("input", {
                  value: sec.title,
                  attrs: { type: "text", maxlength: 80, "data-path": `${path}.title` },
                  disabled: ro,
                  on: {
                    input: (e) => {
                      sec.title = e.target.value;
                      titleText.textContent = sec.title || "Untitled section";
                      sectionsChanged(false);
                    }
                  }
                }),
                { hint: "No [ ] or |" }
              ),
              h("label", { className: "tb-field dt-field" }, h("span", { className: "dt-field__label", text: "Section type" }), typeSelect),
              field("Fill automatically from", bindingSelect, { hint: "One source fills one section." }),
              h(
                "div",
                { className: "dt-field dt-field--check" },
                h(
                  "label",
                  { className: "dt-inline-check" },
                  h("input", { attrs: { type: "checkbox" }, checked: sec.optional, disabled: ro, on: { change: (e) => ((sec.optional = e.target.checked), rerender()) } }),
                  " Only if applicable"
                )
              )
            ),
            sectionBody(sec, path, def),
            h("p", { className: "dt-section__id", text: `Internal id: ${sec.id}` })
          )
        : null
    );
    if (handle) {
      handle.addEventListener("dragstart", (e) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(index));
        if (e.dataTransfer.setDragImage) e.dataTransfer.setDragImage(card, 16, 16);
        card.classList.add("is-dragging");
      });
      handle.addEventListener("dragend", () => card.classList.remove("is-dragging"));
      card.addEventListener("dragover", (e) => {
        e.preventDefault();
        card.classList.add("is-drop-target");
      });
      card.addEventListener("dragleave", () => card.classList.remove("is-drop-target"));
      card.addEventListener("drop", (e) => {
        e.preventDefault();
        card.classList.remove("is-drop-target");
        const from = Number(e.dataTransfer.getData("text/plain"));
        if (!Number.isInteger(from) || from === index) return;
        const [item] = arr.splice(from, 1);
        arr.splice(index, 0, item);
        rerender();
      });
    }
    return card;
  }

  function renderSectionStats() {
    const el = document.getElementById("dtSectionStats");
    if (!el || !state.current) return;
    const secs = state.current.definition.sections;
    const on = secs.filter((s) => s.enabled).length;
    const optional = secs.filter((s) => s.optional).length;
    el.textContent = `${secs.length} section${secs.length === 1 ? "" : "s"} · ${on} included · ${optional} only if applicable`;
  }

  function renderSections() {
    const host = document.getElementById("dtSections");
    if (!host || !state.current) return;
    const def = state.current.definition;
    if (!def.sections.length) {
      setChildren(
        host,
        h("div", { className: "dt-empty dt-empty--sections" }, h("p", { className: "dt-empty__title", text: "No sections yet" }), h("p", { className: "dt-empty__text", text: "Add the first section below." }))
      );
      renderSectionStats();
      return;
    }
    setChildren(host, def.sections.map((sec, i) => sectionCard(sec, i, def.sections, `sections.${i}`, def, false)));
    renderSectionStats();
    placeErrors();
  }

  /* ------------------------------------------------------------------ */
  /* errors                                                              */
  /* ------------------------------------------------------------------ */

  function errPath(e) {
    return String((e && (e.path || e.field)) || "").replace(/^definition\./, "");
  }

  function isDefinitionPath(p) {
    return !/^(name|description|changeNote|stage|expectedRowVersion|basedOn)$/.test(p);
  }

  function friendly(msg) {
    const m = String(msg || "");
    let x;
    if (/is not allowed to be empty|is required/.test(m)) return "This cannot be empty.";
    if ((x = m.match(/length must be less than or equal to (\d+)/))) return `Too long — at most ${x[1]} characters.`;
    if ((x = m.match(/length must be at least (\d+)/))) return `Too short — at least ${x[1]} characters.`;
    if (/fails to match the required pattern/.test(m)) return "Remove [ ] | characters and line breaks.";
    if ((x = m.match(/must contain at least (\d+) items/))) return `Add at least ${x[1]}.`;
    if ((x = m.match(/must contain less than or equal to (\d+) items/))) return `Too many — at most ${x[1]}.`;
    return m;
  }

  function clientErrors() {
    const cur = state.current;
    if (!cur || readOnly() || !state.nameTouched) return [];
    if (String(cur.name || "").trim().length < 3) return [{ path: "name", message: "Give the template a name of at least 3 characters." }];
    return [];
  }

  function currentErrors() {
    const client = clientErrors();
    const clientPaths = new Set(client.map(errPath));
    return [...client, ...state.errors.filter((e) => !clientPaths.has(errPath(e)))];
  }

  function stepForPath(p) {
    if (p === "changeNote") return "preview";
    return isDefinitionPath(p) ? "sections" : "basics";
  }

  function describePath(path) {
    const p = String(path || "");
    if (p === "name") return "Template name";
    if (p === "description") return "Description";
    if (p === "changeNote") return "Change note";
    const def = state.current && state.current.definition;
    const m = p.match(/^sections\.(\d+)(?:\.children\.(\d+))?/);
    if (!def || !m) return p || "Template";
    const sec = def.sections[Number(m[1])];
    if (!sec) return p;
    if (m[2] != null && sec.children && sec.children[Number(m[2])]) return `${sec.title} → ${sec.children[Number(m[2])].title}`;
    return sec.title;
  }

  function findPathElement(p) {
    let path = p;
    while (path) {
      const el = document.querySelector(`#dtDetailView [data-path="${path.replace(/"/g, "")}"]`);
      if (el) return el;
      const cut = path.lastIndexOf(".");
      path = cut > 0 ? path.slice(0, cut) : "";
    }
    return null;
  }

  /** Inline messages next to the fields — DOM-only, so typing focus is never lost. */
  function placeErrors() {
    const root = document.getElementById("dtDetailView");
    if (!root) return;
    root.querySelectorAll(".dt-field-error").forEach((n) => n.remove());
    root.querySelectorAll(".dt-invalid").forEach((el) => el.classList.remove("dt-invalid"));
    root.querySelectorAll(".dt-section.has-error").forEach((el) => el.classList.remove("has-error"));
    const errs = currentErrors();
    for (const e of errs) {
      const p = errPath(e);
      const m = p.match(/^sections\.\d+(?:\.children\.\d+)?/);
      if (m) {
        const top = p.match(/^sections\.\d+/)[0];
        root.querySelectorAll(`.dt-section[data-path="${top}"], .dt-section[data-path="${m[0]}"]`).forEach((el) => el.classList.add("has-error"));
      }
      const el = findPathElement(p);
      if (!el) continue;
      el.classList.add("dt-invalid");
      const note = h("p", { className: "dt-field-error", text: friendly(e.message) });
      if (el.classList.contains("dt-section")) {
        const head = el.querySelector(":scope > .dt-section__head");
        if (head) head.after(note);
        continue;
      }
      const anchor = el.closest(".dt-labels__row, .tb-field, .dt-labels");
      (anchor || el.parentNode).appendChild(note);
    }
    const counts = { basics: 0, sections: 0, preview: 0 };
    for (const e of errs) counts[stepForPath(errPath(e))] += 1;
    document.querySelectorAll(".dt-step").forEach((b) => {
      const n = counts[b.getAttribute("data-step")] || 0;
      b.classList.toggle("has-error", n > 0);
      const dot = b.querySelector(".dt-step__err");
      if (dot) dot.textContent = n ? `${n}` : "";
    });
  }

  function goToError(e) {
    const p = errPath(e);
    const m = p.match(/^sections\.(\d+)/);
    if (m && state.current.definition.sections[Number(m[1])]) state.expanded.add(state.current.definition.sections[Number(m[1])]);
    setStep(stepForPath(p));
    renderSections();
    const el = findPathElement(p);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      if (typeof el.focus === "function" && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) el.focus({ preventScroll: true });
    }
  }

  function renderErrors() {
    const host = document.getElementById("dtErrors");
    if (!host) return;
    const errs = currentErrors();
    if (!errs.length) {
      host.hidden = true;
      setChildren(host);
      if (state.fixMessageShown) {
        state.fixMessageShown = false;
        message("", null);
      }
    } else {
      host.hidden = false;
      setChildren(
        host,
        h("strong", { text: errs.length === 1 ? "1 problem to fix before saving:" : `${errs.length} problems to fix before saving:` }),
        h(
          "ul",
          null,
          errs.map((e) => h("li", null, h("button", { className: "dt-error-link", text: `${describePath(errPath(e))}: ${friendly(e.message)}`, attrs: { type: "button" }, on: { click: () => goToError(e) } })))
        )
      );
    }
    placeErrors();
  }

  function setErrors(errors) {
    state.errors = Array.isArray(errors) ? errors : [];
    renderErrors();
  }

  /* ------------------------------------------------------------------ */
  /* detail view                                                         */
  /* ------------------------------------------------------------------ */

  function detailHeader() {
    const cur = state.current;
    const creating = isCreating();
    const badges = creating
      ? [badge(stageLabel(cur.stage), "info"), badge("Not saved yet", "warn")]
      : [
          badge(stageLabel(cur.stage), "info"),
          cur.builtin ? badge("Built-in · read-only", "warn") : badge("Custom", null),
          cur.isDefault || (cur.builtin && state.list && state.list.defaults[cur.stage] && state.list.defaults[cur.stage].ref === cur.ref) ? badge("✓ Default for this stage", "ok") : null,
          cur.currentVersionNo ? badge(`Version ${cur.currentVersionNo}`) : null,
          cur.status === "archived" ? badge("Archived", "danger") : null,
          state.viewingVersion ? badge(`Viewing version ${state.viewingVersion.versionNo} (read-only)`, "warn") : null,
          h("span", { id: "dtDirtyFlag", className: "tb-badge tb-badge--warn", text: "● Unsaved changes", attrs: { hidden: state.dirty ? null : true } })
        ];
    return h(
      "div",
      { className: "dt-detail-head" },
      h("button", { className: "header-action-btn header-action-btn--ghost header-action-btn--sm dt-back", text: "← All templates", attrs: { type: "button" }, on: { click: () => navigate("list") } }),
      h("div", { className: "tb-status__row" }, badges)
    );
  }

  /** What the create wizard starts from — shown once, above the steps. */
  function creationContext() {
    const cur = state.current;
    const o = state.origin || {};
    if (state.mode === "customize") {
      return h(
        "div",
        { className: "dt-callout dt-context", attrs: { "data-context": "customize" } },
        h("div", null, h("strong", { text: `Customizing the built-in template “${o.name}”` }), h("span", { className: "dt-context__meta", text: ` · Stage: ${stageLabel(o.stage)} · ${o.sectionCount} section${o.sectionCount === 1 ? "" : "s"} copied` })),
        h("p", { className: "dt-context__text", text: "Saving creates a new template; the built-in stays unchanged." })
      );
    }
    if (state.mode === "duplicate") {
      return h(
        "div",
        { className: "dt-callout dt-context", attrs: { "data-context": "duplicate" } },
        h("div", null, h("strong", { text: `Copy of “${o.name}”` }), h("span", { className: "dt-context__meta", text: ` · Stage: ${stageLabel(o.stage)}${o.versionNo ? ` · from version ${o.versionNo}` : ""}` })),
        h("p", { className: "dt-context__text", text: "Saving creates a new template; the original is unchanged." })
      );
    }
    return h(
      "div",
      { className: "dt-callout dt-context dt-guide", attrs: { "data-context": "new" } },
      h("strong", { text: "New empty template" })
    );
  }

  function actionBar() {
    const cur = state.current;
    const primary = [];
    const secondary = [];
    if (cur.builtin) {
      primary.push(btn("Customize this template", "header-action-btn--primary", () => navigate(`customize=${cur.ref}`), { disabled: !state.meta.ready, title: "Make an editable copy; the built-in stays unchanged" }));
    } else if (state.viewingVersion) {
      primary.push(btn("Restore this version as new version", "header-action-btn--primary", restoreViewedVersion));
      primary.push(btn("Back to current version", "header-action-btn--ghost", () => navigate(`template=${cur.ref}`, true)));
    } else {
      if (cur.status !== "archived") {
        primary.push(btn("Save new version", "header-action-btn--primary dt-save-btn", save, { id: "dtSaveBtn", disabled: !state.meta.ready }));
        primary.push(btn("Discard changes", "dt-discard-btn", cancelEdit, { disabled: !state.dirty }));
      }
      if (cur.id != null) {
        if (cur.status === "archived") primary.push(btn("Restore", "header-action-btn--primary", () => rowVersionAction("POST", "unarchive", "Template restored.")));
        secondary.push(btn("Duplicate", "header-action-btn--ghost", () => navigate(`duplicate=${cur.ref}`), { disabled: !state.meta.ready, title: "Start a new template from a copy of this one" }));
        if (cur.status !== "archived" && !cur.isDefault) secondary.push(btn("Make default for stage", "header-action-btn--ghost", () => rowVersionAction("POST", "default", "Now the default for this stage."), { title: `The Generator will use this template for ${stageLabel(cur.stage)} drafts` }));
        if (cur.isDefault) secondary.push(btn("Use built-in as default", "header-action-btn--ghost", () => rowVersionAction("DELETE", "default", "The built-in template is the default again.")));
        if (cur.status !== "archived" && !cur.isDefault) secondary.push(btn("Archive", "header-action-btn--danger", archive, { title: "Hide from the Generator; can be restored later" }));
        secondary.push(btn("Delete permanently", "header-action-btn--danger dt-delete-btn", (e) => deleteTemplate(cur, e.currentTarget), { disabled: !state.meta.ready, title: "Remove this template and all its versions from the database (checked against drafts first)" }));
      }
    }
    return h("div", { className: "dt-actionbar" }, h("div", { className: "dt-actionbar__group" }, primary), secondary.length ? h("div", { className: "dt-actionbar__group dt-actionbar__group--more" }, secondary) : null);
  }

  function bannerFor() {
    const cur = state.current;
    if (state.viewingVersion) return h("div", { className: "dt-callout dt-callout--warn" }, h("strong", { text: `You are looking at old version ${state.viewingVersion.versionNo}.` }), h("span", { text: " It is read-only." }));
    if (cur.builtin) return h("div", { className: "dt-callout" }, h("strong", { text: "Built-in templates cannot be edited." }), h("span", { text: " Customize it to make an editable copy." }));
    if (cur.status === "archived") return h("div", { className: "dt-callout dt-callout--warn" }, h("strong", { text: "This template is archived." }), h("span", { text: " Restore it to edit or use it." }));
    return null;
  }

  function stepIndex(key) {
    return STEPS.findIndex((s) => s.key === key);
  }

  function stepNav() {
    const steps = [...STEPS];
    const creating = isCreating();
    if (!creating && !state.current.builtin && state.current.id != null) steps.push({ key: "history", no: "⟲", label: "Version history" });
    return h(
      "nav",
      { className: `dt-steps${creating ? " dt-steps--wizard" : ""}`, attrs: { role: "tablist", "aria-label": creating ? "Create template steps" : "Template editor steps" } },
      steps.map((s) =>
        h(
          "button",
          { className: `dt-step${state.step === s.key ? " is-current" : ""}`, attrs: { type: "button", role: "tab", "data-step": s.key, "aria-selected": state.step === s.key ? "true" : "false" }, on: { click: () => goToStep(s.key) } },
          h("span", { className: "dt-step__no", text: s.no }),
          h("span", { className: "dt-step__label", text: s.label }),
          h("span", { className: "dt-step__err", attrs: { "aria-label": "problems" } })
        )
      )
    );
  }

  function stepFooter(back, next) {
    return h(
      "div",
      { className: "dt-step-footer" },
      back ? btn(`← ${back.label}`, "header-action-btn--ghost", () => setStep(back.key)) : h("span"),
      next ? btn(`Next: ${next.label} →`, "", () => setStep(next.key)) : null
    );
  }

  /** Create wizard: Back / Next move between steps; Cancel and Create template exist only where they belong. */
  function wizardFooter(key) {
    const i = stepIndex(key);
    const back = STEPS[i - 1];
    const next = STEPS[i + 1];
    const cancel = btn("Cancel", "header-action-btn--ghost dt-cancel-btn", cancelEdit, { title: "Leave without saving" });
    const left = back ? btn(`← Back: ${back.label}`, "header-action-btn--ghost dt-back-step-btn", () => setStep(back.key)) : cancel;
    const right = next
      ? [btn(`Next: ${next.label} →`, "header-action-btn--primary dt-next-btn", () => goToStep(next.key))]
      : [cancel, btn("Create template", "header-action-btn--primary dt-save-btn dt-create-btn", save, { disabled: !state.meta.ready, title: state.meta.ready ? null : "Saving is turned off on this server" })];
    return h(
      "div",
      { className: "dt-step-footer dt-wizard-footer", attrs: { "data-footer": key } },
      h("p", { id: `dtStepNote-${key}`, className: "dt-step-note", attrs: { role: "status", hidden: true } }),
      h("div", { className: "dt-wizard-footer__row" }, left, h("span", { className: "dt-wizard-footer__pos", text: `Step ${i + 1} of ${STEPS.length}` }), h("div", { className: "dt-wizard-footer__right" }, right))
    );
  }

  function panelTitle(key, label) {
    if (!isCreating()) return h("h3", { className: "dt-panel__title", text: label });
    return h("h3", { className: "dt-panel__title" }, h("span", { className: "dt-panel__step", text: `Step ${stepIndex(key) + 1} of ${STEPS.length}` }), label);
  }

  function basicsPanel() {
    const cur = state.current;
    const ro = readOnly();
    const stageLocked = cur.id != null || cur.builtin || state.mode === "customize";
    const stageSelect = h(
      "select",
      { attrs: { "data-path": "stage" }, disabled: stageLocked, on: { change: (e) => changeStage(e.target.value) } },
      state.meta.stages.map((s) => h("option", { value: s.key, text: s.label, attrs: { selected: s.key === cur.stage } }))
    );
    const stageHint =
      state.mode === "customize"
        ? "Fixed to the stage of the built-in template you are customizing. To customize another stage, go back and choose that stage's built-in template."
        : stageLocked
          ? "The stage cannot be changed after saving. Duplicate the template to use it for another stage."
          : "Which kind of notice this layout is for.";
    return h(
      "section",
      { className: "dt-panel", attrs: { "data-panel": "basics", role: "tabpanel" } },
      panelTitle("basics", "Name & stage"),
      h(
        "div",
        { className: "dt-form-grid" },
        field(
          "Template name",
          h("input", {
            id: "dtName",
            value: cur.name || "",
            attrs: { type: "text", maxlength: 120, "data-path": "name", placeholder: "e.g. SSC Admit Card layout", required: true },
            disabled: ro,
            on: {
              input: (e) => {
                cur.name = e.target.value;
                state.nameTouched = true;
                state.errors = state.errors.filter((x) => errPath(x) !== "name");
                markDirty();
                renderErrors();
                clearStepNote("basics");
              }
            }
          }),
          { hint: "At least 3 characters." }
        ),
        field("Recruitment stage", stageSelect, { hint: stageHint }),
        field(
          "Description (optional)",
          h("textarea", {
            value: cur.description || "",
            attrs: { rows: 3, maxlength: 500, "data-path": "description", placeholder: "e.g. Use for SSC admit card notices with a city slip." },
            disabled: ro,
            on: {
              input: (e) => {
                cur.description = e.target.value;
                state.errors = state.errors.filter((x) => errPath(x) !== "description");
                markDirty();
              }
            }
          }),
          { className: "dt-field--wide" }
        )
      ),
      isCreating() ? wizardFooter("basics") : stepFooter(null, STEPS[1])
    );
  }

  function addSectionPanel() {
    const def = state.current.definition;
    const typeSel = h(
      "select",
      { id: "dtNewType" },
      state.meta.sectionTypes.map((t) => h("option", { value: t.key, text: t.label }))
    );
    const titleInput = h("input", { id: "dtNewTitle", attrs: { type: "text", maxlength: 80, placeholder: "e.g. Physical Standards" } });
    const add = () => {
      const sec = newSection(typeSel.value, def, titleInput.value.trim() || undefined);
      def.sections.push(sec);
      state.expanded.add(sec);
      titleInput.value = "";
      sectionsChanged(true);
      const cards = document.querySelectorAll("#dtSections > .dt-section");
      const last = cards[cards.length - 1];
      if (last) {
        last.scrollIntoView({ behavior: "smooth", block: "nearest" });
        last.querySelector('[data-path$=".title"]')?.focus({ preventScroll: true });
      }
    };
    titleInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        add();
      }
    });
    return h(
      "div",
      { className: "dt-add-section" },
      h("p", { className: "dt-add-section__title", text: "Add a section" }),
      h(
        "div",
        { className: "dt-add-section__row" },
        h("label", { className: "tb-field dt-field" }, h("span", { className: "dt-field__label", text: "Section type" }), typeSel),
        field("Title (optional)", titleInput),
        h("div", { className: "dt-add-section__btn" }, btn("+ Add section", "header-action-btn--primary", add))
      )
    );
  }

  function sectionsPanel() {
    const ro = readOnly();
    const def = state.current.definition;
    return h(
      "section",
      { className: "dt-panel", attrs: { "data-panel": "sections", role: "tabpanel" } },
      panelTitle("sections", "Sections"),
      h(
        "div",
        { className: "dt-sections-toolbar" },
        h("span", { id: "dtSectionStats", className: "dt-section-stats" }),
        h(
          "span",
          { className: "dt-sections-toolbar__btns" },
          btn("Expand all", "header-action-btn--ghost header-action-btn--sm", () => {
            for (const s of def.sections) state.expanded.add(s);
            renderSections();
          }),
          btn("Collapse all", "header-action-btn--ghost header-action-btn--sm", () => {
            state.expanded = new WeakSet();
            renderSections();
          })
        )
      ),
      h("div", { id: "dtSections", className: "dt-sections" }),
      ro ? null : addSectionPanel(),
      isCreating() ? wizardFooter("sections") : stepFooter(STEPS[0], STEPS[2])
    );
  }

  function previewPanel() {
    const cur = state.current;
    const ro = readOnly();
    const tab = (key, label) =>
      h("button", {
        className: "tb-tab dt-preview-tab",
        text: label,
        attrs: { type: "button", role: "tab", "data-tab": key, "aria-selected": state.previewTab === key ? "true" : "false" },
        on: {
          click: () => {
            state.previewTab = key;
            refreshPreview();
          }
        }
      });
    const creating = isCreating();
    return h(
      "section",
      { className: "dt-panel", attrs: { "data-panel": "preview", role: "tabpanel" } },
      creating ? panelTitle("preview", "Preview & save") : null,
      h(
        "div",
        { className: "tb-card dt-preview" },
        h("div", { className: "dt-preview__head" }, h("h3", { className: "dt-panel__title", text: "Preview" }), btn("Refresh preview", "header-action-btn--sm", refreshPreview)),
        h("nav", { className: "tb-tabs", attrs: { role: "tablist" } }, tab("rendered", "How the page will look"), tab("skeleton", "Blank draft the writer starts with")),
        h("iframe", { id: "dtPreviewFrame", className: "dt-preview__frame", attrs: { title: "Template preview", sandbox: "" } }),
        h("pre", { id: "dtSkeleton", className: "dt-preview__text", attrs: { hidden: true } })
      ),
      creating
        ? h(
            "div",
            { className: "tb-card dt-save-card" },
            h("h3", { className: "dt-panel__title", text: "Save" }),
            field("Change note (optional)", h("input", { id: "dtChangeNote", attrs: { type: "text", maxlength: 500, placeholder: "e.g. First version for SSC notices", "data-path": "changeNote" } }), {
              className: "dt-field--wide"
            })
          )
        : ro || !cur || cur.builtin
          ? null
          : h(
              "div",
              { className: "tb-card dt-save-card" },
              h("h3", { className: "dt-panel__title", text: "Save a new version" }),
              field("Change note (optional)", h("input", { id: "dtChangeNote", attrs: { type: "text", maxlength: 500, placeholder: "e.g. Added Physical Tests", "data-path": "changeNote" } }), {
                className: "dt-field--wide"
              }),
              h(
                "div",
                { className: "tb-buttons" },
                btn("Save new version", "header-action-btn--primary dt-save-btn", save, { disabled: !state.meta.ready }),
                btn("Discard changes", "dt-discard-btn", cancelEdit, { disabled: !state.dirty })
              )
            ),
      creating ? wizardFooter("preview") : stepFooter(STEPS[1], null)
    );
  }

  function historyPanel() {
    const cur = state.current;
    if (cur.builtin || cur.id == null) return null;
    const versions = cur.versions || [];
    const rows = versions.map((v) =>
      h(
        "tr",
        { className: v.id === cur.currentVersionId ? "is-current" : "" },
        h("td", { attrs: { "data-label": "Version" } }, `v${v.versionNo}`, v.id === cur.currentVersionId ? badge("Current", "ok") : null),
        h("td", { attrs: { "data-label": "Saved" }, text: fmtDate(v.createdAt) }),
        h("td", { attrs: { "data-label": "By" }, text: v.createdBy || "—" }),
        h("td", { attrs: { "data-label": "Note" }, text: v.changeNote || "—" }),
        h("td", { attrs: { "data-label": "Fingerprint" }, className: "dt-mono", text: String(v.sha || "").slice(0, 10) }),
        h(
          "td",
          { className: "dt-cell-actions", attrs: { "data-label": "" } },
          h(
            "div",
            { className: "dt-row-actions" },
            btn(state.viewingVersion && state.viewingVersion.id === v.id ? "Viewing" : "View", "header-action-btn--sm", () => viewVersion(v.id), { disabled: Boolean(state.viewingVersion && state.viewingVersion.id === v.id) }),
            btn("Delete", "header-action-btn--sm header-action-btn--danger dt-version-delete-btn", (e) => deleteVersion(v, e.currentTarget), {
              disabled: !state.meta.ready || v.id === cur.currentVersionId,
              label: `Permanently delete version ${v.versionNo}`,
              title: v.id === cur.currentVersionId ? "The current version can't be deleted — the Generator applies it" : "Permanently delete only this version (checked against drafts first)"
            })
          )
        )
      )
    );
    return h(
      "section",
      { className: "dt-panel", attrs: { "data-panel": "history", role: "tabpanel" } },
      h("h3", { className: "dt-panel__title", text: "Version history" }),
      versions.length
        ? h(
            "div",
            { className: "dt-table-wrap" },
            h("table", { className: "dt-table dt-table--history" }, h("thead", null, h("tr", null, ["Version", "Saved", "By", "Note", "Fingerprint", ""].map((t) => h("th", { text: t, attrs: { scope: "col" } })))), h("tbody", null, rows))
          )
        : h("p", { className: "tb-empty", text: "No versions saved yet." })
    );
  }

  /** Sticky bar for unsaved edits of a saved template. The create wizard saves only from its last step. */
  function saveBar() {
    if (readOnly() || isCreating()) return null;
    return h(
      "div",
      { id: "dtSaveBar", className: "dt-savebar", attrs: { hidden: state.dirty ? null : true, role: "region", "aria-label": "Unsaved changes" } },
      h("span", { className: "dt-savebar__text", text: "You have unsaved changes." }),
      h(
        "span",
        { className: "dt-savebar__btns" },
        btn("Discard changes", "dt-discard-btn", cancelEdit),
        btn("Save new version", "header-action-btn--primary dt-save-btn", save, { disabled: !state.meta.ready })
      )
    );
  }

  function clearStepNote(key) {
    const el = document.getElementById(`dtStepNote-${key}`);
    if (el) {
      el.hidden = true;
      el.textContent = "";
    }
  }

  function showStepNote(key, text) {
    const el = document.getElementById(`dtStepNote-${key}`);
    if (!el) return message(text, "warn");
    el.textContent = text;
    el.hidden = false;
    return undefined;
  }

  /** Client-side readiness of a wizard step. The server still validates everything on save. */
  function stepProblem(key) {
    const cur = state.current;
    if (key === "basics" && String(cur.name || "").trim().length < 3) return { text: "Give the template a name of at least 3 characters before continuing.", focus: "dtName" };
    if (key === "sections") {
      const secs = cur.definition.sections;
      if (!secs.length) return { text: "Add at least one section before continuing.", focus: "dtNewTitle" };
      if (!secs.some((s) => s.enabled)) return { text: "Turn on “Included” for at least one section before continuing." };
    }
    return null;
  }

  /** In the create wizard, moving forward passes through each earlier step's check; going back is always allowed. */
  function goToStep(key) {
    if (isCreating()) {
      const to = stepIndex(key);
      for (let i = Math.max(stepIndex(state.step), 0); i < to; i += 1) {
        const k = STEPS[i].key;
        const p = stepProblem(k);
        if (!p) continue;
        if (k === "basics") {
          state.nameTouched = true;
          renderErrors();
        }
        setStep(k);
        showStepNote(k, p.text);
        if (p.focus) document.getElementById(p.focus)?.focus();
        return;
      }
    }
    setStep(key);
  }

  function setStep(key) {
    const valid = key === "history" ? Boolean(state.current && !isCreating() && !state.current.builtin && state.current.id != null) : STEPS.some((s) => s.key === key);
    state.step = valid ? key : "basics";
    for (const s of STEPS) clearStepNote(s.key);
    const at = stepIndex(state.step);
    document.querySelectorAll("#dtDetailView .dt-panel").forEach((p) => {
      p.hidden = p.getAttribute("data-panel") !== state.step;
    });
    document.querySelectorAll("#dtDetailView .dt-step").forEach((b) => {
      const k = b.getAttribute("data-step");
      const on = k === state.step;
      b.classList.toggle("is-current", on);
      b.classList.toggle("is-done", isCreating() && stepIndex(k) < at);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (state.step === "preview") refreshPreview();
    const nav = document.querySelector("#dtDetailView .dt-steps");
    if (nav && nav.getBoundingClientRect().top < 0) nav.scrollIntoView({ block: "start" });
  }

  function renderDetail() {
    const host = document.getElementById("dtDetailView");
    if (!host || !state.current) return;
    setPageHead(detailHeadContext());
    showView("detail");
    const errorsBox = h("div", { id: "dtErrors", className: "tb-message tb-message--error dt-errors", attrs: { hidden: true, role: "alert" } });
    if (isCreating()) setChildren(host, detailHeader(), creationContext(), errorsBox, stepNav(), basicsPanel(), sectionsPanel(), previewPanel());
    else setChildren(host, detailHeader(), actionBar(), bannerFor(), errorsBox, stepNav(), basicsPanel(), sectionsPanel(), previewPanel(), historyPanel(), saveBar());
    renderSections();
    renderErrors();
    setStep(state.step);
    if (state.step !== "preview" && !readOnly() && state.current.definition.sections.length) scheduleValidate(0);
  }

  /* ------------------------------------------------------------------ */
  /* actions                                                             */
  /* ------------------------------------------------------------------ */

  let previewSeq = 0;
  let validateTimer = null;

  function scheduleValidate(delay) {
    clearTimeout(validateTimer);
    validateTimer = setTimeout(refreshPreview, delay == null ? 700 : delay);
  }

  /** Validates the definition (server rules) and, when the preview step is open, renders it. */
  async function refreshPreview() {
    clearTimeout(validateTimer);
    if (!state.current) return;
    const seq = ++previewSeq;
    const frame = document.getElementById("dtPreviewFrame");
    const pre = document.getElementById("dtSkeleton");
    document.querySelectorAll(".dt-preview-tab").forEach((b) => b.setAttribute("aria-selected", b.getAttribute("data-tab") === state.previewTab ? "true" : "false"));
    const r = await api("POST", `${API}/preview`, { definition: state.current.definition });
    if (seq !== previewSeq) return;
    const keep = state.errors.filter((e) => !isDefinitionPath(errPath(e)));
    if (!r.ok) {
      setErrors([...keep, ...(r.body.errors || [])]);
      if (pre) {
        pre.textContent = `${errorText(r)}\nFix the problems listed above to see the preview.`;
        pre.hidden = false;
      }
      if (frame) frame.hidden = true;
      return;
    }
    if (state.errors.length !== keep.length) setErrors(keep);
    if (state.step !== "preview") return;
    const data = r.body.data;
    if (pre) {
      pre.textContent = data.skeletonText || "(empty)";
      pre.hidden = state.previewTab !== "skeleton";
    }
    if (frame) frame.hidden = state.previewTab !== "rendered";
    if (state.previewTab !== "rendered" || !frame) return;
    try {
      const res = await fetch("/api/preview-page", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ title: `${stageLabel(state.current.stage)} — template preview`, text: data.previewText })
      });
      const html = await res.text();
      if (seq === previewSeq) frame.srcdoc = html;
    } catch {
      if (seq === previewSeq) frame.srcdoc = "<p>Preview unavailable — is the local server running?</p>";
    }
  }

  function changeNote() {
    const el = document.getElementById("dtChangeNote");
    return el ? el.value.trim() : "";
  }

  async function withSaveButtons(fn) {
    const btns = [...document.querySelectorAll(".dt-save-btn")];
    btns.forEach((b) => (b.disabled = true));
    try {
      return await fn();
    } finally {
      btns.forEach((b) => b.isConnected && (b.disabled = false));
    }
  }

  async function save() {
    if (state.saving) return;
    const cur = state.current;
    const creating = isCreating();
    state.nameTouched = true;
    if (clientErrors().length) {
      renderErrors();
      setStep("basics");
      document.getElementById("dtName")?.focus();
      message("Fix the highlighted fields, then save again.", "warn");
      state.fixMessageShown = true;
      return;
    }
    if (creating && stepProblem("sections")) {
      setStep("sections");
      showStepNote("sections", stepProblem("sections").text);
      return;
    }
    state.saving = true;
    try {
      await saveNow(cur, creating);
    } finally {
      state.saving = false;
    }
  }

  async function saveNow(cur, creating) {
    await withSaveButtons(async () => {
      const definition = { ...cur.definition, stage: cur.stage };
      const r = creating
        ? await api("POST", API, { name: cur.name, description: cur.description || "", stage: cur.stage, definition, basedOn: cur.basedOn || null, changeNote: changeNote() })
        : await api("PUT", `${API}/${cur.id}`, { expectedRowVersion: cur.rowVersion, name: cur.name, description: cur.description || "", definition, changeNote: changeNote() });
      if (!r.ok) {
        const errs = r.body.errors || [];
        for (const e of errs) {
          const m = errPath(e).match(/^sections\.(\d+)/);
          if (m && cur.definition.sections[Number(m[1])]) state.expanded.add(cur.definition.sections[Number(m[1])]);
        }
        setErrors(errs);
        if (errs.length) {
          renderSections();
          setStep(stepForPath(errPath(errs[0])));
        }
        message(errorText(r), r.status === 409 ? "warn" : "error");
        return;
      }
      setErrors([]);
      state.dirty = false;
      const data = r.body.data;
      window.AdminUI?.toastSuccess?.("Draft template saved");
      await loadList();
      if (creating) {
        state.flash = { text: `Created “${data.name}” — version ${data.currentVersionNo}. It is not the default for its stage until you make it one.`, kind: "info" };
        state.nextStep = "basics";
        // Replace the create URL so Back / refresh cannot reopen the filled-in form and create it twice.
        window.history.replaceState(null, "", `#template=${data.ref}`);
        await route(true);
        return;
      }
      state.flash = { text: data.saved && data.saved.unchanged ? "No changes to save." : `Saved ${data.name} — version ${data.currentVersionNo}.`, kind: "info" };
      state.nextStep = state.step;
      navigate(`template=${data.ref}`, true);
    });
  }

  async function cancelEdit() {
    const cur = state.current;
    if (isCreating()) {
      navigate("list");
      return;
    }
    if (state.dirty && !(await confirmDiscard("Your edits since the last save will be lost."))) return;
    await openTemplate(cur.ref, true, state.step);
  }

  function changeStage(stage) {
    const cur = state.current;
    const autoName = cur.name === `${stageLabel(cur.stage)} — custom`;
    cur.stage = stage;
    cur.definition.stage = stage;
    if (autoName) cur.name = `${stageLabel(stage)} — custom`;
    markDirty();
    renderDetail();
  }

  /** Opens the create wizard (#new / #customize / #duplicate) on step 1. */
  function startCreate(mode, current, origin) {
    state.mode = mode;
    state.origin = origin;
    state.current = current;
    resetEditorState("basics");
    message(state.flash ? state.flash.text : "", state.flash ? state.flash.kind : null);
    state.flash = null;
    renderDetail();
    window.scrollTo(0, 0);
    document.getElementById("dtName")?.focus({ preventScroll: true });
  }

  function draftFrom(t, name) {
    return { ref: null, id: null, builtin: false, isDefault: false, currentVersionNo: null, currentVersionId: null, name, description: t.builtin ? "" : t.description || "", stage: t.stage, status: "available", basedOn: t.ref, definition: clone(t.definition), versions: [] };
  }

  async function loadForCreate(ref, force) {
    if (!force && state.dirty && !(await confirmDiscard())) return false;
    const r = await api("GET", `${API}/${encodeURIComponent(ref)}`);
    if (!r.ok) {
      state.flash = { text: errorText(r), kind: "error" };
      window.history.replaceState(null, "", "#list");
      await showList(true);
      return null;
    }
    return r.body.data;
  }

  async function openCustomize(ref, force) {
    const t = await loadForCreate(ref, force);
    if (!t) return t !== false;
    if (!t.builtin) {
      window.history.replaceState(null, "", `#duplicate=${t.ref}`);
      return openDuplicate(t.ref, true);
    }
    startCreate("customize", draftFrom(t, `${stageLabel(t.stage)} — custom`), { ref: t.ref, name: t.name, stage: t.stage, sectionCount: t.definition.sections.length });
    return true;
  }

  async function openDuplicate(ref, force) {
    const t = await loadForCreate(ref, force);
    if (!t) return t !== false;
    if (t.builtin) {
      window.history.replaceState(null, "", `#customize=${t.ref}`);
      return openCustomize(t.ref, true);
    }
    startCreate("duplicate", draftFrom(t, `${t.name} (copy)`), { ref: t.ref, name: t.name, stage: t.stage, versionNo: t.currentVersionNo });
    return true;
  }

  async function rowVersionAction(method, path, okText) {
    const cur = state.current;
    if (state.dirty && !(await window.AdminUI.simpleConfirm({ title: "Discard unsaved changes?", details: "This action reloads the template; unsaved section edits are lost.", warnText: "", confirmLabel: "Continue" }))) return;
    const r = await api(method, `${API}/${cur.id}/${path}`, { expectedRowVersion: cur.rowVersion });
    if (!r.ok) return message(errorText(r), r.status === 409 ? "warn" : "error");
    state.flash = { text: okText, kind: "info" };
    state.dirty = false;
    await loadList();
    await openTemplate(cur.ref, true, state.step);
  }

  async function archive() {
    const ok = await window.AdminUI.simpleConfirm({
      title: "Archive this template?",
      details: "Archived templates are not offered in the Generator. Drafts laid out with it keep their text. You can restore it later.",
      warnText: "",
      confirmLabel: "Archive"
    });
    if (ok) await rowVersionAction("POST", "archive", "Template archived.");
  }

  /* permanent delete: the server re-checks every rule under lock; these dialogs only explain them */

  async function withBusy(trigger, fn) {
    if (state.busy) return undefined;
    state.busy = true;
    if (trigger) trigger.disabled = true;
    try {
      return await fn();
    } finally {
      state.busy = false;
      if (trigger && trigger.isConnected) trigger.disabled = false;
    }
  }

  function blockerText(blockers) {
    return (blockers || []).map((b) => b.message).join(" ");
  }

  /** Explains why a delete was refused; offers Archive where that is the safe alternative. */
  async function showDeleteBlocked(title, blockers, archiveTarget) {
    const ok = await window.AdminUI.simpleConfirm({
      title,
      details: `${blockerText(blockers)}${archiveTarget ? " Archive keeps the template and its drafts unchanged and only hides it from the Generator." : ""}`,
      warnText: "Nothing was deleted.",
      confirmLabel: archiveTarget ? "Archive instead" : "OK",
      variant: archiveTarget ? undefined : "safe"
    });
    if (ok && archiveTarget) await archiveTemplateById(archiveTarget);
  }

  async function archiveTemplateById(t) {
    if (state.current && state.current.id === t.id) return rowVersionAction("POST", "archive", "Template archived.");
    const r = await api("POST", `${API}/${t.id}/archive`, { expectedRowVersion: t.rowVersion });
    if (!r.ok) return message(errorText(r), r.status === 409 ? "warn" : "error");
    message(`“${t.name}” archived.`, "info");
    return loadList();
  }

  function templateTitle(t) {
    return `“${t.name}” (ID: ${t.templateId})`;
  }

  async function deleteTemplate(row, trigger) {
    if (row.id == null) return;
    const editing = state.current && state.current.id === row.id;
    if (editing && state.dirty && !(await confirmDiscard("Deleting the template discards your unsaved edits."))) return;
    await withBusy(trigger, async () => {
      const check = await api("GET", `${API}/${row.id}/delete-check`);
      if (!check.ok) {
        message(errorText(check), check.status === 404 ? "warn" : "error");
        if (check.status === 404) await loadList();
        return;
      }
      const c = check.body.data;
      if (!c.canDelete) return showDeleteBlocked(`Can't delete ${templateTitle(c)}`, c.blockers, c.canArchive ? { id: c.templateId, name: c.name, rowVersion: c.rowVersion } : null);
      const ok = await window.AdminUI.typedConfirm({
        title: `Permanently delete ${templateTitle(c)}?`,
        details:
          `Template ID: ${c.templateId} · Stage: ${stageLabel(c.stage)} · ${c.status === "archived" ? "Archived" : "Active"} · ` +
          `${c.versionCount} saved version${c.versionCount === 1 ? "" : "s"}. The template and all of its versions are removed from the database. ` +
          "No draft uses it; drafts, published pages, other templates and the audit history are not changed.",
        warnText: "Permanent — this cannot be undone. Archive hides a template and keeps it instead.",
        confirmLabel: "Delete permanently",
        variant: "danger"
      });
      if (!ok) return;
      const r = await api("POST", `${API}/${c.templateId}/delete`, { confirm: true, confirmTemplateId: c.templateId, expectedRowVersion: c.rowVersion });
      if (!r.ok) {
        if (r.status === 409 && r.body.blockers) return showDeleteBlocked(`Can't delete ${templateTitle(c)}`, r.body.blockers, r.body.canArchive ? { id: c.templateId, name: c.name, rowVersion: c.rowVersion } : null);
        message(errorText(r), r.status === 409 || r.status === 404 ? "warn" : "error");
        if (r.status === 404) await loadList();
        return;
      }
      const d = r.body.data;
      const text = `${templateTitle(c)} was permanently deleted with ${d.versionsDeleted} version${d.versionsDeleted === 1 ? "" : "s"}.`;
      if (state.list) state.list.templates = (state.list.templates || []).filter((t) => t.id !== c.templateId);
      if (state.current && state.current.id === c.templateId) {
        state.dirty = false;
        state.flash = { text, kind: "info" };
        await loadList();
        navigate("list", true);
        return;
      }
      await loadList();
      message(text, "info");
    });
  }

  async function deleteVersion(v, trigger) {
    const cur = state.current;
    if (!cur || cur.id == null) return;
    if (state.dirty && !(await confirmDiscard("Deleting a version reloads the template; unsaved section edits are lost."))) return;
    await withBusy(trigger, async () => {
      const reload = async () => {
        await loadList();
        await openTemplate(cur.ref, true, "history");
      };
      const check = await api("GET", `${API}/${cur.id}/versions/${v.id}/delete-check`);
      if (!check.ok) {
        state.flash = { text: errorText(check), kind: check.status === 404 ? "warn" : "error" };
        return reload();
      }
      const c = check.body.data;
      const label = `version ${c.versionNo} of ${templateTitle(c)}`;
      if (!c.canDelete) return showDeleteBlocked(`Can't delete ${label}`, c.blockers, null);
      const ok = await window.AdminUI.typedConfirm({
        title: `Permanently delete version ${c.versionNo}?`,
        details:
          `Template: ${templateTitle(c)} · Version ${c.versionNo} (version ID: ${c.versionId}) · saved ${fmtDate(c.createdAt)}${c.createdBy ? ` by ${c.createdBy}` : ""}` +
          `${c.changeNote ? ` · note “${c.changeNote}”` : ""} · fingerprint ${String(c.sha || "").slice(0, 10)}. ` +
          `Only this version is removed. The template, its current version ${c.currentVersionNo}, the other versions, drafts and published pages are not changed.`,
        warnText: "Permanent — a deleted version cannot be viewed or restored again.",
        confirmLabel: `Delete version ${c.versionNo}`,
        variant: "danger"
      });
      if (!ok) return;
      const r = await api("POST", `${API}/${c.templateId}/versions/${c.versionId}/delete`, { confirm: true, confirmVersionId: c.versionId, expectedRowVersion: c.rowVersion });
      if (!r.ok) {
        if (r.status === 409 && r.body.blockers) return showDeleteBlocked(`Can't delete ${label}`, r.body.blockers, null);
        state.flash = { text: errorText(r), kind: r.status === 409 || r.status === 404 ? "warn" : "error" };
        return reload();
      }
      if (state.viewingVersion && state.viewingVersion.id === c.versionId) state.viewingVersion = null;
      state.flash = { text: `Version ${c.versionNo} of ${templateTitle(c)} was permanently deleted.`, kind: "info" };
      return reload();
    });
  }

  async function viewVersion(versionId) {
    const cur = state.current;
    if (state.dirty && !(await confirmDiscard("Viewing an old version replaces the sections on screen."))) return;
    const r = await api("GET", `${API}/${cur.id}/versions/${versionId}`);
    if (!r.ok) return message(errorText(r), "error");
    state.viewingVersion = r.body.data;
    state.current = { ...cur, definition: clone(r.body.data.definition) };
    state.dirty = false;
    state.errors = [];
    state.step = "sections";
    renderDetail();
    window.scrollTo(0, 0);
  }

  async function restoreViewedVersion() {
    const cur = state.current;
    const v = state.viewingVersion;
    const r = await api("POST", `${API}/${cur.id}/versions/${v.id}/restore`, { expectedRowVersion: cur.rowVersion });
    if (!r.ok) return message(errorText(r), r.status === 409 ? "warn" : "error");
    state.flash = { text: `Version ${v.versionNo} restored as version ${r.body.data.currentVersionNo}.`, kind: "info" };
    state.viewingVersion = null;
    await loadList();
    await openTemplate(cur.ref, true);
  }

  function resetEditorState(step) {
    state.dirty = false;
    state.viewingVersion = null;
    state.errors = [];
    state.expanded = new WeakSet();
    state.sectionsTouched = false;
    state.nameTouched = false;
    state.step = step || "basics";
  }

  async function openTemplate(ref, force, step) {
    if (!force && state.dirty && !(await confirmDiscard())) return false;
    const r = await api("GET", `${API}/${encodeURIComponent(ref)}`);
    if (!r.ok) {
      state.flash = { text: errorText(r), kind: "error" };
      window.history.replaceState(null, "", "#list");
      await showList(true);
      return true;
    }
    const t = r.body.data;
    const sameTemplate = state.mode === "template" && state.current && state.current.ref === t.ref;
    const nextStep = step || state.nextStep || (sameTemplate ? state.step : "basics");
    state.nextStep = null;
    state.mode = "template";
    state.origin = null;
    state.current = { ...t, definition: clone(t.definition) };
    resetEditorState(nextStep);
    message(state.flash ? state.flash.text : "", state.flash ? state.flash.kind : null);
    state.flash = null;
    renderDetail();
    if (!sameTemplate) window.scrollTo(0, 0);
    return true;
  }

  /** #new=<STAGE>: a blank template — no sections copied from a built-in. */
  async function newTemplate(stage, force) {
    if (!force && state.dirty && !(await confirmDiscard())) return false;
    const s = state.meta.stages.some((x) => x.key === stage) ? stage : state.meta.stages[0].key;
    startCreate("new", { ref: null, id: null, builtin: false, isDefault: false, currentVersionNo: null, currentVersionId: null, name: "", description: "", stage: s, status: "available", basedOn: null, definition: { stage: s, sections: [] }, versions: [] }, null);
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* routing + init                                                      */
  /* ------------------------------------------------------------------ */

  let suppressHash = false;
  function navigate(fragment, force) {
    const next = `#${fragment}`;
    if (window.location.hash === next) return route(force);
    suppressHash = Boolean(force);
    window.location.hash = next;
    return undefined;
  }

  async function route(force) {
    const hash = window.location.hash;
    const m = hash.match(ROUTE_RE);
    let accepted;
    if (!m) accepted = await showList(force);
    else if (m[1] === "new") accepted = await newTemplate(m[2], force);
    else if (m[1] === "customize") accepted = await openCustomize(m[2], force);
    else if (m[1] === "duplicate") accepted = await openDuplicate(m[2], force);
    else accepted = await openTemplate(m[2], force);
    if (accepted === false) {
      window.history.replaceState(null, "", state.lastHash || "#list");
      return;
    }
    state.lastHash = window.location.hash || "#list";
  }

  function bindListControls() {
    const sel = document.getElementById("dtStageFilter");
    if (sel) for (const s of state.meta.stages) sel.appendChild(h("option", { value: s.key, text: s.label }));
    const on = (id, ev, key) =>
      document.getElementById(id)?.addEventListener(ev, (e) => {
        state.filters[key] = e.target.value;
        renderList();
      });
    on("dtSearch", "input", "q");
    on("dtStageFilter", "change", "stage");
    on("dtKindFilter", "change", "kind");
    on("dtStatusFilter", "change", "status");
  }

  async function init() {
    const r = await api("GET", `${API}/meta`);
    if (!r.ok) {
      message(errorText(r), "error");
      return;
    }
    state.meta = r.body.data;
    renderStatus();
    bindListControls();
    await loadList();
    document.getElementById("dtNewBtn")?.addEventListener("click", () => startNew());
    window.addEventListener("hashchange", () => {
      const force = suppressHash;
      suppressHash = false;
      route(force);
    });
    window.addEventListener("beforeunload", (e) => {
      if (!state.dirty) return;
      e.preventDefault();
      e.returnValue = "";
    });
    await route(true);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
