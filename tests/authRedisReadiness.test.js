"use strict";

function notReadyRedis() {
  return {
    isOpen: true,
    isReady: false,
    set: jest.fn().mockRejectedValue(new Error("Redis is not ready")),
    get: jest.fn().mockRejectedValue(new Error("Redis is not ready")),
    del: jest.fn().mockRejectedValue(new Error("Redis is not ready")),
    zAdd: jest.fn().mockRejectedValue(new Error("Redis is not ready")),
    zRem: jest.fn().mockRejectedValue(new Error("Redis is not ready")),
    zCard: jest.fn().mockRejectedValue(new Error("Redis is not ready")),
    zRange: jest.fn().mockRejectedValue(new Error("Redis is not ready")),
    pExpire: jest.fn().mockRejectedValue(new Error("Redis is not ready"))
  };
}

function loadAuth({ redis, env }) {
  const bcrypt = { compare: jest.fn().mockResolvedValue(true) };
  const logger = { error: jest.fn(), info: jest.fn(), warn: jest.fn() };
  const recordActivity = jest.fn().mockResolvedValue(undefined);
  const previousEnv = {
    NODE_ENV: process.env.NODE_ENV,
    JWT_SECRET: process.env.JWT_SECRET,
    ADMIN_USER: process.env.ADMIN_USER,
    ADMIN_PASS_HASH: process.env.ADMIN_PASS_HASH,
    LOGIN_FAILURE_DELAY_MS: process.env.LOGIN_FAILURE_DELAY_MS
  };

  process.env.NODE_ENV = env.NODE_ENV;
  process.env.JWT_SECRET = env.JWT_SECRET;
  process.env.ADMIN_USER = env.ADMIN_USER;
  process.env.ADMIN_PASS_HASH = env.ADMIN_PASS_HASH;
  process.env.LOGIN_FAILURE_DELAY_MS = "0";

  let authController;
  let verifyToken;
  jest.isolateModules(() => {
    jest.doMock("../server/config/redis", () => redis);
    jest.doMock("bcrypt", () => bcrypt);
    jest.doMock("../server/utils/logger", () => logger);
    jest.doMock("../server/services/adminActivity.service", () => ({ recordActivity }));
    authController = require("../server/controllers/admin/auth.controller");
    verifyToken = require("../server/middleware/auth.middleware");
  });

  return {
    authController,
    verifyToken,
    restore() {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };
}

function mockLoginRes() {
  const cookies = {};
  const res = {
    statusCode: 200,
    cookies,
    status(code) {
      this.statusCode = code;
      return this;
    },
    cookie: jest.fn((name, value) => {
      cookies[name] = value;
    }),
    json: jest.fn()
  };
  return res;
}

describe("admin auth Redis readiness", () => {
  it("uses the local session fallback when Redis is open but not ready", async () => {
    const redis = notReadyRedis();
    const loaded = loadAuth({
      redis,
      env: {
        NODE_ENV: "development",
        JWT_SECRET: "test-jwt-secret-that-is-long-enough-for-signing",
        ADMIN_USER: "local-admin",
        ADMIN_PASS_HASH: "test-hash"
      }
    });

    try {
      const res = mockLoginRes();
      await loaded.authController.login({
        body: { username: "local-admin", password: "test-password" },
        headers: { host: "localhost:3000", "user-agent": "auth-readiness-test" },
        ip: "127.0.0.1",
        path: "/login",
        id: "auth-readiness-test"
      }, res);

      expect(res.json).toHaveBeenCalledWith({ status: "success" });
      expect(res.cookies.access_token).toBeTruthy();
      expect(redis.set).not.toHaveBeenCalled();

      const next = jest.fn();
      await loaded.verifyToken({
        cookies: { access_token: res.cookies.access_token },
        headers: { "user-agent": "auth-readiness-test" },
        ip: "127.0.0.1",
        path: "/api/admin/system-health",
        originalUrl: "/api/admin/system-health"
      }, { status: jest.fn(), json: jest.fn(), redirect: jest.fn() }, next);

      expect(next).toHaveBeenCalledTimes(1);
    } finally {
      loaded.restore();
    }
  });

  it("fails closed in production when Redis is open but not ready", async () => {
    const redis = notReadyRedis();
    const loaded = loadAuth({
      redis,
      env: {
        NODE_ENV: "production",
        JWT_SECRET: "test-jwt-secret-that-is-long-enough-for-signing",
        ADMIN_USER: "site-owner",
        ADMIN_PASS_HASH: "test-hash"
      }
    });

    try {
      const res = mockLoginRes();
      await loaded.authController.login({
        body: { username: "site-owner", password: "test-password" },
        headers: { host: "www.example.com", "user-agent": "auth-readiness-prod" },
        ip: "203.0.113.10",
        path: "/login",
        id: "auth-readiness-prod"
      }, res);

      expect(res.statusCode).toBe(503);
      expect(res.json).toHaveBeenCalledWith({
        status: "error",
        message: "Authentication temporarily unavailable"
      });
      expect(res.cookies.access_token).toBeUndefined();
      expect(redis.set).not.toHaveBeenCalled();
    } finally {
      loaded.restore();
    }
  });
});
