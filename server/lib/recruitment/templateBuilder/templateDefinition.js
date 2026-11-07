"use strict";

/**
 * Template definitions: schema validation, built-in universal templates, version diff.
 *
 * A definition is plain JSON stored per version:
 *   { fields: FieldRule[], tableRules: { validateTotals, headerAliases[] }, extractionHints }
 * Field keys are registry keys or admin-defined custom keys (extensible, no schema change).
 */

const crypto = require("crypto");
const Joi = require("joi");
const {
  LIFECYCLE_TEMPLATES,
  TEMPLATE_VERSION
} = require("../documentIntelligence/publicTemplates");
const {
  FIELD_TYPES,
  FIELD_SOURCES,
  DOCUMENT_FAMILIES,
  defaultFieldsForFamily,
  registryEntry
} = require("./fieldRegistry");

const FIELD_KEY_RE = /^[a-z][a-z0-9_]{1,63}$/;
const MAX_FIELDS = 120;
const MAX_PATTERN_LENGTH = 200;

/** Nested / adjacent unbounded quantifiers — the usual catastrophic-backtracking shapes. */
const UNSAFE_PATTERN_RE =
  /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]|(?:\.\*){2,}|(?:\\[sSwWdD.][+*]){3,}/;

const SCOPES = Object.freeze({ UNIVERSAL: "universal", SOURCE_PROFILE: "source_profile" });

const validationSchema = Joi.object({
  pattern: Joi.string().max(MAX_PATTERN_LENGTH).allow("", null),
  min: Joi.number().allow(null),
  max: Joi.number().allow(null),
  maxLength: Joi.number().integer().min(1).max(5000).allow(null),
  allowedHosts: Joi.array().items(Joi.string().hostname().max(253)).max(20).default([])
}).default({});

const fieldSchema = Joi.object({
  key: Joi.string().pattern(FIELD_KEY_RE).required(),
  label: Joi.string().trim().min(1).max(120).required(),
  type: Joi.string()
    .valid(...FIELD_TYPES)
    .required(),
  source: Joi.string()
    .valid(...FIELD_SOURCES)
    .default("facts"),
  sourceKey: Joi.string().pattern(FIELD_KEY_RE).allow(null),
  requirement: Joi.string().valid("required", "optional").required(),
  requiredGroup: Joi.string().pattern(FIELD_KEY_RE).allow(null, ""),
  enabled: Joi.boolean().default(true),
  aliases: Joi.array().items(Joi.string().trim().min(2).max(120)).max(20).default([]),
  // Optional without defaults, so definitions that do not use them keep their hash (tested versions stay valid).
  // Pages the value may come from (1-based); a value found elsewhere is kept only as a rejected candidate.
  pageHints: Joi.array().items(Joi.number().integer().min(1).max(2000)).max(50),
  // Words one of which must be on the value's line; otherwise the value is a rejected candidate.
  keywords: Joi.array().items(Joi.string().trim().min(2).max(60)).max(10),
  hints: Joi.string().allow("").max(500).default(""),
  validation: validationSchema
});

const definitionSchema = Joi.object({
  fields: Joi.array().items(fieldSchema).min(1).max(MAX_FIELDS).required(),
  tableRules: Joi.object({
    validateTotals: Joi.boolean().default(true),
    headerAliases: Joi.array().items(Joi.string().trim().min(1).max(80)).max(30).default([])
  }).default({ validateTotals: true, headerAliases: [] }),
  extractionHints: Joi.string().allow("").max(2000).default("")
});

function checkPattern(pattern) {
  if (!pattern) return null;
  if (pattern.length > MAX_PATTERN_LENGTH) return "pattern_too_long";
  if (UNSAFE_PATTERN_RE.test(pattern)) return "pattern_may_backtrack";
  try {
    new RegExp(pattern, "u");
  } catch {
    return "pattern_invalid";
  }
  return null;
}

/**
 * Validate and normalize a definition.
 * @returns {{ ok: true, value: object } | { ok: false, errors: Array<{ path: string, message: string }> }}
 */
function validateDefinition(input) {
  const { error, value } = definitionSchema.validate(input, {
    abortEarly: false,
    stripUnknown: true,
    convert: true
  });
  if (error)
    return {
      ok: false,
      errors: error.details.map((d) => ({ path: d.path.join("."), message: d.message }))
    };
  const errors = [];
  const seen = new Set();
  value.fields.forEach((field, i) => {
    if (seen.has(field.key))
      errors.push({ path: `fields.${i}.key`, message: `duplicate field key "${field.key}"` });
    seen.add(field.key);
    if (!field.sourceKey) field.sourceKey = field.key;
    if (field.requiredGroup === "") field.requiredGroup = null;
    if (field.requirement !== "required") field.requiredGroup = null;
    const patternError = checkPattern(field.validation && field.validation.pattern);
    if (patternError)
      errors.push({ path: `fields.${i}.validation.pattern`, message: patternError });
    const v = field.validation || {};
    if (v.min != null && v.max != null && v.min > v.max)
      errors.push({ path: `fields.${i}.validation`, message: "min is greater than max" });
    if (
      field.source !== "manual" &&
      !registryEntry(field.sourceKey) &&
      field.aliases.length === 0
    ) {
      errors.push({
        path: `fields.${i}`,
        message: `custom field "${field.key}" needs at least one alias (label) to be extracted, or source "manual"`
      });
    }
  });
  if (!value.fields.some((f) => f.enabled))
    errors.push({ path: "fields", message: "at least one field must be enabled" });
  if (errors.length) return { ok: false, errors };
  return { ok: true, value };
}

function definitionHash(definition) {
  return crypto.createHash("sha256").update(stableStringify(definition)).digest("hex");
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/* ------------------------------------------------------------------ */
/* Built-in universal templates (read-only, code-defined)              */
/* ------------------------------------------------------------------ */

function systemTemplateRef(family) {
  return `system:${family}`;
}

function buildSystemTemplate(family) {
  const tpl = LIFECYCLE_TEMPLATES[family];
  if (!tpl) return null;
  const definition = validateDefinition({
    fields: defaultFieldsForFamily(family),
    tableRules: { validateTotals: true, headerAliases: [] },
    extractionHints: ""
  });
  if (!definition.ok)
    throw new Error(`system template ${family} invalid: ${JSON.stringify(definition.errors)}`);
  return Object.freeze({
    ref: systemTemplateRef(family),
    id: null,
    system: true,
    templateKey: `system-${family.toLowerCase().replace(/_/g, "-")}`,
    name: `Universal — ${tpl.label}`,
    documentFamily: family,
    documentTypes: tpl.documentTypes,
    scope: SCOPES.UNIVERSAL,
    sourceName: null,
    sourceUrl: null,
    sourceHost: null,
    status: "active",
    version: {
      id: null,
      versionNo: 1,
      label: TEMPLATE_VERSION,
      state: "active",
      definition: definition.value,
      definitionSha: definitionHash(definition.value)
    }
  });
}

const SYSTEM_TEMPLATES = Object.freeze(
  Object.fromEntries(DOCUMENT_FAMILIES.map((f) => [f.key, buildSystemTemplate(f.key)]))
);

function systemTemplateFor(family) {
  return SYSTEM_TEMPLATES[family] || null;
}

/* ------------------------------------------------------------------ */
/* Version comparison                                                  */
/* ------------------------------------------------------------------ */

const COMPARED_PROPS = [
  "label",
  "type",
  "source",
  "sourceKey",
  "requirement",
  "requiredGroup",
  "enabled",
  "aliases",
  "pageHints",
  "keywords",
  "hints",
  "validation"
];

/**
 * Field-level diff between two definitions.
 * @returns {{ added: string[], removed: string[], changed: Array<{ key: string, changes: Array<{ prop: string, from: any, to: any }> }>, tableRulesChanged: boolean, hintsChanged: boolean }}
 */
function diffDefinitions(from, to) {
  const a = new Map(((from && from.fields) || []).map((f) => [f.key, f]));
  const b = new Map(((to && to.fields) || []).map((f) => [f.key, f]));
  const added = [...b.keys()].filter((k) => !a.has(k));
  const removed = [...a.keys()].filter((k) => !b.has(k));
  const changed = [];
  for (const [key, fb] of b) {
    const fa = a.get(key);
    if (!fa) continue;
    const changes = COMPARED_PROPS.filter(
      (p) => stableStringify(fa[p]) !== stableStringify(fb[p])
    ).map((p) => ({ prop: p, from: fa[p] ?? null, to: fb[p] ?? null }));
    if (changes.length) changed.push({ key, changes });
  }
  return {
    added,
    removed,
    changed,
    tableRulesChanged:
      stableStringify((from && from.tableRules) || null) !==
      stableStringify((to && to.tableRules) || null),
    hintsChanged:
      String((from && from.extractionHints) || "") !== String((to && to.extractionHints) || "")
  };
}

/** Scope key that may be held by at most one ACTIVE template (DB unique index). */
function activeScopeKey({ scope, documentFamily, sourceHost }) {
  return `${scope}|${documentFamily}|${scope === SCOPES.SOURCE_PROFILE ? String(sourceHost || "").toLowerCase() : "*"}`;
}

module.exports = {
  FIELD_KEY_RE,
  MAX_FIELDS,
  SCOPES,
  SYSTEM_TEMPLATES,
  definitionSchema,
  validateDefinition,
  definitionHash,
  stableStringify,
  checkPattern,
  systemTemplateRef,
  systemTemplateFor,
  diffDefinitions,
  activeScopeKey
};
