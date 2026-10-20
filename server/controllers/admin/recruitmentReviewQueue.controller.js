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
const { reviewNotesStatusFor } = require("../../lib/recruitment/reviewNotesFreshness");

const APP_ERROR_CODE = /^[a-z][a-z0-9_]{2,63}$/;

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

async function attachLinkedDraft(row) {
  if (!row || typeof row !== "object") return row;
  const draftId = extractDraftIdFromReview(row);
  if (!draftId) {
    return { ...row, linked_draft: null };
  }
  try {
    const draft = await generatorDraftService.getDraftById(draftId);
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
        recruitmentId: draft.recruitment_id != null ? Number(draft.recruitment_id) : null,
        recruitmentEventId:
          draft.recruitment_event_id != null ? Number(draft.recruitment_event_id) : null
      }
    });
  } catch {
    return {
      ...row,
      linked_draft: { id: draftId, status: "missing", title: null }
    };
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

async function withReviewDetail(row) {
  const withDraft = await withTemplateExtraction(await attachLinkedDraft(row));
  return withAssistView(withDraft);
}

function buildWorkflowGuidance(item) {
  const status = String((item && item.status) || "").toLowerCase();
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
      "Matching is uncertain — first answer YES (existing recruitment) or NO (new / unrelated). Only that branch’s actions appear.";
    guide.nextAction =
      "YES → Select Recruitment → Attach. NO → Create Parent (new lifecycle) / Standalone (no recruitment) / Reject (notes required). Or Keep Under Review / Freeze.";
  } else if (status === "pending") {
    guide.meaning = "Detected / queued — awaiting a human decision.";
    guide.nextAction = hasRecruitment
      ? "Edit Draft → Combined Preview → Approve (not publish) → Manual Publish. Or Reject / Keep Under Review / Freeze."
      : "Resolve matching first (YES/NO), then continue the draft → Approve → Manual Publish path.";
  } else if (status === "under_review") {
    guide.meaning =
      "Under Review — decision deferred or matching resolved. No public change until Manual Publish.";
    guide.nextAction =
      "Edit Draft (verify source/PDF + Combined Preview) → Approve (not publish) → Manual Publish. Or Reject / Freeze.";
  } else if (status === "approved") {
    guide.meaning =
      "Approve केवल editorial approval है. Public page अभी publish नहीं हुई है. Manual Publish is still required.";
    guide.nextAction = draftId
      ? `Open Generator draft #${draftId} → Combined Preview → Manual Publish (only public-write gate).`
      : "Open/create draft in Generator → Combined Preview → Manual Publish.";
    guide.publishAllowed = !published;
  } else if (status === "rejected") {
    guide.meaning = "Rejected — must not enter draft/publish path from this review item.";
    guide.nextAction =
      "No publish. Notes/history preserve the reason. Re-open only via a new detection or manual work if needed.";
  } else if (status === "frozen") {
    guide.meaning =
      "Frozen — hold for investigation. Not Reject and not Approve. Decisions are blocked until Unfreeze.";
    guide.nextAction = "Unfreeze restores Under Review (not Approve). Then continue Edit Draft → Approve → Manual Publish.";
  } else {
    guide.meaning = "Review item loaded.";
    guide.nextAction = "Choose an available action for the current status.";
  }

  if (published) {
    const publishedSlug =
      (linked && linked.publishedSlug) ||
      (item.publication && item.publication.publishedSlug) ||
      null;
    guide.currentStatus = REVIEW_STATUS.PUBLISHED;
    guide.meaning =
      "Published — Manual Publish is complete for this draft. The draft is immutable history; this item needs no further action.";
    guide.nextAction = publishedSlug
      ? `Open public page /${String(publishedSlug).replace(/^\//, "")}. For another change, create a NEW Manual Update on the same recruitment.`
      : "Open Page Manager / Recruitments for the canonical page. For another change, create a NEW Manual Update.";
    guide.publishAllowed = false;
  }

  return guide;
}

async function withReviewDetailAndGuidance(row) {
  const detail = await withReviewDetail(row);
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
      search: req.query.search
    });
    const rows = Array.isArray(result.data) ? result.data : [];
    const data = [];
    for (const row of rows) {
      data.push(await attachLinkedDraft(row));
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
      decision: REVIEW_DECISIONS.SKIP,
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

module.exports = {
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
  resolveNeedsMatchingHandler
};
