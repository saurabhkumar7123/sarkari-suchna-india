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
    version: 48,
    sha256: "7aca5ba2fb748ec984d439380148141bddc09bc6715a90aff6960c5bd4d1b5a3"
  },
  {
    page: "private/generator.html",
    url: "/js/generator.js",
    file: "public/assets/js/generator.js",
    version: 58,
    sha256: "90f913c60a879e7040852a4d3960ce5fb129413767956e44ab72fac5167d4b88"
  },
  {
    page: "private/generator.html",
    url: "/js/admin-generator-drafts.js",
    file: "public/assets/js/admin-generator-drafts.js",
    version: 28,
    sha256: "e0464fce547c866c692fe3e94459bfdef294a56def993ab88b74f8c85430905f"
  },
  {
    page: "private/generator.html",
    url: "/js/admin-shell.js",
    file: "public/assets/js/admin-shell.js",
    version: 28,
    sha256: "751b29eb6d743173507c3e552e359a846df5783da8c2d6f288ad8978bd7acdd5"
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
    version: 12,
    sha256: "0c84a03f068f067514f0613a64894ea1864fbc54f50cf4044dc28499b9b349d4"
  },
  {
    page: "private/admin-recruitments.html",
    url: "/js/admin-recruitment-page-lifecycle.js",
    file: "public/assets/js/admin-recruitment-page-lifecycle.js",
    version: 6,
    sha256: "d4155cb626837d7147f797c1e813366a51fc1b5600f90d3b2734e80755b908bb"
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
    expect(rrq.indexOf("/js/admin-template-review.js")).toBe(-1);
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
        expect([name, versionsOf(html, "/js/admin-shell.js")]).toEqual([name, [28]]);
      }
    }
    expect(read("public/assets/js/admin-shell.js")).toContain('s.src = "/js/admin-generator-drafts.js?v=26";');
  });

  test("the Generator no longer loads the review / validation panel scripts (they run in Draft Review)", () => {
    const gen = read("private/generator.html");
    for (const url of ["/js/admin-review-evidence.js", "/js/admin-date-conflicts.js", "/js/admin-publish-readiness.js", "/js/admin-template-checklist.js"])
      expect([url, gen.includes(`src="${url}`)]).toEqual([url, false]);
  });
});
