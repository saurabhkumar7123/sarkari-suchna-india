"use strict";

/**
 * Per-source check history (file-backed, like source-policies.json; no migration).
 *
 * Each source keeps its latest 40 entries. A repeated observation is folded into the existing
 * entry instead of a new row:
 *   - a change already recorded under the same dedupe key (same new item / same file fingerprint)
 *     only updates lastDetectedAt and the detection count — retries never create a second event;
 *   - consecutive "no change" / same-error checks update lastCheckedAt and a repeat count.
 * Writes are atomic (temp file + rename) and never throw into the checker.
 */

const fs = require("fs");
const path = require("path");
const logger = require("../../utils/logger");

const DEFAULT_PATH = path.join(__dirname, "../../data/source-check-history.json");
const MAX_PER_SOURCE = 40;

function storePath() {
  return String(process.env.SOURCE_CHECK_HISTORY_PATH || "").trim() || DEFAULT_PATH;
}

function readAll() {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(), "utf8"));
    return parsed && typeof parsed === "object" && parsed.sources && typeof parsed.sources === "object" ? parsed : { version: 1, sources: {} };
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

function clip(v, max = 300) {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function compactItem(item) {
  if (!item || typeof item !== "object") return null;
  const out = {};
  if (item.title) out.title = clip(item.title, 300);
  if (item.link) out.link = clip(item.link, 600);
  if (item.contentHash) out.contentHash = String(item.contentHash).slice(0, 64);
  if (item.byteLength != null) out.byteLength = Number(item.byteLength);
  if (item.metadata && typeof item.metadata === "object") out.metadata = item.metadata;
  return Object.keys(out).length ? out : null;
}

/** Latest observed item of a source (the "previous" side of the next comparison). */
function lastObservation(siteId) {
  const list = readAll().sources[String(siteId)] || [];
  const withItem = list.find((e) => e.current);
  return withItem ? withItem.current : null;
}

function listHistory(siteId, limit = 20) {
  const list = readAll().sources[String(siteId)] || [];
  return list.slice(0, Math.max(1, Math.min(MAX_PER_SOURCE, Number(limit) || 20)));
}

/**
 * @param {number} siteId
 * @param {{ status: string, changeKind?: string|null, reason: string, method: string, contentCompared?: boolean,
 *   checks?: object[], previous?: object|null, current?: object|null, error?: string|null, dedupeKey?: string|null,
 *   trigger?: string }} entry
 * @returns {{ recorded: boolean, duplicate: boolean, entry?: object }}
 */
function recordCheck(siteId, entry, now = new Date()) {
  const id = String(siteId || "");
  if (!id) return { recorded: false, duplicate: false };
  try {
    const data = readAll();
    const list = data.sources[id] || [];
    const at = now.toISOString();
    if (entry.status === "changed" && entry.dedupeKey) {
      const existing = list.find((e) => e.status === "changed" && e.dedupeKey === entry.dedupeKey);
      if (existing) {
        existing.lastDetectedAt = at;
        existing.lastCheckedAt = at;
        existing.detections = (existing.detections || 1) + 1;
        data.sources[id] = list;
        writeAll(data);
        return { recorded: true, duplicate: true, entry: existing };
      }
    }
    const head = list[0];
    const sameAsHead =
      head &&
      entry.status !== "changed" &&
      head.status === entry.status &&
      (head.error || null) === (entry.error ? clip(entry.error, 300) : null) &&
      (head.changeKind || null) === (entry.changeKind || null);
    if (sameAsHead) {
      head.lastCheckedAt = at;
      head.repeats = (head.repeats || 1) + 1;
      if (entry.current) head.current = compactItem(entry.current);
      data.sources[id] = list;
      writeAll(data);
      return { recorded: true, duplicate: false, entry: head };
    }
    const row = {
      checkedAt: at,
      lastCheckedAt: at,
      status: entry.status,
      changeKind: entry.changeKind || null,
      reason: clip(entry.reason, 400),
      method: entry.method || null,
      contentCompared: entry.contentCompared === true,
      checks: Array.isArray(entry.checks) ? entry.checks.slice(0, 8) : [],
      previous: compactItem(entry.previous),
      current: compactItem(entry.current),
      error: entry.error ? clip(entry.error, 300) : null,
      dedupeKey: entry.dedupeKey || null,
      trigger: entry.trigger || null,
      ...(entry.status === "changed" ? { firstDetectedAt: at, lastDetectedAt: at, detections: 1 } : {})
    };
    data.sources[id] = [row, ...list].slice(0, MAX_PER_SOURCE);
    writeAll(data);
    return { recorded: true, duplicate: false, entry: row };
  } catch (err) {
    logger.warn("source-check-history: not recorded", { siteId: id, message: err && err.message });
    return { recorded: false, duplicate: false };
  }
}

module.exports = { recordCheck, listHistory, lastObservation, storePath, MAX_PER_SOURCE };
