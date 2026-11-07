"use strict";

/**
 * Reader-facing draft model built deterministically from VERIFIED facts.
 *
 * Input is the same fact set the publisher draft is rendered from (identity, verified
 * stage facts, notice status, validated vacancy tables). Output is a list of sections,
 * each a list of typed blocks:
 *
 *   paragraph · heading · rows (label/value) · list · steps (ordered) · table · links · qa
 *
 * Values are cleaned and dates re-spelled for display only; every row keeps the
 * extraction field key it came from. Missing, withheld (conflicting / uncertain) and
 * stage-irrelevant values are never filled in — they are left out or shown with the
 * existing "not extracted" placeholder and listed in `reviewNotes`.
 */

const { DOCUMENT_TYPES } = require("../documentIntelligence/documentClassifier");
const { getOrganizationDisplayName } = require("../documentIntelligence/organizationRegistry");
const { NOTICE_STATUS, deadLinkStatement } = require("../documentIntelligence/noticeStatus");
const { buildVerifiedFaq, NEW_RECRUITMENT_TEMPLATE } = require("../documentIntelligence/publicTemplates");
const { NOT_EXTRACTED } = require("../documentIntelligence/draftRenderer");
const { headerCategories, learnStructure } = require("../documentIntelligence/vacancyTables");
const { looseKey } = require("../documentIntelligence/unicodeText");
const plan = require("./sectionPlan");
const { cleanDisplayText, formatDatesInText, safeHttpUrl } = require("./format");

const T = DOCUMENT_TYPES;

const MAX_LIST_ROWS = 12;
const MAX_INSTRUCTION_ROWS = 5;
const MAX_POST_ROWS = 40;
const MAX_CATEGORY_ROWS = 20;
const MAX_PROSE_CHARS = 1200;

const TYPE_PHRASE = Object.freeze({
  [T.NEW_RECRUITMENT]: "a recruitment notification",
  [T.APPLICATION_UPDATE]: "an application update",
  [T.CORRIGENDUM]: "a corrigendum",
  [T.ADMIT_CARD]: "the admit card",
  [T.EXAM_NOTICE]: "an exam schedule notice",
  [T.CITY_INTIMATION]: "the exam city intimation",
  [T.ANSWER_KEY]: "the answer key",
  [T.ANSWER_KEY_OBJECTION]: "an answer key objection notice",
  [T.RESULT]: "the result",
  [T.SCORECARD]: "the score card",
  [T.CUTOFF]: "the cut-off marks",
  [T.MERIT_LIST]: "the merit list",
  [T.FINAL_RESULT]: "the final result",
  [T.DOCUMENT_VERIFICATION]: "the document verification schedule",
  [T.JOINING]: "a joining notice",
  [T.OTHER_RECRUITMENT_UPDATE]: "an official update",
  [T.VACANCY_UPDATE]: "a vacancy update",
  [T.SYLLABUS]: "the syllabus / scheme of examination",
  [T.IMPORTANT_NOTICE]: "an important notice"
});

/** Section a corrected field belongs to (update / corrigendum stages). */
const CORRECTION_SECTION = Object.freeze({
  vacancy_count: "vacancy_details",
  category_vacancy: "vacancy_details",
  posts: "vacancy_details",
  application_fee: "application_fee",
  category_fee: "application_fee",
  educational_qualification: "eligibility",
  eligibility: "eligibility",
  age_minimum: "age_limit",
  age_maximum: "age_limit",
  age_relaxation: "age_limit",
  application_start_date: "important_dates",
  application_last_date: "important_dates",
  fee_payment_last_date: "important_dates",
  correction_window: "important_dates",
  exam_date: "important_dates",
  selection_process: "selection_process",
  salary: "salary"
});
const UPDATE_DATE_FIELDS = Object.freeze(["application_start_date", "application_last_date", "fee_payment_last_date", "correction_window"]);
const UPDATE_STAGES = Object.freeze(new Set(["APPLICATION_UPDATE", "CORRIGENDUM"]));

const EXAM_SCHEDULE_LABEL_RE = /\b(?:held|conducted|scheduled)\b|\bexam(?:ination)?\s+dates?\b|\bdates?\s+of\s+(?:the\s+)?exam(?:ination)?\b|परीक्षा\s*(?:की\s*)?(?:तिथि|तारीख|दिनांक)/iu;
const NON_SCHEDULE_LABEL_RE = /\bage\b|आयु/iu;
const OBJECTION_LABEL_RE = /\bobjections?\b|\bchallenges?\b|आपत्ति/iu;
const ANSWER_KEY_TYPE_RE = /\b(final|provisional|tentative|revised)\b|अंतिम|अन्तिम|अनंतिम|संशोधित/iu;
const GROUP_TOKEN_RE = /^(?:male|female|men|women|पुरुष|महिला)$/iu;
const STAGE_WORD_RE = /\b(?:exam(?:ination)?|test|interview|verification|cbt|pet|pst|pmt|medical|skill|tier|paper|stage|typing|trade|dv|viva|written|physical)\b|परीक्षा|साक्षात्कार|सत्यापन/iu;
const SENTENCE_VERB_RE = /\b(?:will|shall|is|are|be|been|was|were|consist|comprise)\b/i;
const ABBREVIATION_END_RE = /(?:\b(?:Rs|No|Nos|Dr|Sr|Jr|Govt|St|Mr|Ms|Mrs|Smt|Sh|Shri|Advt|Vol|Fig|Sl|viz|etc|approx|Art|Sec|Para|Ch|e\.g|i\.e)|\b[A-Z])\.$/;

/* ------------------------------------------------------------------ */
/* Blocks                                                              */
/* ------------------------------------------------------------------ */

const paragraph = (text) => ({ type: "paragraph", text });
const heading = (text) => ({ type: "heading", text });
const rowsBlock = (rows) => ({ type: "rows", rows });
const listBlock = (items) => ({ type: "list", items });
const stepsBlock = (items) => ({ type: "steps", items });
const MERGE_UP = Object.freeze({ merge: "up" });
const MERGE_LEFT = Object.freeze({ merge: "left" });

function val(f) {
  return f && f.verified !== false && f.value != null && String(f.value).trim() ? String(f.value).trim() : null;
}

function note(ctx, code, message, extra = {}) {
  const key = `${code}|${extra.section || ""}|${extra.field || ""}|${message}`;
  if (ctx.noteKeys.has(key)) return;
  ctx.noteKeys.add(key);
  ctx.notes.push({ code, ...extra, message });
}

function text(value) {
  return cleanDisplayText(value);
}

/** Display date text; invalid calendar dates stay as printed and are flagged. */
function dateText(ctx, value, where) {
  const out = formatDatesInText(value);
  if (out.invalid.length) {
    note(ctx, "INVALID_DATE", `${where}: "${out.invalid.join('", "')}" is not a valid calendar date; it is shown as printed. Check the official notification.`, { section: "Important Dates" });
  }
  return out.text;
}

function notExtracted(ctx, where, section) {
  note(ctx, "NOT_EXTRACTED", `${where}: no verified value was extracted automatically; the source may still contain it. Check the official notification before publishing.`, { section: section || where });
  return NOT_EXTRACTED;
}

function upperFirst(s) {
  return String(s || "").replace(/^\p{Ll}/u, (c) => c.toUpperCase());
}

function capped(items, max, ctx, where) {
  if (items.length > max) note(ctx, "ROWS_TRUNCATED", `${where}: ${items.length - max} more row(s) were extracted than are shown; check the official notification.`, { section: where });
  return items.slice(0, max);
}

/* ------------------------------------------------------------------ */
/* Prose splitting (display only — words are never changed)             */
/* ------------------------------------------------------------------ */

function sentencesOf(prose) {
  const parts = String(prose || "").split(/(?<=[.!?।])\s+(?=[\p{Lu}\p{N}(]|\p{Script=Devanagari})/u);
  const out = [];
  for (const p of parts) {
    if (out.length && ABBREVIATION_END_RE.test(out[out.length - 1])) out[out.length - 1] += ` ${p}`;
    else out.push(p);
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

function clipProse(ctx, prose, where) {
  if (prose.length <= MAX_PROSE_CHARS) return prose;
  const kept = [];
  let len = 0;
  for (const s of sentencesOf(prose)) {
    if (len + s.length > MAX_PROSE_CHARS) break;
    kept.push(s);
    len += s.length + 1;
  }
  note(ctx, "TEXT_SHORTENED", `${where}: the extracted text is longer than the draft shows; check the official notification for the rest.`, { section: where });
  return kept.length ? kept.join(" ") : prose.slice(0, MAX_PROSE_CHARS);
}

/** Selection stages only when the source itself separates them (numbering, ";", arrows, or a bare list of stage names). */
function selectionStages(prose) {
  const enumerated = prose.split(/\s*(?:^|\s)(?:\(?[ivx]{1,4}\)|\(?\d{1,2}[.)])\s+/i).map((s) => s.trim()).filter(Boolean);
  if (enumerated.length >= 2 && /(?:^|\s)(?:\(?[ivx]{1,4}\)|\(?\d{1,2}[.)])\s+/i.test(prose)) return enumerated.map((s) => s.replace(/[;,]\s*(?:and)?$/i, "").trim());
  const separated = prose.split(/\s*(?:;|→|->|»|\bfollowed by\b)\s*/i).map((s) => s.trim()).filter(Boolean);
  if (separated.length >= 2) return separated;
  if (prose.length <= 200 && !SENTENCE_VERB_RE.test(prose)) {
    const listed = prose
      .replace(/\.$/, "")
      .split(/\s*,\s*(?:and\s+)?|\s+and\s+/i)
      .map((s) => s.trim())
      .filter(Boolean);
    if (listed.length >= 2 && listed.every((s) => s.length <= 60 && STAGE_WORD_RE.test(s))) return listed;
  }
  return null;
}

function splitItems(prose, re, maxLen) {
  const items = prose.split(re).map((s) => s.trim()).filter(Boolean);
  return items.length >= 2 && items.every((s) => s.length <= maxLen) ? items : [prose];
}

/* ------------------------------------------------------------------ */
/* Short Information                                                    */
/* ------------------------------------------------------------------ */

const notFileName = (s) => (s && !/^[\w.-]+$/.test(s.trim()) ? s : null);

function subjectPhrase(subject, max = 240) {
  let s = text(subject).replace(/^(?:subject|sub)\s*[:.-]\s*/iu, "").replace(/[\s.]+$/u, "");
  if (s.length > max) s = `${s.slice(0, max).replace(/\s+\S*$/u, "").replace(/[\s,;:–-]+$/u, "")} …`;
  return s;
}

function examLabelOf(ctx) {
  const { identity, facts } = ctx;
  const exam = (identity.exam_name && identity.exam_name.display) || val(facts.exam_name) || val(identity.exam_name);
  if (!exam) return null;
  const label = /\s/.test(exam) ? exam : exam.toUpperCase();
  const year = val(identity.recruitment_year);
  return text(year && !String(label).includes(String(year)) ? `${label} ${year}` : label);
}

function recruitmentTitleOf(ctx) {
  return notFileName(val(ctx.facts.recruitment_title)) || notFileName(val(ctx.identity.recruitment_title)) || null;
}

function admitCardReleased(ctx) {
  return ctx.noticeStatus.admitCard.status === NOTICE_STATUS.RELEASED;
}

/** "has released …" only where the document is the thing released; admit cards need a release statement. */
function releaseSentence(ctx, who, about) {
  const phrase = TYPE_PHRASE[ctx.documentType] || "an official notice";
  if (ctx.documentType === T.ADMIT_CARD) {
    return admitCardReleased(ctx) ? `${who} has released the admit card${about}.` : `${who} has published a notice${about}.`;
  }
  if (ctx.documentType === T.CITY_INTIMATION) return `${who} has published an exam city intimation notice${about}.`;
  return `${who} has released ${phrase}${about}.`;
}

function stageSentences(ctx) {
  const f = ctx.facts;
  const d = (field) => (val(f[field]) ? dateText(ctx, val(f[field]), field) : null);
  const out = [];
  switch (ctx.stage) {
    case "NEW_RECRUITMENT": {
      if (val(f.vacancy_count)) out.push(`A total of ${text(val(f.vacancy_count))} posts are notified.`);
      const start = d("application_start_date");
      const last = d("application_last_date");
      if (start && last) out.push(`Applications can be submitted from ${start} to ${last}.`);
      else if (last) out.push(`The last date to apply is ${last}.`);
      break;
    }
    case "ADMIT_CARD":
      if (d("exam_date")) out.push(`The exam date given in the notice is ${d("exam_date")}.`);
      break;
    case "ANSWER_KEY": {
      const from = d("objection_start_date");
      const to = d("objection_last_date");
      if (from && to) out.push(`Objections can be raised from ${from} to ${to}.`);
      else if (to) out.push(`The last date to raise objections is ${to}.`);
      break;
    }
    case "RESULT":
      if (d("result_date")) out.push(`The result date given in the notice is ${d("result_date")}.`);
      break;
    case "FINAL_RESULT":
      if (d("final_result_date")) out.push(`The final result date given in the notice is ${d("final_result_date")}.`);
      break;
    case "VACANCY_UPDATE":
      if (val(f.vacancy_count)) {
        const asOn = d("vacancy_as_on_date");
        out.push(`The update lists ${text(val(f.vacancy_count))} vacancies${asOn ? ` as on ${asOn}` : ""}.`);
      }
      break;
    default:
      break;
  }
  return out;
}

function updateSummaryRows(ctx) {
  const f = ctx.facts;
  const rows = [];
  const push = (label, value, field) => value && rows.push({ label, value, field });
  push("Update", val(f.update_title) && text(val(f.update_title)), "update_title");
  push("Notice Reference", val(f.corrigendum_reference) && text(val(f.corrigendum_reference)), "corrigendum_reference");
  push("Notice Published On", val(f.publication_date) && dateText(ctx, val(f.publication_date), "Notice Published On"), "publication_date");
  push("What Changed", val(f.change_summary) && text(val(f.change_summary)), "change_summary");
  push("Impact on Recruitment", val(f.impact) && text(val(f.impact)), "impact");
  const affected = [...new Set((f.corrections || []).map((c) => plan.SECTION_TITLES[CORRECTION_SECTION[c.field] || "important_instructions"]))];
  if (affected.length) push("Affected Sections", affected.join(", "), "corrections");
  return rows;
}

function shortInformation(ctx) {
  const { identity, facts, title } = ctx;
  const orgKey = val(identity.organization);
  const org = orgKey ? identity.organization.displayName || getOrganizationDisplayName(orgKey) || orgKey : null;
  const subject = notFileName(val(facts.recruitment_title)) || notFileName(val(identity.recruitment_title)) || notFileName(title) || null;
  const exam = examLabelOf(ctx);
  const about = subject ? ` for ${subjectPhrase(subject)}` : exam ? ` for ${exam}` : "";
  const sentences = [releaseSentence(ctx, text(org) || "The recruiting organization", about), ...stageSentences(ctx)];
  const rows = [];
  if (!ctx.summaryInLayout) {
    const adv = val(facts.advertisement_no) || val(identity.advertisement_no);
    const notif = val(facts.notification_no) || val(identity.notification_no);
    if (adv) rows.push({ label: "Advertisement No.", value: text(adv), field: "advertisement_no" });
    if (notif && notif !== adv) rows.push({ label: "Notification No.", value: text(notif), field: "notification_no" });
    if (val(facts.vacancy_count) && ctx.stage !== "NEW_RECRUITMENT" && ctx.stage !== "VACANCY_UPDATE") {
      rows.push({ label: "Total Posts", value: text(val(facts.vacancy_count)), field: "vacancy_count" });
    }
  }
  if (UPDATE_STAGES.has(ctx.stage)) rows.push(...updateSummaryRows(ctx));
  return [paragraph(sentences.join(" ")), rows.length ? rowsBlock(rows) : null];
}

/** Draft-template "Short Information" summary: identity rows only, each from a verified value. */
function summary(ctx) {
  const { identity, facts } = ctx;
  const rows = [];
  const orgKey = val(identity.organization);
  const org = orgKey ? identity.organization.displayName || getOrganizationDisplayName(orgKey) || orgKey : null;
  if (org) rows.push({ label: "Organization", value: text(org), field: "organization" });
  const exam = examLabelOf(ctx);
  if (exam) rows.push({ label: "Post Name", value: exam, field: "exam_name" });
  const adv = val(facts.advertisement_no) || val(identity.advertisement_no);
  const notif = val(facts.notification_no) || val(identity.notification_no);
  if (adv) rows.push({ label: "Advertisement No.", value: text(adv), field: "advertisement_no" });
  if (notif && notif !== adv) rows.push({ label: "Notification No.", value: text(notif), field: "notification_no" });
  if (val(facts.vacancy_count)) rows.push({ label: "Total Posts", value: text(val(facts.vacancy_count)), field: "vacancy_count" });
  return rows.length ? [rowsBlock(rows)] : [];
}

/* ------------------------------------------------------------------ */
/* Important Dates                                                      */
/* ------------------------------------------------------------------ */

function isoSet(value) {
  return formatDatesInText(value).isos;
}

function cityIntimationDate(ctx) {
  const c = ctx.noticeStatus.cityIntimation;
  return c && c.status === NOTICE_STATUS.AVAILABLE_FROM && c.fromDate ? c.fromDate : null;
}

function scheduleDateRows(ctx) {
  const { facts, stage } = ctx;
  const post = plan.isPostApplicationStage(stage);
  const rows = [];
  const shown = new Set();
  const push = (label, raw, field) => {
    const value = dateText(ctx, raw, label);
    if (!value || rows.some((r) => r.label.toLowerCase() === label.toLowerCase() && r.value === value)) return;
    rows.push({ label, value, field, raw });
    isoSet(raw).forEach((iso) => shown.add(iso));
  };
  for (const row of plan.DATE_ROWS) {
    const label = plan.dateRowLabel(row, stage);
    const raw = row.field === "city_intimation_date" ? (plan.ADMIT_FAMILY.has(ctx.documentType) ? cityIntimationDate(ctx) : null) : val(facts[row.field]);
    const withheld = ctx.withheld.find((w) => w.field === row.field);
    if (post && row.application && (raw || withheld)) {
      note(ctx, "STALE_DATE_OMITTED", `${label} is not shown: application dates are not current for a ${plan.stageTemplate(stage).label} update.`, { section: "Important Dates", field: row.field });
      continue;
    }
    if (raw) push(label, raw, row.field);
    else if (withheld) rows.push({ label, value: NOT_EXTRACTED, field: row.field, withheld: withheld.state });
  }
  for (const item of facts.important_dates || []) {
    const raw = val(item);
    if (!raw || (item.label && NON_SCHEDULE_LABEL_RE.test(item.label))) continue;
    const label = upperFirst(text(item.label || "Date").slice(0, 120));
    if (post && isApplicationDateLabel(item.label)) {
      note(ctx, "STALE_DATE_OMITTED", `"${label}" is not shown: application dates are not current for a ${plan.stageTemplate(stage).label} update.`, { section: "Important Dates", page: item.page || null });
      continue;
    }
    // "01.12.2025 to 31.12.2025" repeats the start / last date rows already listed.
    const isos = isoSet(raw);
    if (isos.length && isos.every((iso) => shown.has(iso))) continue;
    if (!isos.length && rows.some((r) => r.raw === raw)) continue;
    if (/^\p{Ll}/u.test(text(item.label || ""))) {
      note(ctx, "DATE_LABEL_FRAGMENT", `"${label}" looks like a label cut from the middle of a sentence (page ${item.page || "?"}); check its wording.`, { section: "Important Dates", page: item.page || null });
    }
    push(label, raw, "important_dates");
  }
  return rows;
}

function isApplicationDateLabel(label) {
  return Boolean(label) && plan.APPLICATION_DATE_LABEL_RE.test(label) && !OBJECTION_LABEL_RE.test(label);
}

/** Revised dates of an application update / corrigendum (corrections + revised scalar dates). */
function revisedDateRows(ctx) {
  const { facts } = ctx;
  const rows = [];
  const has = (value) => rows.some((r) => r.value === value);
  for (const c of facts.corrections || []) {
    if ((CORRECTION_SECTION[c.field] || "important_instructions") !== "important_dates") continue;
    const value = dateText(ctx, c.new_value, "Revised date");
    if (value && !has(value)) rows.push({ label: upperFirst(text(c.label || c.field.replace(/_/g, " "))), value, field: c.field, raw: c.new_value });
  }
  for (const field of UPDATE_DATE_FIELDS) {
    const raw = val(facts[field]);
    if (!raw) continue;
    const value = dateText(ctx, raw, field);
    const label = plan.dateRowLabel(plan.DATE_ROWS.find((r) => r.field === field), ctx.stage);
    if (!has(value)) rows.push({ label: `Revised ${label}`, value, field, raw });
  }
  // A dated change filed under instructions ("Window for Online Application Form Correction") is also a revised date.
  for (const c of facts.corrections || []) {
    if (CORRECTION_SECTION[c.field] || !c.label || !isoSet(c.new_value).length) continue;
    const value = dateText(ctx, c.new_value, c.label);
    if (!has(value)) rows.push({ label: `Revised ${text(c.label)}`, value, field: c.field, raw: c.new_value });
  }
  return rows;
}

function importantDates(ctx) {
  let rows = UPDATE_STAGES.has(ctx.stage) ? revisedDateRows(ctx) : [];
  if (!rows.length) rows = scheduleDateRows(ctx);
  if (!rows.length) return [];
  return [rowsBlock(rows)];
}

/* ------------------------------------------------------------------ */
/* Fee · Age · Vacancy · Eligibility · Selection · How to Apply           */
/* ------------------------------------------------------------------ */

function labelledRows(items, fallback, field) {
  return (items || [])
    .map((i) => {
      const v = val(i);
      return v ? { label: text(i.label) || fallback, value: text(v), field, page: i.page || null } : null;
    })
    .filter(Boolean);
}

function applicationFee(ctx) {
  const f = ctx.facts;
  const rows = labelledRows(f.category_fee, "Fee", "category_fee");
  const single = val(f.application_fee) ? text(val(f.application_fee)) : null;
  if (single && !rows.some((r) => looseKey(r.value) === looseKey(single))) rows.unshift({ label: "Application Fee", value: single, field: "application_fee" });
  const blocks = rows.length ? [rowsBlock(rows)] : [];
  const mode = val(f.fee_payment_mode) ? text(val(f.fee_payment_mode)) : null;
  if (mode) blocks.push(heading("Payment Methods"), listBlock(splitItems(mode, /\s*[;,\n]\s*/, 80)));
  return blocks;
}

function ageYears(value) {
  const v = text(value);
  return /^\d{1,2}$/.test(v) ? `${v} Years` : v;
}

function ageLimit(ctx) {
  const f = ctx.facts;
  const rows = [];
  if (val(f.age_minimum)) rows.push({ label: "Minimum Age", value: ageYears(val(f.age_minimum)), field: "age_minimum" });
  if (val(f.age_maximum)) rows.push({ label: "Maximum Age", value: ageYears(val(f.age_maximum)), field: "age_maximum" });
  if (val(f.age_as_on_date)) rows.push({ label: "Age Limit As On", value: dateText(ctx, val(f.age_as_on_date), "Age Limit As On"), field: "age_as_on_date" });
  const blocks = rows.length ? [rowsBlock(rows)] : [];
  const relax = val(f.age_relaxation) ? text(val(f.age_relaxation)) : null;
  if (relax) {
    const items = splitItems(relax, /\s*(?:;|\n)\s*/, 300);
    if (items.length > 1) blocks.push(heading("Age Relaxation"), listBlock(items));
    else blocks.push(rowsBlock([{ label: "Age Relaxation", value: relax, field: "age_relaxation" }]));
  }
  return blocks;
}

/**
 * Validated vacancy table → table block (multi-level header for Male/Female-style groups).
 * The column structure is re-learnt from the TOTAL row the extraction already validated;
 * a table whose columns cannot all be labelled is not shown and is flagged instead.
 */
function vacancyTable(ctx, view) {
  const where = `Vacancy table on page ${view && view.page ? view.page : "?"}`;
  const skip = (reason) => {
    note(ctx, "VACANCY_TABLE_NOT_SHOWN", `${where} is not shown as a table: ${reason}. Check it against the official notification.`, { section: "Vacancy Details", page: (view && view.page) || null });
    return null;
  };
  if (!view || !view.ok || !view.totalRow) return skip("it did not pass the row and total checks");
  const structure = learnStructure(view.totalRow.numbers);
  if (!structure) return skip("its total columns could not be identified");
  const categories = view.categories || [];
  const catColumns = structure.groups.flatMap((g) => g.columns);
  if (catColumns.length !== categories.length) return skip("its header categories do not match its columns");
  if (structure.extraIndices.length) return skip("it has breakdown columns without a heading");
  const rows = view.rows || [];
  if (!rows.length || rows.some((r) => !r.label || !Array.isArray(r.numbers) || r.numbers.length !== structure.width)) return skip("some rows have no label or a different width");
  const tokens = String(view.header || "").split(/[\s|,]+/).filter(Boolean);
  const groupNames = tokens.filter((t) => GROUP_TOKEN_RE.test(t)).map((t) => upperFirst(t.toLowerCase()));
  const multi = structure.groups.length > 1;
  if (multi && groupNames.length !== structure.groups.length) return skip("its column groups (e.g. Male / Female) are not named in the header");
  const firstCategory = tokens.findIndex((t) => headerCategories(t).length === 1);
  const labelTitle = text(tokens.slice(0, Math.max(0, firstCategory)).filter((t) => !GROUP_TOKEN_RE.test(t)).join(" ")) || "Post Name";

  const role = new Array(structure.width).fill(null);
  let k = 0;
  structure.groups.forEach((g, gi) => {
    g.columns.forEach((ci) => {
      role[ci] = { kind: "category", category: categories[k++], group: gi };
    });
    role[g.subtotalIndex] = { kind: "subtotal", group: gi };
  });
  if (structure.grandIndex != null) role[structure.grandIndex] = { kind: "grand" };
  if (role.some((r) => !r)) return skip("some columns could not be labelled");

  const header = [];
  if (multi) {
    const top = [labelTitle];
    const sub = [MERGE_UP];
    role.forEach((r, i) => {
      if (r.kind === "grand") {
        top.push("Grand Total");
        sub.push(MERGE_UP);
        return;
      }
      const startsGroup = i === 0 || !role[i - 1] || role[i - 1].group !== r.group || role[i - 1].kind === "grand";
      top.push(startsGroup ? groupNames[r.group] : MERGE_LEFT);
      sub.push(r.kind === "category" ? r.category : "Total");
    });
    header.push(top, sub);
  } else {
    header.push([labelTitle, ...role.map((r) => (r.kind === "category" ? r.category : r.kind === "subtotal" ? "Total" : "Grand Total"))]);
  }
  const body = rows.map((r) => [text(r.label), ...r.numbers.map(String)]);
  body.push(["Total", ...view.totalRow.numbers.map(String)]);
  ctx.tableEvidence.push(...rows.map((r) => r.evidence), view.totalRow.evidence);
  return { type: "table", headerRows: header.length, rows: [...header, ...body], page: view.page || null };
}

/** Label/value list → two-column table (or rows when labels are missing). */
function pairTable(items, headers, fallbackLabel, field, ctx, where, max) {
  const usable = capped((items || []).filter((i) => val(i)), max, ctx, where);
  if (!usable.length) return null;
  if (usable.every((i) => text(i.label))) {
    return { type: "table", headerRows: 1, rows: [headers, ...usable.map((i) => [text(i.label), text(val(i))])] };
  }
  return rowsBlock(labelledRows(usable, fallbackLabel, field));
}

function coveredByTable(ctx, items) {
  const ev = new Set(ctx.tableEvidence.filter(Boolean));
  return ev.size > 0 && (items || []).length > 0 && items.every((i) => i && i.evidence && ev.has(i.evidence));
}

function vacancyDetails(ctx) {
  const f = ctx.facts;
  const blocks = [];
  const rows = [];
  if (ctx.stage === "VACANCY_UPDATE") {
    if (val(f.vacancy_as_on_date)) rows.push({ label: "Vacancy Position As On", value: dateText(ctx, val(f.vacancy_as_on_date), "Vacancy Position As On"), field: "vacancy_as_on_date" });
    if (val(f.vacancy_count)) rows.push({ label: "Total Vacancies", value: text(val(f.vacancy_count)), field: "vacancy_count" });
  } else if (val(f.vacancy_count)) {
    rows.push({ label: "Total Posts", value: text(val(f.vacancy_count)), field: "vacancy_count" });
  }
  if (rows.length) blocks.push(rowsBlock(rows));
  for (const view of ctx.tables) {
    const table = vacancyTable(ctx, view);
    if (table) blocks.push(table);
  }
  const postField = ctx.stage === "VACANCY_UPDATE" ? "post_vacancy" : "posts";
  for (const [field, headers, fallback, max] of [
    [postField, ["Post Name", "Posts"], "Post", MAX_POST_ROWS],
    ["category_vacancy", ["Category", "Posts"], "Category", MAX_CATEGORY_ROWS]
  ]) {
    if (coveredByTable(ctx, f[field])) continue;
    const block = pairTable(f[field], headers, fallback, field, ctx, "Vacancy Details", max);
    if (block) blocks.push(block);
  }
  return blocks;
}

function eligibility(ctx) {
  const f = ctx.facts;
  const general = [];
  const edu = val(f.educational_qualification) ? text(val(f.educational_qualification)) : null;
  const other = val(f.eligibility) ? text(val(f.eligibility)) : null;
  if (edu) general.push(clipProse(ctx, edu, "Eligibility Criteria"));
  if (other && other !== edu) general.push(clipProse(ctx, other, "Eligibility Criteria"));
  const blocks = general.length ? [listBlock(general)] : [];
  const perPost = pairTable(f.post_eligibility, ["Post Name", "Eligibility"], "Post", "post_eligibility", ctx, "Eligibility Criteria", MAX_LIST_ROWS);
  if (perPost) blocks.push(perPost);
  return blocks;
}

function selectionProcess(ctx) {
  const f = ctx.facts;
  const blocks = [];
  const prose = val(f.selection_process) ? clipProse(ctx, text(val(f.selection_process)), "Mode of Selection") : null;
  if (prose) {
    const stages = selectionStages(prose);
    blocks.push(stages ? stepsBlock(stages) : paragraph(prose));
  }
  const pattern = val(f.exam_details) ? clipProse(ctx, text(val(f.exam_details)), "Mode of Selection") : null;
  if (pattern) blocks.push(heading("Exam Pattern"), paragraph(pattern));
  return blocks;
}

function salary(ctx) {
  return val(ctx.facts.salary) ? [paragraph(clipProse(ctx, text(val(ctx.facts.salary)), "Salary"))] : [];
}

function applyLink(ctx) {
  const item = ctx.facts.apply_online_url;
  const url = safeHttpUrl(val(item));
  return url && !deadLinkStatement(item) ? url : null;
}

function howToApply(ctx) {
  const f = ctx.facts;
  if (!val(f.how_to_apply)) return [];
  const steps = sentencesOf(clipProse(ctx, text(val(f.how_to_apply)), "How to Fill Form"));
  const last = val(f.application_last_date) ? dateText(ctx, val(f.application_last_date), "Online Apply Last Date") : null;
  const link = applyLink(ctx);
  if (link && last) steps.push(`Apply through the Apply Online link under Important Links on or before ${last}.`);
  else if (link) steps.push("Apply through the Apply Online link under Important Links.");
  else if (last) steps.push(`Submit the application on or before ${last}.`);
  return steps.length ? [stepsBlock(steps)] : [];
}

function documentsRequired(ctx) {
  const items = (ctx.facts.documents_required || []).map((d) => val(d)).filter(Boolean).map(text);
  return items.length ? [listBlock(capped(items, MAX_LIST_ROWS, ctx, "Documents Required"))] : [];
}

/* ------------------------------------------------------------------ */
/* Stage detail sections                                                */
/* ------------------------------------------------------------------ */

const quoteOf = (s) => `p${s.page || "?"}: "${text(s.evidence).slice(0, 200)}"`;

/** Admit-card / exam-city status rows, worded only as the notice states them. */
function releaseStatusRows(ctx) {
  const rows = [];
  const { admitCard, cityIntimation } = ctx.noticeStatus;
  if (admitCard.status === NOTICE_STATUS.RELEASED) rows.push({ label: "Admit Card Status", value: "Released, as stated in the notice" });
  else if (admitCard.status === NOTICE_STATUS.ANNOUNCED) rows.push({ label: "Admit Card Status", value: "Not yet released; the notice says it will be available later" });
  if (!val(ctx.facts.city_intimation)) {
    if (cityIntimation.status === NOTICE_STATUS.AVAILABLE) rows.push({ label: "Exam City Intimation", value: "Available, as stated in the notice (this is not the admit card)" });
    else if (cityIntimation.status === NOTICE_STATUS.AVAILABLE_FROM) rows.push({ label: "Exam City Intimation", value: `Available from ${dateText(ctx, cityIntimation.fromDate, "Exam City Details")}, as stated in the notice (this is not the admit card)` });
    else if (cityIntimation.status === NOTICE_STATUS.ANNOUNCED) rows.push({ label: "Exam City Intimation", value: "Not yet available; the notice says it will be available later" });
  }
  if (ctx.documentType !== T.ADMIT_CARD) return rows;
  if (admitCard.status === NOTICE_STATUS.ANNOUNCED) {
    note(ctx, "ADMIT_CARD_NOT_RELEASED", `The notice announces the admit card for a later date (${quoteOf(admitCard)}); the draft does not say it is released. Confirm the page stage before publishing.`, { page: admitCard.page });
  } else if (admitCard.status === NOTICE_STATUS.CONFLICTING) {
    note(ctx, "ADMIT_CARD_STATUS_CONFLICTING", `The notice both states a release (${quoteOf(admitCard)}) and a later release (p${admitCard.otherPage || "?"}: "${text(admitCard.otherEvidence).slice(0, 200)}"); the draft makes no release claim. A human must decide.`, { page: admitCard.page });
  } else if (admitCard.status === NOTICE_STATUS.NOT_STATED) {
    note(ctx, "ADMIT_CARD_STATUS_UNKNOWN", "The notice text does not state that the admit card is released; the draft makes no release claim. Confirm the status before publishing.", { page: null });
  }
  if ((cityIntimation.status === NOTICE_STATUS.AVAILABLE || cityIntimation.status === NOTICE_STATUS.AVAILABLE_FROM) && admitCard.status !== NOTICE_STATUS.RELEASED) {
    note(ctx, "CITY_INTIMATION_NOT_ADMIT_CARD", `This notice makes exam-city details available (${quoteOf(cityIntimation)}); a city intimation is not the admit card.`, { page: cityIntimation.page });
  }
  return rows;
}

function admitCardDetails(ctx) {
  const f = ctx.facts;
  const rows = [];
  // The exam date is listed once, under Important Dates; it is never derived from the release date.
  if (!val(f.exam_date)) {
    const schedule = (f.important_dates || []).filter((d) => val(d) && d.label && EXAM_SCHEDULE_LABEL_RE.test(d.label));
    if (!schedule.length) rows.push({ label: "Exam Date", value: notExtracted(ctx, "Exam Date", "Admit Card Details"), field: "exam_date" });
    else {
      note(ctx, "EXAM_DATE_FROM_SCHEDULE_ROWS", `No single exam date was extracted; the exam schedule appears under Important Dates (${schedule.map((d) => `p${d.page || "?"}: "${text(d.label).slice(0, 80)} ${val(d)}"`).join("; ")}). Check which date applies to which exam before publishing.`, { page: schedule[0].page || null });
    }
  }
  if (val(f.exam_shift_time)) rows.push({ label: "Exam Shift / Time", value: text(val(f.exam_shift_time)), field: "exam_shift_time" });
  if (val(f.city_intimation)) rows.push({ label: "City Intimation", value: text(val(f.city_intimation)), field: "city_intimation" });
  rows.push(...releaseStatusRows(ctx));
  return rows.length ? [rowsBlock(rows)] : [];
}

function answerKeyDetails(ctx) {
  const f = ctx.facts;
  const rows = [];
  const stated = val(f.answer_key_type);
  const type = stated && ANSWER_KEY_TYPE_RE.test(stated) ? stated : ctx.subtype === "final" ? "Final" : stated;
  rows.push({ label: "Answer Key Type", value: type ? text(type) : notExtracted(ctx, "Answer Key Type", "Answer Key Details"), field: "answer_key_type" });
  if (val(f.objection_start_date) || val(f.objection_last_date)) {
    const from = val(f.objection_start_date) ? dateText(ctx, val(f.objection_start_date), "Objection Start Date") : notExtracted(ctx, "Objection Start Date", "Answer Key Details");
    const to = val(f.objection_last_date) ? dateText(ctx, val(f.objection_last_date), "Objection Last Date") : notExtracted(ctx, "Objection Last Date", "Answer Key Details");
    rows.push({ label: "Objection Window", value: `${from} to ${to}`, field: "objection_window" });
  }
  if (val(f.objection_fee)) rows.push({ label: "Objection Fee", value: text(val(f.objection_fee)), field: "objection_fee" });
  return [rowsBlock(rows)];
}

function resultDetails(ctx) {
  const f = ctx.facts;
  const final = ctx.stage === "FINAL_RESULT";
  const rows = [];
  const push = (label, field, when = true) => when && val(f[field]) && rows.push({ label, value: text(val(f[field])), field });
  push("Result Type", "result_type", !final);
  push("Cut Off", "cutoff");
  push("Merit List", "merit_list");
  push("Selected Candidates", "selected_candidates", final);
  push("Document Verification", "document_verification", final);
  push("Joining", "joining", final);
  if (!rows.length) rows.push({ label: "Result Details", value: notExtracted(ctx, "Result Details") });
  return [rowsBlock(rows)];
}

function correctionSummary(ctx) {
  const items = [];
  for (const c of ctx.facts.corrections || []) {
    const label = upperFirst(text(c.label || String(c.field || "").replace(/_/g, " ")));
    const isDate = CORRECTION_SECTION[c.field] === "important_dates" || isoSet(c.new_value).length > 0;
    const show = (v) => (isDate ? dateText(ctx, v, label) : text(v));
    items.push(`${label}: ${c.old_value ? `${show(c.old_value)} → ` : ""}${show(c.new_value)}${c.page ? ` (page ${c.page})` : ""}`);
  }
  return items;
}

function importantInstructions(ctx) {
  const f = ctx.facts;
  if (UPDATE_STAGES.has(ctx.stage)) {
    const items = correctionSummary(ctx);
    return items.length ? [listBlock(items)] : [rowsBlock([{ label: "Changed details", value: notExtracted(ctx, "Changed details", "Important Instructions") }])];
  }
  if (ctx.stage === "RESULT" || ctx.stage === "FINAL_RESULT") {
    return val(f.next_step) ? [rowsBlock([{ label: "Next Step", value: text(val(f.next_step)), field: "next_step" }])] : [];
  }
  const items = [];
  if (ctx.stage === "GENERIC_UPDATE" && val(f.notice_subject)) items.push(text(val(f.notice_subject)));
  const list = ctx.stage === "GENERIC_UPDATE" ? f.key_points : f.key_instructions;
  for (const p of list || []) if (val(p)) items.push(text(val(p)));
  return items.length ? [listBlock(ctx.stage === "GENERIC_UPDATE" ? items : items.slice(0, MAX_INSTRUCTION_ROWS))] : [];
}

/** Corrected values filed under the section of the field they change (update / corrigendum stages). */
function correctionRows(ctx, key) {
  const rows = (ctx.facts.corrections || [])
    .filter((c) => CORRECTION_SECTION[c.field] === key)
    .map((c) => ({ label: upperFirst(text(c.label || c.field.replace(/_/g, " "))), value: text(c.new_value), field: c.field }));
  return rows.length ? [rowsBlock(rows)] : [];
}

/* ------------------------------------------------------------------ */
/* Links · FAQ · Additional details                                     */
/* ------------------------------------------------------------------ */

function hostOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function importantLinks(ctx) {
  const { facts, sourcePdfUrl } = ctx;
  const post = plan.isPostApplicationStage(ctx.stage);
  const links = [];
  const seen = new Set();
  const push = (label, url, item, field, application) => {
    if (!url) return;
    const safe = safeHttpUrl(url);
    if (!safe) {
      note(ctx, "INVALID_LINK_OMITTED", `${label}: "${text(url).slice(0, 200)}" is not a valid http(s) link and is not shown.`, { section: "Important Links", field });
      return;
    }
    const key = safe.toLowerCase().replace(/^https?:\/\/(?:www\.)?/, "").replace(/\/+$/, "");
    if (seen.has(key)) return;
    seen.add(key);
    // The notice itself calls this link old / non-functional: never list it as a working page link.
    const dead = item ? deadLinkStatement(item) : null;
    if (dead) {
      note(ctx, "OBSOLETE_LINK_EXCLUDED", `${safe} left out of Important Links: the notice describes it as old / not functional (page ${dead.page || "?"}: "${text(dead.evidence).slice(0, 200)}")`, { section: "Important Links", field: label, page: dead.page });
      return;
    }
    if (post && application) {
      note(ctx, "STALE_LINK_OMITTED", `${label} (${safe}) is not shown: application links are not current for a ${plan.stageTemplate(ctx.stage).label} update.`, { section: "Important Links", field });
      return;
    }
    links.push({ label, url: safe, field });
  };
  for (const row of plan.LINK_ROWS) push(row.label, val(facts[row.field]), facts[row.field], row.field, Boolean(row.application));
  // An unlabelled link is only kept when it is on the source document's own site.
  const sourceHost = hostOf(sourcePdfUrl);
  for (const item of facts.other_links || []) {
    if (!item.label && sourceHost && hostOf(val(item)) !== sourceHost) continue;
    const label = text(item.label).slice(0, 60) || "Official Link";
    push(label, val(item), item, "other_links", plan.APPLICATION_LINK_LABEL_RE.test(label));
  }
  if (sourcePdfUrl) push("Official Notice PDF", sourcePdfUrl, null, "source_pdf_url", false);
  return links.length ? [{ type: "links", links }] : [];
}

function importantQuestions(ctx) {
  if (ctx.stage !== "NEW_RECRUITMENT") return [];
  const def = NEW_RECRUITMENT_TEMPLATE.sections.find((s) => s.key === "faq");
  const faq = buildVerifiedFaq(ctx.facts, examLabelOf(ctx) || "this recruitment");
  if (faq.length < ((def && def.minAnswers) || 3)) return [];
  return [{ type: "qa", items: faq.map((q) => ({ question: text(q.question), answer: dateText(ctx, q.answer, "Important Questions"), fields: q.fields })) }];
}

function additionalDetails(ctx) {
  const rows = (ctx.extraRows || []).filter((r) => r && r.label && r.value != null && String(r.value).trim()).map((r) => ({ label: text(r.label), value: text(r.value), field: r.field || null }));
  return rows.length ? [rowsBlock(rows)] : [];
}

/* ------------------------------------------------------------------ */
/* Assembly                                                             */
/* ------------------------------------------------------------------ */

const BUILDERS = Object.freeze({
  short_information: shortInformation,
  important_dates: importantDates,
  application_fee: applicationFee,
  age_limit: ageLimit,
  vacancy_details: vacancyDetails,
  eligibility,
  salary,
  how_to_apply: howToApply,
  documents_required: documentsRequired,
  selection_process: selectionProcess,
  admit_card: admitCardDetails,
  answer_key: answerKeyDetails,
  result: resultDetails,
  important_instructions: importantInstructions,
  additional_details: additionalDetails,
  important_links: importantLinks,
  faq: importantQuestions,
  summary
});

const NOTICE_STATUS_UNKNOWN = Object.freeze({
  admitCard: { status: NOTICE_STATUS.NOT_STATED, page: null, evidence: null },
  cityIntimation: { status: NOTICE_STATUS.NOT_STATED, page: null, evidence: null, fromDate: null }
});

function blocksFor(ctx, key) {
  if (UPDATE_STAGES.has(ctx.stage) && Object.values(CORRECTION_SECTION).includes(key) && key !== "important_dates") return correctionRows(ctx, key);
  return (BUILDERS[key](ctx) || []).filter(Boolean);
}

function placeholderBlocks(ctx, key, title) {
  if (key === "important_dates") return [rowsBlock([{ label: "Important Dates", value: notExtracted(ctx, "Important Dates") }])];
  return [paragraph(notExtracted(ctx, title))];
}

/**
 * Sections in a draft template's order and titles. Only enabled sections with a fact source
 * are filled; a source the template leaves out is reported, never moved elsewhere.
 */
function layoutSections(ctx, layout) {
  const enabled = (layout.sections || []).filter((s) => s && s.enabled !== false);
  const bound = new Set(enabled.map((s) => s.binding).filter((b) => b && BUILDERS[b]));
  ctx.summaryInLayout = bound.has("summary");
  const sections = [];
  for (const sec of enabled) {
    const key = sec.binding && BUILDERS[sec.binding] ? sec.binding : null;
    if (!key) {
      if (!sec.optional) {
        note(ctx, "TEMPLATE_SECTION_MANUAL", `${sec.title}: the draft template has no automatic fact source for this section. Fill it in the Generator from the official notification, or leave it out.`, { section: sec.title });
      }
      continue;
    }
    const blocks = blocksFor(ctx, key);
    if (blocks.length) sections.push({ key, templateSectionId: sec.id, title: sec.title, placeholder: false, blocks });
    else if (!sec.optional && plan.sectionRequired(ctx.stage, key)) {
      sections.push({ key, templateSectionId: sec.id, title: sec.title, placeholder: true, blocks: placeholderBlocks(ctx, key, sec.title) });
    }
  }
  for (const key of plan.sectionOrder(ctx.stage)) {
    if (bound.has(key)) continue;
    const probe = { ...ctx, notes: [], noteKeys: new Set(), tableEvidence: [...ctx.tableEvidence] };
    if (blocksFor(probe, key).length) {
      note(
        ctx,
        "TEMPLATE_OMITS_SECTION",
        `${plan.SECTION_TITLES[key]}: verified facts were extracted, but the draft template${layout.name ? ` "${layout.name}"` : ""} has no enabled section for them, so they are not in the draft body. Add the section in Draft Templates or copy the facts from the official notification.`,
        { section: plan.SECTION_TITLES[key] }
      );
    }
  }
  return sections;
}

function withheldNotes(ctx) {
  for (const w of ctx.withheld) {
    note(ctx, `FIELD_${String(w.state || "withheld").toUpperCase()}`, `${w.label || w.field}: the extracted value is ${w.state || "not draft-eligible"} and was kept out of the draft${w.reason ? ` (${text(w.reason).slice(0, 200)})` : ""}. Resolve it in the Template Builder or check the official notification.`, { field: w.field, page: w.page || null });
  }
}

/**
 * @param {{
 *   documentType: string, subtype?: string|null, identity?: object, verifiedFacts?: object,
 *   title?: string, sourcePdfUrl?: string|null, noticeStatus?: object|null,
 *   vacancyTables?: object[], extraRows?: Array<{label: string, value: string, field?: string}>,
 *   withheld?: Array<{field: string, label?: string, state?: string, reason?: string, page?: number}>,
 *   layout?: { ref?: string, name?: string, versionNo?: number, sha?: string, stage?: string,
 *     sections: Array<{ id: string, title: string, binding: string|null, enabled: boolean, optional: boolean }> }
 * }} input
 * @returns {{ version: string, stage: string, stageLabel: string, documentType: string, recruitmentTitle: string|null,
 *   sections: Array<{ key: string, title: string, placeholder: boolean, blocks: object[] }>, reviewNotes: object[] }}
 */
function buildDraftPresentation(input = {}) {
  const stage = plan.stageForDocumentType(input.documentType);
  const ctx = {
    stage,
    documentType: input.documentType,
    subtype: input.subtype || null,
    identity: input.identity || {},
    facts: input.verifiedFacts || {},
    title: input.title || "",
    sourcePdfUrl: input.sourcePdfUrl || null,
    noticeStatus: input.noticeStatus || NOTICE_STATUS_UNKNOWN,
    tables: Array.isArray(input.vacancyTables) ? input.vacancyTables : [],
    tableEvidence: [],
    extraRows: input.extraRows || [],
    withheld: Array.isArray(input.withheld) ? input.withheld : [],
    notes: [],
    noteKeys: new Set()
  };
  const layout = input.layout && Array.isArray(input.layout.sections) ? input.layout : null;
  let sections = [];
  if (layout) sections = layoutSections(ctx, layout);
  else {
    for (const key of plan.sectionOrder(stage)) {
      const title = plan.SECTION_TITLES[key];
      const blocks = blocksFor(ctx, key);
      if (blocks.length) sections.push({ key, title, placeholder: false, blocks });
      else if (plan.sectionRequired(stage, key)) sections.push({ key, title, placeholder: true, blocks: placeholderBlocks(ctx, key, title) });
    }
  }
  withheldNotes(ctx);
  return {
    version: plan.PRESENTATION_VERSION,
    stage,
    stageLabel: plan.stageTemplate(stage).label,
    documentType: input.documentType || null,
    recruitmentTitle: stage === "NEW_RECRUITMENT" ? recruitmentTitleOf(ctx) : null,
    ...(layout ? { layout: { ref: layout.ref || null, versionNo: layout.versionNo ?? null, sha: layout.sha || null, stage: layout.stage || null } } : {}),
    sections,
    reviewNotes: ctx.notes
  };
}

module.exports = {
  buildDraftPresentation
};
