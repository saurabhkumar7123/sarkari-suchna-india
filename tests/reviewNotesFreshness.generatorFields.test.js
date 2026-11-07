"use strict";

/**
 * Review notes are current only for the Generator form fields they were generated with (title,
 * Last Date, post name, total posts, advertisement no.) as well as the body, field states and
 * date-conflict decisions. Missing or unprovable bases are never reported current.
 */

const { buildReviewNotesBasis, reviewNotesStatusFor, GENERATOR_FIELDS } = require("../server/lib/recruitment/reviewNotesFreshness");

const BODY = "[Section: Important Dates]\nApplication Last Date : 10.01.2027";
const FIELDS = [{ key: "application_last_date", state: "verified", value: "10.01.2027", page: 2, includeInDraft: true }];
const FORM = { title: "Example Board Clerk 2026", lastDate: "10/01/2027", post_name: "Clerk", total_posts: "120", advertisement_no: "01/2026" };

function payload(extra = {}, basisInput = {}) {
  const p = { ...FORM, data: BODY, ...extra };
  return {
    ...p,
    templateExtraction: {
      fields: FIELDS,
      draftReviewNotes: [{ code: "X", message: "Check the exam date" }],
      reviewNotesBasis: buildReviewNotesBasis({ body: BODY, fields: FIELDS, generatorFields: { ...FORM }, ...basisInput })
    }
  };
}

test("the basis covers the Generator form fields", () => {
  expect(GENERATOR_FIELDS).toEqual(["title", "lastDate", "post_name", "total_posts", "advertisement_no"]);
  expect(reviewNotesStatusFor(payload())).toMatchObject({ status: "current", reasons: [] });
});

test.each([
  ["title edit", { title: "Example Board Clerk 2026 — Date Extended" }],
  ["Last Date edit", { lastDate: "31/01/2027" }],
  ["Last Date cleared", { lastDate: "" }],
  ["total posts edit", { total_posts: "125" }],
  ["advertisement no. edit", { advertisement_no: "02/2026" }]
])("%s makes the notes need refresh", (_name, edit) => {
  expect(reviewNotesStatusFor(payload(edit))).toMatchObject({ status: "needs_refresh", reasons: ["generator_fields_changed"] });
});

test("whitespace-only changes to the fields or the body are not a change", () => {
  expect(reviewNotesStatusFor(payload({ title: `  ${FORM.title.replace(" ", "  ")} `, data: `${BODY}  \r\n` })).status).toBe("current");
});

test("body edit, field-state change and a date-conflict decision are still detected alongside form edits", () => {
  const p = payload({ data: BODY.replace("10.01.2027", "31.01.2027"), lastDate: "31/01/2027", dateConflictResolutions: { "dc-0123456789abcdef": { decision: "accept_proposed", chosenCandidateId: "c-0123456789ab", revision: 1 } } });
  expect(reviewNotesStatusFor(p)).toMatchObject({ status: "needs_refresh", reasons: ["body_changed", "generator_fields_changed", "date_conflict_decision_changed"] });
});

test("a basis recorded before form fields were covered (version 1) is never reported current", () => {
  const p = payload();
  delete p.templateExtraction.reviewNotesBasis.generatorFieldsFingerprint;
  p.templateExtraction.reviewNotesBasis.version = 1;
  expect(reviewNotesStatusFor(p)).toMatchObject({ status: "needs_refresh", reasons: ["generator_fields_not_recorded"] });
});

test("re-generating notes for the edited fields makes them current again", () => {
  const edited = { ...FORM, lastDate: "31/01/2027" };
  const p = payload({ lastDate: "31/01/2027" });
  p.templateExtraction.reviewNotesBasis = buildReviewNotesBasis({ body: BODY, fields: FIELDS, generatorFields: edited });
  expect(reviewNotesStatusFor(p).status).toBe("current");
});
