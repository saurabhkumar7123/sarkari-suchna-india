const { createClient } = require("redis");
const logger = require("../utils/logger");
// REDIS_PASSWORD / REDIS_USERNAME are applied through getNodeRedisOptions().
const { getNodeRedisOptions, readRedisEnv } = require("./redisConnection");

const isProduction = process.env.NODE_ENV === "production";
const redisCfg = readRedisEnv();
const redisHost = redisCfg.host;
const redisPort = redisCfg.port;
const devInitialConnectRetries = Math.max(0, parseInt(process.env.REDIS_DEV_CONNECT_RETRIES || "2", 10) || 0);
const devStartupWaitMs = Math.max(250, Math.min(5000, (devInitialConnectRetries + 1) * 250));

/**
 * Non-production connections keep retrying so Redis can recover after the HTTP server starts.
 * ensureRedis() bounds the startup wait; production keeps the library default unchanged.
 */
function devReconnectStrategy(retries) {
  return Math.min(2 ** retries * 50, 2000);
}

const nodeRedisOptions = getNodeRedisOptions();
if (!isProduction) {
  nodeRedisOptions.socket.reconnectStrategy = devReconnectStrategy;
}

const client = createClient(nodeRedisOptions);
let lastRedisError = "";

client.on("ready", () => {
  lastRedisError = "";
});
client.on("error", (err) => {
  const message = err && err.message ? err.message : String(err);
  if (message === lastRedisError) return;
  lastRedisError = message;
  logger.error("Redis client error", { message });
});

/**
 * Connect Redis (web process should await this before loading routes that use RedisStore).
 */
async function ensureRedis() {
  if (process.env.NODE_ENV === "test") return;
  let timeout = null;
  try {
    if (client.isReady) return;
    const connecting = client.isOpen
      ? new Promise((resolve) => client.once("ready", resolve))
      : client.connect();
    if (isProduction) {
      await connecting;
    } else {
      const connected = await Promise.race([
        connecting.then(() => true),
        new Promise((resolve) => {
          timeout = setTimeout(() => resolve(false), devStartupWaitMs);
        })
      ]);
      if (!connected) {
        logger.warn("Redis unavailable — response caching and Redis-backed rate limits disabled; retrying in background", {
          host: redisHost,
          port: redisPort
        });
        return;
      }
    }
    logger.info("Redis connected");
  } catch (err) {
    logger.warn("Redis unavailable — response caching and Redis-backed rate limits disabled", {
      message: err.message
    });
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

module.exports = client;
module.exports.ensureRedis = ensureRedis;
