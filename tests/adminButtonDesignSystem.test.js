"use strict";

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");

describe("Admin shared button design system", () => {
  const css = read("public/assets/css/admin/admin-design-system.css");

  test("every Admin shell loads the current shared button stylesheet", () => {
    const privateDir = path.join(root, "private");
    const adminPages = fs.readdirSync(privateDir)
      .filter((name) => name.endsWith(".html"))
      .map((name) => [name, read(`private/${name}`)])
      .filter(([, html]) => /<body\b[^>]*\badmin-saas-v2\b/i.test(html));

    expect(adminPages.length).toBeGreaterThan(0);
    for (const [name, html] of adminPages) {
      expect([name, /admin-design-system\.css\?v=33/.test(html)]).toEqual([name, true]);
    }
  });

  test("maps common actions to shared primary, secondary, and danger variants", () => {
    for (const selector of [
      ".header-action-btn--primary",
      ".btn-primary",
      ".btn-save",
      ".btn--primary",
      ".btn-tool--draft",
      ".amp-btn--primary",
      ".rom-row-btn--primary",
      ".header-action-btn",
      ".btn-secondary",
      ".btn-edit",
      ".btn-view",
      ".rom-row-btn--success",
      ".header-action-btn--danger",
      ".btn-delete",
      ".row-action-btn--delete",
      ".rom-row-btn--danger",
      ".admin-dialog__btn--danger"
    ]) {
      expect(css).toContain(` ${selector}`);
    }
  });

  test("provides shared focus, disabled, loading, and mobile behavior without restyling tabs", () => {
    expect(css).toContain("button:focus-visible");
    expect(css).toContain("button:disabled");
    expect(css).toContain(".is-loading::after");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("@media (max-width: 600px)");
    expect(css).toContain(":not(.saas-filter-pill)");
    expect(css).toContain(":not([role=\"tab\"])");
  });

  test("Upload preview and file actions use shared secondary and danger variants", () => {
    const uploadHtml = read("private/upload.html");
    const uploadJs = read("public/assets/js/upload.js");
    const uploadCss = read("public/assets/css/admin/upload.css");

    expect(uploadHtml).toContain("upload.css?v=4");
    expect(uploadHtml).toContain("/js/upload.js?v=4");
    expect(uploadJs).toContain('class="btn-secondary btn--sm"');
    expect(uploadJs).toContain('class="btn--danger btn--sm" data-action="delete-file"');
    expect(uploadCss).not.toContain(".actions button:nth-child(3)");
  });
});
