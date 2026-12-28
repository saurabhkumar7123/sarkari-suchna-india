"use strict";

const { escapeBodyDisplayText } = require("./displayTextNormalize");
const { hasMarkdownInlineLinks, renderParagraphWithInlineMarkdownLinks } = require("./inlineMarkdownLinks");
const { splitRowDisplayToken } = require("../../server/utils/sectionEditorModel");

const LIST_OPEN_RE = /^\[list\]\s*$/i;
const LIST_CLOSE_RE = /^\[\/list\]\s*$/i;
const BULLET_PREFIX_RE = /^[-*•]\s+(.+)$/;
const ORDERED_ITEM_RE = /^(\d{1,3})[.)]\s+(.+)$/;

/**
 * Explicit [list] items numbered 1., 2., 3. … in order → ordered list items (numbers removed).
 * @param {string[]} items
 * @returns {string[] | null}
 */
function orderedListItems(items) {
  if (!Array.isArray(items) || !items.length) return null;
  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    const m = String(items[i] || "").trim().match(ORDERED_ITEM_RE);
    if (!m || Number(m[1]) !== i + 1) return null;
    out.push(m[2].trim());
  }
  return out;
}

/**
 * @param {string} line
 * @returns {string | null} Item body when line is a safe bullet prefix line.
 */
function parseBulletLineContent(line) {
  const raw = String(line || "").trim();
  const m = raw.match(BULLET_PREFIX_RE);
  if (!m) return null;
  const content = String(m[1] || "").trim();
  return content || null;
}

/**
 * Auto-group only when every line is a bullet line and none contain ':' (date-row risk).
 * @param {string[]} lines
 */
function canAutoGroupBulletLines(lines) {
  if (!Array.isArray(lines) || lines.length < 2) return false;
  return lines.every((line) => {
    const raw = String(line || "").trim();
    if (!parseBulletLineContent(raw)) return false;
    if (raw.includes(":")) return false;
    return true;
  });
}

/**
 * Split section lines into render blocks (explicit [list] or safe auto bullet runs).
 * @param {string[]} lines
 * @returns {Array<{ type: "list", items: string[] } | { type: "line", line: string }>}
 */
function parseLineBlocks(lines) {
  const blocks = [];
  const src = Array.isArray(lines) ? lines : [];
  let i = 0;

  while (i < src.length) {
    const raw = String(src[i] || "").trim();

    if (LIST_OPEN_RE.test(raw)) {
      i += 1;
      const items = [];
      while (i < src.length && !LIST_CLOSE_RE.test(String(src[i] || "").trim())) {
        const itemLine = String(src[i] || "").trim();
        if (itemLine) items.push(itemLine);
        i += 1;
      }
      if (i < src.length && LIST_CLOSE_RE.test(String(src[i] || "").trim())) {
        i += 1;
      }
      if (items.length) {
        const ordered = orderedListItems(items);
        blocks.push(ordered ? { type: "list", items: ordered, ordered: true } : { type: "list", items });
      }
      continue;
    }

    const bulletContent = parseBulletLineContent(raw);
    if (bulletContent && !raw.includes(":")) {
      const group = [raw];
      let j = i + 1;
      while (j < src.length) {
        const nextRaw = String(src[j] || "").trim();
        const nextBullet = parseBulletLineContent(nextRaw);
        if (!nextBullet || nextRaw.includes(":")) break;
        group.push(nextRaw);
        j += 1;
      }
      if (canAutoGroupBulletLines(group)) {
        blocks.push({
          type: "list",
          items: group.map((line) => parseBulletLineContent(line))
        });
        i = j;
        continue;
      }
    }

    if (ORDERED_ITEM_RE.test(raw)) {
      const group = [raw];
      let j = i + 1;
      while (j < src.length) {
        const nextRaw = String(src[j] || "").trim();
        if (!ORDERED_ITEM_RE.test(nextRaw)) break;
        group.push(nextRaw);
        j += 1;
      }
      const ordered = orderedListItems(group);
      if (ordered && ordered.length >= 2) {
        blocks.push({ type: "list", items: ordered, ordered: true });
        i = j;
        continue;
      }
    }

    blocks.push({ type: "line", line: src[i] });
    i += 1;
  }

  return blocks;
}

/**
 * @param {string[]} items
 * @param {{ mode?: "title"|"sentence", sectionName?: string, ordered?: boolean }} [options]
 * @returns {string}
 */
function renderContentListHtml(items, options = {}) {
  if (!Array.isArray(items) || !items.length) return "";

  const mode =
    options.mode ||
    (items.some((t) => String(t).length > 160) ? "sentence" : "title");

  const lis = items
    .map((item) => {
      const split = splitRowDisplayToken(String(item || "").trim());
      const text = split.text.trim();
      if (!text) return "";
      const inner = hasMarkdownInlineLinks(text)
        ? renderParagraphWithInlineMarkdownLinks(text, { mode })
        : escapeBodyDisplayText(text, { mode });
      const rowAttr = split.display ? ` data-rd-row="${split.display}"` : "";
      return `<li${rowAttr}>${inner}</li>`;
    })
    .filter(Boolean)
    .join("");

  if (!lis) return "";
  if (options.ordered) return `<ol class="content-list content-list--ordered">${lis}</ol>`;
  return `<ul class="content-list">${lis}</ul>`;
}

/**
 * True when cell text contains an explicit `[list]` line (not inline mentions).
 * @param {string} cell
 * @returns {boolean}
 */
function cellHasExplicitListBlock(cell) {
  const lines = String(cell ?? "").replace(/\r\n/g, "\n").split("\n");
  return lines.some((line) => LIST_OPEN_RE.test(String(line).trim()));
}

/**
 * Render table cell blocks: plain lines via escapeBodyDisplayText, lists via renderContentListHtml.
 * @param {string} cell
 * @param {{ mode?: "title"|"sentence" }} [options]
 * @returns {string}
 */
function renderCellBlocksToHtml(cell, options = {}) {
  const mode = options.mode || "title";
  const lines = String(cell ?? "").replace(/\r\n/g, "\n").split("\n");
  const blocks = parseLineBlocks(lines);

  const parts = blocks
    .map((block) => {
      if (block.type === "list") {
        return renderContentListHtml(block.items, { mode, ordered: block.ordered });
      }
      const lineText = String(block.line ?? "").trim();
      if (!lineText) return "";
      return escapeBodyDisplayText(block.line, { mode });
    })
    .filter(Boolean);

  return parts.join("<br>");
}

module.exports = {
  LIST_OPEN_RE,
  LIST_CLOSE_RE,
  BULLET_PREFIX_RE,
  parseBulletLineContent,
  canAutoGroupBulletLines,
  orderedListItems,
  parseLineBlocks,
  renderContentListHtml,
  cellHasExplicitListBlock,
  renderCellBlocksToHtml
};
