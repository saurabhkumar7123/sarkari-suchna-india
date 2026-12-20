"use strict";

/**
 * Manual Workbench / Automation Center / Shared Workspace navigation.
 * Runs the real admin-nav.js markup through the real admin-shell.js active-link logic in a vm
 * sandbox, and checks that every sidebar destination is an existing (auth-protected) route.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const request = require("supertest");
const app = require("../server/app");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const decode = (s) => String(s).replace(/&amp;/g, "&");

function loadNavHtml() {
  const sandbox = { window: {}, document: {}, CustomEvent: function () {} };
  vm.createContext(sandbox);
  vm.runInContext(read("public/assets/js/admin-icons.js"), sandbox);
  vm.runInContext(read("public/assets/js/admin-nav.js"), sandbox);
  return sandbox.window.AdminNav.getNavBodyHtml();
}

function parseNav(html) {
  return html
    .split('<div class="nav-group nav-area')
    .slice(1)
    .map((chunk) => {
      const area = (chunk.match(/data-nav-area="([^"]+)"/) || [])[1];
      const label = decode((chunk.match(/nav-group-label__text">([^<]+)</) || [])[1] || "");
      const links = [...chunk.matchAll(/<a ([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => {
        const attrs = {};
        for (const a of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = decode(a[2]);
        const text = decode((m[2].match(/nav-text__label">([^<]+)</) || m[2].match(/class="nav-text">([^<]+)</) || [])[1] || "");
        return { attrs, label: text };
      });
      return { area, label, links };
    });
}

const GROUPS = parseNav(loadNavHtml());
const ALL_LINKS = GROUPS.flatMap((g) => g.links.map((l) => ({ ...l, area: g.area })));

function classSet() {
  const set = new Set();
  return {
    contains: (c) => set.has(c),
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    toggle: (c, on) => {
      const next = on === undefined ? !set.has(c) : Boolean(on);
      if (next) set.add(c);
      else set.delete(c);
      return next;
    }
  };
}

/** Load admin-shell.js against a fake sidebar built from the real nav and return the active links. */
function activeFor(pathname, hash = "") {
  const sidebar = { querySelectorAll: null };
  const links = GROUPS.flatMap((g) => {
    const group = { getAttribute: (n) => (n === "data-nav-area" ? g.area : null), classList: classSet() };
    return g.links.map((l) => {
      const attrs = { ...l.attrs };
      return {
        label: l.label,
        area: g.area,
        classList: classSet(),
        getAttribute: (n) => (Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null),
        setAttribute: (n, v) => {
          attrs[n] = String(v);
        },
        removeAttribute: (n) => {
          delete attrs[n];
        },
        closest: (sel) => (sel === "#sidebar" ? sidebar : sel === "[data-nav-area]" || sel === ".nav-group" ? group : null),
        querySelector: () => null
      };
    });
  });
  sidebar.querySelectorAll = (sel) => (sel === "a[href*='#']" ? links.filter((l) => l.getAttribute("href").includes("#")) : links);
  const bodyAttrs = {};
  const document = {
    body: {
      classList: classSet(),
      dataset: {},
      setAttribute: (n, v) => {
        bodyAttrs[n] = String(v);
      },
      getAttribute: (n) => (n in bodyAttrs ? bodyAttrs[n] : null),
      contains: () => true,
      appendChild() {},
      insertBefore() {}
    },
    documentElement: { classList: classSet() },
    getElementById: () => null,
    querySelector: (sel) => (sel === "#sidebar a.active" ? links.find((l) => l.classList.contains("active")) || null : null),
    querySelectorAll: (sel) => (sel === "#sidebar a[href]" ? links : []),
    addEventListener() {}
  };
  const window = {
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { pathname, hash: hash ? `#${hash}` : "", search: "" },
    addEventListener() {},
    setTimeout
  };
  const sandbox = { window, document, localStorage: { getItem: () => null, setItem() {} }, console, setTimeout };
  vm.createContext(sandbox);
  vm.runInContext(read("public/assets/js/admin-shell.js"), sandbox);
  return { active: links.filter((l) => l.classList.contains("active")), area: bodyAttrs["data-admin-area"] };
}

describe("Admin areas — sidebar structure", () => {
  test("renders Overview, Manual Workbench, Automation Center, Shared Workspace and Audit & System in order", () => {
    expect(GROUPS.map((g) => [g.area, g.label])).toEqual([
      ["overview", "Overview"],
      ["manual", "Manual Workbench"],
      ["automation", "Automation Center"],
      ["shared", "Shared Workspace"],
      ["system", "Audit & System"]
    ]);
  });

  test("each area links its canonical existing screens", () => {
    const byArea = Object.fromEntries(GROUPS.map((g) => [g.area, g.links.map((l) => [l.label, l.attrs.href])]));
    expect(byArea.manual).toEqual([
      ["My Drafts", "/generator#drafts"],
      ["Preview & Publish", "/generator"]
    ]);
    expect(byArea.automation).toEqual([
      ["Automation Control Center", "/admin/automation-control-center"],
      ["Official Sources", "/admin/monitoring"],
      ["Monitoring Activity", "/admin/monitoring/activity"],
      ["Detected Changes", "/admin/monitoring/updates"],
      ["Matching & Proposals", "/admin/recruitment-review-queue?status=needs_matching&origin=automation"]
    ]);
    expect(ALL_LINKS.filter((l) => l.attrs.href.startsWith("/admin/automation-control-center"))).toHaveLength(1);
    expect(byArea.shared.map(([label]) => label)).toEqual([
      "Review Center",
      "Recruitments",
      "General Pages",
      "Published Pages",
      "Editorial Review",
      "Identity & Stage Rules",
      "Media Library"
    ]);
    expect(ALL_LINKS.some((l) => ["Page Manager", "Trash"].includes(l.label))).toBe(false);
  });

  test("Identity & Stage Rules (the former Matching Rules) lives in Shared Workspace, linked once", () => {
    const rules = ALL_LINKS.filter((l) => l.attrs.href === "/admin/automation-rules");
    expect(rules).toHaveLength(1);
    expect(rules[0].area).toBe("shared");
    expect(rules[0].label).toBe("Identity & Stage Rules");
    expect(ALL_LINKS.some((l) => l.label === "Matching Rules")).toBe(false);
  });

  test("no existing admin destination was dropped from the sidebar", () => {
    const paths = new Set(ALL_LINKS.map((l) => l.attrs.href.split(/[?#]/)[0]));
    for (const p of [
      "/admin/dashboard",
      "/admin/monitoring",
      "/admin/recruitments",
      "/generator",
      "/admin/recruitment-review-queue",
      "/admin/editorial-review",
      "/admin/automation-control-center",
      "/admin/automation-rules",
      "/admin/seo-diagnostics",
      "/admin/activity",
      "/admin/sessions",
      "/admin/media",
      "/admin/homepage-management"
    ]) {
      expect(paths.has(p)).toBe(true);
    }
    // Retired screens are reachable only as redirects into Recruitment Manager, never as sidebar items.
    expect(paths.has("/admin/page-manager")).toBe(false);
    expect(paths.has("/trash")).toBe(false);
    expect(paths.has("/admin/template-builder")).toBe(false);
    expect(paths.has("/admin/draft-templates")).toBe(false);
    expect(ALL_LINKS.some((l) => ["New Extraction", "Extraction Templates", "Draft Templates"].includes(l.label))).toBe(false);
  });

  test("Review Center stays a single screen: the Automation shortcut is a filter link, not a second page", () => {
    const rrq = ALL_LINKS.filter((l) => l.attrs.href.startsWith("/admin/recruitment-review-queue"));
    expect(rrq.map((l) => l.attrs.href).sort()).toEqual([
      "/admin/recruitment-review-queue",
      "/admin/recruitment-review-queue?status=needs_matching&origin=automation"
    ]);
    expect(ALL_LINKS.some((l) => /\/api\//.test(l.attrs.href))).toBe(false);
  });

  test("every sidebar destination is an existing auth-protected page route", async () => {
    const paths = [...new Set(ALL_LINKS.map((l) => l.attrs.href.split(/[?#]/)[0]))];
    for (const p of paths) {
      const res = await request(app).get(p);
      expect([p, res.status]).toEqual([p, 302]);
      expect(res.headers.location).toMatch(/^\/login/);
    }
  });
});

describe("Admin areas — active link and area (real admin-shell.js logic)", () => {
  const cases = [
    ["/admin/dashboard", "", "Dashboard", "overview"],
    ["/generator", "drafts", "My Drafts", "manual"],
    ["/generator", "", "Preview & Publish", "manual"],
    ["/admin/automation-control-center", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/controls", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/advanced", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/gemini-api", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/openai-draft", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/pipeline", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/bot-health", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/health", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/flow-status", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/logs", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/queue", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/insights", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/recruitments", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/reviews", "", "Automation Control Center", "automation"],
    ["/admin/automation-control-center/drafts", "", "Automation Control Center", "automation"],
    ["/admin/monitoring", "", "Official Sources", "automation"],
    ["/admin/monitoring/activity", "", "Monitoring Activity", "automation"],
    ["/admin/monitoring/updates", "", "Detected Changes", "automation"],
    ["/admin/recruitment-review-queue", "", "Review Center", "shared"],
    ["/admin/automation-rules", "", "Identity & Stage Rules", "shared"],
    ["/admin/editorial-review", "", "Editorial Review", "shared"],
    ["/admin/recruitments", "", "Recruitments", "shared"],
    ["/admin/general-pages", "", "General Pages", "shared"],
    ["/admin/published-pages", "", "Published Pages", "shared"],
    ["/admin/activity", "", "Activity", "system"]
  ];

  test.each(cases)("%s #%s → exactly “%s” is active (area %s)", (pathname, hash, label, area) => {
    const result = activeFor(pathname, hash);
    expect(result.active.map((l) => l.label)).toEqual([label]);
    expect(result.area).toBe(area);
  });

  test("the query-string Matching & Proposals shortcut is never the active item", () => {
    const result = activeFor("/admin/recruitment-review-queue");
    expect(result.active.some((l) => l.label === "Matching & Proposals")).toBe(false);
  });
});

describe("Admin areas — page copy and safety wording", () => {
  test("every admin page loads the shared area stylesheet and the current nav/shell scripts", () => {
    // admin-page-manager.html and trash.html are retired (their routes redirect to Recruitment Manager).
    const retired = new Set(["admin-page-manager.html", "trash.html"]);
    const pages = fs.readdirSync(path.join(root, "private")).filter((f) => f.endsWith(".html") && !retired.has(f));
    for (const page of pages) {
      const html = read(`private/${page}`);
      if (!html.includes("/js/admin-nav.js")) continue;
      expect([page, html.includes('href="/css/admin/admin-areas.css?v=3"')]).toEqual([page, true]);
      expect([page, (html.match(/admin-nav\.js\?v=(\d+)/) || [])[1]]).toEqual([page, "43"]);
      expect([page, (html.match(/admin-shell\.js\?v=(\d+)/) || [])[1]]).toEqual([page, "28"]);
    }
  });

  test("Status & Safety keeps the live status, Auto-Publish lock, Telegram and emergency stop", () => {
    const acc = read("private/admin-automation-control-center.html");
    expect(acc).toContain('id="accOverallState">DORMANT / SAFE');
    expect(acc).toContain('id="accAutoPublishStatusBadge">LOCKED OFF');
    expect(acc).toContain('id="accTelegramStatusBadge">OFF');
    expect(acc).toContain('id="accBtnEmergencyStop"');
    expect(acc).not.toContain("While automation is DORMANT / OFF");
    expect(acc).not.toMatch(/[\u0900-\u097F]/);
    expect(acc).not.toMatch(/Enable automation|Turn on auto.?publish/i);
  });

  test("Review Center keeps its decision controls without the explanatory callout", () => {
    const rrq = read("private/admin-recruitment-review-queue.html");
    expect(rrq).not.toContain('class="adm-callout');
    expect(rrq).not.toMatch(/[\u0900-\u097F]/);
    expect(rrq).toContain('data-action="approve"');
    expect(rrq).toContain('id="rrqManualPublishLink"');
    expect(rrq).toContain('id="rrqStatusChips"');
    expect(rrq).toContain('aria-label="Filter by Status"');
    expect(rrq).not.toContain('id="rrqOriginChips"');
    expect(rrq).not.toContain("All origins");
    expect(rrq).not.toContain("Monitoring / Automation");
    expect(rrq).not.toContain('data-rrq-origin=');
    expect(rrq).not.toContain("Manual / Template Builder");
  });

  test("Detected Changes and Template Builder carry no explanatory step guides", () => {
    expect(read("private/admin-monitoring-updates.html")).not.toContain("never creates a review");
    const tb = read("private/admin-template-builder.html");
    expect(tb).not.toContain('id="tbManualSteps"');
    expect(tb).not.toContain('id="tbGuide"');
    expect(tb).not.toMatch(/[\u0900-\u097F]/);
    expect(tb).toContain('data-tab="process"');
  });

  test("the area cue never overwrites a page-managed eyebrow (Template Builder breadcrumbs)", () => {
    const shell = read("public/assets/js/admin-shell.js");
    expect(shell).toContain("if (eyebrow && !eyebrow.id)");
    expect(read("private/admin-template-builder.html")).toContain('id="tbEyebrow"');
  });
});
