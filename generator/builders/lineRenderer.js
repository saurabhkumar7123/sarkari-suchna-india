"use strict";

const { sanitizeUrl, resolveUrl } = require("../../server/utils/escapeHtml");
const { escapeBodyDisplayText } = require("../lib/displayTextNormalize");
const { splitRowDisplayToken } = require("../../server/utils/sectionEditorModel");
const {
  hasMarkdownInlineLinks,
  renderParagraphWithInlineMarkdownLinks
} = require("../lib/inlineMarkdownLinks");
const { hasRichInlineTags, renderRichBodyDisplayHtml } = require("../lib/richInlineText");
const { parseLineBlocks, renderContentListHtml } = require("../lib/listBlocks");
const { parseLinkLineParts, parsePipeLinkLine } = require("../lib/parseLinkLineParts");
const {
  expandImportantLinkRows,
  importantLinkTone,
  importantLinkIcon
} = require("../lib/importantLinksFormat");
const { isUrlLike } = require("../lib/urlLike");

function normalizeSectionKey(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

function isImportantLinksSection(sectionName) {
  const key = normalizeSectionKey(sectionName);
  return key === "importantlinks" || key === "importantlink";
}

function isImportantQuestionsSection(sectionName) {
  const key = normalizeSectionKey(sectionName);
  return key === "importantquestions" || key === "faq" || key === "faqs";
}

function blockHasLinkLines(lines) {
  if (!Array.isArray(lines)) return false;
  return lines.some((line) => {
    const raw = String(line || "").trim();
    const eqIdx = raw.indexOf("=");
    if (eqIdx <= 0) return false;
    return isUrlLike(raw.slice(eqIdx + 1).trim());
  });
}

function renderLinkBox(left, rightHtml) {
  return `
            <div class="link-box">
              <div class="left-text">${left}</div>
              <div class="right-link">
                ${rightHtml}
              </div>
            </div>
          `;
}

function renderLinkBoxAnchor(leftOfEq, href) {
  const { displayLabel, buttonText } = parseLinkLineParts(leftOfEq, { fallbackLabel: "Link" });
  const left = escapeBodyDisplayText(displayLabel, { mode: "title" });
  const button = escapeBodyDisplayText(buttonText, { mode: "title" });
  const safeHref = sanitizeUrl(resolveUrl(href));
  return renderLinkBox(
    left,
    `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${button}</a>`
  );
}

function renderLinkBoxAnchors(displayLabel, actions) {
  const left = escapeBodyDisplayText(displayLabel, { mode: "title" });
  const multi = actions.length > 1;
  const buttonsHtml = actions
    .map((action) => {
      const button = escapeBodyDisplayText(action.buttonText, { mode: "title" });
      const safeHref = sanitizeUrl(resolveUrl(action.href));
      return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${button}</a>`;
    })
    .join("");
  const rightClass = multi ? "right-link link-box-actions" : "right-link";
  const rightInner = multi ? `<div class="link-box-actions__group">${buttonsHtml}</div>` : buttonsHtml;
  return `
            <div class="link-box">
              <div class="left-text">${left}</div>
              <div class="${rightClass}">
                ${rightInner}
              </div>
            </div>
          `;
}

function renderLinkBoxStatus(label, statusText) {
  const left = escapeBodyDisplayText(label, { mode: "title" });
  const status = escapeBodyDisplayText(statusText, { mode: "title" });
  return renderLinkBox(left, `<span class="link-box-status">${status}</span>`);
}

function renderImportantLinkCard(label, href, note) {
  const text = escapeBodyDisplayText(label || "Link", { mode: "title" });
  const tone = importantLinkTone(label);
  const iconClass = importantLinkIcon(tone);
  const noteHtml = note
    ? `<small>${escapeBodyDisplayText(note, { mode: "title" })}</small>`
    : "";
  const inner = `<span class="rd-link__icon"><i class="fa-solid ${iconClass}" aria-hidden="true"></i></span>
              <span class="rd-link__text"><span class="rd-link__label">${text}</span>${noteHtml}</span>`;

  if (!href) {
    return `
            <div class="rd-link rd-link--${tone} rd-link--status">
              ${inner}
            </div>
          `;
  }

  const safeHref = sanitizeUrl(resolveUrl(href));
  return `
            <a class="rd-link rd-link--${tone}" href="${safeHref}" target="_blank" rel="noopener noreferrer">
              ${inner}
              <span class="rd-link__ext"><i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></span>
            </a>
          `;
}

function renderImportantLinkRows(rawLine) {
  const rows = expandImportantLinkRows(rawLine);
  if (!rows || !rows.length) return "";
  return rows.map((row) => renderImportantLinkCard(row.label, row.url)).join("");
}

function wrapImportantLinkCards(html) {
  const source = String(html || "");
  if (!source.includes('class="rd-link')) return source;
  return source.replace(
    /((?:\s*<(?:a|div) class="rd-link[\s\S]*?<\/(?:a|div)>)+)/g,
    (block) => `\n            <div class="rd-links">${block}\n            </div>\n          `
  );
}

function isPlaceholderDateValue(value) {
  const v = String(value || "").trim().toLowerCase();
  if (!v) return false;
  return (
    /will\s+be\s+update(d)?(\s+here)?\s+soon/i.test(v) ||
    /will\s+be\s+updated\s+soon/i.test(v) ||
    /available\s+soon/i.test(v) ||
    /to\s+be\s+announced/i.test(v) ||
    /^tba$/i.test(v) ||
    /^n\/a$/i.test(v) ||
    /not\s+yet\s+(released|announced|available)/i.test(v) ||
    /coming\s+soon/i.test(v)
  );
}

function dateValueClassName(value) {
  return isPlaceholderDateValue(value) ? "date-value date-value--placeholder" : "date-value";
}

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

function parseFlexibleDateToIso(value) {
  const raw = String(value || "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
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
  const raw = String(value || "").replace(/\s+/g, " ").trim();
  const match = raw.match(/(?:₹|rs\.?|inr)\s*([0-9][0-9,]*(?:\.\d+)?)|([0-9][0-9,]*(?:\.\d+)?)\s*\/-/i);
  if (!match) return "";
  return String(match[1] || match[2] || "").replace(/,/g, "");
}

function renderFactValueHtml(value, valueClass) {
  const escaped = escapeBodyDisplayText(value, { mode: "title" });
  const iso = !isPlaceholderDateValue(value) ? parseFlexibleDateToIso(value) : "";
  if (iso) {
    return `<dd class="${valueClass}"><time datetime="${iso}">${escaped}</time></dd>`;
  }
  const money = extractMoneyValue(value);
  if (money) {
    return `<dd class="${valueClass}"><data value="${money}">${escaped}</data></dd>`;
  }
  return `<dd class="${valueClass}">${escaped}</dd>`;
}

function wrapFactLists(html) {
  return String(html || "").replace(
    /(<dl\b[^>]*\bclass="[^"]*\bfact-list\b[^"]*"[^>]*>[\s\S]*?<\/dl>)|((?:\s*<div class="date-row"[\s\S]*?<\/div>)+)/gi,
    (full, existing, rows) => (existing ? existing : `\n            <dl class="fact-list">${rows}\n            </dl>`)
  );
}

/**
 * Render a single content line (paragraph, FAQ, links, key-value rows).
 * @param {string} line
 * @param {{ sectionName?: string }} [options]
 * @returns {string}
 */
function renderOneLine(line, options = {}) {
  const linksSection =
    isImportantLinksSection(options.sectionName) || options.linkStyleColonRows === true;
  const importantLinksUi = isImportantLinksSection(options.sectionName);
  const splitDisplay = splitRowDisplayToken(String(line || "").trim());
  const rawLine = splitDisplay.text.trim();
  const rowAttr = splitDisplay.display ? ` data-rd-row="${splitDisplay.display}"` : "";
  const eqIdx = rawLine.indexOf("=");
  const hasEq = eqIdx > -1;
  const hasColon = rawLine.includes(":");
  const leftOfEq = hasEq ? rawLine.slice(0, eqIdx).trim() : "";
  const rightOfEq = hasEq ? rawLine.slice(eqIdx + 1).trim() : "";
  const eqLooksLikeLink = hasEq && isUrlLike(rightOfEq);
  const isUrlOnlyLine = isUrlLike(rawLine);

  if (rawLine.startsWith("Q:")) {
    return `<div class="faq-item"><h3 class="faq-q">${escapeBodyDisplayText(rawLine, { mode: "title" })}</h3>`;
  }

  if (rawLine.startsWith("A:")) {
    return `<p class="faq-a">${escapeBodyDisplayText(rawLine, { mode: "title" })}</p></div>`;
  }

  if (importantLinksUi && (isUrlOnlyLine || (hasEq && eqLooksLikeLink && (!hasColon || leftOfEq.length > 0)))) {
    const cards = renderImportantLinkRows(rawLine);
    if (cards) return cards;
  }

  if (isUrlOnlyLine) {
    return renderLinkBoxAnchor("", rawLine);
  }

  if (hasEq && eqLooksLikeLink && (!hasColon || leftOfEq.length > 0)) {
    const pipeParsed = parsePipeLinkLine(rawLine);
    if (pipeParsed) {
      return renderLinkBoxAnchors(pipeParsed.displayLabel, pipeParsed.actions);
    }
    return renderLinkBoxAnchor(leftOfEq, rightOfEq);
  }

  const paraMode =
    rawLine.length > 160 && /[.!?]\s/.test(rawLine) ? "sentence" : "title";

  if (hasMarkdownInlineLinks(rawLine)) {
    return `<p>${renderParagraphWithInlineMarkdownLinks(rawLine, { mode: paraMode })}</p>`;
  }

  if (hasColon && !rawLine.startsWith("Q:") && !rawLine.startsWith("A:")) {
    const parts = rawLine.split(":");
    const label = parts[0].trim();
    const value = parts.slice(1).join(":").trim();

    if (linksSection && label && value) {
      if (importantLinksUi) return renderImportantLinkCard(label, "", value);
      return renderLinkBoxStatus(label, value);
    }

    const valueClass = dateValueClassName(value);
    return `
            <div class="date-row"${rowAttr}>
              <dt class="date-label">${escapeBodyDisplayText(label, { mode: "title" })} :</dt>
              ${renderFactValueHtml(value, valueClass)}
            </div>
          `;
  }

  if (hasRichInlineTags(rawLine)) {
    return `<p${rowAttr}>${renderRichBodyDisplayHtml(rawLine, { mode: paraMode })}</p>`;
  }

  return `<p${rowAttr}>${escapeBodyDisplayText(rawLine, { mode: paraMode })}</p>`;
}

/**
 * Render section lines as HTML (paragraphs, lists, FAQ, links, key-value rows).
 * @param {string[]} lines — non-empty trimmed lines
 * @param {{ sectionName?: string }} [options]
 * @returns {string}
 */
function renderLinesToHtml(lines, options = {}) {
  if (!Array.isArray(lines) || !lines.length) {
    return "";
  }

  const lineOptions = {
    ...options,
    linkStyleColonRows:
      isImportantLinksSection(options.sectionName) || blockHasLinkLines(lines)
  };

  const blocks = parseLineBlocks(lines);
  const html = blocks
    .map((block) => {
      if (block.type === "list") {
        return renderContentListHtml(block.items, { ...lineOptions, ordered: block.ordered });
      }
      return renderOneLine(block.line, lineOptions);
    })
    .join("");

  const withFacts = wrapFactLists(html);
  return isImportantLinksSection(options.sectionName) ? wrapImportantLinkCards(withFacts) : withFacts;
}

module.exports = {
  renderLinesToHtml,
  renderOneLine,
  isUrlLike,
  isImportantLinksSection,
  isImportantQuestionsSection,
  blockHasLinkLines,
  isPlaceholderDateValue,
  dateValueClassName
};
