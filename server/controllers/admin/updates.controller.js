const asyncHandler = require("../../utils/asyncHandler");
const {
  fetchSites,
  createSite,
  getSiteById,
  updateSite,
  fetchRecentUpdates,
  restoreSite,
  disableSite
} = require("../../services/updates/updates.repository");
const { assertMonitoringSiteWritable } = require("../../services/updates/monitoringSiteWriteGuard");
const { assertSafeToActivateMonitoringSource } = require("../../services/updates/monitoringSourceVerify");
const { assertSourceMutationsEnabled } = require("../../services/updates/sourceMutationGuard");
const { triggerManualUpdateCheck } = require("../../services/updates/updateScheduler");
const { sendTelegramMessage, canSendTelegram } = require("../../services/updates/telegramNotifier");
const { siteCheckQueue } = require("../../services/queue/siteQueue");
const redis = require("../../config/redis");
const logger = require("../../utils/logger");
const {
  isCurrentNodeSchedulerLeader,
  getCurrentSchedulerLockOwner
} = require("../../services/updates/schedulerLeadership");
const { recordActivity } = require("../../services/adminActivity.service");
const { isRecruitmentReadAwarenessEnabled } = require("../../config/recruitmentLifecycle");

const QUEUE_WAITING_ALERT_THRESHOLD = parseInt(process.env.QUEUE_WAITING_ALERT_THRESHOLD || "50", 10);
const QUEUE_ALERT_COOLDOWN_MINUTES = parseInt(process.env.QUEUE_ALERT_COOLDOWN_MINUTES || "15", 10);
const QUEUE_ALERT_LOCK_KEY =
  process.env.QUEUE_ALERT_LOCK_KEY || "lock:queue-backlog-telegram-alert";

function normalizePriority(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(3, Math.trunc(n)));
}

function validateSiteInput(body) {
  const name = String((body && body.name) || "").trim();
  const url = String((body && (body.url || body.monitoringUrl || body.notificationUrl)) || "").trim();
  const selector = String((body && body.selector) || "").trim();
  const priority = normalizePriority(body && body.priority);

  if (!name) return { ok: false, message: "name is required" };
  if (!url) return { ok: false, message: "url is required" };
  if (!selector) return { ok: false, message: "selector is required" };
  // Same limits as the Official Source Manager (automationControlCenter normalizeSourceInput).
  if (name.length > 160) return { ok: false, message: "name must be at most 160 characters" };
  if (url.length > 2000) return { ok: false, message: "url must be at most 2000 characters" };
  if (selector.length > 255) return { ok: false, message: "selector must be at most 255 characters" };
  return { ok: true, value: { name, url, selector, priority } };
}

function adminName(req) {
  return req.user && req.user.username ? req.user.username : "admin";
}

function recordSiteActivity(req, action, target, status = "success") {
  return recordActivity({
    admin: adminName(req),
    action,
    target: String(target == null ? "" : target),
    status,
    ip: req.ip,
    userAgent: String((req.headers && req.headers["user-agent"]) || ""),
    requestId: req.id || ""
  }).catch(() => {});
}

/** Refuse before any validation fetch when source changes are locked. Returns true when refused. */
function refuseWhenSourcesLocked(req, res, operation, target) {
  try {
    assertSourceMutationsEnabled(operation);
    return false;
  } catch (err) {
    recordSiteActivity(req, `site_${operation.replace(/\W+/g, "_")}_refused`, target, "fail");
    sendGuardError(res, err);
    return true;
  }
}

/**
 * The activation checks the Official Source Manager (ACC sources API) applies when a source
 * becomes active or an active source's URL / selector changes: a stable selector and a passing
 * exact-URL verification. Throws an HTTP error; nothing is written when it throws.
 */
async function assertActivationSafe({ url, selector, excludeId = null }) {
  if (/^body$/i.test(String(selector || "").trim())) {
    const err = new Error("Selector 'body' is too broad for activation. Choose a stable notice/list selector.");
    err.statusCode = 400;
    err.code = "MONITORING_SELECTOR_TOO_BROAD";
    throw err;
  }
  await assertSafeToActivateMonitoringSource({ url, selector, excludeId, checkDuplicates: false });
}

function sendGuardError(res, err) {
  const status = err && err.statusCode ? err.statusCode : 400;
  return res.status(status).json({ success: false, message: err.message, code: err.code || null });
}

const listSites = asyncHandler(async (req, res) => {
  const sites = await fetchSites();
  res.json({ success: true, data: sites });
});

const createSiteHandler = asyncHandler(async (req, res) => {
  if (refuseWhenSourcesLocked(req, res, "create source", "")) return undefined;
  const parsed = validateSiteInput(req.body || {});
  if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
  try {
    await assertMonitoringSiteWritable({
      url: parsed.value.url,
      requireRobotsAllow: true
    });
    // createSite stores the source active, so it needs the same activation checks as an ACC enable.
    await assertActivationSafe({ url: parsed.value.url, selector: parsed.value.selector });
  } catch (err) {
    return sendGuardError(res, err);
  }
  const id = await createSite(parsed.value);
  const row = await getSiteById(id);
  await recordSiteActivity(req, "site_create", id);
  res.status(201).json({ success: true, data: row });
});

const updateSiteHandler = asyncHandler(async (req, res) => {
  const siteId = Number(req.params.id);
  if (!Number.isFinite(siteId) || siteId <= 0) {
    return res.status(400).json({ success: false, message: "invalid site id" });
  }
  if (refuseWhenSourcesLocked(req, res, "edit source", siteId)) return undefined;
  const exists = await getSiteById(siteId);
  if (!exists) return res.status(404).json({ success: false, message: "site not found" });
  const parsed = validateSiteInput(req.body || {});
  if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
  const active = Number(exists.active) === 1;
  const urlChanged = String(parsed.value.url) !== String(exists.url || "");
  const selectorChanged = String(parsed.value.selector) !== String(exists.selector || "");
  try {
    await assertMonitoringSiteWritable({
      url: parsed.value.url,
      excludeId: siteId,
      requireRobotsAllow: active
    });
    if (active && (urlChanged || selectorChanged)) {
      await assertActivationSafe({ url: parsed.value.url, selector: parsed.value.selector, excludeId: siteId });
    }
  } catch (err) {
    return sendGuardError(res, err);
  }
  await updateSite(siteId, parsed.value);
  const row = await getSiteById(siteId);
  await recordSiteActivity(req, "site_update", siteId);
  res.json({ success: true, data: row });
});

/**
 * Always refuses: no screen uses this endpoint, and its unconditional DELETE cascaded the source's
 * monitoring history. Sources are disabled (POST /sites/:id/disable) or deleted through the
 * Official Source Manager, which checks history, confirmation and audit.
 */
const deleteSiteHandler = asyncHandler(async (req, res) => {
  await recordActivity({
    admin: req.user && req.user.username ? req.user.username : "admin",
    action: "monitoring_site_delete_refused",
    target: String(req.params.id || ""),
    status: "fail",
    ip: req.ip,
    userAgent: String((req.headers && req.headers["user-agent"]) || ""),
    requestId: req.id || ""
  }).catch(() => {});
  return res.status(410).json({
    success: false,
    code: "legacy_source_delete_retired",
    message:
      "This endpoint no longer deletes sources. Disable the source, or delete it from the Official Source Manager (only sources without monitoring history can be deleted)."
  });
});

const listRecentUpdates = asyncHandler(async (req, res) => {
  const limit = Number(req.query.limit || 50);
  const rows = await fetchRecentUpdates(limit, {
    includeRecruitmentLinkage: isRecruitmentReadAwarenessEnabled()
  });

  let data = Array.isArray(rows) ? rows : [];
  try {
    const recruitmentReviewService = require("../../services/recruitmentReview.service");
    const recruitmentReviewRepository = require("../../repositories/recruitmentReview.repository");
    if (await recruitmentReviewRepository.tableExists()) {
      data = await Promise.all(
        data.map(async (row) => {
          const updateId = row && row.id != null ? Number(row.id) : null;
          if (!Number.isFinite(updateId) || updateId <= 0) return row;
          try {
            const review = await recruitmentReviewService.getReviewItemByUpdateId(updateId);
            if (!review) {
              return {
                ...row,
                review_id: null,
                review_status: null,
                draft_id: row.draft_id || row.draftId || null
              };
            }
            const processor =
              review.processor_output && typeof review.processor_output === "object"
                ? review.processor_output
                : {};
            const draftId =
              review.draft_id ||
              review.draftId ||
              review.generator_draft_id ||
              processor.draftId ||
              row.draft_id ||
              row.draftId ||
              null;
            return {
              ...row,
              review_id: review.id,
              review_status: review.status || null,
              needs_matching: String(review.status || "").toLowerCase() === "needs_matching",
              draft_id: draftId,
              draftId: draftId
            };
          } catch {
            return row;
          }
        })
      );
    }
  } catch {
    /* review enrichment is best-effort */
  }

  try {
    const { flagIgnoredUpdates } = require("../../services/updates/updateDisposition.service");
    data = await flagIgnoredUpdates(data);
  } catch {
    /* operator status is optional until the column exists */
  }

  res.json({ success: true, data });
});

function requestActor(req) {
  return {
    actor: adminName(req),
    actorId: req.user && (req.user.id || req.user.sub) != null ? String(req.user.id || req.user.sub) : null,
    ip: req.ip || null,
    userAgent: String((req.headers && req.headers["user-agent"]) || ""),
    requestId: req.id || null
  };
}

const ignoreUpdateHandler = asyncHandler(async (req, res) => {
  const { ignoreDetectedUpdate } = require("../../services/updates/updateDisposition.service");
  const data = await ignoreDetectedUpdate(req.params.id, { actor: requestActor(req) });
  await recordSiteActivity(req, "monitoring_update_ignore", data.updateId);
  res.json({ success: true, data });
});

const restoreUpdateHandler = asyncHandler(async (req, res) => {
  const { restoreDetectedUpdate } = require("../../services/updates/updateDisposition.service");
  const data = await restoreDetectedUpdate(req.params.id, { actor: requestActor(req) });
  await recordSiteActivity(req, "monitoring_update_restore", data.updateId);
  res.json({ success: true, data });
});

const getUpdateDeleteCheckHandler = asyncHandler(async (req, res) => {
  const { getUpdateDeleteCheck } = require("../../services/updates/updateDisposition.service");
  const data = await getUpdateDeleteCheck(req.params.id);
  res.json({ success: true, data });
});

const permanentDeleteUpdateHandler = asyncHandler(async (req, res) => {
  const { deleteUpdatePermanently } = require("../../services/updates/updateDisposition.service");
  const body = req.body || {};
  const data = await deleteUpdatePermanently(req.params.id, {
    actor: requestActor(req),
    confirm: body.confirm,
    confirmUpdateId: body.confirmUpdateId
  });
  await recordSiteActivity(req, "monitoring_update_delete", data.updateId);
  res.json({ success: true, data });
});

const restoreSiteHandler = asyncHandler(async (req, res) => {
  const siteId = Number(req.params.id);
  if (!Number.isFinite(siteId) || siteId <= 0) {
    return res.status(400).json({ success: false, message: "invalid site id" });
  }
  if (refuseWhenSourcesLocked(req, res, "re-activate source", siteId)) return undefined;
  const exists = await getSiteById(siteId);
  if (!exists) return res.status(404).json({ success: false, message: "site not found" });
  try {
    await assertMonitoringSiteWritable({
      url: exists.url,
      excludeId: siteId,
      requireRobotsAllow: true,
      checkDuplicates: true
    });
    if (Number(exists.active) !== 1) {
      await assertActivationSafe({ url: exists.url, selector: exists.selector, excludeId: siteId });
    }
  } catch (err) {
    return sendGuardError(res, err);
  }
  await restoreSite(siteId);
  logger.info("updates: restore API action", { siteId, by: req.user && req.user.username ? req.user.username : "admin" });
  const row = await getSiteById(siteId);
  if (canSendTelegram()) {
    try {
      await sendTelegramMessage(
        `✅ Site Restored\nSite: ${row && row.name ? row.name : "Site"}\nURL: ${row && row.url ? row.url : "N/A"}\nBy: ${req.user && req.user.username ? req.user.username : "admin"}`
      );
    } catch (err) {
      logger.warn("updates: restore telegram notify failed", {
        siteId,
        message: err && err.message ? err.message : String(err)
      });
    }
  }
  await recordActivity({
    admin: req.user && req.user.username ? req.user.username : "admin",
    action: "site_restore",
    target: String(siteId),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  res.json({ success: true, data: row });
});

const disableSiteHandler = asyncHandler(async (req, res) => {
  const siteId = Number(req.params.id);
  if (!Number.isFinite(siteId) || siteId <= 0) {
    return res.status(400).json({ success: false, message: "invalid site id" });
  }
  const exists = await getSiteById(siteId);
  if (!exists) return res.status(404).json({ success: false, message: "site not found" });
  await disableSite(siteId);
  logger.info("updates: disable API action", { siteId, by: req.user && req.user.username ? req.user.username : "admin" });
  const row = await getSiteById(siteId);
  await recordActivity({
    admin: req.user && req.user.username ? req.user.username : "admin",
    action: "site_disable",
    target: String(siteId),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  res.json({ success: true, data: row });
});

const runCheckHandler = asyncHandler(async (req, res) => {
  const requestedBy = req.user && req.user.username ? req.user.username : "admin";
  const isLeader = await isCurrentNodeSchedulerLeader();
  if (!isLeader) {
    const currentOwner = await getCurrentSchedulerLockOwner();
    logger.warn("updates: manual trigger rejected (not scheduler leader)", {
      by: requestedBy,
      currentOwner: currentOwner || null
    });
    return res.status(409).json({
      success: false,
      message: "Not scheduler leader"
    });
  }
  logger.warn("updates: manual trigger allowed (scheduler leader)", { by: requestedBy });
  logger.info("updates: run-check API action", { by: requestedBy });
  const outcome = await triggerManualUpdateCheck();
  const skipped = Boolean(outcome && outcome.skipped);
  await recordActivity({
    admin: requestedBy,
    action: skipped ? "run_check_skipped" : "run_check",
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  if (skipped) {
    return res.json({
      success: true,
      skipped: true,
      reason: outcome.reason || null,
      message: "No check ran: monitoring is dormant (automation flags are off). Nothing was fetched."
    });
  }
  res.json({ success: true, message: "manual check triggered" });
});

const queueStatusHandler = asyncHandler(async (req, res) => {
  const counts = await siteCheckQueue.getJobCounts("waiting", "active", "completed", "failed");
  const waiting = Number(counts && counts.waiting ? counts.waiting : 0);
  const active = Number(counts && counts.active ? counts.active : 0);
  const completed = Number(counts && counts.completed ? counts.completed : 0);
  const failed = Number(counts && counts.failed ? counts.failed : 0);

  const cooldownSec = Math.max(1, QUEUE_ALERT_COOLDOWN_MINUTES) * 60;
  if (
    waiting > Math.max(1, QUEUE_WAITING_ALERT_THRESHOLD) &&
    canSendTelegram()
  ) {
    try {
      let shouldSend = true;
      if (redis && redis.isOpen) {
        const lockResult = await redis.set(QUEUE_ALERT_LOCK_KEY, String(Date.now()), {
          NX: true,
          EX: cooldownSec
        });
        shouldSend = lockResult === "OK";
      }

      if (shouldSend) {
        try {
          await sendTelegramMessage(
            `⚠️ Queue Backlog Alert\nQueue: site-check-queue\nWaiting: ${waiting}\nActive: ${active}\nFailed: ${failed}\nThreshold: ${QUEUE_WAITING_ALERT_THRESHOLD}`
          );
        } catch (err) {
          logger.warn("updates: queue backlog telegram alert failed", {
            message: err && err.message ? err.message : String(err)
          });
        }
      }
    } catch (err) {
      logger.warn("updates: queue backlog alert lock check failed", {
        message: err && err.message ? err.message : String(err)
      });
    }
  }

  res.json({
    success: true,
    data: {
      waiting,
      active,
      completed,
      failed
    }
  });
});

const queueFailedHandler = asyncHandler(async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || 30)));
  const sort = String(req.query.sort || "latest").toLowerCase();
  const jobs = await siteCheckQueue.getJobs(["failed"], 0, limit - 1, false);
  const rowsRaw = jobs.map((job) => ({
    id: String(job.id),
    type: String(job.name || "check-site"),
    status: "failed",
    siteName: job && job.data && (job.data.name || job.data.siteName) ? String(job.data.name || job.data.siteName) : "Unknown site",
    error: String(job.failedReason || "unknown error"),
    timestamp: job.failedOn || job.finishedOn || job.timestamp || null,
    attemptsMade: Number(job.attemptsMade || 0),
    maxAttempts: Number((job.opts && job.opts.attempts) || 0)
  }));
  const frequencyBySite = rowsRaw.reduce((acc, row) => {
    const key = row.siteName || "Unknown site";
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
  const rows = rowsRaw.map((row) => ({
    ...row,
    failCount: Number(frequencyBySite[row.siteName] || 1)
  }));
  if (sort === "frequent") {
    rows.sort((a, b) => {
      if (b.failCount !== a.failCount) return b.failCount - a.failCount;
      return Number(b.timestamp || 0) - Number(a.timestamp || 0);
    });
  } else {
    rows.sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
  }
  res.json({ success: true, data: rows });
});

const queueRetryHandler = asyncHandler(async (req, res) => {
  const jobs = await siteCheckQueue.getJobs(["failed"], 0, 999, false);
  let retried = 0;
  for (const job of jobs) {
    try {
      await job.retry();
      retried += 1;
    } catch (err) {
      logger.warn("updates: queue retry failed for job", {
        jobId: job && job.id ? String(job.id) : null,
        message: err && err.message ? err.message : String(err)
      });
    }
  }
  await recordActivity({
    admin: req.user && req.user.username ? req.user.username : "admin",
    action: "queue_retry_all",
    target: String(retried),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  res.json({ success: true, data: { retried } });
});

const queueRetryOneHandler = asyncHandler(async (req, res) => {
  const jobId = String(req.params.id || "").trim();
  if (!jobId) {
    return res.status(400).json({ success: false, message: "invalid job id" });
  }
  const job = await siteCheckQueue.getJob(jobId);
  if (!job) {
    return res.status(404).json({ success: false, message: "job not found" });
  }
  try {
    await job.retry();
    await recordActivity({
      admin: req.user && req.user.username ? req.user.username : "admin",
      action: "queue_retry_one",
      target: jobId,
      status: "success",
      ip: req.ip,
      userAgent: String(req.headers["user-agent"] || ""),
      requestId: req.id || ""
    }).catch(() => {});
    return res.json({ success: true, data: { retried: 1, jobId } });
  } catch (err) {
    logger.warn("updates: queue retry failed for single job", {
      jobId,
      message: err && err.message ? err.message : String(err)
    });
    return res.status(409).json({ success: false, message: "retry failed", data: { jobId } });
  }
});

const queueClearHandler = asyncHandler(async (req, res) => {
  await siteCheckQueue.drain(true);
  const cleanedFailed = await siteCheckQueue.clean(0, 10000, "failed");
  const cleanedWaiting = await siteCheckQueue.clean(0, 10000, "wait");
  await recordActivity({
    admin: req.user && req.user.username ? req.user.username : "admin",
    action: "queue_clear",
    target: `${Array.isArray(cleanedWaiting) ? cleanedWaiting.length : 0}/${Array.isArray(cleanedFailed) ? cleanedFailed.length : 0}`,
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  res.json({
    success: true,
    data: {
      clearedWaiting: Array.isArray(cleanedWaiting) ? cleanedWaiting.length : 0,
      clearedFailed: Array.isArray(cleanedFailed) ? cleanedFailed.length : 0
    }
  });
});

module.exports = {
  listSites,
  createSiteHandler,
  updateSiteHandler,
  deleteSiteHandler,
  listRecentUpdates,
  ignoreUpdateHandler,
  restoreUpdateHandler,
  getUpdateDeleteCheckHandler,
  permanentDeleteUpdateHandler,
  restoreSiteHandler,
  disableSiteHandler,
  runCheckHandler,
  queueStatusHandler,
  queueFailedHandler,
  queueRetryHandler,
  queueRetryOneHandler,
  queueClearHandler
};
