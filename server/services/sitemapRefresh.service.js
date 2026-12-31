"use strict";

/**
 * Debounced, locked sitemap refresh.
 * Public pages stay available if generation fails. Duplicate events collapse
 * into one rebuild because the sitemap is always generated from current DB state.
 * Google Indexing API is never called.
 */

const logger = require("../utils/logger");
const db = require("../config/db");
const redisClient = require("../config/redis");
const { writeSitemapFile } = require("../lib/sitemapGenerator");
const { indexingApiStatus } = require("../lib/seo/indexingApi");

const LOCK_KEY = "lock:sitemap-generation";
const DIRTY_KEY = "seo:sitemap:dirty";
const LOCK_TTL_SECONDS = 120;
const DEBOUNCE_MS = Math.max(1000, parseInt(process.env.SITEMAP_REFRESH_DEBOUNCE_MS || "4000", 10) || 4000);
const MAX_ATTEMPTS = 4;

let debounceTimer = null;
let inProcessLock = false;
let pendingReason = "unspecified";
let pendingEvent = null;
let refreshWaiters = [];

function loadSeoRepo() {
  try {
    return require("../repositories/seoMonitoring.repository");
  } catch {
    return null;
  }
}

function publicUrlForSlug(slug) {
  try {
    const { getSitemapBaseUrl, canonicalizeSeoUrl } = require("../utils/baseUrl");
    const base = getSitemapBaseUrl();
    if (!base || !slug) return null;
    return canonicalizeSeoUrl(`${base}/${String(slug).replace(/^\/+/, "")}`, base);
  } catch {
    return null;
  }
}

async function recordSeoEvent(event = {}) {
  const seoRepo = loadSeoRepo();
  if (!seoRepo) return false;
  try {
    return await seoRepo.insertEvent({
      eventType: event.eventType || "sitemap_refresh",
      slug: event.slug || null,
      url: event.url || publicUrlForSlug(event.slug),
      pageKind: event.pageKind || null,
      reason: event.reason || null,
      meaningful: event.meaningful !== false
    });
  } catch (err) {
    logger.warn("seo: could not record URL event", {
      message: err && err.message ? err.message : String(err)
    });
    return false;
  }
}

async function acquireLock() {
  if (redisClient && redisClient.isOpen) {
    try {
      const acquired = await redisClient.set(LOCK_KEY, String(process.pid), {
        NX: true,
        EX: LOCK_TTL_SECONDS
      });
      if (acquired === "OK") return "redis";
      return null;
    } catch (err) {
      logger.warn("seo: sitemap Redis lock unavailable, using in-process lock", {
        message: err && err.message ? err.message : String(err)
      });
    }
  }
  if (inProcessLock) return null;
  inProcessLock = true;
  return "memory";
}

async function releaseLock(kind) {
  if (kind === "redis" && redisClient && redisClient.isOpen) {
    try {
      const owner = await redisClient.get(LOCK_KEY);
      if (owner === String(process.pid)) await redisClient.del(LOCK_KEY);
    } catch {
      // lock expires on its own
    }
    return;
  }
  if (kind === "memory") inProcessLock = false;
}

async function markDirty() {
  if (redisClient && redisClient.isOpen) {
    try {
      await redisClient.set(DIRTY_KEY, "1", { EX: 3600 });
    } catch {
      // ignore
    }
  }
}

async function consumeDirty() {
  if (redisClient && redisClient.isOpen) {
    try {
      const value = await redisClient.get(DIRTY_KEY);
      if (value) await redisClient.del(DIRTY_KEY);
      return Boolean(value);
    } catch {
      return false;
    }
  }
  return false;
}

async function persistSitemapSuccess(result, reason) {
  const payload = {
    ok: true,
    at: new Date().toISOString(),
    reason: reason || null,
    urlCount: result && result.urlCount,
    path: result && result.path,
    error: null
  };
  const seoRepo = loadSeoRepo();
  if (!seoRepo) return payload;
  try {
    await seoRepo.setState("sitemap_generation", payload);
    const { loadPublicSitemapPages } = require("../lib/sitemapGenerator");
    const { getSitemapBaseUrl, canonicalizeSeoUrl } = require("../utils/baseUrl");
    const {
      inspectSearchConsoleConfig,
      toSearchConsolePropertyUrl
    } = require("../lib/seo/diagnosticsCenter/searchConsole");
    const base = getSitemapBaseUrl();
    const gscSiteUrl = inspectSearchConsoleConfig().siteUrl;
    const pages = await loadPublicSitemapPages(db);
    await seoRepo.markSitemapMembership(
      pages.map((page) => ({
        url: toSearchConsolePropertyUrl(
          canonicalizeSeoUrl(page.canonicalUrl || `${base}/${page.slug}`, base),
          gscSiteUrl
        ),
        slug: page.slug,
        pageKind: page.pageKind,
        lastmod: page.lastmod || null
      }))
    );
  } catch (err) {
    logger.warn("seo: sitemap membership store failed", {
      message: err && err.message ? err.message : String(err)
    });
  }
  return payload;
}

async function persistSitemapFailure(error, reason) {
  const payload = {
    ok: false,
    at: new Date().toISOString(),
    reason: reason || null,
    error: error && error.message ? error.message : String(error)
  };
  const seoRepo = loadSeoRepo();
  if (!seoRepo) return payload;
  try {
    await seoRepo.setState("sitemap_generation_error", payload);
  } catch (err) {
    logger.warn("seo: sitemap failure state store failed", {
      message: err && err.message ? err.message : String(err)
    });
  }
  return payload;
}

async function enqueueSitemapJob(reason) {
  try {
    const { seoTaskQueue } = require("./queue/siteQueue");
    await seoTaskQueue.add(
      "sitemap-refresh",
      { reason: reason || "queued" },
      {
        jobId: "sitemap-refresh",
        delay: DEBOUNCE_MS,
        attempts: MAX_ATTEMPTS,
        backoff: { type: "exponential", delay: 5000 },
        removeOnComplete: 50,
        removeOnFail: 50
      }
    );
    return true;
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    if (/already exists|duplicat/i.test(message)) return true;
    logger.warn("seo: sitemap queue unavailable", { message });
    return false;
  }
}

async function runSitemapRefresh(reason = "manual") {
  const lock = await acquireLock();
  if (!lock) {
    await markDirty();
    logger.info("seo: sitemap generation already running", { reason });
    return { skipped: true, reason: "locked" };
  }

  let lastError = null;
  try {
    await consumeDirty();
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        const result = await writeSitemapFile(db);
        const state = await persistSitemapSuccess(result, reason);
        logger.info("seo: sitemap generated", {
          reason,
          urlCount: result.urlCount,
          attempt
        });
        if (await consumeDirty()) {
          logger.info("seo: sitemap dirty during generation; rebuilding once more");
          const again = await writeSitemapFile(db);
          await persistSitemapSuccess(again, `${reason}:dirty`);
          return { skipped: false, ...again, state };
        }
        return { skipped: false, ...result, state };
      } catch (err) {
        lastError = err;
        logger.warn("seo: sitemap generation attempt failed", {
          reason,
          attempt,
          message: err && err.message ? err.message : String(err)
        });
        if (attempt < MAX_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        }
      }
    }
    await persistSitemapFailure(lastError, reason);
    throw lastError;
  } finally {
    await releaseLock(lock);
  }
}

function notifyRefreshWaiters(result, error) {
  const waiters = refreshWaiters;
  refreshWaiters = [];
  for (const waiter of waiters) {
    if (error) waiter.reject(error);
    else waiter.resolve(result);
  }
}

function requestSitemapRefresh(reason, event) {
  pendingReason = reason || pendingReason;
  if (event) pendingEvent = event;
  if (event && event.meaningful !== false) {
    recordSeoEvent({ ...event, reason: event.reason || reason }).catch(() => {});
  }
  markDirty().catch(() => {});
  enqueueSitemapJob(pendingReason).catch(() => {});

  const wait = new Promise((resolve, reject) => {
    refreshWaiters.push({ resolve, reject });
  });

  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    const runReason = pendingReason;
    const runEvent = pendingEvent;
    pendingEvent = null;
    debounceTimer = null;
    runSitemapRefresh(runReason)
      .then((result) => {
        notifyRefreshWaiters(result);
      })
      .catch((err) => {
        logger.warn("seo: sitemap refresh failed; public pages remain available", {
          reason: runReason,
          slug: runEvent && runEvent.slug,
          message: err && err.message ? err.message : String(err)
        });
        notifyRefreshWaiters(null, err);
      });
  }, DEBOUNCE_MS);
  if (typeof debounceTimer.unref === "function") debounceTimer.unref();
  wait.catch(() => {});
  return wait;
}

module.exports = {
  requestSitemapRefresh,
  runSitemapRefresh,
  recordSeoEvent,
  enqueueSitemapJob,
  indexingApiStatus
};
