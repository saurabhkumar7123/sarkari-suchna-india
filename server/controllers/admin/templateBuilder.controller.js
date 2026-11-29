"use strict";

/**
 * /api/admin/template-builder handlers. Thin: validation happens in the route (Joi) and the
 * service; uploaded temp files are always removed here.
 */

const fs = require("fs");
const logger = require("../../utils/logger");
const { getTemplateBuilderService } = require("../../services/templateBuilder.service");

function service() {
  return getTemplateBuilderService();
}

function send(res, data, status = 200) {
  return res.status(status).json({ success: true, data });
}

function fail(res, err) {
  const status = err && err.statusCode ? err.statusCode : 500;
  if (status >= 500)
    logger.error("template-builder: request failed", {
      message: err && err.message,
      code: err && err.code
    });
  const body = {
    success: false,
    message: status >= 500 ? "Template Builder request failed" : err.message,
    code: err.code || null
  };
  if (err.errors) body.errors = err.errors;
  if (err.duplicate) body.duplicate = err.duplicate;
  if (err.draftId) body.draftId = err.draftId;
  if (err.holderId) body.holderId = err.holderId;
  if (err.blockers) body.blockers = err.blockers;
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

async function removeTemp(file) {
  if (file && file.path) await fs.promises.unlink(file.path).catch(() => {});
}

function validateBody(schema, body) {
  const { error, value } = schema.validate(body || {}, {
    abortEarly: false,
    stripUnknown: true,
    convert: true
  });
  if (error) {
    const err = new Error("Validation failed");
    err.statusCode = 400;
    err.errors = error.details.map((d) => ({ field: d.path.join("."), message: d.message }));
    throw err;
  }
  return value;
}

const v = require("../../validations/templateBuilder.validation");

module.exports = {
  meta: wrap(async (req, res) => send(res, await service().meta())),
  listTemplates: wrap(async (req, res) => send(res, await service().listTemplates(req.query))),
  getTemplate: wrap(async (req, res) => send(res, await service().getTemplate(req.params.ref))),
  createTemplate: wrap(async (req, res) =>
    send(res, await service().createTemplate(req.body, req.user), 201)
  ),
  updateTemplate: wrap(async (req, res) =>
    send(res, await service().updateTemplateMeta(Number(req.params.id), req.body, req.user))
  ),
  saveDraft: wrap(async (req, res) =>
    send(res, await service().saveDraftVersion(Number(req.params.id), req.body, req.user))
  ),
  duplicateTemplate: wrap(async (req, res) =>
    send(res, await service().duplicateTemplate(req.params.ref, req.body, req.user), 201)
  ),
  activate: wrap(async (req, res) =>
    send(res, await service().activateVersion(Number(req.params.id), req.body, req.user))
  ),
  disable: wrap(async (req, res) =>
    send(res, await service().disableTemplate(Number(req.params.id), req.body, req.user))
  ),
  archive: wrap(async (req, res) =>
    send(res, await service().archiveTemplate(Number(req.params.id), req.body, req.user))
  ),
  templateDeleteCheck: wrap(async (req, res) =>
    send(res, await service().getTemplateDeleteCheck(Number(req.params.id)))
  ),
  deleteTemplate: wrap(async (req, res) =>
    send(res, await service().deleteTemplate(Number(req.params.id), req.body, req.user))
  ),
  selectionPreview: wrap(async (req, res) =>
    send(res, await service().previewSelection(req.query))
  ),
  compare: wrap(async (req, res) =>
    send(res, await service().compareVersions(Number(req.params.id), req.query.from, req.query.to))
  ),

  testTemplate: async (req, res) => {
    try {
      const body = validateBody(v.testBody, req.body);
      const data = await service().testTemplate(
        req.params.ref,
        { ...body, file: req.file || null },
        req.user
      );
      return send(res, data, 201);
    } catch (err) {
      return fail(res, err);
    } finally {
      await removeTemp(req.file);
    }
  },

  processPdf: async (req, res) => {
    try {
      const body = validateBody(v.processBody, req.body);
      if (!req.file)
        return fail(res, Object.assign(new Error("Choose a PDF file first"), { statusCode: 400 }));
      const data = await service().processPdf({ ...body, file: req.file }, req.user);
      return send(res, data, 201);
    } catch (err) {
      return fail(res, err);
    } finally {
      await removeTemp(req.file);
    }
  },

  listRuns: wrap(async (req, res) => send(res, await service().listRuns(req.query))),
  getRun: wrap(async (req, res) => send(res, await service().getRunView(Number(req.params.id)))),
  getRunPage: wrap(async (req, res) =>
    send(res, await service().getRunPage(Number(req.params.id), Number(req.params.page)))
  ),
  getRunSample: wrap(async (req, res) => {
    const { buffer } = await service().getRunSample(Number(req.params.id));
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="sample.pdf"',
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "sandbox; default-src 'none'; object-src 'self'; plugin-types application/pdf"
    });
    res.send(buffer);
  }),
  correctField: wrap(async (req, res) =>
    send(
      res,
      await service().correctRunField(Number(req.params.id), req.params.key, req.body, req.user)
    )
  ),
  mapping: wrap(async (req, res) =>
    send(
      res,
      await service().addMappingHint(Number(req.params.id), req.params.key, req.body, req.user)
    )
  ),
  documentType: wrap(async (req, res) =>
    send(res, await service().setDocumentType(Number(req.params.id), req.body, req.user))
  ),
  match: wrap(async (req, res) =>
    send(res, await service().setRunMatch(Number(req.params.id), req.body, req.user))
  ),
  acknowledge: wrap(async (req, res) =>
    send(res, await service().acknowledgeExtraction(Number(req.params.id), req.body, req.user))
  ),
  rerunExtraction: wrap(async (req, res) =>
    send(res, await service().rerunExtraction(Number(req.params.id), req.body, req.user))
  ),
  revalidate: wrap(async (req, res) =>
    send(res, await service().revalidateRun(Number(req.params.id), req.body, req.user))
  ),
  discard: wrap(async (req, res) =>
    send(res, await service().discardRun(Number(req.params.id), req.user, req.body || {}))
  ),
  runDeleteCheck: wrap(async (req, res) =>
    send(res, await service().getRunDeleteCheck(Number(req.params.id)))
  ),
  archiveRun: wrap(async (req, res) =>
    send(res, await service().archiveRun(Number(req.params.id), req.body, req.user))
  ),
  restoreRun: wrap(async (req, res) =>
    send(res, await service().restoreRun(Number(req.params.id), req.body, req.user))
  ),
  deleteRun: wrap(async (req, res) =>
    send(res, await service().deleteRun(Number(req.params.id), req.body, req.user))
  ),
  createDraft: wrap(async (req, res) => {
    const out = await service().createDraftFromRun(Number(req.params.id), req.body, req.user);
    return send(res, out, out.created ? 201 : 200);
  }),
  getDraft: wrap(async (req, res) =>
    send(res, await service().getDraftState(Number(req.params.draftId)))
  ),
  correctDraft: wrap(async (req, res) =>
    send(res, await service().correctDraft(Number(req.params.draftId), req.body, req.user))
  ),
  listSuggestions: wrap(async (req, res) => send(res, await service().listSuggestions(req.query))),
  decideSuggestion: wrap(async (req, res) =>
    send(res, await service().decideSuggestion(Number(req.params.id), req.body, req.user))
  ),
  listAudit: wrap(async (req, res) => send(res, await service().listAudit(req.query)))
};
