"use strict";

/**
 * Request schemas for /api/admin/template-builder. validateJoi strips unknown keys, so only
 * the fields listed here reach the service (no mass assignment of status, ids or flags).
 * Template definitions are validated again in depth by templateDefinition.validateDefinition.
 */

const Joi = require("joi");
const { DOCUMENT_FAMILIES } = require("../lib/recruitment/templateBuilder/fieldRegistry");
const { EXCEPTION_REASONS } = require("../lib/recruitment/templateBuilder/fieldValidation");
const { DOCUMENT_TYPES } = require("../lib/recruitment/documentIntelligence/documentClassifier");

const FAMILY_KEYS = DOCUMENT_FAMILIES.map((f) => f.key);
const DOC_TYPES = Object.values(DOCUMENT_TYPES);
const id = Joi.number().integer().positive();
const httpUrl = Joi.string()
  .trim()
  .max(2000)
  .uri({ scheme: ["http", "https"] });
const note = Joi.string().trim().max(1000).allow("", null);

const listTemplatesQuery = Joi.object({
  search: Joi.string().trim().max(120).allow(""),
  family: Joi.string()
    .valid(...FAMILY_KEYS)
    .allow(""),
  scope: Joi.string().valid("universal", "source_profile").allow(""),
  status: Joi.string().valid("draft", "active", "disabled", "archived").allow(""),
  includeSystem: Joi.string().valid("true", "false").default("true"),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(25)
});

const createTemplateBody = Joi.object({
  name: Joi.string().trim().min(3).max(200).required(),
  documentFamily: Joi.string()
    .valid(...FAMILY_KEYS)
    .required(),
  scope: Joi.string().valid("universal", "source_profile").required(),
  sourceName: Joi.string().trim().max(200).allow("", null),
  sourceUrl: Joi.when("scope", {
    is: "source_profile",
    then: httpUrl.required(),
    otherwise: httpUrl.allow("", null)
  }),
  basedOn: Joi.string().trim().max(120).allow("", null),
  definition: Joi.object().unknown(true),
  changeNote: note
});

const updateTemplateBody = Joi.object({
  name: Joi.string().trim().min(3).max(200),
  sourceName: Joi.string().trim().max(200).allow("", null),
  sourceUrl: httpUrl.allow("", null),
  rowVersion: Joi.number().integer().min(1).required()
});

const saveDraftBody = Joi.object({
  definition: Joi.object().unknown(true).required(),
  versionId: id.allow(null),
  changeNote: note
});

const duplicateBody = Joi.object({
  name: Joi.string().trim().min(3).max(200),
  scope: Joi.string().valid("universal", "source_profile"),
  sourceUrl: httpUrl.allow("", null),
  sourceName: Joi.string().trim().max(200).allow("", null),
  versionId: id.allow(null)
});

const testBody = Joi.object({
  versionId: id.allow(null, ""),
  fromRunId: id.allow(null, ""),
  sourceUrl: httpUrl.allow("", null),
  sourceName: Joi.string().trim().max(200).allow("", null),
  documentTypeOverride: Joi.string()
    .valid(...DOC_TYPES)
    .allow("", null)
});

const activateBody = Joi.object({
  versionId: id.required(),
  expectedActiveVersionId: id.allow(null).required(),
  confirm: Joi.boolean().valid(true).required(),
  note
});

const disableBody = Joi.object({
  confirm: Joi.boolean().valid(true).required(),
  note
});

const archiveBody = Joi.object({
  confirm: Joi.boolean().valid(true).required(),
  note
});

const templateDeleteBody = Joi.object({
  confirm: Joi.boolean().valid(true).required()
});

const selectionPreviewQuery = Joi.object({
  sourceUrl: httpUrl.allow("")
});

const compareQuery = Joi.object({ from: id.required(), to: id.required() });

/** "auto" / empty = the live selection rule; otherwise a built-in (system:FAMILY) or saved template id. */
const templateChoiceRef = Joi.string()
  .trim()
  .pattern(/^(?:auto|system:[A-Z_]{3,48}|(?:db:)?\d{1,12})$/)
  .allow("", null);

const processBody = Joi.object({
  sourceName: Joi.string().trim().max(200).allow("", null),
  sourceUrl: httpUrl.allow("", null),
  documentTypeOverride: Joi.string()
    .valid(...DOC_TYPES)
    .allow("", null),
  templateRef: templateChoiceRef,
  templateVersionId: id.allow(null, ""),
  confirm: Joi.string().valid("true").required()
});

const listValue = Joi.array()
  .items(
    Joi.object({
      label: Joi.string().max(160).allow("", null),
      value: Joi.string().max(600).allow("").required()
    })
  )
  .max(40);

const correctionBody = Joi.object({
  revision: Joi.number().integer().min(1).required(),
  action: Joi.string().valid("set", "verify", "choose", "exception", "clear").required(),
  value: Joi.alternatives().try(Joi.string().max(2000).allow(""), listValue),
  page: Joi.number().integer().min(1).max(5000).allow(null, ""),
  evidence: Joi.string().max(400).allow("", null),
  alternativeIndex: Joi.number().integer().min(0).max(10),
  reason: Joi.string().valid(...EXCEPTION_REASONS),
  note: Joi.string().max(500).allow("", null)
});

const mappingBody = Joi.object({
  revision: Joi.number().integer().min(1).required(),
  alias: Joi.string().trim().min(2).max(120).required(),
  remove: Joi.boolean().default(false)
});

const documentTypeBody = Joi.object({
  revision: Joi.number().integer().min(1).required(),
  documentType: Joi.string()
    .valid(...DOC_TYPES)
    .allow(null, "")
});

const matchBody = Joi.object({
  revision: Joi.number().integer().min(1).required(),
  action: Joi.string().valid("select", "confirm_new", "clear").required(),
  recruitmentId: Joi.when("action", {
    is: "select",
    then: id.required(),
    otherwise: Joi.forbidden()
  }),
  note: Joi.string().max(500).allow("", null)
});

const revisionBody = Joi.object({ revision: Joi.number().integer().min(1).required() });

const discardBody = Joi.object({ revision: Joi.number().integer().min(1) });

const acknowledgeBody = Joi.object({
  revision: Joi.number().integer().min(1).required(),
  note: Joi.string().trim().min(10).max(500).required()
});

const createDraftBody = Joi.object({
  revision: Joi.number().integer().min(1).required(),
  confirm: Joi.boolean().valid(true).required(),
  confirmDuplicate: Joi.boolean().default(false),
  note: Joi.string().max(500).allow("", null),
  // Stage chosen by the person for an existing recruitment (never derived from the template).
  eventType: Joi.string().trim().lowercase().valid(...require("../lib/recruitment/stageCompatibility").STAGE_EVENT_TYPES).allow(null, "").empty("")
});

const draftCorrectionBody = Joi.object({
  revision: Joi.number().integer().min(1),
  kind: Joi.string().valid("field", "match", "acknowledge_extraction").required(),
  key: Joi.when("kind", {
    is: "field",
    then: Joi.string()
      .pattern(/^[a-z][a-z0-9_]{1,63}$/)
      .required(),
    otherwise: Joi.forbidden()
  }),
  action: Joi.when("kind", {
    is: "field",
    then: Joi.string().valid("set", "verify", "choose", "exception", "clear").required(),
    otherwise: Joi.when("kind", {
      is: "match",
      then: Joi.string().valid("select", "confirm_new").required(),
      otherwise: Joi.forbidden()
    })
  }),
  value: Joi.alternatives().try(Joi.string().max(2000).allow(""), listValue),
  page: Joi.number().integer().min(1).max(5000).allow(null, ""),
  evidence: Joi.string().max(400).allow("", null),
  alternativeIndex: Joi.number().integer().min(0).max(10),
  reason: Joi.string().valid(...EXCEPTION_REASONS),
  recruitmentId: id,
  note: Joi.string().max(500).allow("", null),
  rerenderBody: Joi.boolean().default(false),
  confirmReplaceManualEdits: Joi.boolean().default(false)
});

const suggestionDecisionBody = Joi.object({
  decision: Joi.string().valid("accept", "reject").required(),
  name: Joi.string().trim().min(3).max(200),
  note
});

const listRunsQuery = Joi.object({
  templateId: id,
  purpose: Joi.string().valid("template_test", "generator_preview"),
  status: Joi.string().valid("previewed", "creating_draft", "draft_created", "discarded", "failed"),
  archived: Joi.boolean().default(false),
  limit: Joi.number().integer().min(1).max(100).default(25)
});

const runArchiveBody = Joi.object({
  confirm: Joi.boolean().valid(true).required(),
  note
});

const runRestoreBody = Joi.object({
  confirm: Joi.boolean().valid(true).required()
});

/** confirmRunId must repeat the run id from the URL: a dialog for one run can't delete another. */
const runDeleteBody = Joi.object({
  confirm: Joi.boolean().valid(true).required(),
  confirmRunId: id.required(),
  note
});

const listSuggestionsQuery = Joi.object({
  status: Joi.string().valid("pending", "accepted", "rejected").allow("")
});

const auditQuery = Joi.object({
  templateId: id,
  entity: Joi.string().valid("template", "version", "run", "suggestion", "draft"),
  entityId: id,
  limit: Joi.number().integer().min(1).max(200).default(50)
});

module.exports = {
  listTemplatesQuery,
  createTemplateBody,
  updateTemplateBody,
  saveDraftBody,
  duplicateBody,
  testBody,
  activateBody,
  disableBody,
  archiveBody,
  templateDeleteBody,
  selectionPreviewQuery,
  compareQuery,
  processBody,
  correctionBody,
  mappingBody,
  documentTypeBody,
  matchBody,
  revisionBody,
  discardBody,
  acknowledgeBody,
  createDraftBody,
  draftCorrectionBody,
  suggestionDecisionBody,
  listRunsQuery,
  runArchiveBody,
  runRestoreBody,
  runDeleteBody,
  listSuggestionsQuery,
  auditQuery
};
