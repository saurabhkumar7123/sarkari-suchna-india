"use strict";

/**
 * Jest `setupFiles` entry: runs before every test file.
 * Installs the process guards and gives the file its own empty data directory, so suites cannot
 * read or write `server/data`, `storage/uploads`, `logs`, or reach MySQL/Redis/Ollama/the internet.
 */

const fs = require("fs");
const path = require("path");
const { installGuards } = require("./guards");
const { applyIsolatedEnv, isOwnedRunRoot } = require("./testEnv");

const runRoot = process.env.SSI_TEST_RUN_ROOT;
if (!runRoot || !isOwnedRunRoot(runRoot)) {
  throw new Error("test isolation: SSI_TEST_RUN_ROOT is missing or invalid; run tests through jest.config.js");
}

installGuards();

// Monitoring fetches resolve DNS at the safety layer. Isolated tests cannot use the network,
// so default lookups to a public documentation address; SSRF tests override this mock.
const dns = require("dns");
const PUBLIC_TEST_LOOKUP = async () => [{ address: "8.8.8.8", family: 4 }];
dns.promises.lookup = PUBLIC_TEST_LOOKUP;

const fileRoot = fs.mkdtempSync(path.join(runRoot, "file-"));
applyIsolatedEnv(process.env, fileRoot);
