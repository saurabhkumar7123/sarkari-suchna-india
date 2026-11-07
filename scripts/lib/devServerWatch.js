"use strict";

/**
 * LOCAL-ONLY restart-on-change supervisor used by `npm run dev` instead of `node --watch`.
 *
 * `node --watch` restarts on every fs.watch event for a loaded module. On Windows with NTFS
 * last-access updates enabled (`fsutil behavior query disablelastaccess` → 0 or 2), merely
 * reading a module whose access time is over an hour old emits such an event — e.g. the first
 * Template Builder "Process PDF" loading the PDF/OCR modules, or an editor search over
 * server/ — and the server is killed mid-request. This supervisor tracks the same module list
 * Node's watch mode uses (`watch:require` / `watch:import` IPC reports) but restarts only when
 * a loaded file's size or mtime actually changed.
 */

const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { spawn } = require("child_process");
const { fileURLToPath } = require("url");

const DEBOUNCE_MS = 200;

function fileSignature(file) {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "missing";
  }
}

function reportedFiles(message) {
  if (!message || typeof message !== "object") return [];
  const out = [];
  if (Array.isArray(message["watch:require"])) out.push(...message["watch:require"]);
  if (Array.isArray(message["watch:import"])) {
    for (const u of message["watch:import"]) {
      if (typeof u === "string" && u.startsWith("file:")) out.push(fileURLToPath(u));
    }
  }
  return out.filter((f) => typeof f === "string" && path.isAbsolute(f));
}

/**
 * @param {{ cwd: string, script: string, env?: object, log?: (msg: string) => void,
 *   spawnImpl?: Function, watchImpl?: Function }} options
 * @returns {EventEmitter & { kill(signal?: string): boolean, killed: boolean, trackedCount(): number }}
 *   Emits "exit" (code, signal) only after kill() — server crashes wait for a real file change.
 */
function startWatchedServer(options) {
  const { cwd, script, log = () => {} } = options;
  const env = { ...(options.env || process.env), WATCH_REPORT_DEPENDENCIES: "1" };
  const spawnImpl = options.spawnImpl || spawn;
  const watchImpl = options.watchImpl || fs.watch;
  const supervisor = new EventEmitter();
  const tracked = new Map();
  const watchers = new Map();
  let child = null;
  let timer = null;
  let pendingChange = null;
  let stopped = false;

  function watchDir(dir) {
    for (const watched of watchers.keys()) {
      if (dir === watched || dir.startsWith(watched + path.sep)) return;
    }
    try {
      const w = watchImpl(dir, { recursive: true }, (_type, name) => {
        if (name) onEvent(path.resolve(dir, String(name)));
      });
      w.on("error", () => {});
      watchers.set(dir, w);
    } catch {
      /* directory vanished or cannot be watched — same as node --watch: ignore */
    }
  }

  function track(file) {
    if (tracked.has(file)) return;
    tracked.set(file, fileSignature(file));
    watchDir(path.dirname(file));
  }

  function onEvent(file) {
    if (stopped || !tracked.has(file)) return;
    if (fileSignature(file) === tracked.get(file)) return;
    pendingChange = pendingChange || file;
    clearTimeout(timer);
    timer = setTimeout(restart, DEBOUNCE_MS);
  }

  function launch() {
    tracked.clear();
    const c = spawnImpl(process.execPath, [script], {
      cwd,
      env,
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      windowsHide: false
    });
    child = c;
    c.on("message", (m) => {
      if (c === child) reportedFiles(m).forEach(track);
    });
    c.once("exit", (code, signal) => {
      if (c !== child) return;
      child = null;
      if (stopped) {
        supervisor.emit("exit", code, signal);
        return;
      }
      log(`Server exited (code ${code == null ? signal : code}) — waiting for a file change before restarting.`);
    });
  }

  function restart() {
    timer = null;
    if (stopped) return;
    const changed = pendingChange ? path.relative(cwd, pendingChange) : "a loaded file";
    pendingChange = null;
    log(`Restarting server — ${changed} changed`);
    const old = child;
    if (!old) return launch();
    child = null;
    old.once("exit", () => {
      if (!stopped) launch();
    });
    old.kill();
  }

  supervisor.killed = false;
  supervisor.kill = (signal) => {
    if (stopped) return false;
    stopped = true;
    supervisor.killed = true;
    clearTimeout(timer);
    for (const w of watchers.values()) {
      try {
        w.close();
      } catch {
        /* ignore */
      }
    }
    watchers.clear();
    if (child) child.kill(signal);
    else setImmediate(() => supervisor.emit("exit", 0, signal || null));
    return true;
  };
  supervisor.trackedCount = () => tracked.size;

  launch();
  return supervisor;
}

module.exports = { startWatchedServer, fileSignature, reportedFiles };
