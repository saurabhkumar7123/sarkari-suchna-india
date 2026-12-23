"use strict";

/**
 * Manual Publish (generatePage) refuses a Template Builder draft whose required fields or
 * recruitment association are unresolved — before any database transaction starts.
 * Drafts without template state keep the existing path. DB / services mocked.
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
  createSlug: jest.fn((t) =>
    String(t)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
  ),
  buildJobHtml: jest.fn(async ({ text }) => `<html>${text}</html>`),
  writeJobHtmlFile: jest.fn(async () => {}),
  stageJobHtmlFile: jest.fn(async (slug) => ({ slug, tempPath: `.${slug}.tmp`, finalPath: `${slug}.html`, sha256: "0".repeat(64) })),
  commitStagedJobHtmlFile: jest.fn(async () => {}),
  discardStagedJobHtmlFile: jest.fn(async () => {}),
  removeOldJobFile: jest.fn(async () => {})
}));
jest.mock("../server/services/cache.services", () => ({
  invalidatePageCaches: jest.fn(async () => {})
}));
jest.mock("../server/lib/sitemapGenerator", () => ({ writeSitemapFile: jest.fn(async () => {}) }));
jest.mock("../server/lib/generatorActivity", () => ({
  logGeneratorActivity: jest.fn(async () => {}),
  formatPageTarget: jest.fn((s) => s)
}));
jest.mock("../server/lib/relatedJobsEmbed", () => ({
  embedRelatedJobsInJobHtml: jest.fn((h) => h)
}));
jest.mock("../server/services/relatedPages.service", () => ({
  getRelatedPagesForSlug: jest.fn(async () => [])
}));
jest.mock("../server/utils/logger", () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}));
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
  resolveCanonicalPublicPage: jest.fn(async () => ({ status: "none", pages: [] })),
  linkPage: jest.fn()
}));
jest.mock("../server/lib/postPublishRecruitmentLink", () => ({
  runPostPublishRecruitmentLink: jest.fn(async () => ({ linked: false }))
}));
jest.mock("../server/services/recruitmentLifecycle.service", () => ({
  createHumanApprovedRecruitment: jest.fn()
}));
jest.mock("../server/services/recruitmentEvent.service", () => ({
  getRecruitmentEvent: jest.fn()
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

const db = require("../server/config/db");
const generatorDraftService = require("../server/services/generatorDraft.service");
const { generatePage } = require("../server/controllers/admin/generator.controller");

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => ((res.statusCode = c), res));
  res.json = jest.fn((b) => ((res.body = b), res));
  return res;
}

const BODY =
  "[Section: Short Information]\nStaff Selection Commission has released a recruitment notification.\n\n[Section: Important Dates]\nLast Date to Apply : 30.11.2026";

function body(extra = {}) {
  return {
    title: "SSC CHSL 2026 Notification",
    status: "latest job",
    category: "",
    post_name: "",
    total_posts: "",
    advertisement_no: "",
    content: BODY,
    text: BODY,
    pageUrl: "ssc-chsl-2026",
    smallBoxSlot: null,
    badges: [],
    generatorDraftId: 77,
    ...extra
  };
}

function draft(te, extra = {}) {
  return {
    id: 77,
    status: "draft",
    recruitment_id: null,
    payload: { title: "SSC CHSL 2026", data: BODY, templateExtraction: te },
    ...extra
  };
}

const rules = [
  {
    key: "application_last_date",
    label: "Last date",
    requirement: "required",
    requiredGroup: null,
    enabled: true
  }
];
const REVIEW_ACTION = { verified: "verify", manually_corrected: "set", exception: "exception" };
const te = (state, extra = {}) => ({
  rules,
  fields: [
    {
      key: "application_last_date",
      label: "Last date",
      type: "date",
      requirement: "required",
      requiredGroup: null,
      enabled: true,
      state,
      value: "30.11.2026",
      page: 1,
      evidence: "x",
      typeErrors: [],
      correction: REVIEW_ACTION[state]
        ? { action: REVIEW_ACTION[state], by: "reviewer", at: "2026-10-18T05:00:00.000Z" }
        : null
    }
  ],
  classification: { family: "NEW_RECRUITMENT" },
  matching: { status: "new_recruitment", blocksPublication: false },
  extraction: { reliable: true },
  ...extra
});

async function run(b) {
  const res = mockRes();
  await generatePage(
    { body: b, headers: { "content-type": "application/json" }, user: { username: "t" } },
    res
  );
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  db.getConnection.mockResolvedValue({
    beginTransaction: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
    release: jest.fn(),
    query: jest.fn(async () => [[]])
  });
});

test("unresolved required field → 409 before any transaction", async () => {
  generatorDraftService.getDraftById.mockResolvedValue(draft(te("extracted")));
  const res = await run(body());
  expect(res.statusCode).toBe(409);
  expect(res.body.code).toBe("template_validation_blocks_publish");
  expect(res.body.blocks.map((b) => b.code)).toContain("REQUIRED_FIELD_UNRESOLVED");
  expect(db.getConnection).not.toHaveBeenCalled();
});

test("stage update without a bound recruitment → 409 even if the request names one", async () => {
  generatorDraftService.getDraftById.mockResolvedValue(
    draft(
      te("verified", {
        classification: { family: "ADMIT_CARD" },
        matching: { status: "unresolved", blocksPublication: true, message: "uncertain" }
      })
    )
  );
  const res = await run(body({ recruitment_id: 41 }));
  expect(res.statusCode).toBe(409);
  expect(res.body.blocks.map((b) => b.code)).toContain("RECRUITMENT_MATCH_UNRESOLVED");
  expect(db.getConnection).not.toHaveBeenCalled();
});

test("resolved template draft passes the template gate (publishing stays a human request)", async () => {
  generatorDraftService.getDraftById.mockResolvedValue(draft(te("verified")));
  const res = await run(body());
  expect(res.body && res.body.code).not.toBe("template_validation_blocks_publish");
  expect(db.getConnection).toHaveBeenCalled();
});

test("drafts without template state are not affected", async () => {
  generatorDraftService.getDraftById.mockResolvedValue({
    id: 77,
    status: "draft",
    recruitment_id: null,
    payload: { title: "Manual", data: BODY }
  });
  const res = await run(body());
  expect(res.body && res.body.code).not.toBe("template_validation_blocks_publish");
  expect(db.getConnection).toHaveBeenCalled();
});
