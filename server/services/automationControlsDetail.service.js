"use strict";

/**
 * Read-only per-component detail for /admin/automation-control-center/controls.
 *
 * Aggregates state that already exists (durable control plane, source governance +
 * LIVE allowlist, monitored_sites, BullMQ queue metadata, the Redis scheduler lock,
 * automation audit log, drafts / review queue). Never writes, never contacts
 * external websites or Telegram, never returns secrets.
 */

const {
  getAutomationFlags,
  canStartMonitoringScheduler,
  canEnqueueLiveCrawlerJobs,
  canRunAutomationWorkers,
  canRunProductionPipeline,
  canAutoDraft,
  canDeliverTelegram,
  isAutoPublishBlocked
} = require("../config/automationFlags");
const { getControlPlaneSnapshot } = require("../config/automationControlPlane");
const {
  readLiveAllowlist,
  evaluateLiveEligibility,
  buildSourcePolicy,
  deriveSourceHealth,
  HEALTH_STATUS
} = require("./updates/sourceGovernancePolicy");
const { fetchSites, fetchRecentUpdates } = require("./updates/updates.repository");
const { resolveNoticeMonitoring } = require("./updates/siteChecker");
const { isTelegramConfigured } = require("./updates/telegramNotifier");
const { purposeLabel } = require("./updates/monitoringSourceVerify");
const notificationGateway = require("../lib/enterprise/notificationGateway");
const auditEnterpriseRepository = require("../repositories/enterprise/auditEnterprise.repository");
const generatorDraftService = require("./generatorDraft.service");
const recruitmentReviewService = require("./recruitmentReview.service");
const accService = require("./automationControlCenter.service");

const NA = "Not available";
const IO_TIMEOUT_MS = 2500;
const RECENT_JOB_LIMIT = 25;

const LIVE_QUEUE_NAME = "site-check-queue";
const HEAVY_QUEUE_NAME = "heavy-task-queue";

const MONITORING_ERROR_EVENTS = new Set([
  "SELECTOR_MISS",
  "WORKER_FAILURE",
  "SCHEDULER_FAILURE",
  "BLOCKED_HTTP_METHOD",
  "UNSAFE_REDIRECT",
  "UNAPPROVED_HOST",
  "RESPONSE_TOO_LARGE",
  "POLICY_REJECTION",
  "UNSUPPORTED_PROTOCOL",
  "INVALID_URL",
  "AUTOMATION_KILL_SWITCH"
]);

function withTimeout(promise, ms = IO_TIMEOUT_MS, label = "operation") {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}_timeout`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function toIso(value) {
  if (value === undefined || value === null || value === "") return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
  const numeric = /^\d{10,}$/.test(String(value)) ? Number(value) : NaN;
  if (Number.isFinite(numeric)) return new Date(numeric).toISOString();
  const parsed = Date.parse(String(value).replace(" ", "T"));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function latestIso(values) {
  let best = null;
  for (const value of values || []) {
    const iso = toIso(value);
    if (iso && (!best || iso > best)) best = iso;
  }
  return best;
}

function istDayKey(iso) {
  if (!iso) return null;
  try {
    return new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  } catch {
    return String(iso).slice(0, 10);
  }
}

function onOff(value) {
  return value === true ? "ON" : "OFF";
}

function truncate(value, max = 240) {
  const text = String(value == null ? "" : value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Strip anything that could carry Telegram / credential material before it leaves the server. */
function redactSecrets(value) {
  if (value === undefined || value === null) return value;
  let text = String(value);
  const token = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = String(process.env.TELEGRAM_CHAT_ID || "").trim();
  if (token) text = text.split(token).join("[redacted]");
  if (chatId && chatId.length >= 5) text = text.split(chatId).join("[redacted]");
  text = text.replace(/bot\d{5,}:[A-Za-z0-9_-]{20,}/g, "bot[redacted]");
  text = text.replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, "[redacted]");
  text = text.replace(/(password|passwd|secret|token|authorization|cookie)\s*[=:]\s*[^\s,;]+/gi, "$1=[redacted]");
  return text;
}

function safeText(value, max = 240) {
  if (value === undefined || value === null || value === "") return null;
  return truncate(redactSecrets(value), max);
}

/**
 * Telegram destination kind from the configured chat id — the value itself is never returned.
 */
function describeTelegramDestination(rawChatId) {
  const chatId = String(rawChatId || "").trim();
  if (!chatId) return "Not configured";
  if (chatId.startsWith("@")) return "Public channel (username)";
  if (/^-100\d+$/.test(chatId)) return "Channel / supergroup";
  if (/^-\d+$/.test(chatId)) return "Group chat";
  if (/^\d+$/.test(chatId)) return "Private chat";
  return "Configured (type unknown)";
}

// ---------------------------------------------------------------------------
// Collectors (each fail-soft; failures are reported in `collection`)
// ---------------------------------------------------------------------------

async function collectSites() {
  const rows = await withTimeout(fetchSites(), 4000, "sites");
  return Array.isArray(rows) ? rows : [];
}

function getQueueModule() {
  // Lazy: requiring creates an ioredis connection; keep it off the module load path.
  return require("./queue/siteQueue");
}

function queueConnectionReady(queueModule) {
  const status = queueModule && queueModule.queueConnection && queueModule.queueConnection.status;
  return status === "ready";
}

function describeJobOutcome(job, state) {
  if (state === "failed") {
    return { label: "FAILED", tone: "error", detail: safeText(job.failedReason, 200) };
  }
  const rv = job.returnvalue && typeof job.returnvalue === "object" ? job.returnvalue : {};
  if (rv.skipped) {
    return { label: "SKIPPED", tone: "warn", detail: safeText(rv.detail ? `${rv.reason}: ${rv.detail}` : rv.reason, 120) };
  }
  if (rv.baseline) return { label: "BASELINE STORED", tone: "ok", detail: null };
  if (rv.invalid) {
    return {
      label: rv.policySkip ? "POLICY SKIP" : rv.rateLimited ? "RATE LIMITED" : "CHECK FAILED",
      tone: "warn",
      detail: safeText(rv.reason, 120)
    };
  }
  if (rv.changed) {
    return {
      label: "CHANGE DETECTED",
      tone: "ok",
      detail: rv.savedCount != null ? `${Number(rv.savedCount) || 0} update(s) saved` : null
    };
  }
  if (rv.cooldown) return { label: "COOLDOWN", tone: "neutral", detail: null };
  if (rv.filtered) return { label: "NO CHANGE (filtered)", tone: "neutral", detail: null };
  if (rv.duplicatesOnly) return { label: "DUPLICATES ONLY", tone: "neutral", detail: null };
  return { label: "NO CHANGE", tone: "ok", detail: safeText(rv.reason, 120) };
}

function mapJob(job, state) {
  if (!job) return null;
  const data = job.data && typeof job.data === "object" ? job.data : {};
  const rv = job.returnvalue && typeof job.returnvalue === "object" ? job.returnvalue : {};
  const processedOn = toIso(job.processedOn);
  const finishedOn = toIso(job.finishedOn);
  const durationMs =
    job.processedOn && job.finishedOn && job.finishedOn >= job.processedOn
      ? Number(job.finishedOn) - Number(job.processedOn)
      : null;
  return {
    id: safeText(job.id, 80),
    name: safeText(job.name, 60),
    state,
    siteId: data.siteId != null ? Number(data.siteId) : null,
    siteName: safeText(data.name, 120),
    queuedAt: toIso(job.timestamp),
    processedOn,
    finishedOn,
    durationMs,
    attemptsMade: Number(job.attemptsMade) || 0,
    outcome: describeJobOutcome(job, state),
    telegramSent: rv.telegramSent === true,
    telegramAttempted: rv.changed === true && Number(rv.savedCount || 0) > 0,
    productionOutcomeCount: Number(rv.productionOutcomeCount) || 0
  };
}

async function readQueueJobs(queue, types) {
  const out = [];
  for (const type of types) {
    const jobs = await withTimeout(queue.getJobs([type], 0, RECENT_JOB_LIMIT - 1, false), IO_TIMEOUT_MS, `jobs_${type}`);
    for (const job of jobs || []) {
      const mapped = mapJob(job, type);
      if (mapped) out.push(mapped);
    }
  }
  return out;
}

async function collectQueueInfo() {
  const queueModule = getQueueModule();
  if (!queueConnectionReady(queueModule)) {
    return { available: false, reason: "redis_queue_connection_not_ready" };
  }
  const { siteCheckQueue, heavyTaskQueue } = queueModule;
  const countTypes = ["waiting", "active", "delayed", "prioritized", "completed", "failed", "paused"];
  const [liveCounts, heavyCounts, repeatable, workers, heavyWorkers] = await Promise.all([
    withTimeout(siteCheckQueue.getJobCounts(...countTypes), IO_TIMEOUT_MS, "live_counts"),
    withTimeout(heavyTaskQueue.getJobCounts(...countTypes), IO_TIMEOUT_MS, "heavy_counts"),
    withTimeout(siteCheckQueue.getRepeatableJobs(0, 50), IO_TIMEOUT_MS, "repeatable").catch(() => null),
    withTimeout(siteCheckQueue.getWorkers(), IO_TIMEOUT_MS, "workers").catch(() => null),
    withTimeout(heavyTaskQueue.getWorkers(), IO_TIMEOUT_MS, "heavy_workers").catch(() => null)
  ]);
  const finished = await readQueueJobs(siteCheckQueue, ["completed", "failed"]);
  finished.sort((a, b) => String(b.finishedOn || b.queuedAt || "").localeCompare(String(a.finishedOn || a.queuedAt || "")));
  const pending = await readQueueJobs(siteCheckQueue, ["active", "waiting", "delayed", "prioritized"]);

  const normalizeCounts = (counts) => {
    const out = {};
    for (const key of countTypes) out[key] = Number(counts && counts[key]) || 0;
    return out;
  };
  const mapWorkers = (rows) =>
    Array.isArray(rows)
      ? rows.map((row) => ({
          ageSeconds: row && row.age != null ? Number(row.age) : null,
          idleSeconds: row && row.idle != null ? Number(row.idle) : null
        }))
      : null;

  return {
    available: true,
    live: {
      name: LIVE_QUEUE_NAME,
      counts: normalizeCounts(liveCounts),
      repeatableJobs: Array.isArray(repeatable) ? repeatable.length : null,
      workers: mapWorkers(workers),
      recent: finished.slice(0, RECENT_JOB_LIMIT),
      pending
    },
    heavy: {
      name: HEAVY_QUEUE_NAME,
      counts: normalizeCounts(heavyCounts),
      workers: mapWorkers(heavyWorkers)
    }
  };
}

async function collectSchedulerLock() {
  const redisClient = require("../config/redis");
  const { SCHEDULER_LOCK_KEY } = require("./updates/schedulerLeadership");
  if (!redisClient || !redisClient.isOpen) {
    return { available: false, reason: "redis_not_connected" };
  }
  const [owner, ttl] = await Promise.all([
    withTimeout(redisClient.get(SCHEDULER_LOCK_KEY), IO_TIMEOUT_MS, "lock_get"),
    withTimeout(redisClient.ttl(SCHEDULER_LOCK_KEY), IO_TIMEOUT_MS, "lock_ttl")
  ]);
  // Owner format: <hostname>:<pid>:<startedAtMs> — hostname / pid are not returned.
  let ownerStartedAt = null;
  if (owner) {
    const parts = String(owner).split(":");
    ownerStartedAt = toIso(Number(parts[parts.length - 1]));
  }
  return {
    available: true,
    held: Boolean(owner),
    ttlSeconds: Number.isFinite(Number(ttl)) && Number(ttl) >= 0 ? Number(ttl) : null,
    ownerStartedAt
  };
}

function parseDetail(row) {
  const raw = row && (row.detail_json != null ? row.detail_json : row.detail);
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
}

function mapAuditRow(row) {
  const detail = parseDetail(row);
  return {
    id: row.id != null ? Number(row.id) : null,
    at: toIso(row.created_at || row.time),
    eventType: safeText(row.event_type || row.eventType || row.action, 64),
    category: safeText(row.category, 32),
    status: safeText(row.status, 32),
    siteId: detail.siteId != null ? Number(detail.siteId) : row.entity_id != null ? Number(row.entity_id) : null,
    reason: safeText(detail.reason, 200),
    result: safeText(detail.result, 64),
    actor: safeText(row.actor, 64)
  };
}

async function collectAudit() {
  const result = await withTimeout(auditEnterpriseRepository.listEvents({ page: 1, limit: 200 }), 4000, "audit");
  return (Array.isArray(result && result.data) ? result.data : []).map(mapAuditRow);
}

async function collectPipelineRows() {
  const [updates, drafts, reviews] = await Promise.all([
    withTimeout(fetchRecentUpdates(50), 4000, "updates").catch(() => null),
    withTimeout(generatorDraftService.listDrafts({ limit: 100 }), 4000, "drafts").catch(() => null),
    withTimeout(recruitmentReviewService.listReviewItems({ page: 1, limit: 100 }), 4000, "reviews").catch(() => null)
  ]);
  return {
    updates: Array.isArray(updates) ? updates : null,
    drafts: drafts && Array.isArray(drafts.drafts) ? drafts.drafts : null,
    published: drafts && Array.isArray(drafts.published) ? drafts.published : null,
    reviews: reviews && Array.isArray(reviews.data) ? reviews.data : null
  };
}

async function settle(label, fn, collection) {
  try {
    const value = await fn();
    collection[label] = "ok";
    return value;
  } catch (err) {
    collection[label] = safeText(err && err.message ? err.message : String(err), 120) || "unavailable";
    return null;
  }
}

// ---------------------------------------------------------------------------
// Source evaluation (mirrors scheduler/worker gates; decision helpers are reused, not copied)
// ---------------------------------------------------------------------------

function evaluateSources(sites, allowlist) {
  const now = Date.now();
  return sites.map((site) => {
    const active = Number(site.active) === 1 || site.active === true;
    const policy = buildSourcePolicy({ ...site, active });
    const health = deriveSourceHealth({ ...site, active }, { policy });
    const eligibility = evaluateLiveEligibility({ ...site, active }, { allowlist });
    let noticeMonitoring;
    try {
      noticeMonitoring = resolveNoticeMonitoring(site);
    } catch {
      noticeMonitoring = null;
    }
    const lastCheckedAt = toIso(site.lastCheckedAt);
    const nextPollDueAt =
      lastCheckedAt && policy.pollIntervalMinutes
        ? new Date(Date.parse(lastCheckedAt) + policy.pollIntervalMinutes * 60000).toISOString()
        : null;
    const retryAt = toIso(site.nextRetryAt);
    const inBackoff = Boolean(retryAt && Date.parse(retryAt) > now);
    const pollDue = !nextPollDueAt || Date.parse(nextPollDueAt) <= now;
    return {
      id: Number(site.id),
      name: safeText(site.name, 160) || `Source ${site.id}`,
      purpose: site.purpose || null,
      purposeLabel: purposeLabel(site.purpose) || null,
      active,
      liveEligible: eligibility.allowed === true,
      eligibilityReason: eligibility.reason,
      allowlisted: allowlist.valid && allowlist.sourceIds.includes(Number(site.id)),
      officialHost: policy.officialHost,
      approvedUrl: policy.approvedUrl || null,
      hostApproved: policy.hostApproved === true,
      selector: site.selector ? truncate(site.selector, 160) : null,
      selectorStatus: site.selector ? health.selectorStatus || "UNKNOWN" : "MISSING",
      baselinePresent: Boolean(String(site.lastContent || "").trim()),
      baselineMode: noticeMonitoring ? noticeMonitoring.baselineMode : "legacy (single fingerprint)",
      healthStatus: health.healthStatus,
      healthReason: health.reason || null,
      lastCheckedAt,
      lastChangeAt: toIso(site.lastAlertAt),
      lastError: safeText(health.lastError, 160),
      failCount: Number(site.failCount) || 0,
      broken: Number(site.broken) === 1 || site.broken === true,
      nextRetryAt: retryAt,
      inBackoff,
      priority: Number(site.priority) || 1,
      pollIntervalMinutes: policy.pollIntervalMinutes,
      nextPollDueAt,
      pollDue,
      redirectPolicy: policy.redirectPolicy,
      robotsPolicy: policy.robotsPolicy,
      timeoutMs: policy.timeoutMs,
      maxResponseBytes: policy.maxResponseBytes
    };
  });
}

// ---------------------------------------------------------------------------
// Component builders
// ---------------------------------------------------------------------------

function dep(id, label, on, note) {
  return { id, label, on: on === true, note: note || null };
}

function blockedByFrom(dependencies) {
  return dependencies.filter((row) => row.required !== false && row.on !== true).map((row) => row.label);
}

function healthOf(level, reason) {
  return { level, reason: reason || null };
}

function baseComponent(controls, id) {
  const base = (controls.components || []).find((row) => row && row.id === id) || {};
  return {
    id,
    flag: base.flag || null,
    inputKey: base.inputKey || null,
    enabled: base.enabled === true,
    status: base.status || onOff(base.enabled === true),
    locked: base.locked === true,
    enableEffect: base.enableEffect || null,
    disableEffect: base.disableEffect || null,
    purpose: base.purpose || null
  };
}

function sourceRef(row) {
  return row ? `#${row.id} ${row.name}` : null;
}

function lastJobWhere(jobs, predicate) {
  return (jobs || []).find(predicate) || null;
}

function buildMonitoring(ctx) {
  const { controls, flags, plane, allowlist, sources, audit, queue } = ctx;
  const comp = baseComponent(controls, "monitoring");
  const active = sources ? sources.filter((row) => row.active) : null;
  const eligible = sources ? sources.filter((row) => row.liveEligible) : null;
  const blockedActive = sources ? sources.filter((row) => row.active && !row.liveEligible) : null;
  const errors = (audit || []).filter((row) => MONITORING_ERROR_EVENTS.has(String(row.eventType || ""))).slice(0, 8);
  const recentJobs = queue && queue.available ? queue.live.recent : [];
  const lastLive = recentJobs[0] || null;
  const lastCheckedAt = eligible ? latestIso(eligible.map((row) => row.lastCheckedAt)) : null;
  const lastChangeAt = eligible ? latestIso(eligible.map((row) => row.lastChangeAt)) : null;

  let health;
  if (!comp.enabled) health = healthOf("OFF", "Production monitoring flag is OFF");
  else if (plane.monitoringFetchPermitted !== true) health = healthOf("BLOCKED", "Master / emergency stop does not permit monitoring fetch");
  else if (!allowlist.valid) health = healthOf("BLOCKED", `LIVE allowlist unavailable (${allowlist.reason})`);
  else if (!eligible) health = healthOf("UNKNOWN", "Source data unavailable");
  else if (!eligible.length) health = healthOf("DEGRADED", "No active source is on the LIVE allowlist");
  else if (eligible.some((row) => row.healthStatus === HEALTH_STATUS.ERROR || row.healthStatus === HEALTH_STATUS.BLOCKED)) {
    health = healthOf("DEGRADED", "An eligible source reports ERROR/BLOCKED governance health");
  } else if (eligible.some((row) => row.healthStatus !== HEALTH_STATUS.HEALTHY)) {
    health = healthOf("DEGRADED", "An eligible source is not HEALTHY yet");
  } else health = healthOf("HEALTHY", null);

  const dependencies = [
    dep("masterPermit", "Master switch / execution permitted", plane.executionPermitted === true),
    dep("sourceGovernance", "Source governance + LIVE allowlist", allowlist.valid === true),
    dep("database", "Database (monitored_sites)", ctx.collection.sites === "ok"),
    dep("redis", "Redis queue connection", queue ? queue.available === true : false)
  ];

  return {
    ...comp,
    name: "Monitoring Bot",
    health,
    summary: [
      { label: "Last check", value: lastCheckedAt, kind: "time" },
      {
        label: "Sources eligible",
        value: eligible && sources ? `${eligible.length} / ${sources.length}` : NA
      },
      { label: "LIVE allowlist", value: allowlist.valid ? `[${allowlist.sourceIds.join(", ")}]` : `Invalid (${allowlist.reason})` }
    ],
    explanation: {
      what: "Authorizes production monitoring of approved official sources. The bot reads approved public URLs with GET and detects changes.",
      ifEnabled: "Monitoring may run for LIVE-allowlisted active sources only (currently the allowlist shown here). It does not publish pages.",
      ifDisabled: "Production monitoring authorization is removed. Scheduler, LIVE crawler and worker jobs stop being effective."
    },
    dependencies,
    blockedBy: blockedByFrom(dependencies),
    config: [
      { label: "Monitoring permission (flag)", value: onOff(flags.PRODUCTION_MONITORING_ENABLED) },
      { label: "Fetch permitted by control plane", value: plane.monitoringFetchPermitted === true ? "YES" : "NO" },
      { label: "Automation mode", value: plane.mode },
      { label: "Active sources", value: active ? active.length : NA },
      { label: "Allowlisted source IDs", value: allowlist.valid ? `[${allowlist.sourceIds.join(", ")}]` : `None (${allowlist.reason})` },
      { label: "LIVE-eligible sources", value: eligible ? eligible.map(sourceRef).join(", ") || "None" : NA },
      { label: "Blocked active sources (not allowlisted)", value: blockedActive ? blockedActive.length : NA },
      { label: "Fetch method", value: "GET only" },
      { label: "Redirect policy", value: "Follow ≤5 hops, same official host family only" },
      { label: "Robots policy", value: "Must comply · bypass not allowed" }
    ],
    focusSources: eligible || [],
    activity: [
      { label: "Last successful check (eligible sources)", value: lastCheckedAt, kind: "time" },
      { label: "Last change detected (eligible sources)", value: lastChangeAt, kind: "time" },
      {
        label: "Last LIVE job",
        value: lastLive ? `${lastLive.outcome.label}${lastLive.siteId ? ` · source #${lastLive.siteId}` : ""}` : "No retained job history"
      },
      { label: "Last LIVE job finished", value: lastLive ? lastLive.finishedOn : null, kind: "time" }
    ],
    issues: [
      ...(!allowlist.valid ? [{ level: "error", message: `LIVE allowlist is not usable (${allowlist.reason}); no source is eligible.` }] : []),
      ...(eligible || [])
        .filter((row) => row.failCount > 0 || row.lastError)
        .map((row) => ({
          level: row.failCount >= 2 ? "error" : "warn",
          message: `Source #${row.id}: ${row.lastError || "failures recorded"} (fail count ${row.failCount})`
        })),
      ...errors.map((row) => ({
        level: "warn",
        message: `${row.eventType}${row.siteId ? ` · source #${row.siteId}` : ""}${row.reason ? ` · ${row.reason}` : ""}`,
        at: row.at
      }))
    ],
    actions: [
      { kind: "link", label: "View monitored sources", href: "/admin/monitoring" },
      { kind: "link", label: "View logs", href: "/admin/automation-control-center/logs" }
    ]
  };
}

function buildCrawler(ctx) {
  const { controls, flags, plane, allowlist, sources, queue } = ctx;
  const comp = baseComponent(controls, "crawler");
  const eligible = sources ? sources.filter((row) => row.liveEligible) : null;
  const blockedActive = sources ? sources.filter((row) => row.active && !row.liveEligible) : null;
  const jobs = queue && queue.available ? queue.live.recent : [];
  const lastJob = jobs[0] || null;
  const lastSuccess = lastJobWhere(jobs, (job) => job.state === "completed" && job.outcome.tone !== "warn");
  const lastFailure = lastJobWhere(jobs, (job) => job.state === "failed" || job.outcome.tone === "warn");
  const effective = canEnqueueLiveCrawlerJobs() === true;
  const nextDue = eligible
    ? eligible
        .map((row) => row.nextPollDueAt)
        .filter(Boolean)
        .sort()[0] || null
    : null;
  const botCannot = (controls.hardRestrictions && controls.hardRestrictions.botCannot) || [];

  let health;
  if (!comp.enabled) health = healthOf("OFF", "LIVE crawler flag is OFF");
  else if (!flags.PRODUCTION_MONITORING_ENABLED) health = healthOf("BLOCKED", "Monitoring Bot is OFF");
  else if (!effective) health = healthOf("BLOCKED", "Crawler enqueue is not permitted by the current mode / scheduler gates");
  else if (!allowlist.valid) health = healthOf("BLOCKED", `LIVE allowlist unavailable (${allowlist.reason})`);
  else if (lastJob && (lastJob.state === "failed" || lastJob.outcome.tone === "warn")) health = healthOf("DEGRADED", `Last LIVE job: ${lastJob.outcome.label}`);
  else if (queue && !queue.available) health = healthOf("UNKNOWN", "Queue metadata unavailable");
  else health = healthOf("HEALTHY", null);

  const dependencies = [
    dep("monitoring", "Monitoring Bot", flags.PRODUCTION_MONITORING_ENABLED === true),
    dep("scheduler", "Scheduler (drives LIVE cycles)", flags.SCHEDULER_ACTIVATION_ENABLED === true),
    dep("allowlist", "LIVE allowlist valid", allowlist.valid === true)
  ];

  return {
    ...comp,
    name: "LIVE Crawler",
    health,
    summary: [
      { label: "LIVE mode", value: plane.live === true ? "LIVE" : plane.mode },
      { label: "Allowed source IDs", value: allowlist.valid ? `[${allowlist.sourceIds.join(", ")}]` : "None" },
      { label: "Last LIVE fetch", value: lastJob ? lastJob.processedOn || lastJob.finishedOn : null, kind: "time" }
    ],
    explanation: {
      what: "Allows the scheduler to enqueue LIVE check jobs that the worker executes against approved official URLs.",
      ifEnabled: "Only allowlisted active sources are eligible for LIVE monitoring. Each job performs a governed GET of the source's exact approved URL.",
      ifDisabled: "No LIVE jobs are enqueued; scheduler cycles become scheduler-only (no fetch)."
    },
    policyNote: "Only allowlisted active sources are eligible for LIVE monitoring.",
    dependencies,
    blockedBy: blockedByFrom(dependencies),
    config: [
      { label: "Crawler flag", value: onOff(flags.LIVE_CRAWLER_ENABLED) },
      { label: "Enqueue permitted now", value: effective ? "YES" : "NO" },
      { label: "Allowed source IDs (allowlist)", value: allowlist.valid ? `[${allowlist.sourceIds.join(", ")}]` : `None (${allowlist.reason})` },
      { label: "Currently eligible sources", value: eligible ? eligible.map(sourceRef).join(", ") || "None" : NA },
      {
        label: "Blocked active sources",
        value: blockedActive ? (blockedActive.length ? blockedActive.map((row) => `#${row.id}`).join(", ") : "None") : NA
      },
      { label: "Next scheduler-driven opportunity (estimated)", value: nextDue, kind: "time", note: "Earliest eligible source poll-due time; the next scheduler tick after this enqueues it." },
      { label: "HTTP method", value: "GET only" },
      {
        label: "No login / no CAPTCHA / no bypass",
        value: ["Login", "Bypass CAPTCHA", "Bypass authentication"].every((item) => botCannot.includes(item))
          ? "Enforced by hard policy"
          : NA
      }
    ],
    activity: [
      { label: "Last LIVE fetch", value: lastJob ? lastJob.processedOn || lastJob.finishedOn : null, kind: "time" },
      { label: "Last successful fetch", value: lastSuccess ? lastSuccess.finishedOn : null, kind: "time" },
      { label: "Last failure / skip", value: lastFailure ? `${lastFailure.outcome.label}${lastFailure.outcome.detail ? ` · ${lastFailure.outcome.detail}` : ""}` : "None in retained history" },
      { label: "LIVE jobs in retained history", value: queue && queue.available ? String(jobs.length) : NA }
    ],
    jobs: jobs.slice(0, 10),
    issues: [
      ...(lastFailure
        ? [{ level: "warn", message: `Last failure/skip: ${lastFailure.outcome.label}${lastFailure.outcome.detail ? ` · ${lastFailure.outcome.detail}` : ""}`, at: lastFailure.finishedOn }]
        : []),
      ...(queue && !queue.available ? [{ level: "warn", message: "Queue metadata unavailable (Redis connection not ready)." }] : [])
    ],
    actions: [
      { kind: "link", label: "View queue", href: "/admin/automation-control-center/queue" },
      { kind: "link", label: "View sources", href: "/admin/monitoring" }
    ]
  };
}

function buildAiDraft(ctx) {
  const { controls, flags, pipeline, audit, queue } = ctx;
  const comp = baseComponent(controls, "aiDraft");
  const effective = canAutoDraft() === true;
  const pipelineEffective = canRunProductionPipeline() === true;
  const updates = pipeline.updates;
  const drafts = pipeline.drafts;
  const reviews = pipeline.reviews;
  const draftRows = drafts ? drafts.filter((row) => String(row.status || "draft").toLowerCase() === "draft") : null;
  const pendingReviews = reviews
    ? reviews.filter((row) => ["pending", "under_review", "needs_matching"].includes(String(row.status || row.logical_status || "").toLowerCase()))
    : null;
  const lastDraftAt = drafts ? latestIso(drafts.map((row) => row.created_at || row.createdAt)) : null;
  const lastDraftUpdatedAt = drafts ? latestIso(drafts.map((row) => row.updated_at || row.updatedAt || row.created_at)) : null;
  const lastUpdateAt = updates ? latestIso(updates.map((row) => row.createdAt || row.created_at)) : null;
  const pipelineJob = lastJobWhere(queue && queue.available ? queue.live.recent : [], (job) => job.productionOutcomeCount > 0);
  const pipelineErrors = (audit || []).filter((row) => /PIPELINE|DRAFT|RUNTIME/i.test(String(row.eventType || "")) && /error|fail|blocked/i.test(`${row.status} ${row.result}`)).slice(0, 5);

  let status = comp.status;
  let health;
  if (!comp.enabled) health = healthOf("OFF", "AI Draft flag is OFF");
  else if (!flags.RECRUITMENT_PIPELINE_ENABLED) {
    status = "BLOCKED";
    health = healthOf("BLOCKED", "Recruitment Pipeline is OFF");
  } else if (!effective) health = healthOf("BLOCKED", "Production pipeline prerequisites are not all ON");
  else if (pipelineErrors.length) health = healthOf("DEGRADED", "Recent pipeline errors recorded in audit log");
  else health = healthOf("HEALTHY", null);

  const dependencies = [
    dep("recruitmentPipeline", "Recruitment Pipeline", flags.RECRUITMENT_PIPELINE_ENABLED === true, "Read-only here; not an ACC toggle"),
    dep("monitoring", "Monitoring Bot", flags.PRODUCTION_MONITORING_ENABLED === true),
    dep("crawler", "LIVE Crawler", flags.LIVE_CRAWLER_ENABLED === true),
    dep("worker", "Worker", flags.WORKER_ACTIVATION_ENABLED === true)
  ];

  return {
    ...comp,
    status,
    name: "AI Draft / Processing",
    health,
    summary: [
      { label: "Recruitment Pipeline", value: onOff(flags.RECRUITMENT_PIPELINE_ENABLED) },
      { label: "Drafts awaiting review", value: draftRows ? draftRows.length : NA },
      { label: "Auto-Publish", value: isAutoPublishBlocked() ? "LOCKED / OFF" : NA }
    ],
    explanation: {
      what: "AI converts a matched official update into a structured draft for the review queue.",
      ifEnabled: "Detected updates that pass Recruitment Match can produce drafts. AI Draft ON does not publish anything — every draft goes to Human Review and Manual Publish.",
      ifDisabled: "Detected updates are still saved and matched, but no AI draft is prepared automatically."
    },
    flow: ["AI Draft", "Human Review", "Manual Publish"],
    dependencies,
    blockedBy: blockedByFrom(dependencies),
    config: [
      { label: "AI processing flag", value: onOff(flags.AUTO_DRAFT_ENABLED) },
      { label: "Draft creation effective", value: effective ? "YES" : "NO" },
      { label: "Production pipeline effective", value: pipelineEffective ? "YES" : "NO" },
      { label: "Human review required", value: "YES (mandatory)" },
      { label: "Auto-publish status", value: isAutoPublishBlocked() ? "LOCKED / OFF" : NA }
    ],
    activity: [
      { label: "Recent detected updates", value: updates ? updates.length : NA },
      { label: "Last detected update", value: lastUpdateAt, kind: "time" },
      { label: "Pending review items", value: pendingReviews ? pendingReviews.length : NA },
      { label: "Last draft generated", value: lastDraftAt, kind: "time" },
      { label: "Last draft activity", value: lastDraftUpdatedAt, kind: "time" },
      { label: "Last pipeline run (from worker job)", value: pipelineJob ? pipelineJob.finishedOn : null, kind: "time" },
      { label: "Processing queue", value: queue && queue.available ? `${queue.live.counts.active} active · ${queue.live.counts.waiting} waiting (runs inside LIVE worker jobs)` : NA }
    ],
    issues: [
      ...(comp.enabled && !flags.RECRUITMENT_PIPELINE_ENABLED ? [{ level: "error", message: "AI Draft is BLOCKED because Recruitment Pipeline is OFF." }] : []),
      ...pipelineErrors.map((row) => ({ level: "warn", message: `${row.eventType}${row.reason ? ` · ${row.reason}` : ""}`, at: row.at }))
    ],
    actions: [
      { kind: "link", label: "Open Review Queue", href: "/admin/recruitment-review-queue" },
      { kind: "link", label: "View drafts", href: "/admin/automation-control-center/drafts" }
    ]
  };
}

function buildScheduler(ctx) {
  const { controls, flags, sources, queue, lock, audit } = ctx;
  const comp = baseComponent(controls, "scheduler");
  const effective = canStartMonitoringScheduler() === true;
  const intervalMinutes = accService.readConfiguredIntervalMinutes();
  const jobs = queue && queue.available ? queue.live.recent : [];
  const lastEnqueued = latestIso([...jobs, ...((queue && queue.available && queue.live.pending) || [])].map((job) => job.queuedAt));
  const lastCycleJob = jobs[0] || null;
  const queuedIds = queue && queue.available ? [...new Set(queue.live.pending.map((job) => job.siteId).filter((id) => id != null))] : null;
  const eligible = sources ? sources.filter((row) => row.liveEligible) : null;
  const skipped = eligible ? eligible.filter((row) => !row.pollDue || row.inBackoff) : null;
  const blocked = sources ? sources.filter((row) => row.active && !row.liveEligible) : null;
  const inactive = sources ? sources.filter((row) => !row.active) : null;
  const errors = (audit || []).filter((row) => row.eventType === "SCHEDULER_FAILURE").slice(0, 5);
  const nextDue = eligible ? eligible.map((row) => row.nextPollDueAt).filter(Boolean).sort()[0] || null : null;

  let health;
  if (!comp.enabled) health = healthOf("OFF", "Scheduler flag is OFF");
  else if (!effective) health = healthOf("BLOCKED", controls.components.find((c) => c.id === "scheduler")?.unavailableBecause || "Scheduler gates not satisfied");
  else if (!lock || !lock.available) health = healthOf("UNKNOWN", "Scheduler lock unreadable (Redis not connected)");
  else if (!lock.held) health = healthOf("DEGRADED", "No process currently holds the scheduler lock");
  else if (errors.length) health = healthOf("DEGRADED", "Recent SCHEDULER_FAILURE audit events");
  else health = healthOf("HEALTHY", null);

  const dependencies = [
    dep("monitoring", "Monitoring Bot", flags.PRODUCTION_MONITORING_ENABLED === true),
    dep("crawler", "LIVE Crawler", flags.LIVE_CRAWLER_ENABLED === true),
    dep("redisLock", "Redis scheduler lock", Boolean(lock && lock.available && lock.held), "Held by exactly one web process")
  ];
  const ids = (rows) => (rows ? (rows.length ? rows.map((row) => `#${row.id}`).join(", ") : "None") : NA);

  return {
    ...comp,
    name: "Scheduler",
    health,
    summary: [
      { label: "Cycle interval", value: `${intervalMinutes} min` },
      { label: "Lock", value: lock && lock.available ? (lock.held ? "HELD" : "NOT HELD") : NA },
      { label: "Last enqueue", value: lastEnqueued, kind: "time" }
    ],
    explanation: {
      what: "Runs a monitoring cycle every interval on the lock-holding web process and enqueues due sources.",
      ifEnabled: "Each cycle queues only LIVE-allowlisted active sources whose poll interval has elapsed — it never queues all active sources blindly. It does not publish.",
      ifDisabled: "No monitoring cycles are started; nothing new is enqueued."
    },
    policyNote: "The scheduler applies the LIVE allowlist every cycle; non-allowlisted active sources are skipped.",
    dependencies,
    blockedBy: blockedByFrom(dependencies).filter((label) => label !== "Redis scheduler lock"),
    config: [
      { label: "Scheduler flag", value: onOff(flags.SCHEDULER_ACTIVATION_ENABLED) },
      { label: "Scheduler effective", value: effective ? "YES" : "NO" },
      { label: "Lock status", value: lock && lock.available ? (lock.held ? `HELD (TTL ${lock.ttlSeconds != null ? `${lock.ttlSeconds}s` : "?"})` : "NOT HELD") : NA },
      { label: "Lock holder started", value: lock && lock.ownerStartedAt, kind: "time" },
      { label: "Cycle interval", value: `${intervalMinutes} minutes` },
      { label: "Repeat jobs (BullMQ)", value: queue && queue.available && queue.live.repeatableJobs != null ? String(queue.live.repeatableJobs) : NA, note: "Scheduler uses an in-process interval, not BullMQ repeat jobs." },
      { label: "Cron", value: onOff(flags.CRON_ACTIVATION_ENABLED) },
      { label: "Eligible (allowlisted + active)", value: ids(eligible) },
      { label: "Currently queued source IDs", value: queuedIds ? (queuedIds.length ? queuedIds.map((id) => `#${id}`).join(", ") : "None") : NA },
      { label: "Skipped (poll interval / backoff not elapsed)", value: ids(skipped) },
      { label: "Blocked (active, not allowlisted)", value: ids(blocked) },
      { label: "Inactive sources", value: inactive ? String(inactive.length) : NA }
    ],
    focusSources: eligible || [],
    activity: [
      { label: "Last cycle enqueue", value: lastEnqueued, kind: "time" },
      { label: "Last cycle result", value: lastCycleJob ? `${lastCycleJob.outcome.label}${lastCycleJob.siteId ? ` · source #${lastCycleJob.siteId}` : ""}` : "No retained job history" },
      { label: "Next eligible poll (estimated)", value: nextDue, kind: "time", note: "Exact next tick lives in the scheduler process memory; this is the next poll-due time of eligible sources." },
      { label: "Queue", value: queue && queue.available ? `${queue.live.counts.waiting} waiting · ${queue.live.counts.active} active · ${queue.live.counts.delayed} delayed` : NA }
    ],
    issues: [
      ...(lock && lock.available && !lock.held && comp.enabled ? [{ level: "warn", message: "Scheduler flag is ON but no process holds the scheduler lock." }] : []),
      ...errors.map((row) => ({ level: "error", message: `SCHEDULER_FAILURE${row.reason ? ` · ${row.reason}` : ""}`, at: row.at }))
    ],
    actions: [
      { kind: "link", label: "View queue", href: "/admin/automation-control-center/queue" },
      { kind: "link", label: "View logs", href: "/admin/automation-control-center/logs" }
    ]
  };
}

function buildNotificationGateway(ctx) {
  const { controls, flags, plane, queue } = ctx;
  const comp = baseComponent(controls, "notificationGateway");
  const channels = notificationGateway.getChannelStatus();
  const deliveries = (queue && queue.available ? queue.live.recent : []).filter((job) => job.telegramAttempted);
  const lastDelivery = deliveries[0] || null;
  const lastSuccess = lastJobWhere(deliveries, (job) => job.telegramSent);
  const lastFailure = lastJobWhere(deliveries, (job) => !job.telegramSent);

  let health;
  if (!comp.enabled) health = healthOf("OFF", "Gateway flag is OFF");
  else if (plane.externalNotificationsPermitted !== true) health = healthOf("BLOCKED", "Control plane does not permit external notifications");
  else if (lastDelivery && !lastDelivery.telegramSent) health = healthOf("DEGRADED", "Last update alert was not delivered");
  else health = healthOf("HEALTHY", null);

  const dependencies = [
    dep("masterPermit", "External notifications permitted (LIVE + master)", plane.externalNotificationsPermitted === true)
  ];

  return {
    ...comp,
    name: "Notification Gateway",
    health,
    summary: [
      { label: "Enabled channels", value: channels.filter((c) => c.enabled).map((c) => c.channel).join(", ") || "None" },
      { label: "Telegram", value: onOff(flags.TELEGRAM_DELIVERY_ENABLED) },
      { label: "Last notification", value: lastDelivery ? lastDelivery.finishedOn : null, kind: "time" }
    ],
    explanation: {
      what: "Central authorization for outbound notifications. Telegram is the only implemented channel.",
      ifEnabled: "Channels that are individually ON (Telegram) may deliver notifications. The gateway never publishes pages.",
      ifDisabled: "All gateway deliveries, including Telegram, are blocked."
    },
    dependencies,
    blockedBy: blockedByFrom(dependencies),
    channels: channels.map((c) => ({
      channel: c.channel,
      enabled: c.enabled === true,
      implemented: c.implemented === true,
      future: c.inactiveFutureChannel === true
    })),
    config: [
      { label: "Gateway flag", value: onOff(flags.NOTIFICATION_GATEWAY_ENABLED) },
      { label: "Notification permission (control plane)", value: plane.externalNotificationsPermitted === true ? "PERMITTED" : "NOT PERMITTED" },
      { label: "Available channels", value: channels.map((c) => c.channel).join(", ") },
      { label: "Implemented channels", value: channels.filter((c) => c.implemented).map((c) => c.channel).join(", ") || "None" },
      { label: "Enabled channels", value: channels.filter((c) => c.enabled).map((c) => c.channel).join(", ") || "None" },
      { label: "Telegram dependency", value: `Telegram Delivery is ${onOff(flags.TELEGRAM_DELIVERY_ENABLED)}` },
      { label: "Rate limit", value: `${parseInt(process.env.NOTIFICATION_GATEWAY_RATE_LIMIT_PER_MIN || "60", 10)} / minute (per process)` },
      { label: "Pending notifications", value: "No notification queue — deliveries are synchronous inside worker jobs" },
      {
        label: "Notification types",
        value: "New update detected · Review item created · Selector issue · Repeated-failure warning · Daily heartbeat / summary · Site restored · Queue backlog"
      }
    ],
    activity: [
      { label: "Last update alert", value: lastDelivery ? lastDelivery.finishedOn : null, kind: "time" },
      { label: "Last successful update alert", value: lastSuccess ? lastSuccess.finishedOn : null, kind: "time" },
      { label: "Last failed / skipped update alert", value: lastFailure ? lastFailure.finishedOn : null, kind: "time" }
    ],
    historyNote: "Delivery outcomes come from retained LIVE worker job results; review / heartbeat / summary deliveries are only in process logs.",
    issues: lastFailure ? [{ level: "warn", message: "An update alert in retained history was not delivered (see worker logs).", at: lastFailure.finishedOn }] : [],
    actions: [{ kind: "link", label: "View logs", href: "/admin/automation-control-center/logs" }]
  };
}

function buildTelegram(ctx) {
  const { controls, flags, queue, sources } = ctx;
  const comp = baseComponent(controls, "telegram");
  const configured = isTelegramConfigured() === true;
  const deliverable = canDeliverTelegram() === true;
  const deliveries = (queue && queue.available ? queue.live.recent : []).filter((job) => job.telegramAttempted);
  const lastSuccess = lastJobWhere(deliveries, (job) => job.telegramSent);
  const lastFailure = lastJobWhere(deliveries, (job) => !job.telegramSent);
  const today = istDayKey(new Date().toISOString());
  const todayCount = queue && queue.available ? deliveries.filter((job) => job.telegramSent && istDayKey(job.finishedOn) === today).length : null;
  const schedulerEffective = canStartMonitoringScheduler() === true;

  let connectivity = "Unknown (no delivery in retained history)";
  if (!configured) connectivity = "Not configured";
  else if (deliveries[0]) connectivity = deliveries[0].telegramSent ? "OK (last delivery succeeded)" : "Last delivery failed";

  let health;
  if (!comp.enabled) health = healthOf("OFF", "Telegram flag is OFF");
  else if (!flags.NOTIFICATION_GATEWAY_ENABLED) health = healthOf("BLOCKED", "Notification Gateway is OFF");
  else if (!deliverable) health = healthOf("BLOCKED", "Control plane does not permit external notifications");
  else if (!configured) health = healthOf("DEGRADED", "Bot credentials are not configured on the server");
  else if (deliveries[0] && !deliveries[0].telegramSent) health = healthOf("DEGRADED", "Last update alert was not delivered");
  else health = healthOf("HEALTHY", null);

  const dependencies = [
    dep("gateway", "Notification Gateway", flags.NOTIFICATION_GATEWAY_ENABLED === true),
    dep("credentials", "Bot credentials configured (server env)", configured)
  ];

  return {
    ...comp,
    status: comp.enabled && !flags.NOTIFICATION_GATEWAY_ENABLED ? "BLOCKED" : comp.status,
    name: "Telegram Delivery",
    health,
    summary: [
      { label: "Bot status", value: configured ? "Configured" : "Not configured" },
      { label: "Destination", value: describeTelegramDestination(process.env.TELEGRAM_CHAT_ID) },
      { label: "Delivered today (IST)", value: todayCount != null ? String(todayCount) : NA }
    ],
    explanation: {
      what: "Sends operator notifications to the configured Telegram destination through the Notification Gateway.",
      ifEnabled: "Operators are notified about new official updates and review items. A Telegram notification never publishes anything — publishing always needs manual admin approval.",
      ifDisabled: "No Telegram messages are sent; monitoring and drafting continue unaffected."
    },
    flow: ["New Notice", "Update", "Match", "Draft", "Review", "Telegram notification"],
    dependencies,
    blockedBy: blockedByFrom(dependencies),
    config: [
      { label: "Telegram flag", value: onOff(flags.TELEGRAM_DELIVERY_ENABLED) },
      { label: "Deliverable now", value: deliverable ? "YES" : "NO" },
      { label: "Bot token", value: configured ? "Present (hidden)" : "Missing" },
      { label: "Destination type", value: describeTelegramDestination(process.env.TELEGRAM_CHAT_ID) },
      { label: "Bot connectivity", value: connectivity, note: "Inferred from delivery results; no live probe is sent from this page." },
      {
        label: "Heartbeat",
        value: deliverable && schedulerEffective ? "Eligible — once per day from the scheduler process" : "Not eligible (scheduler or Telegram not effective)"
      },
      { label: "New-update notifications", value: deliverable ? "Active (sent by LIVE worker on detected updates)" : "Inactive" },
      { label: "Review notifications", value: deliverable && canRunProductionPipeline() ? "Active (sent after review item creation)" : "Inactive" },
      { label: "Test send", value: "Not available from UI (no safe test mechanism)" }
    ],
    activity: [
      { label: "Last successful delivery", value: lastSuccess ? lastSuccess.finishedOn : null, kind: "time" },
      { label: "Last failed / skipped delivery", value: lastFailure ? lastFailure.finishedOn : null, kind: "time" },
      { label: "Delivered today (IST)", value: todayCount != null ? String(todayCount) : NA, note: "Update alerts in retained worker job history only." },
      { label: "Monitored sources feeding alerts", value: sources ? String(sources.filter((row) => row.liveEligible).length) : NA }
    ],
    issues: [
      ...(!configured ? [{ level: "error", message: "Telegram credentials are missing on the server." }] : []),
      ...(comp.enabled && !flags.NOTIFICATION_GATEWAY_ENABLED ? [{ level: "error", message: "Telegram is BLOCKED because Notification Gateway is OFF." }] : []),
      ...(lastFailure ? [{ level: "warn", message: "An update alert was not delivered (details in worker logs).", at: lastFailure.finishedOn }] : [])
    ],
    actions: [{ kind: "link", label: "View logs", href: "/admin/automation-control-center/logs" }]
  };
}

function buildWorker(ctx) {
  const { controls, flags, queue, collection } = ctx;
  const comp = baseComponent(controls, "worker");
  const effective = canRunAutomationWorkers() === true;
  const live = queue && queue.available ? queue.live : null;
  const heavy = queue && queue.available ? queue.heavy : null;
  const workers = live && Array.isArray(live.workers) ? live.workers : null;
  const jobs = live ? live.recent : [];
  const lastProcessed = jobs[0] || null;
  const lastSuccess = lastJobWhere(jobs, (job) => job.state === "completed");
  const lastFailure = lastJobWhere(jobs, (job) => job.state === "failed");
  const retries = jobs.filter((job) => job.attemptsMade > 1).length;
  const oldest = workers && workers.length ? Math.max(...workers.map((w) => Number(w.ageSeconds) || 0)) : null;
  const concurrency = parseInt(process.env.UPDATE_WORKER_CONCURRENCY || "5", 10);

  let health;
  if (!comp.enabled) health = healthOf("OFF", "Worker flag is OFF");
  else if (!effective) health = healthOf("BLOCKED", controls.components.find((c) => c.id === "worker")?.unavailableBecause || "Worker gates not satisfied");
  else if (!live) health = healthOf("UNKNOWN", "Queue metadata unavailable");
  else if (workers && workers.length === 0) health = healthOf("DEGRADED", "No worker process is connected to the LIVE queue");
  else if (live.counts.failed > 0) health = healthOf("DEGRADED", `${live.counts.failed} failed job(s) retained`);
  else health = healthOf("HEALTHY", null);

  const dependencies = [
    dep("monitoring", "Monitoring Bot", flags.PRODUCTION_MONITORING_ENABLED === true),
    dep("crawler", "LIVE Crawler", flags.LIVE_CRAWLER_ENABLED === true),
    dep("scheduler", "Scheduler (feeds the queue)", flags.SCHEDULER_ACTIVATION_ENABLED === true),
    dep("redis", "Redis queue connection", Boolean(queue && queue.available)),
    dep("database", "Database", collection.sites === "ok")
  ];
  const countsLabel = (q) =>
    q ? `${q.counts.waiting} waiting · ${q.counts.active} active · ${q.counts.completed} completed · ${q.counts.failed} failed` : NA;

  return {
    ...comp,
    name: "Worker",
    health,
    summary: [
      { label: "Connected workers", value: workers ? String(workers.length) : NA },
      { label: "Failed jobs", value: live ? String(live.counts.failed) : NA },
      { label: "Last processed", value: lastProcessed ? lastProcessed.finishedOn : null, kind: "time" }
    ],
    explanation: {
      what: "Separate PM2 process that executes queued LIVE checks (and PDF extraction jobs).",
      ifEnabled: "Queued jobs for allowlisted sources are executed: governed GET → change detection → update save → recruitment pipeline. It never publishes.",
      ifDisabled: "Queued LIVE jobs are skipped by the worker; nothing is fetched."
    },
    dependencies,
    blockedBy: blockedByFrom(dependencies).filter((label) => label !== "Scheduler (feeds the queue)"),
    config: [
      { label: "Worker flag", value: onOff(flags.WORKER_ACTIVATION_ENABLED) },
      { label: "Worker effective", value: effective ? "YES" : "NO" },
      {
        label: "Process status",
        value: workers ? (workers.length ? `ONLINE (${workers.length} connected)` : "No connected worker") : NA,
        note: "From Redis worker registrations."
      },
      { label: "Worker uptime (longest connection)", value: oldest != null ? `${Math.round(oldest / 60)} min` : NA },
      { label: "PM2 restart count", value: "Not available in-app (PM2 is not queried from the web process)" },
      { label: "Queue names", value: `${LIVE_QUEUE_NAME}, ${HEAVY_QUEUE_NAME}` },
      { label: `${LIVE_QUEUE_NAME}`, value: countsLabel(live) },
      { label: `${HEAVY_QUEUE_NAME}`, value: countsLabel(heavy) },
      { label: "LIVE job concurrency", value: Number.isFinite(concurrency) && concurrency > 0 ? String(concurrency) : "5" },
      { label: "Job retry policy", value: "3 attempts · exponential backoff from 5s" }
    ],
    activity: [
      {
        label: "Current jobs",
        value: live ? (live.pending.length ? live.pending.map((job) => `${job.state} #${job.siteId ?? "?"}`).join(", ") : "None") : NA
      },
      { label: "Last processed job", value: lastProcessed ? `${lastProcessed.outcome.label}${lastProcessed.siteId ? ` · source #${lastProcessed.siteId}` : ""}` : "No retained job history" },
      { label: "Last successful job", value: lastSuccess ? lastSuccess.finishedOn : null, kind: "time" },
      { label: "Last failure", value: lastFailure ? `${lastFailure.finishedOn || ""} ${lastFailure.outcome.detail || ""}`.trim() : "None in retained history" },
      { label: "Jobs retried (retained history)", value: live ? String(retries) : NA }
    ],
    jobs: jobs.slice(0, 10),
    issues: [
      ...(live && workers && workers.length === 0 && comp.enabled ? [{ level: "error", message: "Worker flag is ON but no worker process is connected to the queue." }] : []),
      ...(lastFailure ? [{ level: "warn", message: `Failed job: ${lastFailure.outcome.detail || "see logs"}`, at: lastFailure.finishedOn }] : []),
      ...(!live ? [{ level: "warn", message: "Queue metadata unavailable (Redis connection not ready)." }] : [])
    ],
    actions: [
      { kind: "link", label: "View queue", href: "/admin/automation-control-center/queue" },
      { kind: "link", label: "View health", href: "/admin/automation-control-center/health" }
    ]
  };
}

function buildAutoPublish(ctx) {
  const { controls, flags } = ctx;
  const comp = baseComponent(controls, "autoPublish");
  return {
    ...comp,
    inputKey: null,
    enabled: false,
    locked: true,
    name: "Auto-Publish",
    status: "LOCKED",
    currentState: flags.AUTO_PUBLISH_ENABLED === true ? "ON" : "OFF",
    blocked: isAutoPublishBlocked() === true,
    humanApproval: "REQUIRED",
    health: healthOf("LOCKED", "Permanently blocked by automation safety policy"),
    message:
      "Automatic publishing is permanently blocked by the current automation safety policy. Detected updates can proceed through Recruitment Match → AI Draft → Human Review, but publishing requires manual admin approval.",
    actions: []
  };
}

function buildPipeline(ctx) {
  const { flags, plane } = ctx;
  const stage = (id, label, on, detail) => ({ id, label, state: on ? "ON" : "OFF", detail: detail || null });
  return [
    stage("monitoring", "Monitoring Bot", flags.PRODUCTION_MONITORING_ENABLED === true && plane.monitoringFetchPermitted === true),
    stage("crawler", "LIVE Crawler", canEnqueueLiveCrawlerJobs() === true),
    stage("schedulerWorker", "Scheduler / Worker", canStartMonitoringScheduler() === true && canRunAutomationWorkers() === true),
    stage("detection", "Update Detection", canRunAutomationWorkers() === true),
    stage("match", "Recruitment Match", canRunProductionPipeline() === true),
    stage("aiDraft", "AI Draft", canAutoDraft() === true),
    { id: "review", label: "Human Review", state: "REQUIRED", detail: null },
    stage("telegram", "Telegram Notification", canDeliverTelegram() === true),
    { id: "publish", label: "Manual Publish", state: "MANUAL", detail: "Auto-Publish LOCKED" }
  ];
}

async function getControlsComponentDetails() {
  const collection = {};
  const controls = accService.getPublishingControlState();
  const flags = getAutomationFlags();
  const plane = getControlPlaneSnapshot();
  const allowlist = readLiveAllowlist();

  const [sites, queue, lock, audit, pipeline] = await Promise.all([
    settle("sites", collectSites, collection),
    settle("queue", collectQueueInfo, collection),
    settle("schedulerLock", collectSchedulerLock, collection),
    settle("audit", collectAudit, collection),
    settle("pipeline", collectPipelineRows, collection)
  ]);

  const sources = sites ? evaluateSources(sites, allowlist) : null;
  const ctx = {
    controls,
    flags,
    plane,
    allowlist,
    sources,
    queue: queue || { available: false, reason: collection.queue },
    lock: lock || { available: false, reason: collection.schedulerLock },
    audit: audit || [],
    pipeline: pipeline || { updates: null, drafts: null, published: null, reviews: null },
    collection
  };

  const lastDryRun = await accService.getLastDryRunSummary().catch(() => null);

  return {
    generatedAt: new Date().toISOString(),
    mode: plane.mode,
    live: plane.live === true,
    masterEnabled: plane.masterEnabled === true,
    emergencyStop: plane.emergencyStop === true,
    autoPublishLocked: isAutoPublishBlocked() === true,
    allowlist: { valid: allowlist.valid, reason: allowlist.reason, sourceIds: allowlist.sourceIds },
    flags: {
      PRODUCTION_MONITORING_ENABLED: flags.PRODUCTION_MONITORING_ENABLED === true,
      LIVE_CRAWLER_ENABLED: flags.LIVE_CRAWLER_ENABLED === true,
      SCHEDULER_ACTIVATION_ENABLED: flags.SCHEDULER_ACTIVATION_ENABLED === true,
      WORKER_ACTIVATION_ENABLED: flags.WORKER_ACTIVATION_ENABLED === true,
      RECRUITMENT_PIPELINE_ENABLED: flags.RECRUITMENT_PIPELINE_ENABLED === true,
      AUTO_DRAFT_ENABLED: flags.AUTO_DRAFT_ENABLED === true,
      NOTIFICATION_GATEWAY_ENABLED: flags.NOTIFICATION_GATEWAY_ENABLED === true,
      TELEGRAM_DELIVERY_ENABLED: flags.TELEGRAM_DELIVERY_ENABLED === true,
      CRON_ACTIVATION_ENABLED: flags.CRON_ACTIVATION_ENABLED === true,
      AUTO_PUBLISH_ENABLED: false,
      AUTOMATION_MASTER_ENABLED: flags.AUTOMATION_MASTER_ENABLED === true
    },
    pipeline: buildPipeline(ctx),
    components: {
      monitoring: buildMonitoring(ctx),
      crawler: buildCrawler(ctx),
      aiDraft: buildAiDraft(ctx),
      scheduler: buildScheduler(ctx),
      notificationGateway: buildNotificationGateway(ctx),
      telegram: buildTelegram(ctx),
      worker: buildWorker(ctx),
      autoPublish: buildAutoPublish(ctx)
    },
    sources: sources || [],
    lastDryRun: lastDryRun
      ? {
          available: lastDryRun.available === true,
          ranAt: toIso(lastDryRun.ranAt),
          count: Number(lastDryRun.count) || 0,
          note: safeText(lastDryRun.note, 200),
          dryRunModeRequired: true,
          currentModeAllowsDryRun: plane.dryRun === true
        }
      : null,
    collection
  };
}

module.exports = {
  getControlsComponentDetails,
  describeTelegramDestination,
  redactSecrets,
  evaluateSources,
  describeJobOutcome
};
