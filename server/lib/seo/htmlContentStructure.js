"use strict";

const MONTH_INDEX = Object.freeze({
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12
});

const DATE_LABEL_RE = /<(span|dt)\b([^>]*\bclass="[^"]*\bdate-label\b[^"]*"[^>]*)>([\s\S]*?)<\/\1>/i;
const DATE_VALUE_RE =
  /<(span|dd|time|data)\b([^>]*\bclass="[^"]*\bdate-value\b[^"]*"[^>]*)>([\s\S]*?)<\/\1>/i;

function cleanText(value) {
  return String(value || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function isDummyPlaceholder(value) {
  const text = cleanText(value).toLowerCase();
  return !text || text === "-" || text === "—" || text === "–" || text === "n/a" || text === "na" || text === "nil";
}

function parseFlexibleDateToIso(value) {
  const raw = cleanText(value);
  if (!raw) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const named = raw.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (named && MONTH_INDEX[named[2].toLowerCase()]) {
    const dd = Number(named[1]);
    const mm = MONTH_INDEX[named[2].toLowerCase()];
    const yyyy = Number(named[3]);
    const dn = new Date(Date.UTC(yyyy, mm - 1, dd));
    return dn.getUTCDate() === dd && dn.getUTCMonth() === mm - 1 ? dn.toISOString().slice(0, 10) : "";
  }
  const dotted = raw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (!dotted) return "";
  const dd = Number(dotted[1]);
  const mm = Number(dotted[2]);
  const yyyy = Number(dotted[3]);
  const dn = new Date(Date.UTC(yyyy, mm - 1, dd));
  return dn.getUTCDate() === dd && dn.getUTCMonth() === mm - 1 ? dn.toISOString().slice(0, 10) : "";
}

function extractMoneyValue(value) {
  const raw = cleanText(value);
  const match = raw.match(/(?:₹|rs\.?|inr)\s*([0-9][0-9,]*(?:\.\d+)?)|([0-9][0-9,]*(?:\.\d+)?)\s*\/-/i);
  if (!match) return "";
  return String(match[1] || match[2] || "").replace(/,/g, "");
}

function readRobotsContent(html) {
  const match =
    String(html || "").match(/<meta\b[^>]*\bname=["']robots["'][^>]*\bcontent=["']([^"']*)["'][^>]*>/i) ||
    String(html || "").match(/<meta\b[^>]*\bcontent=["']([^"']*)["'][^>]*\bname=["']robots["'][^>]*>/i);
  return match ? String(match[1] || "").trim() : "";
}

function ensurePublicRobotsMeta(html) {
  const source = String(html || "");
  const existing = readRobotsContent(source);
  if (existing) return source;
  if (!/<\/head>/i.test(source)) return source;
  return source.replace(/<\/head>/i, '  <meta name="robots" content="index, follow">\n</head>');
}

function pageHasHindiContent(html) {
  const source = String(html || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<aside\b[^>]*\buniversal-note\b[^>]*>[\s\S]*?<\/aside>/gi, " ")
    .replace(/<header\b[^>]*\bmain-header\b[^>]*>[\s\S]*?<\/header>/gi, " ")
    .replace(/<footer\b[\s\S]*?<\/footer>/gi, " ");
  const hindi = (source.match(/[\u0900-\u097F]/g) || []).length;
  const latin = (source.match(/[A-Za-z]/g) || []).length;
  return hindi >= 40 && hindi >= latin * 0.2;
}

function applyDocumentLanguage(html) {
  const source = String(html || "");
  if (!/<html\b/i.test(source)) return source;
  const lang = pageHasHindiContent(source) ? "hi" : "en";
  if (/<html\b[^>]*\blang\s*=/i.test(source)) {
    return source.replace(/<html\b([^>]*?)\blang\s*=\s*(["']).*?\2/i, `<html$1lang="${lang}"`);
  }
  return source.replace(/<html\b/i, `<html lang="${lang}"`);
}

function findMatchingClose(html, openIndex, tagName) {
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, "ig");
  const closeRe = new RegExp(`</${tagName}\\s*>`, "ig");
  let depth = 0;
  let cursor = openIndex;
  while (cursor < html.length) {
    openRe.lastIndex = cursor;
    closeRe.lastIndex = cursor;
    const nextOpen = openRe.exec(html);
    const nextClose = closeRe.exec(html);
    if (!nextClose) return -1;
    if (nextOpen && nextOpen.index < nextClose.index) {
      depth += 1;
      cursor = nextOpen.index + nextOpen[0].length;
      continue;
    }
    depth -= 1;
    if (depth === 0) return nextClose.index;
    cursor = nextClose.index + nextClose[0].length;
  }
  return -1;
}

function classListHasToken(attrs, token) {
  const match = String(attrs || "").match(/\bclass\s*=\s*(["'])(.*?)\1/i);
  if (!match) return false;
  return match[2].split(/\s+/).includes(token);
}

function renameElementsByClass(html, classToken, fromTag, toTag) {
  const source = String(html || "");
  const openRe = new RegExp(`<${fromTag}\\b([^>]*)>`, "ig");
  let out = "";
  let last = 0;
  let match;
  while ((match = openRe.exec(source)) !== null) {
    if (!classListHasToken(match[1], classToken)) continue;
    const closeIndex = findMatchingClose(source, match.index, fromTag);
    if (closeIndex < 0) continue;
    const closeLen = source.slice(closeIndex).match(new RegExp(`^</${fromTag}\\s*>`, "i"));
    const end = closeIndex + (closeLen ? closeLen[0].length : `</${fromTag}>`.length);
    out += source.slice(last, match.index);
    out += `<${toTag}${match[1]}>`;
    out += source.slice(match.index + match[0].length, closeIndex);
    out += `</${toTag}>`;
    last = end;
    openRe.lastIndex = end;
  }
  return out + source.slice(last);
}

function renderSemanticFactValue(innerHtml, classAttr) {
  const text = cleanText(innerHtml);
  const className = /\bclass="/i.test(classAttr)
    ? classAttr
    : `${classAttr} class="date-value"`.trim();
  if (/<time\b/i.test(innerHtml) || /<data\b/i.test(innerHtml)) {
    return `<dd${className}>${innerHtml}</dd>`;
  }
  const iso = parseFlexibleDateToIso(text);
  if (iso) {
    return `<dd${className}><time datetime="${iso}">${innerHtml}</time></dd>`;
  }
  const money = extractMoneyValue(text);
  if (money) {
    return `<dd${className}><data value="${money}">${innerHtml}</data></dd>`;
  }
  return `<dd${className}>${innerHtml}</dd>`;
}

function upgradeDateRow(rowHtml) {
  const labelMatch = rowHtml.match(DATE_LABEL_RE);
  const valueMatch = rowHtml.match(DATE_VALUE_RE);
  if (!labelMatch || !valueMatch) return rowHtml;
  let next = rowHtml;
  if (labelMatch[1].toLowerCase() !== "dt") {
    next = next.replace(labelMatch[0], `<dt${labelMatch[2]}>${labelMatch[3]}</dt>`);
  }
  if (valueMatch[1].toLowerCase() !== "dd") {
    const classAttr = valueMatch[2] || "";
    next = next.replace(valueMatch[0], renderSemanticFactValue(valueMatch[3], classAttr));
  } else if (!/<time\b|<data\b/i.test(valueMatch[3])) {
    next = next.replace(valueMatch[0], renderSemanticFactValue(valueMatch[3], valueMatch[2] || ""));
  }
  return next;
}

function wrapFactLists(html) {
  return String(html || "").replace(
    /(<dl\b[^>]*\bclass="[^"]*\bfact-list\b[^"]*"[^>]*>[\s\S]*?<\/dl>)|((?:\s*<div class="date-row"[\s\S]*?<\/div>)+)/gi,
    (full, existing, rows) => {
      if (existing) return existing;
      return `\n            <dl class="fact-list">${rows}\n            </dl>`;
    }
  );
}

function upgradeDateAndFeeMarkup(html) {
  let out = String(html || "").replace(/<div class="date-row"[\s\S]*?<\/div>/gi, (row) => upgradeDateRow(row));
  out = wrapFactLists(out);
  out = out.replace(
    /(<span class="meta-label">[^<]*Post Date<\/span>\s*<span class="meta-value">)([\s\S]*?)(<\/span>)/i,
    (full, start, value, end) => {
      if (/<time\b/i.test(value)) return full;
      const datePart = cleanText(value).split("|")[0].trim();
      const iso = parseFlexibleDateToIso(datePart);
      if (!iso) return full;
      const wrapped = String(value).replace(datePart, `<time datetime="${iso}">${datePart}</time>`);
      return `${start}${wrapped}${end}`;
    }
  );
  return out;
}

function upgradeFaqHeadings(html) {
  return String(html || "").replace(
    /<p(\b[^>]*\bclass="[^"]*\bfaq-q\b[^"]*"[^>]*)>([\s\S]*?)<\/p>/gi,
    "<h3$1>$2</h3>"
  );
}

function upgradeTableMarkup(html) {
  return String(html || "").replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (tableHtml) => {
    if (/<thead[\s>]/i.test(tableHtml) && /<tbody[\s>]/i.test(tableHtml)) return tableHtml;
    const open = tableHtml.match(/^<table\b[^>]*>/i);
    if (!open) return tableHtml;
    let inner = tableHtml.slice(open[0].length).replace(/<\/table>\s*$/i, "");
    inner = inner.replace(/<\/?(?:thead|tbody|tfoot)\b[^>]*>/gi, "");
    const rows = inner.match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
    if (!rows.length) return tableHtml;
    const head = rows[0];
    const body = rows.slice(1).join("");
    return `${open[0]}<thead>${head}</thead><tbody>${body}</tbody></table>`;
  });
}

function removeEmptyHrefAnchors(html) {
  return String(html || "").replace(/<a\b([^>]*?)>([\s\S]*?)<\/a>/gi, (full, attrs, inner) => {
    const hrefMatch = String(attrs || "").match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    if (!hrefMatch) return full;
    if (String(hrefMatch[2] || "").trim() !== "") return full;
    const text = cleanText(inner);
    if (!text) return "";
    const cleanedAttrs = String(attrs || "")
      .replace(/\bhref\s*=\s*(["']).*?\1/i, "")
      .replace(/\s+/g, " ")
      .trim();
    return cleanedAttrs ? `<span ${cleanedAttrs}>${inner}</span>` : `<span>${inner}</span>`;
  });
}

function stripDummyAdvertisementMarkup(html) {
  let out = String(html || "");
  out = out.replace(
    /<div class="advt-box"(?![^>]*\badvt-box--posts\b)[^>]*>[\s\S]*?<\/div>/gi,
    (block) => {
      const valueMatch = block.match(/<span class="advt-value"[^>]*>([\s\S]*?)<\/span>/i);
      return valueMatch && isDummyPlaceholder(valueMatch[1]) ? "" : block;
    }
  );
  out = out.replace(/<div class="advt-box advt-box--posts"[^>]*>[\s\S]*?<\/div>/gi, (block) => {
    const valueMatch = block.match(/<span class="advt-value[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    return valueMatch && isDummyPlaceholder(valueMatch[1]) ? "" : block;
  });
  out = out.replace(/<div class="advt-summary-row">\s*<\/div>/gi, "");
  out = out.replace(
    /(<span class="highlight-banner-top-advt-value">)([\s\S]*?)(<\/span>)/gi,
    (full, start, value, end) => (isDummyPlaceholder(value) ? `${start}${end}` : full)
  );
  return out;
}

function ensureAccordionContentPresent(html) {
  let out = String(html || "");
  out = out.replace(/(<(?:div|section)\b[^>]*\bclass="[^"]*\bcard-content\b[^"]*"[^>]*)\s+hidden\b/gi, "$1");
  out = renameElementsByClass(out, "card-header", "div", "header");
  out = renameElementsByClass(out, "card", "div", "section");
  return out;
}

function applyHtmlContentStructure(html, opts = {}) {
  let out = String(html || "");
  if (!out) return out;

  if (/page-vacancy|job-container|class="job-title"/i.test(out)) {
    out = upgradeDateAndFeeMarkup(out);
    out = upgradeTableMarkup(out);
    out = upgradeFaqHeadings(out);
    out = stripDummyAdvertisementMarkup(out);
    out = ensureAccordionContentPresent(out);
  }

  out = removeEmptyHrefAnchors(out);
  out = applyDocumentLanguage(out);

  if (opts.skipRobots !== true) {
    out = ensurePublicRobotsMeta(out);
  }
  return out;
}

module.exports = {
  applyHtmlContentStructure,
  ensurePublicRobotsMeta,
  applyDocumentLanguage,
  parseFlexibleDateToIso,
  isDummyPlaceholder
};
