"use strict";

const mockClient = {
  isOpen: false,
  isReady: false,
  connect: jest.fn(),
  on: jest.fn(),
  once: jest.fn()
};
const mockCreateClient = jest.fn(() => mockClient);
const mockLogger = {
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn()
};

jest.mock("redis", () => ({ createClient: mockCreateClient }));
jest.mock("../server/utils/logger", () => mockLogger);

describe("Local Redis startup retry behavior", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalRetrySetting = process.env.REDIS_DEV_CONNECT_RETRIES;

  beforeEach(() => {
    jest.resetModules();
    process.env.NODE_ENV = "development";
    process.env.REDIS_DEV_CONNECT_RETRIES = "0";
    mockClient.isOpen = false;
    mockClient.isReady = false;
    mockClient.connect.mockReset().mockImplementation(() => {
      mockClient.isOpen = true;
      return new Promise(() => {});
    });
    mockClient.on.mockClear();
    mockClient.once.mockClear();
    mockCreateClient.mockClear();
    mockLogger.error.mockClear();
    mockLogger.info.mockClear();
    mockLogger.warn.mockClear();
  });

  afterAll(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalRetrySetting === undefined) delete process.env.REDIS_DEV_CONNECT_RETRIES;
    else process.env.REDIS_DEV_CONNECT_RETRIES = originalRetrySetting;
  });

  test("lets the server start while keeping Redis reconnect attempts active", async () => {
    const redis = require("../server/config/redis");
    const reconnectStrategy = mockCreateClient.mock.calls[0][0].socket.reconnectStrategy;
    const startedAt = Date.now();

    await redis.ensureRedis();

    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(mockClient.connect).toHaveBeenCalledTimes(1);
    expect(reconnectStrategy(0)).toBe(50);
    expect(reconnectStrategy(10)).toBe(2000);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("retrying in background"),
      { host: "127.0.0.1", port: Number(process.env.REDIS_PORT || 6379) }
    );
  });

  test("logs repeated connection errors once until Redis becomes ready", () => {
    require("../server/config/redis");
    const errorHandler = mockClient.on.mock.calls.find(([event]) => event === "error")[1];
    const readyHandler = mockClient.on.mock.calls.find(([event]) => event === "ready")[1];

    errorHandler(new Error("ECONNREFUSED"));
    errorHandler(new Error("ECONNREFUSED"));
    expect(mockLogger.error).toHaveBeenCalledTimes(1);

    readyHandler();
    errorHandler(new Error("ECONNREFUSED"));
    expect(mockLogger.error).toHaveBeenCalledTimes(2);
  });
});
