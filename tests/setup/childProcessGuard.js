"use strict";

/**
 * Preloaded (via NODE_OPTIONS) into every Node child process started during a Jest run:
 * same network/filesystem guards as the Jest process, and `dotenv` cannot load the real `.env`.
 * Does nothing outside an isolated test run.
 */

if (process.env.SSI_TEST_ISOLATED === "1") {
  const Module = require("module");
  const path = require("path");
  const { installGuards } = require("./guards");

  installGuards();

  try {
    const dotenvPath = require.resolve("dotenv", { paths: [path.join(__dirname, "..", "..")] });
    const stub = new Module(dotenvPath);
    stub.filename = dotenvPath;
    stub.loaded = true;
    stub.exports = require("./dotenvStub");
    require.cache[dotenvPath] = stub;
  } catch {
    /* dotenv not installed: nothing to stub */
  }
}
