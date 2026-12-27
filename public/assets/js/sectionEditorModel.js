/**
 * Browser mirror of server/utils/sectionEditorModel.js — keep in sync.
 */
(function (global) {
  "use strict";

const CONTENT_TYPES = Object.freeze({
  PARAGRAPH: "paragraph",
  DATES: "dates",
  LINKS: "links",
  FAQ: "faq",
  LIST: "list",
  PARAGRAPH_LIST: "paragraph_list",
  TABLE: "table",
  BLOCKS: "blocks",
  MIXED: "mixed"
});

const SECTION_HEADER_RE = /\[\s*section\s*:\s*(.*?)\]([\s\S]*?)(?=\n\[\s*section\s*:|$)/gi;

/** Explicit list block lines — same rules as generator/lib/listBlocks.js. */
const LIST_OPEN_RE = /^\[list\]$/i;
const LIST_CLOSE_RE = /^\[\/list\]$/i;
const ORDERED_ITEM_RE = /^(\d{1,3})[.)]\s+(.+)$/;
/** Quoted CSV row ("a","b, c") — same rule as generator/lib/csvGridParser.js. */
const FULLY_QUOTED_ROW_RE = /^\s*"(?:[^"]|"")*"(?:\s*,\s*"(?:[^"]|"")*")*\s*$/;

const ALLOWED_RICH_COLORS = ["red", "green", "blue", "orange", "purple", "gray", "yellow"];

/** Dates/Fee section display. Absent on old sections — those keep title/row keyword fallback. */
const DISPLAY_SUBTYPES = Object.freeze([
  "important_dates",
  "application_fee",
  "age_limit",
  "normal_rows",
  "custom_rows"
]);

/** Per-row display. Empty means the section subtype default (or legacy keywords when no subtype). */
const ROW_DISPLAYS = Object.freeze([
  "min_age_card",
  "max_age_card",
  "last_date_alert",
  "start_date",
  "notification_highlight",
  "normal_row",
  "payment_mode",
  "age_note",
  "exam_date"
]);

function normalizeDisplaySubtype(value) {
  const token = String(value || "").trim().toLowerCase();
  return DISPLAY_SUBTYPES.includes(token) ? token : "";
}

function normalizeRowDisplay(value) {
  const token = String(value || "").trim().toLowerCase();
  return ROW_DISPLAYS.includes(token) ? token : "";
}

/** Public vacancy page accordion state. Empty means the page default for that section. */
function normalizePageState(value) {
  const token = String(value || "").trim().toLowerCase();
  if (token === "open" || token === "expanded") return "open";
  if (token === "collapsed" || token === "closed" || token === "close") return "collapsed";
  return "";
}

/**
 * Pull known `| display:token`, `| open` / `| collapsed`, and trailing `| table`
 * flags out of a section header. Unknown text stays put.
 */
function splitSectionHeaderControls(rawHeaderTitle) {
  let raw = String(rawHeaderTitle || "").trim();
  let displaySubtype = "";
  let pageState = "";
  raw = raw.replace(/\|\s*display\s*:\s*([a-z0-9_]+)/gi, (full, token) => {
    const normalized = normalizeDisplaySubtype(token);
    if (!normalized || displaySubtype) return full;
    displaySubtype = normalized;
    return "";
  });
  raw = raw.replace(/\|\s*(?:state\s*:\s*)?(open|collapsed|expanded|closed|close)\b/gi, (full, token) => {
    const normalized = normalizePageState(token);
    if (!normalized || pageState) return full;
    pageState = normalized;
    return "";
  });
  raw = raw.replace(/\s*\|\s*\|\s*/g, " | ").replace(/\s{2,}/g, " ").replace(/\s+\|\s*$/g, "").replace(/^\s*\|\s*/g, "").trim();
  const forceTable = /\|\s*table\s*$/i.test(raw);
  const cleanHeaderTitle = raw.replace(/\|\s*table\s*$/i, "").replace(/\s+\|$/g, "").trim();
  return {
    displaySubtype,
    pageState,
    forceTable,
    cleanHeaderTitle
  };
}

/** Row directive sits at the end of a line: `@@display:token`. */
function splitRowDisplayToken(line) {
  const raw = String(line ?? "");
  const match = raw.match(/[ \t]+@@display:([a-z0-9_]+)[ \t]*$/i);
  if (!match) return { text: raw, display: "" };
  const display = normalizeRowDisplay(match[1]);
  if (!display) return { text: raw, display: "" };
  return { text: raw.slice(0, match.index).replace(/[ \t]+$/g, ""), display };
}

function appendRowDisplayToken(line, display) {
  const token = normalizeRowDisplay(display);
  const text = String(line ?? "");
  if (!token || !String(text).trim()) return text;
  return `${text} @@display:${token}`;
}

function isUrlLike(value) {
  return /^(https?:\/\/|www\.|\/)/i.test(String(value || "").trim());
}

function normalizeRichInlineInLine(line) {
  let s = String(line ?? "");
  s = s.replace(/\[color=([a-z]+)\]/gi, (_, c) => {
    const lower = String(c || "").toLowerCase();
    return ALLOWED_RICH_COLORS.includes(lower) ? `[color=${lower}]` : `[color=${lower}]`;
  });
  s = s.replace(/\[\/color\]/gi, "[/color]");
  s = s.replace(/\[\/Color\]/g, "[/color]");
  s = s.replace(/\[b\]/gi, "[b]");
  s = s.replace(/\[\/b\]/gi, "[/b]");
  s = s.replace(/\[highlight\]/gi, "[highlight]");
  s = s.replace(/\[\/highlight\]/gi, "[/highlight]");
  return s;
}

function normalizeSectionHeaderLine(line) {
  const raw = String(line ?? "");
  const m = raw.match(/^(\s*\[\s*section\s*:\s*)(.*?)(\]\s*)$/i);
  if (!m) return raw;
  const title = String(m[2] || "").replace(/\s+/g, " ").trim();
  return `${m[1]}${title}${m[3]}`;
}

function normalizeEditorText(text) {
  let s = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!s) return "";
  // List items and table rows are kept as written: "SC/ST: 5 years" inside [list] is an item, not a date row.
  let inList = false;
  let inTable = false;
  s = s
    .split("\n")
    .flatMap((line) => {
      const trimmed = line.trim();
      if (/^\s*\[\s*section\s*:/i.test(line)) {
        inList = false;
        inTable = false;
        return [normalizeSectionHeaderLine(line)];
      }
      if (TABLE_MARKER_START.test(trimmed)) inTable = true;
      else if (TABLE_MARKER_END.test(trimmed)) inTable = false;
      else if (LIST_OPEN_RE.test(trimmed)) inList = true;
      else if (LIST_CLOSE_RE.test(trimmed)) inList = false;
      else if (inList || inTable) return [line];
      if (trimmed && lineType(trimmed) === "link") {
        return parseLinkRows(trimmed).map((row) => compileLinkRow(row)).filter(Boolean);
      }
      return [canonicalizeEditorLine(line)];
    })
    .join("\n");
  return s.replace(/\n{3,}/g, "\n\n").trim();
}

function canonicalizeEditorLine(line) {
  const raw = String(line ?? "");
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  if (/^\[\s*section\s*:/i.test(trimmed)) return normalizeSectionHeaderLine(raw);
  if (/^---table---$/i.test(trimmed)) return "---table---";
  if (/^---endtable---$/i.test(trimmed)) return "---endtable---";

  const kind = lineType(trimmed);
  if (kind === "link" || kind === "faq_q" || kind === "faq_a" || kind === "list" || kind === "list_ordered") {
    return raw;
  }
  if (kind === "table_row") return raw;

  if (kind === "date") {
    const { label, value, display } = parseDateLine(trimmed);
    if (!label) return appendRowDisplayToken(normalizeRichInlineInLine(splitRowDisplayToken(trimmed).text), display);
    const normalized = !value ? `${label} :` : `${label} : ${value}`;
    return appendRowDisplayToken(normalizeRichInlineInLine(normalized), display);
  }

  return normalizeRichInlineInLine(raw);
}

function parseSectionsFromText(text) {
  const src = String(text || "");
  const sections = [];
  let match;
  const re = new RegExp(SECTION_HEADER_RE.source, SECTION_HEADER_RE.flags);
  while ((match = re.exec(src)) !== null) {
    const rawHeaderTitle = String(match[1] || "").trim();
    const header = splitSectionHeaderControls(rawHeaderTitle);
    const content = String(match[2] || "").trim();
    sections.push({
      rawHeaderTitle,
      cleanHeaderTitle: header.cleanHeaderTitle,
      forceTable: header.forceTable,
      displaySubtype: header.displaySubtype,
      pageState: header.pageState,
      content
    });
  }
  return sections;
}

function lineType(line) {
  const raw = splitRowDisplayToken(line).text.trim();
  if (!raw) return "empty";
  if (LIST_OPEN_RE.test(raw)) return "list_open";
  if (LIST_CLOSE_RE.test(raw)) return "list_close";
  if (raw.startsWith("Q:")) return "faq_q";
  if (raw.startsWith("A:")) return "faq_a";
  const eqIdx = raw.indexOf("=");
  if (eqIdx > 0 && isUrlLike(raw.slice(eqIdx + 1).trim())) return "link";
  if (/^-\s+/.test(raw)) return "list";
  if (/^\d+[.)]\s+/.test(raw)) return "list_ordered";
  if (raw.includes(":") && !raw.startsWith("http")) {
    const parts = raw.split(":");
    const label = parts[0].trim();
    const value = parts.slice(1).join(":").trim();
    if (label && !isUrlLike(value) && (value || parts.length > 1)) return "date";
  }
  if (raw.includes(",") && raw.split(",").length >= 3) return "table_row";
  return "paragraph";
}

function detectContentType(lines, forceTable, content) {
  if (forceTable) return CONTENT_TYPES.TABLE;
  if (contentHasTableMarkers(content)) return CONTENT_TYPES.TABLE;
  const types = lines.map(lineType).filter((t) => t !== "empty");
  if (!types.length) return CONTENT_TYPES.PARAGRAPH;

  const unique = new Set(types);
  if (unique.size === 1) {
    const only = types[0];
    if (only === "link") return CONTENT_TYPES.LINKS;
    if (only === "date") return CONTENT_TYPES.DATES;
    if (only === "faq_q" || only === "faq_a") return CONTENT_TYPES.FAQ;
    if (only === "list" || only === "list_ordered") return CONTENT_TYPES.LIST;
    if (only === "table_row") return CONTENT_TYPES.TABLE;
    if (only === "paragraph") return CONTENT_TYPES.PARAGRAPH;
  }

  const hasList = types.some((t) => t === "list" || t === "list_ordered");
  const hasPara = types.some((t) => t === "paragraph");
  const hasFaq = types.some((t) => t === "faq_q" || t === "faq_a");
  const hasLink = types.some((t) => t === "link");
  const hasDate = types.some((t) => t === "date");
  const hasTable = types.some((t) => t === "table_row");

  if (hasFaq && !hasLink && !hasDate && !hasTable) return CONTENT_TYPES.FAQ;
  if (hasLink && !hasDate && !hasFaq && !hasTable) return CONTENT_TYPES.LINKS;
  if (hasDate && !hasLink && !hasFaq && !hasTable) return CONTENT_TYPES.DATES;
  if (hasList && hasPara && !hasLink && !hasDate && !hasFaq) return CONTENT_TYPES.PARAGRAPH_LIST;
  if (hasTable && !hasLink && !hasDate && !hasFaq) return CONTENT_TYPES.TABLE;

  const flex = tryDetectFlexibleBlocks(content, lines);
  if (flex) return CONTENT_TYPES.BLOCKS;

  return CONTENT_TYPES.MIXED;
}

function tryDetectFlexibleBlocks(content, lines) {
  const parsed = parseFlexibleSectionBlocks(content, lines);
  return parsed && parsed.blocks && parsed.blocks.length > 1 ? parsed : null;
}

/**
 * Multi-block section: text, table, dates, links, list, faq in one section.
 * @param {string} content
 * @param {string[]} [linesIn]
 */
function parseFlexibleSectionBlocks(content, linesIn) {
  const src = String(content || "").replace(/\r?\n/g, "\n");
  if (contentHasTableMarkers(src)) {
    const tablePayload = parseTableSection(src);
    const { blocks } = migrateLegacyTablePayload(tablePayload);
    if (blocks.length > 1) {
      return {
        blocks: blocks.map((b) =>
          b.type === "text"
            ? { type: "text", text: String(b.text || "") }
            : { type: "table", grid: normalizeTableGrid(b.grid) }
        )
      };
    }
  }

  const lines = Array.isArray(linesIn)
    ? linesIn
    : src
        .split("\n")
        .map((x) => x.trim())
        .filter(Boolean);
  if (lines.length < 2) return null;

  const blocks = parseLineRunBlocks(lines, lineType);
  if (blocks.length < 2) return null;
  return { blocks };
}

/**
 * Consecutive section lines → text / links / faq / dates / list / table blocks (order kept).
 * @param {string[]} lines trimmed, non-empty
 * @param {(line: string) => string} lineType
 */
function parseLineRunBlocks(lines, lineType) {
  const blocks = [];
  let i = 0;

  const pushText = (textLines) => {
    const text = textLines.join("\n").trim();
    if (text) blocks.push({ type: "text", text });
  };

  while (i < lines.length) {
    const line = lines[i];
    const t = lineType(line);

    if (t === "link") {
      const linkLines = [];
      while (i < lines.length && lineType(lines[i]) === "link") {
        linkLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "links", rows: linkLines.flatMap(parseLinkRows) });
      continue;
    }

    if (t === "faq_q" || t === "faq_a") {
      const faqLines = [];
      while (i < lines.length) {
        const lt = lineType(lines[i]);
        if (lt !== "faq_q" && lt !== "faq_a" && lt !== "paragraph") break;
        if (lt === "paragraph" && faqLines.length) break;
        faqLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "faq", pairs: parseFaqLines(faqLines) });
      continue;
    }

    if (t === "date") {
      const dateLines = [];
      while (i < lines.length) {
        const lt = lineType(lines[i]);
        if (lt === "date" || lt === "list" || lt === "list_ordered" || lt === "paragraph") {
          dateLines.push(lines[i]);
          i += 1;
          continue;
        }
        break;
      }
      blocks.push({ type: "dates", ...parseDatesSection(dateLines) });
      continue;
    }

    if (t === "list" || t === "list_ordered") {
      const listLines = [];
      while (i < lines.length && (lineType(lines[i]) === "list" || lineType(lines[i]) === "list_ordered")) {
        listLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "list", items: parseListLines(listLines) });
      continue;
    }

    if (t === "table_row") {
      const tableLines = [];
      while (i < lines.length && lineType(lines[i]) === "table_row") {
        tableLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "table", grid: normalizeTableGrid(tableLines.map(splitTableRow)) });
      continue;
    }

    const textLines = [];
    while (i < lines.length) {
      const lt = lineType(lines[i]);
      if (["link", "faq_q", "faq_a", "date", "list", "list_ordered", "table_row"].includes(lt)) break;
      textLines.push(lines[i]);
      i += 1;
    }
    pushText(textLines);
  }

  return blocks;
}

/** Explicit [list] items: numbered 1., 2., 3. … in order → ordered items (numbers removed), as the Generator renders them. */
function explicitListBlock(lines) {
  const numbered = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(ORDERED_ITEM_RE);
    if (!m || Number(m[1]) !== i + 1) break;
    numbered.push(m[2].trim());
  }
  const ordered = lines.length > 0 && numbered.length === lines.length;
  return {
    type: "list",
    explicit: true,
    items: ordered ? numbered.map((text) => ({ text, ordered: true })) : lines.map((text) => ({ text, ordered: false }))
  };
}

/** Outside a [list], only ---table--- blocks are tables: a sentence with commas stays text. */
function markedRunLineType(line) {
  const t = lineType(line);
  return t === "table_row" ? "paragraph" : t;
}

/**
 * Section with explicit [list] … [/list] blocks → blocks (text, dates, links, faq, list, table) in order.
 * @param {string} content
 * @returns {null | { malformed: string } | { blocks: object[], compact: boolean }}
 *   null when the section has no [list] block outside its tables.
 */
function parseExplicitListSection(content) {
  const src = String(content || "").replace(/\r\n/g, "\n");
  const rawLines = src.split("\n");
  const blocks = [];
  let run = [];
  let hasList = false;

  const flushRun = () => {
    const lines = run.map((x) => x.trim()).filter(Boolean);
    run = [];
    if (lines.length) blocks.push(...parseLineRunBlocks(lines, markedRunLineType));
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (TABLE_MARKER_START.test(trimmed)) {
      flushRun();
      const tableLines = [];
      for (i += 1; i < rawLines.length && !TABLE_MARKER_END.test(rawLines[i].trim()); i += 1) {
        if (rawLines[i].trim()) tableLines.push(rawLines[i].trim());
      }
      if (tableLines.length) blocks.push({ type: "table", grid: parseTableGridLines(tableLines) });
      continue;
    }
    if (LIST_OPEN_RE.test(trimmed)) {
      flushRun();
      const items = [];
      let closed = false;
      for (i += 1; i < rawLines.length; i += 1) {
        const item = rawLines[i].trim();
        if (LIST_CLOSE_RE.test(item)) {
          closed = true;
          break;
        }
        if (LIST_OPEN_RE.test(item) || TABLE_MARKER_START.test(item)) return { malformed: "Nested [list] or table inside a [list] block" };
        if (item) items.push(item);
      }
      if (!closed) return { malformed: "[list] block without a closing [/list]" };
      hasList = true;
      blocks.push(explicitListBlock(items));
      continue;
    }
    if (LIST_CLOSE_RE.test(trimmed)) return { malformed: "[/list] without an opening [list]" };
    run.push(rawLines[i]);
  }
  flushRun();
  if (!hasList) return null;
  return { blocks, compact: !/\n[ \t]*\n/.test(src.trim()) };
}

function explicitListItemText(item) {
  const text = String((item && typeof item === "object" ? item.text : item) ?? "")
    .replace(/\s*\n\s*/g, " ")
    .trim();
  // A bare marker typed as an item would open / close a list of its own.
  return LIST_OPEN_RE.test(text) || LIST_CLOSE_RE.test(text) ? "" : text;
}

/** [list] … [/list]; ordered items are numbered 1., 2., 3. so the Generator renders an ordered list. */
function compileExplicitList(items) {
  const rows = (items || [])
    .map((item) => ({ text: explicitListItemText(item), ordered: Boolean(item && item.ordered) }))
    .filter((row) => row.text);
  if (!rows.length) return "";
  return ["[list]", ...rows.map((row, index) => (row.ordered ? `${index + 1}. ${row.text}` : row.text)), "[/list]"].join("\n");
}

function compileFlexibleSectionBlocks(payload) {
  const parts = [];
  for (const block of payload?.blocks || []) {
    switch (block.type) {
      case "text": {
        const t = String(block.text || "").trim();
        if (t) parts.push(t);
        break;
      }
      case "table": {
        const tableLines = compileTableGrid(block.grid);
        if (tableLines.length) {
          parts.push(`---table---\n${tableLines.join("\n")}\n---endtable---`);
        }
        break;
      }
      case "dates":
        parts.push(compileDatesSection(block));
        break;
      case "links":
        parts.push(compileLinks(block.rows));
        break;
      case "faq":
        parts.push(compileFaq(block.pairs));
        break;
      case "list":
        parts.push(block.explicit ? compileExplicitList(block.items) : compileList(block.items));
        break;
      default:
        break;
    }
  }
  // compact: the section was written without blank lines between its blocks (draft presentation output).
  return payload?.compact ? parts.filter(Boolean).join("\n") : parts.join("\n\n");
}

function isGenericLinkButton(text) {
  return /^(click here|click|here|link|open link)$/i.test(String(text || "").trim());
}

function importantLinkCardText(label, buttonText) {
  const name = String(label || "").trim();
  const button = String(buttonText || "").trim();
  if (!button || isGenericLinkButton(button)) return name || "Link";
  if (!name) return button;
  const nameKey = name.toLowerCase();
  const buttonKey = button.toLowerCase();
  if (nameKey === buttonKey) return name;
  if (nameKey.includes(buttonKey)) return name;
  if (buttonKey.includes(nameKey)) return button;
  return `${name} ${button}`;
}

function parsePipeLinkLine(rawLine) {
  const raw = String(rawLine ?? "").trim();
  if (!raw.includes("|")) return null;

  const parts = raw.split("|").map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return null;

  const displayLabel = parts[0];
  const actions = [];

  for (let i = 1; i < parts.length; i += 1) {
    const segment = parts[i];
    const eqIdx = segment.indexOf("=");
    if (eqIdx <= 0) return null;

    const buttonText = segment.slice(0, eqIdx).trim();
    const href = segment.slice(eqIdx + 1).trim();
    if (!buttonText) return null;
    if (href && !isUrlLike(href)) return null;

    actions.push({ buttonText, url: href });
  }

  if (!displayLabel || !actions.length) return null;
  return { displayLabel, actions };
}

function defaultLinkRow() {
  return { label: "", url: "" };
}

function expandImportantLinkRows(line) {
  const raw = String(line || "").trim();
  if (!raw) return null;

  if (isUrlLike(raw) && raw.indexOf("=") === -1) {
    return [{ label: raw, url: raw }];
  }

  const piped = parsePipeLinkLine(raw);
  if (piped) {
    if (piped.actions.length === 1) {
      return [{
        label: importantLinkCardText(piped.displayLabel, piped.actions[0].buttonText),
        url: piped.actions[0].url
      }];
    }
    return piped.actions.map((action) => ({
      label: importantLinkCardText(piped.displayLabel, action.buttonText),
      url: action.url
    }));
  }

  const eqIdx = raw.indexOf("=");
  if (eqIdx <= 0) return null;

  const left = raw.slice(0, eqIdx).trim();
  const url = raw.slice(eqIdx + 1).trim();
  if (url && !isUrlLike(url)) return null;

  const pipeIdx = left.indexOf("|");
  if (pipeIdx > -1) {
    return [{
      label: importantLinkCardText(left.slice(0, pipeIdx).trim(), left.slice(pipeIdx + 1).trim()),
      url
    }];
  }

  return [{ label: left || "Link", url }];
}

function parseLinkRows(line) {
  const raw = String(line || "").trim();
  if (!raw) return [defaultLinkRow()];
  const expanded = expandImportantLinkRows(raw);
  if (expanded && expanded.length) {
    return expanded.map((row) => ({ label: row.label, url: row.url }));
  }
  return [{ label: raw, url: "" }];
}

function parseLinkRow(line) {
  return parseLinkRows(line)[0] || defaultLinkRow();
}

function compileLinkRow(row) {
  if (row?.mode === "multi" && Array.isArray(row.actions) && row.actions.length) {
    return row.actions
      .map((action) =>
        compileLinkRow({
          label: importantLinkCardText(row.label, action.buttonText || action.label),
          url: action.url
        })
      )
      .filter(Boolean)
      .join("\n");
  }

  const rawLabel = String(row?.label || row?.text || "").trim();
  const label = importantLinkCardText(rawLabel, row?.buttonText);
  const url = String(row?.url || "").trim();
  if (!rawLabel && !url && !String(row?.buttonText || "").trim()) return "";
  if (!url) return rawLabel || label;
  return `${label}=${url}`;
}

function parseDateLine(line) {
  const split = splitRowDisplayToken(line);
  const raw = String(split.text || "").trim();
  const idx = raw.indexOf(":");
  if (idx <= 0) return { label: raw, value: "", display: split.display };
  return {
    label: raw.slice(0, idx).trim(),
    value: raw.slice(idx + 1).trim(),
    display: split.display
  };
}

function parseFaqLines(lines) {
  const pairs = [];
  let current = { q: "", a: "" };
  for (const line of lines) {
    const raw = String(line || "").trim();
    if (raw.startsWith("Q:")) {
      if (current.q || current.a) pairs.push({ ...current });
      current = { q: raw.replace(/^Q:\s*/i, "").trim(), a: "" };
      continue;
    }
    if (raw.startsWith("A:")) {
      current.a = raw.replace(/^A:\s*/i, "").trim();
      pairs.push({ ...current });
      current = { q: "", a: "" };
      continue;
    }
    if (current.q && !current.a) current.a = raw;
    else if (!current.q) current.q = raw;
    else pairs.push({ q: current.q, a: current.a }, { q: raw, a: "" }), (current = { q: "", a: "" });
  }
  if (current.q || current.a) pairs.push(current);
  return pairs.length ? pairs : [{ q: "", a: "" }];
}

function parseListLines(lines) {
  return lines
    .map((line) => {
      const raw = String(line || "").trim();
      if (!raw) return null;
      const ordered = /^\d+[.)]\s+/.test(raw);
      const text = ordered ? raw.replace(/^\d+[.)]\s+/, "").trim() : raw.replace(/^-\s+/, "").trim();
      return { text, ordered };
    })
    .filter(Boolean);
}

function parseParagraphList(lines) {
  const paragraphs = [];
  const items = [];
  for (const line of lines) {
    const raw = String(line || "").trim();
    if (!raw) continue;
    const t = lineType(raw);
    if (t === "list" || t === "list_ordered") {
      items.push(parseListLines([raw])[0]);
    } else {
      paragraphs.push(raw);
    }
  }
  return {
    paragraphs: paragraphs.length ? paragraphs : [""],
    items: items.length ? items : [{ text: "", ordered: false }]
  };
}

/**
 * Important Dates section: date rows, paragraphs, and list items (order preserved).
 * @param {string[]} lines
 */
function parseDatesSection(lines) {
  const blocks = [];
  for (const line of lines) {
    const raw = String(line || "").trim();
    if (!raw) continue;
    const split = splitRowDisplayToken(raw);
    const core = split.text.trim();
    const t = lineType(core);
    const display = split.display ? { display: split.display } : {};
    if (t === "date") {
      const parsed = parseDateLine(raw);
      blocks.push({ type: "date", label: parsed.label, value: parsed.value, ...display });
    } else if (t === "list" || t === "list_ordered") {
      const item = parseListLines([core])[0];
      blocks.push({ type: "list", text: item.text, ordered: item.ordered, ...display });
    } else {
      blocks.push({ type: "paragraph", text: core, ...display });
    }
  }
  return {
    blocks: blocks.length ? blocks : [{ type: "date", label: "", value: "" }]
  };
}

function migrateLegacyDatesPayload(payload) {
  if (payload?.blocks?.length) return payload;
  const blocks = [];
  for (const row of payload?.rows || []) {
    blocks.push({
      type: "date",
      label: String(row?.label || "").trim(),
      value: String(row?.value || "").trim()
    });
  }
  for (const p of payload?.paragraphs || []) {
    const t = String(p || "").trim();
    if (t) blocks.push({ type: "paragraph", text: t });
  }
  for (const item of payload?.items || []) {
    const text = String(item?.text || "").trim();
    if (text) blocks.push({ type: "list", text, ordered: Boolean(item?.ordered) });
  }
  return { blocks: blocks.length ? blocks : [{ type: "date", label: "", value: "" }] };
}

function compileDatesSection(payload) {
  const { blocks } = migrateLegacyDatesPayload(payload || {});
  const lines = [];
  let orderedListIndex = 0;

  for (const b of blocks) {
    if (b.type === "date") {
      orderedListIndex = 0;
      const label = String(b.label || "").trim();
      const value = String(b.value || "").trim();
      if (!label && !value) continue;
      lines.push(appendRowDisplayToken(value ? `${label} : ${value}` : `${label} :`, b.display));
      continue;
    }
    if (b.type === "paragraph") {
      orderedListIndex = 0;
      const t = String(b.text || "").trim();
      if (t) lines.push(appendRowDisplayToken(t, b.display));
      continue;
    }
    if (b.type === "list") {
      const text = String(b.text || "").trim();
      if (!text) continue;
      if (b.ordered) {
        orderedListIndex += 1;
        lines.push(appendRowDisplayToken(`${orderedListIndex}. ${text}`, b.display));
      } else {
        orderedListIndex = 0;
        lines.push(appendRowDisplayToken(`- ${text}`, b.display));
      }
    }
  }
  return lines.join("\n");
}

function splitTableRow(line) {
  return String(line || "")
    .split(",")
    .map((cell) => String(cell ?? "").trim());
}

/** One fully quoted CSV row → cells ("" inside quotes is a literal quote). */
function splitQuotedTableRow(line) {
  const src = String(line || "");
  const cells = [];
  let i = src.indexOf('"');
  while (i >= 0 && i < src.length) {
    let cell = "";
    let j = i + 1;
    for (; j < src.length; j += 1) {
      if (src[j] !== '"') cell += src[j];
      else if (src[j + 1] === '"') {
        cell += '"';
        j += 1;
      } else break;
    }
    cells.push(cell.trim());
    i = src.indexOf('"', j + 1);
  }
  return cells;
}

/** Table lines → grid; quoted CSV only when every row is quoted, as the Generator parses it. */
function parseTableGridLines(lines) {
  const rows = (lines || []).map((line) => String(line || "").trim()).filter(Boolean);
  const quoted = rows.length > 0 && rows.every((line) => FULLY_QUOTED_ROW_RE.test(line));
  return normalizeTableGrid(rows.map(quoted ? splitQuotedTableRow : splitTableRow));
}

function normalizeTableGrid(grid) {
  const rows = Array.isArray(grid) ? grid : [];
  if (!rows.length) {
    return [
      ["Column 1", "Column 2", "Column 3"],
      ["", "", ""]
    ];
  }
  const maxCols = Math.max(1, ...rows.map((row) => (Array.isArray(row) ? row.length : 0)));
  return rows.map((row) => {
    const copy = Array.isArray(row) ? row.map((cell) => String(cell ?? "")) : [];
    while (copy.length < maxCols) copy.push("");
    return copy;
  });
}

function defaultTableGrid() {
  return [
    ["Column 1", "Column 2", "Column 3"],
    ["", "", ""]
  ];
}

function defaultTablePayload() {
  return {
    blocks: [{ type: "table", grid: defaultTableGrid() }]
  };
}

const TABLE_MARKER_START = /^---table---$/i;
const TABLE_MARKER_END = /^---endtable---$/i;

function textBlockHasContent(text) {
  return String(text || "").trim().length > 0;
}

function isPureTableBlocks(payload) {
  const { blocks } = migrateLegacyTablePayload(payload || {});
  return blocks.length === 1 && blocks[0].type === "table";
}

function contentHasTableMarkers(content) {
  return String(content || "")
    .split(/\r?\n/)
    .some((line) => TABLE_MARKER_START.test(String(line || "").trim()));
}

/**
 * @param {string} content
 */
function parseTableSection(content) {
  const src = String(content || "").replace(/\r\n/g, "\n");
  const rawLines = src.split("\n");

  if (!contentHasTableMarkers(src)) {
    const lines = rawLines.map((line) => line.trim()).filter((line) => line.length > 0);
    if (!lines.length) return defaultTablePayload();
    return { blocks: [{ type: "table", grid: parseTableGridLines(lines) }] };
  }

  const blocks = [];
  let inTable = false;
  let textBuf = [];
  let tableLines = [];

  const flushText = () => {
    const segment = textBuf.join("\n").trim();
    if (segment) blocks.push({ type: "text", text: segment });
    textBuf = [];
  };

  const flushTable = () => {
    const lines = tableLines.map((line) => line.trim()).filter(Boolean);
    if (lines.length) {
      blocks.push({ type: "table", grid: parseTableGridLines(lines) });
    }
    tableLines = [];
  };

  for (const line of rawLines) {
    const trimmed = String(line || "").trim();
    if (TABLE_MARKER_START.test(trimmed)) {
      flushText();
      inTable = true;
      continue;
    }
    if (TABLE_MARKER_END.test(trimmed)) {
      if (inTable) flushTable();
      inTable = false;
      continue;
    }
    if (inTable) tableLines.push(line);
    else textBuf.push(line);
  }

  if (inTable) flushTable();
  else flushText();

  return blocks.length ? { blocks } : defaultTablePayload();
}

function migrateLegacyTablePayload(payload) {
  if (payload?.blocks?.length) {
    return {
      blocks: payload.blocks.map((block) => {
        if (block?.type === "text") {
          return { type: "text", text: String(block.text || "") };
        }
        return { type: "table", grid: normalizeTableGrid(block?.grid) };
      })
    };
  }
  if (payload?.grid?.length) {
    return { blocks: [{ type: "table", grid: normalizeTableGrid(payload.grid) }] };
  }
  if (payload?.raw != null && String(payload.raw).trim()) {
    return parseTableSection(payload.raw);
  }
  return defaultTablePayload();
}

function tableRowHasContent(row) {
  return Array.isArray(row) && row.some((cell) => String(cell ?? "").trim());
}

function compileTableGrid(grid) {
  const rows = (grid || [])
    .filter((row) => tableRowHasContent(row))
    .map((row) => row.map((cell) => String(cell ?? "").trim()));
  // A cell with a comma or quote is written as quoted CSV (every cell quoted) so its cells stay whole.
  if (rows.some((row) => row.some((cell) => /[,"]/.test(cell)))) {
    return rows.map((row) => row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(","));
  }
  return rows.map((row) => row.join(", "));
}

function compileTableSection(payload) {
  const { blocks } = migrateLegacyTablePayload(payload || {});
  const useMarkers = !isPureTableBlocks({ blocks });
  const parts = [];

  for (const block of blocks) {
    if (block.type === "text") {
      const text = String(block.text || "").trim();
      if (text) parts.push(text);
      continue;
    }
    if (block.type === "table") {
      const tableLines = compileTableGrid(block.grid);
      if (!tableLines.length) continue;
      if (useMarkers) {
        parts.push(`---table---\n${tableLines.join("\n")}\n---endtable---`);
      } else {
        parts.push(tableLines.join("\n"));
      }
    }
  }

  return parts.join("\n\n");
}

function sectionNameForCompile(section) {
  let name = String(section.name || "").trim() || "Untitled";
  name = name.replace(/\|\s*display\s*:\s*[a-z0-9_]+/gi, "").replace(/\s{2,}/g, " ").trim();
  name = name.replace(/\|\s*(?:state\s*:\s*)?(open|collapsed|expanded|closed|close)\b/gi, "").replace(/\s{2,}/g, " ").trim();
  const base = name.replace(/\|\s*table\s*$/i, "").replace(/\s+\|$/g, "").trim();
  let compiled = base;

  if (section.contentType === CONTENT_TYPES.TABLE) {
    compiled = isPureTableBlocks(section.payload)
      ? (/\|\s*table\s*$/i.test(name) ? `${base} | table` : `${base} | table`)
      : base;
  } else if (section.forceTable) {
    compiled = `${base} | table`;
  }

  const subtype = normalizeDisplaySubtype(section.displaySubtype);
  if (subtype) {
    if (/\|\s*table\s*$/i.test(compiled)) {
      compiled = compiled.replace(/\|\s*table\s*$/i, `| display:${subtype} | table`);
    } else {
      compiled = `${compiled} | display:${subtype}`;
    }
  }

  const pageState = normalizePageState(section.pageState);
  if (!pageState) return compiled;
  if (/\|\s*table\s*$/i.test(compiled)) {
    return compiled.replace(/\|\s*table\s*$/i, `| ${pageState} | table`);
  }
  return `${compiled} | ${pageState}`;
}

function compileLinks(rows) {
  return (rows || [])
    .flatMap((r) => String(compileLinkRow(r) || "").split("\n"))
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

function compileDates(rows) {
  return (rows || [])
    .filter((r) => String(r.label || "").trim() || String(r.value || "").trim())
    .map((r) => `${String(r.label || "").trim()} : ${String(r.value || "").trim()}`)
    .join("\n");
}

function compileFaq(pairs) {
  const lines = [];
  for (const p of pairs || []) {
    const q = String(p.q || "").trim();
    const a = String(p.a || "").trim();
    if (q) lines.push(q.startsWith("Q:") ? q : `Q: ${q}`);
    if (a) lines.push(a.startsWith("A:") ? a : `A: ${a}`);
  }
  return lines.join("\n");
}

function compileList(items) {
  return (items || [])
    .filter((item) => String(item?.text || item || "").trim())
    .map((item, index) => {
      if (typeof item === "string") {
        return item.startsWith("-") ? item : `- ${item}`;
      }
      const text = String(item.text || "").trim();
      if (!text) return "";
      if (item.ordered) return `${index + 1}. ${text}`;
      return `- ${text}`;
    })
    .filter(Boolean)
    .join("\n");
}

function compileParagraphList(payload) {
  const parts = [];
  for (const p of payload.paragraphs || []) {
    const t = String(p || "").trim();
    if (t) parts.push(t);
  }
  parts.push(compileList(payload.items || []));
  return parts.filter(Boolean).join("\n");
}

function compileSectionBody(section) {
  const type = section.contentType || CONTENT_TYPES.MIXED;
  const payload = section.payload || {};

  switch (type) {
    case CONTENT_TYPES.PARAGRAPH:
      return String(payload.text || "").trim();
    case CONTENT_TYPES.DATES:
      return compileDatesSection(payload);
    case CONTENT_TYPES.LINKS:
      return compileLinks(payload.rows);
    case CONTENT_TYPES.FAQ:
      return compileFaq(payload.pairs);
    case CONTENT_TYPES.LIST:
      return payload.explicit ? compileExplicitList(payload.items) : compileList(payload.items);
    case CONTENT_TYPES.PARAGRAPH_LIST:
      return compileParagraphList(payload);
    case CONTENT_TYPES.TABLE:
      return compileTableSection(payload);
    case CONTENT_TYPES.BLOCKS:
      return compileFlexibleSectionBlocks(payload);
    case CONTENT_TYPES.MIXED:
    default:
      return String(payload.raw ?? "").trim();
  }
}

/**
 * @param {string} text
 * @returns {Array<{ id: string, name: string, forceTable: boolean, contentType: string, payload: object }>}
 */
function parseTextToEditorSections(text) {
  const normalized = normalizeEditorText(text);
  const parsed = parseSectionsFromText(normalized);

  if (!parsed.length) {
    if (!normalized) return [];
    return [
      {
        id: newSectionId(),
        name: "Content",
        forceTable: false,
        contentType: CONTENT_TYPES.MIXED,
        payload: { raw: normalized }
      }
    ];
  }

  return parsed.map((sec) => {
    const lines = String(sec.content || "")
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
    const explicit = sec.forceTable ? null : parseExplicitListSection(sec.content);
    if (explicit) return explicitListEditorSection(sec, explicit);
    const contentType = detectContentType(lines, sec.forceTable, sec.content);
    let payload = {};

    switch (contentType) {
      case CONTENT_TYPES.PARAGRAPH:
        payload = { text: sec.content };
        break;
      case CONTENT_TYPES.DATES:
        payload = parseDatesSection(lines);
        break;
      case CONTENT_TYPES.LINKS:
        payload = { rows: lines.flatMap(parseLinkRows) };
        break;
      case CONTENT_TYPES.FAQ:
        payload = { pairs: parseFaqLines(lines) };
        break;
      case CONTENT_TYPES.LIST:
        payload = { items: parseListLines(lines) };
        break;
      case CONTENT_TYPES.PARAGRAPH_LIST:
        payload = parseParagraphList(lines);
        break;
      case CONTENT_TYPES.TABLE:
        payload = parseTableSection(sec.content);
        break;
      case CONTENT_TYPES.BLOCKS:
        payload = tryDetectFlexibleBlocks(sec.content, lines) || { blocks: [], raw: sec.content };
        break;
      case CONTENT_TYPES.MIXED:
      default:
        payload = { raw: sec.content };
        break;
    }

    const section = {
      id: newSectionId(),
      name: sec.cleanHeaderTitle || "Untitled",
      forceTable: contentType === CONTENT_TYPES.TABLE && isPureTableBlocks(payload),
      contentType,
      displaySubtype: normalizeDisplaySubtype(sec.displaySubtype),
      pageState: normalizePageState(sec.pageState),
      payload
    };
    const safety = analyzeSectionEditorSafety(section, sec.content);
    section.editorSafe = safety.safe;
    section.unsafeReason = safety.reason || "";
    if (!safety.safe) keepSourceText(section, sec);
    return section;
  });
}

/** A section that does not round-trip is saved exactly as loaded until the reviewer changes it. */
function keepSourceText(section, sec) {
  section.source = {
    header: sec.rawHeaderTitle,
    body: sec.content,
    name: section.name,
    contentType: section.contentType,
    displaySubtype: normalizeDisplaySubtype(section.displaySubtype),
    pageState: normalizePageState(section.pageState),
    compiled: compileSectionBody(section)
  };
}

function unchangedSourceText(section) {
  const src = section && section.source;
  if (!src || section.name !== src.name || section.contentType !== src.contentType) return null;
  if (normalizeDisplaySubtype(section.displaySubtype) !== normalizeDisplaySubtype(src.displaySubtype)) return null;
  if (normalizePageState(section.pageState) !== normalizePageState(src.pageState)) return null;
  if (compileSectionBody(section) !== src.compiled) return null;
  return src.body ? `[Section: ${src.header}]\n${src.body}` : `[Section: ${src.header}]`;
}

/** Editor section for content with explicit [list] blocks; malformed list markup stays raw and is flagged. */
function explicitListEditorSection(sec, explicit) {
  const name = sec.cleanHeaderTitle || "Untitled";
  if (explicit.malformed) {
    return {
      id: newSectionId(),
      name,
      forceTable: false,
      contentType: CONTENT_TYPES.MIXED,
      displaySubtype: normalizeDisplaySubtype(sec.displaySubtype),
      pageState: normalizePageState(sec.pageState),
      payload: { raw: sec.content },
      editorSafe: false,
      unsafeReason: `${explicit.malformed} — kept as raw text; fix the list markup below`
    };
  }
  const only = explicit.blocks.length === 1 ? explicit.blocks[0] : null;
  const section = {
    id: newSectionId(),
    name,
    forceTable: false,
    contentType: only && only.type === "list" ? CONTENT_TYPES.LIST : CONTENT_TYPES.BLOCKS,
    displaySubtype: normalizeDisplaySubtype(sec.displaySubtype),
    pageState: normalizePageState(sec.pageState),
    payload: only && only.type === "list" ? { explicit: true, items: only.items } : { compact: explicit.compact, blocks: explicit.blocks }
  };
  const safety = analyzeSectionEditorSafety(section, sec.content);
  section.editorSafe = safety.safe;
  section.unsafeReason = safety.reason || "";
  if (!safety.safe) keepSourceText(section, sec);
  return section;
}

/**
 * @param {Array<{ name: string, forceTable?: boolean, contentType: string, payload: object }>} sections
 * @returns {string}
 */
function compileEditorSectionsToText(sections) {
  if (!Array.isArray(sections) || !sections.length) return "";

  const blocks = [];
  for (const section of sections) {
    const unchanged = unchangedSourceText(section);
    if (unchanged) {
      blocks.push(unchanged);
      continue;
    }
    const name = sectionNameForCompile(section);
    const body = compileSectionBody(section);
    blocks.push(body ? `[Section: ${name}]\n${body}` : `[Section: ${name}]`);
  }
  const out = blocks.join("\n\n");
  return out ? `${out}\n` : "";
}

function newSectionId() {
  return `sec_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function defaultPayloadForType(contentType) {
  switch (contentType) {
    case CONTENT_TYPES.PARAGRAPH:
      return { text: "" };
    case CONTENT_TYPES.DATES:
      return { blocks: [{ type: "date", label: "", value: "" }] };
    case CONTENT_TYPES.LINKS:
      return { rows: [defaultLinkRow()] };
    case CONTENT_TYPES.FAQ:
      return { pairs: [{ q: "", a: "" }] };
    case CONTENT_TYPES.LIST:
      return { items: [{ text: "", ordered: false }] };
    case CONTENT_TYPES.PARAGRAPH_LIST:
      return { paragraphs: [""], items: [{ text: "", ordered: false }] };
    case CONTENT_TYPES.TABLE:
      return defaultTablePayload();
    case CONTENT_TYPES.BLOCKS:
      return { blocks: [{ type: "text", text: "" }, { type: "dates", blocks: [{ type: "date", label: "", value: "" }] }] };
    default:
      return { raw: "" };
  }
}

function createEmptySection(name = "New Section", contentType = CONTENT_TYPES.PARAGRAPH) {
  return {
    id: newSectionId(),
    name,
    forceTable: contentType === CONTENT_TYPES.TABLE,
    contentType,
    pageState: "",
    payload: defaultPayloadForType(contentType)
  };
}

/**
 * Per-section round-trip check for partial visual loading.
 * @param {{ name: string, contentType: string, payload: object }} section
 * @param {string} originalContent
 */
function analyzeSectionEditorSafety(section, originalContent) {
  const original = normalizeEditorText(String(originalContent || ""));
  if (!original) return { safe: true, reason: "" };

  const compiled = normalizeEditorText(compileSectionBody(section));
  if (compiled === original) return { safe: true, reason: "" };

  if (section.contentType === CONTENT_TYPES.MIXED) {
    return {
      safe: false,
      reason: "Advanced / mixed formatting — edit in the raw block below or use Fix for section builder"
    };
  }

  const hints = [];
  if (/---table---/i.test(original) && !/---table---/.test(compiled)) {
    hints.push("table marker case");
  }
  if (/\[color=/i.test(original) || /\[\/color\]/i.test(original) || /\[\/Color\]/i.test(original)) {
    hints.push("rich color tags");
  }
  if (/\[highlight\]/i.test(original) || /\[b\]/i.test(original)) {
    hints.push("rich highlight/bold tags");
  }
  if (/^\[\/?list\]$/im.test(original)) {
    hints.push("[list] blocks");
  }
  if (/\[[^\]]+\]\(https?:\/\//i.test(original)) {
    hints.push("markdown links");
  }

  return {
    safe: false,
    reason:
      hints.length > 0
        ? `Formatting: ${hints.join(", ")}`
        : "Section text changed when parsed — check spacing, colons, or table syntax"
  };
}

/**
 * @param {string} text
 * @returns {{ safe: boolean, reasons: string[], sections: object[], safeCount: number, unsafeCount: number }}
 */
function analyzeVisualEditorSafety(text) {
  const normalized = normalizeEditorText(text);
  if (!normalized) {
    return { safe: true, reasons: [], sections: [], safeCount: 0, unsafeCount: 0 };
  }

  const sections = parseTextToEditorSections(normalized);
  const roundTrip = normalizeEditorText(compileEditorSectionsToText(sections));
  const reasons = [];

  if (roundTrip !== normalized) {
    reasons.push("Document structure differs after parse — some sections may need repair");
  }

  let safeCount = 0;
  let unsafeCount = 0;
  for (const sec of sections) {
    if (sec.editorSafe) safeCount += 1;
    else {
      unsafeCount += 1;
      reasons.push(`"${sec.name}": ${sec.unsafeReason || "advanced content"}`);
    }
  }

  return {
    safe: roundTrip === normalized && unsafeCount === 0,
    reasons,
    sections,
    safeCount,
    unsafeCount
  };
}

/**
 * Auto-repair common formatting issues for section builder compatibility.
 * @param {string} text
 * @returns {{ text: string, changes: string[] }}
 */
function repairEditorText(text) {
  const changes = [];
  let src = String(text || "");

  if (!src.trim()) return { text: "", changes };

  if (/\r\n/.test(src)) {
    changes.push("Normalized Windows line endings");
    src = src.replace(/\r\n/g, "\n");
  }

  if (/---Endtable---|---ENDTABLE---/i.test(src)) {
    changes.push("Lowercased table end markers");
  }
  if (/---Table---/i.test(src) && !/---table---/.test(src)) {
    changes.push("Lowercased table start markers");
  }

  if (/\[\/Color\]/i.test(src)) {
    changes.push("Normalized [/color] closing tags");
  }

  const lines = src.split("\n");
  const repaired = [];
  let orphanBuf = [];

  const flushOrphan = () => {
    if (!orphanBuf.length) return;
    const body = orphanBuf.join("\n").trim();
    if (body) {
      repaired.push(`[Section: Additional Content]\n${body}`);
      changes.push("Wrapped leading content without [Section:] header");
    }
    orphanBuf = [];
  };

  for (const line of lines) {
    if (/^\s*\[\s*section\s*:/i.test(line)) {
      flushOrphan();
      repaired.push(line);
    } else if (!repaired.length && !/^\s*\[\s*section\s*:/i.test(line)) {
      orphanBuf.push(line);
    } else {
      repaired.push(line);
    }
  }
  flushOrphan();

  const normalized = normalizeEditorText(repaired.join("\n"));
  if (normalized !== normalizeEditorText(text)) {
    if (!changes.length) changes.push("Normalized spacing and date/table syntax");
  }

  return { text: normalized, changes };
}

/**
 * True when visual editor can load text without changing compiled output.
 * @param {string} text
 */
function isVisualEditorSafeForText(text) {
  return analyzeVisualEditorSafety(text).safe;
}

function compileTableCellFromEditor({ mode, text, label, url }) {
  if (mode === "link") {
    const l = String(label || "").trim();
    const u = String(url || "").trim();
    if (l && u) return `${l}=${u}`;
    if (l) return l;
    if (u) return `=${u}`;
    return "";
  }
  return String(text ?? "");
}

function isTableCellUrlLike(value) {
  return /^(https?:\/\/|www\.|\/)/i.test(String(value || "").trim());
}

function parseTableCellLinkSyntax(cell) {
  const raw = String(cell ?? "").trim();
  const eqIdx = raw.indexOf("=");
  if (eqIdx <= 0) return null;
  const linkLabel = raw.slice(0, eqIdx).trim();
  const linkUrl = raw.slice(eqIdx + 1).trim();
  if (!linkLabel || !linkUrl || !isTableCellUrlLike(linkUrl)) return null;
  return { label: linkLabel, url: linkUrl };
}

function parseTableCellForEditor(cell) {
  const link = parseTableCellLinkSyntax(cell);
  if (link) {
    return { mode: "link", text: "", label: link.label, url: link.url };
  }
  return { mode: "text", text: String(cell ?? ""), label: "", url: "" };
}

const CONTENT_TYPE_LABELS = Object.freeze({
  [CONTENT_TYPES.PARAGRAPH]: "Paragraph",
  [CONTENT_TYPES.DATES]: "Dates (+ paragraph / list)",
  [CONTENT_TYPES.LINKS]: "Text + URL",
  [CONTENT_TYPES.FAQ]: "Questions & answers",
  [CONTENT_TYPES.LIST]: "List",
  [CONTENT_TYPES.PARAGRAPH_LIST]: "Paragraph + list",
  [CONTENT_TYPES.TABLE]: "Table (+ text & links)",
  [CONTENT_TYPES.BLOCKS]: "Multiple blocks (advanced)",
  [CONTENT_TYPES.MIXED]: "Mixed / advanced"
});

  global.SectionEditorModel = {
  CONTENT_TYPES,
  CONTENT_TYPE_LABELS,
  DISPLAY_SUBTYPES,
  ROW_DISPLAYS,
  normalizeDisplaySubtype,
  normalizeRowDisplay,
  normalizePageState,
  splitSectionHeaderControls,
  splitRowDisplayToken,
  appendRowDisplayToken,
  normalizeEditorText,
  parseSectionsFromText,
  parseTextToEditorSections,
  compileEditorSectionsToText,
  createEmptySection,
  defaultPayloadForType,
  isVisualEditorSafeForText,
  analyzeVisualEditorSafety,
  analyzeSectionEditorSafety,
  repairEditorText,
  parseFlexibleSectionBlocks,
  compileFlexibleSectionBlocks,
  ALLOWED_RICH_COLORS,
  newSectionId,
  detectContentType,
  compileSectionBody,
  parseTableSection,
  compileTableSection,
  defaultTablePayload,
  normalizeTableGrid,
  isPureTableBlocks,
  defaultTableGrid,
  parseTableCellForEditor,
  compileTableCellFromEditor,
  parseTableCellLinkSyntax,
  expandImportantLinkRows,
  parseLinkRows,
  parseLinkRow,
  compileLinkRow
};
})(typeof window !== "undefined" ? window : globalThis);
