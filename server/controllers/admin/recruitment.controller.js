"use strict";

const recruitmentService = require("../../services/recruitment.service");
const sharedPreviewService = require("../../services/sharedPreview.service");
const { recordActivity } = require("../../services/adminActivity.service");

function adminUsername(req) {
  return req.user && req.user.username ? req.user.username : "admin";
}

const listRecruitmentsHandler = async (req, res) => {
  const { data, pagination } = await recruitmentService.listRecruitments({
    page: req.query.page,
    limit: req.query.limit,
    lifecycle_state: req.query.lifecycle_state,
    cycle_year: req.query.cycle_year,
    search: req.query.search,
    in_trash: req.query.in_trash
  });
  res.json({ success: true, data, pagination });
};

const getRecruitmentHandler = async (req, res) => {
  const row = await recruitmentService.getRecruitment(req.params.id);
  res.json({ success: true, data: row });
};

const getRecruitmentDetailHandler = async (req, res) => {
  const detail = await recruitmentService.getRecruitmentDetail(req.params.id, req.query || {});
  res.json({ success: true, data: detail });
};

const createRecruitmentHandler = async (req, res) => {
  const row = await recruitmentService.createRecruitment(req.body || {});
  await recordActivity({
    admin: adminUsername(req),
    action: "recruitment_create",
    target: String(row.id),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  res.status(201).json({ success: true, data: row });
};

const updateRecruitmentHandler = async (req, res) => {
  const row = await recruitmentService.updateRecruitment(req.params.id, req.body || {});
  await recordActivity({
    admin: adminUsername(req),
    action: "recruitment_update",
    target: String(row.id),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  // Package 4D — refresh the shared preview after an operator-driven update.
  await sharedPreviewService.refreshAfterChange(row.id, "recruitment_update", adminUsername(req));
  res.json({ success: true, data: row });
};

const createManualRecruitmentUpdateHandler = async (req, res) => {
  const recruitmentLifecycleService = require("../../services/recruitmentLifecycle.service");
  const result = await recruitmentLifecycleService.createManualRecruitmentUpdate({
    recruitmentId: req.params.id,
    eventType: req.body && req.body.event_type,
    title: req.body && req.body.title,
    payload: req.body && req.body.payload,
    clientRequestId: req.body && req.body.client_request_id,
    audit: require("../../services/associationAudit.service").auditContextFromRequest(req, {
      workflow: "lifecycle.manual_update"
    })
  });
  if (result.duplicate) {
    return res.status(200).json({ success: true, duplicate: true, data: result });
  }
  await recordActivity({
    admin: adminUsername(req),
    action: "recruitment_manual_update",
    target: String(req.params.id),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  res.status(201).json({ success: true, data: result });
};

const getRecruitmentDeleteCheckHandler = async (req, res) => {
  const recruitmentPermanentDelete = require("../../services/recruitmentPermanentDelete.service");
  const data = await recruitmentPermanentDelete.getDeleteCheck(req.params.id);
  res.json({ success: true, data });
};

const moveRecruitmentToTrashHandler = async (req, res) => {
  const recruitmentTrash = require("../../services/recruitmentTrash.service");
  const { auditContextFromRequest } = require("../../services/associationAudit.service");
  const data = await recruitmentTrash.moveToTrash(req.params.id, req.body || {}, auditContextFromRequest(req, {
    workflow: "recruitment_manager.move_to_trash"
  }));
  res.json({ success: true, data });
};

const restoreRecruitmentFromTrashHandler = async (req, res) => {
  const recruitmentTrash = require("../../services/recruitmentTrash.service");
  const { auditContextFromRequest } = require("../../services/associationAudit.service");
  const data = await recruitmentTrash.restoreFromTrash(req.params.id, req.body || {}, auditContextFromRequest(req, {
    workflow: "recruitment_manager.restore_from_trash"
  }));
  res.json({ success: true, data });
};

const permanentDeleteRecruitmentHandler = async (req, res) => {
  const recruitmentPermanentDelete = require("../../services/recruitmentPermanentDelete.service");
  const { auditContextFromRequest } = require("../../services/associationAudit.service");
  const data = await recruitmentPermanentDelete.permanentDelete(req.params.id, req.body || {}, auditContextFromRequest(req, {
    workflow: "recruitment_manager.permanent_delete"
  }));
  await recordActivity({
    admin: adminUsername(req),
    action: "recruitment_permanent_delete",
    target: String(req.params.id),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  res.json({ success: true, data });
};

module.exports = {
  listRecruitmentsHandler,
  getRecruitmentHandler,
  getRecruitmentDetailHandler,
  createRecruitmentHandler,
  updateRecruitmentHandler,
  createManualRecruitmentUpdateHandler,
  getRecruitmentDeleteCheckHandler,
  moveRecruitmentToTrashHandler,
  restoreRecruitmentFromTrashHandler,
  permanentDeleteRecruitmentHandler
};
