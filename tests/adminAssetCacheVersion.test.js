"use strict";

/**
 * Cache-busting for admin scripts whose content changed under an unchanged ?v=.
 * Each entry pins the content hash the script had when its version was set; editing
 * the script without bumping ?v= (and this hash) fails here, so browsers never keep
 * a stale copy under the same URL. Hashes use LF line endings (checkout-independent).
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const sha256 = (text) => crypto.createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");

const PINNED = [
  {
    page: "private/admin-recruitment-review-queue.html",
    url: "/js/admin-recruitment-review-queue.js",
    file: "public/assets/js/admin-recruitment-review-queue.js",
    version: 30,
    sha256: "b8524a1065044631a9f7accff0e2e5d2f50d24daa13dbdee1fa1ab04c1a953e1"
  },
  {
    page: "private/generator.html",
    url: "/js/generator.js",
    file: "public/assets/js/generator.js",
    version: 50,
    sha256: "90bac345d5d99010d37350aeb9af432cba31556bc74202de05dae51a37d8a46b"
  },
  {
    page: "private/generator.html",
    url: "/js/admin-generator-drafts.js",
    file: "public/assets/js/admin-generator-drafts.js",
    version: 20,
    sha256: "2c71b534c70b33d4ca8b2f16f713257219ccff5a804b6c51ad65cf824d462e99"
  },
  {
    page: "private/generator.html",
    url: "/js/admin-shell.js",
    file: "public/assets/js/admin-shell.js",
    version: 22,
    sha256: "ac9c70ca32e1a1b7264d718d07bcf6843607b78a0b8c7cb9d3222e74bbd5d99a"
  },
  {
    page: "private/admin-template-builder.html",
    url: "/js/admin-template-builder.js",
    file: "public/assets/js/admin-template-builder.js",
    version: 24,
    sha256: "efd79cafd53307855b165e0dc157518b6f6e661b18a2756415d096c3c791a318"
  },
  {
    page: "private/admin-recruitments.html",
    url: "/js/admin-standalone-pages.js",
    file: "public/assets/js/admin-standalone-pages.js",
    version: 6,
    sha256: "09b5c04abd03e2c209bd2f977f643d4e5c6200c3b6f4c1f33494d9849cc7a417"
  },
  {
    page: "private/admin-recruitments.html",
    url: "/js/admin-recruitment-page-lifecycle.js",
    file: "public/assets/js/admin-recruitment-page-lifecycle.js",
    version: 5,
    sha256: "bd9a0e4f9cc57456dc1d77ae81ed0e1027a8c15eddb1fe65006d535b7c7eabb6"
  }
];

const versionsOf = (html, url) => [...html.matchAll(new RegExp(`src="${url.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\?v=(\\d+)"`, "g"))].map((m) => Number(m[1]));

describe("admin script cache versions", () => {
  test.each(PINNED)("$url is referenced once at ?v=$version", ({ page, url, version }) => {
    expect(versionsOf(read(page), url)).toEqual([version]);
  });

  test.each(PINNED)("$file content matches the hash pinned for ?v=$version (bump the version when it changes)", ({ file, sha256: pinned }) => {
    expect(sha256(read(file))).toBe(pinned);
  });

  test("retired admin scripts are gone and no admin page still loads them", () => {
    const retired = ["/js/admin-page-manager.js", "/js/trash.js", "/js/dashboard.js"];
    for (const url of retired) expect([url, fs.existsSync(path.join(ROOT, "public/assets", url))]).toEqual([url, false]);
    for (const f of fs.readdirSync(path.join(ROOT, "private")).filter((n) => n.endsWith(".html"))) {
      const html = read(`private/${f}`);
      for (const url of retired) expect([f, url, html.includes(`src="${url}`)]).toEqual([f, url, false]);
    }
  });

  test("script load order is unchanged: shared evidence renderer before the page script", () => {
    const rrq = read("private/admin-recruitment-review-queue.html");
    expect(rrq.indexOf("/js/admin-review-evidence.js")).toBeGreaterThan(-1);
    expect(rrq.indexOf("/js/admin-review-evidence.js")).toBeLessThan(rrq.indexOf("/js/admin-recruitment-review-queue.js"));
    expect(rrq.indexOf("/js/admin-template-review.js")).toBeGreaterThan(-1);
    expect(rrq.indexOf("/js/admin-template-review.js")).toBeLessThan(rrq.indexOf("/js/admin-recruitment-review-queue.js"));
    const tb = read("private/admin-template-builder.html");
    for (const shared of ["/js/admin-review-evidence.js", "/js/admin-template-checklist.js", "/js/admin-date-conflicts.js"]) {
      expect([shared, tb.indexOf(shared) > -1]).toEqual([shared, true]);
      expect([shared, tb.indexOf(shared) < tb.indexOf("/js/admin-template-builder.js")]).toEqual([shared, true]);
    }
    const gen = read("private/generator.html");
    expect(gen.indexOf("/js/generator.js")).toBeLessThan(gen.indexOf("/js/generator-workspace-core.js"));
  });

  test("every admin page uses the bumped shared shell, which loads the current drafts asset", () => {
    const privateDir = path.join(ROOT, "private");
    for (const name of fs.readdirSync(privateDir).filter((entry) => entry.endsWith(".html"))) {
      const html = read(`private/${name}`);
      if (html.includes('src="/js/admin-shell.js')) {
        expect([name, versionsOf(html, "/js/admin-shell.js")]).toEqual([name, [22]]);
      }
    }
    expect(read("public/assets/js/admin-shell.js")).toContain('s.src = "/js/admin-generator-drafts.js?v=20";');
  });

  test("the Generator no longer loads the review / validation panel scripts (they run in Draft Review)", () => {
    const gen = read("private/generator.html");
    for (const url of ["/js/admin-review-evidence.js", "/js/admin-date-conflicts.js", "/js/admin-publish-readiness.js", "/js/admin-template-checklist.js"])
      expect([url, gen.includes(`src="${url}`)]).toEqual([url, false]);
  });
});
