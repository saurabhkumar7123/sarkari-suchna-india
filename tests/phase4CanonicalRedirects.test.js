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
const { canonicalizeSeoUrl, canonicalizePublicOrigin } = require("../server/utils/baseUrl");
const {
  resolvePathRedirect,
  resolveCanonicalOriginRedirect,
  resolveRequestRedirect
} = require("../server/lib/seo/canonicalRedirects");
const { buildRobotsTxt } = require("../server/lib/seo/robotsTxt");

function fakeReq({
  method = "GET",
  host = "www.sarkarisuchnaindia.com",
  path = "/",
  originalUrl,
  https = true
} = {}) {
  return {
    method,
    path,
    originalUrl: originalUrl || path,
    secure: https,
    headers: {
      host,
      "x-forwarded-proto": https ? "https" : "http"
    }
  };
}

function extractCanonical(html) {
  const match = String(html).match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']([^"']+)["'][^>]*>/i)
    || String(html).match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']canonical["'][^>]*>/i);
  return match ? match[1] : "";
}

describe("Phase 4 canonical URLs and redirects", () => {
  test("apex HTTPS requests 301 to the www HTTPS origin and keep the query string", () => {
    const target = resolveCanonicalOriginRedirect(
      fakeReq({
        host: "sarkarisuchnaindia.com",
        path: "/latest-job",
        originalUrl: "/latest-job?page=2",
        https: true
      }),
      "https://www.sarkarisuchnaindia.com"
    );
    expect(target).toBe("https://www.sarkarisuchnaindia.com/latest-job?page=2");
  });

  test("canonical www HTTPS requests are not redirected by host rules", () => {
    const target = resolveCanonicalOriginRedirect(
      fakeReq({
        host: "www.sarkarisuchnaindia.com",
        path: "/latest-job",
        originalUrl: "/latest-job",
        https: true
      }),
      "https://www.sarkarisuchnaindia.com"
    );
    expect(target).toBeNull();
  });

  test("HTTP apex requests 301 to HTTPS www in one hop", () => {
    const target = resolveRequestRedirect(
      fakeReq({
        host: "sarkarisuchnaindia.com",
        path: "/result",
        originalUrl: "/result?x=1",
        https: false
      }),
      { canonicalOrigin: "https://www.sarkarisuchnaindia.com" }
    );
    expect(target).toBe("https://www.sarkarisuchnaindia.com/result?x=1");
  });

  test("localhost is never host-redirected", () => {
    const target = resolveCanonicalOriginRedirect(
      fakeReq({
        host: "localhost:3000",
        path: "/",
        originalUrl: "/",
        https: false
      }),
      "https://www.sarkarisuchnaindia.com"
    );
    expect(target).toBeNull();
  });

  test("/categories permanently redirects to /departments", async () => {
    const res = await request(app).get("/categories?ref=nav");
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe("/departments?ref=nav");

    const followed = await request(app).get("/departments");
    expect(followed.status).toBe(200);
    expect(extractCanonical(followed.text)).toMatch(/^https?:\/\/[^/]+\/departments$/);
    expect(followed.text).toMatch(/<meta property="og:url" content="https?:\/\/[^"]+\/departments">/);
  });

  test("unfiltered /jobs.html permanently redirects to /latest-job", async () => {
    const res = await request(app).get("/jobs.html");
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe("/latest-job");

    const listing = await request(app).get("/latest-job");
    expect(listing.status).toBe(200);
    expect(extractCanonical(listing.text)).toMatch(/^https?:\/\/[^/]+\/latest-job$/);
  });

  test("single taxonomy jobs.html filters still redirect to hub URLs", async () => {
    const res = await request(app).get("/jobs.html?department=ssc");
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe("/department/ssc");
  });

  test("Job Finder multi-filter URLs stay on the finder results page", async () => {
    const res = await request(app).get("/jobs.html?qualification=graduation&state=bihar&source=finder");
    expect(res.status).toBe(200);
    expect(extractCanonical(res.text)).toMatch(/^https?:\/\/[^/]+\/jobs\.html$/);
  });

  test("trailing-slash public URLs 301 to the slashless canonical path", async () => {
    const res = await request(app).get("/latest-job/?page=2");
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe("/latest-job?page=2");

    const slashless = await request(app).get("/latest-job?page=2");
    expect(slashless.status).toBe(200);
  });

  test("root URL is not trailing-slash redirected", async () => {
    const res = await request(app).get("/");
    expect(res.status).toBe(200);
  });

  test("combined apex, trailing slash, and duplicate path resolve in one hop", () => {
    const target = resolveRequestRedirect(
      fakeReq({
        host: "sarkarisuchnaindia.com",
        path: "/categories/",
        originalUrl: "/categories/?tab=states",
        https: true
      }),
      { canonicalOrigin: "https://www.sarkarisuchnaindia.com" }
    );
    expect(target).toBe("https://www.sarkarisuchnaindia.com/states");
  });

  test("canonical tags on public pages are absolute", async () => {
    for (const route of ["/", "/latest-job", "/departments", "/contact-us", "/privacy-policy"]) {
      const res = await request(app).get(route);
      expect(res.status).toBe(200);
      const canonical = extractCanonical(res.text);
      expect(canonical).toMatch(/^https?:\/\//);
      expect(canonical.endsWith("/")).toBe(route === "/");
      if (route !== "/") expect(canonical.endsWith("/")).toBe(false);
    }
  });

  test("SEO URL helper rewrites apex and HTTP URLs to HTTPS www", () => {
    expect(canonicalizePublicOrigin("https://sarkarisuchnaindia.com")).toBe(
      "https://www.sarkarisuchnaindia.com"
    );
    expect(
      canonicalizeSeoUrl("http://sarkarisuchnaindia.com/latest-job/", "https://www.sarkarisuchnaindia.com")
    ).toBe("https://www.sarkarisuchnaindia.com/latest-job");
    expect(
      canonicalizeSeoUrl("https://www.example.com/police-1", "https://www.sarkarisuchnaindia.com")
    ).toBe("https://www.sarkarisuchnaindia.com/police-1");
  });

  test("path helper maps duplicate and slash URLs without looping", () => {
    expect(resolvePathRedirect("/about", new URLSearchParams())).toBe("/about-us");
    expect(resolvePathRedirect("/categories", new URLSearchParams())).toBe("/departments");
    expect(resolvePathRedirect("/departments", new URLSearchParams())).toBeNull();
    expect(resolvePathRedirect("/latest-job/", new URLSearchParams("page=2"))).toBe("/latest-job?page=2");
    expect(resolvePathRedirect("/latest-job", new URLSearchParams("page=2"))).toBeNull();
    expect(resolvePathRedirect("/", new URLSearchParams())).toBeNull();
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
