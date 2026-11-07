"use strict";

/**
 * Manual-publish gate for drafts created by the Template Builder.
 *
 * Recomputed from the field states stored in the draft and the draft's CURRENT
 * recruitment binding — never from a cached "ok" flag. Drafts without any Template
 * Builder marker are not affected. Passing this gate does not publish anything:
 * Manual Publish by a person remains the only public-write path.
 *
 * Fails closed: a missing / unreadable draft, a template-origin draft whose state is gone,
 * or structurally malformed state is never read as "all checks passed".
 */

const {
  summarizeFields,
  publicationBlocks,
  publicationWarnings,
  FIELD_STATES,
  RESOLVED_STATES,
  hasReviewerProvenance
} = require("./fieldValidation");
const { MATCH_STATUS } = require("./recruitmentMatch");
const { evaluateCriticalChecks, associationDecidedByHuman } = require("./criticalChecks");

const NEW_FAMILY = "NEW_RECRUITMENT";
const TEMPLATE_ORIGIN = "template_builder";
const KNOWN_STATES = new Set(Object.values(FIELD_STATES));
const REQUIREMENTS = new Set(["required", "optional"]);

function isPlainObject(v) {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

/** Any marker that this draft came from the Template Builder (state is server-owned). */
function isTemplateBuilderDraftPayload(payload) {
  if (!isPlainObject(payload)) return false;
  return (
    Object.prototype.hasOwnProperty.call(payload, "templateExtraction") ||
    payload.origin === TEMPLATE_ORIGIN ||
    payload.draftSource === TEMPLATE_ORIGIN ||
    Boolean(isPlainObject(payload.documentIntelligence) && payload.documentIntelligence.templateBuilder === true)
  );
}

function blocked(code, message) {
  return { applies: true, allowed: false, blocks: [{ code, message }], warnings: [] };
}

/** Structural problems in stored state; any problem blocks publication. */
function stateProblems(te) {
  const problems = [];
  const rules = Array.isArray(te.rules) ? te.rules : null;
  const fields = Array.isArray(te.fields) ? te.fields : null;
  if (!rules || !fields) return ["rules/fields are not lists"];
  rules.forEach((r, i) => {
    if (!isPlainObject(r) || typeof r.key !== "string" || !r.key) problems.push(`rule ${i} has no key`);
    else if (!REQUIREMENTS.has(r.requirement)) problems.push(`rule ${r.key} has no Required/Optional setting`);
    else if (typeof r.enabled !== "boolean") problems.push(`rule ${r.key} has no enabled flag`);
  });
  fields.forEach((f, i) => {
    if (!isPlainObject(f) || typeof f.key !== "string" || !f.key) problems.push(`field ${i} has no key`);
    else if (!KNOWN_STATES.has(f.state)) problems.push(`field ${f.key} has an unknown state`);
    else if (RESOLVED_STATES.has(f.state) && !hasReviewerProvenance(f))
      problems.push(`field ${f.key} is marked ${f.state} without a reviewer record`);
  });
  if (!rules.some((r) => isPlainObject(r) && r.enabled === true && r.requirement === "required"))
    problems.push("no required field rules");
  if (!isPlainObject(te.extraction) || typeof te.extraction.reliable !== "boolean")
    problems.push("extraction reliability is missing");
  if (!isPlainObject(te.classification)) problems.push("classification is missing");
  if (!isPlainObject(te.matching) || typeof te.matching.status !== "string")
    problems.push("recruitment matching state is missing");
  return problems;
}

function matchingAtPublish(te, draftRow) {
  const m = te.matching || {};
  const family =
    (te.classification && te.classification.family) ||
    (te.template && te.template.documentFamily) ||
    null;
  const boundRecruitmentId =
    draftRow && draftRow.recruitment_id != null ? Number(draftRow.recruitment_id) : null;
  if (family === NEW_FAMILY) {
    const needsDecision =
      m.status === MATCH_STATUS.POSSIBLE_EXISTING || m.status === MATCH_STATUS.UNRESOLVED;
    const decided =
      boundRecruitmentId != null ||
      m.status === MATCH_STATUS.CONFIRMED_NEW_BY_HUMAN ||
      m.status === MATCH_STATUS.RESOLVED_BY_HUMAN;
    return { blocksPublication: needsDecision && !decided, message: m.message, status: m.status };
  }
  if (boundRecruitmentId == null) {
    return {
      blocksPublication: true,
      status: m.status || MATCH_STATUS.UNRESOLVED,
      message:
        m.status === MATCH_STATUS.NO_MATCH
          ? m.message
          : "Recruitment association is empty — select the correct recruitment before publishing this stage update"
    };
  }
  if (m.status === MATCH_STATUS.MATCHED) {
    return {
      blocksPublication: true,
      status: m.status,
      message: `Recruitment #${boundRecruitmentId} was attached automatically by an earlier version; a person must confirm it (Template Builder → this draft → Select recruitment) before publishing`
    };
  }
  return { blocksPublication: false, status: m.status, message: null };
}

/**
 * @param {{ payload?: object, payloadInvalid?: boolean, recruitment_id?: number|null }|null} draftRow
 * @returns {{ applies: boolean, allowed: boolean, blocks: object[], warnings?: object[] }}
 */
function evaluateTemplateDraftPublishGate(draftRow) {
  if (!draftRow || typeof draftRow !== "object")
    return blocked("DRAFT_MISSING", "The draft could not be found; nothing can be published from it");
  if (draftRow.payloadInvalid === true || !isPlainObject(draftRow.payload))
    return blocked(
      "DRAFT_PAYLOAD_UNREADABLE",
      "The stored draft content is unreadable; re-create the draft before publishing"
    );
  const payload = draftRow.payload;
  if (!isTemplateBuilderDraftPayload(payload)) return { applies: false, allowed: true, blocks: [] };
  const te = payload.templateExtraction;
  if (!isPlainObject(te))
    return blocked(
      "TEMPLATE_STATE_MISSING",
      "Template field states are missing from this draft; re-create it from the Template Builder"
    );
  const rules = Array.isArray(te.rules) ? te.rules : [];
  const fields = Array.isArray(te.fields) ? te.fields : [];
  if (!rules.length || !fields.length)
    return blocked(
      "TEMPLATE_STATE_MISSING",
      "Template field states are missing from this draft; re-create it from the Template Builder"
    );
  const problems = stateProblems(te);
  if (problems.length)
    return blocked(
      "TEMPLATE_STATE_INVALID",
      `Template field states are malformed (${problems.slice(0, 3).join("; ")}); re-create the draft from the Template Builder`
    );
  const summary = summarizeFields(fields, rules);
  const extraction = te.extraction;
  const ack = te.extractionAcknowledgement;
  const allRequiredResolved = summary.unresolvedRequired.length === 0;
  const extractionBlock =
    extraction.reliable === false && !(ack && ack.by && allRequiredResolved) ? extraction : null;
  const duplicate =
    te.duplicate && te.duplicate.isDuplicate && !te.duplicate.confirmedBy ? te.duplicate : null;
  const blocks = publicationBlocks({
    summary,
    rules,
    matching: matchingAtPublish(te, draftRow),
    extraction: extractionBlock,
    duplicate,
    configurationError: te.configurationError || null
  });
  if (te.criticalChecks != null && !Array.isArray(te.criticalChecks)) {
    return blocked(
      "TEMPLATE_STATE_INVALID",
      "Critical check state is malformed; re-create the draft from the Template Builder"
    );
  }
  const boundRecruitmentId =
    draftRow.recruitment_id != null ? Number(draftRow.recruitment_id) : null;
  const critical = evaluateCriticalChecks({
    checks: te.criticalChecks || [],
    fields,
    associationDecidedByHuman: associationDecidedByHuman(te.matching, boundRecruitmentId)
  });
  blocks.push(...critical.blocks);
  return {
    applies: true,
    allowed: blocks.length === 0,
    blocks,
    warnings: [...publicationWarnings(summary, rules), ...critical.warnings]
  };
}

module.exports = {
  evaluateTemplateDraftPublishGate,
  isTemplateBuilderDraftPayload
};
