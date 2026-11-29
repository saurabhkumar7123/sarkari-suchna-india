"use strict";

/**
 * Dynamic Draft Templates — definitions and built-in stage presets. Pure library, no DB.
 */

const dt = require("../server/lib/recruitment/draftTemplates");

const sec = (id, title, type, extra = {}) => ({ id, title, type, ...extra });
const def = (sections, stage = "NEW_VACANCY") => ({ schemaVersion: 1, stage, sections });
const errorsOf = (d) => dt.validateDefinition(d).errors.map((e) => `${e.path}: ${e.message}`).join("\n");

describe("built-in stage presets", () => {
  test("all seven stages have a valid, editable built-in", () => {
    expect(dt.STAGE_KEYS).toEqual(["NEW_VACANCY", "EXAM_DATE", "ADMIT_CARD", "ANSWER_KEY", "RESULT", "FINAL_RESULT", "CORRIGENDUM"]);
    for (const stage of dt.STAGE_KEYS) {
      const t = dt.builtinTemplate(stage);
      expect(t).toMatchObject({ ref: `builtin:${stage}`, builtin: true, stage });
      expect(dt.validateDefinition(t.definition).ok).toBe(true);
      expect(t.sha).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  test("New Vacancy default order", () => {
    const d = dt.builtinDefinition("NEW_VACANCY");
    expect(d.sections.map((s) => s.title)).toEqual([
      "Information",
      "Important Dates",
      "Application Fee",
      "Age Limit",
      "Vacancy Details",
      "Eligibility",
      "Physical Tests",
      "Mode of Selection",
      "How to Apply",
      "Important Links",
      "Important Questions",
      "Short Information"
    ]);
    expect(d.sections.find((s) => s.id === "important_questions")).toMatchObject({
      type: "faq",
      optional: true,
      binding: "faq"
    });
    const physical = d.sections.find((s) => s.id === "physical_tests");
    expect(physical).toMatchObject({ type: "subsections", optional: true });
    expect(physical.children.map((c) => c.type)).toEqual(["table", "table"]);
  });

  test("every requested section type is available", () => {
    expect([...dt.SECTION_TYPE_KEYS].sort()).toEqual(
      ["age_limit", "faq", "key_value", "links", "list", "paragraph", "short_information", "subsections", "table"].sort()
    );
  });

  test("later stages carry their own date rows and never the ambiguous 'Release Date'", () => {
    const rows = (stage) => dt.builtinDefinition(stage).sections.find((s) => s.id === "important_dates").rows;
    expect(rows("ADMIT_CARD")).toContain("Admit Card Date");
    expect(rows("ADMIT_CARD")).not.toContain("Answer Key Date");
    expect(rows("ANSWER_KEY")).toContain("Answer Key Date");
    expect(rows("ANSWER_KEY")).not.toContain("Admit Card Date");
    for (const stage of dt.STAGE_KEYS) {
      for (const s of dt.builtinDefinition(stage).sections) for (const r of s.rows) expect(r.toLowerCase()).not.toBe("release date");
    }
    expect(dt.builtinDefinition("ADMIT_CARD").sections.map((s) => s.title)).toContain("Admit Card Details");
    expect(dt.builtinDefinition("ANSWER_KEY").sections.map((s) => s.title)).toContain("Answer Key Details");
    expect(dt.builtinDefinition("RESULT").sections.map((s) => s.title)).toContain("Result Details");
  });

  test("built-ins are not mutated by callers", () => {
    const a = dt.builtinDefinition("ADMIT_CARD");
    a.sections[0].title = "Changed";
    expect(dt.builtinDefinition("ADMIT_CARD").sections[0].title).toBe("Information");
  });

  test("document types map to stages; unknown types keep the built-in order", () => {
    expect(dt.stageForDocumentType("NEW_RECRUITMENT")).toBe("NEW_VACANCY");
    expect(dt.stageForDocumentType("EXAM_NOTICE")).toBe("EXAM_DATE");
    expect(dt.stageForDocumentType("CITY_INTIMATION")).toBe("ADMIT_CARD");
    expect(dt.stageForDocumentType("ANSWER_KEY_OBJECTION")).toBe("ANSWER_KEY");
    expect(dt.stageForDocumentType("SCORECARD")).toBe("RESULT");
    expect(dt.stageForDocumentType("APPLICATION_UPDATE")).toBe("CORRIGENDUM");
    expect(dt.stageForDocumentType("SYLLABUS")).toBeNull();
  });
});

describe("definition validation", () => {
  test("a minimal custom template is valid and normalized with defaults", () => {
    const v = dt.validateDefinition(def([sec("intro", "Intro", "paragraph")]));
    expect(v.ok).toBe(true);
    expect(v.value.sections[0]).toMatchObject({ enabled: true, optional: false, binding: null, rows: [], columns: [], children: [] });
  });

  test.each([
    ["duplicate ids", [sec("a1", "One", "paragraph"), sec("a1", "Two", "paragraph")], /used twice/],
    ["two titles for one page section", [sec("v1", "Vacancy", "paragraph"), sec("v2", "Vacancy Details", "paragraph")], /same page section/],
    ["ambiguous Release Date row", [sec("d1", "Important Dates", "key_value", { rows: ["Release Date"] })], /Admit Card Date/],
    ["ambiguous Last Date row", [sec("d1", "Important Dates", "key_value", { rows: ["Last Date"] })], /can mean/],
    ["colon in a row label", [sec("d1", "Important Dates", "key_value", { rows: ["Exam: Date"] })], /cannot contain ":"/],
    ["= in a link label", [sec("l1", "Important Links", "links", { rows: ["Apply=Now"] })], /cannot contain "="/],
    ["one-column table", [sec("t1", "Vacancy Details", "table", { columns: ["Post"] })], /at least 2 columns/],
    ["comma in a column", [sec("t1", "Vacancy Details", "table", { columns: ["Post, Name", "Total"] })], /comma/],
    ["subsections without children", [sec("p1", "Physical Tests", "subsections")], /at least one subsection/],
    ["children on a paragraph", [sec("p1", "Notes", "paragraph", { children: [sec("c1", "Child", "paragraph")] })], /Only a Subsections/],
    ["rows on a paragraph", [sec("p1", "Notes", "paragraph", { rows: ["X"] })], /no row labels/],
    ["one fact source twice", [sec("a1", "Dates", "key_value", { binding: "important_dates" }), sec("a2", "More Dates", "key_value", { binding: "important_dates" })], /fill one section only/],
    ["nothing enabled", [sec("a1", "Intro", "paragraph", { enabled: false })], /Enable at least one/]
  ])("rejects %s", (_name, sections, re) => {
    expect(errorsOf(def(sections))).toMatch(re);
  });

  test.each([
    ["section title with brackets", [sec("a1", "Dates [x]", "paragraph")]],
    ["title with | (table switch)", [sec("a1", "Dates | table", "paragraph")]],
    ["nested subsections in a subsection", [sec("p1", "Physical", "subsections", { children: [sec("c1", "Inner", "subsections")] })]],
    ["unknown type", [sec("a1", "Intro", "html")]],
    ["bad id", [sec("A", "Intro", "paragraph")]]
  ])("schema rejects %s", (_name, sections) => {
    expect(dt.validateDefinition(def(sections)).ok).toBe(false);
  });

  test("unknown stage is rejected", () => {
    expect(dt.validateDefinition(def([sec("a1", "Intro", "paragraph")], "INTERVIEW")).ok).toBe(false);
  });

  test("hash is independent of key order and changes with content", () => {
    const a = dt.validateDefinition(def([sec("a1", "Intro", "paragraph")])).value;
    const b = JSON.parse(JSON.stringify(a));
    b.sections[0] = Object.fromEntries(Object.entries(b.sections[0]).reverse());
    expect(dt.definitionSha(b)).toBe(dt.definitionSha(a));
    b.sections[0].title = "Intro 2";
    expect(dt.definitionSha(b)).not.toBe(dt.definitionSha(a));
  });
});
