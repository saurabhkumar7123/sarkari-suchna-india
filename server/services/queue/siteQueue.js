const { Queue } = require("bullmq");
const IORedis = require("ioredis");
// REDIS_PASSWORD / REDIS_USERNAME are applied through getIoredisOptions().
const { getIoredisOptions, readRedisEnv } = require("../../config/redisConnection");

const redisCfg = readRedisEnv();
const redisHost = redisCfg.host;
const redisPort = redisCfg.port;

const connectionOptions = getIoredisOptions();

/* Production keeps ioredis defaults. Local Memurai can come up after the worker. */
if (process.env.NODE_ENV !== "production") {
  connectionOptions.retryStrategy = (times) => Math.min(times * 200, 2000);
}

const connection = new IORedis(connectionOptions);

async function getQueueCompatibility() {
  const info = await connection.info("server");
  const match = String(info).match(/^redis_version:([^\r\n]+)/m);
  const version = match ? match[1].trim() : null;
  const parts = version && version.match(/^(\d+)\.(\d+)\.(\d+)/);
  const supported = Boolean(parts && Number(parts[1]) >= 5);
  return { supported, version };
}

const siteCheckQueue = new Queue("site-check-queue", {
  connection
});

const heavyTaskQueue = new Queue("heavy-task-queue", {
  connection
});

const seoTaskQueue = new Queue("seo-task-queue", {
  connection
});

let lastQueueError = "";
let lastLoggedQueueError = "";
connection.on("error", (err) => {
  lastQueueError = err && err.message ? err.message : String(err);
});
connection.on("ready", () => {
  lastQueueError = "";
  lastLoggedQueueError = "";
});
if (process.env.NODE_ENV !== "production") {
  let lastReconnectLogAt = 0;
  connection.on("reconnecting", () => {
    const now = Date.now();
    if (now - lastReconnectLogAt < 5000) return;
    lastReconnectLogAt = now;
    const logger = require("../../utils/logger");
    logger.warn("BullMQ Redis reconnecting", { host: redisHost, port: redisPort });
  });
}

/* Keep the last BullMQ handshake error for health reporting without leaking it to clients. */
const logger = process.env.NODE_ENV !== "production" ? require("../../utils/logger") : null;
const onQueueError = (err) => {
  const message = err && err.message ? err.message : String(err);
  lastQueueError = message;
  if (logger) {
    if (message === lastLoggedQueueError) return;
    lastLoggedQueueError = message;
    logger.warn("BullMQ queues: Redis unavailable (retrying in background)", { message });
  }
};
siteCheckQueue.on("error", onQueueError);
heavyTaskQueue.on("error", onQueueError);
seoTaskQueue.on("error", onQueueError);

module.exports = {
  siteCheckQueue,
  heavyTaskQueue,
  seoTaskQueue,
  queueConnection: connection,
  getQueueCompatibility,
  getQueueConnectionError: () => lastQueueError || null
};
