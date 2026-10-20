"use strict";

/**
 * Universal base field registry for the Template Builder.
 *
 * Built from the canonical public templates (documentIntelligence/publicTemplates) so a
 * template field and a pipeline fact share one key, plus the identity / stage fields the
 * pipeline produces outside the stage schema. Values are stored as JSON in template
 * definitions — no database column per field.
 *
 *   source "facts"     grounded stage facts (analysis.facts.verified[key])
 *   source "identity"  document identity (analysis.identity[key])
 *   source "document"  document-level facts (classification, source URL)
 *   source "table"     validated vacancy tables (prepass.signals.vacancy_tables)
 */

const {
  LIFECYCLE_TEMPLATES,
  LIST_FIELDS,
  FIELD_GUIDE,
  REQUIREMENT
} = require("../documentIntelligence/publicTemplates");

const FIELD_TYPES = Object.freeze([
  "text",
  "date",
  "date_range",
  "number",
  "money",
  "age",
  "year",
  "url",
  "identifier",
  "list",
  "table"
]);

const FIELD_SOURCES = Object.freeze(["facts", "identity", "document", "table", "manual"]);

/** Document families = lifecycle template keys; each covers one or more classifier types. */
const DOCUMENT_FAMILIES = Object.freeze(
  Object.values(LIFECYCLE_TEMPLATES).map((t) =>
    Object.freeze({
      key: t.key,
      label: t.label,
      documentTypes: t.documentTypes,
      version: t.version
    })
  )
);

const FAMILY_BY_DOCUMENT_TYPE = Object.freeze(
  Object.fromEntries(DOCUMENT_FAMILIES.flatMap((f) => f.documentTypes.map((type) => [type, f.key])))
);

function familyForDocumentType(documentType) {
  return FAMILY_BY_DOCUMENT_TYPE[documentType] || null;
}

/** publicTemplates format → builder type. */
function typeFromPublicField(field) {
  if (field.list || LIST_FIELDS.has(field.key)) return "list";
  if (field.type === "date_range") return "date_range";
  if (["date", "number", "money", "age", "url", "identifier"].includes(field.type))
    return field.type;
  return "text";
}

/** Default English + Hindi label aliases for deterministic label matching. */
const DEFAULT_ALIASES = Object.freeze({
  organization: [
    "Name of Organisation",
    "Name of the Organisation",
    "Name of Organization",
    "Recruiting Organisation",
    "Name of Department",
    "विभाग का नाम"
  ],
  recruitment_title: [],
  exam_name: ["Name of Examination", "Name of the Examination", "परीक्षा का नाम"],
  post_name: ["Name of Post", "Name of the Post", "Post Name", "पद का नाम"],
  advertisement_no: [
    "Advertisement No",
    "Advt. No",
    "Advt No",
    "CEN No",
    "विज्ञापन संख्या",
    "विज्ञापन सं"
  ],
  notification_no: ["Notification No", "Notice No", "अधिसूचना संख्या"],
  recruitment_year: ["Recruitment Year"],
  notification_date: [
    "Date of publication of notification",
    "Date of Notification",
    "Notification Date",
    "अधिसूचना की तिथि"
  ],
  application_start_date: [
    "Online application start date",
    "Opening date of online application",
    "Starting date for online application",
    "Application Start Date",
    "आवेदन प्रारंभ तिथि",
    "ऑनलाइन आवेदन प्रारंभ"
  ],
  application_last_date: [
    "Last date for receipt of online applications",
    "Last date of online application",
    "Closing date",
    "Last Date to Apply",
    "आवेदन की अंतिम तिथि",
    "ऑनलाइन आवेदन की अंतिम तिथि"
  ],
  fee_payment_last_date: [
    "Last date for making online fee payment",
    "Last date for fee payment",
    "शुल्क भुगतान की अंतिम तिथि"
  ],
  correction_window: [
    "Window for Application Form Correction",
    "Correction window",
    "Correction in application",
    "संशोधन"
  ],
  exam_date: [
    "Date of Computer Based Examination",
    "Date of Examination",
    "Exam Date",
    "परीक्षा की तिथि"
  ],
  release_date: ["Admit Card release", "Date of release", "Admit Card Date", "प्रवेश पत्र"],
  result_date: ["Result Date", "Date of declaration of result", "परिणाम की तिथि"],
  final_result_date: ["Final Result Date", "Date of final result"],
  answer_key_release_date: ["Answer Key Date", "Release of answer key", "उत्तर कुंजी"],
  vacancy_count: [
    "Total vacancies",
    "Total Posts",
    "Total No. of Posts",
    "कुल पद",
    "कुल रिक्तियां"
  ],
  application_fee: [
    "Application Fee",
    "Fee payable",
    "Examination Fee",
    "आवेदन शुल्क",
    "परीक्षा शुल्क"
  ],
  fee_payment_mode: ["Mode of payment", "Payment Mode", "भुगतान का माध्यम"],
  age_minimum: ["Minimum Age", "न्यूनतम आयु"],
  age_maximum: ["Maximum Age", "अधिकतम आयु"],
  age_as_on_date: ["Age as on", "Crucial date for age", "आयु की गणना"],
  age_relaxation: ["Age Relaxation", "Relaxation in upper age limit", "आयु में छूट"],
  educational_qualification: [
    "Educational Qualification",
    "Essential Qualification",
    "शैक्षिक योग्यता",
    "शैक्षणिक योग्यता"
  ],
  eligibility: ["Eligibility", "Experience", "Other eligibility", "अनुभव", "पात्रता"],
  selection_process: [
    "Selection Process",
    "Mode of Selection",
    "Scheme of Examination",
    "चयन प्रक्रिया"
  ],
  salary: ["Pay Scale", "Pay Level", "Salary", "वेतनमान"],
  apply_online_url: ["Apply Online", "Online Application", "Registration"],
  notification_url: ["Detailed Notification", "Official Notification", "Notification"],
  official_website_url: ["Official Website", "Website"]
});

/** Identity / document / stage fields the stage schemas do not carry. */
const EXTRA_FIELDS = Object.freeze([
  {
    key: "organization",
    label: "Department / Recruiting Organisation",
    type: "text",
    source: "identity",
    section: "identity"
  },
  {
    key: "recruitment_title",
    label: "Recruitment Title",
    type: "text",
    source: "identity",
    section: "identity"
  },
  {
    key: "exam_name",
    label: "Examination Name",
    type: "text",
    source: "identity",
    section: "identity"
  },
  { key: "post_name", label: "Post Name", type: "text", source: "identity", section: "identity" },
  {
    key: "advertisement_no",
    label: "Advertisement No.",
    type: "identifier",
    source: "identity",
    section: "identity"
  },
  {
    key: "notification_no",
    label: "Notification No.",
    type: "identifier",
    source: "identity",
    section: "identity"
  },
  {
    key: "recruitment_year",
    label: "Recruitment Year",
    type: "year",
    source: "identity",
    section: "identity"
  },
  {
    key: "official_source_url",
    label: "Official Source URL",
    type: "url",
    source: "document",
    section: "identity"
  },
  {
    key: "document_type",
    label: "Document Type",
    type: "text",
    source: "document",
    section: "stage"
  },
  {
    key: "vacancy_tables",
    label: "Vacancy Tables (post / category / force-wise)",
    type: "table",
    source: "table",
    section: "vacancy_details"
  }
]);

/** Keys sourced from identity even when a stage schema also lists them (identity is the stronger source). */
const IDENTITY_KEYS = Object.freeze(
  new Set(["organization", "recruitment_title", "exam_name", "post_name", "recruitment_year"])
);

function publicFieldEntries() {
  const out = new Map();
  for (const tpl of Object.values(LIFECYCLE_TEMPLATES)) {
    for (const section of tpl.sections) {
      for (const field of section.fields) {
        const def =
          typeof field === "string"
            ? { key: field, label: null, type: "text", requirement: REQUIREMENT.OPTIONAL }
            : field;
        if (def.key === "faq") continue;
        const prev = out.get(def.key);
        if (prev) {
          if (!prev.families.includes(tpl.key)) prev.families.push(tpl.key);
          continue;
        }
        out.set(def.key, {
          key: def.key,
          label: def.label || def.key.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()),
          type:
            typeof field === "string"
              ? LIST_FIELDS.has(def.key)
                ? "list"
                : guessTypeFromKey(def.key)
              : typeFromPublicField(def),
          source: "facts",
          section: section.key,
          families: [tpl.key],
          hint: FIELD_GUIDE[def.key] || def.prompt || null
        });
      }
    }
  }
  return out;
}

function guessTypeFromKey(key) {
  if (key === "corrections") return "list";
  if (/_url$/.test(key)) return "url";
  if (/_date$/.test(key)) return "date";
  if (/_window$/.test(key)) return "date_range";
  if (/_fee$/.test(key)) return "money";
  if (/_count$/.test(key)) return "number";
  if (/_reference$/.test(key)) return "identifier";
  return "text";
}

function buildRegistry() {
  const map = publicFieldEntries();
  for (const extra of EXTRA_FIELDS) {
    const prev = map.get(extra.key);
    map.set(extra.key, {
      ...(prev || { families: DOCUMENT_FAMILIES.map((f) => f.key), hint: null }),
      ...extra,
      families: prev ? prev.families : DOCUMENT_FAMILIES.map((f) => f.key)
    });
  }
  for (const key of IDENTITY_KEYS) {
    const entry = map.get(key);
    if (entry) entry.source = "identity";
  }
  for (const entry of map.values()) {
    entry.aliases = [...(DEFAULT_ALIASES[entry.key] || [])];
    if (entry.key === "vacancy_tables") entry.families = ["NEW_RECRUITMENT", "VACANCY_UPDATE"];
    Object.freeze(entry.aliases);
    Object.freeze(entry.families);
    Object.freeze(entry);
  }
  return Object.freeze(Object.fromEntries(map));
}

const FIELD_REGISTRY = buildRegistry();

/**
 * Default required fields per family. A shared `group` means "at least one of these".
 * Everything else in the family is optional by default.
 */
const DEFAULT_REQUIRED = Object.freeze({
  NEW_RECRUITMENT: [
    ["organization"],
    ["recruitment_title"],
    ["application_last_date"],
    ["vacancy_count", "posts", "category_vacancy", "vacancies"],
    ["application_fee", "category_fee", "fee"],
    ["age_minimum", "age_maximum", "age"],
    ["educational_qualification"]
  ],
  APPLICATION_UPDATE: [
    ["organization"],
    ["update_title"],
    ["change_summary", "application_last_date", "corrections", "change"]
  ],
  CORRIGENDUM: [["organization"], ["corrections"]],
  ADMIT_CARD: [["organization"], ["exam_date", "admit_card_url", "release_date", "stage"]],
  ANSWER_KEY: [
    ["organization"],
    ["answer_key_url", "release_date", "objection_last_date", "stage"]
  ],
  RESULT: [["organization"], ["result_url", "result_date", "stage"]],
  FINAL_RESULT: [["organization"], ["final_result_url", "final_result_date", "stage"]],
  VACANCY_UPDATE: [
    ["organization"],
    ["vacancy_count", "post_vacancy", "category_vacancy", "vacancies"]
  ],
  GENERIC_UPDATE: [["organization"], ["notice_subject", "key_points", "subject"]]
});

/** Parse a DEFAULT_REQUIRED entry: last element is the group name when the entry has > 1 field. */
function requiredSpec(family) {
  const out = new Map();
  for (const entry of DEFAULT_REQUIRED[family] || []) {
    if (entry.length === 1) {
      out.set(entry[0], null);
      continue;
    }
    const group = entry[entry.length - 1];
    for (const key of entry.slice(0, -1)) out.set(key, group);
  }
  return out;
}

/** Fields offered for a family, in template order, with default requirement settings. */
function defaultFieldsForFamily(family) {
  const tpl = LIFECYCLE_TEMPLATES[family];
  if (!tpl) return [];
  const req = requiredSpec(family);
  const keys = [
    "organization",
    "recruitment_title",
    "exam_name",
    "post_name",
    "advertisement_no",
    "notification_no",
    "recruitment_year",
    "document_type",
    "official_source_url"
  ];
  for (const section of tpl.sections) {
    for (const field of section.fields) {
      const key = typeof field === "string" ? field : field.key;
      if (key === "faq" || keys.includes(key)) continue;
      keys.push(key);
    }
  }
  if (FIELD_REGISTRY.vacancy_tables.families.includes(family)) keys.push("vacancy_tables");
  return keys
    .filter((key) => FIELD_REGISTRY[key])
    .map((key) => {
      const entry = FIELD_REGISTRY[key];
      return {
        key,
        label: entry.label,
        type: entry.type,
        source: entry.source,
        sourceKey: key,
        requirement: req.has(key) ? "required" : "optional",
        requiredGroup: req.get(key) || null,
        enabled: true,
        aliases: [...entry.aliases],
        hints: entry.hint || "",
        validation: {}
      };
    });
}

function registryEntry(key) {
  return FIELD_REGISTRY[key] || null;
}

module.exports = {
  FIELD_TYPES,
  FIELD_SOURCES,
  FIELD_REGISTRY,
  DOCUMENT_FAMILIES,
  FAMILY_BY_DOCUMENT_TYPE,
  DEFAULT_REQUIRED,
  familyForDocumentType,
  defaultFieldsForFamily,
  registryEntry,
  requiredSpec
};
