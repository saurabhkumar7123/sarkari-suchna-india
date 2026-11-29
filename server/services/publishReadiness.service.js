"use strict";

/**
 * Read-only Manual Publish readiness of a saved Generator draft.
 *
 * Runs the draft-level guards that Manual Publish (POST /api/admin/pages → generatePage) runs, on
 * the SAVED draft, and reports each result. It never writes, binds, resolves, records an override
 * or publishes. It is not authoritative: Manual Publish re-runs every check on the submitted
 * content under row locks and is the only place a page is written. Checks that depend on the
 * publish request itself (editor text, form fields, target page, slug) are listed as not checked,
 * so a draft is never reported "ready" on the strength of a check that did not run.
 */

const STATES = Object.freeze({
  PASS: "pass",
  BLOCKED: "blocked",
  NEEDS_HUMAN: "needs_human",
  NOT_CHECKED: "not_checked",
  NOT_APPLICABLE: "not_applicable"
});

const OVERALL = Object.freeze({
  BLOCKED: "blocked",
  NEEDS_HUMAN_REVIEW: "needs_human_review",
  NOT_CHECKED: "not_checked",
  READY_BY_CHECKED_GATES: "ready_by_checked_gates"
});

const OVERALL_LABELS = Object.freeze({
  [OVERALL.BLOCKED]: "Blocked — Manual Publish will refuse this draft until the items below are fixed.",
  [OVERALL.NEEDS_HUMAN_REVIEW]: "Needs a human decision before Manual Publish.",
  [OVERALL.NOT_CHECKED]: "Some checks could not run. Readiness is unknown — try again.",
  [OVERALL.READY_BY_CHECKED_GATES]:
    "The checks that ran have passed. Manual Publish still runs every check again on the content you submit."
});

/** Parts of the Manual Publish gate chain that depend on the publish request; never evaluated here. */
const NOT_CHECKED_AT_READINESS = Object.freeze([
  Object.freeze({
    id: "editor_content",
    label: "Unsaved editor text and form fields",
    detail: "Readiness reads the saved draft. Manual Publish checks the text and fields you submit."
  }),
  Object.freeze({
    id: "target_page",
    label: "Target page, slug and page ownership",
    detail: "Checked by Manual Publish against the page you open (UPDATE) or the new slug (CREATE)."
  }),
  Object.freeze({
    id: "locked_recheck",
    label: "Re-checks under the draft lock",
    detail: "Manual Publish re-reads the draft, its Review Center state and the recruitment event inside the publish transaction."
  }),
  Object.freeze({
    id: "page_build",
    label: "Title, content length and page build",
    detail: "Validated when the page is generated."
  })
]);

const APPROVAL_POLICY_NOTE =
  "Approve does not publish. Manual Publish requires an Approved review only for content detected by monitoring (a review item linked to a detected change); other drafts do not need Approve. Rejected, Frozen and Needs Matching review items always block Manual Publish.";

function httpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function defaultDeps() {
  const generatorDraftService = require("./generatorDraft.service");
  const recruitmentReviewService = require("./recruitmentReview.service");
  const recruitmentEventService = require("./recruitmentEvent.service");
  const { evaluateDraftForPublish } = require("../lib/recruitment/publishDraftGuard");
  const { evaluateDraftReviewState, approvalRequiredFor } = require("../lib/recruitment/publishReviewGuard");
  const { resolvePublishLifecycle } = require("../lib/recruitment/publishLifecycleGuard");
  const { evaluateSamePagePublishGuard } = require("../lib/recruitment/canonicalPublicPage");
  const { isLifecycleUpdateEvent } = require("../lib/recruitment/lifecycleAtomicPublish");
  return {
    getDraftById: (id) => generatorDraftService.getDraftById(id),
    listReviewItemsForDraft: (id) => recruitmentReviewService.listReviewItemsForDraft(id),
    evaluateDraftForPublish,
    evaluateDraftReviewState,
    approvalRequiredFor,
    resolvePublishLifecycle,
    lifecycleDeps: {
      getRecruitmentEvent: (id) => recruitmentEventService.getRecruitmentEvent(id),
      listRecruitmentEvents: (query) => recruitmentEventService.listRecruitmentEvents(query)
    },
    resolveCanonicalPublicPage: (rid) => require("./recruitmentPageLink.service").resolveCanonicalPublicPage(rid),
    evaluateSamePagePublishGuard,
    isLifecycleUpdateEvent,
    buildPublishPreview: (id) => require("./dateConflictResolution.service").buildPublishPreview(id),
    evaluateRejectedContentForPublish: (input) =>
      require("./rejectedContentGate.service").evaluateRejectedContentForPublish(input),
    // The same functions Manual Publish runs (generator.controller / recruitmentPublishTransaction).
    evaluateWorkspaceForPublish: (input) => require("./recruitmentPublishTransaction.service").evaluateWorkspaceForPublish(input),
    evaluateDraftStageCompatibility: (payload, eventType) =>
      require("../lib/recruitment/stageCompatibility").evaluateDraftStageCompatibility(payload, eventType),
    evaluateStageContent: (input) => require("../lib/recruitment/stageContentValidation").evaluateStageContent(input)
  };
}

function sha256(text) {
  return require("crypto").createHash("sha256").update(String(text == null ? "" : text), "utf8").digest("hex");
}

function savedBodyText(draftRow) {
  const p = draftRow && draftRow.payload && typeof draftRow.payload === "object" ? draftRow.payload : {};
  return String(p.data ?? p.content ?? p.text ?? "");
}

function check(id, label, state, message, extra = {}) {
  return { id, label, state, message, ...extra };
}

function skipped(id, label, reason) {
  return check(id, label, STATES.NOT_CHECKED, reason);
}

function overallOf(checks) {
  const states = new Set(checks.map((c) => c.state));
  if (states.has(STATES.BLOCKED)) return OVERALL.BLOCKED;
  if (states.has(STATES.NEEDS_HUMAN)) return OVERALL.NEEDS_HUMAN_REVIEW;
  if (states.has(STATES.NOT_CHECKED)) return OVERALL.NOT_CHECKED;
  return OVERALL.READY_BY_CHECKED_GATES;
}

const REVIEW_NEEDS_HUMAN_CODES = new Set(["review_item_frozen", "review_item_needs_matching", "review_item_not_approved"]);

/**
 * @param {number|string} draftId
 * @param {object} [deps] injected guard functions (tests)
 */
async function evaluatePublishReadiness(draftId, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  const id = parseInt(String(draftId), 10);
  if (!Number.isInteger(id) || id <= 0 || String(id) !== String(draftId).trim()) {
    throw httpError(400, "invalid_draft_id", "Invalid draft id");
  }

  let draftRow;
  try {
    draftRow = await d.getDraftById(id);
  } catch (err) {
    if (err && err.statusCode === 404) draftRow = null;
    else throw httpError(503, "draft_load_failed", "The draft could not be loaded. Readiness was not checked.");
  }
  if (!draftRow) throw httpError(404, "draft_not_found", "Draft not found");

  const checks = [];
  const savedText = savedBodyText(draftRow);

  const draftCheck = d.evaluateDraftForPublish({ draftRow, draftId: id, publishText: savedText });
  checks.push(
    draftCheck.ok
      ? check("draft", "Draft checks", STATES.PASS, "Open draft, Template Builder fields, stage update dates, template placeholders and recruitment association passed.")
      : check(
          "draft",
          "Draft checks",
          STATES.BLOCKED,
          draftCheck.code === "template_validation_blocks_publish" && Array.isArray(draftCheck.blocks) && draftCheck.blocks.length
            ? `${draftCheck.blocks.length} Template Builder check${draftCheck.blocks.length === 1 ? "" : "s"} still open.`
            : draftCheck.message,
          {
            code: draftCheck.code,
            ...(draftCheck.templateBuilderHref ? { href: draftCheck.templateBuilderHref } : {}),
            ...(Array.isArray(draftCheck.blocks)
              ? {
                  blocks: draftCheck.blocks.map((b) => ({
                    message: b && b.message ? b.message : String(b),
                    ...(b && b.code ? { code: b.code } : {}),
                    ...(b && b.field ? { field: b.field } : {})
                  }))
                }
              : {})
          }
        )
  );

  let reviewRows = null;
  const reviewCheck = await d.evaluateDraftReviewState(id, {
    loadItems: async (x) => {
      reviewRows = await d.listReviewItemsForDraft(x);
      return reviewRows;
    }
  });
  if (reviewCheck.ok) {
    checks.push(
      check(
        "review",
        "Review Center state",
        STATES.PASS,
        "No linked review item is Rejected, Frozen, waiting for a recruitment match, or monitoring content without an Approve decision."
      )
    );
  } else if (reviewCheck.code === "review_state_unavailable") {
    checks.push(check("review", "Review Center state", STATES.NOT_CHECKED, "The Review Center state could not be read. Manual Publish refuses while it cannot be read.", { code: reviewCheck.code }));
  } else {
    checks.push(
      check("review", "Review Center state", REVIEW_NEEDS_HUMAN_CODES.has(reviewCheck.code) ? STATES.NEEDS_HUMAN : STATES.BLOCKED, reviewCheck.message, {
        code: reviewCheck.code,
        reviewIds: reviewCheck.reviewIds || []
      })
    );
  }

  let lifecycle = null;
  if (!draftCheck.ok) {
    checks.push(skipped("lifecycle", "Recruitment stage", "Not checked — fix the draft checks first."));
  } else {
    try {
      lifecycle = await d.resolvePublishLifecycle(
        {
          recruitmentId: draftCheck.recruitmentId,
          recruitmentEventId: draftCheck.recruitmentEventId,
          requestEventType: undefined,
          draftEventTypeHint: draftCheck.eventTypeHint || null
        },
        d.lifecycleDeps
      );
      checks.push(
        lifecycle.ok
          ? check("lifecycle", "Recruitment stage", STATES.PASS, lifecycle.stageNote || (lifecycle.eventType ? `Bound stage: ${lifecycle.eventType.replace(/_/g, " ")}.` : "No bound recruitment event."))
          : check("lifecycle", "Recruitment stage", STATES.BLOCKED, lifecycle.message, { code: lifecycle.code })
      );
    } catch {
      lifecycle = null;
      checks.push(check("lifecycle", "Recruitment stage", STATES.NOT_CHECKED, "The recruitment's lifecycle state could not be read. Manual Publish refuses while it cannot be read."));
    }
  }

  const recruitmentId = draftCheck.ok ? draftCheck.recruitmentId : null;
  const recruitmentEventId = draftCheck.ok ? draftCheck.recruitmentEventId : null;

  // Recruitment update workspace: the check Manual Publish runs before its transaction.
  let workspace = null;
  if (!draftCheck.ok) {
    checks.push(skipped("update_workspace", "Recruitment update (workspace)", "Not checked — fix the draft checks first."));
  } else if (recruitmentId == null) {
    checks.push(check("update_workspace", "Recruitment update (workspace)", STATES.NOT_APPLICABLE, "Not bound to a recruitment — no recruitment update workspace is needed."));
  } else {
    try {
      const ws = await d.evaluateWorkspaceForPublish({ draftId: id, recruitmentId, recruitmentEventId });
      if (ws && ws.ok && ws.workspace) {
        workspace = ws.workspace;
        checks.push(
          check(
            "update_workspace",
            "Recruitment update (workspace)",
            STATES.PASS,
            `Update #${workspace.id} (${workspace.mode === "combined" ? "full page" : "merged at publish"}, ${String(workspace.status).replace(/_/g, " ")}) is open and belongs to this draft, recruitment #${recruitmentId} and stage event #${recruitmentEventId}.`,
            { workspaceId: workspace.id }
          )
        );
      } else {
        checks.push(
          check("update_workspace", "Recruitment update (workspace)", STATES.BLOCKED, (ws && ws.message) || "This draft is not a recruitment update.", {
            code: (ws && ws.code) || "update_workspace_required",
            ...(ws && ws.pendingUpdate ? { pendingUpdate: ws.pendingUpdate } : {})
          })
        );
      }
    } catch {
      checks.push(check("update_workspace", "Recruitment update (workspace)", STATES.NOT_CHECKED, "The recruitment's pending-update state could not be read. Manual Publish refuses while it cannot be read."));
    }
  }

  // Stage event: present, pending, of the workspace's stage, and compatible with the draft's template / document.
  let stageEventType = lifecycle && lifecycle.ok ? lifecycle.eventType : null;
  if (!draftCheck.ok || recruitmentId == null) {
    checks.push(check("stage_event", "Stage event and stage compatibility", draftCheck.ok ? STATES.NOT_APPLICABLE : STATES.NOT_CHECKED, draftCheck.ok ? "Not bound to a recruitment." : "Not checked — fix the draft checks first."));
  } else if (recruitmentEventId == null) {
    checks.push(
      check(
        "stage_event",
        "Stage event and stage compatibility",
        STATES.BLOCKED,
        `Bound to recruitment #${recruitmentId} but to no stage event. Attach a stage event in the Generator (Linked recruitment update → Attach stage event) or in Recruitment Detail → Stage Update.`,
        { code: "recruitment_event_required" }
      )
    );
  } else {
    try {
      const ev = d.lifecycleDeps && typeof d.lifecycleDeps.getRecruitmentEvent === "function" ? await d.lifecycleDeps.getRecruitmentEvent(recruitmentEventId) : null;
      const evType = ev && ev.event_type ? String(ev.event_type).toLowerCase() : stageEventType;
      stageEventType = evType || stageEventType;
      const compat = stageEventType ? d.evaluateDraftStageCompatibility(draftRow.payload, stageEventType) : { ok: true };
      const problems = [];
      if (ev && Number(ev.recruitment_id) !== Number(recruitmentId)) problems.push({ code: "recruitment_event_binding_conflict", message: `Event #${recruitmentEventId} belongs to recruitment #${ev.recruitment_id}.` });
      if (ev && String(ev.status).toLowerCase() !== "pending")
        problems.push({
          code: "update_workspace_event_not_pending",
          message: `Stage event #${recruitmentEventId} is ${ev.status}, not pending; a stage becomes active only through its publish. Attach a pending stage event to the draft instead.`
        });
      if (workspace && stageEventType && String(workspace.eventType || "") !== stageEventType)
        problems.push({ code: "update_workspace_event_mismatch", message: `Update #${workspace.id} is a ${String(workspace.eventType).replace(/_/g, " ")} update, but the event is ${stageEventType.replace(/_/g, " ")}.` });
      if (!compat.ok) problems.push({ code: compat.code, message: compat.message });
      checks.push(
        problems.length
          ? check("stage_event", "Stage event and stage compatibility", STATES.BLOCKED, problems.map((p) => p.message).join(" "), { code: problems[0].code, blocks: problems })
          : check("stage_event", "Stage event and stage compatibility", STATES.PASS, `Stage event #${recruitmentEventId}${stageEventType ? ` (${stageEventType.replace(/_/g, " ")})` : ""} is pending and matches the draft.`)
      );
    } catch (err) {
      checks.push(
        err && err.statusCode === 404
          ? check("stage_event", "Stage event and stage compatibility", STATES.BLOCKED, `Stage event #${recruitmentEventId} no longer exists. Attach a pending stage event to the draft again.`, {
              code: "recruitment_event_not_found"
            })
          : check("stage_event", "Stage event and stage compatibility", STATES.NOT_CHECKED, "The stage event could not be read. Manual Publish refuses while it cannot be read.")
      );
    }
  }

  if (!lifecycle || !lifecycle.ok) {
    checks.push(skipped("canonical_page", "One canonical public page", "Not checked — the recruitment stage must pass first."));
  } else if (recruitmentId == null) {
    checks.push(
      d.isLifecycleUpdateEvent(lifecycle.eventType)
        ? check("canonical_page", "One canonical public page", STATES.BLOCKED, "A stage update needs a bound recruitment so its existing page is updated.", { code: "recruitment_required_for_lifecycle_update" })
        : check("canonical_page", "One canonical public page", STATES.NOT_APPLICABLE, "Not bound to a recruitment — Manual Publish creates or edits a page on its own.")
    );
  } else {
    try {
      const resolution = await d.resolveCanonicalPublicPage(recruitmentId);
      const canonicalSlug = resolution && resolution.status === "unique" && resolution.page ? resolution.page.slug : null;
      const guard = d.evaluateSamePagePublishGuard({
        oldSlug: canonicalSlug,
        resolution,
        isLifecycleUpdate: d.isLifecycleUpdateEvent(lifecycle.eventType),
        eventType: lifecycle.eventType
      });
      checks.push(
        guard.allowed
          ? check(
              "canonical_page",
              "One canonical public page",
              STATES.PASS,
              canonicalSlug
                ? `Recruitment page linkage is consistent. Manual Publish must open the canonical page /${String(canonicalSlug).replace(/^\//, "")} (UPDATE).`
                : "Recruitment page linkage is consistent.",
              canonicalSlug ? { canonicalSlug } : {}
            )
          : check("canonical_page", "One canonical public page", STATES.BLOCKED, guard.message, { code: guard.code })
      );
    } catch {
      checks.push(check("canonical_page", "One canonical public page", STATES.NOT_CHECKED, "Recruitment ↔ page linkage could not be read."));
    }
  }

  let preview = null;
  if (String(draftRow.status) !== "draft") {
    checks.push(skipped("dates_links", "Important Dates and Links conflicts", "Not checked — the draft is not open."));
  } else {
    try {
      preview = await d.buildPublishPreview(id);
      if (!preview || preview.applies !== true) {
        checks.push(check("dates_links", "Important Dates and Links conflicts", STATES.NOT_APPLICABLE, "This draft does not update an existing canonical page, so there is nothing to compare."));
      } else {
        const dateOk = Boolean(preview.gate && preview.gate.allowed === true);
        const linkOk = Boolean(preview.linkGate && preview.linkGate.allowed === true);
        checks.push(
          dateOk && linkOk
            ? check("dates_links", "Important Dates and Links conflicts", STATES.PASS, "No open date or link conflict with the published page (saved draft).")
            : check(
                "dates_links",
                "Important Dates and Links conflicts",
                STATES.NEEDS_HUMAN,
                [
                  dateOk ? null : "Important Dates need a reviewer decision in Draft Review → Manual Publish checks.",
                  linkOk ? null : "Important Links need Accept Replacement / Keep Existing in Draft Review → Manual Publish checks."
                ]
                  .filter(Boolean)
                  .join(" "),
                { code: dateOk ? "link_conflict_review_required" : preview.refusalCode || "date_conflict_unresolved" }
              )
        );
      }
    } catch {
      preview = null;
      checks.push(check("dates_links", "Important Dates and Links conflicts", STATES.NOT_CHECKED, "Date and link conflicts could not be analysed."));
    }
  }

  // Empty rows and the stage's mandatory fields: the same function Manual Publish runs on the
  // submitted text and again on the final page text inside its transaction.
  if (!draftCheck.ok || recruitmentId == null) {
    checks.push(check("stage_content", "Stage fields (dates, links, empty rows)", draftCheck.ok ? STATES.NOT_APPLICABLE : STATES.NOT_CHECKED, draftCheck.ok ? "Not bound to a recruitment." : "Not checked — fix the draft checks first."));
  } else {
    try {
      const texts = [{ source: "saved_draft", text: savedText }];
      const finalText = preview && preview.applies === true && typeof preview.combinedText === "string" ? preview.combinedText : null;
      const combinedMode = !workspace || workspace.mode === "combined" || !finalText;
      const drafted = d.evaluateStageContent({ eventType: stageEventType, texts, stageRequired: combinedMode });
      const merged = finalText ? d.evaluateStageContent({ eventType: stageEventType, texts: [{ source: "combined_preview", text: finalText }] }) : { ok: true, blocks: [] };
      const blocks = [...(drafted.blocks || []), ...(merged.blocks || [])].filter(
        (b, i, all) => all.findIndex((x) => x.code === b.code && x.section === b.section && x.label === b.label) === i
      );
      checks.push(
        blocks.length
          ? check("stage_content", "Stage fields (dates, links, empty rows)", STATES.BLOCKED, String((drafted.ok ? merged : drafted).message).replace(/ Nothing was published\.$/, ""), {
              code: (drafted.ok ? merged : drafted).code,
              blocks: blocks.map((b) => ({ code: b.code, message: b.message }))
            })
          : check("stage_content", "Stage fields (dates, links, empty rows)", STATES.PASS, `No empty row or link; the ${stageEventType ? stageEventType.replace(/_/g, " ") : "stage"} fields required for publish are filled (saved draft${finalText ? " and the combined page" : ""}).`)
      );
    } catch {
      checks.push(check("stage_content", "Stage fields (dates, links, empty rows)", STATES.NOT_CHECKED, "The stage fields could not be checked."));
    }
  }

  let rejected;
  try {
    rejected = await d.evaluateRejectedContentForPublish({
      draftRow,
      draftId: id,
      publishText: savedText,
      existingPageText: preview && preview.applies === true ? preview.existingText || null : null
    });
  } catch {
    rejected = { ok: false, code: "rejected_content_check_unavailable" };
  }
  if (rejected.ok) {
    checks.push(check("rejected_content", "Previously rejected content", STATES.PASS, "Does not match content the Review Center rejected."));
  } else if (rejected.code === "rejected_content_check_unavailable") {
    checks.push(check("rejected_content", "Previously rejected content", STATES.NOT_CHECKED, "Rejected review items could not be checked. Manual Publish refuses while they cannot be checked.", { code: rejected.code }));
  } else if (rejected.code === "rejected_content_review_required") {
    checks.push(
      check("rejected_content", "Previously rejected content", STATES.NEEDS_HUMAN, rejected.message, {
        code: rejected.code,
        reviewIds: (rejected.matches || []).map((m) => m.reviewId)
      })
    );
  } else {
    checks.push(check("rejected_content", "Previously rejected content", STATES.BLOCKED, rejected.message, { code: rejected.code }));
  }

  const overall = overallOf(checks);
  return {
    draftId: id,
    evaluatedAt: new Date().toISOString(),
    authoritative: false,
    // A passed readiness never authorizes a publish; Manual Publish re-validates the submitted text.
    publishAuthorization: false,
    savedContentSha256: sha256(savedText),
    draftUpdatedAt: draftRow.updated_at || null,
    overall,
    overallLabel: OVERALL_LABELS[overall],
    checks,
    notChecked: NOT_CHECKED_AT_READINESS,
    approval: {
      requiredByServer: Array.isArray(reviewRows) ? d.approvalRequiredFor(reviewRows) === true : null,
      note: APPROVAL_POLICY_NOTE,
      reviewItems: Array.isArray(reviewRows)
        ? reviewRows.map((r) => ({ id: Number(r.id), status: r.status || null }))
        : null
    }
  };
}

module.exports = {
  STATES,
  OVERALL,
  NOT_CHECKED_AT_READINESS,
  evaluatePublishReadiness
};
