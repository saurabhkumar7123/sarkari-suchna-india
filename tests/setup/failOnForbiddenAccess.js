"use strict";

/**
 * Jest `setupFilesAfterEnv` entry: attributes guard violations to the running test file and fails
 * that file if it attempted a repository write, a `.env` read, or a connection to anything other than
 * the stub Redis/MySQL endpoints. Application code often swallows those errors, so the check runs in
 * afterAll instead of relying on the test to notice.
 * Stub-endpoint attempts (modules that open Redis/MySQL clients at require time) are blocked and
 * reported by the teardown, but do not fail the file.
 */

const { readViolations, setCurrentFile } = require("./guards");
const { isFatalViolation } = require("./testEnv");

const testPath = expect.getState().testPath;
const startedAt = new Date().toISOString();
setCurrentFile(testPath);

afterAll(() => {
  // Child processes cannot see the current file; Jest runs files serially here, so a null file
  // recorded after this file started belongs to it.
  const mine = readViolations().filter(
    (v) => v.file === testPath || (v.file == null && String(v.at) >= startedAt)
  );
  const fatal = mine.filter(isFatalViolation);
  if (fatal.length) {
    const lines = fatal.map((v) => `  ${v.kind} ${v.detail && v.detail.op ? `${v.detail.op} ` : ""}${v.detail && v.detail.target}`);
    throw new Error(`test isolation: ${fatal.length} forbidden access attempt(s) were blocked in this file:\n${lines.join("\n")}`);
  }
});
