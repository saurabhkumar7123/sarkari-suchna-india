"use strict";

/**
 * Drafts built from verified facts follow the stage's draft template (order, titles, enabled
 * sections) without inventing values; without a template the built-in order is unchanged.
 */

const dp = require("../server/lib/recruitment/draftPresentation");
const dt = require("../server/lib/recruitment/draftTemplates");
const { buildDynamicSections } = require("../generator/builders/sectionBuilder");

const env = (value, page = 1) => ({ value, page, evidence: `p${page}: ${value}`, confidence: "high", verified: true });
const FACTS = {
  application_start_date: env("01.11.2026"),
  application_last_date: env("30.11.2026"),
  exam_date: env("15.01.2027"),
  application_fee: env("Rs. 100"),
  age_minimum: env("18"),
  age_maximum: env("27"),
  vacancy_count: env("120"),
  advertisement_no: env("05/2026"),
  selection_process: env("Written Exam; Document Verification"),
  apply_online_url: env("https://example.gov.in/apply")
};
const IDENTITY = { organization: { value: "Example Board", displayName: "Example Board" } };

function build(layout, facts = FACTS) {
  const model = dp.buildDraftPresentation({ documentType: "NEW_RECRUITMENT", identity: IDENTITY, verifiedFacts: facts, ...(layout ? { layout } : {}) });
  return { model, text: dp.serializePresentation(model).text };
}

const layoutOf = (definition, name = "Test layout") => dt.presentationLayout({ ref: "builtin:X", name, versionNo: null, sha: "x", definition });

test("without a template the built-in order and titles are unchanged", () => {
  const { model } = build(null);
  expect(model.layout).toBeUndefined();
  expect(model.sections.map((s) => s.key)).toEqual(["short_information", "important_dates", "application_fee", "age_limit", "vacancy_details", "eligibility", "selection_process", "important_links", "faq"]);
});

test("New Vacancy template: configured order and titles, summary at the end, values only from facts", () => {
  const { model, text } = build(layoutOf(dt.builtinDefinition("NEW_VACANCY")));
  expect(model.sections.map((s) => s.title)).toEqual(["Information", "Important Dates", "Application Fee", "Age Limit", "Vacancy Details", "Eligibility", "Mode of Selection", "Important Links", "Short Information"]);
  expect(model.sections.find((s) => s.title === "Eligibility").placeholder).toBe(true);
  expect(model.reviewNotes.find((n) => n.code === "TEMPLATE_OMITS_SECTION")).toMatchObject({ section: "Important Questions" });
  const summary = model.sections.find((s) => s.title === "Short Information").blocks.flatMap((b) => b.rows || []);
  expect(summary.map((r) => [r.label, r.value])).toEqual([
    ["Organization", "Example Board"],
    ["Advertisement No.", "05/2026"],
    ["Total Posts", "120"]
  ]);
  // Advertisement no. is not repeated in the Information section when the summary carries it.
  expect(model.sections[0].blocks.flatMap((b) => b.rows || [])).toEqual([]);
  expect(text).toContain("[Section: Information]");
  expect(text).not.toMatch(/Post Name :/); // no exam / post fact → no invented row
  expect(buildDynamicSections(text)).toContain("Short Information");
});

test("a disabled section is left out and reported; nothing moves elsewhere", () => {
  const d = dt.builtinDefinition("NEW_VACANCY");
  d.sections.find((s) => s.id === "application_fee").enabled = false;
  const { model, text } = build(layoutOf(d, "No fee"));
  expect(model.sections.map((s) => s.key)).not.toContain("application_fee");
  expect(text).not.toContain("Rs. 100");
  expect(model.reviewNotes.find((n) => n.code === "TEMPLATE_OMITS_SECTION")).toMatchObject({ section: "Application Fee" });
});

test("a person-written section gets no automatic content, only a review note", () => {
  const d = dt.builtinDefinition("NEW_VACANCY");
  d.sections.splice(1, 0, { id: "notes", title: "Editor Notes", type: "paragraph", enabled: true, optional: false, binding: null, hint: "", rows: [], columns: [], ordered: false, children: [] });
  const { model, text } = build(layoutOf(d));
  expect(text).not.toContain("Editor Notes");
  expect(model.reviewNotes.find((n) => n.code === "TEMPLATE_SECTION_MANUAL")).toMatchObject({ section: "Editor Notes" });
  expect(model.reviewNotes.some((n) => n.section === "Physical Tests")).toBe(false); // optional → silent
});

test("custom titles are used for the same facts", () => {
  const d = dt.builtinDefinition("NEW_VACANCY");
  d.sections.find((s) => s.id === "important_dates").title = "Key Dates";
  const { text } = build(layoutOf(d));
  expect(text).toMatch(/\[Section: Key Dates\]\n[^[]*Online Apply Last Date : 30 November 2026/);
});

test("the layout is reported on the model for the draft record", () => {
  const { model } = build(layoutOf(dt.builtinDefinition("NEW_VACANCY")));
  expect(model.layout).toMatchObject({ ref: "builtin:X", stage: "NEW_VACANCY" });
});
