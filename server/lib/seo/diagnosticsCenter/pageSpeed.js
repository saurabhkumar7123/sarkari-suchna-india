"use strict";

const https = require("https");

function requestJson(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = null;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const message = parsed && parsed.error && parsed.error.message ? parsed.error.message : `PageSpeed HTTP ${res.statusCode}`;
          reject(new Error(message));
          return;
        }
        resolve(parsed);
      });
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("PageSpeed request timed out"));
    });
    req.on("error", reject);
  });
}

function fieldPercentile(metrics, name) {
  const metric = metrics && metrics[name];
  if (!metric || metric.percentile == null || Number.isNaN(Number(metric.percentile))) return null;
  return Number(metric.percentile);
}

/**
 * Field Core Web Vitals only. Lab scores are not copied into the health score.
 */
async function collectPageSpeedSamples(targets, options = {}) {
  const key = String(options.apiKey || process.env.PAGESPEED_API_KEY || "").trim();
  if (!key) {
    return {
      measured: false,
      reason: "PAGESPEED_API_KEY is not configured, so Core Web Vitals were not requested.",
      samples: []
    };
  }
  const list = (Array.isArray(targets) ? targets : []).slice(0, 3);
  if (!list.length) {
    return { measured: false, reason: "No public URLs were available to send to PageSpeed.", samples: [] };
  }
  const fetchJson = options.requestJson || requestJson;
  const samples = [];
  for (const target of list) {
    const endpoint = new URL("https://www.googleapis.com/pagespeedonline/v5/runPagespeed");
    endpoint.searchParams.set("url", target.url);
    endpoint.searchParams.set("strategy", "mobile");
    endpoint.searchParams.set("category", "performance");
    endpoint.searchParams.set("key", key);
    try {
      const data = await fetchJson(endpoint.toString());
      const metrics = data && data.loadingExperience && data.loadingExperience.metrics;
      const lcpMs = fieldPercentile(metrics, "LARGEST_CONTENTFUL_PAINT_MS");
      const inpMs = fieldPercentile(metrics, "INTERACTION_TO_NEXT_PAINT");
      const clsRaw = fieldPercentile(metrics, "CUMULATIVE_LAYOUT_SHIFT_SCORE");
      const cls = clsRaw == null ? null : Math.round(clsRaw) / 100;
      samples.push({
        measured: lcpMs != null || inpMs != null || cls != null,
        slug: target.slug,
        url: target.url,
        field: { lcpMs, inpMs, cls },
        error: lcpMs == null && inpMs == null && cls == null ? "PageSpeed returned no field metrics for this URL." : null
      });
    } catch (err) {
      samples.push({
        measured: false,
        slug: target.slug,
        url: target.url,
        field: null,
        error: err && err.message ? err.message : "PageSpeed request failed"
      });
    }
  }
  return { measured: samples.some((sample) => sample.measured), reason: null, samples };
}

module.exports = {
  collectPageSpeedSamples
};
