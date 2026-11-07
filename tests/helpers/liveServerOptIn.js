"use strict";

/**
 * Opt-in gate for tests that talk to an already running local dev server.
 *
 * Default (flag unset): live-server blocks are registered with `describe.skip`, so no request is
 * made and the isolation guard keeps every non-test socket blocked.
 *
 * Opt in explicitly, only against a server you started yourself:
 *   PowerShell: $env:SSI_LIVE_SERVER_TESTS = "1"; npx jest tests/publicToolsLanding.test.js
 *   bash:       SSI_LIVE_SERVER_TESTS=1 npx jest tests/publicToolsLanding.test.js
 * Optional: SSI_LIVE_SERVER_PORT (default 3000). Only the exact value "1" enables the flag.
 * Tests never start, stop or modify the server; they only send GET requests to loopback.
 */

const LIVE_SERVER_OPT_IN_ENV = "SSI_LIVE_SERVER_TESTS";
const LIVE_SERVER_PORT_ENV = "SSI_LIVE_SERVER_PORT";
const DEFAULT_LIVE_SERVER_PORT = 3000;

function isLiveServerOptIn(env = process.env) {
  return Boolean(env) && env[LIVE_SERVER_OPT_IN_ENV] === "1";
}

function liveServerPort(env = process.env) {
  const port = Number(env && env[LIVE_SERVER_PORT_ENV]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_LIVE_SERVER_PORT;
}

/** `describe` when opted in, otherwise `describe.skip`. */
function describeLiveServer(name, fn) {
  return (isLiveServerOptIn() ? describe : describe.skip)(name, fn);
}

module.exports = {
  DEFAULT_LIVE_SERVER_PORT,
  LIVE_SERVER_OPT_IN_ENV,
  LIVE_SERVER_PORT_ENV,
  describeLiveServer,
  isLiveServerOptIn,
  liveServerPort
};
