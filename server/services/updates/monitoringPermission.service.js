"use strict";

/**
 * Explicit administrator permission for automatic monitoring.
 * Membership is the existing LIVE allowlist. This does not approve a website by itself,
 * does not enable a source, and does not fetch the website.
 */

const fs = require("fs");
const { assertSourceMutationsEnabled } = require("./sourceMutationGuard");
const { urlsEqual, resolveOverridesPath } = require("./sourceGovernancePolicy");
const { assertSafeMonitoringUrl, classifyMonitoringSource } = require("./monitoringUrlSafety");
const { getLatest } = require("./verificationHistory.service");

const GRANT = "GRANT_MONITORING";
const REVOKE = "REVOKE_MONITORING";
const REMOVE_PHANTOMS = "REMOVE_PHANTOM_IDS";

function fail(reason, reasonPlain) {
  return { ok: false, changed: false, reason, reasonPlain };
}

function readDocument(filePath = resolveOverridesPath()) {
  if (!fs.existsSync(filePath)) {
    return { readable: true, missing: true, document: {} };
  }
  try {
    const document = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!document || typeof document !== "object" || Array.isArray(document)) {
      return { readable: false, missing: false, document: null };
    }
    return { readable: true, missing: false, document };
  } catch {
    return { readable: false, missing: false, document: null };
  }
}

function rawEntries(document) {
  const ids = document && document.liveMonitoring ? document.liveMonitoring.allowedSourceIds : undefined;
  return Array.isArray(ids) ? ids : [];
}

function isRegisteredId(entry, knownIds) {
  return Number.isInteger(entry) && entry > 0 && knownIds.has(entry);
}

function classifyAllowlist(document, knownIds) {
  const known = knownIds instanceof Set ? knownIds : new Set(knownIds || []);
  const entries = rawEntries(document);
  const registeredIds = entries.filter((entry) => isRegisteredId(entry, known));
  const phantomEntries = entries.filter((entry) => !isRegisteredId(entry, known));
  let reason = null;
  if (!entries.length) reason = "allowlist_empty";
  else if (!entries.every((entry) => Number.isInteger(entry) && entry > 0)) reason = "allowlist_invalid";
  return {
    entries,
    registeredIds: [...new Set(registeredIds)],
    phantomEntries,
    valid: reason == null,
    reason
  };
}

function plainAllowlist(classified) {
  if (!classified.entries.length) {
    return "किसी वेबसाइट को ऑटोमैटिक जाँच की अनुमति नहीं है।";
  }
  if (classified.phantomEntries.length) {
    return `अनुमति सूची में ${classified.phantomEntries.length} ऐसा नंबर है जो किसी पंजीकृत वेबसाइट से मेल नहीं खाता।`;
  }
  if (!classified.valid) return "अनुमति सूची सही नहीं है। कोई वेबसाइट ऑटोमैटिक जाँच में नहीं जाएगी।";
  return `${classified.registeredIds.length} पंजीकृत वेबसाइट अनुमति सूची में है।`;
}

function evaluateGrant(site, verification) {
  if (!site || site.id == null) return fail("source_missing", "वेबसाइट रजिस्ट्री में नहीं मिली। अनुमति नहीं दी गई।");
  const active = site.active === true || Number(site.active) === 1;
  if (!active) {
    return fail("source_inactive", "वेबसाइट चालू नहीं है। पहले Active करें। अनुमति अपने आप नहीं दी गई।");
  }
  const selector = String(site.selector || "").trim();
  if (!selector) return fail("selector_missing", "Selector खाली है। अनुमति नहीं दी गई।");
  if (!verification) {
    return fail("verification_missing", "सफल सत्यापन सेव नहीं है। पहले Verify करें। अनुमति नहीं दी गई।");
  }
  if (verification.result !== "passed") {
    return fail("verification_failed", verification.reason || "सत्यापन सफल नहीं है। अनुमति नहीं दी गई।");
  }
  if (!urlsEqual(site.url, verification.exactUrl)) {
    return fail("url_mismatch", "सेव किया गया सत्यापन इस वेबसाइट के मंज़ूर URL से मेल नहीं खाता। अनुमति नहीं दी गई।");
  }
  if (!verification.robots || verification.robots.allowed !== true) {
    return fail("robots_blocked", "robots नियम ऑटोमैटिक जाँच की अनुमति नहीं देता। अनुमति नहीं दी गई।");
  }
  try {
    assertSafeMonitoringUrl(site.url);
  } catch (err) {
    const code = err && err.code;
    if (code === "MONITORING_URL_PRIVATE") {
      return fail("private_host", "यह पता निजी या आंतरिक नेटवर्क का है। सार्वजनिक पेज ही जुड़ सकता है। अनुमति नहीं दी गई।");
    }
    return fail(code || "url_unsafe", "URL सुरक्षा जाँच पूरी नहीं हुई। अनुमति नहीं दी गई।");
  }
  return { ok: true, changed: false, reason: null, reasonPlain: "शर्तें पूरी हैं। अनुमति दी जा सकती है। जाँच अपने आप शुरू नहीं होगी।" };
}

const HARD_BLOCK_REASONS = new Set([
  "verification_failed",
  "robots_blocked",
  "private_host",
  "url_unsafe",
  "url_mismatch",
  "selector_missing",
  "MONITORING_URL_MALFORMED",
  "MONITORING_URL_PROTOCOL",
  "MONITORING_URL_REQUIRED",
  "MONITORING_URL_HOST"
]);

/**
 * UI permission state from the existing allowlist and grant checks.
 * Does not write the allowlist and does not start a check.
 */
function describeSourcePermission(input = {}) {
  const site = input.site || {};
  const id = Number(site.id);
  const allowlist = input.allowlist || { valid: false, reason: "allowlist_missing", sourceIds: [] };
  const liveIds = Array.isArray(allowlist.sourceIds) ? allowlist.sourceIds.map(Number) : [];
  const recordedIds = Array.isArray(input.recordedSourceIds)
    ? input.recordedSourceIds.map(Number)
    : allowlist.valid === true
      ? liveIds
      : [];
  const granted = Number.isInteger(id) && recordedIds.includes(id);
  const inLiveAllowlist = allowlist.valid === true && Number.isInteger(id) && liveIds.includes(id);
  const liveEligible = input.eligibilityStatus === "OK" && inLiveAllowlist;
  const grant = evaluateGrant(site, input.verification || null);
  const readable = input.allowlistReadable !== false;
  const canGrant = granted !== true && grant.ok === true && readable;
  const canRevoke = granted === true && readable;
  const sourceClass = classifyMonitoringSource(site.url);
  const nextCheckAt = liveEligible ? input.nextCheckAt || null : null;
  let state = "not_granted";
  let statusLabel = "Monitoring Not Allowed";
  let explanation = grant.reasonPlain || "अनुमति नहीं है।";

  if (granted && inLiveAllowlist && input.eligibilityStatus === "OK") {
    state = "active";
    statusLabel = "Monitoring Active / Allowed";
    explanation = nextCheckAt
      ? `This source is on the live allowlist. Next scheduled check: ${nextCheckAt}.`
      : "This source is on the live allowlist and monitoring eligibility checks passed.";
  } else if (granted && !inLiveAllowlist) {
    state = "granted_not_live";
    statusLabel = "Permission Granted — Not Active";
    explanation = allowlist.reason
      ? `Permission is recorded for this source, but it is not in the live allowlist (${allowlist.reason}). Monitoring does not run until the live allowlist is valid and includes this source.`
      : "Permission is recorded for this source, but it is not in the live allowlist. Monitoring does not run.";
  } else if (granted) {
    state = "granted_not_live";
    statusLabel = "Permission Granted — Not Active";
    explanation = input.eligibilityReason
      ? `Permission is on the live allowlist, but monitoring is not active: ${input.eligibilityReason}`
      : "Permission is on the live allowlist, but monitoring is not active.";
  } else if (HARD_BLOCK_REASONS.has(grant.reason)) {
    state = "blocked";
    statusLabel = "Blocked / Verification Failed";
    explanation = grant.reasonPlain || "Verification or safety checks failed. Monitoring cannot be activated.";
  } else if (canGrant) {
    state = "not_granted";
    statusLabel = "Monitoring Not Allowed";
    explanation = "Verification and safety checks passed. Monitoring stays off until an administrator grants permission.";
  } else {
    state = "not_granted";
    statusLabel = "Monitoring Not Allowed";
    explanation = grant.reasonPlain || "Monitoring permission has not been granted.";
  }

  if (!readable && !granted) {
    state = "blocked";
    statusLabel = "Blocked / Verification Failed";
    explanation = "The permission file could not be read. Nothing was changed.";
    return {
      state,
      statusLabel,
      explanation,
      granted: false,
      inLiveAllowlist: false,
      liveEligible: false,
      canGrant: false,
      canRevoke: false,
      grantBlockReason: "policy_file_unreadable",
      revokeBlockReason: "policy_file_unreadable",
      nextCheckAt: null,
      sourceClass
    };
  }

  return {
    state,
    statusLabel,
    explanation,
    granted,
    inLiveAllowlist,
    liveEligible,
    canGrant,
    canRevoke,
    grantBlockReason: canGrant ? null : grant.reason || (granted ? "already_allowed" : "not_eligible"),
    revokeBlockReason: canRevoke ? null : granted ? "policy_file_unreadable" : "permission_not_granted",
    nextCheckAt,
    sourceClass
  };
}

function writeDocument(filePath, document) {
  fs.mkdirSync(require("path").dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(document, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function withAllowlist(filePath, mutate) {
  const loaded = readDocument(filePath);
  if (!loaded.readable) {
    return fail("policy_file_unreadable", "अनुमति फ़ाइल पढ़ी नहीं जा सकी। कुछ नहीं बदला।");
  }
  const document = loaded.document || {};
  const entries = rawEntries(document);
  const result = mutate(entries, document);
  if (!result || result.ok !== true) return result || fail("not_changed", "कुछ नहीं बदला।");
  if (result.changed === true) {
    const next = {
      ...document,
      liveMonitoring: { ...(document.liveMonitoring || {}), allowedSourceIds: result.entries }
    };
    writeDocument(filePath, next);
  }
  return result;
}

function setPermission(site, input, filePath = resolveOverridesPath()) {
  const body = input && typeof input === "object" ? input : {};
  const allow = body.allow === true;
  const confirm = String(body.confirm || "");
  if (allow && confirm !== GRANT) {
    return fail("confirm_required", "अनुमति देने के लिए पुष्टि ज़रूरी है। कुछ नहीं बदला।");
  }
  if (!allow && confirm !== REVOKE) {
    return fail("confirm_required", "अनुमति हटाने के लिए पुष्टि ज़रूरी है। कुछ नहीं बदला।");
  }
  if (allow) assertSourceMutationsEnabled("allow automatic monitoring");
  const verification = allow ? getLatest(site && site.id) : null;
  if (allow) {
    const decision = evaluateGrant(site, verification);
    if (!decision.ok) return decision;
  }
  const id = Number(site && site.id);
  return withAllowlist(filePath, (entries) => {
    const has = entries.some((entry) => entry === id);
    if (allow && has) {
      return { ok: true, changed: false, allowed: true, reason: "already_allowed", reasonPlain: "इस वेबसाइट को पहले से अनुमति है।", entries };
    }
    if (!allow && !has) {
      return { ok: true, changed: false, allowed: false, reason: "already_absent", reasonPlain: "इस वेबसाइट की अनुमति पहले से नहीं है।", entries };
    }
    const next = allow ? entries.concat(id) : entries.filter((entry) => entry !== id);
    return {
      ok: true,
      changed: true,
      allowed: allow,
      reason: allow ? "granted" : "revoked",
      reasonPlain: allow
        ? "ऑटोमैटिक जाँच की अनुमति दे दी गई है। जाँच अभी शुरू नहीं हुई।"
        : "ऑटोमैटिक जाँच की अनुमति हटा दी गई है।",
      entries: next
    };
  });
}

function removePhantomIds(confirmed, knownIds, filePath = resolveOverridesPath()) {
  if (!Array.isArray(confirmed) || !confirmed.length) {
    return fail("confirm_required", "हटाने के लिए नंबर चुनें। कुछ नहीं हटा।");
  }
  const known = knownIds instanceof Set ? knownIds : new Set(knownIds || []);
  return withAllowlist(filePath, (entries) => {
    const classified = classifyAllowlist({ liveMonitoring: { allowedSourceIds: entries } }, known);
    const phantomKeys = new Set(classified.phantomEntries.map((entry) => String(entry)));
    const registeredHit = confirmed.filter((entry) => isRegisteredId(Number(entry), known) || isRegisteredId(entry, known));
    if (registeredHit.length) {
      return fail("not_phantom", "पंजीकृत वेबसाइट का नंबर शामिल था। कुछ नहीं हटा।");
    }
    const unknown = confirmed.filter((entry) => !phantomKeys.has(String(entry)));
    if (unknown.length) {
      return fail("not_phantom", "चुने हुए नंबर अनुमति सूची के गलत नंबर नहीं हैं। कुछ नहीं हटा।");
    }
    const drop = new Set(confirmed.map((entry) => String(entry)));
    const next = entries.filter((entry) => isRegisteredId(entry, known) || !drop.has(String(entry)));
    return {
      ok: true,
      changed: next.length !== entries.length,
      removed: entries.length - next.length,
      reason: "phantoms_removed",
      reasonPlain: "जो नंबर किसी वेबसाइट से मेल नहीं खाते थे, वे अनुमति सूची से हटा दिए गए। कोई वेबसाइट डिलीट नहीं हुई।",
      entries: next
    };
  });
}

module.exports = {
  GRANT,
  REVOKE,
  REMOVE_PHANTOMS,
  readDocument,
  classifyAllowlist,
  plainAllowlist,
  evaluateGrant,
  describeSourcePermission,
  setPermission,
  removePhantomIds
};
