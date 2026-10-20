"use strict";

/**
 * Authoritative document-type classifier for official recruitment documents.
 *
 * Zones (most → least authoritative):
 *   head   first meaningful lines of page 1 (+ page-1 headings) after removing
 *          letterhead, disclaimers, publication stamps and browser print chrome
 *   title  source / listing title          url   source URL path
 *   lead   rest of the first ~2500 characters of page 1
 *   body   every other line (capped — procedural mentions such as "answer keys
 *          will be uploaded" inside a notification never decide the type)
 *
 * Decision:
 *   1. Update types (CORRIGENDUM / APPLICATION_UPDATE / VACANCY_UPDATE) anchored
 *      in head or title override, because an update always refers back to the
 *      original recruitment.
 *   2. Otherwise the strongest anchored (head/title) type wins; near-ties use
 *      PRECEDENCE. A full notification (application, fee, age, qualification,
 *      vacancy, selection sections) is NEW_RECRUITMENT even when its head only
 *      says "NOTICE".
 *   3. Without anchors, lead/structure decide; body-only signals give at most
 *      low confidence. No text at all → UNKNOWN.
 * Works on Unicode-normalized text so Hindi notices classify too.
 */

const { normalizeUnicodeText } = require("./unicodeText");

const DOCUMENT_TYPES = Object.freeze({
  NEW_RECRUITMENT: "NEW_RECRUITMENT",
  EXAM_NOTICE: "EXAM_NOTICE",
  APPLICATION_UPDATE: "APPLICATION_UPDATE",
  ADMIT_CARD: "ADMIT_CARD",
  CITY_INTIMATION: "CITY_INTIMATION",
  ANSWER_KEY: "ANSWER_KEY",
  ANSWER_KEY_OBJECTION: "ANSWER_KEY_OBJECTION",
  RESULT: "RESULT",
  FINAL_RESULT: "FINAL_RESULT",
  SCORECARD: "SCORECARD",
  CUTOFF: "CUTOFF",
  MERIT_LIST: "MERIT_LIST",
  CORRIGENDUM: "CORRIGENDUM",
  VACANCY_UPDATE: "VACANCY_UPDATE",
  SYLLABUS: "SYLLABUS",
  DOCUMENT_VERIFICATION: "DOCUMENT_VERIFICATION",
  JOINING: "JOINING",
  OTHER_RECRUITMENT_UPDATE: "OTHER_RECRUITMENT_UPDATE",
  IMPORTANT_NOTICE: "IMPORTANT_NOTICE",
  IRRELEVANT: "IRRELEVANT",
  UNKNOWN: "UNKNOWN"
});

const T = DOCUMENT_TYPES;

const UPDATE_TYPES = Object.freeze(new Set([T.CORRIGENDUM, T.APPLICATION_UPDATE, T.VACANCY_UPDATE]));

/** Tie-break order when several anchored types are comparably strong. */
const PRECEDENCE = Object.freeze([
  T.CORRIGENDUM,
  T.APPLICATION_UPDATE,
  T.VACANCY_UPDATE,
  T.FINAL_RESULT,
  T.ANSWER_KEY_OBJECTION,
  T.ANSWER_KEY,
  T.CUTOFF,
  T.SCORECARD,
  T.MERIT_LIST,
  T.RESULT,
  T.ADMIT_CARD,
  T.CITY_INTIMATION,
  T.DOCUMENT_VERIFICATION,
  T.JOINING,
  T.EXAM_NOTICE,
  T.SYLLABUS,
  T.OTHER_RECRUITMENT_UPDATE,
  T.NEW_RECRUITMENT,
  T.IMPORTANT_NOTICE,
  T.IRRELEVANT,
  T.UNKNOWN
]);

const LIFECYCLE_EVENT_BY_TYPE = Object.freeze({
  [T.NEW_RECRUITMENT]: "notification",
  [T.APPLICATION_UPDATE]: "correction",
  [T.CORRIGENDUM]: "correction",
  [T.VACANCY_UPDATE]: "correction",
  [T.ADMIT_CARD]: "admit_card",
  [T.EXAM_NOTICE]: "exam_date",
  [T.CITY_INTIMATION]: "city_intimation",
  [T.ANSWER_KEY]: "answer_key",
  [T.ANSWER_KEY_OBJECTION]: "objection",
  [T.RESULT]: "result",
  [T.SCORECARD]: "result",
  [T.CUTOFF]: "result",
  [T.FINAL_RESULT]: "final_result",
  [T.MERIT_LIST]: "result",
  [T.DOCUMENT_VERIFICATION]: "dv",
  [T.JOINING]: "joining",
  [T.SYLLABUS]: "unknown",
  [T.OTHER_RECRUITMENT_UPDATE]: "unknown",
  [T.IMPORTANT_NOTICE]: "unknown",
  [T.IRRELEVANT]: "unknown",
  [T.UNKNOWN]: "unknown"
});

/** Stage types whose mention inside another document is usually procedural. */
const LIFECYCLE_STAGE_TYPES = Object.freeze(
  new Set([T.ADMIT_CARD, T.CITY_INTIMATION, T.ANSWER_KEY, T.ANSWER_KEY_OBJECTION, T.RESULT, T.FINAL_RESULT, T.SCORECARD, T.CUTOFF, T.MERIT_LIST, T.DOCUMENT_VERIFICATION, T.JOINING])
);

const B = "(?<![\\p{L}\\p{M}\\p{N}])";
const E = "(?![\\p{L}\\p{M}\\p{N}])";

function rx(body) {
  return new RegExp(`${B}(?:${body})${E}`, "u");
}

/** Rules run on normalizeUnicodeText output (lowercase, punctuation → space). */
const RULES = Object.freeze([
  { id: "corrigendum", type: T.CORRIGENDUM, re: rx("corrigendum|corrigenda|errata|erratum|addendum|शुद्धिपत्र|शुद्धि पत्र|शुद्धि पत्रक|संशोधन सूचना|संशोधित सूचना") },
  {
    id: "revised-notification",
    type: T.CORRIGENDUM,
    re: rx("revised (?:notification|advertisement|notice of advertisement|detailed advertisement)|amendment (?:to|in) (?:the )?(?:notification|advertisement)|संशोधित (?:विज्ञापन|विज्ञप्ति|अधिसूचना)")
  },
  {
    id: "date-extension",
    type: T.APPLICATION_UPDATE,
    re: rx(
      "(?:last|closing) date (?:\\S+ ){0,6}(?:extended|extension|is extended|has been extended)|extension (?:of|in) (?:the )?(?:last|closing) date|date (?:of |for )?(?:online )?(?:application|registration|submission) (?:\\S+ ){0,4}extended|(?:अंतिम|अन्तिम) (?:तिथि|तारीख|दिनांक) (?:\\S+ ){0,3}(?:विस्तार|बढ़ाई|बढ़ाया|बढ़ाने)|तिथि (?:में )?(?:विस्तार|वृद्धि)"
    )
  },
  {
    id: "application-window",
    type: T.APPLICATION_UPDATE,
    re: rx(
      "re ?open(?:ing|ed)? (?:of )?(?:the )?(?:online )?(?:application|registration)|(?:correction|edit|modification) window (?:\\S+ ){0,10}(?:open|opened|reopened|live|rescheduled|extended|available)|window for (?:\\S+ ){0,6}(?:correction|modification|edit)(?: \\S+){0,12} (?:rescheduled|extended|reopened|now be made live|is open|will be open|will open|opened)|online correction (?:facility|window)|आवेदन पत्र में संशोधन"
    )
  },
  {
    id: "vacancy-update",
    type: T.VACANCY_UPDATE,
    re: rx(
      "tentative vacanc(?:y|ies)|revised vacanc(?:y|ies)|vacancy position|(?:increase|decrease|reduction|change|addition) (?:in|of) (?:the )?(?:number of )?(?:vacanc(?:y|ies)|posts)|(?:state|zone|category|post|force) ?wise vacanc(?:y|ies)|vacancy details? (?:for|of)|रिक्तियों में (?:वृद्धि|संशोधन|परिवर्तन)|संशोधित रिक्तियां|पदों की संख्या में (?:वृद्धि|कमी)|अस्थायी रिक्तियां"
    )
  },
  { id: "admit-card", type: T.ADMIT_CARD, re: rx("admit cards?|e admit cards?|hall tickets?|call letters?|admission certificates?|admission certificate s|प्रवेश पत्र|ई प्रवेश पत्र") },
  { id: "city-intimation", type: T.CITY_INTIMATION, re: rx("(?:exam |examination )?city intimation(?: slip)?|exam city slip|advance city intimation|city of exam(?:ination)?|परीक्षा शहर") },
  {
    id: "exam-schedule",
    type: T.EXAM_NOTICE,
    re: rx(
      "exam(?:ination)? (?:date|dates|schedule|calendar)|schedule (?:of|for) (?:the )?exam(?:ination)?|date of exam(?:ination)?|postpone(?:ment|d)? (?:of )?(?:the )?exam(?:ination)?|re ?schedul(?:ed|ing) (?:of )?(?:the )?exam(?:ination)?|परीक्षा (?:तिथि|कार्यक्रम)"
    )
  },
  { id: "final-answer-key", type: T.ANSWER_KEY, subtype: "final", re: rx("final answer keys?|(?:अंतिम|अन्तिम) उत्तर कुंजी|(?:अंतिम|अन्तिम) उत्तर कुंजियां") },
  { id: "answer-key", type: T.ANSWER_KEY, re: rx("(?:tentative |provisional |revised )?answer keys?|उत्तर कुंजी|उत्तर कुंजियां|उत्तर कुंजियाँ|आंसर की") },
  {
    id: "answer-key-objection",
    type: T.ANSWER_KEY_OBJECTION,
    re: rx(
      "objections? (?:\\S+ ){0,3}(?:answer keys?|questions?)|challeng(?:e|ing) (?:\\S+ ){0,2}answer keys?|representation (?:\\S+ ){0,2}answer keys?|raise objections?|objection (?:window|link|tracker)|उत्तर कुंजी पर आपत्ति|आपत्ति दर्ज"
    )
  },
  { id: "objection-generic", type: T.ANSWER_KEY_OBJECTION, weak: true, re: rx("objections? window open|submission of objections?") },
  {
    id: "final-result",
    type: T.FINAL_RESULT,
    re: rx("final results?|final selection(?: list)?|final select list|finally (?:selected|recommended)|recommended candidates|(?:अंतिम|अन्तिम) (?:परिणाम|परीक्षाफल|चयन|चयन सूची)")
  },
  { id: "result", type: T.RESULT, generic: true, re: rx("results?|declaration of results?|परिणाम|परीक्षाफल|रिजल्ट") },
  { id: "provisional-result", type: T.RESULT, re: rx("provisional results?|qualified candidates|shortlisted candidates|list of (?:qualified|shortlisted) candidates|candidates (?:qualified|shortlisted) for") },
  {
    id: "scorecard",
    type: T.SCORECARD,
    re: rx("score ?cards?|marks (?:obtained|secured)|marks of (?:the )?(?:qualified|recommended|non ?recommended|selected|shortlisted|all) candidates|marks statement|अंक पत्र|प्राप्तांक")
  },
  { id: "cutoff", type: T.CUTOFF, re: rx("cut ?off(?: marks)?|कट ऑफ|कटऑफ") },
  { id: "merit-list", type: T.MERIT_LIST, re: rx("merit lists?|select list|मेरिट सूची|योग्यता सूची") },
  {
    id: "document-verification",
    type: T.DOCUMENT_VERIFICATION,
    re: rx("document verification|verification of documents|dv schedule|दस्तावेज सत्यापन|अभिलेख सत्यापन|प्रमाण पत्रों का सत्यापन")
  },
  { id: "joining", type: T.JOINING, re: rx("joining (?:letter|report|instructions?)|appointment letters?|offer of appointment|नियुक्ति पत्र") },
  { id: "syllabus", type: T.SYLLABUS, re: rx("syllabus|exam(?:ination)? pattern|scheme of (?:the )?(?:written )?exam(?:ination)?|पाठ्यक्रम|परीक्षा योजना|परीक्षा का पैटर्न") },
  { id: "medical", type: T.OTHER_RECRUITMENT_UPDATE, subtype: "medical", re: rx("medical exam(?:ination)?|detailed medical|dme|rme|चिकित्सा परीक्षण") },
  {
    id: "physical-test",
    type: T.OTHER_RECRUITMENT_UPDATE,
    subtype: "physical_test",
    re: rx("physical (?:efficiency|standard|measurement|endurance) tests?|pet pst|शारीरिक (?:दक्षता|मानक) परीक्षा")
  },
  { id: "skill-test", type: T.OTHER_RECRUITMENT_UPDATE, subtype: "skill_test", re: rx("skill tests?|typing tests?|interview schedule|personality test|साक्षात्कार") },
  {
    id: "recruitment-notification",
    type: T.NEW_RECRUITMENT,
    re: rx(
      "recruitment notification|detailed advertisement|detailed notification|notification for recruitment|advertisement for (?:the )?recruitment|employment notice|centralised employment notice|vacancy (?:notice|circular)|भर्ती (?:विज्ञापन|अधिसूचना)|विज्ञापन संख्या"
    )
  },
  {
    id: "applications-invited",
    type: T.NEW_RECRUITMENT,
    re: rx(
      "(?:online )?applications? (?:are |is )?invited|invites? (?:online )?applications?|apply online (?:for|from)|submission of (?:the )?online applications?(?: form)?|receipt of (?:the )?online applications?|online applications? (?:form )?(?:will be|are|is) (?:accepted|received)|open competitive exam(?:ination)? for recruitment|ऑनलाइन आवेदन (?:पत्र )?आमंत्रित|आवेदन (?:पत्र )?आमंत्रित"
    )
  },
  { id: "short-notification", type: T.NEW_RECRUITMENT, subtype: "short", re: rx("short (?:notification|notice)|brief (?:notification|advertisement)|संक्षिप्त विज्ञापन") },
  { id: "recruitment-year", type: T.NEW_RECRUITMENT, weak: true, re: rx("recruitment (?:19|20)\\d{2}|भर्ती (?:19|20)\\d{2}|recruitment to the posts? of") },
  { id: "important-notice", type: T.IMPORTANT_NOTICE, re: rx("important notice|महत्वपूर्ण सूचना|आवश्यक सूचना") },
  {
    id: "irrelevant-admin",
    type: T.IRRELEVANT,
    re: rx("holiday list|tenders?|e tender|notice inviting tenders?|quotations?|auction|right to information|rti|annual report|newsletter|निविदा|सूचना का अधिकार|अवकाश सूची")
  }
]);

const RECRUITMENT_CUE_RE = rx(
  "recruitment|vacanc(?:y|ies)|candidates?|examination|exam|posts?|selection|applicants?|भर्ती|परीक्षा|अभ्यर्थी|अभ्यर्थियों|पद|पदों|चयन"
);

/**
 * Future / conditional mentions ("answer keys will be uploaded", "corrigendum, if any")
 * are procedural, not the document's purpose. Tested on a short token window around a match.
 */
const PROCEDURAL_RE =
  /(?:^| )(?:will|shall|would|may|to|can)(?: \S+){0,2} be(?: |$)|(?:^| )(?:after|before|on|upon) (?:the )?(?:declaration|publication|release|finalization|finalisation)(?: |$)|at the time of|in case of|(?:^| )if any(?: |$)|from time to time|जाएगा|जाएगी|जाएंगे|जायेगा|जायेगी|जायेंगे|जा सकता|जा सकती/u;

/** Types whose matches are never discounted as procedural (they describe the document itself). */
const PROCEDURAL_EXEMPT = Object.freeze(new Set([T.NEW_RECRUITMENT, T.SYLLABUS, T.IRRELEVANT, T.IMPORTANT_NOTICE]));

function proceduralAround(normalized, index, length) {
  const before = normalized.slice(0, index).trim().split(" ").slice(-4).join(" ");
  const after = normalized.slice(index + length).trim().split(" ").slice(0, 9).join(" ");
  return PROCEDURAL_RE.test(` ${before} `) || PROCEDURAL_RE.test(` ${after} `);
}

/** Our own publisher-template markers / local file prints — never an official source document. */
const GENERATED_TEMPLATE_RE = /\[section:\s*[a-z]/gi;

/* ------------------------------------------------------------------ */
/* Line filters shared with identity extraction                         */
/* ------------------------------------------------------------------ */

const DISCLAIMER_RE =
  /(?:please contact|not collected by|are not collected|disclaimer|to be published (?:on|in) (?:the )?(?:website|employment news)|government strives|women candidates are encouraged|candidates are (?:advised|requested)|for (?:any )?(?:queries|clarifications?|grievances)|helpline|help desk|this is (?:a )?(?:system|computer) generated|no signature is required|best viewed|errors? and omissions|website (?:designed|developed|hosted|maintained)|powered by|all rights reserved|copyright|©|उम्मीदवारों को सलाह|अभ्यर्थियों को सलाह|किसी भी (?:प्रकार की )?त्रुटि)/iu;

const LETTERHEAD_RE =
  /^(?:government of [a-z ]+|govt\.? of [a-z ]+|ministry of [a-z ,&]+|department of [a-z ,&]+|भारत सरकार|[\p{L}\p{M} ]{0,20}सरकार\s*[,.]?|.*मंत्रालय.*|.*विभाग\s*[,.]?|block no\.?.*|.*(?:road|marg|complex|bhawan|bhavan|sadan),?.*\b\d{6}\b.*|.*\b\d{3}\s?\d{3}\b\s*\.?\s*$)$/iu;

const BROWSER_CHROME_RE = /^(?:\d{1,2}\/\d{1,2}\/\d{2,4},?\s+\d{1,2}:\d{2}\s*(?:am|pm)?\b.*|file:\/\/\S*.*|https?:\/\/\S+\s+\d+\/\d+|about:blank.*|page\s+\d+\s+of\s+\d+|page\s+of)$/iu;

const PUBLICATION_STAMP_RE = /^\[?\s*(?:to be published|published (?:on|in)|uploaded on)\b/iu;

function isDisclaimerLine(line) {
  return DISCLAIMER_RE.test(String(line || ""));
}

function isLetterheadLine(line) {
  const s = String(line || "").trim();
  return s.length <= 90 && LETTERHEAD_RE.test(s);
}

function isBrowserChromeLine(line) {
  return BROWSER_CHROME_RE.test(String(line || "").trim());
}

/** Lines that must never become the document title / head signal. */
function isNoiseLine(line) {
  const s = String(line || "").trim();
  if (!s) return true;
  return isDisclaimerLine(s) || isBrowserChromeLine(s) || PUBLICATION_STAMP_RE.test(s) || isLetterheadLine(s);
}

const HEAD_LINES = 14;
const HEAD_TOP_LINES = 4;
const HEAD_CHARS = 1100;
const LEAD_CHARS = 2500;

/**
 * Split page 1 into head lines (filtered, position-tagged) and lead text.
 * @returns {{ head: Array<{ text: string, top: boolean }>, leadLines: string[], restLines: string[] }}
 */
function splitFirstPage(page) {
  const text = String((page && page.text) || "");
  const headings = Array.isArray(page && page.headings) ? page.headings.map((h) => String(h).trim()).filter(Boolean) : [];
  const lines = text.split("\n").map((l) => l.trim());
  const head = [];
  let used = 0;
  let consumedTo = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    consumedTo = i + 1;
    if (!line || isNoiseLine(line)) continue;
    head.push({ text: line, top: head.length < HEAD_TOP_LINES });
    used += line.length;
    if (head.length >= HEAD_LINES || used >= HEAD_CHARS) break;
  }
  for (const h of headings) {
    if (!isNoiseLine(h) && !head.some((x) => x.text === h)) head.push({ text: h, top: true });
  }
  const leadLines = [];
  const restLines = [];
  let leadUsed = used;
  for (let i = consumedTo; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    if (leadUsed < LEAD_CHARS) {
      leadLines.push(line);
      leadUsed += line.length;
    } else {
      restLines.push(line);
    }
  }
  return { head, leadLines, restLines };
}

/* ------------------------------------------------------------------ */
/* Structural features of a full recruitment notification               */
/* ------------------------------------------------------------------ */

const STRUCTURE_FEATURES = Object.freeze([
  { id: "application", re: rx("online applications?|apply online|application forms?|ऑनलाइन आवेदन|आवेदन पत्र") },
  { id: "fee", re: rx("application fee|fee payable|examination fee|fee (?:for|of) (?:the )?application|आवेदन शुल्क|परीक्षा शुल्क") },
  { id: "age", re: rx("age limit|crucial date for (?:determining |reckoning )?(?:the )?age|age (?:as on|on)|आयु सीमा") },
  { id: "qualification", re: rx("educational qualifications?|essential qualifications?|minimum qualifications?|शैक्षिक योग्यता|शैक्षणिक (?:योग्यता|अर्हता)|शैक्षिक अर्हता") },
  { id: "vacancy", re: rx("vacanc(?:y|ies)|no of posts|number of posts|रिक्तियां|रिक्तियों|पदों की संख्या") },
  { id: "selection", re: rx("scheme of (?:the )?exam(?:ination)?|selection process|selection procedure|mode of selection|चयन प्रक्रिया") },
  { id: "how_to_apply", re: rx("how to apply|instructions for filling|last date (?:and time )?for (?:receipt|submission)|आवेदन कैसे करें") },
  { id: "pay", re: rx("pay level|pay scale|pay matrix|salary|वेतनमान|वेतन स्तर") }
]);

function structureFeatures(normalizedAll) {
  return STRUCTURE_FEATURES.filter((f) => f.re.test(normalizedAll)).map((f) => f.id);
}

/* ------------------------------------------------------------------ */
/* Scoring                                                              */
/* ------------------------------------------------------------------ */

const ZONE_WEIGHTS = Object.freeze({ headTop: 3, head: 2, title: 1.5, url: 0.5, lead: 1, body: 0.25 });
const ZONE_CAPS = Object.freeze({ head: 7.5, lead: 3, body: 1 });

function newEntry() {
  return { total: 0, head: 0, headTop: 0, title: 0, url: 0, lead: 0, body: 0, structure: 0, subtypes: new Set(), rules: new Set(), anchorRules: new Set() };
}

function scanLine(line, zone, page, scores, evidence) {
  const normalized = normalizeUnicodeText(line);
  if (!normalized) return;
  for (const rule of RULES) {
    const m = normalized.match(rule.re);
    if (!m) continue;
    const procedural = !PROCEDURAL_EXEMPT.has(rule.type) && proceduralAround(normalized, m.index, m[0].length);
    let w = ZONE_WEIGHTS[zone];
    if (rule.weak) w *= 0.5;
    if (procedural) w *= zone === "headTop" || zone === "title" ? 0.5 : 0.25;
    const entry = scores.get(rule.type) || newEntry();
    const bucket = zone === "headTop" ? "head" : zone;
    const ruleZoneKey = `${rule.id}@${bucket}`;
    if (entry.rules.has(ruleZoneKey)) continue;
    const cap = ZONE_CAPS[bucket];
    if (cap != null && entry[bucket] >= cap) continue;
    entry.rules.add(ruleZoneKey);
    entry[bucket] += w;
    if (zone === "headTop") entry.headTop += w;
    if (bucket === "head" || bucket === "title") entry.anchorRules.add(rule.id);
    entry.total += w;
    if (rule.subtype) entry.subtypes.add(rule.subtype);
    scores.set(rule.type, entry);
    if (evidence.length < 40) {
      evidence.push({
        type: rule.type,
        rule: rule.id,
        zone: bucket,
        source: bucket === "title" || bucket === "url" ? bucket : "pdf",
        page,
        matched: m[0],
        line: String(line).trim().slice(0, 200),
        procedural
      });
    }
  }
}

function urlPathText(url) {
  try {
    const u = new URL(String(url));
    return decodeURIComponent(`${u.hostname} ${u.pathname}`).replace(/[-_./]+/g, " ");
  } catch {
    return String(url || "");
  }
}

function anchored(entry) {
  return entry.head + entry.title > 0;
}

function pick(pool) {
  const max = Math.max(...pool.map(([, s]) => s.total));
  const near = pool.filter(([, s]) => s.total >= max * 0.85);
  near.sort((a, b) => PRECEDENCE.indexOf(a[0]) - PRECEDENCE.indexOf(b[0]));
  return near[0];
}

/**
 * @param {{ title?: string, url?: string, pages?: Array<{ page_number: number, text: string, headings?: string[] }>, text?: string }} input
 */
function classifyDocument(input = {}) {
  const pages =
    Array.isArray(input.pages) && input.pages.length
      ? input.pages
      : input.text
        ? [{ page_number: 1, text: String(input.text) }]
        : [];
  const scores = new Map();
  const evidence = [];

  if (input.title) scanLine(input.title, "title", null, scores, evidence);
  if (input.url) scanLine(urlPathText(input.url), "url", null, scores, evidence);

  let headText = "";
  pages.forEach((page, idx) => {
    if (idx === 0) {
      const { head, leadLines, restLines } = splitFirstPage(page);
      headText = head.map((h) => h.text).join("\n");
      for (const h of head) scanLine(h.text, h.top ? "headTop" : "head", page.page_number, scores, evidence);
      // Sentences wrap across lines in PDFs: also scan the joined head / lead text
      // (each rule still counts at most once per zone).
      scanLine(head.map((h) => h.text).join(" "), "head", page.page_number, scores, evidence);
      for (const line of leadLines) scanLine(line, "lead", page.page_number, scores, evidence);
      scanLine(leadLines.join(" "), "lead", page.page_number, scores, evidence);
      for (const line of restLines) scanLine(line, "body", page.page_number, scores, evidence);
    } else {
      for (const line of String(page.text || "").split("\n")) {
        if (line.trim() && !isNoiseLine(line)) scanLine(line, "body", page.page_number, scores, evidence);
      }
    }
  });

  const hasPdf = pages.some((p) => String(p.text || "").trim().length > 0);
  const allNormalized = normalizeUnicodeText(`${input.title || ""}\n${pages.map((p) => p.text || "").join("\n")}`);
  const recruitmentCue = RECRUITMENT_CUE_RE.test(allNormalized);
  const features = hasPdf ? structureFeatures(allNormalized) : [];
  const structureStrong = features.length >= 5;
  const structureMedium = features.length === 4;

  if (structureStrong || structureMedium) {
    const entry = scores.get(T.NEW_RECRUITMENT) || newEntry();
    entry.structure = structureStrong ? 3.5 : 1.5;
    entry.total += entry.structure;
    scores.set(T.NEW_RECRUITMENT, entry);
  }
  // Source title and document head independently naming the same type is strong agreement.
  for (const entry of scores.values()) {
    if (entry.title > 0 && entry.head > 0) entry.total += 1.5;
  }
  const allRaw = pages.map((p) => p.text || "").join("\n");
  const generatedTemplate = (allRaw.match(GENERATED_TEMPLATE_RE) || []).length >= 2;

  const result = (documentType, extra = {}) =>
    Object.freeze({
      documentType,
      subtype: extra.subtype || null,
      eventType: extra.eventType || LIFECYCLE_EVENT_BY_TYPE[documentType],
      isRecruitmentRelated: documentType !== T.IRRELEVANT && documentType !== T.UNKNOWN,
      confidence: extra.confidence || "low",
      scores: Object.freeze(Object.fromEntries([...scores.entries()].map(([t, s]) => [t, Math.round(s.total * 100) / 100]))),
      evidence: Object.freeze(evidence),
      structure: Object.freeze({ features, strong: structureStrong }),
      head: headText.slice(0, 600),
      warnings: Object.freeze(extra.warnings || []),
      pdfDriven: Boolean(extra.pdfDriven)
    });

  if (!hasPdf && !input.title && !input.url) return result(T.UNKNOWN, { confidence: "low" });
  if (generatedTemplate) {
    return result(T.UNKNOWN, { confidence: "low", pdfDriven: true, warnings: ["generated_template_document_not_official_source"] });
  }

  const related = [...scores.entries()].filter(([type]) => type !== T.IRRELEVANT);
  const irrelevant = scores.get(T.IRRELEVANT) || null;

  if (!related.length) {
    if (irrelevant || (hasPdf && !recruitmentCue)) return result(T.IRRELEVANT, { confidence: hasPdf ? "medium" : "low", pdfDriven: hasPdf });
    if (!hasPdf) return result(T.UNKNOWN, { confidence: "low" });
    return result(T.IMPORTANT_NOTICE, { confidence: "low", pdfDriven: true });
  }

  const relatedAnchored = related.filter(([, s]) => anchored(s));
  const maxRelated = Math.max(...related.map(([, s]) => s.total));
  // "Important Notice" as a listing title is a generic label, not evidence against the PDF's own head.
  const substantiveAnchored = relatedAnchored.filter(([t, s]) => !(t === T.IMPORTANT_NOTICE && s.head + s.headTop === 0));
  const maxSubstantive = Math.max(0, ...related.filter(([t, s]) => !(t === T.IMPORTANT_NOTICE && s.head + s.headTop === 0)).map(([, s]) => s.total));
  if (irrelevant && anchored(irrelevant) && !substantiveAnchored.length && irrelevant.total >= maxSubstantive) {
    return result(T.IRRELEVANT, { confidence: "medium", pdfDriven: hasPdf });
  }

  let pool;
  let route;
  const updates = relatedAnchored.filter(([t]) => UPDATE_TYPES.has(t));
  if (updates.length) {
    const appOnly = updates.every(([t]) => t === T.APPLICATION_UPDATE);
    const fromTitle = updates.some(([, s]) => s.title > 0);
    const nr = scores.get(T.NEW_RECRUITMENT);
    if (appOnly && !fromTitle && structureStrong && nr && anchored(nr) && pages.length >= 8) {
      pool = [[T.NEW_RECRUITMENT, nr]];
      route = "full_notification_lists_schedule";
    } else {
      pool = updates;
      route = "update_override";
    }
  } else if (relatedAnchored.length) {
    pool = relatedAnchored.filter(([t]) => t !== T.IMPORTANT_NOTICE);
    if (!pool.length) pool = relatedAnchored;
    const nr = scores.get(T.NEW_RECRUITMENT);
    const blocksStructure = pool.some(([t]) => t === T.SYLLABUS);
    if (structureStrong && nr && !blocksStructure && !pool.some(([t]) => t === T.NEW_RECRUITMENT)) pool.push([T.NEW_RECRUITMENT, nr]);
    if (structureStrong && nr && !blocksStructure && pages.length >= 8) {
      // A long document with every notification section is the notification itself;
      // stage words in its head are schedule lines, not its purpose.
      const nrTotal = nr.total;
      pool = pool.filter(([t, s]) => t === T.NEW_RECRUITMENT || UPDATE_TYPES.has(t) || s.headTop + s.title > nrTotal * 0.6);
    }
    const fr = scores.get(T.FINAL_RESULT);
    if (fr && anchored(fr)) {
      pool = pool.filter(([t, s]) => !(t === T.RESULT && [...s.anchorRules].every((r) => r === "result")));
    }
    route = "anchored";
  } else {
    pool = related.filter(([, s]) => s.lead > 0 || s.structure > 0);
    route = "lead";
    if (!pool.length) {
      pool = related.filter(([, s]) => s.body >= 0.5);
      route = "body";
    }
    if (!pool.length) {
      if (irrelevant && irrelevant.total > 0) return result(T.IRRELEVANT, { confidence: "low", pdfDriven: hasPdf });
      return result(recruitmentCue ? T.IMPORTANT_NOTICE : T.IRRELEVANT, { confidence: "low", pdfDriven: hasPdf });
    }
  }

  let [documentType, winner] = pool.length === 1 ? pool[0] : pick(pool);

  // "Final answer key" contains "answer key" — never let it fall into a result type.
  if (winner.anchorRules.has("final-answer-key") && documentType === T.FINAL_RESULT) {
    documentType = T.ANSWER_KEY;
    winner = scores.get(T.ANSWER_KEY);
  }

  const runnerUp = pool.filter(([type]) => type !== documentType).reduce((best, [, s]) => Math.max(best, s.total), 0);

  let confidence = "low";
  const strongAnchor = winner.headTop + winner.title >= 1.5 || (documentType === T.NEW_RECRUITMENT && structureStrong && anchored(winner));
  if (route === "update_override" || route === "anchored" || route === "full_notification_lists_schedule") {
    if (strongAnchor && winner.total >= 2.5 && runnerUp < winner.total * 0.6) confidence = "high";
    else confidence = "medium";
  } else if (route === "lead") {
    confidence = winner.total >= 2 ? "medium" : "low";
  }
  if (!hasPdf && confidence === "high") confidence = "medium";
  if (documentType === T.IMPORTANT_NOTICE && confidence === "high") confidence = "medium";

  let subtype = null;
  if (winner.subtypes.size) subtype = [...winner.subtypes][0];

  let eventType = LIFECYCLE_EVENT_BY_TYPE[documentType];
  if (documentType === T.NEW_RECRUITMENT && subtype === "short") eventType = "short_notification";
  if (documentType === T.OTHER_RECRUITMENT_UPDATE && subtype === "medical") eventType = "medical";

  return result(documentType, {
    subtype,
    eventType,
    confidence,
    pdfDriven: hasPdf && (winner.head > 0 || winner.lead > 0 || winner.body > 0 || winner.structure > 0)
  });
}

/** Map a product/lifecycle event type string back to a document type (best effort). */
function documentTypeFromEventType(eventType) {
  const e = String(eventType || "").toLowerCase();
  const map = {
    notification: T.NEW_RECRUITMENT,
    short_notification: T.NEW_RECRUITMENT,
    correction: T.CORRIGENDUM,
    admit_card: T.ADMIT_CARD,
    exam_date: T.EXAM_NOTICE,
    city_intimation: T.CITY_INTIMATION,
    answer_key: T.ANSWER_KEY,
    objection: T.ANSWER_KEY_OBJECTION,
    result: T.RESULT,
    final_result: T.FINAL_RESULT,
    dv: T.DOCUMENT_VERIFICATION,
    medical: T.OTHER_RECRUITMENT_UPDATE,
    joining: T.JOINING
  };
  return map[e] || T.OTHER_RECRUITMENT_UPDATE;
}

module.exports = {
  DOCUMENT_TYPES,
  UPDATE_TYPES,
  PRECEDENCE,
  LIFECYCLE_EVENT_BY_TYPE,
  classifyDocument,
  documentTypeFromEventType,
  splitFirstPage,
  isNoiseLine,
  isDisclaimerLine,
  isLetterheadLine,
  isBrowserChromeLine
};
