"use strict";

/**
 * Static contract: Review Center decision-tree UI + Approve≠Publish guidance.
 * Hardens existing canonical workflow — does not invent a parallel path.
 */

const fs = require("fs");
const path = require("path");
const {
  getAutomationFlags,
  isAutoPublishBlocked
} = require("../server/config/automationFlags");

function read(rel) {
  return fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
}

describe("reviewQueue.decisionTree.hardening", () => {
  const html = read("private/admin-recruitment-review-queue.html");
  const js = read("public/assets/js/admin-recruitment-review-queue.js");
  const ctrl = read("server/controllers/admin/recruitmentReviewQueue.controller.js");
  const preview = read("server/controllers/public/misc.controller.js");
  const mon = read("public/assets/js/admin-monitoring.js");
  const merge = read("server/lib/recruitment/preparationPipeline/structuredNormalizeMerge.js");

  test("decision tree YES confirms an existing recruitment; NO rejects or ignores", () => {
    expect(html).toContain("data-rrq-branch=\"yes\"");
    expect(html).toContain("data-rrq-branch=\"no\"");
    expect(html).toContain("rrqStepAttach");
    expect(html).toContain("rrqStepAlternate");
    expect(html).toContain('data-match-action="attach"');
    expect(html).toContain(">Confirm<");
    expect(html).toContain('data-match-action="reject"');
    expect(html).toContain('data-match-action="standalone"');
    expect(html).toContain(">Ignore<");
    expect(html).not.toContain('data-match-action="create_parent"');
    expect(js).toContain("fillDecisionTerminal");
    expect(js).toContain("This review is finished");
    expect(js).not.toContain("create one draft with Gemini");
    expect(js).toContain("matchingBranch");
    expect(js).toContain("persistMatchIntent");
    expect(js).toContain("restoreMatchIntentForItem");
    expect(js).toContain("resolveUiPhase");
    expect(js).toContain("syncMatchIntentUrl");
    const stateJs = read("public/assets/js/admin-rrq-workflow-state.js");
    expect(stateJs).toContain("match_intent");
    expect(stateJs).toContain("resolvePhase");
  });

  test("workflow-state helper is loaded before RRQ script", () => {
    expect(html).toContain("admin-rrq-workflow-state.js");
    const stateIdx = html.indexOf("admin-rrq-workflow-state.js");
    const rrqIdx = html.indexOf("admin-recruitment-review-queue.js");
    expect(stateIdx).toBeGreaterThan(-1);
    expect(rrqIdx).toBeGreaterThan(stateIdx);
  });

  test("pipeline strip SOURCE→UPDATE→RECRUITMENT→DRAFT→PREVIEW→PUBLISH", () => {
    expect(html).toContain("rrqTreePipeline");
    expect(html).toContain('data-rrq-pipe="source"');
    expect(html).toContain('data-rrq-pipe="publish"');
    expect(js).toContain("syncPipelineHighlight");
  });

  test("post-match / approve copy includes Approve before Manual Publish", () => {
    expect(html).toContain("Edit Draft / Combined Preview");
    expect(html).toContain("Approve (not publish)");
    expect(html).toContain("Manual Publish (Generator)");
    expect(html.indexOf("Approve (not publish)")).toBeLessThan(html.indexOf("Manual Publish (Generator)"));
    expect(ctrl).toMatch(/YES → Select existing Recruitment → Confirm/);
    expect(ctrl).toMatch(/Reject \(notes required\) or Ignore/);
    expect(ctrl).not.toMatch(/create one replacement draft here/);
    expect(ctrl).toMatch(/Approve केवल editorial approval/);
  });

  test("Edit Draft opens that recruitment's draft and Combined Preview; Manual Publish does not open the draft list", () => {
    expect(js).toContain('params.set("draftId", String(draftId))');
    expect(js).toContain('params.set("recruitmentId", recruitmentId)');
    expect(js).toContain('params.set("preview", "combined")');
    expect(js).toContain('params.set("review", "draft")');
    expect(js).not.toContain('link.href = "/generator#drafts"');
    expect(html).toContain('id="rrqEditDraftLink"');
    expect(html).toContain('id="rrqManualPublishLink"');
    expect(html).not.toContain("Raw Notice");
    expect(html).not.toContain("Processor Output");
    expect(html).toContain('data-rrq-branch="yes"');
    expect(html).toContain('data-action="approve"');
    expect(html).toContain('data-action="reject"');
    expect(html).toContain('data-action="under-review"');
  });

  test("Combined Preview marks NEW / CHANGED / UNCHANGED", () => {
    expect(preview).toContain("preview-change-badge--unchanged");
    expect(preview).toContain('data-preview-change="${change}"');
    expect(preview).toContain("UNCHANGED");
    expect(preview).toContain("Approve does not publish");
  });

  test("REMOVE never automatic in structured merge", () => {
    expect(merge).toMatch(/allowRemove\s*===\s*true/);
    expect(merge).toMatch(/removeKeys/);
  });

  test("Monitoring Open Review preserves update_id; Manual Publish labeled", () => {
    expect(mon).toContain('reviewParams.set("update_id"');
    expect(mon).toContain("Open Review");
    expect(mon).toMatch(/>Site</);
    expect(mon).toContain("Manual Publish");
    expect(mon).not.toMatch(/label: \"Publish\"\s*\}/);
  });

  test("automation safety flags remain OFF", () => {
    const flags = getAutomationFlags();
    expect(flags.AUTO_PUBLISH_ENABLED).toBe(false);
    expect(isAutoPublishBlocked()).toBe(true);
    expect(flags.AUTO_DRAFT_ENABLED).toBe(false);
    expect(flags.LIVE_CRAWLER_ENABLED).toBe(false);
    expect(flags.SCHEDULER_ACTIVATION_ENABLED).toBe(false);
    expect(flags.TELEGRAM_DELIVERY_ENABLED).toBe(false);
  });
});
