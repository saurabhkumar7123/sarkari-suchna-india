"use strict";

const mockConn = {
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  commit: jest.fn().mockResolvedValue(undefined),
  rollback: jest.fn().mockResolvedValue(undefined),
  release: jest.fn()
};

jest.mock("../server/config/db", () => ({
  getConnection: jest.fn().mockResolvedValue(mockConn)
}));

jest.mock("../server/repositories/page.repository", () => ({
  findActiveIdBySlug: jest.fn(),
  updateBreakingFieldsBySlug: jest.fn(),
  updateBadgesBySlug: jest.fn(),
  pagesHaveFeaturedColumns: jest.fn(),
  lockPublishedPageBySlug: jest.fn(),
  selectMaxFeaturedOrder: jest.fn(),
  updateFeaturedBySlug: jest.fn(),
  selectFeaturedPagesAdmin: jest.fn(),
  selectFeaturedSlugsAdmin: jest.fn(),
  updateFeaturedOrderBySlug: jest.fn()
}));

jest.mock("../server/services/pageOwnership.service", () => ({
  lockStandaloneMutable: jest.fn()
}));

jest.mock("../server/services/smallBox.service", () => ({
  parseSmallBoxSlot: jest.requireActual("../server/lib/smallBoxSlots").parseSmallBoxSlot,
  assignSmallBoxSlot: jest.fn().mockResolvedValue({ slot: 2, displaced: [] }),
  getSmallBoxSlotMap: jest.fn()
}));

const pageRepository = require("../server/repositories/page.repository");
const pageOwnership = require("../server/services/pageOwnership.service");
const smallBoxService = require("../server/services/smallBox.service");
const {
  updateBreakingPlacement,
  updateBadgePlacement,
  updateSmallBoxPlacement,
  updateSmallBoxSlotPlacement,
  updateFeaturedPlacement,
  reorderFeaturedPlacements
} = require("../server/services/homepagePlacement.service");

describe("homepagePlacement small box slot replace", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pageRepository.findActiveIdBySlug.mockResolvedValue({ id: 42 });
    pageOwnership.lockStandaloneMutable.mockResolvedValue({ pageId: 42 });
    smallBoxService.getSmallBoxSlotMap.mockResolvedValue([
      { slot: 2, slug: "old-page", title: "Old" }
    ]);
  });

  it("replaces the occupant of a slot with a new slug", async () => {
    const result = await updateSmallBoxSlotPlacement(2, "new-page");

    expect(result).toMatchObject({
      slot: 2,
      slug: "new-page",
      previousSlug: "old-page",
      smallBoxSlot: 2
    });
    expect(smallBoxService.assignSmallBoxSlot).toHaveBeenCalledWith({
      pageId: 42,
      slot: 2,
      conn: mockConn
    });
  });

  it("clears a slot by slot number", async () => {
    smallBoxService.assignSmallBoxSlot.mockResolvedValueOnce({ slot: null, displaced: [] });

    const result = await updateSmallBoxSlotPlacement(2, null);

    expect(result).toMatchObject({
      slot: 2,
      slug: null,
      previousSlug: "old-page",
      smallBoxSlot: null
    });
    expect(smallBoxService.assignSmallBoxSlot).toHaveBeenCalledWith({
      pageId: 42,
      slot: null,
      conn: mockConn
    });
  });

  it.each([
    ["breaking placement", () => updateBreakingPlacement("recruitment-page", { breaking: true })],
    ["badge placement", () => updateBadgePlacement("recruitment-page", ["NEW"])],
    ["small-box placement", () => updateSmallBoxPlacement("recruitment-page", 2)]
  ])("refuses recruitment-owned targets for %s", async (_label, update) => {
    const refusal = Object.assign(new Error("Recruitment-owned pages are managed in Recruitment Details"), {
      statusCode: 409,
      code: "recruitment_page_managed_in_recruitment"
    });
    pageOwnership.lockStandaloneMutable.mockRejectedValueOnce(refusal);

    await expect(update()).rejects.toMatchObject({
      statusCode: 409,
      code: "recruitment_page_managed_in_recruitment"
    });
    expect(mockConn.rollback).toHaveBeenCalled();
    expect(pageRepository.updateBreakingFieldsBySlug).not.toHaveBeenCalled();
    expect(pageRepository.updateBadgesBySlug).not.toHaveBeenCalled();
    expect(smallBoxService.assignSmallBoxSlot).not.toHaveBeenCalled();
  });
});

describe("homepagePlacement featured vacancies", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pageRepository.pagesHaveFeaturedColumns.mockResolvedValue(true);
    pageRepository.lockPublishedPageBySlug.mockResolvedValue({
      id: 9,
      slug: "recruitment-page",
      featured: 0,
      featuredOrder: 0,
      recruitmentId: 44
    });
    pageRepository.selectMaxFeaturedOrder.mockResolvedValue(2);
    pageRepository.updateFeaturedBySlug.mockResolvedValue({ affectedRows: 1 });
    pageRepository.selectFeaturedPagesAdmin.mockResolvedValue([
      { slug: "recruitment-page", featuredOrder: 3 }
    ]);
    pageRepository.selectFeaturedSlugsAdmin.mockResolvedValue(["alpha", "recruitment-page"]);
    pageRepository.updateFeaturedOrderBySlug.mockResolvedValue({ affectedRows: 1 });
  });

  it("features a recruitment page without the standalone ownership lock", async () => {
    const result = await updateFeaturedPlacement("recruitment-page", true);

    expect(result).toMatchObject({
      slug: "recruitment-page",
      featured: true,
      featuredOrder: 3,
      recruitmentId: 44
    });
    expect(pageOwnership.lockStandaloneMutable).not.toHaveBeenCalled();
    expect(pageRepository.updateFeaturedBySlug).toHaveBeenCalledWith(
      "recruitment-page",
      true,
      3,
      mockConn
    );
  });

  it("reorders featured pages in the requested display order", async () => {
    const result = await reorderFeaturedPlacements(["recruitment-page", "alpha"]);

    expect(result).toEqual({ slugs: ["recruitment-page", "alpha"] });
    expect(pageRepository.updateFeaturedOrderBySlug).toHaveBeenNthCalledWith(
      1,
      "recruitment-page",
      1,
      mockConn
    );
    expect(pageRepository.updateFeaturedOrderBySlug).toHaveBeenNthCalledWith(2, "alpha", 2, mockConn);
  });
});
