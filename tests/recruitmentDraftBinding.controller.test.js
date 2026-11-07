"use strict";

jest.mock("../server/services/recruitmentDraftBinding.service", () => ({
  getBinding: jest.fn(),
  listAvailableDrafts: jest.fn()
}));

const bindingService = require("../server/services/recruitmentDraftBinding.service");
const controller = require("../server/controllers/admin/recruitmentDraftBinding.controller");
const { getRecruitmentDraftBinding } = controller;

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
}

describe("recruitmentDraftBinding.controller (read-only)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("getRecruitmentDraftBinding returns binding payload", async () => {
    bindingService.getBinding.mockResolvedValue({ bindingStatus: "no_draft", drafts: [] });
    const req = { params: { recruitmentId: "10" } };
    const res = mockRes();
    await getRecruitmentDraftBinding(req, res);
    expect(res.body.success).toBe(true);
    expect(bindingService.getBinding).toHaveBeenCalledWith("10");
  });

  test("getRecruitmentDraftBinding maps service errors to status codes", async () => {
    const err = new Error("Recruitment not found");
    err.statusCode = 404;
    bindingService.getBinding.mockRejectedValue(err);
    const res = mockRes();
    await getRecruitmentDraftBinding({ params: { recruitmentId: "999" } }, res);
    expect(res.statusCode).toBe(404);
    expect(res.body.success).toBe(false);
  });

  test("only the read handler exists — attach / detach / replace / available-drafts are gone", () => {
    expect(Object.keys(controller)).toEqual(["getRecruitmentDraftBinding"]);
  });
});
