"use strict";

/**
 * Unit: Manual Publish content for Recruitment-bound drafts on the existing canonical page.
 * Pure — no DB.
 */

const {
  resolveCombinedPublishContent,
  resolveDraftRecruitmentId
} = require("../server/lib/recruitment/combinedPublishContent");
const {
  resolveCombinedPreviewText
} = require("../server/lib/recruitment/preparationPipeline/updateMergeContext");

const EXISTING = `[Section: Short Information]
Existing recruitment body — 609 posts.

[Section: Vacancy Details]
Assistant Engineer (Civil): 400

[Section: Important Dates]
Application Start: 01-03-2026
Last Date: 31-03-2026

[Section: Important Links]
Official Website: https://uppsc.up.nic.in/`;

const UPDATE_ONLY = `[Section: Admit Card Details]
Admit card released for Mains (update 473).

[Section: Important Dates]
Admit Card: 20-09-2026`;

const PAGE = {
  id: 14,
  slug: "uppsc-engineering-2026",
  recruitment_id: 14,
  raw_text: EXISTING,
  post_name: "Assistant Engineer",
  total_posts: "609",
  advertisement_no: "A-3/E-1/2026",
  category: "UP",
  qualification: null,
  state: "uttar pradesh",
  department: "uppsc"
};
const RESOLUTION = { status: "unique", page: { id: 14, slug: "uppsc-engineering-2026" } };
const DRAFT = { id: 32, status: "draft", recruitment_id: 14, payload: { data: UPDATE_ONLY, updateId: 473 } };

function base(overrides = {}) {
  return {
    draftRow: DRAFT,
    recruitmentId: 14,
    resolution: RESOLUTION,
    oldSlug: "uppsc-engineering-2026",
    existingPage: PAGE,
    text: UPDATE_ONLY,
    fields: {
      postName: "",
      totalPosts: "",
      advertisementNo: "",
      category: "",
      qualification: null,
      state: null,
      department: null
    },
    ...overrides
  };
}

describe("resolveCombinedPublishContent", () => {
  test("existing Recruitment + Update → combined content (existing kept, update added)", () => {
    const out = resolveCombinedPublishContent(base());
    expect(out.applied).toBe(true);
    expect(out.canonicalSlug).toBe("uppsc-engineering-2026");
    expect(out.canonicalPageId).toBe(14);
    expect(out.text).toMatch(/Existing recruitment body/);
    expect(out.text).toMatch(/Assistant Engineer \(Civil\): 400/);
    expect(out.text).toMatch(/Official Website/);
    expect(out.text).toMatch(/Admit card released for Mains \(update 473\)/);
    expect(out.text).toMatch(/Admit Card\s*:\s*20-09-2026/);
    // A stage never adds its own section: its text goes to Important Instructions.
    expect(out.sectionDiff.added).not.toContain("Admit Card Details");
    expect(out.sectionDiff.added).toContain("Important Instructions");
    expect(out.sectionDiff.removed).toEqual([]);
  });

  test("publish text is identical to Combined Preview text", () => {
    const out = resolveCombinedPublishContent(base());
    const preview = resolveCombinedPreviewText(EXISTING, UPDATE_ONLY, { mergeAlreadyApplied: false });
    expect(out.text).toBe(preview);
  });

  test("draft already merged (mergeApplied) → editor text used as-is, like preview", () => {
    const merged = resolveCombinedPreviewText(EXISTING, UPDATE_ONLY, {});
    const out = resolveCombinedPublishContent(
      base({
        draftRow: { ...DRAFT, payload: { data: merged, mergeApplied: true } },
        text: merged
      })
    );
    expect(out.applied).toBe(true);
    expect(out.text).toBe(merged);
  });

  test("idempotent: editor already containing the full page is not merged twice", () => {
    const merged = resolveCombinedPreviewText(EXISTING, UPDATE_ONLY, {});
    const out = resolveCombinedPublishContent(base({ text: merged }));
    expect(out.text).toBe(merged);
    expect((out.text.match(/\[Section: Important Instructions\]/g) || []).length).toBe(1);
    expect((out.text.match(/Admit card released for Mains/g) || []).length).toBe(1);
    expect((out.text.match(/\[Section: Short Information\]/g) || []).length).toBe(1);
  });

  test("blank draft metadata keeps existing page values; non-blank draft values win", () => {
    const out = resolveCombinedPublishContent(
      base({
        fields: {
          postName: "",
          totalPosts: "650",
          advertisementNo: "",
          category: "",
          qualification: null,
          state: null,
          department: null
        }
      })
    );
    expect(out.fields.postName).toBe("Assistant Engineer");
    expect(out.fields.totalPosts).toBe("650");
    expect(out.fields.advertisementNo).toBe("A-3/E-1/2026");
    expect(out.fields.category).toBe("UP");
    expect(out.fields.state).toBe("uttar pradesh");
    expect(out.fields.department).toBe("uppsc");
    expect(out.fields.qualification).toBeNull();
    expect(out.preservedFields).toEqual(
      expect.arrayContaining(["post_name", "advertisement_no", "category", "state", "department"])
    );
    expect(out.preservedFields).not.toContain("total_posts");
  });

  test("new Recruitment / create mode (no oldSlug) → unchanged", () => {
    const out = resolveCombinedPublishContent(base({ oldSlug: "", existingPage: null }));
    expect(out).toMatchObject({ applied: false, reason: "create_mode", text: UPDATE_ONLY });
  });

  test("update-only draft (no Recruitment) → unchanged", () => {
    const out = resolveCombinedPublishContent(
      base({ draftRow: { ...DRAFT, recruitment_id: null }, recruitmentId: null })
    );
    expect(out).toMatchObject({ applied: false, reason: "update_only_draft", text: UPDATE_ONLY });
  });

  test("plain page edit (no draft) → unchanged (full-page editing preserved)", () => {
    const out = resolveCombinedPublishContent(base({ draftRow: null }));
    expect(out).toMatchObject({ applied: false, reason: "no_draft", text: UPDATE_ONLY });
  });

  test("already-published draft → unchanged", () => {
    const out = resolveCombinedPublishContent(base({ draftRow: { ...DRAFT, status: "published" } }));
    expect(out.applied).toBe(false);
  });

  test("oldSlug is not the Recruitment's canonical page → unchanged", () => {
    expect(resolveCombinedPublishContent(base({ oldSlug: "some-other-page" })).reason).toBe(
      "not_recruitment_canonical_page"
    );
    expect(
      resolveCombinedPublishContent(base({ resolution: { status: "ambiguous", page: null } })).reason
    ).toBe("not_recruitment_canonical_page");
    expect(
      resolveCombinedPublishContent(base({ resolution: { status: "none", page: null } })).reason
    ).toBe("not_recruitment_canonical_page");
  });

  test("existing page row mismatch/empty → unchanged", () => {
    expect(resolveCombinedPublishContent(base({ existingPage: { ...PAGE, id: 99 } })).reason).toBe(
      "canonical_page_row_missing"
    );
    expect(resolveCombinedPublishContent(base({ existingPage: { ...PAGE, raw_text: "" } })).reason).toBe(
      "existing_page_empty"
    );
  });
});

describe("resolveDraftRecruitmentId", () => {
  test("column first, then payload.mergeContext.recruitment.id, else null", () => {
    expect(resolveDraftRecruitmentId({ recruitment_id: 14, payload: {} })).toBe(14);
    expect(
      resolveDraftRecruitmentId({
        recruitment_id: null,
        payload: { mergeContext: { recruitment: { id: 7 } } }
      })
    ).toBe(7);
    expect(resolveDraftRecruitmentId({ recruitment_id: null, payload: {} })).toBeNull();
    expect(resolveDraftRecruitmentId(null)).toBeNull();
  });
});
