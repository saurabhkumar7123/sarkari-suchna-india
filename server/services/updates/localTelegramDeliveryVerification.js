"use strict";

const axios = require("axios");
const crypto = require("crypto");
const { canDeliverTelegram } = require("../../config/automationFlags");
const { getTelegramConfigStatus } = require("./telegramNotifier");
const notificationGateway = require("../../lib/enterprise/notificationGateway");
const auditEnterpriseRepository = require("../../repositories/enterprise/auditEnterprise.repository");
const logger = require("../../utils/logger");

const VERIFICATION_MESSAGE =
  "Local Telegram delivery verification. No publishing or automation was performed.";
const VERIFICATION_EVENT = "TELEGRAM_PRIVATE_TEST_DELIVERY";
const VERIFICATION_ACTOR = "local_telegram_verification";
const VERIFICATION_SOURCE = "local-only-delivery-verification";

function hashDestination(chatId) {
  return crypto.createHash("sha256").update(String(chatId).trim(), "utf8").digest("hex");
}

function getEligibility(authorizedChatId) {
  if (process.env.NODE_ENV !== "development") {
    return { eligible: false, reason: "local_development_only" };
  }

  const configStatus = getTelegramConfigStatus();
  if (!configStatus.valid) {
    return { eligible: false, reason: configStatus.reason || "telegram_configuration_invalid" };
  }

  const chatId = String(process.env.TELEGRAM_CHAT_ID || "").trim();
  const explicitlyAuthorizedChatId = String(process.env.TELEGRAM_LOCAL_VERIFY_CHAT_ID || "").trim();
  if (
    !/^[1-9]\d*$/.test(chatId) ||
    explicitlyAuthorizedChatId !== chatId ||
    String(authorizedChatId || "").trim() !== chatId
  ) {
    return { eligible: false, reason: "private_destination_not_explicitly_authorized" };
  }

  if (canDeliverTelegram() !== true || notificationGateway.isChannelEnabled("telegram") !== true) {
    return { eligible: false, reason: "existing_telegram_delivery_gates_blocked" };
  }

  return { eligible: true, chatId };
}

async function verifyLocalTelegramDelivery({ authorizedChatId, confirmSend } = {}) {
  const eligible = getEligibility(authorizedChatId);
  if (!eligible.eligible) return { verified: false, reason: eligible.reason };
  if (typeof confirmSend !== "function") {
    return { verified: false, reason: "explicit_send_approval_required" };
  }

  const token = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  let destinationResponse;
  try {
    destinationResponse = await axios.get(`https://api.telegram.org/bot${token}/getChat`, {
      params: { chat_id: eligible.chatId },
      timeout: 10000
    });
  } catch (error) {
    return {
      verified: false,
      reason: error && error.response ? "telegram_destination_check_rejected" : "telegram_destination_check_failed"
    };
  }

  const destination = destinationResponse && destinationResponse.data && destinationResponse.data.result;
  if (
    destinationResponse?.data?.ok !== true ||
    destination?.type !== "private" ||
    String(destination.id) !== eligible.chatId
  ) {
    return { verified: false, reason: "telegram_destination_not_verified_as_private" };
  }

  if ((await confirmSend({ chatId: eligible.chatId, type: "private" })) !== true) {
    return { verified: false, reason: "explicit_send_approval_declined" };
  }

  const finalEligibility = getEligibility(authorizedChatId);
  if (!finalEligibility.eligible || finalEligibility.chatId !== eligible.chatId) {
    return { verified: false, reason: finalEligibility.reason || "telegram_delivery_gates_changed" };
  }

  const delivery = await notificationGateway.sendNotification({
    channel: "telegram",
    payload: { message: VERIFICATION_MESSAGE },
    meta: { source: "local-only-delivery-verification" }
  });
  if (delivery?.delivered !== true) {
    return {
      verified: false,
      reason: delivery?.reason || delivery?.status || "telegram_delivery_not_confirmed"
    };
  }

  try {
    await auditEnterpriseRepository.recordEvent({
      category: "controls",
      eventType: VERIFICATION_EVENT,
      entityType: "telegram_delivery_verification",
      action: "telegram.private_test_delivery",
      actor: VERIFICATION_ACTOR,
      status: "success",
      detail: {
        result: "DELIVERED",
        destinationType: "private",
        source: VERIFICATION_SOURCE,
        destinationHash: hashDestination(eligible.chatId)
      }
    });
  } catch (error) {
    logger.warn("local-telegram-verification: audit record failed", {
      code: error && error.code ? error.code : null
    });
    return { verified: false, delivered: true, reason: "verification_record_failed" };
  }

  return { verified: true, destinationType: "private" };
}

module.exports = { verifyLocalTelegramDelivery };
