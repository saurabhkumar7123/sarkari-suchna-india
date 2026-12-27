"use strict";

/**
 * Important Links canonical format: Text=URL
 * Old Text + Button Text + URL and Hindi/English multi-button lines expand
 * into one Text=URL row per destination so no URL is dropped.
 */

function isUrlLike(value) {
  return /^(https?:\/\/|www\.|\/)/i.test(String(value || "").trim());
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

function parsePipeLinkActions(rawLine) {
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

/**
 * Expand one Important Links source line into Text + URL rows.
 * Returns null when the line is not a URL link row (status/colon rows stay intact).
 * @param {string} line
 * @returns {Array<{ label: string, url: string }> | null}
 */
function expandImportantLinkRows(line) {
  const raw = String(line ?? "").trim();
  if (!raw) return null;

  if (isUrlLike(raw) && !raw.includes("=")) {
    return [{ label: raw, url: raw }];
  }

  const piped = parsePipeLinkActions(raw);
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

function compileImportantLinkRow(row) {
  if (row?.mode === "multi" && Array.isArray(row.actions) && row.actions.length) {
    return row.actions
      .map((action) => compileImportantLinkRow({
        label: importantLinkCardText(row.label, action.buttonText || action.label),
        url: action.url
      }))
      .filter(Boolean)
      .join("\n");
  }

  const label = String(row?.label || row?.text || "").trim();
  const url = String(row?.url || "").trim();
  if (!label && !url) return "";
  if (!url) return label;
  return `${label || "Link"}=${url}`;
}

function normalizeImportantLinkLine(line) {
  const expanded = expandImportantLinkRows(line);
  if (!expanded) return [String(line ?? "")];
  return expanded.map((row) => compileImportantLinkRow(row)).filter(Boolean);
}

function normalizeImportantLinkLines(text) {
  return String(text ?? "")
    .split("\n")
    .flatMap((line) => {
      if (!String(line || "").trim()) return [line];
      return normalizeImportantLinkLine(line);
    })
    .join("\n");
}

const LINK_TONES = [
  { tone: "apply", test: /apply/ },
  { tone: "reg", test: /otr|regist/ },
  { tone: "pdf", test: /pdf|notification|download/ },
  { tone: "web", test: /website|official/ },
  { tone: "admit", test: /admit/ },
  { tone: "result", test: /result/ },
  { tone: "key", test: /answer/ },
  { tone: "syllabus", test: /syllabus/ }
];

const LINK_ICONS = {
  apply: "fa-pen",
  reg: "fa-id-card",
  pdf: "fa-file-pdf",
  web: "fa-globe",
  admit: "fa-id-badge",
  result: "fa-square-poll-vertical",
  key: "fa-key",
  syllabus: "fa-book-open",
  default: "fa-link"
};

function importantLinkTone(label) {
  const key = String(label || "").trim().toLowerCase();
  const match = LINK_TONES.find((entry) => entry.test.test(key));
  return match ? match.tone : "default";
}

function importantLinkIcon(tone) {
  return LINK_ICONS[tone] || LINK_ICONS.default;
}

module.exports = {
  isUrlLike,
  isGenericLinkButton,
  importantLinkCardText,
  parsePipeLinkActions,
  expandImportantLinkRows,
  compileImportantLinkRow,
  normalizeImportantLinkLine,
  normalizeImportantLinkLines,
  importantLinkTone,
  importantLinkIcon
};
