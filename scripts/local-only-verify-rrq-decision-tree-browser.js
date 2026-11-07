"use strict";

/**
 * Local browser verify — Review Queue decision-tree branches.
 * Uses LOCAL-RRQ-DT fixtures. Does not publish, activate automation, or commit.
 *
 * Run: node scripts/local-only-verify-rrq-decision-tree-browser.js
 */

require("dotenv").config();

const http = require("http");
const fs = require("fs");

const BASE = process.env.UI_BASE || "http://127.0.0.1:3000";

function httpJson(method, urlPath, { headers = {}, body = null, cookieJar = [] } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, BASE);
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname + u.search,
        method,
        headers: {
          Origin: BASE,
          ...(payload
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            : {}),
          ...(cookieJar.length ? { Cookie: cookieJar.join("; ") } : {}),
          ...headers
        }
      },
      (res) => {
        for (const c of res.headers["set-cookie"] || []) {
          const pair = String(c).split(";")[0];
          const key = pair.split("=")[0];
          const idx = cookieJar.findIndex((x) => x.startsWith(`${key}=`));
          if (idx >= 0) cookieJar[idx] = pair;
          else cookieJar.push(pair);
        }
        let raw = "";
        res.on("data", (d) => (raw += d));
        res.on("end", () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json, cookieJar });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function loginCookieJar() {
  const jar = [];
  const auto = await httpJson("POST", "/api/admin/dev-auto-login", { cookieJar: jar, body: {} });
  if (auto.status < 400) return jar;

  const user = process.env.ADMIN_USER || process.env.ADMIN_USERNAME || "";
  const pass = process.env.ADMIN_PASS || process.env.ADMIN_PASSWORD || "";
  if (!user || !pass) {
    throw new Error(`dev-auto-login=${auto.status}; ADMIN_USER/ADMIN_PASS required`);
  }
  const csrf = await httpJson("GET", "/api/admin/csrf", { cookieJar: jar });
  const token =
    (csrf.json &&
      (csrf.json.csrfToken || csrf.json.token || (csrf.json.data && csrf.json.data.csrfToken))) ||
    null;
  const login = await httpJson("POST", "/api/admin/login", {
    cookieJar: jar,
    headers: token ? { "X-CSRF-Token": token } : {},
    body: { username: user, password: pass }
  });
  if (login.status >= 400) throw new Error(`login failed status=${login.status}`);
  return jar;
}

async function measureBranch(page, updateId, clickBranch) {
  await page.goto(`${BASE}/admin/recruitment-review-queue?update_id=${updateId}`, {
    waitUntil: "networkidle2",
    timeout: 60000
  });
  await page.waitForSelector("#rrqDecisionTree", { timeout: 20000 });
  await page.waitForFunction(
    () => {
      const tree = document.getElementById("rrqDecisionTree");
      return tree && !tree.hidden;
    },
    { timeout: 20000 }
  );

  if (clickBranch === "yes" || clickBranch === "no") {
    await page.click(`[data-rrq-branch="${clickBranch}"]`);
    await new Promise((r) => setTimeout(r, 250));
  }

  return page.evaluate(() => {
    const vis = (id) => {
      const el = document.getElementById(id);
      return Boolean(el && !el.hidden);
    };
    const edit = document.getElementById("rrqEditDraftLink");
    const editPub = document.getElementById("rrqEditDraftLinkPublish");
    const pub = document.getElementById("rrqManualPublishLink");
    return {
      relation: vis("rrqStepRelation"),
      attach: vis("rrqStepAttach"),
      alternate: vis("rrqStepAlternate"),
      review: vis("rrqStepReview"),
      frozen: vis("rrqStepFrozen"),
      publish: vis("rrqStepPublish"),
      editHref: edit && !edit.hidden ? edit.getAttribute("href") : null,
      editPubHref: editPub && !editPub.hidden ? editPub.getAttribute("href") : null,
      pubHref: pub && !pub.hidden ? pub.getAttribute("href") : null
    };
  });
}

function pass(name, ok, detail) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

(async () => {
  console.log("\n=== Local RRQ decision-tree browser verify ===\n");
  console.log("BASE:", BASE);

  const jar = await loginCookieJar();

  const list = await httpJson(
    "GET",
    "/api/admin/recruitment-review-queue?search=LOCAL-RRQ-DT&limit=50",
    { cookieJar: jar }
  );
  if (!list.json || list.json.success !== true) {
    throw new Error("Could not list LOCAL-RRQ-DT fixtures — run seed script first");
  }
  const items = Array.isArray(list.json.data) ? list.json.data : [];
  const byTitle = (fragment) => items.find((r) => String(r.title || "").includes(fragment));

  const attach = byTitle("BRANCH Attach");
  const createParent = byTitle("BRANCH CreateParent");
  const underReview = byTitle("BRANCH KeepUnderReview");
  const frozen = byTitle("BRANCH FreezeUnfreeze");
  const approved = byTitle("BRANCH AlreadyApproved");
  const approvePublish = byTitle("BRANCH ApprovePublish");

  if (!attach || !createParent || !frozen || !approved) {
    throw new Error("Missing fixtures. Run: node scripts/local-only-seed-rrq-decision-tree.js");
  }

  const puppeteer = require("puppeteer-core");
  const chrome = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
  ].find((p) => fs.existsSync(p));
  if (!chrome) throw new Error("Chrome/Edge not found");

  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: "new",
    args: ["--no-sandbox", "--window-size=1280,900"]
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  const host = new URL(BASE).hostname;
  await page.setCookie(
    ...jar.map((pair) => {
      const eq = pair.indexOf("=");
      return {
        name: pair.slice(0, eq),
        value: pair.slice(eq + 1),
        domain: host,
        path: "/"
      };
    })
  );

  let allOk = true;

  {
    const m = await measureBranch(page, attach.update_id, null);
    allOk =
      pass(
        "Attach fixture: relation question visible",
        m.relation && !m.attach && !m.alternate && !m.review,
        `relation=${m.relation} attach=${m.attach} alt=${m.alternate}`
      ) && allOk;
  }

  {
    const m = await measureBranch(page, attach.update_id, "yes");
    allOk =
      pass(
        "YES branch: Attach only",
        m.attach && !m.alternate && !m.relation && !m.review,
        `attach=${m.attach} alt=${m.alternate}`
      ) && allOk;
  }

  {
    const m = await measureBranch(page, createParent.update_id, "no");
    allOk =
      pass(
        "NO branch: alternate only",
        m.alternate && !m.attach && !m.relation,
        `alt=${m.alternate} attach=${m.attach}`
      ) && allOk;
  }

  if (underReview) {
    const m = await measureBranch(page, underReview.update_id, null);
    allOk =
      pass(
        "KeepUnderReview fixture: review step",
        m.review && !m.relation && !m.attach && !m.alternate,
        `review=${m.review}`
      ) && allOk;
    if (m.editHref) {
      allOk = pass("Edit Draft uses draftId", /draftId=/.test(m.editHref), m.editHref) && allOk;
    }
  }

  {
    const m = await measureBranch(page, frozen.update_id, null);
    allOk =
      pass(
        "Frozen: Unfreeze only",
        m.frozen && !m.review && !m.relation && !m.attach,
        `frozen=${m.frozen} review=${m.review}`
      ) && allOk;
  }

  {
    const m = await measureBranch(page, approved.update_id, null);
    allOk =
      pass(
        "Approved: publish handoff only",
        m.publish && !m.review && !m.relation,
        `publish=${m.publish} review=${m.review}`
      ) && allOk;
    if (m.editPubHref || m.pubHref) {
      const href = m.editPubHref || m.pubHref;
      allOk = pass("Approved draft link uses draftId", /draftId=/.test(href), href) && allOk;
    }
  }

  if (approvePublish) {
    const m = await measureBranch(page, approvePublish.update_id, null);
    allOk =
      pass(
        "ApprovePublish fixture: review step with Edit Draft",
        m.review && Boolean(m.editHref && /draftId=/.test(m.editHref)),
        `review=${m.review} edit=${m.editHref}`
      ) && allOk;
  }

  await browser.close();
  console.log(allOk ? "\nALL BRANCH CHECKS PASSED\n" : "\nSOME BRANCH CHECKS FAILED\n");
  process.exit(allOk ? 0 : 1);
})().catch((err) => {
  console.error("VERIFY FAILED:", err && err.message ? err.message : err);
  process.exit(1);
});
