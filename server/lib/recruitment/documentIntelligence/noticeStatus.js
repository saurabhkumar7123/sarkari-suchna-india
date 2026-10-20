"use strict";

/**
 * What the notice itself says about the admit card and the exam-city intimation.
 *
 * Deterministic and evidence-based. A release is reported only when a sentence about the
 * admit card states that it is already available; future wording ("will tentatively be
 * available …") is ANNOUNCED, never RELEASED. An exam-city intimation is a separate
 * document and never counts as an admit card release. Mixed statements → CONFLICTING.
 */

const { findDates } = require("./dates");

const STATUS = Object.freeze({
  RELEASED: "released",
  AVAILABLE: "available",
  AVAILABLE_FROM: "available_from",
  ANNOUNCED: "announced",
  CONFLICTING: "conflicting",
  NOT_STATED: "not_stated"
});

const ADMIT = String.raw`(?:e[- ]?)?admit cards?|admission certificates?|hall tickets?|call letters?|प्रवेश[- ]?पत्र`;
const CITY = String.raw`city of exam(?:ination)?|exam(?:ination)? city(?: details| intimation(?: slips?)?| slips?)?|city intimation(?: slips?)?|परीक्षा (?:शहर|नगर)`;

// Present-tense availability. "are available" alone is not enough ("instructions … are available in the notice").
const NOW = String.raw`(?:has|have) been (?:released|issued|uploaded|hosted|made available)|(?:is|are) now (?:available|released|live|uploaded|hosted)|(?:is|are) (?:now )?available for download|(?:is|are) (?:released|uploaded|hosted|live)\b|can (?:now )?be (?:downloaded|viewed)|जारी कर (?:दिया|दिए) (?:गया|गए)|उपलब्ध (?:है|हैं|करा दिए गए)`;
const LATER = String.raw`(?:will|shall|would)(?: \S+){0,3}? (?:be )?(?:made )?(?:available|released|issued|uploaded|hosted|placed|displayed)|(?:is|are) (?:likely|expected|scheduled|proposed) to be (?:released|issued|uploaded|made available|available)|to be (?:released|issued|uploaded|made available)|जारी (?:किया|किए) (?:जाएगा|जाएंगे|जायेगा|जायेंगे)|उपलब्ध (?:होगा|होंगे|कराया जाएगा|कराए जाएंगे)`;
const GAP = (n, stop) => (stop ? String.raw`(?:(?!${stop})[^.]){0,${n}}?` : `[^.]{0,${n}}?`);

const ADMIT_NOW_RE = new RegExp(`(?:${ADMIT})${GAP(80, String.raw`city|\bwill\b|\bshall\b`)}\\s(?:${NOW})|(?:has|have) (?:been )?(?:released|issued|uploaded)${GAP(40, "city")}\\s(?:${ADMIT})|(?:can|may) now download${GAP(30, "city")}\\s(?:${ADMIT})`, "iu");
const ADMIT_LATER_RE = new RegExp(`(?:${ADMIT})${GAP(120, "city")}\\s(?:${LATER})|(?:will|shall) (?:\\S+ ){0,2}(?:release|issue|upload)${GAP(40, "city")}\\s(?:${ADMIT})|will be able to download${GAP(30, "city")}\\s(?:${ADMIT})`, "iu");
const CITY_NOW_RE = new RegExp(`(?:${CITY})${GAP(60, String.raw`\bwill\b|\bshall\b`)}\\s(?:${NOW})|(?:can|may) (?:now )?(?:view|check|see|download) (?:their |the |your )?(?:${CITY})`, "iu");
const CITY_LATER_RE = new RegExp(`(?:${CITY})${GAP(80)}\\s(?:${LATER})|will be able to (?:view|check|see|download) (?:their |the |your )?(?:${CITY})`, "iu");
const FROM_DATE_RE = /^[^.]{0,40}?\bfrom\s+(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})/iu;

function sentencesOf(pages) {
  const out = [];
  for (const p of pages || []) {
    const text = String((p && p.text) || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    for (const s of text.split(/(?<=[.;!?।])\s+(?=[^a-z])|\s(?=\d{1,2}\.\s+\S)/u)) {
      if (s.trim()) out.push({ page: p.page_number || null, text: s.trim() });
    }
  }
  return out;
}

const clip = (s) => (s.length > 300 ? `${s.slice(0, 297)}…` : s);

function firstMatch(sentences, re) {
  for (const s of sentences) {
    const m = re.exec(s.text);
    if (m) {
      const start = Math.max(0, m.index - 120);
      const end = Math.min(s.text.length, m.index + m[0].length + 120);
      const evidence = `${start > 0 ? "…" : ""}${s.text.slice(start, end)}${end < s.text.length ? "…" : ""}`;
      return { page: s.page, evidence: clip(evidence), match: m[0], rest: s.text.slice(m.index + m[0].length) };
    }
  }
  return null;
}

/**
 * @param {Array<{ page_number?: number, text: string }>} pages
 * @returns {{ admitCard: { status: string, page: number|null, evidence: string|null }, cityIntimation: { status: string, page: number|null, evidence: string|null, fromDate: string|null } }}
 */
function detectNoticeStatus(pages) {
  const sentences = sentencesOf(pages);
  const admitNow = firstMatch(sentences, ADMIT_NOW_RE);
  const admitLater = firstMatch(sentences, ADMIT_LATER_RE);
  let admitCard = { status: STATUS.NOT_STATED, page: null, evidence: null };
  if (admitNow && admitLater) admitCard = { status: STATUS.CONFLICTING, page: admitNow.page, evidence: admitNow.evidence, otherPage: admitLater.page, otherEvidence: admitLater.evidence };
  else if (admitNow) admitCard = { status: STATUS.RELEASED, page: admitNow.page, evidence: admitNow.evidence };
  else if (admitLater) admitCard = { status: STATUS.ANNOUNCED, page: admitLater.page, evidence: admitLater.evidence };

  const cityNow = firstMatch(sentences, CITY_NOW_RE);
  const cityLater = cityNow ? null : firstMatch(sentences, CITY_LATER_RE);
  let cityIntimation = { status: STATUS.NOT_STATED, page: null, evidence: null, fromDate: null };
  if (cityNow) {
    const from = FROM_DATE_RE.exec(cityNow.rest);
    const fromDate = from && findDates(from[1]).some((d) => d.valid) ? from[1] : null;
    cityIntimation = { status: fromDate ? STATUS.AVAILABLE_FROM : STATUS.AVAILABLE, page: cityNow.page, evidence: cityNow.evidence, fromDate };
  } else if (cityLater) {
    cityIntimation = { status: STATUS.ANNOUNCED, page: cityLater.page, evidence: cityLater.evidence, fromDate: null };
  }
  return { admitCard, cityIntimation };
}

const URL_RE = /https?:\/\/|www\./iu;
const LINK_DEAD_AFTER_RE =
  /^\S*?[\s)\]'"’,]{0,6}(?:will not be (?:functional|operational|available|valid|accessible)|(?:is|are) not (?:functional|operational|working)|(?:is|are) no longer (?:functional|operational|in use|available|valid|active|accessible)|(?:has|have) been (?:discontinued|deactivated|closed|shut down)|(?:is|stands) discontinued|will not work|will cease to (?:function|work|operate)|अब (?:कार्यशील|उपलब्ध) नहीं)/iu;
const LINK_DEAD_BEFORE_RE =
  /(?:old|older|earlier|previous|erstwhile|former|discontinued|defunct|obsolete)\s+(?:official\s+)?(?:web\s?site|portal|url|link)\s*(?:\(|:|i\.e\.,?|viz\.?)?\s*$|पुरानी वेब ?साइट\s*\(?\s*$/iu;

function hostPathOf(url) {
  return String(url || "").trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "").toLowerCase();
}

/**
 * The notice's own statement that a link is old / non-functional, judged only from the
 * words right next to that link in its verbatim evidence (no network check).
 * @param {{ value?: string, evidence?: string|null, page?: number|null }} item
 * @returns {{ page: number|null, evidence: string }|null}
 */
function deadLinkStatement(item) {
  const evidence = String((item && item.evidence) || "");
  const needle = hostPathOf(item && item.value).split("/")[0];
  if (!evidence || !needle) return null;
  const lower = evidence.toLowerCase();
  let from = 0;
  for (let idx = lower.indexOf(needle, from); idx !== -1; idx = lower.indexOf(needle, from)) {
    from = idx + needle.length;
    // Words before this link's own scheme, cut after any earlier link.
    let before = evidence.slice(Math.max(0, idx - 80), idx).replace(/(?:https?:\/\/)?(?:www\.)?$/i, "");
    const lastUrl = Math.max(before.toLowerCase().lastIndexOf("http"), before.toLowerCase().lastIndexOf("www."));
    if (lastUrl > -1) before = before.slice(lastUrl).replace(/^\S+/, "");
    let after = evidence.slice(from, from + 80);
    const nextUrl = after.search(URL_RE);
    if (nextUrl > -1) after = after.slice(0, nextUrl);
    if (LINK_DEAD_AFTER_RE.test(after) || LINK_DEAD_BEFORE_RE.test(before.replace(/\s+/g, " "))) {
      return { page: item.page || null, evidence: clip(evidence) };
    }
  }
  return null;
}

module.exports = { NOTICE_STATUS: STATUS, detectNoticeStatus, deadLinkStatement };
