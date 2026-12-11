"use strict";

/**
 * Saved Draft Management filters. Classification uses stored recruitment id and
 * creation.method only — AI Generated and Unknown are not treated as Automatic.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const js = fs.readFileSync(path.join(__dirname, "../public/assets/js/admin-generator-drafts.js"), "utf8");

function fnBody(name) {
  const start = js.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`missing ${name}`);
  return js.slice(start, js.indexOf("\n  function ", start + 10));
}

const sandbox = {};
vm.runInNewContext(
  `${fnBody("draftTypeKey")}\n${fnBody("creationModeKey")}\n${fnBody("draftRowMatches")}\nthis.draftTypeKey = draftTypeKey;\nthis.creationModeKey = creationModeKey;\nthis.draftRowMatches = draftRowMatches;`,
  sandbox
);

const { draftTypeKey, creationModeKey, draftRowMatches } = sandbox;

function row(partial) {
  return {
    id: 10,
    title: "Sample",
    recruitmentId: null,
    creation: { method: "manual", label: "Manual" },
    ...partial
  };
}

describe("saved draft filters", () => {
  test("draft type follows the stored recruitment id and standalone rows have no id", () => {
    expect(draftTypeKey(row({ recruitmentId: 44 }))).toBe("recruitment");
    expect(draftTypeKey(row({ recruitmentId: null }))).toBe("standalone");
    expect(js).toContain("Standalone Page");
    expect(js).toContain("generator-drafts-bar__source-empty");
    expect(js).not.toContain("No recruitment linked");
  });

  test("creation mode is Manual or Automatic only for those stored methods", () => {
    expect(creationModeKey(row({ creation: { method: "manual" } }))).toBe("manual");
    expect(creationModeKey(row({ creation: { method: "automated" } }))).toBe("automatic");
    expect(creationModeKey(row({ creation: { method: "ai_generated" } }))).toBe("unclassified");
    expect(creationModeKey(row({ creation: { method: "unknown" } }))).toBe("unclassified");
    expect(creationModeKey(row({ creation: null }))).toBe("unclassified");
    expect(js).toContain("not guessed into either mode");
    expect(js).not.toContain("Next: Review Draft (correct it, clear the checks), then Open in Generator → Preview → Manual Publish.");
  });

  test("publication, type, mode and exact ids combine without changing the row", () => {
    const recruitment = row({ id: 7, recruitmentId: 90, creation: { method: "automated", label: "Automated" } });
    const standalone = row({ id: 8, recruitmentId: null, creation: { method: "manual", label: "Manual" } });
    const ai = row({ id: 9, recruitmentId: 90, creation: { method: "ai_generated", label: "AI Generated" } });
    const snapshot = JSON.stringify([recruitment, standalone, ai]);

    const all = { status: "all", type: "all", mode: "all", draftId: "", recruitmentId: "" };
    expect(draftRowMatches(recruitment, "draft", all)).toBe(true);
    expect(draftRowMatches(recruitment, "published", { ...all, status: "draft" })).toBe(false);
    expect(draftRowMatches(recruitment, "published", { ...all, status: "published" })).toBe(true);
    expect(draftRowMatches(standalone, "draft", { ...all, type: "standalone" })).toBe(true);
    expect(draftRowMatches(recruitment, "draft", { ...all, type: "standalone" })).toBe(false);
    expect(draftRowMatches(recruitment, "draft", { ...all, type: "recruitment", mode: "automatic" })).toBe(true);
    expect(draftRowMatches(ai, "draft", { ...all, mode: "automatic" })).toBe(false);
    expect(draftRowMatches(ai, "draft", { ...all, mode: "manual" })).toBe(false);
    expect(draftRowMatches(standalone, "draft", { ...all, mode: "manual" })).toBe(true);
    expect(draftRowMatches(recruitment, "draft", { ...all, draftId: "7" })).toBe(true);
    expect(draftRowMatches(standalone, "draft", { ...all, draftId: "7" })).toBe(false);
    expect(draftRowMatches(recruitment, "draft", { ...all, draftId: "70" })).toBe(false);
    expect(draftRowMatches(recruitment, "draft", { ...all, draftId: " 7 " })).toBe(true);
    expect(draftRowMatches(recruitment, "draft", { ...all, recruitmentId: "90" })).toBe(true);
    expect(draftRowMatches(standalone, "draft", { ...all, recruitmentId: "90" })).toBe(false);
    expect(draftRowMatches(ai, "published", { status: "published", type: "recruitment", mode: "all", draftId: "9", recruitmentId: "90" })).toBe(true);
    expect(draftRowMatches(recruitment, "draft", { status: "draft", type: "recruitment", mode: "automatic", draftId: "7", recruitmentId: "91" })).toBe(false);
    expect(JSON.stringify([recruitment, standalone, ai])).toBe(snapshot);
  });

  test("the drafts bar keeps the existing actions and adds clearable filters", () => {
    const rowFn = fnBody("renderBarTableRow");
    expect(rowFn).not.toContain('reviewBtn.textContent = "Review Draft"');
    expect(rowFn).toContain('generatorBtn.textContent = "Open in Generator"');
    expect(rowFn).toContain('openLive.textContent = "Edit live page"');
    expect(rowFn).toContain('publicPageBtn.textContent = "View public page"');
    expect(rowFn).toContain('delBtn.textContent = "Delete"');
    expect(js).toContain('id="generatorDraftsClearFilters"');
    expect(js).toContain("All Types");
    expect(js).toContain("All Modes");
    expect(js).toContain('data-draft-filter="published"');
    expect(js).toContain('data-draft-filter="draft"');
  });
});
