"use strict";

jest.mock("../server/config/db", () => ({ query: jest.fn() }));

const db = require("../server/config/db");
const fs = require("fs");
const path = require("path");
const { listRecruitments } = require("../server/repositories/recruitment.repository");

function mockList({ pages = [], total = 1, rows = [], trash = [] } = {}) {
  db.query.mockImplementation(async (sql) => {
    if (/FROM recruitment_trash/.test(sql) && /LIMIT 1/.test(sql)) return [[{ 1: 1 }]];
    if (/FROM recruitment_trash/.test(sql)) return [trash];
    if (/COUNT\(\*\)/.test(sql)) return [[{ total }]];
    if (/FROM pages/.test(sql)) return [pages];
    if (/FROM recruitments/.test(sql)) return [rows];
    throw new Error(`unexpected sql: ${sql}`);
  });
}

describe("recruitment list public titles", () => {
  test("attaches every live published page title and does not invent one", async () => {
    mockList({
      total: 2,
      rows: [
        { id: 4, title: "Internal A", slug: "internal-a" },
        { id: 9, title: "Internal B", slug: "should-not-become-a-public-title" }
      ],
      pages: [
        { recruitment_id: 4, title: "SSC GD Notification 2026" },
        { recruitment_id: 4, title: "SSC GD Admit Card 2026" },
        { recruitment_id: 4, title: "SSC GD Notification 2026" },
        { recruitment_id: 4, title: "   " },
        { recruitment_id: 4, title: null }
      ]
    });

    const result = await listRecruitments({ page: 1, limit: 20 });

    expect(result.data[0].title).toBe("Internal A");
    expect(result.data[0].public_titles).toEqual([
      "SSC GD Notification 2026",
      "SSC GD Admit Card 2026",
      "SSC GD Notification 2026",
      "   ",
      null
    ]);
    expect(result.data[1].public_titles).toEqual([]);
    expect(JSON.stringify(result.data[1].public_titles)).not.toContain("should-not-become-a-public-title");

    const pageSql = db.query.mock.calls.map((call) => call[0]).find((sql) => /FROM pages/.test(sql));
    expect(pageSql).toMatch(/SELECT recruitment_id, title/);
    expect(pageSql).toMatch(/deleted = 0/);
    expect(pageSql).toMatch(/ORDER BY id ASC/);
    expect(pageSql).not.toMatch(/slug/);
  });

  test("search matches recruitment name and published public title, not page slug", async () => {
    mockList({ total: 0, rows: [] });
    await listRecruitments({ search: "Admit Card", page: 1, limit: 20 });

    const countCall = db.query.mock.calls.find((call) => /COUNT\(\*\)/.test(call[0]));
    expect(countCall[0]).toMatch(/title LIKE \? OR slug LIKE \? OR department LIKE \?/);
    expect(countCall[0]).toMatch(/p\.deleted = 0/);
    expect(countCall[0]).toMatch(/p\.recruitment_id = recruitments\.id/);
    expect(countCall[0]).toMatch(/p\.title LIKE \?/);
    expect(countCall[0]).not.toMatch(/p\.slug/);
    expect(countCall[1]).toEqual([
      "%Admit Card%",
      "%Admit Card%",
      "%Admit Card%",
      "%Admit Card%",
      "%Admit Card%",
      "%Admit Card%"
    ]);
  });

  test("a missing pages linkage leaves public titles empty and keeps the recruitment row", async () => {
    db.query.mockImplementation(async (sql) => {
      if (/COUNT\(\*\)/.test(sql)) return [[{ total: 1 }]];
      if (/FROM pages/.test(sql)) {
        const err = new Error("Unknown column 'recruitment_id'");
        err.code = "ER_BAD_FIELD_ERROR";
        throw err;
      }
      if (/FROM recruitment_trash/.test(sql) && /LIMIT 1/.test(sql)) return [[{ 1: 1 }]];
      if (/FROM recruitment_trash/.test(sql)) return [[]];
      if (/FROM recruitments/.test(sql)) return [[{ id: 1, title: "Name", slug: "name" }]];
      throw new Error(sql);
    });

    const result = await listRecruitments({});
    expect(result.data[0]).toMatchObject({ id: 1, title: "Name", public_titles: [], inTrash: false });
  });

  test("recruitments list renders stored titles and Not Published without using slug or recruitment name", () => {
    const js = fs.readFileSync(path.join(__dirname, "../public/assets/js/admin-recruitment-operations.js"), "utf8");
    const cell = js.slice(js.indexOf("function publicTitleCell"), js.indexOf("function renderRecruitments"));
    expect(cell).toContain("row?.public_titles");
    expect(cell).toContain("Not Published");
    expect(cell).not.toContain("slug");
    expect(cell).not.toContain("row.title");
    expect(js).toContain('data-label="Public Title"');
    expect(js).toContain("colCount");
  });
});
