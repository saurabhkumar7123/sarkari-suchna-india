"use strict";

const seoMonitoring = require("../../services/seoMonitoring.service");

async function dashboardHandler(req, res) {
  const data = await seoMonitoring.dashboard();
  res.json({ success: true, data });
}

async function overviewHandler(req, res) {
  const data = await seoMonitoring.overview();
  res.json({ success: true, data });
}

async function urlsHandler(req, res) {
  const data = await seoMonitoring.listUrls(req.query || {});
  res.json({ success: true, data });
}

async function syncHandler(req, res) {
  const data = await seoMonitoring.syncSeoMonitoring({ inspect: true });
  res.json({ success: true, data });
}

async function refreshSitemapHandler(req, res) {
  const data = await seoMonitoring.refreshSitemapNow("admin_manual");
  res.json({ success: true, data });
}

async function inspectHandler(req, res) {
  const url = String((req.body && req.body.url) || req.query.url || "").trim();
  if (!url) {
    return res.status(400).json({ success: false, message: "url is required" });
  }
  const data = await seoMonitoring.inspectOne(url);
  res.json({ success: true, data });
}

function isoDate(value) {
  const raw = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : "";
}

async function connectHandler(req, res) {
  try {
    const data = await seoMonitoring.startSearchConsoleOAuth(req.user && req.user.sid);
    res.json({ success: true, data });
  } catch (err) {
    const status = err && err.code === "GSC_OAUTH_TABLES_MISSING" ? 503 : 400;
    res.status(status).json({
      success: false,
      message: err && err.message ? err.message : "Could not start Google Search Console OAuth"
    });
  }
}

async function disconnectHandler(req, res) {
  const data = await seoMonitoring.disconnectSearchConsoleOAuth();
  res.json({ success: true, data });
}

async function performanceHandler(req, res) {
  const startDate = isoDate(req.query.startDate);
  const endDate = isoDate(req.query.endDate);
  if ((req.query.startDate && !startDate) || (req.query.endDate && !endDate)) {
    return res.status(400).json({ success: false, message: "startDate and endDate must use YYYY-MM-DD" });
  }
  const refresh = String(req.query.refresh || "") === "1";
  const data = await seoMonitoring.getSearchConsolePerformance({ startDate, endDate }, { refresh });
  res.json({ success: true, data });
}

async function oauthCallbackHandler(req, res) {
  const result = await seoMonitoring.finishSearchConsoleOAuth({
    query: req.query || {},
    sessionId: req.user && req.user.sid
  });
  const params = new URLSearchParams();
  if (result.ok) params.set("gsc", "connected");
  else if (result.cancelled) params.set("gsc", "cancelled");
  else {
    params.set("gsc", "error");
    params.set("reason", String(result.error || "OAuth callback failed").slice(0, 180));
  }
  return res.redirect(302, `/admin/seo-monitoring?${params.toString()}`);
}

module.exports = {
  dashboardHandler,
  overviewHandler,
  urlsHandler,
  syncHandler,
  refreshSitemapHandler,
  inspectHandler,
  connectHandler,
  disconnectHandler,
  performanceHandler,
  oauthCallbackHandler
};
