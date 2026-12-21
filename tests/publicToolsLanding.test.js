"use strict";

/**
 * Static checks (generated HTML, app.js, search assets) run by default and make no network calls.
 * Live-route checks need a dev server you started yourself and are skipped unless
 * SSI_LIVE_SERVER_TESTS=1 is set (see tests/helpers/liveServerOptIn.js).
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const { describeLiveServer, liveServerPort } = require("./helpers/liveServerOptIn");

const ROOT = path.join(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function fetchStatusAndBody(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port: liveServerPort(),
        path: pathname,
        timeout: 8000
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode, body });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", reject);
  });
}

describe("public Tools landing flow", () => {
  const headerHtml = read("generated/static/header.html");
  const indexHtml = read("generated/static/index.html");
  const toolsIndex = read("generated/tools/index.html");
  const appJs = read("server/app.js");
  const overlayCss = read("public/assets/css/components/search-overlay.css");
  const searchJs = read("public/assets/js/search.js");

  test("shared header has no Tools navigation item (desktop or mobile)", () => {
    expect(headerHtml).not.toMatch(/tools-btn|mobile-tools|toolsMenu|toolsOverlay/);
    expect(headerHtml).not.toMatch(/>\s*Tools\s*</);
    expect(headerHtml).not.toMatch(/Open tools menu/i);
    expect(headerHtml).not.toMatch(/Job Finder|#openFinder/);
  });

  test("homepage SarkariSuchnaIndia Tools links to /tools", () => {
    expect(indexHtml).toMatch(/href="\/tools"/);
    expect(indexHtml).toMatch(/class="home-tools-btn"/);
    expect(indexHtml).toMatch(/SarkariSuchnaIndia Tools/);
    expect(indexHtml).not.toMatch(/class="tools-btn home-tools-btn"/);
  });

  test("tools landing page markup lists existing tools with correct URLs", () => {
    expect(toolsIndex).toMatch(/<h1[^>]*>\s*Sarkari Suchna India Tools\s*<\/h1>/);
    expect(toolsIndex).toMatch(/Age Calculator/);
    expect(toolsIndex).toMatch(/Image Resizer/);
    expect(toolsIndex).toMatch(/href="\/tools\/age-calculator"/);
    expect(toolsIndex).toMatch(/href="\/tools\/image-resizer"/);
    expect(toolsIndex).toMatch(/Open Tool/);
    expect(appJs).toMatch(/app\.get\("\/tools"/);
  });

  test("search overlay polish has no regression", () => {
    expect(overlayCss).toMatch(/max-width\s*:\s*420px/);
    expect(searchJs).toMatch(/e\.target\s*===\s*overlay/);
    expect(searchJs).toMatch(/e\.key\s*!==\s*"Escape"/);
    expect(searchJs).toMatch(/aria-label="Search"/);
  });
});

describeLiveServer("public Tools landing flow (live dev server, opt-in)", () => {
  test("live routes return 200 for tools flow", async () => {
    const home = await fetchStatusAndBody("/");

    expect(home.status).toBe(200);
    expect(home.body).toMatch(/href="\/tools"/);
    expect(home.body).not.toMatch(/class="tools-btn[^"]*mobile-tools"|aria-label="Open tools menu"/);

    const tools = await fetchStatusAndBody("/tools");
    expect(tools.status).toBe(200);
    expect(tools.body).toMatch(/Age Calculator/);
    expect(tools.body).toMatch(/Image Resizer/);
    expect(tools.body).toMatch(/href="\/tools\/age-calculator"/);
    expect(tools.body).toMatch(/href="\/tools\/image-resizer"/);
    expect(tools.body).not.toMatch(/aria-label="Open tools menu"/);

    const age = await fetchStatusAndBody("/tools/age-calculator");
    const image = await fetchStatusAndBody("/tools/image-resizer");
    expect(age.status).toBe(200);
    expect(image.status).toBe(200);

    for (const route of ["/latest-job", "/result", "/admit-card", "/departments"]) {
      const res = await fetchStatusAndBody(route);
      expect(res.status).toBe(200);
      expect(res.body).not.toMatch(/aria-label="Open tools menu"/);
      expect(res.body).not.toMatch(/id="toolsMenu"/);
    }
  });
});
