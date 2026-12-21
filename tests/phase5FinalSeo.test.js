"use strict";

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
const { staticPaths } = require("../server/lib/sitemapGenerator");
const { EDITORIAL_STATIC_PATHS } = require("../server/lib/seo/sitemapCoverage");
const { buildRobotsTxt } = require("../server/lib/seo/robotsTxt");

function extractTitle(html) {
  const match = String(html).match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return match ? match[1].replace(/\s+/g, " ").trim() : "";
}

function extractDescription(html) {
  const match = String(html).match(/<meta\b[^>]*\bname=["']description["'][^>]*\bcontent=["']([^"']*)["'][^>]*>/i)
    || String(html).match(/<meta\b[^>]*\bcontent=["']([^"']*)["'][^>]*\bname=["']description["'][^>]*>/i);
  return match ? match[1].trim() : "";
}

function extractCanonical(html) {
  const match = String(html).match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']([^"']+)["'][^>]*>/i)
    || String(html).match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']canonical["'][^>]*>/i);
  return match ? match[1] : "";
}

function extractH1s(html) {
  return [...String(html).matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((item) =>
    item[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
  );
}

function extractRobots(html) {
  const match = String(html).match(/<meta\b[^>]*\bname=["']robots["'][^>]*\bcontent=["']([^"']*)["'][^>]*>/i)
    || String(html).match(/<meta\b[^>]*\bcontent=["']([^"']*)["'][^>]*\bname=["']robots["'][^>]*>/i);
  return match ? match[1].replace(/\s+/g, "").toLowerCase() : "";
}

function hasMeta(html, attr, value) {
  return new RegExp(`<meta\\b[^>]*\\b${attr}=["']${value}["'][^>]*>`, "i").test(html);
}

function parseJsonLd(html) {
  const blocks = [...String(html).matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  expect(blocks.length).toBe(1);
  return JSON.parse(blocks[0][1]);
}

const PUBLIC_PAGE_TYPES = [
  "/",
  "/latest-job",
  "/result",
  "/admit-card",
  "/answer-key",
  "/syllabus",
  "/admission",
  "/document",
  "/departments",
  "/qualifications",
  "/states",
  "/department/ssc",
  "/qualification/graduation",
  "/state/uttar-pradesh",
  "/search",
  "/about-us",
  "/contact-us",
  "/privacy-policy",
  "/disclaimer",
  "/terms-and-conditions",
  "/content-policy",
  "/tools",
  "/tools/age-calculator",
  "/tools/image-resizer",
  "/ssc-cgl-2026"
];

describe("Phase 5 final SEO fixes", () => {
  test("About Us is a public page with unique SEO metadata", async () => {
    const res = await request(app).get("/about-us");
    expect(res.status).toBe(200);
    expect(extractTitle(res.text)).toBe("About Us | Sarkari Suchna India");
    expect(extractDescription(res.text).length).toBeGreaterThan(20);
    expect(extractH1s(res.text)).toEqual(["About Us"]);
    expect(extractCanonical(res.text)).toMatch(/^https?:\/\/[^/]+\/about-us$/);
    expect(hasMeta(res.text, "property", "og:title")).toBe(true);
    expect(hasMeta(res.text, "property", "og:description")).toBe(true);
    expect(hasMeta(res.text, "property", "og:type")).toBe(true);
    expect(hasMeta(res.text, "name", "twitter:card")).toBe(true);
    expect(hasMeta(res.text, "name", "twitter:title")).toBe(true);
    expect(hasMeta(res.text, "name", "twitter:description")).toBe(true);
    const parsed = parseJsonLd(res.text);
    const types = (parsed["@graph"] || [parsed]).map((node) => node["@type"]);
    expect(types).toEqual(expect.arrayContaining(["WebPage", "BreadcrumbList"]));
  });

  test("/about permanently redirects to /about-us", async () => {
    const res = await request(app).get("/about?ref=nav");
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe("/about-us?ref=nav");
  });

  test("sitemap coverage includes /about-us and excludes 404 URLs", () => {
    const locs = staticPaths("https://www.example.com").map((entry) => entry.loc);
    expect(EDITORIAL_STATIC_PATHS).toContain("/about-us");
    expect(locs).toContain("https://www.example.com/about-us");
    expect(locs.join("\n")).not.toMatch(/404|this-page-does-not-exist/i);
  });

  test.each([
    "/this-page-does-not-exist-phase5",
    "/404.html",
    "/static/404.html"
  ])("%s returns 404 with noindex,follow and complete metadata", async (route) => {
    const res = await request(app).get(route);
    expect(res.status).toBe(404);
    expect(res.headers["x-robots-tag"]).toMatch(/noindex,\s*follow/i);
    expect(extractTitle(res.text)).toMatch(/Page Not Found/);
    expect(extractDescription(res.text).length).toBeGreaterThan(20);
    expect(extractH1s(res.text)).toEqual(["Page Not Found"]);
    expect(extractRobots(res.text)).toBe("noindex,follow");
    expect(extractCanonical(res.text)).toMatch(/^https?:\/\//);
    expect(hasMeta(res.text, "property", "og:title")).toBe(true);
    expect(hasMeta(res.text, "property", "og:description")).toBe(true);
    expect(hasMeta(res.text, "name", "twitter:card")).toBe(true);
    expect(hasMeta(res.text, "name", "twitter:title")).toBe(true);
    expect(hasMeta(res.text, "name", "twitter:description")).toBe(true);
    expect(res.text).not.toMatch(/application\/ld\+json/);
  });

  test("API 404 responses are marked noindex,follow", async () => {
    const res = await request(app).get("/api/this-endpoint-does-not-exist-phase5");
    expect(res.status).toBe(404);
    expect(res.headers["x-robots-tag"]).toMatch(/noindex,\s*follow/i);
  });

  test("/jobs.html and duplicate URLs follow Phase 4 canonical redirects", async () => {
    const jobs = await request(app).get("/jobs.html");
    expect(jobs.status).toBe(301);
    expect(jobs.headers.location).toBe("/latest-job");

    const jobsDept = await request(app).get("/jobs.html?department=ssc");
    expect(jobsDept.status).toBe(301);
    expect(jobsDept.headers.location).toBe("/department/ssc");

    const finder = await request(app).get("/jobs.html?qualification=graduation&state=bihar&source=finder");
    expect(finder.status).toBe(200);
    expect(extractCanonical(finder.text)).toMatch(/^https?:\/\/[^/]+\/jobs\.html$/);

    const categories = await request(app).get("/categories");
    expect(categories.status).toBe(301);
    expect(categories.headers.location).toBe("/departments");

    const slash = await request(app).get("/about-us/");
    expect(slash.status).toBe(301);
    expect(slash.headers.location).toBe("/about-us");
  });

  test("public page types have unique titles, descriptions, one H1, canonical, social tags and JSON-LD", async () => {
    const seenTitles = new Map();
    const seenDescriptions = new Map();

    for (const route of PUBLIC_PAGE_TYPES) {
      const res = await request(app).get(route);
      expect(res.status).toBe(200);
      const title = extractTitle(res.text);
      const description = extractDescription(res.text);
      const h1s = extractH1s(res.text);
      const canonical = extractCanonical(res.text);

      expect(title.length).toBeGreaterThan(8);
      expect(description.length).toBeGreaterThan(20);
      expect(h1s).toHaveLength(1);
      expect(h1s[0].length).toBeGreaterThan(2);
      expect(canonical).toMatch(/^https?:\/\//);
      expect(hasMeta(res.text, "property", "og:title")).toBe(true);
      expect(hasMeta(res.text, "property", "og:description")).toBe(true);
      expect(hasMeta(res.text, "property", "og:type")).toBe(true);
      expect(hasMeta(res.text, "name", "twitter:card")).toBe(true);
      expect(hasMeta(res.text, "name", "twitter:title")).toBe(true);
      expect(hasMeta(res.text, "name", "twitter:description")).toBe(true);
      parseJsonLd(res.text);

      if (seenTitles.has(title)) {
        throw new Error(`Duplicate title "${title}" on ${route} and ${seenTitles.get(title)}`);
      }
      if (seenDescriptions.has(description)) {
        throw new Error(`Duplicate description on ${route} and ${seenDescriptions.get(description)}`);
      }
      seenTitles.set(title, route);
      seenDescriptions.set(description, route);
    }
  });

  test("robots.txt rules are unchanged", async () => {
    const res = await request(app).get("/robots.txt");
    expect(res.status).toBe(200);
    expect(res.text).toContain("User-agent: *");
    expect(res.text).toContain("Allow: /");
    expect(res.text).toContain("Disallow: /search?q=");
    expect(res.text).toContain("Disallow: /admin/");
    expect(buildRobotsTxt("https://www.sarkarisuchnaindia.com")).toContain(
      "Sitemap: https://www.sarkarisuchnaindia.com/sitemap.xml"
    );
  });
});
