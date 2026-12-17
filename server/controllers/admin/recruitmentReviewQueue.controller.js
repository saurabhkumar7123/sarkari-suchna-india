"use strict";

/**
 * Phase 28 — Admin recruitment review queue handlers.
 * Phase 29 — Attach read-only comparison / decision assistant on detail responses.
 */

const recruitmentReviewService = require("../../services/recruitmentReview.service");
const generatorDraftService = require("../../services/generatorDraft.service");
const { REVIEW_DECISIONS, REVIEW_STATUS } = require("../../lib/recruitment/reviewQueue");
const { buildReviewAssistView } = require("../../lib/recruitment/reviewComparison");
const {
  resolveNeedsMatchingCandidates
} = require("../../lib/recruitment/normalizeNeedsMatchingCandidates");
const { evaluateTemplateDraftPublishGate } = require("../../lib/recruitment/templateBuilder/publishGate");
const { evaluateStageMergeGate, stageUpdatesOf } = require("../../lib/recruitment/draftTemplates/publishGate");
const { reviewNotesStatusFor } = require("../../lib/recruitment/reviewNotesFreshness");
const { classifyReviewOrigin } = require("../../lib/recruitment/contentOrigin");
const { detectedDraftFiles } = require("../../lib/recruitment/draftCreationMethods");

const APP_ERROR_CODE = /^[a-z][a-z0-9_]{2,63}$/;
const OPEN_REVIEW_STATUSES = new Set(["needs_matching", "pending", "under_review", "approved", "frozen", "new_recruitment_required"]);

/** Service refusals keep their message and code; unexpected errors (database, file system) get a generic one. */
function sendServiceError(res, err) {
  const expose = Boolean(err && Number.isInteger(err.statusCode));
  const statusCode = expose ? err.statusCode : 500;
  const code = expose && typeof err.code === "string" && APP_ERROR_CODE.test(err.code) ? err.code : null;
  return res.status(statusCode).json({
    success: false,
    ...(code ? { code } : {}),
    message: expose && err && err.message ? err.message : "Request failed"
  });
}

function extractDraftIdFromReview(row) {
  if (!row || typeof row !== "object") return null;
  const processor =
    row.processor_output && typeof row.processor_output === "object" ? row.processor_output : {};
  const raw = row.draft_id || row.draftId || row.generator_draft_id || processor.draftId;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n;
  return null;
}

/**
 * Published is terminal: a review item whose linked draft is already published (including
 * items published before the review transition existed) is reported as published.
 */
function withEffectivePublishedStatus(row) {
  const linked = row && row.linked_draft;
  if (!linked || String(linked.status || "").toLowerCase() !== "published") return row;
  const payload = row.payload && typeof row.payload === "object" ? row.payload : {};
  const publication = payload.publication || {
    draftId: linked.id,
    publishedSlug: linked.publishedSlug,
    publishedPageId: linked.publishedPageId,
    publishedAt: linked.publishedAt || null
  };
  return {
    ...row,
    status: REVIEW_STATUS.PUBLISHED,
    status_before_publish:
      payload.status_before_publish ||
      (row.status !== REVIEW_STATUS.PUBLISHED ? row.status : null),
    publication
  };
}

/** Page a published draft wrote: live / trash / missing; `unknown` when it can't be checked. */
async function publishedPageOf(draft) {
  if (!draft || String(draft.status) !== "published") return null;
  try {
    const [page] = await generatorDraftService.resolvePublishedPageStates([draft]);
    return page || null;
  } catch {
    return { state: "unknown", slug: draft.published_slug || null, pageId: draft.published_page_id != null ? Number(draft.published_page_id) : null };
  }
}

/**
 * The linked Generator draft. `missing` = the draft row no longer exists (deleted);
 * `unavailable` = it could not be loaded (do not treat as deleted or as fine).
 */
async function attachLinkedDraft(row) {
  if (!row || typeof row !== "object") return row;
  const draftId = extractDraftIdFromReview(row);
  if (!draftId) {
    return { ...row, linked_draft: null };
  }
  let draft;
  try {
    draft = await generatorDraftService.getDraftById(draftId);
  } catch (err) {
    const missing = Boolean(err && err.statusCode === 404);
    return { ...row, linked_draft: { id: draftId, status: missing ? "missing" : "unavailable", title: null } };
  }
  if (!draft) return { ...row, linked_draft: { id: draftId, status: "missing", title: null } };
  return withEffectivePublishedStatus({
    ...row,
    linked_draft: {
      id: Number(draft.id),
      title: draft.title || null,
      status: draft.status,
      publishedSlug: draft.published_slug || null,
      publishedPageId:
        draft.published_page_id != null ? Number(draft.published_page_id) : null,
      publishedAt: draft.published_at ? new Date(draft.published_at).toISOString() : null,
      publishedPage: await publishedPageOf(draft),
      recruitmentId: draft.recruitment_id != null ? Number(draft.recruitment_id) : null,
      recruitmentEventId:
        draft.recruitment_event_id != null ? Number(draft.recruitment_event_id) : null
    }
  });
}

function templateRunIdOf(row) {
  const processor = row && row.processor_output && typeof row.processor_output === "object" ? row.processor_output : {};
  const raw = row && row.raw_notice && typeof row.raw_notice === "object" ? row.raw_notice : {};
  if (processor.origin !== "template_builder" && raw.origin !== "template_builder") return null;
  const n = Number(processor.templateRunId || raw.runId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * The Template Builder extraction run this item came from — a link only (the item keeps its
 * own evidence copy). `deleted` = the run was permanently deleted; `unknown` = not checked.
 */
async function attachSourceRun(row) {
  const runId = templateRunIdOf(row);
  if (!runId) return { ...row, source_run: null };
  try {
    const run = await require("../../repositories/templateBuilder.repository").getRun(runId, { withPayload: false });
    if (!run) return { ...row, source_run: { id: runId, state: "deleted" } };
    return {
      ...row,
      source_run: {
        id: runId,
        state: run.archivedAt ? "archived" : "exists",
        status: run.status || null,
        sampleName: run.sampleName || null,
        archivedAt: run.archivedAt || null
      }
    };
  } catch {
    return { ...row, source_run: { id: runId, state: "unknown" } };
  }
}

/** Phase 29 — attach read-only comparison / recommendation (no persistence). */
function withAssistView(row) {
  if (!row || typeof row !== "object") return row;
  return {
    ...row,
    assist: buildReviewAssistView(row),
    needs_matching_candidates: resolveNeedsMatchingCandidates(row)
  };
}

/** Template Builder items: field states + publish gate from the linked draft (read-only). */
async function withTemplateExtraction(row) {
  const processor = row && row.processor_output && typeof row.processor_output === "object" ? row.processor_output : {};
  const draftId = extractDraftIdFromReview(row);
  if (processor.origin !== "template_builder" || !draftId) return row;
  const linked = row.linked_draft;
  if (linked && linked.status === "missing")
    return { ...row, template_extraction: { draftId, unavailable: true, draftDeleted: true } };
  try {
    const draft = await generatorDraftService.getDraftById(draftId);
    const te = draft && draft.payload && draft.payload.templateExtraction;
    if (!te) return { ...row, template_extraction: null };
    return {
      ...row,
      template_extraction: {
        draftId: Number(draft.id),
        draftStatus: draft.status,
        recruitmentId: draft.recruitment_id != null ? Number(draft.recruitment_id) : null,
        reviewState: te.reviewState || null,
        template: te.template || null,
        classification: te.classification || null,
        source: te.source || null,
        extraction: te.extraction || null,
        fields: te.fields || [],
        tables: te.tables || [],
        matching: te.matching || null,
        duplicate: te.duplicate || null,
        configurationError: te.configurationError || null,
        aiAssist: te.aiAssist || null,
        factsSource: te.factsSource || null,
        // null = not recorded (older draft); [] = recorded with no notes.
        draftReviewNotes: te.draftReviewNotes === undefined ? null : te.draftReviewNotes,
        reviewNotesStatus: reviewNotesStatusFor(draft.payload),
        gate: evaluateTemplateDraftPublishGate(draft)
      }
    };
  } catch {
    return { ...row, template_extraction: { draftId, unavailable: true } };
  }
}

/** Draft template pin + stage updates of the linked draft, and the stage-merge publish gate (read-only). */
async function withDraftTemplate(row) {
  const draftId = extractDraftIdFromReview(row);
  if (!draftId) return row;
  try {
    const draft = await generatorDraftService.getDraftById(draftId);
    const payload = (draft && draft.payload) || {};
    const updates = stageUpdatesOf(payload);
    if (!payload.draftTemplate && !updates.length) return row;
    return {
      ...row,
      draft_template: {
        draftId: Number(draft.id),
        pin: payload.draftTemplate || null,
        stageUpdates: updates.slice(-5),
        gate: evaluateStageMergeGate(draft)
      }
    };
  } catch {
    return row;
  }
}

async function withReviewDetail(row) {
  const withDraft = await withDraftTemplate(await withTemplateExtraction(await attachLinkedDraft(row)));
  const detail = withAssistView(await attachSourceRun(withDraft));
  return { ...detail, draft_files: detectedDraftFiles(detail) };
}

function buildWorkflowGuidance(item) {
  const status = String((item && item.status) || "").toLowerCase();
  const decision = String((item && item.decision) || "").toLowerCase();
  const linked = item && item.linked_draft;
  const draftId = extractDraftIdFromReview(item);
  const published =
    status === REVIEW_STATUS.PUBLISHED ||
    Boolean(linked && String(linked.status || "").toLowerCase() === "published");
  const hasRecruitment = item && item.recruitment_id != null && item.recruitment_id !== "";

  const guide = {
    currentStatus: status || "unknown",
    meaning: "",
    nextAction: "",
    publishAllowed: false,
    approveMeans: "Decision approved for editorial readiness — does NOT publish publicly."
  };

  if (status === "needs_matching") {
    guide.meaning =
      "Matching is uncertain — first answer YES (existing recruitment) or NO (not a match). Only that branch’s actions appear.";
    guide.nextAction =
      "YES → Select existing Recruitment → Confirm. NO → Reject (notes required) or Ignore, or New Recruitment. A draft is not created until Gemini API Draft YES or NO is chosen. Auto-Publish stays off.";
  } else if (status === "pending") {
    guide.meaning = "Detected / queued — awaiting a human decision.";
    guide.nextAction = hasRecruitment
      ? "Choose Gemini API Draft YES or NO. NO does not reject this update and does not call the API. Then continue on Recruitment Detail → Add Stage. A draft is not created until you continue."
      : "YES → Select existing Recruitment → Confirm. NO → Reject (notes required) or Ignore.";
  } else if (status === "under_review") {
    guide.meaning = "Under Review. The decision is deferred. This is separate from Ignore.";
    guide.nextAction =
      "Choose YES (link an existing recruitment), NO (New Recruitment Required), Duplicate, or Reject. Nothing is published.";
  } else if (status === "new_recruitment_required" || decision === "new_required") {
    guide.meaning = "New Recruitment Required. No Recruitment or Draft was created.";
    guide.nextAction =
      "Create the recruitment from Recruitments when you are ready. This page does not create it and does not publish.";
  } else if (status === "duplicate" || decision === "duplicate") {
    const original = item && item.duplicate_of_update_id;
    guide.meaning = original
      ? `Duplicate of original update #${original}. This is not Rejected.`
      : "Duplicate. This is not Rejected.";
    guide.nextAction = "The original update stays linked. Nothing was published.";
  } else if (decision === "no_material_change") {
    guide.meaning = "No Material Change. The existing recruitment was confirmed and nothing new was stored.";
    guide.nextAction = "No Recruitment or Draft was created. Nothing was published.";
  } else if (decision === "link_existing") {
    guide.meaning = "Linked to an existing recruitment. No new Recruitment or Draft was created.";
    guide.nextAction = hasRecruitment
      ? "Continue on Recruitment Detail → Add Stage. This page does not create a draft."
      : "The recruitment link is missing. Choose the existing recruitment again. This page does not create a draft.";
  } else if (status === "approved") {
    guide.meaning =
      "Approve केवल editorial approval है. Public page अभी publish नहीं हुई है. Manual Publish is still required.";
    guide.nextAction = draftId
      ? `Existing draft #${draftId} stays on the recruitment. Generator order: Combined Preview → Verify → Save Draft → Manual Publish. Auto-Publish stays off.`
      : "Continue on Recruitment Detail → Add Stage. This page does not create a draft. Auto-Publish stays off.";
    guide.publishAllowed = !published;
  } else if (status === "rejected") {
    guide.meaning = "Rejected — must not enter draft/publish path from this review item.";
    guide.nextAction =
      "No publish. Notes/history preserve the reason. Re-open only via a new detection or manual work if needed.";
  } else if (status === "frozen") {
    const from = item && item.frozen_from_status ? String(item.frozen_from_status).replace(/_/g, " ") : "";
    guide.meaning =
      "Frozen — hold for investigation. Not Reject and not Approve. Decisions are blocked until Unfreeze.";
    guide.nextAction = from
      ? `Unfreeze restores ${from} and the previous decision. Auto-Publish stays off.`
      : "Unfreeze returns Under Review because the previous status was not stored. Auto-Publish stays off.";
  } else {
    guide.meaning = "Review item loaded.";
    guide.nextAction = "Choose an available action for the current status.";
  }

  if (String((item && item.operator_status) || "").toLowerCase() === "ignored" && !published) {
    guide.currentStatus = "ignored";
    guide.meaning = `Ignored. The review status underneath is still ${status || "unchanged"}. Only the update operator status changed.`;
    guide.nextAction = "Restore returns this update to the active list and the Review Queue. The review record stays as it was.";
    guide.publishAllowed = false;
  }

  const draftDeleted = Boolean(linked && linked.status === "missing");
  if (draftDeleted && !published && OPEN_REVIEW_STATUSES.has(status)) {
    guide.orphaned = true;
    guide.meaning = `Generator draft #${linked.id} of this review item was deleted, so nothing can be edited, previewed or published from this item. The item, its evidence and its history are kept.`;
    guide.nextAction =
      status === "frozen"
        ? "Unfreeze, then Reject with a reason in Notes to close it. This page does not create a replacement draft."
        : "Close it: Reject with a reason in Notes. If the recruitment is already confirmed, continue on Recruitment Detail → Add Stage. This page does not create a draft.";
    guide.publishAllowed = false;
  }

  if (published) {
    const page = linked && linked.publishedPage;
    const pageState = page ? page.state : null;
    const publishedSlug =
      (linked && linked.publishedSlug) ||
      (item.publication && item.publication.publishedSlug) ||
      null;
    guide.currentStatus = REVIEW_STATUS.PUBLISHED;
    guide.publishedPageState = pageState;
    guide.meaning =
      pageState === "missing"
        ? "Published — Manual Publish was completed, but the published page has since been permanently deleted. The draft stays as immutable history."
        : pageState === "trash"
          ? "Published — Manual Publish was completed; the page is now in Trash and not public. The draft stays as immutable history."
          : "Published — Manual Publish is complete for this draft. The draft is immutable history; this item needs no further action.";
    guide.nextAction =
      pageState === "missing"
        ? "No page to open. To publish this notice again, create a NEW Manual Update (or process the PDF again)."
        : pageState === "trash"
          ? "Restore the page from Trash to make it public again. For another change, create a NEW Manual Update."
          : publishedSlug && pageState !== "unknown"
            ? `Open public page /${String(publishedSlug).replace(/^\//, "")}. For another change, create a NEW Manual Update on the same recruitment.`
            : "Open Page Manager / Recruitments for the canonical page. For another change, create a NEW Manual Update.";
    guide.publishAllowed = false;
  }

  return guide;
}

function withOrigin(row) {
  if (!row || typeof row !== "object") return row;
  return { ...row, origin: classifyReviewOrigin(row) };
}

async function withReviewDetailAndGuidance(row) {
  const detail = withOrigin(await withReviewDetail(row));
  const workflow = buildWorkflowGuidance(detail);
  const gate = detail.template_extraction && detail.template_extraction.gate;
  if (gate && gate.applies && !gate.allowed) {
    workflow.publishAllowed = false;
    workflow.templateBlocks = gate.blocks;
    workflow.nextAction = `Resolve the Template Builder checks first (${gate.blocks.length}): ${gate.blocks
      .slice(0, 3)
      .map((b) => b.message)
      .join(" · ")}${gate.blocks.length > 3 ? " …" : ""}. Then ${workflow.nextAction}`;
  }
  const stageGate = detail.draft_template && detail.draft_template.gate;
  if (stageGate && stageGate.applies && !stageGate.allowed) {
    workflow.publishAllowed = false;
    workflow.stageUpdateBlocks = stageGate.blocks;
    workflow.nextAction = `Resolve the stage update date conflict(s) in the Generator draft first: ${stageGate.blocks
      .slice(0, 2)
      .map((b) => b.message)
      .join(" · ")}. Then ${workflow.nextAction}`;
  }
  return { ...detail, workflow };
}

const listRecruitmentReviewQueueHandler = async (req, res) => {
  try {
    const result = await recruitmentReviewService.listReviewItems({
      page: req.query.page,
      limit: req.query.limit,
      status: req.query.status,
      event_type: req.query.event_type,
      recruitment_id: req.query.recruitment_id,
      update_id: req.query.update_id,
      origin: req.query.origin,
      search: req.query.search
    });
    const rows = Array.isArray(result.data) ? result.data : [];
    const data = [];
    for (const row of rows) {
      data.push(withOrigin(await attachLinkedDraft(row)));
    }
    res.json({
      success: true,
      data,
      pagination: result.pagination
    });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

const getRecruitmentReviewQueueHandler = async (req, res) => {
  try {
    const row = await recruitmentReviewService.getReviewItemById(req.params.id);
    if (!row) {
      return res.status(404).json({
        success: false,
        message: "Review item not found"
      });
    }
    res.json({ success: true, data: await withReviewDetailAndGuidance(row) });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

const getRecruitmentReviewByUpdateHandler = async (req, res) => {
  try {
    const row = await recruitmentReviewService.getReviewItemByUpdateId(req.params.updateId);
    if (!row) {
      return res.status(404).json({
        success: false,
        message: "No review item for this update"
      });
    }
    res.json({ success: true, data: await withReviewDetailAndGuidance(row) });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

const ensureRecruitmentReviewFromUpdateHandler = async (req, res) => {
  try {
    const updateId =
      (req.body && req.body.update_id) ||
      req.params.updateId ||
      (req.query && req.query.update_id);
    const result = await recruitmentReviewService.ensureReviewFromUpdate(
      updateId,
      require("../../services/associationAudit.service").auditContextFromRequest(req, {
        workflow: "review_center.open_from_update"
      })
    );
    res.json({
      success: true,
      created: Boolean(result.created),
      data: await withReviewDetailAndGuidance(result.item)
    });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

const approveRecruitmentReviewHandler = async (req, res) => {
  try {
    const updated = await recruitmentReviewService.updateReviewDecision(req.params.id, {
      decision: REVIEW_DECISIONS.APPROVE,
      notes: req.body && req.body.notes !== undefined ? req.body.notes : undefined
    });
    res.json({ success: true, data: await withReviewDetailAndGuidance(updated) });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

const rejectRecruitmentReviewHandler = async (req, res) => {
  try {
    const notes = req.body && req.body.notes !== undefined ? req.body.notes : undefined;
    if (!notes || !String(notes).trim()) {
      return res.status(400).json({
        success: false,
        message: "Reject requires a reason in notes"
      });
    }
    const updated = await recruitmentReviewService.updateReviewDecision(req.params.id, {
      decision: REVIEW_DECISIONS.REJECT,
      notes
    });
    res.json({ success: true, data: await withReviewDetailAndGuidance(updated) });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

const markUnderReviewRecruitmentReviewHandler = async (req, res) => {
  try {
    const updated = await recruitmentReviewService.updateReviewDecision(req.params.id, {
      decision: REVIEW_DECISIONS.DEFER,
      notes: req.body && req.body.notes !== undefined ? req.body.notes : undefined
    });
    res.json({ success: true, data: await withReviewDetailAndGuidance(updated) });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

const freezeRecruitmentReviewHandler = async (req, res) => {
  try {
    const updated = await recruitmentReviewService.freezeReviewItem(req.params.id);
    res.json({ success: true, data: await withReviewDetailAndGuidance(updated) });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

const unfreezeRecruitmentReviewHandler = async (req, res) => {
  try {
    const updated = await recruitmentReviewService.unfreezeReviewItem(req.params.id, {
      notes: req.body && req.body.notes !== undefined ? req.body.notes : undefined
    });
    res.json({ success: true, data: await withReviewDetailAndGuidance(updated) });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

const updateRecruitmentReviewNotesHandler = async (req, res) => {
  try {
    const updated = await recruitmentReviewService.updateReviewNotes(req.params.id, {
      notes: req.body && req.body.notes !== undefined ? req.body.notes : undefined
    });
    res.json({ success: true, data: await withReviewDetailAndGuidance(updated) });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

const resolveNeedsMatchingHandler = async (req, res) => {
  try {
    const recruitmentLifecycleService = require("../../services/recruitmentLifecycle.service");
    const result = await recruitmentLifecycleService.resolveNeedsMatching({
      reviewId: req.params.id,
      action: req.body && req.body.action,
      recruitmentId: req.body && req.body.recruitment_id,
      eventType: req.body && req.body.event_type,
      notes: req.body && req.body.notes,
      audit: require("../../services/associationAudit.service").auditContextFromRequest(req, {
        workflow: "review_center.needs_matching"
      })
    });
    if (result && result.recruitmentId) {
      try {
        const sourceDocuments = require("../../services/sourceDocument.service");
        await sourceDocuments.bindReviewDocuments({
          reviewId: req.params.id,
          recruitmentId: result.recruitmentId,
          recruitmentEventId: result.recruitmentEventId,
          stage: result.stage || (req.body && req.body.event_type) || null
        });
      } catch (bindErr) {
        const logger = require("../../utils/logger");
        logger.warn("review queue: source document bind skipped", {
          reviewId: req.params.id,
          message: bindErr && bindErr.message ? bindErr.message : String(bindErr)
        });
      }
    }
    const row = await recruitmentReviewService.getReviewItemById(req.params.id);
    res.json({
      success: true,
      data: await withReviewDetailAndGuidance(row),
      resolution: result
    });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

/** Matching & decision view (read-only). */
const getReviewDecisionHandler = async (req, res) => {
  try {
    const { getReviewDecisionService } = require("../../services/reviewDecision.service");
    const view = await getReviewDecisionService().buildDecisionView(req.params.id, {
      compareWith: req.query && req.query.compare_with
    });
    res.json({ success: true, data: view });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

/** Matching & decision action (confirmation, state token, audit; never publishes). */
const applyReviewDecisionHandler = async (req, res) => {
  try {
    const { getReviewDecisionService } = require("../../services/reviewDecision.service");
    const audit = require("../../services/associationAudit.service").auditContextFromRequest(req, {
      workflow: "review_center.decision"
    });
    const result = await getReviewDecisionService().applyDecision({
      reviewId: req.params.id,
      action: req.body.action,
      recruitmentId: req.body.recruitment_id,
      duplicateOfUpdateId: req.body.duplicate_of_update_id,
      reason: req.body.reason,
      stateToken: req.body.state_token,
      confirm: req.body.confirm === true,
      acknowledgeConflicts: req.body.acknowledge_conflicts === true,
      audit
    });
    const row = await recruitmentReviewService.getReviewItemById(req.params.id);
    res.json({ success: true, data: await withReviewDetailAndGuidance(row), decision: result });
  } catch (err) {
    if (err && err.stateToken && err.statusCode === 409) {
      return res.status(409).json({ success: false, code: err.code, message: err.message, stateToken: err.stateToken });
    }
    return sendServiceError(res, err);
  }
};

const createReviewDraftHandler = async (req, res) => {
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (Array.isArray(req.files) && req.files.length > 1) {
      return res.status(400).json({
        success: false,
        code: "gemini_bulk_refused",
        message: "Only one PDF or image can be sent. Nothing was sent."
      });
    }
    const audit = require("../../services/associationAudit.service").auditContextFromRequest(req, {
      workflow: "review_center.draft_create"
    });
    const seen = {};
    if (body.seen_review_id != null && body.seen_review_id !== "") seen.seenReviewId = body.seen_review_id;
    if (body.seen_recruitment_id != null && body.seen_recruitment_id !== "") seen.seenRecruitmentId = body.seen_recruitment_id;
    if (body.seen_update_id != null && body.seen_update_id !== "") seen.seenUpdateId = body.seen_update_id;
    const result = await require("../../services/reviewDraftCreation.service").getReviewDraftCreationService().createReviewDraft({
      reviewId: req.params.id,
      method: body.method,
      title: body.title,
      content: body.content,
      confirmApi: body.confirm_api === true || body.confirm_api === "true",
      selectedFileId: body.selected_file_id,
      file: req.file && req.file.buffer ? req.file : null,
      files: body.files || body.documents || null,
      ...seen,
      audit
    });
    const row = await recruitmentReviewService.getReviewItemById(req.params.id);
    return res.status(result.created ? 201 : 200).json({
      success: true,
      data: { ...result, review: row ? await withReviewDetailAndGuidance(row) : null },
      message: result.created
        ? "Draft saved in the Generator. Edit it, check Combined Preview, then Save draft. Nothing was published."
        : `Draft #${result.draftId} is already linked. A second draft was not created.`
    });
  } catch (err) {
    return sendServiceError(res, err);
  }
};

const getReviewDeleteCheckHandler = async (req, res) => {
  const reviewPermanentDelete = require("../../services/reviewPermanentDelete.service");
  const data = await reviewPermanentDelete.getDeleteCheck(req.params.id);
  res.json({ success: true, data });
};

const permanentDeleteReviewHandler = async (req, res) => {
  const reviewPermanentDelete = require("../../services/reviewPermanentDelete.service");
  const { auditContextFromRequest } = require("../../services/associationAudit.service");
  const data = await reviewPermanentDelete.permanentDelete(req.params.id, {
    ...(req.body || {}),
    actor: auditContextFromRequest(req, { workflow: "review_center.permanent_delete" })
  });
  res.json({ success: true, data });
};

module.exports = {
  createReviewDraftHandler,
  getReviewDecisionHandler,
  applyReviewDecisionHandler,
  listRecruitmentReviewQueueHandler,
  getRecruitmentReviewQueueHandler,
  getRecruitmentReviewByUpdateHandler,
  ensureRecruitmentReviewFromUpdateHandler,
  approveRecruitmentReviewHandler,
  rejectRecruitmentReviewHandler,
  markUnderReviewRecruitmentReviewHandler,
  freezeRecruitmentReviewHandler,
  unfreezeRecruitmentReviewHandler,
  updateRecruitmentReviewNotesHandler,
  resolveNeedsMatchingHandler,
  getReviewDeleteCheckHandler,
  permanentDeleteReviewHandler
};
