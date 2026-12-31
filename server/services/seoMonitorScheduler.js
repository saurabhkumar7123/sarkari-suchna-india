"use strict";

/**
 * Periodic SEO monitoring. Independent of recruitment automation flags.
 * Intervals are intentionally slow to respect Google quotas.
 */

const logger = require("../utils/logger");
const redisClient = require("../config/redis");
const { syncSeoMonitoring } = require("./seoMonitoring.service");
const { sitemapFileNeedsRebuild } = require("../lib/sitemapGenerator");
const { runSitemapRefresh } = require("./sitemapRefresh.service");

const LOCK_KEY = "lock:seo-monitor-scheduler";
const INTERVAL_MS = Math.max(
  6 * 60 * 60 * 1000,
  parseInt(process.env.SEO_MONITOR_INTERVAL_MS || String(6 * 60 * 60 * 1000), 10) || 6 * 60 * 60 * 1000
);

let timer = null;
let startupTimer = null;
let running = false;

function lockTtlSeconds() {
  return Math.ceil(INTERVAL_MS / 1000) + 60;
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

async function releaseLeader() {
  if (!redisClient || !redisClient.isOpen) return;
  try {
    const owner = await redisClient.get(LOCK_KEY);
    if (owner === String(process.pid)) {
      await redisClient.del(LOCK_KEY);
    }
  } catch {
    // ignore lock release errors
  }
}

async function acquireLeader() {
  if (!redisClient || !redisClient.isOpen) return true;
  const pid = String(process.pid);
  const ttl = lockTtlSeconds();
  try {
    const acquired = await redisClient.set(LOCK_KEY, pid, {
      NX: true,
      EX: ttl
    });
    if (acquired === "OK") return true;
    const owner = await redisClient.get(LOCK_KEY);
    if (owner === pid) {
      await redisClient.expire(LOCK_KEY, ttl);
      return true;
    }
    if (owner && !isPidAlive(owner)) {
      const current = await redisClient.get(LOCK_KEY);
      if (current === owner) {
        await redisClient.del(LOCK_KEY);
        const retry = await redisClient.set(LOCK_KEY, pid, {
          NX: true,
          EX: ttl
        });
        logger.info("seo: cleared stale monitoring scheduler lock", { stalePid: owner });
        return retry === "OK";
      }
    }
    return false;
  } catch {
    return true;
  }
}

async function tick(reason = "schedule") {
  if (running) return { skipped: true, reason: "already_running" };
  running = true;
  try {
    if (!(await acquireLeader())) {
      logger.info("seo: monitoring tick skipped; another process holds the lock", { reason });
      return { skipped: true, reason: "lock_held" };
    }
    const needsRebuild = await sitemapFileNeedsRebuild().catch(() => true);
    if (needsRebuild) {
      await runSitemapRefresh(`seo-monitor:${reason}`).catch((err) => {
        logger.warn("seo: scheduled sitemap refresh failed", {
          message: err && err.message ? err.message : String(err)
        });
      });
    }
    const result = await syncSeoMonitoring({ inspect: true });
    const searchConsoleOk = Boolean(result && result.searchConsole && result.searchConsole.ok);
    const ga4Ok = Boolean(result && result.ga4 && result.ga4.ok);
    const tickLog = searchConsoleOk && ga4Ok ? logger.info.bind(logger) : logger.warn.bind(logger);
    tickLog("seo: monitoring tick finished", {
      reason,
      searchConsoleOk,
      ga4Ok,
      searchConsoleError: result && result.searchConsole ? result.searchConsole.error || null : null,
      ga4Error: result && result.ga4 ? result.ga4.error || null : null
    });
    return { skipped: false, result };
  } catch (err) {
    logger.warn("seo: monitoring tick failed", {
      message: err && err.message ? err.message : String(err)
    });
    return { skipped: false, error: err && err.message ? err.message : String(err) };
  } finally {
    running = false;
  }
}

function startSeoMonitorScheduler() {
  if (process.env.NODE_ENV === "test") return null;
  if (String(process.env.SEO_MONITOR_SCHEDULER || "1").trim() === "0") return null;
  if (timer) return { stop: stopSeoMonitorScheduler };
  timer = setInterval(() => {
    tick("interval").catch(() => {});
  }, INTERVAL_MS);
  if (typeof timer.unref === "function") timer.unref();
  startupTimer = setTimeout(() => {
    tick("startup").catch(() => {});
  }, 20000);
  if (startupTimer && typeof startupTimer.unref === "function") startupTimer.unref();
  logger.info("seo: monitoring scheduler started", { intervalMs: INTERVAL_MS });
  return { stop: stopSeoMonitorScheduler };
}

function stopSeoMonitorScheduler() {
  if (timer) clearInterval(timer);
  if (startupTimer) clearTimeout(startupTimer);
  timer = null;
  startupTimer = null;
  releaseLeader().catch(() => {});
}

module.exports = {
  LOCK_KEY,
  startSeoMonitorScheduler,
  stopSeoMonitorScheduler,
  tick,
  acquireLeader,
  releaseLeader,
  isPidAlive
};
