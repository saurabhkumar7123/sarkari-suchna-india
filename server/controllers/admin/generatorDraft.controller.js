"use strict";

const generatorDraftService = require("../../services/generatorDraft.service");
const dateConflictService = require("../../services/dateConflictResolution.service");
const { recordActivity } = require("../../services/adminActivity.service");
const { auditContextFromRequest } = require("../../services/associationAudit.service");
const { isGeneratorDraftsEnabled } = require("../../config/generatorDrafts");
const { classifyDraftOrigin } = require("../../lib/recruitment/contentOrigin");
const { classifyDraftCreation } = require("../../lib/recruitment/draftCreation");
const publishReadinessService = require("../../services/publishReadiness.service");
const draftReviewService = require("../../services/draftReview.service");
const { generatorDraftReviewHref } = require("../../lib/recruitment/generatorDraftReviewHref");

function linkedReviewId(row) {
  const payload = row && row.payload && typeof row.payload === "object" ? row.payload : {};
  const link = payload.reviewLinkage && typeof payload.reviewLinkage === "object" ? payload.reviewLinkage : {};
  const n = Number(link.reviewId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function draftLinks(row) {
  const id = row && typeof row === "object" ? row.id : row;
  const recruitmentId =
    row && typeof row === "object" ? (row.recruitment_id != null ? row.recruitment_id : row.recruitmentId) : null;
  const reviewId = row && typeof row === "object" ? linkedReviewId(row) : null;
  const params = new URLSearchParams();
  params.set("draftId", String(id));
  if (reviewId) params.set("reviewId", String(reviewId));
  return {
    reviewHref: generatorDraftReviewHref(id, recruitmentId, reviewId),
    generatorHref: `/generator?${params.toString()}`,
    reviewId
  };
}

function draftsDisabled(res) {
  return res.status(503).json({
    success: false,
    message: "Generator drafts are disabled (GENERATOR_DRAFTS_ENABLED=0)"
  });
}

function formatDraftSummary(row) {
  const payload = row.payload && typeof row.payload === "object" ? row.payload : {};
  const mergeContext = payload.mergeContext && typeof payload.mergeContext === "object" ? payload.mergeContext : null;
  const extraction = payload.extractionQuality && typeof payload.extractionQuality === "object" ? payload.extractionQuality : null;
  const validation = payload.validation && typeof payload.validation === "object" ? payload.validation : null;
  const isPublished = String(row.status || "").toLowerCase() === "published";
  const generatorMode =
    payload.generatorMode ||
    (mergeContext && mergeContext.generatorMode) ||
    (row.publicPageSlug || row.published_slug ? "UPDATE" : "CREATE");
  const publishedPage = isPublished ? row.publishedPage || null : null;
  let nextAction;
  if (isPublished) {
    const pageState = publishedPage ? publishedPage.state : null;
    nextAction =
      pageState === "missing"
        ? "Immutable history — its published page was deleted"
        : pageState === "trash"
          ? "Immutable history — its page is in Trash (restore it in Trash to edit or view it)"
          : pageState === "unknown"
            ? "Immutable history — page status could not be checked"
            : row.published_slug
              ? `Immutable history → /${String(row.published_slug).replace(/^\//, "")}`
              : "Immutable published history";
  } else if (payload.conversionRequired) {
    nextAction = "Review Draft (conversion) → correct → Generator Preview → Manual Publish";
  } else if (generatorMode === "UPDATE") {
    nextAction = "Review Draft → Generator Preview → Manual Publish (same slug)";
  } else {
    nextAction = "Review Draft → Generator Preview → Manual Publish";
  }

  const canDelete = row.canDelete === true;
  const data = {
    id: row.id,
    title: row.title,
    slugHint: row.slug_hint,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedSlug: row.published_slug,
    publishedPageId: row.published_page_id,
    publishedAt: row.published_at,
    publishedPage,
    recruitmentId: row.recruitment_id != null ? Number(row.recruitment_id) : null,
    recruitmentEventId:
      row.recruitment_event_id != null ? Number(row.recruitment_event_id) : null,
    recruitmentTitle: row.recruitmentTitle || null,
    eventLabel: row.eventLabel || null,
    publicPageSlug: row.publicPageSlug || null,
    publicPageAmbiguous: Boolean(row.publicPageAmbiguous),
    generatorMode,
    extractionStatus: extraction && extraction.status ? extraction.status : null,
    extractionCode: extraction && extraction.code ? extraction.code : null,
    validationStatus: validation && validation.status ? validation.status : null,
    conversionRequired: Boolean(payload.conversionRequired),
    updateId: payload.updateId || payload.update_id || null,
    origin: classifyDraftOrigin(payload),
    creation: classifyDraftCreation(payload),
    review: draftReviewService.listReviewStatus(payload),
    canDelete,
    deleteBlockedCode: canDelete ? null : row.deleteBlockedCode || null,
    deleteBlockedReason: canDelete ? null : row.deleteBlockedReason || null,
    latestWorkspaceStatus: row.latestWorkspaceStatus || row.latest_workspace_status || null,
    inOpenWorkspace: Boolean(row.inOpenWorkspace || row.in_open_workspace),
    ...draftLinks(row),
    nextAction
  };
  return data;
}

function formatDraftDetail(row, extras = {}) {
  const data = {
    id: row.id,
    title: row.title,
    slugHint: row.slug_hint,
    payload: row.payload || {},
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedSlug: row.published_slug || null,
    publishedPageId: row.published_page_id != null ? Number(row.published_page_id) : null,
    recruitmentId: row.recruitment_id != null ? Number(row.recruitment_id) : null,
    recruitmentEventId:
      row.recruitment_event_id != null ? Number(row.recruitment_event_id) : null,
    recruitmentTitle: extras.recruitmentTitle || null,
    eventLabel: extras.eventLabel || null,
    eventNo: extras.eventNo != null ? Number(extras.eventNo) : null,
    linkedPublicPage: extras.linkedPublicPage || null,
    existingPageContent:
      extras.existingPageContent != null ? String(extras.existingPageContent) : null,
    existingPageMeta: extras.existingPageMeta || null,
    combinedPreviewText:
      extras.combinedPreviewText != null ? String(extras.combinedPreviewText) : null,
    sectionDiff: extras.sectionDiff || null,
    dateConflictCheck: extras.dateConflictCheck || null,
    reviewNotesStatus: extras.reviewNotesStatus || null,
    updateWorkspace: extras.updateWorkspace || null,
    creation: classifyDraftCreation(row.payload),
    review: draftReviewService.listReviewStatus(row.payload),
    ...draftLinks(row)
  };
  return data;
}

/** Combined Update Draft this draft belongs to (null when none or not migrated). Never fails a load. */
async function updateWorkspaceFor(draftId) {
  try {
    return await require("../../services/recruitmentUpdateWorkspace.service").findForDraft(draftId);
  } catch (err) {
    console.error("GENERATOR DRAFT WORKSPACE LOOKUP ERROR:", err && err.message ? err.message : err);
    return null;
  }
}

function sendServiceError(res, err, fallback) {
  const status = err.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
  if (status >= 500) console.error(`${fallback.toUpperCase()}:`, err);
  return res.status(status).json({
    success: false,
    ...(err.code && status < 500 ? { code: err.code } : {}),
    ...(Array.isArray(err.reasons) && status < 500 ? { reasons: err.reasons } : {}),
    message: status < 500 && err.message ? err.message : fallback
  });
}

function actorOf(req) {
  return req.user && req.user.username ? req.user.username : null;
}

async function recordReviewActivity(req, action, target, status) {
  await recordActivity({
    admin: actorOf(req) || "admin",
    action,
    target: String(target || ""),
    status,
    ip: req.ip,
    userAgent: String((req.headers && req.headers["user-agent"]) || ""),
    requestId: req.id || ""
  }).catch(() => {});
}

/** Draft Review aggregate (content, origin, evidence, every check). Read-only; Manual Publish stays authoritative. */
async function getGeneratorDraftReview(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    return res.json({ success: true, data: await draftReviewService.getDraftReview(req.params.id) });
  } catch (err) {
    return sendServiceError(res, err, "Failed to load the draft review");
  }
}

/** Draft Review correction of the saved content fields (same save rules as the Generator, revision-checked). */
async function saveGeneratorDraftReviewContent(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    const row = await generatorDraftService.saveDraftContentEdit({
      id: req.params.id,
      fields: req.body.fields,
      expectedRevision: req.body.revision,
      audit: auditContextFromRequest(req, { workflow: "draft_review.content_edit" })
    });
    await require("../../services/recruitmentUpdateWorkspace.service").noteDraftEdited(
      row.id,
      auditContextFromRequest(req, { workflow: "combined_update.draft_edit" })
    );
    await recordReviewActivity(req, "draft_review_content_edit", row.id, "success");
    return res.json({ success: true, data: await draftReviewService.getDraftReview(row.id) });
  } catch (err) {
    await recordReviewActivity(req, "draft_review_content_edit", req.params.id, "fail");
    return sendServiceError(res, err, "Failed to save the draft correction");
  }
}

async function completeGeneratorDraftReview(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    const data = await draftReviewService.completeReview(req.params.id, { note: req.body.note, revision: req.body.revision }, actorOf(req));
    await recordReviewActivity(req, "draft_review_complete", req.params.id, "success");
    return res.json({ success: true, data });
  } catch (err) {
    await recordReviewActivity(req, "draft_review_complete", req.params.id, "fail");
    return sendServiceError(res, err, "Failed to record the review");
  }
}

async function reopenGeneratorDraftReview(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    const data = await draftReviewService.reopenReview(req.params.id, { reason: req.body.reason, revision: req.body.revision }, actorOf(req));
    await recordReviewActivity(req, "draft_review_reopen", req.params.id, "success");
    return res.json({ success: true, data });
  } catch (err) {
    await recordReviewActivity(req, "draft_review_reopen", req.params.id, "fail");
    return sendServiceError(res, err, "Failed to reopen the review");
  }
}

/** Manual Publish preview: combined content + Important Dates conflicts for the editor text. */
async function previewGeneratorDraftPublish(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const data = await dateConflictService.buildPublishPreview(req.params.id, { text: body.text, lastDate: body.lastDate });
    return res.json({ success: true, data });
  } catch (err) {
    return sendServiceError(res, err, "Failed to build the Manual Publish preview");
  }
}

/** Read-only: which Manual Publish checks the saved draft passes. Manual Publish stays authoritative. */
async function getGeneratorDraftPublishReadiness(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    const data = await publishReadinessService.evaluatePublishReadiness(req.params.id);
    return res.json({ success: true, data });
  } catch (err) {
    return sendServiceError(res, err, "Failed to check publish readiness");
  }
}

async function resolveGeneratorDraftDateConflict(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    const data = await dateConflictService.resolveDateConflict(
      req.params.id,
      req.body,
      auditContextFromRequest(req, { workflow: "generator.date_conflict_resolution" })
    );
    if (!data.unchanged) {
      await recordActivity({
        admin: req.user && req.user.username ? req.user.username : "admin",
        action: "generator_draft_date_conflict_decision",
        target: String(req.params.id),
        status: "success",
        ip: req.ip,
        userAgent: String(req.headers["user-agent"] || ""),
        requestId: req.id || ""
      }).catch(() => {});
    }
    return res.json({ success: true, data });
  } catch (err) {
    return sendServiceError(res, err, "Failed to record the date conflict decision");
  }
}

async function resolveGeneratorDraftLinkConflict(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    const data = await dateConflictService.resolveLinkConflict(
      req.params.id,
      req.body,
      auditContextFromRequest(req, { workflow: "generator.link_conflict_resolution" })
    );
    if (!data.unchanged) {
      await recordActivity({
        admin: req.user && req.user.username ? req.user.username : "admin",
        action: "generator_draft_link_conflict_decision",
        target: String(req.params.id),
        status: "success",
        ip: req.ip,
        userAgent: String(req.headers["user-agent"] || ""),
        requestId: req.id || ""
      }).catch(() => {});
    }
    return res.json({ success: true, data });
  } catch (err) {
    return sendServiceError(res, err, "Failed to record the link decision");
  }
}

async function listGeneratorDrafts(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    const payload = await generatorDraftService.listDrafts({ limit: req.query.limit });
    const data = {
      drafts: (payload.drafts || []).map(formatDraftSummary),
      published: (payload.published || []).map(formatDraftSummary),
      draftCount: payload.draftCount,
      maxDrafts: payload.maxDrafts
    };
    return res.json({ success: true, data });
  } catch (err) {
    const status = err.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
    if (status >= 500) console.error("GENERATOR DRAFT LIST ERROR:", err);
    return res.status(status).json({
      success: false,
      message: err.message || "Failed to list drafts"
    });
  }
}

async function getGeneratorDraft(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    const id = parseInt(String(req.params.id || ""), 10);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ success: false, message: "Invalid draft id" });
    }
    const ctx = await generatorDraftService.getDraftWithPublishContext(id);
    const row = ctx.row;
    if (row.status !== "draft") {
      return res.status(400).json({
        success: false,
        message: "This draft is already published. Open the live page from the sidebar.",
        data: {
          id: row.id,
          status: row.status,
          title: row.title,
          publishedSlug: row.published_slug || null,
          publishedPageId:
            row.published_page_id != null ? Number(row.published_page_id) : null,
          recruitmentId: row.recruitment_id != null ? Number(row.recruitment_id) : null,
          linkedPublicPage: ctx.linkedPublicPage,
          updateWorkspace: await updateWorkspaceFor(row.id)
        }
      });
    }
    return res.json({
      success: true,
      data: formatDraftDetail(row, {
        linkedPublicPage: ctx.linkedPublicPage,
        recruitmentTitle: ctx.recruitmentTitle,
        eventLabel: ctx.eventLabel,
        eventNo: ctx.eventNo,
        existingPageContent: ctx.existingPageContent,
        existingPageMeta: ctx.existingPageMeta,
        combinedPreviewText: ctx.combinedPreviewText,
        sectionDiff: ctx.sectionDiff,
        dateConflictCheck: ctx.dateConflictCheck,
        reviewNotesStatus: ctx.reviewNotesStatus,
        updateWorkspace: await updateWorkspaceFor(row.id)
      })
    });
  } catch (err) {
    const status = err.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
    if (status >= 500) console.error("GENERATOR DRAFT GET ERROR:", err);
    return res.status(status).json({
      success: false,
      message: err.message || "Failed to load draft"
    });
  }
}

async function saveGeneratorDraft(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const id = body.id != null ? parseInt(String(body.id), 10) : 0;
    const row = await generatorDraftService.saveDraft({
      id: Number.isInteger(id) && id > 0 ? id : null,
      payload: body.payload,
      recruitmentId: body.recruitment_id,
      recruitmentEventId: body.recruitment_event_id,
      rejectRecruitmentRebind: true,
      explicitRecruitmentBinding: true,
      audit: auditContextFromRequest(req, { workflow: "generator.draft_save" }),
      generatorContentOrigin: body.contentOrigin === undefined ? null : body.contentOrigin
    });
    if (id > 0) {
      await require("../../services/recruitmentUpdateWorkspace.service").noteDraftEdited(
        row.id,
        auditContextFromRequest(req, { workflow: "combined_update.draft_edit" })
      );
    }

    await recordActivity({
      admin: req.user && req.user.username ? req.user.username : "admin",
      action: id > 0 ? "generator_draft_update" : "generator_draft_save",
      target: String(row.id),
      status: "success",
      ip: req.ip,
      userAgent: String(req.headers["user-agent"] || ""),
      requestId: req.id || ""
    }).catch(() => {});

    return res.json({
      success: true,
      data: formatDraftDetail(row)
    });
  } catch (err) {
    await recordActivity({
      admin: req.user && req.user.username ? req.user.username : "admin",
      action: "generator_draft_save",
      target: "",
      status: "fail",
      ip: req.ip,
      userAgent: String(req.headers["user-agent"] || ""),
      requestId: req.id || ""
    }).catch(() => {});

    const status = err.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
    if (status >= 500) console.error("GENERATOR DRAFT SAVE ERROR:", err);
    return res.status(status).json({
      success: false,
      ...(err.code && status < 500 ? { code: err.code } : {}),
      message: err.message || "Failed to save draft"
    });
  }
}

/**
 * Always refuses. Marking a draft (and its review items) published outside Manual Publish would
 * bypass the draft, Template Builder and Review Center gates; Manual Publish (POST /api/admin/pages
 * with generatorDraftId) marks the draft inside the page transaction.
 */
async function markGeneratorDraftPublished(req, res) {
  const id = parseInt(String((req.params && req.params.id) || ""), 10);
  await recordActivity({
    admin: req.user && req.user.username ? req.user.username : "admin",
    action: "generator_draft_publish_mark_refused",
    target: Number.isInteger(id) && id > 0 ? String(id) : "",
    status: "fail",
    ip: req.ip,
    userAgent: String((req.headers && req.headers["user-agent"]) || ""),
    requestId: req.id || ""
  }).catch(() => {});
  return res.status(410).json({
    success: false,
    code: "mark_published_retired",
    message:
      "Drafts are marked published only by Manual Publish, inside the page write. Use Generator Preview → Manual Publish. Nothing was changed."
  });
}

async function deleteGeneratorDraft(req, res) {
  if (!isGeneratorDraftsEnabled()) return draftsDisabled(res);
  try {
    const id = parseInt(String(req.params.id || ""), 10);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ success: false, message: "Invalid draft id" });
    }
    await require("../../services/recruitmentUpdateWorkspace.service").assertDraftDeletable(id);
    await generatorDraftService.deleteDraftById(id, auditContextFromRequest(req, { workflow: "generator_drafts.delete" }));

    await recordActivity({
      admin: req.user && req.user.username ? req.user.username : "admin",
      action: "generator_draft_delete",
      target: String(id),
      status: "success",
      ip: req.ip,
      userAgent: String(req.headers["user-agent"] || ""),
      requestId: req.id || ""
    }).catch(() => {});

    return res.json({ success: true, deleted: id });
  } catch (err) {
    const status = err.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
    if (status >= 500) console.error("GENERATOR DRAFT DELETE ERROR:", err);
    return res.status(status).json({
      success: false,
      ...(err.code && status < 500 ? { code: err.code } : {}),
      ...(err.pendingUpdate ? { pendingUpdate: err.pendingUpdate } : {}),
      ...(err.blockers ? { blockers: err.blockers } : {}),
      ...(err.recommendedAction ? { recommendedAction: err.recommendedAction } : {}),
      message: err.message || "Failed to delete draft"
    });
  }
}

module.exports = {
  listGeneratorDrafts,
  getGeneratorDraft,
  saveGeneratorDraft,
  markGeneratorDraftPublished,
  deleteGeneratorDraft,
  previewGeneratorDraftPublish,
  getGeneratorDraftPublishReadiness,
  resolveGeneratorDraftDateConflict,
  resolveGeneratorDraftLinkConflict,
  getGeneratorDraftReview,
  saveGeneratorDraftReviewContent,
  completeGeneratorDraftReview,
  reopenGeneratorDraftReview
};
