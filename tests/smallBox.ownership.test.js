"use strict";

jest.mock("../server/repositories/page.repository", () => ({
  lockSmallBoxSlotOccupants: jest.fn(),
  displaceSmallBoxSlot: jest.fn(),
  setSmallBoxSlotForPage: jest.fn(),
  clearSmallBoxSlotForPage: jest.fn()
}));

jest.mock("../server/services/pageOwnership.service", () => ({
  lockStandaloneMutable: jest.fn()
}));

const pageRepository = require("../server/repositories/page.repository");
const pageOwnership = require("../server/services/pageOwnership.service");
const { assignSmallBoxSlot } = require("../server/services/smallBox.service");

describe("small-box placement ownership", () => {
  const conn = { query: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    pageRepository.lockSmallBoxSlotOccupants.mockResolvedValue([{ id: 9 }]);
    pageOwnership.lockStandaloneMutable.mockResolvedValue({ pageId: 9 });
    pageRepository.displaceSmallBoxSlot.mockResolvedValue([]);
  });

  test("does not displace a recruitment-owned page", async () => {
    pageOwnership.lockStandaloneMutable.mockRejectedValueOnce(
      Object.assign(new Error("Recruitment-owned page"), {
        statusCode: 409,
        code: "recruitment_page_managed_in_recruitment"
      })
    );

    await expect(assignSmallBoxSlot({ pageId: 4, slot: 2, conn })).rejects.toMatchObject({
      statusCode: 409,
      code: "recruitment_page_managed_in_recruitment"
    });
    expect(pageRepository.displaceSmallBoxSlot).not.toHaveBeenCalled();
    expect(pageRepository.setSmallBoxSlotForPage).not.toHaveBeenCalled();
  });

  test("preserves the regular slot assignment for a standalone occupant", async () => {
    await assignSmallBoxSlot({ pageId: 4, slot: 2, conn });

    expect(pageRepository.lockSmallBoxSlotOccupants).toHaveBeenCalledWith(2, 4, conn);
    expect(pageOwnership.lockStandaloneMutable).toHaveBeenCalledWith(conn, 9, "edit");
    expect(pageRepository.displaceSmallBoxSlot).toHaveBeenCalledWith(2, 4, conn);
    expect(pageRepository.setSmallBoxSlotForPage).toHaveBeenCalledWith(4, 2, conn);
  });

  test("clearing a slot does not inspect or displace another page", async () => {
    await assignSmallBoxSlot({ pageId: 4, slot: null, conn });

    expect(pageRepository.lockSmallBoxSlotOccupants).not.toHaveBeenCalled();
    expect(pageRepository.clearSmallBoxSlotForPage).toHaveBeenCalledWith(4, conn);
  });
});
