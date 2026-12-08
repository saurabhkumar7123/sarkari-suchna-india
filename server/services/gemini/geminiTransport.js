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
        const err = new Error(String(message).slice(0, 300));
        err.statusCode = res.statusCode === 400 || res.statusCode === 401 || res.statusCode === 403 ? 400 : 502;
        err.code = "gemini_api_http";
        err.network = true;
        reject(err);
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

module.exports = { sendGeminiRequest };
