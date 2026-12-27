"use strict";

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

describe("Recruitment stage selection UI", () => {
  const updates = read("public/assets/js/admin-recruitment-updates.js");
  const generator = read("public/assets/js/generator.js");
  const css = read("public/assets/css/admin/recruitment-updates.css");

  test("Add Stage uses chronological stage cards instead of a dropdown", () => {
    expect(updates).toContain('["short_notification", "Short Notification"');
    expect(updates.indexOf('["short_notification"')).toBeLessThan(updates.indexOf('["notification"'));
    expect(updates.indexOf('["notification"')).toBeLessThan(updates.indexOf('["correction"'));
    expect(updates.indexOf('["admit_card"')).toBeLessThan(updates.indexOf('["answer_key"'));
    expect(updates.indexOf('["result"')).toBeLessThan(updates.indexOf('["final_result"'));
    expect(updates).toContain("rup-stage-card");
    expect(updates).toContain("Homepage Section");
    expect(updates).toContain('["dv", "Document Verification", "Document verification.", "result"]');
    expect(updates).toContain('["medical", "Medical", "Medical examination.", "result"]');
    expect(updates).toContain('["joining", "Joining", "Joining or appointment.", "result"]');
    expect(updates).not.toContain('["dv", "Document Verification", "Document verification.", "document"]');
    expect(updates).toContain("CURRENT");
    expect(updates).toContain("I confirm this is the correct stage for this content");
    expect(updates).toContain("Correct Stage");
    expect(updates).not.toContain('<select id="rupStage"');
    expect(updates).toContain('id="rupStage"');
    expect(updates).not.toContain("rup-stage-card__desc");
    expect(updates).not.toContain("rup-stage-card__home");
    expect(updates).not.toContain("Published earlier");
    expect(updates).not.toContain("Next stage");
    expect(updates).toContain("<dt>Selected Stage</dt>");
    expect(updates).toContain("<dt>Homepage Section</dt>");
    expect(updates).toContain("<dt>Content</dt>");
  });

  test("Correct Stage asks for old stage, correct stage, content, reason and confirmation", () => {
    expect(updates).toContain("Old Stage");
    expect(updates).toContain("Correct Stage");
    expect(updates).toContain("/correct-stage");
    expect(updates).toContain("rupCorrectReason");
    expect(updates).toContain("I confirm this stage correction");
    expect(updates).toContain("stage-corrections");
    expect(updates).toContain("syncCorrectionApply");
    expect(updates).toContain('data-rup-action="correct-stage-apply" disabled');
  });

  test("Generator stage attach uses cards and publish confirmation names stage, homepage section and content", () => {
    expect(generator).toContain("data-gen-stage-choice");
    expect(generator).not.toContain('<select id="generatorStageChoice">');
    expect(generator).toContain("Selected Stage:");
    expect(generator).toContain("Homepage Section:");
    expect(generator).toContain('mappedHomepageSection === "result"');
    expect(generator).toContain("Content:");
    expect(generator).toContain("Select and attach the correct stage before publishing");
    expect(generator).not.toContain("rup-stage-card__desc");
    expect(generator).not.toContain("rup-stage-card__home");
    expect(generator).toContain("generatorStageConfirm");
    expect(generator).toContain("<dt>Selected Stage</dt>");
    expect(generator).toContain("<dt>Homepage Section</dt>");
    expect(generator).toContain("<dt>Content</dt>");
  });

  test("stage cards are responsive", () => {
    expect(css).toContain(".rup-stage-cards");
    expect(css).toContain(".rup-stage-card.is-selected");
    expect(css).toContain("body.admin-saas-v2 .rup-stage-card");
    expect(css).toContain("grid-template-columns: 1fr");
    expect(css).toContain("minmax(148px, 1fr)");
    expect(css).toContain("padding: 0.38rem 0.5rem");
  });
});
