const { createClient } = require("redis");
const logger = require("../utils/logger");

const isProduction = process.env.NODE_ENV === "production";
const redisHost = process.env.REDIS_HOST || "127.0.0.1";
const redisPort = parseInt(process.env.REDIS_PORT || "6379", 10);
const devInitialConnectRetries = Math.max(0, parseInt(process.env.REDIS_DEV_CONNECT_RETRIES || "2", 10));
let hasBeenReady = false;

/**
 * Non-production only: give up on the *initial* connection after a few attempts so
 * `ensureRedis()` resolves and the HTTP server can listen without a local Redis.
 * Once connected, keep reconnecting with backoff. Production uses the library default
 * (retry forever) unchanged.
 */
function devReconnectStrategy(retries) {
  if (!hasBeenReady && retries >= devInitialConnectRetries) {
    return new Error(`Redis not reachable at ${redisHost}:${redisPort}`);
  }
  return Math.min(2 ** retries * 50, 2000);
}

const socket = { host: redisHost, port: redisPort };
if (!isProduction) {
  socket.reconnectStrategy = devReconnectStrategy;
}

const client = createClient({ socket });

client.on("ready", () => {
  hasBeenReady = true;
});

client.on("error", (err) => {
  logger.error("Redis client error", { message: err.message });
});

/**
 * Connect Redis (web process should await this before loading routes that use RedisStore).
 */
async function ensureRedis() {
  if (process.env.NODE_ENV === "test") return;
  try {
    if (!client.isOpen) {
      await client.connect();
      logger.info("Redis connected");
    }
  } catch (err) {
    logger.warn("Redis unavailable — response caching and Redis-backed rate limits disabled", {
      message: err.message
    });
  }
}

module.exports = client;
module.exports.ensureRedis = ensureRedis;
