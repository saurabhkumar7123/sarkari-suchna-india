/**
 * Generator "Draft template" panel: lays the editor content out in a configured draft template
 * (section order, typed empty sections, missing rows), adds a later stage's sections / rows,
 * merges another draft of the same recruitment as a stage update, and checks template rows
 * before Manual Publish. Section text is never removed; values are never filled in.
 */
(function () {
  "use strict";

  const API = "/api/admin/draft-templates";
  const EVENT_STAGE = {
    notification: "NEW_VACANCY",
    short_notification: "NEW_VACANCY",
    exam_date: "EXAM_DATE",
    city_intimation: "ADMIT_CARD",
    admit_card: "ADMIT_CARD",
    answer_key: "ANSWER_KEY",
    objection: "ANSWER_KEY",
    result: "RESULT",
    final_result: "FINAL_RESULT",
    correction: "CORRIGENDUM"
  };
  const st = { meta: null, list: null, pin: null, draft: null, stage: "NEW_VACANCY", ref: "", addRows: true, optional: [], lastMode: "order", candidates: [], latest: null, error: null };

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

  async function api(method, path, body) {
    let res;
    try {
      res =
        method === "GET"
          ? await fetch(path, { credentials: "include", cache: "no-store" })
          : await window.fetchAdminWithCsrf(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
    } catch {
      return { ok: false, status: 0, body: { message: "Network error — is the local server running?" } };
    }
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok && json.success !== false, status: res.status, body: json };
  }

  function errorText(r) {
    const b = (r && r.body) || {};
    const parts = [b.message || `Request failed (${r.status})`];
    if (Array.isArray(b.errors)) parts.push(b.errors.map((e) => `${e.field || e.path}: ${e.message}`).join("; "));
    return parts.join(" — ");
  }

  function body() {
    return document.getElementById("generatorDraftTemplateBody");
  }

  function editorText() {
    if (typeof window.sectionEditor?.flushToTextarea === "function") window.sectionEditor.flushToTextarea();
    return document.getElementById("data")?.value || "";
  }

  function setEditorText(text) {
    const ta = document.getElementById("data");
    if (!ta) return;
    ta.value = text;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function currentDraftId() {
    const raw = document.getElementById("generatorDraftId")?.value || new URLSearchParams(window.location.search).get("draftId") || "";
    const id = parseInt(String(raw), 10);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  function stageLabel(key) {
    const s = st.meta && st.meta.stages.find((x) => x.key === key);
    return s ? s.label : key;
  }

  function templateOptions(stage) {
    if (!st.list) return [];
    const def = st.list.defaults[stage];
    const out = [];
    if (def) out.push({ ref: def.ref, label: `Default — ${def.name}${def.versionNo ? ` (v${def.versionNo})` : ""}` });
    for (const t of st.list.templates || []) {
      if (t.stage !== stage || t.status !== "available" || (def && def.ref === t.ref)) continue;
      out.push({ ref: t.ref, label: `${t.name} (v${t.currentVersionNo || "?"})` });
    }
    const builtin = `builtin:${stage}`;
    if (!def || def.ref !== builtin) out.push({ ref: builtin, label: `${stageLabel(stage)} (built-in)` });
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* report                                                              */
  /* ------------------------------------------------------------------ */

  function reportBox(kind, title, items) {
    if (!items.length) return null;
    return h("div", { className: `gdt-report${kind ? ` gdt-report--${kind}` : ""}` }, h("strong", { text: title }), h("ul", null, items.map((t) => h("li", { text: t }))));
  }

  function renderReport(result) {
    const host = document.getElementById("gdtReport");
    if (!host) return;
    if (!result) {
      host.replaceChildren();
      return;
    }
    const r = result.report || {};
    const checks = result.checks || { emptyRows: result.emptyRows || [], dateConflicts: result.dateConflicts || result.conflicts || [] };
    const done = [
      ...(r.added || []).map((a) => `Added section “${a.title}” (empty — fill it from the official notice or delete it).`),
      ...(r.addedRows || []).map((a) => `${a.title}: added empty row(s) ${a.labels.map((l) => `“${l}”`).join(", ")}.`),
      ...(r.missingLinks || []).map((a) => `${a.title}: added link row(s) ${a.labels.map((l) => `“${l}”`).join(", ")} without URL — paste the official link or remove the row.`)
    ];
    const kept = (r.kept || []).map((k) => (k.reason === "disabled_in_template" ? `“${k.title}” is disabled in the template — kept, because draft text is never removed.` : `“${k.title}” is not in the template — kept at the end.`));
    const skipped = (r.skippedRows || []).map((s) => `${s.title}: rows ${s.labels.map((l) => `“${l}”`).join(", ")} not added — the section has other content; add them by hand if needed.`);
    const bySection = new Map();
    for (const p of checks.placeholders || []) {
      if (!bySection.has(p.title)) bySection.set(p.title, []);
      bySection.get(p.title).push(p.kind === "link" ? `${p.label} (no URL)` : p.label);
    }
    const empty = bySection.size
      ? [...bySection].map(([title, labels]) => `${title}: ${labels.join(", ")}`)
      : (checks.emptyRows || []).map((e) => `${e.title}: ${e.labels.join(", ")}`);
    const conflicts = (checks.dateConflicts || []).map((c) => `${c.title}: ${c.rows.map((x) => `“${x.label} : ${x.value}”`).join(" vs ")}`);
    const optional = (r.optionalAvailable || []).map((o) =>
      h("button", { className: "gdt-btn", text: `+ Add “${o.title}” (only if applicable)`, attrs: { type: "button" }, on: { click: () => addOptional(o.sectionId) } })
    );
    host.replaceChildren(
      ...[
        result.mergeSummary ? h("p", { className: "gdt-report", text: result.mergeSummary }) : null,
        reportBox(null, "Done", done),
        reportBox(null, "Kept as is", kept),
        reportBox("warn", "Not changed", skipped),
        reportBox("warn", "Unfilled rows / links — fill from the official notice or delete them; Manual Publish of a template draft waits for this", empty),
        reportBox("error", "Same date, different values — keep the row the official notice supports and delete the other (Manual Publish waits for this)", conflicts),
        optional.length ? h("div", { className: "gdt-row" }, optional) : null,
        !done.length && !kept.length && !empty.length && !conflicts.length && !result.mergeSummary ? h("p", { className: "gdt-report", text: "Nothing to change — the draft already follows this template." }) : null
      ].filter(Boolean)
    );
  }

  function skeletonSpecs(result) {
    const defs = new Map(((result.template && result.template.definition && result.template.definition.sections) || []).map((s) => [s.id, s]));
    const r = result.report || {};
    const specs = [];
    for (const a of [...(r.added || []), ...(r.emptyMatched || [])]) {
      const d = defs.get(a.sectionId);
      if (d) specs.push({ ...d, title: a.title });
    }
    for (const m of r.missingLinks || []) specs.push({ title: m.title, missingLinks: m.labels });
    return specs;
  }

  function applyResultToEditor(result) {
    setEditorText(result.text);
    if (typeof window.sectionEditor?.applyTemplateSkeletons === "function") window.sectionEditor.applyTemplateSkeletons(skeletonSpecs(result));
    if (result.pin) st.pin = result.pin;
    renderPin();
  }

  /* ------------------------------------------------------------------ */
  /* actions                                                             */
  /* ------------------------------------------------------------------ */

  async function confirmAction(title, details) {
    if (window.AdminUI && typeof window.AdminUI.simpleConfirm === "function") return window.AdminUI.simpleConfirm({ title, details, warnText: "", confirmLabel: "Continue" });
    return window.confirm(`${title}\n\n${details}`);
  }

  async function runLayout(mode) {
    const text = editorText();
    const hasContent = Boolean(text.replace(/^\s*\[\s*section\s*:[^\]]*\]\s*$/gim, "").trim());
    if (mode === "order" && hasContent) {
      const ok = await confirmAction(
        "Arrange this draft by the template?",
        "Sections are re-ordered into the template order and missing ones are added empty. No text is removed: sections the template does not know stay at the end."
      );
      if (!ok) return;
    }
    st.lastMode = mode;
    const r = await api("POST", `${API}/layout`, { ref: st.ref, text, mode, addRows: st.addRows, includeOptional: st.optional });
    if (!r.ok) return renderError(errorText(r));
    applyResultToEditor(r.body.data);
    renderReport(r.body.data);
    window.AdminUI?.toastSuccess?.(mode === "stage" ? `${stageLabel(st.stage)} sections added — save the draft to keep them` : "Template applied — save the draft to keep it");
  }

  async function addOptional(id) {
    if (!st.optional.includes(id)) st.optional.push(id);
    const r = await api("POST", `${API}/layout`, { ref: st.ref, text: editorText(), mode: st.lastMode, addRows: st.addRows, includeOptional: st.optional });
    if (!r.ok) return renderError(errorText(r));
    applyResultToEditor(r.body.data);
    renderReport(r.body.data);
  }

  async function mergeFromDraft() {
    const sel = document.getElementById("gdtSourceDraft");
    const sourceDraftId = sel ? parseInt(sel.value, 10) : NaN;
    const draftId = currentDraftId() || (st.draft && st.draft.id) || null;
    if (!draftId || !Number.isInteger(sourceDraftId)) return;
    const ok = await confirmAction(
      `Merge Draft #${sourceDraftId} into this draft as a ${stageLabel(st.stage)} update?`,
      `The current editor text is the base and is saved to Draft #${draftId} together with the update. Existing facts stay; new dates and links are added to their sections; a date that disagrees keeps both rows and blocks Manual Publish until you keep one. The recruitment is not changed.`
    );
    if (!ok) return;
    const r = await api("POST", `${API}/stage-update`, { draftId, ref: st.ref, sourceDraftId, baseText: editorText(), addRows: st.addRows });
    if (!r.ok) return renderError(errorText(r));
    const data = r.body.data;
    applyResultToEditor(data);
    data.mergeSummary = `Saved to Draft #${data.draftId} (recruitment #${data.recruitmentId}).${data.publishBlocked ? " Manual Publish is blocked until the date conflict below is resolved and the draft is saved." : ""}`;
    renderReport(data);
    window.AdminUI?.toastSuccess?.(`Stage update saved to Draft #${data.draftId}`);
    if (typeof window.refreshGeneratorDraftsSidebar === "function") window.refreshGeneratorDraftsSidebar();
  }

  async function runCheck() {
    const pinRef = st.pin && st.pin.ref;
    const r = await api("POST", `${API}/check`, pinRef ? { ref: pinRef, versionId: st.pin.versionId ?? null, text: editorText() } : { ref: st.ref, text: editorText() });
    if (!r.ok) return renderError(errorText(r));
    const data = r.body.data;
    const clean = !data.emptyRows.length && !(data.placeholders || []).length && !data.dateConflicts.length;
    renderReport({ checks: data, report: {}, mergeSummary: clean ? `Checked against ${data.template.name}: no unfilled rows or links and no conflicting dates.` : null });
  }

  async function loadCandidates() {
    st.candidates = [];
    const id = (st.draft && st.draft.id) || currentDraftId();
    if (!id || !st.draft || !st.draft.recruitmentId) return;
    const r = await api("GET", `${API}/stage-update/candidates/${id}`);
    if (r.ok) st.candidates = r.body.data.candidates || [];
  }

  async function loadLatestForPin() {
    st.latest = null;
    if (!st.pin || !/^\d+$/.test(String(st.pin.ref || ""))) return;
    const r = await api("GET", `${API}/${st.pin.ref}`);
    if (r.ok) st.latest = { versionId: r.body.data.currentVersionId, versionNo: r.body.data.currentVersionNo, status: r.body.data.status };
  }

  /* ------------------------------------------------------------------ */
  /* render                                                              */
  /* ------------------------------------------------------------------ */

  function renderError(text) {
    const host = document.getElementById("gdtReport");
    if (host) host.replaceChildren(h("p", { className: "gdt-report gdt-report--error", text }));
  }

  function renderPin() {
    const el = document.getElementById("gdtPin");
    if (!el) return;
    if (!st.pin) {
      el.textContent = "No template applied to this draft yet.";
      return;
    }
    const v = st.pin.versionNo ? ` v${st.pin.versionNo}` : st.pin.builtinVersion && !/\(built-in\)$/.test(st.pin.name || "") ? " (built-in)" : "";
    let text = `Laid out with: ${st.pin.name || st.pin.ref}${v} · ${stageLabel(st.pin.stage)}`;
    if (st.latest && st.latest.versionId && st.pin.versionId && st.latest.versionId !== st.pin.versionId)
      text += ` · Template is now at v${st.latest.versionNo}; this draft keeps its layout until you apply the template again.`;
    el.textContent = text;
  }

  function render() {
    const host = body();
    if (!host) return;
    if (st.error) {
      host.replaceChildren(h("p", { className: "gdt-report gdt-report--warn", text: st.error }));
      return;
    }
    if (!st.meta || !st.list) {
      host.replaceChildren(h("p", { className: "gdt-pin", text: "Loading draft templates…" }));
      return;
    }
    const options = templateOptions(st.stage);
    if (!options.some((o) => o.ref === st.ref)) st.ref = options.length ? options[0].ref : `builtin:${st.stage}`;
    const draftId = currentDraftId() || (st.draft && st.draft.id) || null;
    const bound = Boolean(draftId && st.draft && st.draft.recruitmentId);
    const later = st.stage !== "NEW_VACANCY";
    const rows = [
      h(
        "div",
        { className: "gdt-row" },
        h(
          "label",
          null,
          "Stage",
          h(
            "select",
            {
              id: "gdtStage",
              on: {
                change: (e) => {
                  st.stage = e.target.value;
                  st.optional = [];
                  render();
                }
              }
            },
            st.meta.stages.map((s) => h("option", { value: s.key, text: s.label, attrs: { selected: s.key === st.stage } }))
          )
        ),
        h(
          "label",
          null,
          "Template",
          h("select", { id: "gdtTemplate", on: { change: (e) => (st.ref = e.target.value) } }, options.map((o) => h("option", { value: o.ref, text: o.label, attrs: { selected: o.ref === st.ref } })))
        ),
        h("label", { className: "gdt-check" }, h("input", { attrs: { type: "checkbox" }, checked: st.addRows, on: { change: (e) => (st.addRows = e.target.checked) } }), "Add empty rows for missing template fields")
      ),
      h(
        "div",
        { className: "gdt-row" },
        h("button", { className: "gdt-btn gdt-btn--primary", text: "Apply template", attrs: { type: "button", title: "Order sections by the template; add missing ones empty" }, on: { click: () => runLayout("order") } }),
        later
          ? h("button", { className: "gdt-btn", text: `Add ${stageLabel(st.stage)} sections & rows`, attrs: { type: "button", title: "Keep the current order; add this stage's missing sections and rows" }, on: { click: () => runLayout("stage") } })
          : null,
        h("button", { className: "gdt-btn", text: "Check template fields", attrs: { type: "button" }, on: { click: runCheck } }),
        h("a", { className: "gdt-pin", text: "Edit templates →", attrs: { href: `/admin/draft-templates#template=${st.ref}` } })
      ),
      later && bound
        ? h(
            "div",
            { className: "gdt-row" },
            h(
              "label",
              null,
              `Merge another draft of recruitment #${st.draft.recruitmentId} (${stageLabel(st.stage)} update)`,
              h(
                "select",
                { id: "gdtSourceDraft", disabled: !st.candidates.length },
                st.candidates.length ? st.candidates.map((c) => h("option", { value: String(c.id), text: `#${c.id} ${c.title}`.slice(0, 120) })) : h("option", { value: "", text: "No other open draft for this recruitment" })
              )
            ),
            h("button", { className: "gdt-btn", text: "Merge & save stage update", attrs: { type: "button" }, disabled: !st.candidates.length, on: { click: mergeFromDraft } })
          )
        : later && draftId
          ? h("p", { className: "gdt-pin", text: "To merge another draft as a stage update, bind this draft to its recruitment first (Recruitment selector in the Generator or in Draft Review). A stage update never creates a recruitment." })
          : null,
      h("p", { className: "gdt-pin", id: "gdtPin" }),
      h("div", { id: "gdtReport" })
    ];
    host.replaceChildren(...rows.filter(Boolean));
    renderPin();
  }

  /* ------------------------------------------------------------------ */
  /* hooks used by generator.js                                          */
  /* ------------------------------------------------------------------ */

  function stageFromRow(row) {
    const p = (row && row.payload) || {};
    if (p.draftTemplate && p.draftTemplate.stage) return p.draftTemplate.stage;
    const type = String((p.classification && p.classification.event_type) || (p.mergeContext && p.mergeContext.event && p.mergeContext.event.type) || "").toLowerCase();
    return EVENT_STAGE[type] || "NEW_VACANCY";
  }

  async function onDraftLoaded(row) {
    const p = (row && row.payload) || {};
    st.pin = p.draftTemplate && typeof p.draftTemplate === "object" ? p.draftTemplate : null;
    st.draft = row ? { id: row.id, recruitmentId: row.recruitmentId != null ? row.recruitmentId : null } : null;
    st.stage = stageFromRow(row);
    st.ref = st.pin && st.pin.ref ? st.pin.ref : "";
    st.optional = [];
    await Promise.all([loadCandidates(), loadLatestForPin()]);
    render();
  }

  function reset() {
    st.pin = null;
    st.draft = null;
    st.optional = [];
    st.candidates = [];
    st.latest = null;
    render();
  }

  async function init() {
    if (!body()) return;
    render();
    const [meta, list] = await Promise.all([api("GET", `${API}/meta`), api("GET", API)]);
    if (!meta.ok || !list.ok) {
      st.error = `Draft templates are unavailable: ${errorText(meta.ok ? list : meta)}`;
      render();
      return;
    }
    st.meta = meta.body.data;
    st.list = list.body.data;
    render();
  }

  window.GeneratorDraftTemplate = {
    currentPin: () => (st.pin ? { ...st.pin } : undefined),
    onDraftLoaded,
    reset
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
