"use strict";

/**
 * Which recruitment event (stage) a piece of content may be published under.
 *
 * The bound recruitment event is the only stage authority. A document family (PDF classification),
 * a Draft Template stage or a Template Builder template only describe layout / extraction; they
 * never create or choose an event. They can, however, contradict the bound event — an Admit Card
 * template applied to a draft bound to a Result event — and such a draft is refused.
 *
 * Pure functions; no I/O.
 */

const { ANNOUNCEMENT_EVENT_TYPES, DOWNSTREAM_EVENT_TYPES, normalizeEventType } = require("./lifecycleSafety");
const { STATUS_BY_EVENT } = require("./lifecyclePublishPolicy");

const STAGE_EVENT_TYPES = Object.freeze([...ANNOUNCEMENT_EVENT_TYPES, ...DOWNSTREAM_EVENT_TYPES]);

/** Operator-facing chronological order. Sequence numbers stay the lifecycle authority. */
const STAGE_UI_ORDER = Object.freeze([
  "short_notification",
  "notification",
  "correction",
  "exam_date",
  "city_intimation",
  "admit_card",
  "answer_key",
  "objection",
  "result",
  "final_result",
  "dv",
  "medical",
  "joining"
]);

const STAGE_DESCRIPTIONS = Object.freeze({
  short_notification: "Short first notice of this recruitment.",
  notification: "Full official notification and application details.",
  correction: "Corrigendum or amendment to a published notice.",
  exam_date: "Exam date announcement.",
  city_intimation: "Exam city or centre intimation.",
  admit_card: "Admit card release.",
  answer_key: "Answer key release.",
  objection: "Answer key objection window.",
  result: "Result declaration.",
  final_result: "Final result after later stages.",
  dv: "Document verification.",
  medical: "Medical examination.",
  joining: "Joining or appointment."
});

const EVENT_TYPE_LABELS = Object.freeze({
  notification: "Notification",
  short_notification: "Short Notification",
  correction: "Corrigendum",
  exam_date: "Exam Date",
  city_intimation: "Exam City Intimation",
  admit_card: "Admit Card",
  answer_key: "Answer Key",
  objection: "Answer Key Objection",
  result: "Result",
  final_result: "Final Result",
  dv: "Document Verification",
  medical: "Medical",
  joining: "Joining"
});

/** Sequence used when a stage event row is created (same order as recruitmentLifecycle.service). */
const EVENT_SEQUENCE = Object.freeze({
  notification: 10,
  short_notification: 12,
  correction: 20,
  exam_date: 30,
  city_intimation: 35,
  admit_card: 40,
  answer_key: 50,
  objection: 55,
  result: 60,
  final_result: 70,
  dv: 80,
  medical: 85,
  joining: 90
});

/** Classified document family → the event types it can belong to. */
const FAMILY_EVENT_TYPES = Object.freeze({
  NEW_RECRUITMENT: ["notification", "short_notification", "correction"],
  VACANCY_UPDATE: ["correction", "notification", "short_notification"],
  APPLICATION_UPDATE: ["correction"],
  CORRIGENDUM: ["correction"],
  EXAM_NOTICE: ["exam_date", "city_intimation", "admit_card"],
  CITY_INTIMATION: ["city_intimation", "exam_date"],
  ADMIT_CARD: ["admit_card"],
  ANSWER_KEY: ["answer_key", "objection"],
  ANSWER_KEY_OBJECTION: ["objection", "answer_key"],
  RESULT: ["result", "final_result"],
  SCORECARD: ["result", "final_result"],
  CUTOFF: ["result", "final_result"],
  MERIT_LIST: ["result", "final_result"],
  FINAL_RESULT: ["final_result"],
  DOCUMENT_VERIFICATION: ["dv", "final_result", "medical"],
  JOINING: ["joining", "final_result"]
});

/** Families that describe no particular stage; the bound event alone decides. */
const GENERIC_FAMILIES = Object.freeze(["OTHER_RECRUITMENT_UPDATE", "IMPORTANT_NOTICE", "SYLLABUS"]);

/** Draft Template stage → the event types a draft laid out with it may be bound to. */
const TEMPLATE_STAGE_EVENT_TYPES = Object.freeze({
  NEW_VACANCY: ["notification", "short_notification"],
  EXAM_DATE: ["exam_date", "city_intimation"],
  ADMIT_CARD: ["admit_card", "city_intimation"],
  ANSWER_KEY: ["answer_key", "objection"],
  RESULT: ["result"],
  FINAL_RESULT: ["final_result", "dv", "medical", "joining"],
  CORRIGENDUM: ["correction"]
});

/** Page `status` a stage implies (homepage section). Null: the stage keeps the page's section. */
const EVENT_PAGE_STATUS = Object.freeze({
  admit_card: "admit card",
  answer_key: "answer key",
  objection: "answer key",
  result: "result",
  final_result: "result",
  dv: "result",
  medical: "result",
  joining: "result"
});

/** Page statuses that announce a lifecycle stage; only the matching event may set them. */
const STAGE_PAGE_STATUSES = Object.freeze(["admit card", "answer key", "result"]);

function isStageEventType(value) {
  return STAGE_EVENT_TYPES.includes(normalizeEventType(value));
}

function eventTypeLabel(value) {
  const type = normalizeEventType(value);
  return EVENT_TYPE_LABELS[type] || type.replace(/_/g, " ");
}

function homepageSectionForStage(eventType) {
  const type = normalizeEventType(eventType);
  return STATUS_BY_EVENT[type] || "latest job";
}

function homepageSectionLabel(status) {
  return String(status || "")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function stageSequence(eventType) {
  const type = normalizeEventType(eventType);
  return EVENT_SEQUENCE[type] != null ? EVENT_SEQUENCE[type] : 0;
}

function describeStage(eventType) {
  const type = normalizeEventType(eventType);
  const homepageSection = homepageSectionForStage(type);
  return {
    eventType: type,
    label: eventTypeLabel(type),
    description: STAGE_DESCRIPTIONS[type] || "Recruitment stage.",
    homepageSection,
    homepageSectionLabel: homepageSectionLabel(homepageSection),
    sequence: stageSequence(type),
    uiOrder: STAGE_UI_ORDER.indexOf(type)
  };
}

/**
 * Normal Add Stage / attach / publish may move forward, repeat the current stage,
 * or publish a Corrigendum after a later stage. Going back needs Correct Stage.
 */
function normalStageStartAllowed(eventType, currentType) {
  const type = normalizeEventType(eventType);
  const current = currentType ? normalizeEventType(currentType) : "";
  if (!current) return true;
  if (type === current) return true;
  if (type === "correction") return true;
  return stageSequence(type) >= stageSequence(current);
}

function fail(code, message, extra = {}) {
  return { ok: false, httpStatus: 409, code, message, ...extra };
}

/**
 * @returns {{ ok: true, generic?: boolean } | { ok: false, code, message, family, eventType, allowed }}
 */
function evaluateFamilyEventCompatibility(family, eventType) {
  const fam = String(family || "").trim().toUpperCase();
  const type = normalizeEventType(eventType);
  if (!fam || GENERIC_FAMILIES.includes(fam) || !FAMILY_EVENT_TYPES[fam]) return { ok: true, generic: true };
  const allowed = FAMILY_EVENT_TYPES[fam];
  if (allowed.includes(type)) return { ok: true };
  return fail(
    "document_family_event_mismatch",
    `The document is classified as ${fam.replace(/_/g, " ")}, but it is bound to a "${eventTypeLabel(type)}" stage. Choose the matching stage (${allowed.map(eventTypeLabel).join(" / ")}). Nothing was published.`,
    { family: fam, eventType: type, allowed }
  );
}

function evaluateTemplateStageEventCompatibility(stage, eventType) {
  const key = String(stage || "").trim().toUpperCase();
  const type = normalizeEventType(eventType);
  const allowed = TEMPLATE_STAGE_EVENT_TYPES[key];
  if (!allowed) return { ok: true, generic: true };
  if (allowed.includes(type)) return { ok: true };
  return fail(
    "template_stage_event_mismatch",
    `The draft uses a ${key.replace(/_/g, " ")} template, but it is bound to a "${eventTypeLabel(type)}" stage. A template is layout only and never decides the stage: start the matching stage from Recruitment Detail, or use a template for "${eventTypeLabel(type)}". Nothing was published.`,
    { templateStage: key, eventType: type, allowed }
  );
}

function plainObject(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}

/** Every stage the draft content declares through templates / extraction (never through the request). */
function declaredDraftStages(payload) {
  const p = plainObject(payload) || {};
  const out = [];
  const te = plainObject(p.templateExtraction);
  if (te) {
    const cls = plainObject(te.classification) || {};
    const tpl = plainObject(te.template) || {};
    const family = cls.family || tpl.documentFamily || null;
    if (family) out.push({ kind: "document_family", value: String(family), source: "templateExtraction" });
  }
  const pin = plainObject(p.draftTemplate);
  if (pin && pin.stage) out.push({ kind: "template_stage", value: String(pin.stage), source: "draftTemplate" });
  if (Array.isArray(p.draftTemplateStageUpdates)) {
    for (const entry of p.draftTemplateStageUpdates) {
      const e = plainObject(entry);
      if (e && e.stage) out.push({ kind: "template_stage", value: String(e.stage), source: "draftTemplateStageUpdates" });
    }
  }
  return out;
}

/**
 * A recruitment-bound draft is refused when any template / extraction stage it declares contradicts
 * the stage of its bound event. Stage updates applied before the current one (an Admit Card merge on a
 * draft later rebound to a Result) count too: their rows are in the content.
 */
function evaluateDraftStageCompatibility(payload, eventType) {
  const type = normalizeEventType(eventType);
  for (const declared of declaredDraftStages(payload)) {
    const check =
      declared.kind === "document_family"
        ? evaluateFamilyEventCompatibility(declared.value, type)
        : evaluateTemplateStageEventCompatibility(declared.value, type);
    if (!check.ok) return { ...check, declaredBy: declared.source };
  }
  return { ok: true };
}

/**
 * A stage page status (admit card / answer key / result) may only be set by the matching event, or
 * kept when the page already has it. Document Verification, Medical and Joining announce Result.
 * Other statuses (latest job, document, …) are editorial; Manual Publish then writes the mapped section.
 */
function evaluatePageStatusForStage({ requestedStatus, existingStatus, eventType }) {
  const requested = String(requestedStatus || "").trim().toLowerCase();
  const existing = String(existingStatus || "").trim().toLowerCase();
  if (!STAGE_PAGE_STATUSES.includes(requested) || requested === existing) return { ok: true };
  const type = normalizeEventType(eventType);
  if (EVENT_PAGE_STATUS[type] === requested) return { ok: true };
  return fail(
    "page_status_stage_mismatch",
    `Section "${requested}" announces a stage, but this update is bound to a "${eventTypeLabel(type)}" stage. Keep the page's current section${existing ? ` ("${existing}")` : ""}${EVENT_PAGE_STATUS[type] ? ` or use "${EVENT_PAGE_STATUS[type]}"` : ""}. Nothing was published.`,
    { requestedStatus: requested, existingStatus: existing || null, eventType: type }
  );
}

module.exports = {
  STAGE_EVENT_TYPES,
  STAGE_UI_ORDER,
  STAGE_DESCRIPTIONS,
  EVENT_TYPE_LABELS,
  EVENT_SEQUENCE,
  FAMILY_EVENT_TYPES,
  TEMPLATE_STAGE_EVENT_TYPES,
  EVENT_PAGE_STATUS,
  STAGE_PAGE_STATUSES,
  isStageEventType,
  eventTypeLabel,
  homepageSectionForStage,
  homepageSectionLabel,
  stageSequence,
  describeStage,
  normalStageStartAllowed,
  evaluateFamilyEventCompatibility,
  evaluateTemplateStageEventCompatibility,
  declaredDraftStages,
  evaluateDraftStageCompatibility,
  evaluatePageStatusForStage
};
