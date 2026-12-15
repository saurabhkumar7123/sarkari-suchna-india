"use strict";

const fs = require("fs");
const path = require("path");
const guide = require("../public/assets/js/admin-delete-guide.js");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

const CODES = [
  "linked_recruitment",
  "linked_recruitment_event",
  "linked_review",
  "duplicate_original",
  "linked_draft",
  "superseded_by",
  "review_history",
  "audit_history",
  "draft_already_published",
  "draft_stage_history",
  "draft_discarded_update",
  "draft_in_pending_update",
  "event_published_stage",
  "event_pages",
  "event_published_drafts",
  "event_workspace",
  "event_page_versions",
  "event_not_pending",
  "live_page",
  "published_history",
  "open_review",
  "linked_events",
  "linked_update_history",
  "linked_workspace",
  "page_versions",
  "canonical_page_history",
  "page_not_in_trash",
  "media_in_use"
];

describe("Delete & Archive Guide", () => {
  test("discarded stage event explains the protected link and does not offer delete", () => {
    const model = guide.buildEventGuide({
      event: { id: 84, status: "cancelled", event_type: "result" },
      updates: [{ id: 84, recruitment_event_id: 84 }],
      recruitmentId: 12,
      allowed: false,
      recommendedAction: "keep"
    });
    const html = guide.renderGuideHtml(model);
    expect(html).toContain("Stage Event #84");
    expect(html).toContain("Linked Update #84");
    expect(html).toContain("Discarded");
    expect(html).toContain("dag-status--protected");
    expect(html).toContain("Protected History");
    expect(html).toContain("Stage history is protected.");
    expect(html).toContain("Keep this event. No deletion required.");
    expect(html).toContain("does not delete or change the recruitment");
    expect(html).toContain('data-dag-delete="blocked"');
    expect(html).not.toContain('data-dag-action="permanent_delete"');
    expect(html).toContain('href="/admin/recruitments?recruitment_id=12#eventTimeline"');
    expect(html).toContain("Open Stage Events");
  });

  test("recruitment guide shows the recommendation, counts, statuses and navigation", () => {
    const model = guide.buildRecruitmentGuide({
      recruitmentId: 9,
      title: "SSC CGL 2026",
      lifecycleState: "open",
      canDelete: false,
      recommendedAction: "archive",
      blockers: [
        { code: "live_page", label: "live page", count: 1, ids: [3] },
        { code: "linked_events", label: "lifecycle event", count: 2, ids: [84, 85] },
        { code: "page_versions", label: "page version", count: 4, ids: [] },
        { code: "linked_draft", label: "draft", count: 1, ids: [15] }
      ]
    }, {
      events: [
        { id: 84, status: "cancelled" },
        { id: 85, status: "pending" }
      ],
      updates: [{ id: 84, recruitment_event_id: 84 }],
      pages: [{ id: 3, slug: "ssc-cgl-2026", deleted: 0 }]
    });
    const html = guide.renderGuideHtml(model);
    expect(model.totalDependents).toBe(8);
    expect(model.recommendation.title).toBe("Archive");
    expect(html).toContain("SSC CGL 2026");
    expect(html).toContain("ID 9");
    expect(html).toContain("Final available action");
    expect(html).toContain("Dependent records");
    expect(html).toContain("data-dag-delete=\"blocked\"");
    expect(html).toContain("Block reason");
    expect(html).toContain("Next required action");
    expect(html).toContain("Dependency status");
    expect(html).toContain("This is the parent record.");
    expect(html).toContain("dag-status--blocked");
    expect(html).toContain("Action Required");
    expect(html).toContain("dag-status--check");
    expect(html).toContain("Check Required");
    expect(html).toContain("dag-status--protected");
    expect(html).toContain('href="/admin/recruitments?recruitment_id=9#canonicalPageLifecycle"');
    expect(html).toContain("Open Recruitment Details");
    expect(html).toContain('href="/admin/recruitments?recruitment_id=9#eventTimeline"');
    expect(html).toContain('href="/generator"');
    expect(html).toContain("Open Generator Drafts");
    expect(html).toContain("Stage Event #84");
    expect(html).toContain("Linked Update #84");
    expect(html).toContain('data-dag-action="archive"');
    expect(html).not.toContain('data-dag-action="permanent_delete"');
    expect(html).not.toContain("was not deleted because");
  });

  test("an empty recruitment offers permanent delete and still names the confirmation step", () => {
    const model = guide.buildRecruitmentGuide({
      recruitmentId: 7,
      title: "Empty row",
      canDelete: true,
      recommendedAction: "permanent_delete",
      blockers: []
    });
    const html = guide.renderGuideHtml(model);
    expect(model.allowed).toBe(true);
    expect(model.totalDependents).toBe(0);
    expect(html).toContain("dag-status--complete");
    expect(html).toContain("Complete");
    expect(html).toContain('data-dag-action="permanent_delete"');
    expect(html).toContain('data-dag-delete="allowed"');
    expect(html).toContain("existing confirmation");
  });

  test("batch guide keeps blocked recruitments out of permanent delete", () => {
    const model = guide.buildRecruitmentBatchGuide([
      { recruitmentId: 1, title: "Open", canDelete: false, blockers: [{ code: "live_page", count: 1, ids: [8] }] },
      { recruitmentId: 2, title: "Empty", canDelete: true, blockers: [] }
    ]);
    const html = guide.renderGuideHtml(model);
    expect(html).toContain("Recruitment Manager");
    expect(html).toContain("Permanent delete was not started");
    expect(html).toContain("Recruitment #1");
    expect(html).not.toContain('data-dag-action="permanent_delete"');
  });

  test("draft, update, media and standalone guides only show their own actions", () => {
    const published = guide.renderGuideHtml(guide.buildDraftGuide({
      id: 15,
      title: "Admit card draft",
      status: "published",
      canDelete: false,
      deleteBlockedCode: "draft_already_published",
      recruitmentId: 9
    }));
    expect(published).toContain("Generator Drafts");
    expect(published).toContain("Protected History");
    expect(published).not.toContain('data-dag-action="permanent_delete"');

    const pending = guide.renderGuideHtml(guide.buildDraftGuide({
      id: 16,
      title: "Pending draft",
      canDelete: false,
      deleteBlockedCode: "draft_in_pending_update",
      recruitmentId: 9
    }));
    expect(pending).toContain("dag-status--blocked");
    expect(pending).toContain('href="/admin/recruitments?recruitment_id=9"');

    const clearDraft = guide.renderGuideHtml(guide.buildDraftGuide({ id: 17, title: "Clear", canDelete: true, status: "draft" }));
    expect(clearDraft).toContain('data-dag-action="permanent_delete"');

    const update = guide.renderGuideHtml(guide.buildUpdateGuide({
      updateId: 84,
      title: "Result notice",
      row: { id: 84, recruitment_id: 9, recruitment_event_id: 84 },
      recommendedAction: "ignore"
    }));
    expect(update).toContain("Monitoring Updates");
    expect(update).toContain('data-dag-action="ignore"');
    expect(update).toContain("Protected History");
    expect(update).not.toContain('data-dag-action="permanent_delete"');

    const media = guide.renderGuideHtml(guide.buildMediaGuide({
      file: "/pdf/notice.pdf",
      title: "Notice",
      usages: [
        { kind: "page", id: 3, title: "SSC CGL", href: "/ssc-cgl-2026" },
        { kind: "page_version", id: 11, title: "Version 2", href: "/ssc-cgl-2026" }
      ]
    }));
    expect(media).toContain("Media Library");
    expect(media).toContain("dag-status--blocked");
    expect(media).toContain("dag-status--protected");
    expect(media).toContain('href="/ssc-cgl-2026"');
    expect(media).toContain("Force delete is not available");
    expect(media).not.toContain('data-dag-action="permanent_delete"');

    const page = guide.renderGuideHtml(guide.buildStandaloneGuide({
      slug: "about-exams",
      title: "About exams",
      pageId: 4,
      inTrash: true,
      managedByRecruitment: false
    }));
    expect(page).toContain("Standalone Pages");
    expect(page).toContain('data-dag-action="permanent_delete"');
    expect(page).toContain("Protected History");

    const canonical = guide.renderGuideHtml(guide.buildStandaloneGuide({
      slug: "ssc-cgl-2026",
      managedByRecruitment: true,
      recruitmentId: 9
    }));
    expect(canonical).not.toContain('data-dag-action="permanent_delete"');
    expect(canonical).toContain("Open Recruitment Details");
  });

  test("review, canonical page, and history guides stay blocked and name the parent", () => {
    const review = guide.renderGuideHtml(guide.buildReviewGuide({
      id: 21,
      title: "Result review",
      status: "pending",
      recruitmentId: 9
    }));
    expect(review).toContain("Review Queue");
    expect(review).toContain("Review #21");
    expect(review).toContain('data-dag-delete="blocked"');
    expect(review).toContain("Close or keep");
    expect(review).toContain("Recruitment #9");
    expect(review).toContain("does not delete the recruitment");
    expect(review).not.toContain('data-dag-action="permanent_delete"');

    const page = guide.renderGuideHtml(guide.buildCanonicalGuide({
      pageId: 3,
      slug: "ssc-cgl-2026",
      status: "live",
      recruitmentId: 9,
      takeOfflineAllowed: true
    }));
    expect(page).toContain("Canonical Public Pages");
    expect(page).toContain('data-dag-delete="blocked"');
    expect(page).toContain('data-dag-action="take_offline"');
    expect(page).not.toContain('data-dag-action="permanent_delete"');

    const offline = guide.renderGuideHtml(guide.buildCanonicalGuide({
      pageId: 3,
      slug: "ssc-cgl-2026",
      status: "in_trash",
      recruitmentId: 9
    }));
    expect(offline).toContain("Restore");
    expect(offline).not.toContain('data-dag-action="take_offline"');
    expect(offline).not.toContain('data-dag-action="permanent_delete"');

    const versions = guide.renderGuideHtml(guide.buildHistoryGuide({
      kind: "page_version",
      title: "Published version history",
      parentLabel: "Recruitment #9"
    }));
    expect(versions).toContain("Page Versions");
    expect(versions).toContain("never deleted from Admin");
    expect(versions).not.toContain('data-dag-action="permanent_delete"');

    const audit = guide.renderGuideHtml(guide.buildHistoryGuide({ kind: "audit", title: "Activity log" }));
    expect(audit).toContain("Audit History");
    expect(audit).toContain('data-dag-delete="blocked"');
    expect(audit).not.toContain('data-dag-action="permanent_delete"');
  });

  test("every dependency code has a visible status", () => {
    for (const code of CODES) {
      const item = guide.presentBlocker({
        code,
        label: code === "media_in_use" ? "draft" : code,
        kind: code === "media_in_use" ? "draft" : undefined,
        ids: [4],
        count: 1,
        href: code === "media_in_use" ? "/generator?draftId=4" : undefined
      }, { module: "recruitment", recruitmentId: 9 });
      expect(["complete", "blocked", "check", "protected"]).toContain(item.status);
      expect(item.statusLabel).toBeTruthy();
      expect(item.blocking).toBeTruthy();
      expect(item.why).toBeTruthy();
      expect(item.next).toBeTruthy();
      expect(typeof item.actionRequired).toBe("boolean");
    }
  });

  test("layouts cover desktop, laptop and mobile", () => {
    const css = read("public/assets/css/admin/admin-delete-guide.css");
    expect(css).toContain("grid-template-columns: 1.4fr 0.8fr 0.9fr");
    expect(css).toContain("@media (max-width: 1100px)");
    expect(css).toContain("@media (max-width: 820px)");
    expect(css).toContain(".dag-status--complete");
    expect(css).toContain(".dag-status--blocked");
    expect(css).toContain(".dag-status--check");
    expect(css).toContain(".dag-status--protected");
  });

  test("admin pages load the guide and the delete safeguards stay in the callers", () => {
    for (const page of [
      "private/admin-recruitments.html",
      "private/admin-media.html",
      "private/admin-activity.html",
      "private/generator.html"
    ]) {
      expect(read(page)).toContain("/js/admin-delete-guide.js?v=2");
    }
    for (const page of [
      "private/admin-monitoring.html",
      "private/admin-monitoring-updates.html",
      "private/admin-monitoring-activity.html",
      "private/admin-recruitment-review-queue.html"
    ]) {
      expect(read(page)).toContain("/js/admin-delete-guide.js?v=3");
    }
    const ops = read("public/assets/js/admin-recruitment-operations.js");
    expect(ops).toContain("confirmRecruitmentId: id");
    expect(ops).toContain("typedConfirm");
    expect(ops).toContain("reasonConfirm");
    expect(ops).toContain("payload.confirm_ids = ids.join(");
    expect(ops).toContain("buildRecruitmentGuide");
    expect(ops).toContain("buildEventGuide");
    const monitoring = read("public/assets/js/admin-monitoring.js");
    expect(monitoring).toContain("confirmUpdateId: Number(id)");
    expect(monitoring).toContain('Type the update id to confirm');
    expect(monitoring).toContain("buildUpdateGuide");
    expect(monitoring).toContain("dependencyChecked: true");
    expect(monitoring).not.toContain("blockersFromUpdateRow");
    expect(monitoring).not.toContain("clientPreview");
    const checkAt = monitoring.indexOf("/api/admin/updates/${encodeURIComponent(id)}/delete-check");
    const promptAt = monitoring.indexOf("Type the update id to confirm");
    const deleteAt = monitoring.indexOf("/permanent-delete");
    expect(checkAt).toBeGreaterThan(-1);
    expect(checkAt).toBeLessThan(promptAt);
    expect(promptAt).toBeLessThan(deleteAt);
    expect(monitoring.indexOf("check.canDelete !== true")).toBeGreaterThan(checkAt);
    expect(monitoring.indexOf("check.canDelete !== true")).toBeLessThan(promptAt);
    const reviews = read("public/assets/js/admin-recruitment-review-queue.js");
    expect(reviews).toContain("buildReviewGuide");
    const canonical = read("public/assets/js/admin-recruitment-page-lifecycle.js");
    expect(canonical).toContain("buildCanonicalGuide");
    const versions = read("public/assets/js/admin-recruitment-updates.js");
    expect(versions).toContain("buildHistoryGuide");
    const activity = read("public/assets/js/admin-activity.js");
    expect(activity).toContain('kind: "audit"');
    const pages = read("public/assets/js/admin-standalone-pages.js");
    expect(pages).toContain("typedConfirm");
    expect(pages).toContain("buildStandaloneGuide");
    const media = read("public/assets/js/admin-media.js");
    expect(media).toContain("buildMediaGuide");
    expect(media).toContain("Delete this media file? This cannot be undone.");
    const drafts = read("public/assets/js/admin-generator-drafts.js");
    expect(drafts).toContain('method: "DELETE"');
    expect(drafts).toContain("if (!draftCanDelete(row, isPublished))");
  });
});
