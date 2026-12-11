/**
 * Template Builder panel for the Review Center detail (template_extraction on review items).
 *
 * Shows the review state, selected template/version, document type, source, extraction
 * status, publication blocks, presentation review notes, per-field state with page + evidence,
 * recruitment matching with candidates, and vacancy-table checks. Read-only: corrections open the Template
 * Builder draft view; recruitment association uses the Review Center's own attach flow.
 * DOM is built with textContent only — every value comes from a PDF.
 */
(function () {
  "use strict";

  const REVIEW_STATE_TEXT = {
    ready_for_review: "Draft ready for review",
    unresolved_fields: "Unresolved required fields",
    unresolved_recruitment_association: "Unresolved recruitment association",
    extraction_failure: "Extraction failure / unreliable PDF",
    duplicate_notice: "Duplicate notice",
    configuration_error: "Configuration error"
  };

  const STATE_TEXT = {
    extracted: "Extracted (unverified)",
    unverified: "Not checkable in PDF",
    missing: "Missing",
    uncertain: "Uncertain",
    conflicting: "Conflicting",
    manually_corrected: "Manually corrected",
    verified: "Verified by reviewer",
    exception: "Exception recorded"
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function safeHttpUrl(value) {
    try {
      const u = new URL(String(value));
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
    } catch {
      return null;
    }
  }

  function link(href, text, external) {
    const a = el("a", null, text);
    a.href = href;
    if (external) {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
    return a;
  }

  function valueText(f) {
    if (f.value == null) return "—";
    if (Array.isArray(f.value)) return f.value.map((r) => (r && r.label ? `${r.label}: ${r.value}` : r && r.value)).join(" · ");
    return String(f.value);
  }

  function kv(list, label, value) {
    const dt = el("dt", null, label);
    const dd = el("dd");
    if (value instanceof Node) dd.appendChild(value);
    else dd.textContent = value == null || value === "" ? "—" : String(value);
    list.appendChild(dt);
    list.appendChild(dd);
  }

  function renderBlocks(container, gate) {
    if (!gate || !gate.applies) return;
    const box = el("div", `tbr-gate ${gate.allowed ? "tbr-gate--ok" : "tbr-gate--blocked"}`);
    box.appendChild(el("strong", null, gate.allowed ? "Template checks resolved — Manual Publish by a person is still required." : `Publishing blocked (${gate.blocks.length}):`));
    if (!gate.allowed) {
      const ul = el("ul", "tbr-list");
      gate.blocks.forEach((b) => ul.appendChild(el("li", null, b.message || b.code)));
      box.appendChild(ul);
    }
    if (gate.warnings && gate.warnings.length) {
      const ul = el("ul", "tbr-list tbr-list--warn");
      gate.warnings.forEach((w) => ul.appendChild(el("li", null, w.message || w.code)));
      box.appendChild(ul);
    }
    container.appendChild(box);
  }

  function renderFields(container, fields) {
    const shown = (fields || []).filter((f) => f.enabled !== false && !(f.state === "missing" && f.requirement !== "required"));
    if (!shown.length) return;
    const wrap = el("div", "ssi-rev__table-wrap");
    const table = el("table", "ssi-rev__table tbr-fields");
    const head = el("tr");
    ["Field", "Value", "Req.", "Page", "Evidence", "Method", "State"].forEach((h) => {
      const th = el("th", null, h);
      th.scope = "col";
      head.appendChild(th);
    });
    const thead = el("thead");
    thead.appendChild(head);
    table.appendChild(thead);
    const tbody = el("tbody");
    shown.forEach((f) => {
      const tr = el("tr", `tbr-row tbr-row--${f.state}`);
      const name = el("td");
      name.appendChild(el("span", null, f.label || f.key));
      name.appendChild(el("code", "tbr-key", f.key));
      if (f.hint) name.appendChild(el("div", "tbr-small", `Template hint: ${f.hint}`));
      tr.appendChild(name);
      tr.appendChild(el("td", null, valueText(f)));
      tr.appendChild(el("td", null, f.requirement === "required" ? (f.requiredGroup ? `Required (one of “${f.requiredGroup}”)` : "Required") : "Optional"));
      tr.appendChild(el("td", null, f.page ? String(f.page) : "—"));
      const ev = el("td", "ssi-rev__evidence", f.evidence || (f.warnings && f.warnings[0]) || "—");
      tr.appendChild(ev);
      tr.appendChild(el("td", null, f.method || "—"));
      const st = el("td");
      st.appendChild(el("span", `tbr-state tbr-state--${f.state}`, STATE_TEXT[f.state] || f.state));
      if (f.typeErrors && f.typeErrors.length) st.appendChild(el("div", "tbr-small", `type: ${f.typeErrors.join(", ")}`));
      if (f.correction && f.correction.by) st.appendChild(el("div", "tbr-small", `${f.correction.action} by ${f.correction.by}`));
      tr.appendChild(st);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    container.appendChild(wrap);
  }

  /** Draft presentation review-note codes, grouped for the reviewer; unlisted codes fall under "Other notes". */
  const NOTE_GROUPS = [
    { key: "missing", title: "Missing or not extracted", codes: ["NOT_EXTRACTED", "ADMIT_CARD_STATUS_UNKNOWN"] },
    { key: "conflict", title: "Conflicting or uncertain values", codes: ["FIELD_CONFLICTING", "FIELD_UNCERTAIN", "FIELD_UNVERIFIED", "ADMIT_CARD_STATUS_CONFLICTING", "ADMIT_CARD_NOT_RELEASED", "CITY_INTIMATION_NOT_ADMIT_CARD"] },
    { key: "dates", title: "Dates to check", codes: ["INVALID_DATE", "DATE_LABEL_FRAGMENT", "EXAM_DATE_FROM_SCHEDULE_ROWS", "STALE_DATE_OMITTED"] },
    { key: "tables", title: "Vacancy / eligibility tables", codes: ["VACANCY_TABLE_NOT_SHOWN"] },
    { key: "links", title: "Links", codes: ["INVALID_LINK_OMITTED", "OBSOLETE_LINK_EXCLUDED", "STALE_LINK_OMITTED"] },
    { key: "other", title: "Other notes", codes: [] }
  ];
  const TABLE_SECTIONS = ["Vacancy Details", "Eligibility Criteria"];

  function noteGroupKey(n) {
    const code = String(n.code || "");
    if (code === "ROWS_TRUNCATED" && TABLE_SECTIONS.includes(n.section)) return "tables";
    if (/^FIELD_/.test(code) && !NOTE_GROUPS[1].codes.includes(code)) return "conflict";
    const group = NOTE_GROUPS.find((g) => g.codes.includes(code));
    return group ? group.key : "other";
  }

  function noteMeta(n) {
    const parts = [];
    if (n.section) parts.push(`Section: ${n.section}`);
    if (n.field) parts.push(`Field: ${n.field}`);
    if (n.page) parts.push(`Page ${n.page}`);
    return parts.join(" · ");
  }

  const STALE_REASON_TEXT = {
    body_changed: "the draft text was edited",
    fields_changed: "field values or states changed",
    generator_fields_changed: "the Generator form fields (title, Last Date, post name, total posts or advertisement no.) were edited",
    generator_fields_not_recorded: "they were saved without a record of the Generator form fields they describe",
    date_conflict_decision_changed: "a date-conflict decision was recorded",
    no_version_recorded: "they were saved without a record of which draft version they describe"
  };

  function staleExplanation(freshness) {
    const reasons = (freshness.reasons || []).map((r) => STALE_REASON_TEXT[r] || r);
    const at = freshness.basis && freshness.basis.generatedAt ? ` (generated ${freshness.basis.generatedAt})` : "";
    return `These notes describe an earlier state of this draft${at}: ${reasons.join("; ") || "the draft changed"}. They are not a current review. Re-render the draft body in Template Builder (Correct fields → “Also re-render the draft body”) to refresh them, or check the draft against the official notification yourself.`;
  }

  /**
   * Presentation review notes stored with this draft (templateExtraction.draftReviewNotes).
   * Internal guidance only: shown here, never part of the draft body or the published page.
   * `freshness` is the server's reviewNotesStatus for the current draft state.
   */
  function renderReviewNotes(container, notes, freshness) {
    const list = Array.isArray(notes) ? notes.filter((n) => n != null).map((n) => (typeof n === "object" ? n : { message: String(n) })) : null;
    const fresh = freshness && typeof freshness === "object" ? freshness : null;
    const stale = Boolean(list && fresh && fresh.status === "needs_refresh");
    const state = notes == null ? "unknown" : !list || (fresh && fresh.status === "unavailable") ? "error" : stale ? "stale" : list.length ? "open" : "clear";
    const box = el("section", `tbr-notes tbr-notes--${state}`);
    const title = {
      unknown: "Review notes · not recorded",
      error: "Review notes · could not be read",
      stale: "Review notes · need refresh (draft changed)",
      open: `Review notes · needs review (${list ? list.length : 0})`,
      clear: "Review notes"
    }[state];
    box.appendChild(el("h4", "ssi-rev__title tbr-notes__title", title));
    box.appendChild(el("p", "tbr-small tbr-notes__scope", "Internal editorial guidance for this draft — not part of the draft text and never published."));
    if (fresh && fresh.status === "current" && (state === "open" || state === "clear"))
      box.appendChild(el("p", "tbr-small tbr-notes__freshness", "Current review notes — generated for this draft version."));
    container.appendChild(box);

    if (state === "stale") {
      box.appendChild(el("p", "tbr-notes__state tbr-notes__state--stale", staleExplanation(fresh)));
      if (!list.length) {
        box.appendChild(el("p", "tbr-notes__state", "The earlier review recorded no notes. That result does not cover the current draft, so it is not an “issue-free” result."));
        return;
      }
      box.appendChild(el("h5", "tbr-notes__previous", `Notes from the earlier draft state (${list.length})`));
    }
    if (state === "unknown") {
      box.appendChild(el("p", "tbr-notes__state", "No presentation review notes were saved with this draft (it may predate them). This does not mean the draft has no issues — check the fields and the official notification."));
      return;
    }
    if (state === "error") {
      box.appendChild(el("p", "tbr-notes__state", "The stored review notes are not in the expected format. Treat the draft as needing review."));
      return;
    }
    if (state === "clear") {
      box.appendChild(el("p", "tbr-notes__state", "No outstanding presentation review notes."));
      return;
    }
    for (const group of NOTE_GROUPS) {
      const items = list.filter((n) => noteGroupKey(n) === group.key);
      if (!items.length) continue;
      const wrap = el("div", `tbr-notes__group tbr-notes__group--${group.key}`);
      wrap.appendChild(el("h5", "tbr-notes__group-title", `${group.title} (${items.length})`));
      const ul = el("ul", "tbr-list tbr-notes__list");
      items.forEach((n) => {
        const li = el("li", "tbr-notes__item");
        li.appendChild(el("span", "tbr-notes__message", n.message || n.code || "Review note"));
        const meta = noteMeta(n);
        if (meta) li.appendChild(el("div", "tbr-small tbr-notes__meta", meta));
        ul.appendChild(li);
      });
      wrap.appendChild(ul);
      box.appendChild(wrap);
    }
  }

  function renderMatching(container, m, recruitmentId) {
    if (!m) return;
    container.appendChild(el("h4", "ssi-rev__title", "Recruitment association"));
    const p = el("p", `tbr-match tbr-match--${m.blocksPublication && recruitmentId == null ? "blocked" : "ok"}`);
    p.textContent = recruitmentId != null ? `Bound to recruitment #${recruitmentId}. ${m.message || ""}` : `${m.status}: ${m.message || ""}`;
    container.appendChild(p);
    const cands = m.candidates || [];
    if (!cands.length) return;
    const ul = el("ul", "tbr-list");
    cands.slice(0, 8).forEach((c) => {
      const li = el("li", null, `#${c.recruitmentId || c.id || "?"} ${c.title || ""} — ${c.level || "?"}${c.score != null ? ` (score ${c.score})` : ""}`);
      if (c.matchedSignals && c.matchedSignals.length) li.appendChild(el("div", "tbr-small", `matched: ${c.matchedSignals.join(", ")}`));
      if (c.conflictingSignals && c.conflictingSignals.length) li.appendChild(el("div", "tbr-small tbr-small--warn", `conflicting: ${c.conflictingSignals.join(", ")}`));
      ul.appendChild(li);
    });
    container.appendChild(ul);
  }

  function renderTables(container, tables) {
    if (!tables || !tables.length) return;
    container.appendChild(el("h4", "ssi-rev__title", "Vacancy tables"));
    const ul = el("ul", "ssi-rev__flags");
    tables.forEach((t) => {
      const problems = (t.issues || []).filter((x) => x.severity === "problem");
      const li = el("li", `ssi-rev__flag ssi-rev__flag--${t.ok ? "ok" : problems.length ? "problem" : "warning"}`);
      li.appendChild(el("strong", null, t.ok ? `Page ${t.page}: ${t.rowCount} rows, totals agree${t.grandTotal != null ? ` (grand total ${t.grandTotal})` : ""}` : `Page ${t.page}: table not validated — rows are not used as facts`));
      (t.issues || []).filter((x) => x.severity !== "info").forEach((x) => li.appendChild(el("div", "ssi-rev__evidence", `${x.severity}: ${x.message}`)));
      ul.appendChild(li);
    });
    container.appendChild(ul);
  }

  /**
   * @param {HTMLElement} container emptied and filled
   * @param {object|null} te review item template_extraction
   * @returns {boolean} whether anything was rendered
   */
  function render(container, te) {
    if (!container) return false;
    container.replaceChildren();
    if (!te || typeof te !== "object") return false;
    if (te.unavailable && te.draftDeleted) {
      container.appendChild(el("p", "tbr-small tbr-small--warn", `Draft #${te.draftId} was deleted, so its Template Builder field checks no longer exist. Nothing can be edited or published from this item; the extracted evidence above is the copy this item kept.`));
      return true;
    }
    if (te.unavailable) {
      container.appendChild(el("p", "tbr-small tbr-small--warn", `Template Builder state for draft #${te.draftId} could not be loaded — field checks and review notes are unavailable. Do not treat this draft as issue-free; reload or open it in the Template Builder.`));
      return true;
    }
    const state = el("p", `tbr-review-state tbr-review-state--${te.reviewState || "unknown"}`, REVIEW_STATE_TEXT[te.reviewState] || te.reviewState || "Review");
    container.appendChild(state);

    const dl = el("dl", "tbr-kv");
    const t = te.template || {};
    kv(dl, "Template", t.name ? `${t.name} (${t.system ? "built-in universal" : t.scope === "source_profile" ? "source profile" : "universal"}${t.versionNo ? ` v${t.versionNo}` : ""})` : null);
    const c = te.classification || {};
    kv(dl, "Document type", c.documentType ? `${c.documentType}${c.overridden ? ` (set manually; classifier: ${c.classifiedType})` : ""} · confidence ${c.confidence || "—"}` : null);
    const s = te.source || {};
    const srcUrl = safeHttpUrl(s.url);
    kv(dl, "Source", srcUrl ? link(srcUrl, `${s.siteName || s.host || srcUrl}${s.authorized ? " · configured official source" : " · NOT a configured source"}`, true) : s.host || "Uploaded PDF (no official URL)");
    const ex = te.extraction || {};
    kv(dl, "Extraction", `${ex.reliable === false ? "UNRELIABLE" : "readable"} · ${ex.pageCount || 0} page(s)${ex.ocrPages && ex.ocrPages.length ? ` · OCR p${ex.ocrPages.join(", p")}` : ""}${ex.reasons && ex.reasons.length ? ` · ${ex.reasons.join(", ")}` : ""}`);
    kv(dl, "Values from", te.factsSource === "ai" ? "local AI (grounded against the PDF)" : "deterministic extraction (no AI)");
    if (te.duplicate && te.duplicate.isDuplicate) kv(dl, "Duplicate", `Same PDF as ${te.duplicate.draftId ? `draft #${te.duplicate.draftId}` : `update #${te.duplicate.updateId}`}${te.duplicate.confirmedBy ? ` — confirmed by ${te.duplicate.confirmedBy}` : ""}`);
    if (te.configurationError) kv(dl, "Configuration", te.configurationError);
    container.appendChild(dl);

    renderBlocks(container, te.gate);
    renderReviewNotes(container, te.draftReviewNotes, te.reviewNotesStatus);
    const actions = el("p", "tbr-actions");
    const reviewParams = new URLSearchParams();
    reviewParams.set("draftId", String(te.draftId));
    const reviewRecruitmentId = Number(te.recruitmentId);
    if (Number.isInteger(reviewRecruitmentId) && reviewRecruitmentId > 0) reviewParams.set("recruitmentId", String(reviewRecruitmentId));
    reviewParams.set("review", "draft");
    actions.appendChild(link(`/generator?${reviewParams.toString()}`, "Open Draft Review in Generator"));
    actions.appendChild(document.createTextNode(" · "));
    actions.appendChild(link(`/generator?draftId=${encodeURIComponent(te.draftId)}`, `Open draft #${te.draftId} in Generator`));
    container.appendChild(actions);

    renderMatching(container, te.matching, te.recruitmentId);
    renderFields(container, te.fields);
    renderTables(container, te.tables);
    return true;
  }

  window.SSITemplateReview = Object.freeze({ render, REVIEW_STATE_TEXT, STATE_TEXT });
})();
