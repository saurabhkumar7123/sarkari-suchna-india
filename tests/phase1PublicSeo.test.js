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
const { ensureSocialMetaTags } = require("../server/lib/seo/socialMetaTags");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function extractTitle(html) {
  const match = String(html).match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return match ? match[1].replace(/\s+/g, " ").trim() : "";
}

function extractDescription(html) {
  const match = String(html).match(/<meta\b[^>]*\bname=["']description["'][^>]*\bcontent=["']([^"']*)["'][^>]*>/i)
    || String(html).match(/<meta\b[^>]*\bcontent=["']([^"']*)["'][^>]*\bname=["']description["'][^>]*>/i);
  return match ? match[1].trim() : "";
}

function extractH1s(html) {
  return [...String(html).matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((item) =>
    item[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
  );
}

function hasMeta(html, attr, value) {
  return new RegExp(`<meta\\b[^>]*\\b${attr}=["']${value}["'][^>]*>`, "i").test(html);
}

const PUBLIC_ROUTES = [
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
  "/contact-us",
  "/about-us",
  "/privacy-policy",
  "/disclaimer",
  "/terms-and-conditions",
  "/content-policy",
  "/tools",
  "/tools/age-calculator",
  "/tools/image-resizer"
];

describe("Phase 1 public SEO", () => {
  test("header brand is not an H1 and listing.js does not overwrite titles", () => {
    const headerHtml = read("generated/static/header.html");
    const listingJs = read("public/assets/js/listing.js");
    expect(headerHtml).toContain('class="site-brand-title"');
    expect(headerHtml).not.toMatch(/<h1\b[^>]*site-brand-title/);
    expect(listingJs).not.toMatch(/seoMap/);
    expect(listingJs).not.toMatch(/pageTitleEl/);
    expect(listingJs).not.toMatch(/metaDescEl/);
  });

  test("ensureSocialMetaTags adds missing Open Graph and Twitter tags", () => {
    const html = ensureSocialMetaTags(
      `<html><head><title>Contact Us | Sarkari Suchna India</title>
<meta name="description" content="Contact the team.">
<link rel="canonical" href="https://www.example.com/contact-us">
</head><body></body></html>`,
      { baseUrl: "https://www.example.com" }
    );
    expect(html).toContain('property="og:title" content="Contact Us | Sarkari Suchna India"');
    expect(html).toContain('property="og:description" content="Contact the team."');
    expect(html).toContain('property="og:type" content="website"');
    expect(html).toContain('name="twitter:card" content="summary"');
    expect(html).toContain('name="twitter:title" content="Contact Us | Sarkari Suchna India"');
    expect(html).toContain('name="twitter:description" content="Contact the team."');
  });

  test("public page types have unique titles, descriptions, one H1, and social tags", async () => {
    const seenTitles = new Map();
    const seenDescriptions = new Map();

    for (const route of PUBLIC_ROUTES) {
      const res = await request(app).get(route);
      expect(res.status).toBe(200);
      const html = res.text;
      const title = extractTitle(html);
      const description = extractDescription(html);
      const h1s = extractH1s(html);

      expect(title.length).toBeGreaterThan(8);
      expect(description.length).toBeGreaterThan(20);
      expect(h1s).toHaveLength(1);
      expect(h1s[0].length).toBeGreaterThan(2);
      expect(html).not.toMatch(/<h1\b[^>]*site-brand-title/);
      expect(hasMeta(html, "property", "og:title")).toBe(true);
      expect(hasMeta(html, "property", "og:description")).toBe(true);
      expect(hasMeta(html, "property", "og:type")).toBe(true);
      expect(hasMeta(html, "name", "twitter:card")).toBe(true);
      expect(hasMeta(html, "name", "twitter:title")).toBe(true);
      expect(hasMeta(html, "name", "twitter:description")).toBe(true);

      if (seenTitles.has(title)) {
        throw new Error(`Duplicate title "${title}" on ${route} and ${seenTitles.get(title)}`);
      }
      if (seenDescriptions.has(description)) {
        throw new Error(
          `Duplicate description on ${route} and ${seenDescriptions.get(description)}`
        );
      }
      seenTitles.set(title, route);
      seenDescriptions.set(description, route);
    }
  });

  test("listing pages keep the server-rendered title and description in HTML", async () => {
    const res = await request(app).get("/latest-job");
    expect(res.status).toBe(200);
    expect(extractTitle(res.text)).toBe("Latest Govt Jobs 2026 | Sarkari Suchna India");
    expect(extractDescription(res.text)).toMatch(/latest government job forms/i);
    expect(extractH1s(res.text)).toEqual(["Latest Govt Jobs 2026"]);
  });

  test("404 page has a title, description, one H1, and social tags", async () => {
    const res = await request(app).get("/this-page-does-not-exist-seo-phase1");
    expect(res.status).toBe(404);
    expect(extractTitle(res.text)).toMatch(/Page Not Found/);
    expect(extractDescription(res.text).length).toBeGreaterThan(20);
    expect(extractH1s(res.text)).toEqual(["Page Not Found"]);
    expect(hasMeta(res.text, "name", "twitter:card")).toBe(true);
  });
});
