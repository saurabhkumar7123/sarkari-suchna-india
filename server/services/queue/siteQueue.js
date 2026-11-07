const { Queue } = require("bullmq");
const IORedis = require("ioredis");

const redisHost = process.env.REDIS_HOST || "127.0.0.1";
const redisPort = Number(process.env.REDIS_PORT || 6379);
const redisPassword = process.env.REDIS_PASSWORD || undefined;

const connection = new IORedis({
  host: redisHost,
  port: redisPort,
  password: redisPassword,
  maxRetriesPerRequest: null
});

const siteCheckQueue = new Queue("site-check-queue", {
  connection
});

const heavyTaskQueue = new Queue("heavy-task-queue", {
  connection
});

/* Without an "error" listener BullMQ console.errors every reconnect attempt, flooding local dev
   terminals when Redis is not running. Log each distinct error once; queues keep retrying. */
if (process.env.NODE_ENV !== "production") {
  const logger = require("../../utils/logger");
  let lastQueueError = "";
  const onQueueError = (err) => {
    const message = err && err.message ? err.message : String(err);
    if (message === lastQueueError) return;
    lastQueueError = message;
    logger.warn("BullMQ queues: Redis unavailable (retrying in background)", { message });
  };
  siteCheckQueue.on("error", onQueueError);
  heavyTaskQueue.on("error", onQueueError);
  connection.on("ready", () => {
    lastQueueError = "";
  });
}

module.exports = {
  siteCheckQueue,
  heavyTaskQueue,
  queueConnection: connection
};
