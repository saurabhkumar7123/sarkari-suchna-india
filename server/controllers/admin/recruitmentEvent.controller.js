"use strict";

const recruitmentEventService = require("../../services/recruitmentEvent.service");
const { recordActivity } = require("../../services/adminActivity.service");
const { auditContextFromRequest } = require("../../services/associationAudit.service");

function adminUsername(req) {
  return req.user && req.user.username ? req.user.username : "admin";
}

const listRecruitmentEventsHandler = async (req, res) => {
  const { data, pagination } = await recruitmentEventService.listRecruitmentEvents({
    recruitment_id: req.params.recruitmentId,
    page: req.query.page,
    limit: req.query.limit,
    status: req.query.status
  });
  res.json({ success: true, data, pagination });
};

const getRecruitmentEventHandler = async (req, res) => {
  const row = await recruitmentEventService.getRecruitmentEvent(req.params.id);
  res.json({ success: true, data: row });
};

function eventAudit(req, workflow) {
  const reason = req.body && typeof req.body.reason === "string" ? req.body.reason : undefined;
  return auditContextFromRequest(req, { workflow, reason });
}

function eventInput(body) {
  const rest = { ...(body || {}) };
  delete rest.reason;
  return rest;
}

const createRecruitmentEventHandler = async (req, res) => {
  const row = await recruitmentEventService.createRecruitmentEventByAdmin(
    { ...eventInput(req.body), recruitment_id: req.params.recruitmentId },
    eventAudit(req, "recruitments.event_create")
  );
  await recordActivity({
    admin: adminUsername(req),
    action: "recruitment_event_create",
    target: String(row.id),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  res.status(201).json({ success: true, data: row });
};

const updateRecruitmentEventHandler = async (req, res) => {
  const row = await recruitmentEventService.updateRecruitmentEventByAdmin(req.params.id, eventInput(req.body), eventAudit(req, "recruitments.event_update"));
  await recordActivity({
    admin: adminUsername(req),
    action: "recruitment_event_update",
    target: String(row.id),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  res.json({ success: true, data: row });
};

const deleteRecruitmentEventHandler = async (req, res) => {
  const row = await recruitmentEventService.deleteRecruitmentEvent(
    req.params.id,
    auditContextFromRequest(req, { workflow: "recruitments.event_delete" })
  );
  await recordActivity({
    admin: adminUsername(req),
    action: "recruitment_event_delete",
    target: String(row.id),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  res.json({ success: true, data: row });
};

module.exports = {
  listRecruitmentEventsHandler,
  getRecruitmentEventHandler,
  createRecruitmentEventHandler,
  updateRecruitmentEventHandler,
  deleteRecruitmentEventHandler
};
