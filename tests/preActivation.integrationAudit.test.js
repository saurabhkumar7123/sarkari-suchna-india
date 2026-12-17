"use strict";

/**
 * Pre-activation integration audit — deterministic readiness matrix.
 * Automation remains OFF. No production activation.
 */

const fs = require("fs");
const path = require("path");

const {
  evaluatePreparationPackage,
  assessExtractionConfidence,
  classifyLifecycleDocument,
  validatePreparationDraft,
  buildUpdateMergeContext,
  buildEventDraftTitle,
  mergePublisherSectionText,
  EXTRACTION_CODES,
  ADVISORY_STATUS,
  GENERATOR_MODES,
  MATCH_LEVELS,
  PERSISTENCE_DECISIONS,
  describeAuthoritativePath
} = require("../server/lib/recruitment/preparationPipeline");
const {
  resolvePublishPolicy,
  PUBLISH_TARGETS,
  isDedicatedStatusPageTarget
} = require("../server/lib/recruitment/lifecyclePublishPolicy");
const {
  evaluateSamePagePublishGuard,
  resolveCanonicalFromLinkedPages
} = require("../server/lib/recruitment/canonicalPublicPage");
const {
  finalizeLifecyclePublish,
  isLifecycleUpdateEvent
} = require("../server/lib/recruitment/lifecycleAtomicPublish");
const {
  FLAG_DEFAULTS,
  getAutomationFlags,
  isAutomationDormant,
  isAutoPublishBlocked,
  canAutoDraft,
  canRunProductionPipeline
} = require("../server/config/automationFlags");
const {
  PUBLISHING_POLICY,
  evaluateManualPublishGate,
  assertAutoPublishDisabled
} = require("../server/lib/productionWorkflow/publishingPolicy");

const ROOT = path.join(__dirname, "..");

const RECRUITMENT_9 = Object.freeze({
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

const PAGE_POLICE_FORM = Object.freeze({
  id: 101,
  slug: "police-form-2026",
  title: "UP Police Constable Recruitment 2026",
  recruitment_id: 9
});

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

describe("pre-activation integration audit", () => {
  describe("A. New vacancy", () => {
    test("NOTIFICATION + NO_MATCH + identity → CREATE_ELIGIBLE CREATE page path", () => {
      const pkg = evaluatePreparationPackage({
        title: "UP Police Constable Recruitment 2026",
        content:
          "Advertisement No. UPPRPB-CONST-2026 UP Police Constable Recruitment Notification 2026 Apply online https://uppbpb.gov.in",
        extractedText:
          "UPPRPB Advertisement No. UPPRPB-CONST-2026 Constable Recruitment 2026 Notification. Posts 10000. Start 01/01/2026 Last 31/01/2026 Fee Rs 100 https://uppbpb.gov.in",
        publisherText: `[Section: Short Information]
UP Police Constable Recruitment 2026
[Section: Important Dates]
Start Date : 01/01/2026
Last Date : 31/01/2026
[Section: Application Fee]
Rs 100
[Section: Vacancy Details]
10000 posts
[Section: Important Links]
https://uppbpb.gov.in/n.pdf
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
      expect(pkg.matching.createEligible).toBe(true);
      expect(pkg.generatorMode).toBe(GENERATOR_MODES.CREATE);
      expect(pkg.automation.autoPublishImpossible).toBe(true);
      expect(resolvePublishPolicy("notification").target).toBe(PUBLISH_TARGETS.NEW_VACANCY_PAGE);
      expect(resolvePublishPolicy("notification").dedicatedStatusPageAllowed).toBe(false);
    });
  });

  describe("B. Medium / ambiguous identity", () => {
    test("uncertain announcement identity → NEEDS_MATCHING, no auto create", () => {
      const pkg = evaluatePreparationPackage({
        title: "Important Police Notice 2026",
        content: "Police recruitment related notice without clear advertisement number",
        extractedText:
          "Important notice regarding police recruitment process. Please visit official website for details https://example.gov.in",
        publisherText: "[Section: Short Information]\nImportant notice\n[Section: Important Links]\nhttps://example.gov.in",
        identity: { organization: "UP Police" },
        recruitmentCandidates: [],
        linkedPages: []
      });
      expect(pkg.matching.createEligible).toBe(false);
      expect([
        PERSISTENCE_DECISIONS.NEEDS_MATCHING,
        PERSISTENCE_DECISIONS.UNBOUND
      ]).toContain(pkg.matching.persistenceDecision);
    });
  });

  describe("C. Admit Card for existing recruitment", () => {
    test("ADMIT_CARD HIGH match → UPDATE locked slug police-form-2026", () => {
      const pkg = evaluatePreparationPackage({
        title: "UP Police Constable Admit Card 2026",
        content: "Admit Card Hall Ticket UPPRPB-CONST-2026 UP Police Constable",
        extractedText:
          "UPPRPB Admit Card Hall Ticket Constable 2026 Advertisement No. UPPRPB-CONST-2026 Exam 15/03/2026 https://uppbpb.gov.in",
        publisherText: `[Section: Short Information]
Admit Card released
[Section: Admit Card Details]
Download admit card
[Section: Important Dates]
Exam Date : 15/03/2026
[Section: Important Links]
https://uppbpb.gov.in/admit.pdf
`,
        identity: {
          advertisementNo: "UPPRPB-CONST-2026",
          organization: "UPPRPB",
          examName: "Constable",
          cycleYear: 2026
        },
        recruitment: RECRUITMENT_9,
        recruitmentCandidates: [RECRUITMENT_9],
        linkedPages: [PAGE_POLICE_FORM],
        existingPageContent: "[Section: Short Information]\nFull vacancy page\n[Section: Vacancy Details]\n10000 posts",
        conversionAccepted: true
      });
      expect(pkg.classification.product_event_type).toBe("ADMIT_CARD");
      expect(pkg.matching.matchLevel).toBe(MATCH_LEVELS.HIGH);
      expect(pkg.matching.persistenceDecision).toBe(PERSISTENCE_DECISIONS.ATTACH);
      expect(pkg.generatorMode).toBe(GENERATOR_MODES.UPDATE);
      expect(pkg.pageMatching.slug).toBe("police-form-2026");
      expect(pkg.mergeContext.slugLocked).toBe(true);
      expect(pkg.draftTitle).toContain("Admit Card");
      expect(resolvePublishPolicy("admit_card").target).toBe(
        PUBLISH_TARGETS.UPDATE_EXISTING_VACANCY_PAGE
      );
      expect(isDedicatedStatusPageTarget(resolvePublishPolicy("admit_card").target)).toBe(false);
    });
  });

  describe("D/E. Result + Answer Key same page", () => {
    test.each([
      ["result", "RESULT", "Result", "Result Merit List Selection List UPPRPB-CONST-2026"],
      ["answer_key", "ANSWER_KEY", "Answer Key", "Answer Key Response Sheet UPPRPB-CONST-2026"]
    ])("%s → NEW draft UPDATE same canonical slug", (eventType, product, label, content) => {
      const pkg = evaluatePreparationPackage({
        title: `UP Police Constable ${label} 2026`,
        content,
        extractedText: `UPPRPB ${label} Constable 2026 Advertisement No. UPPRPB-CONST-2026 https://uppbpb.gov.in`,
        publisherText: `[Section: Short Information]\n${label} released\n[Section: Important Links]\nhttps://uppbpb.gov.in/x.pdf`,
        identity: {
          advertisementNo: "UPPRPB-CONST-2026",
          organization: "UPPRPB",
          examName: "Constable",
          cycleYear: 2026
        },
        recruitment: RECRUITMENT_9,
        recruitmentCandidates: [RECRUITMENT_9],
        linkedPages: [PAGE_POLICE_FORM]
      });
      expect(pkg.classification.product_event_type).toBe(product);
      expect(pkg.generatorMode).toBe(GENERATOR_MODES.UPDATE);
      expect(pkg.pageMatching.slug).toBe("police-form-2026");
      expect(buildEventDraftTitle(RECRUITMENT_9.title, eventType)).toContain(label === "Result" ? "Result" : "Answer Key");
      expect(resolvePublishPolicy(eventType).oneCanonicalPage).toBe(true);
    });
  });

  describe("F. Correction / revision + duplicate hash", () => {
    test("correction policy updates same page; never dedicated status page", () => {
      const policy = resolvePublishPolicy("correction");
      expect(policy.target).toBe(PUBLISH_TARGETS.UPDATE_EXISTING_VACANCY_PAGE);
      expect(policy.dedicatedStatusPageAllowed).toBe(false);
      expect(isLifecycleUpdateEvent("correction")).toBe(true);
    });

    test("same updateId-style reuse is the preparation contract (no endless drafts)", () => {
      const path = describeAuthoritativePath();
      expect(path.live.documentHash).toContain("lifecycleDocumentIdentity");
      expect(path.live.orchestrator).toContain("productionRuntime");
    });
  });

  describe("G. Admit Card without parent", () => {
    test("downstream without match → NEEDS_MATCHING, never CREATE_ELIGIBLE", () => {
      const pkg = evaluatePreparationPackage({
        title: "Admit Card Released",
        content: "Admit Card Hall Ticket available",
        extractedText: "Admit Card Hall Ticket download from official portal https://example.gov.in",
        recruitmentCandidates: [],
        linkedPages: []
      });
      expect(pkg.classification.product_event_type).toBe("ADMIT_CARD");
      expect(pkg.matching.persistenceDecision).toBe(PERSISTENCE_DECISIONS.NEEDS_MATCHING);
      expect(pkg.matching.createEligible).toBe(false);
      expect(pkg.matching.downstreamWithoutParent).toBe(true);
    });
  });

  describe("H/I/J. Page linkage edge cases", () => {
    test("H: page without recruitment still resolvable as unique page row for human repair", () => {
      const orphan = resolveCanonicalFromLinkedPages([
        { id: 55, slug: "police-form-2026", title: "Orphan page", recruitment_id: null }
      ]);
      expect(orphan.status).toBe("unique");
      expect(orphan.page.slug).toBe("police-form-2026");
    });

    test("I: recruitment without page — notification and admit card may each create the one page", () => {
      const createCtx = buildUpdateMergeContext({
        recruitment: RECRUITMENT_9,
        eventType: "notification",
        linkedPages: []
      });
      expect(createCtx.generatorMode).toBe(GENERATOR_MODES.CREATE);
      expect(createCtx.publishGate.createPageAllowedAfterHumanPublish).toBe(true);
      expect(createCtx.publishGate.autoPublishImpossible).toBe(true);

      const admitCtx = buildUpdateMergeContext({
        recruitment: RECRUITMENT_9,
        eventType: "admit_card",
        linkedPages: []
      });
      expect(admitCtx.generatorMode).toBe(GENERATOR_MODES.CREATE);
      expect(admitCtx.publishGate.blockUpdatePublish).toBe(false);
      expect(admitCtx.publishGate.blockReason).toBeNull();
      expect(admitCtx.publishGate.createPageAllowedAfterHumanPublish).toBe(true);
      expect(admitCtx.publishGate.autoPublishImpossible).toBe(true);
    });

    test("J: multiple pages → ambiguous NEVER GUESS", () => {
      const guard = evaluateSamePagePublishGuard({
        oldSlug: "police-form-2026",
        resolution: resolveCanonicalFromLinkedPages([
          PAGE_POLICE_FORM,
          { id: 202, slug: "police-admit-card-2026", recruitment_id: 9 }
        ]),
        isLifecycleUpdate: true,
        eventType: "admit_card"
      });
      expect(guard.allowed).toBe(false);
      expect(String(guard.code || "")).toMatch(/ambiguous|multiple/i);
    });
  });

  describe("K/L. Wrong AI + extraction failure", () => {
    test("K: hallucination unsafe for auto-bind; review still available", () => {
      const v = validatePreparationDraft({
        title: "Admit Card",
        eventType: "admit_card",
        text: "As an AI language model I cannot browse. Lorem ipsum dolor sit amet.",
        extractedText: "UPPRPB Admit Card Hall Ticket Constable 2026 Advertisement details"
      });
      expect(v.unsafeAutoBind).toBe(true);
      expect(v.reviewEnqueueBlocked).toBe(false);
    });

    test("L: extraction failure stays visible with EXTRACTION_LOW_CONFIDENCE/FAILED", () => {
      const q = assessExtractionConfidence({ text: "", errorCode: "OCR_FAILED" });
      expect(q.status).toBe(ADVISORY_STATUS.BLOCKED);
      expect(q.preserveForHumanReview).toBe(true);
      expect(
        q.code === EXTRACTION_CODES.EXTRACTION_FAILED ||
          q.codes.includes(EXTRACTION_CODES.EXTRACTION_FAILED)
      ).toBe(true);

      const pkg = evaluatePreparationPackage({
        title: "Admit Card",
        content: "Admit Card",
        extractionErrorCode: "OCR_FAILED",
        conversionAccepted: false,
        recruitment: RECRUITMENT_9,
        recruitmentCandidates: [RECRUITMENT_9],
        linkedPages: [PAGE_POLICE_FORM]
      });
      expect(pkg.reviewSurface.conversionStatus).toBe("failed");
      expect(pkg.reviewSurface.warnings.length).toBeGreaterThan(0);
    });
  });

  describe("Draft ownership / titles / merge", () => {
    test("draft title differs from recruitment title for event packages", () => {
      expect(buildEventDraftTitle(RECRUITMENT_9.title, "notification")).toBe(
        RECRUITMENT_9.title
      );
      expect(buildEventDraftTitle(RECRUITMENT_9.title, "admit_card")).toBe(
        "UP Police Constable Recruitment 2026 — Admit Card"
      );
      expect(buildEventDraftTitle(RECRUITMENT_9.title, "result")).toBe(
        "UP Police Constable Recruitment 2026 — Result"
      );
    });

    test("merge preserves vacancy content when admit card arrives", () => {
      const merged = mergePublisherSectionText(
        `[Section: Short Information]
Vacancy page
[Section: Vacancy Details]
10000 posts
[Section: Eligibility]
10th pass
`,
        `[Section: Short Information]
Admit Card released
[Section: Admit Card Details]
Download now
`
      );
      expect(merged).toMatch(/Vacancy Details/);
      expect(merged).toMatch(/Eligibility/);
      expect(merged).not.toMatch(/Admit Card Details/);
      expect(merged).toMatch(/Download now/);
    });
  });

  describe("Atomic finalize + repair", () => {
    test("incomplete finalize exposes repairNeeded", async () => {
      jest.resetModules();
      jest.doMock("../server/services/generatorDraft.service", () => ({
        getDraftById: jest.fn().mockResolvedValue({
          id: 42,
          status: "draft",
          recruitment_id: 9,
          recruitment_event_id: 7
        }),
        markDraftPublished: jest.fn().mockRejectedValue(new Error("draft boom"))
      }));
      jest.doMock("../server/services/recruitmentPageLink.service", () => ({
        linkPage: jest.fn()
      }));
      jest.doMock("../server/services/recruitmentEvent.service", () => ({
        getRecruitmentEvent: jest.fn(),
        updateRecruitmentEvent: jest.fn()
      }));
      jest.doMock("../server/repositories/recruitment.repository", () => ({
        patchRecruitment: jest.fn()
      }));

      const { finalizeLifecyclePublish: finalize } = require("../server/lib/recruitment/lifecycleAtomicPublish");
      const result = await finalize({
        savedPageId: 101,
        publishedSlug: "police-form-2026",
        generatorDraftId: 42,
        recruitmentId: 9,
        recruitmentEventId: 7,
        eventType: "admit_card"
      });
      expect(result.ok).toBe(false);
      expect(result.repairNeeded).toBe(true);
      expect(result.incomplete).toBe(true);
      expect(result.repairHint).toMatch(/incomplete/i);
      jest.resetModules();
    });
  });

  describe("Auto-publish security proof", () => {
    test("productionRuntime / preparationPipeline / siteWorker do not call page writers", () => {
      const runtime = read("server/lib/recruitment/productionRuntime/index.js");
      const prep = read("server/lib/recruitment/preparationPipeline/index.js");
      const siteWorker = read("server/services/workers/siteWorker.js");
      for (const src of [runtime, prep, siteWorker]) {
        expect(src).not.toMatch(/pageRepository\.insertPage/);
        expect(src).not.toMatch(/pageRepository\.updatePageBySlug/);
        expect(src).not.toMatch(/writeJobHtmlFile/);
      }
      expect(runtime).toMatch(/AUTO_PUBLISH remains disabled|auto_draft_disabled|publishing remains/i);
    });

    test("DEDICATED_STATUS_PAGE never returned by live policy", () => {
      for (const type of [
        "notification",
        "admit_card",
        "answer_key",
        "result",
        "correction",
        "unknown"
      ]) {
        const policy = resolvePublishPolicy(type);
        expect(policy.target).not.toBe(PUBLISH_TARGETS.DEDICATED_STATUS_PAGE);
        expect(policy.dedicatedStatusPageAllowed).toBe(false);
        expect(policy.autoPublish).toBe(false);
        expect(policy.oneCanonicalPage).toBe(true);
      }
    });

    test("mark-published controller is retired (410) and points to Manual Publish", () => {
      const src = read("server/controllers/admin/generatorDraft.controller.js");
      expect(src).toContain("mark_published_retired");
      expect(src).toContain("res.status(410)");
      expect(src).toContain("Use Generator Preview → Manual Publish");
      expect(src).not.toMatch(/markDraftPublished\(/);
    });

    test("generator blocks unbound lifecycle update publish", () => {
      const src = read("server/controllers/admin/generator.controller.js");
      expect(src).toContain("recruitment_required_for_lifecycle_update");
      expect(src).toContain("canonical_page_guard_unavailable");
    });
  });

  describe("Flags remain OFF", () => {
    const KEYS = Object.keys(FLAG_DEFAULTS).filter((k) => k !== "AUTOMATION_SOURCE_MUTATIONS_ENABLED");

    beforeEach(() => {
      for (const key of KEYS) delete process.env[key];
    });

    test("dormant + auto-publish impossible", () => {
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
      expect(assertAutoPublishDisabled().autoPublishBlocked).toBe(true);
      expect(evaluateManualPublishGate({}).allowed).toBe(false);
      expect(PUBLISHING_POLICY.AUTO_PUBLISH_ENABLED).toBe(false);
    });
  });

  describe("Same canonical slug across stages", () => {
    test("admit → answer key → result keep police-form-2026", () => {
      for (const eventType of ["admit_card", "answer_key", "result"]) {
        const ctx = buildUpdateMergeContext({
          recruitment: RECRUITMENT_9,
          eventType,
          linkedPages: [PAGE_POLICE_FORM]
        });
        expect(ctx.canonicalPage.slug).toBe("police-form-2026");
        expect(ctx.generatorMode).toBe(GENERATOR_MODES.UPDATE);
        expect(ctx.slugLocked).toBe(true);
      }
    });
  });

  describe("UI ownership contracts present", () => {
    test("Draft Manager + Generator + Review Center expose ownership fields", () => {
      const draftsUi = read("public/assets/js/admin-generator-drafts.js");
      const generatorUi = read("public/assets/js/generator.js");
      const reviewUi = read("public/assets/js/admin-recruitment-review-queue.js");
      const generatorHtml = read("private/generator.html");
      // Page Manager is retired: unbound pages → Standalone Pages; recruitment pages → Recruitment Details.
      const standaloneUi = read("public/assets/js/admin-standalone-pages.js");
      const recruitmentUi = read("public/assets/js/admin-recruitment-operations.js");

      expect(draftsUi).toContain("Mode:");
      expect(draftsUi).toContain("Next Action:");
      expect(generatorUi).toContain("UPDATE EXISTING PAGE");
      expect(generatorUi).toContain("CREATE NEW CANONICAL PAGE");
      expect(generatorUi).toContain("CREATE NEW CONTENT");
      expect(generatorUi).toContain("REPAIR REQUIRED");
      expect(generatorUi).toContain("repairNeeded");
      expect(generatorHtml).toContain("generatorContextOwnershipExtra");
      expect(generatorHtml).toContain("CREATE NEW CANONICAL PAGE");
      expect(generatorHtml).toContain("generatorContextNextAction");
      expect(reviewUi).toContain("Extraction");
      expect(reviewUi).toContain("Validation");
      expect(reviewUi).toContain("Generator Mode");
      expect(reviewUi).toContain("Required human decision");
      expect(standaloneUi).toContain("ownershipBadge(own)");
      expect(standaloneUi).toContain("recruitmentDetailHref");
      expect(standaloneUi).toContain('button("History", `data-sp-history=');
      expect(standaloneUi).toContain('button("Restore", `data-sp-restore=');
      expect(recruitmentUi).toContain("selectAuthoritativeEventClient");
      expect(recruitmentUi).toContain("REPAIR REQUIRED");
      expect(draftsUi).toContain("NOT BOUND");
      expect(draftsUi).toContain("listMode === \"draft\"");
    });
  });
});
