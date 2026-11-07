"use strict";

/**
 * Review-note freshness: notes are reported current only for the draft state they were generated
 * for (body, field states, date-conflict decisions); the shared panel (Template Builder + Review
 * Center) never shows stale or missing notes as a current / issue-free review.
 */

jest.mock("../server/services/recruitmentReview.service", () => ({ getReviewItemById: jest.fn() }));
jest.mock("../server/services/generatorDraft.service", () => ({ getDraftById: jest.fn() }));

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { buildReviewNotesBasis, reviewNotesStatusFor } = require("../server/lib/recruitment/reviewNotesFreshness");
const recruitmentReviewService = require("../server/services/recruitmentReview.service");
const generatorDraftService = require("../server/services/generatorDraft.service");
const controller = require("../server/controllers/admin/recruitmentReviewQueue.controller");
const { buildDynamicSections } = require("../generator/builders/sectionBuilder");

const ROOT = path.join(__dirname, "..");
const BODY = "[Section: Important Dates]\nApplication Last Date : 10.01.2027\n\n[Section: Important Links]\nOfficial Website=https://example.gov.in/";
const FIELDS = [{ key: "application_last_date", state: "extracted", value: "10.01.2027", page: 2, includeInDraft: true }];
const NOTES = [{ code: "INVALID_DATE", message: "Check the exam date", section: "Important Dates" }];

function draftPayload(extra = {}, teExtra = {}) {
  return {
    data: BODY,
    templateExtraction: {
      fields: FIELDS,
      draftReviewNotes: NOTES,
      reviewNotesBasis: buildReviewNotesBasis({ body: BODY, fields: FIELDS, presentationVersion: "v1", runId: 3, runRevision: 2, generatedAt: "2026-10-19T09:00:00.000Z" }),
      ...teExtra
    },
    ...extra
  };
}

describe("status", () => {
  test("notes generated for this body and these field states are current", () => {
    expect(reviewNotesStatusFor(draftPayload())).toMatchObject({ status: "current", reasons: [], noteCount: 1, basis: { runId: 3, runRevision: 2, presentationVersion: "v1" } });
  });

  test("line-ending / trailing-space differences are not a change", () => {
    expect(reviewNotesStatusFor(draftPayload({ data: `${BODY.replace(/\n/g, "\r\n")}  \r\n` })).status).toBe("current");
  });

  test.each([
    ["body edit", draftPayload({ data: BODY.replace("10.01.2027", "31.01.2027") }), ["body_changed"]],
    ["section added", draftPayload({ data: `${BODY}\n\n[Section: FAQ]\nQ: x\nA: y` }), ["body_changed"]],
    ["section removed", draftPayload({ data: BODY.split("\n\n")[0] }), ["body_changed"]],
    ["sections reordered", draftPayload({ data: BODY.split("\n\n").reverse().join("\n\n") }), ["body_changed"]],
    ["field state change", draftPayload({}, { fields: [{ ...FIELDS[0], state: "manually_corrected", value: "31.01.2027" }] }), ["fields_changed"]],
    ["date-conflict decision", draftPayload({ dateConflictResolutions: { "dc-0123456789abcdef": { decision: "accept_existing", chosenCandidateId: "c-0123456789ab", revision: 1 } } }), ["date_conflict_decision_changed"]]
  ])("%s makes earlier notes need refresh", (_name, payload, reasons) => {
    expect(reviewNotesStatusFor(payload)).toMatchObject({ status: "needs_refresh", reasons });
  });

  test("notes without a recorded basis (older drafts) are not reported current", () => {
    const p = draftPayload();
    delete p.templateExtraction.reviewNotesBasis;
    expect(reviewNotesStatusFor(p)).toMatchObject({ status: "needs_refresh", reasons: ["no_version_recorded"] });
  });

  test("missing, unreadable and non-Template-Builder notes have their own states", () => {
    expect(reviewNotesStatusFor(draftPayload({}, { draftReviewNotes: undefined })).status).toBe("not_recorded");
    expect(reviewNotesStatusFor(draftPayload({}, { draftReviewNotes: { bad: true } })).status).toBe("unavailable");
    expect(reviewNotesStatusFor({ data: BODY }).status).toBe("not_recorded");
    expect(reviewNotesStatusFor(null).status).toBe("not_recorded");
  });

  test("a basis for the new body (re-render) makes the new notes current; the old basis would not", () => {
    const next = BODY.replace("10.01.2027", "31.01.2027");
    const old = draftPayload({ data: next });
    expect(reviewNotesStatusFor(old).status).toBe("needs_refresh");
    const rerendered = draftPayload({ data: next }, { reviewNotesBasis: buildReviewNotesBasis({ body: next, fields: FIELDS }) });
    expect(reviewNotesStatusFor(rerendered).status).toBe("current");
  });
});

function fakeDom() {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.ownText = "";
      this.className = "";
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
  const document = { createElement: (tag) => new FakeNode(tag), createTextNode: (t) => Object.assign(new FakeNode("#text"), { ownText: String(t) }) };
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "public/assets/js/admin-template-review.js"), "utf8"), { window, document, URL, Node: FakeNode });
  return { panel: window.SSITemplateReview, root: () => new FakeNode("div") };
}
const notesBox = (root) => root.all().find((n) => /\btbr-notes\b/.test(n.className) && n.tagName === "section");
const te = (extra) => ({ draftId: 41, reviewState: "unresolved_fields", template: { name: "Universal", system: true }, fields: [], tables: [], ...extra });

describe("shared review panel", () => {
  test("stale notes are labelled as describing an earlier draft state, with the reason", () => {
    const { panel, root } = fakeDom();
    const c = root();
    panel.render(c, te({ draftReviewNotes: NOTES, reviewNotesStatus: { status: "needs_refresh", reasons: ["body_changed"], basis: { generatedAt: "2026-10-19T09:00:00.000Z" } } }));
    const box = notesBox(c);
    expect(box.className).toMatch(/tbr-notes--stale/);
    expect(box.textContent).toContain("Review notes · need refresh (draft changed)");
    expect(box.textContent).toMatch(/earlier state of this draft \(generated 2026-10-19T09:00:00\.000Z\): the draft text was edited/);
    expect(box.textContent).toContain("Notes from the earlier draft state (1)");
    expect(box.textContent).toContain("Check the exam date");
    expect(box.textContent).not.toContain("needs review (1)");
    expect(box.textContent).not.toContain("Current review notes");
  });

  test("stale empty notes never read as an issue-free result", () => {
    const { panel, root } = fakeDom();
    const c = root();
    panel.render(c, te({ draftReviewNotes: [], reviewNotesStatus: { status: "needs_refresh", reasons: ["fields_changed"] } }));
    const box = notesBox(c);
    expect(box.textContent).not.toContain("No outstanding presentation review notes");
    expect(box.textContent).toMatch(/not an “issue-free” result/);
  });

  test("current notes say so; unavailable status is an error state", () => {
    const { panel, root } = fakeDom();
    const c = root();
    panel.render(c, te({ draftReviewNotes: NOTES, reviewNotesStatus: { status: "current", reasons: [] } }));
    expect(notesBox(c).textContent).toContain("Current review notes — generated for this draft version.");
    expect(notesBox(c).textContent).toContain("Review notes · needs review (1)");
    const d = root();
    panel.render(d, te({ draftReviewNotes: [], reviewNotesStatus: { status: "unavailable", reasons: ["notes_unreadable"] } }));
    expect(notesBox(d).className).toMatch(/tbr-notes--error/);
    expect(notesBox(d).textContent).not.toContain("No outstanding presentation review notes");
  });
});

describe("Review Center uses the same determination, per draft", () => {
  const res = () => {
    const out = {};
    out.status = jest.fn(() => out);
    out.json = jest.fn((b) => {
      out.body = b;
      return out;
    });
    return out;
  };
  const review = (id, draftId) => ({ id, status: "pending", event_type: "notification", processor_output: { origin: "template_builder", draftId } });
  const rules = [{ key: "a", label: "A", requirement: "optional", enabled: true }];

  test("each review item reports its own draft's freshness", async () => {
    const fresh = draftPayload();
    const edited = draftPayload({ data: `${BODY}\nEdited` });
    for (const p of [fresh, edited]) Object.assign(p.templateExtraction, { rules, classification: { family: "NEW_RECRUITMENT" }, extraction: { reliable: true } });
    const drafts = { 11: { id: 11, status: "draft", payload: fresh }, 12: { id: 12, status: "draft", payload: edited } };
    generatorDraftService.getDraftById.mockImplementation(async (id) => drafts[id]);
    const got = {};
    for (const [rid, did] of [[1, 11], [2, 12]]) {
      recruitmentReviewService.getReviewItemById.mockResolvedValueOnce(review(rid, did));
      const r = res();
      await controller.getRecruitmentReviewQueueHandler({ params: { id: rid } }, r);
      got[did] = r.body.data.template_extraction.reviewNotesStatus;
    }
    expect(got[11]).toEqual(reviewNotesStatusFor(fresh));
    expect(got[11].status).toBe("current");
    expect(got[12]).toMatchObject({ status: "needs_refresh", reasons: ["body_changed"] });
  });
});

describe("internal notes and freshness never reach public content", () => {
  test("the rendered page contains no notes or freshness text", () => {
    const page = buildDynamicSections(draftPayload().data);
    expect(page).not.toMatch(/Check the exam date|need refresh|review notes|reviewNotesBasis|dateConflictResolutions/i);
  });

  test("no public renderer, page or sitemap code reads the freshness basis or conflict decisions", () => {
    const hits = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.(js|html)$/.test(entry.name) && /reviewNotesBasis|dateConflictResolutions/.test(fs.readFileSync(p, "utf8"))) hits.push(path.relative(ROOT, p).replace(/\\/g, "/"));
      }
    };
    ["server", "generator", "public", "private"].forEach((d) => walk(path.join(ROOT, d)));
    expect(hits.sort()).toEqual([
      "server/lib/recruitment/combinedPublishContent.js",
      "server/lib/recruitment/reviewNotesFreshness.js",
      "server/services/dateConflictResolution.service.js",
      "server/services/generatorDraft.service.js",
      "server/services/templateBuilder.service.js"
    ]);
  });
});
