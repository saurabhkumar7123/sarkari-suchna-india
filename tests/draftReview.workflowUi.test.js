"use strict";

/**
 * Draft Review workflow UI contracts.
 * - The Generator no longer hosts the review / validation panels, but keeps its editing,
 *   formatting, preview, save and Manual Publish controls.
 * - The saved-drafts listing edits an unpublished draft only through Open in Generator → /generator?draftId=<id>.
 *   Published rows still open their review record at /generator?draftId=<id>&recruitmentId=<id>&review=draft.
 * - Draft Review (Template Builder #draft=<id>) hosts content correction, source evidence,
 *   Template Builder checks, Manual Publish checks, every readiness check and the 4 checks done
 *   only at Manual Publish, and the review status.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const fnBody = (src, name) => {
  const start = src.indexOf(`function ${name}(`);
  expect([name, start > -1]).toEqual([name, true]);
  const ends = ["\n  function ", "\n  async function ", "\nfunction ", "\nasync function "].map((m) => src.indexOf(m, start + 10)).filter((x) => x > -1);
  return src.slice(start, ends.length ? Math.min(...ends) : undefined);
};

describe("Generator: review panels removed, editing / preview / publish kept", () => {
  const html = read("private/generator.html");
  const js = read("public/assets/js/generator.js");

  test.each([
    ['id="generatorReviewEvidence"', "Source evidence &amp; review flags"],
    ['id="generatorTemplateChecks"', "Template Builder checks"],
    ['id="generatorPublishChecks"', "Manual Publish checks</h3>"],
    ['id="generatorPublishReadiness"', "Checked only at Manual Publish"]
  ])("%s is gone", (id, heading) => {
    expect(html).not.toContain(id);
    expect(html).not.toContain(heading);
  });

  test("the panel renderers and their duplicate decision controls are gone from generator.js", () => {
    for (const name of [
      "renderGeneratorReviewEvidence",
      "loadTemplateBuilderChecks",
      "renderManualPublishChecks",
      "setGeneratorFormDate",
      "resolveGeneratorDateConflict",
      "resolveGeneratorLinkConflict",
      "renderGeneratorReviewFlags"
    ])
      expect([name, js.includes(name)]).toEqual([name, false]);
    expect(js).not.toMatch(/date-conflicts\/resolve|link-conflicts\/resolve|publish-readiness/);
  });

  test("Generator editing, formatting, preview, save and Manual Publish controls are unchanged", () => {
    for (const id of ['id="title"', 'id="data"', 'id="sectionEditorRoot"', 'id="editorModeVisual"', 'id="editorModeRaw"', 'id="previewBtn"', 'id="saveDraftBtn"', 'id="savePageBtn"', 'id="previewFrame"', 'id="generatorDraftId"', 'id="generatorUpdateContext"'])
      expect([id, html.includes(id)]).toEqual([id, true]);
    for (const id of ['id="aiConvertBtn"', 'id="pdfExtractSection"', 'id="pdfFile"', 'id="pdfUploadBtn"'])
      expect([id, html.includes(id)]).toEqual([id, false]);
    expect(js).toContain('document.getElementById("savePageBtn")?.addEventListener("click", () => generatePage());');
    expect(js).toContain('document.getElementById("previewBtn")?.addEventListener("click", () => updatePreview());');
    expect(js).toContain("const checks = await fetchCombinedPublishPreview(editorText);");
    expect(fnBody(js, "fetchCombinedPublishPreview")).toContain("/publish-preview");
    expect(js).toContain("...buildGeneratorDraftIdPayloadField(");
  });

  test("the Generator links back to Draft Review instead of duplicating it", () => {
    expect(html).toContain('id="generatorDraftReviewLink"');
    expect(fnBody(js, "renderDraftReviewLink")).toContain("link.href = draftReviewHref(id, row.recruitmentId, linkedReview);");
    expect(fnBody(js, "draftReviewHref")).toContain("`/generator?draftId=${id}${recruitment}&review=draft${review}`");
    expect(fnBody(js, "draftReviewHref")).not.toContain("/admin/template-builder");
    expect(fnBody(js, "showManualPublishBlocked")).toContain("draftReviewHref(draftId)");
  });

  test("a draft save declares no AI Conversion (retired) and the browser backup carries no AI receipts", () => {
    expect(fnBody(js, "saveGeneratorDraftToServer")).toContain("contentOrigin: { aiConversions: [] }");
    expect(fnBody(js, "saveDraftToStorage")).not.toContain("aiConversions");
    expect(fnBody(js, "restoreDraftFromStorage")).not.toContain("aiConversions");
    for (const name of ["pendingAiConversions", "rememberAiConversion", "aiReceipt", "function aiConvert"]) expect([name, js.includes(name)]).toEqual([name, false]);
  });
});

describe("Saved drafts listing: two separate open actions", () => {
  const js = read("public/assets/js/admin-generator-drafts.js");

  function hrefHelpers() {
    const sandbox = {};
    vm.runInNewContext(`${fnBody(js, "reviewHref")}\n${fnBody(js, "generatorHref")}\nthis.reviewHref = reviewHref; this.generatorHref = generatorHref;`, sandbox);
    return sandbox;
  }

  test("review record href stays on Generator Draft Review; Open in Generator opens the editor", () => {
    const { reviewHref, generatorHref } = hrefHelpers();
    expect(reviewHref({ id: 57 })).toBe("/generator?draftId=57&review=draft");
    expect(reviewHref({ id: 57, recruitmentId: 8 })).toBe("/generator?draftId=57&recruitmentId=8&review=draft");
    expect(generatorHref({ id: 57 })).toBe("/generator?draftId=57");
    expect(reviewHref({ id: 57, reviewHref: "/admin/template-builder#draft=57" })).toBe("/generator?draftId=57&review=draft");
    expect(reviewHref({ id: 57, reviewHref: "javascript:alert(1)" })).toBe("/generator?draftId=57&review=draft");
    expect(generatorHref({ id: 57, generatorHref: "https://evil.example/generator?draftId=57" })).toBe("/generator?draftId=57");
  });

  test("unpublished drafts-bar rows edit only through Open in Generator", () => {
    const row = fnBody(js, "renderBarTableRow");
    expect(row).not.toContain('textContent = "Review Draft"');
    expect(row).not.toMatch(/dataset\.draftAction = "review";/);
    expect(row).toContain("generatorBtn.href = generatorHref(row);");
    expect(row).toContain('generatorBtn.textContent = "Open in Generator";');
    expect(row).toContain('recruitmentBtn.textContent = "Open Recruitment";');
    expect(row).toContain('recordBtn.textContent = "Review record";');
    const sidebar = fnBody(js, "renderDraftRow");
    expect(sidebar).toContain('openBtn.dataset.draftAction = "generator";');
  });

  test("rows show ID, title, created-as origin, status, review, created / updated dates and recruitment / event", () => {
    const row = fnBody(js, "renderBarTableRow");
    expect(row).toContain("Draft ID: ");
    expect(row).toContain("creationBadgeHtml(row.creation)");
    expect(row).toContain("reviewBadgeHtml(row.review)");
    expect(row).toContain("Created ${escapeHtml(created");
    expect(row).toContain("Updated ${escapeHtml(updated");
    expect(row).toContain("Event: ${row.eventLabel");
    expect(fnBody(js, "creationBadgeHtml")).toContain('"Unknown / Legacy"');
    expect(js).not.toMatch(/templateExtraction|draftSource|factsSource/);
  });
});

describe("Draft Review (Template Builder #draft=<id>)", () => {
  const js = read("public/assets/js/admin-template-builder.js");
  const start = js.indexOf("/* draft review — every saved draft (#draft=<id>)");
  const block = js.slice(start, js.indexOf("/* suggestions + activity"));

  test("one page hosts every review section", () => {
    expect(start).toBeGreaterThan(-1);
    for (const fn of ["draftSummaryCard", "draftChecksCard", "draftContentCard", "draftSourceCard", "draftPublishChecksCard", "draftReviewCard", "renderDraft"]) expect([fn, block.includes(`function ${fn}(`)]).toEqual([fn, true]);
    const render = fnBody(block, "renderDraftReview");
    expect(render).toContain("draftContentCard(rv, host)");
    expect(render).toContain("draftSourceCard(rv)");
    expect(render).toContain("templateNodes");
    expect(render).toContain("draftPublishChecksCard(rv, host)");
    expect(render).toContain("draftChecksCard(rv)");
    expect(render).toContain("draftReviewCard(rv, host)");
  });

  test("every check shows Passed / Needs Review / Failed / Not Checked, the 4 Manual-Publish-only checks are listed, and each says where to fix", () => {
    expect(block).toContain('const CHECK_STATE_TEXT = { passed: "Passed", needs_review: "Needs Review", failed: "Failed", not_checked: "Not Checked", not_applicable: "Not applicable" };');
    expect(fnBody(block, "draftChecksCard")).toContain("`Checked only at Manual Publish (${onlyAtPublish.length})`");
    expect(fnBody(block, "checkRowNode")).toContain("fixNode(item.fix)");
    expect(fnBody(block, "fixNode")).toContain("scrollToReviewSection(fix.target)");
  });

  test("it reads one server aggregate and saves through revision-checked endpoints", () => {
    expect(fnBody(block, "loadDraftReview")).toContain("`${DRAFTS_API}/${encodeURIComponent(id)}/review`");
    expect(fnBody(block, "draftContentCard")).toContain("`${DRAFTS_API}/${rv.draftId}/review/content`, { revision: rv.revision, fields }");
    expect(fnBody(block, "draftReviewCard")).toContain("/review/complete`, { revision: rv.revision");
    expect(fnBody(block, "draftReviewCard")).toContain("/review/reopen`, { revision: rv.revision");
  });

  test("drafts not created by Template Builder still open (template checks shown as Not applicable)", () => {
    const render = fnBody(block, "renderDraftReview");
    expect(render).toContain("This draft was not created from a Template Builder PDF run");
    expect(fnBody(block, "loadDraftReview")).toContain("review.templateBuilder.hasState ? errorText(t) : null");
  });

  test("PDF-derived text is never written as HTML", () => {
    expect(block).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/);
  });
});
