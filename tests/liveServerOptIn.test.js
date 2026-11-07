"use strict";

/**
 * Proves the default test run cannot reach a live dev server through publicToolsLanding.test.js:
 * the opt-in flag is off in the isolated environment, the live block is registered with
 * describe.skip, and the socket guard refuses the dev-server port unless explicitly opted in.
 * Connection probes below target addresses the guard refuses before any packet is sent.
 */

const fs = require("fs");
const net = require("net");
const path = require("path");
const {
  DEFAULT_LIVE_SERVER_PORT,
  LIVE_SERVER_OPT_IN_ENV,
  LIVE_SERVER_PORT_ENV,
  isLiveServerOptIn,
  liveServerPort
} = require("./helpers/liveServerOptIn");
const { isOptedInLiveServerPort, readViolations, setProbe } = require("./setup/guards");
const { applyIsolatedEnv } = require("./setup/testEnv");

const TOOLS_TEST = path.join(__dirname, "publicToolsLanding.test.js");

function connectOutcome(port, host) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve({ connected: true });
    });
    socket.once("error", (err) => resolve({ connected: false, code: err.code, message: err.message }));
  });
}

async function probe(fn) {
  setProbe(true);
  try {
    return await fn();
  } finally {
    setProbe(false);
  }
}

function withEnv(values, fn) {
  const saved = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === "function") return result.finally(restore);
  restore();
  return result;
}

describe("live dev-server tests are opt-in", () => {
  test("the default test environment has no opt-in", () => {
    expect(process.env[LIVE_SERVER_OPT_IN_ENV]).toBeUndefined();
    expect(isLiveServerOptIn()).toBe(false);
    const env = applyIsolatedEnv({}, path.join(process.env.SSI_TEST_RUN_ROOT, "opt-in-check"));
    expect(env[LIVE_SERVER_OPT_IN_ENV]).toBeUndefined();
  });

  test("only the exact value \"1\" opts in", () => {
    for (const value of [undefined, "", "0", "true", "yes", "on", " 1", "1 "]) {
      expect(isLiveServerOptIn({ [LIVE_SERVER_OPT_IN_ENV]: value })).toBe(false);
    }
    expect(isLiveServerOptIn({ [LIVE_SERVER_OPT_IN_ENV]: "1" })).toBe(true);
  });

  test("live port defaults to 3000 and ignores the generic PORT variable", () => {
    expect(DEFAULT_LIVE_SERVER_PORT).toBe(3000);
    expect(liveServerPort({})).toBe(3000);
    expect(liveServerPort({ PORT: "4000" })).toBe(3000);
    expect(liveServerPort({ [LIVE_SERVER_PORT_ENV]: "3100" })).toBe(3100);
    expect(liveServerPort({ [LIVE_SERVER_PORT_ENV]: "not-a-port" })).toBe(3000);
    expect(liveServerPort({ [LIVE_SERVER_PORT_ENV]: "70000" })).toBe(3000);
  });

  test("publicToolsLanding.test.js only requests the server inside the gated block", () => {
    const src = fs.readFileSync(TOOLS_TEST, "utf8");
    const gate = src.indexOf("describeLiveServer(");
    expect(gate).toBeGreaterThan(-1);
    expect(src).toMatch(/require\("\.\/helpers\/liveServerOptIn"\)/);
    expect(src).not.toMatch(/process\.env\.PORT/);
    const callSites = [...src.matchAll(/fetchStatusAndBody\(/g)].map((m) => m.index);
    const definition = src.indexOf("function fetchStatusAndBody(");
    const calls = callSites.filter((i) => i !== definition + "function ".length);
    expect(calls.length).toBeGreaterThan(0);
    for (const index of calls) expect(index).toBeGreaterThan(gate);
    expect(src.slice(gate)).not.toMatch(/\bdescribe\(/);
    expect((src.match(/describeLiveServer\(/g) || []).length).toBe(1);
  });

  test("without opt-in the guard refuses loopback:3000 before connecting", async () => {
    expect(isOptedInLiveServerPort(3000)).toBe(false);
    const before = readViolations().length;
    const outcome = await probe(() => connectOutcome(3000, "127.0.0.1"));
    expect(outcome).toMatchObject({ connected: false, code: "ECONNREFUSED" });
    expect(outcome.message).toMatch(/test isolation: outbound connection blocked to 127\.0\.0\.1:3000/);
    const added = readViolations().slice(before);
    expect(added.some((v) => v.kind === "net" && v.probe && v.detail.target === "127.0.0.1:3000")).toBe(true);
  });

  test("opt-in allows only the configured loopback port; other hosts and ports stay blocked", async () => {
    await withEnv({ [LIVE_SERVER_OPT_IN_ENV]: "1", [LIVE_SERVER_PORT_ENV]: undefined }, async () => {
      expect(isOptedInLiveServerPort(3000)).toBe(true);
      expect(isOptedInLiveServerPort(3001)).toBe(false);
      expect(isOptedInLiveServerPort(6379)).toBe(false);
      const otherPort = await probe(() => connectOutcome(3001, "127.0.0.1"));
      expect(otherPort.message).toMatch(/test isolation: outbound connection blocked/);
      const remote = await probe(() => connectOutcome(3000, "10.255.255.1"));
      expect(remote.message).toMatch(/test isolation: outbound connection blocked to 10\.255\.255\.1:3000/);
    });
    expect(isOptedInLiveServerPort(3000)).toBe(false);
  });
});
