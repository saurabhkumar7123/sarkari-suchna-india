"use strict";

const fs = require("fs");
const path = require("path");
const bcrypt = require("bcrypt");
const request = require("supertest");
const app = require("../server/app");
const { isDevAutoLoginEnabled } = require("../server/config/devAutoLogin");
const { resolveBindHost } = require("../server/config/httpBind");
const {
  assertCriticalAuthSecrets,
  isDefaultAdminUsername
} = require("../server/config/criticalAuthSecrets");

const REPO_ROOT = path.resolve(__dirname, "..");
const STRONG_JWT = "ssi-phase1-test-jwt-secret-value-with-more-than-sixty-four-chars";

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    cookies: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    cookie(name, value) {
      this.cookies[name] = value;
      return this;
    },
    clearCookie() {
      return this;
    }
  };
  return res;
}

function loadAuthController(envOverrides) {
  const previous = {};
  for (const [key, value] of Object.entries(envOverrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const redis = { isOpen: false };
  const logger = { error: jest.fn(), info: jest.fn(), warn: jest.fn() };
  const recordActivity = jest.fn().mockResolvedValue(undefined);
  let authController;
  jest.isolateModules(() => {
    jest.doMock("../server/config/redis", () => redis);
    jest.doMock("../server/utils/logger", () => logger);
    jest.doMock("../server/services/adminActivity.service", () => ({ recordActivity }));
    authController = require("../server/controllers/admin/auth.controller");
  });

  return {
    authController,
    logger,
    restore() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };
}

describe("Phase 1 critical security fixes", () => {
  describe("C1 dev auto login", () => {
    test("ADMIN_DEV_AUTO_LOGIN defaults OFF", () => {
      expect(isDevAutoLoginEnabled({ NODE_ENV: "development" })).toBe(false);
      expect(isDevAutoLoginEnabled({ NODE_ENV: "development", ADMIN_DEV_AUTO_LOGIN: "0" })).toBe(false);
      expect(isDevAutoLoginEnabled({ NODE_ENV: "development", ADMIN_DEV_AUTO_LOGIN: "" })).toBe(false);
      expect(readRepoFile(".env.example")).toMatch(/^ADMIN_DEV_AUTO_LOGIN=0$/m);
      expect(readRepoFile("server/controllers/admin/auth.controller.js")).not.toMatch(
        /ADMIN_DEV_AUTO_LOGIN \|\| ["']1["']/
      );
    });

    test("dev auto login is enabled only in development when explicitly set", () => {
      expect(isDevAutoLoginEnabled({ NODE_ENV: "development", ADMIN_DEV_AUTO_LOGIN: "1" })).toBe(true);
      expect(isDevAutoLoginEnabled({ NODE_ENV: "production", ADMIN_DEV_AUTO_LOGIN: "1" })).toBe(false);
      expect(isDevAutoLoginEnabled({ NODE_ENV: "test", ADMIN_DEV_AUTO_LOGIN: "1" })).toBe(false);
    });

    test("POST /api/admin/dev-auto-login stays unavailable in the test app", async () => {
      const localhost = await request(app)
        .post("/api/admin/dev-auto-login")
        .set("Host", "localhost");
      const privateHost = await request(app)
        .post("/api/admin/dev-auto-login")
        .set("Host", "192.168.1.20");
      const publicHost = await request(app)
        .post("/api/admin/dev-auto-login")
        .set("Host", "www.sarkarisuchnaindia.com");

      expect(localhost.status).toBe(404);
      expect(privateHost.status).toBe(404);
      expect(publicHost.status).toBe(404);
      expect(localhost.headers["set-cookie"]).toBeUndefined();
    });

    test("production disables the route even for localhost or private Host headers", async () => {
      const loaded = loadAuthController({
        NODE_ENV: "production",
        ADMIN_DEV_AUTO_LOGIN: "1",
        ADMIN_USER: "site-owner",
        JWT_SECRET: STRONG_JWT
      });
      try {
        for (const host of ["localhost", "127.0.0.1", "192.168.0.10", "10.0.0.8", "www.example.com"]) {
          const res = mockRes();
          await loaded.authController.devAutoLogin(
            { headers: { host, "user-agent": "phase1-c1" }, ip: "127.0.0.1", path: "/dev-auto-login", id: "c1" },
            res
          );
          expect(res.statusCode).toBe(404);
          expect(res.cookies.access_token).toBeUndefined();
          expect(res.body).toEqual({ success: false, message: "Not found" });
        }
      } finally {
        loaded.restore();
      }
    });

    test("development login works only when NODE_ENV=development and the flag is on", async () => {
      const enabled = loadAuthController({
        NODE_ENV: "development",
        ADMIN_DEV_AUTO_LOGIN: "1",
        ADMIN_USER: "local-admin",
        JWT_SECRET: STRONG_JWT,
        LOGIN_FAILURE_DELAY_MS: "0"
      });
      try {
        const res = mockRes();
        await enabled.authController.devAutoLogin(
          {
            headers: { host: "localhost:3000", "user-agent": "phase1-c1-dev" },
            ip: "127.0.0.1",
            path: "/dev-auto-login",
            id: "c1-dev"
          },
          res
        );
        expect(res.body).toEqual({ status: "success" });
        expect(res.cookies.access_token).toBeTruthy();
      } finally {
        enabled.restore();
      }

      const disabled = loadAuthController({
        NODE_ENV: "development",
        ADMIN_DEV_AUTO_LOGIN: "0",
        ADMIN_USER: "local-admin",
        JWT_SECRET: STRONG_JWT
      });
      try {
        const res = mockRes();
        await disabled.authController.devAutoLogin(
          {
            headers: { host: "localhost:3000", "user-agent": "phase1-c1-dev-off" },
            ip: "127.0.0.1",
            path: "/dev-auto-login",
            id: "c1-dev-off"
          },
          res
        );
        expect(res.statusCode).toBe(404);
        expect(res.cookies.access_token).toBeUndefined();
      } finally {
        disabled.restore();
      }
    });
  });

  describe("C2 Node.js binding", () => {
    test("defaults to 127.0.0.1 and does not coerce loopback to 0.0.0.0", () => {
      expect(resolveBindHost({ NODE_ENV: "production" })).toBe("127.0.0.1");
      expect(resolveBindHost({ NODE_ENV: "development" })).toBe("127.0.0.1");
      expect(resolveBindHost({ NODE_ENV: "production", BIND_HOST: "127.0.0.1" })).toBe("127.0.0.1");
      expect(resolveBindHost({ NODE_ENV: "development", BIND_HOST: "localhost" })).toBe("127.0.0.1");
    });

    test("honors explicit LAN bind in development and refuses public bind in production", () => {
      expect(resolveBindHost({ NODE_ENV: "development", BIND_HOST: "0.0.0.0" })).toBe("0.0.0.0");
      expect(() => resolveBindHost({ NODE_ENV: "production", BIND_HOST: "0.0.0.0" })).toThrow(
        /Refusing public bind in production/
      );
      expect(
        resolveBindHost({ NODE_ENV: "production", BIND_HOST: "0.0.0.0", ALLOW_PUBLIC_BIND: "1" })
      ).toBe("0.0.0.0");
    });

    test("server.js uses the production-safe bind helper and Nginx still proxies to loopback", () => {
      const serverSrc = readRepoFile("server/server.js");
      const nginxSrc = readRepoFile("nginx.conf");
      const exampleSrc = readRepoFile(".env.example");

      expect(serverSrc).toContain("resolveBindHost");
      expect(serverSrc).not.toMatch(/bindHostRaw === ["']127\.0\.0\.1["'] \? ["']0\.0\.0\.0["']/);
      expect(serverSrc).not.toMatch(/\? ["']0\.0\.0\.0["'] : bindHostRaw/);
      expect(nginxSrc).toContain("server 127.0.0.1:3000;");
      expect(exampleSrc).toMatch(/^BIND_HOST=127\.0\.0\.1$/m);
    });
  });

  describe("C3 default admin credentials", () => {
    test("example config no longer ships default admin username or password hints", () => {
      const exampleSrc = readRepoFile(".env.example");
      expect(exampleSrc).toMatch(/^ADMIN_USER=$/m);
      expect(exampleSrc).toMatch(/^ADMIN_PASS_HASH=$/m);
      expect(exampleSrc).not.toMatch(/ADMIN_USER=admin/);
      expect(exampleSrc).not.toMatch(/123456/);
      expect(exampleSrc).not.toMatch(/replace_with_bcrypt_hash/);
    });

    test("production startup requires explicit non-default credentials", async () => {
      const strongHash = await bcrypt.hash("phase1-unique-admin-pass", 4);

      await expect(
        assertCriticalAuthSecrets({
          NODE_ENV: "production",
          JWT_SECRET: STRONG_JWT,
          ADMIN_USER: "",
          ADMIN_PASS_HASH: strongHash
        })
      ).rejects.toThrow(/ADMIN_USER/);

      await expect(
        assertCriticalAuthSecrets({
          NODE_ENV: "production",
          JWT_SECRET: STRONG_JWT,
          ADMIN_USER: "admin",
          ADMIN_PASS_HASH: strongHash
        })
      ).rejects.toThrow(/default username/);

      await expect(
        assertCriticalAuthSecrets({
          NODE_ENV: "production",
          JWT_SECRET: STRONG_JWT,
          ADMIN_USER: "site-owner",
          ADMIN_PASS_HASH: ""
        })
      ).rejects.toThrow(/ADMIN_PASS_HASH/);

      const weakHash = await bcrypt.hash("123456", 4);
      await expect(
        assertCriticalAuthSecrets({
          NODE_ENV: "production",
          JWT_SECRET: STRONG_JWT,
          ADMIN_USER: "site-owner",
          ADMIN_PASS_HASH: weakHash
        })
      ).rejects.toThrow(/known insecure default/);

      await expect(
        assertCriticalAuthSecrets({
          NODE_ENV: "production",
          JWT_SECRET: STRONG_JWT,
          ADMIN_USER: "site-owner",
          ADMIN_PASS_HASH: strongHash
        })
      ).resolves.toBeUndefined();
    });

    test("development still accepts a locally configured admin username", async () => {
      const localHash = await bcrypt.hash("123456", 4);
      await expect(
        assertCriticalAuthSecrets({
          NODE_ENV: "development",
          JWT_SECRET: STRONG_JWT,
          ADMIN_USER: "admin",
          ADMIN_PASS_HASH: localHash
        })
      ).resolves.toBeUndefined();
    });

    test("startup errors never include secret values", async () => {
      const weakHash = await bcrypt.hash("123456", 4);
      try {
        await assertCriticalAuthSecrets({
          NODE_ENV: "production",
          JWT_SECRET: STRONG_JWT,
          ADMIN_USER: "site-owner",
          ADMIN_PASS_HASH: weakHash
        });
        throw new Error("expected startup to fail");
      } catch (err) {
        expect(err.message).not.toContain(weakHash);
        expect(err.message).not.toContain("123456");
        expect(err.message).not.toContain(STRONG_JWT);
      }
    });

    test("production login rejects a default admin username even if configured", async () => {
      expect(isDefaultAdminUsername("admin")).toBe(true);
      const hash = await bcrypt.hash("phase1-unique-admin-pass", 4);
      const loaded = loadAuthController({
        NODE_ENV: "production",
        ADMIN_USER: "admin",
        ADMIN_PASS_HASH: hash,
        JWT_SECRET: STRONG_JWT,
        LOGIN_FAILURE_DELAY_MS: "0"
      });
      try {
        const res = mockRes();
        await loaded.authController.login(
          {
            body: { username: "admin", password: "phase1-unique-admin-pass" },
            headers: { host: "www.example.com", "user-agent": "phase1-c3" },
            ip: "203.0.113.10",
            path: "/login",
            id: "c3"
          },
          res
        );
        expect(res.statusCode).toBe(401);
        expect(res.cookies.access_token).toBeUndefined();
      } finally {
        loaded.restore();
      }
    });
  });
});
