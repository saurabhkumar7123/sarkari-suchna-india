"use strict";

/**
 * Active draft list + delete eligibility must match DELETE /api/admin/generator-drafts/:id.
 * Discarded-stage drafts stay for single-draft reuse but are not active / not deletable.
 */
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

describe("evaluateDraftDeleteEligibility", () => {
  let evaluate;

  beforeEach(() => {
    jest.resetModules();
    ({ evaluateDraftDeleteEligibility: evaluate } = require("../server/services/generatorDraft.service"));
  });

  test("never-published unbound draft is deletable", () => {
    expect(evaluate({ id: 71, status: "draft", published_at: null })).toMatchObject({
      canDelete: true,
      deleteBlockedCode: null
    });
  });

  test("open pending update blocks delete", () => {
    expect(
      evaluate({ id: 71, status: "draft", published_at: null, in_open_workspace: true, latest_workspace_status: "editing" })
    ).toMatchObject({ canDelete: false, deleteBlockedCode: "draft_in_pending_update" });
  });

  test("discarded update blocks delete (kept for next stage)", () => {
    expect(
      evaluate({ id: 71, status: "draft", published_at: null, latest_workspace_status: "discarded" })
    ).toMatchObject({ canDelete: false, deleteBlockedCode: "draft_discarded_update" });
  });

  test("reopened stage-history draft (published_at set) blocks delete", () => {
    expect(
      evaluate({ id: 59, status: "draft", published_at: "2026-11-01T00:00:00.000Z" })
    ).toMatchObject({ canDelete: false, deleteBlockedCode: "draft_stage_history" });
  });

  test("published draft blocks delete", () => {
    expect(evaluate({ id: 9, status: "published", published_at: "2026-11-01T00:00:00.000Z" })).toMatchObject({
      canDelete: false,
      deleteBlockedCode: "draft_already_published"
    });
  });
});

describe("discard clears cancelled stage binding on the kept draft", () => {
  test("discardWorkspace unbinds recruitment_event_id after cancelling the pending event", () => {
    const src = read("server/services/recruitmentUpdateWorkspace.service.js");
    const start = src.indexOf("async function discardWorkspace(");
    const body = src.slice(start, src.indexOf("/** Refuse deleting the draft", start));
    expect(body).toContain("draftEventCleared");
    expect(body).toContain("updateDraftLinkage");
    expect(body).toContain("recruitmentEventId: null");
    expect(body).toMatch(/eventCancelled && ws\.draftId/);
    expect(body).not.toMatch(/deleteDraftById|deleteDraft\(/);
  });
});

describe("Generator draft list UI: Delete guide, DELETE only when canDelete", () => {
  const js = read("public/assets/js/admin-generator-drafts.js");

  test("both row renderers open the guide, and DELETE runs only when draftCanDelete is true", () => {
    expect(js).toContain("function draftCanDelete(row, isPublished)");
    expect(js).toContain("if (typeof row.canDelete === \"boolean\") return row.canDelete;");
    expect(js).toContain("if (!draftCanDelete(row, isPublished))");
    expect(js).toContain("buildDraftGuide");
    expect(js).not.toMatch(/if \(!isPublished\) \{\s*const delBtn/);
    const del = js.slice(js.indexOf("async function deleteDraft"), js.indexOf("function renderDraftRow"));
    expect(del.indexOf("if (!draftCanDelete(row, isPublished))")).toBeLessThan(del.indexOf("method: \"DELETE\""));
  });

  test("bar status labels discarded / pending / stage-history distinctly", () => {
    const start = js.indexOf("function barRowState(");
    const body = js.slice(start, js.indexOf("\n  function ", start + 10));
    expect(body).toContain("Not published · pending update");
    expect(body).toContain("Not published · discarded update");
    expect(body).toContain("Not published · stage history");
  });
});

describe("list API exposes canDelete from the same eligibility helper", () => {
  test("formatDraftSummary forwards canDelete and block reason", () => {
    const src = read("server/controllers/admin/generatorDraft.controller.js");
    expect(src).toContain("const canDelete = row.canDelete === true;");
    expect(src).toContain("deleteBlockedCode:");
    expect(src).toContain("deleteBlockedReason:");
    expect(src).toContain("latestWorkspaceStatus:");
  });

  test("listDrafts excludes discarded updates and attaches eligibility", () => {
    const src = read("server/services/generatorDraft.service.js");
    expect(src).toContain("excludeDiscardedUpdates: true");
    expect(src).toContain("evaluateDraftDeleteEligibility(row)");
  });
});
