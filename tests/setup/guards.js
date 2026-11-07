"use strict";

/**
 * Process-wide test guards (installed once per process by isolateLocalState.js and by the
 * child-process preload). They fail fast instead of touching real local state:
 *  - Network: only loopback connections to servers opened by this same process are allowed
 *    (supertest). Everything else (MySQL, Redis, Ollama, external hosts, named pipes) gets an
 *    immediate socket error; no packet leaves the process. Sole exception: with the explicit
 *    SSI_LIVE_SERVER_TESTS=1 opt-in, loopback to SSI_LIVE_SERVER_PORT (default 3000) is allowed.
 *  - Filesystem: any write/delete/rename/mkdir inside the repository throws EACCES, except
 *    `coverage/` and `__snapshots__/`.
 *  - The real repository `.env` cannot be read.
 * Every blocked attempt is appended to `<SSI_TEST_RUN_ROOT>/violations.log` for the teardown report.
 */

const fs = require("fs");
const net = require("net");
const path = require("path");
const { isLiveServerOptIn, liveServerPort } = require("../helpers/liveServerOptIn");

const INSTALLED = Symbol.for("ssi.testGuards.installed");
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const norm = (p) => path.resolve(p).toLowerCase();
const REPO_NORM = norm(REPO_ROOT);
const REAL_ENV_NORM = norm(path.join(REPO_ROOT, ".env"));
const WRITE_ALLOWED_SEGMENTS = ["__snapshots__"];
const WRITE_ALLOWED_PREFIXES = [norm(path.join(REPO_ROOT, "coverage"))];

const orig = {
  appendFileSync: fs.appendFileSync,
  connect: net.Socket.prototype.connect,
  listen: net.Server.prototype.listen
};

const STATE_KEY = Symbol.for("ssi.testGuards.state");
if (!fs[STATE_KEY]) {
  Object.defineProperty(fs, STATE_KEY, {
    value: {
      runRoot: null,
      currentFile: null,
      probe: process.env.SSI_TEST_PROBE === "1",
      ownPorts: new Set(),
      ownPipes: new Set()
    }
  });
}
/** Shared by every copy of this module in the process (Jest loads it once per test file). */
const state = fs[STATE_KEY];

/** Marks violations caused by deliberate isolation probes so they are not counted as failures. */
function setProbe(on) {
  state.probe = Boolean(on);
}

function setCurrentFile(file) {
  state.currentFile = file || null;
}

function readViolations(runRoot = state.runRoot || process.env.SSI_TEST_RUN_ROOT) {
  if (!runRoot) return [];
  try {
    return fs
      .readFileSync(path.join(runRoot, "violations.log"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function recordViolation(kind, detail) {
  const root = state.runRoot || process.env.SSI_TEST_RUN_ROOT;
  if (!root) return;
  try {
    orig.appendFileSync.call(
      fs,
      path.join(root, "violations.log"),
      `${JSON.stringify({
        at: new Date().toISOString(),
        pid: process.pid,
        file: state.currentFile || process.env.SSI_TEST_PARENT_FILE || null,
        kind,
        probe: state.probe,
        detail
      })}\n`
    );
  } catch {
    /* reporting must never break the guard */
  }
}

function toPathString(p) {
  if (p == null || typeof p === "number") return null;
  try {
    if (p instanceof URL) return decodeURIComponent(p.pathname).replace(/^\/([a-z]:)/i, "$1");
    if (Buffer.isBuffer(p)) return p.toString();
    return String(p);
  } catch {
    return null;
  }
}

function isProtectedWriteTarget(p) {
  const s = toPathString(p);
  if (!s) return false;
  const abs = norm(s);
  if (abs !== REPO_NORM && !abs.startsWith(REPO_NORM + path.sep)) return false;
  if (WRITE_ALLOWED_PREFIXES.some((pre) => abs === pre || abs.startsWith(pre + path.sep))) return false;
  const parts = abs.slice(REPO_NORM.length).split(path.sep);
  return !WRITE_ALLOWED_SEGMENTS.some((seg) => parts.includes(seg));
}

function isRealEnvFile(p) {
  const s = toPathString(p);
  return Boolean(s) && norm(s) === REAL_ENV_NORM;
}

function blockedFsError(op, target) {
  recordViolation(op === "read-env" ? "env-read" : "fs-write", { op, target: String(target) });
  const err = new Error(`test isolation: ${op} blocked for ${target}`);
  err.code = "EACCES";
  return err;
}

const WRITE_FLAG_BITS = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_TRUNC;
function isWriteFlag(flags) {
  if (typeof flags === "number") return (flags & WRITE_FLAG_BITS) !== 0;
  return /[wa+]/.test(String(flags || "r"));
}

function wrapAll(name, check) {
  const wrapSync = fs[`${name}Sync`];
  if (typeof wrapSync === "function") {
    fs[`${name}Sync`] = function guardedSync(...args) {
      const hit = check(args);
      if (hit) throw blockedFsError(hit.op || `${name}Sync`, hit.target);
      return wrapSync.apply(this, args);
    };
  }
  const wrapCb = fs[name];
  if (typeof wrapCb === "function") {
    fs[name] = function guardedCb(...args) {
      const hit = check(args);
      if (hit) {
        const err = blockedFsError(hit.op || name, hit.target);
        const cb = args[args.length - 1];
        if (typeof cb === "function") return process.nextTick(cb, err);
        throw err;
      }
      return wrapCb.apply(this, args);
    };
  }
  const wrapP = fs.promises && fs.promises[name];
  if (typeof wrapP === "function") {
    fs.promises[name] = function guardedPromise(...args) {
      const hit = check(args);
      if (hit) return Promise.reject(blockedFsError(hit.op || `promises.${name}`, hit.target));
      return wrapP.apply(this, args);
    };
  }
}

function installFsGuard() {
  const PATH_ARGS = {
    writeFile: [0],
    appendFile: [0],
    mkdir: [0],
    mkdtemp: [0],
    rename: [0, 1],
    unlink: [0],
    rm: [0],
    rmdir: [0],
    copyFile: [1],
    cp: [1],
    truncate: [0],
    symlink: [1],
    link: [1],
    utimes: [0],
    lutimes: [0],
    chmod: [0],
    chown: [0]
  };
  for (const [name, idx] of Object.entries(PATH_ARGS)) {
    wrapAll(name, (args) => {
      const target = idx.map((i) => args[i]).find(isProtectedWriteTarget);
      return target ? { target } : null;
    });
  }
  for (const name of ["readFile"]) {
    wrapAll(name, (args) => (isRealEnvFile(args[0]) ? { op: "read-env", target: args[0] } : null));
  }
  wrapAll("open", (args) => {
    if (isRealEnvFile(args[0])) return { op: "read-env", target: args[0] };
    if (isProtectedWriteTarget(args[0]) && isWriteFlag(args[1])) return { target: args[0] };
    return null;
  });
  const origCreateWriteStream = fs.createWriteStream;
  fs.createWriteStream = function guardedCreateWriteStream(p, ...rest) {
    if (isProtectedWriteTarget(p)) throw blockedFsError("createWriteStream", p);
    return origCreateWriteStream.call(this, p, ...rest);
  };
  const origCreateReadStream = fs.createReadStream;
  fs.createReadStream = function guardedCreateReadStream(p, ...rest) {
    if (isRealEnvFile(p)) throw blockedFsError("read-env", p);
    return origCreateReadStream.call(this, p, ...rest);
  };
}

const LOOPBACK = (h) => {
  const s = String(h || "").toLowerCase().replace(/^\[|\]$/g, "");
  return s === "" || s === "localhost" || s === "::1" || s.startsWith("127.") || s.startsWith("::ffff:127.");
};
const { ownPorts, ownPipes } = state;

/** Explicit opt-in only (tests/helpers/liveServerOptIn.js): one loopback port of a dev server the developer started. */
function isOptedInLiveServerPort(port) {
  return isLiveServerOptIn() && Number(port) === liveServerPort();
}

function installNetGuard() {
  const remember = (server) => {
    const addr = server.address();
    if (addr && typeof addr === "object" && addr.port) ownPorts.add(Number(addr.port));
    else if (typeof addr === "string") ownPipes.add(addr.toLowerCase());
  };
  net.Server.prototype.listen = function guardedListen(...args) {
    this.once("listening", () => remember(this));
    const result = orig.listen.apply(this, args);
    // TCP binds synchronously; supertest connects before "listening" is emitted.
    remember(this);
    return result;
  };

  net.Socket.prototype.connect = function guardedConnect(...args) {
    let opts = args[0];
    if (Array.isArray(opts)) opts = opts[0];
    let host;
    let port;
    let pipe = null;
    if (opts && typeof opts === "object") {
      if (opts.path) pipe = String(opts.path);
      host = opts.host;
      port = opts.port;
    } else if (typeof opts === "string" && !/^\d+$/.test(opts)) {
      pipe = opts;
    } else {
      port = opts;
      host = typeof args[1] === "string" ? args[1] : undefined;
    }
    const allowed = pipe
      ? ownPipes.has(pipe.toLowerCase())
      : LOOPBACK(host) && (ownPorts.has(Number(port)) || isOptedInLiveServerPort(port));
    if (!allowed) {
      const target = pipe ? `pipe:${pipe}` : `${host || "localhost"}:${port}`;
      recordViolation("net", { target });
      const err = new Error(`test isolation: outbound connection blocked to ${target}`);
      err.code = "ECONNREFUSED";
      process.nextTick(() => this.destroy(err));
      return this;
    }
    return orig.connect.apply(this, args);
  };
}

/** Idempotent per OS process: the marker lives on the shared `fs` module, not on Jest's per-file global. */
function installGuards() {
  if (fs[INSTALLED]) return false;
  Object.defineProperty(fs, INSTALLED, { value: true });
  state.runRoot = process.env.SSI_TEST_RUN_ROOT || null;
  installFsGuard();
  installNetGuard();
  return true;
}

module.exports = {
  REPO_ROOT,
  INSTALLED,
  installGuards,
  isOptedInLiveServerPort,
  isProtectedWriteTarget,
  isRealEnvFile,
  readViolations,
  recordViolation,
  setCurrentFile,
  setProbe
};
