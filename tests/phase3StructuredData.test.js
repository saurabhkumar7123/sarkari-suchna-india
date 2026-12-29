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
const { buildJobHtml } = require("../generator/pipeline/generatePage");
const {
  applyStructuredDataToHtml,
  isGenuineRecruitmentVacancy,
  resolveHiringOrganization
} = require("../server/lib/seo/structuredData");

function extractJsonLdBlocks(html) {
  return [...String(html).matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map(
    (match) => match[1]
  );
}

function parseJsonLd(html) {
  const blocks = extractJsonLdBlocks(html);
  expect(blocks.length).toBe(1);
  const parsed = JSON.parse(blocks[0]);
  expect(parsed["@context"]).toBe("https://schema.org");
  return parsed;
}

function graphNodes(parsed) {
  if (Array.isArray(parsed["@graph"])) return parsed["@graph"];
  return [parsed];
}

function typesOf(parsed) {
  return graphNodes(parsed).flatMap((node) => {
    const type = node && node["@type"];
    return Array.isArray(type) ? type : type ? [type] : [];
  });
}

function findType(parsed, type) {
  return graphNodes(parsed).find((node) => node && node["@type"] === type) || null;
}

describe("Phase 3 structured data", () => {
  test("homepage publishes one Organization and WebSite graph", async () => {
    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    const parsed = parseJsonLd(res.text);
    expect(typesOf(parsed).sort()).toEqual(["Organization", "WebSite"]);
    const org = findType(parsed, "Organization");
    const site = findType(parsed, "WebSite");
    expect(org.name).toBe("Sarkari Suchna India");
    expect(site.name).toBe("Sarkari Suchna India");
    expect(org.url).toMatch(/\/$/);
    expect(site.url).toBe(org.url);
    expect(JSON.stringify(parsed)).not.toMatch(/JobPosting/);
  });

  test.each([
    "/latest-job",
    "/result",
    "/admit-card",
    "/department/ssc",
    "/qualification/graduation",
    "/state/uttar-pradesh",
    "/departments"
  ])("listing page %s publishes CollectionPage and ItemList", async (route) => {
    const res = await request(app).get(route);
    expect(res.status).toBe(200);
    const parsed = parseJsonLd(res.text);
    expect(typesOf(parsed)).toEqual(expect.arrayContaining(["CollectionPage", "ItemList"]));
    expect(typesOf(parsed)).not.toContain("JobPosting");
    const collection = findType(parsed, "CollectionPage");
    const list = findType(parsed, "ItemList");
    expect(collection.name.length).toBeGreaterThan(2);
    expect(collection.url).toMatch(/^https?:\/\//);
    expect(list.numberOfItems).toBe(list.itemListElement.length);
    for (const item of list.itemListElement) {
      expect(item["@type"]).toBe("ListItem");
      expect(item.position).toBeGreaterThan(0);
      expect(item.url).toMatch(/^https?:\/\//);
      expect(item.name.length).toBeGreaterThan(0);
    }
  });

  test.each(["/contact-us", "/about-us", "/privacy-policy", "/disclaimer", "/terms-and-conditions", "/content-policy", "/tools"])(
    "static page %s publishes WebPage and BreadcrumbList",
    async (route) => {
      const res = await request(app).get(route);
      expect(res.status).toBe(200);
      const parsed = parseJsonLd(res.text);
      expect(typesOf(parsed)).toEqual(expect.arrayContaining(["WebPage", "BreadcrumbList"]));
      expect(typesOf(parsed)).not.toContain("JobPosting");
      const page = findType(parsed, "WebPage");
      const crumbs = findType(parsed, "BreadcrumbList");
      expect(page.name.length).toBeGreaterThan(2);
      expect(page.url).toMatch(/^https?:\/\//);
      expect(crumbs.itemListElement[0].name).toBe("Home");
      expect(crumbs.itemListElement.length).toBeGreaterThanOrEqual(2);
    }
  );

  test("generated recruitment HTML uses the hiring organization and never the site as employer", async () => {
    const html = await buildJobHtml({
      title: "SSC CGL Online Form 2026",
      text: `[Section: Short Information]
Organization: Staff Selection Commission
Staff Selection Commission has released SSC CGL 2026.

[Section: Important Dates]
Online Apply Start Date: 21 May 2026
Online Apply Last Date: 22 June 2026
`,
      slug: "ssc-cgl-schema-test",
      category: "ssc",
      normalizedStatus: "latest job",
      department: "ssc",
      postName: "SSC CGL",
      totalPosts: "12256"
    });
    const parsed = parseJsonLd(html);
    expect(typesOf(parsed)).toEqual(expect.arrayContaining(["WebPage", "BreadcrumbList", "JobPosting"]));
    const posting = findType(parsed, "JobPosting");
    expect(posting.hiringOrganization.name).toBe("Staff Selection Commission");
    expect(posting.hiringOrganization.name).not.toMatch(/Sarkari Suchna India/i);
    expect(posting.validThrough).toBe("2026-06-22");
    expect(posting.hiringOrganization.name).not.toMatch(/Sarkari Suchna India/i);
  });

  test("admit card pages keep WebPage schema and drop JobPosting", async () => {
    const html = await buildJobHtml({
      title: "SSC CGL Admit Card 2026",
      text: `[Section: Short Information]
Organization: Staff Selection Commission
Admit card download update.
`,
      slug: "ssc-cgl-admit-card-schema-test",
      category: "ssc",
      normalizedStatus: "admit card",
      department: "ssc"
    });
    const parsed = parseJsonLd(html);
    expect(typesOf(parsed)).toEqual(expect.arrayContaining(["WebPage", "BreadcrumbList"]));
    expect(typesOf(parsed)).not.toContain("JobPosting");
  });

  test("served legacy job HTML is rewritten without duplicate or site-as-employer JobPosting", () => {
    const legacy = fs.readFileSync(path.join(__dirname, "..", "generated", "jobs", "ssc-cgl-2026.html"), "utf8");
    expect(legacy).toMatch(/"@type":"JobPosting"/);
    expect(legacy).toMatch(/Sarkari Suchna India/);
    const rewritten = applyStructuredDataToHtml(legacy, {
      pathname: "/ssc-cgl-2026",
      baseUrl: "https://www.sarkarisuchnaindia.com"
    });
    const parsed = parseJsonLd(rewritten);
    expect(extractJsonLdBlocks(rewritten)).toHaveLength(1);
    const posting = findType(parsed, "JobPosting");
    expect(posting).toBeTruthy();
    expect(posting.hiringOrganization.name).not.toMatch(/Sarkari Suchna India/i);
    expect(typesOf(parsed)).toEqual(expect.arrayContaining(["WebPage", "BreadcrumbList", "JobPosting"]));
  });

  test("served admit card HTML removes JobPosting", () => {
    const legacy = fs.readFileSync(
      path.join(__dirname, "..", "generated", "jobs", "ssc-gd-form-online-admit-card.html"),
      "utf8"
    );
    const rewritten = applyStructuredDataToHtml(legacy, {
      pathname: "/ssc-gd-form-online-admit-card",
      baseUrl: "https://www.example.com"
    });
    const parsed = parseJsonLd(rewritten);
    expect(typesOf(parsed)).not.toContain("JobPosting");
    expect(typesOf(parsed)).toEqual(expect.arrayContaining(["WebPage", "BreadcrumbList"]));
  });

  test("hiring organization resolver never returns the site name", () => {
    expect(
      resolveHiringOrganization({
        title: "SSC CGL",
        department: "Sarkari Suchna India",
        text: "Organization: Sarkari Suchna India"
      })
    ).toBe("Staff Selection Commission");
    expect(isGenuineRecruitmentVacancy({ title: "UP Police Result", slug: "up-police-result" })).toBe(false);
    expect(isGenuineRecruitmentVacancy({ title: "SSC CGL Online Form", status: "latest job" })).toBe(true);
  });
});
