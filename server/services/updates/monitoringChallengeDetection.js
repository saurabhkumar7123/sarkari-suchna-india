"use strict";

/**
 * Fail-closed detection of login walls and CAPTCHA / bot-challenge pages.
 * Identifies responses that must not be stored as source content.
 * Does not solve CAPTCHA, submit credentials, or bypass access controls.
 */

const STRONG_CHALLENGE_MARKERS = [
  /\/cdn-cgi\/challenge-platform\//i,
  /cf-browser-verification/i,
  /cf-challenge-running/i,
  /id=["']cf-challenge/i,
  /Checking your browser before accessing/i,
  /Attention Required!\s*\|\s*Cloudflare/i,
  /_Incapsula_Resource/i,
  /Incapsula incident ID/i,
  /px-captcha/i,
  /perimeterx\.net\/px/i,
  /\bgokuProps\b/,
  /\bawsWafCookie\b/,
  /__cf_chl_/i
];

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const target = String(name || "").toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === target) {
      const value = headers[key];
      return Array.isArray(value) ? value.join(", ") : String(value || "");
    }
  }
  return "";
}

function visibleText(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function responseSample(data, contentType) {
  const type = String(contentType || "");
  if (Buffer.isBuffer(data)) {
    const head = data.subarray(0, 16).toString("utf8");
    if (head.startsWith("%PDF") || head.startsWith("GIF8") || head.charCodeAt(0) === 0x89) return "";
    if (/^application\/pdf\b/i.test(type) && !head.trim().startsWith("<")) return "";
    if (/^image\//i.test(type) && !/^text|html|json|xml/i.test(type) && !head.trim().startsWith("<")) return "";
    return data.subarray(0, 80000).toString("utf8");
  }
  if (typeof data !== "string") return "";
  if (data.startsWith("%PDF")) return "";
  return data.slice(0, 80000);
}

function looksLikeHtml(sample, contentType) {
  if (/html|xml/i.test(String(contentType || ""))) return true;
  if (/json/i.test(String(contentType || ""))) return false;
  return /^\s*</.test(sample);
}

function headingText(html, tag) {
  const match = String(html || "").match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  if (!match) return "";
  return match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function headingIsLoginWall(raw) {
  const text = String(raw || "").replace(/\s+/g, " ").trim();
  if (!text || text.length > 60) return false;
  return (
    /^(please\s+)?(log[\s-]*in|sign[\s-]*in|login|sign-in)\b/i.test(text) ||
    /^(candidate|user|admin|member)\s+(log[\s-]*in|sign[\s-]*in)\b/i.test(text) ||
    /^authentication required\b/i.test(text)
  );
}

function hasPasswordField(html) {
  return /<input\b[^>]*type\s*=\s*["']?password\b/i.test(String(html || ""));
}

/**
 * @param {{ status?: number, headers?: object, body?: string|Buffer }} response
 * @returns {{ challenged: boolean, indicator: string|null }}
 */
function detectAccessChallenge(response = {}) {
  const headers = response.headers || {};
  const contentType = headerValue(headers, "content-type");
  const mitigated = headerValue(headers, "cf-mitigated");
  if (/challenge|captcha/i.test(mitigated)) {
    return { challenged: true, indicator: "cf-mitigated" };
  }
  const wafAction = headerValue(headers, "x-amzn-waf-action");
  if (/captcha|challenge/i.test(wafAction)) {
    return { challenged: true, indicator: "x-amzn-waf-action" };
  }

  const sample = responseSample(response.body, contentType);
  if (!sample) return { challenged: false, indicator: null };

  const cloudflareContext =
    /cloudflare|cdn-cgi|cf-ray/i.test(sample) ||
    /cloudflare/i.test(headerValue(headers, "server")) ||
    Boolean(headerValue(headers, "cf-ray"));
  if (
    cloudflareContext &&
    /Just a moment\.\.\./i.test(sample) &&
    /cloudflare|cdn-cgi|cf-ray/i.test(`${sample}\n${headerValue(headers, "server")}`)
  ) {
    return { challenged: true, indicator: "cloudflare_interstitial" };
  }

  for (const marker of STRONG_CHALLENGE_MARKERS) {
    if (marker.test(sample)) {
      return { challenged: true, indicator: "challenge_marker" };
    }
  }

  if (looksLikeHtml(sample, contentType)) {
    const captchaWidget = /google\.com\/recaptcha|hcaptcha\.com\/1\/api|g-recaptcha|h-captcha/i.test(sample);
    const visible = visibleText(sample);
    if (captchaWidget && visible.length < 900 && /captcha|not a robot|are you human|verify you are/i.test(visible)) {
      return { challenged: true, indicator: "captcha_interstitial" };
    }
    const title = headingText(sample, "title");
    const h1 = headingText(sample, "h1");
    if (hasPasswordField(sample) && (headingIsLoginWall(title) || headingIsLoginWall(h1)) && visible.length <= 1600) {
      return { challenged: true, indicator: "login_wall" };
    }
  }

  return { challenged: false, indicator: null };
}

module.exports = {
  detectAccessChallenge
};
