"use strict";

/** Read-only safety state shown next to every rule screen (rules never change these). */
function automationSafetyStatus() {
  const out = { automationDormant: true, autoPublishLocked: true, telegramEnabled: false, aiAvailable: false, aiReason: null, rulesNeverPublish: true };
  try {
    const flags = require("../../../config/automationFlags");
    out.automationDormant = flags.isAutomationDormant() === true;
    out.autoPublishLocked = flags.isAutoPublishBlocked() === true;
    out.telegramEnabled = flags.canDeliverTelegram() === true;
  } catch {
    /* fall back to the locked defaults above */
  }
  try {
    const { templateBuilderAi } = require("../templateBuilder/aiAssist");
    const st = templateBuilderAi().status;
    out.aiAvailable = st.available === true;
    out.aiReason = st.reason || null;
  } catch {
    out.aiReason = "unavailable";
  }
  return out;
}

module.exports = { automationSafetyStatus };
