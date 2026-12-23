"use strict";

/**
 * Phase 2 high-security regression tests (H1–H8).
 * Isolated Jest: no production DB writes, no network, no secrets printed.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const dns = require("dns");
const request = require("supertest");
const app = require("../server/app");
const { isBlockedIpAddress } = require("../server/services/updates/monitoringIpSafety");
const { isPrivateOrInternalHostname } = require("../server/services/updates/monitoringUrlSafety");
const {
  fetchWithSafeRedirects,
  resolveAndAssertPublicAddresses,
  MonitoringHttpSafetyError
} = require("../server/services/updates/monitoringHttpSafety");
const { buildJobTemplateVariables } = require("../server/utils/templatePlaceholders");
const { getNodeRedisOptions, getIoredisOptions } = require("../server/config/redisConnection");
const {
  evaluateDraftReviewState,
  evaluatePageReviewState
} = require("../server/lib/recruitment/publishReviewGuard");

jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({
  recordEvent: jest.fn().mockResolvedValue({ id: 1 }),
  isReady: jest.fn().mockResolvedValue(false),
  listEvents: jest.fn()
}));

const REPO_ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

function fakeEl(tag) {
  const el = {
    tagName: String(tag || "div").toUpperCase(),
    className: "",
    children: [],
    textContent: "",
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    replaceChildren() {
      this.children = [];
      this.textContent = "";
    }
  };
  return el;
}

function collectText(node) {
  if (!node) return "";
  const own = node.textContent || "";
  const nested = (node.children || []).map(collectText).join("");
  return own + nested;
}

function loadJobDetailRenderer({ search = "", job = null } = {}) {
  const container = fakeEl("section");
  let readyHandler = null;
  const document = {
    readyState: "loading",
    getElementById: (id) => (id === "jobDetailContainer" ? container : null),
    createElement: (tag) => fakeEl(tag),
    addEventListener(type, handler) {
      if (type === "DOMContentLoaded") readyHandler = handler;
    }
  };
  const context = {
    window: { location: { search } },
    document,
    URLSearchParams,
    fetch: async () =>
      job
        ? { ok: true, json: async () => job }
        : { ok: false },
    console
  };
  vm.runInNewContext(read("public/assets/js/job-detail.js"), context);
  return {
    container,
    document,
    async render() {
      if (typeof readyHandler === "function") await readyHandler();
    }
  };
}

describe("H1 stored XSS — public job detail", () => {
  test("job-detail.js never interpolates database fields through innerHTML", () => {
    const src = read("public/assets/js/job-detail.js");
    expect(src).not.toMatch(/innerHTML/);
    expect(src).toMatch(/textContent/);
    expect(src).toMatch(/createElement/);
  });

  test("payloads in job fields are stored as text, not parsed HTML", async () => {
    const payload = '<img src=x onerror=alert(1)>';
    const { container, render } = loadJobDetailRenderer({
      search: "?id=42",
      job: {
        title: payload,
        department: payload,
        qualification: payload,
        state: payload,
        jobType: payload,
        status: payload,
        lastDate: "2026-12-31"
      }
    });
    await render();
    expect(collectText(container)).toContain(payload);
    const walk = (node) => {
      expect(node.tagName).not.toBe("IMG");
      expect(node.tagName).not.toBe("SCRIPT");
      (node.children || []).forEach(walk);
    };
    walk(container);
  });
});

describe("H2 preview API authentication and safe parse fallback", () => {
  test("POST /api/preview-page without a session is rejected", async () => {
    const res = await request(app).post("/api/preview-page").send({
      title: "Preview",
      text: "<script>alert(1)</script>"
    });
    expect(res.status).toBe(401);
    expect(String(res.text || "")).not.toMatch(/<script>alert\(1\)<\/script>/);
  });

  test("preview route requires admin auth, CSRF and a body-size limit", () => {
    const routes = read("server/api/public/misc.routes.js");
    expect(routes).toMatch(/verifyToken/);
    expect(routes).toMatch(/csrfProtection/);
    expect(routes).toMatch(/previewBodySizeLimit/);
    expect(routes).toMatch(/PREVIEW_MAX_BYTES/);
  });

  test("failed section parsing never re-inserts raw user HTML", () => {
    const src = read("server/utils/templatePlaceholders.js");
    expect(src).not.toMatch(/dynamicSections = String\(text \|\| ""\)/);
    expect(src).toMatch(/escapeHtml\(String\(text \|\| ""\)\)/);
    const vars = buildJobTemplateVariables({
      title: "Safe",
      text: "[Section: Short Information]\nHello <script>alert(1)</script>",
      slug: "safe"
    });
    expect(vars.DYNAMIC_SECTIONS).toContain("Hello");
    expect(vars.DYNAMIC_SECTIONS).not.toMatch(/<script>alert\(1\)<\/script>/);
  });

  test("oversized preview bodies are rejected after auth middleware is reached", () => {
    const routes = read("server/api/public/misc.routes.js");
    expect(routes).toMatch(/PREVIEW_MAX_BYTES = 2 \* 1024 \* 1024/);
    expect(routes).toMatch(/status\(413\)/);
  });

  test("generator preview sends the admin CSRF header", () => {
    const src = read("public/assets/js/generator.js");
    expect(src).toMatch(/\/api\/preview-page/);
    expect(src).toMatch(/X-CSRF-Token/);
  });
});

describe("H4 monitoring SSRF — DNS, IP and redirect checks", () => {
  test.each([
    "127.0.0.1",
    "10.0.0.8",
    "192.168.1.9",
    "172.16.0.4",
    "169.254.1.1",
    "0.0.0.0",
    "100.64.0.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:10.1.2.3"
  ])("blocks reserved address %s", (ip) => {
    expect(isBlockedIpAddress(ip)).toBe(true);
  });

  test("public addresses are allowed", () => {
    expect(isBlockedIpAddress("8.8.8.8")).toBe(false);
    expect(isBlockedIpAddress("1.1.1.1")).toBe(false);
  });

  test("mapped IPv6 localhost hostnames are private", () => {
    expect(isPrivateOrInternalHostname("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrInternalHostname("[::1]")).toBe(true);
  });

  test("DNS answers in private space are refused before GET", async () => {
    await expect(
      resolveAndAssertPublicAddresses(new URL("https://ssc.gov.in/notices"), async () => [
        { address: "127.0.0.1", family: 4 }
      ])
    ).rejects.toBeInstanceOf(MonitoringHttpSafetyError);
  });

  test("rebinding-style private redirect resolution is refused", async () => {
    const axios = require("axios");
    jest.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    jest.spyOn(axios, "get").mockResolvedValue({
      status: 302,
      headers: { location: "https://ssc.gov.in/internal" },
      data: ""
    });
    jest
      .spyOn(dns.promises, "lookup")
      .mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }])
      .mockResolvedValueOnce([{ address: "10.0.0.9", family: 4 }]);

    await expect(
      fetchWithSafeRedirects("https://ssc.gov.in/notices", { allowWhenAutomationDormant: true })
    ).rejects.toMatchObject({ blocked: true });
  });
});

describe("H5 Redis authentication is shared", () => {
  test("node-redis and ioredis both receive REDIS_PASSWORD when set", () => {
    const env = {
      REDIS_HOST: "127.0.0.1",
      REDIS_PORT: "6379",
      REDIS_PASSWORD: "phase2-redis-secret",
      REDIS_USERNAME: "ssi"
    };
    const nodeOpts = getNodeRedisOptions(env);
    const ioOpts = getIoredisOptions(env);
    expect(nodeOpts.password).toBe("phase2-redis-secret");
    expect(ioOpts.password).toBe("phase2-redis-secret");
    expect(nodeOpts.username).toBe("ssi");
    expect(ioOpts.username).toBe("ssi");
    expect(read("server/config/redis.js")).toMatch(/getNodeRedisOptions/);
    expect(read("server/services/queue/siteQueue.js")).toMatch(/getIoredisOptions/);
    expect(read("server/jobs/queue.js")).toMatch(/getIoredisOptions/);
    expect(read("server/jobs/worker.js")).toMatch(/getIoredisOptions/);
  });

  test("Redis helpers never print the password", () => {
    expect(read("server/config/redisConnection.js")).not.toMatch(/console\.|logger\./);
    expect(read("server/config/redis.js")).not.toMatch(/logger\.(info|warn|error)\([^)]*password/i);
  });
});

describe("H6 Nginx static responses keep security headers", () => {
  test("every static location repeats security headers and keeps caching", () => {
    const nginx = read("nginx.conf");
    for (const loc of ["/assets/", "/css/", "/js/", "/image/", "/pdf/", "/static/", "/tools/", "/jobs/", "/pages/"]) {
      expect(nginx).toContain(`location ${loc}`);
    }
    expect(nginx).toMatch(/add_header Cache-Control "public, max-age=2592000, immutable"/);
    expect((nginx.match(/X-Content-Type-Options "nosniff"/g) || []).length).toBeGreaterThanOrEqual(9);
    expect((nginx.match(/X-Frame-Options "DENY"/g) || []).length).toBeGreaterThanOrEqual(9);
    expect(nginx).toMatch(/location \^~ \/backups/);
    expect(nginx).toContain("server 127.0.0.1:3000;");
  });
});

describe("H7 review approval fails closed", () => {
  test("missing review rows array is refused", async () => {
    const r = await evaluateDraftReviewState(9, { loadItems: async () => null });
    expect(r).toMatchObject({ ok: false, statusCode: 503, code: "review_state_unavailable" });
  });

  test("unreadable review state is refused", async () => {
    const r = await evaluateDraftReviewState(9, {
      loadItems: async () => {
        throw new Error("review table missing");
      }
    });
    expect(r).toMatchObject({ ok: false, statusCode: 503, code: "review_state_unavailable" });
  });

  test("standalone page review lookup fails closed", async () => {
    const r = await evaluatePageReviewState(
      { pageId: 12, slug: "notice" },
      {
        loadItems: async () => {
          throw new Error("unavailable");
        }
      }
    );
    expect(r).toMatchObject({ ok: false, code: "review_state_unavailable" });
  });

  test("publish loaders no longer treat a missing review table as approval", () => {
    const src = read("server/services/recruitmentReview.service.js");
    expect(src).toMatch(/assertReviewStoreReadable/);
    expect(src).not.toMatch(/if \(!\(await recruitmentReviewRepository\.tableExists\(\)\)\) return \[\]/);
    const controller = read("server/controllers/admin/generator.controller.js");
    expect(controller).toMatch(/evaluatePageReviewState/);
    expect(read("server/lib/recruitment/lifecyclePublishPolicy.js")).toMatch(/autoPublish: false/);
  });
});

describe("H8 backup files are not public", () => {
  test("backup scripts restrict permissions on new dumps only", () => {
    const sh = read("scripts/backup-db.sh");
    expect(sh).toMatch(/umask 077/);
    expect(sh).toMatch(/chmod 700/);
    expect(sh).toMatch(/chmod 600/);
    expect(sh).not.toMatch(/rm -rf .*backups/);
    const ps = read("scripts/backup-db.ps1");
    expect(ps).toMatch(/icacls/);
  });

  test("Node refuses /backups", async () => {
    const res = await request(app).get("/backups/mysql/jobportal.sql.gz");
    expect(res.status).toBe(404);
  });
});
