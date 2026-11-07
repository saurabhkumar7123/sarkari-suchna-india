"use strict";

/**
 * Recruitment association status for a template extraction.
 *
 * Built on the existing matcher (evaluateLifecycleMatch + resolvePersistenceDecision via
 * analyzeOfficialDocument), which matches on PDF-derived identity only. This module adds
 * the review rules:
 *   - a stage update is never attached automatically: a HIGH match is a proposal, and every
 *     outcome leaves the association EMPTY, keeps the candidates and blocks publication until a
 *     person selects the recruitment
 *   - a stage update never creates a recruitment
 *   - a new-recruitment notice that matches an existing recruitment is a possible duplicate
 *   - a human selection (or "confirmed new") is recorded and replaces the automatic status
 */

const { MATCH_LEVELS, PERSISTENCE_DECISIONS } = require("../lifecycleSafety");

const MATCH_STATUS = Object.freeze({
  /** Legacy: automatic attach on a HIGH match. No longer produced; kept to read old drafts. */
  MATCHED: "matched",
  PROPOSED: "proposed_match",
  UNRESOLVED: "unresolved",
  NO_MATCH: "no_match",
  NEW_RECRUITMENT: "new_recruitment",
  POSSIBLE_EXISTING: "possible_existing_recruitment",
  RESOLVED_BY_HUMAN: "resolved_by_human",
  CONFIRMED_NEW_BY_HUMAN: "confirmed_new_by_human",
  NOT_EVALUATED: "not_evaluated"
});

const NEW_FAMILY = "NEW_RECRUITMENT";

function candidateView(c) {
  return {
    recruitmentId:
      c.recruitmentId != null
        ? Number(c.recruitmentId)
        : c.kind === "recruitment" && c.id != null
          ? Number(c.id)
          : null,
    kind: c.kind || null,
    id: c.id != null ? Number(c.id) : null,
    title: c.title || null,
    level: c.level || null,
    score: c.score != null ? c.score : null,
    matchedSignals: (c.matchedSignals || []).slice(0, 12),
    conflictingSignals: (c.conflictingSignals || []).slice(0, 12)
  };
}

/**
 * @param {{ family: string, analysis?: object|null, resolution?: object|null }} input
 */
function deriveMatchStatus({ family, analysis, resolution } = {}) {
  const matching = (analysis && analysis.matching) || {};
  const persistence = (analysis && analysis.persistence) || {};
  const candidates = (matching.candidates || []).map(candidateView);
  const base = {
    family,
    matchLevel: matching.matchLevel || null,
    persistenceDecision: persistence.decision || null,
    persistenceReason: persistence.reason || null,
    identityEvidence: matching.identityNotice || null,
    candidates,
    recruitmentId: null,
    resolution: resolution || null
  };
  const isNew = family === NEW_FAMILY;

  if (resolution && resolution.action === "select" && Number(resolution.recruitmentId) > 0) {
    return {
      ...base,
      status: MATCH_STATUS.RESOLVED_BY_HUMAN,
      recruitmentId: Number(resolution.recruitmentId),
      blocksPublication: false,
      message: `Recruitment #${resolution.recruitmentId} selected by ${resolution.by || "an administrator"}`
    };
  }
  if (resolution && resolution.action === "confirm_new" && isNew) {
    return {
      ...base,
      status: MATCH_STATUS.CONFIRMED_NEW_BY_HUMAN,
      blocksPublication: false,
      message: `Confirmed as a new recruitment by ${resolution.by || "an administrator"}`
    };
  }
  if (!analysis) {
    return {
      ...base,
      status: MATCH_STATUS.NOT_EVALUATED,
      blocksPublication: !isNew,
      message: "Recruitment matching has not run"
    };
  }

  const level = matching.matchLevel;
  if (isNew) {
    if (level === MATCH_LEVELS.HIGH) {
      return {
        ...base,
        status: MATCH_STATUS.POSSIBLE_EXISTING,
        blocksPublication: true,
        message: `This notice's identity matches existing recruitment #${matching.selectedRecruitmentId}. Confirm it is a new recruitment, or select the existing one.`
      };
    }
    if (
      level === MATCH_LEVELS.MEDIUM ||
      level === MATCH_LEVELS.LOW ||
      level === MATCH_LEVELS.AMBIGUOUS
    ) {
      return {
        ...base,
        status: MATCH_STATUS.UNRESOLVED,
        blocksPublication: true,
        message: `Possible existing recruitment (${level}). Confirm new or select the existing recruitment.`
      };
    }
    return {
      ...base,
      status: MATCH_STATUS.NEW_RECRUITMENT,
      blocksPublication: false,
      message: "No existing recruitment matches this notice's identity"
    };
  }

  if (
    level === MATCH_LEVELS.HIGH &&
    persistence.decision === PERSISTENCE_DECISIONS.ATTACH &&
    matching.selectedRecruitmentId
  ) {
    return {
      ...base,
      status: MATCH_STATUS.PROPOSED,
      proposedRecruitmentId: Number(matching.selectedRecruitmentId),
      blocksPublication: true,
      message: `Proposed: recruitment #${matching.selectedRecruitmentId} matches on verified identity (${persistence.reason || "high_confidence_match"}). It is not attached until a person selects it.`
    };
  }
  if (
    !candidates.length ||
    level === MATCH_LEVELS.NO_MATCH ||
    level === MATCH_LEVELS.HARD_NEGATIVE
  ) {
    return {
      ...base,
      status: MATCH_STATUS.NO_MATCH,
      blocksPublication: true,
      message:
        "No existing recruitment matches. A stage update is never published without its recruitment, and no recruitment is created for it — select the parent recruitment."
    };
  }
  return {
    ...base,
    status: MATCH_STATUS.UNRESOLVED,
    blocksPublication: true,
    message: `Recruitment match is uncertain (${level || "unknown"}${persistence.reason ? `, ${persistence.reason}` : ""}). The association is left empty until a person selects the correct recruitment.`
  };
}

module.exports = {
  MATCH_STATUS,
  deriveMatchStatus
};
