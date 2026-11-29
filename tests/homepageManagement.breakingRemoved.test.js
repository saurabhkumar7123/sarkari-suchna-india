"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("Homepage Management without Breaking News controls", () => {
  const page = read("private/admin-homepage-management.html");
  const js = read("public/assets/js/admin-homepage-management.js");
  const css = read("public/assets/css/admin/homepage-management.css");

  test("the section and jump link are removed while Badges and Small Boxes remain", () => {
    expect(page).not.toMatch(/breaking/i);
    expect(page).toContain("/css/admin/homepage-management.css?v=6");
    expect(page).toContain("/js/admin-homepage-management.js?v=5");
    expect(page).toContain('href="#hp-section-badges"');
    expect(page).toContain('id="hp-section-badges"');
    expect(page).toContain('href="#hp-section-small-boxes"');
    expect(page).toContain('id="hp-section-small-boxes"');
  });

  test("the client no longer renders or mutates Breaking News, and retains other management controls", () => {
    expect(js).not.toMatch(/breaking/i);
    expect(js).toContain('window.adminSafeFetch("/api/admin/homepage-management")');
    expect(js).toContain('renderBadgesList(badges)');
    expect(js).toContain('renderSmallBoxesList(smallBoxes)');
    expect(js).toContain('/api/admin/homepage-management/badges/');
    expect(js).toContain('/api/admin/homepage-management/small-box-slots/');
    expect(css).not.toMatch(/breaking/i);
  });

  test("the existing Breaking News backend route remains available", () => {
    expect(read("server/api/admin/page.routes.js")).toContain("/homepage-management/breaking/:slug");
    expect(read("server/controllers/admin/homepageManagement.controller.js")).toContain("updateBreakingPlacement");
  });
});
