"use strict";

/**
 * Important Dates conflicts in the Manual Publish combined content (lib/recruitment/dateConflicts):
 * detection, equivalent dates, recorded decisions, evidence, and server-owned decision metadata.
 */

const dc = require("../server/lib/recruitment/dateConflicts");
const { resolveCombinedPreviewText } = require("../server/lib/recruitment/preparationPipeline/updateMergeContext");

const EXISTING = `[Section: Short Information]
Example Board recruitment for 120 posts.

[Section: Important Dates]
Application Last Date : 10.01.2027
Admit Card Release Date : 05.02.2027
Exam Date : 20.02.2027

[Section: Important Links]
Official Website=https://example.gov.in/
Apply Online=https://example.gov.in/apply`;

function analyze(update, resolutions = null, existing = EXISTING) {
  const combinedText = resolveCombinedPreviewText(existing, update, {});
  return { combinedText, ...dc.analyzeCombinedDates({ existingText: existing, combinedText, updateText: update, resolutions }) };
}

function datesRows(text) {
  return dc.importantDatesRows(text).map((r) => `${r.label} : ${r.value}`);
}

function decide(conflict, decision, origin) {
  const cand = origin ? conflict.candidates.find((c) => c.origin === origin) : null;
  return { [conflict.conflictId]: { fact: conflict.fact, decision, chosenCandidateId: cand ? cand.candidateId : null, chosen: cand ? { value: cand.value } : null, rejected: [], by: "admin", at: "2026-10-19T10:00:00.000Z", revision: 1, basis: conflict.basis } };
}

describe("detection", () => {
  test("a same-date alias (10.01.2027 vs 10 January 2027, another label) is not a conflict and adds no row", () => {
    const a = analyze("[Section: Important Dates]\nLast Date to Apply : 10 January 2027");
    expect(a.conflicts).toEqual([]);
    expect(a.gate.allowed).toBe(true);
    expect(datesRows(a.text).filter((r) => /Last Date|Application Last Date/.test(r))).toEqual(["Application Last Date : 10.01.2027"]);
    expect(a.equivalents).toEqual([
      expect.objectContaining({ fact: "application_last_date", existing: { label: "Application Last Date", value: "10.01.2027" }, proposed: { label: "Last Date to Apply", value: "10 January 2027" } })
    ]);
  });

  test("different dates for one fact are an unresolved conflict; both values stay distinct and none is chosen", () => {
    const a = analyze("[Section: Important Dates]\nAdmit Card : 12 February 2027");
    expect(a.conflicts).toHaveLength(1);
    const c = a.conflicts[0];
    expect(c).toMatchObject({ fact: "admit_card_release_date", factLabel: "Admit Card Date", kind: "different_dates", status: "unresolved", resolution: null });
    expect(c.conflictId).toMatch(dc.CONFLICT_ID_RE);
    expect(c.candidates.map((x) => [x.origin, x.value, x.rows.map((r) => r.label)])).toEqual([
      ["existing", "05.02.2027", ["Admit Card Release Date"]],
      ["proposed", "12 February 2027", ["Admit Card"]]
    ]);
    expect(a.gate).toMatchObject({ allowed: false, unresolved: 1, resolved: 0 });
    // Neither value collapses into a single row while unresolved.
    expect(datesRows(a.text)).toEqual(expect.arrayContaining(["Admit Card Release Date : 05.02.2027", "Admit Card : 12 February 2027"]));
    expect(a.text).toBe(a.combinedText);
  });

  test("a placeholder against a real date is a conflict of kind missing_value", () => {
    const a = analyze("[Section: Important Dates]\nExamination Date : Notify Soon");
    expect(a.conflicts).toEqual([expect.objectContaining({ fact: "exam_date", kind: "missing_value", status: "unresolved" })]);
  });

  test("a new value for an existing date field (same label) is a conflict: current → proposed, publish blocked until decided", () => {
    const a = analyze("[Section: Important Dates]\nApplication Last Date : 31.01.2027");
    expect(a.conflicts).toHaveLength(1);
    expect(a.conflicts[0]).toMatchObject({ fact: "application_last_date", kind: "different_dates", status: "unresolved" });
    expect(a.conflicts[0].candidates.map((c) => [c.origin, c.value, c.rows.map((r) => [r.label, r.inContent])])).toEqual([
      ["existing", "10.01.2027", [["Application Last Date", false]]],
      ["proposed", "31.01.2027", [["Application Last Date", true]]]
    ]);
    expect(a.gate).toMatchObject({ allowed: false, unresolved: 1 });
    expect(a.labelUpdates).toEqual([]);
  });

  test("same-label date change: Keep Existing restores the published value in place; unrelated rows unchanged", () => {
    const update = "[Section: Important Dates]\nApplication Last Date : 31.01.2027";
    const c = analyze(update).conflicts[0];
    const a = analyze(update, decide(c, "accept_existing", "existing"));
    expect(a.gate.allowed).toBe(true);
    expect(datesRows(a.text)).toEqual(["Application Last Date : 10.01.2027", "Admit Card Release Date : 05.02.2027", "Exam Date : 20.02.2027"]);
    expect(a.text).not.toMatch(/31\.01\.2027/);
    expect(a.text).toMatch(/Apply Online=https:\/\/example\.gov\.in\/apply/);
  });

  test("same-label date change: Accept Proposed publishes the new value once; the old value is gone", () => {
    const update = "[Section: Important Dates]\nApplication Last Date : 31.01.2027";
    const c = analyze(update).conflicts[0];
    const a = analyze(update, decide(c, "accept_proposed", "proposed"));
    expect(a.gate.allowed).toBe(true);
    expect(datesRows(a.text)).toEqual(["Application Last Date : 31.01.2027", "Admit Card Release Date : 05.02.2027", "Exam Date : 20.02.2027"]);
    expect(a.text).not.toMatch(/10\.01\.2027/);
  });

  test("same-label date change: Keep for Review keeps publish blocked", () => {
    const update = "[Section: Important Dates]\nApplication Last Date : 31.01.2027";
    const c = analyze(update).conflicts[0];
    const a = analyze(update, decide(c, "unable_to_verify", null));
    expect(a.gate).toMatchObject({ allowed: false, unableToVerify: 1 });
  });

  test("a new, separate date (e.g. Result Date) is an addition, not a conflict", () => {
    const a = analyze("[Section: Important Dates]\nResult Date : 30.04.2027");
    expect(a.conflicts).toEqual([]);
    expect(a.gate.allowed).toBe(true);
    expect(datesRows(a.text)).toEqual(expect.arrayContaining(["Application Last Date : 10.01.2027", "Admit Card Release Date : 05.02.2027", "Exam Date : 20.02.2027", "Result Date : 30.04.2027"]));
  });

  test("filling a published placeholder (Notify Soon) under the same label is not a conflict", () => {
    const existing = EXISTING.replace("Exam Date : 20.02.2027", "Exam Date : Notify Soon");
    const a = analyze("[Section: Important Dates]\nExam Date : 20.02.2027", null, existing);
    expect(a.conflicts).toEqual([]);
    expect(a.gate.allowed).toBe(true);
    expect(a.labelUpdates).toEqual([expect.objectContaining({ label: "Exam Date", previousValue: "Notify Soon", value: "20.02.2027" })]);
  });

  test("a decision recorded for another Recruitment or page does not apply (stale)", () => {
    const update = "[Section: Important Dates]\nApplication Last Date : 31.01.2027";
    const combinedText = resolveCombinedPreviewText(EXISTING, update, {});
    const c = analyze(update).conflicts[0];
    const record = decide(c, "accept_proposed", "proposed");
    record[c.conflictId] = { ...record[c.conflictId], recruitmentId: 14, pageId: 140 };
    const run = (scope) => dc.analyzeCombinedDates({ existingText: EXISTING, combinedText, updateText: update, resolutions: record, scope });
    expect(run({ recruitmentId: 14, pageId: 140 }).gate.allowed).toBe(true);
    const other = run({ recruitmentId: 99, pageId: 140 });
    expect(other.gate).toMatchObject({ allowed: false, stale: 1 });
    expect(other.conflicts[0].staleResolution.reason).toBe("recruitment_changed_since_decision");
    expect(run({ recruitmentId: 14, pageId: 141 }).gate.allowed).toBe(false);
  });

  test("unrelated dates and links stay distinct", () => {
    const a = analyze("[Section: Important Dates]\nAdmit Card : 12.02.2027\nResult Date : 30.04.2027\n\n[Section: Important Links]\nAdmit Card=https://example.gov.in/admit");
    expect(a.conflicts.map((c) => c.fact)).toEqual(["admit_card_release_date"]);
    expect(datesRows(a.text)).toEqual(
      expect.arrayContaining(["Application Last Date : 10.01.2027", "Exam Date : 20.02.2027", "Result Date : 30.04.2027"])
    );
    expect(a.text).toMatch(/Official Website=https:\/\/example\.gov\.in\//);
    expect(a.text).toMatch(/Admit Card=https:\/\/example\.gov\.in\/admit/);
  });

  test("conflict ids are deterministic and change when a value changes", () => {
    const one = analyze("[Section: Important Dates]\nAdmit Card : 12.02.2027").conflicts[0];
    const again = analyze("[Section: Important Dates]\nAdmit Card : 12.02.2027").conflicts[0];
    const other = analyze("[Section: Important Dates]\nAdmit Card : 14.02.2027").conflicts[0];
    expect(again.conflictId).toBe(one.conflictId);
    expect(other.conflictId).not.toBe(one.conflictId);
  });

  test("a pre-merged draft (editor already holds both rows) is detected the same way", () => {
    const merged = resolveCombinedPreviewText(EXISTING, "[Section: Important Dates]\nAdmit Card : 12.02.2027", {});
    const a = dc.analyzeCombinedDates({ existingText: EXISTING, combinedText: resolveCombinedPreviewText(EXISTING, merged, { mergeAlreadyApplied: true }), updateText: merged });
    expect(a.conflicts).toHaveLength(1);
    expect(a.conflicts[0].candidates.map((c) => c.origin)).toEqual(["existing", "proposed"]);
  });

  test("old pages and drafts without Important Dates or decisions are unaffected", () => {
    const plain = "[Section: Short Information]\nNo dates here.";
    const a = dc.analyzeCombinedDates({ existingText: plain, combinedText: plain, updateText: plain, resolutions: undefined });
    expect(a).toMatchObject({ conflicts: [], text: plain, gate: { allowed: true } });
  });
});

describe("recorded decisions", () => {
  const UPDATE = "[Section: Important Dates]\nAdmit Card : 12 February 2027";

  test("accepting the proposed value publishes only that row; the existing row is removed, not overwritten", () => {
    const c = analyze(UPDATE).conflicts[0];
    const a = analyze(UPDATE, decide(c, "accept_proposed", "proposed"));
    expect(a.conflicts[0]).toMatchObject({ status: "resolved", resolution: expect.objectContaining({ decision: "accept_proposed", chosenValue: "12 February 2027" }) });
    expect(a.gate.allowed).toBe(true);
    expect(datesRows(a.text)).toContain("Admit Card : 12 February 2027");
    expect(a.text).not.toMatch(/05\.02\.2027/);
    expect(a.removedRows).toEqual([{ conflictId: c.conflictId, label: "Admit Card Release Date", value: "05.02.2027" }]);
    expect(datesRows(a.text)).toEqual(expect.arrayContaining(["Application Last Date : 10.01.2027", "Exam Date : 20.02.2027"]));
  });

  test("accepting the existing value keeps the published row only", () => {
    const c = analyze(UPDATE).conflicts[0];
    const a = analyze(UPDATE, decide(c, "accept_existing", "existing"));
    expect(a.gate.allowed).toBe(true);
    expect(datesRows(a.text)).toContain("Admit Card Release Date : 05.02.2027");
    expect(a.text).not.toMatch(/12 February 2027/);
  });

  test("unable to verify keeps both rows and keeps the gate closed", () => {
    const c = analyze(UPDATE).conflicts[0];
    const a = analyze(UPDATE, decide(c, "unable_to_verify", null));
    expect(a.conflicts[0].status).toBe("unable_to_verify");
    expect(a.gate).toMatchObject({ allowed: false, unableToVerify: 1 });
    expect(a.text).toMatch(/05\.02\.2027/);
    expect(a.text).toMatch(/12 February 2027/);
  });

  test("a stored decision whose value does not match its decision is ignored (fails closed)", () => {
    const c = analyze(UPDATE).conflicts[0];
    const forged = decide(c, "accept_existing", "proposed");
    const a = analyze(UPDATE, forged);
    expect(a.conflicts[0].status).toBe("unresolved");
    expect(a.gate.allowed).toBe(false);
  });

  test("a decision for an older value does not resolve a changed conflict", () => {
    const c = analyze(UPDATE).conflicts[0];
    const a = analyze("[Section: Important Dates]\nAdmit Card : 14.02.2027", decide(c, "accept_proposed", "proposed"));
    expect(a.conflicts[0].status).toBe("unresolved");
    expect(a.gate.allowed).toBe(false);
  });

  test("a decision that cannot be applied to the text refuses instead of publishing both values", () => {
    const c = { ...analyze(UPDATE).conflicts[0], status: "resolved" };
    c.resolution = { chosenCandidateId: c.candidates[1].candidateId };
    const out = dc.applyResolutions("[Section: Important Dates]\nSomething else : 1.1.2027", [c]);
    expect(out.failures).toEqual([{ conflictId: c.conflictId, label: "Admit Card Release Date" }]);
    expect(out.text).toBe("[Section: Important Dates]\nSomething else : 1.1.2027");
  });
});

describe("evidence", () => {
  const ctx = {
    existingSource: { name: "Published page /example", url: "/admin/page-manager?q=example", recordedAt: "2026-10-01T00:00:00.000Z" },
    proposedSource: { name: "Draft #5 source: example.gov.in", url: "javascript:alert(1)", note: "Configured official source" },
    existingFacts: { exam_date: { value: "20.02.2027", page: 3, evidence: "Exam on 20.02.2027", approvedBy: "admin", approvedAt: "2026-09-01T00:00:00.000Z" } },
    proposedEvidence: { fields: [{ field: "admit_card_release_date", label: null, value: "12.02.2027", page: 1, evidence: "Admit card from 12.02.2027", sourceFound: true }] }
  };

  test("evidence is attached only for the same fact and the same date, and is reported unavailable otherwise", () => {
    const a = analyze("[Section: Important Dates]\nAdmit Card : 12 February 2027\nExamination Date : 22.02.2027");
    const withEv = dc.attachEvidence(a.conflicts, ctx);
    const admit = withEv.find((c) => c.fact === "admit_card_release_date");
    const proposed = admit.candidates.find((c) => c.origin === "proposed");
    const existing = admit.candidates.find((c) => c.origin === "existing");
    expect(proposed.evidence).toEqual([expect.objectContaining({ origin: "proposed", page: 1, excerpt: "Admit card from 12.02.2027" })]);
    expect(proposed.evidenceStatus).toBe("available");
    expect(existing.evidence).toEqual([]);
    expect(existing.evidenceStatus).toBe("unavailable");
    const exam = withEv.find((c) => c.fact === "exam_date");
    expect(exam.candidates.find((c) => c.origin === "existing").evidence).toEqual([expect.objectContaining({ kind: "stored_verified_fact", page: 3, recordedBy: "admin" })]);
    expect(exam.candidates.find((c) => c.origin === "proposed").evidenceStatus).toBe("unavailable");
  });

  test("unsafe source URLs are not linkable; same-site paths and http(s) are", () => {
    const a = dc.attachEvidence(analyze("[Section: Important Dates]\nAdmit Card : 12.02.2027").conflicts, ctx);
    const [existing, proposed] = a[0].candidates;
    expect(existing.sources[0].url).toBe("/admin/page-manager?q=example");
    expect(proposed.sources[0]).toMatchObject({ name: "Draft #5 source: example.gov.in", url: null });
    expect(dc.safeLinkUrl("https://ssc.gov.in/a.pdf")).toBe("https://ssc.gov.in/a.pdf");
    expect(dc.safeLinkUrl("//evil.example/x")).toBeNull();
    expect(dc.safeLinkUrl("data:text/html,x")).toBeNull();
  });
});

describe("decisions are server-owned draft metadata", () => {
  jest.resetModules();
  jest.doMock("../server/repositories/generatorDraft.repository", () => ({
    tableExists: jest.fn(async () => true),
    findById: jest.fn(),
    updateDraft: jest.fn(async () => true),
    countByStatus: jest.fn(async () => 0),
    insertDraft: jest.fn(async () => 9),
    linkageColumnsExist: jest.fn(async () => true)
  }));
  jest.doMock("../server/services/recruitmentReview.service", () => ({ syncDraftHumanEdit: jest.fn(async () => {}) }));
  const repo = require("../server/repositories/generatorDraft.repository");
  const drafts = require("../server/services/generatorDraft.service");
  const stored = { conflictId: "dc-0123456789abcdef", decision: "accept_proposed", by: "admin", revision: 1 };

  test("a client save can neither plant, replace nor drop the recorded decisions", async () => {
    repo.findById.mockResolvedValue({ id: 8, status: "draft", payload: { data: "[Section: Important Dates]\nAdmit Card : 12.02.2027", dateConflictResolutions: { "dc-0123456789abcdef": stored } } });
    await drafts.saveDraft({ id: 8, payload: { title: "Draft title", data: "[Section: Important Dates]\nAdmit Card : 12.02.2027 edited" } });
    expect(repo.updateDraft.mock.calls[0][1].payload.dateConflictResolutions).toEqual({ "dc-0123456789abcdef": stored });
    await drafts.saveDraft({ id: 8, payload: { title: "Draft title", data: "x".repeat(30), dateConflictResolutions: { "dc-ffffffffffffffff": { decision: "accept_existing", by: "forged" } } } });
    expect(repo.updateDraft.mock.calls[1][1].payload.dateConflictResolutions).toEqual({ "dc-0123456789abcdef": stored });
    await drafts.saveDraft({ payload: { title: "New draft", data: "y".repeat(30), dateConflictResolutions: { "dc-ffffffffffffffff": { decision: "accept_existing" } } } });
    expect(repo.insertDraft.mock.calls[0][0].payload).not.toHaveProperty("dateConflictResolutions");
  });
});
