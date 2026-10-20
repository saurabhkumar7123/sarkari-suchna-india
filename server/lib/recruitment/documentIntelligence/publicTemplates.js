"use strict";

/**
 * Canonical, versioned public-page templates for Sarkari Suchna India.
 *
 *   NEW_RECRUITMENT_TEMPLATE   the full recruitment page (13 sections, fixed order)
 *   LIFECYCLE_TEMPLATES        one template per lifecycle stage (application update,
 *                              admit card, answer key, result, final result,
 *                              corrigendum, vacancy update, generic notices)
 *
 * A template is the single allowlist for what may reach a draft: AI call 2 asks only
 * for its fields, the pipeline drops anything else, grounding verifies every value
 * and draftRenderer renders sections in template order. Section titles are the
 * existing publisher titles (canonicalPublisherFormat) so normalization keeps them.
 *
 * Missing values stay null. A section is either hidden or shows the renderer's
 * NOT_EXTRACTED placeholder, as declared by `whenMissing`; nothing is ever filled with generic text.
 */

const { DOCUMENT_TYPES } = require("./documentClassifier");

const T = DOCUMENT_TYPES;

const TEMPLATE_VERSION = "ssi-public-template-2026.10.1";

const REQUIREMENT = Object.freeze({
  REQUIRED: "required",
  CONDITIONAL: "conditional",
  OPTIONAL: "optional"
});

const WHEN_MISSING = Object.freeze({
  /** Section is shown with a "not extracted automatically" placeholder and a review note (absence is never claimed). */
  SHOW_NOT_MENTIONED: "show_not_mentioned",
  /** Section is omitted entirely. */
  HIDE: "hide"
});

/** How a reviewer's edit survives later automated updates (shared by every field). */
const HUMAN_EDIT_POLICY = Object.freeze({
  editable: true,
  storage:
    "On human publish, canonicalFacts.buildCanonicalVerifiedFacts stores the published value with humanApproved=true " +
    "(humanEdited=true when it differs from the grounded value; source evidence is then kept only under sourceEvidence).",
  futureUpdates:
    "factDiff compares later documents against the human-approved value; a differing non-corrigendum value is a CONFLICT, " +
    "a corrigendum change is flagged requiresHumanApproval and only becomes canonical after a human publishes it."
});

/** Evidence every non-null automated value must carry. */
const EVIDENCE_RULE = Object.freeze({
  page: "page number of the official document where the value appears",
  evidence: "verbatim quote from that page containing the value",
  confidence: "high | medium | low",
  validationStatus: "verified (grounded) — rejected values never reach the draft"
});

function f(key, label, type, format, requirement, extra = {}) {
  return Object.freeze({
    key,
    label,
    type,
    format,
    requirement,
    evidence: extra.evidence || "page + verbatim evidence from the official document",
    validation: Object.freeze(extra.validation || []),
    prompt: extra.prompt || null,
    humanEditable: extra.humanEditable !== false,
    list: Boolean(extra.list)
  });
}

const R = REQUIREMENT;

/* ------------------------------------------------------------------ */
/* Step 1 — canonical New Recruitment template                         */
/* ------------------------------------------------------------------ */

const NEW_RECRUITMENT_SECTIONS = Object.freeze([
  Object.freeze({
    key: "recruitment_title",
    label: "Recruitment Title",
    renderAs: "page_title",
    sectionTitle: null,
    requirement: R.REQUIRED,
    whenMissing: WHEN_MISSING.HIDE,
    source: "Heading of the official notification (page 1). Never a file name, disclaimer or page header.",
    fields: [
      f("recruitment_title", "Recruitment Title", "text", "Organization + exam/post + year as written", R.REQUIRED, {
        validation: ["not_file_name", "grounded_text"],
        prompt: "the notification's own title/subject line (organization, exam or post, year) — never a page header, disclaimer or file name"
      })
    ]
  }),
  Object.freeze({
    key: "short_information",
    label: "Short Information",
    renderAs: "section",
    sectionTitle: "Short Information",
    requirement: R.REQUIRED,
    whenMissing: WHEN_MISSING.SHOW_NOT_MENTIONED,
    source: "Verified identity (organization, exam/post, labelled numbers) + labelled total vacancies.",
    fields: [
      f("organization", "Organization", "text", "registry display name", R.REQUIRED, { validation: ["organization_registry"], prompt: "recruiting organization as written" }),
      f("exam_name", "Exam / Post", "text", "as written", R.CONDITIONAL, { prompt: "examination name as written (exam notifications only)" }),
      f("advertisement_no", "Advertisement No.", "identifier", "as labelled, e.g. 'CEN No. 02/2026'", R.CONDITIONAL, {
        validation: ["explicitly_labelled_identifier", "not_date_page_tier_or_year"],
        prompt: "ONLY a value explicitly labelled Advertisement No./Advt. No./CEN No./विज्ञापन संख्या"
      }),
      f("notification_no", "Notification No.", "identifier", "as labelled", R.CONDITIONAL, {
        validation: ["explicitly_labelled_identifier", "not_date_page_tier_or_year"],
        prompt: "ONLY a value explicitly labelled Notification No./अधिसूचना संख्या"
      }),
      f("vacancy_count", "Total Posts", "number", "integer as printed", R.CONDITIONAL, {
        validation: ["number_in_evidence", "labelled_total_not_category_row"],
        prompt: "explicitly labelled TOTAL number of posts/vacancies; never a category row and never a sum you computed"
      })
    ]
  }),
  Object.freeze({
    key: "important_dates",
    label: "Important Dates",
    renderAs: "section",
    sectionTitle: "Important Dates",
    requirement: R.REQUIRED,
    whenMissing: WHEN_MISSING.SHOW_NOT_MENTIONED,
    source: "Schedule table / labelled date lines of the notification.",
    fields: [
      f("notification_date", "Notification Date", "date", "as printed (DD/MM/YYYY etc.)", R.OPTIONAL, {
        validation: ["date_in_evidence", "plausible_date"],
        prompt: "date the notification was published (labelled date of publication/notification)"
      }),
      f("application_start_date", "Application Start Date", "date", "as printed", R.CONDITIONAL, {
        validation: ["date_in_evidence", "plausible_date", "start_before_last_date"],
        prompt: "first date for submitting online applications"
      }),
      f("application_last_date", "Last Date to Apply", "date", "as printed", R.REQUIRED, {
        validation: ["date_in_evidence", "plausible_date", "before_exam_date"],
        prompt: "last date for submitting online applications (NOT the fee-payment or correction date)"
      }),
      f("fee_payment_last_date", "Last Date for Fee Payment", "date", "as printed", R.OPTIONAL, {
        validation: ["date_in_evidence", "plausible_date"],
        prompt: "last date for online fee payment, only when separately labelled"
      }),
      f("correction_window", "Application Correction Window", "date_range", "'A to B' as printed", R.OPTIONAL, {
        validation: ["date_in_evidence", "plausible_date"],
        prompt: "window for correcting/editing the application form"
      }),
      f("exam_date", "Exam Date", "date", "as printed (keep 'tentative' wording in evidence)", R.OPTIONAL, {
        validation: ["date_in_evidence", "plausible_date"],
        prompt: "examination date or schedule (NOT an admit-card, answer-key or result date)"
      }),
      f("important_dates", "Other labelled dates", "date", "list of { label, value }", R.OPTIONAL, {
        list: true,
        validation: ["date_in_evidence", "schedule_label_not_reference", "no_duplicate_dates"],
        prompt: "other schedule rows with their exact label (no reference dates such as 'O.M. dated')"
      })
    ]
  }),
  Object.freeze({
    key: "application_fee",
    label: "Application Fee",
    renderAs: "section",
    sectionTitle: "Application Fee",
    requirement: R.REQUIRED,
    whenMissing: WHEN_MISSING.SHOW_NOT_MENTIONED,
    source: "Fee paragraph / fee table.",
    fields: [
      f("application_fee", "Application Fee", "money", "amount as printed, e.g. 'Rs. 100/-'", R.CONDITIONAL, {
        validation: ["amount_in_evidence"],
        prompt: "the fee when one amount applies to everyone who pays"
      }),
      f("category_fee", "Category-wise Fee", "money", "list of { label: category, value: amount or 'Exempted' }", R.CONDITIONAL, {
        list: true,
        validation: ["amount_in_evidence", "category_label_kept"],
        prompt: "one row per category with its own amount or exemption/concession"
      }),
      f("fee_payment_mode", "Payment Mode", "text", "as written", R.OPTIONAL, { prompt: "payment modes accepted (online/BHIM UPI/net banking …)" })
    ]
  }),
  Object.freeze({
    key: "age_limit",
    label: "Age Limit",
    renderAs: "section",
    sectionTitle: "Age Limit",
    requirement: R.REQUIRED,
    whenMissing: WHEN_MISSING.SHOW_NOT_MENTIONED,
    source: "Age-limit paragraph / table.",
    fields: [
      f("age_minimum", "Minimum Age", "age", "number of years as printed", R.CONDITIONAL, { validation: ["number_in_evidence"], prompt: "minimum age in years" }),
      f("age_maximum", "Maximum Age", "age", "number of years as printed", R.CONDITIONAL, { validation: ["number_in_evidence"], prompt: "maximum age in years" }),
      f("age_as_on_date", "Age As On", "date", "as printed", R.OPTIONAL, { validation: ["date_in_evidence"], prompt: "reference date for calculating age ('as on …')" }),
      f("age_relaxation", "Age Relaxation", "text", "as written", R.OPTIONAL, { validation: ["numbers_in_evidence"], prompt: "age relaxation rules as written" })
    ]
  }),
  Object.freeze({
    key: "vacancy_details",
    label: "Vacancy Details",
    renderAs: "section",
    sectionTitle: "Vacancy Details",
    requirement: R.REQUIRED,
    whenMissing: WHEN_MISSING.SHOW_NOT_MENTIONED,
    source: "Vacancy table (total row + post-wise + category-wise rows).",
    fields: [
      f("vacancy_count", "Total Posts", "number", "integer as printed", R.CONDITIONAL, { validation: ["labelled_total_not_category_row"] }),
      f("posts", "Post-wise Vacancies", "number", "list of { label: post name, value: count }", R.OPTIONAL, {
        list: true,
        validation: ["number_in_evidence"],
        prompt: "one row per post with its vacancy count"
      }),
      f("category_vacancy", "Category-wise Vacancies", "number", "list of { label: category, value: count }", R.OPTIONAL, {
        list: true,
        validation: ["number_in_evidence", "never_summed_into_total"],
        prompt: "one row per category (UR/OBC/SC/ST/EWS …); never summed into vacancy_count"
      })
    ]
  }),
  Object.freeze({
    key: "eligibility",
    label: "Eligibility / Educational Qualification",
    renderAs: "section",
    sectionTitle: "Eligibility",
    requirement: R.REQUIRED,
    whenMissing: WHEN_MISSING.SHOW_NOT_MENTIONED,
    source: "Educational qualification / eligibility paragraph or post-wise table.",
    fields: [
      f("educational_qualification", "Educational Qualification", "text", "as written", R.CONDITIONAL, { prompt: "essential educational qualification as written" }),
      f("eligibility", "Other Eligibility Conditions", "text", "as written", R.OPTIONAL, { prompt: "other eligibility conditions (nationality, physical, experience) as written" }),
      f("post_eligibility", "Post-wise Eligibility", "text", "list of { label: post, value: qualification }", R.OPTIONAL, {
        list: true,
        prompt: "qualification per post when it differs by post"
      })
    ]
  }),
  Object.freeze({
    key: "selection_process",
    label: "Selection Process",
    renderAs: "section",
    sectionTitle: "Selection Process",
    requirement: R.CONDITIONAL,
    whenMissing: WHEN_MISSING.SHOW_NOT_MENTIONED,
    source: "Scheme / mode of selection.",
    fields: [
      f("selection_process", "Selection Process", "text", "stages as written", R.CONDITIONAL, { prompt: "selection stages as written (CBT, PET, interview …)" }),
      f("exam_details", "Exam Pattern", "text", "as written", R.OPTIONAL, { prompt: "short exam pattern statement as written, if given" })
    ]
  }),
  Object.freeze({
    key: "salary",
    label: "Salary / Pay Scale",
    renderAs: "section",
    sectionTitle: "Salary",
    requirement: R.OPTIONAL,
    whenMissing: WHEN_MISSING.HIDE,
    source: "Pay level / pay scale statement.",
    fields: [f("salary", "Pay Scale", "text", "pay level / scale as written", R.OPTIONAL, { validation: ["numbers_in_evidence"], prompt: "pay level / pay scale as written" })]
  }),
  Object.freeze({
    key: "how_to_apply",
    label: "How to Apply",
    renderAs: "section",
    sectionTitle: "How To Apply",
    requirement: R.OPTIONAL,
    whenMissing: WHEN_MISSING.HIDE,
    source: "Application procedure paragraph of the notification.",
    fields: [
      f("how_to_apply", "How to Apply", "text", "procedure as written (max ~600 chars)", R.OPTIONAL, {
        validation: ["grounded_text", "no_generic_filler"],
        prompt: "the application procedure stated in the document (mode, portal) — not generic advice"
      })
    ]
  }),
  Object.freeze({
    key: "documents_required",
    label: "Documents Required",
    renderAs: "section",
    sectionTitle: "Documents Required",
    requirement: R.OPTIONAL,
    whenMissing: WHEN_MISSING.HIDE,
    source: "List of documents/certificates the notification requires.",
    fields: [
      f("documents_required", "Documents Required", "text", "list of { label: null, value: document }", R.OPTIONAL, {
        list: true,
        validation: ["grounded_text", "max_12_rows"],
        prompt: "documents/certificates the notification explicitly requires (upload or verification)"
      })
    ]
  }),
  Object.freeze({
    key: "important_links",
    label: "Important Links",
    renderAs: "section",
    sectionTitle: "Important Links",
    requirement: R.REQUIRED,
    whenMissing: WHEN_MISSING.HIDE,
    source: "Hyperlinks harvested from the PDF + the official PDF URL itself.",
    fields: [
      f("apply_online_url", "Apply Online", "url", "absolute URL", R.CONDITIONAL, {
        validation: ["url_harvested_or_official", "url_purpose_established"],
        prompt: "URL the source says is for applying/registration (an official homepage is NOT an apply URL)"
      }),
      f("notification_url", "Official Notification", "url", "absolute URL", R.OPTIONAL, { validation: ["url_harvested_or_official", "url_purpose_established"], prompt: "URL of the official notification PDF" }),
      f("official_website_url", "Official Website", "url", "absolute URL", R.OPTIONAL, { validation: ["url_harvested_or_official"], prompt: "official website of the organization" }),
      f("other_links", "Other Official Links", "url", "list of { label, value: URL }", R.OPTIONAL, { list: true, validation: ["url_harvested_or_official"] })
    ]
  }),
  Object.freeze({
    key: "faq",
    label: "Frequently Asked Questions",
    renderAs: "section",
    sectionTitle: "Important Questions",
    requirement: R.OPTIONAL,
    whenMissing: WHEN_MISSING.HIDE,
    source: "Generated deterministically from VERIFIED facts only — never by the AI model.",
    minAnswers: 3,
    fields: [f("faq", "FAQ", "derived", "Q:/A: pairs whose answers are verified values", R.OPTIONAL, { validation: ["answer_is_verified_fact"] })]
  })
]);

const NEW_RECRUITMENT_TEMPLATE = Object.freeze({
  key: "NEW_RECRUITMENT",
  version: TEMPLATE_VERSION,
  label: "New Recruitment",
  documentTypes: Object.freeze([T.NEW_RECRUITMENT]),
  schemaKey: "NEW_RECRUITMENT",
  createsRecruitment: true,
  canonicalFactUpdates: "initial_publish_after_human_approval",
  evidenceRule: EVIDENCE_RULE,
  humanEditPolicy: HUMAN_EDIT_POLICY,
  sections: NEW_RECRUITMENT_SECTIONS
});

/* ------------------------------------------------------------------ */
/* Step 2 — lifecycle-stage templates                                   */
/* ------------------------------------------------------------------ */

function sec(key, sectionTitle, requirement, whenMissing, fields) {
  return Object.freeze({ key, label: sectionTitle, renderAs: "section", sectionTitle, requirement, whenMissing, fields: Object.freeze(fields) });
}

const SHORT = (fields) => sec("short_information", "Short Information", R.REQUIRED, WHEN_MISSING.SHOW_NOT_MENTIONED, fields);
const LINKS = (fields) => sec("important_links", "Important Links", R.REQUIRED, WHEN_MISSING.HIDE, [...fields, "other_links"]);
const DATES = (fields, whenMissing = WHEN_MISSING.SHOW_NOT_MENTIONED) => sec("important_dates", "Important Dates", R.REQUIRED, whenMissing, [...fields, "important_dates"]);

function lifecycle(key, def) {
  return Object.freeze({
    key,
    version: TEMPLATE_VERSION,
    label: def.label,
    documentTypes: Object.freeze(def.documentTypes),
    schemaKey: def.schemaKey,
    createsRecruitment: false,
    canonicalFactUpdates: def.canonicalFactUpdates || "never_automatic",
    rules: Object.freeze(def.rules || []),
    evidenceRule: EVIDENCE_RULE,
    humanEditPolicy: HUMAN_EDIT_POLICY,
    sections: Object.freeze(def.sections)
  });
}

const DOWNSTREAM_RULES = [
  "Attaches to the existing recruitment only through a HIGH identity match; never creates a recruitment.",
  "Does not replace the recruitment page; unchanged canonical facts are preserved."
];

const LIFECYCLE_TEMPLATES = Object.freeze({
  NEW_RECRUITMENT: NEW_RECRUITMENT_TEMPLATE,
  APPLICATION_UPDATE: lifecycle("APPLICATION_UPDATE", {
    label: "Application Update",
    documentTypes: [T.APPLICATION_UPDATE],
    schemaKey: "APPLICATION_UPDATE",
    canonicalFactUpdates: "after_human_approval_only",
    rules: [
      ...DOWNSTREAM_RULES,
      "Each change carries old value (when stated) and new value with evidence.",
      "Changes to human-approved values are flagged requiresHumanApproval."
    ],
    sections: [
      SHORT(["update_title", "publication_date", "change_summary", "impact"]),
      DATES(["application_start_date", "application_last_date", "fee_payment_last_date", "correction_window"]),
      sec("important_instructions", "Important Instructions", R.REQUIRED, WHEN_MISSING.SHOW_NOT_MENTIONED, ["corrections"]),
      LINKS(["official_notice_url"])
    ]
  }),
  CORRIGENDUM: lifecycle("CORRIGENDUM", {
    label: "Corrigendum",
    documentTypes: [T.CORRIGENDUM],
    schemaKey: "CORRIGENDUM",
    canonicalFactUpdates: "after_human_approval_only",
    rules: [
      ...DOWNSTREAM_RULES,
      "Field-by-field old value → new value; affected sections listed.",
      "Never silently overwrites human-approved canonical facts — conflicts are marked for review."
    ],
    sections: [
      SHORT(["corrigendum_reference", "publication_date", "change_summary"]),
      DATES([], WHEN_MISSING.HIDE),
      // Each corrected value is rendered under the section of the field it changes (Vacancy Details, Application Fee, …).
      Object.freeze({ ...sec("affected_sections", null, R.CONDITIONAL, WHEN_MISSING.HIDE, ["corrections"]), label: "Affected Sections", renderAs: "affected_sections" }),
      sec("important_instructions", "Important Instructions", R.REQUIRED, WHEN_MISSING.SHOW_NOT_MENTIONED, ["corrections"]),
      LINKS(["official_notice_url"])
    ]
  }),
  ADMIT_CARD: lifecycle("ADMIT_CARD", {
    label: "Admit Card",
    documentTypes: [T.ADMIT_CARD, T.EXAM_NOTICE, T.CITY_INTIMATION],
    schemaKey: "ADMIT_CARD",
    rules: [...DOWNSTREAM_RULES, "Admit-card release date and exam date are separate fields; neither is inferred from the other."],
    sections: [
      SHORT([]),
      DATES(["release_date", "exam_date"]),
      sec("admit_card", "Admit Card Details", R.CONDITIONAL, WHEN_MISSING.HIDE, ["exam_shift_time", "city_intimation"]),
      sec("important_instructions", "Important Instructions", R.OPTIONAL, WHEN_MISSING.HIDE, ["key_instructions"]),
      LINKS(["admit_card_url", "official_notice_url"])
    ]
  }),
  ANSWER_KEY: lifecycle("ANSWER_KEY", {
    label: "Answer Key",
    documentTypes: [T.ANSWER_KEY, T.ANSWER_KEY_OBJECTION],
    schemaKey: "ANSWER_KEY",
    rules: [...DOWNSTREAM_RULES, "'Final Answer Key' is an answer key (type Final), never a final result."],
    sections: [
      SHORT([]),
      DATES(["release_date", "objection_start_date", "objection_last_date"]),
      sec("answer_key", "Answer Key Details", R.REQUIRED, WHEN_MISSING.SHOW_NOT_MENTIONED, ["answer_key_type", "objection_fee"]),
      LINKS(["answer_key_url", "objection_url", "official_notice_url"])
    ]
  }),
  RESULT: lifecycle("RESULT", {
    label: "Result",
    documentTypes: [T.RESULT, T.SCORECARD, T.CUTOFF, T.MERIT_LIST],
    schemaKey: "RESULT",
    rules: [...DOWNSTREAM_RULES, "Marks, cut-off, merit-list and score-card links only when present in the source."],
    sections: [
      SHORT([]),
      DATES(["result_date"]),
      sec("result", "Result Details", R.REQUIRED, WHEN_MISSING.SHOW_NOT_MENTIONED, ["result_type", "cutoff", "merit_list"]),
      sec("important_instructions", "Important Instructions", R.OPTIONAL, WHEN_MISSING.HIDE, ["next_step"]),
      LINKS(["result_url", "scorecard_url", "cutoff_url", "merit_list_url"])
    ]
  }),
  FINAL_RESULT: lifecycle("FINAL_RESULT", {
    label: "Final Result",
    documentTypes: [T.FINAL_RESULT, T.DOCUMENT_VERIFICATION, T.JOINING],
    schemaKey: "FINAL_RESULT",
    rules: [...DOWNSTREAM_RULES, "A final answer key is never a final result."],
    sections: [
      SHORT([]),
      DATES(["final_result_date"]),
      sec("result", "Result Details", R.REQUIRED, WHEN_MISSING.SHOW_NOT_MENTIONED, ["merit_list", "selected_candidates", "cutoff", "document_verification", "joining"]),
      sec("important_instructions", "Important Instructions", R.OPTIONAL, WHEN_MISSING.HIDE, ["next_step"]),
      LINKS(["final_result_url", "merit_list_url"])
    ]
  }),
  VACANCY_UPDATE: lifecycle("VACANCY_UPDATE", {
    label: "Vacancy Update",
    documentTypes: [T.VACANCY_UPDATE],
    schemaKey: "VACANCY_UPDATE",
    canonicalFactUpdates: "after_human_approval_only",
    rules: DOWNSTREAM_RULES,
    sections: [
      SHORT([]),
      sec("vacancy_details", "Vacancy Details", R.REQUIRED, WHEN_MISSING.SHOW_NOT_MENTIONED, ["vacancy_as_on_date", "vacancy_count", "post_vacancy", "category_vacancy"]),
      DATES([], WHEN_MISSING.HIDE),
      LINKS(["official_notice_url"])
    ]
  }),
  GENERIC_UPDATE: lifecycle("GENERIC_UPDATE", {
    label: "Notice (syllabus / important notice / other)",
    documentTypes: [T.SYLLABUS, T.IMPORTANT_NOTICE, T.OTHER_RECRUITMENT_UPDATE],
    schemaKey: "GENERIC_UPDATE",
    rules: [...DOWNSTREAM_RULES, "Never forced into the recruitment template."],
    sections: [
      SHORT([]),
      sec("important_instructions", "Important Instructions", R.OPTIONAL, WHEN_MISSING.HIDE, ["notice_subject", "key_points"]),
      DATES([], WHEN_MISSING.HIDE),
      LINKS(["official_notice_url"])
    ]
  })
});

/** Document types that never get a template (no stage facts, no recruitment). */
const NO_TEMPLATE_TYPES = Object.freeze(new Set([T.IRRELEVANT, T.UNKNOWN]));

const TEMPLATE_BY_TYPE = Object.freeze(
  Object.fromEntries(
    Object.values(LIFECYCLE_TEMPLATES).flatMap((tpl) => tpl.documentTypes.map((type) => [type, tpl.key]))
  )
);

/** @returns {object|null} the template for a document type (null for IRRELEVANT / UNKNOWN). */
function templateForDocumentType(documentType) {
  if (NO_TEMPLATE_TYPES.has(documentType)) return null;
  const key = TEMPLATE_BY_TYPE[documentType];
  return key ? LIFECYCLE_TEMPLATES[key] : null;
}

/** Ordered field keys of a template (sections in order, fields in order, unique). */
function templateFieldKeys(template) {
  if (!template) return [];
  const out = [];
  for (const s of template.sections) {
    for (const field of s.fields) {
      const key = typeof field === "string" ? field : field.key;
      if (key === "faq" || out.includes(key)) continue;
      out.push(key);
    }
  }
  return out;
}

/** Fields that are labelled lists ({ label, value, page, evidence, confidence }[]). */
const LIST_FIELDS = Object.freeze(
  new Set([
    "important_dates",
    "other_links",
    "posts",
    "category_vacancy",
    "category_fee",
    "post_eligibility",
    "documents_required",
    "key_instructions",
    "post_vacancy",
    "key_points"
  ])
);

/** AI call-2 schema field split for a template: { scalar, lists, corrections }. */
function templateSchemaFields(template) {
  const keys = templateFieldKeys(template);
  const def = {
    scalar: keys.filter((k) => k !== "corrections" && !LIST_FIELDS.has(k)),
    lists: keys.filter((k) => LIST_FIELDS.has(k))
  };
  if (keys.includes("corrections")) def.corrections = true;
  return def;
}

/** Field descriptor (label / prompt) for any template field. */
const FIELD_GUIDE = Object.freeze({
  ...Object.fromEntries(NEW_RECRUITMENT_SECTIONS.flatMap((s) => s.fields.filter((x) => x.prompt).map((x) => [x.key, x.prompt]))),
  update_title: "title/subject of this update notice as written",
  publication_date: "date this notice/corrigendum was published (labelled), not an earlier referenced notice date",
  change_summary: "one-sentence statement of what this notice changes, copied from the notice",
  impact: "effect on the existing recruitment as stated in the notice (e.g. 'all other conditions remain unchanged')",
  corrigendum_reference: "the notice number/reference of THIS corrigendum as labelled",
  release_date: "date the admit card / answer key is released (only when stated as such)",
  exam_shift_time: "exam shift/reporting time as written",
  city_intimation: "exam-city intimation statement as written",
  key_instructions: "at most 5 essential candidate instructions specific to this notice (not standard boilerplate)",
  admit_card_url: "URL the source says is for downloading the admit card",
  official_notice_url: "URL of this official notice",
  answer_key_type: "Provisional / Tentative / Final / Revised exactly as the notice calls it",
  objection_start_date: "first date to raise objections",
  objection_last_date: "last date to raise objections",
  objection_fee: "fee per question/objection as printed",
  answer_key_url: "URL the source says is for viewing/downloading the answer key",
  objection_url: "URL the source says is for raising objections",
  result_date: "date the result was declared/published",
  result_type: "result type as written (e.g. Tier-I result, qualified list)",
  result_url: "URL the source says is for the result",
  scorecard_url: "URL for marks / score card",
  cutoff: "cut-off marks as written (category labels kept)",
  cutoff_url: "URL for cut-off marks",
  merit_list: "merit/select list statement as written",
  merit_list_url: "URL for merit/select list",
  next_step: "next stage for candidates only when the notice states it",
  final_result_date: "date the final result was declared",
  final_result_url: "URL the source says is for the final result",
  selected_candidates: "number/statement of selected candidates as written",
  document_verification: "document verification instructions/schedule as written",
  joining: "joining instructions as written",
  vacancy_as_on_date: "date the vacancy position is 'as on'",
  post_vacancy: "one row per post with its vacancy count",
  notice_subject: "subject of the notice as written",
  key_points: "at most 5 key points specific to this notice"
});

/* ------------------------------------------------------------------ */
/* FAQ — derived from verified facts only                              */
/* ------------------------------------------------------------------ */

function verifiedValue(fact) {
  return fact && fact.verified !== false && fact.value != null && String(fact.value).trim() ? String(fact.value).trim() : null;
}

/**
 * Questions answerable from verified facts. Each answer is a verified value
 * verbatim; no question is produced for a missing value.
 * @returns {Array<{ question: string, answer: string, fields: string[] }>}
 */
function buildVerifiedFaq(facts = {}, subject = "this recruitment") {
  const out = [];
  const v = (k) => verifiedValue(facts[k]);
  if (v("application_start_date")) out.push({ question: `When does the online application for ${subject} start?`, answer: v("application_start_date"), fields: ["application_start_date"] });
  if (v("application_last_date")) out.push({ question: `What is the last date to apply for ${subject}?`, answer: v("application_last_date"), fields: ["application_last_date"] });
  if (v("vacancy_count")) out.push({ question: `How many posts are notified in ${subject}?`, answer: `${v("vacancy_count")} posts`, fields: ["vacancy_count"] });
  if (v("age_minimum") || v("age_maximum")) {
    const parts = [];
    if (v("age_minimum")) parts.push(`Minimum ${v("age_minimum")}`);
    if (v("age_maximum")) parts.push(`Maximum ${v("age_maximum")}`);
    const asOn = v("age_as_on_date") ? ` (as on ${v("age_as_on_date")})` : "";
    out.push({ question: `What is the age limit for ${subject}?`, answer: `${parts.join(", ")}${asOn}`, fields: ["age_minimum", "age_maximum", "age_as_on_date"].filter((k) => v(k)) });
  }
  if (v("application_fee")) out.push({ question: `What is the application fee for ${subject}?`, answer: v("application_fee"), fields: ["application_fee"] });
  if (v("exam_date")) out.push({ question: `When is the exam for ${subject}?`, answer: v("exam_date"), fields: ["exam_date"] });
  return out;
}

module.exports = {
  TEMPLATE_VERSION,
  REQUIREMENT,
  WHEN_MISSING,
  HUMAN_EDIT_POLICY,
  EVIDENCE_RULE,
  NEW_RECRUITMENT_TEMPLATE,
  LIFECYCLE_TEMPLATES,
  NO_TEMPLATE_TYPES,
  FIELD_GUIDE,
  LIST_FIELDS,
  templateForDocumentType,
  templateFieldKeys,
  templateSchemaFields,
  buildVerifiedFaq
};
