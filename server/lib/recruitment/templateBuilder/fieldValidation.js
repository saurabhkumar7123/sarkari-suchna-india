"use strict";

/**
 * Typed field validation, field review states and publication-block reasons.
 *
 * Field states:
 *   extracted            automated value grounded on a PDF page (evidence found), not yet human-checked
 *   unverified           value present but not checkable against the PDF (e.g. a URL typed by the admin)
 *   missing              no value
 *   uncertain            a candidate exists but failed grounding / typing / came from OCR
 *   conflicting          the source states different values, or values contradict each other
 *   manually_corrected   value entered or changed by a person (typed-validated, audited)
 *   verified             a person confirmed the value against the PDF
 *   exception            a person recorded an auditable exception ("not stated in this notice")
 *
 * Only verified / manually_corrected / exception count as RESOLVED for publication.
 * Hiding a warning never resolves it.
 */

const { findDates } = require("../documentIntelligence/dates");
const { toAsciiDigits } = require("../documentIntelligence/unicodeText");

const FIELD_STATES = Object.freeze({
  EXTRACTED: "extracted",
  UNVERIFIED: "unverified",
  MISSING: "missing",
  UNCERTAIN: "uncertain",
  CONFLICTING: "conflicting",
  MANUALLY_CORRECTED: "manually_corrected",
  VERIFIED: "verified",
  EXCEPTION: "exception"
});

const RESOLVED_STATES = Object.freeze(
  new Set([FIELD_STATES.VERIFIED, FIELD_STATES.MANUALLY_CORRECTED, FIELD_STATES.EXCEPTION])
);
const HAS_VALUE_STATES = Object.freeze(
  new Set([
    FIELD_STATES.EXTRACTED,
    FIELD_STATES.UNVERIFIED,
    FIELD_STATES.MANUALLY_CORRECTED,
    FIELD_STATES.VERIFIED
  ])
);

/** Exception reasons the policy accepts for a required field. */
const EXCEPTION_REASONS = Object.freeze([
  "not_stated_in_notice",
  "not_applicable_to_document",
  "stated_in_separate_document"
]);
const MIN_EXCEPTION_NOTE = 10;

const FEE_CONCESSION_RE =
  /exempt|\bnil\b|\bfree\b|no\s+fee|छूट|निःशुल्क|शुल्क\s+नहीं|मुक्त|शून्य/iu;
const BARE_NOT_IDENTIFIER_RE =
  /^(?:(?:tier|phase|paper|stage|part|page|pg)[\s.:-]*(?:[ivx]+|\d{1,3})|(?:19|20)\d{2}|\d{1,3}|page\s+\d+\s+of\s+\d+)$/i;
const MAX_VALUE_LENGTH = 5000;

function asText(value) {
  if (value == null) return "";
  return String(value).trim();
}

function numberFrom(value) {
  const s = toAsciiDigits(asText(value)).replace(/(\d),(?=\d)/g, "$1");
  const m = s.match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

function patternCheck(text, validation) {
  if (!validation || !validation.pattern) return null;
  try {
    return new RegExp(validation.pattern, "u").test(text.slice(0, 500)) ? null : "pattern_mismatch";
  } catch {
    return "pattern_invalid";
  }
}

function rangeCheck(n, validation) {
  if (!validation) return null;
  if (validation.min != null && n < validation.min) return "below_min";
  if (validation.max != null && n > validation.max) return "above_max";
  return null;
}

function safeUrl(value) {
  try {
    const u = new URL(asText(value));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

function hostAllowed(host, allowedHosts) {
  const h = String(host || "")
    .toLowerCase()
    .replace(/^www\./, "");
  return allowedHosts.some((a) => {
    const x = String(a)
      .toLowerCase()
      .replace(/^www\./, "");
    return h === x || h.endsWith(`.${x}`);
  });
}

/**
 * Validate one value against its field type and rules.
 * @returns {{ ok: boolean, errors: string[], normalized?: any }}
 */
function validateValue(type, value, validation = {}) {
  const errors = [];
  if (type === "table")
    return {
      ok: value != null && typeof value === "object",
      errors: value != null && typeof value === "object" ? [] : ["table_expected"]
    };
  if (type === "list") {
    const rows = Array.isArray(value) ? value : [];
    if (!rows.length) return { ok: false, errors: ["list_empty"] };
    const bad = rows.filter((r) => !r || asText(r.value) === "");
    if (bad.length) errors.push("list_row_without_value");
    return { ok: !errors.length, errors, normalized: rows.length };
  }
  const text = asText(value);
  if (!text) return { ok: false, errors: ["empty"] };
  if (text.length > MAX_VALUE_LENGTH) return { ok: false, errors: ["too_long"] };
  if (validation.maxLength && text.length > validation.maxLength) errors.push("too_long");
  const pattern = patternCheck(text, validation);
  if (pattern) errors.push(pattern);
  let normalized;

  switch (type) {
    case "date": {
      const dates = findDates(text).filter((d) => d.valid);
      if (!dates.length) errors.push("not_a_date");
      else normalized = dates[0].iso;
      break;
    }
    case "date_range": {
      const dates = findDates(text).filter((d) => d.valid);
      if (!dates.length) errors.push("not_a_date");
      else {
        normalized = [dates[0].iso, (dates[1] || dates[0]).isoEnd || (dates[1] || dates[0]).iso];
        if (normalized[0] > normalized[1]) errors.push("range_start_after_end");
      }
      break;
    }
    case "number":
    case "age": {
      const n = numberFrom(text);
      if (n == null || !Number.isFinite(n)) errors.push("not_a_number");
      else {
        if (type === "number" && n < 0) errors.push("negative");
        if (type === "age" && (n < 10 || n > 80)) errors.push("age_out_of_range");
        const r = rangeCheck(n, validation);
        if (r) errors.push(r);
        normalized = n;
      }
      break;
    }
    case "year": {
      const n = numberFrom(text);
      if (n == null || !Number.isInteger(n) || n < 1990 || n > 2100) errors.push("not_a_year");
      else {
        const r = rangeCheck(n, validation);
        if (r) errors.push(r);
        normalized = n;
      }
      break;
    }
    case "money": {
      const n = numberFrom(text);
      if (n == null && !FEE_CONCESSION_RE.test(text)) errors.push("not_an_amount");
      else if (n != null) {
        if (n < 0) errors.push("negative");
        const r = rangeCheck(n, validation);
        if (r) errors.push(r);
        normalized = n;
      }
      break;
    }
    case "url": {
      const u = safeUrl(text);
      if (!u) errors.push("not_a_safe_http_url");
      else {
        const allowed = Array.isArray(validation.allowedHosts) ? validation.allowedHosts : [];
        if (allowed.length && !hostAllowed(u.hostname, allowed)) errors.push("host_not_allowed");
        normalized = u.href;
      }
      break;
    }
    case "identifier": {
      if (BARE_NOT_IDENTIFIER_RE.test(text)) errors.push("identifier_is_date_page_tier_or_year");
      const dates = findDates(text);
      if (dates.length && !text.replace(dates[0].raw, "").replace(/[^\p{L}\p{N}]/gu, ""))
        errors.push("identifier_is_date_page_tier_or_year");
      if (text.length > 160) errors.push("too_long");
      break;
    }
    default:
      break;
  }
  return { ok: !errors.length, errors: [...new Set(errors)], normalized };
}

/** Reviewer actions that can produce each human-resolved state (see applyCorrection). */
const RESOLUTION_ACTIONS = Object.freeze({
  [FIELD_STATES.VERIFIED]: Object.freeze(["verify", "choose"]),
  [FIELD_STATES.MANUALLY_CORRECTED]: Object.freeze(["set"]),
  [FIELD_STATES.EXCEPTION]: Object.freeze(["exception"])
});

/** A resolved state is genuine only with the reviewer action (actor + time) that produces it. */
function hasReviewerProvenance(field) {
  const actions = field && RESOLUTION_ACTIONS[field.state];
  if (!actions) return false;
  const c = field.correction;
  return Boolean(c && c.by && c.at && actions.includes(c.action) && !c.stale);
}

function isResolved(field) {
  return Boolean(field) && RESOLVED_STATES.has(field.state);
}

function hasValue(field) {
  return Boolean(field) && HAS_VALUE_STATES.has(field.state);
}

/**
 * Required fields grouped: a field without a group is its own group.
 * @param {Array<{ key, requirement, requiredGroup, enabled }>} rules
 * @returns {Array<{ group: string, keys: string[] }>}
 */
function requiredGroups(rules) {
  const map = new Map();
  for (const r of rules || []) {
    if (!r.enabled || r.requirement !== "required") continue;
    const g = r.requiredGroup || r.key;
    if (!map.has(g)) map.set(g, []);
    map.get(g).push(r.key);
  }
  return [...map.entries()].map(([group, keys]) => ({ group, keys }));
}

/**
 * Summary of a field set against its rules: what blocks publication and why.
 * @param {object[]} fields resolved preview fields ({ key, state, typeErrors, ... })
 * @param {object[]} rules template field rules
 */
function summarizeFields(fields, rules) {
  const byKey = new Map((fields || []).map((f) => [f.key, f]));
  const groups = requiredGroups(rules);
  const missingRequired = [];
  const unresolvedRequired = [];
  for (const g of groups) {
    const members = g.keys.map((k) => byKey.get(k)).filter(Boolean);
    if (!members.some(hasValue) && !members.some((m) => m.state === FIELD_STATES.EXCEPTION))
      missingRequired.push(g);
    if (!members.some(isResolved)) unresolvedRequired.push(g);
  }
  const enabled = (fields || []).filter((f) => f.enabled !== false);
  const typeErrors = enabled
    .filter(
      (f) =>
        Array.isArray(f.typeErrors) && f.typeErrors.length && f.state !== FIELD_STATES.EXCEPTION
    )
    .map((f) => ({ key: f.key, errors: f.typeErrors }));
  const conflicts = enabled.filter((f) => f.state === FIELD_STATES.CONFLICTING).map((f) => f.key);
  const uncertain = enabled.filter((f) => f.state === FIELD_STATES.UNCERTAIN).map((f) => f.key);
  const withValue = enabled.filter((f) => hasValue(f) && f.type !== "table");
  const withEvidence = withValue.filter((f) => f.evidence && f.page != null);
  return {
    totalFields: enabled.length,
    withValue: withValue.length,
    withEvidence: withEvidence.length,
    evidenceCoverage: withValue.length
      ? Math.round((withEvidence.length / withValue.length) * 100)
      : null,
    requiredGroups: groups,
    missingRequired,
    unresolvedRequired,
    typeErrors,
    conflicts,
    uncertain,
    states: enabled.reduce((acc, f) => {
      acc[f.state] = (acc[f.state] || 0) + 1;
      return acc;
    }, {})
  };
}

function groupLabel(group, rules) {
  const labels = group.keys.map((k) => {
    const r = (rules || []).find((x) => x.key === k);
    return r ? r.label : k;
  });
  return labels.join(" / ");
}

/**
 * Reasons publication is blocked. Empty array = no template-level block (human publish still required).
 * @param {{ summary, rules, matching, extraction, duplicate, configurationError }} input
 */
function publicationBlocks(input = {}) {
  const blocks = [];
  const { summary, rules } = input;
  if (input.configurationError)
    blocks.push({ code: "CONFIGURATION_ERROR", message: input.configurationError });
  if (input.extraction && input.extraction.reliable === false) {
    blocks.push({
      code: "EXTRACTION_UNRELIABLE",
      message: `PDF extraction is unreliable (${(input.extraction.reasons || []).join(", ") || "low quality"}); every value must be checked against the PDF`
    });
  }
  if (summary) {
    const unresolvedKeys = new Set(summary.unresolvedRequired.flatMap((g) => g.keys));
    for (const g of summary.unresolvedRequired) {
      blocks.push({
        code: "REQUIRED_FIELD_UNRESOLVED",
        field: g.keys[0],
        group: g.group,
        message: `Required: ${groupLabel(g, rules)} — verify, correct, or record an allowed exception`
      });
    }
    for (const t of summary.typeErrors.filter((x) => unresolvedKeys.has(x.key)))
      blocks.push({
        code: "FIELD_TYPE_ERROR",
        field: t.key,
        message: `${t.key}: ${t.errors.join(", ")}`
      });
    for (const k of summary.conflicts.filter((x) => unresolvedKeys.has(x)))
      blocks.push({
        code: "FIELD_CONFLICT",
        field: k,
        message: `${k}: conflicting values — choose and verify one`
      });
  }
  const m = input.matching;
  if (m && m.blocksPublication)
    blocks.push({
      code: "RECRUITMENT_MATCH_UNRESOLVED",
      message: m.message || "Recruitment association is unresolved — select the correct recruitment"
    });
  if (input.duplicate && input.duplicate.isDuplicate) {
    blocks.push({
      code: "DUPLICATE_NOTICE",
      message: `The same PDF already produced draft #${input.duplicate.draftId || "?"}${input.duplicate.updateId ? ` / update #${input.duplicate.updateId}` : ""}`
    });
  }
  return blocks;
}

/** Flags that do not block publication (optional-field problems); they stay visible until resolved. */
function publicationWarnings(summary, rules) {
  if (!summary) return [];
  const required = new Set(
    (rules || [])
      .filter((r) => r.enabled !== false && r.requirement === "required")
      .map((r) => r.key)
  );
  const out = [];
  for (const t of summary.typeErrors.filter((x) => !required.has(x.key)))
    out.push({
      code: "OPTIONAL_FIELD_TYPE_ERROR",
      field: t.key,
      message: `${t.key}: ${t.errors.join(", ")} (kept out of the draft)`
    });
  for (const k of summary.conflicts.filter((x) => !required.has(x)))
    out.push({
      code: "OPTIONAL_FIELD_CONFLICT",
      field: k,
      message: `${k}: conflicting values (kept out of the draft)`
    });
  for (const k of summary.uncertain.filter((x) => !required.has(x)))
    out.push({
      code: "OPTIONAL_FIELD_UNCERTAIN",
      field: k,
      message: `${k}: uncertain value (kept out of the draft)`
    });
  return out;
}

/**
 * Validate a human exception against the policy.
 * @returns {{ ok: boolean, error?: string }}
 */
function validateException({ reason, note }) {
  if (!EXCEPTION_REASONS.includes(reason))
    return { ok: false, error: "exception_reason_not_allowed" };
  if (asText(note).length < MIN_EXCEPTION_NOTE)
    return { ok: false, error: `exception_note_min_${MIN_EXCEPTION_NOTE}_chars` };
  return { ok: true };
}

module.exports = {
  FIELD_STATES,
  RESOLVED_STATES,
  EXCEPTION_REASONS,
  MIN_EXCEPTION_NOTE,
  validateValue,
  validateException,
  RESOLUTION_ACTIONS,
  hasReviewerProvenance,
  isResolved,
  hasValue,
  requiredGroups,
  summarizeFields,
  publicationBlocks,
  publicationWarnings,
  numberFrom,
  safeUrl
};
