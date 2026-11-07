/**
 * Manual Publish checks panel (Generator): Important Dates conflicts between the published page and
 * this update, with each value's label, source and recorded evidence side by side, the reviewer
 * decision controls, Important Links replacements (current → proposed URL) with their decision
 * controls, and the review-notes status of the draft.
 * DOM is built with textContent only; links are shown only for http(s) URLs or same-site paths.
 */
(function () {
  "use strict";

  const STATUS_TEXT = {
    unresolved: "Unresolved",
    resolved: "Resolved",
    unable_to_verify: "Kept for Review"
  };

  const LINK_STATUS_TEXT = {
    unresolved: "Unresolved",
    resolved: "Resolved",
    keep_for_review: "Kept for Review"
  };

  /** Link statuses reuse the date-conflict status styles. */
  const LINK_STATUS_CLASS = { unresolved: "unresolved", resolved: "resolved", keep_for_review: "unable_to_verify" };

  const LINK_DECISION_TEXT = {
    accept_replacement: "Replacement accepted",
    keep_existing: "Existing URL kept",
    keep_for_review: "Kept for review"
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
    draft_dates_changed: "the draft's rows for this date were edited (or removed) after it was recorded",
    recruitment_changed_since_decision: "it was recorded for another Recruitment or published page",
    links_changed_since_decision: "the Important Links rows for this label changed after it was recorded"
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
      box.appendChild(el("strong", null, "Kept for review — neither value is accepted (the proposal is rejected for now); Manual Publish stays blocked for this date."));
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
    const ex = conflict.candidates.filter((c) => c.origin === "existing");
    const pr = conflict.candidates.filter((c) => c.origin === "proposed");
    if (ex.length === 1 && pr.length === 1) card.appendChild(el("p", "ssi-dc__change", `Current ${ex[0].value} → Proposed ${pr[0].value}`));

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
      const err = await ctx.onResolve({
        conflictId: conflict.conflictId,
        decision,
        candidateId: candidateId || null,
        reason: text,
        expectedRevision: conflict.revision || 0,
        ...(ctx.recruitmentId != null ? { recruitmentId: ctx.recruitmentId } : {})
      });
      if (err) {
        status.textContent = String(err);
        all.forEach((b) => (b.disabled = !canDecide));
      }
    };
    conflict.candidates.forEach((c) => {
      const decision = c.origin === "existing" ? "accept_existing" : "accept_proposed";
      const chosen = conflict.status === "resolved" && conflict.resolution && conflict.resolution.chosenCandidateId === c.candidateId;
      const text = c.origin === "existing" ? `${chosen ? "Kept: " : "Keep "}existing value ${c.value}` : `${chosen ? "Accepted: " : "Accept "}proposed value ${c.value}`;
      const b = el("button", `ssi-dc__btn ssi-dc__btn--${c.origin}`, text);
      b.type = "button";
      b.disabled = !canDecide || chosen;
      b.addEventListener("click", () => submit(decision, c.candidateId));
      all.push(b);
      buttons.appendChild(b);
    });
    const unable = el("button", "ssi-dc__btn ssi-dc__btn--unable", conflict.status === "unable_to_verify" ? "Kept for review (rejected for now)" : "Keep for review / reject");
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

  const SECTION_CHANGE_TEXT = {
    add: "New section",
    replace: "Section replaced",
    merged_into_existing_sections: "Not added as its own section — its rows go to Important Dates / Important Links / Important Instructions"
  };

  const FIELD_CHANGE_TEXT = {
    add: "Add",
    modify: "Modify (published value replaced)",
    conflict: "Needs decision — both values kept"
  };

  function stageText(type) {
    return type ? String(type).replace(/_/g, " ") : "no bound event";
  }

  function urlNode(url, source, origin) {
    const wrap = el("div");
    const href = safeUrl(url);
    if (href) {
      const a = el("a", "ssi-dc__value", url);
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      wrap.appendChild(a);
    } else wrap.appendChild(el("span", "ssi-dc__value", url || "—"));
    if (source) wrap.appendChild(sourceNode(source, origin));
    return wrap;
  }

  /** One link label with the published URL and a different URL in this update, with the reviewer decision. */
  function linkConflictNode(c, ctx) {
    const cls = LINK_STATUS_CLASS[c.status] || "unresolved";
    const card = el("article", `ssi-dc__conflict ssi-dc__conflict--${cls} ssi-dc__link-conflict`);
    const head = el("div", "ssi-dc__conflict-head");
    head.appendChild(el("span", `ssi-dc__badge ssi-dc__badge--${cls}`, LINK_STATUS_TEXT[c.status] || c.status));
    head.appendChild(el("strong", "ssi-dc__fact", `Important Links — “${c.label}”`));
    card.appendChild(head);
    card.appendChild(el("p", "ssi-dc__kind", "Same link label, different URL. The published URL is replaced only if you accept the replacement."));
    card.appendChild(el("p", "ssi-dc__change", `Current URL ${c.current} → Proposed URL ${c.proposed}`));
    const table = el("table", "ssi-dc__table");
    const tbody = el("tbody");
    const row = (label, node) => {
      const tr = el("tr");
      tr.appendChild(el("th", null, label));
      const td = el("td");
      td.appendChild(node);
      tr.appendChild(td);
      tbody.appendChild(tr);
    };
    row("Current URL (published page)", urlNode(c.current, c.currentSource, "existing"));
    row("Proposed URL (this update)", urlNode(c.proposed, c.proposedSource, "proposed"));
    table.appendChild(tbody);
    const scroll = el("div", "ssi-dc__table-wrap");
    scroll.appendChild(table);
    card.appendChild(scroll);

    const r = c.resolution;
    if (r) {
      const box = el("div", `ssi-dc__resolution ssi-dc__resolution--${cls}`);
      if (c.status === "resolved") {
        box.appendChild(el("strong", null, `${LINK_DECISION_TEXT[r.decision] || r.decision}: ${r.keptUrl} is published.`));
        if (r.removedUrl) box.appendChild(el("div", null, `Not published (kept in the decision history): ${r.removedUrl}`));
      } else {
        box.appendChild(el("strong", null, "Kept for review — neither URL is chosen (the replacement is rejected for now); Manual Publish stays blocked."));
      }
      box.appendChild(el("div", "ssi-dc__muted", `Decision by ${r.by || "unknown"}${r.at ? ` · ${r.at}` : ""} · revision ${r.revision}`));
      if (r.reason) box.appendChild(el("div", null, `Reason: ${r.reason}`));
      card.appendChild(box);
    }
    if (c.staleResolution) {
      const prev = c.staleResolution.previous || {};
      const box = el("div", "ssi-dc__resolution ssi-dc__resolution--stale");
      box.appendChild(el("strong", null, "Earlier decision no longer applies — record a new decision."));
      box.appendChild(el("div", null, `Not applied because ${STALE_TEXT[c.staleResolution.reason] || c.staleResolution.reason}.`));
      box.appendChild(el("div", "ssi-dc__muted", `Earlier: ${LINK_DECISION_TEXT[prev.decision] || prev.decision || "unknown"} by ${prev.by || "unknown"}${prev.at ? ` · ${prev.at}` : ""} · revision ${prev.revision || 0}`));
      card.appendChild(box);
    }
    if (ctx.onResolveLink) card.appendChild(linkControlsNode(c, ctx));
    return card;
  }

  function linkControlsNode(c, ctx) {
    const box = el("div", "ssi-dc__controls");
    const canDecide = ctx.editorMatchesSavedDraft !== false && ctx.recruitmentId != null;
    const reasonId = `ssiLcReason-${c.conflictId}`;
    const label = el("label", "ssi-dc__reason-label", "Reason / how the link was checked (10+ characters, audited)");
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
    const current = c.status !== "unresolved" && c.resolution ? c.resolution.decision : null;
    const add = (decision, idle, done, variant) => {
      const b = el("button", `ssi-dc__btn ssi-dc__btn--${variant}`, current === decision ? done : idle);
      b.type = "button";
      b.disabled = !canDecide || current === decision;
      b.addEventListener("click", async () => {
        const text = String(reason.value || "").trim();
        if (text.length < 10) {
          status.textContent = "Enter a reason of at least 10 characters before recording a decision.";
          reason.focus();
          return;
        }
        all.forEach((x) => (x.disabled = true));
        status.textContent = "Recording decision…";
        const err = await ctx.onResolveLink({ conflictId: c.conflictId, decision, reason: text, expectedRevision: c.revision || 0, recruitmentId: ctx.recruitmentId });
        if (err) {
          status.textContent = String(err);
          all.forEach((x) => (x.disabled = !canDecide));
        }
      });
      all.push(b);
      buttons.appendChild(b);
    };
    add("accept_replacement", "Accept Replacement", "Replacement accepted", "proposed");
    add("keep_existing", "Keep Existing", "Existing URL kept", "existing");
    add("keep_for_review", "Keep for Review / Reject", "Kept for review", "unable");
    box.appendChild(buttons);
    if (ctx.editorMatchesSavedDraft === false) box.appendChild(el("p", "ssi-dc__warn", "The editor has unsaved changes. Save the draft first — decisions are recorded against the saved draft."));
    box.appendChild(status);
    return box;
  }

  /** Date-conflict state per row label, so a same-label date change is not shown as already applied. */
  function dateDecisionMap(conflicts) {
    const map = new Map();
    (Array.isArray(conflicts) ? conflicts : []).forEach((c) => {
      const text =
        c.status !== "resolved"
          ? "Modify — waiting for the Date Conflict decision above (nothing replaced yet)"
          : c.resolution && c.resolution.decision === "accept_existing"
            ? "Not changed — existing value kept by the Date Conflict decision"
            : "Modify — proposed value accepted in the Date Conflict decision";
      c.candidates.forEach((cand) => cand.rows.forEach((r) => r.label && map.set(String(r.label).toLowerCase(), text)));
    });
    return map;
  }

  function dateDecisionByLabelOf(map, label) {
    return map.get(String(label).toLowerCase()) || null;
  }

  /** Field-level Change Proposal: what Manual Publish changes on the published page, and nothing else. */
  function changeProposalNode(p, linkGate, ctx = {}) {
    const linkConflicts = linkGate && Array.isArray(linkGate.conflicts) ? linkGate.conflicts : [];
    const linkOpen = linkConflicts.filter((c) => c.status !== "resolved");
    const linkFailures = linkGate && Array.isArray(linkGate.applyFailures) ? linkGate.applyFailures : [];
    const fields = Array.isArray(p.fields) ? p.fields : [];
    const sections = Array.isArray(p.sections) ? p.sections : [];
    const box = el("section", `ssi-dc ${linkOpen.length || linkFailures.length ? "ssi-dc--blocking" : "ssi-dc--clear"}`);
    box.appendChild(el("h4", "ssi-dc__title", `Change Proposal — ${stageText(p.eventType)}`));
    box.appendChild(
      el(
        "p",
        "ssi-dc__lead",
        p.mode === "full_page_edit"
          ? "This draft holds the full page, so it replaces the published sections listed below. No field-level merge ran; check every section against the official notice."
          : "Only the rows below change on the published page. Every other section, date and link stays as published."
      )
    );
    if (p.eventTypeUnavailable)
      box.appendChild(el("p", "ssi-dc__warn", "The bound recruitment event could not be read, so this preview did not apply the stage rules. Manual Publish re-checks the event and refuses if it is still unreadable."));
    const meta = [];
    if (p.recruitmentId != null) meta.push(`Recruitment #${p.recruitmentId}`);
    if (p.page && p.page.slug) meta.push(`Page /${p.page.slug}`);
    if (meta.length) box.appendChild(el("p", "ssi-dc__muted", meta.join(" · ")));
    if (p.source && p.source.name) {
      const src = el("p", "ssi-dc__muted", "Source: ");
      const url = safeUrl(p.source.url);
      if (url) {
        const a = el("a", null, p.source.name);
        a.href = url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        src.appendChild(a);
      } else src.appendChild(document.createTextNode(p.source.name));
      if (p.source.note) src.appendChild(document.createTextNode(` (${p.source.note})`));
      box.appendChild(src);
    }
    const secs = infoList("Sections", sections, (s) => `${s.title}: ${SECTION_CHANGE_TEXT[s.change] || s.change}`);
    if (secs) box.appendChild(secs);
    const changed = fields.filter((f) => !(f.change === "conflict" && f.reason === "same_label_different_url"));
    const dateDecisions = ctx.dateDecisionByLabel || new Map();
    const list = infoList("Field changes", changed, (f) => {
      const decided = f.change === "modify" && f.label ? dateDecisionByLabelOf(dateDecisions, f.label) : null;
      const what = decided || FIELD_CHANGE_TEXT[f.change] || f.change;
      const label = f.label ? `${f.label}: ` : "";
      return f.change === "add" ? `${f.section} — ${what}: ${label}${f.proposed}` : `${f.section} — ${what}: ${label}${f.current || "—"} → ${f.proposed}`;
    });
    if (list) box.appendChild(list);
    if (!secs && !list && p.mode !== "full_page_edit") box.appendChild(el("p", "ssi-dc__muted", "This update adds nothing to the published page."));
    const skipped = infoList("Not merged — value not extracted (fill it from the official notice, or remove the row)", p.notMerged, (n) => `${n.section || ""}${n.label ? ` — ${n.label}` : ""}`);
    if (skipped) box.appendChild(skipped);
    if (linkConflicts.length) {
      box.appendChild(
        el(
          "h5",
          "ssi-dc__info-title",
          linkOpen.length
            ? `Link Replacement — Human Review Required (${linkOpen.length} open). Blocks Manual Publish until each has Accept Replacement or Keep Existing.`
            : `Link Replacement — decisions recorded (${linkConflicts.length})`
        )
      );
      linkConflicts.forEach((c) => box.appendChild(linkConflictNode(c, ctx)));
    }
    const failed = infoList("Blocks Manual Publish — a recorded link decision could not be applied", linkFailures, (f) => `“${f.label}”: ${f.reason === "kept_link_not_found" ? "the kept URL is no longer in the content" : "the rejected URL is no longer in the content"}. Reload the draft and record the decision again.`);
    if (failed) {
      failed.className = "ssi-dc__info ssi-dc__info--blocking";
      box.appendChild(failed);
    }
    return box;
  }

  /**
   * @param {HTMLElement} container emptied and filled
   * @param {{ available?: boolean, conflicts?: object[], equivalents?: object[], labelUpdates?: object[], gate?: object, changeProposal?: object|null, linkGate?: object|null, editorMatchesSavedDraft?: boolean, reviewNotesStatus?: object|null }|null} data
   * @param {{ onResolve?: Function, onResolveLink?: Function, onSetFormDate?: Function }} [handlers]
   * @returns {boolean} whether anything was rendered
   */
  function render(container, data, handlers = {}) {
    if (!container) return false;
    container.replaceChildren();
    if (!data || typeof data !== "object") return false;
    let shown = false;
    const proposal = data.changeProposal && typeof data.changeProposal === "object" ? data.changeProposal : null;
    const recruitmentId = data.recruitmentId != null ? data.recruitmentId : proposal && proposal.recruitmentId != null ? proposal.recruitmentId : null;
    const page = data.page || (proposal && proposal.page) || null;

    if (data.available !== false && Array.isArray(data.conflicts)) {
      const dateGate = data.gate && typeof data.gate === "object" ? data.gate : null;
      const linkGate = data.linkGate && typeof data.linkGate === "object" ? data.linkGate : null;
      const dateOpen = data.conflicts.filter((c) => c.status !== "resolved").length;
      const linkOpen = linkGate && Array.isArray(linkGate.conflicts) ? linkGate.conflicts.filter((c) => c.status !== "resolved").length : 0;
      const stageBlocked = Boolean(data.stageContent && data.stageContent.ok === false);
      const blocked = dateOpen > 0 || linkOpen > 0 || (dateGate && dateGate.allowed === false) || (linkGate && linkGate.allowed === false) || stageBlocked;
      const why = [
        dateOpen ? `${dateOpen} date conflict(s)` : null,
        linkOpen ? `${linkOpen} link replacement(s)` : null,
        !dateOpen && dateGate && dateGate.allowed === false ? "Important Dates checks" : null,
        stageBlocked ? "empty or missing stage fields" : null
      ]
        .filter(Boolean)
        .join(", ");
      container.appendChild(
        blocked
          ? el("p", "ssi-dc__warn ssi-dc__warn--block ssi-dc__publish-state", `Manual Publish: Blocked — ${why || "a recorded decision could not be applied"} need a decision below.`)
          : el("p", "ssi-dc__muted ssi-dc__publish-state", "Manual Publish checks passed — publishing still needs a person to press Publish.")
      );
    }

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
        if (recruitmentId != null) section.appendChild(el("p", "ssi-dc__muted", `Recruitment #${recruitmentId}${page && page.slug ? ` · Page /${page.slug}` : ""}`));
        conflicts.forEach((c) => section.appendChild(conflictNode(c, { onResolve: handlers.onResolve, editorMatchesSavedDraft: data.editorMatchesSavedDraft, recruitmentId })));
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

    if (data.changeProposal && typeof data.changeProposal === "object") {
      container.appendChild(
        changeProposalNode(data.changeProposal, data.linkGate, {
          onResolveLink: handlers.onResolveLink,
          editorMatchesSavedDraft: data.editorMatchesSavedDraft,
          recruitmentId,
          dateDecisionByLabel: dateDecisionMap(data.conflicts)
        })
      );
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
