"use strict";

/**
 * Stage Detection Rules — admin-configurable, explainable keyword rules for the lifecycle stages
 * Notification, Corrigendum, Exam Date, Admit Card, Answer Key, Result and Final Result.
 *
 * Each rule lists words that point to its stage and "not this stage" words. Words are looked for
 * in the document title (weight 3), its link (weight 1), the first part of the extracted text
 * (weight 1, at most 3 per rule) and in extracted fields (e.g. an admit-card link, weight 2).
 * "Not this stage" words are checked in the title and link only, where a document names itself;
 * a hit there cancels the rule's title/link points ("Final Result" is not a plain Result).
 *
 * Outcome: detected · ambiguous (two stages score close together) · insufficient (nothing matched).
 * Stages map onto the canonical recruitment_events types (lifecycleSafety); no new stage model.
 * Deterministic, no AI, no network.
 */

const Joi = require("joi");

const STAGES = Object.freeze({
  notification: { label: "Notification", eventType: "notification" },
  corrigendum: { label: "Corrigendum", eventType: "correction" },
  exam_date: { label: "Exam Date", eventType: "exam_date" },
  admit_card: { label: "Admit Card", eventType: "admit_card" },
  answer_key: { label: "Answer Key", eventType: "answer_key" },
  result: { label: "Result", eventType: "result" },
  final_result: { label: "Final Result", eventType: "final_result" }
});

/** Canonical event types → the stage a rule speaks for (sub-stages fold into their family). */
const STAGE_BY_EVENT_TYPE = Object.freeze({
  notification: "notification",
  short_notification: "notification",
  correction: "corrigendum",
  exam_date: "exam_date",
  city_intimation: "exam_date",
  admit_card: "admit_card",
  answer_key: "answer_key",
  objection: "answer_key",
  result: "result",
  final_result: "final_result"
});

const FIELD_KEYS = Object.freeze([
  "admit_card_url",
  "admit_card_release_date",
  "answer_key_url",
  "answer_key_release_date",
  "objection_last_date",
  "result_url",
  "result_date",
  "final_result_url",
  "final_result_date",
  "exam_date",
  "apply_online_url",
  "application_last_date",
  "corrections"
]);

const WEIGHTS = Object.freeze({ title: 3, head: 2, url: 1, text: 1, field: 1 });
const HEAD_WINDOW = 300;
const TEXT_WINDOW = 2500;
const MAX_TEXT_POINTS = 3;
/** Places where a document names itself; "not this stage" words are checked only here. */
const SELF_NAMING_ZONES = Object.freeze(["title", "head", "url"]);

function rule(id, stage, priority, keywords, negativeKeywords, fieldSignals, description) {
  return Object.freeze({
    id,
    stage,
    enabled: true,
    priority,
    description,
    keywords: Object.freeze(keywords),
    negativeKeywords: Object.freeze(negativeKeywords),
    fieldSignals: Object.freeze(fieldSignals),
    minScore: 2
  });
}

const DEFAULT_STAGE_RULES = Object.freeze({
  enabled: true,
  ambiguityRatio: 0.75,
  rules: Object.freeze([
    rule("notification", "notification", 10,
      ["notification", "advertisement", "recruitment", "apply online", "online application", "applications are invited", "applications invited", "vacancy", "vacancies", "भर्ती", "विज्ञापन", "अधिसूचना"],
      ["corrigendum", "addendum", "admit card", "answer key", "result", "extension", "extended", "revised", "exam date", "exam schedule"],
      ["apply_online_url", "application_last_date"],
      "A new recruitment notice (advertisement / notification) inviting applications."),
    rule("corrigendum", "corrigendum", 20,
      ["corrigendum", "addendum", "erratum", "last date extended", "date extended", "extension of last date", "revised schedule", "revised date", "शुद्धिपत्र", "संशोधन"],
      [],
      ["corrections"],
      "A change to an earlier notice: corrigendum, addendum, extension or revised dates."),
    rule("exam_date", "exam_date", 30,
      ["exam date", "examination date", "date of examination", "exam schedule", "examination schedule", "exam calendar", "city intimation", "परीक्षा तिथि", "परीक्षा कार्यक्रम"],
      ["admit card", "result", "answer key"],
      ["exam_date"],
      "Announces when the exam will be held (schedule, city intimation)."),
    rule("admit_card", "admit_card", 40,
      ["admit card", "hall ticket", "call letter", "e-admit", "प्रवेश पत्र"],
      ["result", "answer key"],
      ["admit_card_url", "admit_card_release_date"],
      "Admit card / hall ticket / call letter release."),
    rule("answer_key", "answer_key", 50,
      ["answer key", "answer keys", "provisional answer", "objection", "उत्तर कुंजी"],
      ["final result"],
      ["answer_key_url", "answer_key_release_date", "objection_last_date"],
      "Provisional or final answer key, objection window."),
    rule("result", "result", 60,
      ["result", "results", "merit list", "selected candidates", "score card", "scorecard", "cut off", "cutoff", "परिणाम"],
      ["final result", "final merit list", "final selection"],
      ["result_url", "result_date"],
      "A result, merit list, score card or cut-off (not the final result)."),
    rule("final_result", "final_result", 70,
      ["final result", "final merit list", "final selection list", "final selection", "अंतिम परिणाम"],
      [],
      ["final_result_url", "final_result_date"],
      "The final result / final selection list.")
  ])
});

const keywordList = Joi.array().items(Joi.string().trim().min(2).max(80)).max(40);
const stageRuleSchema = Joi.object({
  id: Joi.string().trim().pattern(/^[a-z0-9_-]{2,40}$/).required(),
  stage: Joi.string().valid(...Object.keys(STAGES)).required(),
  enabled: Joi.boolean().required(),
  priority: Joi.number().integer().min(0).max(1000).required(),
  description: Joi.string().allow("").max(300).default(""),
  keywords: keywordList.min(1).required(),
  negativeKeywords: keywordList.default([]),
  fieldSignals: Joi.array().items(Joi.string().valid(...FIELD_KEYS)).max(10).default([]),
  minScore: Joi.number().min(1).max(20).required()
});
const stageRulesSchema = Joi.object({
  enabled: Joi.boolean().required(),
  ambiguityRatio: Joi.number().min(0.5).max(1).required(),
  rules: Joi.array().items(stageRuleSchema).min(1).max(30).required()
}).unknown(false);

function validateStageRules(input) {
  const { error, value } = stageRulesSchema.validate(input, { abortEarly: false, convert: true });
  const errors = error ? error.details.map((d) => d.message.replace(/"/g, "")) : [];
  if (!error) {
    const ids = value.rules.map((r) => r.id);
    if (new Set(ids).size !== ids.length) errors.push("Rule names must be unique");
    for (const r of value.rules) {
      const own = new Set(r.keywords.map(norm));
      const both = r.negativeKeywords.map(norm).filter((k) => own.has(k));
      if (both.length) errors.push(`Rule “${r.id}”: “${both[0]}” is both a stage word and a “not this stage” word`);
    }
    if (!value.rules.some((r) => r.enabled)) errors.push("At least one stage rule must be enabled");
  }
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

function norm(s) {
  return ` ${String(s || "")
    .toLowerCase()
    .normalize("NFC")
    .replace(/[_/\\.\-–—:;,()[\]{}|'"“”‘’!?+]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;
}

/** Whole-word / whole-phrase hits; a trailing plural "s" also counts ("answer key" ~ "answer keys"). */
function hits(haystack, words) {
  return words.filter((w) => {
    const k = norm(w);
    if (!k.trim()) return false;
    return haystack.includes(k) || haystack.includes(`${k.slice(0, -1)}s `);
  });
}

function fieldPresent(fields, key) {
  const v = fields && fields[key];
  if (v == null) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return v.value != null && String(v.value).trim() !== "";
  return String(v).trim() !== "";
}

/**
 * @param {{ rules?: object, title?: string, url?: string, text?: string, fields?: object }} input
 */
function evaluateStageRules(input = {}) {
  const config = input.rules || DEFAULT_STAGE_RULES;
  const rawText = String(input.text || "");
  const zones = {
    title: norm(input.title),
    url: norm(input.url),
    head: norm(rawText.slice(0, HEAD_WINDOW)),
    text: norm(rawText.slice(0, TEXT_WINDOW))
  };
  const matches = [];
  for (const r of config.rules || []) {
    if (!r.enabled) continue;
    const evidence = [];
    const negative = SELF_NAMING_ZONES.flatMap((where) => hits(zones[where], r.negativeKeywords || []).map((k) => ({ where, keyword: k })));
    const blocked = new Set(negative.map((n) => n.where));
    let score = 0;
    for (const where of SELF_NAMING_ZONES) {
      const found = hits(zones[where], r.keywords);
      if (!found.length) continue;
      if (blocked.has(where)) continue;
      score += WEIGHTS[where];
      evidence.push({ where, keywords: found, points: WEIGHTS[where] });
    }
    const textFound = hits(zones.text, r.keywords);
    if (textFound.length) {
      const pts = Math.min(MAX_TEXT_POINTS, textFound.length) * WEIGHTS.text;
      score += pts;
      evidence.push({ where: "text", keywords: textFound.slice(0, 6), points: pts });
    }
    const fieldsFound = (r.fieldSignals || []).filter((k) => fieldPresent(input.fields, k));
    if (fieldsFound.length) {
      score += WEIGHTS.field;
      evidence.push({ where: "fields", keywords: fieldsFound, points: WEIGHTS.field });
    }
    if (!evidence.length && !negative.length) continue;
    matches.push({
      ruleId: r.id,
      stage: r.stage,
      label: STAGES[r.stage].label,
      eventType: STAGES[r.stage].eventType,
      priority: r.priority,
      score,
      minScore: r.minScore,
      qualifies: score >= r.minScore,
      evidence,
      negative
    });
  }
  // Best rule per stage.
  const byStage = new Map();
  for (const m of matches) {
    const prev = byStage.get(m.stage);
    if (!prev || m.score > prev.score) byStage.set(m.stage, m);
  }
  const ranked = [...byStage.values()].filter((m) => m.qualifies).sort((a, b) => b.score - a.score || b.priority - a.priority);
  const top = ranked[0] || null;
  const second = ranked[1] || null;
  let status;
  let reason;
  if (!top) {
    status = "insufficient";
    reason = matches.length ? "Some words matched, but no stage reached its minimum score" : "No stage words found in the title, link, text or fields";
  } else if (second && second.score >= top.score * (config.ambiguityRatio || 0.75)) {
    status = "ambiguous";
    reason = `${top.label} (${top.score}) and ${second.label} (${second.score}) both match — the document may cover more than one stage`;
  } else {
    status = "detected";
    reason = `${top.label} scored ${top.score}${second ? `; next ${second.label} ${second.score}` : ""}`;
  }
  return {
    enabled: config.enabled !== false,
    status,
    detectedStage: status === "detected" ? top.stage : null,
    eventType: status === "detected" ? top.eventType : null,
    candidates: ranked.map((m) => ({ stage: m.stage, label: m.label, score: m.score })),
    matches,
    reason,
    needsReview: status !== "detected"
  };
}

/**
 * Compare the rule result with the classifier's event type.
 * @returns {{ agrees: boolean, needsReview: boolean, reason: string|null }}
 */
function compareWithClassifier(result, classifierEventType, classifierConfidence) {
  if (!result || result.enabled === false) return { agrees: true, needsReview: false, reason: null };
  const classifierStage = STAGE_BY_EVENT_TYPE[String(classifierEventType || "").toLowerCase()] || null;
  if (result.status === "ambiguous") return { agrees: false, needsReview: true, reason: result.reason };
  if (result.status === "insufficient") {
    const weak = !classifierStage || classifierConfidence === "low" || classifierConfidence === "none";
    return { agrees: !weak, needsReview: weak, reason: weak ? `Stage rules found no stage and the classifier is not confident (${classifierEventType || "unknown"}, ${classifierConfidence || "no confidence"})` : null };
  }
  if (!classifierStage) {
    const outsideRules = ["dv", "medical", "joining"].includes(String(classifierEventType || "").toLowerCase());
    return outsideRules
      ? { agrees: true, needsReview: false, reason: null }
      : { agrees: false, needsReview: true, reason: `Stage rules suggest ${STAGES[result.detectedStage].label}, but the document classifier could not tell the stage` };
  }
  if (classifierStage !== result.detectedStage) {
    return {
      agrees: false,
      needsReview: true,
      reason: `Stage rules say ${STAGES[result.detectedStage].label}, the document classifier says ${STAGES[classifierStage].label}`
    };
  }
  return { agrees: true, needsReview: false, reason: null };
}

module.exports = {
  STAGES,
  STAGE_BY_EVENT_TYPE,
  FIELD_KEYS,
  WEIGHTS,
  DEFAULT_STAGE_RULES,
  validateStageRules,
  evaluateStageRules,
  compareWithClassifier
};
