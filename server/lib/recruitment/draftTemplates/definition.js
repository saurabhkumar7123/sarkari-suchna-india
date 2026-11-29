"use strict";

/**
 * Draft Template definitions: the reader-facing section layout of a Generator draft per
 * recruitment stage (which sections, in which order, of which type, with which row labels).
 *
 * Separate from PDF Extraction Templates (templateBuilder/*), which decide which fields are read
 * from a PDF. A draft template never supplies a fact: row labels, columns and hints are
 * structure only, and section bodies come from verified facts or from a person.
 */

const crypto = require("crypto");
const Joi = require("joi");
const dateFactLabels = require("../dateFactLabels");
const { sectionIdentityKey } = require("../preparationPipeline/structuredNormalizeMerge");

const SCHEMA_VERSION = 1;

const STAGES = Object.freeze({
  NEW_VACANCY: "NEW_VACANCY",
  EXAM_DATE: "EXAM_DATE",
  ADMIT_CARD: "ADMIT_CARD",
  ANSWER_KEY: "ANSWER_KEY",
  RESULT: "RESULT",
  FINAL_RESULT: "FINAL_RESULT",
  CORRIGENDUM: "CORRIGENDUM"
});
const STAGE_KEYS = Object.freeze(Object.values(STAGES));

const STAGE_LABELS = Object.freeze({
  NEW_VACANCY: "New Vacancy",
  EXAM_DATE: "Exam Date",
  ADMIT_CARD: "Admit Card",
  ANSWER_KEY: "Answer Key",
  RESULT: "Result",
  FINAL_RESULT: "Final Result",
  CORRIGENDUM: "Corrigendum"
});

/** Lifecycle event type used by the existing structured merge for a stage update. */
const STAGE_EVENT_TYPE = Object.freeze({
  NEW_VACANCY: "notification",
  EXAM_DATE: "exam_date",
  ADMIT_CARD: "admit_card",
  ANSWER_KEY: "answer_key",
  RESULT: "result",
  FINAL_RESULT: "final_result",
  CORRIGENDUM: "correction"
});

/** Classified document type → draft template stage (types without a stage keep the built-in order). */
const STAGE_BY_DOCUMENT_TYPE = Object.freeze({
  NEW_RECRUITMENT: "NEW_VACANCY",
  EXAM_NOTICE: "EXAM_DATE",
  ADMIT_CARD: "ADMIT_CARD",
  CITY_INTIMATION: "ADMIT_CARD",
  ANSWER_KEY: "ANSWER_KEY",
  ANSWER_KEY_OBJECTION: "ANSWER_KEY",
  RESULT: "RESULT",
  SCORECARD: "RESULT",
  CUTOFF: "RESULT",
  MERIT_LIST: "RESULT",
  FINAL_RESULT: "FINAL_RESULT",
  DOCUMENT_VERIFICATION: "FINAL_RESULT",
  JOINING: "FINAL_RESULT",
  CORRIGENDUM: "CORRIGENDUM",
  APPLICATION_UPDATE: "CORRIGENDUM"
});

const SECTION_TYPES = Object.freeze({
  paragraph: { label: "Paragraph", rows: false, columns: false, pairs: false },
  key_value: { label: "Important Dates / Fee (label : value rows)", rows: true, columns: false, pairs: false },
  age_limit: { label: "Age Limit", rows: true, columns: false, pairs: false },
  list: { label: "List", rows: false, columns: false, pairs: false },
  table: { label: "Table", rows: false, columns: true, pairs: false },
  subsections: { label: "Subsections (nested)", rows: false, columns: false, pairs: false },
  links: { label: "Important Links", rows: true, columns: false, pairs: false },
  faq: { label: "Important Questions (Q&A)", rows: false, columns: false, pairs: true },
  short_information: { label: "Short Information", rows: true, columns: false, pairs: false }
});
const SECTION_TYPE_KEYS = Object.freeze(Object.keys(SECTION_TYPES));
const LEAF_TYPE_KEYS = Object.freeze(SECTION_TYPE_KEYS.filter((t) => t !== "subsections"));
/** Types whose rows are "Label : value" lines in the draft body. */
const ROW_TYPES = Object.freeze(new Set(["key_value", "age_limit", "short_information"]));
const QA_Q_MAX = 300;
const QA_A_MAX = 1000;

/**
 * Verified-fact sources a section may be filled from when a draft is built from an official PDF
 * (keys of the draft presentation builders). `null` = filled by a person only.
 */
const BINDINGS = Object.freeze({
  short_information: "Notice summary sentence (organization, notice type, key dates)",
  summary: "Summary rows (organization, exam / post, advertisement no., total posts)",
  important_dates: "Important Dates",
  application_fee: "Application Fee",
  age_limit: "Age Limit",
  vacancy_details: "Vacancy Details (validated tables)",
  eligibility: "Eligibility",
  salary: "Salary",
  selection_process: "Mode of Selection",
  how_to_apply: "How to Apply",
  documents_required: "Documents Required",
  admit_card: "Admit Card Details",
  answer_key: "Answer Key Details",
  result: "Result Details",
  important_instructions: "Important Instructions / Changes",
  additional_details: "Additional verified details",
  important_links: "Important Links",
  faq: "Important Questions"
});
const BINDING_KEYS = Object.freeze(Object.keys(BINDINGS));

const LIMITS = Object.freeze({
  sections: 30,
  children: 12,
  rows: 40,
  columns: 12,
  title: 80,
  label: 120,
  hint: 500,
  name: 120,
  description: 500
});

const ID_RE = /^[a-z][a-z0-9_]{1,47}$/;
// Section titles end up inside "[Section: …]"; "|" switches table mode there.
const TITLE_RE = /^[^[\]|\r\n\t]+$/u;
const LABEL_RE = /^[^[\]\r\n\t]+$/u;

const leafSchema = Joi.object({
  id: Joi.string().pattern(ID_RE).required(),
  title: Joi.string().trim().min(1).max(LIMITS.title).pattern(TITLE_RE).required(),
  type: Joi.string()
    .valid(...LEAF_TYPE_KEYS)
    .required(),
  enabled: Joi.boolean().default(true),
  optional: Joi.boolean().default(false),
  binding: Joi.string()
    .valid(...BINDING_KEYS)
    .allow(null)
    .default(null),
  hint: Joi.string().trim().allow("").max(LIMITS.hint).default(""),
  rows: Joi.array().items(Joi.string().trim().min(1).max(LIMITS.label).pattern(LABEL_RE)).max(LIMITS.rows).default([]),
  columns: Joi.array().items(Joi.string().trim().min(1).max(LIMITS.label).pattern(LABEL_RE)).max(LIMITS.columns).default([]),
  pairs: Joi.array()
    .items(
      Joi.object({
        q: Joi.string().trim().allow("").max(QA_Q_MAX).default(""),
        a: Joi.string().trim().allow("").max(QA_A_MAX).default("")
      })
    )
    .max(LIMITS.rows)
    .default([]),
  ordered: Joi.boolean().default(false)
});

const sectionSchema = leafSchema.keys({
  type: Joi.string()
    .valid(...SECTION_TYPE_KEYS)
    .required(),
  children: Joi.array().items(leafSchema).max(LIMITS.children).default([])
});

const definitionSchema = Joi.object({
  schemaVersion: Joi.number().valid(SCHEMA_VERSION).default(SCHEMA_VERSION),
  stage: Joi.string()
    .valid(...STAGE_KEYS)
    .required(),
  sections: Joi.array().items(sectionSchema).min(1).max(LIMITS.sections).required()
});

function issue(path, message) {
  return { path, message };
}

function labelKey(s) {
  return dateFactLabels.labelKey(s);
}

function checkRows(section, path, errors) {
  const t = section.type;
  if (!SECTION_TYPES[t].rows && section.rows.length) errors.push(issue(`${path}.rows`, `A ${SECTION_TYPES[t].label} section has no row labels`));
  if (!SECTION_TYPES[t].columns && section.columns.length) errors.push(issue(`${path}.columns`, `Only a Table section has columns`));
  if (!SECTION_TYPES[t].pairs && (section.pairs || []).length) {
    errors.push(issue(`${path}.pairs`, `Only an Important Questions section has Q&A pairs`));
  }
  if (SECTION_TYPES[t].pairs) {
    const seenQ = new Set();
    (section.pairs || []).forEach((pair, i) => {
      const q = String(pair && pair.q != null ? pair.q : "").trim();
      const a = String(pair && pair.a != null ? pair.a : "").trim();
      if (!q && !a) errors.push(issue(`${path}.pairs.${i}`, "Add a question or remove this empty pair"));
      if (q) {
        const key = labelKey(q);
        if (seenQ.has(key)) errors.push(issue(`${path}.pairs.${i}.q`, `Question "${q}" is listed twice`));
        seenQ.add(key);
      }
    });
  }
  const seen = new Set();
  section.rows.forEach((label, i) => {
    const key = labelKey(label);
    if (seen.has(key)) errors.push(issue(`${path}.rows.${i}`, `Row "${label}" is listed twice`));
    seen.add(key);
    if (ROW_TYPES.has(t)) {
      if (label.includes(":")) errors.push(issue(`${path}.rows.${i}`, `Row "${label}" cannot contain ":" (it separates the label from the value)`));
      const cls = dateFactLabels.classifyDateLabel(label);
      if (cls.confidence === "ambiguous")
        errors.push(
          issue(
            `${path}.rows.${i}`,
            `Row "${label}" can mean ${cls.candidates.map(dateFactLabels.factTitle).join(" or ")}. Use the specific label (e.g. ${cls.candidates
              .map((c) => `"${dateFactLabels.factTitle(c)}"`)
              .join(" / ")}) so stage dates never overwrite each other.`
          )
        );
    }
    if (t === "links" && label.includes("=")) errors.push(issue(`${path}.rows.${i}`, `Link "${label}" cannot contain "="`));
  });
  if (t === "table") {
    if (section.columns.length < 2) errors.push(issue(`${path}.columns`, "A table needs at least 2 columns"));
    const cols = new Set();
    section.columns.forEach((c, i) => {
      if (/[,"]/.test(c)) errors.push(issue(`${path}.columns.${i}`, `Column "${c}" cannot contain a comma or a quote`));
      const key = labelKey(c);
      if (cols.has(key)) errors.push(issue(`${path}.columns.${i}`, `Column "${c}" is listed twice`));
      cols.add(key);
    });
  }
}

/**
 * Validate + normalize a definition. Never throws.
 * @returns {{ ok: boolean, value: object|null, errors: Array<{path: string, message: string}> }}
 */
function validateDefinition(input) {
  const { error, value } = definitionSchema.validate(input, { abortEarly: false, stripUnknown: true, convert: true });
  if (error) {
    return { ok: false, value: null, errors: error.details.map((d) => issue(d.path.join("."), d.message.replace(/"/g, "'"))) };
  }
  const errors = [];
  const ids = new Set();
  const identities = new Map();
  const bindings = new Map();
  const useId = (id, path) => {
    if (ids.has(id)) errors.push(issue(`${path}.id`, `Section id "${id}" is used twice`));
    ids.add(id);
  };
  const useBinding = (s, path) => {
    if (!s.binding) return;
    if (bindings.has(s.binding)) errors.push(issue(`${path}.binding`, `"${BINDINGS[s.binding]}" already fills "${bindings.get(s.binding)}"; a fact source can fill one section only`));
    else bindings.set(s.binding, s.title);
  };
  value.sections.forEach((s, i) => {
    const path = `sections.${i}`;
    useId(s.id, path);
    useBinding(s, path);
    const identity = sectionIdentityKey(s.title);
    if (identities.has(identity))
      errors.push(issue(`${path}.title`, `"${s.title}" and "${identities.get(identity)}" are the same page section; use one section or another title`));
    else identities.set(identity, s.title);
    checkRows(s, path, errors);
    if (s.type === "subsections") {
      if (!s.children.length) errors.push(issue(`${path}.children`, "Add at least one subsection"));
      const childTitles = new Set();
      s.children.forEach((c, j) => {
        const cpath = `${path}.children.${j}`;
        useId(c.id, cpath);
        useBinding(c, cpath);
        const key = labelKey(c.title);
        if (childTitles.has(key)) errors.push(issue(`${cpath}.title`, `Subsection "${c.title}" is listed twice`));
        childTitles.add(key);
        checkRows(c, cpath, errors);
      });
    } else if (s.children.length) {
      errors.push(issue(`${path}.children`, "Only a Subsections section has subsections"));
    }
  });
  if (!value.sections.some((s) => s.enabled)) errors.push(issue("sections", "Enable at least one section"));
  return errors.length ? { ok: false, value: null, errors } : { ok: true, value, errors: [] };
}

/** Stable JSON (sorted keys) → sha256; equal definitions hash equal. */
function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

function definitionSha(definition) {
  return crypto.createHash("sha256").update(stableStringify(definition)).digest("hex");
}

function stageForDocumentType(documentType) {
  return STAGE_BY_DOCUMENT_TYPE[String(documentType || "").toUpperCase()] || null;
}

function isStage(stage) {
  return STAGE_KEYS.includes(stage);
}

module.exports = {
  SCHEMA_VERSION,
  STAGES,
  STAGE_KEYS,
  STAGE_LABELS,
  STAGE_EVENT_TYPE,
  STAGE_BY_DOCUMENT_TYPE,
  SECTION_TYPES,
  SECTION_TYPE_KEYS,
  LEAF_TYPE_KEYS,
  ROW_TYPES,
  BINDINGS,
  BINDING_KEYS,
  LIMITS,
  ID_RE,
  validateDefinition,
  definitionSha,
  stableStringify,
  stageForDocumentType,
  isStage
};
