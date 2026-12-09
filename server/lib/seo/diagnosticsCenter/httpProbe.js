"use strict";

const http = require("http");
const https = require("https");

const DEFAULT_TIMEOUT_MS = 4000;
const USER_AGENT = "SarkariSuchnaSeoDiagnostics/1.0";

function probeOnce(targetUrl, timeoutMs) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      resolve({ measured: false, error: "Invalid URL" });
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      resolve({ measured: false, error: "Only http and https URLs are probed" });
      return;
    }
    const lib = parsed.protocol === "https:" ? https : http;
    const req = lib.request(
      {
        method: "GET",
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname || "/"}${parsed.search || ""}`,
        timeout: timeoutMs,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml"
        }
      },
      (res) => {
        res.resume();
        resolve({
          measured: true,
          status: Number(res.statusCode) || 0,
          location: res.headers.location ? String(res.headers.location) : "",
          https: parsed.protocol === "https:"
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ measured: false, error: "Timed out" });
    });
    req.on("error", (err) => {
      resolve({ measured: false, error: err && err.message ? err.message : "Request failed" });
    });
    req.end();
  });
}

/**
 * Read-only GET. Does not follow redirects, so a Location header is reported
 * instead of being chased across hosts.
 */
async function probeUrl(targetUrl, options = {}) {
  const timeoutMs = Math.min(8000, Math.max(1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const allowedHost = String(options.allowedHost || "")
    .trim()
    .toLowerCase();
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return { measured: false, error: "Invalid URL" };
  }
  if (allowedHost && parsed.hostname.toLowerCase() !== allowedHost) {
    return { measured: false, error: "Probe skipped because the host is outside this site" };
  }
  return probeOnce(parsed.toString(), timeoutMs);
}

async function probeUrls(urls, options = {}) {
  const list = Array.isArray(urls) ? urls : [];
  const limit = Math.min(12, Math.max(0, Number(options.limit) || 12));
  const concurrency = Math.min(2, Math.max(1, Number(options.concurrency) || 2));
  const selected = list.slice(0, limit);
  const results = new Array(selected.length);
  let cursor = 0;

  async function worker() {
    while (cursor < selected.length) {
      const index = cursor;
      cursor += 1;
      results[index] = {
        url: selected[index],
        ...(await probeUrl(selected[index], options))
      };
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(concurrency, selected.length); i += 1) workers.push(worker());
  await Promise.all(workers);
  return results;
}

module.exports = {
  probeUrl,
  probeUrls,
  DEFAULT_TIMEOUT_MS
};
