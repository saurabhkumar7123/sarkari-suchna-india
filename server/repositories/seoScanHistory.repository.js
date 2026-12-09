"use strict";

/**
 * File-backed SEO scan history. Stores advisory reports only.
 * Does not write pages, redirects, or the sitemap.
 */

const fs = require("fs");
const path = require("path");

const DEFAULT_DIR = path.join(__dirname, "../data/seo-scans");
const MAX_SCANS = 15;

function resolveDir() {
  const fromEnv = String(process.env.SEO_SCAN_HISTORY_DIR || "").trim();
  return fromEnv || DEFAULT_DIR;
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function indexPath(dir) {
  return path.join(dir, "index.json");
}

function isScanId(id) {
  return /^scan_[a-z0-9]+$/i.test(String(id || ""));
}

function readIndex(dir = resolveDir()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath(dir), "utf8"));
    if (!parsed || !Array.isArray(parsed.scans)) return [];
    return parsed.scans;
  } catch {
    return [];
  }
}

function writeIndex(scans, dir = resolveDir()) {
  ensureDir(dir);
  const file = indexPath(dir);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, scans }, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function reportPath(id, dir) {
  if (!isScanId(id)) return null;
  const root = path.resolve(dir);
  const target = path.resolve(root, `${id}.json`);
  if (path.dirname(target) !== root) return null;
  return target;
}

function saveScan(report, dir = resolveDir()) {
  if (!report || !report.scan || !isScanId(report.scan.id)) {
    const err = new Error("Scan id is missing");
    err.statusCode = 500;
    throw err;
  }
  ensureDir(dir);
  const file = reportPath(report.scan.id, dir);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(report), "utf8");
  fs.renameSync(tmp, file);
  const summary = {
    id: report.scan.id,
    mode: report.scan.mode,
    generatedAt: report.generatedAt,
    pageCount: report.scan.pageCount,
    probe: report.scan.probe,
    actor: report.scan.actor || null,
    summary: report.summary
  };
  const scans = [summary, ...readIndex(dir).filter((item) => item.id !== summary.id)].slice(0, MAX_SCANS);
  const removed = readIndex(dir).filter((item) => !scans.some((kept) => kept.id === item.id));
  writeIndex(scans, dir);
  for (const item of removed) {
    const old = reportPath(item.id, dir);
    if (old && fs.existsSync(old)) fs.unlinkSync(old);
  }
  return summary;
}

function listScans(dir = resolveDir()) {
  return readIndex(dir);
}

function getScan(id, dir = resolveDir()) {
  const file = reportPath(id, dir);
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

module.exports = {
  resolveDir,
  isScanId,
  saveScan,
  listScans,
  getScan
};
