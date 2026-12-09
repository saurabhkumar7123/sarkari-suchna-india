"use strict";

/**
 * Read-only operator center plus explicit monitoring-permission changes.
 * Collectors do not fetch websites, enqueue jobs, publish, or send Telegram.
 */

const db = require("../config/db");
const { getSourceFlowStatus } = require("./sourceFlowStatus.service");
const { buildOperatorCards, buildPipeline, buildReadiness } = require("./automationOperatorView.service");
const { getTelegramConfigStatus } = require("./updates/telegramNotifier");
const { publicStatus } = require("./openai/openAiDraftProcessing.service");
const { listHistory } = require("./updates/sourceCheckHistory");
const { getLatest, listVerifications, explainCheck } = require("./updates/verificationHistory.service");
const { getSiteById } = require("./updates/updates.repository");
const permission = require("./updates/monitoringPermission.service");

function telegramStatus() {
  const status = getTelegramConfigStatus();
  return {
    configured: status.configured === true,
    valid: status.valid === true,
    reason: status.reason || null
  };
}

async function listRegisteredIds() {
  const [rows] = await db.query("SELECT id FROM monitored_sites");
  return (rows || []).map((row) => Number(row.id)).filter((id) => Number.isInteger(id) && id > 0);
}

async function getOperatorCenter() {
  const flow = await getSourceFlowStatus();
  const telegram = telegramStatus();
  const openai = publicStatus();
  const input = { flow, telegram, openai };
  const known = new Set(flow.sources.map((source) => Number(source.id)));
  const classified = permission.classifyAllowlist(
    { liveMonitoring: { allowedSourceIds: (flow.runtime.allowlist && flow.runtime.allowlist.sourceIds) || [] } },
    known
  );
  const raw = permission.readDocument();
  const fromFile = raw.readable ? permission.classifyAllowlist(raw.document, known) : classified;
  return {
    generatedAt: flow.generatedAt,
    readOnly: true,
    liveMonitoringTriggered: false,
    status: buildOperatorCards(input),
    pipeline: buildPipeline(input),
    readiness: buildReadiness(input),
    allowlist: {
      ...fromFile,
      reasonPlain: permission.plainAllowlist(fromFile),
      registeredSources: flow.sources.map((source) => ({
        id: source.id,
        name: source.name,
        active: source.active === true,
        allowed: fromFile.registeredIds.includes(Number(source.id))
      }))
    },
    openai: {
      effectiveProcessing: openai.effectiveProcessing === true,
      statusLabel: openai.statusLabel,
      reason: openai.reason,
      nextAction: openai.nextAction,
      separateFrom: openai.separateFrom
    }
  };
}

async function getSourceActivity(id) {
  const site = await getSiteById(id);
  if (!site) {
    const err = new Error("Website was not found.");
    err.statusCode = 404;
    throw err;
  }
  const checks = listHistory(site.id, 20).map(explainCheck);
  return {
    sourceId: Number(site.id),
    name: site.name,
    verification: getLatest(site.id),
    verifications: listVerifications(site.id, 10),
    checks
  };
}

async function updateMonitoringPermission(id, body) {
  const site = await getSiteById(id);
  if (!site) {
    return { ok: false, changed: false, reason: "source_missing", reasonPlain: "वेबसाइट रजिस्ट्री में नहीं मिली। कुछ नहीं बदला।" };
  }
  return permission.setPermission(site, body || {});
}

async function removePhantomAllowlistIds(body) {
  const confirm = body && body.confirm;
  if (confirm !== permission.REMOVE_PHANTOMS) {
    return { ok: false, changed: false, reason: "confirm_required", reasonPlain: "गलत नंबर हटाने के लिए पुष्टि ज़रूरी है। कुछ नहीं हटा।" };
  }
  const known = await listRegisteredIds();
  return permission.removePhantomIds(body.sourceIds, known);
}

module.exports = {
  getOperatorCenter,
  getSourceActivity,
  updateMonitoringPermission,
  removePhantomAllowlistIds
};
