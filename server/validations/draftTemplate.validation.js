"use strict";

/**
 * Request shapes for /api/admin/draft-templates. The template definition itself is validated by
 * lib/recruitment/draftTemplates/definition.js (structure, labels, stage rules).
 */

const Joi = require("joi");
const { STAGE_KEYS, LIMITS } = require("../lib/recruitment/draftTemplates/definition");

const TEXT_MAX = 500000;
const REF_RE = /^(?:builtin:[A-Z_]{3,32}|\d{1,12})$/;

const stage = Joi.string().valid(...STAGE_KEYS);
const rowVersion = Joi.number().integer().min(1).required();
const definition = Joi.object().unknown(true);
const name = Joi.string().trim().min(3).max(LIMITS.name);
const description = Joi.string().trim().allow("").max(LIMITS.description);
const changeNote = Joi.string().trim().allow("").max(500);
const templateRef = Joi.string().pattern(REF_RE);
const versionId = Joi.number().integer().min(1).allow(null);
const text = Joi.string().allow("").max(TEXT_MAX);

module.exports = {
  listQuery: Joi.object({ stage: stage.optional(), status: Joi.string().valid("available", "archived").optional() }),
  createBody: Joi.object({
    name: name.required(),
    description: description.default(""),
    stage: stage.required(),
    definition: definition.required(),
    basedOn: templateRef.allow(null).optional(),
    changeNote: changeNote.optional()
  }),
  saveBody: Joi.object({
    expectedRowVersion: rowVersion,
    name: name.optional(),
    description: description.optional(),
    definition: definition.optional(),
    changeNote: changeNote.optional()
  }),
  rowVersionBody: Joi.object({ expectedRowVersion: rowVersion }),
  // The confirmed id must repeat the id in the URL: a dialog for one record can't delete another.
  templateDeleteBody: Joi.object({ confirm: Joi.boolean().valid(true).required(), confirmTemplateId: Joi.number().integer().min(1).required(), expectedRowVersion: rowVersion }),
  versionDeleteBody: Joi.object({ confirm: Joi.boolean().valid(true).required(), confirmVersionId: Joi.number().integer().min(1).required(), expectedRowVersion: rowVersion }),
  previewBody: Joi.object({ definition: definition.required() }),
  layoutBody: Joi.object({
    ref: templateRef.optional(),
    versionId: versionId.optional(),
    stage: stage.optional(),
    text: text.default(""),
    mode: Joi.string().valid("order", "stage").default("order"),
    addRows: Joi.boolean().default(true),
    includeOptional: Joi.array().items(Joi.string().pattern(/^[a-z][a-z0-9_]{1,47}$/)).max(LIMITS.sections).default([])
  }).or("ref", "stage"),
  checkBody: Joi.object({
    ref: templateRef.optional(),
    versionId: versionId.optional(),
    stage: stage.optional(),
    text: text.default("")
  }).or("ref", "stage"),
  stageUpdateBody: Joi.object({
    draftId: Joi.number().integer().min(1).required(),
    ref: templateRef.optional(),
    versionId: versionId.optional(),
    stage: stage.optional(),
    baseText: text.allow(null).optional(),
    updateText: text.allow(null).optional(),
    sourceDraftId: Joi.number().integer().min(1).allow(null).optional(),
    expectedUpdatedAt: Joi.string().isoDate().allow(null).optional(),
    addRows: Joi.boolean().default(true)
  })
    .or("ref", "stage")
    .oxor("updateText", "sourceDraftId"),
  auditQuery: Joi.object({
    templateId: Joi.number().integer().min(1).optional(),
    draftId: Joi.number().integer().min(1).optional(),
    limit: Joi.number().integer().min(1).max(200).optional()
  })
};
