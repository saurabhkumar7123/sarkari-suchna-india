"use strict";

/**
 * Critical pipeline findings a Template Builder draft must not be published past.
 *
 * The document pipeline reports these as validation problems (vacancy total vs table, facts
 * that contradict each other or the stored recruitment, values that failed grounding, stage or
 * exam identity disagreement, stored facts that could not be read). They are kept in the draft's
 * server-owned state and re-evaluated at publish:
 *
 *   field-bound       — cleared only when every related field in the template has been
 *                        verified / corrected / excepted by a reviewer;
 *   association-bound — cleared only by a human recruitment decision (selected, confirmed new,
 *                        or a binding made after the automatic decision was withheld).
 *
 * A field-bound finding whose fields are not part of the template cannot be cleared here and
 * stays visible as a warning instead of a dead-end block.
 */

const { FIELD_STATES, RESOLVED_STATES, hasReviewerProvenance } = require("./fieldValidation");

const FIELD_BOUND = Object.freeze({
  VACANCY_TOTAL_MISMATCH: ["vacancy_count"],
  FACT_CONFLICT: null,
  GROUNDING_FAILED: null,
  DIFF_CONFLICT: null
});

const ASSOCIATION_BOUND = Object.freeze([
  "STAGE_DISAGREEMENT",
  "EXAM_IDENTITY_AMBIGUOUS",
  "EXISTING_FACTS_UNAVAILABLE",
  "STAGE_RULES_REVIEW",
  "IDENTITY_RULES_REVIEW"
]);

const HUMAN_MATCH_STATUSES = new Set(["resolved_by_human", "confirmed_new_by_human"]);

function baseField(name) {
  return String(name || "")
    .replace(/^identity\./, "")
    .split("[")[0]
    .split(".")[0]
    .split(":")[0];
}

function clip(s, max = 300) {
  const v = String(s || "").replace(/\s+/g, " ").trim();
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
}

/**
 * @param {object} analysis analyzeOfficialDocument result (validation.problems, diff)
 * @returns {Array<{ code: string, scope: "field"|"association", fields: string[], message: string }>}
 */
function deriveCriticalChecks(analysis) {
  const problems = (analysis && analysis.validation && analysis.validation.problems) || [];
  const diffConflictFields = ((analysis && analysis.diff && analysis.diff.entries) || [])
    .filter((e) => e.action === "CONFLICT")
    .map((e) => baseField(e.field));
  const out = [];
  const seen = new Set();
  for (const p of problems) {
    const code = p && p.code;
    let check = null;
    if (Object.prototype.hasOwnProperty.call(FIELD_BOUND, code)) {
      let fields = FIELD_BOUND[code];
      if (!fields) {
        if (code === "DIFF_CONFLICT") fields = diffConflictFields;
        else if (Array.isArray(p.fields)) fields = p.fields.map(baseField);
        else if (p.field) fields = [baseField(p.field)];
        else fields = [];
      }
      check = { code, scope: "field", fields: [...new Set(fields.filter(Boolean))], message: clip(p.message) };
    } else if (ASSOCIATION_BOUND.includes(code)) {
      check = { code, scope: "association", fields: [], message: clip(p.message) };
    }
    if (!check) continue;
    const key = `${check.code}|${check.fields.join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(check);
    if (out.length >= 20) break;
  }
  return out;
}

function fieldResolved(field) {
  return Boolean(field && RESOLVED_STATES.has(field.state) && hasReviewerProvenance(field));
}

/**
 * @param {{ checks?: object[], fields?: object[], associationDecidedByHuman?: boolean }} input
 * @returns {{ blocks: object[], warnings: object[] }}
 */
function evaluateCriticalChecks(input = {}) {
  const checks = Array.isArray(input.checks) ? input.checks : [];
  const byKey = new Map((input.fields || []).filter((f) => f && f.key).map((f) => [f.key, f]));
  const blocks = [];
  const warnings = [];
  for (const c of checks) {
    if (!c || typeof c.code !== "string") continue;
    if (c.scope === "association") {
      if (!input.associationDecidedByHuman) {
        blocks.push({
          code: "CRITICAL_CHECK_UNRESOLVED",
          check: c.code,
          message: `${c.message} — a person must decide the recruitment association before publishing`
        });
      }
      continue;
    }
    const present = (c.fields || []).filter((k) => byKey.has(k));
    if (!present.length) {
      warnings.push({ code: "CRITICAL_CHECK_OUTSIDE_TEMPLATE", check: c.code, message: `${c.message} (not a template field — check it in the PDF)` });
      continue;
    }
    const open = present.filter((k) => !fieldResolved(byKey.get(k)));
    if (open.length) {
      blocks.push({
        code: "CRITICAL_CHECK_UNRESOLVED",
        check: c.code,
        field: open[0],
        fields: open,
        message: `${c.message} — verify or correct ${open.join(", ")} against the PDF before publishing`
      });
    }
  }
  return { blocks, warnings };
}

/** Association decided by a person: human match resolution, or a binding the automation did not make. */
function associationDecidedByHuman(matching, boundRecruitmentId) {
  const status = matching && matching.status;
  if (HUMAN_MATCH_STATUSES.has(status)) return true;
  return boundRecruitmentId != null && status !== "matched";
}

module.exports = {
  ASSOCIATION_BOUND,
  FIELD_BOUND,
  deriveCriticalChecks,
  evaluateCriticalChecks,
  associationDecidedByHuman,
  FIELD_STATES
};
