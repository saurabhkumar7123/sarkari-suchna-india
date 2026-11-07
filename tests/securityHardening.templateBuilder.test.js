"use strict";

/**
 * Security hardening regressions for the Template Builder service (in-memory transactional
 * fakes; no MySQL, no network, no AI provider, nothing published):
 *   Fix 2 — authorized recruitment linkage only, audited; unresolved stage updates stay unbound.
 *   Fix 3 — duplicate-draft race: one logical draft per PDF/context (manual drafts get no Review Center item).
 *   Fix 4 — draft corrections are atomic: run, draft and audit commit or roll back together.
 *   Fix 5 — extracted values never reach review evidence as "verified".
 */

const { buildService, pdfFile, deferred, chsl, clone } = require("./fixtures/templates/templateBuilderTransactionalFakes");
const { evaluateTemplateDraftPublishGate } = require("../server/lib/recruitment/templateBuilder/publishGate");

const admin = { username: "admin" };
const reviewer2 = { username: "second-reviewer" };

async function preview(svc, extra = "same-bytes", sourceUrl = chsl.NOTIFICATION_PDF_URL) {
  return svc.processPdf({ file: pdfFile("CHSL", extra), sourceUrl }, admin);
}

async function draftFrom(svc, run) {
  return svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
}

function storedDraft(db, id) {
  return clone(db.drafts.get(Number(id)));
}

/* ------------------------------------------------------------------ */
/* Fix 3 — duplicate-draft race                                         */
/* ------------------------------------------------------------------ */

describe("Fix 3: duplicate drafts for the same PDF", () => {
  test("two previews of the same PDF made before any draft exists → one draft, second run reuses it", async () => {
    const { svc, db, draftService, reviewService } = buildService();
    const a = await preview(svc);
    const b = await preview(svc);
    expect(a.sampleSha256).toBe(b.sampleSha256);
    expect(b.result.duplicate).toMatchObject({ isDuplicate: false });

    const first = await draftFrom(svc, a);
    const second = await draftFrom(svc, b);
    expect(first.created).toBe(true);
    expect(second).toMatchObject({ created: false, reused: true, draftId: first.draftId, reviewId: null });
    expect(draftService.saveDraft).toHaveBeenCalledTimes(1);
    expect(reviewService.saveReviewItem).not.toHaveBeenCalled();
    expect(db.drafts.size).toBe(1);
    expect(db.reviews).toHaveLength(0);
    expect(db.runs.get(b.id)).toMatchObject({ status: "draft_created", draftId: first.draftId });
    expect(db.audit.map((x) => x.action)).toContain("draft.duplicate_reused");
  });

  test("concurrent createDraftFromRun on two previews of one PDF → exactly one logical draft", async () => {
    const { svc, db, gates } = buildService();
    const a = await preview(svc);
    const b = await preview(svc);
    const hold = deferred();
    gates.saveDraft = () => hold.promise;
    const pa = draftFrom(svc, a);
    const pb = draftFrom(svc, b);
    await new Promise((r) => setImmediate(r));
    hold.resolve();
    const results = await Promise.all([pa, pb]);
    expect(results.filter((r) => r.created === true)).toHaveLength(1);
    expect(results.filter((r) => r.reused === true)).toHaveLength(1);
    expect(new Set(results.map((r) => r.draftId)).size).toBe(1);
    expect(db.drafts.size).toBe(1);
    expect(db.reviews).toHaveLength(0);
  });

  test("control: without the per-PDF lock the same interleaving creates two drafts", async () => {
    const { svc, db, gates } = buildService({ lockMode: "none" });
    const a = await preview(svc);
    const b = await preview(svc);
    const hold = deferred();
    gates.saveDraft = () => hold.promise;
    const pa = draftFrom(svc, a);
    const pb = draftFrom(svc, b);
    await new Promise((r) => setImmediate(r));
    hold.resolve();
    await Promise.all([pa, pb]);
    expect(db.drafts.size).toBe(2);
  });

  test("concurrent requests for the same run → one draft, the other returns it", async () => {
    const { svc, db, gates } = buildService();
    const a = await preview(svc);
    const hold = deferred();
    gates.saveDraft = () => hold.promise;
    const p1 = draftFrom(svc, a);
    const p2 = draftFrom(svc, a);
    await new Promise((r) => setImmediate(r));
    hold.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.created, r2.created].sort()).toEqual([false, true]);
    expect(r1.draftId).toBe(r2.draftId);
    expect(db.drafts.size).toBe(1);
    expect(db.reviews).toHaveLength(0);
  });

  test("sequential retries of the same run never create a second draft or review item", async () => {
    const { svc, db } = buildService();
    const a = await preview(svc);
    const first = await draftFrom(svc, a);
    for (let i = 0; i < 3; i += 1) {
      const again = await draftFrom(svc, a);
      expect(again).toMatchObject({ created: false, draftId: first.draftId });
    }
    expect(db.drafts.size).toBe(1);
    expect(db.reviews).toHaveLength(0);
  });

  test("same PDF bytes under a different authorized source → controlled duplicate review, not merged", async () => {
    const { svc, db } = buildService();
    const a = await preview(svc, "shared");
    const b = await preview(svc, "shared", "https://upsc.gov.in/notice.pdf");
    expect(b.sourceAuthorized).toBe(true);
    expect(b.sourceHost).not.toBe(a.sourceHost);
    await draftFrom(svc, a);
    await expect(draftFrom(svc, b)).rejects.toMatchObject({
      statusCode: 409,
      code: "DUPLICATE_NOTICE",
      duplicate: { detectedAt: "draft_creation" }
    });
    expect(db.drafts.size).toBe(1);
    expect(db.runs.get(b.id).status).toBe("previewed");

    // A human override needs a reason and is audited.
    await expect(
      svc.createDraftFromRun(b.id, { revision: db.runs.get(b.id).revision, confirm: true, confirmDuplicate: true }, admin)
    ).rejects.toMatchObject({ code: "DUPLICATE_REASON_REQUIRED" });
    const forced = await svc.createDraftFromRun(
      b.id,
      { revision: db.runs.get(b.id).revision, confirm: true, confirmDuplicate: true, note: "Same PDF is also UPSC's official copy" },
      admin
    );
    expect(forced.created).toBe(true);
    expect(db.drafts.size).toBe(2);
    const created = db.audit.find((x) => x.action === "draft.created" && x.entityId === forced.draftId);
    expect(created.details.duplicateOverride).toMatchObject({ by: "admin", note: "Same PDF is also UPSC's official copy" });
  });

  test("two distinct notices with similar titles (different PDFs) are both drafted", async () => {
    const { svc, db } = buildService();
    const a = await preview(svc, "notice-A");
    const b = await preview(svc, "notice-B");
    expect(a.sampleSha256).not.toBe(b.sampleSha256);
    expect(a.result.fields.find((f) => f.key === "recruitment_title").value).toBe(
      b.result.fields.find((f) => f.key === "recruitment_title").value
    );
    expect((await draftFrom(svc, a)).created).toBe(true);
    expect((await draftFrom(svc, b)).created).toBe(true);
    expect(db.drafts.size).toBe(2);
  });

  test("lost claim race (conflict) recovers by returning the winner's draft", async () => {
    const { svc, db, failures, draftService } = buildService();
    const a = await preview(svc);
    failures.claimLostRace = { draftId: 777, reviewId: 888 };
    const out = await draftFrom(svc, a);
    expect(out).toMatchObject({ created: false, draftId: 777, reviewId: 888 });
    expect(draftService.saveDraft).not.toHaveBeenCalled();
    expect(db.reviews).toHaveLength(0);
  });

  test("a DB error while loading a possible duplicate draft is not read as 'no duplicate'", async () => {
    const { svc, draftService } = buildService();
    const a = await preview(svc);
    const b = await preview(svc);
    await draftFrom(svc, a);
    draftService.getDraftById.mockRejectedValueOnce(Object.assign(new Error("connection lost"), { statusCode: 500 }));
    await expect(draftFrom(svc, b)).rejects.toThrow("connection lost");
    expect(draftService.saveDraft).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------ */
/* Fix 4 — atomic draft corrections                                     */
/* ------------------------------------------------------------------ */

async function draftWithRequired(svc) {
  const run = await preview(svc, `c-${Math.random()}`);
  const out = await draftFrom(svc, run);
  const state = await svc.getDraftState(out.draftId);
  const field = state.templateExtraction.fields.find((f) => f.requirement === "required" && f.state === "extracted");
  return { run, draftId: out.draftId, field, state };
}

describe("Fix 4: draft corrections are atomic and version-checked", () => {
  test("run update succeeds but draft write fails → both records unchanged, no audit", async () => {
    const { svc, db, failures } = buildService();
    const { run, draftId, field } = await draftWithRequired(svc);
    const runBefore = clone(db.runs.get(run.id));
    const draftBefore = storedDraft(db, draftId);
    const auditBefore = db.audit.length;
    failures.writeTemplateDraftState = new Error("disk full");
    await expect(
      svc.correctDraft(draftId, { kind: "field", key: field.key, action: "verify" }, admin)
    ).rejects.toThrow("disk full");
    expect(db.runs.get(run.id)).toEqual(runBefore);
    expect(storedDraft(db, draftId)).toEqual(draftBefore);
    expect(db.audit.length).toBe(auditBefore);
  });

  test("draft persistence fails after a typed value passed validation → rollback leaves both unchanged", async () => {
    const { svc, db, failures } = buildService();
    const { run, draftId } = await draftWithRequired(svc);
    const runBefore = clone(db.runs.get(run.id));
    const draftBefore = storedDraft(db, draftId);
    failures.writeTemplateDraftState = new Error("write failed");
    await expect(
      svc.correctDraft(draftId, { kind: "field", key: "application_last_date", action: "set", value: "30/11/2026" }, admin)
    ).rejects.toThrow("write failed");
    expect(db.runs.get(run.id)).toEqual(runBefore);
    expect(storedDraft(db, draftId)).toEqual(draftBefore);
  });

  test("audit write failure rolls back the run and draft (audit only on commit)", async () => {
    const { svc, db, failures } = buildService();
    const { run, draftId, field } = await draftWithRequired(svc);
    const runBefore = clone(db.runs.get(run.id));
    const draftBefore = storedDraft(db, draftId);
    failures.insertAudit = new Error("audit table locked");
    await expect(
      svc.correctDraft(draftId, { kind: "field", key: field.key, action: "verify" }, admin)
    ).rejects.toThrow("audit table locked");
    expect(db.runs.get(run.id)).toEqual(runBefore);
    expect(storedDraft(db, draftId)).toEqual(draftBefore);
  });

  test("retry after a failed correction succeeds and leaves run and draft consistent", async () => {
    const { svc, db, failures } = buildService();
    const { run, draftId, field } = await draftWithRequired(svc);
    failures.writeTemplateDraftState = new Error("transient");
    await expect(svc.correctDraft(draftId, { kind: "field", key: field.key, action: "verify" }, admin)).rejects.toThrow();
    const state = await svc.correctDraft(draftId, { kind: "field", key: field.key, action: "verify" }, admin);
    const runField = db.runs.get(run.id).result.fields.find((f) => f.key === field.key);
    const draftField = storedDraft(db, draftId).payload.templateExtraction.fields.find((f) => f.key === field.key);
    expect(runField.state).toBe("verified");
    expect(draftField.state).toBe("verified");
    expect(state.runRevision).toBe(db.runs.get(run.id).revision);
    expect(db.audit.filter((a) => a.action === "draft.field.verify")).toHaveLength(1);
  });

  test("concurrent corrections to one draft: one commits, the other gets 409 and changes nothing", async () => {
    const { svc, db } = buildService();
    const { run, draftId, field } = await draftWithRequired(svc);
    const results = await Promise.allSettled([
      svc.correctDraft(draftId, { kind: "field", key: field.key, action: "verify" }, admin),
      svc.correctDraft(
        draftId,
        { kind: "field", key: field.key, action: "exception", reason: "not_stated_in_notice", note: "Not printed in this notice" },
        reviewer2
      )
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ statusCode: 409, code: "STALE_REVISION" });
    const runField = db.runs.get(run.id).result.fields.find((f) => f.key === field.key);
    const draftField = storedDraft(db, draftId).payload.templateExtraction.fields.find((f) => f.key === field.key);
    expect(draftField.state).toBe(runField.state);
    expect(db.audit.filter((a) => a.entity === "draft" && /^draft\.field\./.test(a.action))).toHaveLength(1);
  });

  test("a stale client revision is refused", async () => {
    const { svc } = buildService();
    const { draftId, field, state } = await draftWithRequired(svc);
    await svc.correctDraft(draftId, { kind: "field", key: field.key, action: "verify", revision: state.runRevision }, admin);
    await expect(
      svc.correctDraft(draftId, { kind: "field", key: field.key, action: "clear", revision: state.runRevision }, admin)
    ).rejects.toMatchObject({ statusCode: 409, code: "STALE_REVISION" });
  });

  test("publish gate reads the latest committed field states and evidence", async () => {
    const { svc, db, failures } = buildService();
    const { draftId } = await draftWithRequired(svc);
    const state = await svc.getDraftState(draftId);
    const required = state.templateExtraction.fields.filter((f) => f.requirement === "required" && f.enabled);
    const seen = new Set();
    for (const f of required) {
      const g = f.requiredGroup || f.key;
      if (seen.has(g) || f.state !== "extracted") continue;
      seen.add(g);
      await svc.correctDraft(draftId, { kind: "field", key: f.key, action: "verify" }, admin);
    }
    expect(evaluateTemplateDraftPublishGate(storedDraft(db, draftId)).allowed).toBe(true);
    // A failed "clear" must not leave the stored draft half-updated.
    failures.writeTemplateDraftState = new Error("fail");
    const someKey = [...seen][0];
    const key = required.find((f) => (f.requiredGroup || f.key) === someKey).key;
    await expect(svc.correctDraft(draftId, { kind: "field", key, action: "clear" }, admin)).rejects.toThrow();
    expect(evaluateTemplateDraftPublishGate(storedDraft(db, draftId)).allowed).toBe(true);
    // A committed "clear" re-blocks.
    await svc.correctDraft(draftId, { kind: "field", key, action: "clear" }, admin);
    const gate = evaluateTemplateDraftPublishGate(storedDraft(db, draftId));
    expect(gate.allowed).toBe(false);
    expect(gate.blocks.map((b) => b.code)).toContain("REQUIRED_FIELD_UNRESOLVED");
    const evidence = storedDraft(db, draftId).payload.documentIntelligence.reviewEvidence.fields.find(
      (f) => f.field === key
    );
    expect(evidence.status).toBe("extracted");
  });

  test("client cannot forge field state, verification status or check results through a correction", async () => {
    const { svc, db } = buildService();
    const { draftId } = await draftWithRequired(svc);
    const state = await svc.correctDraft(
      draftId,
      {
        kind: "field",
        key: "application_last_date",
        action: "set",
        value: "30/11/2026",
        state: "verified",
        correction: { action: "verify", by: "someone-else" },
        gate: { allowed: true }
      },
      admin
    );
    const f = state.templateExtraction.fields.find((x) => x.key === "application_last_date");
    expect(f.state).toBe("manually_corrected");
    expect(f.correction).toMatchObject({ action: "set", by: "admin" });
    const ev = storedDraft(db, draftId).payload.documentIntelligence.reviewEvidence.fields.find(
      (x) => x.field === "application_last_date"
    );
    expect(ev.status).toBe("manually_corrected");
    expect(ev.review).toMatchObject({ action: "set", by: "admin" });
  });
});

/* ------------------------------------------------------------------ */
/* Fix 2 — authorized linkage only                                      */
/* ------------------------------------------------------------------ */

describe("Fix 2: recruitment association changes are authorized, validated and audited", () => {
  const cand = {
    id: 41,
    title: "SSC CGL 2026",
    department: "Staff Selection Commission",
    organization: "ssc",
    cycle_year: 2026,
    exam_name: "Combined Graduate Level Examination",
    status: "active"
  };

  test("unresolved stage update: draft stays unbound, no recruitment created, gate blocked", async () => {
    const { svc, db, recruitmentRepo, draftService } = buildService({
      lookupCandidates: jest.fn(async () => [cand, { ...cand, id: 42 }])
    });
    const run = await svc.processPdf({ file: pdfFile("ADMIT", "stage"), sourceUrl: "https://ssc.gov.in/admit.pdf" }, admin);
    expect(run.result.matching.status).toBe("unresolved");
    const out = await draftFrom(svc, run);
    expect(storedDraft(db, out.draftId).recruitment_id).toBeNull();
    expect(draftService.bindDraftRecruitmentLinkage).not.toHaveBeenCalled();
    expect(Object.keys(recruitmentRepo)).toEqual(["getRecruitmentById"]);
    const gate = evaluateTemplateDraftPublishGate(storedDraft(db, out.draftId));
    expect(gate.allowed).toBe(false);
    expect(gate.blocks.map((b) => b.code)).toContain("RECRUITMENT_MATCH_UNRESOLVED");
    // "confirm new" is not available for a stage update.
    await expect(
      svc.correctDraft(out.draftId, { kind: "match", action: "confirm_new", note: "looks new to me honestly" }, admin)
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(storedDraft(db, out.draftId).recruitment_id).toBeNull();
  });

  test("authorized resolution binds the draft, keeps field states and stage classification, and is audited", async () => {
    const { svc, db } = buildService({ lookupCandidates: jest.fn(async () => [cand, { ...cand, id: 42 }]) });
    const run = await svc.processPdf({ file: pdfFile("ADMIT", "bind"), sourceUrl: "https://ssc.gov.in/admit.pdf" }, admin);
    const out = await draftFrom(svc, run);
    const before = storedDraft(db, out.draftId).payload.templateExtraction;
    const state = await svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 41 }, admin);
    expect(state.recruitmentId).toBe(41);
    expect(storedDraft(db, out.draftId).recruitment_id).toBe(41);
    const after = storedDraft(db, out.draftId).payload.templateExtraction;
    expect(after.classification.family).toBe(before.classification.family);
    expect(after.fields.map((f) => [f.key, f.state])).toEqual(before.fields.map((f) => [f.key, f.state]));
    const entry = db.audit.find((a) => a.action === "draft.match.select");
    expect(entry.details.linkage).toMatchObject({ previousRecruitmentId: null, recruitmentId: 41, by: "admin" });
    expect(entry.details.linkage.at).toEqual(expect.any(String));
  });

  test("moving a bound draft to another recruitment needs a reason; the audit keeps both ids", async () => {
    const { svc, db } = buildService({ lookupCandidates: jest.fn(async () => [cand, { ...cand, id: 42 }]) });
    const run = await svc.processPdf({ file: pdfFile("ADMIT", "rebind"), sourceUrl: "https://ssc.gov.in/admit.pdf" }, admin);
    const out = await draftFrom(svc, run);
    await svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 41 }, admin);
    await expect(
      svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 42 }, admin)
    ).rejects.toMatchObject({ statusCode: 400, code: "REBIND_REASON_REQUIRED" });
    expect(storedDraft(db, out.draftId).recruitment_id).toBe(41);
    await svc.correctDraft(
      out.draftId,
      { kind: "match", action: "select", recruitmentId: 42, note: "Admit card belongs to the 2026 Tier-II cycle" },
      admin
    );
    expect(storedDraft(db, out.draftId).recruitment_id).toBe(42);
    const moves = db.audit.filter((a) => a.action === "draft.match.select").map((a) => a.details.linkage);
    expect(moves[1]).toMatchObject({
      previousRecruitmentId: 41,
      recruitmentId: 42,
      reason: "Admit card belongs to the 2026 Tier-II cycle"
    });
  });

  test("an unknown recruitment id is refused and nothing changes", async () => {
    const { svc, db } = buildService({ lookupCandidates: jest.fn(async () => [cand, { ...cand, id: 42 }]) });
    const run = await svc.processPdf({ file: pdfFile("ADMIT", "unknown"), sourceUrl: "https://ssc.gov.in/admit.pdf" }, admin);
    const out = await draftFrom(svc, run);
    const before = storedDraft(db, out.draftId);
    await expect(
      svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 999 }, admin)
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(storedDraft(db, out.draftId)).toEqual(before);
  });

  test("a new-recruitment draft can still be confirmed as new by a person", async () => {
    const { svc, db } = buildService();
    const run = await preview(svc, "new-vacancy");
    const out = await draftFrom(svc, run);
    const state = await svc.correctDraft(
      out.draftId,
      { kind: "match", action: "confirm_new", note: "No earlier recruitment exists for this cycle" },
      admin
    );
    expect(state.templateExtraction.matching.status).toBe("confirmed_new_by_human");
    expect(storedDraft(db, out.draftId).recruitment_id).toBeNull();
    expect(state.gate.blocks.map((b) => b.code)).not.toContain("RECRUITMENT_MATCH_UNRESOLVED");
  });
});

/* ------------------------------------------------------------------ */
/* Fix 5 — evidence status through the real pipeline                    */
/* ------------------------------------------------------------------ */

describe("Fix 5: review evidence from a processed PDF", () => {
  test("an unreviewed draft has no 'verified' evidence; a verified field carries its reviewer", async () => {
    const { svc, db } = buildService();
    const run = await preview(svc, "evidence");
    const verified = await svc.correctRunField(
      run.id,
      "application_last_date",
      { revision: run.revision, action: "verify" },
      admin
    );
    const out = await draftFrom(svc, verified);
    const evidence = storedDraft(db, out.draftId).payload.documentIntelligence.reviewEvidence;
    expect(evidence.statusModel).toBe("template_field_state");
    const byKey = new Map(evidence.fields.map((f) => [f.field, f]));
    expect(byKey.get("application_last_date")).toMatchObject({ status: "verified", review: { action: "verify", by: "admin" } });
    const others = evidence.fields.filter((f) => f.field !== "application_last_date");
    expect(others.some((f) => f.status === "extracted")).toBe(true);
    expect(others.filter((f) => f.status === "verified")).toEqual([]);
    for (const f of evidence.fields.filter((x) => x.status === "extracted")) {
      expect(f.review).toBeNull();
      expect(typeof f.sourceFound).toBe("boolean");
    }
    // The draft is the only copy of the evidence for a manual draft; no Review Center item duplicates it.
    expect(evidence.fields.filter((f) => f.status === "verified").map((f) => f.field)).toEqual(["application_last_date"]);
    expect(db.reviews).toHaveLength(0);
  });
});
