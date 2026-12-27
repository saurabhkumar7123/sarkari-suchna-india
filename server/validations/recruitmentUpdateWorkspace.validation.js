"use strict";

const Joi = require("joi");
const { STAGE_EVENT_TYPES } = require("../lib/recruitment/stageCompatibility");

const reason = Joi.string().trim().min(10).max(500);

const startStageUpdateBody = Joi.object({
  event_type: Joi.string().trim().lowercase().valid(...STAGE_EVENT_TYPES).required(),
  title: Joi.string().trim().max(500).allow("").optional(),
  update_text: Joi.string().allow("").max(500000).optional(),
  resume: Joi.boolean().default(true),
  source: Joi.string().trim().valid("recruitment_detail", "manual_workbench", "generator", "review_center", "draft_templates").default("recruitment_detail"),
  source_document_id: Joi.number().integer().positive().optional()
})
  .required()
  .unknown(false);

const discardBody = Joi.object({ reason: reason.required() }).required().unknown(false);

const emptyBody = Joi.object({}).unknown(false);

const compareQuery = Joi.object({
  against: Joi.alternatives().try(Joi.string().valid("current"), Joi.string().pattern(/^[1-9]\d{0,11}$/)).default("current")
}).unknown(false);

const reportQuery = Joi.object({ format: Joi.string().valid("json", "csv").default("json") }).unknown(false);

const backfillApplyBody = Joi.object({
  proposalKey: Joi.string().trim().max(160).required(),
  expectedBefore: Joi.object({
    recruitmentId: Joi.number().integer().positive().allow(null).required(),
    recruitmentEventId: Joi.number().integer().positive().allow(null).required()
  }).required(),
  confirm: Joi.boolean().valid(true).required(),
  reason: reason.required()
})
  .required()
  .unknown(false);

const backfillRollbackBody = Joi.object({
  confirm: Joi.boolean().valid(true).required(),
  reason: reason.required()
})
  .required()
  .unknown(false);

// An existing pending event (recruitment_event_id) carries its own stage; event_type then only has to match.
const attachStageBody = Joi.object({
  recruitment_id: Joi.number().integer().positive().required(),
  recruitment_event_id: Joi.number().integer().positive().optional(),
  event_type: Joi.string()
    .trim()
    .lowercase()
    .valid(...STAGE_EVENT_TYPES)
    .when("recruitment_event_id", { is: Joi.exist(), then: Joi.optional(), otherwise: Joi.required() }),
  reason: Joi.string().trim().max(500).allow("").optional()
})
  .required()
  .unknown(false);

const stageOptionsQuery = Joi.object({
  recruitment_id: Joi.number().integer().positive().optional()
}).unknown(false);

const correctStageBody = Joi.object({
  event_type: Joi.string().trim().lowercase().valid(...STAGE_EVENT_TYPES).required(),
  reason: reason.required(),
  confirm: Joi.boolean().valid(true).required()
})
  .required()
  .unknown(false);

module.exports = {
  startStageUpdateBody,
  discardBody,
  emptyBody,
  compareQuery,
  reportQuery,
  backfillApplyBody,
  backfillRollbackBody,
  attachStageBody,
  stageOptionsQuery,
  correctStageBody
};
