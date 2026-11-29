"use strict";

const mockDatabaseHealth = { isUp: jest.fn() };
const mockRedis = { isReady: true };
const mockSiteCheckQueue = { getJobCounts: jest.fn() };
const mockGetQueueCompatibility = jest.fn();

jest.mock("../server/lib/dbHealth", () => mockDatabaseHealth);
jest.mock("../server/config/redis", () => mockRedis);
jest.mock("../server/services/queue/siteQueue", () => ({
  siteCheckQueue: mockSiteCheckQueue,
  getQueueCompatibility: mockGetQueueCompatibility
}));

const router = require("../server/api/health.routes");
const readyHandler = router.stack.find((layer) => layer.route && layer.route.path === "/ready").route.stack[0].handle;

function response() {
  return {
    headers: {},
    statusCode: 200,
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json: jest.fn(function (body) {
      this.body = body;
      return this;
    })
  };
}

describe("readiness reports Redis queue health", () => {
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    process.env.NODE_ENV = "development";
    mockGetQueueCompatibility.mockClear();
    mockSiteCheckQueue.getJobCounts.mockClear();
    mockDatabaseHealth.isUp.mockResolvedValue(true);
    mockRedis.isReady = true;
    mockGetQueueCompatibility.mockResolvedValue({ supported: true, version: "7.2.0" });
    mockSiteCheckQueue.getJobCounts.mockResolvedValue({ waiting: 0 });
  });

  afterAll(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  test("marks readiness false when Redis is reachable but too old for BullMQ", async () => {
    mockGetQueueCompatibility.mockResolvedValue({ supported: false, version: "3.0.504" });
    const res = response();

    await readyHandler({}, res);

    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({
      status: "not_ready",
      database: true,
      redis: true,
      queue: false,
      queueReason: "unsupported_redis_version"
    });
    expect(mockSiteCheckQueue.getJobCounts).not.toHaveBeenCalled();
  });

  test("reports ready only after a BullMQ queue operation succeeds", async () => {
    const res = response();

    await readyHandler({}, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      status: "ready",
      database: true,
      redis: true,
      queue: true
    });
  });
});
