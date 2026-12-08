"use strict";

const path = require("path");
const readline = require("readline");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

function ask(question) {
  const prompt = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  return new Promise((resolve) => {
    prompt.question(question, (answer) => {
      prompt.close();
      resolve(answer.trim());
    });
  });
}

async function main() {
  if (process.env.NODE_ENV !== "development") {
    throw new Error("Run this Local-only verifier with NODE_ENV=development.");
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Interactive terminal required; no Telegram message was sent.");
  }

  console.log(
    "This sends one fixed verification message only after destination verification and a second typed approval."
  );
  console.log(
    "TELEGRAM_LOCAL_VERIFY_CHAT_ID must match the private destination, and the existing Telegram delivery gates must already be ON."
  );
  console.log("This command does not change automation flags.");

  const destination = String(process.env.TELEGRAM_CHAT_ID || "").trim();
  if (!destination) {
    throw new Error("TELEGRAM_CHAT_ID is not configured.");
  }

  const authorizedChatId = await ask(`Confirm the configured private destination by typing its chat ID (${destination}): `);
  const { verifyLocalTelegramDelivery } = require("../server/services/updates/localTelegramDeliveryVerification");
  const result = await verifyLocalTelegramDelivery({
    authorizedChatId,
    confirmSend: async ({ chatId }) =>
      (await ask(`Telegram verified this as a private chat. Type SEND MESSAGE TO ${chatId} to send the one-time verification message: `)) ===
      `SEND MESSAGE TO ${chatId}`
  });

  if (!result.verified) {
    if (result.delivered === true) {
      throw new Error(
        `Telegram accepted the verification message, but its audit record failed (${result.reason}); Step 9 cannot confirm it.`
      );
    }
    throw new Error(`Verification not completed: ${result.reason}. No Telegram message was sent.`);
  }
  console.log("Telegram API accepted the one-time Local verification message.");
  console.log("No flags were changed. AUTO-PUBLISH remains LOCKED OFF.");
}

main().catch((error) => {
  console.error(error.message || "Local Telegram verification failed.");
  process.exitCode = 1;
});
