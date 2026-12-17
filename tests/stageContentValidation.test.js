"use strict";

/**
 * Stage content validation (server/lib/recruitment/stageContentValidation.js): the one check used
 * by Manual Publish (submitted + normalized text, and the final page inside the transaction),
 * Publish readiness and the Manual Publish preview.
 */

const v = require("../server/lib/recruitment/stageContentValidation");
const { normalizeGeneratorPageContent } = require("../generator/lib/normalizeGeneratorInput");
const { buildCombinedStageDraftText } = require("../server/lib/recruitment/combinedUpdateDraft");

const PAGE = `[Section: Short Information]
SSC CGL 2026 notification for 17727 Group B and C posts. Details are as follows:

[Section: Important Dates]
Application Start : 01/09/2026
Last Date : 30/09/2026

[Section: Application Fee]
General / OBC : 100/-

[Section: Important Links]
Apply Online=https://ssc.gov.in/apply
Notification=https://ssc.gov.in/cgl.pdf`;

const combined = buildCombinedStageDraftText({ existingText: PAGE, eventType: "admit_card" }).text;
const withRows = (dateLine, linkLine) =>
  PAGE.replace("Last Date : 30/09/2026", `Last Date : 30/09/2026${dateLine ? `\n${dateLine}` : ""}`).replace(
    "Notification=https://ssc.gov.in/cgl.pdf",
    `Notification=https://ssc.gov.in/cgl.pdf${linkLine ? `\n${linkLine}` : ""}`
  );
const run = (text, opts = {}) => v.evaluateStageContent({ eventType: "admit_card", texts: [{ source: "t", text }], ...opts });
const codes = (r) => r.blocks.map((b) => `${b.code}:${b.label}`).sort();

describe("empty optional stage fields do not block publish", () => {
  test("Add Stage does not insert empty Admit Card rows", () => {
    expect(combined).toBe(PAGE.trim());
    expect(combined).not.toMatch(/^Admit Card :$/m);
    expect(combined).not.toMatch(/^Admit Card =$/m);
    expect(run(combined)).toMatchObject({ ok: true, blocks: [] });
  });

  test.each([
    ["Admit Card : (empty, spaced)", withRows("Admit Card :", "Admit Card=https://ssc.gov.in/admit")],
    ["Admit Card: (normalizer form)", withRows("Admit Card:", "Admit Card=https://ssc.gov.in/admit")],
    ["whitespace / zero-width only", withRows("Admit Card :   \u200B\u00A0 ", "Admit Card=https://ssc.gov.in/admit")],
    ["formatting tags only", withRows("Admit Card : [b][/b]", "Admit Card=https://ssc.gov.in/admit")],
    ["punctuation placeholder", withRows("Admit Card : —", "Admit Card=https://ssc.gov.in/admit")],
    ["empty link row", withRows("Admit Card : 20/11/2026", "Admit Card=")],
    ["date and link both absent", PAGE]
  ])("%s → allowed", (_label, text) => {
    expect(run(text)).toMatchObject({ ok: true, blocks: [] });
  });

  test("a required override still refuses a missing stage date or link", () => {
    const noDate = run(withRows(null, "Admit Card=https://ssc.gov.in/admit"), { rules: { admit_card: { date: "required" } } });
    expect(noDate).toMatchObject({ ok: false, code: "stage_required_field_missing" });
    expect(codes(noDate)).toEqual(["stage_date_missing:Admit Card"]);
    const noLink = run(withRows("Admit Card : 20/11/2026"), { rules: { admit_card: { link: "required" } } });
    expect(noLink).toMatchObject({ ok: false, code: "stage_required_field_missing" });
    expect(codes(noLink)).toEqual(["stage_link_missing:Admit Card"]);
    const emptyRequired = run(withRows("Admit Card :", "Admit Card=https://ssc.gov.in/admit"), { rules: { admit_card: { date: "required" } } });
    expect(emptyRequired.ok).toBe(false);
    expect(codes(emptyRequired)).toContain("placeholder_row:Admit Card");
  });

  test("a stage date that is not a date, and a stage link that is not a URL → refused", () => {
    expect(codes(run(withRows("Admit Card : check below", "Admit Card=https://ssc.gov.in/admit")))).toEqual(["stage_date_invalid:Admit Card"]);
    expect(codes(run(withRows("Admit Card : 20/11/2026", "Admit Card=click here")))).toEqual(["stage_link_invalid:Admit Card"]);
  });

  test("an empty row that is not a stage field still blocks", () => {
    const text = withRows("Centre :", null);
    expect(run(text)).toMatchObject({ ok: false, code: "combined_update_placeholders" });
    expect(codes(run(text))).toEqual(["placeholder_row:Centre"]);
  });

  test("valid date + valid link → accepted; published status phrases count as a value", () => {
    expect(run(withRows("Admit Card : 20/11/2026", "Admit Card=https://ssc.gov.in/admit"))).toMatchObject({ ok: true, blocks: [] });
    for (const date of ["20 November 2026", "2026-11-20", "Notify Soon", "Available Soon", "Released", "12-14 Nov 2026"])
      expect(run(withRows(`Admit Card : ${date}`, "Admit Card=https://ssc.gov.in/admit")).ok).toBe(true);
  });
});

describe("identical result before and after the Generator normalizer", () => {
  const variants = {
    emptyStage: withRows("Admit Card :", "Admit Card="),
    missingStage: PAGE,
    invalidDate: withRows("Admit Card : check below", "Admit Card=https://ssc.gov.in/admit"),
    nonStageEmpty: withRows("Centre :", null),
    valid: withRows("Admit Card : 20/11/2026", "Admit Card=https://ssc.gov.in/admit")
  };
  test.each(Object.keys(variants))("%s", (name) => {
    const raw = run(variants[name]);
    const normalized = run(normalizeGeneratorPageContent(variants[name]));
    expect(normalized.ok).toBe(raw.ok);
    expect(normalized.code).toBe(raw.code);
    expect(codes(normalized)).toEqual(codes(raw));
  });

  test("raw + normalized together report each finding once, with both sources", () => {
    const text = withRows("Centre :", "Brochure=");
    const r = v.evaluateStageContent({ eventType: "admit_card", texts: [{ source: "submitted", text }, { source: "normalized", text: normalizeGeneratorPageContent(text) }] });
    expect(r.blocks.length).toBeGreaterThan(0);
    for (const b of r.blocks) expect(b.foundIn.sort()).toEqual(["normalized", "submitted"]);
  });
});

describe("rules are per stage, configurable and do not judge other content", () => {
  test("defaults: every stage date and link is optional", () => {
    for (const t of ["admit_card", "answer_key", "result", "final_result", "notification", "correction", "exam_date", "city_intimation", "objection"])
      expect(v.stageContentRule(t, "")).toMatchObject({ date: "optional", link: "optional" });
  });

  test("environment overrides are validated (unknown stages / values ignored)", () => {
    const rules = JSON.stringify({ result: { date: "required", link: "required" }, bogus: { date: "required" }, answer_key: { date: "sometimes" } });
    expect(v.stageContentRule("result", rules)).toMatchObject({ date: "required", link: "required" });
    expect(v.stageContentRule("answer_key", rules)).toMatchObject({ date: "optional", link: "optional" });
    expect(v.stageContentRule("result", "not json")).toMatchObject({ date: "optional", link: "optional" });
  });

  test("row ownership: longest label wins (Answer Key Objection is not Answer Key; Final Result is not Result)", () => {
    expect(v.stageOfLabel("Answer Key Objection")).toBe("objection");
    expect(v.stageOfLabel("Answer Key Release Date")).toBe("answer_key");
    expect(v.stageOfLabel("Final Result")).toBe("final_result");
    expect(v.stageOfLabel("Result Declared")).toBe("result");
    expect(v.stageOfLabel("Last Date")).toBe(null);
  });

  test("existing published content is not rejected: prose colons, legacy dash values of other rows, a filled page", () => {
    const legacy = `${PAGE.replace("Last Date : 30/09/2026", "Last Date : 30/09/2026\nCorrection Date : -")}\n`.replace(
      "[Section: Important Links]",
      "[Section: Important Dates]\nAdmit Card : 20/11/2026\n\n[Section: Important Links]"
    );
    expect(run(legacy).ok).toBe(true);
    expect(v.evaluateStageContent({ eventType: "notification", texts: [{ source: "t", text: PAGE }] }).ok).toBe(true);
  });

  test("stageRequired:false (a delta draft before the merge) still blocks an empty non-stage row and allows an empty stage row", () => {
    expect(run("[Section: Admit Card Details]\nAdmit card released for Mains.", { stageRequired: false }).ok).toBe(true);
    expect(run("[Section: Important Dates]\nAdmit Card:", { stageRequired: false }).ok).toBe(true);
    expect(run("[Section: Important Dates]\nCentre :", { stageRequired: false }).ok).toBe(false);
  });
});
