"use strict";

/**
 * Append-only log of scheduled monitoring checks that already ran.
 * No database table. The file is created on the server that runs the worker.
 * Retention: newest 2000 scheduled checks from the last 14 days.
 * Writing never changes check results, and failures to write are swallowed.
 */

const fs = require("fs");
const path = require("path");
const logger = require("../../utils/logger");

const DEFAULT_PATH = path.join(__dirname, "../../data/monitoring-capacity-log.jsonl");
const DEFAULT_MAX = 2000;
const DEFAULT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MIN_P95 = 5;
const MIN_CAPACITY_SAMPLES = 5;
const PRESSURE_WAIT_MS = 10000;
const HEALTHY_WAIT_MS = 2000;
const SPARE_CPU = 80;

function storePath() {
  return String(process.env.MONITORING_CAPACITY_LOG_PATH || "").trim() || DEFAULT_PATH;
}

function maxSamples() {
  const n = Number(process.env.MONITORING_CAPACITY_LOG_MAX || DEFAULT_MAX);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_MAX;
}

function maxAgeMs() {
  const n = Number(process.env.MONITORING_CAPACITY_LOG_MAX_AGE_MS || DEFAULT_MAX_AGE_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_AGE_MS;
}

function finiteOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function integerOrNull(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function classifyCheckOutcome(result) {
  if (!result || typeof result !== "object") return "failed";
  if (result.blocked === true || result.policySkip === true) return "blocked";
  const reason = String(result.reason || "");
  if (result.invalid === true && /robots_denied|access_denied|policy_rejection|policy_blocked|not_allowlisted|live_allowlist/.test(reason)) {
    return "blocked";
  }
  if (result.invalid === true) return "failed";
  return "success";
}

function normalizeSample(input) {
  if (!input || typeof input !== "object") return null;
  const siteId = Number(input.siteId);
  const outcome = input.outcome === "success" || input.outcome === "failed" || input.outcome === "blocked" ? input.outcome : null;
  if (!Number.isInteger(siteId) || siteId <= 0 || !outcome) return null;
  const at = input.at ? new Date(input.at) : new Date();
  if (!Number.isFinite(at.getTime())) return null;
  return {
    v: 1,
    at: at.toISOString(),
    siteId,
    trigger: "scheduled_check",
    outcome,
    httpMs: finiteOrNull(input.httpMs),
    parseMs: finiteOrNull(input.parseMs),
    jobMs: finiteOrNull(input.jobMs),
    queueWaitMs: finiteOrNull(input.queueWaitMs),
    cpuPct: finiteOrNull(input.cpuPct),
    availableRamMb: finiteOrNull(input.availableRamMb),
    swapUsedMb: finiteOrNull(input.swapUsedMb),
    activeJobs: integerOrNull(input.activeJobs),
    waitingJobs: integerOrNull(input.waitingJobs),
    workerConcurrency: integerOrNull(input.workerConcurrency),
    platform: input.platform ? String(input.platform).slice(0, 32) : null
  };
}

function appendSample(input) {
  if (process.env.NODE_ENV === "test" && !String(process.env.MONITORING_CAPACITY_LOG_PATH || "").trim()) {
    return { recorded: false, skipped: true };
  }
  const sample = normalizeSample(input);
  if (!sample) return { recorded: false };
  try {
    const file = storePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(sample) + "\n");
    trimIfNeeded(file);
    return { recorded: true };
  } catch (err) {
    logger.warn("monitoring-capacity: not recorded", { message: err && err.message ? err.message : String(err) });
    return { recorded: false };
  }
}

let appendsSinceTrim = 0;

function trimIfNeeded(file) {
  appendsSinceTrim += 1;
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return;
  }
  const smallCap = maxSamples() < DEFAULT_MAX;
  if (!smallCap && appendsSinceTrim < 50 && stat.size < 512 * 1024) return;
  appendsSinceTrim = 0;
  const cutoff = Date.now() - maxAgeMs();
  const lines = fs.readFileSync(file, "utf8").split(/\n/).filter((line) => line.trim());
  const fresh = lines.filter((line) => {
    try {
      const at = Date.parse(JSON.parse(line).at);
      return Number.isFinite(at) && at >= cutoff;
    } catch {
      return false;
    }
  });
  const kept = fresh.slice(-maxSamples());
  if (kept.length === lines.length) return;
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, kept.length ? `${kept.join("\n")}\n` : "");
  fs.renameSync(tmp, file);
}

function readSamples() {
  const file = storePath();
  try {
    if (!fs.existsSync(file)) return { available: true, samples: [], updatedAt: null, reason: null };
    const text = fs.readFileSync(file, "utf8");
    const samples = [];
    for (const line of text.split(/\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed);
        if (row && row.trigger === "scheduled_check" && Number.isInteger(Number(row.siteId))) samples.push(row);
      } catch {
        /* skip a damaged line */
      }
    }
    const stat = fs.statSync(file);
    return { available: true, samples, updatedAt: stat.mtime.toISOString(), reason: null };
  } catch {
    return { available: false, samples: null, updatedAt: null, reason: "measurement_log_unreadable" };
  }
}

function timeOf(sample) {
  const ms = Date.parse(sample && sample.at);
  return Number.isFinite(ms) ? ms : null;
}

function freshSamples(samples, now) {
  const maxAge = maxAgeMs();
  return (Array.isArray(samples) ? samples : []).filter((sample) => {
    if (!sample || sample.trigger !== "scheduled_check") return false;
    const at = timeOf(sample);
    return at != null && at <= now + 60000 && now - at <= maxAge;
  });
}

function numeric(samples, field, linuxOnly) {
  const values = [];
  for (const sample of samples) {
    if (linuxOnly && sample.platform && sample.platform !== "linux") continue;
    const n = Number(sample[field]);
    if (Number.isFinite(n) && n >= 0) values.push(n);
  }
  return values;
}

function average(values) {
  if (!values.length) return null;
  return values.reduce((sum, n) => sum + n, 0) / values.length;
}

function percentile(values, p) {
  if (!values.length || values.length < MIN_P95) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, index))];
}

function latestSample(samples) {
  let best = null;
  let bestMs = -Infinity;
  for (const sample of samples) {
    const at = timeOf(sample);
    if (at != null && at >= bestMs) {
      best = sample;
      bestMs = at;
    }
  }
  return best;
}

function latestField(samples, field, linuxOnly) {
  const ordered = [...samples].sort((a, b) => (timeOf(b) || 0) - (timeOf(a) || 0));
  for (const sample of ordered) {
    if (linuxOnly && sample.platform && sample.platform !== "linux") continue;
    const n = Number(sample[field]);
    if (Number.isFinite(n) && n >= 0) return { value: n, at: sample.at };
  }
  return { value: null, at: null };
}

function roundMs(value) {
  return Number.isFinite(value) ? Math.round(value) : null;
}

function roundRate(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

function summarizeSource(samples) {
  const jobMs = numeric(samples, "jobMs", false);
  const last = latestSample(samples);
  const counts = { success: 0, failed: 0, blocked: 0 };
  for (const sample of samples) {
    if (counts[sample.outcome] != null) counts[sample.outcome] += 1;
  }
  return {
    count: samples.length,
    success: counts.success,
    failed: counts.failed,
    blocked: counts.blocked,
    lastAt: last ? last.at : null,
    lastOutcome: last ? last.outcome : null,
    lastJobMs: last && Number.isFinite(Number(last.jobMs)) ? roundMs(Number(last.jobMs)) : null,
    avgJobMs: roundMs(average(jobMs)),
    p95JobMs: roundMs(percentile(jobMs, 95))
  };
}

function summarizeCapacity(samples, now = Date.now()) {
  const rows = freshSamples(samples, now).sort((a, b) => (timeOf(a) || 0) - (timeOf(b) || 0));
  const empty = {
    sampleCount: 0,
    periodStart: null,
    periodEnd: null,
    spanMs: null,
    success: 0,
    failed: 0,
    blocked: 0,
    avgJobMs: null,
    p95JobMs: null,
    avgWaitMs: null,
    avgHttpMs: null,
    avgParseMs: null,
    httpSamples: 0,
    parseSamples: 0,
    waitSamples: 0,
    jobSamples: 0,
    perHour: null,
    perDay: null,
    cpuMedian: null,
    cpuSamples: 0,
    ramMedianMb: null,
    ramSamples: 0,
    swapUsedMb: null,
    swapAt: null,
    activeJobs: null,
    waitingJobs: null,
    workerConcurrency: null,
    loadAt: null,
    status: "insufficient",
    spare: "insufficient",
    statusReason: "No scheduled check has been recorded by this measurement log.",
    bySite: []
  };
  if (!rows.length) return empty;

  const start = timeOf(rows[0]);
  const end = timeOf(rows[rows.length - 1]);
  const spanMs = start != null && end != null ? Math.max(0, end - start) : null;
  let success = 0;
  let failed = 0;
  let blocked = 0;
  const groups = new Map();
  for (const sample of rows) {
    if (sample.outcome === "success") success += 1;
    else if (sample.outcome === "failed") failed += 1;
    else if (sample.outcome === "blocked") blocked += 1;
    const key = String(sample.siteId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(sample);
  }

  const jobMs = numeric(rows, "jobMs", false);
  const waits = numeric(rows, "queueWaitMs", false);
  const httpMs = numeric(rows, "httpMs", false);
  const parseMs = numeric(rows, "parseMs", false);
  const cpu = numeric(rows, "cpuPct", true);
  const ram = numeric(rows, "availableRamMb", true);
  const swap = latestField(rows, "swapUsedMb", true);
  const active = latestField(rows, "activeJobs", false);
  const waiting = latestField(rows, "waitingJobs", false);
  const concurrency = latestField(rows, "workerConcurrency", false);
  const waitP95 = percentile(waits, 95);
  const cpuP95 = percentile(cpu, 95);
  const saturated = rows.some((sample) => {
    const waitingJobs = Number(sample.waitingJobs);
    const activeJobs = Number(sample.activeJobs);
    const limit = Number(sample.workerConcurrency);
    return Number.isFinite(waitingJobs) && waitingJobs > 0 &&
      Number.isFinite(activeJobs) && Number.isFinite(limit) && limit > 0 &&
      activeJobs >= limit;
  });

  let status = "insufficient";
  let spare = "insufficient";
  let statusReason = "Fewer than 5 scheduled checks spanning at least 1 hour are recorded, so capacity is not assessed.";
  const queueReady = rows.length >= MIN_CAPACITY_SAMPLES && spanMs != null && spanMs >= HOUR_MS && waits.length >= MIN_P95;
  const cpuReady = cpu.length >= MIN_P95 && cpuP95 != null;
  if (queueReady && waitP95 != null) {
    const pressured = waitP95 >= PRESSURE_WAIT_MS || saturated || (cpuReady && cpuP95 >= SPARE_CPU);
    const calm = waitP95 < HEALTHY_WAIT_MS && !saturated && cpuReady && cpuP95 < SPARE_CPU;
    if (pressured) {
      status = "under_pressure";
      spare = "no";
      statusReason = "Recorded scheduled checks showed P95 queue wait of 10 seconds or more, a full worker with jobs still waiting, or CPU P95 at or above 80% during checks.";
    } else if (calm) {
      status = "healthy";
      spare = "yes";
      statusReason = "P95 queue wait stayed under 2 seconds, the worker was not full while jobs were waiting, and CPU P95 during checks stayed under 80%. This is observed throughput, not a maximum number of websites.";
    } else if (waitP95 < HEALTHY_WAIT_MS && !saturated && !cpuReady) {
      statusReason = "Queue wait was low, but CPU during checks was not measured on at least 5 checks, so capacity is not called healthy.";
    } else {
      statusReason = "Queue wait was measured, but it sits between the healthy and under-pressure lines, so capacity is not labeled.";
    }
  }

  const perHour = rows.length >= 2 && spanMs >= HOUR_MS ? roundRate(rows.length / (spanMs / HOUR_MS)) : null;
  const perDay = rows.length >= 2 && spanMs >= DAY_MS ? roundRate(rows.length / (spanMs / DAY_MS)) : null;

  return {
    sampleCount: rows.length,
    periodStart: rows[0].at,
    periodEnd: rows[rows.length - 1].at,
    spanMs,
    success,
    failed,
    blocked,
    avgJobMs: roundMs(average(jobMs)),
    p95JobMs: roundMs(percentile(jobMs, 95)),
    avgWaitMs: roundMs(average(waits)),
    avgHttpMs: roundMs(average(httpMs)),
    avgParseMs: roundMs(average(parseMs)),
    httpSamples: httpMs.length,
    parseSamples: parseMs.length,
    waitSamples: waits.length,
    jobSamples: jobMs.length,
    perHour,
    perDay,
    cpuMedian: roundRate(average(cpu)),
    cpuSamples: cpu.length,
    ramMedianMb: roundMs(average(ram)),
    ramSamples: ram.length,
    swapUsedMb: swap.value == null ? null : roundMs(swap.value),
    swapAt: swap.at,
    activeJobs: active.value == null ? null : active.value,
    waitingJobs: waiting.value == null ? null : waiting.value,
    workerConcurrency: concurrency.value,
    loadAt: active.at || waiting.at || swap.at || null,
    status,
    spare,
    statusReason,
    bySite: [...groups.entries()].map(([siteId, list]) => ({ siteId: Number(siteId), ...summarizeSource(list) }))
  };
}

module.exports = {
  appendSample,
  readSamples,
  summarizeCapacity,
  summarizeSource,
  classifyCheckOutcome,
  storePath,
  DEFAULT_MAX,
  DEFAULT_MAX_AGE_MS,
  MIN_P95,
  HOUR_MS,
  DAY_MS
};
