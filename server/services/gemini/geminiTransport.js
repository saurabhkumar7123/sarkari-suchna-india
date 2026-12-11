"use strict";

/**
 * Gemini generateContent transport.
 * A call without an API key throws before any socket is opened.
 * Callers must already have checked the API switch.
 */

const https = require("https");

const HOST = "generativelanguage.googleapis.com";

function refuse(message, code) {
  const err = new Error(message);
  err.statusCode = 409;
  err.code = code || "gemini_network_locked";
  err.network = false;
  return err;
}

/**
 * Gemini HTTP 429 stays a rate limit. Callers must not retry it by sending another file.
 * Other failures stay a single-request error.
 */
function errorFromHttpStatus(statusCode, message, retryAfter) {
  const status = Number(statusCode);
  const err = new Error(
    status === 429
      ? "Gemini rate-limited this request (429). Wait, then send this same file again. No other file was sent."
      : String(message || `Gemini returned HTTP ${statusCode}.`).slice(0, 300)
  );
  err.statusCode = status === 429 ? 429 : status === 400 || status === 401 || status === 403 ? 400 : 502;
  err.code = status === 429 ? "gemini_rate_limited" : "gemini_api_http";
  err.network = true;
  if (status === 429 && retryAfter) err.retryAfter = String(retryAfter).slice(0, 40);
  return err;
}

function extractReply(json) {
  const parts = json && json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts;
  if (!Array.isArray(parts)) return "";
  return parts.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("\n").trim();
}

function requestGemini(options) {
  const model = String(options.model || "").trim();
  const timeoutMs = Number(options.timeoutMs) || 60000;
  const body = JSON.stringify({
    contents: [{ role: "user", parts: Array.isArray(options.parts) ? options.parts : [] }],
    generationConfig: options.generationConfig && typeof options.generationConfig === "object" ? options.generationConfig : {}
  });
  const pathName = `/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(options.apiKey)}`;

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: HOST,
      path: pathName,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body)
      },
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let json = {};
        try { json = JSON.parse(raw); } catch { json = {}; }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ text: extractReply(json), network: true, statusCode: res.statusCode });
          return;
        }
        const message = (json.error && json.error.message) || `Gemini returned HTTP ${res.statusCode}.`;
        reject(errorFromHttpStatus(res.statusCode, message, res.headers && res.headers["retry-after"]));
      });
    });

    req.on("timeout", () => {
      req.destroy();
      const err = new Error("Gemini request timed out.");
      err.statusCode = 504;
      err.code = "gemini_timeout";
      err.network = true;
      reject(err);
    });

    req.on("error", (error) => {
      const err = new Error(error && error.message ? String(error.message).slice(0, 300) : "Gemini request failed.");
      err.statusCode = 502;
      err.code = "gemini_transport_error";
      err.network = true;
      reject(err);
    });

    req.write(body);
    req.end();
  });
}

function sendGeminiRequest(options) {
  if (!options || typeof options !== "object" || !options.apiKey || !options.model) {
    throw refuse("Gemini request was not sent. A saved key and a model are required.");
  }
  return requestGemini(options);
}

module.exports = { sendGeminiRequest, errorFromHttpStatus };
