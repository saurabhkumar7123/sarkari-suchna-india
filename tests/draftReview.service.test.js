"use strict";

/**
 * draftReview.service — the Draft Review aggregate and the review sign-off.
 * Every dependency is injected (no MySQL). Checks are reported as Passed / Needs Review / Failed /
 * Not Checked with where to fix them; the four checks Manual Publish runs only on the request get a
 * preliminary result; "Review complete" is refused while a check fails and never authorizes publish.
 */

const svc = require("../server/services/draftReview.service");
const { payloadRevision, REVIEW_EDITABLE_FIELDS } = require("../server/services/generatorDraft.service");
const { NOT_CHECKED_AT_READINESS } = require("../server/services/publishReadiness.service");

const BODY = "[Section: Short Information]\nSSC has released the notification.\n\n[Section: Important Dates]\nLast Date : 30/11/2026\n| Post | Vacancy |\n| A | 10 |";

function readiness(overrides = {}) {
  return {
    draftId: 57,
    evaluatedAt: "2026-11-06T05:00:00.000Z",
    overall: "ready_by_checked_gates",
    checks: [
      { id: "draft", label: "Draft checks", state: "pass", message: "ok" },
      { id: "review", label: "Review Center state", state: "pass", message: "ok" },
      { id: "lifecycle", label: "Recruitment stage", state: "pass", message: "ok" },
      { id: "update_workspace", label: "Recruitment update (workspace)", state: "not_applicable", message: "n/a" },
      { id: "stage_event", label: "Stage event and stage compatibility", state: "not_applicable", message: "n/a" },
      { id: "canonical_page", label: "One canonical public page", state: "not_applicable", message: "n/a" },
      { id: "dates_links", label: "Important Dates and Links conflicts", state: "not_applicable", message: "n/a" },
      { id: "stage_content", label: "Stage fields (dates, links, empty rows)", state: "not_applicable", message: "n/a" },
      { id: "rejected_content", label: "Previously rejected content", state: "pass", message: "ok" }
    ],
    notChecked: NOT_CHECKED_AT_READINESS,
    approval: { requiredByServer: false, note: "Approve does not publish.", reviewItems: [] },
    ...overrides
  };
}

function makeDeps({ row, ready = readiness(), preview = { applies: false, reason: "update_only_draft", stageContent: null }, pages = [] } = {}) {
  const store = { row: JSON.parse(JSON.stringify(row)) };
  const deps = {
    getDraftById: jest.fn(async (id) => {
      if (Number(id) !== Number(store.row.id)) throw Object.assign(new Error("Draft not found"), { statusCode: 404 });
      return JSON.parse(JSON.stringify(store.row));
    }),
    buildPublishPreview: jest.fn(async () => preview),
    evaluatePublishReadiness: jest.fn(async (id, inner) => {
      await inner.buildPublishPreview(id);
      return typeof ready === "function" ? ready() : ready;
    }),
    getRecruitmentTitle: jest.fn(async () => "SSC CGL 2026"),
    getEventLabel: jest.fn(async () => "notification"),
    findUpdateWorkspace: jest.fn(async () => null),
    selectPageStates: jest.fn(async () => pages),
    createSlug: (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
    isTemplateBuilderDraftPayload: (p) => Boolean(p && p.templateExtraction),
    reviewNotesStatusFor: () => null,
    withLockedDraft: jest.fn(async (_id, fn) => fn({ conn: true }, JSON.parse(JSON.stringify(store.row)))),
    writePayload: jest.fn(async (_conn, locked, payload) => {
      store.row = { ...store.row, payload: JSON.parse(JSON.stringify(payload)) };
      return true;
    }),
    now: () => new Date("2026-11-06T06:00:00.000Z")
  };
  return { deps, store };
}

const draftRow = (payload = {}, extra = {}) => ({
  id: 57,
  title: "SSC CGL 2026",
  status: "draft",
  recruitment_id: null,
  recruitment_event_id: null,
  created_at: "2026-11-05T10:00:00.000Z",
  updated_at: "2026-11-06T04:00:00.000Z",
  payload: { title: "SSC CGL 2026 Notification", data: BODY, status: "latest job", lastDate: "30/11/2026", ...payload },
  ...extra
});

describe("getDraftReview", () => {
  test("reports content, creation, links, every check and the four Manual-Publish-only checks", async () => {
    const { deps } = makeDeps({ row: draftRow({ creationOrigin: { method: "ai_generated", channel: "generator", evidence: "ai_conversion_receipt" } }) });
    const rv = await svc.getDraftReview("57", deps);
    expect(rv).toMatchObject({ draftId: 57, status: "draft", authoritative: false, publishAuthorization: false });
    expect(rv.revision).toBe(payloadRevision(draftRow().payload.creationOrigin ? draftRow().payload : { ...draftRow().payload, creationOrigin: { method: "ai_generated", channel: "generator", evidence: "ai_conversion_receipt" } }));
    expect(rv.hrefs).toEqual({ review: "/generator?draftId=57&review=draft", generator: "/generator?draftId=57", recruitment: null });
    expect(rv.creation).toMatchObject({ method: "ai_generated", label: "AI Generated" });
    expect(rv.content).toMatchObject({ title: "SSC CGL 2026 Notification", lastDate: "30/11/2026", editable: true, section: "latest job" });
    expect(rv.content.outline.sections.map((s) => s.title)).toEqual(["Short Information", "Important Dates"]);
    expect(rv.content.outline.tableRows).toBe(2);
    expect(rv.checks.filter((c) => c.group === "readiness").map((c) => c.id)).toEqual(readiness().checks.map((c) => c.id));
    const only = rv.checks.filter((c) => c.group === "manual_publish_only");
    expect(only.map((c) => c.id)).toEqual(["manual_publish_editor_content", "manual_publish_target_page", "manual_publish_locked_recheck", "manual_publish_page_build"]);
    expect(rv.manualPublishOnly).toHaveLength(4);
    expect(rv.manualPublishOnly.every((m) => m.checkedAtPublish)).toBe(true);
    expect(only.find((c) => c.id === "manual_publish_page_build").state).toBe("passed");
    expect(only.find((c) => c.id === "manual_publish_target_page")).toMatchObject({ state: "passed" });
    expect(only.find((c) => c.id === "manual_publish_target_page").message).toContain("CREATE: new page at /ssc-cgl-2026-notification");
    expect(only.find((c) => c.id === "manual_publish_locked_recheck").state).toBe("not_checked");
    expect(rv.completion.allowed).toBe(true);
    expect(rv.review).toMatchObject({ status: "not_reviewed", label: "Not reviewed" });
    // the publish preview is computed once and handed to readiness
    expect(deps.buildPublishPreview).toHaveBeenCalledTimes(1);
  });

  test("maps server states to Passed / Needs Review / Failed / Not Checked and says where to fix", async () => {
    const ready = readiness({
      overall: "blocked",
      checks: [
        { id: "draft", label: "Draft checks", state: "blocked", message: "2 Template Builder checks still open.", code: "template_validation_blocks_publish", blocks: [{ message: "Last date missing", field: "application_last_date" }] },
        { id: "review", label: "Review Center state", state: "needs_human", message: "Needs matching", code: "review_item_needs_matching", reviewIds: [44] },
        { id: "lifecycle", label: "Recruitment stage", state: "not_checked", message: "Not checked" },
        { id: "dates_links", label: "Important Dates and Links conflicts", state: "needs_human", message: "decide" },
        { id: "stage_content", label: "Stage fields (dates, links, empty rows)", state: "blocked", message: "empty rows" }
      ]
    });
    const { deps } = makeDeps({ row: draftRow({ templateExtraction: { runId: 3 } }, { recruitment_id: 8, recruitment_event_id: 81 }), ready });
    const rv = await svc.getDraftReview(57, deps);
    const by = Object.fromEntries(rv.checks.map((c) => [c.id, c]));
    expect(by.draft).toMatchObject({ state: "failed", fix: { target: "template_checks" } });
    expect(by.draft.blocks).toEqual([{ message: "Last date missing", field: "application_last_date" }]);
    expect(by.review).toMatchObject({ state: "needs_review", fix: { href: "/admin/recruitment-review-queue?id=44" } });
    expect(by.lifecycle).toMatchObject({ state: "not_checked", fix: { href: "/admin/recruitments?recruitment_id=8#recruitmentUpdatesPanel" } });
    expect(by.dates_links.fix).toEqual({ target: "publish_checks", label: expect.any(String) });
    expect(by.stage_content).toMatchObject({ state: "failed", fix: { target: "content" } });
    expect(rv.checkCounts).toMatchObject({ failed: 2, needs_review: 2 });
    expect(rv.recruitment).toMatchObject({ id: 8, title: "SSC CGL 2026", eventId: 81, eventLabel: "notification" });
    expect(rv.completion.allowed).toBe(false);
    expect(rv.completion.reasons.join(" ")).toContain("Draft checks");
  });

  test("page build: short title, short content and a bad Last Date fail as Manual Publish would refuse them", async () => {
    const { deps } = makeDeps({ row: draftRow({ title: "SSC", data: "short", lastDate: "31/02/2026" }) });
    const rv = await svc.getDraftReview(57, deps);
    const build = rv.manualPublishOnly.find((m) => m.id === "page_build");
    expect(build.state).toBe("blocked");
    expect(build.issues.map((i) => i.message).join(" ")).toMatch(/at least 5 characters[\s\S]*at least 20 characters[\s\S]*valid date/);
    expect(rv.completion.allowed).toBe(false);
  });

  test("target page: an explicit URL held by a page in Trash fails; one held by a live page needs review", async () => {
    const trash = makeDeps({ row: draftRow({ pageUrl: "/ssc-cgl" }), pages: [{ id: 5, slug: "ssc-cgl", deleted: true }] });
    const t = (await svc.getDraftReview(57, trash.deps)).manualPublishOnly.find((m) => m.id === "target_page");
    expect(t.state).toBe("blocked");
    expect(t.issues[0].message).toContain("page in Trash (page #5)");
    const live = makeDeps({ row: draftRow({ pageUrl: "/ssc-cgl" }), pages: [{ id: 6, slug: "ssc-cgl", deleted: false }] });
    const l = (await svc.getDraftReview(57, live.deps)).manualPublishOnly.find((m) => m.id === "target_page");
    expect(l.state).toBe("needs_human");
    expect(l.issues[0].message).toContain("/ssc-cgl-1");
  });

  test("target page: a recruitment update names the canonical page; a blocked linkage fails", async () => {
    const ok = makeDeps({
      row: draftRow({}, { recruitment_id: 8, recruitment_event_id: 81 }),
      ready: readiness({ checks: [...readiness().checks.filter((c) => c.id !== "canonical_page"), { id: "canonical_page", label: "One canonical public page", state: "pass", message: "ok", canonicalSlug: "ssc-cgl-2026" }] })
    });
    expect((await svc.getDraftReview(57, ok.deps)).manualPublishOnly.find((m) => m.id === "target_page").summary).toContain("UPDATE: Manual Publish writes to the recruitment's canonical page /ssc-cgl-2026");
    const bad = makeDeps({
      row: draftRow({}, { recruitment_id: 8, recruitment_event_id: 81 }),
      ready: readiness({ overall: "blocked", checks: [{ id: "canonical_page", label: "One canonical public page", state: "blocked", message: "Two pages are linked" }] })
    });
    const t = (await svc.getDraftReview(57, bad.deps)).manualPublishOnly.find((m) => m.id === "target_page");
    expect(t).toMatchObject({ state: "blocked", issues: [{ severity: "problem", message: "Two pages are linked" }] });
  });

  test("source PDF, evidence and AI Conversion flags are exposed for review", async () => {
    const { deps } = makeDeps({
      row: draftRow({
        sourceUrl: "https://ssc.gov.in/notice.pdf",
        templateExtraction: { runId: 31, sampleSha256: "ab".repeat(32), factsSource: "deterministic", extraction: { reliable: true } },
        documentIntelligence: { reviewEvidence: { fields: [{ key: "vacancy_count", value: "10" }] } },
        aiConversions: [{ issuedAt: "2026-11-06T03:00:00.000Z", reviewFlags: [{ code: "X", message: "check totals", severity: "warning", page: null }] }],
        conversionReview: { status: "CONVERTED", currentState: "HUMAN_EDITED_UNVERIFIED", verified: false, message: "check every field" }
      })
    });
    const rv = await svc.getDraftReview(57, deps);
    expect(rv.source.officialUrl).toBe("https://ssc.gov.in/notice.pdf");
    expect(rv.source.pdf).toEqual({ runId: 31, sampleSha256: "ab".repeat(32), runHref: "/admin/template-builder#run=31", pdfHref: "/api/admin/template-builder/runs/31/sample.pdf" });
    expect(rv.evidence).toEqual({ fields: [{ key: "vacancy_count", value: "10" }] });
    expect(rv.aiReviewFlags.flags).toHaveLength(1);
    expect(rv.source.conversionReview).toMatchObject({ verified: false, humanReviewRequired: true });
    expect(rv.templateBuilder).toEqual({ applies: true, hasState: true });
  });

  test("an unsafe source URL is not passed to the page", async () => {
    const { deps } = makeDeps({ row: draftRow({ sourceUrl: "javascript:alert(1)" }) });
    expect((await svc.getDraftReview(57, deps)).source.officialUrl).toBeNull();
  });

  test("Manual Publish date / link decisions are passed through for the shared panel", async () => {
    const preview = { applies: true, recruitmentId: 8, page: { id: 2, slug: "ssc" }, conflicts: [{ conflictId: "dc-1", status: "open" }], equivalents: [], labelUpdates: [], gate: { allowed: false }, changeProposal: null, linkGate: { allowed: true, conflicts: [] }, stageContent: { ok: true, blocks: [] }, combinedText: "large", existingText: "large" };
    const { deps } = makeDeps({ row: draftRow({}, { recruitment_id: 8, recruitment_event_id: 81 }), preview });
    const rv = await svc.getDraftReview(57, deps);
    expect(rv.publishChecks).toMatchObject({ applies: true, available: true, editorMatchesSavedDraft: true, conflicts: [{ conflictId: "dc-1" }] });
    expect(rv.publishChecks.combinedText).toBeUndefined();
  });

  test("a failing preview is reported as Not Checked, never as passed", async () => {
    const { deps } = makeDeps({ row: draftRow() });
    deps.buildPublishPreview.mockRejectedValueOnce(new Error("db down"));
    deps.evaluatePublishReadiness.mockImplementationOnce(async () => {
      throw Object.assign(new Error("boom"), { statusCode: 503 });
    });
    const rv = await svc.getDraftReview(57, deps);
    expect(rv.publishChecks).toMatchObject({ available: false });
    expect(rv.checks[0]).toMatchObject({ id: "readiness", state: "not_checked", message: "Publish readiness could not be checked." });
    expect(rv.completion.allowed).toBe(false);
  });

  test("invalid ids are 400, missing drafts 404; published drafts are read-only with no checks run", async () => {
    const { deps } = makeDeps({ row: draftRow() });
    for (const bad of ["abc", "0", "-1", "1.5", "57x", ""]) await expect(svc.getDraftReview(bad, deps)).rejects.toMatchObject({ statusCode: 400, code: "invalid_draft_id" });
    await expect(svc.getDraftReview(58, deps)).rejects.toMatchObject({ statusCode: 404, code: "draft_not_found" });
    const pub = makeDeps({ row: draftRow({}, { status: "published", published_slug: "ssc-cgl" }) });
    const rv = await svc.getDraftReview(57, pub.deps);
    expect(rv).toMatchObject({ status: "published", checks: [], publishChecks: null, readiness: null });
    expect(rv.content.editable).toBe(false);
    expect(rv.completion.allowed).toBe(false);
    expect(pub.deps.evaluatePublishReadiness).not.toHaveBeenCalled();
  });
});

describe("review sign-off", () => {
  test("complete records reviewer, time and content fingerprint; a later content change reads 'Changed after review'", async () => {
    const { deps, store } = makeDeps({ row: draftRow() });
    const before = await svc.getDraftReview(57, deps);
    const done = await svc.completeReview(57, { revision: before.revision, note: "Checked against the PDF" }, "alice", deps);
    expect(done.review).toMatchObject({ status: "complete", by: "alice", at: "2026-11-06T06:00:00.000Z", note: "Checked against the PDF", readinessAtCompletion: "ready_by_checked_gates" });
    expect(store.row.payload.draftReview).toMatchObject({ status: "complete", by: "alice", contentSha: svc.reviewContentSha(store.row.payload, REVIEW_EDITABLE_FIELDS) });
    expect(done.completion).toMatchObject({ allowed: false });
    store.row.payload.data = `${BODY}\nchanged`;
    expect((await svc.getDraftReview(57, deps)).review.status).toBe("changed_after_review");
    expect(svc.listReviewStatus(store.row.payload)).toMatchObject({ status: "changed_after_review", by: "alice" });
  });

  test("complete is refused while a check fails or needs a decision; nothing is written", async () => {
    for (const overall of ["blocked", "needs_human_review", "not_checked"]) {
      const ready = readiness({ overall, checks: [{ id: "draft", label: "Draft checks", state: overall === "blocked" ? "blocked" : overall === "not_checked" ? "not_checked" : "needs_human", message: "open" }] });
      const { deps } = makeDeps({ row: draftRow(), ready });
      const rv = await svc.getDraftReview(57, deps);
      await expect(svc.completeReview(57, { revision: rv.revision }, "alice", deps)).rejects.toMatchObject({ statusCode: 409, code: "review_checks_open", reasons: [expect.stringContaining("Draft checks")] });
      expect(deps.writePayload).not.toHaveBeenCalled();
    }
  });

  test("complete is refused for a stale revision, a change under the lock, published drafts and a missing reviewer", async () => {
    const { deps, store } = makeDeps({ row: draftRow() });
    const rv = await svc.getDraftReview(57, deps);
    await expect(svc.completeReview(57, { revision: "0".repeat(64) }, "alice", deps)).rejects.toMatchObject({ code: "STALE_DRAFT_REVISION" });
    deps.withLockedDraft.mockImplementationOnce(async (_id, fn) => fn({}, { ...store.row, payload: { ...store.row.payload, title: "changed meanwhile" } }));
    await expect(svc.completeReview(57, { revision: rv.revision }, "alice", deps)).rejects.toMatchObject({ code: "STALE_DRAFT_REVISION" });
    await expect(svc.completeReview(57, { revision: rv.revision }, "", deps)).rejects.toMatchObject({ code: "review_actor_missing" });
    await expect(svc.completeReview(57, { revision: "nope" }, "alice", deps)).rejects.toMatchObject({ statusCode: 400, code: "invalid_revision" });
    expect(deps.writePayload).not.toHaveBeenCalled();
    const pub = makeDeps({ row: draftRow({}, { status: "published" }) });
    const prv = await svc.getDraftReview(57, pub.deps);
    await expect(svc.completeReview(57, { revision: prv.revision }, "alice", pub.deps)).rejects.toMatchObject({ statusCode: 409, code: "draft_not_open" });
  });

  test("reopen needs a reason and keeps the earlier record in history", async () => {
    const { deps, store } = makeDeps({ row: draftRow() });
    const rv = await svc.getDraftReview(57, deps);
    const done = await svc.completeReview(57, { revision: rv.revision }, "alice", deps);
    await expect(svc.reopenReview(57, { revision: done.revision, reason: "short" }, "bob", deps)).rejects.toMatchObject({ statusCode: 400, code: "reason_required" });
    const reopened = await svc.reopenReview(57, { revision: done.revision, reason: "Fee table was wrong in PDF page 3" }, "bob", deps);
    expect(reopened.review).toMatchObject({ status: "in_review", by: "bob" });
    expect(store.row.payload.draftReview.history).toEqual([{ status: "complete", by: "alice", at: "2026-11-06T06:00:00.000Z", note: null }]);
    expect(reopened.completion.allowed).toBe(true);
  });
});
