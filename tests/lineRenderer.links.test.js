"use strict";

const { renderLinesToHtml } = require("../generator/builders/lineRenderer");
const { buildDynamicSectionsWithWarnings } = require("../generator/builders/sectionBuilder");

describe("lineRenderer Important Links status rows", () => {
  test("Case 1: Label=url renders a clickable Important Links card", () => {
    const html = renderLinesToHtml(["Apply Online Registration Link=https://ssc.gov.in"], {
      sectionName: "ImportantLinks"
    });
    expect(html).toContain('class="rd-link');
    expect(html).toContain("https://ssc.gov.in");
    expect(html).toContain("Apply Online Registration Link");
    expect(html).not.toContain("Click Here");
    expect(html).not.toContain("link-box");
  });

  test("Case 2: colon syntax in Important Links renders status card text", () => {
    const html = renderLinesToHtml(["Apply Online Registration Link : Link Activate Soon"], {
      sectionName: "Important Links"
    });
    expect(html).toContain('class="rd-link');
    expect(html).toContain("rd-link--status");
    expect(html).toContain("Apply Online Registration Link");
    expect(html).toContain("Link Activate Soon");
    expect(html).not.toContain("Click Here");
    expect(html).not.toContain("date-row");
    expect(html).not.toContain("link-box");
  });

  test("Case 3: other URL links unchanged", () => {
    const html = renderLinesToHtml(["Official Website=https://ssc.gov.in"], {
      sectionName: "ImportantLinks"
    });
    expect(html).toContain("Official Website");
    expect(html).toContain("https://ssc.gov.in");
    expect(html).not.toContain("Click Here");
  });

  test("Case 4: Important Dates colon lines stay date-row", () => {
    const html = renderLinesToHtml(["Online Apply Last Date : 22 June 2026"], {
      sectionName: "ImportantDates"
    });
    expect(html).toContain('class="date-row"');
    expect(html).not.toContain('class="link-box"');
    expect(html).not.toContain("link-box-status");
  });

  test("Case 5: FAQ section unchanged", () => {
    const html = renderLinesToHtml(["Q: When will apply start?", "A: 21 May 2026"], {
      sectionName: "Important Question"
    });
    expect(html).toContain('class="faq-item"');
    expect(html).not.toContain('class="link-box"');
  });

  test("Important Link singular section name supported", () => {
    const html = renderLinesToHtml(["Apply Online : Link Activate Soon"], {
      sectionName: "Important Link"
    });
    expect(html).toContain("rd-link--status");
    expect(html).toContain("Link Activate Soon");
  });

  test("colon status row uses link-box when same block has url links", () => {
    const html = renderLinesToHtml(
      [
        "Check Exam City : Link Activate Soon",
        "Apply Online=https://example.com/apply"
      ],
      { sectionName: "Uttar Pradesh TET Recruitment 2026 : Vacancy Details" }
    );
    expect(html).toContain('class="link-box"');
    expect(html).toContain('class="link-box-status"');
    expect(html).toContain("Check Exam City");
    expect(html).toContain("Link Activate Soon");
    expect(html).not.toContain('class="date-row"');
  });

  test("full section build integrates Important Links status rows", () => {
    const text = `[Section: ImportantLinks]
Apply Online Registration Link : Link Activate Soon
Official Website=https://ssc.gov.in`;
    const { html } = buildDynamicSectionsWithWarnings(text);
    expect(html).toContain("rd-link--status");
    expect(html).toContain("Link Activate Soon");
    expect(html).toContain("Official Website");
    expect(html).not.toContain("Click Here");
  });

  test("legacy format uses Text as the clickable card name", () => {
    const official = renderLinesToHtml(["Official Website=https://example.com"], {
      sectionName: "ImportantLinks"
    });
    expect(official).toContain("Official Website");
    expect(official).toContain('class="rd-link');
    expect(official).not.toContain("Click Here");

    const apply = renderLinesToHtml(["Apply Online=https://example.com"], {
      sectionName: "ImportantLinks"
    });
    expect(apply).toContain("Apply Online");
    expect(apply).not.toContain("Click Here");
  });

  test("pipe format keeps Text as the card name", () => {
    const apply = renderLinesToHtml(["Apply Online|Apply Now=https://example.com"], {
      sectionName: "ImportantLinks"
    });
    expect(apply).toContain("Apply Online Apply Now");
    expect(apply).not.toContain(">Click Here</a>");

    const official = renderLinesToHtml(["Official Website|Visit Site=https://example.com"], {
      sectionName: "ImportantLinks"
    });
    expect(official).toContain("Official Website Visit Site");
    expect(official).not.toContain(">Click Here</a>");
  });

  test("dual-button pipe syntax renders two separate cards", () => {
    const html = renderLinesToHtml(
      ["Download Syllabus|Hindi=https://hindi.com|English=https://english.com"],
      { sectionName: "ImportantLinks" }
    );
    expect(html).toContain("Download Syllabus Hindi");
    expect(html).toContain("Download Syllabus English");
    expect(html).toContain('href="https://hindi.com/');
    expect(html).toContain('href="https://english.com/');
    expect(html).not.toContain("link-box-actions");
  });

  test("legacy pipe-in-label row keeps the original text pieces", () => {
    const html = renderLinesToHtml(["A|B|C=https://example.com"], {
      sectionName: "ImportantLinks"
    });
    expect(html).toContain("A B|C");
    expect(html).toContain("https://example.com");
    expect(html).not.toContain("link-box-actions");
  });
});
