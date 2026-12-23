"use strict";

/**
 * Shared Redis connection settings for node-redis (cache/sessions/rate limits)
 * and ioredis/BullMQ (queues). Never log or export the password value to clients.
 */

function readRedisEnv(env = process.env) {
  const host = String(env.REDIS_HOST || "127.0.0.1").trim() || "127.0.0.1";
  const port = parseInt(env.REDIS_PORT || "6379", 10);
  const password = env.REDIS_PASSWORD ? String(env.REDIS_PASSWORD) : "";
  const username = env.REDIS_USERNAME ? String(env.REDIS_USERNAME).trim() : "";
  return {
    host,
    port: Number.isFinite(port) && port > 0 ? port : 6379,
    password: password || undefined,
    username: username || undefined
  };
}

function getNodeRedisOptions(env = process.env) {
  const cfg = readRedisEnv(env);
  const options = {
    socket: { host: cfg.host, port: cfg.port }
  };
  if (cfg.username) options.username = cfg.username;
  if (cfg.password) options.password = cfg.password;
  return options;
}

function getIoredisOptions(env = process.env) {
  const cfg = readRedisEnv(env);
  const options = {
    host: cfg.host,
    port: cfg.port,
    maxRetriesPerRequest: null
  };
  if (cfg.username) options.username = cfg.username;
  if (cfg.password) options.password = cfg.password;
  return options;
}

function redisAuthConfigured(env = process.env) {
  return Boolean(readRedisEnv(env).password);
}

module.exports = {
  readRedisEnv,
  getNodeRedisOptions,
  getIoredisOptions,
  redisAuthConfigured
};
