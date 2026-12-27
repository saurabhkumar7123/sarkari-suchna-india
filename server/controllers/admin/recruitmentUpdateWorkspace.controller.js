"use strict";

/**
 * Unified recruitment update workflow API: Combined Update Drafts (start / resume / review /
 * discard), Stage + Published Version history, the read-only integrity report and the
 * human-approved backfill. None of these endpoints publishes; Manual Publish stays
 * POST /api/admin/pages with the draft id.
 */

const workspaceService = require("../../services/recruitmentUpdateWorkspace.service");
const stageCorrectionService = require("../../services/recruitmentStageCorrection.service");
const pageVersionService = require("../../services/pageVersion.service");
const integrityService = require("../../services/recruitmentIntegrity.service");
const { auditContextFromRequest } = require("../../services/associationAudit.service");
const { recordActivity } = require("../../services/adminActivity.service");

function sendError(res, err, fallback) {
  const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 500;
  if (status >= 500) console.error(`${fallback.toUpperCase()}:`, err);
  // A 503 with a code is a deliberate "store / migration not applied" refusal, not an internal error.
  const expose = status < 500 || (status === 503 && Boolean(err && err.code));
  return res.status(status).json({
    success: false,
    ...(err && err.code && expose ? { code: err.code } : {}),
    ...(err && err.pendingUpdate ? { pendingUpdate: err.pendingUpdate } : {}),
    ...(err && err.current !== undefined && status < 500 ? { current: err.current } : {}),
    ...(err && err.recruitmentDraftId && expose ? { recruitmentDraftId: err.recruitmentDraftId, generatorHref: err.generatorHref || null } : {}),
    message: expose && err && err.message ? err.message : fallback
  });
}

async function activity(req, action, target, status = "success") {
  await recordActivity({
    admin: req.user && req.user.username ? req.user.username : "admin",
    action,
    target: String(target || ""),
    status,
    ip: req.ip,
    userAgent: String((req.headers && req.headers["user-agent"]) || ""),
    requestId: req.id || ""
  }).catch(() => {});
}

function handler(fallback, fn) {
  return async (req, res) => {
    try {
      return await fn(req, res);
    } catch (err) {
      return sendError(res, err, fallback);
    }
  };
}

const listUpdateWorkspaces = handler("Failed to load pending updates", async (req, res) => {
  const data = await workspaceService.listForRecruitment(req.params.id, { limit: req.query && req.query.limit });
  return res.json({ success: true, data });
});

const startStageUpdate = handler("Failed to start the stage update", async (req, res) => {
  let extraPayload = null;
  const sourceDocumentId = req.body && req.body.source_document_id ? Number(req.body.source_document_id) : null;
  if (sourceDocumentId) {
    const sourceDocuments = require("../../services/sourceDocument.service");
    const rows = await sourceDocuments.listForRecruitment(req.params.id);
    const owned = rows.find((row) => Number(row.id) === sourceDocumentId);
    if (!owned) {
      const err = new Error("That source document is not attached to this recruitment. Nothing was created.");
      err.statusCode = 409;
      err.code = "source_document_recruitment_mismatch";
      throw err;
    }
    extraPayload = { sourceDocumentId, sourceDocumentStage: owned.stage || req.body.event_type };
  }
  const out = await workspaceService.startStageUpdate({
    recruitmentId: req.params.id,
    eventType: req.body.event_type,
    title: req.body.title || null,
    updateText: req.body.update_text || null,
    extraPayload,
    source: req.body.source,
    resume: req.body.resume !== false,
    audit: auditContextFromRequest(req, { workflow: "combined_update.start" })
  });
  if (sourceDocumentId && out.recruitmentEventId) {
    const sourceDocuments = require("../../services/sourceDocument.service");
    await sourceDocuments.associateWithStage({
      id: sourceDocumentId,
      recruitmentId: req.params.id,
      stage: req.body.event_type,
      recruitmentEventId: out.recruitmentEventId
    });
  }
  await activity(req, out.resumed ? "recruitment_update_resumed" : "recruitment_update_started", `${req.params.id}:${out.workspace && out.workspace.id}`);
  return res.status(out.resumed ? 200 : 201).json({
    success: true,
    data: {
      resumed: out.resumed,
      reusedDraft: Boolean(out.reusedDraft),
      attachedExistingDraft: Boolean(out.attachedExistingDraft),
      workspace: out.workspace,
      draftId: out.draft ? Number(out.draft.id) : null,
      recruitmentEventId: out.recruitmentEventId,
      addedRows: out.addedRows || [],
      generatorHref: out.workspace ? out.workspace.generatorHref : null
    }
  });
});

const getUpdateWorkspace = handler("Failed to load the pending update", async (req, res) => {
  return res.json({ success: true, data: await workspaceService.getWorkspace(req.params.workspaceId) });
});

const submitUpdateForReview = handler("Failed to submit the update for review", async (req, res) => {
  const data = await workspaceService.submitForReview(req.params.workspaceId, { audit: auditContextFromRequest(req, { workflow: "combined_update.submit_review" }) });
  await activity(req, "recruitment_update_ready_for_review", req.params.workspaceId);
  return res.json({ success: true, data });
});

const reopenUpdate = handler("Failed to reopen the update", async (req, res) => {
  const data = await workspaceService.reopenForEditing(req.params.workspaceId, { audit: auditContextFromRequest(req, { workflow: "combined_update.reopen" }) });
  return res.json({ success: true, data });
});

const discardUpdate = handler("Failed to discard the update", async (req, res) => {
  const data = await workspaceService.discardWorkspace(req.params.workspaceId, {
    reason: req.body.reason,
    audit: auditContextFromRequest(req, { workflow: "combined_update.discard" })
  });
  await activity(req, "recruitment_update_discarded", req.params.workspaceId);
  return res.json({ success: true, data });
});

const attachDraftToStage = handler("Failed to bind the draft to a stage", async (req, res) => {
  const out = await workspaceService.attachDraftToStage({
    draftId: req.params.draftId,
    recruitmentId: req.body.recruitment_id,
    eventType: req.body.event_type,
    recruitmentEventId: req.body.recruitment_event_id,
    source: "manual_workbench",
    reason: req.body.reason || null,
    audit: auditContextFromRequest(req, { workflow: "combined_update.attach" })
  });
  await activity(req, "recruitment_update_draft_attached", `${req.params.draftId}:${out.workspace && out.workspace.id}`);
  return res.json({
    success: true,
    data: {
      resumed: out.resumed,
      workspace: out.workspace,
      recruitmentEventId: out.recruitmentEventId || null,
      draftId: out.draft ? Number(out.draft.id) : null,
      transferredFromDraftId: out.transferredFromDraftId || null,
      generatorHref: out.workspace ? out.workspace.generatorHref : null
    }
  });
});

const getRecruitmentStageOptions = handler("Failed to load the stage events", async (req, res) => {
  return res.json({ success: true, data: await workspaceService.getStageOptions({ recruitmentId: req.params.id }) });
});

const getStageCorrectionPreview = handler("Failed to load the stage correction preview", async (req, res) => {
  return res.json({ success: true, data: await stageCorrectionService.previewStageCorrection(req.params.id) });
});

const listStageCorrections = handler("Failed to load the stage correction history", async (req, res) => {
  return res.json({ success: true, data: { corrections: await stageCorrectionService.listStageCorrections(req.params.id) } });
});

const correctRecruitmentStage = handler("Failed to correct the recruitment stage", async (req, res) => {
  const data = await stageCorrectionService.correctPublishedStage({
    recruitmentId: req.params.id,
    eventType: req.body.event_type,
    reason: req.body.reason,
    confirm: req.body.confirm === true,
    audit: auditContextFromRequest(req, { workflow: "recruitment.stage.correct", reason: req.body.reason })
  });
  await activity(req, "recruitment_stage_corrected", `${req.params.id}:${data.oldStage && data.oldStage.eventType}->${data.newStage && data.newStage.eventType}`);
  return res.json({ success: true, data });
});

const getDraftStageOptions = handler("Failed to load the stage events", async (req, res) => {
  const data = await workspaceService.getStageOptions({ draftId: req.params.draftId, recruitmentId: req.query && req.query.recruitment_id });
  return res.json({ success: true, data });
});

const getLifecycleHistory = handler("Failed to load the recruitment history", async (req, res) => {
  const recruitmentEventService = require("../../services/recruitmentEvent.service");
  const generatorDraftService = require("../../services/generatorDraft.service");
  const id = req.params.id;
  const [events, workspaces, versions, drafts] = await Promise.all([
    recruitmentEventService.listRecruitmentEvents({ recruitment_id: id, page: 1, limit: 50 }),
    workspaceService.listForRecruitment(id, { limit: 100 }),
    pageVersionService.listForRecruitment(id, { limit: 100 }),
    generatorDraftService.listDraftsByRecruitmentId(id, { limit: 50 })
  ]);
  return res.json({
    success: true,
    data: {
      stageHistory: (events && events.data) || [],
      updates: workspaces,
      pageVersions: versions,
      publishedDrafts: (drafts || [])
        .filter((d) => String(d.status) === "published")
        .map((d) => ({
          id: Number(d.id),
          title: d.title,
          recruitmentEventId: d.recruitment_event_id != null ? Number(d.recruitment_event_id) : null,
          publishedSlug: d.published_slug || null,
          publishedPageId: d.published_page_id != null ? Number(d.published_page_id) : null,
          publishedAt: d.published_at || null
        }))
    }
  });
});

const listRecruitmentPageVersions = handler("Failed to load page versions", async (req, res) => {
  return res.json({ success: true, data: await pageVersionService.listForRecruitment(req.params.id, { limit: req.query && req.query.limit }) });
});

const getPageVersion = handler("Failed to load the page version", async (req, res) => {
  return res.json({ success: true, data: await pageVersionService.getVersion(req.params.versionId) });
});

const comparePageVersion = handler("Failed to compare page versions", async (req, res) => {
  return res.json({ success: true, data: await pageVersionService.compareVersion(req.params.versionId, { against: req.query.against }) });
});

const getIntegrityReport = handler("Failed to build the integrity report", async (req, res) => {
  const report = await integrityService.buildReport();
  if (req.query.format === "csv") {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="recruitment-integrity-${report.generatedAt.slice(0, 10)}.csv"`);
    return res.send(integrityService.reportToCsv(report));
  }
  return res.json({ success: true, data: report });
});

const getBackfillDryRun = handler("Failed to build backfill proposals", async (req, res) => {
  return res.json({ success: true, data: await integrityService.buildBackfillProposals() });
});

const applyBackfillProposal = handler("Failed to apply the backfill proposal", async (req, res) => {
  const data = await integrityService.applyProposal({
    proposalKey: req.body.proposalKey,
    expectedBefore: req.body.expectedBefore,
    confirm: req.body.confirm,
    reason: req.body.reason,
    audit: auditContextFromRequest(req, { workflow: "recruitment_integrity.backfill" })
  });
  await activity(req, "recruitment_backfill_applied", req.body.proposalKey);
  return res.json({ success: true, data });
});

const rollbackBackfillAction = handler("Failed to roll back the backfill action", async (req, res) => {
  const data = await integrityService.rollbackAction(req.params.actionId, {
    confirm: req.body.confirm,
    reason: req.body.reason,
    audit: auditContextFromRequest(req, { workflow: "recruitment_integrity.backfill_rollback" })
  });
  await activity(req, "recruitment_backfill_rolled_back", req.params.actionId);
  return res.json({ success: true, data });
});

const listBackfillActions = handler("Failed to list backfill actions", async (req, res) => {
  return res.json({ success: true, data: { ...(await integrityService.listActions({ limit: req.query && req.query.limit })), enabled: integrityService.isBackfillEnabled() } });
});

module.exports = {
  listUpdateWorkspaces,
  startStageUpdate,
  getUpdateWorkspace,
  submitUpdateForReview,
  reopenUpdate,
  discardUpdate,
  attachDraftToStage,
  getRecruitmentStageOptions,
  getDraftStageOptions,
  getStageCorrectionPreview,
  listStageCorrections,
  correctRecruitmentStage,
  getLifecycleHistory,
  listRecruitmentPageVersions,
  getPageVersion,
  comparePageVersion,
  getIntegrityReport,
  getBackfillDryRun,
  applyBackfillProposal,
  rollbackBackfillAction,
  listBackfillActions
};
