"use strict";

const fs = require("fs");
const path = require("path");
const { isOwnedRunRoot } = require("./testEnv");

function readViolations(runRoot) {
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

/**
 * Prints every blocked attempt (failing files are reported by failOnForbiddenAccess.js), then deletes
 * only this run's own temp root. SSI_TEST_KEEP_TMP=1 keeps it for inspection.
 */
module.exports = async function globalTeardown() {
  const runRoot = process.env.SSI_TEST_RUN_ROOT;
  if (!runRoot) return;
  const violations = readViolations(runRoot);
  const counts = {};
  for (const v of violations) {
    const file = v.file ? path.relative(path.resolve(__dirname, "..", ".."), v.file) : "(child process)";
    const key = `${v.probe ? "[probe] " : ""}${v.kind} ${v.detail && v.detail.target} <- ${file}`;
    counts[key] = (counts[key] || 0) + 1;
  }
  const summary = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `  ${n} x ${k}`);
  console.log(`\n[test isolation] run root: ${runRoot}`);
  console.log(`[test isolation] blocked attempts: ${violations.length}${summary.length ? `\n${summary.join("\n")}` : ""}`);

  if (process.env.SSI_TEST_KEEP_TMP === "1") {
    console.log("[test isolation] SSI_TEST_KEEP_TMP=1: temp root kept");
  } else if (isOwnedRunRoot(runRoot)) {
    fs.rmSync(runRoot, { recursive: true, force: true });
  } else {
    console.warn(`[test isolation] temp root not removed (ownership check failed): ${runRoot}`);
  }
};
