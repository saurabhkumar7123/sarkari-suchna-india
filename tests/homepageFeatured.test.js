"use strict";

const fs = require("fs");
const path = require("path");
const {
  mergeFeaturedSectionRows,
  parsePinFeaturedFlag
} = require("../server/lib/homepageFeatured");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("homepage featured vacancies", () => {
  test("featured rows stay first and remaining slots keep latest-first rows", () => {
    const featured = [{ slug: "featured-b" }, { slug: "featured-a" }];
    const latest = [{ slug: "latest-1" }, { slug: "latest-2" }, { slug: "latest-3" }];
    expect(mergeFeaturedSectionRows(featured, latest, 4).map((row) => row.slug)).toEqual([
      "featured-b",
      "featured-a",
      "latest-1",
      "latest-2"
    ]);
  });

  test("featured count is not capped by the homepage section limit", () => {
    const featured = [{ slug: "a" }, { slug: "b" }, { slug: "c" }, { slug: "d" }];
    const latest = [{ slug: "latest-1" }];
    expect(mergeFeaturedSectionRows(featured, latest, 3).map((row) => row.slug)).toEqual([
      "a",
      "b",
      "c",
      "d"
    ]);
  });

  test("pinFeatured query flag accepts homepage client values", () => {
    expect(parsePinFeaturedFlag("1")).toBe(true);
    expect(parsePinFeaturedFlag(true)).toBe(true);
    expect(parsePinFeaturedFlag("0")).toBe(false);
    expect(parsePinFeaturedFlag(undefined)).toBe(false);
  });

  test("homepage SSR and client request featured-first section lists", () => {
    const appJs = read("server/app.js");
    const indexJs = read("public/assets/js/index.js");
    expect(appJs).toMatch(/pinFeatured:\s*true/);
    expect(indexJs).toMatch(/pinFeatured=1/);
  });

  test("listing pages keep the existing latest-first public list", () => {
    const listingJs = read("public/assets/js/listing.js");
    const appJs = read("server/app.js");
    expect(listingJs).not.toMatch(/pinFeatured/);
    expect(appJs).toMatch(/listPages\(\{\s*section:\s*segment,\s*page:\s*1,\s*limit:\s*20\s*\}\)/);
  });

  test("admin homepage management exposes Featured Vacancies controls", () => {
    const html = read("private/admin-homepage-management.html");
    const js = read("public/assets/js/admin-homepage-management.js");
    expect(html).toMatch(/Featured Vacancies/);
    expect(html).toMatch(/hp-section-featured/);
    expect(js).toMatch(/\/api\/admin\/homepage-management\/featured\//);
    expect(js).toMatch(/\/api\/admin\/homepage-management\/featured-order/);
    expect(js).toMatch(/featured-move-up/);
    expect(js).toMatch(/featured-remove/);
  });
});
