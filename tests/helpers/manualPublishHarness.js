"use strict";

/**
 * Loads generatePage with every side-effecting dependency mocked (no MySQL, no files, no network).
 * `stopBeforeCommit()` makes the last pre-COMMIT step fail so valid-path tests never commit.
 */

const { htmlSha256 } = jest.requireActual("../../generator/pipeline/generatePage");

const BODY_TEXT =
  "[Section: Short Information]\nStaff Selection Commission has released a recruitment notification.\n\n[Section: Important Dates]\nLast Date to Apply : 30.11.2026";

const MOCKED = [
  "../../server/config/db",
  "../../server/repositories/page.repository",
  "../../generator/pipeline/generatePage",
  "../../server/services/cache.services",
  "../../server/lib/sitemapGenerator",
  "../../server/lib/generatorActivity",
  "../../server/lib/relatedJobsEmbed",
  "../../server/services/relatedPages.service",
  "../../server/utils/logger",
  "../../server/config/recruitmentLifecycle",
  "../../server/services/generatorDraft.service",
  "../../server/services/recruitmentPageLink.service",
  "../../server/lib/postPublishRecruitmentLink",
  "../../server/services/recruitmentLifecycle.service",
  "../../server/services/recruitmentEvent.service",
  "../../server/services/smallBox.service",
  "../../server/lib/recruitment/lifecycleAtomicPublish",
  "../../server/services/recruitmentPublishTransaction.service",
  "../../server/services/pageOwnership.service",
  "../../server/services/recruitmentReview.service"
];

/** Remove the harness mocks (jest.doMock registrations survive resetModules). */
function unloadManualPublish() {
  for (const p of MOCKED) jest.dontMock(p);
  jest.resetModules();
}

function loadManualPublish({ editorialAttachment = false } = {}) {
  jest.resetModules();
  const events = new Map();
  const m = {
    db: { getConnection: jest.fn(), query: jest.fn() },
    pageRepository: {
      findActiveIdBySlug: jest.fn(async () => null),
      findPublicRowBySlug: jest.fn(async () => null),
      getUniqueSlug: jest.fn(async (s) => s),
      updatePageBySlug: jest.fn(async () => ({ affectedRows: 1 })),
      selectIdBySlug: jest.fn(async () => 600),
      insertPage: jest.fn(async () => 501)
    },
    pipeline: {
      createSlug: jest.fn((t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-")),
      buildJobHtml: jest.fn(async ({ text }) => `<html>${text}</html>`),
      writeJobHtmlFile: jest.fn(async () => {}),
      stageJobHtmlFile: jest.fn(async (slug, html) => ({ slug, tempPath: `.${slug}.tmp`, finalPath: `${slug}.html`, sha256: htmlSha256(html) })),
      commitStagedJobHtmlFile: jest.fn(async () => {}),
      discardStagedJobHtmlFile: jest.fn(async () => {}),
      removeOldJobFile: jest.fn(async () => {})
    },
    drafts: {
      getDraftById: jest.fn(),
      lockDraftForUpdate: jest.fn(),
      markDraftPublishedInTransaction: jest.fn(async () => true)
    },
    pageLink: {
      resolveCanonicalPublicPage: jest.fn(async () => ({ status: "none", page: null, pages: [] })),
      findTrashedRecruitmentPages: jest.fn(async () => []),
      linkPage: jest.fn(async () => ({}))
    },
    postLink: { runPostPublishRecruitmentLink: jest.fn(async () => ({ linked: false })) },
    lifecycle: { createHumanApprovedRecruitment: jest.fn() },
    events: {
      store: events,
      getRecruitmentEvent: jest.fn(async (id) => {
        if (!events.has(Number(id))) throw Object.assign(new Error("Recruitment event not found"), { statusCode: 404 });
        return { ...events.get(Number(id)) };
      }),
      listRecruitmentEvents: jest.fn(async ({ recruitment_id }) => ({
        data: [...events.values()].filter((e) => Number(e.recruitment_id) === Number(recruitment_id)).map((e) => ({ ...e }))
      }))
    },
    finalize: jest.fn(async () => ({ ok: true, draft: { skipped: false } })),
    // In-transaction recruitment steps (workspace, snapshot, lifecycle); defaults = a recruitment-bound
    // draft is the draft of its own open (delta) update workspace, any other draft has none.
    publishTx: {
      evaluateWorkspaceForPublish: jest.fn(async ({ draftId, recruitmentId, recruitmentEventId } = {}) =>
        recruitmentId != null
          ? { ok: true, workspace: { id: 5, mode: "delta", status: "editing", open: true, draftId, recruitmentId, recruitmentEventId }, storeReady: true }
          : { ok: true, workspace: null, storeReady: true }
      ),
      lockWorkspaceForPublish: jest.fn(async (_conn, { workspace } = {}) => ({ workspace: workspace || null })),
      snapshotPageBeforeUpdate: jest.fn(async (_conn, { previousRow }) =>
        previousRow ? { skipped: false, versionId: 900, versionNo: 1 } : { skipped: true, reason: "no_previous_page" }
      ),
      applyLifecycleInTransaction: jest.fn(async (_conn, { recruitmentId, recruitmentEventId }) => ({
        applied: Boolean(recruitmentId && recruitmentEventId),
        eventActivated: true,
        supersededEventIds: [],
        linkage: null,
        lifecycleState: null,
        workspacePublished: false
      }))
    },
    activity: { logGeneratorActivity: jest.fn(async () => {}), formatPageTarget: jest.fn((s) => s) },
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
  };
  m.drafts.lockDraftForUpdate.mockImplementation(async (_conn, id) => m.drafts.getDraftById(id));

  jest.doMock("../../server/config/db", () => m.db);
  jest.doMock("../../server/repositories/page.repository", () => m.pageRepository);
  jest.doMock("../../generator/pipeline/generatePage", () => m.pipeline);
  jest.doMock("../../server/services/cache.services", () => ({ invalidatePageCaches: jest.fn(async () => {}) }));
  jest.doMock("../../server/lib/sitemapGenerator", () => ({ writeSitemapFile: jest.fn(async () => {}) }));
  jest.doMock("../../server/lib/generatorActivity", () => m.activity);
  jest.doMock("../../server/lib/relatedJobsEmbed", () => ({ embedRelatedJobsInJobHtml: jest.fn((h) => h) }));
  jest.doMock("../../server/services/relatedPages.service", () => ({ getRelatedPagesForSlug: jest.fn(async () => []) }));
  jest.doMock("../../server/utils/logger", () => m.logger);
  jest.doMock("../../server/config/recruitmentLifecycle", () => ({ isRecruitmentEditorialAttachmentEnabled: () => editorialAttachment }));
  jest.doMock("../../server/services/generatorDraft.service", () => m.drafts);
  jest.doMock("../../server/services/recruitmentPageLink.service", () => m.pageLink);
  jest.doMock("../../server/lib/postPublishRecruitmentLink", () => m.postLink);
  jest.doMock("../../server/services/recruitmentLifecycle.service", () => m.lifecycle);
  jest.doMock("../../server/services/recruitmentEvent.service", () => m.events);
  jest.doMock("../../server/services/smallBox.service", () => ({
    parseSmallBoxSlot: jest.fn(() => ({ ok: true, value: null })),
    assignSmallBoxSlot: jest.fn(async () => {})
  }));
  jest.doMock("../../server/lib/recruitment/lifecycleAtomicPublish", () => ({
    ...jest.requireActual("../../server/lib/recruitment/lifecycleAtomicPublish"),
    finalizeLifecyclePublish: m.finalize
  }));
  jest.doMock("../../server/services/recruitmentPublishTransaction.service", () => m.publishTx);
  // Unbound pages default to a legacy page without recruitment history (standalone edits allowed).
  const ownershipActual = jest.requireActual("../../server/services/pageOwnership.service");
  m.ownership = {
    ...ownershipActual,
    classifyPageRow: jest.fn(async (row) => ({
      pageId: Number(row.id),
      slug: row.slug,
      classification: row.recruitment_id != null ? "recruitment" : "legacy_unclassified",
      managedIn: row.recruitment_id != null ? "recruitment" : "standalone",
      standaloneMutable: row.recruitment_id == null,
      recruitmentId: row.recruitment_id != null ? Number(row.recruitment_id) : null,
      formerRecruitmentIds: []
    }))
  };
  // The Generator classifies under the row lock on its transaction connection; this stand-in uses
  // the classifyPageRow mock above and the real refusal, and records the connection it got.
  m.ownership.lockStandaloneMutable = jest.fn(async (conn, pageId, action) => {
    const row = { id: Number(pageId), slug: null, recruitment_id: null, recruitment_event_id: null };
    const own = await m.ownership.classifyPageRow(row);
    const refusal = ownershipActual.standaloneRefusal(own, action);
    if (refusal) throw refusal;
    return { row, ownership: own };
  });
  jest.doMock("../../server/services/pageOwnership.service", () => m.ownership);
  jest.doMock("../../server/services/recruitmentReview.service", () => ({
    listReviewItemsForDraft: jest.fn(async () => []),
    listReviewItemsForPage: jest.fn(async () => []),
    listRejectedReviewEvidence: jest.fn(async () => [])
  }));

  m.conn = {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    // Locked re-read of the bound event returns the stored row.
    query: jest.fn(async (sql, params) => {
      if (/FROM recruitment_events/.test(sql)) {
        const row = events.get(Number(params[0]));
        return [[row ? { ...row } : undefined].filter(Boolean)];
      }
      return [[]];
    })
  };
  m.db.getConnection.mockResolvedValue(m.conn);

  const { generatePage } = require("../../server/controllers/admin/generator.controller");

  m.addEvent = (row) => events.set(Number(row.id), { sequence_order: 0, status: "active", ...row });
  m.stopBeforeCommit = () => m.pipeline.stageJobHtmlFile.mockRejectedValueOnce(new Error("test stop before commit"));
  m.publish = async (extra = {}, user = { username: "editor" }) => {
    const res = { statusCode: 200, body: null };
    res.status = jest.fn((c) => ((res.statusCode = c), res));
    res.json = jest.fn((b) => ((res.body = b), res));
    await generatePage(
      {
        body: {
          title: "SSC CHSL 2026 Notification",
          status: "latest job",
          category: "",
          post_name: "",
          total_posts: "",
          advertisement_no: "",
          content: BODY_TEXT,
          text: BODY_TEXT,
          pageUrl: "ssc-chsl-2026",
          smallBoxSlot: null,
          badges: [],
          ...extra
        },
        headers: { "content-type": "application/json" },
        user,
        id: "req-1",
        ip: "127.0.0.1"
      },
      res
    );
    return res;
  };
  m.expectNoSideEffects = () => {
    expect(m.pageRepository.insertPage).not.toHaveBeenCalled();
    expect(m.pageRepository.updatePageBySlug).not.toHaveBeenCalled();
    expect(m.pipeline.stageJobHtmlFile).not.toHaveBeenCalled();
    expect(m.pipeline.commitStagedJobHtmlFile).not.toHaveBeenCalled();
    expect(m.drafts.markDraftPublishedInTransaction).not.toHaveBeenCalled();
    expect(m.pageLink.linkPage).not.toHaveBeenCalled();
    expect(m.postLink.runPostPublishRecruitmentLink).not.toHaveBeenCalled();
    expect(m.lifecycle.createHumanApprovedRecruitment).not.toHaveBeenCalled();
    expect(m.finalize).not.toHaveBeenCalled();
    expect(m.publishTx.snapshotPageBeforeUpdate).not.toHaveBeenCalled();
    expect(m.publishTx.applyLifecycleInTransaction).not.toHaveBeenCalled();
    expect(m.conn.commit).not.toHaveBeenCalled();
  };
  return m;
}

function plainDraft(extra = {}) {
  return {
    id: 77,
    status: "draft",
    recruitment_id: null,
    recruitment_event_id: null,
    payload: { title: "Manual", data: BODY_TEXT },
    ...extra
  };
}

module.exports = { loadManualPublish, unloadManualPublish, plainDraft, BODY_TEXT };
