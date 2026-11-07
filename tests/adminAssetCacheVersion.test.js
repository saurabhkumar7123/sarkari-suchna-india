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
    version: 26,
    sha256: "dec45efc57d88ca1f31f02fdd26ca19d98a8cbd831b9bac049bba37e48278670"
  },
  {
    page: "private/generator.html",
    url: "/js/generator.js",
    file: "public/assets/js/generator.js",
    version: 47,
    sha256: "f2318c921ee5092bf8e59e09c99bb63a6e00d33e9b1929f0f73f56b5fd2e59b9"
  },
  {
    page: "private/generator.html",
    url: "/js/admin-generator-drafts.js",
    file: "public/assets/js/admin-generator-drafts.js",
    version: 15,
    sha256: "54ec2aa9e254321eb0778092434145d1302e2708c12575dd8e69096e016ed0d1"
  },
  {
    page: "private/admin-template-builder.html",
    url: "/js/admin-template-builder.js",
    file: "public/assets/js/admin-template-builder.js",
    version: 17,
    sha256: "830e6667c081d179c00eade8af1003d9992d2fa8aaefca46d88cb9197947118c"
  },
  {
    page: "private/admin-recruitments.html",
    url: "/js/admin-standalone-pages.js",
    file: "public/assets/js/admin-standalone-pages.js",
    version: 4,
    sha256: "5a5f1708dba98c690d0dc6f688587f3d8c2c9817c8fe6481c359b75750f211da"
  },
  {
    page: "private/admin-recruitments.html",
    url: "/js/admin-recruitment-page-lifecycle.js",
    file: "public/assets/js/admin-recruitment-page-lifecycle.js",
    version: 4,
    sha256: "4719c0f3a93fc94bfd1192b1516a6cc709edbfdfb70c031b0cdc75ea03e8189d"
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

  test("the Generator no longer loads the review / validation panel scripts (they run in Draft Review)", () => {
    const gen = read("private/generator.html");
    for (const url of ["/js/admin-review-evidence.js", "/js/admin-date-conflicts.js", "/js/admin-publish-readiness.js", "/js/admin-template-checklist.js"])
      expect([url, gen.includes(`src="${url}`)]).toEqual([url, false]);
  });
});
