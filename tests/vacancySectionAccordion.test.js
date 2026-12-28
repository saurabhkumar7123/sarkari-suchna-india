"use strict";

const fs = require("fs");
const path = require("path");
const { parseSectionsFromText } = require("../generator/parse/sectionParse");
const { buildDynamicSectionsWithWarnings } = require("../generator/builders/sectionBuilder");
const {
  parseTextToEditorSections,
  compileEditorSectionsToText,
  splitSectionHeaderControls
} = require("../server/utils/sectionEditorModel");
const { buildJobHtml } = require("../generator/pipeline/generatePage");

function readPublic(relPath) {
  return fs.readFileSync(path.join(__dirname, "..", relPath), "utf8");
}

describe("vacancy section page state flags", () => {
  test("open and collapsed flags stay out of the public heading", () => {
    const parsed = parseSectionsFromText(`[Section: Eligibility | collapsed]
Class 10 pass.

[Section: Latest Updates | open]
Admit Card released.

[Section: Vacancy Details | open | table]
Post, Total
Clerk, 10
`);
    expect(parsed.map((section) => [section.cleanHeaderTitle, section.pageState, section.forceTable])).toEqual([
      ["Eligibility", "collapsed", false],
      ["Latest Updates", "open", false],
      ["Vacancy Details", "open", true]
    ]);
  });

  test("display subtype and page state can sit on the same header", () => {
    const header = splitSectionHeaderControls("Schedule | display:important_dates | collapsed | table");
    expect(header).toMatchObject({
      cleanHeaderTitle: "Schedule",
      displaySubtype: "important_dates",
      pageState: "collapsed",
      forceTable: true
    });
  });

  test("published cards carry an explicit page state and keep section order", () => {
    const html = buildDynamicSectionsWithWarnings(`[Section: Short Information]
Board notice.

[Section: Eligibility | collapsed]
Graduate degree.

[Section: Important Links]
Apply Online=https://example.com/apply
`).html;
    const shortIdx = html.indexOf("Short Information");
    const eligibilityIdx = html.indexOf("Eligibility");
    const linksIdx = html.indexOf("Important Links");
    expect(shortIdx).toBeGreaterThan(-1);
    expect(eligibilityIdx).toBeGreaterThan(shortIdx);
    expect(linksIdx).toBeGreaterThan(eligibilityIdx);
    expect(html).toContain('data-rd-state="collapsed"');
    expect(html).toContain("Eligibility <span class=\"section-icon\">");
    expect(html).not.toContain("| collapsed");
  });

  test("editor round-trip keeps a per-recruitment page state", () => {
    const text = `[Section: Syllabus | collapsed]
Reasoning and maths.

[Section: Latest Updates | open]
Result declared.
`;
    const sections = parseTextToEditorSections(text);
    expect(sections.map((section) => [section.name, section.pageState])).toEqual([
      ["Syllabus", "collapsed"],
      ["Latest Updates", "open"]
    ]);
    const compiled = compileEditorSectionsToText(sections);
    expect(compiled).toContain("[Section: Syllabus | collapsed]");
    expect(compiled).toContain("[Section: Latest Updates | open]");
  });

  test("generated vacancy pages load the accordion assets", async () => {
    const html = await buildJobHtml({
      title: "SSC CGL Online Form 2026",
      text: `[Section: Short Information]
SSC Combined Graduate Level notification.

[Section: Important Dates]
Online Apply Last Date: 22 June 2026

[Section: Important Links]
Apply Online=https://example.com/apply
`,
      slug: "ssc-cgl-2026-accordion-test",
      category: "ssc cgl",
      normalizedStatus: "latest job",
      postName: "SSC CGL",
      totalPosts: "12256"
    });
    expect(html).toContain("vacancy-details.css?v=124");
    expect(html).toContain("job-detail-layout.js?v=10");
  });
});

describe("public vacancy section interaction", () => {
  const layoutJs = readPublic("public/assets/js/job-detail-layout.js");
  const editorJs = readPublic("public/assets/js/sectionEditor.js");

  test("priority resolution still prefers explicit page state, then defaults", () => {
    const start = layoutJs.indexOf("function defaultPageState(card)");
    const end = layoutJs.indexOf("function isAccordionCard(card)");
    const body = layoutJs.slice(start, end);
    expect(body).toContain("var explicit = explicitPageState(card);");
    expect(body).toContain("if (explicit) return explicit;");
    expect(body.indexOf("explicitPageState")).toBeLessThan(body.indexOf('kind === "short"'));
    expect(body.indexOf('kind === "short"')).toBeLessThan(body.indexOf("return \"collapsed\""));
  });

  test("effective open sections stay locked open without a user toggle", () => {
    expect(layoutJs).toContain("if (defaultPageState(card) === \"open\")");
    expect(layoutJs).toContain("prepareLockedOpenCard(card);");
    expect(layoutJs).toContain('card.dataset.rdLocked = "open"');
    expect(layoutJs).toContain("if (isLockedOpenCard(card)) open = true;");
    expect(layoutJs).toContain("promoteNumberedListTables(card);");
    expect(layoutJs).toContain('list.className = "content-list content-list--ordered";');
    expect(layoutJs).toContain("if (isLockedOpenCard(card)) return;");
  });

  test("effective collapsed sections stay user-toggleable and start collapsed", () => {
    expect(layoutJs).toContain("setSectionOpen(card, false);");
    expect(layoutJs).toContain('indicator.textContent = open ? "\\u2212" : "+";');
    expect(layoutJs).toContain("setSectionOpen(card, card.classList.contains(\"is-collapsed\"));");
  });

  test("expand all and collapse all only change user-collapsible sections", () => {
    expect(layoutJs).toContain("if (!isUserCollapsibleCard(card)) return;");
    expect(layoutJs).toContain('card.dataset.rdKind === "links"');
    expect(layoutJs).toContain('card.classList.add("rd-links-static")');
  });

  test("page order groups effective open sections before collapsed sections", () => {
    expect(layoutJs).toContain("function sectionGroup(card)");
    expect(layoutJs).toContain('return defaultPageState(card) === "open" ? "open" : "collapsed";');
    expect(layoutJs).toContain("placeSectionGroup(openCards);");
    expect(layoutJs).toContain("placeSectionGroup(collapsedCards);");
    expect(layoutJs.indexOf("placeSectionGroup(openCards);")).toBeLessThan(
      layoutJs.indexOf("placeSectionGroup(collapsedCards);")
    );
  });

  test("important links and FAQ stay after normal sections and keep FAQ accordion behavior", () => {
    expect(layoutJs).toContain('if (kind === "links") return "links";');
    expect(layoutJs).toContain('if (kind === "faq") return "faq";');
    expect(layoutJs).toContain("linkCards.forEach(function (card) {");
    expect(layoutJs).toContain("faqCards.forEach(function (card) {");
    expect(layoutJs.indexOf("linkCards.forEach(function (card) {")).toBeLessThan(
      layoutJs.indexOf("faqCards.forEach(function (card) {")
    );
    expect(layoutJs).toContain('if (card.dataset.rdKind === "links") return false;');
    expect(layoutJs).not.toContain('card.dataset.rdKind === "faq") return false');
  });

  test("user expand or collapse does not reorder section groups", () => {
    const start = layoutJs.indexOf("function setSectionOpen(card, open)");
    const end = layoutJs.indexOf("function prepareLockedOpenCard(card)");
    const body = layoutJs.slice(start, end);
    expect(body).toContain('card.classList.toggle("is-open", open);');
    expect(body).not.toContain("appendChild");
    expect(body).not.toContain("insertBefore");
    expect(body).not.toContain("insertAdjacentElement");
  });

  test("generator page display still offers Default, Open, and Collapsed", () => {
    expect(editorJs).toContain('<option value=""${sec.pageState ? "" : " selected"}>Default</option>');
    expect(editorJs).toContain('<option value="open"${sec.pageState === "open" ? " selected" : ""}>Open</option>');
    expect(editorJs).toContain('<option value="collapsed"${sec.pageState === "collapsed" ? " selected" : ""}>Collapsed</option>');
  });
});

describe("vacancy details page layout", () => {
  const layoutJs = readPublic("public/assets/js/job-detail-layout.js");
  const layoutCss = readPublic("public/assets/css/pages/vacancy-details.css");

  test("Latest Updates is hidden on vacancy pages without building a sidebar", () => {
    expect(layoutJs).toContain("function hideVacancyUpdatesCard(card)");
    expect(layoutJs).toContain('if (card.dataset.rdKind === "updates") hideVacancyUpdatesCard(card);');
    expect(layoutJs).not.toContain("function buildUpdates(");
    expect(layoutJs).not.toContain("Latest Updates");
    expect(layoutJs).not.toContain('side.className = "rd-side"');
    expect(layoutCss).toContain('body.page-vacancy .card[data-rd-kind="updates"]');
    expect(layoutCss).toContain("grid-template-columns:minmax(0, 1fr);");
    expect(layoutCss).not.toContain("grid-template-columns:minmax(0, 1fr) 320px;");
  });

  test("desktop Important Dates and Application Fee share equal width", () => {
    expect(layoutJs).toContain('if (!datesCard && card.dataset.rdKind === "dates") datesCard = card;');
    expect(layoutJs).toContain('else if (!feeCard && card.dataset.rdKind === "fee") feeCard = card;');
    expect(layoutCss).toContain("grid-template-columns:minmax(0, 1fr) minmax(0, 1fr);");
    expect(layoutCss).not.toContain("grid-template-columns:minmax(0, 1.15fr) minmax(0, .85fr);");
  });

  test("desktop accordion headings stay full width with right-aligned plus icons", () => {
    expect(layoutCss).toContain("@media (min-width: 769px){");
    expect(layoutCss).toContain("body.page-vacancy .card:has(> .card-header.rd-acc-header){");
    expect(layoutCss).toContain("body.page-vacancy .card-header.rd-acc-header{");
    expect(layoutCss).toContain("flex-wrap:nowrap;");
    expect(layoutCss).toContain("body.page-vacancy .card-header.rd-acc-header .rd-acc-indicator{");
    expect(layoutCss).toContain("margin-left:auto;");
    expect(layoutCss).toContain("body.page-vacancy .card.card--compact:has(> .card-header.rd-acc-header) > .card-content{");
    expect(layoutCss).toContain("max-width:min(100%, 46rem);");
  });

  test("desktop expanded accordion headings center the section name", () => {
    expect(layoutCss).toContain("body.page-vacancy .card.is-open > .card-header.rd-acc-header h2,");
    expect(layoutCss).toContain("body.page-vacancy .card.is-open > .card-header.rd-acc-header .section-title{");
    expect(layoutCss).toContain("justify-content:center;");
    expect(layoutCss).toContain("padding-left:30px;");
  });

  test("desktop expanded Important Links heading centers like other open sections", () => {
    expect(layoutCss).toContain("body.page-vacancy .card.rd-links-static > .card-header .section-title,");
    expect(layoutCss).toContain("body.page-vacancy .card[data-rd-kind=\"links\"] > .card-header .section-title{");
    expect(layoutCss).toContain("body.page-vacancy .card.rd-links-static > .card-header h2,");
    expect(layoutCss).toContain("text-align:center;");
  });

  test("open white accordion headings keep a full-width divider above the content", () => {
    expect(layoutCss).toContain("body.page-vacancy .card.is-open[data-rd-kind=\"vacancy\"] > .card-header,");
    expect(layoutCss).toContain("body.page-vacancy .card.is-open[data-rd-kind=\"eligibility\"]:not(:has(> .card-content > .table-responsive:first-child)):not(:has(> .card-content > .link-box:first-child)) > .card-header,");
    expect(layoutCss).toContain("border-bottom:1px solid #DCE5F2;");
  });
});
