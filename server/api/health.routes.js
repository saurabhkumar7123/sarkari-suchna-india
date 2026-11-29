const express = require("express");
const router = express.Router();

const dbHealth = require("../lib/dbHealth");
const redis = require("../config/redis");
const queueModule = require("../services/queue/siteQueue");

const QUEUE_PROBE_TIMEOUT_MS = 2500;

async function withQueueProbeTimeout(promise) {
  let timeout = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("queue_probe_timeout")), QUEUE_PROBE_TIMEOUT_MS);
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/**
 * Liveness — process is up (load balancers / K8s).
 */
router.get("/health", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    status: "ok",
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

/**
 * Readiness — critical dependencies reachable.
 */
router.get("/ready", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const dbOk = await dbHealth.isUp(true);
  const isTest = process.env.NODE_ENV === "test";
  const redisOk = isTest || redis.isReady === true;
  let queueOk = isTest;
  let queueReason = null;

  if (!isTest && !redisOk) {
    queueReason = "redis_not_ready";
  } else if (!isTest) {
    try {
      const compatibility = await withQueueProbeTimeout(queueModule.getQueueCompatibility());
      if (!compatibility.supported) {
        queueReason = compatibility.version ? "unsupported_redis_version" : "redis_version_unavailable";
      } else {
        await withQueueProbeTimeout(queueModule.siteCheckQueue.getJobCounts("waiting"));
        queueOk = true;
      }
    } catch (err) {
      queueReason = err && err.message === "queue_probe_timeout" ? "queue_probe_timeout" : "queue_probe_failed";
    }
  }

  if (!dbOk || !redisOk || !queueOk) {
    return res.status(503).json({
      status: "not_ready",
      database: dbOk,
      redis: redisOk,
      queue: queueOk,
      queueReason
    });
  }
  res.json({
    status: "ready",
    database: true,
    redis: redisOk,
    queue: queueOk
  });
});

module.exports = router;
