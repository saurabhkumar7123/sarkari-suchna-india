"use strict";

/**
 * Deterministic publisher-draft rendering from VERIFIED facts only.
 *
 * Output uses the site's publisher conventions:
 *   [Section: Title] blocks · "Label : value" date rows · "Label=https://…" link rows.
 * Sections depend on the document type (no NEW_RECRUITMENT sections forced
 * onto admit cards / results). Required-but-missing values render as
 * NOT_EXTRACTED and are listed in `reviewNotes`; unverified facts never reach the draft.
 */

const { DOCUMENT_TYPES } = require("./documentClassifier");
const { getOrganizationDisplayName } = require("./organizationRegistry");
const { findDates } = require("./dates");
const { NEW_RECRUITMENT_TEMPLATE, WHEN_MISSING, TEMPLATE_VERSION, templateForDocumentType, buildVerifiedFaq } = require("./publicTemplates");
const { NOTICE_STATUS, deadLinkStatement } = require("./noticeStatus");

const T = DOCUMENT_TYPES;
/** Legacy placeholder text; still recognised in stored drafts (canonicalFacts), no longer rendered. */
const NOT_MENTIONED = "Not mentioned in the source document";
// Extraction is positive-only: a missing value was not found, which does not prove the source omits it.
const NOT_EXTRACTED = "Not extracted automatically; check the official notification";

const DATE_LABELS = Object.freeze({
  notification_date: "Notification Date",
  application_start_date: "Application Start Date",
  application_last_date: "Last Date to Apply",
  fee_payment_last_date: "Last Date for Fee Payment",
  correction_window: "Application Correction Window",
  exam_date: "Exam Date",
  objection_start_date: "Objection Start Date",
  objection_last_date: "Objection Last Date",
  result_date: "Result Date",
  final_result_date: "Final Result Date"
});

const RELEASE_LABEL_BY_SCHEMA = Object.freeze({
  ADMIT_CARD: "Admit Card Release Date",
  ANSWER_KEY: "Answer Key Release Date"
});

const LINK_LABELS = Object.freeze({
  apply_online_url: "Apply Online",
  admit_card_url: "Download Admit Card",
  answer_key_url: "Answer Key",
  objection_url: "Raise Objection",
  result_url: "Result",
  scorecard_url: "Score Card",
  cutoff_url: "Cut Off",
  merit_list_url: "Merit List",
  final_result_url: "Final Result",
  notification_url: "Official Notification",
  official_notice_url: "Official Notice",
  official_website_url: "Official Website"
});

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

function val(f) {
  return f && f.verified !== false && f.value != null && String(f.value).trim() ? String(f.value).trim() : null;
}

function section(title, lines) {
  const body = (lines || []).filter((l) => l != null && String(l).trim() !== "");
  if (!body.length) return null;
  return `[Section: ${title}]\n${body.join("\n")}`;
}

function oneLine(text, max = 400) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Document subject for a sentence: no "Subject:" lead-in, no closing period, never cut inside a word. */
function subjectPhrase(subject, max = 240) {
  let s = oneLine(subject, 1000).replace(/^(?:subject|sub)\s*[:.-]\s*/iu, "").replace(/[\s.]+$/u, "");
  if (s.length > max) s = `${s.slice(0, max).replace(/\s+\S*$/u, "").replace(/[\s,;:–-]+$/u, "")} …`;
  return s;
}

// A file name ("SSC_CG_Constable_2026_Correction_Notice") is never a reader-facing subject.
const notFileName = (s) => (s && !/^[\w.-]+$/.test(s.trim()) ? s : null);

/** Recruitment title from verified document facts only (null → the reviewer sets the page title). */
function recruitmentTitleOf({ identity, facts }) {
  return notFileName(val(facts.recruitment_title)) || notFileName(val(identity.recruitment_title)) || null;
}

function examLabelOf({ identity, facts }) {
  const exam = (identity.exam_name && identity.exam_name.display) || val(facts.exam_name) || val(identity.exam_name);
  if (!exam) return null;
  const label = /\s/.test(exam) ? exam : exam.toUpperCase();
  const year = val(identity.recruitment_year);
  return year && !String(label).includes(String(year)) ? `${label} ${year}` : label;
}

/** Placeholder for a value extraction did not find; recorded so the reviewer sees every gap. */
function notExtracted(ctx, where) {
  if (!ctx.notes.some((n) => n.code === "NOT_EXTRACTED" && n.section === where)) {
    ctx.notes.push({
      code: "NOT_EXTRACTED",
      section: where,
      message: `${where}: no verified value was extracted automatically; the source may still contain it. Check the official notification before publishing.`
    });
  }
  return NOT_EXTRACTED;
}

const ADMIT_FAMILY = new Set([T.ADMIT_CARD, T.EXAM_NOTICE, T.CITY_INTIMATION]);
const ADMIT_TERM_RE = /admit cards?|admission certificates?|hall tickets?|call letters?|प्रवेश[- ]?पत्र/iu;
const RELEASE_CLAIM_RE = /\b(?:has|have)\s+(?:been\s+)?(?:released|issued|uploaded|published)\b|\b(?:is|are)\s+(?:now\s+)?(?:out|available|live)\b|जारी (?:कर )?(?:दिया|दिए|किया|किए)/iu;
/** Important Dates rows that state when the exam is held (the exam date in another wording). */
const EXAM_SCHEDULE_LABEL_RE = /\b(?:held|conducted|scheduled)\b|\bexam(?:ination)?\s+dates?\b|\bdates?\s+of\s+(?:the\s+)?exam(?:ination)?\b|परीक्षा\s*(?:की\s*)?(?:तिथि|तारीख|दिनांक)/iu;

function admitCardReleased(ctx) {
  return ctx.noticeStatus.admitCard.status === NOTICE_STATUS.RELEASED;
}

/** "has released …" only where the document is the thing released; admit cards need a release statement. */
function releaseSentence(ctx, who, phrase, about) {
  if (ctx.documentType === T.ADMIT_CARD) {
    return admitCardReleased(ctx) ? `${who} has released the admit card${about}.` : `${who} has published a notice${about}.`;
  }
  if (ctx.documentType === T.CITY_INTIMATION) return `${who} has published an exam city intimation notice${about}.`;
  return `${who} has released ${phrase}${about}.`;
}

function shortInformation(ctx, extraLines = []) {
  const { documentType, identity, facts, title } = ctx;
  const orgKey = val(identity.organization);
  const org = orgKey ? identity.organization.displayName || getOrganizationDisplayName(orgKey) || orgKey : null;
  const subject = notFileName(val(facts.recruitment_title)) || notFileName(val(identity.recruitment_title)) || notFileName(title) || null;
  const exam = (identity.exam_name && identity.exam_name.display) || val(facts.exam_name) || val(identity.exam_name);
  const year = val(identity.recruitment_year);
  const phrase = TYPE_PHRASE[documentType] || "an official notice";
  const lines = [];
  const who = org || "The recruiting organization";
  const examLabel = exam ? (/\s/.test(exam) ? exam : exam.toUpperCase()) : null;
  const about = subject
    ? ` for ${subjectPhrase(subject)}`
    : examLabel
      ? ` for ${oneLine(examLabel, 160)}${year && !String(examLabel).includes(String(year)) ? ` ${year}` : ""}`
      : "";
  lines.push(releaseSentence(ctx, who, phrase, about));
  const adv = val(facts.advertisement_no) || val(identity.advertisement_no);
  const notif = val(facts.notification_no) || val(identity.notification_no);
  if (adv) lines.push(`Advertisement No. : ${adv}`);
  if (notif && notif !== adv) lines.push(`Notification No. : ${notif}`);
  const vac = val(facts.vacancy_count) || (documentType === T.NEW_RECRUITMENT ? val(identity.vacancy_count) : null);
  if (vac) lines.push(`Total Posts : ${vac}`);
  lines.push(...extraLines);
  return section("Short Information", lines);
}

/** Age reference dates belong to Age Limit, not to the schedule. */
const NON_SCHEDULE_LABEL_RE = /\bage\b|आयु/iu;

function datesSection(ctx, schemaKey, facts, required) {
  const rows = [];
  const seen = new Set();
  const push = (label, value) => {
    if (!value) return;
    const key = `${label.toLowerCase()}|${value.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    rows.push(`${label} : ${value}`);
  };
  if (facts.release_date) push(RELEASE_LABEL_BY_SCHEMA[schemaKey] || "Release Date", val(facts.release_date));
  for (const [field, label] of Object.entries(DATE_LABELS)) push(label, val(facts[field]));
  const shown = new Set(rows.flatMap((r) => isoDates(r)));
  for (const item of facts.important_dates || []) {
    const v = val(item);
    if (!v) continue;
    if (item.label && NON_SCHEDULE_LABEL_RE.test(item.label)) continue;
    if (rows.some((r) => r.endsWith(` : ${v}`))) continue;
    // "01.12.2025 to 31.12.2025" repeats the start / last date rows already listed.
    const isos = isoDates(v);
    if (isos.length && isos.every((iso) => shown.has(iso))) continue;
    isos.forEach((iso) => shown.add(iso));
    // A label cut from mid-sentence ("examination city details from") starts lowercase.
    push(oneLine(item.label || "Date", 120).replace(/^[a-z]/, (c) => c.toUpperCase()), v);
  }
  if (!rows.length && required) rows.push(`Important Dates : ${notExtracted(ctx, "Important Dates")}`);
  return section("Important Dates", rows);
}

function linksSection(ctx) {
  const { facts, sourcePdfUrl } = ctx;
  const rows = [];
  const seen = new Set();
  const push = (label, url, item) => {
    if (!url || !/^https?:\/\//i.test(url)) return;
    const key = url.toLowerCase().replace(/^https?:\/\/(?:www\.)?/, "").replace(/\/+$/, "");
    if (seen.has(key)) return;
    seen.add(key);
    // The notice itself calls this link old / non-functional: never list it as a working page link.
    const dead = item ? deadLinkStatement(item) : null;
    if (dead) {
      ctx.notes.push({
        code: "OBSOLETE_LINK_EXCLUDED",
        field: label,
        page: dead.page,
        message: `${url} left out of Important Links: the notice describes it as old / not functional (page ${dead.page || "?"}: "${oneLine(dead.evidence, 200)}")`
      });
      return;
    }
    rows.push(`${label}=${url}`);
  };
  for (const [field, label] of Object.entries(LINK_LABELS)) push(label, val(facts[field]), facts[field]);
  // An unlabelled link is only kept when it is on the source document's own site
  // (regional-office / ministry links listed in a notification are not page links).
  const sourceHost = hostOf(sourcePdfUrl);
  for (const item of facts.other_links || []) {
    if (!item.label && sourceHost && hostOf(val(item)) !== sourceHost) continue;
    push(oneLine(item.label || "Official Link", 60), val(item), item);
  }
  if (sourcePdfUrl) push("Official Notice PDF", sourcePdfUrl, null);
  return section("Important Links", rows);
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function isoDates(text) {
  return findDates(String(text || "")).filter((d) => d.valid).map((d) => d.iso);
}

function listRows(items, fallbackLabel) {
  return (items || [])
    .map((i) => {
      const v = val(i);
      if (!v) return null;
      return i.label ? `${oneLine(i.label, 100)} : ${oneLine(v, 200)}` : `${fallbackLabel} : ${oneLine(v, 200)}`;
    })
    .filter(Boolean);
}

const MAX_LIST_ROWS = 12;
const MAX_INSTRUCTION_ROWS = 5;

/** Body lines per New Recruitment template section (empty → template `whenMissing` applies). */
const NEW_RECRUITMENT_SECTION_LINES = Object.freeze({
  application_fee(facts) {
    const fee = [];
    if (val(facts.application_fee)) fee.push(oneLine(val(facts.application_fee)));
    fee.push(...listRows(facts.category_fee, "Fee"));
    if (fee.length && val(facts.fee_payment_mode)) fee.push(`Payment Mode : ${oneLine(val(facts.fee_payment_mode), 300)}`);
    return fee;
  },
  age_limit(facts) {
    const age = [];
    if (val(facts.age_minimum)) age.push(`Minimum Age : ${val(facts.age_minimum)}`);
    if (val(facts.age_maximum)) age.push(`Maximum Age : ${val(facts.age_maximum)}`);
    if (age.length && val(facts.age_as_on_date)) age.push(`Age As On : ${val(facts.age_as_on_date)}`);
    if (val(facts.age_relaxation)) age.push(`Age Relaxation : ${oneLine(val(facts.age_relaxation), 800)}`);
    return age;
  },
  vacancy_details(facts) {
    // The total is shown only when the source labels it; category rows are never summed into it.
    const vacancy = [];
    if (val(facts.vacancy_count)) vacancy.push(`Total Posts : ${val(facts.vacancy_count)}`);
    vacancy.push(...listRows(facts.posts, "Post").slice(0, 40));
    vacancy.push(...listRows(facts.category_vacancy, "Category").slice(0, 20));
    return vacancy;
  },
  eligibility(facts) {
    const elig = [];
    if (val(facts.educational_qualification)) elig.push(oneLine(val(facts.educational_qualification), 800));
    if (val(facts.eligibility) && val(facts.eligibility) !== val(facts.educational_qualification)) {
      elig.push(oneLine(val(facts.eligibility), 800));
    }
    elig.push(...listRows(facts.post_eligibility, "Post").slice(0, MAX_LIST_ROWS));
    return elig;
  },
  selection_process(facts) {
    const selection = [];
    if (val(facts.selection_process)) selection.push(oneLine(val(facts.selection_process), 800));
    if (val(facts.exam_details)) selection.push(oneLine(val(facts.exam_details), 800));
    return selection;
  },
  salary(facts) {
    return val(facts.salary) ? [oneLine(val(facts.salary), 400)] : [];
  },
  how_to_apply(facts) {
    return val(facts.how_to_apply) ? [oneLine(val(facts.how_to_apply), 600)] : [];
  },
  documents_required(facts) {
    return (facts.documents_required || [])
      .map((d) => val(d))
      .filter(Boolean)
      .slice(0, MAX_LIST_ROWS)
      .map((d) => `- ${oneLine(d, 200)}`);
  }
});

/** Q:/A: rows built only from verified values; hidden below the template's minimum. */
function faqLines(ctx, minAnswers) {
  const faq = buildVerifiedFaq(ctx.facts, examLabelOf(ctx) || "this recruitment");
  if (faq.length < minAnswers) return [];
  return faq.flatMap((item) => [`Q: ${item.question}`, `A: ${item.answer}`]);
}

function renderNewRecruitment(ctx) {
  const { facts } = ctx;
  const blocks = [];
  for (const def of NEW_RECRUITMENT_TEMPLATE.sections) {
    if (def.renderAs !== "section") continue;
    if (def.key === "short_information") {
      blocks.push(shortInformation(ctx));
      continue;
    }
    if (def.key === "important_dates") {
      blocks.push(datesSection(ctx, "NEW_RECRUITMENT", facts, def.whenMissing === WHEN_MISSING.SHOW_NOT_MENTIONED));
      continue;
    }
    if (def.key === "important_links") {
      blocks.push(linksSection(ctx));
      continue;
    }
    const lines = def.key === "faq" ? faqLines(ctx, def.minAnswers) : NEW_RECRUITMENT_SECTION_LINES[def.key](facts);
    if (lines.length) blocks.push(section(def.sectionTitle, lines));
    else if (def.whenMissing === WHEN_MISSING.SHOW_NOT_MENTIONED) blocks.push(section(def.sectionTitle, [notExtracted(ctx, def.sectionTitle)]));
  }
  return blocks;
}

function instructionRows(items) {
  return (items || [])
    .map((i) => val(i))
    .filter(Boolean)
    .slice(0, MAX_INSTRUCTION_ROWS)
    .map((v) => oneLine(v, 300));
}

const quoteOf = (s) => `p${s.page || "?"}: "${oneLine(s.evidence, 200)}"`;

/**
 * Admit-card and exam-city status rows, worded only as the notice states them. A city
 * intimation is never presented as the admit card; unclear status → review note, no row.
 */
function releaseStatusRows(ctx) {
  const rows = [];
  const { admitCard, cityIntimation } = ctx.noticeStatus;
  if (admitCard.status === NOTICE_STATUS.RELEASED) rows.push("Admit Card Status : Released, as stated in the notice");
  else if (admitCard.status === NOTICE_STATUS.ANNOUNCED) rows.push("Admit Card Status : Not yet released; the notice says it will be available later");
  if (!val(ctx.facts.city_intimation)) {
    if (cityIntimation.status === NOTICE_STATUS.AVAILABLE) rows.push("Exam City Intimation : Available, as stated in the notice (this is not the admit card)");
    else if (cityIntimation.status === NOTICE_STATUS.AVAILABLE_FROM) rows.push(`Exam City Intimation : Available from ${cityIntimation.fromDate}, as stated in the notice (this is not the admit card)`);
    else if (cityIntimation.status === NOTICE_STATUS.ANNOUNCED) rows.push("Exam City Intimation : Not yet available; the notice says it will be available later");
  }
  if (ctx.documentType !== T.ADMIT_CARD) return rows;
  if (admitCard.status === NOTICE_STATUS.ANNOUNCED) {
    ctx.notes.push({ code: "ADMIT_CARD_NOT_RELEASED", page: admitCard.page, message: `The notice announces the admit card for a later date (${quoteOf(admitCard)}); the draft does not say it is released. Confirm the page stage before publishing.` });
  } else if (admitCard.status === NOTICE_STATUS.CONFLICTING) {
    ctx.notes.push({ code: "ADMIT_CARD_STATUS_CONFLICTING", page: admitCard.page, message: `The notice both states a release (${quoteOf(admitCard)}) and a later release (p${admitCard.otherPage || "?"}: "${oneLine(admitCard.otherEvidence, 200)}"); the draft makes no release claim. A human must decide.` });
  } else if (admitCard.status === NOTICE_STATUS.NOT_STATED) {
    ctx.notes.push({ code: "ADMIT_CARD_STATUS_UNKNOWN", page: null, message: "The notice text does not state that the admit card is released; the draft makes no release claim. Confirm the status before publishing." });
  }
  if (cityIntimation.status === NOTICE_STATUS.AVAILABLE || cityIntimation.status === NOTICE_STATUS.AVAILABLE_FROM) {
    if (admitCard.status !== NOTICE_STATUS.RELEASED) {
      ctx.notes.push({ code: "CITY_INTIMATION_NOT_ADMIT_CARD", page: cityIntimation.page, message: `This notice makes exam-city details available (${quoteOf(cityIntimation)}); a city intimation is not the admit card.` });
    }
  }
  return rows;
}

function renderAdmitCard(ctx) {
  const { facts } = ctx;
  const details = [];
  // The exam date is listed once, under Important Dates; it is never derived from the release date.
  if (!val(facts.exam_date)) {
    const schedule = (facts.important_dates || []).filter((d) => val(d) && d.label && EXAM_SCHEDULE_LABEL_RE.test(d.label));
    if (!schedule.length) details.push(`Exam Date : ${notExtracted(ctx, "Exam Date")}`);
    else {
      ctx.notes.push({
        code: "EXAM_DATE_FROM_SCHEDULE_ROWS",
        page: schedule[0].page || null,
        message: `No single exam date was extracted; the exam schedule appears under Important Dates (${schedule
          .map((d) => `p${d.page || "?"}: "${oneLine(d.label, 80)} ${val(d)}"`)
          .join("; ")}). Check which date applies to which exam before publishing.`
      });
    }
  }
  if (val(facts.exam_shift_time)) details.push(`Exam Shift / Time : ${oneLine(val(facts.exam_shift_time))}`);
  if (val(facts.city_intimation)) details.push(`City Intimation : ${oneLine(val(facts.city_intimation))}`);
  details.push(...releaseStatusRows(ctx));
  const instructions = instructionRows(facts.key_instructions);
  return [
    shortInformation(ctx),
    datesSection(ctx, "ADMIT_CARD", facts, true),
    section("Admit Card Details", details),
    instructions.length ? section("Important Instructions", instructions) : null,
    linksSection(ctx)
  ];
}

const ANSWER_KEY_TYPE_RE = /\b(final|provisional|tentative|revised)\b|अंतिम|अन्तिम|अनंतिम|संशोधित/iu;

function renderAnswerKey(ctx) {
  const { facts } = ctx;
  const details = [];
  const stated = val(facts.answer_key_type);
  const type = stated && ANSWER_KEY_TYPE_RE.test(stated) ? stated : ctx.subtype === "final" ? "Final" : stated;
  details.push(`Answer Key Type : ${type || notExtracted(ctx, "Answer Key Type")}`);
  if (val(facts.objection_start_date) || val(facts.objection_last_date)) {
    details.push(`Objection Window : ${val(facts.objection_start_date) || notExtracted(ctx, "Objection Start Date")} to ${val(facts.objection_last_date) || notExtracted(ctx, "Objection Last Date")}`);
  }
  if (val(facts.objection_fee)) details.push(`Objection Fee : ${oneLine(val(facts.objection_fee), 200)}`);
  return [
    shortInformation(ctx),
    datesSection(ctx, "ANSWER_KEY", facts, true),
    section("Answer Key Details", details),
    linksSection(ctx)
  ];
}

function renderResult(ctx, final) {
  const { facts } = ctx;
  const details = [];
  if (!final && val(facts.result_type)) details.push(`Result Type : ${oneLine(val(facts.result_type))}`);
  if (val(facts.cutoff)) details.push(`Cut Off : ${oneLine(val(facts.cutoff), 600)}`);
  if (val(facts.merit_list)) details.push(`Merit List : ${oneLine(val(facts.merit_list), 400)}`);
  if (final && val(facts.selected_candidates)) details.push(`Selected Candidates : ${oneLine(val(facts.selected_candidates), 400)}`);
  if (final && val(facts.document_verification)) details.push(`Document Verification : ${oneLine(val(facts.document_verification), 400)}`);
  if (final && val(facts.joining)) details.push(`Joining : ${oneLine(val(facts.joining), 400)}`);
  return [
    shortInformation(ctx),
    datesSection(ctx, final ? "FINAL_RESULT" : "RESULT", facts, true),
    section("Result Details", details.length ? details : [`Result Details : ${notExtracted(ctx, "Result Details")}`]),
    val(facts.next_step) ? section("Important Instructions", [`Next Step : ${oneLine(val(facts.next_step), 400)}`]) : null,
    linksSection(ctx)
  ];
}

const CORRECTION_SECTION = Object.freeze({
  vacancy_count: "Vacancy Details",
  category_vacancy: "Vacancy Details",
  posts: "Vacancy Details",
  application_fee: "Application Fee",
  category_fee: "Application Fee",
  educational_qualification: "Eligibility",
  eligibility: "Eligibility",
  age_minimum: "Age Limit",
  age_maximum: "Age Limit",
  age_relaxation: "Age Limit",
  application_start_date: "Important Dates",
  application_last_date: "Important Dates",
  fee_payment_last_date: "Important Dates",
  correction_window: "Important Dates",
  exam_date: "Important Dates",
  selection_process: "Selection Process",
  salary: "Salary",
  other: "Important Instructions"
});

/** Revised scalar dates an application update may state directly (not as old → new rows). */
const UPDATE_DATE_FIELDS = Object.freeze(["application_start_date", "application_last_date", "fee_payment_last_date", "correction_window"]);

function renderCorrigendum(ctx) {
  const { facts } = ctx;
  const bySection = new Map();
  const summary = [];
  const extra = [];
  if (val(facts.update_title)) extra.push(`Update : ${oneLine(val(facts.update_title), 200)}`);
  if (val(facts.corrigendum_reference)) extra.push(`Notice Reference : ${oneLine(val(facts.corrigendum_reference), 120)}`);
  if (val(facts.publication_date)) extra.push(`Notice Published On : ${val(facts.publication_date)}`);
  if (val(facts.change_summary)) extra.push(`What Changed : ${oneLine(val(facts.change_summary), 400)}`);
  if (val(facts.impact)) extra.push(`Impact on Recruitment : ${oneLine(val(facts.impact), 300)}`);
  const affected = [...new Set((facts.corrections || []).map((c) => CORRECTION_SECTION[c.field] || "Important Instructions"))];
  if (affected.length) extra.push(`Affected Sections : ${affected.join(", ")}`);
  for (const c of facts.corrections || []) {
    const title = CORRECTION_SECTION[c.field] || "Important Instructions";
    const label = oneLine(c.label || c.field.replace(/_/g, " "), 100);
    const row = title === "Important Dates" ? `${label} : ${c.new_value}` : `${label} : ${oneLine(c.new_value, 400)}`;
    if (!bySection.has(title)) bySection.set(title, []);
    bySection.get(title).push(row);
    summary.push(`${label}: ${c.old_value ? `${oneLine(c.old_value, 120)} → ` : ""}${oneLine(c.new_value, 160)} (page ${c.page})`);
  }
  const blocks = [shortInformation(ctx, extra)];
  const dates = datesSection(ctx, "CORRIGENDUM", { ...facts, important_dates: [...(facts.important_dates || [])] }, false);
  const corrDates = [...(bySection.get("Important Dates") || [])];
  for (const field of UPDATE_DATE_FIELDS) {
    const v = val(facts[field]);
    if (v && !corrDates.some((r) => r.endsWith(` : ${v}`))) corrDates.push(`Revised ${DATE_LABELS[field]} : ${v}`);
  }
  // A dated change filed under instructions ("Window for Online Application Form Correction") is also a revised date.
  for (const c of facts.corrections || []) {
    if ((CORRECTION_SECTION[c.field] || "Important Instructions") !== "Important Instructions" || !c.label || !isoDates(c.new_value).length) continue;
    const v = oneLine(c.new_value, 120);
    if (!corrDates.some((r) => r.endsWith(` : ${v}`))) corrDates.push(`Revised ${oneLine(c.label, 100)} : ${v}`);
  }
  if (corrDates.length) blocks.push(section("Important Dates", corrDates));
  else if (dates) blocks.push(dates);
  for (const [title, rows] of bySection.entries()) {
    if (title === "Important Dates" || title === "Important Instructions") continue;
    blocks.push(section(title, rows));
  }
  // Every correction is already listed as a "Changed —" line; do not repeat it as a bare row.
  const instructions = summary.length ? summary.map((s) => `Changed — ${s}`) : [`Changed details : ${notExtracted(ctx, "Changed details")}`];
  blocks.push(section("Important Instructions", instructions));
  blocks.push(linksSection(ctx));
  return blocks;
}

function renderVacancyUpdate(ctx) {
  const { facts } = ctx;
  const vacancy = [];
  if (val(facts.vacancy_as_on_date)) vacancy.push(`Vacancy Position As On : ${val(facts.vacancy_as_on_date)}`);
  if (val(facts.vacancy_count)) vacancy.push(`Total Vacancies : ${val(facts.vacancy_count)}`);
  vacancy.push(...listRows(facts.post_vacancy, "Post"));
  vacancy.push(...listRows(facts.category_vacancy, "Category"));
  // The "as on" date is already the first Vacancy Details row.
  const asOn = isoDates(val(facts.vacancy_as_on_date));
  const otherDates = (facts.important_dates || []).filter((d) => !asOn.length || !isoDates(val(d)).every((iso) => asOn.includes(iso)));
  return [
    shortInformation(ctx),
    section("Vacancy Details", vacancy.length ? vacancy : [notExtracted(ctx, "Vacancy Details")]),
    datesSection(ctx, "VACANCY_UPDATE", { ...facts, important_dates: otherDates }, false),
    linksSection(ctx)
  ];
}

function renderGeneric(ctx) {
  const { facts } = ctx;
  const points = [];
  if (val(facts.notice_subject)) points.push(oneLine(val(facts.notice_subject), 300));
  for (const p of facts.key_points || []) if (val(p)) points.push(oneLine(val(p), 300));
  return [
    shortInformation(ctx),
    points.length ? section("Important Instructions", points) : null,
    datesSection(ctx, "GENERIC_UPDATE", facts, false),
    linksSection(ctx)
  ];
}

const NOTICE_STATUS_UNKNOWN = Object.freeze({
  admitCard: { status: NOTICE_STATUS.NOT_STATED, page: null, evidence: null },
  cityIntimation: { status: NOTICE_STATUS.NOT_STATED, page: null, evidence: null, fromDate: null }
});

/**
 * @param {{ documentType: string, subtype?: string|null, identity: object, verifiedFacts: object, title?: string, sourcePdfUrl?: string|null, noticeStatus?: object }} input
 *   noticeStatus: detectNoticeStatus(pages); without it the admit-card status is "not stated".
 * @returns {{ text: string, sections: string[], reviewNotes: object[] }}
 */
function renderVerifiedDraft(input) {
  const ctx = {
    documentType: input.documentType,
    subtype: input.subtype || null,
    identity: input.identity || {},
    facts: input.verifiedFacts || {},
    title: input.title || "",
    sourcePdfUrl: input.sourcePdfUrl || null,
    noticeStatus: input.noticeStatus || NOTICE_STATUS_UNKNOWN,
    notes: []
  };
  let blocks;
  switch (input.documentType) {
    case T.NEW_RECRUITMENT:
      blocks = renderNewRecruitment(ctx);
      break;
    case T.ADMIT_CARD:
    case T.EXAM_NOTICE:
    case T.CITY_INTIMATION:
      blocks = renderAdmitCard(ctx);
      break;
    case T.ANSWER_KEY:
    case T.ANSWER_KEY_OBJECTION:
      blocks = renderAnswerKey(ctx);
      break;
    case T.RESULT:
    case T.SCORECARD:
    case T.CUTOFF:
    case T.MERIT_LIST:
      blocks = renderResult(ctx, false);
      break;
    case T.FINAL_RESULT:
    case T.DOCUMENT_VERIFICATION:
    case T.JOINING:
      blocks = renderResult(ctx, true);
      break;
    case T.CORRIGENDUM:
    case T.APPLICATION_UPDATE:
      blocks = renderCorrigendum(ctx);
      break;
    case T.VACANCY_UPDATE:
      blocks = renderVacancyUpdate(ctx);
      break;
    default:
      blocks = renderGeneric(ctx);
  }
  // Optional introduction: produced by the summary call and already checked to contain
  // no number / date / URL absent from the verified facts. That check does not cover
  // release claims, so an admit-card release the notice does not state is dropped here.
  const summary = input.summary && String(input.summary).trim() ? oneLine(input.summary, 600) : null;
  if (summary && ADMIT_FAMILY.has(ctx.documentType) && !admitCardReleased(ctx) && ADMIT_TERM_RE.test(summary) && RELEASE_CLAIM_RE.test(summary)) {
    ctx.notes.push({ code: "INTRODUCTION_RELEASE_CLAIM_DROPPED", message: `AI introduction left out: it says the admit card is released, which the notice does not state ("${oneLine(summary, 200)}")` });
  } else if (summary) {
    blocks.unshift(section("Introduction", [summary]));
  }
  const sections = blocks.filter(Boolean);
  const template = templateForDocumentType(input.documentType);
  return {
    text: `${sections.join("\n\n")}\n`,
    sections,
    recruitmentTitle: input.documentType === T.NEW_RECRUITMENT ? recruitmentTitleOf(ctx) : null,
    templateKey: template ? template.key : null,
    templateVersion: TEMPLATE_VERSION,
    reviewNotes: ctx.notes
  };
}

/** Section titles of a rendered draft, in order. */
function draftSectionTitles(text) {
  return [...String(text || "").matchAll(/\[Section:\s*([^\]]+)\]/g)].map((m) => m[1].trim());
}

module.exports = {
  NOT_MENTIONED,
  NOT_EXTRACTED,
  renderVerifiedDraft,
  draftSectionTitles
};
