"use strict";

/**
 * One table of Important Dates labels → lifecycle date fact, shared by the structured merge
 * (DATE_LABEL_ALIASES), date-conflict detection and canonical facts, so all three agree on what a
 * label means.
 *
 *   exact     – the label names this fact and nothing else.
 *   inferred  – the usual meaning in an Important Dates row (bare "Admit Card"); compared like an
 *               alias for conflicts, never a stronger claim than that.
 *   ambiguous – more than one fact is plausible (bare "Last Date", "Result", "Application Dates").
 *               No fact is assigned; a disagreeing row of a candidate fact needs a person.
 *
 * Specific exam stages (CBT, Tier I, Tier II) are their own facts, related to the generic exam
 * date: a generic and a specific row with different dates are not merged and not auto-resolved.
 * Deterministic; labels only. No PDF extraction, no AI.
 */

function labelKey(label) {
  return String(label || "")
    .toLowerCase()
    .replace(/[^\u0900-\u097fa-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const DATE_FACTS = Object.freeze({
  notification_date: Object.freeze({
    title: "Notification Date",
    family: "notification",
    canonicalField: null,
    exact: ["notification date", "date of notification", "notification release date", "advertisement date", "date of advertisement", "date of publication of notification", "अधिसूचना की तिथि"]
  }),
  age_as_on_date: Object.freeze({
    title: "Age Limit As On",
    family: "age",
    canonicalField: null,
    exact: ["age as on", "age as on date", "age limit as on", "crucial date for age", "crucial date", "आयु की गणना"]
  }),
  application_start_date: Object.freeze({
    title: "Application Start Date",
    family: "application",
    canonicalField: "application_start_date",
    exact: [
      "online apply start date",
      "application start date",
      "apply online start date",
      "online application start date",
      "starting date to apply",
      "application begin",
      "application begin date",
      "application start",
      "apply start",
      "apply start date",
      "start date to apply",
      "online application start",
      "opening date of online application",
      "starting date for online application",
      "आवेदन प्रारंभ तिथि",
      "ऑनलाइन आवेदन प्रारंभ",
      "ऑनलाइन आवेदन प्रारंभ तिथि"
    ]
  }),
  application_last_date: Object.freeze({
    title: "Application Last Date",
    family: "application",
    canonicalField: "application_last_date",
    exact: [
      "online apply last date",
      "last date to apply",
      "last date to apply online",
      "last date for apply online",
      "application last date",
      "closing date",
      "application deadline",
      "apply last date",
      "apply online last date",
      "last date for online application",
      "last date of online application",
      "online application last date",
      "last date for receipt of online applications",
      "last date for submission of online application",
      "closing date for online application",
      "आवेदन की अंतिम तिथि",
      "ऑनलाइन आवेदन की अंतिम तिथि",
      "आवेदन अंतिम तिथि"
    ]
  }),
  fee_payment_last_date: Object.freeze({
    title: "Fee Payment Last Date",
    family: "fee",
    canonicalField: null,
    exact: [
      "last date for fee payment",
      "fee payment last date",
      "fee last date",
      "last date of fee payment",
      "last date for making online fee payment",
      "शुल्क भुगतान की अंतिम तिथि"
    ],
    inferred: ["fee payment"]
  }),
  correction_window: Object.freeze({
    title: "Correction Window",
    family: "correction",
    canonicalField: null,
    exact: [
      "correction window",
      "correction date",
      "correction dates",
      "form correction date",
      "application correction date",
      "application form correction",
      "window for application form correction",
      "correction in application",
      "online correction window"
    ]
  }),
  admit_card_release_date: Object.freeze({
    title: "Admit Card Date",
    family: "admit_card",
    canonicalField: "admit_card_release_date",
    exact: [
      "admit card release date",
      "admit card date",
      "admit card available",
      "admit card available from",
      "admit card release",
      "admit card download date",
      "date of release of admit card",
      "प्रवेश पत्र जारी होने की तिथि"
    ],
    inferred: ["admit card"]
  }),
  answer_key_release_date: Object.freeze({
    title: "Answer Key Date",
    family: "answer_key",
    canonicalField: "answer_key_release_date",
    exact: ["answer key release date", "answer key date", "release of answer key", "answer key available"],
    inferred: ["answer key"]
  }),
  exam_date: Object.freeze({
    title: "Exam Date",
    family: "exam",
    generic: true,
    canonicalField: "exam_date",
    exact: ["exam date", "examination date", "date of examination", "date of exam", "exam dates", "examination dates", "परीक्षा की तिथि", "परीक्षा तिथि"]
  }),
  exam_date_cbt: Object.freeze({
    title: "CBT Exam Date",
    family: "exam",
    canonicalField: null,
    exact: [
      "cbt exam date",
      "cbt date",
      "cbt examination date",
      "computer based exam date",
      "computer based test date",
      "date of computer based examination",
      "online exam date"
    ]
  }),
  exam_date_tier_1: Object.freeze({
    title: "Tier I Exam Date",
    family: "exam",
    canonicalField: null,
    exact: ["tier i exam date", "tier 1 exam date", "tier i examination date", "tier 1 examination date", "tier i date", "tier 1 date"]
  }),
  exam_date_tier_2: Object.freeze({
    title: "Tier II Exam Date",
    family: "exam",
    canonicalField: null,
    exact: ["tier ii exam date", "tier 2 exam date", "tier ii examination date", "tier 2 examination date", "tier ii date", "tier 2 date"]
  }),
  result_date: Object.freeze({
    title: "Result Date",
    family: "result",
    canonicalField: "result_date",
    exact: ["result date", "result declaration date", "date of declaration of result", "result release date", "परिणाम की तिथि"]
  }),
  final_result_date: Object.freeze({
    title: "Final Result Date",
    family: "result",
    canonicalField: "final_result_date",
    exact: ["final result date", "date of final result"]
  })
});

/** Labels whose fact cannot be decided from the label alone. */
const AMBIGUOUS_LABELS = Object.freeze({
  "last date": Object.freeze(["application_last_date", "fee_payment_last_date"]),
  "application dates": Object.freeze(["application_start_date", "application_last_date"]),
  "application date": Object.freeze(["application_start_date", "application_last_date"]),
  "apply dates": Object.freeze(["application_start_date", "application_last_date"]),
  "online application dates": Object.freeze(["application_start_date", "application_last_date"]),
  "online application": Object.freeze(["application_start_date", "application_last_date"]),
  "result": Object.freeze(["result_date", "final_result_date"]),
  "release date": Object.freeze(["admit_card_release_date", "answer_key_release_date", "result_date"])
});

const BY_KEY = new Map();
for (const [fact, def] of Object.entries(DATE_FACTS)) {
  for (const l of def.exact) BY_KEY.set(labelKey(l), { fact, confidence: "exact" });
  for (const l of def.inferred || []) BY_KEY.set(labelKey(l), { fact, confidence: "inferred" });
}
const AMBIGUOUS_BY_KEY = new Map(Object.entries(AMBIGUOUS_LABELS).map(([l, c]) => [labelKey(l), c]));

/**
 * @returns {{ fact: string|null, confidence: "exact"|"inferred"|"ambiguous"|null, candidates: string[] }}
 */
function classifyDateLabel(label) {
  const key = labelKey(label);
  const hit = BY_KEY.get(key);
  if (hit) return { fact: hit.fact, confidence: hit.confidence, candidates: [hit.fact] };
  const amb = AMBIGUOUS_BY_KEY.get(key);
  if (amb) return { fact: null, confidence: "ambiguous", candidates: [...amb] };
  return { fact: null, confidence: null, candidates: [] };
}

/** Fact named by the label (exact or inferred), or null. */
function dateFactForLabel(label) {
  return classifyDateLabel(label).fact;
}

/** { fact: [label keys] } for the structured merge (exact + inferred; never ambiguous labels). */
function mergeAliasGroups() {
  return Object.freeze(
    Object.fromEntries(Object.entries(DATE_FACTS).map(([fact, def]) => [fact, Object.freeze([...def.exact, ...(def.inferred || [])].map(labelKey))]))
  );
}

function factTitle(fact) {
  return (DATE_FACTS[fact] && DATE_FACTS[fact].title) || fact;
}

function familyOf(fact) {
  return DATE_FACTS[fact] ? DATE_FACTS[fact].family : null;
}

/** A generic fact and a specific stage of the same family (Exam Date vs CBT Exam Date). */
function relatedFacts(a, b) {
  if (!a || !b || a === b) return false;
  const da = DATE_FACTS[a];
  const db = DATE_FACTS[b];
  return Boolean(da && db && da.family === db.family && (da.generic || db.generic));
}

/** Date facts read into one canonical field, most specific first. */
function factsForCanonicalField(field) {
  return Object.entries(DATE_FACTS)
    .filter(([, def]) => def.canonicalField === field)
    .map(([fact]) => fact);
}

const CANONICAL_DATE_FIELDS = Object.freeze([...new Set(Object.values(DATE_FACTS).map((d) => d.canonicalField).filter(Boolean))]);

/** Canonical field fallbacks used only when no row names the canonical fact itself. */
const CANONICAL_FALLBACK_FACTS = Object.freeze({ exam_date: Object.freeze(["exam_date_cbt"]) });

const DATE_ALIAS_INDEX = Object.freeze(
  Object.entries(DATE_FACTS)
    .flatMap(([fact, def]) => [...def.exact, ...(def.inferred || [])].map((l) => ({ key: labelKey(l), fact, field: def.canonicalField || null })))
    .filter((a) => a.key.split(" ").length >= 2)
);
const APPLICATION_CONFUSABLE_RE = /\b(fee|fees|payment|correction|corrections|modification|edit window)\b|शुल्क|संशोधन|सुधार/i;

/**
 * Canonical stored date field named by a label or a change sentence, or null.
 * An exact/inferred label wins. Otherwise every multi-word alias contained in the text must name the
 * same canonical field; an alias of a non-stored fact (fee, correction window …) or a fee/correction
 * word next to an application date leaves the field unknown — it is never guessed.
 */
function canonicalDateFieldForText(text) {
  const direct = classifyDateLabel(text);
  if (direct.fact) return DATE_FACTS[direct.fact].canonicalField || null;
  if (direct.confidence === "ambiguous") return null;
  const key = ` ${labelKey(text)} `;
  if (key.trim().length < 4) return null;
  const hits = DATE_ALIAS_INDEX.filter((a) => key.includes(` ${a.key} `));
  if (!hits.length || hits.some((a) => !a.field)) return null;
  const fields = new Set(hits.map((a) => a.field));
  if (fields.size !== 1) return null;
  const field = [...fields][0];
  if (familyOf(hits[0].fact) === "application" && APPLICATION_CONFUSABLE_RE.test(String(text))) return null;
  return field;
}

/**
 * Extraction schemas keep one stage-local `release_date` (an admit-card notice has an admit-card
 * release date, an answer-key notice an answer-key release date). Stored canonical facts span
 * every stage of a recruitment, so they keep one field per stage.
 */
const RELEASE_FIELD_BY_STAGE = Object.freeze({
  ADMIT_CARD: "admit_card_release_date",
  CITY_INTIMATION: "admit_card_release_date",
  ANSWER_KEY: "answer_key_release_date",
  OBJECTION: "answer_key_release_date"
});
const STAGE_RELEASE_FIELDS = Object.freeze(["admit_card_release_date", "answer_key_release_date"]);

/** Stage-specific stored release field for a document type / lifecycle event ("ADMIT_CARD", "answer_key"), or null. */
function releaseFieldForStage(stage) {
  const key = String(stage || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_");
  return RELEASE_FIELD_BY_STAGE[key] || null;
}

/**
 * Words that tie a sentence to a fact family, used to decide whether a date mentioned in prose
 * belongs to a decided fact. `strong` names the family; `weak` only names the kind of date.
 */
const CONTEXT_WORDS = Object.freeze({
  application: Object.freeze({
    strong: /\b(apply|applying|application|applications|registration|online form|form submission)\b|आवेदन|पंजीकरण/i,
    weak: Object.freeze({
      application_last_date: /\b(last date|closing date|closing|closes|deadline|extended|extension)\b|अंतिम तिथि/i,
      application_start_date: /\b(start|starts|started|starting|begin|begins|commence|commences|opening|opens)\b|प्रारंभ|शुरू/i
    })
  }),
  fee: Object.freeze({ strong: /\b(fee|fees|payment)\b|शुल्क/i }),
  correction: Object.freeze({ strong: /\b(correction|corrections|edit window|modification)\b|संशोधन|सुधार/i }),
  exam: Object.freeze({ strong: /\b(exam|exams|examination|cbt|tier|computer based test)\b|परीक्षा/i }),
  admit_card: Object.freeze({ strong: /\b(admit card|hall ticket|call letter|e-admit)\b|प्रवेश पत्र/i }),
  answer_key: Object.freeze({ strong: /\b(answer key|objection|objections)\b|उत्तर कुंजी/i }),
  result: Object.freeze({ strong: /\b(result|results|merit list)\b|परिणाम/i }),
  notification: Object.freeze({ strong: /\b(notification|advertisement|notice)\b.*\b(released|published|issued|dated)\b|अधिसूचना|विज्ञापन/i }),
  age: Object.freeze({ strong: /\b(age|born)\b|आयु/i })
});

/**
 * Whether a sentence holding a date can be tied to `fact`:
 *   "same_fact"  – names the fact's family (or, with no other family, the kind of date);
 *   "other_fact" – names only other facts (e.g. a fee deadline on the same calendar date);
 *   "ambiguous"  – names no fact at all.
 */
function sentenceFactContext(sentence, fact) {
  const family = familyOf(fact);
  const own = family ? CONTEXT_WORDS[family] : null;
  const s = String(sentence || "");
  if (own && own.strong.test(s)) return "same_fact";
  const others = Object.entries(CONTEXT_WORDS).filter(([f, w]) => f !== family && w.strong.test(s));
  if (others.length) return "other_fact";
  const weak = own && own.weak && own.weak[fact];
  if (weak && weak.test(s)) return "same_fact";
  return "ambiguous";
}

module.exports = {
  DATE_FACTS,
  AMBIGUOUS_LABELS,
  CANONICAL_DATE_FIELDS,
  CANONICAL_FALLBACK_FACTS,
  STAGE_RELEASE_FIELDS,
  releaseFieldForStage,
  labelKey,
  classifyDateLabel,
  dateFactForLabel,
  mergeAliasGroups,
  factTitle,
  familyOf,
  relatedFacts,
  factsForCanonicalField,
  canonicalDateFieldForText,
  sentenceFactContext
};
