"use strict";

/**
 * Reviewer-facing evidence model for one analysed document.
 *
 * Built only from what the analysis already holds: verified facts (value + page +
 * verbatim evidence), rejected / ambiguous / missing fields, vacancy-table checks and
 * validation flags. Nothing here is inferred — a field without a source page or
 * evidence is shown without one, never with a fabricated one.
 */

const MAX_FIELDS = 80;
const MAX_LIST_ROWS = 12;
const MAX_TEXT = 300;

const FIELD_STATUS = Object.freeze({
  VERIFIED: "verified",
  REJECTED: "rejected",
  AMBIGUOUS: "ambiguous",
  MISSING: "missing"
});

function clip(value, max = MAX_TEXT) {
  if (value == null) return null;
  const s = String(value).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function pageOf(f) {
  const n = f && Number(f.page);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function fieldEntry(field, f, label) {
  return {
    field,
    label: label ? clip(label, 120) : null,
    value: clip(f.value),
    page: pageOf(f),
    evidence: clip(f.evidence, 400),
    source: f.source || null,
    status: FIELD_STATUS.VERIFIED
  };
}

function verifiedFields(verified) {
  const out = [];
  for (const [field, f] of Object.entries(verified || {})) {
    if (Array.isArray(f)) {
      f.slice(0, MAX_LIST_ROWS).forEach((row) => {
        if (row && row.value != null) out.push(fieldEntry(field, row, row.label || row.field || null));
      });
    } else if (f && f.value != null) {
      out.push(fieldEntry(field, f, null));
    }
  }
  return out;
}

/**
 * @param {object} analysis analyzeOfficialDocument() result
 * @returns {object|null}
 */
function buildReviewEvidence(analysis) {
  if (!analysis) return null;
  const validation = analysis.validation || { problems: [], warnings: [] };
  const facts = analysis.facts || {};
  const fields = verifiedFields(facts.verified);
  for (const u of facts.unverified || []) {
    fields.push({ field: String(u.field), label: u.label ? clip(u.label, 120) : null, value: clip(u.value), page: pageOf(u), evidence: null, source: null, status: FIELD_STATUS.REJECTED, reason: u.reason || null });
  }
  for (const p of validation.problems || []) {
    if (p.code !== "AMBIGUOUS_VALUE" || !p.field) continue;
    fields.push({ field: p.field, label: null, value: null, page: pageOf(p), evidence: null, source: null, status: FIELD_STATUS.AMBIGUOUS, reason: clip(p.message) });
  }
  for (const group of facts.missingRequired || []) {
    fields.push({ field: group.join(" / "), label: null, value: null, page: null, evidence: null, source: null, status: FIELD_STATUS.MISSING });
  }
  const flags = [
    ...(validation.problems || []).map((p) => ({ severity: "problem", code: p.code, field: p.field || null, page: pageOf(p), message: clip(p.message) })),
    ...(validation.warnings || []).map((w) => ({ severity: "warning", code: w.code, field: w.field || null, page: pageOf(w), message: clip(w.message) }))
  ];
  const signals = (analysis.prepass && analysis.prepass.signals) || {};
  const tables = (signals.vacancy_tables || []).map((t) => ({
    page: t.page,
    ok: Boolean(t.ok),
    rowCount: t.rowCount || 0,
    grandTotal: t.grandTotal != null ? t.grandTotal : null,
    issues: (t.issues || []).filter((x) => x.severity !== "info").map((x) => ({ severity: x.severity, code: x.code, page: x.page || t.page, message: clip(x.message) }))
  }));
  return {
    version: 1,
    documentType: analysis.classification ? analysis.classification.documentType : null,
    documentHash: analysis.documentHash || null,
    sourceUrls: (analysis.sourceUrls || []).slice(0, 6),
    matchLevel: analysis.matching ? analysis.matching.matchLevel : null,
    persistenceDecision: analysis.persistence ? analysis.persistence.decision : null,
    status: validation.status || null,
    flags,
    fields: fields.slice(0, MAX_FIELDS),
    tables,
    humanReviewRequired: true,
    autoPublishAllowed: false
  };
}

module.exports = {
  FIELD_STATUS,
  buildReviewEvidence
};
