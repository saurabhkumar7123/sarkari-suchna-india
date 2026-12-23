"use strict";

/**
 * Controller: Manual Publish (POST /api/admin/pages â†’ generatePage) for
 * Existing Recruitment + Update drafts. DB / filesystem / services mocked.
 */

jest.mock("../server/config/db", () => ({ getConnection: jest.fn(), query: jest.fn() }));
jest.mock("../server/repositories/page.repository", () => ({
  findActiveIdBySlug: jest.fn(),
  findPublicRowBySlug: jest.fn(),
  getUniqueSlug: jest.fn(async (s) => s),
  updatePageBySlug: jest.fn(async () => ({ affectedRows: 1 })),
  selectIdBySlug: jest.fn(),
  insertPage: jest.fn(async () => 501)
}));
jest.mock("../generator/pipeline/generatePage", () => ({
  createSlug: jest.fn((t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-")),
  buildJobHtml: jest.fn(async ({ text }) => `<html>${text}</html>`),
  writeJobHtmlFile: jest.fn(async () => {}),
  stageJobHtmlFile: jest.fn(async (slug) => ({ slug, tempPath: `.${slug}.tmp`, finalPath: `${slug}.html`, sha256: "0".repeat(64) })),
  commitStagedJobHtmlFile: jest.fn(async () => {}),
  discardStagedJobHtmlFile: jest.fn(async () => {}),
  removeOldJobFile: jest.fn(async () => {})
}));
jest.mock("../server/services/cache.services", () => ({ invalidatePageCaches: jest.fn(async () => {}) }));
jest.mock("../server/lib/sitemapGenerator", () => ({ writeSitemapFile: jest.fn(async () => {}) }));
jest.mock("../server/lib/generatorActivity", () => ({
  logGeneratorActivity: jest.fn(async () => {}),
  formatPageTarget: jest.fn((s) => s)
}));
jest.mock("../server/lib/relatedJobsEmbed", () => ({ embedRelatedJobsInJobHtml: jest.fn((h) => h) }));
jest.mock("../server/services/relatedPages.service", () => ({ getRelatedPagesForSlug: jest.fn(async () => []) }));
jest.mock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../server/config/recruitmentLifecycle", () => ({
  isRecruitmentEditorialAttachmentEnabled: jest.fn(() => false)
}));
jest.mock("../server/services/generatorDraft.service", () => {
  const getDraftById = jest.fn();
  return {
    getDraftById,
    lockDraftForUpdate: jest.fn(async (_conn, id) => getDraftById(id)),
    markDraftPublishedInTransaction: jest.fn(async () => true)
  };
});
jest.mock("../server/services/recruitmentPageLink.service", () => ({
  resolveCanonicalPublicPage: jest.fn(),
  findTrashedRecruitmentPages: jest.fn(async () => []),
  linkPage: jest.fn()
}));
// Unbound pages here are legacy standalone pages without recruitment history.
jest.mock("../server/services/pageOwnership.service", () => {
  const legacy = (row) => ({ pageId: Number(row.id), slug: row.slug, classification: "legacy_unclassified", managedIn: "standalone", standaloneMutable: true, formerRecruitmentIds: [] });
  return {
    ...jest.requireActual("../server/services/pageOwnership.service"),
    classifyPageRow: jest.fn(async (row) => legacy(row)),
    // The Generator's direct-edit check runs under the row lock on its transaction connection.
    lockStandaloneMutable: jest.fn(async (_conn, pageId) => ({ row: { id: Number(pageId) }, ownership: legacy({ id: pageId, slug: null }) }))
  };
});
jest.mock("../server/lib/postPublishRecruitmentLink", () => ({
  runPostPublishRecruitmentLink: jest.fn(async () => ({ linked: false }))
}));
jest.mock("../server/services/recruitmentLifecycle.service", () => ({
  createHumanApprovedRecruitment: jest.fn()
}));
jest.mock("../server/lib/recruitment/lifecycleAtomicPublish", () => ({
  ...jest.requireActual("../server/lib/recruitment/lifecycleAtomicPublish"),
  finalizeLifecyclePublish: jest.fn(async () => ({ ok: true, draft: { skipped: false } }))
}));
jest.mock("../server/services/recruitmentEvent.service", () => ({
  getRecruitmentEvent: jest.fn(),
  listRecruitmentEvents: jest.fn()
}));
jest.mock("../server/services/recruitmentReview.service", () => ({
  listReviewItemsForDraft: jest.fn(async () => []),
  listReviewItemsForPage: jest.fn(async () => []),
  listRejectedReviewEvidence: jest.fn(async () => [])
}));
jest.mock("../server/services/smallBox.service", () => ({
  parseSmallBoxSlot: jest.fn(() => ({ ok: true, value: null })),
  assignSmallBoxSlot: jest.fn(async () => {})
}));
jest.mock("../server/services/recruitmentPublishTransaction.service", () => require("./helpers/publishTransactionFake").create());

const pageRepository = require("../server/repositories/page.repository");
const publishTransaction = require("../server/services/recruitmentPublishTransaction.service");
const db = require("../server/config/db");
const generatorDraftService = require("../server/services/generatorDraft.service");
const recruitmentPageLinkService = require("../server/services/recruitmentPageLink.service");
const recruitmentEventService = require("../server/services/recruitmentEvent.service");
const recruitmentLifecycleService = require("../server/services/recruitmentLifecycle.service");
const { finalizeLifecyclePublish } = require("../server/lib/recruitment/lifecycleAtomicPublish");
const { generatePage } = require("../server/controllers/admin/generator.controller");
const {
  resolveCombinedPreviewText
} = require("../server/lib/recruitment/preparationPipeline/updateMergeContext");
const { getAutomationFlags, isAutoPublishBlocked } = require("../server/config/automationFlags");

const SLUG = "uppsc-engineering-2026";
const EXISTING = `[Section: Short Information]
Existing recruitment body â€” 609 posts.

[Section: Vacancy Details]
Assistant Engineer (Civil): 400

[Section: Important Links]
Official Website: https://uppsc.up.nic.in/`;
// An Admit Card update carries its (mandatory) Admit Card date row.
const UPDATE_ONLY = `[Section: Admit Card Details]
Admit card released for Mains (update 473).
Download: https://uppsc.up.nic.in/admit.pdf

[Section: Important Dates]
Admit Card : 20/11/2026`;
const PAGE_ROW = {
  id: 14,
  slug: SLUG,
  status: "latest job",
  recruitment_id: 14,
  raw_text: EXISTING,
  post_name: "Assistant Engineer",
  total_posts: "609",
  advertisement_no: "A-3/E-1/2026",
  category: "UP",
  qualification: null,
  state: null,
  department: "uppsc"
};

let conn;
function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => {
    res.statusCode = c;
    return res;
  });
  res.json = jest.fn((b) => {
    res.body = b;
    return res;
  });
  return res;
}
function publishBody(overrides = {}) {
  return {
    title: "UPPSC Engineering Services 2026 â€” Admit Card",
    status: "admit card",
    category: "",
    post_name: "",
    total_posts: "",
    advertisement_no: "",
    content: UPDATE_ONLY,
    text: UPDATE_ONLY,
    pageUrl: SLUG,
    oldSlug: SLUG,
    id: "14",
    generatorDraftId: 32,
    recruitment_id: 14,
    recruitment_event_id: 90,
    smallBoxSlot: null,
    badges: [],
    ...overrides
  };
}
async function run(body) {
  const res = mockRes();
  await generatePage({ body, headers: { "content-type": "application/json" }, user: { username: "t" } }, res);
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  conn = {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    // Locked re-read of the bound event inside the page transaction returns the stored event row.
    query: jest.fn(async (sql, params) =>
      /FROM recruitment_events/.test(sql) ? [[await recruitmentEventService.getRecruitmentEvent(params[0])]] : [[]]
    )
  };
  db.getConnection.mockResolvedValue(conn);
  recruitmentEventService.listRecruitmentEvents.mockImplementation(async () => ({
    data: [await recruitmentEventService.getRecruitmentEvent(90)]
  }));
  pageRepository.findActiveIdBySlug.mockImplementation(async (s) => (s === SLUG ? { id: 14 } : null));
  pageRepository.findPublicRowBySlug.mockImplementation(async (s) => (s === SLUG ? { ...PAGE_ROW } : null));
  pageRepository.selectIdBySlug.mockResolvedValue(14);
  generatorDraftService.getDraftById.mockResolvedValue({
    id: 32,
    status: "draft",
    recruitment_id: 14,
    recruitment_event_id: 90,
    payload: { data: UPDATE_ONLY, updateId: 473 }
  });
  recruitmentPageLinkService.resolveCanonicalPublicPage.mockResolvedValue({
    status: "unique",
    page: { id: 14, slug: SLUG, recruitment_id: 14 },
    pages: [{ id: 14, slug: SLUG }]
  });
  recruitmentEventService.getRecruitmentEvent.mockResolvedValue({ id: 90, recruitment_id: 14, event_type: "admit_card", status: "pending" });
});

describe("Manual Publish â€” existing Recruitment + Update", () => {
  test("Draft 32 / Update 473 / Recruitment 14 â†’ same canonical page with existing + update content", async () => {
    const res = await run(publishBody());
    expect(res.statusCode).toBe(200);
    expect(pageRepository.insertPage).not.toHaveBeenCalled();
    expect(pageRepository.updatePageBySlug).toHaveBeenCalledTimes(1);
    const saved = pageRepository.updatePageBySlug.mock.calls[0][0];
    expect(saved.slug).toBe(SLUG);
    expect(saved.text).toMatch(/Existing recruitment body/);
    expect(saved.text).toMatch(/Assistant Engineer \(Civil\): 400/);
    expect(saved.text).toMatch(/Official Website/);
    expect(saved.text).toMatch(/Admit card released for Mains \(update 473\)/);
    expect(saved.finalHTML).toMatch(/Existing recruitment body/);
    expect(saved.finalHTML).toMatch(/update 473/);
    expect(res.body.data.url).toBe(`/${SLUG}`);
    expect(res.body.data.id).toBe(14);
    expect(res.body.data.content).toBe(saved.text);
    expect(res.body.data.combinedPublish).toMatchObject({
      applied: true,
      recruitmentId: 14,
      pageId: 14,
      slug: SLUG
    });
    // A stage never adds its own section to the canonical page.
    expect(res.body.data.combinedPublish.added).not.toContain("Admit Card Details");
    expect(res.body.data.combinedPublish.added).toContain("Important Instructions");
  });

  test("published content equals the Combined Preview merge", async () => {
    await run(publishBody());
    const saved = pageRepository.updatePageBySlug.mock.calls[0][0];
    expect(saved.text).toBe(resolveCombinedPreviewText(EXISTING, UPDATE_ONLY, { mergeAlreadyApplied: false }));
  });

  test("existing page metadata kept when the draft leaves it blank", async () => {
    await run(publishBody());
    const saved = pageRepository.updatePageBySlug.mock.calls[0][0];
    expect(saved.postName).toBe("Assistant Engineer");
    expect(saved.totalPosts).toBe("609");
    expect(saved.advertisementNo).toBe("A-3/E-1/2026");
    expect(saved.category).toBe("UP");
    expect(saved.department).toBe("uppsc");
  });

  test("lifecycle finalize targets the existing Recruitment/page/draft; no Recruitment created", async () => {
    await run(publishBody({ confirmRecruitmentIdentity: true }));
    expect(finalizeLifecyclePublish).toHaveBeenCalledWith(
      expect.objectContaining({
        savedPageId: 14,
        publishedSlug: SLUG,
        generatorDraftId: 32,
        recruitmentId: 14,
        recruitmentEventId: 90,
        eventType: "admit_card"
      })
    );
    expect(recruitmentLifecycleService.createHumanApprovedRecruitment).not.toHaveBeenCalled();
  });

  test("recruitment resolved from draft when body omits recruitment_id (attachment flag off)", async () => {
    const res = await run(publishBody({ recruitment_id: undefined, recruitment_event_id: undefined }));
    expect(res.statusCode).toBe(200);
    const saved = pageRepository.updatePageBySlug.mock.calls[0][0];
    expect(saved.text).toMatch(/Existing recruitment body/);
    expect(saved.text).toMatch(/update 473/);
  });

  test("duplicate page prevention: bound draft without oldSlug is refused, nothing written", async () => {
    const res = await run(publishBody({ oldSlug: "", id: "", pageUrl: "uppsc-admit-card-2026" }));
    expect(res.statusCode).toBe(409);
    expect(["update_requires_old_slug", "create_blocked_existing_page"]).toContain(res.body.code);
    expect(pageRepository.insertPage).not.toHaveBeenCalled();
    expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  });

  test("ownership: page owned by a different Recruitment is refused", async () => {
    pageRepository.findPublicRowBySlug.mockResolvedValue({ ...PAGE_ROW, recruitment_id: 99 });
    recruitmentPageLinkService.resolveCanonicalPublicPage.mockResolvedValue({
      status: "none",
      page: null,
      pages: []
    });
    recruitmentEventService.getRecruitmentEvent.mockResolvedValue({ id: 90, recruitment_id: 14, event_type: "notification", status: "pending" });
    const res = await run(publishBody());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("page_owned_by_other_recruitment");
    expect(conn.rollback).toHaveBeenCalled();
    expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  });
});

describe("Manual Publish â€” unchanged paths", () => {
  test("new Recruitment (no canonical page yet) creates the page from editor text as before", async () => {
    recruitmentPageLinkService.resolveCanonicalPublicPage.mockResolvedValue({ status: "none", page: null, pages: [] });
    recruitmentEventService.getRecruitmentEvent.mockResolvedValue({ id: 90, recruitment_id: 14, event_type: "notification", status: "pending" });
    const res = await run(publishBody({ oldSlug: "", id: "", pageUrl: "uppsc-new-2026", status: "latest job", content: EXISTING, text: EXISTING }));
    expect(res.statusCode).toBe(200);
    // First notification: no previous content to snapshot; the stage + page linkage commit with the page.
    expect(publishTransaction.snapshotPageBeforeUpdate).not.toHaveBeenCalled();
    expect(publishTransaction.applyLifecycleInTransaction).toHaveBeenCalledWith(
      conn,
      expect.objectContaining({ recruitmentId: 14, recruitmentEventId: 90, pageId: 501, previousLinkage: { recruitmentId: null, recruitmentEventId: null } })
    );
    expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
    expect(pageRepository.insertPage).toHaveBeenCalledTimes(1);
    expect(pageRepository.insertPage.mock.calls[0][0].text).toBe(EXISTING);
    expect(res.body.data.combinedPublish).toEqual({ applied: false, reason: "create_mode" });
  });

  test("update-only draft (no Recruitment) publishes editor text as before", async () => {
    generatorDraftService.getDraftById.mockResolvedValue({
      id: 40,
      status: "draft",
      recruitment_id: null,
      recruitment_event_id: null,
      payload: { data: UPDATE_ONLY }
    });
    const res = await run(
      publishBody({
        generatorDraftId: 40,
        recruitment_id: undefined,
        recruitment_event_id: undefined,
        status: "latest job",
        oldSlug: "",
        id: "",
        pageUrl: "standalone-update"
      })
    );
    expect(res.statusCode).toBe(200);
    expect(pageRepository.insertPage.mock.calls[0][0].text).toBe(UPDATE_ONLY);
    expect(res.body.data.combinedPublish.applied).toBe(false);
  });

  test("plain page edit (no draft) of a non-recruitment page keeps full-page editing â€” no merge", async () => {
    const edited = `[Section: Short Information]\nAdmin rewrote the whole page intentionally.`;
    pageRepository.findPublicRowBySlug.mockImplementation(async (s) => (s === SLUG ? { ...PAGE_ROW, recruitment_id: null } : null));
    const res = await run(
      publishBody({ generatorDraftId: undefined, recruitment_id: undefined, recruitment_event_id: undefined, status: "latest job", content: edited, text: edited })
    );
    expect(res.statusCode).toBe(200);
    expect(pageRepository.updatePageBySlug.mock.calls[0][0].text).toBe(edited);
    expect(res.body.data.combinedPublish).toEqual({ applied: false, reason: "no_draft" });
    expect(publishTransaction.applyLifecycleInTransaction).not.toHaveBeenCalled();
  });

  test("direct edit (no draft) of the recruitment's page is refused, nothing written", async () => {
    const edited = `[Section: Short Information]\nAdmin rewrote the whole page intentionally.`;
    const res = await run(publishBody({ generatorDraftId: undefined, recruitment_id: undefined, recruitment_event_id: undefined, content: edited, text: edited }));
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("recruitment_page_direct_edit_blocked");
    expect(res.body.recruitmentDetailHref).toBe("/admin/recruitments?recruitment_id=14");
    expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  });

  test("already-published draft is refused (no second publish)", async () => {
    generatorDraftService.getDraftById.mockResolvedValue({ id: 32, status: "published", recruitment_id: 14, payload: {} });
    const res = await run(publishBody());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_already_published");
    expect(pageRepository.updatePageBySlug).not.toHaveBeenCalled();
  });
});

describe("Manual Publish stays manual", () => {
  test("Auto-Publish remains disabled/locked", () => {
    const flags = getAutomationFlags();
    expect(flags.AUTO_PUBLISH_ENABLED).toBe(false);
    expect(isAutoPublishBlocked()).toBe(true);
  });

  test("Generator publish requires the human confirm step and labels combined content", () => {
    const js = require("fs").readFileSync(
      require("path").join(__dirname, "../public/assets/js/generator.js"),
      "utf8"
    );
    expect(js).toMatch(/const confirmed = await confirmManualPublishSummary\(payload\);\s*if \(!confirmed\) return;/);
    expect(js).toMatch(/This is Manual Publish\. Auto Publish is disabled\./);
    expect(js).toMatch(/existing page sections are kept \+ this update is added/);
    expect(js).toMatch(/fillBlankFieldsFromExistingPage\(row\.existingPageMeta\)/);
  });
});
