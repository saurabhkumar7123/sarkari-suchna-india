"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const indexHtml = fs.readFileSync(path.join(ROOT, "generated/static/index.html"), "utf8");
const headerHtml = fs.readFileSync(path.join(ROOT, "generated/static/header.html"), "utf8");
const indexJs = fs.readFileSync(path.join(ROOT, "public/assets/js/index.js"), "utf8");
const appJs = fs.readFileSync(path.join(ROOT, "server/app.js"), "utf8");
const homeCss = fs.readFileSync(path.join(ROOT, "public/assets/css/pages/home.css"), "utf8");

describe("homepage cleanup — Notification (Breaking News) + Finder removed", () => {
  test("homepage shell has no Breaking News / Notification markup", () => {
    expect(indexHtml).not.toMatch(/id="breakingNews"/);
    expect(indexHtml).not.toMatch(/breaking-news/);
    expect(indexHtml).not.toMatch(/Breaking News/);
    expect(indexHtml).not.toMatch(/breaking-rotator\.js/);
  });

  test("homepage shell has no Finder banner/modal/assets", () => {
    expect(indexHtml).not.toMatch(/id="openFinder"/);
    expect(indexHtml).not.toMatch(/jobFinderModal/);
    expect(indexHtml).not.toMatch(/finder\.css/);
    expect(indexHtml).not.toMatch(/finder\.js/);
    expect(indexHtml).not.toMatch(/job-finder-url\.js/);
    expect(indexHtml).not.toMatch(/Job Finder/);
  });

  test("header nav has no Job Finder links", () => {
    expect(headerHtml).not.toMatch(/#openFinder/);
    expect(headerHtml).not.toMatch(/Job Finder/);
  });

  test("small boxes, taxonomy, and dynamic sections remain in homepage shell", () => {
    expect(indexHtml).toMatch(/id="smallBoxes"/);
    expect(indexHtml).toMatch(/id="taxonomyDiscovery"/);
    expect(indexHtml).toMatch(/id="dynamicSections"/);
    expect(indexHtml).toMatch(/id="trendingSection"/);
  });

  test("homepage client JS no longer renders breaking news or fetches /api/breaking-news", () => {
    expect(indexJs).not.toMatch(/loadBreaking\s*\(/);
    expect(indexJs).not.toMatch(/initBreakingFromBootstrap/);
    expect(indexJs).not.toMatch(/buildBreakingRotatorHtml/);
    expect(indexJs).not.toMatch(/\/api\/breaking-news/);
    expect(indexJs).not.toMatch(/breakingNews/);
    expect(indexJs).toMatch(/loadHomeCards/);
    expect(indexJs).toMatch(/initHomeCardsFromBootstrap/);
    expect(indexJs).toMatch(/loadTopCategories/);
    expect(indexJs).toMatch(/id="dynamicSections"|getElementById\("dynamicSections"\)/);
  });

  test("homepage SSR no longer injects breaking news HTML", () => {
    expect(appJs).not.toMatch(/renderBreakingNewsHtml/);
    expect(appJs).not.toMatch(/breakingNewsHtml/);
    expect(appJs).not.toMatch(/id="breakingNews"/);
    expect(appJs).toMatch(/buildHomepageInitialSections/);
    expect(appJs).toMatch(/dynamicSectionsHtml/);
    expect(appJs).toMatch(/smallBoxesHtml/);
    expect(appJs).toMatch(/taxonomyDiscoveryHtml/);
  });

  test("homepage SSR still loads dynamic sections via getHomepageSections + listPages", () => {
    expect(appJs).toMatch(/miscService\.getHomepageSections/);
    expect(appJs).toMatch(/pageService\.listPages/);
    expect(appJs).toMatch(/renderHomeCardsHtml/);
  });

  test("home.css has no exclusive breaking/finder homepage selectors", () => {
    expect(homeCss).not.toMatch(/#openFinder/);
    expect(homeCss).not.toMatch(/\.breaking-news/);
    expect(homeCss).not.toMatch(/breaking-rotator/);
    expect(homeCss).toMatch(/#dynamicSections/);
    expect(homeCss).toMatch(/\.small-boxes/);
    expect(homeCss).toMatch(/taxonomy-discovery/);
  });

  test("legacy Finder assets preserved for non-homepage use", () => {
    expect(fs.existsSync(path.join(ROOT, "generated/static/finder.html"))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, "public/assets/js/finder.js"))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, "public/assets/css/pages/finder.css"))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, "public/assets/js/job-finder-url.js"))).toBe(true);
  });

  test("breaking-news API route file still exists for admin/shared consumers", () => {
    const miscRoutes = fs.readFileSync(path.join(ROOT, "server/api/public/misc.routes.js"), "utf8");
    expect(miscRoutes).toMatch(/breaking-news/);
  });
});
