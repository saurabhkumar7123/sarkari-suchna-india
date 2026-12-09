"use strict";

/**
 * File-backed verification history. No database migration.
 * Written only when an administrator runs verification. Never fetches a website.
 */

const fs = require("fs");
const path = require("path");

const DEFAULT_PATH = path.join(__dirname, "../../data/verification-history.json");
const MAX_PER_SOURCE = 20;

function storePath() {
  return String(process.env.VERIFICATION_HISTORY_PATH || "").trim() || DEFAULT_PATH;
}

function readAll() {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(), "utf8"));
    return parsed && typeof parsed === "object" && parsed.sources && typeof parsed.sources === "object"
      ? parsed
      : { version: 1, sources: {} };
  } catch {
    return { version: 1, sources: {} };
  }
}

function writeAll(data) {
  const file = storePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
  fs.renameSync(tmp, file);
}

function clip(value, max) {
  if (value == null) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function publicVerification(entry) {
  if (!entry) return null;
  const passed = entry.result === "passed";
  return {
    verifiedAt: entry.verifiedAt || null,
    result: passed ? "passed" : "failed",
    resultLabel: passed ? "सफल" : "असफल",
    reason: clip(entry.reason, 400),
    exactUrl: clip(entry.exactUrl, 500),
    hostname: clip(entry.hostname, 200),
    plain: passed
      ? "पिछला सत्यापन सफल रहा। अनुमति फिर भी अपने आप नहीं मिलती।"
      : "पिछला सत्यापन सफल नहीं रहा। अनुमति नहीं दी जा सकती।",
    nextAction: passed
      ? "वेबसाइट चालू हो और URL वही हो, तभी Allow Automatic Monitoring दबाएँ।"
      : "URL या selector ठीक करके दोबारा Verify करें।",
    robots: entry.robots || null,
    httpStatus: entry.httpStatus != null ? entry.httpStatus : null,
    advanced: {
      httpStatus: entry.httpStatus != null ? entry.httpStatus : null,
      qualityGrade: entry.qualityGrade || null,
      robots: entry.robots || null,
      checks: entry.checks || null,
      reasons: Array.isArray(entry.reasons) ? entry.reasons.slice(0, 8) : []
    }
  };
}

function recordVerification(siteId, report) {
  const id = String(siteId || "");
  if (!id || !report || typeof report !== "object") return { recorded: false };
  const data = readAll();
  const list = Array.isArray(data.sources[id]) ? data.sources[id] : [];
  const checks = report.checks && typeof report.checks === "object" ? report.checks : null;
  const selector = checks && checks.selector ? { ok: checks.selector.ok === true, detail: clip(checks.selector.detail || checks.selector.message, 240) } : null;
  const entry = {
    verifiedAt: report.verifiedAt || new Date().toISOString(),
    result: report.safeToActivate === true ? "passed" : "failed",
    reason: clip(report.message || (Array.isArray(report.reasons) ? report.reasons[0] : ""), 400),
    exactUrl: clip(report.exactUrl, 500),
    hostname: clip(report.hostname, 200),
    httpStatus: report.httpStatus != null ? report.httpStatus : null,
    qualityGrade: clip(report.qualityGrade, 40),
    robots: report.robots ? { allowed: report.robots.allowed === true, reason: clip(report.robots.reason, 200) } : null,
    checks: checks
      ? {
          urlSyntax: checks.urlSyntax || null,
          officialHost: checks.officialHost || null,
          robots: checks.robots || null,
          selector,
          httpStatus: checks.httpStatus || null
        }
      : null,
    reasons: Array.isArray(report.reasons) ? report.reasons.slice(0, 8).map((item) => clip(item, 240)) : []
  };
  data.sources[id] = [entry, ...list].slice(0, MAX_PER_SOURCE);
  data.version = 1;
  writeAll(data);
  return { recorded: true, entry: publicVerification(entry) };
}

function getLatest(siteId) {
  const list = readAll().sources[String(siteId)] || [];
  return publicVerification(list[0] || null);
}

function listVerifications(siteId, limit = 10) {
  const list = readAll().sources[String(siteId)] || [];
  return list.slice(0, Math.max(1, Math.min(MAX_PER_SOURCE, Number(limit) || 10))).map(publicVerification);
}

function explainCheck(entry) {
  const row = entry && typeof entry === "object" ? entry : {};
  const status = String(row.status || "").toLowerCase();
  const error = String(row.error || "");
  const reason = String(row.reason || "");
  const blob = `${error} ${reason}`;
  let plain = "जाँच का परिणाम दर्ज है।";
  let nextAction = "जरूरत हो तो Advanced Details खोलें।";
  if (status === "unchanged" || status === "no_change" || /no change/i.test(reason)) {
    plain = "इस जाँच में कोई नया नोटिस नहीं मिला।";
    nextAction = "कोई कार्रवाई ज़रूरी नहीं। अगली निर्धारित जाँच का इंतज़ार करें।";
  } else if (status === "changed") {
    plain = "इस वेबसाइट पर नया बदलाव मिला था।";
    nextAction = "Review Center में देखें। अपने आप पब्लिश नहीं होगा।";
  } else if (/selector/i.test(blob)) {
    plain = "पेज पर चुना हुआ हिस्सा नहीं मिला।";
    nextAction = "Official Sources में selector ठीक करें, फिर दोबारा Verify करें।";
  } else if (/timeout|econn|network|unreachable/i.test(blob)) {
    plain = "वेबसाइट तक पहुँच नहीं हो सकी।";
    nextAction = "कुछ देर बाद फिर जाँचें। इस स्क्रीन ने कोई नई जाँच शुरू नहीं की।";
  } else if (status === "error" || status === "failed" || error) {
    plain = "जाँच पूरी नहीं हो सकी।";
    nextAction = "Advanced Details में कारण देखें, फिर URL या selector ठीक करें।";
  }
  const httpFromChecks = Array.isArray(row.checks)
    ? row.checks.map((item) => (item && item.status != null ? item.status : null)).find((value) => value != null)
    : null;
  return {
    checkedAt: row.checkedAt || row.lastCheckedAt || null,
    status: row.status || null,
    plain,
    nextAction,
    advanced: {
      httpStatus: row.httpStatus != null ? row.httpStatus : httpFromChecks,
      error: clip(error, 400),
      reason: clip(reason, 400),
      trigger: row.trigger || null,
      method: row.method || null,
      checks: Array.isArray(row.checks) ? row.checks.slice(0, 8) : []
    }
  };
}

module.exports = {
  storePath,
  recordVerification,
  getLatest,
  listVerifications,
  explainCheck,
  publicVerification
};
