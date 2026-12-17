"use strict";

/**
 * Focused UI clarity assertions for Recruitment / Event / Draft / Public Page.
 * Static wiring only — no DB wipe, no automation activation.
 */
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const recruitmentsHtml = read("private/admin-recruitments.html");
const recruitmentsJs = read("public/assets/js/admin-recruitment-operations.js");
const generatorHtml = read("private/generator.html");
const generatorJs = read("public/assets/js/generator.js");
const draftsJs = read("public/assets/js/admin-generator-drafts.js");
const reviewHtml = read("private/admin-recruitment-review-queue.html");
const reviewJs = read("public/assets/js/admin-recruitment-review-queue.js");
// Page Manager is retired; its list lives on as Recruitment Manager → Standalone Pages.
const pageManagerJs = read("public/assets/js/admin-standalone-pages.js");
const draftController = read("server/controllers/admin/generatorDraft.controller.js");
const draftService = read("server/services/generatorDraft.service.js");
const automationFlags = read("server/config/automationFlags.js");
const pageRepo = read("server/repositories/page.repository.js");

describe("Recruitment lifecycle UI clarity", () => {
  test("1–4: Recruitments overview shows Recruitment / Page / Stage / Drafts", () => {
    expect(recruitmentsHtml).toContain('id="recruitmentLifecycleOverview"');
    expect(recruitmentsHtml).toContain("Canonical Public Page");
    expect(recruitmentsHtml).toContain("Current Stage");
    expect(recruitmentsHtml).toContain("Pending Drafts");
    expect(recruitmentsHtml).toContain("Published History");
    expect(recruitmentsJs).toContain("renderLifecycleOverview");
    expect(recruitmentsJs).toContain("/generator?draftId=");
  });

  test("5: Recruitment Draft (read only) shows Event + Canonical Page; linking happens in the Generator / Draft Review", () => {
    expect(recruitmentsHtml).not.toContain('id="draftBindEventSelect"');
    expect(recruitmentsHtml).toContain("Canonical Public Page");
    expect(recruitmentsHtml).toContain("A draft is linked to a recruitment only in the Generator or in Draft Review.");
    expect(recruitmentsJs).toContain("rom-bind__label");
    expect(recruitmentsJs).toContain("Open Generator");
  });

  test("6–7: Generator loads draftId and distinguishes update vs create modes", () => {
    expect(generatorJs).toContain("loadGeneratorDraftFromURL");
    expect(generatorJs).toContain("applyLinkedPublicPageToGenerator");
    expect(generatorJs).toContain("UPDATE EXISTING PAGE");
    expect(generatorJs).toContain("CREATE NEW CANONICAL PAGE");
    expect(generatorJs).toContain("EDITING DRAFT");
    expect(generatorHtml).toContain('id="generatorUpdateContext"');
  });

  test("8: Published draft is not reopened as editable draft", () => {
    expect(draftController).toContain("This draft is already published");
    expect(generatorJs).toContain("Draft already published");
    expect(generatorJs).toContain("This draft is history");
  });

  test("9: Review Center opens Draft Review by draftId and keeps the current decision workspace", () => {
    expect(reviewJs).toContain('params.set("draftId", String(draftId))');
    expect(reviewJs).toContain("Open Draft Review #");
    expect(reviewJs).toContain("Manual Publish (Generator)");
    expect(reviewJs).toContain("Not matched yet");
    expect(reviewHtml).toContain('id="rrqNeedsMatchingSummary"');
    expect(reviewHtml).toContain('id="rrqGeminiHistory"');
    expect(reviewHtml).toContain("Decision History");
    expect(reviewHtml).toContain("Recruitment Linking");
    expect(reviewHtml).toContain("Gemini API Draft Permission");
    expect(reviewJs).toContain("geminiApiDecisionHistory");
    expect(reviewJs).toContain("This update is linked. Choose Gemini API Draft YES or NO below.");
  });

  test("10: Draft Manager shows Recruitment / Event / Public Page context", () => {
    expect(generatorHtml).toContain("Saved Draft Management");
    expect(draftsJs).toContain("Saved Draft Management");
    expect(draftsJs).toContain("Recruitment:");
    expect(draftsJs).toContain("Event:");
    expect(draftsJs).toContain("Public Page:");
    expect(draftsJs).toContain("Open Recruitment");
    expect(draftService).toContain("enrichDraftListRows");
    expect(draftController).toContain("recruitmentTitle");
    expect(draftController).toContain("publicPageSlug");
  });

  test("11: Standalone Pages show linkage without becoming a recruitment workspace", () => {
    expect(pageRepo).toContain("recruitment_id, recruitment_event_id");
    expect(pageManagerJs).toContain("Open Recruitment Details");
    expect(pageManagerJs).toContain("Recruitment #${o.recruitmentId}");
    expect(pageManagerJs).toContain("Former Recruitment #");
    expect(pageManagerJs).not.toContain("Manual Update");
    expect(pageManagerJs).not.toMatch(/Add Stage|startStageUpdate|recruitment-updates/);
  });

  test("12: Automation flags remain false by default", () => {
    expect(automationFlags).toContain("AUTO_PUBLISH_ENABLED: false");
    expect(automationFlags).toContain("AUTO_DRAFT_ENABLED: false");
    expect(automationFlags).toContain("LIVE_CRAWLER_ENABLED: false");
    expect(automationFlags).toContain("PRODUCTION_MONITORING_ENABLED: false");
    expect(automationFlags).toContain("RECRUITMENT_PIPELINE_ENABLED: false");
  });

  test("Save draft keeps form and avoids duplicate create on update", () => {
    expect(generatorJs).toContain("Server draft kept open for editing");
    expect(generatorJs).toContain("setGeneratorDraftId(savedId)");
    expect(generatorJs).not.toContain("Form cleared after park");
  });

  test("Ambiguous canonical pages are flagged, not auto-unlinked", () => {
    expect(recruitmentsJs).toContain("resolve canonical mapping");
    expect(generatorJs).toContain("ambiguous_pages");
    expect(recruitmentsJs).not.toContain("unlinkAllPages");
  });
});
