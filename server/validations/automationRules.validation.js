"use strict";

/**
 * Request shapes for /api/admin/automation-rules. Rule definitions themselves are validated by
 * the rule modules (identityRules / stageRules), which return plain-language errors.
 */

const Joi = require("joi");

const reason = Joi.string().allow("", null).max(500);
const definition = Joi.object().unknown(true);
const shortText = Joi.string().allow("", null).max(300);

const saveBody = Joi.object({
  definition: definition.required(),
  expectedRowVersion: Joi.number().integer().min(0).required(),
  reason
});

const resetBody = Joi.object({
  expectedRowVersion: Joi.number().integer().min(0).required(),
  reason
});

const identityInput = Joi.object({
  organization: shortText,
  exam_name: shortText,
  post_name: shortText,
  advertisement_no: shortText,
  recruitment_year: Joi.alternatives(Joi.number().integer().min(1900).max(2999), Joi.string().allow("", null).max(10))
});

const candidate = identityInput.keys({
  id: Joi.number().integer().min(1).required(),
  title: shortText,
  department: shortText,
  cycle_year: Joi.alternatives(Joi.number().integer().min(1900).max(2999), Joi.string().allow("", null).max(10)),
  status: shortText
});

const identityPreviewBody = Joi.object({
  definition: definition.allow(null),
  sampleId: Joi.string().max(40).allow("", null),
  incoming: identityInput.default({}),
  candidates: Joi.array().items(candidate).max(20).default([]),
  useExistingRecruitments: Joi.boolean().default(false)
});

const stagePreviewBody = Joi.object({
  definition: definition.allow(null),
  sampleId: Joi.string().max(40).allow("", null),
  title: shortText,
  url: Joi.string().allow("", null).max(600),
  text: Joi.string().allow("", null).max(20000),
  fields: Joi.object().pattern(Joi.string().max(60), Joi.string().allow("", null).max(300)).max(20).default({}),
  classifierEventType: Joi.string().allow("", null).max(40)
});

const historyQuery = Joi.object({
  kind: Joi.string().valid("identity", "stage").allow(""),
  limit: Joi.number().integer().min(1).max(100).default(20)
});

module.exports = { saveBody, resetBody, identityPreviewBody, stagePreviewBody, historyQuery };
