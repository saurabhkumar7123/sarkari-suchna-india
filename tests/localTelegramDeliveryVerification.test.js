"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");

jest.mock("axios", () => ({ get: jest.fn() }));
jest.mock("../server/config/automationFlags", () => ({
  canDeliverTelegram: jest.fn()
}));
jest.mock("../server/services/updates/telegramNotifier", () => ({
  getTelegramConfigStatus: jest.fn()
}));
jest.mock("../server/lib/enterprise/notificationGateway", () => ({
  isChannelEnabled: jest.fn(),
  sendNotification: jest.fn()
}));
jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({
  recordEvent: jest.fn()
}));

const axios = require("axios");
const { canDeliverTelegram } = require("../server/config/automationFlags");
const { getTelegramConfigStatus } = require("../server/services/updates/telegramNotifier");
const notificationGateway = require("../server/lib/enterprise/notificationGateway");
const auditEnterpriseRepository = require("../server/repositories/enterprise/auditEnterprise.repository");
const { verifyLocalTelegramDelivery } = require("../server/services/updates/localTelegramDeliveryVerification");

const TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ_123456789";
const CHAT_ID = "1234567890";

describe("Local-only Telegram delivery verification", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.NODE_ENV = "development";
    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    process.env.TELEGRAM_CHAT_ID = CHAT_ID;
    process.env.TELEGRAM_LOCAL_VERIFY_CHAT_ID = CHAT_ID;
    canDeliverTelegram.mockReturnValue(true);
    getTelegramConfigStatus.mockReturnValue({ configured: true, valid: true });
    notificationGateway.isChannelEnabled.mockReturnValue(true);
    notificationGateway.sendNotification.mockResolvedValue({ delivered: true });
    auditEnterpriseRepository.recordEvent.mockResolvedValue({ id: 1 });
    axios.get.mockResolvedValue({
      data: { ok: true, result: { id: Number(CHAT_ID), type: "private" } }
    });
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(originalEnv)) process.env[key] = value;
    jest.clearAllMocks();
  });

  test("sends only after the configured private destination is verified and explicitly approved", async () => {
    const confirmSend = jest.fn().mockResolvedValue(true);

    await expect(
      verifyLocalTelegramDelivery({ authorizedChatId: CHAT_ID, confirmSend })
    ).resolves.toEqual({ verified: true, destinationType: "private" });

    expect(axios.get).toHaveBeenCalledWith(
      `https://api.telegram.org/bot${TOKEN}/getChat`,
      { params: { chat_id: CHAT_ID }, timeout: 10000 }
    );
    expect(confirmSend).toHaveBeenCalledWith({ chatId: CHAT_ID, type: "private" });
    expect(notificationGateway.sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "telegram",
        payload: {
          message: "Local Telegram delivery verification. No publishing or automation was performed."
        }
      })
    );
    expect(auditEnterpriseRepository.recordEvent).toHaveBeenCalledWith({
      category: "controls",
      eventType: "TELEGRAM_PRIVATE_TEST_DELIVERY",
      entityType: "telegram_delivery_verification",
      action: "telegram.private_test_delivery",
      actor: "local_telegram_verification",
      status: "success",
      detail: {
        result: "DELIVERED",
        destinationType: "private",
        source: "local-only-delivery-verification",
        destinationHash: crypto.createHash("sha256").update(CHAT_ID, "utf8").digest("hex")
      }
    });
  });

  test("does not claim persistent verification when its audit record cannot be saved", async () => {
    auditEnterpriseRepository.recordEvent.mockRejectedValueOnce(new Error("audit unavailable"));

    await expect(
      verifyLocalTelegramDelivery({
        authorizedChatId: CHAT_ID,
        confirmSend: jest.fn().mockResolvedValue(true)
      })
    ).resolves.toEqual({
      verified: false,
      delivered: true,
      reason: "verification_record_failed"
    });
    expect(notificationGateway.sendNotification).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["destination is not private", { id: Number(CHAT_ID), type: "group" }],
    ["destination ID does not match", { id: 987654321, type: "private" }]
  ])("rejects an unverified destination when %s", async (_label, result) => {
    axios.get.mockResolvedValueOnce({ data: { ok: true, result } });

    const outcome = await verifyLocalTelegramDelivery({
      authorizedChatId: CHAT_ID,
      confirmSend: jest.fn().mockResolvedValue(true)
    });

    expect(outcome).toEqual({
      verified: false,
      reason: "telegram_destination_not_verified_as_private"
    });
    expect(notificationGateway.sendNotification).not.toHaveBeenCalled();
  });

  test("does not send when approval is declined or delivery fails", async () => {
    const declined = await verifyLocalTelegramDelivery({
      authorizedChatId: CHAT_ID,
      confirmSend: jest.fn().mockResolvedValue(false)
    });
    expect(declined.reason).toBe("explicit_send_approval_declined");
    expect(notificationGateway.sendNotification).not.toHaveBeenCalled();

    notificationGateway.sendNotification.mockResolvedValueOnce({
      delivered: false,
      reason: "telegram_api_rejected"
    });
    const failed = await verifyLocalTelegramDelivery({
      authorizedChatId: CHAT_ID,
      confirmSend: jest.fn().mockResolvedValue(true)
    });
    expect(failed).toEqual({ verified: false, reason: "telegram_api_rejected" });
  });

  test("does not send when Telegram cannot verify the private destination", async () => {
    axios.get.mockRejectedValueOnce(Object.assign(new Error("network error"), { code: "ECONNRESET" }));

    const outcome = await verifyLocalTelegramDelivery({
      authorizedChatId: CHAT_ID,
      confirmSend: jest.fn().mockResolvedValue(true)
    });

    expect(outcome).toEqual({ verified: false, reason: "telegram_destination_check_failed" });
    expect(notificationGateway.sendNotification).not.toHaveBeenCalled();
  });

  test("Telegram-off activation state blocks the verifier without contacting Telegram", async () => {
    canDeliverTelegram.mockReturnValue(false);

    const outcome = await verifyLocalTelegramDelivery({
      authorizedChatId: CHAT_ID,
      confirmSend: jest.fn().mockResolvedValue(true)
    });

    expect(outcome).toEqual({
      verified: false,
      reason: "existing_telegram_delivery_gates_blocked"
    });
    expect(axios.get).not.toHaveBeenCalled();
    expect(notificationGateway.sendNotification).not.toHaveBeenCalled();
  });

  test("requires a matching explicit authorization and refuses production execution", async () => {
    const unauthorized = await verifyLocalTelegramDelivery({
      authorizedChatId: "1234567891",
      confirmSend: jest.fn().mockResolvedValue(true)
    });
    expect(unauthorized.reason).toBe("private_destination_not_explicitly_authorized");

    process.env.NODE_ENV = "production";
    const production = await verifyLocalTelegramDelivery({
      authorizedChatId: CHAT_ID,
      confirmSend: jest.fn().mockResolvedValue(true)
    });
    expect(production.reason).toBe("local_development_only");
    expect(axios.get).not.toHaveBeenCalled();
    expect(notificationGateway.sendNotification).not.toHaveBeenCalled();
  });

  test("Local verifier loads the project .env regardless of the invoking directory", () => {
    const projectRoot = path.resolve(__dirname, "..");
    const dotenvConfig = jest.fn();
    const script = fs.readFileSync(
      path.join(projectRoot, "scripts", "local-only-verify-telegram-delivery.js"),
      "utf8"
    );
    const sandbox = {
      __dirname: path.join(projectRoot, "scripts"),
      require: (name) => {
        if (name === "path") return path;
        if (name === "readline") return { createInterface: jest.fn() };
        if (name === "dotenv") return { config: dotenvConfig };
        throw new Error(`Unexpected dependency: ${name}`);
      },
      process: { env: { NODE_ENV: "production" } },
      console: { log: jest.fn(), error: jest.fn() }
    };

    vm.runInNewContext(script, sandbox);

    expect(dotenvConfig).toHaveBeenCalledWith({ path: path.join(projectRoot, ".env") });
  });
});
