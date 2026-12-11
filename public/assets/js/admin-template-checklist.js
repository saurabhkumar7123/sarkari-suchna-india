/**
 * Field-level publish checks of a Template Builder draft — shared by the draft editor
 * Historical Template Builder checks. Draft Review now opens in the Generator.
 *
 * Renders the server's `checklist` (GET /api/admin/template-builder/drafts/:id). Display only:
 * fixing happens through the caller's editor (opts.editor) or the draft editor link; Manual
 * Publish recomputes every gate on the server. PDF-derived text is set with textContent only.
 */
(function () {
  "use strict";

  const STATE_TEXT = {
    extracted: "Not verified",
    unverified: "Not checkable in PDF",
    missing: "Missing",
    uncertain: "Uncertain",
    conflicting: "Conflicting",
    manually_corrected: "Corrected",
    verified: "Verified",
    exception: "Exception"
  };
  const GROUP_TITLE = {
    extraction: "Extraction confidence",
    required: "Required fields",
    conflicts: "Conflicting values",
    checks: "Cross-checks",
    association: "Recruitment",
    other: "Other checks"
  };
  const ACTION_TEXT = { verify: "Verified", choose: "Chosen", set: "Corrected", exception: "Exception" };

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function append(parent, ...children) {
    for (const c of children.flat()) if (c != null && c !== false) parent.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    return parent;
  }

  function clip(text, max) {
    const s = String(text || "").replace(/\s+/g, " ").trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  function fmtDate(v) {
    if (!v) return "";
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
  }

  function stateChip(state) {
    return el("span", `tbc-state tbc-state--${state || "missing"}`, STATE_TEXT[state] || String(state || "—").replace(/_/g, " "));
  }

  function evidenceNode(page, evidence) {
    if (!page && !evidence) return null;
    const box = el("span", "tbc-evidence");
    if (page) append(box, el("span", "tbc-evidence__page", `p${page}`));
    if (evidence) append(box, el("q", "tbc-evidence__text", clip(evidence, 160)));
    return box;
  }

  function fixControl(opts, field, label) {
    if (opts.editor) {
      const b = el("button", "header-action-btn header-action-btn--sm", label || "Fix");
      b.type = "button";
      b.setAttribute("aria-expanded", "false");
      return b;
    }
    if (!opts.editHref) return null;
    const a = el("a", "header-action-btn header-action-btn--sm", label || "Fix in draft");
    a.href = opts.editHref(field && field.key);
    return a;
  }

  /** One field row: label, current value, evidence; “Fix” opens the caller's editor inline. */
  function fieldRow(field, opts, extra) {
    const row = el("div", "tbc-field");
    row.dataset.fieldKey = field.key;
    const head = el("div", "tbc-field__head");
    const value = field.value != null && field.value !== "" ? el("span", "tbc-field__value", clip(field.value, 200)) : el("span", "tbc-field__value tbc-field__value--empty", "No value");
    append(head, el("strong", "tbc-field__label", field.label), stateChip(field.state), value);
    const meta = el("div", "tbc-field__meta");
    append(meta, evidenceNode(field.page, field.evidence));
    if (field.typeErrors && field.typeErrors.length) append(meta, el("span", "tbc-warn", `Format: ${field.typeErrors.join(", ").replace(/_/g, " ")}`));
    const fix = extra && extra.noFix ? null : fixControl(opts, field);
    const actions = el("div", "tbc-field__actions");
    append(actions, fix);
    append(row, head, meta.childNodes.length ? meta : null, extra && extra.body, actions.childNodes.length ? actions : null);
    if (fix && opts.editor) {
      let panel = null;
      fix.addEventListener("click", () => {
        if (panel) {
          panel.remove();
          panel = null;
          fix.setAttribute("aria-expanded", "false");
          fix.textContent = "Fix";
          return;
        }
        panel = el("div", "tbc-field__editor");
        append(panel, opts.editor(field));
        row.appendChild(panel);
        fix.setAttribute("aria-expanded", "true");
        fix.textContent = "Close";
      });
      if (opts.focusKey && opts.focusKey === field.key) setTimeout(() => fix.click(), 0);
    }
    return row;
  }

  function conflictBody(field, opts) {
    const alts = field.alternatives || [];
    if (!alts.length && (field.conflictValues || []).length) {
      const grid = el("div", "tbc-alts");
      for (const v of field.conflictValues) grid.appendChild(append(el("div", "tbc-alt"), el("span", "tbc-alt__value", clip(v, 160))));
      return grid;
    }
    if (!alts.length) return null;
    const grid = el("div", "tbc-alts");
    alts.forEach((a, i) => {
      const card = el("div", "tbc-alt");
      append(card, el("span", "tbc-alt__value", clip(a.value, 160) || "—"), evidenceNode(a.page, a.evidence));
      if (opts.onChoose) {
        const b = el("button", "header-action-btn header-action-btn--sm", "Use this value");
        b.type = "button";
        b.addEventListener("click", () => opts.onChoose(field, i, b));
        card.appendChild(b);
      }
      grid.appendChild(card);
    });
    return grid;
  }

  function extractionItem(item, opts) {
    const box = el("div", "tbc-item tbc-item--extraction");
    const reasons = [...new Set((item.reasons || []).map((r) => String(r).split(":")[0].replace(/^extraction_/, "").replace(/_/g, " ")))].join(", ");
    append(box, el("p", "tbc-item__text", `Text was read with low confidence${reasons ? ` (${reasons})` : ""}${item.ocrPages && item.ocrPages.length ? ` · OCR on p${item.ocrPages.join(", p")}` : ""}.`));
    if (item.acknowledgement) {
      append(box, el("p", "tbc-note", `Acknowledged by ${item.acknowledgement.by}${item.acknowledgement.at ? ` · ${fmtDate(item.acknowledgement.at)}` : ""}. Still blocked until every required field is verified, corrected or excused.`));
    } else if (opts.acknowledge) {
      append(box, opts.acknowledge());
    } else if (opts.editHref) {
      const a = el("a", "header-action-btn header-action-btn--sm", "Acknowledge in draft");
      a.href = opts.editHref(null);
      box.appendChild(a);
    }
    return box;
  }

  function associationItem(item, opts) {
    const box = el("div", "tbc-item tbc-item--association");
    append(box, el("p", "tbc-item__text", item.kind === "association_check" ? item.text : "No recruitment is linked yet."));
    if (opts.onAssociation) {
      const b = el("button", "header-action-btn header-action-btn--sm", "Choose recruitment");
      b.type = "button";
      b.addEventListener("click", () => opts.onAssociation());
      box.appendChild(b);
    } else if (opts.associationHref) {
      const a = el("a", "header-action-btn header-action-btn--sm", "Choose recruitment");
      a.href = opts.associationHref;
      box.appendChild(a);
    }
    return box;
  }

  function groupNode(group, opts) {
    const sec = el("section", `tbc-group tbc-group--${group.id}`);
    const h = el("h4", "tbc-group__title");
    append(h, el("span", null, GROUP_TITLE[group.id] || group.id), el("span", "tbc-count", String(group.items.length)));
    sec.appendChild(h);
    for (const item of group.items) {
      if (item.kind === "extraction") sec.appendChild(extractionItem(item, opts));
      else if (item.kind === "required" && item.fields.length > 1) {
        const box = el("div", "tbc-item tbc-item--anyof");
        append(box, el("p", "tbc-item__text", "Any one of these"));
        for (const f of item.fields) box.appendChild(fieldRow(f, opts));
        sec.appendChild(box);
      } else if (item.kind === "required") for (const f of item.fields) sec.appendChild(fieldRow(f, opts));
      else if (item.kind === "conflict") for (const f of item.fields) sec.appendChild(fieldRow(f, opts, { body: conflictBody(f, opts) }));
      else if (item.kind === "check") {
        const box = el("div", "tbc-item tbc-item--check");
        append(box, el("p", "tbc-item__text", item.text));
        for (const f of item.fields) box.appendChild(fieldRow(f, opts));
        sec.appendChild(box);
      } else if (item.kind === "association" || item.kind === "association_check") sec.appendChild(associationItem(item, opts));
      else sec.appendChild(append(el("div", "tbc-item"), el("p", "tbc-item__text", item.text)));
    }
    return sec;
  }

  function passedNode(passed) {
    if (!passed || !passed.length) return null;
    const det = el("details", "tbc-passed");
    det.appendChild(el("summary", null, `${passed.length} passed`));
    const list = el("ul", "tbc-passed__list");
    for (const p of passed) {
      const li = el("li");
      if (p.kind === "field") {
        append(li, el("strong", null, p.label), " ", el("span", "tbc-field__value", clip(p.value || "—", 120)));
        if (p.resolvedBy) append(li, el("span", "tbc-note", ` · ${ACTION_TEXT[p.resolvedBy.action] || p.resolvedBy.action} by ${p.resolvedBy.by}`));
      } else if (p.kind === "association") {
        append(li, el("strong", null, "Recruitment"), " ", p.recruitmentId ? `#${p.recruitmentId}` : p.status === "confirmed_new_by_human" ? "Confirmed new" : "Not required");
      } else if (p.kind === "extraction") {
        append(li, el("strong", null, "Extraction limits"), ` acknowledged by ${p.acknowledgement.by}`);
      }
      list.appendChild(li);
    }
    det.appendChild(list);
    return det;
  }

  /**
   * @param {HTMLElement} container
   * @param {{ checklist: object }} data   draft state from the Template Builder API
   * @param {{ editor?: (field) => Node, onChoose?: (field, index, button) => void, acknowledge?: () => Node,
   *   onAssociation?: () => void, associationHref?: string, editHref?: (key) => string, focusKey?: string,
   *   heading?: string, blocked?: boolean }} opts
   */
  function render(container, data, opts = {}) {
    const c = data && data.checklist;
    container.replaceChildren();
    if (!c) return false;
    const head = el("div", `tbc-head tbc-head--${c.allowed ? "ok" : "blocked"}`);
    head.setAttribute("role", "status");
    const toResolve = `${c.open} ${c.open === 1 ? "check" : "checks"} to resolve`;
    append(
      head,
      el("strong", null, c.allowed ? "Template checks passed" : opts.blocked ? "Manual Publish blocked" : toResolve),
      c.allowed ? el("span", null, " · Manual Publish still runs every check.") : opts.blocked ? el("span", null, ` · ${toResolve}. The draft is saved.`) : null
    );
    container.appendChild(head);
    if (c.groups.length) {
      const grid = el("div", "tbc-groups");
      for (const g of c.groups) grid.appendChild(groupNode(g, opts));
      container.appendChild(grid);
    }
    append(container, passedNode(c.passed));
    return true;
  }

  window.SSITemplateChecklist = { render, STATE_TEXT };
})();
