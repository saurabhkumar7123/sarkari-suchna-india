/**
 * Matching Rules admin UI (/admin/automation-rules): Recruitment Identity Rules + Stage Detection Rules.
 *
 * Forms only (no JSON editing). Text is inserted with textContent / value — never innerHTML.
 * Saves need the rule version the screen loaded (stale edits are refused by the server) and a
 * confirmation; "Test" panels call preview endpoints that never change records or fetch sources.
 */
(function () {
  "use strict";

  const API = "/api/admin/automation-rules";
  const state = {
    data: null,
    tab: "identity",
    edit: { identity: null, stage: null },
    dirty: { identity: false, stage: false },
    errors: { identity: [], stage: [] },
    results: { identity: null, stage: null },
    notice: { identity: null, stage: null },
    openStages: new Set()
  };

  const KIND_NAME = { identity: "Recruitment identity", stage: "Stage detection" };
  const KIND_STEP = { identity: 2, stage: 3 };
  const VIEW_ID = { identity: "arIdentityView", stage: "arStageView" };
  const TEST_ID = { identity: "arIdentityTest", stage: "arStageTest" };
  const SAVE_ID = { identity: "arIdentitySave", stage: "arStageSave" };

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

  function errorList(r) {
    const b = (r && r.body) || {};
    if (Array.isArray(b.errors)) return b.errors.map((e) => (typeof e === "string" ? e : e.message || String(e)));
    return [b.message || `Request failed (${r.status})`];
  }

  function message(text, kind) {
    const el = document.getElementById("arMessage");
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

  async function confirmAction(title, details) {
    if (window.AdminUI && typeof window.AdminUI.simpleConfirm === "function") {
      return Boolean(await window.AdminUI.simpleConfirm({ title, details, confirmLabel: "Save rules" }));
    }
    return window.confirm(`${title}\n\n${details}`);
  }

  function markDirty(kind) {
    state.dirty[kind] = true;
    state.notice[kind] = null;
    syncDirty(kind);
  }

  /** Every "unsaved" / "nothing unsaved" indicator for a rule set follows state.dirty. */
  function syncDirty(kind) {
    const dirty = state.dirty[kind];
    const flag = document.getElementById(`arDirty-${kind}`);
    if (flag) flag.hidden = !dirty;
    document.querySelectorAll(`[data-ar-dirty="${kind}"]`).forEach((el) => {
      el.hidden = !dirty;
    });
    document.querySelectorAll(`[data-ar-clean="${kind}"]`).forEach((el) => {
      el.hidden = dirty;
    });
    if (dirty) {
      document.querySelectorAll(`[data-ar-notice="${kind}"]`).forEach((el) => {
        el.hidden = true;
      });
    }
  }

  function liveBadge(set) {
    return badge(set.source === "saved" ? `Saved rules · version ${set.rowVersion}` : "Built-in defaults", set.source === "saved" ? "info" : null);
  }

  function lastChanged(set) {
    return set.updatedBy ? h("span", { className: "ar-small", text: `Last changed by ${set.updatedBy} · ${fmtDate(set.updatedAt)}` }) : null;
  }

  function setStatusRow(set) {
    return h("div", { className: "ar-row ar-row--status" }, h("span", { className: "ar-small ar-small--label", text: "Live:" }), liveBadge(set), lastChanged(set), set.readError ? badge(set.readError, "warn") : null);
  }

  function stepHead(num, title, lead, extra) {
    return h(
      "header",
      { className: "ar-step-head" },
      h("span", { className: "ar-step-num", text: String(num), attrs: { "aria-hidden": "true" } }),
      h("div", { className: "ar-step-head__text" }, h("p", { className: "ar-step-eyebrow", text: `Step ${num}` }), h("h2", { className: "ar-h2", text: title }), lead ? h("p", { className: "ar-lead", text: lead }) : null),
      extra || null
    );
  }

  function toggleRow(checked, label, help, onChange) {
    return h(
      "label",
      { className: "ar-check ar-toggle" },
      h("input", { attrs: { type: "checkbox" }, checked, on: { change: onChange } }),
      h("span", { className: "ar-toggle__text" }, h("strong", { text: label }), help ? h("span", { className: "ar-help", text: help }) : null)
    );
  }

  function emptyResult(text) {
    return h("div", { className: "ar-result__empty" }, h("p", { text }));
  }

  function errorsInto(out, r) {
    out.replaceChildren(
      h(
        "div",
        { className: "ar-verdict ar-verdict--danger", attrs: { role: "alert" } },
        h("p", { className: "ar-verdict__label", text: "Test could not run" }),
        h("ul", { className: "ar-errors" }, errorList(r).map((e) => h("li", { text: e })))
      )
    );
  }

  /* ------------------------------ overview ----------------------------- */

  function renderSafety() {
    const s = (state.data && state.data.safety) || {};
    const el = document.getElementById("arSafety");
    el.replaceChildren(
      h("span", { className: "ar-small ar-small--label", text: "System safety:" }),
      badge(s.automationDormant ? "Automation: dormant (OFF)" : "Automation: active", s.automationDormant ? "ok" : "warn"),
      badge(s.autoPublishLocked ? "Auto-Publish: locked OFF" : "Auto-Publish: NOT locked", s.autoPublishLocked ? "ok" : "danger"),
      badge(s.telegramEnabled ? "Telegram: ON" : "Telegram: OFF", s.telegramEnabled ? "warn" : "ok"),
      badge(s.aiAvailable ? "AI assist: on" : "AI: locked (deterministic only)", s.aiAvailable ? "warn" : "ok", s.aiReason || null)
    );
  }

  function statusCard(kind) {
    const set = state.data[kind];
    const on = !set.definition || set.definition.enabled !== false;
    return h(
      "article",
      { className: "ar-status-card" },
      h(
        "div",
        { className: "ar-status-card__head" },
        h("span", { className: "ar-status-card__step", text: `Step ${KIND_STEP[kind]}`, attrs: { "aria-hidden": "true" } }),
        h("h3", { className: "ar-status-card__title", text: set.title || KIND_NAME[kind] })
      ),
      h(
        "div",
        { className: "ar-status-card__badges" },
        liveBadge(set),
        badge(on ? "Rules ON" : "Rules OFF (built-in only)", on ? "ok" : null),
        h("span", { className: "tb-badge tb-badge--warn ar-dirty-pill", text: "Unsaved changes", attrs: { "data-ar-dirty": kind, hidden: state.dirty[kind] ? null : true } })
      ),
      lastChanged(set),
      set.readError ? h("p", { className: "ar-small ar-small--warn", text: set.readError }) : null,
      h("button", { className: "header-action-btn header-action-btn--ghost ar-status-card__open", text: `Open ${KIND_NAME[kind].toLowerCase()} rules`, attrs: { type: "button" }, on: { click: () => goStep(KIND_STEP[kind]) } })
    );
  }

  function renderOverview() {
    const el = document.getElementById("arOverview");
    if (!el || !state.data) return;
    el.replaceChildren(statusCard("identity"), statusCard("stage"));
  }

  /* ------------------------------ identity ----------------------------- */

  const MODE_HINT = {
    required: "Must be present on both sides and equal.",
    weighted: "Adds its weight to the score when equal; neutral if missing.",
    optional: "Shown to reviewers; not scored.",
    ignored: "Not used."
  };
  const MODE_BADGE = { required: "info", weighted: "ok", optional: null, ignored: null };

  function renderIdentity() {
    const view = document.getElementById("arIdentityView");
    const set = state.data.identity;
    const meta = state.data.meta.identity;
    const def = state.edit.identity;
    const modeLabel = Object.fromEntries(meta.modes.map((m) => [m.key, m.label]));
    const modeHelp = Object.fromEntries(meta.modes.map((m) => [m.key, m.help]));

    const enabled = toggleRow(def.enabled, "Use these rules", null, (e) => {
      def.enabled = e.target.checked;
      markDirty("identity");
    });

    const signalCards = meta.signals.map((sig) => {
      const cfg = def.signals[sig.key];
      const modeBadge = h("span");
      const hint = h("p", { className: "ar-signal__hint" });
      const weightHelp = h("span", { className: "ar-help" });
      const mode = h(
        "select",
        {
          attrs: { "aria-label": `${sig.label} mode` },
          on: {
            change: (e) => {
              cfg.mode = e.target.value;
              sync();
              markDirty("identity");
            }
          }
        },
        meta.modes.map((m) => h("option", { value: m.key, text: m.label, attrs: { selected: m.key === cfg.mode ? true : null } }))
      );
      const weight = h("input", {
        attrs: { type: "number", min: "0", max: "100", step: "1", inputmode: "numeric", "aria-label": `${sig.label} weight` },
        value: String(cfg.weight),
        on: {
          input: (e) => {
            cfg.weight = Number(e.target.value);
            markDirty("identity");
          }
        }
      });
      const weightField = h("label", { className: "ar-field ar-field--weight" }, h("span", { className: "ar-field__label", text: "Weight (0–100)" }), weight, weightHelp);
      function sync() {
        const counts = cfg.mode === "required" || cfg.mode === "weighted";
        modeBadge.className = `tb-badge${MODE_BADGE[cfg.mode] ? ` tb-badge--${MODE_BADGE[cfg.mode]}` : ""}`;
        modeBadge.textContent = modeLabel[cfg.mode] || cfg.mode;
        hint.textContent = MODE_HINT[cfg.mode] || modeHelp[cfg.mode] || "";
        weightField.classList.toggle("ar-field--muted", !counts);
        weightHelp.textContent = counts ? "" : "Not used in this mode.";
      }
      sync();
      return h(
        "article",
        { className: "ar-signal" },
        h("div", { className: "ar-signal__head" }, h("h4", { className: "ar-signal__title", text: sig.label }), modeBadge),
        h("p", { className: "ar-help", text: sig.help }),
        h("div", { className: "ar-signal__controls" }, h("label", { className: "ar-field" }, h("span", { className: "ar-field__label", text: "How it counts" }), mode), weightField),
        hint
      );
    });

    const numberField = (label, help, key, min, max) =>
      h(
        "label",
        { className: "ar-field" },
        h("span", { className: "ar-field__label", text: label }),
        h("input", {
          attrs: { type: "number", min: String(min), max: String(max), step: "1", inputmode: "numeric" },
          value: String(def.thresholds[key]),
          on: {
            input: (e) => {
              def.thresholds[key] = Number(e.target.value);
              markDirty("identity");
            }
          }
        }),
        h("span", { className: "ar-help", text: help })
      );

    const editor = h(
      "section",
      { className: "tb-card ar-section", id: "arIdentityRules", attrs: { "aria-label": "Step 2: Recruitment identity rules" } },
      stepHead(2, "Recruitment identity rules"),
      setStatusRow(set),
      enabled,
      h("h3", { className: "ar-h3", text: "Signals" }),
      h("div", { className: "ar-signal-grid" }, signalCards),
      h("h3", { className: "ar-h3", text: "Decision scores" }),
      h(
        "div",
        { className: "ar-threshold-grid" },
        numberField("Existing recruitment at", "Score at or above → same recruitment.", "existing", 1, 100),
        numberField("Possible match at", "Score at or above → possible match (review).", "possible", 0, 100),
        numberField("Matching signals needed", "Minimum scored signals that must match.", "minMatchedSignals", 1, 4)
      )
    );

    view.replaceChildren(h("div", { className: "ar-stack" }, editor, identityTestPanel(), saveCard("identity")));
  }

  function testModeNote(kind) {
    return h(
      "div",
      { className: "ar-test-note" },
      badge("Test only", "info"),
      h("span", { className: "ar-test-note__dirty", text: "Includes unsaved changes.", attrs: { "data-ar-dirty": kind, hidden: state.dirty[kind] ? null : true } })
    );
  }

  function subStep(num, title, ...children) {
    return h("div", { className: "ar-substep" }, h("p", { className: "ar-substep__title" }, h("span", { className: "ar-substep__num", text: String(num), attrs: { "aria-hidden": "true" } }), title), ...children);
  }

  function runButton(run) {
    const btn = h("button", { className: "header-action-btn header-action-btn--primary", text: "Run test", attrs: { type: "button" } });
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      btn.textContent = "Testing…";
      try {
        await run();
      } finally {
        btn.disabled = false;
        btn.textContent = "Run test";
      }
    });
    return btn;
  }

  function identityTestPanel() {
    const meta = state.data.meta.identity;
    const inputs = {};
    const field = (key, label, placeholder) => {
      inputs[key] = h("input", { attrs: { type: "text", placeholder, maxlength: "200" } });
      return h("label", { className: "ar-field" }, h("span", { className: "ar-field__label", text: label }), inputs[key]);
    };
    const sampleSelect = h("select", { attrs: { "aria-label": "Sample case" } }, h("option", { value: "", text: "— type my own values —" }), meta.samples.map((s) => h("option", { value: s.id, text: s.label })));
    const lookup = h("input", { attrs: { type: "checkbox" } });
    const sampleNote = h("p", { className: "ar-help ar-help--block", text: "Using the sample's values.", attrs: { hidden: true } });
    const out = h("div", { className: "ar-result", id: "arIdentityResult", attrs: { "aria-live": "polite" } }, emptyResult("No test run yet."));
    const lookupRow = h("label", { className: "ar-check" }, lookup, "Compare with existing recruitments in the database (read-only); otherwise with the sample recruitments");
    sampleSelect.addEventListener("change", () => {
      const s = meta.samples.find((x) => x.id === sampleSelect.value);
      const usingSample = Boolean(s);
      for (const [key, input] of Object.entries(inputs)) {
        input.readOnly = usingSample;
        if (s) input.value = (s.incoming && s.incoming[key]) || "";
      }
      lookup.disabled = usingSample;
      lookupRow.classList.toggle("is-disabled", usingSample);
      sampleNote.hidden = !usingSample;
    });
    const run = async () => {
      const body = { definition: state.edit.identity };
      if (sampleSelect.value) body.sampleId = sampleSelect.value;
      else {
        body.incoming = {
          organization: inputs.organization.value,
          exam_name: inputs.exam_name.value,
          post_name: inputs.post_name.value,
          advertisement_no: inputs.advertisement_no.value,
          recruitment_year: inputs.recruitment_year.value
        };
        body.useExistingRecruitments = lookup.checked;
        if (!lookup.checked) body.candidates = meta.samples[0].candidates;
      }
      out.replaceChildren(h("p", { className: "tb-empty", text: "Testing…" }));
      const r = await api("POST", `${API}/identity/preview`, body);
      if (!r.ok) {
        errorsInto(out, r);
        return;
      }
      out.replaceChildren(renderIdentityResult(r.body.data));
    };
    return h(
      "section",
      { className: "tb-card ar-section ar-test", id: TEST_ID.identity, attrs: { "aria-label": "Step 4: Test the identity rules" } },
      stepHead(4, "Test the rules"),
      testModeNote("identity"),
      h(
        "div",
        { className: "ar-test-grid" },
        h(
          "div",
          { className: "ar-test-input" },
          subStep(
            1,
            "Input",
            h("label", { className: "ar-field" }, h("span", { className: "ar-field__label", text: "Sample case" }), sampleSelect),
            sampleNote,
            h("div", { className: "ar-form-grid" }, field("organization", "Organization", "e.g. SSC"), field("exam_name", "Exam", "e.g. CGL"), field("post_name", "Post", "optional"), field("advertisement_no", "Advertisement no.", "e.g. 01/2026"), field("recruitment_year", "Year", "e.g. 2026")),
            lookupRow
          ),
          subStep(2, "Run", h("div", { className: "ar-run" }, runButton(run)))
        ),
        h("div", { className: "ar-test-output" }, subStep(3, "Result", out))
      )
    );
  }

  const DECISION_KIND = { existing: "ok", new: "info", duplicate: "warn", uncertain: "warn" };
  const DECISION_LABEL = { existing: "Existing recruitment", new: "New recruitment", duplicate: "Duplicate", uncertain: "Uncertain — Needs Review" };
  const OUTCOME_LABEL = { strong: "Strong match", possible: "Possible match", insufficient: "Not enough evidence", ambiguous: "Conflicting — review", different: "Different recruitment", weak: "Weak match" };
  const SIGNAL_STATUS = { matched: "✓ Matched", conflict: "✕ Conflict", missing: "? Missing", ignored: "– Ignored" };

  function sideText(side) {
    if (!side) return "—";
    return `${side.original || "—"}${side.normalized && side.normalized !== side.original ? ` → ${side.normalized}` : ""}`;
  }

  function renderIdentityResult(d) {
    const inc = d.incoming || {};
    const n = inc.normalized || {};
    const kind = DECISION_KIND[d.proposedDecision] || "warn";
    const verdict = h(
      "div",
      { className: `ar-verdict ar-verdict--${kind}` },
      h("p", { className: "ar-verdict__label", text: "Proposed decision (test result)" }),
      h("div", { className: "ar-decision" }, h("strong", { className: "ar-verdict__value", text: DECISION_LABEL[d.proposedDecision] || d.proposedDecision }), d.proposedRecruitmentId ? badge(`recruitment #${d.proposedRecruitmentId}`, "info") : null)
    );
    const notes = h(
      "div",
      { className: "ar-chips ar-result__notes" },
      badge(d.lookedUp ? "Compared with database recruitments (read-only)" : "Compared with sample recruitments", null),
      d.enabled === false ? badge("Rules are OFF — live, only the built-in matcher decides", "warn") : null
    );
    const why = (d.reasons || []).length ? h("div", { className: "ar-result__block" }, h("h4", { className: "ar-h4", text: "Why" }), h("ul", { className: "tb-list--tight" }, d.reasons.map((r) => h("li", { text: r })))) : null;
    const identity = h(
      "div",
      { className: "ar-result__block" },
      h("h4", { className: "ar-h4", text: "New document — values used for matching" }),
      h(
        "dl",
        { className: "ar-kv" },
        h("div", null, h("dt", { text: "Organization" }), h("dd", { text: n.organization || "—" })),
        h("div", null, h("dt", { text: "Exam / post" }), h("dd", { text: n.exam || n.post || "—" })),
        h("div", null, h("dt", { text: "Advertisement no." }), h("dd", { text: n.advertisement_no || "—" })),
        h("div", null, h("dt", { text: "Year" }), h("dd", { text: n.year || "—" }))
      )
    );
    const cands = (d.candidates || []).map((c) =>
      h(
        "details",
        { className: "ar-candidate", attrs: { open: c === d.candidates[0] ? true : null } },
        h(
          "summary",
          null,
          h("span", { className: "ar-candidate__title" }, h("strong", { text: `#${c.recruitmentId} ${c.title || ""}` })),
          h(
            "span",
            { className: "ar-chips" },
            badge(`${OUTCOME_LABEL[c.outcome] || c.outcome} · score ${c.score}`, c.outcome === "strong" ? "ok" : c.outcome === "different" || c.outcome === "weak" ? null : "warn"),
            h("span", { className: "ar-count ar-count--matched", text: `✓ ${(c.matched || []).length} matched` }),
            h("span", { className: "ar-count ar-count--conflict", text: `✕ ${(c.conflicts || []).length} conflict` }),
            h("span", { className: "ar-count ar-count--missing", text: `? ${(c.missing || []).length} missing` })
          )
        ),
        h("ul", { className: "tb-list--tight" }, (c.reasons || []).map((r) => h("li", { text: r }))),
        h(
          "div",
          { className: "tb-table-wrap" },
          h(
            "table",
            { className: "tb-table ar-signal-table" },
            h("thead", null, h("tr", null, h("th", { text: "Signal" }), h("th", { text: "Rule" }), h("th", { text: "New document" }), h("th", { text: "Existing recruitment" }), h("th", { text: "Result" }))),
            h(
              "tbody",
              null,
              (c.signals || []).map((s) =>
                h(
                  "tr",
                  null,
                  h("td", { text: s.label }),
                  h("td", { text: s.mode === "ignored" ? "ignored" : `${s.mode}${s.weight ? ` (${s.weight})` : ""}` }),
                  h("td", { text: sideText(s.incoming) }),
                  h("td", { text: sideText(s.candidate) }),
                  h("td", { className: `ar-signal--${s.status}` }, h("strong", { text: SIGNAL_STATUS[s.status] || s.status }), s.reason ? h("span", { className: "ar-signal__reason", text: s.reason }) : null)
                )
              )
            )
          )
        )
      )
    );
    return h(
      "div",
      null,
      verdict,
      notes,
      why,
      identity,
      h("div", { className: "ar-result__block" }, h("h4", { className: "ar-h4", text: `Compared recruitments (${cands.length})` }), cands.length ? cands : h("p", { className: "tb-empty", text: "No existing recruitments to compare." }))
    );
  }

  /* ------------------------------ stage ----------------------------- */

  function wordsToList(text) {
    return String(text || "")
      .split(/[\n,]+/)
      .map((w) => w.trim())
      .filter(Boolean);
  }

  const WHERE_LABEL = { title: "Title", head: "Opening lines", url: "Link", text: "Text", fields: "Fields" };

  function openStageCard(r) {
    if (!r) return;
    const card = document.getElementById(`arStageRule-${r.id}`);
    if (!card) return;
    card.open = true;
    card.scrollIntoView({ behavior: "smooth", block: "start" });
    const summary = card.querySelector("summary");
    if (summary) summary.focus({ preventScroll: true });
  }

  function renderStage() {
    const view = document.getElementById("arStageView");
    const set = state.data.stage;
    const meta = state.data.meta.stage;
    const def = state.edit.stage;
    const stageLabel = Object.fromEntries(meta.stages.map((s) => [s.key, s.label]));
    const stageOrder = meta.stages.map((s) => s.key);
    const rank = (key) => (stageOrder.includes(key) ? stageOrder.indexOf(key) : stageOrder.length);
    const flowItems = {};

    const syncFlow = () => {
      for (const s of meta.stages) {
        const item = flowItems[s.key];
        if (item) item.classList.toggle("is-off", !def.rules.some((r) => r.stage === s.key && r.enabled));
      }
    };

    const ordered = def.rules.map((r, i) => ({ r, i })).sort((a, b) => rank(a.r.stage) - rank(b.r.stage) || a.i - b.i);

    const rules = ordered.map(({ r }) => {
      const label = stageLabel[r.stage] || r.stage;
      const card = h("details", { className: `ar-rule ar-stage${r.enabled ? "" : " ar-rule--off"}`, id: `arStageRule-${r.id}`, attrs: { open: state.openStages.has(r.id) ? true : null } });
      card.addEventListener("toggle", () => {
        if (card.open) state.openStages.add(r.id);
        else state.openStages.delete(r.id);
      });
      const statusBadge = h("span");
      const counts = h("span", { className: "ar-stage__counts" });
      const syncSummary = () => {
        statusBadge.className = `tb-badge${r.enabled ? " tb-badge--ok" : ""}`;
        statusBadge.textContent = r.enabled ? "On" : "Off";
        counts.textContent = `${(r.keywords || []).length} stage words · ${(r.negativeKeywords || []).length} “not this stage” words · ${(r.fieldSignals || []).length} fields`;
      };
      syncSummary();
      const wordsArea = (key, fieldLabel, help) =>
        h(
          "label",
          { className: "ar-field" },
          h("span", { className: "ar-field__label", text: fieldLabel }),
          h("textarea", {
            value: (r[key] || []).join(", "),
            attrs: { rows: "3", "aria-label": `${label} ${fieldLabel}` },
            on: {
              input: (e) => {
                r[key] = wordsToList(e.target.value);
                syncSummary();
                markDirty("stage");
              }
            }
          }),
          h("span", { className: "ar-help", text: help })
        );
      const fieldChecks = h(
        "div",
        { className: "ar-chips" },
        meta.fieldKeys.map((k) =>
          h(
            "label",
            { className: "ar-check ar-chip" },
            h("input", {
              attrs: { type: "checkbox" },
              checked: (r.fieldSignals || []).includes(k),
              on: {
                change: (e) => {
                  const set2 = new Set(r.fieldSignals || []);
                  if (e.target.checked) set2.add(k);
                  else set2.delete(k);
                  r.fieldSignals = [...set2];
                  syncSummary();
                  markDirty("stage");
                }
              }
            }),
            k.replace(/_/g, " ")
          )
        )
      );
      const stageNo = stageOrder.includes(r.stage) ? stageOrder.indexOf(r.stage) + 1 : null;
      card.append(
        h(
          "summary",
          { className: "ar-stage__summary" },
          h("span", { className: "ar-stage__no", text: stageNo ? String(stageNo) : "•", attrs: { "aria-hidden": "true" } }),
          h("span", { className: "ar-stage__main" }, h("span", { className: "ar-rule__head" }, h("span", { className: "ar-rule__title", text: label }), statusBadge), r.description ? h("span", { className: "ar-stage__desc", text: r.description }) : null, counts),
          h("span", { className: "ar-stage__chev", attrs: { "aria-hidden": "true" } })
        ),
        h(
          "div",
          { className: "ar-stage__body" },
          toggleRow(r.enabled, "Rule enabled", null, (e) => {
            r.enabled = e.target.checked;
            card.classList.toggle("ar-rule--off", !r.enabled);
            syncSummary();
            syncFlow();
            markDirty("stage");
          }),
          h(
            "div",
            { className: "ar-words-grid" },
            wordsArea("keywords", "Words that point to this stage", "Comma or line separated, e.g. admit card, hall ticket"),
            wordsArea("negativeKeywords", "“Not this stage” words", "Cancels points where found in the title, link or opening lines.")
          ),
          h("div", { className: "ar-field" }, h("span", { className: "ar-field__label", text: "Extracted fields that support this stage" }), fieldChecks, h("span", { className: "ar-help", text: `+${meta.weights.field} point per extracted field.` })),
          h(
            "div",
            { className: "ar-threshold-grid" },
            h(
              "label",
              { className: "ar-field" },
              h("span", { className: "ar-field__label", text: "Minimum score" }),
              h("input", {
                attrs: { type: "number", min: "1", max: "20", step: "1", inputmode: "numeric" },
                value: String(r.minScore),
                on: {
                  input: (e) => {
                    r.minScore = Number(e.target.value);
                    markDirty("stage");
                  }
                }
              }),
              h("span", { className: "ar-help", text: "Below this, the stage is not detected." })
            ),
            h(
              "label",
              { className: "ar-field" },
              h("span", { className: "ar-field__label", text: "Priority (tie-break)" }),
              h("input", {
                attrs: { type: "number", min: "0", max: "1000", step: "1", inputmode: "numeric" },
                value: String(r.priority),
                on: {
                  input: (e) => {
                    r.priority = Number(e.target.value);
                    markDirty("stage");
                  }
                }
              }),
              h("span", { className: "ar-help", text: "Higher wins on equal points." })
            )
          )
        )
      );
      return card;
    });

    const flow = h(
      "ol",
      { className: "ar-flow", attrs: { "aria-label": "Stage order" } },
      meta.stages.map((s, i) => {
        const first = ordered.find(({ r }) => r.stage === s.key);
        const item = h(
          "li",
          { className: "ar-flow__item" },
          h("button", { className: "ar-flow__btn", attrs: { type: "button", disabled: first ? null : true }, on: { click: () => openStageCard(first && first.r) } }, h("span", { className: "ar-flow__no", text: String(i + 1), attrs: { "aria-hidden": "true" } }), s.label)
        );
        flowItems[s.key] = item;
        return item;
      })
    );
    syncFlow();

    const setAllOpen = (open) => {
      view.querySelectorAll("details.ar-stage").forEach((d) => {
        d.open = open;
      });
    };

    const w = meta.weights;
    const editor = h(
      "section",
      { className: "tb-card ar-section", id: "arStageRules", attrs: { "aria-label": "Step 3: Stage detection rules" } },
      stepHead(3, "Stage detection rules"),
      setStatusRow(set),
      toggleRow(def.enabled, "Use these rules", null, (e) => {
        def.enabled = e.target.checked;
        markDirty("stage");
      }),
      h("h3", { className: "ar-h3", text: "Points" }),
      h(
        "div",
        { className: "ar-chips ar-points" },
        h("span", { className: "ar-chip", text: `Title +${w.title}` }),
        h("span", { className: "ar-chip", text: `Opening lines +${w.head}` }),
        h("span", { className: "ar-chip", text: `Link +${w.url}` }),
        h("span", { className: "ar-chip", text: `Rest of the text +${w.text} each (max 3)` }),
        h("span", { className: "ar-chip", text: `Supporting field +${w.field}` })
      ),
      h(
        "div",
        { className: "ar-threshold-grid" },
        h(
          "label",
          { className: "ar-field" },
          h("span", { className: "ar-field__label", text: "“Too close to call” at (%)" }),
          h("input", {
            attrs: { type: "number", min: "50", max: "100", step: "5", inputmode: "numeric" },
            value: String(Math.round(def.ambiguityRatio * 100)),
            on: {
              input: (e) => {
                def.ambiguityRatio = Number(e.target.value) / 100;
                markDirty("stage");
              }
            }
          }),
          h("span", { className: "ar-help", text: "Runner-up within this % of the winner → Needs Review." })
        )
      ),
      h(
        "div",
        { className: "ar-stage-toolbar" },
        h("h3", { className: "ar-h3 ar-h3--flush", text: "Stages" }),
        h(
          "div",
          { className: "ar-chips" },
          h("button", { className: "header-action-btn header-action-btn--ghost", text: "Expand all", attrs: { type: "button" }, on: { click: () => setAllOpen(true) } }),
          h("button", { className: "header-action-btn header-action-btn--ghost", text: "Collapse all", attrs: { type: "button" }, on: { click: () => setAllOpen(false) } })
        )
      ),
      flow,
      h("div", { className: "ar-stage-list" }, rules)
    );
    view.replaceChildren(h("div", { className: "ar-stack" }, editor, stageTestPanel(), saveCard("stage")));
  }

  function stageTestPanel() {
    const meta = state.data.meta.stage;
    const stageLabel = Object.fromEntries(meta.stages.map((s) => [s.key, s.label]));
    const sampleSelect = h("select", { attrs: { "aria-label": "Sample document" } }, h("option", { value: "", text: "— type my own text —" }), meta.samples.map((s) => h("option", { value: s.id, text: s.label })));
    const title = h("input", { attrs: { type: "text", maxlength: "300", placeholder: "Document title" } });
    const url = h("input", { attrs: { type: "text", maxlength: "600", placeholder: "Link (optional)" } });
    const text = h("textarea", { attrs: { rows: "4", maxlength: "20000", placeholder: "Paste the first lines of the document" } });
    const classifier = h("select", { attrs: { "aria-label": "Classifier stage" } }, h("option", { value: "", text: "— not compared —" }), meta.stages.map((s) => h("option", { value: s.eventType, text: s.label })));
    const out = h("div", { className: "ar-result", attrs: { "aria-live": "polite" } }, emptyResult("No test run yet."));
    sampleSelect.addEventListener("change", () => {
      const s = meta.samples.find((x) => x.id === sampleSelect.value);
      if (!s) return;
      title.value = s.title || "";
      url.value = s.url || "";
      text.value = s.text || "";
      classifier.value = s.classifierEventType && meta.stages.some((x) => x.eventType === s.classifierEventType) ? s.classifierEventType : "";
    });
    const run = async () => {
      out.replaceChildren(h("p", { className: "tb-empty", text: "Testing…" }));
      const r = await api("POST", `${API}/stage/preview`, {
        definition: state.edit.stage,
        title: title.value,
        url: url.value,
        text: text.value,
        classifierEventType: classifier.value || null
      });
      if (!r.ok) {
        errorsInto(out, r);
        return;
      }
      out.replaceChildren(renderStageResult(r.body.data, stageLabel));
    };
    return h(
      "section",
      { className: "tb-card ar-section ar-test", id: TEST_ID.stage, attrs: { "aria-label": "Step 4: Test the stage rules" } },
      stepHead(4, "Test the rules"),
      testModeNote("stage"),
      h(
        "div",
        { className: "ar-test-grid" },
        h(
          "div",
          { className: "ar-test-input" },
          subStep(
            1,
            "Input",
            h("label", { className: "ar-field" }, h("span", { className: "ar-field__label", text: "Sample document" }), sampleSelect),
            h("label", { className: "ar-field" }, h("span", { className: "ar-field__label", text: "Title" }), title),
            h("label", { className: "ar-field" }, h("span", { className: "ar-field__label", text: "Link" }), url),
            h("label", { className: "ar-field" }, h("span", { className: "ar-field__label", text: "Text" }), text),
            h("label", { className: "ar-field" }, h("span", { className: "ar-field__label", text: "Stage the classifier reported" }), classifier)
          ),
          subStep(2, "Run", h("div", { className: "ar-run" }, runButton(run)))
        ),
        h("div", { className: "ar-test-output" }, subStep(3, "Result", out))
      )
    );
  }

  const STAGE_STATUS_LABEL = { detected: "Stage detected", ambiguous: "Ambiguous — Needs Review", insufficient: "Not enough evidence" };

  function renderStageResult(d, stageLabel) {
    const label = STAGE_STATUS_LABEL[d.status] || d.status;
    const needsReview = d.decision === "needs_review";
    const stageName = d.detectedStage ? (stageLabel && stageLabel[d.detectedStage]) || d.detectedStage.replace(/_/g, " ") : null;
    const verdict = h(
      "div",
      { className: `ar-verdict ar-verdict--${needsReview ? "warn" : "ok"}` },
      h("p", { className: "ar-verdict__label", text: "Proposed stage (test result)" }),
      h("div", { className: "ar-decision" }, h("strong", { className: "ar-verdict__value", text: stageName || label }), stageName ? badge(label, d.status === "detected" ? "ok" : "warn") : null),
      h(
        "div",
        { className: "ar-decision" },
        needsReview ? badge("Needs Review", "warn") : badge("Automatic decision allowed", "ok")
      )
    );
    const why = h(
      "div",
      { className: "ar-result__block" },
      h("h4", { className: "ar-h4", text: "Why" }),
      h("ul", { className: "tb-list--tight" }, h("li", { text: d.reason }), d.comparison && d.comparison.reason && d.comparison.reason !== d.reason ? h("li", { text: d.comparison.reason }) : null)
    );
    const ranking =
      d.candidates && d.candidates.length
        ? h("div", { className: "ar-result__block" }, h("h4", { className: "ar-h4", text: "Stages that reached their minimum score" }), h("div", { className: "ar-chips" }, d.candidates.map((c, i) => h("span", { className: `ar-chip${i === 0 ? " ar-chip--ok" : ""}`, text: `${c.label}: ${c.score} pts` }))))
        : null;
    const table = h(
      "div",
      { className: "ar-result__block" },
      h("h4", { className: "ar-h4", text: "Matched and conflicting words" }),
      (d.matches || []).length
        ? h(
            "div",
            { className: "tb-table-wrap" },
            h(
              "table",
              { className: "tb-table ar-match-table" },
              h("thead", null, h("tr", null, h("th", { text: "Rule" }), h("th", { text: "Points" }), h("th", { text: "Matched words" }), h("th", { text: "“Not this stage” hits" }))),
              h(
                "tbody",
                null,
                (d.matches || []).map((m) =>
                  h(
                    "tr",
                    null,
                    h("td", null, h("strong", { text: m.label }), m.qualifies ? null : h("span", { className: "ar-signal__reason", text: "below minimum" })),
                    h("td", { text: `${m.score} / min ${m.minScore}` }),
                    h("td", null, h("div", { className: "ar-chips" }, (m.evidence || []).map((e) => h("span", { className: "ar-chip ar-chip--ok", text: `${WHERE_LABEL[e.where] || e.where}: ${e.keywords.join(", ")} (+${e.points})` })))),
                    h("td", null, h("div", { className: "ar-chips" }, (m.negative || []).map((n) => h("span", { className: "ar-chip ar-chip--neg", text: `${WHERE_LABEL[n.where] || n.where}: ${n.keyword}` }))))
                  )
                )
              )
            )
          )
        : h("p", { className: "tb-empty", text: "No stage words were found." })
    );
    return h("div", null, verdict, d.enabled === false ? h("div", { className: "ar-chips ar-result__notes" }, badge("Rules are OFF — live, only the document classifier decides", "warn")) : null, why, ranking, table);
  }

  /* ------------------------------ shared ----------------------------- */

  function errorsBox(kind) {
    const errs = state.errors[kind] || [];
    if (!errs.length) return null;
    return h("div", { className: "ar-error-box", attrs: { role: "alert" } }, h("strong", { text: "Not saved — fix these:" }), h("ul", { className: "ar-errors" }, errs.map((e) => h("li", { text: e }))));
  }

  function actionBar(kind) {
    const reason = h("input", { attrs: { type: "text", maxlength: "500", placeholder: "Why are you changing these rules? (recorded in history)" } });
    const save = async () => {
      const set = state.data[kind];
      const ok = await confirmAction(
        `Save ${set.title}?`,
        "New documents will be matched with these rules from now on. They can only send automatic decisions to review — nothing is published or merged automatically."
      );
      if (!ok) return;
      const r = await api("PUT", `${API}/${kind}`, { definition: state.edit[kind], expectedRowVersion: set.rowVersion, reason: reason.value });
      if (!r.ok) {
        state.errors[kind] = errorList(r);
        if (r.status === 409) state.errors[kind].push("Reload the page to see the latest saved rules; your edits are still on screen.");
        render(kind);
        focusSave(kind);
        return;
      }
      state.data[kind] = r.body.data;
      state.edit[kind] = clone(r.body.data.definition);
      state.dirty[kind] = false;
      state.errors[kind] = [];
      message(`${r.body.data.title} saved (version ${r.body.data.rowVersion}).`, "info");
      state.notice[kind] = `Saved — version ${r.body.data.rowVersion} is now live.`;
      await reloadHistory();
      render(kind);
      focusSave(kind);
    };
    const cancel = async () => {
      if (state.dirty[kind] && !window.confirm("Discard your unsaved changes?")) return;
      state.edit[kind] = clone(state.data[kind].definition);
      state.dirty[kind] = false;
      state.errors[kind] = [];
      render(kind);
    };
    const reset = async () => {
      const set = state.data[kind];
      const ok = await confirmAction(`Reset ${set.title} to the built-in defaults?`, "Your saved changes are replaced by the defaults. The change is recorded in history.");
      if (!ok) return;
      const r = await api("POST", `${API}/${kind}/reset`, { expectedRowVersion: set.rowVersion, reason: reason.value || "Reset to defaults" });
      if (!r.ok) {
        state.errors[kind] = errorList(r);
        render(kind);
        focusSave(kind);
        return;
      }
      state.data[kind] = r.body.data;
      state.edit[kind] = clone(r.body.data.definition);
      state.dirty[kind] = false;
      state.errors[kind] = [];
      message(`${r.body.data.title} reset to defaults.`, "info");
      state.notice[kind] = `Reset to built-in defaults — version ${r.body.data.rowVersion} is now live.`;
      await reloadHistory();
      render(kind);
      focusSave(kind);
    };
    const withBusy = (fn) => async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await fn();
      } finally {
        btn.disabled = false;
      }
    };
    return h(
      "div",
      { className: "ar-actions" },
      h("label", { className: "ar-field ar-actions__reason" }, h("span", { className: "ar-field__label", text: "Reason (optional)" }), reason),
      h(
        "div",
        { className: "ar-actions__buttons" },
        h("button", { className: "header-action-btn header-action-btn--primary", text: "Save rules", attrs: { type: "button" }, on: { click: withBusy(save) } }),
        h("button", { className: "header-action-btn", text: "Cancel changes", attrs: { type: "button" }, on: { click: cancel } }),
        h("span", { className: "ar-dirty", id: `arDirty-${kind}`, text: "Unsaved changes — not saved yet", attrs: { hidden: state.dirty[kind] ? null : true } }),
        h("button", { className: "header-action-btn header-action-btn--ghost ar-actions__reset", text: "Reset to defaults", attrs: { type: "button" }, on: { click: withBusy(reset) } })
      )
    );
  }

  function focusSave(kind) {
    const el = document.getElementById(SAVE_ID[kind]);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function saveCard(kind) {
    const set = state.data[kind];
    return h(
      "section",
      { className: "tb-card ar-section ar-save", id: SAVE_ID[kind], attrs: { "aria-label": `Step 5: Save ${KIND_NAME[kind].toLowerCase()} rules` } },
      stepHead(5, "Save & history"),
      h(
        "div",
        { className: "ar-save__status" },
        h("span", { className: "ar-small ar-small--label", text: "Live now:" }),
        liveBadge(set),
        lastChanged(set),
        h("span", { className: "ar-clean", text: "No unsaved changes on this screen", attrs: { "data-ar-clean": kind, hidden: state.dirty[kind] ? true : null } })
      ),
      state.notice[kind] && !state.dirty[kind] ? h("p", { className: "tb-message tb-message--info ar-save__notice", text: state.notice[kind], attrs: { role: "status", "data-ar-notice": kind } }) : null,
      errorsBox(kind),
      actionBar(kind),
      historyCard(kind)
    );
  }

  function historyCard(kind) {
    const items = (state.data.history || []).filter((x) => x.kind === kind);
    return h(
      "details",
      { className: "ar-history-panel" },
      h("summary", null, h("span", { className: "ar-history-panel__title", text: "Change history" }), badge(String(items.length), null)),
      items.length
        ? h(
            "ul",
            { className: "ar-history" },
            items.map((x) => h("li", { text: `v${x.rowVersion} · ${fmtDate(x.at)} · ${x.actor} · ${x.action === "reset_to_defaults" ? "reset to defaults" : "saved"}${x.reason ? ` — ${x.reason}` : ""}${x.changed && x.changed.length ? ` (changed: ${x.changed.slice(0, 6).join(", ")})` : ""}` }))
          )
        : h("p", { className: "tb-empty", text: "No changes yet — the built-in defaults are in use." })
    );
  }

  async function reloadHistory() {
    const r = await api("GET", `${API}/history?limit=40`);
    if (r.ok) state.data.history = r.body.data;
  }

  function render(kind) {
    if (kind === "identity") renderIdentity();
    else if (kind === "stage") renderStage();
    renderOverview();
    syncDirty(kind);
  }

  function syncSteps() {
    document.querySelectorAll("[data-ar-step]").forEach((btn) => {
      const step = Number(btn.dataset.arStep);
      const active = (step === 2 && state.tab === "identity") || (step === 3 && state.tab === "stage");
      btn.classList.toggle("is-active", active);
      if (active) btn.setAttribute("aria-current", "step");
      else btn.removeAttribute("aria-current");
    });
  }

  function goStep(step) {
    if (step === 1) {
      document.getElementById("arOverviewCard").scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (step === 2) selectTab("identity");
    else if (step === 3) selectTab("stage");
    else if (state.tab === "other") selectTab("identity");
    const kind = state.tab === "stage" ? "stage" : "identity";
    const target = step === 4 ? TEST_ID[kind] : step === 5 ? SAVE_ID[kind] : VIEW_ID[kind];
    const el = document.getElementById(target) || document.getElementById(VIEW_ID[kind]);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function selectTab(tab) {
    state.tab = tab;
    for (const t of ["identity", "stage", "other"]) {
      const btn = document.querySelector(`[data-tab="${t}"]`);
      btn.setAttribute("aria-selected", t === tab ? "true" : "false");
      btn.classList.toggle("is-active", t === tab);
      document.getElementById(`ar${t[0].toUpperCase()}${t.slice(1)}View`).hidden = t !== tab;
    }
    if (window.location.hash !== `#${tab}`) history.replaceState(null, "", `#${tab}`);
    syncSteps();
  }

  async function load() {
    const r = await api("GET", API);
    if (!r.ok) {
      message(errorList(r)[0], "error");
      document.getElementById("arIdentityView").replaceChildren(h("p", { className: "tb-empty", text: "Rules could not be loaded." }));
      const overview = document.getElementById("arOverview");
      if (overview) overview.replaceChildren(h("p", { className: "tb-empty", text: "Rule status could not be loaded." }));
      return;
    }
    state.data = r.body.data;
    state.edit.identity = clone(state.data.identity.definition);
    state.edit.stage = clone(state.data.stage.definition);
    renderSafety();
    renderOverview();
    renderIdentity();
    renderStage();
  }

  document.querySelectorAll("[data-tab]").forEach((btn) => btn.addEventListener("click", () => selectTab(btn.dataset.tab)));
  document.querySelectorAll("[data-ar-step]").forEach((btn) => btn.addEventListener("click", () => goStep(Number(btn.dataset.arStep))));
  window.addEventListener("beforeunload", (e) => {
    if (state.dirty.identity || state.dirty.stage) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  const initial = (window.location.hash || "").replace("#", "");
  selectTab(["identity", "stage", "other"].includes(initial) ? initial : "identity");
  load();
})();
