"use strict";

/**
 * Proves the Jest isolation layer (tests/setup/*) before any other suite is trusted:
 * real application write paths land in this run's temp root, and forbidden reads/writes/connections
 * fail fast. Deliberate forbidden attempts are wrapped in setProbe() so the teardown does not count them.
 */

const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const express = require("express");
const request = require("supertest");
const { setProbe } = require("./setup/guards");
const { STUB_ENV } = require("./setup/testEnv");

const REPO_ROOT = path.resolve(__dirname, "..");
const RUN_ROOT = process.env.SSI_TEST_RUN_ROOT;

function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function sha256(file) {
  return fs.existsSync(file) ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "ABSENT";
}

function withProbe(fn) {
  setProbe(true);
  try {
    return fn();
  } finally {
    setProbe(false);
  }
}

async function withProbeAsync(fn) {
  setProbe(true);
  try {
    return await fn();
  } finally {
    setProbe(false);
  }
}

function connectOutcome(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve({ connected: true });
    });
    socket.once("error", (err) => resolve({ connected: false, message: err.message, code: err.code }));
  });
}

describe("isolated environment", () => {
  test("run root is a unique temp directory outside the repository", () => {
    expect(RUN_ROOT).toBeTruthy();
    expect(isInside(RUN_ROOT, os.tmpdir())).toBe(true);
    expect(isInside(RUN_ROOT, REPO_ROOT)).toBe(false);
    expect(fs.readFileSync(path.join(RUN_ROOT, ".ssi-test-run-root"), "utf8")).toBe(path.basename(RUN_ROOT));
  });

  test("every data/upload/log override points inside this test file's temp dir", () => {
    const keys = [
      "ENTERPRISE_DATA_DIR",
      "AUTOMATION_CONTROL_PLANE_PATH",
      "AUTOMATION_MASTER_CONTROL_PATH",
      "AUTOMATION_SOURCE_POLICIES_PATH",
      "AUTOMATION_SETTINGS_PATH",
      "SHARED_PREVIEW_STORE_PATH",
      "EDITORIAL_REVIEW_STORE_PATH",
      "RECRUITMENT_OPS_METADATA_PATH",
      "CONTENT_REVIEW_METADATA_PATH",
      "STORAGE_ROOT",
      "LOG_DIR",
      "ADMIN_ACTIVITY_DIR"
    ];
    for (const key of keys) {
      expect(process.env[key]).toBeTruthy();
      expect(isInside(process.env[key], RUN_ROOT)).toBe(true);
    }
  });

  test("secrets and automation flags are absent; services point at stub settings", () => {
    for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "OPENAI_API_KEY", "LOCAL_AI_PROVIDER", "AUTO_PUBLISH_ENABLED"]) {
      expect(process.env[key]).toBeUndefined();
    }
    expect(process.env.REDIS_PORT).toBe(STUB_ENV.REDIS_PORT);
    expect(process.env.DB_PORT).toBe(STUB_ENV.DB_PORT);
    expect(process.env.DB_NAME).toBe(STUB_ENV.DB_NAME);
  });

  test("dotenv is stubbed: config() loads nothing from the repository .env", () => {
    const dotenv = require("dotenv");
    const before = { ...process.env };
    const out = dotenv.config();
    expect(out).toEqual({ parsed: {} });
    expect(process.env).toEqual(before);
    expect(dotenv.parse("A=1\nB=two")).toEqual({ A: "1", B: "two" });
  });
});

describe("application write paths land in the temp root", () => {
  test("automation control plane write goes to the temp store and stays DORMANT", () => {
    const controlPlane = require("../server/config/automationControlPlane");
    const target = controlPlane.resolveStorePath();
    expect(isInside(target, RUN_ROOT)).toBe(true);
    controlPlane.writeControlPlane({ updatedBy: "isolation-test" });
    expect(fs.existsSync(target)).toBe(true);
    const saved = JSON.parse(fs.readFileSync(target, "utf8"));
    expect(saved.mode).toBe("DORMANT");
    expect(Object.values(saved.capabilities).every((v) => v === false)).toBe(true);
  });

  test("enterprise file store (audit log, entity versions) writes to the temp dir", () => {
    const fileStore = require("../server/lib/enterprise/base/fileStore");
    const target = fileStore.resolveStorePath("isolation-sentinel");
    expect(isInside(target, RUN_ROOT)).toBe(true);
    fileStore.writeStore("isolation-sentinel", [{ id: 1, sentinel: true }]);
    expect(fileStore.readStore("isolation-sentinel")).toEqual([{ id: 1, sentinel: true }]);
    expect(fs.existsSync(path.join(REPO_ROOT, "server", "data", "enterprise", "isolation-sentinel.json"))).toBe(false);
  });

  test("media metadata and multer uploads use STORAGE_ROOT, not repository storage/uploads", async () => {
    const realMeta = path.join(REPO_ROOT, "storage", "uploads", "media-meta.json");
    const realMetaBefore = sha256(realMeta);
    const storagePaths = require("../server/config/storagePaths");
    expect(storagePaths.storageRoot).toBe(path.resolve(process.env.STORAGE_ROOT));
    expect(isInside(storagePaths.uploadsRoot, RUN_ROOT)).toBe(true);

    const mediaService = require("../server/services/media.service");
    await mediaService.setMeta("pdf", "isolation-sentinel.pdf", { title: "Isolation sentinel" });
    expect(fs.existsSync(path.join(storagePaths.uploadsRoot, "media-meta.json"))).toBe(true);

    const upload = require("../server/config/multer");
    const app = express();
    app.post("/upload", upload.single("pdf"), (req, res) => res.json({ path: req.file && req.file.path }));
    const res = await request(app)
      .post("/upload")
      .attach("pdf", Buffer.from("%PDF-1.4\n%%EOF\n"), { filename: "sentinel.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(200);
    expect(isInside(res.body.path, path.join(storagePaths.uploadsRoot, "pdf"))).toBe(true);
    expect(fs.existsSync(res.body.path)).toBe(true);
    expect(sha256(realMeta)).toBe(realMetaBefore);
  });

  test("logger writes into LOG_DIR", async () => {
    const logger = require("../server/utils/logger");
    logger.error("isolation sentinel log line");
    await new Promise((r) => setTimeout(r, 200));
    expect(fs.existsSync(path.join(process.env.LOG_DIR, "error.log"))).toBe(true);
  });
});

describe("forbidden operations fail fast", () => {
  test("writing into server/data throws EACCES and creates nothing", () => {
    const target = path.join(REPO_ROOT, "server", "data", "__ssi_isolation_probe__.json");
    const err = withProbe(() => {
      try {
        fs.writeFileSync(target, "{}");
        return null;
      } catch (e) {
        return e;
      }
    });
    expect(err && err.code).toBe("EACCES");
    expect(fs.existsSync(target)).toBe(false);
  });

  test("async writes/deletes inside storage/uploads and logs are rejected", async () => {
    const pdfDir = path.join(REPO_ROOT, "storage", "uploads", "pdf");
    await withProbeAsync(async () => {
      await expect(fs.promises.writeFile(path.join(pdfDir, "__ssi_isolation_probe__.pdf"), "x")).rejects.toMatchObject({ code: "EACCES" });
      await expect(fs.promises.unlink(path.join(pdfDir, "__ssi_isolation_probe__.pdf"))).rejects.toMatchObject({ code: "EACCES" });
      expect(() => fs.createWriteStream(path.join(REPO_ROOT, "logs", "__ssi_isolation_probe__.log"))).toThrow(/blocked/);
    });
  });

  test("reading the real .env is blocked", () => {
    const err = withProbe(() => {
      try {
        fs.readFileSync(path.join(REPO_ROOT, ".env"), "utf8");
        return null;
      } catch (e) {
        return e;
      }
    });
    expect(err && err.code).toBe("EACCES");
    expect(String(err.message)).toMatch(/blocked/);
  });

  test("Redis, MySQL, Ollama and external hosts are refused without a connection", async () => {
    await withProbeAsync(async () => {
      for (const port of [6379, 6380, 3306, 11434, Number(STUB_ENV.REDIS_PORT), Number(STUB_ENV.DB_PORT)]) {
        const out = await connectOutcome(port);
        expect(out.connected).toBe(false);
        expect(out.message).toMatch(/test isolation: outbound connection blocked/);
      }
      const ext = await connectOutcome(443, "ssc.gov.in");
      expect(ext.connected).toBe(false);
      expect(ext.message).toMatch(/blocked/);
      await expect(fetch("https://ssc.gov.in/")).rejects.toThrow();
    });
  });

  test("MySQL pool queries fail without reaching a server", async () => {
    const pool = require("../server/config/db");
    await withProbeAsync(async () => {
      await expect(pool.query("SELECT 1")).rejects.toThrow();
    });
    await pool.end().catch(() => {});
  });

  test("an in-process server (supertest) is still reachable", async () => {
    const app = express();
    app.get("/ping", (req, res) => res.json({ ok: true }));
    const res = await request(app).get("/ping");
    expect(res.body).toEqual({ ok: true });
  });

  test("violation classification: what fails a test file", () => {
    const { isFatalViolation } = require("./setup/testEnv");
    const v = (kind, target, extra = {}) => ({ kind, detail: { target }, ...extra });
    expect(isFatalViolation(v("fs-write", "D:/repo/server/data/x.json"))).toBe(true);
    expect(isFatalViolation(v("env-read", "D:/repo/.env"))).toBe(true);
    expect(isFatalViolation(v("net", "127.0.0.1:3000"))).toBe(true);
    expect(isFatalViolation(v("net", "127.0.0.1:6379"))).toBe(true);
    expect(isFatalViolation(v("net", "ssc.gov.in:443"))).toBe(true);
    expect(isFatalViolation(v("net", `127.0.0.1:${STUB_ENV.REDIS_PORT}`))).toBe(false);
    expect(isFatalViolation(v("net", `127.0.0.1:${STUB_ENV.DB_PORT}`))).toBe(false);
    expect(isFatalViolation(v("fs-write", "D:/repo/server/data/x.json", { probe: true }))).toBe(false);
  });

  test("violations are attributed to the running test file", () => {
    const { readViolations } = require("./setup/guards");
    const mine = readViolations().filter((x) => x.probe && x.file === expect.getState().testPath);
    expect(mine.some((x) => x.kind === "fs-write")).toBe(true);
    expect(mine.some((x) => x.kind === "env-read")).toBe(true);
    expect(mine.some((x) => x.kind === "net")).toBe(true);
  });

  test("child Node processes inherit the guards and the dotenv stub", () => {
    const script = `
      const fs = require("fs"); const net = require("net"); const path = require("path");
      const out = { isolated: process.env.SSI_TEST_ISOLATED, redisPort: process.env.REDIS_PORT };
      try { fs.readFileSync(path.join(${JSON.stringify(REPO_ROOT)}, ".env")); out.envRead = "allowed"; } catch (e) { out.envRead = e.code; }
      try { fs.writeFileSync(path.join(${JSON.stringify(REPO_ROOT)}, "server", "data", "__ssi_isolation_probe__.json"), "{}"); out.write = "allowed"; } catch (e) { out.write = e.code; }
      out.dotenv = JSON.stringify(require(${JSON.stringify(path.join(REPO_ROOT, "node_modules", "dotenv"))}).config());
      const s = net.connect({ host: "127.0.0.1", port: 6379 });
      s.on("connect", () => { out.redis = "connected"; s.destroy(); console.log(JSON.stringify(out)); });
      s.on("error", (e) => { out.redis = e.message; console.log(JSON.stringify(out)); });
    `;
    const res = spawnSync(process.execPath, ["-e", script], {
      env: { ...process.env, SSI_TEST_PROBE: "1" },
      encoding: "utf8",
      timeout: 20000
    });
    expect(res.status).toBe(0);
    const out = JSON.parse(String(res.stdout).trim().split(/\r?\n/).pop());
    expect(out.isolated).toBe("1");
    expect(out.redisPort).toBe(STUB_ENV.REDIS_PORT);
    expect(out.envRead).toBe("EACCES");
    expect(out.write).toBe("EACCES");
    expect(out.dotenv).toBe(JSON.stringify({ parsed: {} }));
    expect(out.redis).toMatch(/blocked/);
    expect(fs.existsSync(path.join(REPO_ROOT, "server", "data", "__ssi_isolation_probe__.json"))).toBe(false);
  });
});
