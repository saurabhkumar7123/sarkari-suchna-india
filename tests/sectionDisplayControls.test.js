"use strict";

const {
  CONTENT_TYPES,
  parseTextToEditorSections,
  compileEditorSectionsToText,
  normalizeEditorText,
  isVisualEditorSafeForText
} = require("../server/utils/sectionEditorModel");
const { buildDynamicSectionsWithWarnings } = require("../generator/builders/sectionBuilder");
const { parseSectionsFromText } = require("../generator/parse/sectionParse");

const LEGACY = `[Section: Important Dates]
Online Apply Start Date : 01 June 2026
Online Apply Last Date : 30 June 2026
Fee Payment Last Date : 01 July 2026

[Section: Application Fee]
General / EWS / OBC : Rs. 500/-
Payment Mode : Debit Card

[Section: Age Limit]
Minimum Age : 18 Years
Maximum Age : [b]30[/b] Years
`;

const CONTROLLED = `[Section: Schedule | display:important_dates]
Window Open : 01 June 2026 @@display:start_date
Closing Day : 30 June 2026 @@display:last_date_alert
Fee Deadline : 01 July 2026 @@display:last_date_alert
Exam Day : 10 August 2026 @@display:exam_date

[Section: Charges | display:application_fee]
General : Rs. 500/-
How to pay : UPI @@display:payment_mode

[Section: Eligibility Band | display:age_limit]
Lower : [b]18[/b] Years @@display:min_age_card
Upper : [color=red]32[/color] Years @@display:max_age_card
Relaxation applies to reserved categories @@display:age_note

[Section: Notes | display:normal_rows]
Last Date : 01 June 2026
Minimum Age : 18 Years
`;

describe("section display controls", () => {
  test("legacy sections round-trip without display directives", () => {
    const normalized = normalizeEditorText(LEGACY);
    const sections = parseTextToEditorSections(normalized);
    expect(sections.map((section) => section.displaySubtype)).toEqual(["", "", ""]);
    expect(sections[0].contentType).toBe(CONTENT_TYPES.DATES);
    expect(sections[0].payload.blocks[0].display).toBeUndefined();
    const out = normalizeEditorText(compileEditorSectionsToText(sections));
    expect(out).toBe(normalized);
    expect(out).not.toContain("@@display:");
    expect(out).not.toContain("| display:");
    expect(isVisualEditorSafeForText(normalized)).toBe(true);
  });

  test("subtype and row display survive save and re-edit", () => {
    const normalized = normalizeEditorText(CONTROLLED);
    const sections = parseTextToEditorSections(normalized);
    expect(sections.map((section) => [section.name, section.displaySubtype])).toEqual([
      ["Schedule", "important_dates"],
      ["Charges", "application_fee"],
      ["Eligibility Band", "age_limit"],
      ["Notes", "normal_rows"]
    ]);
    expect(sections[0].payload.blocks.map((block) => block.display)).toEqual([
      "start_date",
      "last_date_alert",
      "last_date_alert",
      "exam_date"
    ]);
    expect(sections[2].payload.blocks[0]).toMatchObject({
      label: "Lower",
      value: "[b]18[/b] Years",
      display: "min_age_card"
    });
    expect(sections[2].payload.blocks[2]).toMatchObject({ display: "age_note" });
    const again = parseTextToEditorSections(compileEditorSectionsToText(sections));
    expect(normalizeEditorText(compileEditorSectionsToText(again))).toBe(normalized);
    expect(isVisualEditorSafeForText(normalized)).toBe(true);
  });

  test("published HTML keeps legacy markup and emits explicit attributes", () => {
    const legacyHtml = buildDynamicSectionsWithWarnings(LEGACY).html;
    expect(legacyHtml).not.toContain("data-rd-subtype");
    expect(legacyHtml).not.toContain("data-rd-row");
    expect(legacyHtml).not.toContain("@@display:");
    expect(legacyHtml).toContain("Important Dates");
    expect(legacyHtml).toContain("Online Apply Last Date");
    expect(legacyHtml).toContain('class="rt-bold"');

    const html = buildDynamicSectionsWithWarnings(CONTROLLED).html;
    expect(html).toContain('data-rd-subtype="important_dates"');
    expect(html).toContain('data-rd-subtype="application_fee"');
    expect(html).toContain('data-rd-subtype="age_limit"');
    expect(html).toContain('data-rd-subtype="normal_rows"');
    expect(html).toContain('data-rd-row="start_date"');
    expect(html).toContain('data-rd-row="last_date_alert"');
    expect(html).toContain('data-rd-row="payment_mode"');
    expect(html).toContain('data-rd-row="min_age_card"');
    expect(html).toContain('data-rd-row="age_note"');
    expect(html).not.toContain("@@display:");
    expect(html).not.toContain("| display:");
    expect(html).toContain("Schedule <span class=\"section-icon\">");
    expect(html).toContain('class="rt-bold"');
    expect(html).toContain("rt-color--red");
    expect(parseSectionsFromText(CONTROLLED)[0].cleanHeaderTitle).toBe("Schedule");
  });

  test("| table headers stay intact beside an optional display flag", () => {
    const text = "[Section: Vacancy | table]\nPost, Total\nClerk, 10";
    const parsed = parseSectionsFromText(text);
    expect(parsed[0].forceTable).toBe(true);
    expect(parsed[0].cleanHeaderTitle).toBe("Vacancy");
    expect(parsed[0].displaySubtype).toBe("");

    const both = "[Section: Grid | display:normal_rows | table]\nPost, Total\nClerk, 10";
    const mixed = parseSectionsFromText(both);
    expect(mixed[0].forceTable).toBe(true);
    expect(mixed[0].cleanHeaderTitle).toBe("Grid");
    expect(mixed[0].displaySubtype).toBe("normal_rows");
  });
});
