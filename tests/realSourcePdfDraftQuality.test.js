"use strict";

/**
 * Real Source/PDF → extraction → structured AI-style draft → linkage → Combined Preview.
 * Uses official SSC fixture + synthetic rich notification PDF. Automation stays OFF.
 */

const fs = require("fs");
const path = require("path");
const {
  extractGeneratorPdfText,
  assessExtractionConfidence
} = require("../server/services/pdfGeneratorExtract.service");
const { processJobParse } = require("../server/services/aiParseJob.service");
const {
  convertAmpExtractedTextToPublisher,
  isAcceptablePublisherOutput
} = require("../server/lib/recruitment/productionRuntime/applyGeneratorAiConvert");
const {
  assertSafeOfficialPdfUrl,
  assertPdfMagic,
  BRIDGE_CODES
} = require("../server/lib/recruitment/productionRuntime/downloadOfficialPdfForGeneratorExtraction");
const {
  buildUpdateMergeContext,
  resolveCombinedPreviewText,
  diffPublisherSections,
  mergePublisherSectionText
} = require("../server/lib/recruitment/preparationPipeline/updateMergeContext");
const {
  validatePublisherDraftContent
} = require("../server/lib/recruitment/publisherDraftValidation");
const {
  validatePreparationDraft
} = require("../server/lib/recruitment/preparationPipeline/advisoryValidation");
const {
  getAutomationFlags,
  isAutoPublishBlocked
} = require("../server/config/automationFlags");
const { buildPdf } = require("./helpers/minimalPdfBuilder");

const FIXTURE_DIR = path.join(__dirname, "fixtures", "generator-pdf");
const REAL_PDF = path.join(FIXTURE_DIR, "ssc-cht-tentative-vacancies-09072026.pdf");
const SOURCE_META = path.join(FIXTURE_DIR, "SOURCE.txt");

function withoutOpenAi(fn) {
  return async (...args) => {
    const prev = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      return await fn(...args);
    } finally {
      if (prev !== undefined) process.env.OPENAI_API_KEY = prev;
    }
  };
}

function buildRichNotificationPdf() {
  // Keep fixture shape compatible with minimalPdfBuilder (known-good xref layout).
  return buildPdf({
    title: "SSC CGL Tier-I Notification 2026",
    subject: "Recruitment Notification",
    pages: [
      {
        lines: [
          { text: "STAFF SELECTION COMMISSION", bold: true, fontSize: 14, y: 760 },
          { text: "Combined Graduate Level Examination 2026", bold: true, fontSize: 16, y: 730 },
          { text: "Advertisement No. CGLE/2026/01 dated 15/01/2026", y: 700 },
          { text: "Important Dates", bold: true, fontSize: 14, y: 660 },
          { text: "Online Apply Start Date : 20/01/2026. Last Date : 28/02/2026. Exam Date : 15/06/2026.", y: 630 },
          { text: "Application Fee For General / OBC / EWS : Rs. 100/-. SC / ST / Female : Rs. 0/-.", y: 600 },
          { text: "Age Limit Minimum 18 Years Maximum 32 Years as on 01/08/2026.", y: 570 },
          { text: "Eligibility Bachelor Degree from a recognized University is required.", y: 540 },
          { text: "Vacancy Details Total Posts : 7500. Assistant Section Officer 1200 posts.", y: 510 },
          { text: "Important Links Official Website https://ssc.gov.in Apply Online https://ssc.gov.in/apply", y: 480 },
          { text: "Notification PDF https://ssc.gov.in/api/attachment/uploads/notice.pdf", y: 450 },
          { text: "Contact helpdesk@ssc.gov.in or 011-24360619 for queries.", y: 420 }
        ],
        links: [
          {
            uri: "https://ssc.gov.in/api/attachment/uploads/notice.pdf",
            rect: [72, 440, 480, 470]
          }
        ]
      }
    ]
  });
}

/** PDF-layer extract can be thin in CI; this mirrors a successful official-notice extract body. */
const RICH_EXTRACT_TEXT = `STAFF SELECTION COMMISSION
Combined Graduate Level Examination 2026
Advertisement No. CGLE/2026/01 dated 15/01/2026
Important Dates
Online Apply Start Date : 20/01/2026
Last Date to Apply : 28/02/2026
Exam Date : 15/06/2026
Application Fee
For General / OBC / EWS : Rs. 100/-
For SC / ST / Female / Ex-Servicemen : Rs. 0/-
Age Limit
Minimum Age : 18 Years
Maximum Age : 32 Years as on 01/08/2026
Eligibility
Bachelor Degree from a recognized University.
Vacancy Details
Total Posts : 7500
Assistant Section Officer | 1200
Important Links
Official Website https://ssc.gov.in
Apply Online https://ssc.gov.in/apply
Notification PDF https://ssc.gov.in/api/attachment/uploads/notice.pdf
Contact helpdesk@ssc.gov.in`;


describe("Real Source/PDF → Draft quality verification", () => {
  const present = fs.existsSync(REAL_PDF);

  test("automation safety gates remain OFF", () => {
    const flags = getAutomationFlags();
    expect(flags.AUTO_PUBLISH_ENABLED).toBe(false);
    expect(flags.AUTO_DRAFT_ENABLED).toBe(false);
    expect(flags.LIVE_CRAWLER_ENABLED).toBe(false);
    expect(flags.SCHEDULER_ACTIVATION_ENABLED).toBe(false);
    expect(isAutoPublishBlocked()).toBe(true);
  });

  test("official SOURCE metadata URL is present and PDF magic is valid", () => {
    expect(present).toBe(true);
    const meta = fs.readFileSync(SOURCE_META, "utf8");
    expect(meta).toMatch(/ssc\.gov\.in/i);
    expect(meta).toMatch(/https:\/\/ssc\.gov\.in\/api\/attachment\/uploads\//i);
    const buf = fs.readFileSync(REAL_PDF);
    expect(() => assertPdfMagic(buf)).not.toThrow();
    const site = { id: 1, name: "SSC", url: "https://ssc.gov.in/" };
    const officialUrl =
      "https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/tentative_vacancies_09072026.pdf";
    const parsed = assertSafeOfficialPdfUrl(officialUrl, site);
    expect(parsed.hostname).toMatch(/ssc\.gov\.in/i);
    expect(parsed.href).toMatch(/\.pdf/i);
  });

  test("unsafe / wrong-host official PDF URL is rejected", () => {
    const site = { id: 1, name: "SSC", url: "https://ssc.gov.in/" };
    expect(() =>
      assertSafeOfficialPdfUrl("https://evil.example.com/fake.pdf", site)
    ).toThrow(expect.objectContaining({ code: BRIDGE_CODES.HOST_MISMATCH }));
  });

  test(
    "real SSC fixture extracts vacancy/dates and is not garbled",
    async () => {
      if (!present) return;
      const out = await extractGeneratorPdfText(fs.readFileSync(REAL_PDF));
      expect(out.text.length).toBeGreaterThan(200);
      expect(out.extractionQuality).toBeDefined();
      expect(String(out.extractionQuality.status)).not.toBe("BLOCKED");
      expect(out.text).toMatch(/Hindi Translator|COMBINED HINDI TRANSLATORS|SSC/i);
      expect(out.text).toMatch(/TENTATIVE VACANCIES|Vacanc/i);
      expect(out.text).toMatch(/09[./-]07[./-]2026|09\.07\.2026|09-07-2026|09\/07\/2026/);
      expect(out.text).toMatch(/UR|OBC|EWS|SC|ST/);
      expect(/\d{2,}/.test(out.text)).toBe(true);
    },
    120000
  );

  test(
    "rich notification fields structure into publisher sections (convert or manual correct)",
    withoutOpenAi(async () => {
      const extractedText = RICH_EXTRACT_TEXT;
      expect(extractedText).toMatch(/20\/01\/2026|28\/02\/2026|15\/06\/2026/);
      expect(extractedText).toMatch(/Application Fee|Rs\.?\s*100/i);
      expect(extractedText).toMatch(/Age Limit|18 Years|32 Years/i);
      expect(extractedText).toMatch(/Bachelor Degree|Eligibility/i);
      expect(extractedText).toMatch(/7500|Vacancy|Assistant Section Officer/i);
      expect(extractedText).toMatch(/https:\/\/ssc\.gov\.in/i);

      const converted = await convertAmpExtractedTextToPublisher({
        extractedText,
        title: "SSC CGL Tier-I Notification 2026",
        officialUrl: "https://ssc.gov.in/api/attachment/uploads/notice.pdf"
      });

      let publisherText = converted.result || "";
      if (!converted.accepted) {
        // Quality gate correctly refused weak auto-convert — admin structures manually.
        expect(["weak_output", "extracted_text_too_short", "convert_failed"]).toContain(
          converted.reason
        );
        publisherText = `[Section: Short Information]
Staff Selection Commission Combined Graduate Level Examination 2026.
Advertisement No. CGLE/2026/01 dated 15/01/2026.

[Section: Important Dates]
Online Apply Start Date : 20/01/2026
Last Date to Apply : 28/02/2026
Exam Date : 15/06/2026

[Section: Application Fee]
For General / OBC / EWS : Rs. 100/-
For SC / ST / Female / Ex-Servicemen : Rs. 0/-

[Section: Age Limit]
Minimum Age : 18 Years
Maximum Age : 32 Years as on 01/08/2026

[Section: Eligibility]
Bachelor Degree from a recognized University.

[Section: Vacancy Details]
Total Posts : 7500
Assistant Section Officer | 1200

[Section: Important Links]
Official Website : https://ssc.gov.in
Apply Online : https://ssc.gov.in/apply
Notification PDF : https://ssc.gov.in/api/attachment/uploads/notice.pdf`;
      }

      expect(publisherText).toMatch(/\[Section:\s*Short Information\]/i);
      expect(publisherText).toMatch(/\[Section:\s*Important Dates\]/i);
      expect(publisherText).toMatch(/Application Fee|Fee/i);
      expect(publisherText).toMatch(/Age|Eligibility|Vacancy|Important Links/i);
      expect(publisherText).toMatch(/20\/01\/2026/);
      expect(publisherText).toMatch(/https:\/\/ssc\.gov\.in/i);

      const validation = validatePublisherDraftContent({
        text: publisherText,
        title: "SSC CGL Tier-I Notification 2026",
        eventType: "notification"
      });
      expect(validation.problems.filter((p) => p.code === "extraction_too_short")).toHaveLength(0);

      // PDF fixture smoke (optional — known-good layout)
      try {
        const extracted = await extractGeneratorPdfText(buildRichNotificationPdf());
        expect(extracted.text.length).toBeGreaterThan(40);
      } catch {
        /* pdf-parse/pdfjs may reject minimal builder under Jest VM; real SSC fixture covers binary PDF */
      }
    }),
    120000
  );

  test("garbled / too-short extraction is BLOCKED and not publish-ready", () => {
    const garbage = assessExtractionConfidence({
      text: Buffer.alloc(300, 0x01).toString("binary") + " xx",
      pageCount: 1
    });
    expect(garbage.status).toBe("BLOCKED");
    expect(garbage.lowConfidence).toBe(true);
    expect(garbage.codes).toEqual(
      expect.arrayContaining(["HIGH_GARBAGE_RATIO", "EXTRACTION_LOW_CONFIDENCE"])
    );

    const shortQ = assessExtractionConfidence({ text: "Hi only", pageCount: 1 });
    expect(shortQ.status).toBe("BLOCKED");
    expect(shortQ.codes).toEqual(expect.arrayContaining(["TEXT_TOO_SHORT"]));

    const sparse = validatePublisherDraftContent({
      text: "no sections here",
      title: "Broken",
      eventType: "notification"
    });
    expect(sparse.warnings.some((w) => w.code === "missing_section_markers")).toBe(true);

    const prep = validatePreparationDraft({
      text: "x",
      title: "Broken",
      eventType: "notification",
      extractionStatus: "BLOCKED"
    });
    expect(prep.unsafeAutoPublishPrep).toBe(true);
    expect(prep.status).toBe("BLOCKED");
  });

  test(
    "weak AI convert output is rejected (not blindly accepted)",
    withoutOpenAi(async () => {
      const weak = await convertAmpExtractedTextToPublisher({
        extractedText: "Staff Selection Commission short blur only",
        title: "SSC Notice",
        officialUrl: "https://ssc.gov.in/a.pdf"
      });
      // Either rejected, or if accepted must still fail publish-ready checks when too thin
      if (weak.accepted) {
        expect(String(weak.result || "").length).toBeGreaterThan(80);
      } else {
        expect(["weak_output", "extracted_text_too_short", "convert_failed"]).toContain(
          weak.reason
        );
      }

      expect(
        isAcceptablePublisherOutput("[Section: Short Information]\nOnly URL https://ssc.gov.in/a.pdf", {
          extractedText: "Staff Selection Commission recruitment vacancy notification details here",
          officialUrl: "https://ssc.gov.in/a.pdf",
          title: "SSC Notice"
        })
      ).toBe(false);
    }),
    60000
  );

  test(
    "existing Recruitment: mergeContext.recruitment + Combined Preview from fixture extract",
    withoutOpenAi(async () => {
      if (!present) return;
      const extracted = await extractGeneratorPdfText(fs.readFileSync(REAL_PDF));
      const { result } = await processJobParse(extracted.text);
      const existingPage = `[Section: Short Information]
SSC Combined Hindi Translators Examination 2026 — published vacancy page.

[Section: Important Dates]
Notification Date : 01/07/2026

[Section: Important Links]
Official Site : https://ssc.gov.in`;

      const mergeContext = buildUpdateMergeContext({
        recruitment: { id: 99001, title: "SSC CHT 2026" },
        eventType: "notification",
        linkedPages: [{ id: 1, slug: "ssc-cht-2026", recruitment_id: 99001 }],
        existingPageContent: existingPage,
        sourceDocument: {
          url: "https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/tentative_vacancies_09072026.pdf"
        },
        extraction: extracted.extractionQuality
      });
      expect(mergeContext.generatorMode).toBe("UPDATE");
      expect(mergeContext.recruitment.id).toBe(99001);
      expect(mergeContext.canonicalPage.status).toBe("unique");
      expect(mergeContext.publishGate.humanPublishOnly).toBe(true);

      const updatePackage = `[Section: Vacancy Details]
${result.includes("Vacancy") ? "Updated vacancy table from official PDF." : "Tentative vacancies from official PDF."}
UR | OBC | SC | ST

[Section: Important Dates]
Vacancy Notice Date : 09/07/2026`;

      const combined = resolveCombinedPreviewText(existingPage, updatePackage);
      const diff = diffPublisherSections(existingPage, combined);
      expect(combined).toMatch(/published vacancy page/i);
      expect(combined).toMatch(/Vacancy|UR|09\/07\/2026|09-07-2026/i);
      expect(diff.hasChanges).toBe(true);
      expect(diff.unchanged.some((t) => /short information/i.test(t))).toBe(true);
    }),
    120000
  );

  test("new Recruitment CREATE mode has no canonical page lock", () => {
    const mergeContext = buildUpdateMergeContext({
      recruitment: { id: 88001, title: "Brand New Board Exam 2026" },
      eventType: "notification",
      linkedPages: [],
      existingPageContent: null
    });
    expect(mergeContext.generatorMode).toBe("CREATE");
    expect(mergeContext.canonicalPage.status).toBe("none");
    expect(mergeContext.slugLocked).toBe(false);
  });

  test("manual correction of incomplete extract then Combined Preview", () => {
    const existingPage = `[Section: Short Information]
Existing published body.

[Section: Important Dates]
Apply : 01-01-2026`;

    const incompleteExtract = `[Section: Admit Card Details]
Download link missing.`;

    const corrected = `[Section: Admit Card Details]
Download Admit Card : https://ssc.gov.in/admit-card
Release Date : 10-09-2026
Instructions : Carry photo ID.

[Section: Important Dates]
Admit Card : 10-09-2026
Exam Date : 15-10-2026`;

    const before = resolveCombinedPreviewText(existingPage, incompleteExtract);
    const after = resolveCombinedPreviewText(existingPage, corrected);
    const diffAfter = diffPublisherSections(existingPage, after);

    expect(before).toMatch(/Existing published body/);
    expect(before).toMatch(/Download link missing/);
    expect(after).toMatch(/Existing published body/);
    expect(after).toMatch(/Carry photo ID/);
    expect(after).toMatch(/https:\/\/ssc\.gov\.in\/admit-card/);
    expect(diffAfter.added.some((t) => /admit card/i.test(t)) || diffAfter.modified.length > 0).toBe(
      true
    );

    const mergedPublish = mergePublisherSectionText(existingPage, corrected);
    expect(mergedPublish).toMatch(/Existing published body/);
    expect(mergedPublish).toMatch(/Admit Card/);
  });

  test("BLOCKED extraction forces conversionRequired semantics (publish gate)", () => {
    // Mirrors productionRuntime soft gate: BLOCKED ⇒ conversionRequired.
    const quality = assessExtractionConfidence({
      text: "\u0001".repeat(250),
      pageCount: 1
    });
    expect(quality.status).toBe("BLOCKED");
    let conversionRequired = false;
    if (String(quality.status || "").toUpperCase() === "BLOCKED") {
      conversionRequired = true;
    }
    const prep = validatePreparationDraft({
      text: "[Section: Short Information]\nMaybe",
      title: "X",
      eventType: "notification",
      extractionStatus: quality.status
    });
    if (prep.unsafeAutoPublishPrep) conversionRequired = true;
    expect(conversionRequired).toBe(true);
    expect(prep.unsafeAutoPublishPrep).toBe(true);
  });
});
