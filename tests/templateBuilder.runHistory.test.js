"use strict";

/**
 * Template Builder run history: Archive / Restore / permanent Delete for template tests
 * (Templates → Test history) and PDF previews (Process → Recent previews).
 *
 *   service    — in-memory transactional fakes: persistence, dependency checks, rollback.
 *   repository — SQL shape against a mocked db (archive join, guarded DELETE).
 *   routes     — id / confirmation validation; POST actions only.
 *   auth+CSRF  — the real app: 401 without a session, 403 without a CSRF token.
 *   UI         — the admin page wiring (server-side Archived list, confirmations).
 * No MySQL, no network, no AI provider, nothing published.
 */

const fs = require("fs");
const path = require("path");
const { buildService, pdfFile, chsl, clone } = require("./fixtures/templates/templateBuilderTransactionalFakes");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const admin = { username: "admin" };

/* ------------------------------------------------------------------ */
/* in-memory run history storage on top of the transactional fakes      */
/* ------------------------------------------------------------------ */

function withRunHistory(built, { migrated = true } = {}) {
  const { repo, db } = built;
  db.archive = new Map();
  db.versions = new Map();
  db.suggestions = [];
  const tails = new Map();
  const lock = async (key) => {
    const prev = tails.get(key) || Promise.resolve();
    let release;
    const next = new Promise((r) => (release = r));
    tails.set(key, prev.then(() => next));
    await prev;
    return release;
  };
  const baseGetRun = repo.getRun;
  const mark = (run) => {
    if (!run) return run;
    const a = db.archive.get(run.id);
    return { ...run, archivedAt: a ? a.archivedAt : null, archivedBy: a ? a.archivedBy : null };
  };
  const referenced = (id) => [...db.versions.values()].some((v) => v.lastTestRunId === id);
  Object.assign(repo, {
    runArchiveReady: async () => migrated,
    getRun: async (id, opts) => mark(await baseGetRun(id, opts)),
    lockRunForHistory: async (conn, id) => {
      conn.held.push(await lock(`run:${id}`));
      return mark(await baseGetRun(id, { withPayload: false }));
    },
    archiveRun: async (conn, id, { actor, note }) => {
      if (db.archive.has(id)) return false;
      db.archive.set(id, { archivedAt: new Date().toISOString(), archivedBy: actor, note });
      conn.undo.push(() => db.archive.delete(id));
      return true;
    },
    restoreRun: async (conn, id) => {
      const prev = db.archive.get(id);
      if (!prev) return false;
      db.archive.delete(id);
      conn.undo.push(() => db.archive.set(id, prev));
      return true;
    },
    lockVersionsTestedByRun: async (_conn, runId) =>
      [...db.versions.values()].filter((v) => v.lastTestRunId === runId).map(clone),
    clearDraftVersionTest: async (conn, versionId, runId) => {
      const v = db.versions.get(versionId);
      if (!v || v.lastTestRunId !== runId || v.state !== "draft") return false;
      v.lastTestRunId = null;
      conn.undo.push(() => (v.lastTestRunId = runId));
      return true;
    },
    pendingSuggestionsCitingRun: async (_conn, runId) =>
      db.suggestions.filter((s) => s.status === "pending" && s.evidence.runIds.includes(runId)).map((s) => s.id),
    deleteRun: async (conn, id) => {
      const r = db.runs.get(id);
      if (!r || (r.draftId && db.drafts.has(r.draftId)) || r.status === "creating_draft" || referenced(id)) return false;
      const a = db.archive.get(id);
      db.archive.delete(id);
      db.runs.delete(id);
      conn.undo.push(() => {
        db.runs.set(id, r);
        if (a) db.archive.set(id, a);
      });
      return true;
    },
    listRuns: async (o = {}) => {
      if (o.archived && !migrated) return [];
      return [...db.runs.values()]
        .filter(
          (r) =>
            (!o.purpose || r.purpose === o.purpose) &&
            (!o.templateId || r.templateId === o.templateId) &&
            db.archive.has(r.id) === Boolean(o.archived)
        )
        .map((r) => mark({ id: r.id, purpose: r.purpose, status: r.status, draftId: r.draftId }));
    }
  });
  return built;
}

function setup(opts) {
  return withRunHistory(buildService(), opts);
}

const preview = (svc, extra = "bytes-a") =>
  svc.processPdf({ file: pdfFile("CHSL", extra), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
const testRun = (svc, extra = "bytes-t") => svc.testTemplate("system:NEW_RECRUITMENT", { file: pdfFile("CHSL", extra) }, admin);
const draftFrom = (svc, run) => svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
/** A record made before manual drafts went straight to the Generator: Create draft also queued a Review Center item. */
async function legacyDraftFrom(svc, db, run) {
  const made = await draftFrom(svc, run);
  const review = { id: ++db.seq.rv, status: "pending", processorOutput: { origin: "template_builder", draftId: made.draftId, templateRunId: run.id } };
  db.reviews.push(review);
  db.runs.get(run.id).reviewId = review.id;
  return { ...made, reviewId: review.id };
}
const del = (svc, id, extra = {}) => svc.deleteRun(id, { confirm: true, confirmRunId: id, ...extra }, admin);
const ids = (rows) => rows.map((r) => r.id);
const actions = (db) => db.audit.map((a) => a.action);

/* ------------------------------------------------------------------ */
/* service                                                              */
/* ------------------------------------------------------------------ */

describe("archive and restore persist on the server", () => {
  test("archived PDF preview leaves the active list, stays stored, and can be restored", async () => {
    const { svc, db } = setup();
    const a = await preview(svc, "one");
    const b = await preview(svc, "two");
    const out = await svc.archiveRun(a.id, { confirm: true, note: "wrong PDF" }, admin);
    expect(out).toMatchObject({ runId: a.id, archived: true, purpose: "generator_preview" });

    expect(db.runs.has(a.id)).toBe(true);
    expect(db.archive.get(a.id)).toMatchObject({ archivedBy: "admin", note: "wrong PDF" });
    expect(ids(await svc.listRuns({ purpose: "generator_preview" }))).toEqual([b.id]);
    expect(ids(await svc.listRuns({ purpose: "generator_preview", archived: "true" }))).toEqual([a.id]);
    expect((await svc.getRunView(a.id)).archivedAt).toEqual(expect.any(String));

    await svc.restoreRun(a.id, { confirm: true }, admin);
    expect(db.archive.has(a.id)).toBe(false);
    expect(ids(await svc.listRuns({ purpose: "generator_preview" })).sort()).toEqual([a.id, b.id].sort());
    expect(await svc.listRuns({ purpose: "generator_preview", archived: true })).toEqual([]);
    expect(actions(db)).toEqual(expect.arrayContaining(["run.archived", "run.restored"]));
  });

  test("archiving a run that created a draft keeps the draft, a legacy review item and duplicate detection", async () => {
    const { svc, db } = setup();
    const a = await preview(svc, "same");
    const made = await legacyDraftFrom(svc, db, a);
    await svc.archiveRun(a.id, { confirm: true }, admin);
    expect(db.drafts.has(made.draftId)).toBe(true);
    expect(db.reviews.map((r) => r.id)).toEqual([made.reviewId]);
    expect(db.runs.get(a.id)).toMatchObject({ status: "draft_created", draftId: made.draftId });
    const again = await preview(svc, "same");
    expect(again.result.duplicate).toMatchObject({ isDuplicate: true, draftId: made.draftId });
  });

  test("an archived open preview is read-only until restored", async () => {
    const { svc, db } = setup();
    const a = await preview(svc);
    await svc.archiveRun(a.id, { confirm: true }, admin);
    await expect(svc.revalidateRun(a.id, { revision: a.revision }, admin)).rejects.toMatchObject({ statusCode: 409, code: "RUN_ARCHIVED" });
    await expect(draftFrom(svc, a)).rejects.toMatchObject({ statusCode: 409, code: "RUN_ARCHIVED" });
    await expect(svc.discardRun(a.id, admin)).rejects.toMatchObject({ statusCode: 409, code: "RUN_ARCHIVED" });
    expect(db.drafts.size).toBe(0);
    await svc.restoreRun(a.id, { confirm: true }, admin);
    await expect(svc.revalidateRun(a.id, { revision: a.revision }, admin)).resolves.toMatchObject({ id: a.id });
  });

  test("duplicate requests, missing records and missing confirmation are refused cleanly", async () => {
    const { svc, db } = setup();
    const a = await preview(svc);
    await svc.archiveRun(a.id, { confirm: true }, admin);
    await expect(svc.archiveRun(a.id, { confirm: true }, admin)).rejects.toMatchObject({ statusCode: 409, code: "RUN_ARCHIVED" });
    await svc.restoreRun(a.id, { confirm: true }, admin);
    await expect(svc.restoreRun(a.id, { confirm: true }, admin)).rejects.toMatchObject({ statusCode: 409, code: "RUN_NOT_ARCHIVED" });
    await expect(svc.archiveRun(a.id, {}, admin)).rejects.toMatchObject({ statusCode: 400, code: "CONFIRMATION_REQUIRED" });
    for (const call of [
      () => svc.archiveRun(9999, { confirm: true }, admin),
      () => svc.restoreRun(9999, { confirm: true }, admin),
      () => del(svc, 9999),
      () => svc.getRunDeleteCheck(9999)
    ])
      await expect(call()).rejects.toMatchObject({ statusCode: 404, code: "RUN_NOT_FOUND" });
    expect(db.archive.size).toBe(0);
  });

  test("concurrent archive of one run: one succeeds, the other is told it is already archived", async () => {
    const { svc, db } = setup();
    const a = await preview(svc);
    const results = await Promise.allSettled([svc.archiveRun(a.id, { confirm: true }, admin), svc.archiveRun(a.id, { confirm: true }, admin)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected").reason).toMatchObject({ code: "RUN_ARCHIVED" });
    expect(actions(db).filter((x) => x === "run.archived")).toHaveLength(1);
  });

  test("before the run-archive migration: archive answers 503 and nothing changes", async () => {
    const { svc, db } = setup({ migrated: false });
    const a = await preview(svc);
    await expect(svc.archiveRun(a.id, { confirm: true }, admin)).rejects.toMatchObject({ statusCode: 503, code: "RUN_ARCHIVE_NOT_MIGRATED" });
    expect(ids(await svc.listRuns({ purpose: "generator_preview" }))).toEqual([a.id]);
    expect(await svc.listRuns({ purpose: "generator_preview", archived: true })).toEqual([]);
    expect(db.archive.size).toBe(0);
  });
});

describe("permanent delete", () => {
  test("a preview without dependants is removed from storage and history; audit and shared PDF stay", async () => {
    const { svc, db } = setup();
    const a = await preview(svc, "shared");
    const b = await preview(svc, "shared");
    expect(a.sampleSha256).toBe(b.sampleSha256);
    await svc.archiveRun(a.id, { confirm: true }, admin);

    const check = await svc.getRunDeleteCheck(a.id);
    expect(check).toMatchObject({ runId: a.id, canDelete: true, blockers: [], effects: [] });
    expect(check.label).toContain(`#${a.id}`);

    const out = await del(svc, a.id);
    expect(out).toEqual({ deleted: a.id, purpose: "generator_preview", templateId: out.templateId, clearedVersionTests: [] });
    expect(db.runs.has(a.id)).toBe(false);
    expect(db.archive.has(a.id)).toBe(false);
    expect(ids(await svc.listRuns({ purpose: "generator_preview" }))).toEqual([b.id]);
    expect(await svc.listRuns({ purpose: "generator_preview", archived: true })).toEqual([]);
    await expect(svc.getRunView(a.id)).rejects.toMatchObject({ statusCode: 404 });

    // The other run of the same PDF still has its sample.
    expect((await svc.getRunView(b.id)).sampleAvailable).toBe(true);
    expect((await svc.getRunSample(b.id)).buffer.length).toBeGreaterThan(0);
    const audit = db.audit.find((x) => x.action === "run.deleted");
    expect(audit).toMatchObject({ entity: "run", entityId: a.id, actor: "admin", details: { wasArchived: true } });
  });

  test("a second delete of the same run gets 404 and changes nothing", async () => {
    const { svc, db } = setup();
    const a = await preview(svc);
    const [first, second] = await Promise.allSettled([del(svc, a.id), del(svc, a.id)]);
    expect(first.status).toBe("fulfilled");
    expect(second.reason).toMatchObject({ statusCode: 404, code: "RUN_NOT_FOUND" });
    expect(actions(db).filter((x) => x === "run.deleted")).toHaveLength(1);
  });

  test("the confirmation must name the same run; nothing is deleted otherwise", async () => {
    const { svc, db } = setup();
    const a = await preview(svc, "x");
    const b = await preview(svc, "y");
    await expect(svc.deleteRun(a.id, { confirm: true, confirmRunId: b.id }, admin)).rejects.toMatchObject({ statusCode: 400, code: "CONFIRMATION_MISMATCH" });
    await expect(svc.deleteRun(a.id, { confirmRunId: a.id }, admin)).rejects.toMatchObject({ statusCode: 400, code: "CONFIRMATION_REQUIRED" });
    expect(db.runs.has(a.id) && db.runs.has(b.id)).toBe(true);
  });

  test("a run that created a draft (and a legacy review item) can't be deleted — archive is offered instead", async () => {
    const { svc, db } = setup();
    const a = await preview(svc);
    const made = await legacyDraftFrom(svc, db, a);
    const check = await svc.getRunDeleteCheck(a.id);
    expect(check.canDelete).toBe(false);
    expect(check.blockers).toEqual([expect.objectContaining({ code: "LINKED_DRAFT", draftId: made.draftId, reviewId: made.reviewId })]);

    const err = await del(svc, a.id).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 409, code: "RUN_DELETE_BLOCKED" });
    expect(err.message).toMatch(/Archive it instead/);
    expect(err.blockers.map((b) => b.code)).toEqual(["LINKED_DRAFT"]);
    expect(db.runs.get(a.id)).toMatchObject({ draftId: made.draftId });
    expect(db.drafts.has(made.draftId)).toBe(true);
    expect(db.reviews).toHaveLength(1);
    // Still deletable as a record? No — but archiving works.
    await expect(svc.archiveRun(a.id, { confirm: true }, admin)).resolves.toMatchObject({ archived: true });
    await expect(del(svc, a.id)).rejects.toMatchObject({ code: "RUN_DELETE_BLOCKED" });
    expect(db.archive.has(a.id)).toBe(true);
  });

  test("a run with a draft being created right now can't be deleted or archived", async () => {
    const { svc, db } = setup();
    const a = await preview(svc);
    db.runs.get(a.id).status = "creating_draft";
    await expect(del(svc, a.id)).rejects.toMatchObject({ code: "RUN_DELETE_BLOCKED", blockers: [expect.objectContaining({ code: "DRAFT_IN_PROGRESS" })] });
    await expect(svc.archiveRun(a.id, { confirm: true }, admin)).rejects.toMatchObject({ statusCode: 409, code: "DRAFT_IN_PROGRESS" });
    expect(db.runs.has(a.id)).toBe(true);
  });

  test("activation evidence of an active / retired version blocks delete; a draft version's test is cleared", async () => {
    const { svc, db } = setup();
    const t = await testRun(svc, "a");
    const u = await testRun(svc, "b");
    db.versions.set(1, { id: 1, templateId: 7, versionNo: 1, state: "retired", lastTestRunId: t.id });
    db.versions.set(2, { id: 2, templateId: 7, versionNo: 2, state: "draft", lastTestRunId: u.id });

    await expect(del(svc, t.id)).rejects.toMatchObject({ code: "RUN_DELETE_BLOCKED", blockers: [expect.objectContaining({ code: "ACTIVATION_EVIDENCE", versionNo: 1 })] });
    expect(db.runs.has(t.id)).toBe(true);
    expect(db.versions.get(1).lastTestRunId).toBe(t.id);

    const check = await svc.getRunDeleteCheck(u.id);
    expect(check).toMatchObject({ canDelete: true, effects: [expect.objectContaining({ code: "VERSION_TEST_CLEARED", versionNo: 2 })] });
    expect(db.versions.get(2).lastTestRunId).toBe(u.id);
    const out = await del(svc, u.id);
    expect(out.clearedVersionTests).toEqual([{ versionId: 2, versionNo: 2 }]);
    expect(db.versions.get(2).lastTestRunId).toBeNull();
    expect(db.runs.has(u.id)).toBe(false);
  });

  test("evidence for a pending profile suggestion blocks delete; a decided one does not", async () => {
    const { svc, db } = setup();
    const a = await preview(svc);
    db.suggestions.push({ id: 31, status: "pending", evidence: { runIds: [a.id] } });
    await expect(del(svc, a.id)).rejects.toMatchObject({ blockers: [expect.objectContaining({ code: "SUGGESTION_EVIDENCE", suggestionIds: [31] })] });
    db.suggestions[0].status = "rejected";
    await expect(del(svc, a.id)).resolves.toMatchObject({ deleted: a.id });
  });

  test("delete is one transaction: an audit failure rolls back the run, its archive marker and the version change", async () => {
    const built = setup();
    const { svc, db, failures } = built;
    const u = await testRun(svc);
    db.versions.set(2, { id: 2, templateId: 7, versionNo: 2, state: "draft", lastTestRunId: u.id });
    await svc.archiveRun(u.id, { confirm: true }, admin);
    failures.insertAudit = new Error("audit table unavailable");
    await expect(del(svc, u.id)).rejects.toThrow("audit table unavailable");
    expect(db.runs.has(u.id)).toBe(true);
    expect(db.archive.has(u.id)).toBe(true);
    expect(db.versions.get(2).lastTestRunId).toBe(u.id);
    expect(actions(db)).not.toContain("run.deleted");
  });

  test("the sample store has no delete operation: shared PDFs are never removed by run delete", () => {
    const { createSampleStore } = require("../server/services/templateBuilder.service");
    expect(Object.keys(createSampleStore(path.join(require("os").tmpdir(), "tb-unused"))).sort()).toEqual(["exists", "read", "save"]);
    const svcSrc = read("server/services/templateBuilder.service.js");
    const body = svcSrc.slice(svcSrc.indexOf("async function deleteRun("), svcSrc.indexOf("/* ------------------------------ draft creation"));
    expect(body).not.toMatch(/unlink|rmSync|\.rm\(|samples\./);
    expect(body).not.toMatch(/drafts\.|reviews\.|recruitments\./);
  });
});

/* ------------------------------------------------------------------ */
/* Run #2 regression: deleted draft, kept review item                  */
/* ------------------------------------------------------------------ */

describe("stale links: the draft was deleted, the review item still exists", () => {
  async function runWithDeletedDraft() {
    const built = setup();
    const { svc, db } = built;
    const run = await preview(built.svc, "run2");
    const made = await legacyDraftFrom(svc, db, run);
    db.drafts.delete(made.draftId); // Generator → Delete (hard delete of an unpublished draft)
    return { ...built, run, made };
  }

  test("a deleted draft is not a blocker; the kept review item is reported, not blocking", async () => {
    const { svc, run, made } = await runWithDeletedDraft();
    const check = await svc.getRunDeleteCheck(run.id);
    expect(check.canDelete).toBe(true);
    expect(check.blockers).toEqual([]);
    expect(check.links).toEqual({
      draft: { id: made.draftId, state: "deleted" },
      review: expect.objectContaining({ id: made.reviewId, state: "exists", open: true })
    });
    expect(check.effects.map((e) => e.code)).toEqual(["STALE_DRAFT_LINK", "REVIEW_ITEM_KEPT"]);
    const kept = check.effects.find((e) => e.code === "REVIEW_ITEM_KEPT");
    expect(kept.message).toContain(`Review Center item #${made.reviewId}`);
    expect(kept.message).toMatch(/still open although its draft was deleted/);
  });

  test("Archive → Restore → Archive → permanent Delete; the review item, other runs and audit stay", async () => {
    const { svc, db, run, made } = await runWithDeletedDraft();
    const other = await preview(svc, "other");
    await svc.archiveRun(run.id, { confirm: true }, admin);
    await svc.restoreRun(run.id, { confirm: true }, admin);
    await svc.archiveRun(run.id, { confirm: true }, admin);
    const out = await del(svc, run.id);
    expect(out).toMatchObject({ deleted: run.id });
    expect(db.runs.has(run.id)).toBe(false);
    expect(db.archive.has(run.id)).toBe(false);
    expect(db.runs.has(other.id)).toBe(true);
    expect(db.reviews.map((r) => r.id)).toEqual([made.reviewId]);
    const audit = db.audit.find((a) => a.action === "run.deleted");
    expect(audit.details).toMatchObject({
      wasArchived: true,
      linkedDraft: { id: made.draftId, state: "deleted" },
      linkedReview: expect.objectContaining({ id: made.reviewId, state: "exists" })
    });
    expect(actions(db)).toEqual(expect.arrayContaining(["run.archived", "run.restored", "run.deleted"]));
  });

  test("an existing unpublished draft still blocks, and says what to do", async () => {
    const { svc, db } = setup();
    const run = await preview(svc);
    const made = await draftFrom(svc, run);
    const err = await del(svc, run.id).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 409, code: "RUN_DELETE_BLOCKED" });
    expect(err.blockers).toEqual([expect.objectContaining({ code: "LINKED_DRAFT", draftId: made.draftId, draftStatus: "draft" })]);
    expect(err.message).toContain(`Delete Draft #${made.draftId} in the Generator first`);
    expect(err.message).not.toMatch(/Review Center link read/);
    expect(db.runs.has(run.id)).toBe(true);
  });

  test("a published draft (history) blocks with its own reason", async () => {
    const { svc, db } = setup();
    const run = await preview(svc);
    const made = await draftFrom(svc, run);
    db.drafts.get(made.draftId).status = "published";
    const check = await svc.getRunDeleteCheck(run.id);
    expect(check.canDelete).toBe(false);
    expect(check.blockers[0]).toMatchObject({ code: "LINKED_DRAFT", draftStatus: "published" });
    expect(check.blockers[0].message).toMatch(/published and kept as history/);
  });

  test("both linked records gone: two stale links, delete proceeds", async () => {
    const { svc, db, run, made } = await runWithDeletedDraft();
    db.reviews.length = 0;
    const check = await svc.getRunDeleteCheck(run.id);
    expect(check).toMatchObject({ canDelete: true, links: { draft: { state: "deleted" }, review: { id: made.reviewId, state: "deleted" } } });
    expect(check.effects.map((e) => e.code)).toEqual(["STALE_DRAFT_LINK", "STALE_REVIEW_LINK"]);
    await expect(del(svc, run.id)).resolves.toMatchObject({ deleted: run.id });
  });

  test("the draft is re-verified under its row lock inside the delete transaction", async () => {
    const { svc, db, repo, draftService } = setup();
    const run = await preview(svc);
    const made = await draftFrom(svc, run);
    // Another transaction (Generator → Delete) holds the draft row.
    const other = await repo.getConnection();
    await other.beginTransaction();
    await draftService.lockDraftForUpdate(other, made.draftId);
    let settled = false;
    const pending = del(svc, run.id).finally(() => (settled = true));
    await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);
    db.drafts.delete(made.draftId);
    await other.commit();
    await expect(pending).resolves.toMatchObject({ deleted: run.id });
    expect(draftService.lockDraftForUpdate).toHaveBeenCalledWith(expect.objectContaining({ held: expect.any(Array) }), made.draftId);
  });

  test("run view and history report the live link state, not the stored id alone", async () => {
    const { svc, run, made } = await runWithDeletedDraft();
    const view = await svc.getRunView(run.id);
    expect(view.links).toMatchObject({ draft: { id: made.draftId, state: "deleted" }, review: { id: made.reviewId, state: "exists" } });
    const [row] = await svc.listRuns({ purpose: "generator_preview" });
    expect(row.links.draft).toEqual({ id: made.draftId, state: "deleted" });
  });

  test("empty database (no saved templates, drafts or pages): built-in universal template, draft for the Generator, nothing published", async () => {
    const { svc, db, draftService } = setup();
    expect(db.runs.size + db.drafts.size + db.reviews.length).toBe(0);
    const run = await preview(svc, "empty-db");
    expect(run.result.template).toMatchObject({ system: true });
    const made = await draftFrom(svc, run);
    expect(made).toMatchObject({ created: true, draftId: expect.any(Number), reviewId: null, generatorHref: `/generator?draftId=${made.draftId}` });
    expect(db.drafts.get(made.draftId).status).toBe("draft");
    expect(db.drafts.get(made.draftId).payload.templateExtraction).toMatchObject({ runId: run.id, humanPublishRequired: true, autoPublishAllowed: false });
    expect(db.reviews).toHaveLength(0);
    expect(draftService.markDraftPublished).not.toHaveBeenCalled();
  });

  test("create-draft on a closed run whose draft was deleted explains it instead of linking the dead draft", async () => {
    const { svc, run, made } = await runWithDeletedDraft();
    const err = await draftFrom(svc, run).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 409, code: "DRAFT_DELETED", draftId: made.draftId });
  });
});

/* ------------------------------------------------------------------ */
/* repository SQL                                                       */
/* ------------------------------------------------------------------ */

describe("repository SQL", () => {
  let repo;
  let db;
  let migrated;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock("../server/config/db", () => ({ query: jest.fn(), getConnection: jest.fn() }));
    db = require("../server/config/db");
    repo = require("../server/repositories/templateBuilder.repository");
    migrated = true;
    db.query.mockImplementation(async (sql) => {
      if (/information_schema\.tables/.test(sql)) return [migrated ? [{ 1: 1 }] : []];
      return [[]];
    });
  });

  const runSql = () => db.query.mock.calls.map((c) => c[0]).filter((s) => /FROM extraction_template_runs r/.test(s));

  test("active list excludes archived runs; archived=true lists only archived runs (server-side)", async () => {
    await repo.listRuns({ purpose: "generator_preview" });
    expect(runSql()[0]).toMatch(/LEFT JOIN extraction_template_run_archive ra ON ra\.run_id = r\.id/);
    expect(runSql()[0]).toMatch(/ra\.run_id IS NULL/);
    db.query.mockClear();
    await repo.listRuns({ purpose: "generator_preview", archived: true });
    expect(runSql()[0]).toMatch(/ra\.run_id IS NOT NULL/);
  });

  test("before the migration the list works as before and archived is empty", async () => {
    migrated = false;
    await repo.listRuns({ templateId: 4, purpose: "template_test" });
    expect(runSql()[0]).not.toMatch(/extraction_template_run_archive/);
    db.query.mockClear();
    expect(await repo.listRuns({ archived: true })).toEqual([]);
    expect(runSql()).toEqual([]);
  });

  test("getRun reports the archive marker", async () => {
    db.query.mockImplementation(async (sql) => {
      if (/information_schema\.tables/.test(sql)) return [[{ 1: 1 }]];
      return [[{ id: 5, purpose: "generator_preview", status: "previewed", sample_sha256: "a".repeat(64), run_archived_at: "2026-10-28T01:00:00Z", run_archived_by: "admin" }]];
    });
    const run = await repo.getRun(5, { withPayload: false });
    expect(run).toMatchObject({ id: 5, archivedBy: "admin", archivedAt: "2026-10-28T01:00:00.000Z" });
    expect(runSql()[0]).toMatch(/LEFT JOIN extraction_template_run_archive/);
  });

  test("delete removes the marker and the run, and the WHERE clause repeats the dependency rules", async () => {
    const conn = { query: jest.fn(async () => [{ affectedRows: 1 }]) };
    expect(await repo.deleteRun(conn, 9)).toBe(true);
    const [marker, run] = conn.query.mock.calls;
    expect(marker[0]).toBe("DELETE FROM extraction_template_run_archive WHERE run_id = ?");
    expect(marker[1]).toEqual([9]);
    expect(run[0]).toMatch(/^DELETE FROM extraction_template_runs\s+WHERE id = \?/);
    expect(run[0]).toMatch(/WHERE id = \? AND status <> 'creating_draft'/);
    // Only a draft that still exists keeps the run; a stale draft_id / any review_id does not.
    expect(run[0]).toMatch(/\(draft_id IS NULL OR NOT EXISTS \(SELECT 1 FROM generator_drafts d WHERE d\.id = extraction_template_runs\.draft_id\)\)/);
    expect(run[0]).not.toMatch(/review_id/);
    expect(run[0]).toMatch(/NOT EXISTS \(SELECT 1 FROM extraction_template_versions v WHERE v\.last_test_run_id = \?\)/);
    expect(run[1]).toEqual([9, 9]);
    conn.query.mockResolvedValue([{ affectedRows: 0 }]);
    expect(await repo.deleteRun(conn, 9)).toBe(false);
  });

  test("archive inserts one marker row; restore removes only that marker", async () => {
    const conn = { query: jest.fn(async () => [{ affectedRows: 1 }]) };
    expect(await repo.archiveRun(conn, 3, { actor: "admin", note: "n" })).toBe(true);
    expect(conn.query.mock.calls[0]).toEqual(["INSERT IGNORE INTO extraction_template_run_archive (run_id, archived_by, note) VALUES (?, ?, ?)", [3, "admin", "n"]]);
    expect(await repo.restoreRun(conn, 3)).toBe(true);
    expect(conn.query.mock.calls[1]).toEqual(["DELETE FROM extraction_template_run_archive WHERE run_id = ?", [3]]);
    conn.query.mockResolvedValue([{ affectedRows: 0 }]);
    expect(await repo.archiveRun(conn, 3, {})).toBe(false);
    expect(await repo.restoreRun(conn, 3)).toBe(false);
  });

  test("history lock and version lookup take row locks; only draft version tests are cleared", async () => {
    const conn = { query: jest.fn(async () => [[]]) };
    await repo.lockRunForHistory(conn, 4);
    await repo.lockVersionsTestedByRun(conn, 4);
    expect(conn.query.mock.calls[0][0]).toMatch(/FOR UPDATE$/);
    expect(conn.query.mock.calls[1][0]).toMatch(/WHERE last_test_run_id = \? FOR UPDATE$/);
    conn.query.mockResolvedValue([{ affectedRows: 1 }]);
    await repo.clearDraftVersionTest(conn, 2, 4);
    expect(conn.query.mock.calls[2][0]).toMatch(/SET last_test_run_id = NULL WHERE id = \? AND last_test_run_id = \? AND state = 'draft'$/);
  });

  test("pending suggestions citing a run are found from their evidence", async () => {
    const conn = {
      query: jest.fn(async () => [[
        { id: 1, evidence_json: JSON.stringify({ runIds: [4, 6] }) },
        { id: 2, evidence_json: JSON.stringify({ runIds: [5] }) },
        { id: 3, evidence_json: "not json" }
      ]])
    };
    expect(await repo.pendingSuggestionsCitingRun(conn, 4)).toEqual([1]);
    expect(conn.query.mock.calls[0][0]).toMatch(/WHERE status = 'pending'/);
  });

  test("the run-archive migration is additive and applied by the local-only script", () => {
    const sql = read("db/migrations/2026-10-28-template-builder-run-archive.sql")
      .split("\n")
      .filter((l) => !/^\s*--/.test(l))
      .join("\n");
    expect(sql).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bALTER\s+TABLE\b|\bDELETE\s+FROM\b/i);
    expect((sql.match(/CREATE TABLE IF NOT EXISTS/g) || []).length).toBe(1);
    expect(sql).toMatch(/REFERENCES `extraction_template_runs` \(`id`\)\s+ON DELETE RESTRICT/);
    expect(read("scripts/apply-template-builder-migration.js")).toContain('"2026-10-28-template-builder-run-archive.sql"');
    expect(read("db/migrations/MIGRATION_ORDER.txt")).toMatch(/22\. 2026-10-28-template-builder-run-archive\.sql/);
  });
});

/* ------------------------------------------------------------------ */
/* routes                                                               */
/* ------------------------------------------------------------------ */

describe("route validation", () => {
  const calls = [];
  let app;
  let request;

  beforeAll(() => {
    jest.resetModules();
    jest.doMock("../server/config/rateLimits", () => ({ adminSensitiveLimiter: (_req, _res, next) => next() }));
    jest.doMock("../server/controllers/admin/templateBuilder.controller", () =>
      new Proxy({}, { get: (_t, name) => (req, res) => {
        calls.push({ name: String(name), id: req.params.id, body: req.body, query: req.query });
        res.json({ success: true });
      } })
    );
    const express = require("express");
    request = require("supertest");
    app = express();
    app.use(express.json());
    app.use("/api/admin", require("../server/api/admin/templateBuilder.routes"));
  });

  beforeEach(() => (calls.length = 0));
  afterAll(() => {
    jest.dontMock("../server/config/rateLimits");
    jest.dontMock("../server/controllers/admin/templateBuilder.controller");
  });

  const post = (url, body) => request(app).post(`/api/admin/template-builder${url}`).send(body);

  test("delete needs confirm: true and the run id repeated; bad ids never reach the controller", async () => {
    for (const body of [{}, { confirm: true }, { confirm: "yes", confirmRunId: 5 }, { confirm: true, confirmRunId: "abc" }])
      expect((await post("/runs/5/delete", body)).status).toBe(400);
    for (const id of ["abc", "-1", "5.5", "1%20OR%201"]) expect((await post(`/runs/${id}/delete`, { confirm: true, confirmRunId: 5 })).status).toBe(400);
    expect(calls).toEqual([]);
    expect((await post("/runs/5/delete", { confirm: true, confirmRunId: 5, extra: "dropped" })).status).toBe(200);
    expect(calls).toEqual([{ name: "deleteRun", id: "5", body: { confirm: true, confirmRunId: 5 }, query: {} }]);
  });

  test("archive and restore need explicit confirmation", async () => {
    for (const url of ["/runs/5/archive", "/runs/5/restore"]) {
      expect((await post(url, {})).status).toBe(400);
      expect((await post(url, { confirm: false })).status).toBe(400);
    }
    expect(calls).toEqual([]);
    await post("/runs/5/archive", { confirm: true, note: "n" });
    await post("/runs/5/restore", { confirm: true });
    expect(calls.map((c) => c.name)).toEqual(["archiveRun", "restoreRun"]);
  });

  test("delete-check is a GET; there is no DELETE verb route; archived list is a query flag", async () => {
    expect((await request(app).get("/api/admin/template-builder/runs/5/delete-check")).status).toBe(200);
    expect((await request(app).delete("/api/admin/template-builder/runs/5")).status).toBe(404);
    expect((await request(app).get("/api/admin/template-builder/runs").query({ purpose: "generator_preview", archived: "true" })).status).toBe(200);
    expect((await request(app).get("/api/admin/template-builder/runs").query({ archived: "maybe" })).status).toBe(400);
    expect(calls.map((c) => c.name)).toEqual(["runDeleteCheck", "listRuns"]);
    expect(calls[1].query).toMatchObject({ archived: true, purpose: "generator_preview" });
  });
});

/* ------------------------------------------------------------------ */
/* real app: session + CSRF                                             */
/* ------------------------------------------------------------------ */

describe("admin session and CSRF on the real app", () => {
  let request;
  let app;
  let token;
  const svc = {
    archiveRun: jest.fn(async (id) => ({ runId: id, archived: true })),
    restoreRun: jest.fn(async (id) => ({ runId: id, restored: true })),
    deleteRun: jest.fn(async (id) => ({ deleted: id })),
    getRunDeleteCheck: jest.fn(async (id) => {
      throw Object.assign(new Error(`Run #${id} was not found — it may already have been deleted.`), { statusCode: 404, code: "RUN_NOT_FOUND" });
    })
  };

  beforeAll(() => {
    jest.resetModules();
    jest.doMock("../server/controllers/admin/auth.controller", () => ({
      ...jest.requireActual("../server/controllers/admin/auth.controller"),
      isSessionActive: async (sid) => sid === "test-session",
      touchSessionActivity: async () => {}
    }));
    jest.doMock("../server/services/templateBuilder.service", () => ({
      ...jest.requireActual("../server/services/templateBuilder.service"),
      getTemplateBuilderService: () => svc
    }));
    request = require("supertest");
    app = require("../server/app");
    token = require("jsonwebtoken").sign({ sid: "test-session", type: "access", username: "admin" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  });

  beforeEach(() => Object.values(svc).forEach((f) => f.mockClear()));

  test.each([
    ["post", "/runs/1/delete"],
    ["post", "/runs/1/archive"],
    ["post", "/runs/1/restore"],
    ["get", "/runs/1/delete-check"],
    ["get", "/runs?archived=true"]
  ])("no session: %s %s → 401", async (method, url) => {
    const res = await request(app)[method](`/api/admin/template-builder${url}`).send({ confirm: true, confirmRunId: 1 });
    expect(res.status).toBe(401);
  });

  async function csrfPair() {
    const res = await request(app).get("/api/admin/csrf-token").set("Cookie", `access_token=${token}`);
    expect(res.status).toBe(200);
    const secret = (res.headers["set-cookie"] || []).map((c) => c.split(";")[0]).find((c) => c.startsWith("_csrf="));
    return { csrf: res.body.csrfToken, cookie: `access_token=${token}; ${secret}` };
  }

  test("with a session but without a CSRF token, mutations are refused and the service is never called", async () => {
    const { cookie } = await csrfPair();
    for (const url of ["/runs/1/delete", "/runs/1/archive", "/runs/1/restore"]) {
      const res = await request(app).post(`/api/admin/template-builder${url}`).set("Cookie", cookie).send({ confirm: true, confirmRunId: 1 });
      expect(res.status).toBe(403);
      const wrong = await request(app).post(`/api/admin/template-builder${url}`).set("Cookie", cookie).set("x-csrf-token", "forged").send({ confirm: true, confirmRunId: 1 });
      expect(wrong.status).toBe(403);
    }
    expect(svc.deleteRun).not.toHaveBeenCalled();
    expect(svc.archiveRun).not.toHaveBeenCalled();
    expect(svc.restoreRun).not.toHaveBeenCalled();
  });

  test("with a session and a valid CSRF token the actions reach the service with the session user", async () => {
    const { csrf, cookie } = await csrfPair();
    const send = (url, body) => request(app).post(`/api/admin/template-builder${url}`).set("Cookie", cookie).set("x-csrf-token", csrf).send(body);
    expect((await send("/runs/7/delete", { confirm: true, confirmRunId: 7, actor: "spoofed" })).body).toEqual({ success: true, data: { deleted: 7 } });
    expect(svc.deleteRun).toHaveBeenCalledWith(7, { confirm: true, confirmRunId: 7 }, expect.objectContaining({ username: "admin", sid: "test-session" }));
    expect((await send("/runs/7/archive", { confirm: true })).status).toBe(200);
    expect((await send("/runs/7/restore", { confirm: true })).status).toBe(200);
    const missing = await request(app).get("/api/admin/template-builder/runs/404/delete-check").set("Cookie", cookie);
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ success: false, code: "RUN_NOT_FOUND" });
  });
});

/* ------------------------------------------------------------------ */
/* admin UI wiring                                                      */
/* ------------------------------------------------------------------ */

describe("admin UI wiring", () => {
  const js = read("public/assets/js/admin-template-builder.js");
  const fn = (name) => {
    const start = js.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const ends = ["\n  function ", "\n  async function ", "\n  const "].map((s) => js.indexOf(s, start + 10)).filter((i) => i > -1);
    return js.slice(start, Math.min(...ends));
  };

  test("Recent previews keeps its columns and gets Archive / Delete through the shared history", () => {
    const process = fn("openProcess");
    expect(process).toMatch(/runHistory\(\{\s*key: "process",\s*query: "purpose=generator_preview",\s*columns: PREVIEW_COLUMNS/);
    const cols = js.slice(js.indexOf("const PREVIEW_COLUMNS"), js.indexOf("function testsTable"));
    expect([...cols.matchAll(/\["([^"]+)", \(x\)/g)].map((m) => m[1])).toEqual(["Run", "When", "PDF", "Document type", "Status", "Blocks", "Draft"]);
  });

  test("saved templates' Test history uses the shared history; built-in templates stay read-only", () => {
    const history = fn("testHistory");
    expect(history).toMatch(/if \(template\.system \|\| template\.id == null\) return testsTable\(tests\);/);
    expect(history).toContain("query: `templateId=${template.id}&purpose=template_test`");
    expect(history).toContain("openTemplate(String(template.id), state.editorKeep ? state.editorKeep() : null)");
    expect((fn("testPanel").match(/testHistory\(template, tests\)/g) || []).length).toBe(2);
  });

  test("Archived is a separate server list, shown apart from the active list", () => {
    const history = fn("runHistory");
    expect(history).toContain('which === "archived" ? "&archived=true" : ""');
    expect(history).toContain("Active${count(lists.active)}");
    expect(history).toContain("Archived${count(lists.archived)}");
    expect(history).toContain('emptyState("No archived runs"');
    expect(history).toMatch(/loadingCard\("Loading history…"\)/);
    expect(history).toMatch(/History could not be loaded/);
  });

  test("active rows offer Archive + Delete, archived rows Restore + Delete", () => {
    const acts = fn("runHistoryActions");
    expect(acts).toMatch(/if \(run\.archivedAt\) \{[\s\S]*restore, del\)/);
    expect(acts).toMatch(/archive, del\)/);
    expect(acts).toContain('variant: "danger"');
  });

  test("Delete checks dependencies first, shows the run in a confirmation modal and sends its id", () => {
    const d = fn("deleteRunAction");
    const at = (s) => d.indexOf(s);
    expect(at("/delete-check`")).toBeGreaterThan(-1);
    expect(at("if (!c.canDelete)")).toBeGreaterThan(at("/delete-check`"));
    expect(d).toContain('"Archive instead"');
    expect(d).toContain("`Permanently delete run #${run.id}?`");
    expect(d).toContain('"Delete permanently"');
    expect(d).not.toContain("`DELETE ${run.id}`");
    expect(d).toContain("runWhat(run)");
    expect(d).toContain('historyRequest("delete", { confirm: true, confirmRunId: run.id }');
    expect(d.lastIndexOf("await done()")).toBeGreaterThan(at('historyRequest("delete"'));
    expect(fn("runWhat")).toContain("run.sampleName");
  });

  test("failed requests show the server message and refresh on 404 / 409", () => {
    const req = fn("historyRequest");
    expect(req).toContain('toast(text, "error")');
    expect(req).toContain("if (r.status === 404 || r.status === 409) await done();");
  });

  test("an archived run page is read-only and offers Restore", () => {
    const render = fn("renderRun");
    expect(render).toContain('const editable = run.status === "previewed" && !archivedRun;');
    expect(render).toContain("`${API}/runs/${run.id}/restore`, { confirm: true }");
    expect(render).toContain('h("strong", { text: "Archived run. " })');
  });

  test("the page loads the new script and stylesheet versions", () => {
    const page = read("private/admin-template-builder.html");
    expect(page).toContain("/js/admin-template-builder.js?v=18");
    expect(page).toContain("/css/admin/template-builder.css?v=10");
    expect(read("public/assets/css/admin/template-builder.css")).toContain(".tb-history__tab.is-active");
  });
});
