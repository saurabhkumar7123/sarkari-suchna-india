/**
 * Manual Publish checks panel (Generator): Important Dates conflicts between the published page and
 * this update, with each value's label, source and recorded evidence side by side, the reviewer
 * decision controls, and the review-notes status of the draft.
 * DOM is built with textContent only; links are shown only for http(s) URLs or same-site paths.
 */
(function () {
  "use strict";

  const STATUS_TEXT = {
    unresolved: "Unresolved",
    resolved: "Resolved",
    unable_to_verify: "Unable to Verify"
  };

  const KIND_TEXT = {
    different_dates: "Confirmed conflict — two different calendar dates for the same fact.",
    missing_value: "One value has no date (missing value or placeholder) while the other has one.",
    different_values: "The values differ (at least one is not a single calendar date)."
  };

  const ORIGIN_TEXT = {
    existing: "Existing (published page)",
    proposed: "Proposed (this update)"
  };

  const FORM_FIELD_TEXT = { lastDate: "Last Date" };

  const STALE_TEXT = {
    decision_basis_not_recorded: "it was recorded before decisions were tied to the exact dates they cover",
    dates_changed_since_decision: "the Important Dates rows for this date changed after it was recorded",
    draft_dates_changed: "the draft's rows for this date were edited (or removed) after it was recorded"
  };

  const MENTION_TEXT = {
    same_fact_row: "row for the same date",
    related_fact_row: "row for a related date",
    ambiguous_row: "row whose label could mean this date",
    same_fact_context: "text about the same date",
    ambiguous_context: "text whose date cannot be attributed"
  };

  const NOTES_STATUS_TEXT = {
    current: "Current review notes — generated for this draft version.",
    needs_refresh: "Review notes need refresh — the draft changed after they were generated. Re-render in Template Builder before relying on them.",
    not_recorded: "Review notes not recorded for this draft. This does not mean the draft has no issues.",
    unavailable: "Review notes unavailable (stored notes could not be read). Treat the draft as needing review."
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function safeUrl(value) {
    const s = value == null ? "" : String(value).trim();
    if (!s) return null;
    if (/^\/(?!\/)[^\s\\]*$/.test(s)) return s;
    try {
      const u = new URL(s);
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
    } catch {
      return null;
    }
  }

  function sourceNode(source, origin) {
    const wrap = el("div", "ssi-dc__source");
    const url = safeUrl(source.url);
    if (url) {
      const a = el("a", null, source.name || url);
      a.href = url;
      if (/^https?:/i.test(url)) {
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      }
      wrap.appendChild(a);
    } else {
      wrap.appendChild(el("span", null, source.name || "Source name not recorded"));
      wrap.appendChild(el("div", "ssi-dc__muted", source.url ? "Source URL not shown (not an http(s) address)" : "Source URL not recorded"));
    }
    if (source.note) wrap.appendChild(el("div", "ssi-dc__muted", source.note));
    if (source.recordedAt) wrap.appendChild(el("div", "ssi-dc__muted", `${origin === "existing" ? "Page content updated" : "Draft last saved"}: ${source.recordedAt}`));
    return wrap;
  }

  function evidenceNode(cand) {
    const wrap = el("div", "ssi-dc__evidence");
    const items = Array.isArray(cand.evidence) ? cand.evidence : [];
    if (!items.length) {
      wrap.appendChild(el("span", "ssi-dc__unavailable", "Evidence unavailable — no evidence is recorded for this value."));
      return wrap;
    }
    items.forEach((e) => {
      const line = el("div", "ssi-dc__evidence-item");
      const where = e.kind === "stored_verified_fact" ? "Stored published fact" : "Draft source evidence";
      line.appendChild(el("strong", null, `${where}${e.page != null ? ` · page ${e.page}` : ""}: `));
      line.appendChild(el("span", null, e.excerpt ? `“${e.excerpt}”` : "value recorded, no excerpt available"));
      if (e.recordedBy || e.recordedAt) line.appendChild(el("div", "ssi-dc__muted", `Approved${e.recordedBy ? ` by ${e.recordedBy}` : ""}${e.recordedAt ? ` · ${e.recordedAt}` : ""}`));
      if (e.kind === "draft_source_evidence" && e.sourceFound === false) line.appendChild(el("div", "ssi-dc__muted", "Not located in the source document (cannot be verified)."));
      wrap.appendChild(line);
    });
    return wrap;
  }

  function resolutionNode(conflict) {
    const r = conflict.resolution;
    if (!r) return null;
    const box = el("div", `ssi-dc__resolution ssi-dc__resolution--${conflict.status}`);
    if (conflict.status === "resolved") {
      box.appendChild(el("strong", null, `Accepted value: ${r.chosenValue}`));
      if (r.rejected && r.rejected.length) box.appendChild(el("div", null, `Rejected (kept in history): ${r.rejected.map((x) => `${x.value} (${ORIGIN_TEXT[x.origin] || x.origin})`).join("; ")}`));
    } else {
      box.appendChild(el("strong", null, "Marked unable to verify — neither value is accepted; Manual Publish stays blocked for this date."));
    }
    box.appendChild(el("div", "ssi-dc__muted", `Decision by ${r.by || "unknown"}${r.at ? ` · ${r.at}` : ""} · revision ${r.revision}`));
    if (r.reason) box.appendChild(el("div", null, `Reason: ${r.reason}`));
    return box;
  }

  function conflictNode(conflict, ctx) {
    const card = el("article", `ssi-dc__conflict ssi-dc__conflict--${conflict.status}`);
    const head = el("div", "ssi-dc__conflict-head");
    head.appendChild(el("span", `ssi-dc__badge ssi-dc__badge--${conflict.status}`, STATUS_TEXT[conflict.status] || conflict.status));
    head.appendChild(el("strong", "ssi-dc__fact", conflict.factLabel || conflict.fact));
    card.appendChild(head);
    card.appendChild(el("p", "ssi-dc__kind", KIND_TEXT[conflict.kind] || ""));

    const table = el("table", "ssi-dc__table");
    const thead = el("thead");
    const hr = el("tr");
    hr.appendChild(el("th", null, ""));
    conflict.candidates.forEach((c) => hr.appendChild(el("th", `ssi-dc__col--${c.origin}`, ORIGIN_TEXT[c.origin] || c.origin)));
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = el("tbody");
    const row = (label, build) => {
      const tr = el("tr");
      tr.appendChild(el("th", null, label));
      conflict.candidates.forEach((c) => {
        const td = el("td", `ssi-dc__col--${c.origin}`);
        const v = build(c);
        if (v instanceof Node) td.appendChild(v);
        else td.textContent = v == null || v === "" ? "—" : String(v);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    };
    row("Value", (c) => el("span", "ssi-dc__value", c.value));
    row("Label used", (c) =>
      c.rows
        .map((r) => `${r.label}${c.rows.length > 1 ? ` (${r.origin})` : ""}${r.inContent === false ? " — on the published page only; the draft text replaced it" : ""}`)
        .join("; ")
    );
    row("Source", (c) => {
      const box = el("div");
      const sources = Array.isArray(c.sources) ? c.sources : [];
      if (!sources.length) box.appendChild(el("span", "ssi-dc__unavailable", "Source unavailable"));
      sources.forEach((s, i) => box.appendChild(sourceNode(s, sources.length > 1 ? (i === 0 ? "existing" : "proposed") : c.origin)));
      return box;
    });
    row("Evidence", (c) => evidenceNode(c));
    table.appendChild(tbody);
    const scroll = el("div", "ssi-dc__table-wrap");
    scroll.appendChild(table);
    card.appendChild(scroll);

    const res = resolutionNode(conflict);
    if (res) card.appendChild(res);
    if (conflict.staleResolution) {
      const prev = conflict.staleResolution.previous || {};
      const box = el("div", "ssi-dc__resolution ssi-dc__resolution--stale");
      box.appendChild(el("strong", null, "Earlier decision no longer applies — record a new decision."));
      box.appendChild(el("div", null, `Not applied because ${STALE_TEXT[conflict.staleResolution.reason] || conflict.staleResolution.reason}.`));
      box.appendChild(el("div", "ssi-dc__muted", `Earlier: ${prev.decision || "unknown"}${prev.chosenValue ? ` (${prev.chosenValue})` : ""} by ${prev.by || "unknown"}${prev.at ? ` · ${prev.at}` : ""} · revision ${prev.revision || 0}`));
      card.appendChild(box);
    }
    if (ctx.onResolve) card.appendChild(controlsNode(conflict, ctx));
    return card;
  }

  function controlsNode(conflict, ctx) {
    const box = el("div", "ssi-dc__controls");
    const canDecide = ctx.editorMatchesSavedDraft !== false;
    const reasonId = `ssiDcReason-${conflict.conflictId}`;
    const label = el("label", "ssi-dc__reason-label", "Reason / how the date was checked (10+ characters, audited)");
    label.htmlFor = reasonId;
    const reason = el("textarea", "ssi-dc__reason");
    reason.id = reasonId;
    reason.rows = 2;
    reason.maxLength = 500;
    box.appendChild(label);
    box.appendChild(reason);
    const buttons = el("div", "ssi-dc__buttons");
    const status = el("p", "ssi-dc__control-status");
    status.setAttribute("role", "status");
    const all = [];
    const submit = async (decision, candidateId) => {
      const text = String(reason.value || "").trim();
      if (text.length < 10) {
        status.textContent = "Enter a reason of at least 10 characters before recording a decision.";
        reason.focus();
        return;
      }
      all.forEach((b) => (b.disabled = true));
      status.textContent = "Recording decision…";
      const err = await ctx.onResolve({ conflictId: conflict.conflictId, decision, candidateId: candidateId || null, reason: text, expectedRevision: conflict.revision || 0 });
      if (err) {
        status.textContent = String(err);
        all.forEach((b) => (b.disabled = !canDecide));
      }
    };
    conflict.candidates.forEach((c) => {
      const decision = c.origin === "existing" ? "accept_existing" : "accept_proposed";
      const chosen = conflict.status === "resolved" && conflict.resolution && conflict.resolution.chosenCandidateId === c.candidateId;
      const b = el("button", `ssi-dc__btn ssi-dc__btn--${c.origin}`, `${chosen ? "Accepted: " : "Accept "}${c.origin === "existing" ? "existing" : "proposed"} value ${c.value}`);
      b.type = "button";
      b.disabled = !canDecide || chosen;
      b.addEventListener("click", () => submit(decision, c.candidateId));
      all.push(b);
      buttons.appendChild(b);
    });
    const unable = el("button", "ssi-dc__btn ssi-dc__btn--unable", conflict.status === "unable_to_verify" ? "Marked unable to verify" : "Mark unable to verify");
    unable.type = "button";
    unable.disabled = !canDecide || conflict.status === "unable_to_verify";
    unable.addEventListener("click", () => submit("unable_to_verify", null));
    all.push(unable);
    buttons.appendChild(unable);
    box.appendChild(buttons);
    if (!canDecide) box.appendChild(el("p", "ssi-dc__warn", "The editor has unsaved changes. Save the draft first — decisions are recorded against the saved draft."));
    box.appendChild(status);
    return box;
  }

  /**
   * The Generator keeps Last Date in a hidden field filled from the published page or the draft,
   * so the reviewer changes it here — only by clicking.
   */
  function formDateActions(mismatches, onSetFormDate) {
    const box = el("div", "ssi-dc__buttons ssi-dc__form-date");
    const status = el("p", "ssi-dc__control-status");
    status.setAttribute("role", "status");
    const add = (text, field, iso) => {
      const b = el("button", "ssi-dc__btn", text);
      b.type = "button";
      b.addEventListener("click", async () => {
        b.disabled = true;
        const err = await onSetFormDate(field, iso);
        status.textContent = err ? String(err) : `${FORM_FIELD_TEXT[field] || field} ${iso ? `set to ${iso}` : "cleared"}. The checks were refreshed.`;
        b.disabled = false;
      });
      box.appendChild(b);
    };
    const seen = new Set();
    mismatches.forEach((m) => {
      if (seen.has(m.field)) return;
      seen.add(m.field);
      const name = FORM_FIELD_TEXT[m.field] || m.field;
      if (m.acceptedIso) add(`Set ${name} to the accepted date (${m.acceptedValue})`, m.field, m.acceptedIso);
      add(`Clear ${name}`, m.field, "");
    });
    const wrap = el("div", "ssi-dc__info ssi-dc__info--blocking");
    wrap.appendChild(el("p", "ssi-dc__muted", "Last Date is not shown in the form: the Generator fills it from the published page or the draft."));
    wrap.appendChild(box);
    wrap.appendChild(status);
    return wrap;
  }

  function infoList(title, items, line) {
    if (!items || !items.length) return null;
    const box = el("div", "ssi-dc__info");
    box.appendChild(el("h5", "ssi-dc__info-title", `${title} (${items.length})`));
    const ul = el("ul");
    items.forEach((x) => ul.appendChild(el("li", null, line(x))));
    box.appendChild(ul);
    return box;
  }

  /**
   * @param {HTMLElement} container emptied and filled
   * @param {{ available?: boolean, conflicts?: object[], equivalents?: object[], labelUpdates?: object[], gate?: object, editorMatchesSavedDraft?: boolean, reviewNotesStatus?: object|null }|null} data
   * @param {{ onResolve?: Function }} [handlers]
   * @returns {boolean} whether anything was rendered
   */
  function render(container, data, handlers = {}) {
    if (!container) return false;
    container.replaceChildren();
    if (!data || typeof data !== "object") return false;
    let shown = false;

    if (data.available === false) {
      container.appendChild(el("p", "ssi-dc__warn ssi-dc__warn--block", "Date conflict check unavailable. Manual Publish re-checks on the server and refuses unresolved Important Dates conflicts. Do not treat the dates as conflict-free."));
      shown = true;
    } else if (Array.isArray(data.conflicts)) {
      const conflicts = data.conflicts;
      const open = conflicts.filter((c) => c.status !== "resolved");
      const gate = data.gate && typeof data.gate === "object" ? data.gate : {};
      const blockers = [gate.fieldMismatches, gate.rejectedMentions, gate.reviewRequired].reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0);
      const section = el("section", `ssi-dc ${open.length || blockers ? "ssi-dc--blocking" : conflicts.length ? "ssi-dc--resolved" : "ssi-dc--clear"}`);
      if (conflicts.length) {
        section.appendChild(el("h4", "ssi-dc__title", open.length ? `Date Conflict — Human Review Required (${open.length} open)` : `Date conflicts — decisions recorded (${conflicts.length})`));
        section.appendChild(
          el(
            "p",
            "ssi-dc__lead",
            open.length
              ? "The published page and this update give different values for the same date. Neither value is used as the authoritative date until you accept one. Manual Publish is blocked until every conflict has an accepted value."
              : "Every conflicting date has an accepted value. The rejected value is removed from the published content and kept in the decision history."
          )
        );
        conflicts.forEach((c) => section.appendChild(conflictNode(c, { onResolve: handlers.onResolve, editorMatchesSavedDraft: data.editorMatchesSavedDraft })));
      } else {
        section.appendChild(el("h4", "ssi-dc__title", "Important Dates — no conflicting values"));
        section.appendChild(el("p", "ssi-dc__lead", "No date in this update disagrees with a differently labelled date on the published page."));
      }
      const eq = infoList("Same date, different wording — not a conflict", data.equivalents, (x) => `${x.factLabel}: “${x.existing.label} : ${x.existing.value}” (published) = “${x.proposed.label} : ${x.proposed.value}” (update)`);
      if (eq) section.appendChild(eq);
      const upd = infoList("Changed under the same label (update / date extension)", data.labelUpdates, (x) => `${x.label}: ${x.previousValue} → ${x.value}`);
      if (upd) section.appendChild(upd);
      const block = (title, items, line) => {
        const box = infoList(title, items, line);
        if (box) {
          box.className = "ssi-dc__info ssi-dc__info--blocking";
          section.appendChild(box);
        }
      };
      block("Blocks Manual Publish — form field disagrees with the accepted date", gate.fieldMismatches, (x) => `${FORM_FIELD_TEXT[x.field] || x.field} = ${x.formValue}, but the accepted ${x.factLabel} is ${x.acceptedValue}${x.rejectedValueMatch ? " (the form holds the rejected value)" : ""}. Set it to the accepted date or clear it below, or record a new decision.`);
      if (handlers.onSetFormDate && Array.isArray(gate.fieldMismatches) && gate.fieldMismatches.length) section.appendChild(formDateActions(gate.fieldMismatches, handlers.onSetFormDate));
      block("Blocks Manual Publish — rejected date still in the content", gate.rejectedMentions, (x) => `${x.rejectedValue} (${x.factLabel}, rejected) in ${x.section || "the text"} — ${MENTION_TEXT[x.reason] || x.reason}: “${x.excerpt}”. Edit this line in the draft; the same date for another fact (e.g. a fee deadline) is not reported.`);
      block("Blocks Manual Publish — Human Review Required (date not attached to an event automatically)", gate.reviewRequired, (x) => `${x.message}${x.line ? ` “${x.line}”` : ""}${x.rows ? ` ${x.rows.map((r) => `“${r.label} : ${r.value}” (${ORIGIN_TEXT[r.origin] || r.origin})`).join(" vs ")}` : ""}. Rewrite as “Label : date” rows.`);
      container.appendChild(section);
      shown = true;
    }

    const notes = data.reviewNotesStatus;
    if (notes && notes.status && !(notes.reasons || []).includes("not_template_builder_draft")) {
      const p = el("p", `ssi-dc__notes ssi-dc__notes--${notes.status}`, `Review notes: ${NOTES_STATUS_TEXT[notes.status] || notes.status}`);
      container.appendChild(p);
      if (data.editorMatchesSavedDraft === false && notes.status === "current")
        container.appendChild(el("p", "ssi-dc__muted", "The editor has unsaved changes that the review notes do not cover."));
      shown = true;
    }
    return shown;
  }

  window.SSIDateConflicts = Object.freeze({ render, STATUS_TEXT });
})();
