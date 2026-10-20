/**
 * Reviewer evidence panel (Review Queue detail + Generator draft / AI Convert).
 *
 * Renders documentIntelligence.reviewEvidence: validation flags, each extracted field
 * with its source page and verbatim evidence, rejected / ambiguous / missing fields and
 * vacancy-table checks. Read-only: no actions, no requests. DOM is built with
 * textContent only — never innerHTML — because every value comes from a PDF.
 */
(function () {
  "use strict";

  const FIELD_LABELS = {
    application_start_date: "Application start",
    application_last_date: "Last date to apply",
    fee_payment_last_date: "Fee payment last date",
    exam_date: "Exam date",
    application_fee: "Application fee",
    category_fee: "Category-wise fee",
    age_minimum: "Minimum age",
    age_maximum: "Maximum age",
    age_as_on_date: "Age as on",
    age_relaxation: "Age relaxation",
    vacancy_count: "Total posts",
    posts: "Post-wise vacancies",
    post_vacancy: "Post-wise vacancies",
    category_vacancy: "Category-wise vacancies",
    educational_qualification: "Educational qualification",
    important_dates: "Other dates",
    other_links: "Links"
  };

  // Document-intelligence evidence: "verified" there is an automatic grounding check only.
  const STATUS_TEXT = {
    verified: "Found in source text (automatic check — not verified by a person)",
    rejected: "Rejected (not supported by source)",
    ambiguous: "Ambiguous — choose manually",
    missing: "Not found in source"
  };

  // Template Builder evidence (statusModel "template_field_state"): the stored review state.
  const TEMPLATE_STATUS_TEXT = {
    extracted: "Extracted — not yet verified by a person",
    unverified: "Not checkable in the PDF — not verified",
    verified: "Verified by a reviewer against the PDF",
    manually_corrected: "Corrected by a reviewer",
    uncertain: "Uncertain — needs a decision",
    conflicting: "Conflicting values — choose one",
    missing: "Missing — not found in the PDF",
    exception: "Exception recorded by a reviewer"
  };

  const REVIEW_ACTION_TEXT = {
    verify: "Verified",
    choose: "Chosen and verified",
    set: "Corrected",
    exception: "Exception recorded"
  };

  function statusLabel(status, templateModel) {
    if (templateModel) return TEMPLATE_STATUS_TEXT[status] || "Unknown state — treat as not verified";
    return STATUS_TEXT[status] || status || "—";
  }

  function reviewLine(review) {
    if (!review || !review.by) return null;
    const when = review.at ? String(review.at).slice(0, 10) : null;
    const parts = [`${REVIEW_ACTION_TEXT[review.action] || "Reviewed"} by ${review.by}`];
    if (when) parts.push(when);
    if (review.reason) parts.push(String(review.reason).replace(/_/g, " "));
    if (review.note) parts.push(review.note);
    return parts.join(" · ");
  }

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

  function renderFlags(container, flags, options) {
    const opts = options || {};
    if (!container) return 0;
    const list = (Array.isArray(flags) ? flags : []).filter((f) => f && (f.message || f.code));
    if (!list.length) return 0;
    if (opts.title) container.appendChild(el("h4", "ssi-rev__title", opts.title));
    const ul = el("ul", "ssi-rev__flags");
    list.forEach((f) => {
      const severity = f.severity === "problem" ? "problem" : "warning";
      const li = el("li", `ssi-rev__flag ssi-rev__flag--${severity}`);
      li.appendChild(el("strong", null, severity === "problem" ? "Needs review: " : "Check: "));
      li.appendChild(document.createTextNode(String(f.message || f.code)));
      if (f.page) li.appendChild(el("span", "ssi-rev__page", ` (page ${f.page})`));
      if (f.evidence) li.appendChild(el("div", "ssi-rev__evidence", f.evidence));
      ul.appendChild(li);
    });
    container.appendChild(ul);
    return list.length;
  }

  function fieldName(f) {
    const base = FIELD_LABELS[f.field] || String(f.field || "").replace(/_/g, " ");
    return f.label ? `${base} — ${f.label}` : base;
  }

  function renderFields(container, fields, templateModel) {
    if (!fields.length) return;
    const wrap = el("div", "ssi-rev__table-wrap");
    const table = el("table", "ssi-rev__table");
    const head = el("tr");
    ["Field", "Value", "Page", "Source evidence", templateModel ? "Review status" : "Status"].forEach((h) => {
      const th = el("th", null, h);
      th.scope = "col";
      head.appendChild(th);
    });
    const thead = el("thead");
    thead.appendChild(head);
    table.appendChild(thead);
    const tbody = el("tbody");
    fields.forEach((f) => {
      const status = f.status ? String(f.status) : "unknown";
      const tr = el("tr", `ssi-rev__row ssi-rev__row--${status}`);
      tr.appendChild(el("td", null, fieldName(f)));
      tr.appendChild(el("td", null, f.value != null ? f.value : "—"));
      tr.appendChild(el("td", null, f.page ? String(f.page) : "—"));
      const fallback = templateModel && f.value != null ? "No source text recorded" : "—";
      tr.appendChild(el("td", "ssi-rev__evidence", f.evidence || f.reason || fallback));
      const st = el("td", null, statusLabel(f.status, templateModel));
      const line = templateModel ? reviewLine(f.review) : null;
      if (line) st.appendChild(el("div", "ssi-rev__review", line));
      tr.appendChild(st);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    container.appendChild(wrap);
  }

  function renderTables(container, tables) {
    if (!tables.length) return;
    container.appendChild(el("h4", "ssi-rev__title", "Vacancy table checks"));
    const ul = el("ul", "ssi-rev__flags");
    tables.forEach((t) => {
      const problems = (t.issues || []).filter((x) => x.severity === "problem");
      const li = el("li", `ssi-rev__flag ssi-rev__flag--${t.ok ? "ok" : problems.length ? "problem" : "warning"}`);
      const summary = t.ok
        ? `Page ${t.page}: ${t.rowCount} rows; column and row totals agree${t.grandTotal != null ? ` (grand total ${t.grandTotal})` : ""}`
        : `Page ${t.page}: table not validated — rows are not used as facts`;
      li.appendChild(el("strong", null, summary));
      (t.issues || []).forEach((x) => li.appendChild(el("div", "ssi-rev__evidence", `${x.severity === "problem" ? "Problem" : "Warning"}: ${x.message}`)));
      ul.appendChild(li);
    });
    container.appendChild(ul);
  }

  /**
   * @param {HTMLElement} container emptied and filled
   * @param {object|null} evidence documentIntelligence.reviewEvidence
   * @returns {boolean} whether anything was rendered
   */
  function render(container, evidence) {
    if (!container) return false;
    container.replaceChildren();
    if (!evidence || typeof evidence !== "object") return false;
    const summary = el("p", "ssi-rev__summary");
    const parts = [
      evidence.documentType ? `Document: ${evidence.documentType}` : null,
      evidence.status ? `Validation: ${evidence.status}` : null,
      evidence.matchLevel ? `Match: ${evidence.matchLevel}` : null,
      evidence.persistenceDecision ? `Decision: ${evidence.persistenceDecision}` : null,
      "Human review required · auto-publish off"
    ].filter(Boolean);
    summary.textContent = parts.join(" · ");
    container.appendChild(summary);
    renderFlags(container, evidence.flags, { title: "Flags" });
    renderFields(
      container,
      Array.isArray(evidence.fields) ? evidence.fields : [],
      evidence.statusModel === "template_field_state"
    );
    renderTables(container, Array.isArray(evidence.tables) ? evidence.tables : []);
    const urls = (Array.isArray(evidence.sourceUrls) ? evidence.sourceUrls : []).map(safeHttpUrl).filter(Boolean);
    if (urls.length || evidence.documentHash) {
      const src = el("p", "ssi-rev__source");
      src.appendChild(document.createTextNode("Source: "));
      urls.forEach((u, i) => {
        if (i) src.appendChild(document.createTextNode(" · "));
        const a = el("a", null, u);
        a.href = u;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        src.appendChild(a);
      });
      if (evidence.documentHash) src.appendChild(el("span", "ssi-rev__hash", ` · document hash ${String(evidence.documentHash).slice(0, 16)}`));
      container.appendChild(src);
    }
    return true;
  }

  window.SSIReviewEvidence = Object.freeze({ render, renderFlags, STATUS_TEXT, TEMPLATE_STATUS_TEXT });
})();
