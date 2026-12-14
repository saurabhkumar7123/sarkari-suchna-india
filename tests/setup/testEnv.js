"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const RUN_ROOT_PREFIX = "ssi-jest-";
const RUN_ROOT_MARKER = ".ssi-test-run-root";
const RUN_ROOT_NAME_RE = /^ssi-jest-\d+-\d+-[0-9a-f]{8}$/;
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const CHILD_PRELOAD = path.join(__dirname, "childProcessGuard.js").replace(/\\/g, "/");

/** Values inherited from a developer shell that tests must never see. */
const SCRUBBED_KEYS = [
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
  "OPENAI_API_KEY",
  "OPENAI_MODEL",
  "LOCAL_AI_PROVIDER",
  "OLLAMA_HOST",
  "OLLAMA_BASE_URL",
  "OLLAMA_MODEL",
  "REDIS_PASSWORD",
  "DB_PASSWORD",
  "DB_PASS",
  "ADMIN_PASS_HASH",
  "DOCUMENT_ANALYSIS_CACHE_DIR",
  "AUTOMATION_MASTER_ENABLED",
  "PRODUCTION_MONITORING_ENABLED",
  "LIVE_CRAWLER_ENABLED",
  "SCHEDULER_ACTIVATION_ENABLED",
  "WORKER_ACTIVATION_ENABLED",
  "CRON_ACTIVATION_ENABLED",
  "AUTO_DRAFT_ENABLED",
  "AUTO_PUBLISH_ENABLED",
  "NOTIFICATION_GATEWAY_ENABLED",
  "TELEGRAM_DELIVERY_ENABLED",
  "RECRUITMENT_PIPELINE_ENABLED"
];

/**
 * Stub service settings. Ports are deliberately non-standard; the socket guard blocks them anyway.
 * JWT_SECRET is a public test-only value.
 */
const STUB_ENV = Object.freeze({
  DB_HOST: "127.0.0.1",
  DB_PORT: "3399",
  DB_USER: "ssi_test_isolated",
  DB_NAME: "ssi_test_isolated",
  DB_CONNECT_TIMEOUT_MS: "1000",
  REDIS_HOST: "127.0.0.1",
  REDIS_PORT: "6399",
  REDIS_DEV_CONNECT_RETRIES: "0",
  JWT_SECRET: "ssi-test-only-jwt-secret-not-used-anywhere-else"
});

const STUB_TARGETS = new Set(
  [STUB_ENV.REDIS_PORT, STUB_ENV.DB_PORT].flatMap((port) => [`127.0.0.1:${port}`, `localhost:${port}`])
);

/** Repository writes, `.env` reads and connections to anything but the stub endpoints fail the test file. */
function isFatalViolation(v) {
  if (!v || v.probe) return false;
  if (v.kind === "fs-write" || v.kind === "env-read") return true;
  if (v.kind === "net") return !STUB_TARGETS.has(String(v.detail && v.detail.target));
  return false;
}

function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Store/log/upload locations for one data directory (all inside `dataRoot`). */
function storeEnvFor(dataRoot) {
  return {
    ENTERPRISE_DATA_DIR: path.join(dataRoot, "server-data", "enterprise"),
    AUTOMATION_CONTROL_PLANE_PATH: path.join(dataRoot, "server-data", "automation-control-plane.json"),
    AUTOMATION_MASTER_CONTROL_PATH: path.join(dataRoot, "server-data", "automation-master-control.json"),
    AUTOMATION_SOURCE_POLICIES_PATH: path.join(dataRoot, "server-data", "source-policies.json"),
    AUTOMATION_SETTINGS_PATH: path.join(dataRoot, "server-data", "automation-settings.json"),
    AUTOMATION_RULES_PATH: path.join(dataRoot, "server-data", "automation-rules.json"),
    SOURCE_CHECK_HISTORY_PATH: path.join(dataRoot, "server-data", "source-check-history.json"),
    SHARED_PREVIEW_STORE_PATH: path.join(dataRoot, "server-data", "shared-previews.json"),
    EDITORIAL_REVIEW_STORE_PATH: path.join(dataRoot, "server-data", "editorial-reviews.json"),
    RECRUITMENT_OPS_METADATA_PATH: path.join(dataRoot, "server-data", "recruitment-ops-metadata.json"),
    CONTENT_REVIEW_METADATA_PATH: path.join(dataRoot, "server-data", "content-review-metadata.json"),
    STORAGE_ROOT: path.join(dataRoot, "storage"),
    LOG_DIR: path.join(dataRoot, "logs"),
    ADMIN_ACTIVITY_DIR: path.join(dataRoot, "admin-activity")
  };
}

function withChildPreload(nodeOptions) {
  const flag = `--require ${CHILD_PRELOAD}`;
  const current = String(nodeOptions || "");
  return current.includes(CHILD_PRELOAD) ? current : `${current} ${flag}`.trim();
}

/** Apply the isolated environment to an env object (real process.env or Jest's per-file copy). */
function applyIsolatedEnv(env, dataRoot) {
  if (!dataRoot || isInside(dataRoot, REPO_ROOT) || path.resolve(dataRoot) === REPO_ROOT) {
    throw new Error(`test isolation: data root must be outside the repository (${dataRoot})`);
  }
  for (const key of SCRUBBED_KEYS) delete env[key];
  Object.assign(env, STUB_ENV, storeEnvFor(dataRoot));
  if (!env.NODE_ENV) env.NODE_ENV = "test";
  env.NODE_OPTIONS = withChildPreload(env.NODE_OPTIONS);
  env.SSI_TEST_ISOLATED = "1";
  return env;
}

function isOwnedRunRoot(dir) {
  if (!dir) return false;
  const resolved = path.resolve(dir);
  if (!isInside(resolved, os.tmpdir())) return false;
  if (isInside(resolved, REPO_ROOT)) return false;
  if (!RUN_ROOT_NAME_RE.test(path.basename(resolved))) return false;
  try {
    const marker = fs.readFileSync(path.join(resolved, RUN_ROOT_MARKER), "utf8").trim();
    return marker === path.basename(resolved);
  } catch {
    return false;
  }
}

module.exports = {
  CHILD_PRELOAD,
  REPO_ROOT,
  RUN_ROOT_MARKER,
  RUN_ROOT_NAME_RE,
  RUN_ROOT_PREFIX,
  SCRUBBED_KEYS,
  STUB_ENV,
  applyIsolatedEnv,
  isFatalViolation,
  isInside,
  isOwnedRunRoot,
  storeEnvFor
};
