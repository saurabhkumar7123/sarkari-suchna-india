"use strict";

const bcrypt = require("bcrypt");

const BCRYPT_HASH_RE = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const PLACEHOLDER_RE = /change_me|default|example|replace_with|placeholder/i;
const DEFAULT_ADMIN_USERNAMES = new Set(["admin", "root", "administrator", "user"]);
const KNOWN_WEAK_PASSWORDS = Object.freeze([
  "123456",
  "12345678",
  "password",
  "admin",
  "admin123",
  "changeme",
  "letmein"
]);

function isDefaultAdminUsername(username) {
  return DEFAULT_ADMIN_USERNAMES.has(String(username || "").trim().toLowerCase());
}

function isProductionEnv(env = process.env) {
  return String(env.NODE_ENV || "").trim() === "production";
}

async function hashMatchesKnownWeakPassword(adminPassHash) {
  for (const candidate of KNOWN_WEAK_PASSWORDS) {
    if (await bcrypt.compare(candidate, adminPassHash)) {
      return true;
    }
  }
  return false;
}

/**
 * Fail closed when auth secrets are missing or unsafe.
 * Test env skips the gate so Jest can boot the app without production secrets.
 * Never includes secret values in thrown errors.
 */
async function assertCriticalAuthSecrets(env = process.env) {
  if (String(env.NODE_ENV || "").trim() === "test") return;

  const jwtSecret = String(env.JWT_SECRET || "").trim();
  const adminUser = String(env.ADMIN_USER || "").trim();
  const adminPassHash = String(env.ADMIN_PASS_HASH || "").trim();

  if (!jwtSecret || jwtSecret.length < 64 || PLACEHOLDER_RE.test(jwtSecret)) {
    throw new Error("Missing or weak JWT_SECRET; refusing to start");
  }
  if (!adminUser || adminUser.length < 3) {
    throw new Error("Missing or invalid ADMIN_USER; refusing to start");
  }
  if (!adminPassHash || !BCRYPT_HASH_RE.test(adminPassHash) || PLACEHOLDER_RE.test(adminPassHash)) {
    throw new Error("Missing or invalid ADMIN_PASS_HASH; refusing to start");
  }

  if (!isProductionEnv(env)) return;

  if (isDefaultAdminUsername(adminUser)) {
    throw new Error("ADMIN_USER must be explicitly configured; refusing default username in production");
  }
  if (await hashMatchesKnownWeakPassword(adminPassHash)) {
    throw new Error("ADMIN_PASS_HASH matches a known insecure default; refusing to start");
  }
}

module.exports = {
  BCRYPT_HASH_RE,
  DEFAULT_ADMIN_USERNAMES,
  assertCriticalAuthSecrets,
  isDefaultAdminUsername,
  isProductionEnv
};
