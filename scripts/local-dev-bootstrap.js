#!/usr/bin/env node
"use strict";

/**
 * LOCAL-ONLY one-command development bootstrap.
 *
 *   npm run dev
 *     → start .local-mysql if needed → migrate missing schema → verify → server (restarts on real code changes)
 *
 * Modes:
 *   --no-server / --bootstrap  MySQL + migrate + verify (no Node)
 *   --migrate-only             MySQL + migrate + verify
 *   --verify-only              MySQL + schema verify
 *
 * Never connects to production. Never DROP/TRUNCATE. Never auto-seeds RRQ fixtures.
 */

const {
  runLocalDevBootstrap,
  log
} = require("./lib/localDevBootstrap");

function parseArgs(argv) {
  const args = new Set(argv.slice(2));
  if (args.has("--verify-only")) return "verify";
  if (args.has("--migrate-only") || args.has("--no-server") || args.has("--bootstrap")) {
    return "migrate";
  }
  return "full";
}

async function main() {
  const mode = parseArgs(process.argv);
  try {
    await runLocalDevBootstrap({ mode });
    if (mode !== "full") {
      log("Done.");
    }
  } catch (err) {
    console.error(`[LOCAL] FAILED: ${err.message}`);
    if (err.code !== "LOCAL_DEV_BOOTSTRAP_FAILED") {
      console.error(err.stack);
    }
    process.exit(1);
  }
}

main();
