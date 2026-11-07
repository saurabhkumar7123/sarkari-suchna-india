"use strict";

/**
 * Recruitment Identity Rules — admin-configurable, explainable comparison of a new document's
 * identity with existing canonical recruitments.
 *
 * Signals: organization, exam / post, advertisement number, year. Each signal has a mode:
 *   required — must be present on both sides and agree, otherwise the candidate is not a match;
 *   weighted — adds its weight when both sides agree; missing on one side is neutral;
 *   optional — compared and shown, never scored;
 *   ignored  — not compared.
 *
 * Safety floor (not configurable): a conflict on any compared signal is reported, and a candidate
 * that agrees on the advertisement number, or on exam/post and year, but conflicts elsewhere makes
 * the decision Uncertain (Review). These rules never loosen the built-in matcher: the document
 * pipeline only uses them to send an automatic decision to review.
 *
 * Normalization reuses the existing matcher (organization registry, labelled advertisement
 * numbers, contextual years); original values are always returned next to normalized ones.
 */

const Joi = require("joi");
const {
  extractRecruitmentAttributes,
  advertisementNumbersEquivalent,
  postsClearlyDifferent
} = require("../recruitmentMatcher");

const SIGNALS = Object.freeze(["organization", "exam_post", "advertisement_no", "year"]);
const MODES = Object.freeze(["required", "weighted", "optional", "ignored"]);
const DECISIONS = Object.freeze({
  EXISTING: "existing",
  NEW: "new",
  DUPLICATE: "duplicate",
  UNCERTAIN: "uncertain"
});

const SIGNAL_INFO = Object.freeze({
  organization: {
    label: "Organization",
    help: "Recruiting body, e.g. SSC, UPSC, UPPSC. Names and abbreviations are matched through the organization list."
  },
  exam_post: {
    label: "Exam / post",
    help: "Exam name (CGL, CHSL …) or post name. Different posts of one advertisement are not treated as a conflict."
  },
  advertisement_no: {
    label: "Advertisement number",
    help: "Advt. / notification number. Labels and leading zeros are ignored: “Advt. No. 01/2026” = “1/2026”."
  },
  year: {
    label: "Year",
    help: "Recruitment / exam year stated in the document. Dates (e.g. a last date in 2026) are never read as the year."
  }
});

const DEFAULT_IDENTITY_RULES = Object.freeze({
  enabled: true,
  signals: Object.freeze({
    organization: Object.freeze({ mode: "required", weight: 25 }),
    exam_post: Object.freeze({ mode: "weighted", weight: 25 }),
    advertisement_no: Object.freeze({ mode: "weighted", weight: 35 }),
    year: Object.freeze({ mode: "weighted", weight: 15 })
  }),
  thresholds: Object.freeze({ existing: 70, possible: 40, minMatchedSignals: 2 })
});

const signalSchema = Joi.object({
  mode: Joi.string().valid(...MODES).required(),
  weight: Joi.number().integer().min(0).max(100).required()
});

const identityRulesSchema = Joi.object({
  enabled: Joi.boolean().required(),
  signals: Joi.object(Object.fromEntries(SIGNALS.map((s) => [s, signalSchema.required()]))).required(),
  thresholds: Joi.object({
    existing: Joi.number().integer().min(1).max(100).required(),
    possible: Joi.number().integer().min(0).max(100).required(),
    minMatchedSignals: Joi.number().integer().min(1).max(4).required()
  }).required()
}).unknown(false);

/** @returns {{ ok: boolean, value?: object, errors?: string[] }} */
function validateIdentityRules(input) {
  const { error, value } = identityRulesSchema.validate(input, { abortEarly: false, convert: true });
  const errors = error ? error.details.map((d) => d.message.replace(/"/g, "")) : [];
  if (!error) {
    if (value.thresholds.possible >= value.thresholds.existing) {
      errors.push("“Possible match” score must be lower than the “Existing recruitment” score");
    }
    const scored = SIGNALS.filter((s) => ["required", "weighted"].includes(value.signals[s].mode));
    if (!scored.length) errors.push("At least one signal must be Required or Weighted");
    if (scored.some((s) => value.signals[s].weight === 0)) errors.push("Required and Weighted signals need a weight above 0");
    if (value.signals.organization.mode === "ignored") {
      errors.push("Organization cannot be ignored: matching across organizations is never safe");
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

function str(v) {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s || null;
}

/** Original + normalized identity of one side. */
function sideIdentity(input = {}) {
  const original = {
    organization: str(input.organization || input.board || input.department),
    exam: str(input.exam_name || input.examName),
    post: str(input.post_name || input.postName),
    advertisement_no: str(input.advertisement_no || input.advertisementNo || input.notification_no),
    year: str(input.recruitment_year || input.cycle_year || input.recruitmentYear || input.year)
  };
  const attrs = extractRecruitmentAttributes({
    organization: original.organization,
    exam_name: original.exam,
    post_name: original.post,
    advertisement_no: original.advertisement_no,
    recruitment_year: original.year,
    title: input.title || null
  });
  return {
    original,
    normalized: {
      organization: attrs.organization || null,
      exam: attrs.examName || null,
      post: attrs.postName || null,
      advertisement_no: attrs.advertisementNo || null,
      year: attrs.recruitmentYear || null
    },
    fromTitle: Object.entries(attrs.sources || {})
      .filter(([, src]) => src === "extracted")
      .map(([k]) => k)
  };
}

function examOrPost(n) {
  return n.exam || n.post || null;
}

function compareSignal(signal, a, b) {
  const na = a.normalized;
  const nb = b.normalized;
  const show = (side) => {
    if (signal === "exam_post") {
      return {
        original: side.original.exam || side.original.post || null,
        normalized: examOrPost(side.normalized)
      };
    }
    const key = signal === "year" ? "year" : signal;
    return { original: side.original[key] || (side.normalized[key] != null ? String(side.normalized[key]) : null), normalized: side.normalized[key] != null ? String(side.normalized[key]) : null };
  };
  const incoming = show(a);
  const candidate = show(b);
  if (!incoming.normalized || !candidate.normalized) {
    return {
      status: "missing",
      incoming,
      candidate,
      reason: !incoming.normalized && !candidate.normalized ? "not stated on either side" : !incoming.normalized ? "not stated in the new document" : "not stored on the recruitment"
    };
  }
  let same;
  if (signal === "organization") same = na.organization === nb.organization;
  else if (signal === "advertisement_no") same = advertisementNumbersEquivalent(na.advertisement_no, nb.advertisement_no);
  else if (signal === "year") same = Number(na.year) === Number(nb.year);
  else if (na.exam && nb.exam) same = na.exam === nb.exam;
  else same = !postsClearlyDifferent(examOrPost(na), examOrPost(nb));
  return {
    status: same ? "matched" : "conflict",
    incoming,
    candidate,
    reason: same ? "same after normalization" : "different after normalization"
  };
}

/**
 * @param {object} rules identity rules (validated)
 * @param {object} incoming new document identity (original values)
 * @param {object} candidate existing recruitment row
 */
function evaluateCandidate(rules, incomingSide, candidate) {
  const candSide = sideIdentity(candidate);
  const signals = [];
  let considered = 0;
  let earned = 0;
  const matched = [];
  const conflicts = [];
  const missing = [];
  const missingRequired = [];
  for (const signal of SIGNALS) {
    const cfg = rules.signals[signal];
    if (cfg.mode === "ignored") {
      signals.push({ signal, label: SIGNAL_INFO[signal].label, mode: cfg.mode, weight: 0, status: "ignored", reason: "ignored by rule" });
      continue;
    }
    const c = compareSignal(signal, incomingSide, candSide);
    const scored = cfg.mode === "required" || cfg.mode === "weighted";
    if (c.status === "matched") {
      matched.push(signal);
      if (scored) {
        considered += cfg.weight;
        earned += cfg.weight;
      }
    } else if (c.status === "conflict") {
      conflicts.push(signal);
      if (scored) considered += cfg.weight;
    } else {
      missing.push(signal);
      if (cfg.mode === "required") {
        missingRequired.push(signal);
        considered += cfg.weight;
      }
    }
    signals.push({ signal, label: SIGNAL_INFO[signal].label, mode: cfg.mode, weight: scored ? cfg.weight : 0, ...c });
  }
  const score = considered > 0 ? Math.round((earned / considered) * 100) : 0;
  const scoredMatches = matched.filter((s) => ["required", "weighted"].includes(rules.signals[s].mode));
  // Agreement on the advertisement number, or on exam/post and year, plus a conflict is an ambiguous identity.
  const unsafeConflict =
    conflicts.length > 0 && (matched.includes("advertisement_no") || (matched.includes("exam_post") && matched.includes("year")));
  let outcome;
  const reasons = [];
  if (conflicts.length) {
    outcome = unsafeConflict ? "ambiguous" : "different";
    reasons.push(
      unsafeConflict
        ? `Agrees on ${matched.map(labelOf).join(", ")} but conflicts on ${conflicts.map(labelOf).join(", ")} — needs a person`
        : `Conflicts on ${conflicts.map(labelOf).join(", ")} — a different recruitment`
    );
  } else if (missingRequired.length) {
    outcome = "insufficient";
    reasons.push(`Required evidence missing: ${missingRequired.map(labelOf).join(", ")}`);
  } else if (score >= rules.thresholds.existing && scoredMatches.length >= rules.thresholds.minMatchedSignals) {
    outcome = "strong";
    reasons.push(`Score ${score} ≥ ${rules.thresholds.existing} with ${scoredMatches.length} matching signals`);
  } else if (score >= rules.thresholds.possible && scoredMatches.length >= 1) {
    outcome = "possible";
    reasons.push(
      scoredMatches.length < rules.thresholds.minMatchedSignals
        ? `Only ${scoredMatches.length} matching signal(s); at least ${rules.thresholds.minMatchedSignals} needed for an automatic match`
        : `Score ${score} is between ${rules.thresholds.possible} and ${rules.thresholds.existing}`
    );
  } else {
    outcome = "weak";
    reasons.push(`Score ${score} is below ${rules.thresholds.possible}`);
  }
  return {
    recruitmentId: candidate.id != null ? Number(candidate.id) : candidate.recruitmentId != null ? Number(candidate.recruitmentId) : null,
    title: str(candidate.title) || null,
    slug: candidate.slug || null,
    status: candidate.status || null,
    score,
    outcome,
    matched,
    conflicts,
    missing,
    missingRequired,
    signals,
    reasons
  };
}

function labelOf(signal) {
  return (SIGNAL_INFO[signal] && SIGNAL_INFO[signal].label) || signal;
}

/**
 * @param {{ rules?: object, incoming: object, candidates?: object[], duplicateOf?: object|null }} input
 * @returns {{ enabled: boolean, proposedDecision: string, proposedRecruitmentId: number|null, reasons: string[], candidates: object[], incoming: object }}
 */
function evaluateIdentityRules(input = {}) {
  const rules = input.rules || DEFAULT_IDENTITY_RULES;
  const incomingSide = sideIdentity(input.incoming || {});
  const evaluated = (input.candidates || [])
    .filter((c) => c && (c.id != null || c.recruitmentId != null))
    .map((c) => evaluateCandidate(rules, incomingSide, c))
    .sort((x, y) => y.score - x.score || (x.recruitmentId || 0) - (y.recruitmentId || 0));
  const reasons = [];
  let proposedDecision;
  let proposedRecruitmentId = null;
  const strong = evaluated.filter((c) => c.outcome === "strong");
  const unclear = evaluated.filter((c) => ["possible", "insufficient", "ambiguous"].includes(c.outcome));
  const strongIds = [...new Set(strong.map((c) => c.recruitmentId))];
  if (input.duplicateOf) {
    proposedDecision = DECISIONS.DUPLICATE;
    reasons.push(input.duplicateOf.reason || "The same document was already processed");
  } else if (strongIds.length === 1 && !unclear.some((c) => c.recruitmentId !== strongIds[0])) {
    proposedDecision = DECISIONS.EXISTING;
    proposedRecruitmentId = strongIds[0];
    reasons.push(`Strong match with recruitment #${proposedRecruitmentId}`);
  } else if (strongIds.length > 1) {
    proposedDecision = DECISIONS.UNCERTAIN;
    reasons.push(`${strongIds.length} recruitments match strongly — a person must choose`);
  } else if (strongIds.length === 1 || unclear.length) {
    proposedDecision = DECISIONS.UNCERTAIN;
    const c = unclear[0] || strong[0];
    reasons.push(`Not a clear match: recruitment #${c.recruitmentId} — ${c.reasons[0]}`);
  } else {
    proposedDecision = DECISIONS.NEW;
    reasons.push(
      evaluated.length
        ? "No existing recruitment matches; the candidates found are different recruitments"
        : "No existing recruitment was found with this identity"
    );
  }
  const scoredIncoming = SIGNALS.filter((s) => rules.signals[s].mode === "required");
  const incomingMissing = scoredIncoming.filter((s) => {
    const n = incomingSide.normalized;
    return s === "exam_post" ? !examOrPost(n) : !n[s === "year" ? "year" : s];
  });
  if (proposedDecision === DECISIONS.NEW && incomingMissing.length) {
    proposedDecision = DECISIONS.UNCERTAIN;
    reasons.push(`The new document does not state required evidence (${incomingMissing.map(labelOf).join(", ")}), so “new recruitment” cannot be proposed`);
  }
  return {
    enabled: rules.enabled !== false,
    proposedDecision,
    proposedRecruitmentId,
    reasons,
    candidates: evaluated.slice(0, 10),
    incoming: { original: incomingSide.original, normalized: incomingSide.normalized, fromTitle: incomingSide.fromTitle }
  };
}

module.exports = {
  SIGNALS,
  MODES,
  DECISIONS,
  SIGNAL_INFO,
  DEFAULT_IDENTITY_RULES,
  validateIdentityRules,
  evaluateIdentityRules,
  sideIdentity
};
