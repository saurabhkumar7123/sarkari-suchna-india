"use strict";

describe("admin auth Redis readiness", () => {
  it("uses the local session fallback when Redis is open but not ready", async () => {
    const redis = {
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
    const bcrypt = { compare: jest.fn().mockResolvedValue(true) };
    const logger = { error: jest.fn(), info: jest.fn(), warn: jest.fn() };
    const recordActivity = jest.fn().mockResolvedValue(undefined);
    const previousEnv = {
      NODE_ENV: process.env.NODE_ENV,
      JWT_SECRET: process.env.JWT_SECRET,
      ADMIN_USER: process.env.ADMIN_USER,
      ADMIN_PASS_HASH: process.env.ADMIN_PASS_HASH
    };
    process.env.NODE_ENV = "development";
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-signing";
    process.env.ADMIN_USER = "local-admin";
    process.env.ADMIN_PASS_HASH = "test-hash";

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

    try {
      const cookies = {};
      const res = {
        cookie: jest.fn((name, value) => { cookies[name] = value; }),
        json: jest.fn()
      };
      await authController.login({
        body: { username: "local-admin", password: "test-password" },
        headers: { host: "localhost:3000", "user-agent": "auth-readiness-test" },
        ip: "127.0.0.1",
        path: "/login",
        id: "auth-readiness-test"
      }, res);

      expect(res.json).toHaveBeenCalledWith({ status: "success" });
      expect(cookies.access_token).toBeTruthy();
      expect(redis.set).not.toHaveBeenCalled();

      const next = jest.fn();
      await verifyToken({
        cookies: { access_token: cookies.access_token },
        headers: { "user-agent": "auth-readiness-test" },
        ip: "127.0.0.1",
        path: "/api/admin/system-health",
        originalUrl: "/api/admin/system-health"
      }, { status: jest.fn(), json: jest.fn(), redirect: jest.fn() }, next);

      expect(next).toHaveBeenCalledTimes(1);
    } finally {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
