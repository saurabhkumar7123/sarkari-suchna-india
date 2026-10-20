"use strict";

const Joi = require("joi");

const pageHtmlRecoverySchema = Joi.object({
  confirm: Joi.boolean().valid(true).required(),
  expectedContentSha256: Joi.string().trim().lowercase().pattern(/^[a-f0-9]{64}$/).allow("", null).optional()
})
  .required()
  .unknown(false);

const pageHtmlConsistencyQuerySchema = Joi.object({
  limit: Joi.number().integer().min(1).max(1000).optional()
})
  .optional()
  .default({})
  .unknown(false);

module.exports = { pageHtmlRecoverySchema, pageHtmlConsistencyQuerySchema };
