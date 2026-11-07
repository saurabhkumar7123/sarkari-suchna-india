"use strict";

/**
 * Source Manager — monitoring rule per source (source type, detection method, limits), what each
 * check can and cannot compare, and the check history. The preview never fetches anything.
 */

const logger = require("../../utils/logger");
const { recordActivity } = require("../../services/adminActivity.service");
const rules = require("../../services/updates/sourceMonitoringRules");
const history = require("../../services/updates/sourceCheckHistory");
const { readMonitoringRule, writeMonitoringRule } = require("../../services/updates/sourceGovernancePolicy");

function fail(res, err) {
  const status = err && err.statusCode ? err.statusCode : 500;
  if (status >= 500) logger.error("source-monitoring-rules: request failed", { message: err && err.message });
  const body = { success: false, message: status >= 500 ? "Monitoring rule request failed" : err.message, code: err.code || null };
  if (err.errors) body.errors = err.errors;
  return res.status(status).json(body);
}

async function loadSite(id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) {
    const err = new Error("Invalid source id");
    err.statusCode = 400;
    throw err;
  }
  const { getSiteById } = require("../../services/updates/updates.repository");
  const site = await getSiteById(n);
  if (!site) {
    const err = new Error("Source not found");
    err.statusCode = 404;
    throw err;
  }
  return site;
}

function options() {
  return {
    sourceTypes: Object.entries(rules.SOURCE_TYPES).map(([key, v]) => ({ key, ...v, methods: rules.METHODS_BY_TYPE[key] })),
    methods: Object.entries(rules.DETECTION_METHODS).map(([key, v]) => ({ key, ...v })),
    limits: rules.LIMITS
  };
}

module.exports = {
  async getMonitoring(req, res) {
    try {
      const site = await loadSite(req.params.id);
      const stored = readMonitoringRule(site.id);
      const rule = rules.resolveMonitoringRule(stored);
      return res.json({
        success: true,
        data: {
          sourceId: Number(site.id),
          url: site.url,
          rule,
          storedMeta: stored ? { updatedAt: stored.updatedAt || null, updatedBy: stored.updatedBy || null } : null,
          capabilities: rules.capabilities(rule),
          options: options(),
          history: history.listHistory(site.id, 25),
          safety: {
            exactUrlOnly: true,
            getOnly: true,
            robotsRespected: true,
            recursiveCrawling: false,
            note: "Only the exact configured official URL is read (GET, robots.txt respected, size and time limits). No crawling, mirrors, logins or CAPTCHAs."
          }
        }
      });
    } catch (err) {
      return fail(res, err);
    }
  },

  async saveRule(req, res) {
    try {
      const site = await loadSite(req.params.id);
      const check = rules.validateMonitoringRule(req.body || {});
      if (!check.ok) {
        const err = new Error("The monitoring rule has problems");
        err.statusCode = 400;
        err.code = "monitoring_rule_invalid";
        err.errors = check.errors;
        throw err;
      }
      const actor = req.user && req.user.username ? String(req.user.username) : null;
      if (!actor) {
        const err = new Error("An authenticated admin is required");
        err.statusCode = 401;
        throw err;
      }
      const saved = writeMonitoringRule(site.id, check.value, { actor });
      await recordActivity({
        admin: actor,
        action: "source_monitoring_rule_saved",
        target: `source:${site.id} ${check.value.sourceType}/${check.value.detectionMethod}`,
        status: "success",
        ip: req.ip,
        userAgent: String(req.headers["user-agent"] || ""),
        requestId: req.id || ""
      }).catch(() => {});
      const rule = rules.resolveMonitoringRule(saved);
      return res.json({
        success: true,
        data: {
          rule,
          capabilities: rules.capabilities(rule),
          note:
            rule.detectionMethod === "listing_title_link"
              ? "Saved. The next check compares the newest listing item."
              : "Saved. The next check records a new fingerprint as the starting point; it is not reported as a change."
        }
      });
    } catch (err) {
      return fail(res, err);
    }
  },

  /** Explain what the rule would decide for a previous / current observation typed by the admin. */
  async preview(req, res) {
    try {
      const check = rules.validateMonitoringRule((req.body && req.body.rule) || {});
      if (!check.ok) {
        const err = new Error("The monitoring rule has problems");
        err.statusCode = 400;
        err.errors = check.errors;
        throw err;
      }
      const rule = check.value;
      const side = (s) => {
        const v = s && typeof s === "object" ? s : {};
        if (rule.detectionMethod === "listing_title_link") return v.title || v.link ? { title: v.title || "", link: v.link || "" } : null;
        const content = v.content != null && String(v.content) !== "" ? String(v.content) : null;
        const contentHash = /^[a-f0-9]{64}$/i.test(String(v.contentHash || "")) ? String(v.contentHash).toLowerCase() : content != null ? rules.sha256(rule.detectionMethod === "page_content_hash" ? rules.normalizeText(content) : content) : null;
        return contentHash ? { contentHash, metadata: v.metadata && typeof v.metadata === "object" ? v.metadata : {} } : null;
      };
      const result = rules.evaluateSourceChange({ method: rule.detectionMethod, previous: side(req.body.previous), current: side(req.body.current) || {} });
      return res.json({ success: true, data: { ...result, capabilities: rules.capabilities(rule), preview: true, networkUsed: false } });
    } catch (err) {
      return fail(res, err);
    }
  }
};
