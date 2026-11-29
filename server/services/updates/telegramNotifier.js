const axios = require("axios");
const logger = require("../../utils/logger");
const { canDeliverTelegram } = require("../../config/automationFlags");

function getTelegramConfig() {
  return {
    token: String(process.env.TELEGRAM_BOT_TOKEN || "").trim(),
    chatId: String(process.env.TELEGRAM_CHAT_ID || "").trim()
  };
}

function getTelegramConfigStatus() {
  const { token, chatId } = getTelegramConfig();
  const configured = Boolean(token && chatId);
  if (!configured) {
    return { configured: false, valid: false, reason: "configuration_missing" };
  }

  const tokenValid = /^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token);
  const destinationValid = /^-?\d+$/.test(chatId) || /^@[A-Za-z][A-Za-z0-9_]{4,}$/.test(chatId);
  if (!tokenValid || !destinationValid) {
    return { configured: true, valid: false, reason: "configuration_format_invalid" };
  }

  return { configured: true, valid: true, reason: null };
}

function isTelegramConfigured() {
  return getTelegramConfigStatus().configured;
}

function canSendTelegram() {
  return canDeliverTelegram() && getTelegramConfigStatus().valid;
}

async function sendTelegramMessage(text) {
  const { token, chatId } = getTelegramConfig();
  const configStatus = getTelegramConfigStatus();
  if (!canDeliverTelegram()) {
    logger.warn("updates: telegram disabled by automation flags");
    return { sent: false, skipped: true, reason: "flag_disabled" };
  }
  if (!configStatus.valid) {
    logger.warn("updates: telegram disabled by invalid configuration", {
      reason: configStatus.reason
    });
    return { sent: false, skipped: true, reason: configStatus.reason };
  }
  if (!token || !chatId) {
    logger.warn("updates: telegram disabled (missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID)");
    return { sent: false, skipped: true };
  }

  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
  const payload = {
    chat_id: chatId,
    text,
    disable_web_page_preview: false
  };

  try {
    const { data } = await axios.post(endpoint, payload, { timeout: 20000 });
    if (!data || data.ok !== true) {
      logger.warn("updates: telegram API rejected message");
      return { sent: false, reason: "telegram_api_rejected" };
    }
    logger.info("updates: telegram message sent", { ok: true });
    return { sent: true };
  } catch (err) {
    const status = err && err.response ? err.response.status : null;
    logger.error("updates: telegram send failed", {
      status,
      code: err && err.code ? err.code : null,
      name: err && err.name ? err.name : null
    });
    return { sent: false, reason: status ? "telegram_request_rejected" : "telegram_request_failed" };
  }
}

function buildUpdateMessage({ siteName, title, link, important = false }) {
  const safeSite = String(siteName || "Site").trim() || "Site";
  const safeTitle = String(title || "Untitled update").trim() || "Untitled update";
  const safeLink = String(link || "").trim();
  const lines = [
    important ? "🔥 Important Update" : "🔔 New Update Detected",
    `Site: ${safeSite}`,
    `Title: ${safeTitle}`,
    `Link: ${safeLink || "N/A"}`,
    "",
    "Manual check required"
  ];
  return lines.join("\n");
}

function buildHeartbeatMessage() {
  return "Bot is running";
}

function buildSelectorIssueMessage({ siteName, siteUrl, selector, reason }) {
  return [
    "⚠️ Selector Issue Detected",
    `Site: ${String(siteName || "Site")}`,
    `URL: ${String(siteUrl || "N/A")}`,
    `Selector: ${String(selector || "N/A")}`,
    `Reason: ${String(reason || "selector_miss")}`,
    "",
    "Manual check required"
  ].join("\n");
}

function buildBatchUpdateMessage(items) {
  const hasImportant = items.some((item) => Boolean(item && item.important));
  const lines = [hasImportant ? "🔥 Important Update" : "🔔 New Update Detected", ""];
  items.forEach((item, i) => {
    lines.push(`${i + 1}. Site: ${item.siteName}`);
    lines.push(`   Title: ${item.title || "Untitled update"}`);
    lines.push(`   Link: ${item.link || "N/A"}`);
    lines.push("");
  });
  lines.push("Manual check required");
  return lines.join("\n");
}

function buildDailySummaryMessage({ checked, enqueued, updatesFound, errors }) {
  const queued = enqueued != null ? enqueued : updatesFound;
  return [
    "📊 Daily Monitoring Summary",
    `Sites queued: ${checked}`,
    `Jobs enqueued: ${queued != null ? queued : 0}`,
    `Enqueue errors: ${errors}`
  ].join("\n");
}

function buildPreDisableWarningMessage({ siteName, failCount, threshold }) {
  return [
    `⚠️ Site failing repeatedly (${failCount}/${threshold})`,
    `Site: ${String(siteName || "Site")}`,
    "",
    "Manual check required"
  ].join("\n");
}

module.exports = {
  canSendTelegram,
  isTelegramConfigured,
  getTelegramConfigStatus,
  sendTelegramMessage,
  buildUpdateMessage,
  buildHeartbeatMessage,
  buildSelectorIssueMessage,
  buildBatchUpdateMessage,
  buildDailySummaryMessage,
  buildPreDisableWarningMessage
};
