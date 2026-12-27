"use strict";

const {
  expandImportantLinkRows,
  normalizeImportantLinkLines,
  importantLinkCardText
} = require("../generator/lib/importantLinksFormat");
const { renderLinesToHtml } = require("../generator/builders/lineRenderer");
const { parseTextToEditorSections, compileEditorSectionsToText } = require("../server/utils/sectionEditorModel");
const { parseLinkLines } = require("../server/lib/generatorIntelligence/linkClassification");

describe("Important Links Text + URL format", () => {
  test("legacy Label=url stays Text=URL", () => {
    expect(expandImportantLinkRows("Apply Online=https://example.com/apply")).toEqual([
      { label: "Apply Online", url: "https://example.com/apply" }
    ]);
  });

  test("legacy Button Text is dropped from the card name", () => {
    expect(expandImportantLinkRows("Apply Online|Click Here=https://example.com/apply")).toEqual([
      { label: "Apply Online", url: "https://example.com/apply" }
    ]);
    expect(expandImportantLinkRows("Official Website|Visit Site=https://example.com")).toEqual([
      { label: "Official Website Visit Site", url: "https://example.com" }
    ]);
    expect(expandImportantLinkRows("Apply Online Link|Registration=https://ssc.gov.in/register")).toEqual([
      { label: "Apply Online Link Registration", url: "https://ssc.gov.in/register" }
    ]);
  });

  test("Hindi and English buttons become separate Text + URL rows", () => {
    expect(
      expandImportantLinkRows("Download Syllabus|Hindi=https://hindi.com|English=https://english.com")
    ).toEqual([
      { label: "Download Syllabus Hindi", url: "https://hindi.com" },
      { label: "Download Syllabus English", url: "https://english.com" }
    ]);
  });

  test("Registration and Login buttons become separate cards", () => {
    expect(
      expandImportantLinkRows("Apply Online|Registration=https://example.com/reg|Login=https://example.com/login")
    ).toEqual([
      { label: "Apply Online Registration", url: "https://example.com/reg" },
      { label: "Apply Online Login", url: "https://example.com/login" }
    ]);
  });

  test("normalizeImportantLinkLines keeps every URL", () => {
    const out = normalizeImportantLinkLines(
      "Apply Online|Click Here=https://example.com/apply\nDownload Syllabus|Hindi=https://hindi.com|English=https://english.com"
    );
    expect(out).toContain("Apply Online=https://example.com/apply");
    expect(out).toContain("Download Syllabus Hindi=https://hindi.com");
    expect(out).toContain("Download Syllabus English=https://english.com");
    expect(out).not.toContain("|");
  });

  test("card text helper keeps both label and distinct button names", () => {
    expect(importantLinkCardText("Apply Online", "Click Here")).toBe("Apply Online");
    expect(importantLinkCardText("Apply Online", "Registration")).toBe("Apply Online Registration");
  });

  test("renderer outputs the new clickable card UI", () => {
    const html = renderLinesToHtml(
      [
        "Apply Online=https://example.com/apply",
        "Download Syllabus|Hindi=https://hindi.com|English=https://english.com"
      ],
      { sectionName: "Important Links" }
    );
    expect(html).toContain('class="rd-links"');
    expect(html).toContain('class="rd-link rd-link--apply"');
    expect(html).toContain("Apply Online");
    expect(html).toContain("Download Syllabus Hindi");
    expect(html).toContain("Download Syllabus English");
    expect(html).toContain("https://hindi.com");
    expect(html).toContain("https://english.com");
    expect(html).not.toContain("link-box");
    expect(html).not.toContain("Click Here");
  });

  test("editor compile writes Text=URL only", () => {
    const sections = parseTextToEditorSections(`[Section: Important Links]
Download PDF|Hindi=https://example.com/hindi.pdf|English=https://example.com/english.pdf
Apply Online|Click Here=https://example.com/apply
`);
    expect(sections[0].payload.rows).toEqual([
      { label: "Download PDF Hindi", url: "https://example.com/hindi.pdf" },
      { label: "Download PDF English", url: "https://example.com/english.pdf" },
      { label: "Apply Online", url: "https://example.com/apply" }
    ]);
    const out = compileEditorSectionsToText(sections);
    expect(out).toContain("Download PDF Hindi=https://example.com/hindi.pdf");
    expect(out).toContain("Download PDF English=https://example.com/english.pdf");
    expect(out).toContain("Apply Online=https://example.com/apply");
    expect(out).not.toContain("|");
  });

  test("automation parser keeps every URL from a multi-button line", () => {
    expect(
      parseLinkLines("Notification|Hindi=https://ssc.gov.in/hi.pdf|English=https://ssc.gov.in/en.pdf").map((row) => row.url)
    ).toEqual(["https://ssc.gov.in/hi.pdf", "https://ssc.gov.in/en.pdf"]);
  });
});
