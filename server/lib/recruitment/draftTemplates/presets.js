"use strict";

/**
 * Built-in draft template per stage. They are starting points: an administrator customizes one
 * (a saved copy with versions) in /admin/draft-templates; the built-in itself never changes at
 * runtime. Row labels are the specific lifecycle labels of dateFactLabels.js ("Admit Card Date",
 * "Answer Key Date"), so stage dates never collapse into one ambiguous "Release Date" row.
 */

const { STAGES, validateDefinition, definitionSha, STAGE_LABELS } = require("./definition");

const BUILTIN_VERSION = "ssi-draft-templates-2026.10.1";

function s(id, title, type, extra = {}) {
  const { children, pairs, ...rest } = extra;
  return {
    id,
    title,
    type,
    enabled: true,
    optional: false,
    binding: null,
    hint: "",
    rows: [],
    columns: [],
    ordered: false,
    ...rest,
    pairs: Array.isArray(pairs) ? pairs : [],
    children: children || []
  };
}

const information = (hint) =>
  s("information", "Information", "paragraph", {
    binding: "short_information",
    hint: hint || "Who released what, for which recruitment — only what the official notice states."
  });

const officialWebsite = "Official Website";

const PRESETS = Object.freeze({
  [STAGES.NEW_VACANCY]: [
    information(),
    s("important_dates", "Important Dates", "key_value", {
      binding: "important_dates",
      rows: ["Notification Date", "Online Apply Start Date", "Online Apply Last Date", "Last Date For Fee Payment", "Correction Window", "Exam Date"]
    }),
    s("application_fee", "Application Fee", "key_value", {
      binding: "application_fee",
      rows: ["General / OBC / EWS", "SC / ST", "Female", "Payment Mode"]
    }),
    s("age_limit", "Age Limit", "age_limit", {
      binding: "age_limit",
      rows: ["Minimum Age", "Maximum Age", "Age Limit As On", "Age Relaxation"]
    }),
    s("vacancy_details", "Vacancy Details", "table", {
      binding: "vacancy_details",
      columns: ["Post Name", "Total Post"]
    }),
    s("eligibility", "Eligibility", "list", { binding: "eligibility", hint: "Educational qualification and other eligibility, as printed in the notice." }),
    s("physical_tests", "Physical Tests", "subsections", {
      optional: true,
      hint: "Only when the notice has a physical standard / efficiency test.",
      children: [
        s("physical_standard", "Physical Standard Test (PST)", "table", { columns: ["Category", "Male", "Female"] }),
        s("physical_efficiency", "Physical Efficiency Test (PET)", "table", { columns: ["Event", "Male", "Female"] })
      ]
    }),
    s("selection_process", "Mode of Selection", "list", { binding: "selection_process", ordered: true }),
    s("how_to_apply", "How to Apply", "list", { binding: "how_to_apply", ordered: true }),
    s("important_links", "Important Links", "links", {
      binding: "important_links",
      rows: ["Apply Online", "Download Notification", officialWebsite]
    }),
    s("important_questions", "Important Questions", "faq", {
      binding: "faq",
      optional: true,
      pairs: []
    }),
    s("short_information", "Short Information", "short_information", {
      binding: "summary",
      rows: ["Organization", "Post Name", "Advertisement No.", "Total Posts"]
    })
  ],
  [STAGES.EXAM_DATE]: [
    information(),
    s("important_dates", "Important Dates", "key_value", {
      binding: "important_dates",
      rows: ["Exam Date", "Exam City Details", "Admit Card Date"]
    }),
    s("exam_schedule", "Exam Schedule", "table", {
      optional: true,
      columns: ["Exam / Paper", "Date", "Shift / Time"]
    }),
    s("important_instructions", "Important Instructions", "list", { binding: "important_instructions" }),
    s("important_links", "Important Links", "links", {
      binding: "important_links",
      rows: ["Exam Date Notice", officialWebsite]
    })
  ],
  [STAGES.ADMIT_CARD]: [
    information(),
    s("important_dates", "Important Dates", "key_value", {
      binding: "important_dates",
      rows: ["Exam Date", "Admit Card Date", "Exam City Details"]
    }),
    s("admit_card", "Admit Card Details", "key_value", {
      binding: "admit_card",
      rows: ["Exam Shift / Time", "Admit Card Status"]
    }),
    s("important_instructions", "Important Instructions", "list", { binding: "important_instructions", hint: "How to download, documents to carry — as stated in the notice." }),
    s("important_links", "Important Links", "links", {
      binding: "important_links",
      rows: ["Download Admit Card", "Exam City Details", officialWebsite]
    })
  ],
  [STAGES.ANSWER_KEY]: [
    information(),
    s("important_dates", "Important Dates", "key_value", {
      binding: "important_dates",
      rows: ["Exam Date", "Answer Key Date", "Objection Start Date", "Objection Last Date"]
    }),
    s("answer_key", "Answer Key Details", "key_value", {
      binding: "answer_key",
      rows: ["Answer Key Type", "Objection Fee"]
    }),
    s("important_links", "Important Links", "links", {
      binding: "important_links",
      rows: ["Download Answer Key", "Raise Objection", officialWebsite]
    })
  ],
  [STAGES.RESULT]: [
    information(),
    s("important_dates", "Important Dates", "key_value", {
      binding: "important_dates",
      rows: ["Exam Date", "Answer Key Date", "Result Date"]
    }),
    s("result", "Result Details", "key_value", {
      binding: "result",
      rows: ["Result Type", "Cut Off", "Merit List"]
    }),
    s("important_instructions", "Next Step", "list", { binding: "important_instructions", optional: true }),
    s("important_links", "Important Links", "links", {
      binding: "important_links",
      rows: ["Download Result", "Score Card", "Cut Off", officialWebsite]
    })
  ],
  [STAGES.FINAL_RESULT]: [
    information(),
    s("important_dates", "Important Dates", "key_value", {
      binding: "important_dates",
      rows: ["Result Date", "Final Result Date"]
    }),
    s("result", "Final Result Details", "key_value", {
      binding: "result",
      rows: ["Selected Candidates", "Document Verification", "Joining"]
    }),
    s("important_links", "Important Links", "links", {
      binding: "important_links",
      rows: ["Final Result", "Merit List", officialWebsite]
    })
  ],
  [STAGES.CORRIGENDUM]: [
    information("What the corrigendum changes — only as stated in the notice."),
    s("important_dates", "Important Dates", "key_value", {
      binding: "important_dates",
      rows: ["Online Apply Start Date", "Online Apply Last Date", "Last Date For Fee Payment", "Correction Window"]
    }),
    s("corrigendum_details", "Corrigendum Details", "list", { binding: "important_instructions", hint: "Each change: old value → new value, with the page of the notice." }),
    s("important_links", "Important Links", "links", {
      binding: "important_links",
      rows: ["Corrigendum Notice", officialWebsite]
    })
  ]
});

function builtinDefinition(stage) {
  const sections = PRESETS[stage];
  if (!sections) return null;
  const checked = validateDefinition({ schemaVersion: 1, stage, sections: JSON.parse(JSON.stringify(sections)) });
  if (!checked.ok) throw new Error(`Built-in draft template ${stage} is invalid: ${checked.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
  return checked.value;
}

/** Built-in template in the same shape the service returns for saved templates. */
function builtinTemplate(stage) {
  const definition = builtinDefinition(stage);
  if (!definition) return null;
  return {
    ref: `builtin:${stage}`,
    id: null,
    builtin: true,
    name: `${STAGE_LABELS[stage]} (built-in)`,
    description: "Default layout shipped with the site. Customize it to change sections, order or labels.",
    stage,
    status: "builtin",
    active: false,
    versionId: null,
    versionNo: null,
    builtinVersion: BUILTIN_VERSION,
    sha: definitionSha(definition),
    definition
  };
}

function builtinTemplates() {
  return Object.values(STAGES).map(builtinTemplate);
}

module.exports = {
  BUILTIN_VERSION,
  PRESETS,
  builtinDefinition,
  builtinTemplate,
  builtinTemplates
};
