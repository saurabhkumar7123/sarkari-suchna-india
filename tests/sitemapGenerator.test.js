"use strict";

const fs = require("fs");
const path = require("path");
const request = require("supertest");
const {
  staticPaths,
  recruitmentLastmod,
  isPublicSitemapPage,
  canonicalJobSlug,
  resolveStaticLastmod,
  toIsoDate
} = require("../server/lib/sitemapGenerator");
const { allBoardHubs } = require("../server/lib/boardHubs");
const {
  listQualificationHubPaths,
  listStateHubPaths,
  EDITORIAL_STATIC_PATHS
} = require("../server/lib/seo/sitemapCoverage");
const { validateSitemapCoverage } = require("../server/lib/seo/sitemapValidation");
const { buildRobotsTxt } = require("../server/lib/seo/robotsTxt");

describe("sitemapGenerator.staticPaths", () => {
  const baseUrl = "https://www.example.com";
  const entries = staticPaths(baseUrl);
  const locs = entries.map((e) => e.loc);

  it("includes the departments browse page and excludes the redirected categories URL", () => {
    expect(locs).toContain(`${baseUrl}/departments`);
    expect(locs).not.toContain(`${baseUrl}/categories`);
  });

  it("includes every registered board hub URL", () => {
    for (const hub of allBoardHubs()) {
      expect(locs).toContain(`${baseUrl}/department/${hub.slug}`);
    }
  });

  it("includes qualification and state hub URLs", () => {
    for (const hub of listQualificationHubPaths()) {
      expect(locs).toContain(`${baseUrl}${hub.path}`);
    }
    for (const hub of listStateHubPaths()) {
      expect(locs).toContain(`${baseUrl}${hub.path}`);
    }
  });

  it("keeps core static listing routes and excludes search", () => {
    expect(locs).toContain(`${baseUrl}/`);
    expect(locs).toContain(`${baseUrl}/latest-job`);
    expect(locs).toContain(`${baseUrl}/about-us`);
    expect(locs).not.toContain(`${baseUrl}/search`);
    expect(EDITORIAL_STATIC_PATHS).not.toContain("/search");
  });

  it("validates expected coverage without /search", () => {
    const report = validateSitemapCoverage({ locs, baseUrl });
    expect(report.summary.missingCount).toBe(0);
    expect(report.ok).toBe(true);
  });
});

describe("sitemap lastmod and public URL filters", () => {
  it("uses content_updated_at, then updated_at, and never created_at", () => {
    expect(
      recruitmentLastmod({
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-02-02T00:00:00.000Z",
        content_updated_at: "2026-03-03T00:00:00.000Z"
      })
    ).toBe("2026-03-03");
    expect(
      recruitmentLastmod({
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-02-02T00:00:00.000Z",
        content_updated_at: null
      })
    ).toBe("2026-02-02");
    expect(
      recruitmentLastmod({
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: null,
        content_updated_at: null
      })
    ).toBe("");
  });

  it("excludes draft, unpublished, deleted, and reserved slugs", () => {
    expect(isPublicSitemapPage({ slug: "ssc-cgl-2026", deleted: 0, status: "latest job" })).toBe(true);
    expect(isPublicSitemapPage({ slug: "ssc-cgl-2026", deleted: 1, status: "latest job" })).toBe(false);
    expect(isPublicSitemapPage({ slug: "draft-page", deleted: 0, status: "draft" })).toBe(false);
    expect(isPublicSitemapPage({ slug: "hidden-page", deleted: 0, status: "unpublished" })).toBe(false);
    expect(isPublicSitemapPage({ slug: "gone-page", deleted: 0, status: "deleted" })).toBe(false);
    expect(isPublicSitemapPage({ slug: "search", deleted: 0, status: "latest job" })).toBe(false);
    expect(isPublicSitemapPage({ slug: "login", deleted: 0, status: "latest job" })).toBe(false);
  });

  it("canonicalizes job slugs without .html or leading slashes", () => {
    expect(canonicalJobSlug("/ssc-cgl-2026.html")).toBe("ssc-cgl-2026");
  });

  it("uses the static HTML modification date for file-backed pages", async () => {
    const privacyPath = path.join(__dirname, "..", "generated", "static", "privacy-policy.html");
    const expected = toIsoDate(fs.statSync(privacyPath).mtime);
    const lastmod = await resolveStaticLastmod({ path: "/privacy-policy", kind: "editorial_page" }, []);
    expect(lastmod).toBe(expected);
    expect(lastmod).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("uses the newest matching recruitment modification date for listing pages", async () => {
    const lastmod = await resolveStaticLastmod(
      { path: "/result", kind: "editorial_page" },
      [
        { status: "latest job", lastmod: "2026-04-01" },
        { status: "result", lastmod: "2026-05-09" },
        { status: "result", lastmod: "2026-05-02" }
      ]
    );
    expect(lastmod >= "2026-05-09").toBe(true);
  });
});

describe("search query indexing", () => {
  const app = require("../server/app");

  it("keeps search query URLs noindex", async () => {
    const res = await request(app).get("/search?q=ssc");
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/<meta name="robots" content="noindex,follow">/i);
  });

  it("does not change robots.txt search query rules", () => {
    const robots = buildRobotsTxt("https://www.example.com");
    expect(robots).toContain("Disallow: /search?q=");
    expect(robots).toContain("Sitemap: https://www.example.com/sitemap.xml");
  });
});
