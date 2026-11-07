"use strict";

const {
  normalizeCategoryTabParam,
  getCategoryTabMeta,
  categoriesCanonicalPath,
  categoriesHrefForTab,
  renderCategoriesBrowseHtml,
  renderCategoriesPanelItems
} = require("../server/lib/categoriesBrowse");
const fs = require("fs");
const path = require("path");

describe("categoriesBrowse context UX", () => {
  test("normalizes tab params and defaults to departments", () => {
    expect(normalizeCategoryTabParam("qualifications")).toBe("qualifications");
    expect(normalizeCategoryTabParam("states")).toBe("states");
    expect(normalizeCategoryTabParam("departments")).toBe("departments");
    expect(normalizeCategoryTabParam("")).toBe("departments");
    expect(normalizeCategoryTabParam("nope")).toBe("departments");
  });

  test("homepage entry hrefs use dedicated listing pages", () => {
    expect(categoriesHrefForTab("departments")).toBe("/departments");
    expect(categoriesHrefForTab("qualifications")).toBe("/qualifications");
    expect(categoriesHrefForTab("states")).toBe("/states");
  });

  test("canonical paths point at dedicated listing pages", () => {
    expect(categoriesCanonicalPath("departments")).toBe("/departments");
    expect(categoriesCanonicalPath("qualifications")).toBe("/qualifications");
    expect(categoriesCanonicalPath("states")).toBe("/states");
  });

  test("department context is standalone departments list only", () => {
    const meta = getCategoryTabMeta("departments");
    expect(meta.h1).toBe("All Departments");
    expect(meta.title).toContain("All Departments");

    const html = renderCategoriesBrowseHtml(
      [{ label: "Police", href: "/department/police", count: 1 }],
      [{ label: "Graduation", href: "/qualification/graduation", count: 2 }],
      [{ label: "Uttar Pradesh", href: "/state/uttar-pradesh", count: 3 }],
      "departments"
    );

    expect(html).toContain('data-active-tab="departments"');
    expect(html).toContain('data-taxonomy-panel="departments"');
    expect(html).toContain("/department/police");
    expect(html).toContain("Police");
    expect(html).toContain('id="categoriesBoards"');
    expect(html).not.toContain("taxonomy-tabs");
    expect(html).not.toContain("data-taxonomy-tab");
    expect(html).not.toContain("Graduation");
    expect(html).not.toContain("/qualification/");
    expect(html).not.toContain("Uttar Pradesh");
    expect(html).not.toContain("/state/");
    expect(html).not.toContain('data-taxonomy-panel="qualifications"');
    expect(html).not.toContain('data-taxonomy-panel="states"');
  });

  test("qualification context is standalone qualifications list only", () => {
    const meta = getCategoryTabMeta("qualifications");
    expect(meta.h1).toBe("All Qualifications");

    const html = renderCategoriesBrowseHtml(
      [{ label: "SSC", href: "/department/ssc", count: 1 }],
      [{ label: "10th", href: "/qualification/10th", count: 1 }],
      [{ label: "Bihar", href: "/state/bihar", count: 1 }],
      "qualifications"
    );

    expect(html).toContain('data-active-tab="qualifications"');
    expect(html).toContain('data-taxonomy-panel="qualifications"');
    expect(html).toContain("/qualification/10th");
    expect(html).toContain("10th");
    expect(html).not.toContain("taxonomy-tabs");
    expect(html).not.toContain("data-taxonomy-tab");
    expect(html).not.toContain("SSC");
    expect(html).not.toContain("/department/");
    expect(html).not.toContain("Bihar");
    expect(html).not.toContain("/state/");
    expect(html).not.toContain('data-taxonomy-panel="departments"');
    expect(html).not.toContain('data-taxonomy-panel="states"');
  });

  test("state context is standalone states list only", () => {
    const meta = getCategoryTabMeta("states");
    expect(meta.h1).toBe("All States");

    const html = renderCategoriesBrowseHtml(
      [{ label: "Bank", href: "/department/bank", count: 1 }],
      [{ label: "ITI", href: "/qualification/iti", count: 1 }],
      [{ label: "Rajasthan", href: "/state/rajasthan", count: 4 }],
      "states"
    );

    expect(html).toContain('data-active-tab="states"');
    expect(html).toContain('data-taxonomy-panel="states"');
    expect(html).toContain("/state/rajasthan");
    expect(html).toContain("Rajasthan");
    expect(html).not.toContain("taxonomy-tabs");
    expect(html).not.toContain("data-taxonomy-tab");
    expect(html).not.toContain("Bank");
    expect(html).not.toContain("/department/");
    expect(html).not.toContain("ITI");
    expect(html).not.toContain("/qualification/");
    expect(html).not.toContain('data-taxonomy-panel="departments"');
    expect(html).not.toContain('data-taxonomy-panel="qualifications"');
  });

  test("list items preserve existing taxonomy hrefs and counts", () => {
    const html = renderCategoriesPanelItems([
      { label: "Police", href: "/department/police", count: 1 },
      { label: "Army", href: "/department/army", count: 0 }
    ]);
    expect(html).toContain('href="/department/police"');
    expect(html).toContain('href="/department/army"');
    expect(html).toContain("categories-browse__count");
    expect(html).toContain(">1<");
    expect(html).not.toMatch(/Army[\s\S]*categories-browse__count/);
  });

  test("homepage taxonomy-tabs.js links go to dedicated listing pages", () => {
    const src = fs.readFileSync(path.join(__dirname, "../public/assets/js/taxonomy-tabs.js"), "utf8");
    expect(src).toContain('return "/departments"');
    expect(src).toContain('return "/qualifications"');
    expect(src).toContain('return "/states"');
  });

  test("categories client script does not implement cross-taxonomy tabs", () => {
    const src = fs.readFileSync(path.join(__dirname, "../public/assets/js/categories-tabs.js"), "utf8");
    expect(src).not.toContain("data-taxonomy-tab");
    expect(src).not.toContain("pushState");
    expect(src).toMatch(/no client tab switching|standalone/i);
  });

  test("homepage dynamic sections files remain present and categories cleanup does not alter them", () => {
    const appJs = fs.readFileSync(path.join(__dirname, "../server/app.js"), "utf8");
    expect(appJs).toContain("getHomepageSections");
    expect(appJs).toContain("renderHomeCardsHtml");
    expect(appJs).toContain("dynamicSectionsHtml");
    expect(appJs).toContain("renderCategoriesBrowseHtml");
  });
});
