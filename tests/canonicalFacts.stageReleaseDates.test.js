"use strict";

/**
 * Canonical facts v2: admit-card and answer-key release dates are stored separately
 * (admit_card_release_date / answer_key_release_date). The extraction schemas keep their
 * stage-local `release_date`; it is stored under the field of its stage, and later stage
 * documents are diffed against the stored date of their own stage.
 */

const { buildCanonicalVerifiedFacts, CANONICAL_FACTS_VERSION } = require("../server/lib/recruitment/documentIntelligence/canonicalFacts");
const { storeVerifiedFactsAfterPublish } = require("../server/lib/recruitment/lifecycleAtomicPublish");
const { diffVerifiedFacts } = require("../server/lib/recruitment/documentIntelligence/factDiff");
const dc = require("../server/lib/recruitment/dateConflicts");
const { releaseFieldForStage } = require("../server/lib/recruitment/dateFactLabels");

const ADMIT = { value: "10.01.2027", page: 1, evidence: "Admit cards will be available from 10.01.2027" };
const ANSWER = { value: "01.03.2027", page: 1, evidence: "Answer keys will be uploaded on 01.03.2027" };

function fakeRepo(initial = null) {
  const state = { metadata: initial ? JSON.parse(JSON.stringify(initial)) : {} };
  return {
    state,
    getByRecruitmentId: jest.fn(async () => ({ metadata: JSON.parse(JSON.stringify(state.metadata)) })),
    upsertExtended: jest.fn(async (_rid, patch) => {
      state.metadata = JSON.parse(JSON.stringify(patch.metadata));
    })
  };
}

describe("stage of a release date", () => {
  test.each([
    ["ADMIT_CARD", "admit_card_release_date"],
    ["admit_card", "admit_card_release_date"],
    ["city_intimation", "admit_card_release_date"],
    ["ANSWER_KEY", "answer_key_release_date"],
    ["objection", "answer_key_release_date"],
    ["RESULT", null],
    [null, null]
  ])("%s → %s", (stage, field) => {
    expect(releaseFieldForStage(stage)).toBe(field);
  });
});

describe("building canonical facts", () => {
  test("the document type puts the grounded release date under its stage, with evidence", () => {
    const a = buildCanonicalVerifiedFacts({ groundedFacts: { release_date: ADMIT }, publishedText: "[Section: Important Dates]\nAdmit Card : 10 January 2027", documentType: "ADMIT_CARD" });
    expect(a.facts.admit_card_release_date).toMatchObject({ value: "10.01.2027", sourceVerified: true, evidence: ADMIT.evidence });
    expect(a.facts.release_date).toBeUndefined();
    expect(a.provenance.stageMapping).toEqual({ from: "release_date", to: "admit_card_release_date", basis: "document_type" });
    const k = buildCanonicalVerifiedFacts({ groundedFacts: { release_date: ANSWER }, publishedText: "[Section: Important Dates]\nAnswer Key : 01.03.2027", documentType: "ANSWER_KEY" });
    expect(k.facts.answer_key_release_date).toMatchObject({ value: "01.03.2027", sourceVerified: true });
    expect(k.facts.admit_card_release_date).toBeUndefined();
  });

  test("stage unknown: the one published stage row with the same date names it; otherwise it stays stage-less", () => {
    const text = "[Section: Important Dates]\nAdmit Card Release Date : 10.01.2027\nAnswer Key Release Date : 01.03.2027";
    const byRow = buildCanonicalVerifiedFacts({ groundedFacts: { release_date: ANSWER }, publishedText: text });
    expect(byRow.facts.answer_key_release_date).toMatchObject({ value: "01.03.2027", sourceVerified: true });
    expect(byRow.facts.admit_card_release_date).toMatchObject({ value: "10.01.2027", sourceVerified: false, humanApproved: true });
    expect(byRow.provenance.stageMapping).toMatchObject({ to: "answer_key_release_date", basis: "published_row" });
    const unknown = buildCanonicalVerifiedFacts({ groundedFacts: { release_date: { ...ADMIT, value: "12.01.2027" } }, publishedText: "[Section: Short Information]\nAvailable from 12.01.2027." });
    expect(unknown.facts.release_date).toMatchObject({ value: "12.01.2027", sourceVerified: true });
    expect(unknown.provenance.stageMapping).toMatchObject({ to: null, reason: "stage_unknown" });
  });

  test("both stage rows on the page are both stored; neither overwrites the other", () => {
    const out = buildCanonicalVerifiedFacts({ publishedText: "[Section: Important Dates]\nAdmit Card : 10.01.2027\nAnswer Key : 01.03.2027" });
    expect(out.facts.admit_card_release_date.value).toBe("10.01.2027");
    expect(out.facts.answer_key_release_date.value).toBe("01.03.2027");
  });
});

describe("storing after publish", () => {
  test("an answer-key publish after an admit-card publish keeps the admit-card date", async () => {
    const repo = fakeRepo();
    const admitDraft = { id: 1, payload: { data: "x", documentIntelligence: { documentType: "ADMIT_CARD", facts: { release_date: ADMIT } } } };
    await storeVerifiedFactsAfterPublish({ recruitmentId: 9, draft: admitDraft, eventType: "admit_card", publishedContent: { text: "[Section: Important Dates]\nAdmit Card : 10.01.2027", fields: {}, dateConflicts: [] }, approvedBy: "admin", repo });
    const answerDraft = { id: 2, payload: { data: "y", documentIntelligence: { documentType: "ANSWER_KEY", facts: { release_date: ANSWER } } } };
    await storeVerifiedFactsAfterPublish({ recruitmentId: 9, draft: answerDraft, eventType: "answer_key", publishedContent: { text: "[Section: Important Dates]\nAdmit Card : 10.01.2027\nAnswer Key : 01.03.2027", fields: {}, dateConflicts: [] }, approvedBy: "admin", repo });
    const facts = repo.state.metadata.verifiedFacts;
    expect(facts.admit_card_release_date).toMatchObject({ value: "10.01.2027" });
    expect(facts.answer_key_release_date).toMatchObject({ value: "01.03.2027", sourceVerified: true, evidence: ANSWER.evidence });
    expect(facts.release_date).toBeUndefined();
    expect(repo.state.metadata.verifiedFactsSource).toMatchObject({ schema: CANONICAL_FACTS_VERSION, version: 2, stageMapping: { to: "answer_key_release_date" } });
    expect(CANONICAL_FACTS_VERSION).toBe("canonical-facts-v2");
  });

  test("Template Builder drafts use their classification for the stage", async () => {
    const repo = fakeRepo();
    const draft = {
      id: 3,
      payload: {
        data: "z",
        classification: { event_type: "answer_key", documentType: "ANSWER_KEY" },
        templateExtraction: { runId: 1 },
        documentIntelligence: { templateBuilder: true, reviewEvidence: { fields: [{ field: "release_date", label: null, value: "01.03.2027", page: 1, evidence: ANSWER.evidence, sourceFound: true, status: "verified" }] } }
      }
    };
    await storeVerifiedFactsAfterPublish({ recruitmentId: 9, draft, eventType: null, publishedContent: { text: "[Section: Important Dates]\nAnswer Key : 01 March 2027", fields: {}, dateConflicts: [] }, approvedBy: "admin", repo });
    expect(repo.state.metadata.verifiedFacts.answer_key_release_date).toMatchObject({ value: "01.03.2027", sourceVerified: true });
    expect(repo.state.metadata.verifiedFacts.admit_card_release_date).toBeUndefined();
  });

  test("a decision on an admit-card date conflict is stored on the admit-card field", async () => {
    const existing = "[Section: Important Dates]\nAdmit Card Release Date : 05.02.2027\nAnswer Key Release Date : 01.03.2027";
    const update = "[Section: Important Dates]\nAdmit Card : 12 February 2027";
    const combined = require("../server/lib/recruitment/preparationPipeline/updateMergeContext").resolveCombinedPreviewText(existing, update, {});
    const c = dc.analyzeCombinedDates({ existingText: existing, combinedText: combined, updateText: update }).conflicts[0];
    const proposed = c.candidates.find((x) => x.origin === "proposed");
    const decided = dc.analyzeCombinedDates({
      existingText: existing,
      combinedText: combined,
      updateText: update,
      resolutions: { [c.conflictId]: { fact: c.fact, basis: c.basis, decision: "accept_proposed", chosenCandidateId: proposed.candidateId, chosen: { value: proposed.value }, rejected: [{ value: "05.02.2027", origin: "existing" }], revision: 1, by: "admin" } }
    });
    const repo = fakeRepo({ verifiedFacts: { admit_card_release_date: { value: "05.02.2027", sourceVerified: true }, answer_key_release_date: { value: "01.03.2027", sourceVerified: true } } });
    await storeVerifiedFactsAfterPublish({ recruitmentId: 9, draft: { id: 4, payload: { data: update } }, eventType: "admit_card", publishedContent: { text: decided.text, fields: {}, dateConflicts: decided.conflicts }, approvedBy: "admin", repo });
    const facts = repo.state.metadata.verifiedFacts;
    expect(facts.admit_card_release_date).toMatchObject({ value: "12 February 2027", dateConflictDecision: expect.objectContaining({ decision: "accept_proposed" }) });
    expect(facts.answer_key_release_date).toMatchObject({ value: "01.03.2027", sourceVerified: true });
  });

  test("stored stage dates are evidence for the matching date conflict", () => {
    const existing = "[Section: Important Dates]\nAdmit Card Release Date : 05.02.2027";
    const update = "[Section: Important Dates]\nAdmit Card : 12 February 2027";
    const combined = require("../server/lib/recruitment/preparationPipeline/updateMergeContext").resolveCombinedPreviewText(existing, update, {});
    const a = dc.analyzeCombinedDates({ existingText: existing, combinedText: combined, updateText: update });
    const withEv = dc.attachEvidence(a.conflicts, { existingFacts: { admit_card_release_date: { value: "05.02.2027", page: 2, evidence: "Admit card from 05.02.2027", sourceVerified: true } } });
    expect(withEv[0].candidates.find((x) => x.origin === "existing").evidence).toEqual([expect.objectContaining({ kind: "stored_verified_fact", page: 2 })]);
  });
});

describe("diffing a later stage document against stored facts", () => {
  const stored = { admit_card_release_date: { value: "10.01.2027", humanApproved: true }, answer_key_release_date: { value: "01.03.2027", humanApproved: true } };
  const entry = (diff, field) => diff.entries.find((e) => e.field === field);

  test("an admit-card notice is compared with the stored admit-card date, not the answer-key date", () => {
    const d = diffVerifiedFacts({ existing: stored, incoming: { release_date: { value: "10.01.2027" } }, documentType: "ADMIT_CARD" });
    expect(entry(d, "release_date")).toMatchObject({ action: "NO_CHANGE", previousValue: "10.01.2027" });
    expect(d.entries.map((e) => e.field)).not.toEqual(expect.arrayContaining(["admit_card_release_date", "answer_key_release_date"]));
  });

  test("an answer-key notice with another date conflicts with the stored (human-approved) answer-key date", () => {
    const d = diffVerifiedFacts({ existing: stored, incoming: { release_date: { value: "05.03.2027" } }, documentType: "ANSWER_KEY" });
    expect(entry(d, "release_date")).toMatchObject({ action: "CONFLICT", previousValue: "01.03.2027", reason: "differs_from_human_approved_value" });
  });

  test("a stage not stored yet is an addition, even when a stage-less legacy date exists", () => {
    const d = diffVerifiedFacts({ existing: { answer_key_release_date: { value: "01.03.2027" }, release_date: { value: "01.03.2027" } }, incoming: { release_date: { value: "10.01.2027" } }, documentType: "ADMIT_CARD" });
    expect(entry(d, "release_date")).toMatchObject({ action: "ADD", previousValue: null });
  });

  test("facts stored before the split keep the previous comparison", () => {
    const d = diffVerifiedFacts({ existing: { release_date: { value: "10.01.2027" } }, incoming: { release_date: { value: "10.01.2027" } }, documentType: "ADMIT_CARD" });
    expect(entry(d, "release_date")).toMatchObject({ action: "NO_CHANGE" });
  });
});
