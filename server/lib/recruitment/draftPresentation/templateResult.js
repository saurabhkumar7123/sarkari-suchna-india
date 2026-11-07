"use strict";

/**
 * Template Builder result → presentation input (read-only).
 *
 * Uses the same draft-eligibility rule as the extraction's own draft renderer: only
 * enabled fields with `includeInDraft` reach the body. Validated vacancy tables are
 * passed through for table rendering; enabled fields kept out of the draft because they
 * are conflicting / uncertain / unverified are passed as `withheld` so they are flagged.
 * The result object is never modified.
 */

const { LIFECYCLE_TEMPLATES } = require("../documentIntelligence/publicTemplates");
const { buildDraftPresentation } = require("./presentationModel");
const { serializePresentation } = require("./publisherText");

const WITHHELD_STATES = Object.freeze(new Set(["conflicting", "uncertain", "unverified"]));

function envelope(f) {
  return { value: f.value, page: f.page, evidence: f.evidence, confidence: "high", verified: true, source: f.method };
}

function representativeType(family, classified) {
  const tpl = LIFECYCLE_TEMPLATES[family];
  if (!tpl) return classified;
  return tpl.documentTypes.includes(classified) ? classified : tpl.documentTypes[0];
}

/**
 * @param {object} result Template Builder `applyTemplate` result
 * @returns {object} buildDraftPresentation input
 */
function presentationInputFromTemplateResult(result) {
  const verifiedFacts = {};
  const identity = {};
  const extraRows = [];
  const withheld = [];
  let vacancyTables = [];
  for (const f of result.fields || []) {
    if (!f.enabled) continue;
    if (!f.includeInDraft || f.value == null) {
      if (WITHHELD_STATES.has(f.state) && f.source !== "document") {
        withheld.push({ field: f.sourceKey || f.key, label: f.label || f.key, state: f.state, reason: (f.warnings && f.warnings[0]) || null, page: f.page || null });
      }
      continue;
    }
    if (f.type === "table") {
      if (Array.isArray(f.value)) vacancyTables = f.value;
      continue;
    }
    if (f.source === "identity") {
      identity[f.sourceKey] = { ...envelope(f), source: "pdf" };
      if (f.sourceKey === "organization") identity.organization.displayName = f.value;
      continue;
    }
    if (f.custom || f.source === "manual") {
      if (f.type !== "list") extraRows.push({ label: f.label, value: String(f.value), field: f.key });
      continue;
    }
    if (f.type === "list") {
      verifiedFacts[f.sourceKey] = (f.value || []).map((r) => ({
        label: r.label,
        value: r.value,
        page: r.page,
        evidence: r.evidence,
        confidence: "high",
        verified: true
      }));
    } else verifiedFacts[f.sourceKey] = envelope(f);
  }
  const classification = result.classification || {};
  return {
    documentType: representativeType(classification.family || (result.template && result.template.documentFamily), classification.documentType),
    identity,
    verifiedFacts,
    title: identity.recruitment_title ? identity.recruitment_title.value : "",
    sourcePdfUrl: result.source && result.source.authorized ? result.source.url : null,
    noticeStatus: result.noticeStatus || null,
    vacancyTables,
    extraRows,
    withheld
  };
}

/**
 * Reader-facing draft for a Template Builder result.
 * @param {object} result
 * @param {{ layout?: object|null }} [options] draft template layout (section order / titles) for the stage
 * @returns {{ text: string, recruitmentTitle: string|null, reviewNotes: object[], presentation: object }}
 */
function presentTemplateResult(result, options = {}) {
  const input = presentationInputFromTemplateResult(result);
  const model = buildDraftPresentation(options.layout ? { ...input, layout: options.layout } : input);
  const { text } = serializePresentation(model);
  return {
    text,
    recruitmentTitle: model.recruitmentTitle || (input.identity.recruitment_title && input.identity.recruitment_title.value) || null,
    reviewNotes: model.reviewNotes,
    presentation: model
  };
}

module.exports = {
  presentationInputFromTemplateResult,
  presentTemplateResult
};
