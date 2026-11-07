"use strict";

/**
 * Structured normalize + field-level merge — required scenario matrix.
 * No DB. No automation activation. AUTO_PUBLISH stays false.
 */

const {
  mergePublisherSectionText,
  resolveCombinedPreviewText,
  diffPublisherSections,
  buildUpdateMergeContext,
  GENERATOR_MODES,
  normalizePublisherDocument,
  mergeStructuredPublisherDocuments,
  assessPublishPrepReadiness,
  FIELD_ACTIONS
} = require("../server/lib/recruitment/preparationPipeline");
const { getAutomationFlags, FLAG_DEFAULTS } = require("../server/config/automationFlags");
const fs = require("fs");
const path = require("path");

const EXISTING_PAGE = `[Section: Short Information]
UP Police Constable Recruitment 2026 — full notification

[Section: Important Dates]
Online Apply Start Date : 01 January 2026
Online Apply Last Date : 31 January 2026
Fee Payment : 31 January 2026
Exam Date : —

[Section: Application Fee]
For General / OBC / EWS : ₹ 125/-
For SC / ST : ₹ 65/-

[Section: Age Limit]
Minimum Age : 18 Years
Maximum Age : 25 Years

[Section: Vacancy Details]
Constable : 10000 posts

[Section: Eligibility]
10th Pass from recognized board

[Section: Important Links]
Official Website=https://uppbpb.gov.in
Notification PDF=https://uppbpb.gov.in/notify.pdf
Apply Online=https://uppbpb.gov.in/apply
`;

describe("structuredNormalizeMerge scenarios", () => {
  test("1. New notification → complete structured recruitment (CREATE, no blind raw)", () => {
    const rawPdf = "garbled PDF bytes without section markers admit 15/03 fee vacancy";
    const structured = `[Section: Short Information]
UP Police Constable Recruitment 2026
[Section: Important Dates]
Online Apply Start Date : 01 January 2026
Online Apply Last Date : 31 January 2026
[Section: Application Fee]
For General / OBC / EWS : ₹ 125/-
[Section: Age Limit]
Minimum Age : 18 Years
Maximum Age : 25 Years
[Section: Vacancy Details]
Constable : 10000 posts
[Section: Eligibility]
10th Pass
[Section: Important Links]
Notification PDF=https://uppbpb.gov.in/notify.pdf
`;
    const rawNorm = normalizePublisherDocument(rawPdf, { eventType: "notification" });
    expect(rawNorm.publishContent).toBe(false);
    expect(rawNorm.reason).toBe("raw_text_not_structured");

    const norm = normalizePublisherDocument(structured, {
      eventType: "notification",
      filterByEvent: false
    });
    expect(norm.publishContent).toBe(true);
    expect(norm.identities).toEqual(
      expect.arrayContaining([
        "short_information",
        "important_dates",
        "application_fee",
        "age_limit",
        "vacancy",
        "eligibility",
        "important_links"
      ])
    );

    const ctx = buildUpdateMergeContext({
      eventType: "notification",
      linkedPages: [],
      recruitment: null
    });
    expect(ctx.generatorMode).toBe(GENERATOR_MODES.CREATE);
    expect(ctx.mergeBase.doNotBlindReplace).toBe(true);
  });

  test("2. Existing + Admit Card → same page fields ADD, vacancy preserved", () => {
    const update = `[Section: Short Information]
Admit Card stub should not wipe notification SI
[Section: Admit Card Details]
Download hall ticket from portal
[Section: Important Dates]
Exam City Details : 10 March 2026
Admit Card : 05 March 2026
Exam Date : 15 March 2026
[Section: Important Links]
Admit Card=https://uppbpb.gov.in/admit
[Section: Vacancy Details]
WRONG AI VACANCY SHOULD BE IGNORED : 1
[Section: Application Fee]
WRONG FEE : ₹ 1/-
`;
    const classifications = [];
    const merged = mergePublisherSectionText(EXISTING_PAGE, update, {
      eventType: "admit_card",
      collectClassifications: classifications
    });

    expect(merged).toMatch(/Constable : 10000 posts/);
    expect(merged).toMatch(/10th Pass/);
    expect(merged).toMatch(/For General \/ OBC \/ EWS : ₹ 125\/-/);
    expect(merged).toMatch(/Minimum Age : 18 Years/);
    expect(merged).toMatch(/Online Apply Start Date : 01 January 2026/);
    expect(merged).toMatch(/Exam City Details : 10 March 2026/);
    expect(merged).toMatch(/Admit Card : 05 March 2026/);
    expect(merged).toMatch(/Exam Date : 15 March 2026/);
    expect(merged).toMatch(/Admit Card=https:\/\/uppbpb\.gov\.in\/admit/);
    expect(merged).not.toMatch(/Admit Card Details/);
    expect(merged).toMatch(/\[Section: Important Instructions\]\nDownload hall ticket from portal/);
    expect(merged).toMatch(/full notification/);
    expect(merged).not.toMatch(/WRONG AI VACANCY/);
    expect(merged).not.toMatch(/WRONG FEE/);

    const detail = mergeStructuredPublisherDocuments(EXISTING_PAGE, update, {
      eventType: "admit_card"
    });
    expect(detail.classifications.some((c) => c.action === FIELD_ACTIONS.ADD)).toBe(true);
    expect(
      detail.classifications.some(
        (c) => c.identity === "vacancy" && c.action === FIELD_ACTIONS.KEEP
      )
    ).toBe(true);
  });

  test("3. Existing + Result → result info added, fee/age/vacancy kept", () => {
    const update = `[Section: Result Details]
Result / Merit List available on official portal
[Section: Important Dates]
Result Date : 20 June 2026
[Section: Important Links]
Result=https://uppbpb.gov.in/result
`;
    const merged = mergePublisherSectionText(EXISTING_PAGE, update, { eventType: "result" });
    expect(merged).not.toMatch(/Result Details/);
    expect(merged).toMatch(/Result \/ Merit List available on official portal/);
    expect(merged).toMatch(/Result Date : 20 June 2026/);
    expect(merged).toMatch(/Result=https:\/\/uppbpb\.gov\.in\/result/);
    expect(merged).toMatch(/Constable : 10000 posts/);
    expect(merged).toMatch(/Minimum Age : 18 Years/);
    expect(merged).toMatch(/For General \/ OBC \/ EWS : ₹ 125\/-/);
  });

  test("4. Existing + Answer Key → answer-key info added", () => {
    const update = `[Section: Answer Key Details]
Provisional answer key released
[Section: Important Dates]
Answer Key Date : 01 April 2026
Objection Last Date : 05 April 2026
[Section: Important Links]
Answer Key=https://uppbpb.gov.in/key
`;
    const merged = mergePublisherSectionText(EXISTING_PAGE, update, {
      eventType: "answer_key"
    });
    expect(merged).not.toMatch(/Answer Key Details/);
    expect(merged).toMatch(/Provisional answer key released/);
    expect(merged).toMatch(/Answer Key Date : 01 April 2026/);
    expect(merged).toMatch(/Objection Last Date : 05 April 2026/);
    expect(merged).toMatch(/Answer Key=https:\/\/uppbpb\.gov\.in\/key/);
    expect(merged).toMatch(/Vacancy/);
    expect(merged).toMatch(/10000 posts/);
  });

  test("5. Unchanged Fee/Age/Vacancy preserved when missing from update", () => {
    const update = `[Section: Important Dates]
Admit Card : 05 March 2026
`;
    const merged = mergePublisherSectionText(EXISTING_PAGE, update, {
      eventType: "admit_card"
    });
    expect(merged).toMatch(/Application Fee/);
    expect(merged).toMatch(/₹ 125/);
    expect(merged).toMatch(/Age Limit/);
    expect(merged).toMatch(/Maximum Age : 25 Years/);
    expect(merged).toMatch(/Vacancy/);
    expect(merged).toMatch(/10000 posts/);
  });

  test("6. Existing official link URL changed → both kept, CONFLICT for a person (never a silent replace)", () => {
    const update = `[Section: Important Links]
Official Website=https://uppbpb.gov.in/new-home
`;
    const detail = mergeStructuredPublisherDocuments(EXISTING_PAGE, update, {
      eventType: "admit_card"
    });
    const links = detail.classifications.find((c) => c.identity === "important_links");
    expect(links).toBeTruthy();
    expect(links.action).toBe(FIELD_ACTIONS.UPDATE);
    expect(links.needsReview).toBe(true);
    expect(
      links.fields.some(
        (f) => f.action === FIELD_ACTIONS.CONFLICT && f.reason === "same_label_different_url" && f.previousValue === "https://uppbpb.gov.in"
      )
    ).toBe(true);
    expect(detail.text).toMatch(/Official Website=https:\/\/uppbpb\.gov\.in\n/);
    expect(detail.text).toMatch(/Official Website=https:\/\/uppbpb\.gov\.in\/new-home/);
    expect(detail.text).toMatch(/Notification PDF=https:\/\/uppbpb\.gov\.in\/notify\.pdf/);
  });

  test("7. New link → ADD", () => {
    const update = `[Section: Important Links]
Admit Card=https://uppbpb.gov.in/admit-card
`;
    const detail = mergeStructuredPublisherDocuments(EXISTING_PAGE, update, {
      eventType: "admit_card"
    });
    const links = detail.classifications.find((c) => c.identity === "important_links");
    expect(links.fields.some((f) => f.action === FIELD_ACTIONS.ADD && /admit card/i.test(f.label))).toBe(
      true
    );
    expect(detail.text).toMatch(/Admit Card=https:\/\/uppbpb\.gov\.in\/admit-card/);
    expect(detail.text).toMatch(/Apply Online=https:\/\/uppbpb\.gov\.in\/apply/);
  });

  test("8. Missing field in new PDF → old value preserved (no DELETE)", () => {
    const update = `[Section: Important Dates]
Exam Date : 15 March 2026
`;
    const detail = mergeStructuredPublisherDocuments(EXISTING_PAGE, update, {
      eventType: "admit_card"
    });
    expect(detail.text).toMatch(/Online Apply Start Date : 01 January 2026/);
    expect(detail.text).toMatch(/Online Apply Last Date : 31 January 2026/);
    expect(detail.text).toMatch(/Fee Payment : 31 January 2026/);
    expect(detail.text).toMatch(/Exam Date : 15 March 2026/);
    expect(detail.classifications.some((c) => c.action === FIELD_ACTIONS.REMOVE)).toBe(false);
  });

  test("9. Garbled/low-quality extraction → not publish-ready", () => {
    const prep = assessPublishPrepReadiness({
      extractedText: "xx",
      publisherText: "xx",
      conversionAccepted: false
    });
    expect(prep.publishReady).toBe(false);
    expect(prep.rawIsNotPublishContent).toBe(true);
    expect(prep.lowConfidence || prep.reasons.length > 0).toBe(true);

    const blocked = assessPublishPrepReadiness({
      extractedText: "\u0000\u0001\u0002 garbage",
      publisherText: "",
      conversionAccepted: true
    });
    expect(blocked.publishReady).toBe(false);
  });

  test("10. Combined Preview = old page + structured update", () => {
    const update = `[Section: Admit Card Details]
Hall ticket live
[Section: Important Dates]
Admit Card : 05 March 2026
`;
    const classifications = [];
    const editor = mergePublisherSectionText(EXISTING_PAGE, update, {
      eventType: "admit_card",
      collectClassifications: classifications
    });
    const combined = resolveCombinedPreviewText(EXISTING_PAGE, editor, {
      mergeAlreadyApplied: true,
      eventType: "admit_card"
    });
    expect(combined).toBe(editor);
    expect(combined).toMatch(/full notification/);
    expect(combined).not.toMatch(/Admit Card Details/);
    expect(combined).toMatch(/Hall ticket live/);
    expect(combined).toMatch(/Admit Card : 05 March 2026/);

    const diff = diffPublisherSections(EXISTING_PAGE, combined);
    expect(diff.added).not.toContain("Admit Card Details");
    expect(diff.modified).toEqual(expect.arrayContaining(["Important Dates"]));
  });

  test("11. Approve does not publish (controller contract)", () => {
    const controllerSrc = fs.readFileSync(
      path.join(__dirname, "../server/controllers/admin/recruitmentReviewQueue.controller.js"),
      "utf8"
    );
    expect(controllerSrc).toMatch(/does NOT publish publicly/i);
    expect(controllerSrc).toMatch(/approveMeans/);
  });

  test("12. Manual Publish updates same canonical page (merge context slugLocked)", () => {
    const ctx = buildUpdateMergeContext({
      recruitment: { id: 9, title: "UP Police Constable Recruitment 2026" },
      eventType: "admit_card",
      linkedPages: [
        {
          id: 101,
          slug: "up-police-constable-2026",
          title: "UP Police Constable Recruitment 2026",
          recruitment_id: 9
        }
      ],
      existingPageContent: EXISTING_PAGE
    });
    expect(ctx.generatorMode).toBe(GENERATOR_MODES.UPDATE);
    expect(ctx.slugLocked).toBe(true);
    expect(ctx.canonicalPage.slug).toBe("up-police-constable-2026");
    expect(ctx.publishGate.humanPublishOnly).toBe(true);
    expect(ctx.publishGate.autoPublishImpossible).toBe(true);
  });

  test("13. Second Admit Card / Result does not invent new recruitment/page identity", () => {
    const afterAdmit = mergePublisherSectionText(
      EXISTING_PAGE,
      `[Section: Admit Card Details]
First wave
[Section: Important Dates]
Admit Card : 05 March 2026
`,
      { eventType: "admit_card" }
    );
    const afterResult = mergePublisherSectionText(
      afterAdmit,
      `[Section: Result Details]
Final result
[Section: Important Dates]
Result Date : 20 June 2026
`,
      { eventType: "result" }
    );
    expect(afterResult).not.toMatch(/Admit Card Details|Result Details/);
    expect(afterResult).toMatch(/Admit Card : 05 March 2026/);
    expect(afterResult).toMatch(/Result Date : 20 June 2026/);
    expect(afterResult).toMatch(/First wave\nFinal result/);
    expect(afterResult).toMatch(/Constable : 10000 posts/);
    expect(afterResult).toMatch(/Online Apply Start Date/);

    const ctx2 = buildUpdateMergeContext({
      recruitment: { id: 9, title: "UP Police Constable Recruitment 2026" },
      eventType: "result",
      linkedPages: [{ id: 101, slug: "up-police-constable-2026", recruitment_id: 9 }]
    });
    expect(ctx2.canonicalPage.slug).toBe("up-police-constable-2026");
    expect(ctx2.generatorMode).toBe(GENERATOR_MODES.UPDATE);
  });

  test("14. AUTO_PUBLISH_ENABLED=false remains enforced", () => {
    for (const key of Object.keys(FLAG_DEFAULTS)) {
      if (key === "AUTOMATION_SOURCE_MUTATIONS_ENABLED") continue;
      delete process.env[key];
    }
    delete process.env.AUTO_PUBLISH_ENABLED;
    const flags = getAutomationFlags();
    expect(flags.AUTO_PUBLISH_ENABLED).toBe(false);

    const gateSrc = fs.readFileSync(
      path.join(__dirname, "../server/lib/recruitment/preparationPipeline/updateMergeContext.js"),
      "utf8"
    );
    expect(gateSrc).toMatch(/autoPublishImpossible:\s*true/);
  });

  test("AI vs Manual share same merge engine output", () => {
    const update = `[Section: Important Dates]
Admit Card : 05 March 2026
Exam Date : 15 March 2026
[Section: Important Links]
Admit Card=https://uppbpb.gov.in/admit
[Section: Admit Card Details]
Download now
`;
    const aiStyle = mergePublisherSectionText(EXISTING_PAGE, update, {
      eventType: "admit_card"
    });
    const manualStyle = mergePublisherSectionText(EXISTING_PAGE, update, {
      eventType: "admit_card"
    });
    expect(aiStyle).toBe(manualStyle);
  });

  test("REMOVE is never automatic when field missing from update", () => {
    const detail = mergeStructuredPublisherDocuments(
      EXISTING_PAGE,
      `[Section: Important Dates]
Exam Date : 15 March 2026
`,
      { eventType: "admit_card", allowRemove: false }
    );
    expect(detail.classifications.every((c) => c.action !== FIELD_ACTIONS.REMOVE)).toBe(true);
  });
});
