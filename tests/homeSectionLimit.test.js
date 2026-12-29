"use strict";

const request = require("supertest");
const cheerio = require("cheerio");

jest.mock("../server/services/misc.service", () => ({
  ...jest.requireActual("../server/services/misc.service"),
  getCountdownEvents: jest.fn(async () => []),
  getSmallBoxes: jest.fn(async () => []),
  getHomepageSections: jest.fn()
}));

jest.mock("../server/services/page.service", () => ({
  ...jest.requireActual("../server/services/page.service"),
  getTopViews: jest.fn(async () => []),
  listPages: jest.fn()
}));

const app = require("../server/app");
const miscService = require("../server/services/misc.service");
const pageService = require("../server/services/page.service");

const def = (section, ribbonStatus) => ({
  section,
  ribbonStatus,
  queryMode: "section",
  queryValue: section,
  href: `/${section}`
});

describe("homepage section link limit", () => {
  test("server renders at most 20 links per section and keeps shorter lists whole", async () => {
    const totals = { result: 35, "latest-job": 12, "admit-card": 25 };
    miscService.getHomepageSections.mockResolvedValue([
      def("result", "result"),
      def("latest-job", "latest job"),
      def("admit-card", "admit card")
    ]);
    pageService.listPages.mockImplementation(async ({ section, limit }) => {
      const total = totals[section];
      // admit-card mimics more featured vacancies than the requested limit.
      const count = section === "admit-card" ? total : Math.min(total, limit);
      return {
        success: true,
        data: Array.from({ length: count }, (_, i) => ({
          title: `${section} ${i + 1}`,
          slug: `${section}-${i + 1}`
        })),
        pagination: { total, totalPages: Math.ceil(total / limit), currentPage: 1, limit }
      };
    });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(pageService.listPages).toHaveBeenCalledTimes(3);
    for (const [opts] of pageService.listPages.mock.calls) expect(opts.limit).toBe(20);

    const $ = cheerio.load(res.text);
    const counts = $("#dynamicSections .job-list")
      .map((_, ul) => $(ul).find("li").length)
      .get();
    expect(counts.sort((a, b) => a - b)).toEqual([12, 20, 20]);
    expect($("#dynamicSections").text()).toContain("View all 25 Admit Cards");

    const boot = JSON.parse($("#home-bootstrap").text());
    expect(boot.sectionPages.map((s) => s.payload.data.length)).toEqual([20, 12, 20]);
  });
});
