"use strict";

/**
 * Field-level diff between stored (previously human-published) verified facts
 * and newly verified facts for a HIGH-matched recruitment.
 *
 * Actions: ADD · UPDATE · KEEP · NO_CHANGE · CONFLICT
 *  - new value null/absent → KEEP (never delete a verified value)
 *  - identity fields that differ → CONFLICT
 *  - a stage document may only change its own fields; anything else that differs → CONFLICT
 *  - a value a human edited at publish differs → CONFLICT (only a corrigendum may update it)
 *  - CORRIGENDUM / APPLICATION_UPDATE may change vacancy / fee / eligibility / age / dates / selection
 */

const { DOCUMENT_TYPES } = require("./documentClassifier");
const { CORRECTABLE_FIELDS, STAGE_SCHEMA_FIELDS, STAGE_SCHEMA_BY_TYPE, fieldKind } = require("./aiSchemas");
const { findDates } = require("./dates");
const { looseKey } = require("./unicodeText");
const { numbersIn } = require("./grounding");
const { STAGE_RELEASE_FIELDS, CANONICAL_DATE_FIELDS, releaseFieldForStage, canonicalDateFieldForText } = require("../dateFactLabels");

const DIFF_ACTIONS = Object.freeze({
  ADD: "ADD",
  UPDATE: "UPDATE",
  KEEP: "KEEP",
  NO_CHANGE: "NO_CHANGE",
  CONFLICT: "CONFLICT"
});

const IDENTITY_FIELDS = Object.freeze(["organization", "advertisement_no", "notification_no", "recruitment_year", "exam_name"]);

function scalarValue(f) {
  if (f == null) return null;
  if (typeof f === "object" && !Array.isArray(f)) {
    if (f.verified === false) return null;
    return f.value == null || String(f.value).trim() === "" ? null : String(f.value).trim();
  }
  const s = String(f).trim();
  return s ? s : null;
}

function comparable(field, value) {
  const kind = fieldKind(field);
  if (kind === "date") {
    const d = findDates(value).filter((x) => x.valid).map((x) => x.iso);
    if (d.length) return d.join("|");
  }
  if (kind === "number" || kind === "money" || kind === "age" || kind === "year") {
    const n = numbersIn(value);
    if (n.length) return n.join("|");
  }
  if (kind === "url") return String(value).trim().toLowerCase().replace(/\/+$/, "");
  return looseKey(value);
}

/**
 * Field a correction changes: its own enum field, or — for `other` / missing — the canonical date
 * field its label (or evidence line) names unambiguously. Unknown stays unknown.
 */
function correctionField(c) {
  if (c.field && c.field !== "other") return c.field;
  return canonicalDateFieldForText(c.label || "") || canonicalDateFieldForText(c.evidence || "") || null;
}

/**
 * Flatten facts (scalars + labelled date list + corrections) into field → envelope.
 * An Important Dates row whose label names a stored canonical date (e.g. "Last date for receipt of
 * online applications" → application_last_date) is compared under that field, so a changed date is an
 * UPDATE of the stored value rather than an unrelated ADD; an explicit scalar of that field wins.
 */
function flattenFacts(facts, documentType) {
  const flat = {};
  const lists = [];
  for (const [name, v] of Object.entries(facts || {})) {
    if (name === "warnings" || name === "corrections") continue;
    if (Array.isArray(v)) {
      if (name === "important_dates") lists.push(v);
      continue;
    }
    const value = scalarValue(v);
    if (value != null) flat[name] = typeof v === "object" ? { ...v, value } : { value };
  }
  for (const list of lists) {
    for (const item of list) {
      const value = scalarValue(item);
      if (!value || !item.label) continue;
      const canonical = canonicalDateFieldForText(item.label);
      if (canonical) {
        if (!flat[canonical]) flat[canonical] = { ...item, value, field: canonical, fromLabel: item.label };
        continue;
      }
      flat[`important_dates:${looseKey(item.label)}`] = { ...item, value, field: "important_dates" };
    }
  }
  if (documentType === DOCUMENT_TYPES.CORRIGENDUM || documentType === DOCUMENT_TYPES.APPLICATION_UPDATE) {
    for (const c of facts.corrections || []) {
      const field = c ? correctionField(c) : null;
      if (field && c.new_value != null) {
        flat[field] = { value: String(c.new_value), page: c.page, evidence: c.evidence, confidence: c.confidence, correction: true, old_value: c.old_value || null, label: c.label || null };
      }
    }
  }
  return flat;
}

function allowedFieldsFor(documentType) {
  if (documentType === DOCUMENT_TYPES.NEW_RECRUITMENT) return null;
  const allowed = new Set(["important_dates", "other_links", "official_notice_url"]);
  if (documentType === DOCUMENT_TYPES.CORRIGENDUM || documentType === DOCUMENT_TYPES.APPLICATION_UPDATE) {
    for (const f of CORRECTABLE_FIELDS) allowed.add(f);
    // A corrigendum may reschedule any stored lifecycle date (exam, admit card, result …).
    for (const f of CANONICAL_DATE_FIELDS) allowed.add(f);
  }
  const schemaKey = STAGE_SCHEMA_BY_TYPE[documentType];
  const def = schemaKey ? STAGE_SCHEMA_FIELDS[schemaKey] : null;
  if (def) for (const f of def.scalar) allowed.add(f);
  return allowed;
}

/**
 * Stored facts as a stage document sees them: its stage-local `release_date` is the stored
 * release date of that stage (admit_card_release_date / answer_key_release_date). Facts stored
 * before the split only have a stage-less `release_date`, which is used as before.
 */
function stageViewOfStored(existing, documentType) {
  const stored = existing && typeof existing === "object" ? { ...existing } : {};
  const split = STAGE_RELEASE_FIELDS.some((f) => stored[f] != null);
  const own = releaseFieldForStage(documentType);
  if (split) delete stored.release_date;
  if (own && stored[own] != null) stored.release_date = stored[own];
  for (const f of STAGE_RELEASE_FIELDS) delete stored[f];
  return stored;
}

function isHumanApproved(env) {
  return Boolean(env && (env.humanApproved === true || env.humanEdited === true));
}

/**
 * @param {{ existing?: object, incoming?: object, documentType: string }} input
 *   existing — stored verified facts (field → envelope|value)
 *   incoming — newly verified facts (call-2 shaped, grounded)
 */
function diffVerifiedFacts(input) {
  const documentType = input.documentType;
  const existing = flattenFacts(stageViewOfStored(input.existing, documentType), null);
  const incoming = flattenFacts(input.incoming || {}, documentType);
  const allowed = allowedFieldsFor(documentType);
  const fields = new Set([...Object.keys(existing), ...Object.keys(incoming)]);
  const entries = [];

  for (const key of [...fields].sort()) {
    const baseField = key.startsWith("important_dates:") ? "important_dates" : key;
    const prev = existing[key] ? existing[key].value : null;
    const next = incoming[key] ? incoming[key].value : null;
    const meta = incoming[key] || {};
    // A date read from an Important Dates row keeps the row's scope (any stage may list dates).
    const scopeField = meta.fromLabel ? "important_dates" : baseField;
    const entry = {
      field: key,
      previousValue: prev,
      newValue: next,
      page: meta.page == null ? null : meta.page,
      evidence: meta.evidence || null
    };
    if (meta.fromLabel || meta.label) entry.label = meta.fromLabel || meta.label;

    if (next == null) {
      entries.push({ ...entry, action: DIFF_ACTIONS.KEEP, newValue: prev, reason: prev == null ? "absent_in_both" : "not_mentioned_in_new_source" });
      continue;
    }
    if (prev == null) {
      if (allowed && !allowed.has(scopeField)) {
        entries.push({ ...entry, action: DIFF_ACTIONS.CONFLICT, reason: "field_outside_document_scope" });
      } else {
        entries.push({ ...entry, action: DIFF_ACTIONS.ADD });
      }
      continue;
    }
    if (comparable(baseField === "important_dates" ? "important_dates" : key, prev) === comparable(baseField === "important_dates" ? "important_dates" : key, next)) {
      entries.push({ ...entry, action: DIFF_ACTIONS.NO_CHANGE });
      continue;
    }
    if (IDENTITY_FIELDS.includes(key)) {
      entries.push({ ...entry, action: DIFF_ACTIONS.CONFLICT, reason: "identity_field_differs" });
      continue;
    }
    if (meta.conflict) {
      entries.push({ ...entry, action: DIFF_ACTIONS.CONFLICT, reason: "source_internal_conflict" });
      continue;
    }
    const humanApproved = isHumanApproved(existing[key]);
    // Human-approved values stay canonical: only a corrigendum may propose a change, and only for human approval.
    if (humanApproved && !meta.correction) {
      entries.push({ ...entry, action: DIFF_ACTIONS.CONFLICT, reason: "differs_from_human_approved_value", humanApprovedValue: prev });
      continue;
    }
    if (allowed && !allowed.has(scopeField)) {
      entries.push({ ...entry, action: DIFF_ACTIONS.CONFLICT, reason: "field_outside_document_scope" });
      continue;
    }
    if (meta.correction && meta.old_value != null && comparable(key, meta.old_value) !== comparable(key, prev)) {
      entries.push({ ...entry, action: DIFF_ACTIONS.CONFLICT, reason: "correction_old_value_differs_from_stored", statedOldValue: meta.old_value });
      continue;
    }
    const update = { ...entry, action: DIFF_ACTIONS.UPDATE, reason: meta.correction ? "corrigendum" : "changed_in_new_source" };
    if (humanApproved) Object.assign(update, { requiresHumanApproval: true, humanApprovedValue: prev });
    entries.push(update);
  }

  const summary = Object.fromEntries(Object.values(DIFF_ACTIONS).map((a) => [a, entries.filter((e) => e.action === a).length]));
  const requiresHumanApproval = entries.filter((e) => e.requiresHumanApproval).length;
  return {
    documentType,
    entries,
    summary,
    hasConflicts: summary.CONFLICT > 0,
    hasChanges: summary.ADD + summary.UPDATE > 0,
    requiresHumanApproval,
    autoApplyAllowed: false
  };
}

/**
 * Apply a diff to produce the merged fact map that should be shown to reviewers
 * (ADD/UPDATE take the new value; KEEP/NO_CHANGE/CONFLICT keep the stored value).
 */
function mergeFactsWithDiff(existing, diff) {
  const merged = { ...(existing || {}) };
  for (const e of diff.entries) {
    if (e.action === DIFF_ACTIONS.ADD || e.action === DIFF_ACTIONS.UPDATE) {
      merged[e.field] = { value: e.newValue, page: e.page, evidence: e.evidence, verified: true };
    }
  }
  return merged;
}

module.exports = {
  DIFF_ACTIONS,
  diffVerifiedFacts,
  flattenFacts,
  mergeFactsWithDiff,
  stageViewOfStored
};
