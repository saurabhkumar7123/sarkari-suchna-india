"use strict";

/**
 * Presentation review notes in the Admin UI (Template Builder draft checks + Review Center panel).
 * Notes are internal guidance stored in templateExtraction.draftReviewNotes; they are shown in
 * the review panel and never reach the draft body, the rendered page or the sitemap.
 */

jest.mock("../server/services/recruitmentReview.service", () => ({ getReviewItemById: jest.fn() }));
jest.mock("../server/services/generatorDraft.service", () => ({ getDraftById: jest.fn() }));

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const dp = require("../server/lib/recruitment/draftPresentation");
const { buildDynamicSections } = require("../generator/builders/sectionBuilder");
const recruitmentReviewService = require("../server/services/recruitmentReview.service");
const generatorDraftService = require("../server/services/generatorDraft.service");
const controller = require("../server/controllers/admin/recruitmentReviewQueue.controller");

const ROOT = path.join(__dirname, "..");

function fakeDom() {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.ownText = "";
      this.className = "";
      this.attrs = {};
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes) {
      this.children = nodes;
    }
    set textContent(v) {
      this.ownText = String(v);
      this.children = [];
    }
    get textContent() {
      return this.ownText + this.children.map((c) => c.textContent).join("");
    }
    set innerHTML(_v) {
      throw new Error("innerHTML must not be used");
    }
    all() {
      return [this, ...this.children.flatMap((c) => c.all())];
    }
  }
  const document = {
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const n = new FakeNode("#text");
      n.ownText = String(text);
      return n;
    }
  };
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "public/assets/js/admin-template-review.js"), "utf8"), { window, document, URL, Node: FakeNode });
  return { panel: window.SSITemplateReview, root: () => new FakeNode("div") };
}

const notesBox = (root) => root.all().find((n) => /\btbr-notes\b/.test(n.className) && n.tagName === "section");
const groupTitles = (root) => root.all().filter((n) => /tbr-notes__group-title/.test(n.className)).map((n) => n.textContent);

/** Draft with review issues, built by the real presentation layer from synthetic facts. */
function presentedWithIssues() {
  const model = dp.buildDraftPresentation({
    documentType: "NEW_RECRUITMENT",
    identity: { organization: { value: "Example Board", displayName: "Example Board" } },
    verifiedFacts: {
      application_last_date: { value: "31.02.2026" },
      apply_online_url: { value: "javascript:alert(1)" },
      vacancy_count: { value: "120" }
    },
    vacancyTables: [{ ok: false, page: 4 }],
    withheld: [{ field: "application_start_date", label: "Online Apply Start Date", state: "conflicting", reason: "01.11.2026 vs 03.11.2026", page: 2 }]
  });
  return { model, text: dp.serializePresentation(model).text };
}

function te(extra = {}) {
  return { draftId: 41, reviewState: "unresolved_fields", template: { name: "Universal", system: true }, fields: [], tables: [], ...extra };
}

describe("review notes panel", () => {
  test("a draft with review issues shows its notes, grouped, with section / field / page", () => {
    const { model } = presentedWithIssues();
    const codes = model.reviewNotes.map((n) => n.code);
    expect(codes).toEqual(expect.arrayContaining(["INVALID_DATE", "INVALID_LINK_OMITTED", "VACANCY_TABLE_NOT_SHOWN", "FIELD_CONFLICTING", "NOT_EXTRACTED"]));

    const { panel, root } = fakeDom();
    const container = root();
    panel.render(container, te({ draftReviewNotes: model.reviewNotes }));
    const box = notesBox(container);
    expect(box.className).toMatch(/tbr-notes--open/);
    expect(box.textContent).toContain(`Review notes · needs review (${model.reviewNotes.length})`);
    expect(box.textContent).toMatch(/Internal editorial guidance .* never published/);
    for (const n of model.reviewNotes) expect(box.textContent).toContain(n.message);
    expect(groupTitles(container)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Missing or not extracted/),
        expect.stringMatching(/^Conflicting or uncertain values \(1\)/),
        expect.stringMatching(/^Dates to check/),
        expect.stringMatching(/^Vacancy \/ eligibility tables \(1\)/),
        expect.stringMatching(/^Links \(1\)/)
      ])
    );
    expect(box.textContent).toContain("Field: application_start_date · Page 2");
    expect(box.textContent).toContain("Section: Important Links · Field: apply_online_url");
  });

  test("a draft with no notes shows the empty state", () => {
    const { panel, root } = fakeDom();
    const container = root();
    panel.render(container, te({ draftReviewNotes: [] }));
    expect(notesBox(container).className).toMatch(/tbr-notes--clear/);
    expect(notesBox(container).textContent).toContain("No outstanding presentation review notes.");
  });

  test("missing or unreadable notes are never shown as 'no issues'", () => {
    const { panel, root } = fakeDom();
    for (const [value, cls, text] of [
      [undefined, "unknown", /not recorded[\s\S]*does not mean the draft has no issues/],
      [null, "unknown", /not recorded/],
      [{ bad: true }, "error", /could not be read[\s\S]*needing review/],
      ["oops", "error", /could not be read/]
    ]) {
      const container = root();
      panel.render(container, te({ draftReviewNotes: value }));
      expect(notesBox(container).className).toMatch(new RegExp(`tbr-notes--${cls}`));
      expect(notesBox(container).textContent).toMatch(text);
      expect(notesBox(container).textContent).not.toContain("No outstanding presentation review notes");
    }
  });

  test("a failed load says notes are unavailable instead of implying no issues", () => {
    const { panel, root } = fakeDom();
    const container = root();
    expect(panel.render(container, { draftId: 7, unavailable: true })).toBe(true);
    expect(container.textContent).toMatch(/could not be loaded — field checks and review notes are unavailable/);
    expect(container.textContent).toMatch(/Do not treat this draft as issue-free/);
  });

  test("notes belong to the rendered draft only and do not carry over to the next one", () => {
    const { panel, root } = fakeDom();
    const container = root();
    panel.render(container, te({ draftId: 1, draftReviewNotes: [{ code: "INVALID_DATE", message: "Draft one date note", section: "Important Dates" }] }));
    expect(container.textContent).toContain("Draft one date note");
    panel.render(container, te({ draftId: 2, draftReviewNotes: [] }));
    expect(container.textContent).not.toContain("Draft one date note");
    expect(container.textContent).toContain("No outstanding presentation review notes.");
    const other = root();
    panel.render(other, te({ draftId: 3, draftReviewNotes: [{ code: "STALE_LINK_OMITTED", message: "Draft three link note" }] }));
    expect(other.textContent).toContain("Draft three link note");
    expect(container.textContent).not.toContain("Draft three link note");
  });

  test("note text is rendered as text, never as markup", () => {
    const { panel, root } = fakeDom();
    const container = root();
    panel.render(container, te({ draftReviewNotes: [{ code: "X", message: '<img src=x onerror="alert(1)">', field: "<b>f</b>" }] }));
    expect(notesBox(container).textContent).toContain('<img src=x onerror="alert(1)">');
    expect(groupTitles(container)).toEqual(["Other notes (1)"]);
  });
});

describe("notes reach the Review Center with the right draft", () => {
  const res = () => {
    const out = {};
    out.status = jest.fn(() => out);
    out.json = jest.fn((body) => {
      out.body = body;
      return out;
    });
    return out;
  };
  const review = (id, draftId) => ({ id, status: "pending", event_type: "notification", processor_output: { origin: "template_builder", draftId } });
  const draft = (id, templateExtraction) => ({ id, status: "draft", recruitment_id: null, payload: { data: "[Section: Short Information]\nBody", templateExtraction } });
  const rules = [{ key: "a", label: "A", requirement: "optional", enabled: true }];

  afterEach(() => jest.resetAllMocks());

  test("each review item carries its own draft's notes; missing notes are null, not []", async () => {
    const drafts = {
      11: draft(11, { rules, fields: [], classification: { family: "NEW_RECRUITMENT" }, extraction: { reliable: true }, draftReviewNotes: [{ code: "INVALID_DATE", message: "Only on draft 11" }] }),
      12: draft(12, { rules, fields: [], classification: { family: "NEW_RECRUITMENT" }, extraction: { reliable: true }, draftReviewNotes: [] }),
      13: draft(13, { rules, fields: [], classification: { family: "NEW_RECRUITMENT" }, extraction: { reliable: true } })
    };
    generatorDraftService.getDraftById.mockImplementation(async (id) => drafts[id]);
    const got = {};
    for (const [reviewId, draftId] of [[1, 11], [2, 12], [3, 13]]) {
      recruitmentReviewService.getReviewItemById.mockResolvedValueOnce(review(reviewId, draftId));
      const r = res();
      await controller.getRecruitmentReviewQueueHandler({ params: { id: reviewId } }, r);
      got[draftId] = r.body.data.template_extraction;
    }
    expect(got[11]).toMatchObject({ draftId: 11, draftReviewNotes: [{ code: "INVALID_DATE", message: "Only on draft 11" }] });
    expect(got[12]).toMatchObject({ draftId: 12, draftReviewNotes: [] });
    expect(got[13].draftReviewNotes).toBeNull();
    expect(got[11].gate).toBeTruthy();
  });

  test("a draft that cannot be loaded is reported as unavailable", async () => {
    recruitmentReviewService.getReviewItemById.mockResolvedValueOnce(review(4, 14));
    generatorDraftService.getDraftById.mockRejectedValue(new Error("db down"));
    const r = res();
    await controller.getRecruitmentReviewQueueHandler({ params: { id: 4 } }, r);
    expect(r.body.data.template_extraction).toEqual({ draftId: 14, unavailable: true });
  });
});

describe("review notes never reach public content", () => {
  test("the draft body and its rendered page contain none of the notes", () => {
    const { model, text } = presentedWithIssues();
    const page = buildDynamicSections(text);
    for (const n of model.reviewNotes) {
      expect(text).not.toContain(n.message);
      expect(page).not.toContain(n.message);
    }
    expect(page).not.toMatch(/review note|needs review/i);
  });

  test("the Template Builder draft keeps notes in server-owned metadata, separate from the body", () => {
    const src = fs.readFileSync(path.join(ROOT, "server/services/templateBuilder.service.js"), "utf8");
    const body = src.slice(src.indexOf("function buildDraftPayload"), src.indexOf("async function createDraftFromRun"));
    expect(body).toMatch(/data: rendered\.text/);
    expect(body).toMatch(/draftReviewNotes: rendered\.reviewNotes/);
    expect(body.indexOf("draftReviewNotes")).toBeGreaterThan(body.indexOf("const templateExtraction = {"));
    const gd = fs.readFileSync(path.join(ROOT, "server/services/generatorDraft.service.js"), "utf8");
    expect(gd).toMatch(/SERVER_OWNED_DRAFT_META_KEYS = Object\.freeze\(\["templateExtraction"\]\)/);
  });

  test("only the admin review panel and its data path read the notes (no public renderer, page or sitemap code)", () => {
    const hits = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.(js|html)$/.test(entry.name) && fs.readFileSync(p, "utf8").includes("draftReviewNotes")) hits.push(path.relative(ROOT, p).replace(/\\/g, "/"));
      }
    };
    ["server", "generator", "public", "private", "scripts"].forEach((d) => walk(path.join(ROOT, d)));
    expect(hits.sort()).toEqual([
      "public/assets/js/admin-template-review.js",
      "server/controllers/admin/recruitmentReviewQueue.controller.js",
      "server/lib/recruitment/reviewNotesFreshness.js",
      "server/services/templateBuilder.service.js"
    ]);
  });
});
