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
const fill = (text, { date = null, link = null, dropDate = false, dropLink = false } = {}) => {
  let out = text;
  if (dropDate) out = out.replace(/\nAdmit Card :$/m, "");
  else if (date !== null) out = out.replace(/^Admit Card :$/m, `Admit Card : ${date}`);
  if (dropLink) out = out.replace(/\nAdmit Card =$/m, "");
  else if (link !== null) out = out.replace(/^Admit Card =$/m, `Admit Card=${link}`);
  return out;
};
const run = (text, opts = {}) => v.evaluateStageContent({ eventType: "admit_card", texts: [{ source: "t", text }], ...opts });
const codes = (r) => r.blocks.map((b) => `${b.code}:${b.label}`).sort();

describe("empty stage fields never pass (raw and normalized forms)", () => {
  test.each([
    ["Admit Card : (empty, spaced)", combined],
    ["Admit Card: (normalizer form)", combined.replace("Admit Card :", "Admit Card:")],
    ["whitespace / zero-width only", combined.replace("Admit Card :", "Admit Card :   \u200B\u00A0 ")],
    ["formatting tags only", combined.replace("Admit Card :", "Admit Card : [b][/b]")],
    ["punctuation placeholder", combined.replace("Admit Card :", "Admit Card : —")]
  ])("%s → refused", (_label, text) => {
    const r = run(fill(text, { link: "https://ssc.gov.in/admit" }));
    expect(r).toMatchObject({ ok: false, httpStatus: 409, code: "combined_update_placeholders" });
    expect(codes(r)).toEqual(["placeholder_row:Admit Card"]);
  });

  test("date valid, link row present but empty → refused (an empty link publishes as bare text)", () => {
    const r = run(fill(combined, { date: "20/11/2026" }));
    expect(r.ok).toBe(false);
    expect(codes(r)).toEqual(["placeholder_link:Admit Card"]);
  });

  test("date valid, link row deleted → accepted under the default rule (link optional) and refused when the rule requires it", () => {
    const text = fill(combined, { date: "20/11/2026", dropLink: true });
    expect(run(text).ok).toBe(true);
    const strict = run(text, { rules: { admit_card: { link: "required" } } });
    expect(strict).toMatchObject({ ok: false, code: "stage_required_field_missing" });
    expect(codes(strict)).toEqual(["stage_link_missing:Admit Card"]);
  });

  test("date empty, link valid → refused; date row deleted → refused (the stage date is mandatory)", () => {
    expect(codes(run(fill(combined, { link: "https://ssc.gov.in/admit" })))).toEqual(["placeholder_row:Admit Card"]);
    const dropped = run(fill(combined, { dropDate: true, link: "https://ssc.gov.in/admit" }));
    expect(dropped).toMatchObject({ ok: false, code: "stage_required_field_missing" });
    expect(codes(dropped)).toEqual(["stage_date_missing:Admit Card"]);
  });

  test("a stage date that is not a date, and a stage link that is not a URL → refused", () => {
    expect(codes(run(fill(combined, { date: "check below", link: "https://ssc.gov.in/admit" })))).toEqual(["stage_date_invalid:Admit Card"]);
    expect(codes(run(fill(combined, { date: "20/11/2026", link: "click here" })))).toEqual(["stage_link_invalid:Admit Card"]);
  });

  test("valid date + valid link → accepted; published status phrases count as a value", () => {
    expect(run(fill(combined, { date: "20/11/2026", link: "https://ssc.gov.in/admit" }))).toMatchObject({ ok: true, blocks: [] });
    for (const date of ["20 November 2026", "2026-11-20", "Notify Soon", "Available Soon", "Released", "12-14 Nov 2026"])
      expect(run(fill(combined, { date, link: "https://ssc.gov.in/admit" })).ok).toBe(true);
  });
});

describe("identical result before and after the Generator normalizer", () => {
  const variants = {
    empty: combined,
    linkEmpty: fill(combined, { date: "20/11/2026" }),
    dateEmpty: fill(combined, { link: "https://ssc.gov.in/admit" }),
    dropped: fill(combined, { dropDate: true, link: "https://ssc.gov.in/admit" }),
    valid: fill(combined, { date: "20/11/2026", link: "https://ssc.gov.in/admit" })
  };
  test.each(Object.keys(variants))("%s", (name) => {
    const raw = run(variants[name]);
    const normalized = run(normalizeGeneratorPageContent(variants[name]));
    expect(normalized.ok).toBe(raw.ok);
    expect(normalized.code).toBe(raw.code);
    expect(codes(normalized)).toEqual(codes(raw));
  });

  test("raw + normalized together report each finding once, with both sources", () => {
    const r = v.evaluateStageContent({ eventType: "admit_card", texts: [{ source: "submitted", text: combined }, { source: "normalized", text: normalizeGeneratorPageContent(combined) }] });
    expect(r.blocks).toHaveLength(2);
    for (const b of r.blocks) expect(b.foundIn.sort()).toEqual(["normalized", "submitted"]);
  });
});

describe("rules are per stage, configurable and do not judge other content", () => {
  test("defaults: Admit Card / Answer Key / Result / Final Result need their date; Notification and Corrigendum need nothing", () => {
    for (const t of ["admit_card", "answer_key", "result", "final_result"]) expect(v.stageContentRule(t, "")).toMatchObject({ date: "required", link: "optional" });
    for (const t of ["notification", "correction"]) expect(v.stageContentRule(t, "")).toMatchObject({ date: "optional", link: "optional" });
  });

  test("environment overrides are validated (unknown stages / values ignored)", () => {
    const rules = JSON.stringify({ result: { link: "required" }, bogus: { date: "required" }, answer_key: { date: "sometimes" } });
    expect(v.stageContentRule("result", rules)).toMatchObject({ date: "required", link: "required" });
    expect(v.stageContentRule("answer_key", rules)).toMatchObject({ date: "required", link: "optional" });
    expect(v.stageContentRule("result", "not json")).toMatchObject({ link: "optional" });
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

  test("stageRequired:false (a delta draft before the merge) checks only empty rows", () => {
    expect(run("[Section: Admit Card Details]\nAdmit card released for Mains.", { stageRequired: false }).ok).toBe(true);
    expect(run("[Section: Important Dates]\nAdmit Card:", { stageRequired: false }).ok).toBe(false);
  });
});
