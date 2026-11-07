"use strict";

/**
 * Final pre-activation completion matrix — fills remaining deterministic gaps.
 * No production writes. Automation remains OFF.
 */

const fs = require("fs");
const path = require("path");

const {
  evaluatePreparationPackage,
  assessExtractionConfidence,
  EXTRACTION_CODES,
  GENERATOR_MODES,
  PERSISTENCE_DECISIONS
} = require("../server/lib/recruitment/preparationPipeline");
const {
  resolveCanonicalFromLinkedPages,
  evaluateSamePagePublishGuard
} = require("../server/lib/recruitment/canonicalPublicPage");
const {
  resolvePublishPolicy,
  PUBLISH_TARGETS,
  isDedicatedStatusPageTarget
} = require("../server/lib/recruitment/lifecyclePublishPolicy");
const {
  deriveAuthoritativeStageFromEvents
} = require("../server/lib/recruitment/authoritativeRecruitmentStage");
const {
  evaluateDocumentRevision
} = require("../server/lib/recruitment/lifecycleDocumentIdentity");
const {
  getAutomationFlags,
  isAutomationDormant,
  isAutoPublishBlocked
} = require("../server/config/automationFlags");
const {
  shouldRunOcr,
  extractGeneratorPdfText
} = require("../server/services/pdfGeneratorExtract.service");
const ROOT = path.join(__dirname, "..");
const REAL_SSC = path.join(
  __dirname,
  "fixtures",
  "generator-pdf",
  "ssc-cht-tentative-vacancies-09072026.pdf"
);

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

const REC = Object.freeze({
  id: 9,
  title: "Police Form 2026",
  advertisement_no: "PF-2026",
  organization: "Board",
  exam_name: "Police Form",
  cycle_year: 2026
});
const PAGE = Object.freeze({ id: 101, slug: "police-form-2026", recruitment_id: 9 });

describe("pre-activation completion matrix", () => {
  test("1-5 lifecycle modes CREATE/UPDATE same canonical page", () => {
    const notification = evaluatePreparationPackage({
      title: "Police Form 2026 Notification",
      content: "Advertisement No. PF-2026 Notification",
      extractedText:
        "Advertisement No. PF-2026 Police Form Recruitment Notification 2026. Apply online https://example.gov.in/n.pdf",
      identity: {
        advertisementNo: "PF-2026",
        organization: "Board",
        examName: "Police Form",
        cycleYear: 2026
      },
      recruitmentCandidates: [],
      linkedPages: [],
      conversionAccepted: true
    });
    expect(notification.generatorMode).toBe(GENERATOR_MODES.CREATE);

    for (const [title, typeHint] of [
      ["Admit Card PF-2026", "admit"],
      ["Answer Key PF-2026", "answer"],
      ["Result PF-2026", "result"],
      ["Correction PF-2026 revised", "correction"]
    ]) {
      const pkg = evaluatePreparationPackage({
        title,
        content: `${title} Advertisement No. PF-2026`,
        extractedText: `${title} Advertisement No. PF-2026 Official document https://example.gov.in/d.pdf`,
        identity: {
          advertisementNo: "PF-2026",
          organization: "Board",
          examName: "Police Form",
          cycleYear: 2026
        },
        recruitment: REC,
        recruitmentCandidates: [REC],
        linkedPages: [PAGE],
        conversionAccepted: true
      });
      expect(pkg.generatorMode).toBe(GENERATOR_MODES.UPDATE);
      expect(pkg.mergeContext && pkg.mergeContext.canonicalPage && pkg.mergeContext.canonicalPage.slug).toBe(
        "police-form-2026"
      );
      expect(pkg.automation.autoPublishImpossible).toBe(true);
      expect(typeHint).toBeTruthy();
    }
  });

  test("6-11 matching/repair decision surfaces", () => {
    const uncertain = evaluatePreparationPackage({
      title: "Some recruitment",
      content: "Police 2026",
      extractedText: "Police recruitment 2026 limited identity",
      identity: { organization: "Board", examName: "Police Form", cycleYear: 2026 },
      recruitmentCandidates: [REC, { ...REC, id: 10, title: "Other" }],
      linkedPages: []
    });
    expect(
      [PERSISTENCE_DECISIONS.NEEDS_MATCHING, PERSISTENCE_DECISIONS.UNBOUND].includes(
        uncertain.matching && uncertain.matching.persistenceDecision
      ) || uncertain.matching.matchLevel !== "HIGH"
    ).toBe(true);

    const downstream = evaluatePreparationPackage({
      title: "Admit Card unknown",
      content: "Admit Card 2026",
      extractedText: "Admit Card download hall ticket 2026",
      recruitmentCandidates: [],
      linkedPages: [],
      conversionAccepted: true
    });
    expect(downstream.matching.persistenceDecision).not.toBe(PERSISTENCE_DECISIONS.CREATE_ELIGIBLE);

    expect(
      evaluateSamePagePublishGuard({
        isLifecycleUpdate: true,
        eventType: "admit_card",
        resolution: resolveCanonicalFromLinkedPages([])
      }).code
    ).toBe("missing_canonical_page");

    expect(resolveCanonicalFromLinkedPages([{ id: 1, slug: "a" }, { id: 2, slug: "b" }]).status).toBe(
      "ambiguous"
    );
    expect(
      evaluateSamePagePublishGuard({
        isLifecycleUpdate: true,
        eventType: "result",
        resolution: resolveCanonicalFromLinkedPages([
          { id: 1, slug: "a", recruitment_id: 9 },
          { id: 2, slug: "b", recruitment_id: 9 }
        ])
      }).allowed
    ).toBe(false);
  });

  test("12-17 extraction/OCR/conversion never silent", () => {
    expect(assessExtractionConfidence({ text: "", errorCode: "EXTRACTION_FAILED" }).status).toBe(
      "BLOCKED"
    );
    expect(shouldRunOcr("")).toBe(true);
    expect(
      assessExtractionConfidence({
        text: "x".repeat(40),
        ocrUsed: true,
        extractionNote: "sparse"
      }).status
    ).not.toBe("PASS");
    const convFail = evaluatePreparationPackage({
      title: "Admit Card PF-2026",
      content: "Admit Card PF-2026",
      extractedText: "Admit Card Advertisement No. PF-2026 download",
      conversionAccepted: false,
      recruitment: REC,
      recruitmentCandidates: [REC],
      linkedPages: [PAGE]
    });
    expect(convFail.reviewSurface.conversionStatus).toBe("failed");
    expect(convFail.reviewSurface.warnings.length).toBeGreaterThan(0);
    expect(EXTRACTION_CODES.OBVIOUS_SCANNED_IMAGE).toBeTruthy();
  });

  test("18-19 page version rollback is removed; stored history is not deleted", () => {
    expect(fs.existsSync(path.join(ROOT, "server/lib/recruitment/pageRestore.js"))).toBe(false);
    // Page Manager is retired; its successor (Standalone Pages) has read-only history, no rollback.
    expect(fs.existsSync(path.join(ROOT, "public/assets/js/admin-page-manager.js"))).toBe(false);
    const pageManagerJs = read("public/assets/js/admin-standalone-pages.js");
    expect(pageManagerJs).not.toContain("openPageVersionHistory");
    expect(pageManagerJs).not.toContain('textContent = "Versions"');
    expect(pageManagerJs).not.toContain('requireText: "RESTORE"');
    expect(pageManagerJs).not.toContain("row-action-btn--restore");
    expect(read("server/lib/enterprise/versionHistory/VersionHistoryService.js")).not.toMatch(/DELETE\s+FROM\s+entity_versions/i);
  });

  test("20-23 event revision + draft ownership UI contracts", () => {
    const stage = deriveAuthoritativeStageFromEvents([
      { id: 1, event_type: "admit_card", status: "superseded", sequence_order: 2 },
      { id: 2, event_type: "admit_card", status: "active", sequence_order: 3 }
    ]);
    expect(stage.eventId).toBe(2);
    expect(stage.excluded.some((e) => e.status === "superseded")).toBe(true);

    const same = evaluateDocumentRevision({
      existingHash: "aaa",
      incomingHash: "aaa",
      existingUpdateId: 7,
      sameListing: true
    });
    expect(same.action).toBe("reuse_duplicate");
    const rev = evaluateDocumentRevision({
      existingHash: "aaa",
      incomingHash: "bbb",
      existingUpdateId: 7,
      sameListing: true
    });
    expect(rev.action).toBe("revision_new_update");

    const draftsUi = read("public/assets/js/admin-generator-drafts.js");
    expect(draftsUi).toContain("listMode === \"draft\"");
    expect(draftsUi).toContain("NOT BOUND");
    expect(draftsUi).toContain("Next Action:");
    expect(draftsUi).not.toMatch(/const mode = String\(row\.generatorMode[\s\S]*if \(mode === \"draft\"\)/);

    const generatorHtml = read("private/generator.html");
    expect(generatorHtml).toContain("CREATE NEW CANONICAL PAGE");
    expect(generatorHtml).toContain("generatorContextNextAction");
    expect(generatorHtml).toContain("generatorContextSlugLock");
  });

  test("24-25 auto-publish impossible + flags OFF + no dedicated status page", () => {
    expect(isAutomationDormant()).toBe(true);
    expect(isAutoPublishBlocked()).toBe(true);
    const flags = getAutomationFlags();
    for (const key of [
      "AUTO_PUBLISH_ENABLED",
      "AUTO_DRAFT_ENABLED",
      "LIVE_CRAWLER_ENABLED",
      "PRODUCTION_MONITORING_ENABLED",
      "RECRUITMENT_PIPELINE_ENABLED",
      "TELEGRAM_DELIVERY_ENABLED",
      "SCHEDULER_ACTIVATION_ENABLED",
      "WORKER_ACTIVATION_ENABLED",
      "CRON_ACTIVATION_ENABLED"
    ]) {
      expect(flags[key]).toBe(false);
    }
    expect(isDedicatedStatusPageTarget(resolvePublishPolicy("admit_card").target)).toBe(false);
    expect(resolvePublishPolicy("result").target).not.toBe(PUBLISH_TARGETS.DEDICATED_STATUS_PAGE);

    const runtime = read("server/lib/recruitment/productionRuntime/index.js");
    const worker = read("server/services/workers/siteWorker.js");
    expect(runtime).not.toMatch(/insertPage\s*\(/);
    expect(runtime).not.toMatch(/updatePageBySlug\s*\(/);
    expect(runtime).not.toMatch(/writeJobHtmlFile\s*\(/);
    expect(worker).not.toMatch(/insertPage\s*\(/);
    expect(worker).not.toMatch(/updatePageBySlug\s*\(/);
    expect(worker).not.toMatch(/writeJobHtmlFile\s*\(/);
  });

  test("browser-facing ownership/repair contracts present when session blocked", () => {
    const ops = read("public/assets/js/admin-recruitment-operations.js");
    const pageMgr = read("public/assets/js/admin-standalone-pages.js");
    const review = read("public/assets/js/admin-recruitment-review-queue.js");
    const gen = read("public/assets/js/generator.js");
    expect(ops).toContain("selectAuthoritativeEventClient");
    expect(ops).toContain("REPAIR REQUIRED");
    // Stage authority and repair live in Recruitment Details; Standalone rows only link there (no manual re-bind).
    expect(pageMgr).toContain("recruitmentDetailHref");
    expect(pageMgr).toContain("Former Recruitment #");
    expect(ops).not.toContain("/api/admin/page-linkages");
    expect(review).toContain("Required human decision");
    expect(gen).toContain("repairNeeded");
    expect(gen).toContain("HUMAN MANUAL PUBLISH");
    expect(gen).toContain("SLUG LOCKED");
  });

  test(
    "real SSC binary PDF extracts without publishing",
    async () => {
      if (!fs.existsSync(REAL_SSC)) return;
      const out = await extractGeneratorPdfText(fs.readFileSync(REAL_SSC));
      expect(String(out.text || "").length).toBeGreaterThan(100);
      const quality = assessExtractionConfidence({
        text: out.text,
        extractionNote: out.extractionNote || null
      });
      expect(["PASS", "WARNING"].includes(quality.status)).toBe(true);
    },
    120000
  );
});
