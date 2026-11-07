"use strict";

jest.mock("../server/repositories/recruitmentPageLink.repository", () => ({
  linkageColumnsExist: jest.fn().mockResolvedValue(true),
  findPageLinkageById: jest.fn(),
  findPageLinkageByIdForUpdate: jest.fn(),
  findOtherRecruitmentPagesForUpdate: jest.fn(),
  listAllPagesByRecruitmentId: jest.fn(),
  findPageLinkageBySlug: jest.fn(),
  setPageLinkage: jest.fn(),
  listPageLinkagesByRecruitmentId: jest.fn(),
  listPageLinkagesByRecruitmentEventId: jest.fn()
}));

jest.mock("../server/repositories/recruitment.repository", () => ({
  getRecruitmentById: jest.fn()
}));

jest.mock("../server/repositories/recruitmentEvent.repository", () => ({
  getRecruitmentEventById: jest.fn()
}));

jest.mock("../server/repositories/recruitmentUpdateWorkspace.repository", () => ({
  tableExists: jest.fn(async () => false),
  findOpenByRecruitmentId: jest.fn(async () => null)
}));

// Linkage changes commit with an audit row in one transaction (in-memory fake DB; no MySQL).
jest.mock("../server/config/db", () => require("./helpers/associationAuditDbFake").db);
jest.mock("../server/lib/enterprise/base/schemaGuard", () => require("./helpers/associationAuditDbFake").schemaGuard);
const auditDb = require("./helpers/associationAuditDbFake");
const TX_CONN = expect.objectContaining({ commit: expect.any(Function), query: expect.any(Function) });

const recruitmentRepository = require("../server/repositories/recruitment.repository");
const recruitmentEventRepository = require("../server/repositories/recruitmentEvent.repository");
const recruitmentPageLinkRepository = require("../server/repositories/recruitmentPageLink.repository");
const recruitmentPageLinkService = require("../server/services/recruitmentPageLink.service");

const samplePage = {
  id: 42,
  slug: "ssc-cgl-2026",
  recruitment_id: null,
  recruitment_event_id: null
};

const linkedPage = {
  id: 42,
  slug: "ssc-cgl-2026",
  recruitment_id: 10,
  recruitment_event_id: 5
};

describe("recruitmentPageLink.service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    auditDb.reset();
    recruitmentPageLinkRepository.findPageLinkageByIdForUpdate.mockResolvedValue(samplePage);
    recruitmentRepository.getRecruitmentById.mockResolvedValue({ id: 10, slug: "ssc-cgl-2026" });
    recruitmentEventRepository.getRecruitmentEventById.mockResolvedValue({
      id: 5,
      recruitment_id: 10,
      event_type: "notification"
    });
    recruitmentPageLinkRepository.findPageLinkageBySlug.mockResolvedValue(samplePage);
    recruitmentPageLinkRepository.findPageLinkageById.mockResolvedValue(samplePage);
    recruitmentPageLinkRepository.findOtherRecruitmentPagesForUpdate.mockResolvedValue([]);
  });

  test("linkPage refuses a second page for a recruitment that already has one (also when it is in Trash)", async () => {
    recruitmentPageLinkRepository.findOtherRecruitmentPagesForUpdate.mockResolvedValue([{ id: 7, slug: "ssc-cgl-2026-old", deleted: 1 }]);
    await expect(
      recruitmentPageLinkService.linkPage({ page_id: 42, recruitment_id: 10 }, { actor: "admin", workflow: "test" })
    ).rejects.toMatchObject({ statusCode: 409, code: "recruitment_has_canonical_page" });
    expect(recruitmentPageLinkRepository.findOtherRecruitmentPagesForUpdate).toHaveBeenCalledWith(TX_CONN, 10, 42);
    expect(recruitmentPageLinkRepository.setPageLinkage).not.toHaveBeenCalled();
  });

  test("findTrashedRecruitmentPages lists only the recruitment's pages in Trash", async () => {
    recruitmentPageLinkRepository.listAllPagesByRecruitmentId.mockResolvedValue([
      { id: 1, slug: "live", deleted: 0 },
      { id: 2, slug: "offline", deleted: 1 }
    ]);
    await expect(recruitmentPageLinkService.findTrashedRecruitmentPages(10)).resolves.toEqual([{ id: 2, slug: "offline" }]);
  });

  test("linkPage links a page to recruitment and event", async () => {
    recruitmentPageLinkRepository.setPageLinkage.mockResolvedValue(linkedPage);

    const row = await recruitmentPageLinkService.linkPage({
      slug: "ssc-cgl-2026",
      recruitment_id: 10,
      recruitment_event_id: 5
    });

    expect(recruitmentRepository.getRecruitmentById).toHaveBeenCalledWith(10);
    expect(recruitmentEventRepository.getRecruitmentEventById).toHaveBeenCalledWith(5);
    expect(recruitmentPageLinkRepository.setPageLinkage).toHaveBeenCalledWith(
      42,
      {
        recruitment_id: 10,
        recruitment_event_id: 5
      },
      TX_CONN
    );
    expect(row).toEqual(linkedPage);
    expect(auditDb.state.audits).toEqual([
      expect.objectContaining({ action: "page.recruitment.link", entity_type: "page", entity_id: 42 })
    ]);
  });

  test("linkPage links a page to recruitment only", async () => {
    recruitmentPageLinkRepository.setPageLinkage.mockResolvedValue({
      ...linkedPage,
      recruitment_event_id: null
    });

    await recruitmentPageLinkService.linkPage({
      page_id: 42,
      recruitment_id: 10
    });

    expect(recruitmentEventRepository.getRecruitmentEventById).not.toHaveBeenCalled();
    expect(recruitmentPageLinkRepository.setPageLinkage).toHaveBeenCalledWith(
      42,
      {
        recruitment_id: 10,
        recruitment_event_id: null
      },
      TX_CONN
    );
  });

  test("linkPage rejects missing page reference", async () => {
    await expect(
      recruitmentPageLinkService.linkPage({ recruitment_id: 10 })
    ).rejects.toMatchObject({ statusCode: 400, message: "page_id or slug is required" });
  });

  test("linkPage rejects missing page", async () => {
    recruitmentPageLinkRepository.findPageLinkageBySlug.mockResolvedValue(null);

    await expect(
      recruitmentPageLinkService.linkPage({ slug: "missing-page", recruitment_id: 10 })
    ).rejects.toMatchObject({ statusCode: 404, message: "Page not found" });
  });

  test("linkPage rejects missing recruitment", async () => {
    recruitmentRepository.getRecruitmentById.mockResolvedValue(null);

    await expect(
      recruitmentPageLinkService.linkPage({ slug: "ssc-cgl-2026", recruitment_id: 99 })
    ).rejects.toMatchObject({ statusCode: 404, message: "Recruitment not found" });
  });

  test("linkPage rejects missing recruitment event", async () => {
    recruitmentEventRepository.getRecruitmentEventById.mockResolvedValue(null);

    await expect(
      recruitmentPageLinkService.linkPage({
        slug: "ssc-cgl-2026",
        recruitment_id: 10,
        recruitment_event_id: 99
      })
    ).rejects.toMatchObject({ statusCode: 404, message: "Recruitment event not found" });
  });

  test("linkPage rejects event not belonging to recruitment", async () => {
    recruitmentEventRepository.getRecruitmentEventById.mockResolvedValue({
      id: 5,
      recruitment_id: 11,
      event_type: "notification"
    });

    await expect(
      recruitmentPageLinkService.linkPage({
        slug: "ssc-cgl-2026",
        recruitment_id: 10,
        recruitment_event_id: 5
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "recruitment_event_id does not belong to recruitment_id"
    });
  });

  test("a page owned by another recruitment is never moved, even with a reason", async () => {
    recruitmentPageLinkRepository.findPageLinkageByIdForUpdate.mockResolvedValue(linkedPage);
    await expect(
      recruitmentPageLinkService.linkPage({ page_id: 42, recruitment_id: 11, reason: "Moving the page for the test" }, { actor: "admin", workflow: "test" })
    ).rejects.toMatchObject({ statusCode: 409, code: "page_owned_by_other_recruitment" });
    expect(recruitmentPageLinkRepository.setPageLinkage).not.toHaveBeenCalled();
  });

  test("the manual unlink / lookup workflow is removed; linkPage stays for Manual Publish", () => {
    expect(recruitmentPageLinkService.unlinkPage).toBeUndefined();
    expect(recruitmentPageLinkService.getPageLinkage).toBeUndefined();
    expect(typeof recruitmentPageLinkService.linkPage).toBe("function");
    expect(typeof recruitmentPageLinkService.resolveCanonicalPublicPage).toBe("function");
  });

  test("listLinkedPages by recruitment_id delegates to repository", async () => {
    const payload = { data: [linkedPage], pagination: { page: 1, limit: 20, total: 1 } };
    recruitmentPageLinkRepository.listPageLinkagesByRecruitmentId.mockResolvedValue(payload);

    const result = await recruitmentPageLinkService.listLinkedPages({
      recruitment_id: 10,
      page: 1,
      limit: 20
    });

    expect(recruitmentRepository.getRecruitmentById).toHaveBeenCalledWith(10);
    expect(recruitmentPageLinkRepository.listPageLinkagesByRecruitmentId).toHaveBeenCalledWith({
      recruitment_id: 10,
      page: 1,
      limit: 20
    });
    expect(result).toEqual(payload);
  });

  test("listLinkedPages by recruitment_event_id delegates to repository", async () => {
    const payload = { data: [linkedPage], pagination: { page: 1, limit: 20, total: 1 } };
    recruitmentPageLinkRepository.listPageLinkagesByRecruitmentEventId.mockResolvedValue(payload);

    const result = await recruitmentPageLinkService.listLinkedPages({
      recruitment_event_id: 5,
      page: 1,
      limit: 20
    });

    expect(recruitmentEventRepository.getRecruitmentEventById).toHaveBeenCalledWith(5);
    expect(recruitmentPageLinkRepository.listPageLinkagesByRecruitmentEventId).toHaveBeenCalledWith({
      recruitment_event_id: 5,
      page: 1,
      limit: 20
    });
    expect(result).toEqual(payload);
  });

  test("listLinkedPages rejects when both filters are provided", async () => {
    await expect(
      recruitmentPageLinkService.listLinkedPages({
        recruitment_id: 10,
        recruitment_event_id: 5
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "Provide exactly one of recruitment_id or recruitment_event_id"
    });
  });

  test("resolveCanonicalPublicPage returns unique when one page linked", async () => {
    recruitmentPageLinkRepository.listPageLinkagesByRecruitmentId.mockResolvedValue({
      data: [linkedPage],
      pagination: { page: 1, limit: 50, total: 1 }
    });

    const result = await recruitmentPageLinkService.resolveCanonicalPublicPage(10);
    expect(result.status).toBe("unique");
    expect(result.page.slug).toBe("ssc-cgl-2026");
  });

  test("resolveCanonicalPublicPage returns ambiguous when multiple pages linked", async () => {
    recruitmentPageLinkRepository.listPageLinkagesByRecruitmentId.mockResolvedValue({
      data: [
        { id: 1, slug: "page-a", recruitment_id: 10, recruitment_event_id: null },
        { id: 2, slug: "page-b", recruitment_id: 10, recruitment_event_id: null }
      ],
      pagination: { page: 1, limit: 50, total: 2 }
    });

    const result = await recruitmentPageLinkService.resolveCanonicalPublicPage(10);
    expect(result.status).toBe("ambiguous");
    expect(result.page).toBeNull();
    expect(result.pages).toHaveLength(2);
  });
});
