"use strict";

jest.mock("axios", () => ({ post: jest.fn() }));
jest.mock("../server/config/automationFlags", () => ({
  canDeliverTelegram: jest.fn(() => true)
}));
jest.mock("../server/utils/logger", () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));

const axios = require("axios");
const logger = require("../server/utils/logger");
const { sendTelegramMessage } = require("../server/services/updates/telegramNotifier");

const TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ_123456789";
const CHAT_ID = "-1001234567890";

describe("Telegram notifier delivery verification and secret handling", () => {
  beforeEach(() => {
    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    process.env.TELEGRAM_CHAT_ID = CHAT_ID;
    jest.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
  });

  test("reports success only when the Telegram API confirms it", async () => {
    axios.post.mockResolvedValueOnce({ data: { ok: true, result: { message_id: 1 } } });

    await expect(sendTelegramMessage("one test")).resolves.toEqual({ sent: true });

    axios.post.mockResolvedValueOnce({ data: { ok: false, description: "chat not found" } });
    await expect(sendTelegramMessage("one test")).resolves.toEqual({
      sent: false,
      reason: "telegram_api_rejected"
    });
  });

  test("does not return or log credential-bearing request errors", async () => {
    const error = new Error(`Request failed for https://api.telegram.org/bot${TOKEN}/sendMessage`);
    error.response = {
      status: 401,
      data: { description: `invalid token ${TOKEN} chat ${CHAT_ID}` }
    };
    axios.post.mockRejectedValueOnce(error);

    const result = await sendTelegramMessage("one test");

    expect(result).toEqual({ sent: false, reason: "telegram_request_rejected" });
    const output = JSON.stringify({ result, logs: logger.error.mock.calls });
    expect(output).not.toContain(TOKEN);
    expect(output).not.toContain(CHAT_ID);
  });
});
