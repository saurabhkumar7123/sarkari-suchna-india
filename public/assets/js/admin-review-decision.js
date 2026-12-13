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

  async function confirmDecision(title, details) {
    const ui = window.AdminUI || {};
    if (typeof ui.simpleConfirm === "function") {
      return Boolean(await ui.simpleConfirm({ title, details, confirmLabel: "Apply decision", variant: "danger" }));
    }
    return window.confirm(`${title}\n\n${details}`);
  }

  function valueText(v) {
    if (v == null || v === "") return "—";
    return String(v);
  }

  /** Open one draft in the Generator. preview opens the full Combined Preview; never the draft list. */
  function generatorDraftHref(draftId, recruitmentId, preview) {
    const id = Number(draftId);
    if (!Number.isInteger(id) || id <= 0) return "/generator";
    const params = new URLSearchParams();
    params.set("draftId", String(id));
    const rid = Number(recruitmentId);
    if (Number.isInteger(rid) && rid > 0) params.set("recruitmentId", String(rid));
    if (preview) params.set("preview", "combined");
    return `/generator?${params.toString()}`;
  }

  function renderIncoming(view) {
    const v = view.incoming.values || {};
    const rows = [
      ["Organization", "organization"],
      ["Exam", "exam_name"],
      ["Post", "post_name"],
      ["Advertisement no.", "advertisement_no"],
      ["Year", "recruitment_year"]
    ].map(([label, k]) => h("div", null, h("dt", { text: label }), h("dd", { text: valueText(v[k]) })));
    return h("dl", { className: "rd-grid" }, rows);
  }

  function renderFacts(view) {
    const f = view.facts || {};
    if (!f.available) return h("p", { className: f.critical ? "rd-alert" : "rd-muted", text: "A safe comparison is not available yet. Review the source details before deciding." });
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
              h("td", { text: `${STATUS_LABEL[r.status] || "Needs review"}${r.requiresHumanApproval ? " · needs approval" : ""}` }),
              h("td", { text: r.evidence ? `${r.page ? `p${r.page}: ` : ""}${r.evidence}` : "—" })
            )
          )
        )
      )
    );
  }

  function renderStage(view) {
    const s = view.stage || {};
    const label = { detected: "Stage identified", ambiguous: "Stage needs review", insufficient: "Stage needs review" }[s.status] || "Stage needs review";
    const stage = s.detectedStage ? String(s.detectedStage).replace(/_/g, " ") : "";
    return h("p", { className: "rd-muted", text: stage && s.status === "detected" ? `${label}: ${stage}` : label });
  }

  function renderChecks(view) {
    const list = view.criticalChecks || [];
    if (!list.some((check) => !check.resolved)) return null;
    return h("p", { className: "rd-alert", text: "One or more required checks need attention before this decision can continue." });
  }

  function availableAction(view, name) {
    return ((view.allowed && view.allowed.actions) || []).find((a) => a.action === name) || null;
  }


  function humanActionWarning(warnings) {
    const text = (warnings || []).join(" ").toLowerCase();
    if (text.includes("duplicate check")) return "Possible duplicates could not be checked. Keep this item under review.";
    if (text.includes("may be the same")) return "Review the possible matches before confirming a new Recruitment.";
    if (text.includes("verified document content")) return "Verified notice content is not available yet.";
    if (text.includes("later-stage")) return "This appears to be a later-stage notice; confirm the existing Recruitment.";
    if (text.includes("already linked")) return "This review is already linked to a Recruitment.";
    if ((warnings || []).length) return "Review the notice details before continuing.";
    return "";
  }

  function decisionErrorMessage(result) {
    const code = result && result.body && result.body.code;
    if (code === "review_state_stale") return "This review changed while you were working. The latest details are being loaded.";
    if (code === "duplicate_check_unavailable") return "Possible duplicates could not be checked. Keep this item under review and try again later.";
    if (code === "decision_reason_required") return "Please enter the required reason before confirming.";
    if (code === "original_update_required") return "Enter the original update id before marking this as a duplicate.";
    if (code === "original_update_not_found") return "That original update was not found. Nothing was marked duplicate.";
    if (code === "duplicate_of_self") return "An update cannot be marked as a duplicate of itself.";
    return "We could not apply this decision. Refresh the review and try again.";
  }

  function reasonField(placeholder) {
    return h("textarea", { attrs: { rows: "2", maxlength: "500", placeholder } });
  }

  function acknowledgementField(text) {
    const checkbox = h("input", { attrs: { type: "checkbox" } });
    return { checkbox, node: h("label", { className: "rd-check" }, checkbox, text) };
  }

  function renderActionButton(view, ctx, action, label, options = {}) {
    const allowed = availableAction(view, action);
    const button = h("button", {
      className: `header-action-btn${options.danger ? " header-action-btn--danger" : options.ghost ? " header-action-btn--ghost" : ""}`,
      text: label,
      attrs: { type: "button" },
      disabled: Boolean(options.disabled || (allowed && allowed.blocked)),
      on: {
        click: async () => {
        const reasonText = options.reason ? String(options.reason.value || "").trim() : "";
        if ((action === "mark_duplicate" || action === "reject") && reasonText.length < 10) {
          return ctx.message("Enter a reason of at least 10 characters.", "error");
        }
        if (options.acknowledgement && options.acknowledgement.checked && reasonText.length < 20) {
          return ctx.message("When acknowledging a possible match or conflict, enter a reason of at least 20 characters.", "error");
        }
          const body = {
            action,
            state_token: view.stateToken,
            confirm: true,
          reason: reasonText,
            acknowledge_conflicts: Boolean(options.acknowledgement && options.acknowledgement.checked)
          };
          if (options.recruitmentId) body.recruitment_id = Number(options.recruitmentId);
          if (action === "mark_duplicate") {
            const originalUpdateId = Number(options.duplicateOfUpdateId);
            if (!Number.isInteger(originalUpdateId) || originalUpdateId <= 0) {
              return ctx.message("Enter the original update id.", "error");
            }
            body.duplicate_of_update_id = originalUpdateId;
          }
          const confirmed = await confirmDecision(label, options.confirmDetails || "This decision is recorded for the review item. It does not publish anything.");
          if (!confirmed) return;
          const result = await request("POST", `${API}/${view.reviewId}/decision`, body);
          if (!result.ok) {
            ctx.message(decisionErrorMessage(result), "error");
            if (result.status === 409 && result.body.code === "review_state_stale") ctx.reload();
            return;
          }
          const decision = result.body.decision || {};
          ctx.message(decision.idempotent ? "This decision was already applied; nothing changed." : "Decision applied.", "success");
          ctx.applied(result.body.data);
        }
      }
    });
    const warning = humanActionWarning(allowed && allowed.warnings);
    return h("div", { className: "rd-action" }, button, warning ? h("span", { className: "rd-muted", text: warning }) : null);
  }

  function renderCandidates(view, ctx) {
    const list = view.identity.candidates || [];
    if (!list.length) return h("p", { className: "rd-muted", text: "No candidate was found. Search by Recruitment ID to confirm a known existing Recruitment." });
    return h(
      "div",
      null,
      list.map((candidate) =>
        h(
          "details",
          { className: "rd-cand", attrs: { open: candidate.recruitmentId === ctx.pickedId || candidate === list[0] ? true : null } },
          h(
            "summary",
            null,
            h("strong", { text: `#${candidate.recruitmentId} ${candidate.title || ""}` }),
            " ",
            pill(OUTCOME_LABEL[candidate.outcome] || "Needs review", candidate.outcome === "strong" ? "ok" : candidate.outcome === "different" || candidate.outcome === "weak" ? "muted" : "warn")
          ),
          h(
            "div",
            { className: "rd-row" },
            h("button", {
              className: "header-action-btn header-action-btn--ghost",
              text: ctx.pickedId === candidate.recruitmentId ? "Selected for comparison" : "Select this Recruitment",
              attrs: { type: "button" },
              on: { click: () => { ctx.pickedId = candidate.recruitmentId; ctx.reload(candidate.recruitmentId); } }
            })
          )
        )
      )
    );
  }

  function renderUpdateProposal(view, ctx) {
    const proposal = view.updateProposal;
    const noChange = availableAction(view, "no_material_change");
    const children = [
      h("p", { className: "rd-decision" }, h("strong", { text: "Update Proposal" }), ` for Recruitment #${proposal.recruitmentId} · uses existing Draft #${proposal.permanentDraftId}`),
      h("p", { className: "rd-muted", text: "No additional permanent Draft was created. Review the old/new facts and Combined Preview before deciding." }),
      h("h4", { text: "Old vs new comparison" }),
      renderFacts(proposal.comparison)
    ];
    const previewText = proposal.combinedPreview && typeof proposal.combinedPreview.text === "string" ? proposal.combinedPreview.text.trim() : "";
    const previewNode = h("pre", { className: "rd-preview", text: previewText || "A content preview is not available yet. No content was published." });
    if (ctx.previewContainer && ctx.previewBody) {
      ctx.previewBody.replaceChildren(previewNode);
      ctx.previewContainer.hidden = false;
    } else {
      children.push(h("h4", { text: "Content Preview" }), previewNode);
    }
    if (noChange) {
      const reason = reasonField("Optional note for this no-material-change outcome");
      children.push(
        h("label", { className: "rd-field" }, h("span", { text: "Reviewer note" }), reason),
        renderActionButton(view, ctx, "no_material_change", "Confirm No Material Change", {
          reason,
          recruitmentId: proposal.recruitmentId,
          ghost: true
        })
      );
    }
    children.push(
      h("a", {
        className: "header-action-btn header-action-btn--ghost",
        text: `Open existing Draft #${proposal.permanentDraftId}`,
        attrs: { href: generatorDraftHref(proposal.permanentDraftId, proposal.recruitmentId, true) }
      })
    );
    return h("section", { className: "rd-proposal" }, children);
  }

  function savedDecisionBanner(view) {
    const status = String(view.status || "");
    const decision = String(view.decision || "");
    if (status === "new_recruitment_required" || decision === "new_required") {
      return h("p", { className: "rd-alert", text: "Saved decision: New Recruitment Required. No Recruitment or Draft was created." });
    }
    if (status === "duplicate" || decision === "duplicate") {
      const originalId = Number(view.duplicateOfUpdateId);
      const text = originalId > 0
        ? `Saved decision: Duplicate of original update #${originalId}. This is not Rejected.`
        : "Saved decision: Duplicate. This is not Rejected.";
      const banner = h("p", { className: "rd-alert", text });
      if (originalId > 0) {
        banner.appendChild(document.createTextNode(" "));
        banner.appendChild(h("a", {
          text: `Open original update #${originalId}`,
          attrs: { href: `/admin/recruitment-review-queue?update_id=${encodeURIComponent(String(originalId))}` }
        }));
      }
      return banner;
    }
    if (decision === "no_material_change") {
      return h("p", { className: "rd-alert", text: "Saved decision: No Material Change. No Recruitment or Draft was created." });
    }
    if (decision === "link_existing") {
      return h("p", {
        className: "rd-decision",
        text: `Saved decision: linked to existing Recruitment #${view.boundRecruitmentId || "—"}. No new Recruitment or Draft was created.`
      });
    }
    if (status === "under_review" || decision === "defer") {
      return h("p", { className: "rd-alert", text: "Saved decision: Under Review. This is deferred, and it is not Ignore." });
    }
    if (status === "rejected" || decision === "reject") {
      return h("p", { className: "rd-alert", text: "Saved decision: Rejected." });
    }
    return null;
  }

  function renderBranch(view, ctx) {
    const rootActions = (view.allowed && view.allowed.actions) || [];
    if (view.reviewOutcome === "no_material_change" || view.decision === "no_material_change") {
      return h("p", { className: "rd-alert", text: "No Material Change — review complete. No Recruitment or Draft was created." });
    }
    if (view.updateProposal) return renderUpdateProposal(view, ctx);
    if (ctx.branch === "yes") {
      const selected = Number(ctx.pickedId || view.facts.recruitmentId || 0);
      const reason = reasonField("Reason (required only when overriding an identity conflict)");
      const ack = acknowledgementField("I confirmed this Recruitment despite the listed identity conflict");
      const children = [
        h("button", { className: "rd-back", text: "← Back to decision", attrs: { type: "button" }, on: { click: () => { ctx.branch = null; ctx.render(); } } }),
        h("h4", { text: "Select / confirm the existing Recruitment" }),
        renderCandidates(view, ctx),
        h("label", { className: "rd-field" },
          h("span", { text: "Or enter an existing Recruitment ID" }),
          h("input", {
            attrs: { type: "number", min: "1", step: "1", placeholder: "Recruitment ID" },
            value: ctx.pickedId || ""
          })
        )
      ];
      const idInput = children[children.length - 1].querySelector("input");
      if (idInput) {
        idInput.addEventListener("change", () => {
          const id = Number(idInput.value);
          if (id > 0) {
            ctx.pickedId = id;
            ctx.reload(id);
          }
        });
      }
      if (selected) {
        children.push(h("h4", { text: "Old vs new facts" }), renderFacts(view.facts));
        children.push(h("label", { className: "rd-field" }, h("span", { text: "Reason for any conflict override" }), reason));
        children.push(ack.node);
        children.push(renderActionButton(view, ctx, "choose_match", `Link existing Recruitment #${selected}`, {
          reason,
          acknowledgement: ack.checkbox,
          recruitmentId: selected,
          disabled: !availableAction(view, "choose_match")
        }));
      }
      return h("div", null, children);
    }

    if (ctx.branch === "no") {
      const allowed = availableAction(view, "approve_new");
      const reason = reasonField("Reason (required when possible duplicates are acknowledged)");
      const ack = acknowledgementField("I checked the existing matches and confirm this is a new Recruitment");
      return h(
        "div",
        null,
        h("button", { className: "rd-back", text: "← Back to decision", attrs: { type: "button" }, on: { click: () => { ctx.branch = null; ctx.render(); } } }),
        h("h4", { text: "New Recruitment Required" }),
        h("p", { className: "rd-muted", text: "This marks New Recruitment Required. It does not create a Recruitment or a Draft, and it does not publish." }),
        view.duplicateCheck && !view.duplicateCheck.ok
          ? h("p", { className: "rd-alert", text: "Possible duplicates could not be checked. New Recruitment confirmation is unavailable; keep this item under review." })
          : null,
        h("label", { className: "rd-field" }, h("span", { text: "Approval reason" }), reason),
        ack.node,
        renderActionButton(view, ctx, "approve_new", "Mark New Recruitment Required", {
          reason,
          acknowledgement: ack.checkbox,
          disabled: !allowed || Boolean(allowed.blocked) || !view.duplicateCheck || !view.duplicateCheck.ok,
          confirmDetails: "This records New Recruitment Required. It does not create a Recruitment or a Draft, and it does not publish."
        }),
      );
    }

    if (ctx.branch === "duplicate" || ctx.branch === "reject") {
      const duplicate = ctx.branch === "duplicate";
      const action = duplicate ? "mark_duplicate" : "reject";
      const reason = reasonField(duplicate ? "Why is this document a duplicate? (required)" : "Reason for rejection (required)");
      const children = [
        h("button", { className: "rd-back", text: "← Back to decision", attrs: { type: "button" }, on: { click: () => { ctx.branch = null; ctx.render(); } } }),
        h("h4", { text: duplicate ? "Mark as Duplicate" : "Reject document" }),
        h("label", { className: "rd-field" }, h("span", { text: duplicate ? "Duplicate reason" : "Reject reason" }), reason)
      ];
      if (duplicate) {
        const target = h("input", { attrs: { type: "number", min: "1", step: "1", placeholder: "Original update ID" } });
        children.push(h("label", { className: "rd-field" }, h("span", { text: "Original update" }), target));
        children.push(renderActionButton(view, ctx, action, "Confirm Duplicate", {
          danger: true,
          reason,
          get duplicateOfUpdateId() { return target.value; }
        }));
      } else {
        children.push(renderActionButton(view, ctx, action, "Confirm Rejection", { danger: true, reason }));
      }
      return h("div", null, children);
    }

    return h(
      "div",
      null,
      h("p", { className: "rd-muted", text: "Choose the next decision. Nothing on this screen creates a Recruitment or a Draft, and nothing is published." }),
      h("div", { className: "rd-actions" },
        h("button", { className: "header-action-btn", text: "YES — Existing Recruitment", attrs: { type: "button" }, on: { click: () => { ctx.branch = "yes"; ctx.pickedId = view.identity.proposedRecruitmentId || null; ctx.reload(ctx.pickedId); } } }),
        h("button", {
          className: "header-action-btn",
          text: "NO — New Recruitment",
          attrs: { type: "button" },
          on: { click: () => { ctx.branch = "no"; ctx.render(); } }
        }),
        renderActionButton(view, ctx, "needs_review", "UNSURE — Keep Under Review", { ghost: true }),
        h("button", { className: "header-action-btn header-action-btn--danger", text: "Duplicate", attrs: { type: "button" }, on: { click: () => { ctx.branch = "duplicate"; ctx.render(); } } }),
        h("button", { className: "header-action-btn header-action-btn--danger", text: "Reject", attrs: { type: "button" }, on: { click: () => { ctx.branch = "reject"; ctx.render(); } } })
      ),
      rootActions.length === 0 && view.allowed
        ? h("p", { className: "rd-alert", text: "This review is complete or requires another workflow step." })
        : null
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
      previewContainer: opts.previewContainer || null,
      previewBody: opts.previewBody || null,
      detailsContainer: opts.detailsContainer || null,
      historyContainer: opts.historyContainer || null,
      pickedId: null,
      branch: null,
      view: null,
      message(text, kind) {
        msg.hidden = !text;
        msg.className = `rd-message rd-message--${kind || "info"}`;
        msg.textContent = text || "";
      },
      reload(compareWith) {
        load(compareWith || ctx.compareWith || null);
      },
      render() {
        if (!ctx.view) return;
        const view = ctx.view;
        if (ctx.previewBody) ctx.previewBody.replaceChildren();
        if (ctx.previewContainer) ctx.previewContainer.hidden = true;
        if (ctx.detailsContainer) {
          const details = [h("h4", { text: "Detected information" }), renderIncoming(view), h("h4", { text: "Decision checks" }), renderStage(view)];
          const checks = renderChecks(view);
          if (checks) details.push(checks);
          ctx.detailsContainer.replaceChildren(...details);
        }
        if (ctx.historyContainer) {
          const history = renderHistory(view);
          ctx.historyContainer.replaceChildren(...(history ? [history] : []));
        }
        const content = [
          h("div", { className: "rd-decision" }, h("strong", { text: "Suggestion: " }), pill(DECISION_LABEL[view.identity.proposedDecision] || "Needs human review", view.identity.proposedDecision === "existing" ? "ok" : "warn"), view.identity.proposedRecruitmentId ? h("span", { text: ` recruitment #${view.identity.proposedRecruitmentId}` }) : null, view.boundRecruitmentId ? h("span", { className: "rd-muted", text: ` · linked to #${view.boundRecruitmentId}` }) : null),
          savedDecisionBanner(view),
          view.duplicate && view.duplicate.isDuplicate ? h("p", { className: "rd-alert", text: "This notice may be a duplicate. Review the existing Recruitment before continuing." }) : null,
          renderBranch(view, ctx)
        ];
        if (!ctx.historyContainer) content.push(renderHistory(view));
        body.replaceChildren(...content);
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
        body.replaceChildren(h("p", { className: "rd-alert", text: "Matching details could not be loaded. Refresh and try again." }));
        if (ctx.previewBody) ctx.previewBody.replaceChildren();
        if (ctx.previewContainer) ctx.previewContainer.hidden = true;
        if (ctx.detailsContainer) ctx.detailsContainer.replaceChildren();
        if (ctx.historyContainer) ctx.historyContainer.replaceChildren();
        return;
      }
      ctx.view = r.body.data;
      ctx.render();
    }
    load();
    return true;
  }

  window.SSIReviewDecision = { render };
})();
