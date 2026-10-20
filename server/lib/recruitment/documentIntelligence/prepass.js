"use strict";

/**
 * Deterministic pre-pass over page-tagged document text.
 *
 * Runs before any AI call: identity candidates, classification, labelled
 * dates, fees, vacancy counts, URLs and per-page relevance. Selects which
 * pages are sent to the model (identity / dates / fee / vacancy / link pages
 * are always kept) and renders compact page-tagged prompt text.
 */

const { findDates } = require("./dates");
const { extractIdentity, extractLabelledNumbers, extractVacancyCount } = require("./identityExtraction");
const { classifyDocument } = require("./documentClassifier");
const { toAsciiDigits } = require("./unicodeText");
const { extractLabelledSignals } = require("./labelledSignals");
const layout = require("./dateTableLayout");

const FEE_RE = /(?:₹|rs\.?|inr|रु\.?|रुपये|रुपए)\s*([0-9][0-9,]*(?:\.\d{1,2})?)\s*(?:\/-)?|([0-9][0-9,]*)\s*(?:\/-\s*)?(?:rupees|रुपये|रुपए)/giu;
const AGE_RE = /(\d{2})\s*(?:years?|yrs?|वर्ष)|age\s*limit|आयु\s*सीमा|minimum\s+age|maximum\s+age/iu;
const ELIGIBILITY_RE = /eligibility|qualification|शैक्षिक\s*योग्यता|अर्हता|degree|graduat|matric|10\+2|intermediate/iu;
const SELECTION_RE = /selection\s+process|scheme\s+of\s+exam|चयन\s+प्रक्रिया|written\s+exam|interview|skill\s+test/iu;
const HOW_TO_APPLY_RE = /how\s+to\s+apply|procedure\s+(?:for|of)\s+(?:submitting|applying|online\s+application)|आवेदन\s+कैसे|आवेदन\s+की\s+प्रक्रिया/iu;
const DOCUMENTS_RE = /documents?\s+(?:required|to\s+be\s+(?:uploaded|submitted|produced))|certificates?\s+to\s+be\s+(?:uploaded|produced)|आवश्यक\s+(?:दस्तावेज|प्रमाण)/iu;
const PAY_RE = /pay\s+(?:level|scale|matrix)|वेतन/iu;
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'|)\u2018\u2019\u201C\u201D]+/gi;
const DEVANAGARI_RE = /[\u0900-\u097F]/g;
const LATIN_RE = /[A-Za-z]/g;

function pageLanguage(text) {
  const hi = (String(text).match(DEVANAGARI_RE) || []).length;
  const en = (String(text).match(LATIN_RE) || []).length;
  if (hi + en < 20) return "unknown";
  const share = hi / (hi + en);
  return share >= 0.8 ? "hi" : share <= 0.1 ? "en" : "mixed";
}

/** Extra page-signal weight by document type (what call 2 needs to see). */
const TYPE_SIGNAL_WEIGHTS = Object.freeze({
  NEW_RECRUITMENT: { fee: 2, vacancy: 2, age: 2, eligibility: 2, dates: 1, how_to_apply: 2, documents: 1, salary: 1 },
  VACANCY_UPDATE: { vacancy: 4 },
  CORRIGENDUM: { dates: 2, change: 4 },
  APPLICATION_UPDATE: { dates: 3, change: 4 },
  ADMIT_CARD: { dates: 2, links: 2 },
  ANSWER_KEY: { dates: 2, links: 2 },
  RESULT: { links: 2, dates: 1 },
  FINAL_RESULT: { links: 2, dates: 1 }
});
const CHANGE_SIGNAL_RE = /corrigendum|addendum|extended|revised|rescheduled|postponed|modified|शुद्धि|संशोधित/iu;

const DEFAULT_CALL1_BUDGET = 14000;
const DEFAULT_CALL2_BUDGET = 48000;

function lineOf(text, index) {
  const start = text.lastIndexOf("\n", index) + 1;
  const endIdx = text.indexOf("\n", index);
  return text.slice(start, endIdx < 0 ? undefined : endIdx).trim();
}

function dateLabel(line, raw) {
  const at = line.indexOf(raw);
  const before = (at >= 0 ? line.slice(0, at) : line)
    .replace(/[|:：\-–—]+\s*$/u, "")
    .replace(/\s+/g, " ")
    .trim();
  return before.slice(-80) || null;
}

const RANGE_BETWEEN_RE = /^\s*(?:to|till|upto|up\s+to|-|–|—|से)\s*$/iu;

/** Dates of earlier notices or past cut-offs: "the Notice published on 26.06.2025", "scribes prior to 05.11.2025 were disposed off". */
// Hindi: "विज्ञप्ति दिनांकितः 31.12.2025 के अनुक्रम में" ("in continuation of the notice dated …"), "दिनांक … के द्वारा".
const REFERENCE_LABEL_RE = /(?:\b(?:notice|notification|circular|letter)\s+(?:published|issued|uploaded)\s+on|दिनांकित\s*[ः:]?)\s*$/iu;
const PAST_AFTER_RE = /^\s*(?:(?:were|was|has\s+been|have\s+been)\b|के\s+(?:अनुक्रम|अनुकम|क्रम|सन्दर्भ|संदर्भ)\s+में|के\s+द्वारा)/iu;

function isReferenceDate(label, after) {
  return REFERENCE_LABEL_RE.test(label || "") || PAST_AFTER_RE.test(after);
}

const SCRIBE_RE = /\bscribe/iu;
const DEADLINE_BEFORE_RE = /\b(?:till|by|up\s*to|upto|on\s+or\s+before|latest\s+by)\s*$/iu;
const SCRIBE_ACTION_RE = /\b(?:register|submit|map|upload|fill|update|enrol|enroll)\b/iu;
const TIME_AFTER_RE = /^\s*(\((?:\d{1,2}(?::\d{2})?\s*(?:[ap]\.?\s*m\.?|hours?|hrs?\.?)|\d{1,2}:\d{2})\))/iu;
const FOR_AFTER_RE = /^\s*for\s+(.+?)(?:\s+and\s+(?:till|by)\b.*|\.\s.*|\.?)$/iu;

function sentencesOf(text) {
  return text.replace(/\s+/g, " ").split(/(?<=\.)\s+(?=[A-Z(‘'"]|\d{1,2}\.\s)/u);
}

function cutAtWord(s, max) {
  if (s.length <= max) return s;
  return s.slice(0, max).replace(/\s+\S*$/u, "");
}

/**
 * Own-scribe deadlines stated in a sentence, also when the date wraps onto the next line
 * ("…map their Scribe OTR till\n02.02.2026 (11 pm)"). One entry per deadline date; a
 * per-exam "for <exam>" after the date is kept in the label. Evidence is the sentence.
 */
function scribeDeadlines(text, pageNumber) {
  const out = [];
  for (const sentence of sentencesOf(text)) {
    if (!SCRIBE_RE.test(sentence)) continue;
    let action = null;
    for (const d of findDates(sentence).filter((x) => x.valid)) {
      const before = sentence.slice(0, d.index);
      if (!DEADLINE_BEFORE_RE.test(before)) continue;
      if (action == null) {
        const clause = before.replace(DEADLINE_BEFORE_RE, "").trim();
        const verb = clause.match(SCRIBE_ACTION_RE);
        action = verb ? cutAtWord(clause.slice(verb.index), 90) : "";
      }
      const after = sentence.slice(d.end);
      const time = (after.match(TIME_AFTER_RE) || [])[1] || null;
      const forMatch = (time ? after.slice(after.indexOf(time) + time.length) : after).match(FOR_AFTER_RE);
      const qualifier = forMatch ? cutAtWord(forMatch[1].trim(), 90) : null;
      const what = action ? (SCRIBE_RE.test(action) ? action : `${action} (scribe)`) : "own-scribe step";
      out.push({
        raw: time ? `${d.raw} ${time}` : d.raw,
        iso: d.iso,
        valid: true,
        label: `Last date to ${what}${qualifier ? ` (${qualifier})` : ""}`,
        page: pageNumber,
        evidence: sentence.slice(0, 600),
        kind: "scribe_deadline"
      });
    }
  }
  return out;
}

const SCHEDULED_RE = /\s(?:is|are)\s+(?:scheduled\s+to\s+be\s+|tentatively\s+scheduled\s+to\s+be\s+|to\s+be\s+)?(?:held|conducted)\s+(?:on|from)\s+$/iu;
const EXAM_NAME_TAIL_RE = /(?:^|,\s|\band\s|\bthat\s)((?:[A-Z][^,]*?\s)?(?:Examination|Exam),?\s+(?:19|20)\d{2}\s*(?:\([^)]{1,30}\))?)$/u;

/**
 * "<Name> Examination, 2026 (Tier-I) is scheduled to be held on 08.09.2026 and <Name 2> …
 * from 09.09.2026 to 12.09.2026": one dated row per exam, labelled with that exam's name.
 */
function examScheduleDates(text, pageNumber) {
  const out = [];
  for (const sentence of sentencesOf(text)) {
    const dates = findDates(sentence).filter((x) => x.valid);
    for (let i = 0; i < dates.length; i += 1) {
      const d = dates[i];
      const before = sentence.slice(0, d.index);
      const sched = before.match(SCHEDULED_RE);
      if (!sched) continue;
      const name = before.slice(0, sched.index).match(EXAM_NAME_TAIL_RE);
      if (!name) continue;
      const next = dates[i + 1];
      const isRange = next && RANGE_BETWEEN_RE.test(sentence.slice(d.end, next.index));
      out.push({
        raw: isRange ? `${d.raw} to ${next.raw}` : d.raw,
        iso: d.iso,
        isoEnd: isRange ? next.iso : undefined,
        range: Boolean(isRange),
        valid: true,
        label: `Exam Date (${name[1].replace(/\s+/g, " ").trim()})`,
        page: pageNumber,
        evidence: sentence.slice(0, 600),
        kind: "exam_schedule"
      });
      if (isRange) i += 1;
    }
  }
  return out;
}

/**
 * Dates of one multi-column table row: one window when a Start / End header names the columns,
 * otherwise each date unattached (`tableAmbiguous`) and the row reported for review.
 */
function columnRowDates(lineText, lineIndex, lineTexts, pageNumber, review) {
  const rowDates = layout.validDates(lineText);
  const label = layout.rowLabel(lineText, rowDates);
  const header = rowDates.length === 2 && label ? layout.startEndHeader(lineTexts, lineIndex) : null;
  if (header) {
    const [a, b] = rowDates;
    return [{ raw: `${a.raw} to ${b.raw}`, iso: a.iso, isoEnd: b.iso, valid: true, label, page: pageNumber, evidence: lineText, range: true, tableColumns: [header.start, header.end] }];
  }
  review.push({ kind: "multi_column_row", page: pageNumber, evidence: lineText });
  return rowDates.map((d) => ({ raw: d.raw, iso: d.iso, valid: true, label: label || null, page: pageNumber, evidence: lineText, tableAmbiguous: true }));
}

function extractPageFacts(page) {
  const text = toAsciiDigits(String(page.text || ""));
  const found = findDates(text);
  const lines = layout.lineTable(text);
  const lineTexts = lines.map((l) => l.text);
  const lineIndexOf = (index) => lines.findIndex((l) => index >= l.start && index < l.end);
  const dates = [];
  const tableReview = [];
  const columnRowsDone = new Set();
  for (let i = 0; i < found.length; i += 1) {
    const d = found[i];
    const evidence = lineOf(text, d.index);
    const next = found[i + 1];
    // "08.01.2026 to 10.01.2026" on one line is one window, not two dates.
    if (next && d.valid && next.valid && RANGE_BETWEEN_RE.test(text.slice(d.index + d.raw.length, next.index)) && lineOf(text, next.index) === evidence) {
      const label = dateLabel(evidence, d.raw);
      const entry = { raw: `${d.raw} to ${next.raw}`, iso: d.iso, isoEnd: next.iso, valid: true, label, page: page.page_number, evidence, range: true };
      if (isReferenceDate(label, text.slice(next.index + next.raw.length, next.index + next.raw.length + 40))) entry.reference = true;
      dates.push(entry);
      i += 1;
      continue;
    }
    const li = d.valid ? lineIndexOf(d.index) : -1;
    if (li >= 0 && layout.isColumnRow(lineTexts[li])) {
      if (!columnRowsDone.has(li)) {
        columnRowsDone.add(li);
        dates.push(...columnRowDates(lineTexts[li], li, lineTexts, page.page_number, tableReview));
      }
      continue;
    }
    const label = dateLabel(evidence, d.raw);
    const entry = { raw: d.raw, iso: d.iso, valid: d.valid, label, page: page.page_number, evidence };
    if (!label && li >= 0) {
      // "Last Date to Apply" on one line, "15 July 2026" alone on the next.
      const split = layout.splitRowLabel(lineTexts, li);
      if (split && !split.ambiguous) Object.assign(entry, { label: split.label, evidence: `${split.labelLine} ${evidence}`, splitRow: true });
      else if (split) {
        entry.splitAmbiguous = true;
        tableReview.push({ kind: "split_row", page: page.page_number, evidence: `${split.labelLine} / ${evidence}` });
      }
    }
    if (isReferenceDate(entry.label, text.slice(d.index + d.raw.length, d.index + d.raw.length + 40))) entry.reference = true;
    dates.push(entry);
  }
  for (const s of [...scribeDeadlines(text, page.page_number), ...examScheduleDates(text, page.page_number)]) {
    const same = dates.find((d) => {
      if (!d.valid || Boolean(d.range) !== Boolean(s.range) || d.kind || d.iso !== s.iso) return false;
      const at = d.evidence.indexOf(d.raw);
      return at >= 0 && s.evidence.includes(d.evidence.slice(0, at + d.raw.length).replace(/\s+/g, " "));
    });
    if (same) Object.assign(same, s, { reference: false });
    else dates.push(s);
  }

  const fees = [];
  FEE_RE.lastIndex = 0;
  let fm;
  while ((fm = FEE_RE.exec(text))) {
    const amount = Number(String(fm[1] || fm[2] || "").replace(/,/g, ""));
    if (!Number.isFinite(amount)) continue;
    fees.push({ raw: fm[0].trim(), amount, page: page.page_number, evidence: lineOf(text, fm.index) });
  }

  const vacancies = [];
  for (const line of text.split("\n")) {
    const v = extractVacancyCount(line);
    if (v) vacancies.push({ value: v.value, confidence: v.confidence, page: page.page_number, evidence: line.trim() });
  }

  const urls = [];
  const seen = new Set();
  for (const m of text.matchAll(URL_IN_TEXT_RE)) {
    const url = m[0].replace(/[.,;:!?'"\u2018\u2019\u201C\u201D\]}]+$/u, "");
    if (seen.has(url.toLowerCase())) continue;
    seen.add(url.toLowerCase());
    urls.push({ url, page: page.page_number, evidence: lineOf(text, m.index), source: "text" });
  }

  const labelled = extractLabelledNumbers(text);
  const signals = [];
  if (labelled.length) signals.push("identity_number");
  if (dates.length) signals.push("dates");
  if (fees.length) signals.push("fee");
  if (vacancies.length) signals.push("vacancy");
  if (urls.length || (page.links && page.links.length)) signals.push("links");
  if (AGE_RE.test(text)) signals.push("age");
  if (ELIGIBILITY_RE.test(text)) signals.push("eligibility");
  if (SELECTION_RE.test(text)) signals.push("selection");
  if (CHANGE_SIGNAL_RE.test(text)) signals.push("change");
  if (HOW_TO_APPLY_RE.test(text)) signals.push("how_to_apply");
  if (DOCUMENTS_RE.test(text)) signals.push("documents");
  if (PAY_RE.test(text)) signals.push("salary");

  return { dates, fees, vacancies, urls, labelled, signals, tableReview, language: pageLanguage(text) };
}

function relevanceScore(pageNumber, signals, textLength, documentType) {
  let score = 0;
  const extra = TYPE_SIGNAL_WEIGHTS[documentType] || {};
  for (const s of signals) score += extra[s] || 0;
  if (pageNumber === 1) score += 6;
  if (pageNumber === 2) score += 2;
  const weights = {
    identity_number: 5,
    dates: 3,
    fee: 3,
    vacancy: 3,
    links: 2,
    age: 2,
    eligibility: 2,
    selection: 1
  };
  for (const s of signals) score += weights[s] || 0;
  if (textLength < 40) score -= 3;
  return score;
}

/** Pages that must always be included because they carry identity evidence. */
function mandatoryPages(identity, pagesFacts) {
  const out = new Set([1]);
  for (const f of Object.values(identity || {})) {
    if (f && f.page) out.add(Number(f.page));
  }
  for (const pf of pagesFacts) {
    if (pf.signals.includes("identity_number")) out.add(pf.page_number);
  }
  return out;
}

/**
 * Choose pages within a character budget (mandatory first, then by relevance, then document order).
 * @returns {number[]} page numbers in document order
 */
function selectPages(pages, pagesFacts, identity, budgetChars) {
  const byNumber = new Map(pages.map((p) => [p.page_number, p]));
  const mandatory = mandatoryPages(identity, pagesFacts);
  const ranked = [...pagesFacts].sort((a, b) => b.relevance - a.relevance || a.page_number - b.page_number);
  const chosen = new Set();
  let used = 0;
  for (const n of [...mandatory].sort((a, b) => a - b)) {
    const p = byNumber.get(n);
    if (!p) continue;
    chosen.add(n);
    used += String(p.text || "").length;
  }
  for (const pf of ranked) {
    if (chosen.has(pf.page_number)) continue;
    const len = String((byNumber.get(pf.page_number) || {}).text || "").length;
    if (used + len > budgetChars) continue;
    if (pf.relevance <= 0) continue;
    chosen.add(pf.page_number);
    used += len;
  }
  return [...chosen].sort((a, b) => a - b);
}

/**
 * Page-tagged prompt text. Each page appears once; very long pages are cut at the
 * per-page share of the budget (identity evidence lives on the lead lines).
 */
function renderPageTaggedText(pages, pageNumbers, budgetChars) {
  const selected = pages.filter((p) => pageNumbers.includes(p.page_number));
  if (!selected.length) return "";
  const share = Math.max(1500, Math.floor(budgetChars / selected.length));
  return selected
    .map((p) => {
      let body = String(p.text || "").trim();
      if (body.length > share) body = `${body.slice(0, share)}\n[…page truncated…]`;
      const links = (p.links || [])
        .map((l) => `LINK: ${l.anchor ? `${l.anchor} = ` : ""}${l.url}`)
        .join("\n");
      return `=== PAGE ${p.page_number} ===\n${body}${links ? `\n${links}` : ""}`;
    })
    .join("\n\n");
}

/**
 * @param {{ title?: string, url?: string, officialSourceUrl?: string, document: { pages: Array<{page_number:number,text:string,headings?:string[],links?:Array}>, links?: Array } }} input
 * @param {{ call1Budget?: number, call2Budget?: number }} [options]
 */
function runDeterministicPrepass(input = {}, options = {}) {
  const document = input.document || {};
  const pages = Array.isArray(document.pages) ? document.pages : [];
  const links = Array.isArray(document.links)
    ? document.links
    : pages.flatMap((p) => (p.links || []).map((l) => ({ ...l, page_number: l.page_number || p.page_number })));

  const classification = classifyDocument({ title: input.title, url: input.url, pages });
  const pagesFacts = pages.map((page) => {
    const facts = extractPageFacts(page);
    return {
      page_number: page.page_number,
      ...facts,
      relevance: relevanceScore(page.page_number, facts.signals, String(page.text || "").trim().length, classification.documentType)
    };
  });

  const textLinks = pagesFacts.flatMap((pf) => pf.urls.map((u) => ({ page_number: u.page, url: u.url, anchor: null, source_type: "text", context: u.evidence })));
  const allLinks = dedupeLinks([...links, ...textLinks]);

  const { identity, stage } = extractIdentity({
    title: input.title,
    url: input.url,
    pages,
    links: allLinks,
    officialSourceUrl: input.officialSourceUrl
  });
  const signals = extractLabelledSignals({ pages, links: allLinks, identity });

  // Budgets follow the local model's input limit (prompt framing needs ~2k chars).
  const maxInput = Number(options.maxInputChars) > 0 ? Number(options.maxInputChars) : null;
  const call1Budget = options.call1Budget || (maxInput ? Math.max(3000, Math.min(DEFAULT_CALL1_BUDGET, maxInput - 2000)) : DEFAULT_CALL1_BUDGET);
  const call2Budget = options.call2Budget || (maxInput ? Math.max(4000, Math.min(DEFAULT_CALL2_BUDGET, maxInput - 2500)) : DEFAULT_CALL2_BUDGET);
  const call1Pages = selectPages(pages, pagesFacts, identity, call1Budget);
  const call2Pages = selectPages(pages, pagesFacts, identity, call2Budget);

  return {
    identity,
    stage,
    classification,
    signals,
    pages: pagesFacts.map((pf) => ({ page_number: pf.page_number, relevance: pf.relevance, signals: pf.signals, language: pf.language })),
    dates: pagesFacts.flatMap((pf) => pf.dates),
    tableReview: pagesFacts.flatMap((pf) => pf.tableReview),
    fees: pagesFacts.flatMap((pf) => pf.fees),
    vacancies: pagesFacts.flatMap((pf) => pf.vacancies),
    links: allLinks,
    selection: {
      call1Pages,
      call2Pages,
      call1Text: renderPageTaggedText(pages, call1Pages, call1Budget),
      call2Text: renderPageTaggedText(pages, call2Pages, call2Budget),
      totalChars: pages.reduce((n, p) => n + String(p.text || "").length, 0)
    }
  };
}

function dedupeLinks(links) {
  const out = [];
  const seen = new Set();
  for (const raw of links) {
    if (!raw || !raw.url) continue;
    const l = { ...raw, url: String(raw.url).replace(/[.,;:!?'"\u2018\u2019\u201C\u201D\]}]+$/u, "") };
    const key = `${l.page_number || 0}|${String(l.url).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      page_number: l.page_number == null ? null : Number(l.page_number),
      url: String(l.url),
      anchor: l.anchor || null,
      source_type: l.source_type || "annotation",
      context: l.context || null
    });
  }
  return out;
}

module.exports = {
  runDeterministicPrepass,
  extractPageFacts,
  selectPages,
  renderPageTaggedText,
  DEFAULT_CALL1_BUDGET,
  DEFAULT_CALL2_BUDGET
};
