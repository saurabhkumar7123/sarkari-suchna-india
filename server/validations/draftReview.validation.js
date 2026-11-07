"use strict";

const Joi = require("joi");

/** Draft Review requests. Unknown keys are stripped by validateJoi, so no other payload key can be written. */

const revision = Joi.string().trim().lowercase().pattern(/^[a-f0-9]{64}$/).required();

const contentBody = Joi.object({
  revision,
  fields: Joi.object({
    title: Joi.string().allow("").max(500),
    data: Joi.string().allow("").max(500000),
    lastDate: Joi.string().trim().allow("", null).max(40),
    post_name: Joi.string().allow("").max(512),
    total_posts: Joi.string().allow("").max(64),
    advertisement_no: Joi.string().allow("").max(128)
  })
    .min(1)
    .required()
});

const completeBody = Joi.object({
  revision,
  note: Joi.string().allow("", null).max(500)
});

const reopenBody = Joi.object({
  revision,
  reason: Joi.string().min(10).max(500).required()
});

module.exports = { contentBody, completeBody, reopenBody };
