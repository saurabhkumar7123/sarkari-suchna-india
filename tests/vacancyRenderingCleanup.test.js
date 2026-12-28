"use strict";

const fs = require("fs");
const path = require("path");
const { sanitizeUrl, resolveUrl } = require("../server/utils/escapeHtml");
const { renderLinesToHtml } = require("../generator/builders/lineRenderer");
const { renderContentListHtml } = require("../generator/lib/listBlocks");
const { buildTable } = require("../generator/builders/tableBuilder");
const {
  injectUniversalNoteIntoHtml,
  countUniversalNotes,
  renderUniversalNoteHtml
} = require("../generator/lib/universalNote");

function readPublic(relPath) {
  return fs.readFileSync(path.join(__dirname, "..", relPath), "utf8");
}

describe("vacancy rendering cleanup", () => {
  test("www URLs become https links with a safe new-tab relationship", () => {
    expect(sanitizeUrl("www.example.com/notice")).toBe("https://www.example.com/notice");
    expect(resolveUrl("www.example.com/notice")).toBe("https://www.example.com/notice");
    expect(sanitizeUrl("javascript:alert(1)")).toBe("#");
    expect(sanitizeUrl("www.example.com/<script>")).toBe("#");

    const html = renderLinesToHtml(["Official Website=www.ssc.gov.in/apply"], {
      sectionName: "Important Links"
    });
    expect(html).toContain('href="https://www.ssc.gov.in/apply"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('href="#"');
  });

  test("markdown links inside lists become anchors", () => {
    const html = renderContentListHtml([
      "Read the [official notice](https://example.com/notice.pdf)",
      "Then submit the form"
    ]);
    expect(html).toContain('class="inline-markdown-link"');
    expect(html).toContain('href="https://example.com/notice.pdf"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Then submit the form");
    expect(html).not.toContain("[official notice]");
  });

  test("FAQ questions and answers use the stylesheet classes", () => {
    const html = renderLinesToHtml(["Q: When does it open?", "A: 21 May 2026"], {
      sectionName: "Important Questions"
    });
    expect(html).toContain('class="faq-item"');
    expect(html).toContain('class="faq-q"');
    expect(html).toContain('class="faq-a"');
  });

  test("a wide table keeps the scroll class", () => {
    const html = buildTable("A,B,C,D,E\n1,2,3,4,5");
    expect(html).toContain("table-responsive--wide");
    expect(html).toContain("table--wide");
  });

  test("an existing universal note is kept once when Important Links are absent", () => {
    const note = renderUniversalNoteHtml();
    const html = `<!DOCTYPE html><html><body class="page-vacancy">${note}<p>Only a notice.</p></body></html>`;
    const once = injectUniversalNoteIntoHtml(html);
    expect(countUniversalNotes(once)).toBe(1);
    expect(once).toContain("universal-note");
  });

  test("duplicate notes collapse to one note when Important Links are absent", () => {
    const note = renderUniversalNoteHtml();
    const html = `<!DOCTYPE html><html><body class="page-vacancy">${note}${note}</body></html>`;
    expect(countUniversalNotes(injectUniversalNoteIntoHtml(html))).toBe(1);
  });

  test("layout and CSS keep the legacy compatibility fixes", () => {
    const layout = readPublic("public/assets/js/job-detail-layout.js");
    const css = readPublic("public/assets/css/pages/vacancy-details.css");
    const template = readPublic("server/templates/template.html");
    expect(layout).toContain('querySelectorAll(\'.date-row[data-rd-row="max_age_card"]\')');
    expect(layout).toContain("if (universalNote)");
    expect(layout).not.toContain("universalNote.remove()");
    expect(layout).not.toContain("DETAIL_KINDS");
    expect(layout).toContain("function upgradeListMarkdownLinks");
    expect(css).toContain("overflow-x:auto");
    expect(css).toContain("table-responsive--wide");
    expect(css).not.toContain(".links-grid");
    expect(css).not.toContain('data-rd-kind="detail"');
    expect(template).not.toContain("section-surfaces.css");
    expect(template).toContain("vacancy-details.css?v=124");
    expect(template).toContain("job-detail-layout.js?v=10");
  });
});
