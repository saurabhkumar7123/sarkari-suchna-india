const logger = require("../../utils/logger");
const {
  ensureTables,
  fetchSites,
  planUpdateRetention
} = require("./updates.repository");
const { siteCheckQueue } = require("../queue/siteQueue");
const {
  canSendTelegram,
  sendTelegramMessage,
  buildHeartbeatMessage,
  buildDailySummaryMessage
} = require("./telegramNotifier");
const {
  canStartMonitoringScheduler,
  canStartSchedulerProcess,
  canEnqueueLiveCrawlerJobs,
  getAutomationFlags
} = require("../../config/automationFlags");
const { assertSafeMonitoringUrl } = require("./monitoringUrlSafety");
const {
  buildSourcePolicy,
  readLiveAllowlist,
  evaluateLiveEligibility
} = require("./sourceGovernancePolicy");
const { isDryRunMode } = require("../../config/automationFlags");
const {
  recordBlockedSecurityEvent,
  SECURITY_EVENT_TYPES
} = require("./monitoringSecurityAudit");
const {
  readOperationalState,
  resolveQueueJobOptions,
  SCHEDULER_INTERVAL_OPTIONS
} = require("../../config/automationControlPlane");

const MIN_INTERVAL = 5;
const MAX_INTERVAL = 10;
const DEFAULT_INTERVAL = 10;

function envIntervalMinutes() {
  const raw = parseInt(process.env.UPDATE_CHECK_INTERVAL_MINUTES || String(DEFAULT_INTERVAL), 10);
  if (!Number.isFinite(raw)) return DEFAULT_INTERVAL;
  return Math.min(MAX_INTERVAL, Math.max(MIN_INTERVAL, raw));
}

/**
 * Environment stays clamped to 5–10 minutes.
 * A saved control-plane value may be 10, 15, or 30. Longer intervals only
 * wake the existing timer less often; they do not start another scheduler.
 */
function getIntervalMinutes() {
  try {
    const saved = readOperationalState({ force: true }).schedulerIntervalMinutes;
    if (SCHEDULER_INTERVAL_OPTIONS.includes(saved)) return saved;
  } catch {
    /* keep the environment clamp */
  }
  return envIntervalMinutes();
}

let isRunning = false;
let timer = null;
let intervalCallback = null;
let activeIntervalMs = null;
let isSchedulerActive = false;
let startInProgress = false;
let schedulerHandle = null;
let lastHeartbeatDate = "";
let lastSummaryDate = "";
let cycleCounter = 0;

const CLEANUP_DAYS = parseInt(process.env.UPDATE_RETENTION_DAYS || "30", 10);
const HIGH_PRIORITY_VALUE = parseInt(process.env.UPDATE_HIGH_PRIORITY_VALUE || "2", 10);

function getSiteCheckJobId(siteId) {
  return `site-check-${Number(siteId)}`;
}

async function enqueueSiteCheckJob(site, queuePriority) {
  const siteId = Number(site && site.id);
  const jobId = getSiteCheckJobId(siteId);
  const existingJob = await siteCheckQueue.getJob(jobId);
  if (existingJob) {
    const state = await existingJob.getState().catch(() => "unknown");
    if (["waiting", "active", "delayed", "prioritized"].includes(state)) {
      logger.info("updates: duplicate site job skipped", {
        siteId,
        siteName: site && site.name ? site.name : "unknown",
        jobId,
        state
      });
      return { skipped: true, jobId, state };
    }

    if (["completed", "failed"].includes(state)) {
      logger.info("updates: removing terminal site job before re-enqueue", {
        siteId,
        siteName: site?.name,
        jobId,
        state
      });

      await existingJob.remove();
    }
  }

  const queueOptions = resolveQueueJobOptions();
  await siteCheckQueue.add(
    "check-site",
    {
      siteId: site.id,
      name: site.name,
      url: site.url,
      selector: site.selector,
      priority: Number(site.priority || 1)
    },
    {
      jobId,
      removeOnComplete: 200,
      removeOnFail: 500,
      attempts: queueOptions.attempts,
      backoff: { type: "exponential", delay: queueOptions.backoffMs },
      priority: queuePriority
    }
  );

  const addedJob = await siteCheckQueue.getJob(jobId);
  const addedState = addedJob
    ? await addedJob.getState().catch(() => "unknown")
    : "missing";

  logger.info("updates: site job queued", {
    siteId,
    siteName: site?.name,
    jobId,
    state: addedState
  });

  return { skipped: false, jobId, state: "enqueued" };
}

async function maybeSendHeartbeat() {
  const today = new Date().toISOString().slice(0, 10);
  if (lastHeartbeatDate === today) return;
  if (!canSendTelegram()) return;

  await sendTelegramMessage(buildHeartbeatMessage());
  lastHeartbeatDate = today;
  logger.info("updates: heartbeat sent", { date: today });
}

async function maybeSendDailySummary(stats) {
  const today = new Date().toISOString().slice(0, 10);
  if (lastSummaryDate === today) return;
  if (!canSendTelegram()) return;
  const msg = buildDailySummaryMessage(stats);
  await sendTelegramMessage(msg);
  lastSummaryDate = today;
  logger.info("updates: daily summary sent", { date: today, ...stats });
}

function shouldCheckSiteThisCycle(site, liveAllowlist = readLiveAllowlist()) {
  if (!site.active) return false;
  const eligibility = evaluateLiveEligibility(site, { allowlist: liveAllowlist });
  if (!eligibility.allowed) {
    logger.info("updates: site skipped; not LIVE-allowlisted", {
      siteId: site.id,
      siteName: site && site.name ? site.name : null,
      reason: eligibility.reason
    });
    return false;
  }
  try {
    assertSafeMonitoringUrl(site.url);
  } catch (err) {
    logger.warn("updates: site skipped; invalid or private monitoring URL", {
      siteId: site.id,
      siteName: site && site.name ? site.name : null,
      url: site && site.url ? site.url : null,
      reason: err && err.message ? err.message : String(err)
    });
    return false;
  }
  if (site.nextRetryAt) {
    const retryAt = new Date(site.nextRetryAt);
    if (!Number.isNaN(retryAt.getTime()) && retryAt.getTime() > Date.now()) return false;
  }

  // Per-source poll interval from governance policy (failure-isolated).
  try {
    const policy = buildSourcePolicy(site);
    const intervalMs = Math.max(MIN_INTERVAL, policy.pollIntervalMinutes || DEFAULT_INTERVAL) * 60 * 1000;
    if (site.lastCheckedAt) {
      const last = new Date(site.lastCheckedAt).getTime();
      if (Number.isFinite(last) && Date.now() - last < intervalMs) {
        return false;
      }
    }
  } catch (policyErr) {
    logger.warn("updates: source policy evaluation failed; skipping site", {
      siteId: site.id,
      message: policyErr && policyErr.message ? policyErr.message : String(policyErr)
    });
    recordBlockedSecurityEvent({
      eventType: SECURITY_EVENT_TYPES.SCHEDULER_FAILURE,
      reason: "source_policy_evaluation_failed",
      siteId: site.id,
      action: "SCHEDULER_SKIP_SITE"
    }).catch(() => null);
    return false;
  }

  const p = Number(site.priority || 1);
  // High priority checked every eligible cycle; normal priority every second cycle.
  if (p >= HIGH_PRIORITY_VALUE) return true;
  return cycleCounter % 2 === 0;
}

async function runOnce() {
  if (isRunning) {
    logger.warn("updates: previous cycle still running, skipping overlap");
    return { skipped: true, reason: "overlap" };
  }

  isRunning = true;
  try {
    cycleCounter += 1;
    const flags = getAutomationFlags();
    logger.info("updates: cycle started", {
      cycle: cycleCounter,
      mode: flags.LIVE_CRAWLER_ENABLED === true ? "live" : "scheduler_only",
      SCHEDULER_ACTIVATION_ENABLED: flags.SCHEDULER_ACTIVATION_ENABLED,
      PRODUCTION_MONITORING_ENABLED: flags.PRODUCTION_MONITORING_ENABLED,
      LIVE_CRAWLER_ENABLED: flags.LIVE_CRAWLER_ENABLED,
      AUTO_DRAFT_ENABLED: flags.AUTO_DRAFT_ENABLED,
      TELEGRAM_DELIVERY_ENABLED: flags.TELEGRAM_DELIVERY_ENABLED,
      NOTIFICATION_GATEWAY_ENABLED: flags.NOTIFICATION_GATEWAY_ENABLED,
      AUTO_PUBLISH_ENABLED: flags.AUTO_PUBLISH_ENABLED,
      RECRUITMENT_PIPELINE_ENABLED: flags.RECRUITMENT_PIPELINE_ENABLED
    });

    if (!canEnqueueLiveCrawlerJobs()) {
      if (isDryRunMode()) {
        logger.info("updates: dry-run mode active — live enqueue suppressed (use ACC dry-run runner)", {
          enqueue: false,
          dryRun: true,
          publish: false,
          telegramAttempted: false
        });
        return {
          mode: "dry_run_scheduler",
          enqueued: 0,
          crawled: false,
          telegramAttempted: false,
          published: false,
          dryRun: true
        };
      }
      logger.warn("updates: live crawler blocked; scheduler-only cycle", {
        enqueue: false,
        cleanup: false,
        telegramAttempted: false,
        publish: false,
        AUTO_PUBLISH_ENABLED: flags.AUTO_PUBLISH_ENABLED
      });
      return {
        mode: "scheduler_only",
        enqueued: 0,
        crawled: false,
        telegramAttempted: false,
        published: false
      };
    }

    await maybeSendHeartbeat();
    // Retention is report-only: the scheduler never deletes detected updates.
    try {
      const retention = await planUpdateRetention(CLEANUP_DAYS);
      if (retention.eligible > 0) logger.info("updates: retention dry run (nothing deleted)", retention);
    } catch (retentionErr) {
      logger.warn("updates: retention dry run unavailable", {
        message: retentionErr && retentionErr.message ? retentionErr.message : String(retentionErr)
      });
    }

    const sites = await fetchSites();
    const liveAllowlist = readLiveAllowlist();
    logger.info("updates: loaded sites", {
      count: sites.length,
      liveAllowlist: liveAllowlist.valid ? liveAllowlist.sourceIds : null
    });
    if (!liveAllowlist.valid) {
      logger.warn("updates: LIVE allowlist unavailable; no source is eligible this cycle", {
        reason: liveAllowlist.reason
      });
    }
    const stats = { checked: 0, enqueued: 0, errors: 0 };

    for (const site of sites) {
      if (!shouldCheckSiteThisCycle(site, liveAllowlist)) continue;
      try {
        stats.checked += 1;
        const sitePriority = Number(site.priority || 1);
        const queuePriority = sitePriority >= HIGH_PRIORITY_VALUE ? 1 : 5;
        const enqueueResult = await enqueueSiteCheckJob(site, queuePriority);
        if (enqueueResult.skipped) continue;
        logger.info("updates: site enqueued", {
          siteId: site.id,
          siteName: site.name,
          queuePriority,
          jobId: enqueueResult.jobId
        });
        stats.enqueued += 1;
      } catch (siteErr) {
        stats.errors += 1;
        logger.error("updates: site enqueue failed", {
          siteId: site.id,
          siteName: site.name,
          message: siteErr && siteErr.message ? siteErr.message : String(siteErr)
        });
      }
    }
    logger.warn("updates: live monitoring cycle", {
      checked: stats.checked,
      enqueued: stats.enqueued,
      errors: stats.errors,
      AUTO_PUBLISH_ENABLED: flags.AUTO_PUBLISH_ENABLED,
      TELEGRAM_DELIVERY_ENABLED: flags.TELEGRAM_DELIVERY_ENABLED
    });
    await maybeSendDailySummary(stats);
    return { mode: "live", enqueued: stats.enqueued, crawled: true };
  } catch (err) {
    logger.error("updates: cycle failed", {
      message: err && err.message ? err.message : String(err)
    });
    return { mode: "error", enqueued: 0 };
  } finally {
    logger.info("updates: cycle finished");
    isRunning = false;
  }
}

function inactiveSchedulerHandle() {
  return {
    stop: () => {},
    isActive: () => false
  };
}

function isUpdateSchedulerActive() {
  return isSchedulerActive === true;
}

async function startUpdateScheduler(options = {}) {
  if (!canStartSchedulerProcess()) {
    logger.warn("updates: scheduler start skipped by automation flags");
    return inactiveSchedulerHandle();
  }

  const verifyOwnership =
    options && typeof options.verifyOwnership === "function" ? options.verifyOwnership : null;
  const onLockLost =
    options && typeof options.onLockLost === "function" ? options.onLockLost : null;
  const onStop = options && typeof options.onStop === "function" ? options.onStop : null;

  function stopScheduler(reason) {
    if (!isSchedulerActive && !timer && !startInProgress) return;
    isSchedulerActive = false;
    startInProgress = false;
    intervalCallback = null;
    activeIntervalMs = null;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    logger.warn("updates: scheduler stopped", { reason: reason || "manual" });
    if (onStop) {
      try {
        onStop(reason || "manual");
      } catch {}
    }
    schedulerHandle = {
      stop: (stopReason) => stopScheduler(stopReason || "manual"),
      isActive: () => isSchedulerActive
    };
  }

  if (isSchedulerActive || timer || startInProgress) {
    logger.warn("updates: scheduler already active; duplicate start ignored");
    return schedulerHandle || {
      stop: (reason) => stopScheduler(reason || "manual"),
      isActive: () => isSchedulerActive
    };
  }

  startInProgress = true;

  async function ensureOwnershipOrStop(source) {
    if (!verifyOwnership) return true;
    try {
      const owned = await verifyOwnership();
      if (owned) return true;
      logger.warn("updates: scheduler lock lost; stopping scheduler", { source });
      stopScheduler("lock_lost");
      if (onLockLost) {
        try {
          await onLockLost();
        } catch {}
      }
      return false;
    } catch (err) {
      logger.warn("updates: ownership verification failed; stopping scheduler", {
        source,
        message: err && err.message ? err.message : String(err)
      });
      stopScheduler("ownership_check_failed");
      return false;
    }
  }

  try {
    const flags = getAutomationFlags();
    if (canEnqueueLiveCrawlerJobs()) {
      await ensureTables();
    }
    const intervalMinutes = getIntervalMinutes();
    const intervalMs = intervalMinutes * 60 * 1000;

    isSchedulerActive = true;
    logger.info("updates: scheduler starting", {
      intervalMinutes,
      mode: flags.LIVE_CRAWLER_ENABLED === true ? "live" : "scheduler_only",
      telegramConfigured: canSendTelegram(),
      LIVE_CRAWLER_ENABLED: flags.LIVE_CRAWLER_ENABLED,
      AUTO_PUBLISH_ENABLED: flags.AUTO_PUBLISH_ENABLED
    });

    const canRunInitialCycle = await ensureOwnershipOrStop("startup");
    if (canRunInitialCycle) {
      await runOnce();
    }

    intervalCallback = async () => {
      if (!isSchedulerActive) return;
      const canRunCycle = await ensureOwnershipOrStop("interval");
      if (!canRunCycle) return;
      await runOnce().catch((err) => {
        logger.error("updates: unhandled runOnce error", {
          message: err && err.message ? err.message : String(err)
        });
      });
    };
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    timer = setInterval(intervalCallback, intervalMs);
    activeIntervalMs = intervalMs;

    schedulerHandle = {
      stop: (reason) => stopScheduler(reason || "manual"),
      isActive: () => isSchedulerActive
    };
    return schedulerHandle;
  } finally {
    startInProgress = false;
  }
}

function syncSchedulerInterval() {
  const minutes = getIntervalMinutes();
  const intervalMs = minutes * 60 * 1000;
  if (!isSchedulerActive || typeof intervalCallback !== "function") {
    return {
      appliedNow: false,
      unchanged: false,
      reason: "scheduler_not_running_in_this_process",
      minutes
    };
  }
  if (timer && activeIntervalMs === intervalMs) {
    return { appliedNow: true, unchanged: true, reason: null, minutes };
  }
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  timer = setInterval(intervalCallback, intervalMs);
  activeIntervalMs = intervalMs;
  logger.info("updates: scheduler interval applied", { intervalMinutes: minutes });
  return { appliedNow: true, unchanged: false, reason: null, minutes };
}

function getSchedulerRuntimeState() {
  return {
    active: isSchedulerActive === true,
    timerInstalled: Boolean(timer),
    activeIntervalMs,
    intervalMinutes: getIntervalMinutes()
  };
}

function stopUpdateScheduler(reason) {
  if (schedulerHandle && typeof schedulerHandle.stop === "function") {
    schedulerHandle.stop(reason || "stop");
    return;
  }
  isSchedulerActive = false;
  startInProgress = false;
  intervalCallback = null;
  activeIntervalMs = null;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

async function triggerManualUpdateCheck() {
  if (!canStartMonitoringScheduler()) {
    logger.warn("updates: manual run skipped by automation flags");
    return { success: true, skipped: true, reason: "flag_disabled" };
  }
  logger.info("updates: manual run requested");
  await runOnce();
  return { success: true };
}

module.exports = {
  startUpdateScheduler,
  stopUpdateScheduler,
  syncSchedulerInterval,
  getSchedulerRuntimeState,
  getIntervalMinutes,
  triggerManualUpdateCheck,
  isUpdateSchedulerActive
};
