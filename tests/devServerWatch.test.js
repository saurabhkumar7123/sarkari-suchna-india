"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { startWatchedServer, reportedFiles, fileSignature } = require("../scripts/lib/devServerWatch");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await wait(50);
  }
  return false;
}

describe("devServerWatch (local dev restart supervisor)", () => {
  let dir;
  let server;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-devwatch-"));
    fs.writeFileSync(path.join(dir, "dep.js"), "module.exports = 1;\n");
    const hoursAgo = new Date(Date.now() - 3 * 3600 * 1000);
    fs.utimesSync(path.join(dir, "dep.js"), hoursAgo, hoursAgo);
    fs.writeFileSync(
      path.join(dir, "server.js"),
      [
        'const fs = require("fs");',
        'const path = require("path");',
        'require("./dep");',
        'fs.appendFileSync(path.join(__dirname, "starts.log"), process.pid + "\\n");',
        "setInterval(() => {}, 1000);"
      ].join("\n")
    );
  });

  afterEach(async () => {
    if (server && !server.killed) {
      const exited = new Promise((r) => server.once("exit", r));
      server.kill();
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const starts = () => {
    try {
      return fs.readFileSync(path.join(dir, "starts.log"), "utf8").trim().split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  };

  test("reportedFiles reads node watch-mode dependency reports", () => {
    const file = path.join(dir, "dep.js");
    const url = require("url").pathToFileURL(file).href;
    expect(reportedFiles({ "watch:require": [file] })).toEqual([file]);
    expect(reportedFiles({ "watch:import": [url, "node:fs"] })).toEqual([file]);
    expect(reportedFiles({ other: 1 })).toEqual([]);
    expect(fileSignature(path.join(dir, "missing.js"))).toBe("missing");
  });

  test("a change event without a content change (Windows last-access update) does not restart", async () => {
    const listeners = [];
    const watchImpl = (watchedDir, _opts, cb) => {
      listeners.push({ watchedDir, cb });
      return { on() {}, close() {} };
    };
    server = startWatchedServer({ cwd: dir, script: "server.js", env: process.env, watchImpl });
    expect(await waitFor(() => starts() === 1 && server.trackedCount() >= 2 && listeners.length > 0)).toBe(true);

    const fire = () => listeners.forEach((l) => l.cb("change", path.relative(l.watchedDir, path.join(dir, "dep.js"))));
    fs.readFileSync(path.join(dir, "dep.js"), "utf8");
    fire();
    await wait(600);
    expect(starts()).toBe(1);

    fs.writeFileSync(path.join(dir, "dep.js"), "module.exports = 2;\n");
    fire();
    expect(await waitFor(() => starts() === 2)).toBe(true);
  }, 20000);

  test("a real edit of a loaded module restarts the server (real fs.watch)", async () => {
    const logs = [];
    server = startWatchedServer({ cwd: dir, script: "server.js", env: process.env, log: (m) => logs.push(m) });
    expect(await waitFor(() => starts() === 1 && server.trackedCount() >= 2)).toBe(true);

    fs.readFileSync(path.join(dir, "dep.js"), "utf8");
    await wait(800);
    expect(starts()).toBe(1);

    fs.writeFileSync(path.join(dir, "dep.js"), "module.exports = 3;\n");
    expect(await waitFor(() => starts() === 2)).toBe(true);
    expect(logs.some((m) => /Restarting server — dep\.js changed/.test(m))).toBe(true);
  }, 20000);

  test("kill() stops the server and emits exit", async () => {
    server = startWatchedServer({ cwd: dir, script: "server.js", env: process.env });
    expect(await waitFor(() => starts() === 1)).toBe(true);
    const exited = new Promise((r) => server.once("exit", () => r(true)));
    expect(server.kill()).toBe(true);
    expect(await exited).toBe(true);
  }, 15000);
});
