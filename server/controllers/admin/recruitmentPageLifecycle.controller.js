"use strict";

/**
 * Recruitment Details → Canonical Page API (state, Take Offline, Restore, HTML recovery). The only
 * admin path that changes the visibility of a recruitment page; none of these endpoints publishes.
 */

const lifecycle = require("../../services/recruitmentPageLifecycle.service");
const { auditContextFromRequest } = require("../../services/associationAudit.service");
const { recordActivity } = require("../../services/adminActivity.service");

function sendError(res, err, fallback) {
  const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 500;
  // Explicit refusals (4xx) and the service's own page_* failures ("nothing was changed") are shown as-is.
  const known = status < 500 || (Number.isInteger(err && err.statusCode) && /^page_/.test(String(err.code || "")));
  if (status >= 500) console.error(`${fallback.toUpperCase()}:`, err);
  return res.status(status).json({
    success: false,
    ...(err && err.code && known ? { code: err.code } : {}),
    ...(err && err.pendingUpdate ? { pendingUpdate: err.pendingUpdate } : {}),
    ...(err && err.status && status < 500 ? { htmlStatus: err.status } : {}),
    message: known && err && err.message ? err.message : fallback
  });
}

async function activity(req, action, target, status = "success") {
  await recordActivity({
    admin: req.user && req.user.username ? req.user.username : "admin",
    action,
    target: String(target || ""),
    status,
    ip: req.ip,
    userAgent: String((req.headers && req.headers["user-agent"]) || ""),
    requestId: req.id || ""
  }).catch(() => {});
}

function handler(fallback, fn) {
  return async (req, res) => {
    try {
      return await fn(req, res);
    } catch (err) {
      return sendError(res, err, fallback);
    }
  };
}

const getCanonicalPage = handler("Failed to load the canonical page", async (req, res) => {
  return res.json({ success: true, data: await lifecycle.getCanonicalPageState(req.params.id) });
});

const takeCanonicalPageOffline = handler("Failed to take the page offline", async (req, res) => {
  const data = await lifecycle.takeOffline(req.params.id, {
    pageId: req.body.page_id,
    reason: req.body.reason,
    confirm: req.body.confirm,
    audit: auditContextFromRequest(req, { workflow: "recruitment_detail.take_offline" })
  });
  await activity(req, "recruitment_page_take_offline", `${req.params.id}:${req.body.page_id}`);
  return res.json({ success: true, data });
});

const restoreCanonicalPage = handler("Failed to restore the page", async (req, res) => {
  const data = await lifecycle.restore(req.params.id, {
    pageId: req.body.page_id,
    reason: req.body.reason,
    confirm: req.body.confirm,
    audit: auditContextFromRequest(req, { workflow: "recruitment_detail.restore" })
  });
  await activity(req, "recruitment_page_restore", `${req.params.id}:${req.body.page_id}`, data.restore && data.restore.htmlWritten === false ? "partial" : "success");
  return res.json({ success: true, data });
});

const recoverCanonicalPageHtml = handler("Failed to recover the page HTML", async (req, res) => {
  const data = await lifecycle.recoverHtml(req.params.id, {
    pageId: req.body.page_id,
    expectedContentSha256: req.body.expectedContentSha256
  });
  await activity(req, "recruitment_page_html_recovery", `${req.params.id}:${req.body.page_id}:${data.recovered ? "recovered" : "in_sync"}`);
  return res.json({ success: true, data });
});

module.exports = {
  getCanonicalPage,
  takeCanonicalPageOffline,
  restoreCanonicalPage,
  recoverCanonicalPageHtml
};
