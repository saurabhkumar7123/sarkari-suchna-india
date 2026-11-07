"use strict";

/**
 * Old vs new Important Dates labels on lifecycle updates ("Admit Card Release Date" → "Admit Card").
 * Same fact + same value → no second row. Same fact + different value → both rows kept, flagged
 * CONFLICT for a human. Distinct facts stay distinct. Local fixtures only; no DB, no publishing.
 */

const {
  mergeStructuredPublisherDocuments,
  mergeFieldSection,
  FIELD_ACTIONS,
  DATE_LABEL_ALIASES
} = require("../server/lib/recruitment/preparationPipeline/structuredNormalizeMerge");
const { resolveCombinedPreviewText } = require("../server/lib/recruitment/preparationPipeline/updateMergeContext");
const { resolveCombinedPublishContent } = require("../server/lib/recruitment/combinedPublishContent");
const { buildCanonicalVerifiedFacts, FIELD_LABELS } = require("../server/lib/recruitment/documentIntelligence/canonicalFacts");
const dp = require("../server/lib/recruitment/draftPresentation");
const { buildDynamicSections } = require("../generator/builders/sectionBuilder");

/** Page published with the earlier draft renderer's labels. */
const LEGACY_PAGE = `[Section: Short Information]
Example Board Clerk Recruitment 2026 — full notification

[Section: Important Dates]
Application Start Date : 01.11.2026
Last Date to Apply : 30.11.2026
Last Date for Fee Payment : 01.12.2026
Exam Date : 15.01.2027
Admit Card Release Date : 10.01.2027

[Section: Application Fee]
General / OBC / EWS : Rs. 100/-

[Section: Vacancy Details]
Clerk : 120 posts

[Section: Important Links]
Download Admit Card=https://example.gov.in/admit-old
Official Website=https://example.gov.in`;

const datesOf = (text) => {
  const body = text.split("[Section: Important Dates]")[1].split("[Section:")[0];
  return body.split("\n").map((l) => l.trim()).filter(Boolean);
};
const rowsLabelled = (text, re) => datesOf(text).filter((l) => re.test(l.split(":")[0].trim()));
const merge = (existing, update, eventType = "admit_card") => mergeStructuredPublisherDocuments(existing, update, { eventType });

function admitCardUpdate(releaseDate, examDate) {
  const model = dp.buildDraftPresentation({
    documentType: "ADMIT_CARD",
    identity: { organization: { value: "Example Board", displayName: "Example Board" } },
    verifiedFacts: { release_date: { value: releaseDate }, exam_date: { value: examDate } },
    noticeStatus: {
      admitCard: { status: "released", page: 1, evidence: "Admit card released" },
      cityIntimation: { status: "not_stated", page: null, evidence: null, fromDate: null }
    }
  });
  return dp.serializePresentation(model).text;
}

describe("old and new labels name one fact", () => {
  test.each([
    ["Admit Card Release Date", "Admit Card", "admit_card_release_date"],
    ["Answer Key Release Date", "Answer Key", "answer_key_release_date"],
    ["Last Date to Apply", "Online Apply Last Date", "application_last_date"],
    ["Application Start Date", "Online Apply Start Date", "application_start_date"],
    ["Fee Payment Last Date", "Last Date For Fee Payment", "fee_payment_last_date"],
    ["Examination Date", "Exam Date", "exam_date"]
  ])("%s ≡ %s", (oldLabel, newLabel, fact) => {
    const key = (l) => l.toLowerCase();
    expect(DATE_LABEL_ALIASES[fact]).toEqual(expect.arrayContaining([key(oldLabel), key(newLabel)]));
    const r = merge(`[Section: Important Dates]\n${oldLabel} : 10.01.2027`, `[Section: Important Dates]\n${newLabel} : 10 January 2027`);
    expect(datesOf(r.text)).toEqual([`${oldLabel} : 10.01.2027`]);
    expect(r.conflicts).toEqual([]);
  });

  test("the alias groups agree with the labels canonical facts already read back", () => {
    // Canonical facts v2 store admit-card and answer-key release dates under their own fields.
    for (const [fact, labels] of Object.entries(DATE_LABEL_ALIASES)) {
      for (const label of labels) {
        const owner = Object.keys(FIELD_LABELS).find((f) => FIELD_LABELS[f].includes(label));
        if (owner) expect([fact, label, owner]).toEqual([fact, label, fact]);
      }
    }
  });

  test("published text with the old or the new label yields the same canonical fact and evidence", () => {
    const grounded = {
      release_date: { value: "10.01.2027", page: 1, evidence: "Admit card from 10.01.2027" },
      application_last_date: { value: "30.11.2026", page: 2, evidence: "Last date 30.11.2026" }
    };
    const oldText = "[Section: Important Dates]\nAdmit Card Release Date : 10.01.2027\nLast Date to Apply : 30.11.2026";
    const newText = "[Section: Important Dates]\nAdmit Card : 10 January 2027\nOnline Apply Last Date : 30 November 2026";
    const a = buildCanonicalVerifiedFacts({ groundedFacts: grounded, publishedText: oldText });
    const b = buildCanonicalVerifiedFacts({ groundedFacts: grounded, publishedText: newText, documentType: "ADMIT_CARD" });
    const evidenceOf = { admit_card_release_date: grounded.release_date, application_last_date: grounded.application_last_date };
    for (const [f, g] of Object.entries(evidenceOf)) {
      expect(a.facts[f]).toMatchObject({ sourceVerified: true, evidence: g.evidence, page: g.page });
      expect(b.facts[f]).toMatchObject({ sourceVerified: true, evidence: g.evidence, page: g.page });
    }
    expect(a.facts.release_date).toBeUndefined();
  });
});

describe("lifecycle update onto an older page", () => {
  test("an equivalent admit-card update adds no duplicate rows and keeps the page's rows as published", () => {
    const update = admitCardUpdate("10.01.2027", "15.01.2027");
    expect(update).toContain("Admit Card : 10 January 2027");
    const r = merge(LEGACY_PAGE, update);
    expect(rowsLabelled(r.text, /^admit card/i)).toEqual(["Admit Card Release Date : 10.01.2027"]);
    expect(rowsLabelled(r.text, /^exam date/i)).toHaveLength(1);
    expect(r.conflicts).toEqual([]);
    const dates = r.classifications.find((c) => c.identity === "important_dates");
    expect(dates.fields.find((f) => f.key === "admit card release date")).toMatchObject({ action: FIELD_ACTIONS.NO_CHANGE, matchedLabel: "Admit Card", fact: "admit_card_release_date" });
    expect(r.text).toContain("Clerk : 120 posts");
    expect(r.text).toContain("General / OBC / EWS : Rs. 100/-");
    expect(r.text).toContain("Last Date to Apply : 30.11.2026");
  });

  test("Manual Publish of the update merges onto the canonical page without duplicate rows, and repeats are idempotent", () => {
    const update = admitCardUpdate("10.01.2027", "15.01.2027");
    const input = (existingText, text) => ({
      draftRow: { status: "draft", recruitment_id: 9, payload: {} },
      recruitmentId: 9,
      resolution: { status: "unique", page: { id: 101, slug: "example-clerk-2026" } },
      oldSlug: "example-clerk-2026",
      existingPage: { id: 101, raw_text: existingText },
      text
    });
    const first = resolveCombinedPublishContent(input(LEGACY_PAGE, update));
    expect(first).toMatchObject({ applied: true, reason: "existing_page_plus_update", canonicalPageId: 101 });
    expect(rowsLabelled(first.text, /^admit card/i)).toEqual(["Admit Card Release Date : 10.01.2027"]);
    const second = resolveCombinedPublishContent(input(first.text, update));
    expect(second.text).toBe(first.text);
    expect(datesOf(second.text)).toHaveLength(datesOf(first.text).length);
  });

  test("a different date under the new label is not silently applied: both rows stay, flagged for review", () => {
    const r = merge(LEGACY_PAGE, admitCardUpdate("12.01.2027", "15.01.2027"));
    expect(rowsLabelled(r.text, /^admit card/i)).toEqual(["Admit Card Release Date : 10.01.2027", "Admit Card : 12 January 2027"]);
    expect(r.conflicts).toEqual([
      expect.objectContaining({
        action: FIELD_ACTIONS.CONFLICT,
        label: "Admit Card",
        value: "12 January 2027",
        fact: "admit_card_release_date",
        conflictsWith: [{ key: "admit card release date", label: "Admit Card Release Date", value: "10.01.2027" }],
        needsReview: true
      })
    ]);
    expect(r.classifications.find((c) => c.identity === "important_dates")).toMatchObject({ needsReview: true });

    const again = merge(r.text, admitCardUpdate("12.01.2027", "15.01.2027"));
    expect(again.text).toBe(r.text);
    expect(again.conflicts).toEqual([expect.objectContaining({ action: FIELD_ACTIONS.CONFLICT, reason: "equivalent_rows_disagree", fact: "admit_card_release_date" })]);
  });

  test("the conflicting rows are visible in the combined preview the reviewer checks before publishing", () => {
    const update = admitCardUpdate("12.01.2027", "15.01.2027");
    const preview = resolveCombinedPreviewText(LEGACY_PAGE, update, { eventType: "admit_card", forceMerge: true });
    const html = buildDynamicSections(preview);
    expect(html).toContain("Admit Card Release Date");
    expect(html).toContain("10.01.2027");
    expect(html).toContain("12 January 2027");
  });
});

describe("distinct facts stay distinct", () => {
  test("Admit Card, Answer Key, Exam Date, Result and Final Result dates are separate rows", () => {
    const r = merge(
      "[Section: Important Dates]\nAdmit Card Release Date : 10.01.2027\nExam Date : 15.01.2027\nResult Date : 01.03.2027",
      "[Section: Important Dates]\nAnswer Key : 20 January 2027\nFinal Result Date : 01 May 2027\nAdmit Card : 10 January 2027",
      "answer_key"
    );
    expect(datesOf(r.text)).toEqual([
      "Admit Card Release Date : 10.01.2027",
      "Exam Date : 15.01.2027",
      "Result Date : 01.03.2027",
      "Answer Key : 20 January 2027",
      "Final Result Date : 01 May 2027"
    ]);
    expect(r.conflicts).toEqual([]);
  });

  test("the admit-card date is never merged with the admit-card download link", () => {
    const r = merge(LEGACY_PAGE, "[Section: Important Dates]\nAdmit Card : 10 January 2027\n\n[Section: Important Links]\nAdmit Card=https://example.gov.in/admit-new");
    expect(r.text).toContain("Download Admit Card=https://example.gov.in/admit-old");
    expect(r.text).toContain("Admit Card=https://example.gov.in/admit-new");
    expect(rowsLabelled(r.text, /^admit card/i)).toEqual(["Admit Card Release Date : 10.01.2027"]);
  });

  test("labels outside the alias groups keep exact-label matching (bare 'Last Date' is added, not merged)", () => {
    const r = merge("[Section: Important Dates]\nOnline Apply Last Date : 30 November 2026", "[Section: Important Dates]\nLast Date : 05 December 2026", "correction");
    expect(datesOf(r.text)).toEqual(["Online Apply Last Date : 30 November 2026", "Last Date : 05 December 2026"]);
    expect(r.conflicts).toEqual([]);
  });

  test("aliases apply to Important Dates only; fee rows and links keep exact-label matching", () => {
    const fee = mergeFieldSection("Exam Date : Rs. 100", "Examination Date : Rs. 200", "fee");
    expect(fee.body).toBe("Exam Date : Rs. 100\nExamination Date : Rs. 200");
    expect(fee.fieldChanges.some((c) => c.action === FIELD_ACTIONS.CONFLICT)).toBe(false);
  });
});

describe("existing behaviour is unchanged", () => {
  test("same label, new value is still an UPDATE (e.g. a date extension), with the previous value recorded", () => {
    const r = merge(LEGACY_PAGE, "[Section: Important Dates]\nLast Date to Apply : 07.12.2026", "correction");
    expect(rowsLabelled(r.text, /^last date to apply/i)).toEqual(["Last Date to Apply : 07.12.2026"]);
    const f = r.classifications.find((c) => c.identity === "important_dates").fields.find((x) => x.key === "last date to apply");
    expect(f).toMatchObject({ action: FIELD_ACTIONS.UPDATE, previousValue: "30.11.2026", value: "07.12.2026" });
  });

  test("an existing page that already has both labels is read and kept as it is", () => {
    const page = "[Section: Important Dates]\nAdmit Card Release Date : 10.01.2027\nAdmit Card : 12 January 2027";
    const r = merge(page, "[Section: Important Dates]\nExam Date : 15 January 2027");
    expect(datesOf(r.text)).toEqual(["Admit Card Release Date : 10.01.2027", "Admit Card : 12 January 2027", "Exam Date : 15 January 2027"]);
    expect(buildDynamicSections(page)).toContain("Admit Card Release Date");
  });

  test("Manual Publish still only merges for a recruitment-bound draft on its canonical page", () => {
    const base = {
      draftRow: { status: "draft", recruitment_id: 9, payload: {} },
      recruitmentId: 9,
      resolution: { status: "unique", page: { id: 101, slug: "example-clerk-2026" } },
      oldSlug: "example-clerk-2026",
      existingPage: { id: 101, raw_text: LEGACY_PAGE },
      text: admitCardUpdate("10.01.2027", "15.01.2027")
    };
    expect(resolveCombinedPublishContent({ ...base, oldSlug: null }).reason).toBe("create_mode");
    expect(resolveCombinedPublishContent({ ...base, recruitmentId: null }).reason).toBe("update_only_draft");
    expect(resolveCombinedPublishContent({ ...base, resolution: { status: "ambiguous" } }).reason).toBe("not_recruitment_canonical_page");
    expect(resolveCombinedPublishContent({ ...base, draftRow: { ...base.draftRow, status: "published" } }).reason).toBe("draft_not_open");
  });
});
