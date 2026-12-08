"use strict";

const advancedSettings = require("../../services/advancedSettings.service");
const { recordActivity } = require("../../services/adminActivity.service");

function adminUsername(req) {
  return req.user && req.user.username ? String(req.user.username).slice(0, 128) : "admin";
}

function sendError(res, err) {
  const status = Number.isInteger(err.statusCode) ? err.statusCode : 500;
  if (status >= 500) console.error("advanced-settings:", err);
  return res.status(status).json({
    success: false,
    code: err.code || "advanced_settings_error",
    message: status >= 500 ? "Advanced Settings could not complete that action." : err.message,
    ...(Array.isArray(err.fields) ? { fields: err.fields } : {}),
    ...(Array.isArray(err.confirmation) ? { confirmation: err.confirmation } : {})
  });
}

async function getCatalog(_req, res) {
  const data = await advancedSettings.getCatalog();
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data });
}

async function updateSettings(req, res) {
  try {
    const body = req.body || {};
    const data = await advancedSettings.saveChanges({
      changes: body.changes,
      confirm: body.confirm,
      actor: adminUsername(req)
    });
    if (data.saved === true) {
      const ids = (body.changes || []).map((row) => row && row.id).filter(Boolean);
      await recordActivity({
        admin: adminUsername(req),
        action: "advanced_settings_update",
        target: ids.join(",").slice(0, 500),
        status: "success",
        ip: req.ip,
        userAgent: String((req.headers && req.headers["user-agent"]) || "").slice(0, 200),
        requestId: req.id || ""
      }).catch(() => {});
    }
    res.set("Cache-Control", "no-store");
    res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err);
  }
}

async function redisTest(_req, res) {
  const data = await advancedSettings.testRedisConnection();
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data });
}

module.exports = {
  getCatalog,
  updateSettings,
  redisTest
};
