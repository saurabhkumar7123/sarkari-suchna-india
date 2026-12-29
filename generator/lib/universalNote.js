"use strict";

const { escapeHtml } = require("../../server/utils/escapeHtml");

/** Shared copy for Vacancy Details and General Pages. */
const UNIVERSAL_NOTE_LABEL = "Note-";
const UNIVERSAL_NOTE_BODY =
  "किसी भी योजना, भर्ती या अन्य जानकारी के लिए आवेदन करने अथवा लाभ प्राप्त करने से पहले संबंधित विभाग की आधिकारिक वेबसाइट पर उपलब्ध दिशा-निर्देशों और पात्रता संबंधी जानकारी को ध्यानपूर्वक पढ़ लें।";
const UNIVERSAL_NOTE_TEXT = `${UNIVERSAL_NOTE_LABEL} ${UNIVERSAL_NOTE_BODY}`;
const UNIVERSAL_NOTE_CLASS = "universal-note";

function renderUniversalNoteHtml() {
  return `<aside class="${UNIVERSAL_NOTE_CLASS}" role="note">
  <p class="universal-note__text"><strong class="universal-note__label">${escapeHtml(UNIVERSAL_NOTE_LABEL)}</strong> ${escapeHtml(UNIVERSAL_NOTE_BODY)}</p>
</aside>`;
}

function isVacancyLikePage(html) {
  const source = String(html || "");
  return (
    /<body\b[^>]*\bpage-vacancy\b/i.test(source) ||
    /vacancy-details\.css/i.test(source) ||
    /class=["'][^"']*\bjob-container\b/i.test(source) ||
    /class=["'][^"']*\bjob-title\b/i.test(source)
  );
}

function stripUniversalNotes(html) {
  return String(html || "").replace(/<aside\b[^>]*\buniversal-note\b[^>]*>[\s\S]*?<\/aside>/gi, "");
}

function countUniversalNotes(html) {
  const matches = String(html || "").match(/<aside\b[^>]*\buniversal-note\b[^>]*>/gi);
  return matches ? matches.length : 0;
}

function sectionTitleKey(titleHtml) {
  return String(titleHtml || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[➜→]/g, " ")
    .replace(/\s+/g, "")
    .trim()
    .toLowerCase();
}

function isImportantLinksTitleKey(key) {
  const normalized = String(key || "").replace(/importnant/g, "important");
  return /importantlinks?/.test(normalized);
}

function isImportantLinksNoteTarget(sectionName) {
  const key = String(sectionName || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[➜→]/g, " ")
    .replace(/\s+/g, "")
    .trim()
    .toLowerCase();
  return isImportantLinksTitleKey(key);
}

function classListHasCard(openTag) {
  const classMatch = String(openTag || "").match(/\bclass=["']([^"']*)["']/i);
  if (!classMatch) return false;
  return classMatch[1].split(/\s+/).includes("card");
}

function findFirstImportantLinksCardIndex(html) {
  const source = String(html || "");
  const titleRe = /<h2\b[^>]*\bsection-title\b[^>]*>[\s\S]*?<\/h2>/gi;
  let match;
  while ((match = titleRe.exec(source))) {
    if (!isImportantLinksTitleKey(sectionTitleKey(match[0]))) continue;
    const before = source.slice(0, match.index);
    const openRe = /<(?:div|section)\b[^>]*>/gi;
    let lastCardIdx = -1;
    let openMatch;
    while ((openMatch = openRe.exec(before))) {
      if (classListHasCard(openMatch[0])) lastCardIdx = openMatch.index;
    }
    if (lastCardIdx >= 0) return lastCardIdx;
  }
  return -1;
}

/**
 * Insert the shared note once, immediately above the first Important Links card.
 * Safe to run on newly generated HTML and on already published pages.
 */
function injectUniversalNoteIntoHtml(html) {
  const source = String(html || "");
  if (!source || !isVacancyLikePage(source)) return source;

  const cardIdx = findFirstImportantLinksCardIndex(source);
  const existing = countUniversalNotes(source);

  if (cardIdx < 0) {
    if (existing <= 1) return source;
    let kept = false;
    return source.replace(/<aside\b[^>]*\buniversal-note\b[^>]*>[\s\S]*?<\/aside>/gi, (note) => {
      if (kept) return "";
      kept = true;
      return note;
    });
  }

  if (existing === 1) {
    const noteIdx = source.search(/<aside\b[^>]*\buniversal-note\b[^>]*>/i);
    if (noteIdx >= 0 && noteIdx < cardIdx) return source;
  }

  const cleaned = existing ? stripUniversalNotes(source) : source;
  const insertAt = findFirstImportantLinksCardIndex(cleaned);
  if (insertAt < 0) return cleaned;
  return `${cleaned.slice(0, insertAt)}${renderUniversalNoteHtml()}\n      ${cleaned.slice(insertAt)}`;
}

module.exports = {
  UNIVERSAL_NOTE_LABEL,
  UNIVERSAL_NOTE_BODY,
  UNIVERSAL_NOTE_TEXT,
  UNIVERSAL_NOTE_CLASS,
  renderUniversalNoteHtml,
  injectUniversalNoteIntoHtml,
  findFirstImportantLinksCardIndex,
  countUniversalNotes,
  isImportantLinksNoteTarget
};
