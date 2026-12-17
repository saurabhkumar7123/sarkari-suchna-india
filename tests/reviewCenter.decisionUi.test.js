"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "private/admin-recruitment-review-queue.html"), "utf8");
const js = fs.readFileSync(path.join(ROOT, "public/assets/js/admin-recruitment-review-queue.js"), "utf8");
const css = fs.readFileSync(path.join(ROOT, "public/assets/css/admin/recruitment-review-queue.css"), "utf8");

describe("Review Center decision UI", () => {
  test("reject-reason controls are gone and the two review sections are present", () => {
    expect(html).not.toMatch(/id="rrqNotes"/);
    expect(html).not.toMatch(/id="rrqSaveNotes"/);
    expect(html).not.toMatch(/Notes \/ Reject reason/);
    expect(html).toContain("Recruitment &amp; Source Document");
    expect(html).toContain("Recruitment Linking");
    expect(html).toContain("Source Document");
    expect(html).toContain("Save Source Document Privately");
    expect(html).toContain("Gemini API Draft Permission");
    expect(html).toContain("Allow Gemini API Draft");
    expect(html).toContain("Do not allow Gemini API Draft");
    expect(html).toContain('id="rrqGeminiSave"');
    expect(html).toContain("Decision Locked");
    expect(html).toContain('id="rrqGeminiUnlock"');
    expect(html).toContain("Choose existing Recruitment");
    expect(html).toContain("Create new Recruitment");
  });

  test("YES and NO stay selectable until Save, and unlock does not overwrite the saved decision", () => {
    expect(js).toContain('selectGeminiChoice("yes")');
    expect(js).toContain('selectGeminiChoice("no")');
    expect(js).toContain("function saveGeminiDecision()");
    expect(js).toContain("confirmChange: saved === \"yes\" || saved === \"no\"");
    expect(js).toContain("The saved choice stays in effect until you save a new one.");
    expect(js).toContain("function cancelGeminiEdit()");
    expect(js).toContain("if (!confirmed) return;");
    expect(js).toContain("geminiEditMode = false");
    const unlock = js.slice(js.indexOf("function unlockGeminiDecision()"), js.indexOf("function cancelGeminiEdit()"));
    const cancel = js.slice(js.indexOf("function cancelGeminiEdit()"), js.indexOf("async function uploadReviewSource"));
    expect(unlock).not.toContain("apiRequest");
    expect(unlock).not.toContain("gemini-api-decision");
    expect(cancel).not.toContain("apiRequest");
    expect(cancel).not.toContain("gemini-api-decision");
    expect(js).toContain("historyList(nested).length > historyList(direct).length");
    expect(js).not.toContain("function saveNotes");
    expect(js).toContain("Reject requires a reason");
  });

  test("desktop centers the review cards and mobile stacks them", () => {
    expect(css).toContain("width: min(1040px, 100%)");
    expect(css).toContain("margin: 0 auto 1.25rem");
    expect(css).toContain("@media (min-width: 840px)");
    expect(css).toContain("@media (max-width: 640px)");
    expect(css).toContain(".rrq-choice.is-yes.is-selected");
    expect(css).toContain(".rrq-choice.is-no.is-selected");
    expect(css).toContain(".rrq-lock-badge");
  });
});
