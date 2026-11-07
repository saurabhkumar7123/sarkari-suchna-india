"use strict";

/**
 * Draft template ↔ Generator draft text: ordering, stage additions, table safety, date facts.
 * Additive only — every original line survives; values are never filled in. Pure, no DB.
 */

const dt = require("../server/lib/recruitment/draftTemplates");
const { parseTextToEditorSections, compileEditorSectionsToText } = require("../server/utils/sectionEditorModel");

const NV = dt.builtinDefinition("NEW_VACANCY");
const lines = (text) =>
  String(text)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
const titles = (text) => dt.parseDraftSections(text).sections.map((s) => s.title);
const bodyOf = (text, title) => (dt.parseDraftSections(text).sections.find((s) => s.title === title) || {}).body;

const VACANCY_TABLE = ["---table---", "Post Name,UR,OBC,SC,ST,Total", "Clerk,10,5,3,2,20", "Typist,4,2,1,1,8", "Total,14,7,4,3,28", "---endtable---"].join("\n");

const CANONICAL = `[Section: Short Information]
SSC has released a recruitment notification.

[Section: Vacancy Details]
${VACANCY_TABLE}

[Section: Important Dates]
Online Apply Last Date : 30.11.2026
Exam Date : 15.01.2027
Answer Key Date : 01.02.2027

[Section: Helpline]
Phone : 011-0000000

[Section: Important Links]
Apply Online=https://ssc.gov.in/apply
`;

describe("new draft skeleton", () => {
  test("enabled, non-optional sections in template order with empty rows", () => {
    const text = dt.buildSkeletonText(NV);
    expect(titles(text)).toEqual(["Information", "Important Dates", "Application Fee", "Age Limit", "Vacancy Details", "Eligibility", "Mode of Selection", "How to Apply", "Important Links", "Short Information"]);
    expect(bodyOf(text, "Important Dates")).toContain("Online Apply Last Date :");
    expect(text).not.toMatch(/:\s*\S+\d/); // no values
    expect(titles(dt.buildSkeletonText(NV, { includeOptional: true }))).toContain("Physical Tests");
  });

  test("skeleton rows load in the Section Builder as row sections and round-trip", () => {
    const text = dt.buildSkeletonText(NV);
    const sections = parseTextToEditorSections(text);
    expect(sections.find((s) => s.name === "Important Dates").contentType).toBe("dates");
    expect(compileEditorSectionsToText(sections).trim()).toBe(text.trim());
  });
});

describe("order mode", () => {
  test("re-orders into the template, keeps every original line, keeps unknown sections at the end", () => {
    const { text, report } = dt.applyTemplateLayout(NV, CANONICAL, { mode: "order" });
    const order = titles(text);
    expect(order.indexOf("Important Dates")).toBeLessThan(order.indexOf("Vacancy Details"));
    expect(order.indexOf("Vacancy Details")).toBeLessThan(order.indexOf("Important Links"));
    expect(order[order.length - 1]).toBe("Helpline");
    for (const l of lines(CANONICAL)) expect(lines(text)).toContain(l);
    expect(report.kept).toEqual([{ title: "Helpline", reason: "not_in_template" }]);
    expect(report.optionalAvailable.map((o) => o.sectionId)).toEqual(["physical_tests"]);
  });

  test("tables keep every row and column", () => {
    const { text } = dt.applyTemplateLayout(NV, CANONICAL, { mode: "order" });
    expect(bodyOf(text, "Vacancy Details")).toBe(VACANCY_TABLE);
  });

  test("is idempotent", () => {
    const once = dt.applyTemplateLayout(NV, CANONICAL, { mode: "order" }).text;
    const twice = dt.applyTemplateLayout(NV, once, { mode: "order" });
    expect(twice.text).toBe(once);
    expect(twice.report.added).toEqual([]);
    expect(twice.report.addedRows).toEqual([]);
  });

  test("addRows=false adds no empty rows to existing sections", () => {
    const { text, report } = dt.applyTemplateLayout(NV, CANONICAL, { mode: "order", addRows: false });
    expect(report.addedRows).toEqual([]);
    expect(bodyOf(text, "Important Dates")).toBe(bodyOf(CANONICAL, "Important Dates"));
  });

  test("a section the template disables is kept with its text", () => {
    const d = JSON.parse(JSON.stringify(NV));
    d.sections.find((s) => s.id === "vacancy_details").enabled = false;
    const { text, report } = dt.applyTemplateLayout(d, CANONICAL, { mode: "order" });
    expect(bodyOf(text, "Vacancy Details")).toBe(VACANCY_TABLE);
    expect(report.kept).toContainEqual({ title: "Vacancy Details", reason: "disabled_in_template" });
  });

  test("an optional section is added only when chosen", () => {
    const { text } = dt.applyTemplateLayout(NV, "", { mode: "order", includeOptional: ["physical_tests"] });
    const order = titles(text);
    expect(order.indexOf("Physical Tests")).toBe(order.indexOf("Eligibility") + 1);
  });

  test("rows are not appended into a section with other content (tables, lists)", () => {
    const text = `[Section: Important Dates]\n${VACANCY_TABLE}`;
    const { text: out, report } = dt.applyTemplateLayout(NV, text, { mode: "order" });
    expect(bodyOf(out, "Important Dates")).toBe(VACANCY_TABLE);
    expect(report.skippedRows[0]).toMatchObject({ title: "Important Dates", reason: "section_has_other_content" });
  });
});

describe("stage mode (Admit Card / Answer Key / Result on the canonical draft)", () => {
  const AC = dt.builtinDefinition("ADMIT_CARD");
  const AK = dt.builtinDefinition("ANSWER_KEY");

  test("admit card: adds its rows and sections, never touches the Answer Key Date or the order", () => {
    const { text, report } = dt.applyTemplateLayout(AC, CANONICAL, { mode: "stage" });
    const dates = lines(bodyOf(text, "Important Dates"));
    expect(dates).toEqual(["Online Apply Last Date : 30.11.2026", "Exam Date : 15.01.2027", "Answer Key Date : 01.02.2027", "Admit Card Date :", "Exam City Details :"]);
    const order = titles(text);
    expect(order.slice(0, 2)).toEqual(["Short Information", "Vacancy Details"]);
    expect(order.indexOf("Admit Card Details")).toBe(order.indexOf("Important Dates") + 1);
    expect(order).toContain("Helpline");
    for (const l of lines(CANONICAL)) expect(lines(text)).toContain(l);
    expect(report.missingLinks[0].labels).toContain("Download Admit Card");
  });

  test("an existing row of the same date fact under another label is not duplicated", () => {
    const text = "[Section: Important Dates]\nAdmit Card Release Date : 10.01.2027";
    const { text: out, report } = dt.applyTemplateLayout(AC, text, { mode: "stage" });
    expect(lines(bodyOf(out, "Important Dates"))).toEqual(["Admit Card Release Date : 10.01.2027", "Exam Date :", "Exam City Details :"]);
    expect(report.addedRows[0].labels).not.toContain("Admit Card Date");
  });

  test("answer key after admit card: both dates stay, each in its own row", () => {
    const afterAdmit = "[Section: Important Dates]\nExam Date : 15.01.2027\nAdmit Card Date : 05.01.2027";
    const { text } = dt.applyTemplateLayout(AK, afterAdmit, { mode: "stage" });
    const dates = lines(bodyOf(text, "Important Dates"));
    expect(dates).toContain("Admit Card Date : 05.01.2027");
    expect(dates).toContain("Answer Key Date :");
    expect(dt.internalDateConflicts(text)).toEqual([]);
  });
});

describe("date checks", () => {
  test("same fact, different values → conflict; same date in another format → none", () => {
    const c = dt.internalDateConflicts("[Section: Important Dates]\nAdmit Card Date : 10.01.2027\nAdmit Card Release Date : 12.01.2027\nAnswer Key Date : 01.02.2027");
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ fact: "admit_card_release_date" });
    expect(dt.internalDateConflicts("[Section: Important Dates]\nAdmit Card Date : 10.01.2027\nAdmit Card : 10 January 2027")).toEqual([]);
  });

  test("a repeated ambiguous label with two values is a conflict", () => {
    expect(dt.internalDateConflicts("[Section: Important Dates]\nRelease Date : 10.01.2027\nRelease Date : 01.02.2027")).toHaveLength(1);
  });

  test("empty sections a merge dropped are put back in place", () => {
    const base = "[Section: Information]\n\n[Section: Important Dates]\nExam Date : 15.01.2027\n\n[Section: Eligibility]\n\n[Section: Important Links]\nX=https://example.gov.in";
    const merged = "[Section: Important Dates]\nExam Date : 15.01.2027\nAdmit Card Date : 05.01.2027\n\n[Section: Important Links]\nX=https://example.gov.in";
    expect(titles(dt.restoreEmptySections(base, merged))).toEqual(["Information", "Important Dates", "Eligibility", "Important Links"]);
  });

  test("a 'Label|Click Here=url' link counts as present", () => {
    const { report } = dt.applyTemplateLayout(dt.builtinDefinition("ADMIT_CARD"), "[Section: Important Links]\nOfficial Website|Click Here=https://example.gov.in/", { mode: "stage" });
    expect(report.missingLinks[0].labels).not.toContain("Official Website");
  });

  test("empty placeholders are dropped only where a filled row exists", () => {
    const out = dt.dropFilledPlaceholders("[Section: Important Dates]\nAdmit Card Date :\nAdmit Card : 10.01.2027\nResult Date :");
    expect(lines(bodyOf(out, "Important Dates"))).toEqual(["Admit Card : 10.01.2027", "Result Date :"]);
  });

  test("an empty links section is filled by the skeleton only (no duplicate missing-link report)", () => {
    const { report } = dt.applyTemplateLayout(NV, "[Section: Important Links]", { mode: "order" });
    expect(report.emptyMatched.map((e) => e.sectionId)).toContain("important_links");
    expect(report.missingLinks).toEqual([]);
  });

  test("unfilled placeholders: empty rows and links without URL; prose and tables are not flagged", () => {
    const text = [
      "[Section: Important Dates]",
      "Exam Date :",
      "Admit Card Date : 05.01.2027",
      "[Section: How to Apply]",
      "Keep these documents ready as follows:",
      "[Section: Vacancy Details]",
      "---table---",
      "Post Name,Total",
      "Clerk :,",
      "---endtable---",
      "[Section: Important Links]",
      "Apply Online|Click Here=",
      "Official Website=https://example.gov.in"
    ].join("\n");
    expect(dt.unfilledPlaceholders(text)).toEqual([
      { title: "Important Dates", label: "Exam Date", kind: "row" },
      { title: "Important Links", label: "Apply Online", kind: "link" }
    ]);
  });

  test("empty template rows are listed for the person", () => {
    const text = dt.applyTemplateLayout(NV, "", { mode: "order" }).text;
    const empty = dt.emptyTemplateRows(NV, text);
    expect(empty.find((e) => e.sectionId === "important_dates").labels).toContain("Online Apply Last Date");
  });
});
