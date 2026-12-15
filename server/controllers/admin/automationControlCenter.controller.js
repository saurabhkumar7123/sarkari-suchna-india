"use strict";

const automationControlCenterService = require("../../services/automationControlCenter.service");
const automationControlsDetailService = require("../../services/automationControlsDetail.service");
const sourceFlowStatusService = require("../../services/sourceFlowStatus.service");
const operatorCenter = require("../../services/automationOperatorCenter.service");
const botHealth = require("../../services/botHealth.service");
const { recordActivity } = require("../../services/adminActivity.service");
const { auditContextFromRequest } = require("../../services/associationAudit.service");

function adminUsername(req) {
  return req.user && req.user.username ? req.user.username : "admin";
}

async function logAction(req, action, target, status = "success") {
  await recordActivity({
    admin: adminUsername(req),
    action,
    target: target != null ? String(target) : "",
    status,
    ip: req.ip,
    userAgent: String((req.headers && req.headers["user-agent"]) || ""),
    requestId: req.id || ""
  }).catch(() => {});
}

async function getAccSnapshotHandler(req, res) {
  const data = await automationControlCenterService.getAccSnapshot();
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data });
}

async function listSourcesHandler(req, res) {
  const result = await automationControlCenterService.listSources(req.query || {});
  res.json({ success: true, data: result.data, pagination: result.pagination });
}

async function getSourceHandler(req, res) {
  const data = await automationControlCenterService.getSourceById(req.params.id);
  res.json({ success: true, data });
}

async function createSourceHandler(req, res) {
  const data = await automationControlCenterService.createSource(req.body || {});
  await logAction(req, "automation_source_create", data.id);
  res.status(201).json({ success: true, data });
}

async function updateSourceHandler(req, res) {
  const data = await automationControlCenterService.updateSource(req.params.id, req.body || {});
  await logAction(req, "automation_source_update", data.id);
  res.json({ success: true, data });
}

async function deleteSourceHandler(req, res) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  try {
    const data = await automationControlCenterService.deleteSourceById(req.params.id, {
      actor: auditContextFromRequest(req, { workflow: "automation_control_center.source_delete" }),
      confirm: body.confirm,
      confirmSourceId: body.confirmSourceId,
      reason: body.reason
    });
    await logAction(req, "automation_source_delete", req.params.id);
    res.json({ success: true, data });
  } catch (err) {
    await logAction(req, "automation_source_delete", req.params.id, "fail");
    throw err;
  }
}

async function verifySourceHandler(req, res) {
  const data = await automationControlCenterService.verifySourceInput(req.body || {});
  await logAction(req, "automation_source_verify", data.exactUrl || "");
  res.json({ success: true, data });
}

async function verifySourceByIdHandler(req, res) {
  const data = await automationControlCenterService.verifySourceById(req.params.id);
  await logAction(req, "automation_source_verify", req.params.id);
  res.json({ success: true, data });
}

async function enableSourceHandler(req, res) {
  const data = await automationControlCenterService.setSourceEnabled(req.params.id, true);
  await logAction(req, "automation_source_enable", req.params.id);
  res.json({ success: true, data });
}

async function disableSourceHandler(req, res) {
  const data = await automationControlCenterService.setSourceEnabled(req.params.id, false);
  await logAction(req, "automation_source_disable", req.params.id);
  res.json({ success: true, data });
}

async function runSourceCheckHandler(req, res) {
  const data = await automationControlCenterService.runSourceCheck(req.params.id);
  await logAction(req, "automation_source_run_check", req.params.id);
  res.json({ success: true, data });
}

async function getSettingsHandler(_req, res) {
  const data = automationControlCenterService.getSettings();
  res.json({ success: true, data });
}

async function updateSettingsHandler(req, res) {
  const data = automationControlCenterService.saveSettings(req.body || {});
  await logAction(req, "automation_settings_update", "automation_settings");
  res.json({ success: true, data });
}

async function getDashboardHandler(_req, res) {
  const data = await automationControlCenterService.getDashboardSummary();
  res.json({ success: true, data });
}

async function listWorkflowHandler(req, res) {
  const result = await automationControlCenterService.listWorkflowItems(req.query || {});
  res.json({ success: true, data: result.data, pagination: result.pagination });
}

async function listAuditHandler(req, res) {
  const result = await automationControlCenterService.listAuditEntries(req.query || {});
  res.json({ success: true, data: result.data, pagination: result.pagination });
}

function getControlsHandler(_req, res) {
  const data = automationControlCenterService.getPublishingControlState();
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data });
}

async function getControlsComponentsHandler(_req, res) {
  const data = await automationControlsDetailService.getControlsComponentDetails();
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data });
}

async function updateControlsHandler(req, res) {
  const body = { ...(req.body || {}), updatedBy: adminUsername(req) };
  const before = automationControlCenterService.getPublishingControlState();
  const data = automationControlCenterService.updatePublishingControls(body);
  const changed = Object.keys(body || {})
    .filter((key) => body[key] !== undefined && key !== "updatedBy")
    .map((key) => `${key}=${body[key]}`)
    .join(",");
  await logAction(
    req,
    "automation_controls_update",
    `publishing_controls:${changed || "none"};dormant:${before.dormant}->${data.dormant};mode:${
      (before.controlPlane && before.controlPlane.mode) || "?"
    }->${(data.controlPlane && data.controlPlane.mode) || "?"}`
  );
  res.json({ success: true, data });
}

function getControlPlaneHandler(_req, res) {
  const data = automationControlCenterService.getControlPlaneSnapshot();
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data });
}

async function emergencyStopHandler(req, res) {
  const data = automationControlCenterService.engageEmergencyStop({
    updatedBy: adminUsername(req)
  });
  await logAction(req, "automation_emergency_stop", "engaged");
  res.json({ success: true, data });
}

async function clearEmergencyStopHandler(req, res) {
  const data = automationControlCenterService.clearEmergencyStop({
    updatedBy: adminUsername(req)
  });
  await logAction(req, "automation_emergency_stop", "cleared");
  res.json({ success: true, data });
}

function getDryRunStatusHandler(_req, res) {
  const data = automationControlCenterService.getDryRunStatus();
  res.json({ success: true, data });
}

async function runDryRunBatchHandler(req, res) {
  const data = await automationControlCenterService.runDryRunBatch(req.body || {});
  await logAction(req, "automation_dry_run_batch", `count=${data.count || 0}`);
  res.json({ success: true, data });
}

async function getBotHealthHandler(req, res) {
  const fresh = String(req.query.fresh || "") === "1";
  const data = await botHealth.getBotHealth({ fresh });
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data });
}

async function getSourceFlowStatusHandler(_req, res) {
  const data = await sourceFlowStatusService.getSourceFlowStatus();
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data });
}

async function getOperatorCenterHandler(_req, res) {
  const data = await operatorCenter.getOperatorCenter();
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data });
}

async function getSourceActivityHandler(req, res) {
  const data = await operatorCenter.getSourceActivity(req.params.id);
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data });
}

async function updateMonitoringPermissionHandler(req, res) {
  const data = await operatorCenter.updateMonitoringPermission(req.params.id, req.body || {});
  if (data && data.changed === true) {
    await logAction(req, "automation_monitoring_permission", `${req.params.id}:${data.reason || ""}`);
  }
  res.json({ success: data && data.ok === true, data, message: data && data.reasonPlain });
}

async function removePhantomAllowlistHandler(req, res) {
  const data = await operatorCenter.removePhantomAllowlistIds(req.body || {});
  if (data && data.changed === true) {
    await logAction(req, "automation_allowlist_phantom_removal", `removed=${data.removed || 0}`);
  }
  res.json({ success: data && data.ok === true, data, message: data && data.reasonPlain });
}

async function runSourceDryRunHandler(req, res) {
  const data = await automationControlCenterService.runSourceDryRun(req.params.id);
  await logAction(req, "automation_dry_run_source", req.params.id);
  res.json({ success: true, data });
}

module.exports = {
  getAccSnapshotHandler,
  listSourcesHandler,
  getSourceHandler,
  createSourceHandler,
  updateSourceHandler,
  deleteSourceHandler,
  verifySourceHandler,
  verifySourceByIdHandler,
  enableSourceHandler,
  disableSourceHandler,
  runSourceCheckHandler,
  getSettingsHandler,
  updateSettingsHandler,
  getDashboardHandler,
  listWorkflowHandler,
  listAuditHandler,
  getControlsHandler,
  getControlsComponentsHandler,
  updateControlsHandler,
  getControlPlaneHandler,
  emergencyStopHandler,
  clearEmergencyStopHandler,
  getDryRunStatusHandler,
  runDryRunBatchHandler,
  runSourceDryRunHandler,
  getBotHealthHandler,
  getSourceFlowStatusHandler,
  getOperatorCenterHandler,
  getSourceActivityHandler,
  updateMonitoringPermissionHandler,
  removePhantomAllowlistHandler
};
