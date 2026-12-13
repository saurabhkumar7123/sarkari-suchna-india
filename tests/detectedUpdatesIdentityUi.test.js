"use strict";

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");

describe("Detected Updates card identity UI", () => {
  const monitoringJs = read("public/assets/js/admin-monitoring.js");
  const polishCss = read("public/assets/css/admin/admin-workspace-polish.css");

  test("shows Update/Source IDs without hash prefixes and linkage grid", () => {
    expect(monitoringJs).toContain("Update ID:");
    expect(monitoringJs).toContain("Source:");
    expect(monitoringJs).toContain("Source ID:");
    expect(monitoringJs).toContain('linkCell("Update"');
    expect(monitoringJs).toContain('linkCell("Draft"');
    expect(monitoringJs).toContain('linkCell("Review"');
    expect(monitoringJs).toContain('linkCell("Recruitment"');
    expect(monitoringJs).toContain("Not linked");
    expect(monitoringJs).not.toMatch(/Update #\$\{/);
    expect(monitoringJs).not.toMatch(/Draft #\$\{/);
    expect(monitoringJs).not.toMatch(/Review #\$\{/);
    expect(monitoringJs).not.toMatch(/Recruitment #/);
  });

  test("action labels are compact buttons; destinations unchanged", () => {
    expect(monitoringJs).toContain(">Site</a>");
    expect(monitoringJs).toMatch(/\? "PDF" : "Notice"/);
    expect(monitoringJs).not.toContain("Draft + PDF");
    expect(monitoringJs).not.toContain("pdfUrl=");
    expect(monitoringJs).toContain(">Open Review</a>");
    expect(monitoringJs).toContain('linkCell("Draft"');
    expect(monitoringJs).toContain('reviewParams.set("update_id"');
    expect(monitoringJs).toContain('reviewParams.set("id"');
    expect(monitoringJs).not.toContain("Open Official Site");
    expect(monitoringJs).not.toContain("Open Official PDF");
    expect(monitoringJs).not.toContain('title="${siteHref}"');
    expect(monitoringJs).not.toContain('title="${href}"');
  });

  test("polish CSS includes linkage grid and mobile stack", () => {
    expect(polishCss).toContain(".detected-update__links");
    expect(polishCss).toContain(".detected-update__identity");
    expect(polishCss).toMatch(/grid-template-columns:\s*repeat\(4/);
    expect(polishCss).toMatch(/@media \(max-width: 640px\)[\s\S]*detected-update__links/);
  });
});
