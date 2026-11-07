"use strict";

/**
 * Canonical recruitment facts from the FINAL human-approved publish payload.
 *
 * Source of truth at publish time is the text + structured fields the reviewer
 * actually published, not the AI draft. Grounded AI facts are used only as
 * provenance:
 *   - human value equals grounded value → sourceVerified + humanApproved, evidence kept
 *   - human value differs               → humanApproved only; page/evidence cleared and
 *                                          the original grounded evidence kept under
 *                                          `sourceEvidence` (it supports groundedValue,
 *                                          never the human value)
 *   - human added a value               → humanApproved only, no evidence
 *   - grounded value absent from the published content → excluded
 *   - placeholder rows ("Not mentioned…") and ungrounded rows unchanged from the
 *     automation draft (classification-derived) → excluded
 *
 * Date fields are read through the shared label table (lib/recruitment/dateFactLabels.js): a row
 * whose label is ambiguous (bare "Last Date") is used only when the grounded value supports it,
 * and two disagreeing rows for one field are not resolved by label order. With recorded
 * Important Dates decisions (`dateConflicts`), only the accepted value can be stored for the
 * decided fact; a rejected date is never re-verified from a loose text match.
 */

const { fieldKind: schemaFieldKind } = require("./aiSchemas");
const { findDates } = require("./dates");
const { looseKey } = require("./unicodeText");
const { NOT_MENTIONED, NOT_EXTRACTED } = require("./draftRenderer");
const { numbersIn } = require("./grounding");
const dateFactLabels = require("../dateFactLabels");
const { isoDatesIn } = require("../preparationPipeline/structuredNormalizeMerge");

/**
 * v2: admit-card and answer-key release dates are stored as separate fields
 * (admit_card_release_date / answer_key_release_date). A stage-local `release_date` from a
 * draft is stored under its stage's field; `release_date` is kept only when the stage is unknown.
 */
const CANONICAL_FACTS_VERSION = "canonical-facts-v2";

/** Extraction field kinds, plus the canonical-only stage release dates. */
function fieldKind(field) {
  return dateFactLabels.STAGE_RELEASE_FIELDS.includes(field) ? "date" : schemaFieldKind(field);
}

function dateFieldLabels(field) {
  return dateFactLabels
    .factsForCanonicalField(field)
    .flatMap((f) => [...dateFactLabels.DATE_FACTS[f].exact, ...(dateFactLabels.DATE_FACTS[f].inferred || [])]);
}

/** Rendered labels (draftRenderer + common manual variants) per scalar field. */
const FIELD_LABELS = Object.freeze({
  vacancy_count: ["total posts", "total post", "total vacancy", "total vacancies", "no of posts", "number of posts"],
  advertisement_no: ["advertisement no", "advt no", "advertisement number"],
  notification_no: ["notification no", "notification number"],
  application_start_date: dateFieldLabels("application_start_date"),
  application_last_date: dateFieldLabels("application_last_date"),
  exam_date: dateFieldLabels("exam_date"),
  vacancy_as_on_date: ["vacancy position as on"],
  admit_card_release_date: dateFieldLabels("admit_card_release_date"),
  answer_key_release_date: dateFieldLabels("answer_key_release_date"),
  // Stage-local extraction field; stored only when its stage is unknown, never read from labels.
  release_date: [],
  objection_start_date: ["objection start date"],
  objection_last_date: ["objection last date"],
  result_date: dateFieldLabels("result_date"),
  final_result_date: dateFieldLabels("final_result_date"),
  age_minimum: ["minimum age"],
  age_maximum: ["maximum age"],
  age_relaxation: ["age relaxation"],
  answer_key_type: ["answer key type"],
  result_type: ["result type"],
  cutoff: ["cut off", "cutoff"],
  merit_list: ["merit list"],
  selected_candidates: ["selected candidates"],
  document_verification: ["document verification"],
  joining: ["joining"],
  exam_shift_time: ["exam shift time", "exam shift"],
  city_intimation: ["city intimation"],
  apply_online_url: ["apply online"],
  admit_card_url: ["download admit card"],
  answer_key_url: ["answer key"],
  objection_url: ["raise objection"],
  result_url: ["result"],
  scorecard_url: ["score card"],
  final_result_url: ["final result"],
  notification_url: ["official notification"],
  official_notice_url: ["official notice"],
  official_website_url: ["official website"]
});

/** Explicit Generator publish form fields that carry recruitment facts. */
const STRUCTURED_FIELD_MAP = Object.freeze({
  totalPosts: "vacancy_count",
  lastDate: "application_last_date",
  advertisementNo: "advertisement_no"
});

function str(v) {
  return v == null ? null : String(v).trim() || null;
}

function parsePublishedText(text) {
  const rows = [];
  const links = [];
  let section = "";
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sec = line.match(/^\[Section:\s*([^\]]+)\]/i);
    if (sec) {
      section = sec[1].trim();
      continue;
    }
    const link = line.match(/^([^=]{1,120})=\s*(https?:\/\/\S+)/i);
    if (link) {
      links.push({ section, label: link[1].trim(), key: looseKey(link[1]), value: link[2].trim() });
      continue;
    }
    const row = line.match(/^([^:]{1,120}?)\s*:\s*(.+)$/);
    if (row && !/^https?$/i.test(row[1].trim())) {
      rows.push({ section, label: row[1].trim(), key: looseKey(row[1]), value: row[2].trim() });
    }
  }
  return { rows, links };
}

function comparable(field, value) {
  const kind = fieldKind(field);
  if (kind === "date") {
    const d = findDates(value).filter((x) => x.valid).map((x) => x.iso);
    if (d.length) return d.join("|");
  }
  if (kind === "number" || kind === "money" || kind === "age" || kind === "year") {
    const n = numbersIn(value);
    if (n.length) return n.join("|");
  }
  if (kind === "url") return String(value).trim().toLowerCase().replace(/\/+$/, "");
  return looseKey(value);
}

function sameValue(field, a, b) {
  if (a == null || b == null) return false;
  return comparable(field, a) === comparable(field, b);
}

function valueAppearsIn(field, value, text) {
  if (value == null || !String(value).trim()) return false;
  const kind = fieldKind(field);
  if (kind === "date") {
    const want = findDates(value).filter((d) => d.valid).map((d) => d.iso);
    if (want.length) {
      const have = new Set(findDates(text).filter((d) => d.valid).map((d) => d.iso));
      return want.every((iso) => have.has(iso));
    }
  }
  if (kind === "number" || kind === "money" || kind === "age" || kind === "year" || kind === "text_numbers") {
    const want = numbersIn(value);
    if (want.length) {
      const have = new Set(numbersIn(text));
      return want.every((n) => have.has(n));
    }
  }
  if (kind === "url") {
    const url = String(value).trim().toLowerCase().replace(/\/+$/, "");
    return String(text || "").toLowerCase().includes(url);
  }
  const needle = looseKey(value);
  return Boolean(needle) && looseKey(text).includes(needle);
}

const PLACEHOLDER_KEYS = new Set(
  [NOT_MENTIONED, NOT_EXTRACTED, "not mentioned", "not available", "n/a", "na", "-", "--", "nil", "none", "to be announced", "will be updated soon", "update soon"].map(looseKey)
);

function isPlaceholder(value) {
  const key = looseKey(value);
  return !key || PLACEHOLDER_KEYS.has(key);
}

/**
 * Published value of a date field. Rows naming the field's fact exactly win over inferred labels;
 * disagreeing rows are reported ambiguous (never picked by label order); an ambiguous label
 * (bare "Last Date") is a fallback marked as such.
 */
function lookupDateValue(field, parsed) {
  const facts = dateFactLabels.factsForCanonicalField(field);
  const usable = parsed.rows
    .filter((r) => str(r.value) && !isPlaceholder(r.value))
    .map((r) => ({ ...r, cls: dateFactLabels.classifyDateLabel(r.label) }));
  const pick = (list, labelConfidence) => {
    const values = [...new Map(list.map((r) => [comparable(field, r.value), r])).values()];
    if (values.length > 1) return { ambiguous: true, reason: "rows_disagree", rows: values.map((r) => ({ label: r.label, value: r.value })) };
    const hit = values[0];
    return { value: hit.value, label: hit.label, section: hit.section, labelConfidence };
  };
  for (const level of ["exact", "inferred"]) {
    const list = usable.filter((r) => r.cls.confidence === level && facts.includes(r.cls.fact));
    if (list.length) return pick(list, level);
  }
  const fallback = dateFactLabels.CANONICAL_FALLBACK_FACTS[field] || [];
  const stage = usable.filter((r) => r.cls.fact && fallback.includes(r.cls.fact));
  if (stage.length) return pick(stage, "inferred");
  const amb = usable.filter((r) => r.cls.confidence === "ambiguous" && r.cls.candidates.some((f) => facts.includes(f)));
  if (amb.length) return pick(amb, "ambiguous");
  return null;
}

function lookupHumanValue(field, parsed) {
  if (dateFactLabels.CANONICAL_DATE_FIELDS.includes(field)) return lookupDateValue(field, parsed);
  const labels = FIELD_LABELS[field];
  if (!labels) return null;
  const pool = fieldKind(field) === "url" ? parsed.links : parsed.rows;
  for (const label of labels) {
    const hit = pool.find((r) => r.key === label);
    if (hit && str(hit.value) && !isPlaceholder(hit.value)) return { value: hit.value, label: hit.label, section: hit.section };
  }
  return null;
}

function normalizeStructuredFields(fields = {}) {
  const out = {};
  for (const [formKey, field] of Object.entries(STRUCTURED_FIELD_MAP)) {
    const v = str(fields[formKey]);
    if (v) out[field] = v;
  }
  return out;
}

function sourceEnvelope(grounded) {
  return {
    value: grounded.value,
    page: grounded.page == null ? null : grounded.page,
    evidence: grounded.evidence || null,
    confidence: grounded.confidence || null
  };
}

function approvedFromSource(grounded, approval) {
  return {
    ...sourceEnvelope(grounded),
    aiValue: grounded.value,
    groundedValue: grounded.value,
    humanValue: grounded.value,
    sourceVerified: true,
    humanApproved: true,
    humanEdited: false,
    ...approval
  };
}

function approvedHumanEdit(humanValue, grounded, aiValue, approval) {
  return {
    value: humanValue,
    page: null,
    evidence: null,
    confidence: null,
    aiValue: aiValue != null ? aiValue : grounded ? grounded.value : null,
    groundedValue: grounded ? grounded.value : null,
    humanValue,
    sourceVerified: false,
    humanApproved: true,
    humanEdited: true,
    humanAdded: !grounded,
    sourceEvidence: grounded ? sourceEnvelope(grounded) : null,
    ...approval
  };
}

function isEnvelope(v) {
  return v && typeof v === "object" && !Array.isArray(v) && "value" in v;
}

function scalarFieldUniverse(groundedFacts, parsed, structured) {
  const names = new Set();
  for (const [k, v] of Object.entries(groundedFacts || {})) if (isEnvelope(v)) names.add(k);
  for (const field of Object.keys(FIELD_LABELS)) if (lookupHumanValue(field, parsed)) names.add(field);
  for (const field of Object.keys(structured)) names.add(field);
  return [...names];
}

function rejectedAiValue(groundingFailures, field) {
  const hit = (groundingFailures || []).find((u) => u && u.field === field && u.value != null);
  return hit ? hit.value : null;
}

/**
 * Accepted Important Dates decisions of this publish, by canonical field.
 * @returns {{ byField: Map<string, object[]>, rejected: object[] }}
 */
function decisionsOf(dateConflicts) {
  const byField = new Map();
  const rejected = [];
  for (const c of Array.isArray(dateConflicts) ? dateConflicts : []) {
    if (!c || c.status !== "resolved" || !c.resolution) continue;
    const def = dateFactLabels.DATE_FACTS[c.fact];
    const chosenDates = isoDatesIn(c.resolution.chosenValue);
    const rejectedDates = new Set(
      (c.resolution.rejected || []).flatMap((r) => isoDatesIn(r && r.value)).filter((d) => !chosenDates.includes(d))
    );
    const d = {
      conflictId: c.conflictId,
      fact: c.fact,
      chosenValue: c.resolution.chosenValue,
      chosenDates,
      rejectedDates,
      record: {
        conflictId: c.conflictId,
        decision: c.resolution.decision,
        chosenValue: c.resolution.chosenValue,
        rejected: (c.resolution.rejected || []).map((r) => r.value),
        by: c.resolution.by || null,
        at: c.resolution.at || null,
        revision: Number(c.resolution.revision) || 0
      }
    };
    rejected.push(d);
    if (def && def.canonicalField) {
      if (!byField.has(def.canonicalField)) byField.set(def.canonicalField, []);
      byField.get(def.canonicalField).push(d);
    }
  }
  return { byField, rejected };
}

function datesOf(value) {
  const iso = findDates(value).filter((x) => x.valid).map((x) => x.iso);
  return iso.length ? iso : isoDatesIn(value);
}

/** Decisions whose rejected dates this value contains. */
function rejectedBy(decisions, value) {
  const dates = datesOf(value);
  return decisions.rejected.filter((d) => dates.some((x) => d.rejectedDates.has(x)));
}

function agreesWithDecision(decision, value) {
  const dates = datesOf(value);
  return decision.chosenDates.length > 0 && dates.length === decision.chosenDates.length && dates.every((x) => decision.chosenDates.includes(x));
}

/**
 * @param {{
 *   groundedFacts?: object,         draft documentIntelligence.facts (grounded at analysis time)
 *   groundingFailures?: object[],   draft documentIntelligence.groundingFailures
 *   publishedText: string,          final text that was written to the page
 *   publishedFields?: object,       final Generator form fields (totalPosts, lastDate, advertisementNo)
 *   draftText?: string|null,        automation draft text shown to the reviewer (payload.data)
 *   approvedBy?: string|null,
 *   publishedAt?: string,
 *   draftId?: number|null,
 *   dateConflicts?: object[],       Important Dates conflicts of this publish, with their recorded decisions
 *   documentType?: string|null      stage of the draft (ADMIT_CARD, ANSWER_KEY, …): where a stage-local release_date belongs
 * }} input
 * @returns {{ facts: object, provenance: { edits: object[], added: string[], excluded: object[], inconsistencies: object[], reviewRequired: object[], stageMapping: object|null } }}
 */
function buildCanonicalVerifiedFacts(input = {}) {
  const text = String(input.publishedText || "");
  const parsed = parsePublishedText(text);
  const staged = stageReleaseDate(input.groundedFacts && typeof input.groundedFacts === "object" ? input.groundedFacts : {}, input.documentType, parsed);
  const grounded = staged.grounded;
  const draftParsed = str(input.draftText) ? parsePublishedText(input.draftText) : null;
  const structured = normalizeStructuredFields(input.publishedFields || {});
  const decisions = decisionsOf(input.dateConflicts);
  const approval = {
    approvedBy: input.approvedBy || null,
    approvedAt: input.publishedAt || new Date().toISOString(),
    approvedDraftId: input.draftId == null ? null : input.draftId
  };
  const facts = {};
  const edits = [];
  const added = [];
  const excluded = [];
  const inconsistencies = [];
  const reviewRequired = [];
  const store = (field, value, decision) => {
    facts[field] = decision ? { ...value, dateConflictDecision: decision.record } : value;
  };

  for (const field of scalarFieldUniverse(grounded, parsed, structured)) {
    const g = isEnvelope(grounded[field]) && str(grounded[field].value) ? grounded[field] : null;
    let fromText = lookupHumanValue(field, parsed);
    const fromForm = structured[field] || null;
    const decision = (decisions.byField.get(field) || [])[0] || null;
    if (fromText && fromText.ambiguous) {
      reviewRequired.push({ field, reason: fromText.reason, rows: fromText.rows });
      fromText = null;
    }
    if (fromText && fromText.labelConfidence === "ambiguous" && !fromForm && !decision && !(g && sameValue(field, g.value, fromText.value))) {
      reviewRequired.push({ field, reason: "ambiguous_label", rows: [{ label: fromText.label, value: fromText.value }] });
      excluded.push({ field, publishedValue: fromText.value, reason: "ambiguous_label" });
      continue;
    }
    if (fromForm && fromText && !sameValue(field, fromForm, fromText.value)) {
      inconsistencies.push({ field, formValue: fromForm, textValue: fromText.value });
    }
    const human = fromForm || (fromText && fromText.value) || null;

    if (decision && human != null && !agreesWithDecision(decision, human)) {
      inconsistencies.push({ field, publishedValue: human, acceptedValue: decision.chosenValue, conflictId: decision.conflictId });
      excluded.push({ field, publishedValue: human, reason: "differs_from_date_decision", conflictId: decision.conflictId });
      continue;
    }
    if (human == null) {
      if (!g) continue;
      if (rejectedBy(decisions, g.value).length) {
        excluded.push({ field, groundedValue: g.value, reason: "rejected_by_date_conflict_decision" });
        continue;
      }
      if (valueAppearsIn(field, g.value, text)) store(field, approvedFromSource(g, approval), decision);
      else excluded.push({ field, groundedValue: g.value, reason: "not_in_published_content" });
      continue;
    }
    if (g && sameValue(field, g.value, human)) {
      store(field, approvedFromSource(g, approval), decision);
      continue;
    }
    // Rendered from classification (e.g. answer-key subtype), left untouched by the reviewer:
    // neither source-verified nor a human edit.
    const drafted = !g && !fromForm && !decision && draftParsed ? lookupHumanValue(field, draftParsed) : null;
    if (drafted && !drafted.ambiguous && sameValue(field, drafted.value, human)) {
      excluded.push({ field, publishedValue: human, reason: "derived_not_grounded" });
      continue;
    }
    store(field, approvedHumanEdit(human, g, g ? null : rejectedAiValue(input.groundingFailures, field), approval), decision);
    if (g) edits.push({ field, from: g.value, to: human });
    else added.push(field);
  }

  // important_dates: matched by label within the published rows. A rejected date is kept only as
  // an independent fact under its own published label, never from a loose text match.
  if (Array.isArray(grounded.important_dates)) {
    const kept = [];
    for (const item of grounded.important_dates) {
      if (!item || !str(item.value)) continue;
      const row = item.label ? parsed.rows.find((r) => r.key === looseKey(item.label)) : null;
      const hitBy = rejectedBy(decisions, item.value);
      if (hitBy.length) {
        const itemFact = item.label ? dateFactLabels.classifyDateLabel(item.label).fact : null;
        if (!row || !itemFact || hitBy.some((d) => d.fact === itemFact || dateFactLabels.relatedFacts(d.fact, itemFact))) {
          excluded.push({ field: `important_dates:${item.label || "?"}`, groundedValue: item.value, reason: "rejected_by_date_conflict_decision" });
          continue;
        }
      }
      if (row && !sameValue("important_dates", item.value, row.value)) {
        kept.push({ label: item.label, ...approvedHumanEdit(row.value, item, null, approval) });
        edits.push({ field: `important_dates:${item.label}`, from: item.value, to: row.value });
      } else if (row || valueAppearsIn("important_dates", item.value, text)) {
        kept.push({ label: item.label || null, ...approvedFromSource(item, approval) });
      } else {
        excluded.push({ field: `important_dates:${item.label || "?"}`, groundedValue: item.value, reason: "not_in_published_content" });
      }
    }
    facts.important_dates = kept;
  }

  // Other labelled lists and corrections: kept only while still published.
  for (const [name, list] of Object.entries(grounded)) {
    if (name === "important_dates" || name === "warnings" || !Array.isArray(list)) continue;
    const kept = [];
    list.forEach((item, i) => {
      if (!item) return;
      const value = name === "corrections" ? item.new_value : item.value;
      const kind = name === "corrections" ? item.field : name;
      if (value != null && rejectedBy(decisions, value).length) {
        excluded.push({ field: `${name}[${i}]`, groundedValue: value, reason: "rejected_by_date_conflict_decision" });
      } else if (value != null && valueAppearsIn(kind, value, text)) {
        kept.push({ ...item, sourceVerified: true, humanApproved: true, humanEdited: false, ...approval });
      } else {
        excluded.push({ field: `${name}[${i}]`, groundedValue: value == null ? null : value, reason: "not_in_published_content" });
      }
    });
    facts[name] = kept;
  }

  return { facts, provenance: { edits, added, excluded, inconsistencies, reviewRequired, stageMapping: staged.mapping } };
}

/**
 * A draft's stage-local `release_date` under the stored field of its stage: from the document
 * type, or — stage unknown — the one stage whose published row carries that same date.
 * Otherwise it stays `release_date` (legacy, stage not established).
 */
function stageReleaseDate(grounded, documentType, parsed) {
  const g = grounded.release_date;
  if (!isEnvelope(g) || !str(g.value)) return { grounded, mapping: null };
  let target = dateFactLabels.releaseFieldForStage(documentType);
  let basis = target ? "document_type" : null;
  if (!target) {
    const hits = dateFactLabels.STAGE_RELEASE_FIELDS.filter((f) => {
      const v = lookupDateValue(f, parsed);
      return v && !v.ambiguous && sameValue(f, v.value, g.value);
    });
    if (hits.length === 1) {
      target = hits[0];
      basis = "published_row";
    }
  }
  if (!target || isEnvelope(grounded[target])) return { grounded, mapping: { from: "release_date", to: null, reason: target ? "stage_field_present" : "stage_unknown" } };
  const out = { ...grounded, [target]: g };
  delete out.release_date;
  return { grounded: out, mapping: { from: "release_date", to: target, basis } };
}

/**
 * Stored facts a decision superseded: the decided field and Important Dates entries of the decided
 * fact that still hold a rejected date. Returned so the caller removes them before merging.
 */
function supersededByDecisions(stored, dateConflicts) {
  const decisions = decisionsOf(dateConflicts);
  const out = { fields: [], importantDates: [] };
  const s = stored && typeof stored === "object" ? stored : {};
  for (const [field, list] of decisions.byField) {
    const v = s[field];
    if (isEnvelope(v) && list.some((d) => datesOf(v.value).some((x) => d.rejectedDates.has(x)))) out.fields.push(field);
  }
  if (Array.isArray(s.important_dates)) {
    s.important_dates.forEach((item, i) => {
      if (!item || !str(item.value)) return;
      const fact = item.label ? dateFactLabels.classifyDateLabel(item.label).fact : null;
      if (decisions.rejected.some((d) => (fact === d.fact || !fact) && datesOf(item.value).some((x) => d.rejectedDates.has(x)))) out.importantDates.push(i);
    });
  }
  return out;
}

/**
 * Merge freshly approved facts onto previously stored canonical facts.
 * A field absent from the new publish keeps its stored canonical value.
 */
function mergeCanonicalFacts(existing, incoming, { keepVerifiedSameValue = false } = {}) {
  const merged = { ...(existing && typeof existing === "object" ? existing : {}) };
  for (const [key, value] of Object.entries(incoming || {})) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value) && !value.length) continue;
    // Without source evidence for this publish, an unchanged value keeps its earlier verification.
    const prev = merged[key];
    if (
      keepVerifiedSameValue &&
      isEnvelope(value) &&
      value.sourceVerified !== true &&
      isEnvelope(prev) &&
      prev.sourceVerified === true &&
      sameValue(key, prev.value, value.value)
    ) {
      merged[key] = value.dateConflictDecision ? { ...prev, dateConflictDecision: value.dateConflictDecision } : prev;
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

module.exports = {
  CANONICAL_FACTS_VERSION,
  FIELD_LABELS,
  STRUCTURED_FIELD_MAP,
  parsePublishedText,
  valueAppearsIn,
  buildCanonicalVerifiedFacts,
  supersededByDecisions,
  mergeCanonicalFacts,
  stageReleaseDate
};
