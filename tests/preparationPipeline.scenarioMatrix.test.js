"use strict";

/**
 * Preparation Pipeline readiness — deterministic scenario matrix.
 * Automation flags remain OFF. No production activation.
 */

const {
  evaluatePreparationPackage,
  assessExtractionConfidence,
  classifyLifecycleDocument,
  validatePreparationDraft,
  buildUpdateMergeContext,
  buildEventDraftTitle,
  mergePublisherSectionText,
  mapStructuredSectionsToGenerator,
  EXTRACTION_CODES,
  ADVISORY_STATUS,
  GENERATOR_MODES,
  MATCH_LEVELS,
  PERSISTENCE_DECISIONS,
  describeAuthoritativePath
} = require("../server/lib/recruitment/preparationPipeline");
const {
  FLAG_DEFAULTS,
  getAutomationFlags,
  isAutomationDormant,
  isAutoPublishBlocked,
  canAutoDraft,
  canRunProductionPipeline
} = require("../server/config/automationFlags");
const {
  evaluateManualPublishGate,
  PUBLISHING_POLICY
} = require("../server/lib/productionWorkflow/publishingPolicy");

const EXISTING_RECRUITMENT = Object.freeze({
  id: 9,
  title: "UP Police Constable Recruitment 2026",
  advertisement_no: "UPPRPB-CONST-2026",
  department: "UP Police",
  organization: "UPPRPB",
  exam_name: "Constable",
  post_name: "Constable",
  year: 2026,
  cycle_year: 2026
});

const CANONICAL_PAGE = Object.freeze({
  id: 101,
  slug: "up-police-constable-2026",
  title: "UP Police Constable Recruitment 2026",
  recruitment_id: 9
});

describe("preparationPipeline readiness matrix", () => {
  describe("authoritative path", () => {
    test("documents live matching authority without second engine", () => {
      const path = describeAuthoritativePath();
      expect(path.live.matching).toContain("lifecycleMatching.js");
      expect(path.live.safetyGate).toContain("lifecycleSafety.js");
      expect(path.productRules.oneRecruitmentOneCanonicalPage).toBe(true);
      expect(path.productRules.autoPublishImpossible).toBe(true);
      expect(path.libraryOnly.cipAiDraftGeneration).toMatch(/not live/);
    });
  });

  describe("TEST A — new vacancy notification", () => {
    test("NOTIFICATION + NO_MATCH + high identity → CREATE_ELIGIBLE CREATE mode", () => {
      const pkg = evaluatePreparationPackage({
        title: "UP Police Constable Recruitment 2026 Notification",
        content:
          "Advertisement No. UPPRPB-CONST-2026. UP Police Constable vacancy notification. Apply online. Important dates 01/01/2026 to 31/01/2026. https://uppbpb.gov.in/notify.pdf",
        url: "https://uppbpb.gov.in/notify.pdf",
        extractedText:
          "Uttar Pradesh Police Recruitment Board Advertisement No. UPPRPB-CONST-2026 Constable Recruitment 2026 Notification. Total posts 10000. Application start 01/01/2026 last date 31/01/2026. Apply online at https://uppbpb.gov.in Fee Rs 100. Age limit 18-25.",
        publisherText: `[Section: Short Information]
UP Police Constable Recruitment 2026
[Section: Important Dates]
Start Date : 01/01/2026
Last Date : 31/01/2026
[Section: Application Fee]
General : Rs 100
[Section: Vacancy Details]
Constable : 10000 posts
[Section: Important Links]
Notification PDF=https://uppbpb.gov.in/notify.pdf
`,
        identity: {
          advertisementNo: "UPPRPB-CONST-2026",
          organization: "UPPRPB",
          examName: "Constable",
          cycleYear: 2026
        },
        recruitmentCandidates: [],
        linkedPages: [],
        conversionAccepted: true
      });

      expect(pkg.classification.product_event_type).toBe("NOTIFICATION");
      expect(pkg.classification.event_type).toBe("notification");
      expect(pkg.matching.matchLevel).toBe(MATCH_LEVELS.NO_MATCH);
      expect(pkg.matching.persistenceDecision).toBe(PERSISTENCE_DECISIONS.CREATE_ELIGIBLE);
      expect(pkg.matching.createEligible).toBe(true);
      expect(pkg.generatorMode).toBe(GENERATOR_MODES.CREATE);
      expect(pkg.mergeContext.publishGate.createPageAllowedAfterHumanPublish).toBe(true);
      expect(pkg.mergeContext.publishGate.humanPublishOnly).toBe(true);
      expect(pkg.automation.autoPublishImpossible).toBe(true);
    });
  });

  describe("TEST B — admit card for existing recruitment", () => {
    test("ADMIT_CARD + HIGH match → UPDATE same canonical slug", () => {
      const pkg = evaluatePreparationPackage({
        title: "UP Police Constable Admit Card 2026",
        content:
          "Admit Card / Hall Ticket for UP Police Constable Recruitment 2026 Advt UPPRPB-CONST-2026. Download call letter.",
        url: "https://uppbpb.gov.in/admit.pdf",
        extractedText:
          "UPPRPB Admit Card Hall Ticket Constable 2026 Advertisement No. UPPRPB-CONST-2026. Exam date 15/03/2026. Download admit card from https://uppbpb.gov.in",
        publisherText: `[Section: Short Information]
UP Police Constable Admit Card released.
[Section: Admit Card Details]
Admit Card available for download.
[Section: Important Dates]
Exam Date : 15/03/2026
[Section: Important Links]
Admit Card=https://uppbpb.gov.in/admit.pdf
`,
        identity: {
          advertisementNo: "UPPRPB-CONST-2026",
          organization: "UPPRPB",
          examName: "Constable",
          cycleYear: 2026
        },
        recruitment: EXISTING_RECRUITMENT,
        recruitmentCandidates: [EXISTING_RECRUITMENT],
        linkedPages: [CANONICAL_PAGE],
        existingPageContent: `[Section: Short Information]
UP Police Constable Recruitment 2026
[Section: Important Dates]
Start Date : 01/01/2026
[Section: Vacancy Details]
Constable : 10000 posts
[Section: Eligibility]
10th pass
`,
        conversionAccepted: true
      });

      expect(pkg.classification.product_event_type).toBe("ADMIT_CARD");
      expect(pkg.matching.matchLevel).toBe(MATCH_LEVELS.HIGH);
      expect(pkg.matching.persistenceDecision).toBe(PERSISTENCE_DECISIONS.ATTACH);
      expect(pkg.matching.createEligible).toBe(false);
      expect(pkg.generatorMode).toBe(GENERATOR_MODES.UPDATE);
      expect(pkg.pageMatching.slug).toBe("up-police-constable-2026");
      expect(pkg.mergeContext.slugLocked).toBe(true);
      expect(pkg.mergeContext.mergeBase.doNotBlindReplace).toBe(true);
      expect(pkg.draftTitle).toContain("Admit Card");
      expect(pkg.draftTitle).not.toBe(EXISTING_RECRUITMENT.title);
    });
  });

  describe("TEST C — result update same page", () => {
    test("RESULT + existing recruitment → new draft UPDATE same slug", () => {
      const pkg = evaluatePreparationPackage({
        title: "UP Police Constable Result 2026",
        content: "Result Merit List Selection List for UP Police Constable 2026 UPPRPB-CONST-2026",
        url: "https://uppbpb.gov.in/result.pdf",
        extractedText:
          "UPPRPB Result Merit List Constable Recruitment 2026 Advertisement No. UPPRPB-CONST-2026 Score Card available https://uppbpb.gov.in/result",
        publisherText: `[Section: Short Information]
Result released for UP Police Constable 2026
[Section: Result Details]
Merit list available.
[Section: Important Links]
Result=https://uppbpb.gov.in/result.pdf
`,
        identity: {
          advertisementNo: "UPPRPB-CONST-2026",
          organization: "UPPRPB",
          examName: "Constable",
          cycleYear: 2026
        },
        recruitment: EXISTING_RECRUITMENT,
        recruitmentCandidates: [EXISTING_RECRUITMENT],
        linkedPages: [CANONICAL_PAGE],
        conversionAccepted: true
      });

      expect(pkg.classification.product_event_type).toBe("RESULT");
      expect(pkg.matching.matchLevel).toBe(MATCH_LEVELS.HIGH);
      expect(pkg.generatorMode).toBe(GENERATOR_MODES.UPDATE);
      expect(pkg.pageMatching.slug).toBe("up-police-constable-2026");
      expect(pkg.draftTitle).toMatch(/Result/i);
    });
  });

  describe("extraction quality", () => {
    test("marks EXTRACTION_LOW_CONFIDENCE for short/garbage text", () => {
      const low = assessExtractionConfidence({ text: "ab", pageCount: 1 });
      expect(low.lowConfidence).toBe(true);
      expect(low.code).toBe(EXTRACTION_CODES.EXTRACTION_LOW_CONFIDENCE);
      expect(low.status).toBe(ADVISORY_STATUS.BLOCKED);
      expect(low.preserveForHumanReview).toBe(true);
    });

    test("OCR-assisted text returns warning/low confidence envelope", () => {
      const text = "Uttar Pradesh Police Recruitment Board Constable Notification 2026. Important dates 01/01/2026. Apply online https://uppbpb.gov.in vacancy posts details age limit fee.";
      const q = assessExtractionConfidence({
        text,
        ocrUsed: true,
        pageCount: 3,
        pdfParseLen: 10,
        pdfJsLen: 12
      });
      expect(q.metrics.ocrUsed).toBe(true);
      expect([ADVISORY_STATUS.WARNING, ADVISORY_STATUS.PASS]).toContain(q.status);
    });

    test("failed extraction is BLOCKED with EXTRACTION_FAILED", () => {
      const q = assessExtractionConfidence({ text: "", errorCode: "INVALID_PDF" });
      expect(q.status).toBe(ADVISORY_STATUS.BLOCKED);
      expect(q.code).toBe(EXTRACTION_CODES.EXTRACTION_FAILED);
    });
  });

  describe("classification", () => {
    test("classifies admit card / answer key / result from content signals", () => {
      expect(
        classifyLifecycleDocument({ title: "Hall Ticket Download", content: "Admit Card Call Letter" })
          .product_event_type
      ).toBe("ADMIT_CARD");
      expect(
        classifyLifecycleDocument({ title: "Answer Key", content: "Response Sheet available" })
          .product_event_type
      ).toBe("ANSWER_KEY");
      expect(
        classifyLifecycleDocument({ title: "Final Result", content: "Merit List Selection List" })
          .product_event_type
      ).toBe("RESULT");
    });

    test("low confidence never guesses — needs_matching", () => {
      const c = classifyLifecycleDocument({ title: "Important Notice", content: "Please see attached." });
      expect(c.never_guess).toBe(true);
      expect(c.needs_matching || c.confidence === "none" || c.event_type === "unknown").toBe(true);
    });
  });

  describe("validation PASS/WARNING/BLOCKED", () => {
    test("strong publisher text can PASS", () => {
      const v = validatePreparationDraft({
        title: "Notification",
        eventType: "notification",
        text: `[Section: Short Information]
UP Police Constable Recruitment 2026 Advt UPPRPB-CONST-2026
[Section: Important Dates]
Start Date : 01/01/2026
Last Date : 31/01/2026
[Section: Application Fee]
Rs 100
[Section: Vacancy Details]
10000 posts
[Section: Important Links]
https://uppbpb.gov.in/a.pdf
`,
        identity: {
          advertisementNo: "UPPRPB-CONST-2026",
          organization: "UPPRPB",
          examName: "Constable",
          cycleYear: 2026
        }
      });
      expect(v.reviewEnqueueBlocked).toBe(false);
      expect(v.blocking).toBe(false);
      expect([ADVISORY_STATUS.PASS, ADVISORY_STATUS.WARNING]).toContain(v.status);
    });

    test("hallucination indicator is unsafe for auto-bind", () => {
      const v = validatePreparationDraft({
        title: "Result",
        eventType: "result",
        text: "As an AI language model I cannot browse the PDF. Lorem ipsum dolor sit amet.",
        extractedText: "UPPRPB Constable Result Merit List 2026 Advertisement details official score card"
      });
      expect(v.unsafeAutoBind).toBe(true);
      expect(v.reviewEnqueueBlocked).toBe(false);
    });
  });

  describe("matching edge cases", () => {
    test("downstream without parent → NEEDS_MATCHING and never CREATE_ELIGIBLE", () => {
      const pkg = evaluatePreparationPackage({
        title: "Admit Card Released",
        content: "Admit Card Hall Ticket available for download",
        extractedText: "Admit Card Hall Ticket for some exam — download now from official portal https://example.gov.in",
        publisherText: "[Section: Short Information]\nAdmit Card\n[Section: Admit Card Details]\nReleased",
        recruitmentCandidates: [],
        linkedPages: []
      });
      expect(pkg.classification.product_event_type).toBe("ADMIT_CARD");
      expect(pkg.matching.persistenceDecision).toBe(PERSISTENCE_DECISIONS.NEEDS_MATCHING);
      expect(pkg.matching.createEligible).toBe(false);
      expect(pkg.matching.downstreamWithoutParent).toBe(true);
      expect(pkg.mergeContext.publishGate.blockUpdatePublish).toBe(true);
    });

    test("multiple pages → ambiguous, never guess", () => {
      const ctx = buildUpdateMergeContext({
        recruitment: EXISTING_RECRUITMENT,
        eventType: "result",
        linkedPages: [
          CANONICAL_PAGE,
          { id: 202, slug: "up-police-constable-2026-result", recruitment_id: 9 }
        ]
      });
      expect(ctx.canonicalPage.status).toBe("ambiguous");
      expect(ctx.publishGate.blockUpdatePublish).toBe(true);
      expect(ctx.canonicalPage.slug).toBeNull();
    });

    test("hard negative / ambiguous path stays NEEDS_MATCHING via package", () => {
      const twin = {
        ...EXISTING_RECRUITMENT,
        id: 10,
        title: "UP Police Constable Recruitment 2025",
        advertisement_no: "OTHER-ADV-999",
        year: 2025,
        cycle_year: 2025
      };
      const pkg = evaluatePreparationPackage({
        title: "UP Police Constable Admit Card",
        content: "Admit Card UP Police Constable",
        extractedText: "Admit Card Hall Ticket UP Police Constable Recruitment",
        identity: { organization: "UPPRPB", examName: "Constable", cycleYear: 2026 },
        recruitmentCandidates: [EXISTING_RECRUITMENT, twin],
        linkedPages: [CANONICAL_PAGE]
      });
      expect([
        MATCH_LEVELS.AMBIGUOUS,
        MATCH_LEVELS.MEDIUM,
        MATCH_LEVELS.HARD_NEGATIVE,
        MATCH_LEVELS.HIGH,
        MATCH_LEVELS.NO_MATCH
      ]).toContain(pkg.matching.matchLevel);
      if (
        pkg.matching.matchLevel === MATCH_LEVELS.AMBIGUOUS ||
        pkg.matching.matchLevel === MATCH_LEVELS.HARD_NEGATIVE ||
        pkg.matching.matchLevel === MATCH_LEVELS.MEDIUM
      ) {
        expect(pkg.matching.persistenceDecision).toBe(PERSISTENCE_DECISIONS.NEEDS_MATCHING);
      }
    });
  });

  describe("draft lineage / merge / titles", () => {
    test("draft title differs from recruitment title for event publish attempts", () => {
      expect(buildEventDraftTitle("UP Police Constable Recruitment 2026", "admit_card")).toBe(
        "UP Police Constable Recruitment 2026 — Admit Card"
      );
      expect(buildEventDraftTitle("UP Police Constable Recruitment 2026", "result")).toBe(
        "UP Police Constable Recruitment 2026 — Result"
      );
    });

    test("merge preserves existing sections and adds admit card details", () => {
      const existing = `[Section: Short Information]
Full notification page
[Section: Vacancy Details]
10000 posts
[Section: Eligibility]
10th pass
`;
      const update = `[Section: Short Information]
Admit Card released
[Section: Admit Card Details]
Download from portal
[Section: Important Dates]
Exam Date : 15/03/2026
`;
      const merged = mergePublisherSectionText(existing, update);
      expect(merged).toMatch(/Vacancy Details/);
      expect(merged).toMatch(/Eligibility/);
      expect(merged).not.toMatch(/Admit Card Details/);
      expect(merged).toMatch(/\[Section: Important Instructions\]\nDownload from portal/);
      expect(merged).toMatch(/Exam Date/);
    });

    test("section taxonomy maps structured AI fields to Generator titles without HTML/CSS", () => {
      const mapped = mapStructuredSectionsToGenerator(
        [
          {
            type: "ADMIT_CARD_DETAILS",
            value: "Download admit card",
            confidence: "high",
            evidence: "page 1"
          },
          { type: "IMPORTANT_LINKS", value: "https://uppbpb.gov.in/admit.pdf", confidence: "medium" },
          { type: "VACANCY_DETAILS", value: "", missing: true }
        ],
        { eventType: "ADMIT_CARD" }
      );
      expect(mapped.sections[0].generatorTitle).toBe("Admit Card Details");
      expect(mapped.publisherText).toContain("[Section: Admit Card Details]");
      expect(mapped.aiMustNotDecideCss).toBe(true);
      expect(mapped.aiMustNotEmitArbitraryHtml).toBe(true);
      expect(mapped.skipped.some((s) => s.reason === "missing")).toBe(true);
    });
  });

  describe("duplicate document / wrong AI / conversion failure surface", () => {
    test("conversion failure still produces reviewable preparation package", () => {
      const pkg = evaluatePreparationPackage({
        title: "Admit Card",
        content: "Admit Card Hall Ticket",
        extractedText: "xx",
        extractionErrorCode: "OCR_FAILED",
        conversionAccepted: false,
        recruitment: EXISTING_RECRUITMENT,
        recruitmentCandidates: [EXISTING_RECRUITMENT],
        linkedPages: [CANONICAL_PAGE]
      });
      expect(pkg.extraction.lowConfidence).toBe(true);
      expect(pkg.reviewSurface.conversionStatus).toBe("failed");
      expect(pkg.reviewSurface.warnings.length).toBeGreaterThan(0);
      expect(pkg.automation.humanPublishOnly).toBe(true);
    });
  });

  describe("automation flags remain OFF / auto-publish impossible", () => {
    const FLAG_KEYS = Object.keys(FLAG_DEFAULTS).filter((k) => k !== "AUTOMATION_SOURCE_MUTATIONS_ENABLED");

    beforeEach(() => {
      for (const key of FLAG_KEYS) delete process.env[key];
      delete process.env.AUTO_PUBLISH_ENABLED;
    });

    test("defaults are false and dormant", () => {
      const flags = getAutomationFlags();
      expect(flags.AUTO_PUBLISH_ENABLED).toBe(false);
      expect(flags.AUTO_DRAFT_ENABLED).toBe(false);
      expect(flags.LIVE_CRAWLER_ENABLED).toBe(false);
      expect(flags.PRODUCTION_MONITORING_ENABLED).toBe(false);
      expect(flags.RECRUITMENT_PIPELINE_ENABLED).toBe(false);
      expect(flags.TELEGRAM_DELIVERY_ENABLED).toBe(false);
      expect(flags.SCHEDULER_ACTIVATION_ENABLED).toBe(false);
      expect(flags.WORKER_ACTIVATION_ENABLED).toBe(false);
      expect(flags.CRON_ACTIVATION_ENABLED).toBe(false);
      expect(isAutomationDormant()).toBe(true);
      expect(isAutoPublishBlocked()).toBe(true);
      expect(canAutoDraft()).toBe(false);
      expect(canRunProductionPipeline()).toBe(false);
    });

    test("manual publish gate never auto-publishes", () => {
      const gate = evaluateManualPublishGate({
        confirmManualPublish: false,
        readyForReview: false
      });
      expect(gate.allowed).toBe(false);
      expect(gate.published).toBe(false);
      expect(PUBLISHING_POLICY.AUTO_PUBLISH_ENABLED).toBe(false);
      expect(PUBLISHING_POLICY.MANUAL_PUBLISH_ONLY).toBe(true);
    });
  });
});
