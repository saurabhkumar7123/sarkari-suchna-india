"use strict";

/**
 * OpenAI chat-completions client (fetch-based, no SDK) — DORMANT.
 *
 * Paid AI is hard-locked for the current product (PAID_AI_HARD_LOCKED in
 * documentIntelligence/aiProvider). While locked, every entry point reports
 * "not configured" and no request is ever sent, even if OPENAI_API_KEY is set.
 * Document intelligence uses the free/local provider (aiProvider) instead.
 */

const logger = require("../utils/logger");
const { PAID_AI_HARD_LOCKED } = require("../lib/recruitment/documentIntelligence/aiProvider");

const OPENAI_CHAT_URL = "https://api.openai.com/v1/chat/completions";
const DEFAULT_TIMEOUT_MS = 120000;
const PAID_AI_LOCKED_ERROR = "paid_ai_locked";

function isOpenAiConfigured() {
  if (PAID_AI_HARD_LOCKED) return false;
  return Boolean(process.env.OPENAI_API_KEY);
}

function resolveModel(model) {
  return model || process.env.OPENAI_MODEL || "gpt-4o-mini";
}

/**
 * @param {{ messages: Array<{role:string, content:string}>, temperature?: number, model?: string, responseFormat?: object, timeoutMs?: number, maxTokens?: number }} input
 * @returns {Promise<{ ok: boolean, content: string|null, model: string, usage: object|null, status?: number, error?: string }>}
 */
async function createChatCompletion(input = {}) {
  const model = resolveModel(input.model);
  if (PAID_AI_HARD_LOCKED) return { ok: false, content: null, model, usage: null, error: PAID_AI_LOCKED_ERROR };
  const key = process.env.OPENAI_API_KEY;
  if (!key) return { ok: false, content: null, model, usage: null, error: "openai_not_configured" };

  const body = {
    model,
    temperature: typeof input.temperature === "number" ? input.temperature : 0.2,
    messages: input.messages || []
  };
  if (input.responseFormat) body.response_format = input.responseFormat;
  if (input.maxTokens) body.max_tokens = input.maxTokens;

  let res;
  try {
    res = await fetch(OPENAI_CHAT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(input.timeoutMs || DEFAULT_TIMEOUT_MS)
    });
  } catch (err) {
    logger.warn("openAiChat: request failed", { message: err && err.message });
    return { ok: false, content: null, model, usage: null, error: "request_failed" };
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    logger.warn("openAiChat: OpenAI HTTP error", { status: res.status, body: errText.slice(0, 500) });
    return { ok: false, content: null, model, usage: null, status: res.status, error: "http_error" };
  }

  const data = await res.json().catch(() => null);
  const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (typeof content !== "string" || !content.trim()) {
    return { ok: false, content: null, model, usage: (data && data.usage) || null, error: "empty_content" };
  }
  return { ok: true, content: content.trim(), model: (data && data.model) || model, usage: (data && data.usage) || null };
}

/**
 * Structured JSON call: response_format json_schema (strict), temperature 0.
 * @param {{ name: string, schema: object, system: string, user: string, model?: string, timeoutMs?: number }} input
 * @returns {Promise<{ ok: boolean, data: object|null, model: string, usage: object|null, error?: string, httpStatus?: number }>}
 */
async function requestStructuredJson(input) {
  const out = await createChatCompletion({
    model: input.model,
    temperature: 0,
    timeoutMs: input.timeoutMs,
    messages: [
      { role: "system", content: input.system },
      { role: "user", content: input.user }
    ],
    responseFormat: {
      type: "json_schema",
      json_schema: { name: input.name, strict: true, schema: input.schema }
    }
  });
  if (!out.ok) return { ok: false, data: null, model: out.model, usage: out.usage, error: out.error, httpStatus: out.status };
  try {
    return { ok: true, data: JSON.parse(out.content), model: out.model, usage: out.usage };
  } catch {
    return { ok: false, data: null, model: out.model, usage: out.usage, error: "invalid_json" };
  }
}

module.exports = {
  OPENAI_CHAT_URL,
  PAID_AI_LOCKED_ERROR,
  isOpenAiConfigured,
  resolveModel,
  createChatCompletion,
  requestStructuredJson
};
