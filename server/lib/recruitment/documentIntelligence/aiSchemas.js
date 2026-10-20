"use strict";

/**
 * Strict JSON Schemas for the two structured AI calls.
 *
 * Call 1: document classification + identity.
 * Call 2: stage-specific facts (schema chosen by document type).
 *
 * Every fact is an evidence envelope { value, page, evidence, confidence };
 * `value` is null when the source does not contain the information.
 * FIELD_KINDS drives deterministic grounding (date / number / money / age / url / text).
 */

const { DOCUMENT_TYPES } = require("./documentClassifier");
const { LIFECYCLE_TEMPLATES, templateSchemaFields } = require("./publicTemplates");

const T = DOCUMENT_TYPES;

const CONFIDENCE_ENUM = ["high", "medium", "low", null];

const EVIDENCE_FIELD = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["value", "page", "evidence", "confidence"],
  properties: {
    value: { type: ["string", "null"] },
    page: { type: ["integer", "null"] },
    evidence: { type: ["string", "null"] },
    confidence: { type: ["string", "null"], enum: CONFIDENCE_ENUM }
  }
});

const LABELLED_ITEM = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["label", "value", "page", "evidence", "confidence"],
  properties: {
    label: { type: ["string", "null"] },
    value: { type: ["string", "null"] },
    page: { type: ["integer", "null"] },
    evidence: { type: ["string", "null"] },
    confidence: { type: ["string", "null"], enum: CONFIDENCE_ENUM }
  }
});

const LABELLED_LIST = Object.freeze({ type: "array", items: LABELLED_ITEM });

function objectSchema(properties) {
  return {
    type: "object",
    additionalProperties: false,
    required: Object.keys(properties),
    properties
  };
}

function evidenceFields(names) {
  return Object.fromEntries(names.map((n) => [n, EVIDENCE_FIELD]));
}

/* ------------------------------------------------------------------ */
/* Call 1                                                             */
/* ------------------------------------------------------------------ */

const IDENTITY_SCHEMA_FIELDS = [
  "organization",
  "recruitment_title",
  "exam_name",
  "post_name",
  "advertisement_no",
  "notification_no",
  "recruitment_year",
  "vacancy_count",
  "official_url",
  "apply_url"
];

const CALL1_SCHEMA = Object.freeze(
  objectSchema({
    document_type: { type: "string", enum: Object.values(T) },
    document_subtype: { type: ["string", "null"] },
    is_recruitment_related: { type: "boolean" },
    identity: objectSchema(evidenceFields(IDENTITY_SCHEMA_FIELDS)),
    classification_confidence: { type: "string", enum: ["high", "medium", "low"] },
    classification_evidence: EVIDENCE_FIELD,
    warnings: { type: "array", items: { type: "string" } }
  })
);

/* ------------------------------------------------------------------ */
/* Call 2                                                             */
/* ------------------------------------------------------------------ */

/**
 * Stage schemas are derived from the public templates (publicTemplates.js): the
 * template is the single allowlist of fields a stage document may produce.
 */
const STAGE_SCHEMA_FIELDS = Object.freeze(
  Object.fromEntries(
    Object.values(LIFECYCLE_TEMPLATES).map((tpl) => [tpl.schemaKey, Object.freeze(templateSchemaFields(tpl))])
  )
);

/** Fields a corrigendum / application update may change. */
const CORRECTABLE_FIELDS = Object.freeze([
  "vacancy_count",
  "category_vacancy",
  "posts",
  "application_fee",
  "category_fee",
  "educational_qualification",
  "eligibility",
  "age_minimum",
  "age_maximum",
  "age_relaxation",
  "application_start_date",
  "application_last_date",
  "fee_payment_last_date",
  "correction_window",
  "exam_date",
  "selection_process",
  "salary",
  "other"
]);

const CORRECTION_ITEM = Object.freeze(
  objectSchema({
    field: { type: "string", enum: CORRECTABLE_FIELDS },
    label: { type: ["string", "null"] },
    old_value: { type: ["string", "null"] },
    new_value: { type: ["string", "null"] },
    page: { type: ["integer", "null"] },
    evidence: { type: ["string", "null"] },
    confidence: { type: ["string", "null"], enum: CONFIDENCE_ENUM }
  })
);

/** Which call-2 schema a document type uses (null → no call 2). */
const STAGE_SCHEMA_BY_TYPE = Object.freeze({
  [T.NEW_RECRUITMENT]: "NEW_RECRUITMENT",
  [T.APPLICATION_UPDATE]: "APPLICATION_UPDATE",
  [T.CORRIGENDUM]: "CORRIGENDUM",
  [T.ADMIT_CARD]: "ADMIT_CARD",
  [T.EXAM_NOTICE]: "ADMIT_CARD",
  [T.CITY_INTIMATION]: "ADMIT_CARD",
  [T.ANSWER_KEY]: "ANSWER_KEY",
  [T.ANSWER_KEY_OBJECTION]: "ANSWER_KEY",
  [T.RESULT]: "RESULT",
  [T.SCORECARD]: "RESULT",
  [T.CUTOFF]: "RESULT",
  [T.MERIT_LIST]: "RESULT",
  [T.FINAL_RESULT]: "FINAL_RESULT",
  [T.DOCUMENT_VERIFICATION]: "FINAL_RESULT",
  [T.JOINING]: "FINAL_RESULT",
  [T.OTHER_RECRUITMENT_UPDATE]: "GENERIC_UPDATE",
  [T.VACANCY_UPDATE]: "VACANCY_UPDATE",
  [T.SYLLABUS]: "GENERIC_UPDATE",
  [T.IMPORTANT_NOTICE]: "GENERIC_UPDATE",
  [T.IRRELEVANT]: null,
  [T.UNKNOWN]: null
});

function buildStageSchema(schemaKey) {
  const def = STAGE_SCHEMA_FIELDS[schemaKey];
  if (!def) return null;
  const props = { ...evidenceFields(def.scalar) };
  for (const list of def.lists) props[list] = LABELLED_LIST;
  if (def.corrections) props.corrections = { type: "array", items: CORRECTION_ITEM };
  props.warnings = { type: "array", items: { type: "string" } };
  return objectSchema(props);
}

const STAGE_SCHEMAS = Object.freeze(
  Object.fromEntries(Object.keys(STAGE_SCHEMA_FIELDS).map((k) => [k, buildStageSchema(k)]))
);

/**
 * Keep only the template's fields. Anything else (an injected / cached / malformed
 * model reply, or a deterministic signal outside the template) is dropped and reported.
 * @returns {{ facts: object, dropped: string[] }}
 */
function filterToStageSchema(schemaKey, facts) {
  const def = STAGE_SCHEMA_FIELDS[schemaKey];
  if (!def || !facts || typeof facts !== "object") return { facts: {}, dropped: facts && typeof facts === "object" ? Object.keys(facts) : [] };
  const allowed = new Set([...def.scalar, ...def.lists, "warnings", ...(def.corrections ? ["corrections"] : [])]);
  const out = {};
  const dropped = [];
  for (const [k, v] of Object.entries(facts)) {
    if (allowed.has(k)) out[k] = v;
    else dropped.push(k);
  }
  return { facts: out, dropped };
}

/* ------------------------------------------------------------------ */
/* Call 3 (optional) — summary written ONLY from verified facts         */
/* ------------------------------------------------------------------ */

const SUMMARY_SCHEMA = Object.freeze(
  objectSchema({
    summary: { type: ["string", "null"] }
  })
);

/* ------------------------------------------------------------------ */
/* Field kinds for grounding                                          */
/* ------------------------------------------------------------------ */

const FIELD_KINDS = Object.freeze({
  advertisement_no: "identifier",
  notification_no: "identifier",
  corrigendum_reference: "identifier",
  notification_date: "date",
  publication_date: "date",
  fee_payment_last_date: "date",
  correction_window: "date",
  age_as_on_date: "date",
  objection_fee: "money",
  cutoff_url: "url",
  merit_list_url: "url",
  application_start_date: "date",
  application_last_date: "date",
  release_date: "date",
  exam_date: "date",
  objection_start_date: "date",
  objection_last_date: "date",
  result_date: "date",
  final_result_date: "date",
  important_dates: "date",
  vacancy_as_on_date: "date",
  vacancy_count: "number",
  post_vacancy: "number",
  category_vacancy: "number",
  application_fee: "money",
  category_fee: "money",
  age_minimum: "age",
  age_maximum: "age",
  age_relaxation: "text_numbers",
  cutoff: "text_numbers",
  salary: "text_numbers",
  selected_candidates: "text_numbers",
  apply_online_url: "url",
  notification_url: "url",
  official_website_url: "url",
  admit_card_url: "url",
  answer_key_url: "url",
  objection_url: "url",
  result_url: "url",
  scorecard_url: "url",
  final_result_url: "url",
  official_notice_url: "url",
  official_url: "url",
  apply_url: "url",
  other_links: "url",
  recruitment_year: "year"
});

function fieldKind(name) {
  return FIELD_KINDS[name] || "text";
}

const CRITICAL_FIELDS = Object.freeze([
  "advertisement_no",
  "notification_no",
  "vacancy_count",
  "application_start_date",
  "application_last_date",
  "fee_payment_last_date",
  "application_fee",
  "age_minimum",
  "age_maximum",
  "exam_date",
  "release_date",
  "result_date",
  "final_result_date",
  "objection_last_date",
  "apply_online_url",
  "notification_url",
  "admit_card_url",
  "answer_key_url",
  "result_url",
  "final_result_url"
]);

module.exports = {
  EVIDENCE_FIELD,
  LABELLED_ITEM,
  CALL1_SCHEMA,
  IDENTITY_SCHEMA_FIELDS,
  STAGE_SCHEMA_FIELDS,
  STAGE_SCHEMAS,
  STAGE_SCHEMA_BY_TYPE,
  filterToStageSchema,
  SUMMARY_SCHEMA,
  CORRECTABLE_FIELDS,
  FIELD_KINDS,
  CRITICAL_FIELDS,
  fieldKind
};
