"use strict";

const fs = require("fs");
const path = require("path");
const request = require("supertest");

jest.mock("../server/services/homeStats.service", () => {
  const actual = jest.requireActual("../server/services/homeStats.service");
  return {
    ...actual,
    getBrowseCategoryLists: jest.fn(async () => ({
      boards: actual.buildBrowseBoardsFromCounts([{ slug: "police", page_count: 4 }]),
      qualifications: actual.buildBrowseQualificationsFromCounts([{ slug: "graduation", page_count: 7 }]),
      states: actual.buildBrowseStatesFromCounts([{ slug: "bihar", page_count: 3 }])
    }))
  };
});

const app = require("../server/app");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const PAGES = [
  {
    route: "/departments",
    h1: "All Departments",
    lead: "Browse government jobs by department and recruiting organisation.",
    crumb: "Departments",
    itemHref: "/department/police",
    countText: ">4<",
    foreignHrefs: ["/qualification/", "/state/"]
  },
  {
    route: "/qualifications",
    h1: "All Qualifications",
    lead: "Browse government jobs by educational qualification.",
    crumb: "Qualifications",
    itemHref: "/qualification/graduation",
    countText: ">7<",
    foreignHrefs: ["/department/", "/state/"]
  },
  {
    route: "/states",
    h1: "All States",
    lead: "Browse government jobs by state, region and All India opportunities.",
    crumb: "States",
    itemHref: "/state/bihar",
    countText: ">3<",
    foreignHrefs: ["/department/", "/qualification/"]
  }
];

describe("dedicated category listing pages", () => {
  test.each(PAGES)("$route renders its own heading, lead, breadcrumb and list", async (page) => {
    const res = await request(app).get(page.route);
    expect(res.status).toBe(200);
    const html = res.text;

    expect(html).toContain('class="page-categories page-category-index"');
    expect(html).toMatch(new RegExp(`<h1 class="categories-page__title"[^>]*>${page.h1}</h1>`));
    expect(html).toContain(page.lead);
    expect(html).toMatch(new RegExp(`<title>${page.h1} \\| Sarkari Suchna India</title>`));
    expect(html).toMatch(new RegExp(`<link rel="canonical" href="[^"]*${page.route}">`));

    expect(html).toContain('<nav class="breadcrumb"');
    expect(html).toMatch(new RegExp(`breadcrumb__current" aria-current="page">${page.crumb}<`));
    expect(html).toContain("/css/components/breadcrumb.css");

    expect(html).toContain(`href="${page.itemHref}"`);
    expect(html).toContain(page.countText);
    const listHtml = html.slice(html.indexOf('id="categoriesBrowse"'), html.indexOf("</main>"));
    for (const foreign of page.foreignHrefs) {
      expect(listHtml).not.toContain(foreign);
    }
    expect(listHtml).not.toContain("data-taxonomy-tab");
  });

  test("/departments lists every existing department hub from the registry", async () => {
    const { allBoardHubs } = require("../server/lib/boardHubs");
    const res = await request(app).get("/departments");
    for (const hub of allBoardHubs()) {
      expect(res.text).toContain(`href="/department/${hub.slug}"`);
    }
  });

  test("legacy /categories route keeps working and tab variants canonicalise to dedicated pages", async () => {
    const plain = await request(app).get("/categories");
    expect(plain.status).toBe(200);
    expect(plain.text).toContain('<body class="page-categories">');
    expect(plain.text).toMatch(/<link rel="canonical" href="[^"]*\/categories">/);
    expect(plain.text).toContain('href="/department/police"');

    const states = await request(app).get("/categories?tab=states");
    expect(states.status).toBe(200);
    expect(states.text).toContain('href="/state/bihar"');
    expect(states.text).toMatch(/<link rel="canonical" href="[^"]*\/states">/);

    const quals = await request(app).get("/categories?tab=qualifications");
    expect(quals.status).toBe(200);
    expect(quals.text).toMatch(/<link rel="canonical" href="[^"]*\/qualifications">/);
  });

  test("homepage compact row and View All pills point at dedicated URLs", () => {
    const tabsJs = read("public/assets/js/taxonomy-tabs.js");
    expect(tabsJs).toContain('return "/departments"');
    expect(tabsJs).toContain('return "/qualifications"');
    expect(tabsJs).toContain('return "/states"');
    expect(tabsJs).not.toContain("/categories?tab=");

    const appJs = read("server/app.js");
    expect(appJs).not.toMatch(/href="\/categories\?tab=/);
  });

  test("sitemap coverage includes the dedicated pages", () => {
    const { EDITORIAL_STATIC_PATHS } = require("../server/lib/seo/sitemapCoverage");
    expect(EDITORIAL_STATIC_PATHS).toEqual(
      expect.arrayContaining(["/departments", "/qualifications", "/states", "/categories"])
    );
  });

  test("grid styles are scoped to the dedicated pages: 2 columns mobile, 3-4 desktop", () => {
    const css = read("public/assets/css/pages/home.css");
    const block = css.slice(css.indexOf("Dedicated listing pages: /departments"));
    expect(block).toMatch(/body\.page-category-index \.categories-browse__list \{\s*display: grid;\s*grid-template-columns: repeat\(4/);
    expect(block).toMatch(/max-width: 1023px\)[\s\S]*?repeat\(3, minmax\(0, 1fr\)\)/);
    expect(block).toMatch(/max-width: 640px\)[\s\S]*?repeat\(2, minmax\(0, 1fr\)\)/);
  });
});
