"use strict";

const fs = require("fs");
const path = require("path");
const { buildDynamicSectionsWithWarnings } = require("../generator/builders/sectionBuilder");
const { buildJobHtml } = require("../generator/pipeline/generatePage");
const {
  UNIVERSAL_NOTE_TEXT,
  UNIVERSAL_NOTE_BODY,
  renderUniversalNoteHtml,
  injectUniversalNoteIntoHtml,
  countUniversalNotes
} = require("../generator/lib/universalNote");

function readPublic(relPath) {
  return fs.readFileSync(path.join(__dirname, "..", relPath), "utf8");
}

const PAGE_WITH_LINKS = `[Section: Short Information]
Board notice.

[Section: Important Links]
Apply Online=https://example.com/apply
Official Website=https://example.com

[Section: Important Questions]
Q: Sample?
A: Yes.
`;

describe("universal note common content", () => {
  test("shared note text matches the requested Hindi copy", () => {
    expect(UNIVERSAL_NOTE_TEXT).toBe(
      "Note- किसी भी योजना, भर्ती या अन्य जानकारी के लिए आवेदन करने अथवा लाभ प्राप्त करने से पहले संबंधित विभाग की आधिकारिक वेबसाइट पर उपलब्ध दिशा-निर्देशों और पात्रता संबंधी जानकारी को ध्यानपूर्वक पढ़ लें।"
    );
    expect(renderUniversalNoteHtml()).toContain(UNIVERSAL_NOTE_BODY);
  });

  test("note sits once above Important Links and leaves link markup unchanged", () => {
    const html = buildDynamicSectionsWithWarnings(PAGE_WITH_LINKS).html;
    const noteIdx = html.indexOf('class="universal-note"');
    const linksIdx = html.indexOf("Important Links");
    expect(noteIdx).toBeGreaterThan(-1);
    expect(linksIdx).toBeGreaterThan(noteIdx);
    expect(countUniversalNotes(html)).toBe(1);
    expect(html).toContain('class="rd-link');
    expect(html).toContain("Apply Online");
    expect(html).toContain("Official Website");
  });

  test("duplicate Important Links sections still show the note only once", () => {
    const html = buildDynamicSectionsWithWarnings(`${PAGE_WITH_LINKS}

[Section: Important Links]
Result=https://example.com/result
`).html;
    expect(countUniversalNotes(html)).toBe(1);
    expect(html.indexOf('class="universal-note"')).toBeLessThan(html.indexOf("Important Links"));
  });

  test("pages without Important Links do not get the note", () => {
    const html = buildDynamicSectionsWithWarnings(`[Section: Short Information]
Only a notice.
`).html;
    expect(html).not.toContain("universal-note");
  });

  test("published vacancy HTML includes the note above Important Links", async () => {
    const html = await buildJobHtml({
      title: "SSC CGL Online Form 2026",
      text: PAGE_WITH_LINKS,
      slug: "ssc-cgl-2026-universal-note",
      category: "ssc cgl",
      normalizedStatus: "latest job",
      postName: "SSC CGL",
      totalPosts: "12256"
    });
    expect(countUniversalNotes(html)).toBe(1);
    expect(html.indexOf('class="universal-note"')).toBeLessThan(html.indexOf("Important Links"));
    expect(html.indexOf("Important Links")).toBeLessThan(html.indexOf("highlight-banner-root"));
  });

  test("existing published HTML receives the note once", () => {
    const oldHtml = `<!DOCTYPE html><html><body class="page-vacancy">
      <div class="card card--compact">
        <div class="card-header card-header--action">
          <h2 class="section-title">
            Important Links <span class="section-icon">➜</span>
          </h2>
        </div>
        <div class="card-content">
          <p>Apply Online <a href="https://example.com/apply">https://example.com/apply</a></p>
        </div>
      </div>
    </body></html>`;
    const once = injectUniversalNoteIntoHtml(oldHtml);
    const twice = injectUniversalNoteIntoHtml(once);
    expect(countUniversalNotes(once)).toBe(1);
    expect(countUniversalNotes(twice)).toBe(1);
    expect(once.indexOf('class="universal-note"')).toBeLessThan(once.indexOf("Important Links"));
    expect(once).toContain("https://example.com/apply");
  });

  test("layout keeps a single note above Important Links after section regrouping", () => {
    const layoutJs = readPublic("public/assets/js/job-detail-layout.js");
    const layoutCss = readPublic("public/assets/css/pages/vacancy-details.css");
    expect(layoutJs).toContain(UNIVERSAL_NOTE_BODY);
    expect(layoutJs).toContain("if (universalNote)");
    expect(layoutJs).toContain("tail.appendChild(universalNote);");
    expect(layoutJs).toContain("tail.appendChild(buildUniversalNote());");
    expect(layoutJs).not.toContain("universalNote.remove()");
    expect(layoutJs).toContain("notes.slice(1).forEach(function (extra)");
    expect(layoutCss).toContain(".universal-note{");
    expect(layoutCss).toContain(".universal-note__label{");
  });

  test("older published pages with variant Important Links titles still get one note", () => {
    const oldHtml = `<!DOCTYPE html><html><head>
      <link rel="stylesheet" href="/css/pages/vacancy-details.css?v=9">
    </head><body>
      <div class="card">
        <div class="card-header">
          <h2 class="section-title">
            SOME Important LINKS <span class="section-icon">➜</span>
          </h2>
        </div>
        <div class="card-content"><div class="link-box"></div></div>
      </div>
    </body></html>`;
    const html = injectUniversalNoteIntoHtml(oldHtml);
    expect(countUniversalNotes(html)).toBe(1);
    expect(html.indexOf('class="universal-note"')).toBeLessThan(html.indexOf("SOME Important LINKS"));
  });
});
