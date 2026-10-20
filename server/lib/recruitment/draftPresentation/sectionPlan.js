"use strict";

/**
 * Lifecycle-aware section plan for reader-facing drafts.
 *
 * The stage is the existing lifecycle template of the document type (publicTemplates);
 * which sections a stage may show, and whether an empty one shows the "not extracted"
 * placeholder, come from that template. This file only adds reader-facing order,
 * display titles and labels — extraction field keys are never renamed.
 */

const { DOCUMENT_TYPES } = require("../documentIntelligence/documentClassifier");
const { LIFECYCLE_TEMPLATES, WHEN_MISSING, templateForDocumentType } = require("../documentIntelligence/publicTemplates");

const T = DOCUMENT_TYPES;

const PRESENTATION_VERSION = "ssi-draft-presentation-2026.10.1";

/** Display title per section key (titles map back to the same section identity in lifecycle merges). */
const SECTION_TITLES = Object.freeze({
  short_information: "Short Information",
  important_dates: "Important Dates",
  application_fee: "Application Fee",
  age_limit: "Age Limit",
  vacancy_details: "Vacancy Details",
  eligibility: "Eligibility Criteria",
  salary: "Salary",
  how_to_apply: "How to Fill Form",
  documents_required: "Documents Required",
  selection_process: "Mode of Selection",
  admit_card: "Admit Card Details",
  answer_key: "Answer Key Details",
  result: "Result Details",
  important_instructions: "Important Instructions",
  additional_details: "Additional Details",
  important_links: "Important Links",
  faq: "Important Questions"
});

/** Reader order per lifecycle stage. Sections without data are dropped unless the template requires them. */
const STAGE_SECTION_ORDER = Object.freeze({
  NEW_RECRUITMENT: [
    "short_information",
    "important_dates",
    "application_fee",
    "age_limit",
    "vacancy_details",
    "eligibility",
    "salary",
    "how_to_apply",
    "documents_required",
    "selection_process",
    "additional_details",
    "important_links",
    "faq"
  ],
  APPLICATION_UPDATE: [
    "short_information",
    "important_dates",
    "vacancy_details",
    "application_fee",
    "age_limit",
    "eligibility",
    "selection_process",
    "salary",
    "important_instructions",
    "additional_details",
    "important_links"
  ],
  ADMIT_CARD: ["short_information", "important_dates", "admit_card", "important_instructions", "additional_details", "important_links"],
  ANSWER_KEY: ["short_information", "important_dates", "answer_key", "additional_details", "important_links"],
  RESULT: ["short_information", "important_dates", "result", "important_instructions", "additional_details", "important_links"],
  VACANCY_UPDATE: ["short_information", "vacancy_details", "important_dates", "additional_details", "important_links"],
  GENERIC_UPDATE: ["short_information", "important_instructions", "important_dates", "additional_details", "important_links"]
});
const ORDER_ALIAS = Object.freeze({ CORRIGENDUM: "APPLICATION_UPDATE", FINAL_RESULT: "RESULT" });

/** Stages after the application window: application dates and apply links are no longer current. */
const POST_APPLICATION_STAGES = Object.freeze(new Set(["ADMIT_CARD", "ANSWER_KEY", "RESULT", "FINAL_RESULT"]));

/**
 * Important Dates rows, in reader order. `application` rows are no longer current once the
 * recruitment is past the application stage. Labels are display labels only; `field` stays
 * the extraction key ("city_intimation_date" is the date the notice gives for exam-city details).
 */
const DATE_ROWS = Object.freeze([
  { field: "notification_date", label: "Notification Date" },
  { field: "application_start_date", label: "Online Apply Start Date", application: true },
  { field: "application_last_date", label: "Online Apply Last Date", application: true },
  { field: "fee_payment_last_date", label: "Last Date For Fee Payment", application: true },
  { field: "correction_window", label: "Correction Window", application: true },
  { field: "exam_date", label: "Exam Date" },
  { field: "city_intimation_date", label: "Exam City Details" },
  { field: "release_date", label: null },
  { field: "objection_start_date", label: "Objection Start Date" },
  { field: "objection_last_date", label: "Objection Last Date" },
  { field: "result_date", label: "Result Date" },
  { field: "final_result_date", label: "Final Result Date" }
]);

const RELEASE_DATE_LABEL = Object.freeze({ ADMIT_CARD: "Admit Card", ANSWER_KEY: "Answer Key" });

/** Labelled schedule rows that are about the application window. */
const APPLICATION_DATE_LABEL_RE = /\b(?:apply|applications?|registration|fee|payment|correction|edit)\b|आवेदन|पंजीकरण|शुल्क|संशोधन/iu;

/** Important Links rows, in reader order (labels match the links canonical facts read back). */
const LINK_ROWS = Object.freeze([
  { field: "apply_online_url", label: "Apply Online", application: true },
  { field: "admit_card_url", label: "Download Admit Card" },
  { field: "answer_key_url", label: "Answer Key" },
  { field: "objection_url", label: "Raise Objection" },
  { field: "result_url", label: "Result" },
  { field: "scorecard_url", label: "Score Card" },
  { field: "cutoff_url", label: "Cut Off" },
  { field: "merit_list_url", label: "Merit List" },
  { field: "final_result_url", label: "Final Result" },
  { field: "notification_url", label: "Official Notification" },
  { field: "official_notice_url", label: "Official Notice" },
  { field: "official_website_url", label: "Official Website" }
]);

const APPLICATION_LINK_LABEL_RE = /\b(?:apply|application|registration|register|fee payment|pay fee)\b|आवेदन|पंजीकरण/iu;

/** Lifecycle template key (= presentation stage) for a document type. */
function stageForDocumentType(documentType) {
  const tpl = templateForDocumentType(documentType);
  return tpl ? tpl.key : "GENERIC_UPDATE";
}

function stageTemplate(stage) {
  return LIFECYCLE_TEMPLATES[stage] || LIFECYCLE_TEMPLATES.GENERIC_UPDATE;
}

function sectionOrder(stage) {
  return STAGE_SECTION_ORDER[ORDER_ALIAS[stage] || stage] || STAGE_SECTION_ORDER.GENERIC_UPDATE;
}

/** True when the stage's template shows a placeholder for this section when it has no data. */
function sectionRequired(stage, key) {
  const def = stageTemplate(stage).sections.find((s) => s.key === key);
  return Boolean(def && def.whenMissing === WHEN_MISSING.SHOW_NOT_MENTIONED);
}

function isPostApplicationStage(stage) {
  return POST_APPLICATION_STAGES.has(stage);
}

function dateRowLabel(row, stage) {
  if (row.field === "release_date") return RELEASE_DATE_LABEL[stage] || "Release Date";
  return row.label;
}

/** Document types whose sentence must not call the notice itself a release. */
const ADMIT_FAMILY = Object.freeze(new Set([T.ADMIT_CARD, T.EXAM_NOTICE, T.CITY_INTIMATION]));

module.exports = {
  PRESENTATION_VERSION,
  SECTION_TITLES,
  STAGE_SECTION_ORDER,
  DATE_ROWS,
  LINK_ROWS,
  APPLICATION_DATE_LABEL_RE,
  APPLICATION_LINK_LABEL_RE,
  ADMIT_FAMILY,
  stageForDocumentType,
  stageTemplate,
  sectionOrder,
  sectionRequired,
  isPostApplicationStage,
  dateRowLabel
};
