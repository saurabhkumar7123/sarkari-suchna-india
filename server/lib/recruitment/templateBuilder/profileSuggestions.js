"use strict";

/**
 * Source-profile suggestions.
 *
 * A profile is suggested only with evidence:
 *   - the source is an authorized official source
 *   - at least MIN_RECURRENCE PDFs from that source share a layout (fingerprint or
 *     feature similarity), i.e. the layout is recurring, and
 *   - on those PDFs the universal template left required fields missing or a person had
 *     to correct values / add label mappings
 * A clean universal result never produces a suggestion. A suggestion is only a proposal:
 * saving or activating a profile needs an explicit human action.
 */

const { layoutSimilarity } = require("./layoutFingerprint");

const MIN_RECURRENCE = 2;
const SIMILAR_LAYOUT = 0.8;

/** "Closing date for application : 30.11.2026" → "Closing date for application" */
function labelFromEvidence(evidence, value) {
  const ev = String(evidence || "");
  const v = String(value || "").trim();
  if (!ev || !v) return null;
  const idx = ev.indexOf(v);
  const head = (idx > 0 ? ev.slice(0, idx) : ev.split(/[:：|]/)[0])
    .replace(/[\s:：\-–—=|]+$/u, "")
    .trim();
  if (head.length < 3 || head.length > 120 || /^\d+$/.test(head)) return null;
  return head;
}

/**
 * @param {{
 *   source: { host: string|null, authorized: boolean },
 *   family: string,
 *   level: string,                       selection level used ("built_in" | "universal" | "source_profile")
 *   current: { runId?: number, fingerprint: string, features: object, missingRequired: string[], corrections: object, mappingHints: object, fields?: object[] },
 *   priorRuns: Array<{ id: number, fingerprint: string, features: object, missingRequired: string[], corrections: object, mappingHints: object }>
 * }} input
 * @returns {{ suggest: boolean, reason: string, evidence?: object }}
 */
function evaluateProfileSuggestion(input) {
  const { source, family, level, current } = input;
  if (!source || !source.authorized || !source.host)
    return { suggest: false, reason: "source_not_authorized" };
  if (level === "source_profile") return { suggest: false, reason: "source_profile_already_used" };
  if (!current || !current.fingerprint) return { suggest: false, reason: "no_layout" };
  const similar = (input.priorRuns || []).filter(
    (r) =>
      r.fingerprint === current.fingerprint ||
      layoutSimilarity(r.features, current.features) >= SIMILAR_LAYOUT
  );
  const runs = [current, ...similar];
  if (runs.length < MIN_RECURRENCE)
    return { suggest: false, reason: "layout_not_recurring", recurrence: runs.length };

  const missingCounts = {};
  const correctedCounts = {};
  const aliases = {};
  for (const r of runs) {
    for (const k of r.missingRequired || []) missingCounts[k] = (missingCounts[k] || 0) + 1;
    for (const [k, c] of Object.entries(r.corrections || {})) {
      if (!c || c.action !== "set") continue;
      correctedCounts[k] = (correctedCounts[k] || 0) + 1;
      const label = labelFromEvidence(c.evidence, c.value);
      if (label) (aliases[k] = aliases[k] || new Set()).add(label);
    }
    for (const [k, list] of Object.entries(r.mappingHints || {})) {
      for (const a of list || []) (aliases[k] = aliases[k] || new Set()).add(String(a));
    }
  }
  const recurringGaps = Object.entries(missingCounts)
    .filter(([, n]) => n >= MIN_RECURRENCE)
    .map(([k]) => k);
  const corrected = Object.keys(correctedCounts);
  const aliasMap = Object.fromEntries(
    Object.entries(aliases).map(([k, set]) => [k, [...set].slice(0, 10)])
  );
  if (!recurringGaps.length && !corrected.length && !Object.keys(aliasMap).length) {
    return { suggest: false, reason: "universal_template_sufficient", recurrence: runs.length };
  }
  return {
    suggest: true,
    reason: "recurring_layout_with_gaps",
    evidence: {
      sourceHost: source.host,
      family,
      fingerprint: current.fingerprint,
      recurrence: runs.length,
      runIds: runs.map((r) => r.id || r.runId).filter(Boolean),
      recurringMissingRequired: recurringGaps,
      correctedFields: correctedCounts,
      suggestedAliases: aliasMap,
      features: current.features
    }
  };
}

module.exports = {
  MIN_RECURRENCE,
  evaluateProfileSuggestion,
  labelFromEvidence
};
