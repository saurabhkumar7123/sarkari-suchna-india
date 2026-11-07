"use strict";

const Joi = require("joi");

const reason = Joi.string().trim().min(10).max(500).required();

/** Standalone Pages → Confirm as Standalone. */
const confirmStandaloneBody = Joi.object({
  classification: Joi.string().valid("standalone").required(),
  reason,
  confirm: Joi.boolean().valid(true).required()
})
  .required()
  .unknown(false);

/** Recruitment Details → Canonical Page → Take Offline / Restore. */
const canonicalPageActionBody = Joi.object({
  page_id: Joi.number().integer().min(1).required(),
  reason,
  confirm: Joi.boolean().valid(true).required()
})
  .required()
  .unknown(false);

/** Recruitment Details → Canonical Page → HTML recovery (rewrites the file from the stored row only). */
const canonicalPageRecoveryBody = Joi.object({
  page_id: Joi.number().integer().min(1).required(),
  expectedContentSha256: Joi.string().trim().pattern(/^[a-f0-9]{64}$/).optional()
})
  .required()
  .unknown(false);

module.exports = {
  confirmStandaloneBody,
  canonicalPageActionBody,
  canonicalPageRecoveryBody
};
