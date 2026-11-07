"use strict";

/**
 * /api/admin/draft-templates handlers. Thin: request shapes are validated by the routes (Joi),
 * template definitions and every rule by the service.
 */

const logger = require("../../utils/logger");
const { getDraftTemplateService } = require("../../services/draftTemplate.service");
const { recordActivity } = require("../../services/adminActivity.service");

function service() {
  return getDraftTemplateService();
}

function send(res, data, status = 200) {
  return res.status(status).json({ success: true, data });
}

function fail(res, err) {
  const status = err && err.statusCode ? err.statusCode : 500;
  if (status >= 500 && status !== 503) logger.error("draft-templates: request failed", { message: err && err.message, code: err && err.code });
  const body = { success: false, message: status >= 500 && status !== 503 ? "Draft template request failed" : err.message, code: err.code || null };
  if (err.errors) body.errors = err.errors;
  if (err.blockers) body.blockers = err.blockers;
  if (err.canArchive !== undefined) body.canArchive = err.canArchive;
  if (err.rowVersion) body.rowVersion = err.rowVersion;
  if (err.updatedAt) body.updatedAt = err.updatedAt;
  return res.status(status).json(body);
}

function wrap(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      fail(res, err);
    }
  };
}

function activity(req, action, target) {
  return recordActivity({
    admin: req.user && req.user.username ? req.user.username : "admin",
    action,
    target: String(target),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
}

const id = (req) => Number(req.params.id);

module.exports = {
  meta: wrap(async (req, res) => send(res, await service().meta())),
  list: wrap(async (req, res) => send(res, await service().listTemplates(req.query))),
  get: wrap(async (req, res) => send(res, await service().getTemplate(req.params.ref))),
  forStage: wrap(async (req, res) => send(res, await service().resolveForStage(req.params.stage))),
  create: wrap(async (req, res) => {
    const data = await service().createTemplate(req.body, req.user);
    await activity(req, "draft_template_created", data.id);
    return send(res, data, 201);
  }),
  save: wrap(async (req, res) => {
    const data = await service().saveTemplate(id(req), req.body, req.user);
    if (!data.saved.unchanged) await activity(req, "draft_template_saved", req.params.id);
    return send(res, data);
  }),
  setDefault: wrap(async (req, res) => {
    const data = await service().setDefault(id(req), req.body, req.user);
    await activity(req, "draft_template_made_default", req.params.id);
    return send(res, data);
  }),
  clearDefault: wrap(async (req, res) => send(res, await service().clearDefault(id(req), req.body, req.user))),
  archive: wrap(async (req, res) => send(res, await service().archive(id(req), req.body, req.user))),
  unarchive: wrap(async (req, res) => send(res, await service().unarchive(id(req), req.body, req.user))),
  versions: wrap(async (req, res) => send(res, (await service().getTemplate(req.params.id)).versions)),
  version: wrap(async (req, res) => send(res, await service().getVersion(id(req), Number(req.params.versionId)))),
  restoreVersion: wrap(async (req, res) => send(res, await service().restoreVersion(id(req), Number(req.params.versionId), req.body, req.user))),
  deleteCheck: wrap(async (req, res) => send(res, await service().getTemplateDeleteCheck(id(req)))),
  remove: wrap(async (req, res) => {
    const data = await service().deleteTemplate(id(req), req.body, req.user);
    await activity(req, "draft_template_deleted", req.params.id);
    return send(res, data);
  }),
  versionDeleteCheck: wrap(async (req, res) => send(res, await service().getVersionDeleteCheck(id(req), Number(req.params.versionId)))),
  removeVersion: wrap(async (req, res) => {
    const data = await service().deleteVersion(id(req), Number(req.params.versionId), req.body, req.user);
    await activity(req, "draft_template_version_deleted", `${req.params.id}/version ${req.params.versionId}`);
    return send(res, data);
  }),
  preview: wrap(async (req, res) => send(res, await service().preview(req.body))),
  layout: wrap(async (req, res) => send(res, await service().layout(req.body))),
  check: wrap(async (req, res) => send(res, await service().check(req.body))),
  stageUpdateCandidates: wrap(async (req, res) => send(res, await service().stageUpdateCandidates(Number(req.params.draftId)))),
  stageUpdate: wrap(async (req, res) => {
    const data = await service().stageUpdate(req.body, req.user);
    await activity(req, "generator_draft_stage_update", req.body.draftId);
    return send(res, data);
  }),
  audit: wrap(async (req, res) => send(res, await service().listAudit(req.query)))
};
