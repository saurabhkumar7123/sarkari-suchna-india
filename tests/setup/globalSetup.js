"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { RUN_ROOT_MARKER, RUN_ROOT_PREFIX, applyIsolatedEnv } = require("./testEnv");

/**
 * Creates one unique temp root per Jest run (outside the repository) and points the real
 * process environment at it, so child processes spawned by tests inherit the isolated settings.
 */
module.exports = async function globalSetup() {
  const name = `${RUN_ROOT_PREFIX}${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const runRoot = path.join(os.tmpdir(), name);
  fs.mkdirSync(runRoot, { recursive: false });
  fs.writeFileSync(path.join(runRoot, RUN_ROOT_MARKER), name, "utf8");
  fs.writeFileSync(path.join(runRoot, "violations.log"), "", "utf8");
  process.env.SSI_TEST_RUN_ROOT = runRoot;
  applyIsolatedEnv(process.env, path.join(runRoot, "shared"));
};
