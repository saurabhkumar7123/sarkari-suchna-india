/**
 * Review Center — "Matching & decision" panel (window.SSIReviewDecision).
 *
 * Shows the proposed decision from the Matching Rules, every candidate recruitment with matched /
 * conflicting / missing signals, stage evidence, critical checks and old-vs-new facts side by side.
 * Decisions go to POST /api/admin/recruitment-review-queue/:id/decision with the state token of
 * the view the reviewer saw, an explicit confirmation and a reason. Nothing here publishes.
 * Text is inserted with textContent only.
 */
(function () {
  "use strict";

  const API = "/api/admin/recruitment-review-queue";
  const DECISION_LABEL = { existing: "Existing recruitment", new: "New recruitment", duplicate: "Duplicate", uncertain: "Uncertain — Needs Review" };
  const STATUS_LABEL = { changed: "Changed", added: "Added", not_in_new: "Not in new document", conflict: "Conflict", same: "Same" };
  const OUTCOME_LABEL = { strong: "Strong match", possible: "Possible match", ambiguous: "Ambiguous", insufficient: "Missing evidence", different: "Different recruitment", weak: "Weak" };

  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    const p = props || {};
    if (p.className) node.className = p.className;
    if (p.text != null) node.textContent = String(p.text);
    if (p.attrs) for (const [k, v] of Object.entries(p.attrs)) if (v != null && v !== false) node.setAttribute(k, v === true ? "" : String(v));
    if (p.on) for (const [k, fn] of Object.entries(p.on)) node.addEventListener(k, fn);
    if (p.value != null) node.value = p.value;
    if (p.disabled) node.disabled = true;
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function pill(text, kind) {
    return h("span", { className: `rd-pill${kind ? ` rd-pill--${kind}` : ""}`, text });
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

  async function confirmDecision(title, details, typed) {
    const ui = window.AdminUI || {};
    if (typed && typeof ui.typedConfirm === "function") return Boolean(await ui.typedConfirm({ title, details, requireText: typed, confirmLabel: "Apply decision" }));
    if (typeof ui.simpleConfirm === "function") return Boolean(await ui.simpleConfirm({ title, details, confirmLabel: "Apply decision" }));
    return window.confirm(`${title}\n\n${details}`);
  }

  function valueText(v) {
    if (v == null || v === "") return "—";
    return String(v);
  }

  function renderIncoming(view) {
    const v = view.incoming.values || {};
    const s = view.incoming.sources || {};
    const rows = [
      ["Organization", "organization"],
      ["Exam", "exam_name"],
      ["Post", "post_name"],
      ["Advertisement no.", "advertisement_no"],
      ["Year", "recruitment_year"]
    ].map(([label, k]) => h("div", null, h("dt", { text: label }), h("dd", null, valueText(v[k]), s[k] ? h("span", { className: "rd-muted", text: ` (${s[k]})` }) : null)));
    return h("dl", { className: "rd-grid" }, rows);
  }

  function renderCandidates(view, ctx) {
    const list = view.identity.candidates || [];
    if (!list.length) return h("p", { className: "rd-muted", text: "No existing recruitment matched this identity." });
    return h(
      "div",
      null,
      list.map((c) =>
        h(
          "details",
          { className: "rd-cand", attrs: { open: c === list[0] ? true : null } },
          h(
            "summary",
            null,
            h("strong", { text: `#${c.recruitmentId} ${c.title || ""}` }),
            " ",
            pill(`${OUTCOME_LABEL[c.outcome] || c.outcome} · score ${c.score}`, c.outcome === "strong" ? "ok" : c.outcome === "different" || c.outcome === "weak" ? "muted" : "warn")
          ),
          h("ul", { className: "rd-list" }, (c.reasons || []).map((r) => h("li", { text: r }))),
          h(
            "table",
            { className: "rd-table" },
            h("thead", null, h("tr", null, h("th", { text: "Signal" }), h("th", { text: "New document" }), h("th", { text: "This recruitment" }), h("th", { text: "Result" }))),
            h(
              "tbody",
              null,
              (c.signals || []).map((s) =>
                h(
                  "tr",
                  { className: `rd-sig--${s.status}` },
                  h("td", { text: `${s.label}${s.mode && s.mode !== "ignored" ? ` · ${s.mode}` : ""}` }),
                  h("td", { text: s.incoming ? `${valueText(s.incoming.original)}${s.incoming.normalized && s.incoming.normalized !== s.incoming.original ? ` → ${s.incoming.normalized}` : ""}` : "—" }),
                  h("td", { text: s.candidate ? `${valueText(s.candidate.original)}${s.candidate.normalized && s.candidate.normalized !== s.candidate.original ? ` → ${s.candidate.normalized}` : ""}` : "—" }),
                  h("td", { text: `${s.status}${s.reason ? ` — ${s.reason}` : ""}` })
                )
              )
            )
          ),
          h(
            "div",
            { className: "rd-row" },
            h("button", { className: "header-action-btn header-action-btn--ghost", text: "Compare facts with this recruitment", attrs: { type: "button" }, on: { click: () => ctx.reload(c.recruitmentId) } }),
            h("button", { className: "header-action-btn header-action-btn--ghost", text: "Use this recruitment", attrs: { type: "button" }, on: { click: () => ctx.pick(c.recruitmentId) } })
          )
        )
      )
    );
  }

  function renderFacts(view) {
    const f = view.facts || {};
    if (!f.available) return h("p", { className: f.critical ? "rd-alert" : "rd-muted", text: f.reason || "Facts not compared." });
    const s = f.summary || {};
    const head = h(
      "p",
      { className: "rd-muted" },
      `Compared with recruitment #${f.recruitmentId}${f.storedFactsFound ? "" : " (no stored verified facts yet — everything is “added”)"}: `,
      pill(`${s.changed || 0} changed`, s.changed ? "warn" : "muted"),
      " ",
      pill(`${s.added || 0} added`, "muted"),
      " ",
      pill(`${s.notInNew || 0} not in new`, "muted"),
      " ",
      pill(`${s.conflicts || 0} conflicts`, s.conflicts ? "danger" : "muted")
    );
    const rows = (f.rows || []).filter((r) => r.status !== "same");
    if (!rows.length) return h("div", null, head, h("p", { className: "rd-muted", text: "No differences." }));
    return h(
      "div",
      null,
      head,
      h(
        "table",
        { className: "rd-table" },
        h("thead", null, h("tr", null, h("th", { text: "Fact" }), h("th", { text: "Stored (old)" }), h("th", { text: "New document" }), h("th", { text: "Status" }), h("th", { text: "Evidence" }))),
        h(
          "tbody",
          null,
          rows.map((r) =>
            h(
              "tr",
              { className: `rd-fact--${r.status}` },
              h("td", { text: r.label }),
              h("td", { text: valueText(r.oldValue) }),
              h("td", { text: valueText(r.newValue) }),
              h("td", { text: `${STATUS_LABEL[r.status] || r.status}${r.reason && r.status === "conflict" ? ` — ${r.reason.replace(/_/g, " ")}` : ""}${r.requiresHumanApproval ? " · needs approval" : ""}` }),
              h("td", { text: r.evidence ? `${r.page ? `p${r.page}: ` : ""}${r.evidence}` : "—" })
            )
          )
        )
      )
    );
  }

  function renderStage(view) {
    const s = view.stage || {};
    const label = { detected: "Stage detected", ambiguous: "Ambiguous stage", insufficient: "Not enough stage evidence" }[s.status] || s.status || "—";
    return h(
      "div",
      null,
      h("p", null, pill(label, s.status === "detected" ? "ok" : "warn"), " ", s.detectedStage ? h("strong", { text: s.detectedStage.replace(/_/g, " ") }) : null, " ", h("span", { className: "rd-muted", text: s.reason || "" })),
      s.classifierComparison && s.classifierComparison.reason ? h("p", { className: "rd-muted", text: s.classifierComparison.reason }) : null,
      s.source ? h("p", { className: "rd-muted", text: `Source: ${s.source}` }) : null
    );
  }

  function renderChecks(view) {
    const list = view.criticalChecks || [];
    if (!list.length) return null;
    return h(
      "div",
      null,
      h("h4", { text: "Critical checks" }),
      h("ul", { className: "rd-list" }, list.map((c) => h("li", null, pill(c.resolved ? "resolved" : "open", c.resolved ? "ok" : "danger"), " ", c.message || c.code)))
    );
  }

  function renderActions(view, ctx) {
    const allowed = view.allowed || { actions: [] };
    if (!allowed.actions.length) return h("p", { className: "rd-alert", text: allowed.blockedReason || "No decision available." });
    const reason = h("textarea", { attrs: { rows: "2", maxlength: "500", placeholder: "Reason for the decision (required for reject / duplicate; kept in history)" } });
    const target = h("input", { attrs: { type: "number", min: "1", step: "1", placeholder: "Recruitment #" }, value: ctx.pickedId ? String(ctx.pickedId) : "" });
    const ack = h("input", { attrs: { type: "checkbox" } });
    ctx.targetInput = target;
    const run = (action, label, typed) => async () => {
      const body = { action, reason: reason.value, state_token: view.stateToken, confirm: true, acknowledge_conflicts: ack.checked };
      if (action === "choose_match" || action === "mark_duplicate") {
        const id = Number(target.value);
        if (action === "choose_match" && !(id > 0)) return ctx.message("Enter or pick the recruitment number first.", "error");
        if (id > 0) body.recruitment_id = id;
      }
      const ok = await confirmDecision(label, "The decision is recorded with your name and reason. It does not publish anything.", typed);
      if (!ok) return;
      const r = await request("POST", `${API}/${view.reviewId}/decision`, body);
      if (!r.ok) {
        ctx.message(r.body.message || `Decision failed (${r.status})`, "error");
        if (r.status === 409 && r.body.code === "review_state_stale") ctx.reload();
        return;
      }
      const d = r.body.decision || {};
      ctx.message(d.idempotent ? "This decision was already applied; nothing changed." : "Decision applied.", "success");
      ctx.applied(r.body.data);
    };
    const buttons = allowed.actions.map((a) => {
      const typed = a.action === "approve_new" ? "NEW" : null;
      const btn = h("button", {
        className: `header-action-btn${a.action === "accept_match" ? " header-action-btn--primary" : a.action === "reject" || a.action === "mark_duplicate" ? " header-action-btn--danger" : a.action === "needs_review" ? " header-action-btn--ghost" : ""}`,
        text: a.label,
        attrs: { type: "button", title: (a.warnings || []).join(" · ") || null },
        disabled: Boolean(a.blocked),
        on: { click: run(a.action, a.label, typed) }
      });
      return h("div", { className: "rd-action" }, btn, (a.warnings || []).length ? h("span", { className: "rd-muted", text: a.warnings.join(" · ") }) : null);
    });
    return h(
      "div",
      null,
      h("label", { className: "rd-field" }, h("span", { text: "Recruitment # (for “choose” / “duplicate of”)" }), target),
      h("label", { className: "rd-field" }, h("span", { text: "Reason" }), reason),
      h("label", { className: "rd-check" }, ack, "I have checked the conflicts / possible duplicates listed above"),
      h("div", { className: "rd-actions" }, buttons)
    );
  }

  function renderHistory(view) {
    if (!view.history || !view.history.length) return null;
    return h(
      "div",
      null,
      h("h4", { text: "Decision history" }),
      h("ul", { className: "rd-list" }, view.history.map((x) => h("li", { text: `${new Date(x.at).toLocaleString()} · ${x.by} · ${x.action.replace(/_/g, " ")}${x.recruitmentId ? ` → #${x.recruitmentId}` : ""}${x.reason ? ` — ${x.reason}` : ""}` })))
    );
  }

  /**
   * @param {HTMLElement} container
   * @param {object} item review detail
   * @param {{ onApplied?: (detail: object) => void }} opts
   * @returns {boolean} whether the panel is shown
   */
  function render(container, item, opts = {}) {
    if (!container || !item || !item.id) return false;
    const msg = h("p", { className: "rd-message", attrs: { role: "status", hidden: true } });
    const body = h("div", null, h("p", { className: "rd-muted", text: "Loading matching details…" }));
    container.replaceChildren(msg, body);
    const ctx = {
      pickedId: null,
      targetInput: null,
      message(text, kind) {
        msg.hidden = !text;
        msg.className = `rd-message rd-message--${kind || "info"}`;
        msg.textContent = text || "";
      },
      pick(id) {
        ctx.pickedId = id;
        if (ctx.targetInput) {
          ctx.targetInput.value = String(id);
          ctx.targetInput.focus();
        }
      },
      reload(compareWith) {
        load(compareWith || ctx.compareWith || null);
      },
      applied(detail) {
        if (typeof opts.onApplied === "function") opts.onApplied(detail);
        else load();
      }
    };
    async function load(compareWith) {
      ctx.compareWith = compareWith || null;
      const r = await request("GET", `${API}/${item.id}/decision${compareWith ? `?compare_with=${encodeURIComponent(compareWith)}` : ""}`);
      if (!r.ok) {
        body.replaceChildren(h("p", { className: "rd-alert", text: r.body.message || "Matching details could not be loaded." }));
        return;
      }
      const view = r.body.data;
      body.replaceChildren(
        h(
          "div",
          { className: "rd-decision" },
          h("strong", { text: "Proposed: " }),
          pill(DECISION_LABEL[view.identity.proposedDecision] || view.identity.proposedDecision, view.identity.proposedDecision === "existing" ? "ok" : "warn"),
          view.identity.proposedRecruitmentId ? h("span", { text: ` recruitment #${view.identity.proposedRecruitmentId}` }) : null,
          view.boundRecruitmentId ? h("span", { className: "rd-muted", text: ` · currently linked to #${view.boundRecruitmentId}` }) : null
        ),
        h("ul", { className: "rd-list" }, (view.identity.reasons || []).map((x) => h("li", { text: x }))),
        view.duplicate && view.duplicate.isDuplicate ? h("p", { className: "rd-alert", text: view.duplicate.reason }) : null,
        view.duplicateCheck && !view.duplicateCheck.ok ? h("p", { className: "rd-alert", text: `Duplicate check unavailable: ${view.duplicateCheck.error}` }) : null,
        h("h4", { text: "New document identity" }),
        renderIncoming(view),
        h("h4", { text: "Stage" }),
        renderStage(view),
        renderChecks(view),
        h("h4", { text: "Candidate recruitments" }),
        renderCandidates(view, ctx),
        h("h4", { text: "Old vs new facts" }),
        renderFacts(view),
        h("h4", { text: "Decision" }),
        renderActions(view, ctx),
        renderHistory(view)
      );
    }
    load();
    return true;
  }

  window.SSIReviewDecision = { render };
})();
