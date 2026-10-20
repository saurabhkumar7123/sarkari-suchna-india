"use strict";

/**
 * Deterministic labelled-value pre-pass.
 *
 * Extracts values only where the document labels them explicitly ("Last date …",
 * "Application Fee …", "Age Limit 18-23 years", "Total … 500"). Every value is a
 * verbatim span with { value, page, evidence, confidence, source: "deterministic" }.
 * Missing information stays absent — nothing is inferred or computed except the
 * TOTAL-row consistency check, which only raises/lowers confidence.
 */

const { findDates } = require("./dates");
const { toAsciiDigits, looseKey } = require("./unicodeText");
const { learnStructure, findVacancyTables, tableFactRows } = require("./vacancyTables");
const layout = require("./dateTableLayout");

const SOURCE = "deterministic";

function fact(value, page, evidence, confidence, extra = {}) {
  return { value: value == null ? null : String(value), page, evidence: String(evidence || "").slice(0, 240), confidence, source: SOURCE, ...extra };
}

function pageLines(page) {
  return toAsciiDigits(String(page.text || ""))
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Dates                                                               */
/* ------------------------------------------------------------------ */

/**
 * "Last date" labels that close something other than the application window
 * (fee payment, correction, admit-card download, objections against answer keys, results).
 */
const NOT_APPLICATION_CLOSE_RE =
  /fee|payment|challan|correction|modif|edit|admit\s*card|admission\s+certificate|hall\s*ticket|call\s*letter|objection|representation|challeng|answer\s*keys?|result|शुल्क|भुगतान|संशोधन|प्रवेश\s*पत्र|आपत्ति|उत्तर\s*कुंजी|परिणाम/iu;

const DATE_LABELS = [
  {
    field: "application_start_date",
    re: /(?:start|commencement|opening|begin)\w*\b.*\b(?:appl|online|registration)|\bappl\w*\b.*\b(?:start|begin|commence|open)|आवेदन.*(?:प्रारंभ|प्रारम्भ|आरंभ|शुरू)/iu
  },
  {
    field: "application_last_date",
    re: /\b(?:last|closing)\s+date\b|\bappl\w*\b.*\b(?:last|closing|end)\b|आवेदन.*(?:अंतिम|अन्तिम)|अंतिम\s+(?:तिथि|तारीख|दिनांक)/iu,
    exclude: NOT_APPLICATION_CLOSE_RE
  },
  { field: "exam_date", re: /\bexam(?:ination)?\s+(?:date|schedule)s?\b(?!\s*d)|\bdate\s+of\s+(?:the\s+)?(?:computer\s+based\s+)?exam(?:ination)?|schedule\s+of\s+(?:computer\s+based\s+)?exam|परीक्षा\s+(?:की\s+)?(?:तिथि|तारीख|दिनांक)/iu },
  { field: "admit_card_date", re: /admit\s+card|admission\s+certificate|hall\s+ticket|call\s+letter|प्रवेश\s+पत्र/iu },
  { field: "answer_key_date", re: /answer\s+keys?|उत्तर\s+कुंजी/iu },
  { field: "final_result_date", re: /final\s+result|अंतिम\s+(?:परिणाम|परीक्षाफल)/iu },
  { field: "result_date", re: /\bresult\b|परिणाम|परीक्षाफल/iu, exclude: /final\s+result|अंतिम\s+(?:परिणाम|परीक्षाफल)/iu }
];

const RANGE_SEP_RE = /^\s*(?:to|till|upto|up\s+to|-|–|—|से)\s*$/iu;
const APPLICATION_WINDOW_RE = /(?:submission|receipt|filling)\s+of\s+(?:the\s+)?online\s+appl|online\s+appl\w*\s+(?:form\s+)?(?:dates?|window|period)|dates?\s+for\s+(?:submission|online)|ऑनलाइन\s+आवेदन.*(?:तिथि|अवधि)/iu;
/** Row label of an application window in a Start / End table ("Online Application | 01.07.2026 | 15.07.2026"). */
const APPLICATION_ROW_RE = /\bappl\w*|\bregistration\b|आवेदन/iu;

function dateFacts(pages) {
  const out = {};
  const candidates = {};
  for (const page of pages) {
    const lines = pageLines(page);
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      const dates = findDates(line).filter((d) => d.valid);
      if (!dates.length) continue;
      // Table columns: only a Start / End header says which date is which; otherwise no value.
      if (dates.length >= 2 && layout.isColumnRow(line, dates)) {
        const label = layout.rowLabel(line, dates);
        if (dates.length === 2 && APPLICATION_ROW_RE.test(label) && !NOT_APPLICATION_CLOSE_RE.test(label) && layout.startEndHeader(lines, li)) {
          (candidates.application_start_date ||= []).push(fact(dates[0].raw, page.page_number, line, "medium", { iso: dates[0].iso, tableRow: true }));
          (candidates.application_last_date ||= []).push(fact(dates[1].raw, page.page_number, line, "medium", { iso: dates[1].iso, tableRow: true }));
        }
        continue;
      }
      let labelText = line.slice(0, dates[0].index);
      let evidence = line;
      if (dates.length === 1 && !/\p{L}/u.test(labelText)) {
        // A label line followed by a line holding only the date; never when labels or dates are stacked.
        const split = layout.splitRowLabel(lines, li);
        if (!split || split.ambiguous) continue;
        labelText = split.label;
        evidence = `${split.labelLine} ${line}`;
      }
      // A range "01.12.2025 to 31.12.2025" on an application-window line gives start + last.
      if (dates.length >= 2 && APPLICATION_WINDOW_RE.test(labelText)) {
        const between = line.slice(dates[0].index + dates[0].raw.length, dates[1].index);
        if (RANGE_SEP_RE.test(between)) {
          (candidates.application_start_date ||= []).push(fact(dates[0].raw, page.page_number, line, "high", { iso: dates[0].iso }));
          (candidates.application_last_date ||= []).push(fact(dates[1].raw, page.page_number, line, "high", { iso: dates[1].iso }));
          continue;
        }
      }
      for (const def of DATE_LABELS) {
        if (!def.re.test(labelText)) continue;
        if (def.exclude && def.exclude.test(labelText)) continue;
        const d = dates[0];
        (candidates[def.field] ||= []).push(fact(d.raw, page.page_number, evidence, "medium", { iso: d.iso }));
        break;
      }
    }
  }
  for (const [field, list] of Object.entries(candidates)) {
    const distinct = new Set(list.map((f) => f.iso));
    // Several different dates under the same label (e.g. per-region schedules) are not one fact.
    if (distinct.size === 1) out[field] = list[0];
    else out[field] = { ...list[0], confidence: "low", ambiguous: true, alternatives: [...distinct].slice(0, 6) };
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Fee / age / qualification / selection / salary                      */
/* ------------------------------------------------------------------ */

const FEE_LABEL_RE = /\b(?:application|examination|exam)?\s*fees?\b|शुल्क/iu;
const FEE_EXCLUDE_RE = /correction|re-?submission|late|संशोधन/iu;
const AMOUNT_RE = /(?:₹|rs\.?|inr|रु\.?)\s*([1-9][0-9,]*(?:\.\d{1,2})?)\s*(?:\/-)?|([1-9][0-9,]*)\s*(?:\/-\s*)?(?:rupees|रुपये|रुपए)/giu;
const FEE_EXEMPT_RE = /exempted|no\s+fee|nil\b|शुल्क\s+(?:से\s+)?मुक्त|छूट/iu;
/** Category / candidate-group names that make a fee row category-specific. */
const FEE_CATEGORY_RE = /\b(?:general|gen|ur|unreserved|obc(?:-ncl)?|ews|sc|st|female|women|woman|pwbd|pwd|ph|divyang\w*|ex-?servicem[ae]n|esm|exsm|transgender|all\s+categor(?:y|ies)|other\s+categor(?:y|ies))\b|अनारक्षित|सामान्य|पिछड़ा|अनुसूचित|महिला|दिव्यांग|भूतपूर्व\s+सैनिक/iu;
/** Explicit zero / concession values. Never treated as "not mentioned". */
const ZERO_AMOUNT_RE = /(?:₹|rs\.?|inr|रु\.?)\s*0(?:\.0{1,2})?(?:\s*\/-)?(?![\d,])/iu;
const CONCESSION_VALUE_RE = /^(?:nil|no\s+fee|exempted|exempt|free|fee\s+exempted|शून्य|निःशुल्क|शुल्क\s+(?:से\s+)?मुक्त|शुल्क\s+नहीं)\.?$/iu;
const FEE_ROW_RE = /^(?:\(?[a-z\divx]{1,4}[.)]\s*)?([^:：=|]{2,90}?)\s*[:：=|–-]\s*([^:：=|]{1,60})$/iu;
const FEE_SECTION_END_RE = /^(?:\d+(?:\.\d+)*\.?\s*)?(?:age\s+limit|important\s+dates|vacanc|eligibility|educational|qualification|selection|how\s+to\s+apply|pay\s+scale|salary|आयु|महत्वपूर्ण\s+तिथि|रिक्ति|शैक्षिक|चयन)/iu;
const FEE_BLOCK_LINES = 8;

/** Clause markers "9.", "9.2", "(a)", "ii)", "•". Case-sensitive so "(ESM) eligible …" is not one. */
const CLAUSE_START_RE = /^(?:\d{1,2}(?:\.\d{1,2})*[.)]?|\((?:[a-z]|[ivx]{1,4})\)|(?:[a-z]|[ivx]{1,4})[.)]|[•*-])\s+/u;

function cleanFeeLabel(text) {
  return String(text || "")
    .replace(/^[\s,;:：\-–|]+|[\s,;:：\-–|]+$/gu, "")
    .replace(CLAUSE_START_RE, "")
    .trim()
    .slice(0, 80) || null;
}

/**
 * The full sentence containing the exemption word at lines[i], which may wrap over
 * neighbouring lines ("Women candidates and … are exempted from\npayment of fee.").
 * Returns the verbatim sentence and the consecutive source lines as evidence.
 */
function exemptionSentence(lines, i) {
  let from = i;
  while (from > i - 3 && from > 0 && !CLAUSE_START_RE.test(lines[from]) && !/[.:]$/u.test(lines[from - 1])) from -= 1;
  let to = i;
  while (to < i + 3 && to < lines.length - 1 && !/\.$/u.test(lines[to]) && !CLAUSE_START_RE.test(lines[to + 1])) to += 1;
  const block = lines.slice(from, to + 1);
  const joined = block.join(" ").replace(CLAUSE_START_RE, "");
  const sentences = joined.split(/(?<=[a-z)]\.)\s+(?=[A-Z(])/u);
  const sentence = sentences.find((s) => FEE_EXEMPT_RE.test(s)) || joined;
  return { value: sentence.trim().slice(0, 300), evidence: block.join("\n") };
}

/** "SC/ST/Female : Nil", "OBC – Rs. 0/-", "महिला : निःशुल्क" — a category row with an explicit zero / concession. */
function concessionRow(line) {
  const m = line.match(FEE_ROW_RE);
  if (!m) return null;
  const label = cleanFeeLabel(m[1]);
  const value = m[2].trim().replace(/[.;,]+$/u, "");
  if (!label || !FEE_CATEGORY_RE.test(label)) return null;
  if (CONCESSION_VALUE_RE.test(value)) return { label, value };
  const zero = value.match(ZERO_AMOUNT_RE);
  if (zero && zero[0].trim().length >= value.replace(/\s+/g, "").length - 2) return { label, value: zero[0].trim() };
  return null;
}

/**
 * Label of the amount at [start,end): the text before it ("General : Rs. 100/-") or after it
 * up to the next separator ("Rs. 100/- for General"), preferring the side that names a category.
 */
function amountLabel(line, start, end, prevEnd) {
  const before = cleanFeeLabel(line.slice(prevEnd, start));
  const after = cleanFeeLabel(line.slice(end).split(/[;,(]|\.\s/)[0]);
  const hasLetters = (s) => Boolean(s && /\p{L}/u.test(s));
  if (hasLetters(after) && FEE_CATEGORY_RE.test(after) && !(before && FEE_CATEGORY_RE.test(before))) return after;
  if (hasLetters(before)) return before;
  return hasLetters(after) ? after : null;
}

/**
 * Application-fee facts. Every row keeps its own label (category / charge type);
 * "Nil", "Exempted" and "Rs. 0" rows are explicit values, not missing ones.
 * `application_fee` (one fee for everyone who pays) is set only when exactly one
 * amount is stated and no row is category-specific or a concession — otherwise the
 * category-wise rows carry the fee and nothing is generalised to all categories.
 */
function feeFacts(pages) {
  const items = [];
  const rows = [];
  let hasCategoryRow = false;
  let hasConcession = false;
  for (const page of pages) {
    const lines = pageLines(page);
    let blockLeft = 0;
    lines.forEach((line, i) => {
      const labelled = FEE_LABEL_RE.test(line) && !FEE_EXCLUDE_RE.test(line);
      if (FEE_SECTION_END_RE.test(line) && !labelled) blockLeft = 0;
      const inBlock = blockLeft > 0;
      if (labelled) blockLeft = FEE_BLOCK_LINES;
      else if (blockLeft > 0) blockLeft -= 1;
      const context = `${lines[i - 1] || ""} ${line}`;
      if (FEE_EXCLUDE_RE.test(line) || !(FEE_LABEL_RE.test(context) || inBlock)) return;

      const concession = concessionRow(line);
      if (concession) {
        rows.push({ ...fact(concession.value, page.page_number, line, "medium"), label: concession.label, concession: true });
        hasCategoryRow = true;
        hasConcession = true;
        return;
      }
      AMOUNT_RE.lastIndex = 0;
      let m;
      let prevEnd = 0;
      let found = false;
      while ((m = AMOUNT_RE.exec(line))) {
        const amount = Number(String(m[1] || m[2]).replace(/,/g, ""));
        const start = m.index;
        const end = m.index + m[0].length;
        const label = amountLabel(line, start, end, prevEnd);
        prevEnd = end;
        if (!Number.isFinite(amount) || amount > 20000) continue;
        found = true;
        items.push({ amount, raw: m[0].trim(), page: page.page_number, evidence: line });
        rows.push({ ...fact(m[0].trim(), page.page_number, line, "medium"), label });
        if (FEE_CATEGORY_RE.test(line)) hasCategoryRow = true;
      }
      if (!found && FEE_EXEMPT_RE.test(line) && FEE_CATEGORY_RE.test(line)) {
        // Sentence-form exemption ("SC/ST/Women candidates are exempted from payment of fee").
        const s = exemptionSentence(lines, i);
        rows.push({ ...fact(s.value, page.page_number, s.evidence, "medium", { evidence: s.evidence.slice(0, 600) }), label: "Fee exemption", concession: true });
        hasConcession = true;
      }
    });
  }
  const out = {};
  // The same fee clause is often repeated (main text + annexure); keep one row per label/value.
  const seen = new Set();
  const unique = rows.filter((r) => {
    const k = `${looseKey(r.label || "")}|${looseKey(r.value)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (unique.length) out.category_fee = unique.slice(0, 12);
  const distinct = new Set(items.map((x) => x.amount));
  if (items.length && distinct.size === 1 && !hasCategoryRow && !hasConcession) {
    out.application_fee = fact(items[0].raw, items[0].page, items[0].evidence, "medium");
  }
  const exempt = pages.flatMap((p) => pageLines(p).map((l) => ({ l, p: p.page_number }))).find((x) => FEE_LABEL_RE.test(x.l) && FEE_EXEMPT_RE.test(x.l));
  if (exempt) out.fee_exemption = fact(exempt.l, exempt.p, exempt.l, "medium");
  return out;
}

const AGE_LABEL_RE = /age\s*(?:limit|criteria|as\s+on)?|आयु\s*(?:सीमा)?/iu;
const AGE_RANGE_RE = /(?<!\d)(1[4-9]|[2-5]\d)\s*(?:-|–|to|से)\s*(1[8-9]|[2-6]\d)\s*(?:years?|yrs?|वर्ष)/iu;
const AGE_MIN_RE = /minimum\s+age[^0-9]{0,40}(1[4-9]|[2-5]\d)\s*(?:years?|yrs?)|न्यूनतम\s+आयु[^0-9]{0,40}(1[4-9]|[2-5]\d)/iu;
const AGE_MAX_RE = /maximum\s+age[^0-9]{0,40}([1-6]\d)\s*(?:years?|yrs?)|अधिकतम\s+आयु[^0-9]{0,40}([1-6]\d)/iu;

/** A range line labelled for a reserved category / special group is not the general age limit. */
const AGE_CATEGORY_RE = /\b(?:obc(?:-ncl)?|sc|st|ews|pwbd|pwd|ph|esm|exsm|ex-?servicem[ae]n|female|women|widows?|divorced|departmental|govt\.?\s+employees?|government\s+(?:servants?|employees?))\b|अनुसूचित|पिछड़ा|महिला|दिव्यांग|भूतपूर्व\s+सैनिक|विधवा/iu;
const AGE_RELAXATION_HEAD_RE = /\bage[\s-]*relaxation|relaxation\s+(?:in|of)\s+(?:the\s+)?(?:upper\s+)?age|आयु\s*(?:सीमा)?\s*में\s*(?:\S+\s+){0,2}छूट/iu;
const RELAXATION_ROW_RE = /(?<!\d)\d{1,2}\s*(?:years?|yrs?|वर्ष)/iu;
const AGE_SECTION_END_RE = /^(?:\d+(?:\.\d+)*\.?\s*)?(?:application\s+fee|fee\b|educational|essential\s+qualification|selection|how\s+to\s+apply|important\s+dates|vacanc|शुल्क|शैक्षिक|चयन|रिक्ति)/iu;
const MAX_RELAXATION_LINES = 10;
const AGE_BLOCK_LINES = 8;
/** "4 Children and dependents of victims 5 years": a numbered row of a relaxation table. */
const ROW_CODE_RE = /^(\d{1,2})\s+\p{L}/u;
/** Repeated table header on a continuation page. */
const RELAXATION_HEADER_RE = /\bcode\s+no\b|age[\s-]*relaxation\s+permissible|beyond\s+the\s+upper\s+age/iu;
/** A row of another table that the PDF text layer placed inside this one ("SSF 3 2 6 2 10 23 0 0 …"). */
const NUMERIC_NOISE_RE = /^(?:\S+\s+){0,3}(?:\d+\s+){4,}\d+$/u;
const MAX_RELAXATION_SKIPS = 6;

/** Range / min / max candidates for one age field; one distinct value → fact, several → ambiguous. */
function settleAge(list) {
  if (!list.length) return null;
  const distinct = [...new Set(list.map((f) => f.value))];
  if (distinct.length === 1) return list[0];
  return { ...list[0], confidence: "low", ambiguous: true, alternatives: distinct.slice(0, 6) };
}

const unbalancedParen = (s) => (s.match(/\(/g) || []).length > (s.match(/\)/g) || []).length;

/**
 * Rows of an age-relaxation table that starts after line `start` of pages[pi]. A row names a
 * category (or carries the next row code of a numbered table) and a number of years; wrapped
 * lines and an open "(…" are joined to their row. A numbered table may continue on the next
 * page when that page starts with the next code. Returns the rows and their source lines per page.
 */
function relaxationRows(pages, pi, start) {
  const rows = [];
  const segments = [];
  let lastCode = 0;
  let skips = 0;
  let lineBudget = MAX_RELAXATION_LINES + 6;
  let truncatedAtPageEnd = false;
  for (let p = pi; p < pages.length && p <= pi + 1; p += 1) {
    const lines = pageLines(pages[p]);
    if (p > pi) {
      // Continue only on a numbered table whose next row code heads the next page.
      const nextCode = lines.slice(0, 8).findIndex((l) => {
        const m = l.match(ROW_CODE_RE);
        return Boolean(m) && Number(m[1]) === lastCode + 1;
      });
      if (!lastCode || nextCode < 0) break;
      lineBudget = MAX_RELAXATION_LINES + 6;
      skips = 0;
    }
    const seg = { page: pages[p].page_number, lines: [] };
    segments.push(seg);
    let ended = false;
    for (let k = p === pi ? start + 1 : 0; k < lines.length && lineBudget > 0; k += 1, lineBudget -= 1) {
      const line = lines[k];
      if (AGE_SECTION_END_RE.test(line)) {
        ended = true;
        break;
      }
      const code = (line.match(ROW_CODE_RE) || [])[1];
      const numbered = code != null && Number(code) === lastCode + 1;
      const isRow = RELAXATION_ROW_RE.test(line) && (AGE_CATEGORY_RE.test(line) || numbered);
      const last = rows[rows.length - 1];
      if (isRow) {
        if (rows.length >= MAX_RELAXATION_LINES) {
          ended = true;
          break;
        }
        rows.push(line);
        seg.lines.push(line);
        if (numbered) lastCode += 1;
      } else if (last && ((/^\p{Ll}/u.test(line) && !/\.$/u.test(last)) || unbalancedParen(last))) {
        // A wrapped rule ("3 years after deduction of the\nmilitary service rendered …", "(Unreserved/\nEWS)").
        rows[rows.length - 1] += ` ${line}`;
        seg.lines.push(line);
      } else if (!rows.length && p === pi) {
        // Header lines between the heading and the first row.
        continue;
      } else if ((RELAXATION_HEADER_RE.test(line) || NUMERIC_NOISE_RE.test(line)) && skips < MAX_RELAXATION_SKIPS) {
        skips += 1;
      } else {
        ended = true;
        break;
      }
    }
    if (ended || !rows.length) break;
    truncatedAtPageEnd = Boolean(lastCode);
  }
  return { rows, segments: segments.filter((s) => s.lines.length), possiblyIncomplete: truncatedAtPageEnd && segments.length === 1 };
}

/**
 * Age-relaxation rules as written: either "<Age relaxation> : <rules>" on one line, or the
 * category rows that follow an age-relaxation heading. Value and evidence are the same
 * verbatim lines; rows continued on the next page carry that page as `continuation`.
 */
function relaxationFact(pages) {
  for (let pi = 0; pi < pages.length; pi += 1) {
    const page = pages[pi];
    const lines = pageLines(page);
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i].match(AGE_RELAXATION_HEAD_RE);
      if (!m) continue;
      const rest = lines[i]
        .slice(m.index + m[0].length)
        .replace(/^[\s:：\-–|.]+/u, "")
        .trim();
      if (rest.length >= 8 && RELAXATION_ROW_RE.test(rest) && AGE_CATEGORY_RE.test(rest)) {
        return fact(rest.slice(0, 200), page.page_number, lines[i], "medium");
      }
      const { rows, segments, possiblyIncomplete } = relaxationRows(pages, pi, i);
      if (!rows.length) continue;
      const value = rows.map((r) => r.replace(/\s*\|\s*/g, " ")).join("; ").slice(0, 800);
      const first = segments[0];
      const joined = first.lines.join("\n");
      const extra = { evidence: joined.slice(0, 600) };
      if (segments[1]) extra.continuation = { page: segments[1].page, evidence: segments[1].lines.join("\n").slice(0, 600) };
      if (possiblyIncomplete) extra.possiblyIncomplete = true;
      return fact(value, first.page, joined, "medium", extra);
    }
  }
  return null;
}

/**
 * Age limit. Ranges labelled for a reserved category / special group are relaxations,
 * not the general limit. Different general ranges (post-wise limits) are ambiguous and
 * left for review instead of picking the first one.
 */
function ageFacts(pages) {
  const mins = [];
  const maxs = [];
  let categoryRange = null;
  for (const page of pages) {
    const lines = pageLines(page);
    let blockLeft = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const context = `${lines[i - 1] || ""} ${line}`;
      // Rows under an "Age Limit" heading ("OBC: 18-30 years") belong to it.
      if (AGE_SECTION_END_RE.test(line)) blockLeft = 0;
      const inBlock = blockLeft > 0;
      if (AGE_LABEL_RE.test(line)) blockLeft = AGE_BLOCK_LINES;
      else if (blockLeft > 0) blockLeft -= 1;
      const r = (inBlock || AGE_LABEL_RE.test(context)) && line.match(AGE_RANGE_RE);
      if (r && Number(r[1]) < Number(r[2])) {
        const prefix = line.slice(0, r.index);
        if (AGE_CATEGORY_RE.test(prefix) || AGE_RELAXATION_HEAD_RE.test(prefix)) {
          categoryRange ||= fact(line.slice(0, 200), page.page_number, line, "medium");
          continue;
        }
        mins.push(fact(r[1], page.page_number, line, "medium"));
        maxs.push(fact(r[2], page.page_number, line, "medium"));
        continue;
      }
      if (AGE_RELAXATION_HEAD_RE.test(line)) continue;
      const mn = line.match(AGE_MIN_RE);
      if (mn) mins.push(fact(mn[1] || mn[2], page.page_number, line, "medium"));
      const mx = line.match(AGE_MAX_RE);
      if (mx) maxs.push(fact(mx[1] || mx[2], page.page_number, line, "medium"));
    }
  }
  const out = {};
  const min = settleAge(mins);
  const max = settleAge(maxs);
  if (min) out.age_minimum = min;
  if (max) out.age_maximum = max;
  const relaxation = relaxationFact(pages) || categoryRange;
  if (relaxation) out.age_relaxation = relaxation;
  return out;
}

const QUALIFICATION_LABEL_RE = /(?:educational|essential)\s+qualifications?|शैक्षिक\s+(?:योग्यता|अर्हता)/iu;

/** "<Label> : <value on the same line>" (value ≥ 12 chars). */
function labelledText(pages, labelRe, field) {
  for (const page of pages) {
    for (const line of pageLines(page)) {
      const m = line.match(labelRe);
      if (!m) continue;
      // The label must head the line (optionally after a clause number), not sit mid-sentence.
      if (!/^[\s|]*(?:\(?[\divx]{1,4}[.)]?\s*)*$/iu.test(line.slice(0, m.index))) continue;
      const after = line.slice(m.index + m[0].length);
      if (/^\s*[,;]/u.test(after)) continue;
      const rest = after.replace(/^[\s:：\-–|.]+/u, "").replace(/^\((?:as\s+on|w\.?e\.?f)[^)]*\)\s*[:：]?\s*/iu, "").trim();
      if (rest.length < 20) continue;
      return { [field]: fact(rest.slice(0, 200), page.page_number, line, "medium") };
    }
  }
  return {};
}

/** A superscript ordinal the PDF text layer put on its own line ("th" of "10th"). */
const LONE_ORDINAL_RE = /^(?:st|nd|rd|th)$/iu;
const SUB_CLAUSE_RE = /^\d{1,2}(?:\.\d{1,2})+\.?\s+/u;
const MAX_BLOCK_LINES = 6;

/**
 * "<n> <Label> (As on …):" heading followed by its first clause on the next lines
 * ("7.1 The candidates must have passed …"). The value is that clause as written; the
 * evidence is the heading plus the clause lines.
 */
function headingBlockText(pages, labelRe, field) {
  for (const page of pages) {
    const lines = pageLines(page);
    for (let i = 0; i < lines.length - 1; i += 1) {
      const line = lines[i];
      const m = line.match(labelRe);
      if (!m || !/^[\s|]*(?:\(?[\divx]{1,4}[.)]?\s*)*$/iu.test(line.slice(0, m.index))) continue;
      const rest = line
        .slice(m.index + m[0].length)
        .replace(/\((?:as\s+on|w\.?e\.?f)[^)]*\)/iu, "")
        .replace(/[\s:：\-–|.]+/gu, "");
      if (rest.length) continue;
      const used = [line];
      const body = [];
      let ordinal = null;
      for (let k = i + 1; k < lines.length && body.length < MAX_BLOCK_LINES; k += 1) {
        const l = lines[k];
        if (!body.length && LONE_ORDINAL_RE.test(l)) {
          ordinal = l.toLowerCase();
          used.push(l);
          continue;
        }
        if (body.length && SUB_CLAUSE_RE.test(l)) break;
        body.push(l);
        used.push(l);
        if (/\.$/u.test(l)) break;
      }
      let value = body.join(" ").replace(SUB_CLAUSE_RE, "").trim();
      if (value.length < 40 || !/\.$/u.test(value)) continue;
      // "…Matriculation or 10 Class…" with the "th" on the line above → "10th Class".
      if (ordinal) {
        const hits = value.match(/\b\d{1,2}(?= (?:Class|Standard|Std)\b)/gu) || [];
        if (hits.length === 1) value = value.replace(/\b(\d{1,2})(?= (?:Class|Standard|Std)\b)/u, `$1${ordinal}`);
      }
      const evidence = used.join("\n");
      return { [field]: fact(value.slice(0, 400), page.page_number, evidence, "medium", { evidence: evidence.slice(0, 600) }) };
    }
  }
  return {};
}

/** "The recruitment process will consist of CBE, PST, PET, Medical Examination and DV." */
const SELECTION_SENTENCE_RE =
  /\b(?:the\s+)?(?:recruitment|selection)\s+(?:process|procedure)\s+(?:will|shall)\s+(?:consist\s+of|comprise(?:\s+of)?|include)\s/iu;

function selectionSentence(pages) {
  for (const page of pages) {
    const text = pageLines(page).join(" ");
    const m = text.match(SELECTION_SENTENCE_RE);
    if (!m) continue;
    const tail = text.slice(m.index);
    const end = tail.search(/\.(?=\s|$)/u);
    if (end < 0) continue;
    const sentence = tail.slice(0, end + 1);
    if (sentence.length < 40 || sentence.length > 400) continue;
    const value = sentence.charAt(0).toUpperCase() + sentence.slice(1);
    return { selection_process: fact(value, page.page_number, sentence, "medium", { evidence: sentence }) };
  }
  return {};
}

function firstNonEmpty(...results) {
  return results.find((r) => r && Object.keys(r).length) || {};
}

const SALARY_RE = /pay\s+(?:level|scale|matrix)|salary|emoluments|वेतन(?:मान)?/iu;

function salaryFacts(pages) {
  for (const page of pages) {
    for (const line of pageLines(page)) {
      if (!SALARY_RE.test(line) || !/(?:₹|rs\.?)\s*\d|level\s*[-–:]?\s*\d|[1-9]\d?,\d{3}|[1-9]\d{4}/iu.test(line)) continue;
      if (/fee|शुल्क/iu.test(line)) continue;
      const value = line.replace(/^\(?[\divx]{1,4}[.)]?\s+/i, "").replace(/^(?:pay\s+scale|salary|emoluments|वेतन(?:मान)?)\s*[:：\-–]\s*/iu, "").slice(0, 200);
      return { salary: fact(value, page.page_number, line, "medium") };
    }
  }
  return {};
}

/* ------------------------------------------------------------------ */
/* Vacancy — TOTAL row with category-sum consistency                   */
/* ------------------------------------------------------------------ */

const TOTAL_ROW_RE = /^(?:\|?\s*)?(?:grand\s+)?total\b|^(?:\|?\s*)?(?:कुल\s*(?:योग|पद)?|योग)\b/iu;
const TOTAL_EXCLUDE_RE = /marks?|questions?|duration|minutes?|hours?|अंक|प्रश्न|समय|fee|शुल्क|₹|rs\.?/iu;
const VACANCY_CONTEXT_RE = /vacanc|posts?\b|पद|रिक्ति/iu;

/**
 * Find the total column of a TOTAL row. A column equal to the running sum of the
 * columns before it is a (sub)total; subtotals are not added again. The last such
 * column is the grand total (later columns are e.g. PwBD / ESM breakdowns already
 * included in it). Without any such column the last number is taken, unverified.
 */
function totalColumn(nums) {
  // Grouped tables (Male SC..UR | subtotal | Female SC..UR | subtotal | grand total):
  // the grand total is the column equal to the sum of the group subtotals.
  const structure = learnStructure(nums);
  if (structure && structure.groups.length >= 2) {
    if (structure.grandIndex != null) return { total: nums[structure.grandIndex], consistent: true, inconsistent: false };
    return { total: nums[nums.length - 1], consistent: false, inconsistent: true };
  }
  let running = 0;
  let counted = 0;
  let found = null;
  for (let i = 0; i < nums.length; i += 1) {
    const n = nums[i];
    if (counted >= 2 && n === running) {
      found = { total: n, index: i };
      continue;
    }
    running += n;
    counted += 1;
  }
  if (found) return { total: found.total, consistent: true, inconsistent: false };
  const total = nums[nums.length - 1];
  return { total, consistent: false, inconsistent: nums.length >= 3 };
}

function vacancyFacts(pages) {
  const rows = [];
  for (const page of pages) {
    const text = toAsciiDigits(String(page.text || ""));
    if (!VACANCY_CONTEXT_RE.test(text)) continue;
    for (const line of pageLines(page)) {
      if (!TOTAL_ROW_RE.test(line) || TOTAL_EXCLUDE_RE.test(line)) continue;
      const nums = (line.match(/(?<![\d./-])\d{1,3}(?:,\d{2,3})+(?![\d/])|(?<![\d./-])\d{1,6}(?![\d./-])/g) || []).map((n) => Number(n.replace(/,/g, "")));
      if (!nums.length) continue;
      const check = totalColumn(nums);
      if (!check.total) continue;
      rows.push({ ...check, page: page.page_number, line });
    }
  }
  if (!rows.length) return {};
  const best = rows.find((r) => r.consistent) || rows.reduce((a, b) => (b.total > a.total ? b : a));
  const out = {
    vacancy_total: fact(best.total, best.page, best.line, best.consistent ? "high" : "medium", {
      consistency: best.consistent ? "category_sum_matches" : best.inconsistent ? "category_sum_mismatch" : "single_value"
    })
  };
  if (best.inconsistent) out.vacancy_total.warning = "total_row_does_not_equal_category_sum";
  return out;
}

/* ------------------------------------------------------------------ */
/* Typed URLs (harvested links only)                                   */
/* ------------------------------------------------------------------ */

const URL_TYPES = [
  { field: "apply_url", re: /apply|registration|register|login|candidate\s+portal|आवेदन|पंजीकरण/iu },
  { field: "admit_card_url", re: /admit\s*card|admission\s+certificate|hall\s*ticket|call\s*letter|प्रवेश\s*पत्र/iu },
  { field: "answer_key_url", re: /answer\s*key|उत्तर\s*कुंजी/iu },
  { field: "result_url", re: /result|परिणाम/iu },
  { field: "notification_url", re: /notification|advertisement|detailed\s+notice|विज्ञापन|अधिसूचना/iu }
];

function urlFacts(links) {
  const out = {};
  for (const l of links || []) {
    if (!l || !l.url) continue;
    const hay = `${l.anchor || ""} ${l.context || ""}`;
    for (const t of URL_TYPES) {
      if (out[t.field] || !t.re.test(hay)) continue;
      out[t.field] = fact(l.url, l.page_number, l.anchor || l.context || l.url, "medium");
      break;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Changes (corrigendum / extension)                                   */
/* ------------------------------------------------------------------ */

const CHANGE_VERB_RE = /extended|revised|rescheduled|postponed|preponed|modified|changed|amended|re-?opened|increased|decreased|बढ़ा(?:ई|या)|संशोधित|परिवर्तित|स्थगित/iu;
const REFERENCE_BEFORE_RE = /(?:\bdated|\bdt\.?|दिनांक(?:ित)?|दि\.)\s*[:：]?\s*$/iu;
const AGE_RELAXATION_HI_RE = /आयु\s*सीमा\s*में\s*(?:\S+\s+){0,4}छूट|अधिकतम\s+आयु\s*सीमा\s*में/iu;

const OLD_NEW_BEFORE_RE = /(?:extended|postponed|preponed|rescheduled|changed|revised|shifted|modified)\s+from\s*$/iu;
const QUOTED_SUBJECT_RE = /[‘'"“]([^’'"”\n]{6,90}(?:\n[^’'"”\n]{0,90})?)[’'"”]/gu;

/** The quoted subject ("‘Window for Online Application Form Correction’") preceding a change line. */
function quotedSubject(lines, index) {
  const before = lines.slice(Math.max(0, index - 3), index + 1).join("\n");
  let last = null;
  for (const m of before.matchAll(QUOTED_SUBJECT_RE)) last = m[1];
  return last ? last.replace(/\s+/g, " ").trim() : null;
}

function changeFacts(pages) {
  const changes = [];
  for (const page of pages) {
    const lines = pageLines(page);
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      // A date introduced by "dated / दिनांक(ित)" references an earlier document; it is not the changed value.
      const dates = findDates(line).filter((d) => d.valid && !REFERENCE_BEFORE_RE.test(line.slice(Math.max(0, d.index - 14), d.index)));
      if (CHANGE_VERB_RE.test(line) && dates.length) {
        const fallbackLabel = line.slice(0, dates[0].index).replace(/[:：\-–|]+\s*$/u, "").trim().slice(0, 120) || null;
        const item = { label: quotedSubject(lines, li) || fallbackLabel, page: page.page_number, evidence: line.slice(0, 240), source: SOURCE, confidence: "medium" };
        const between = dates.length >= 2 ? line.slice(dates[0].index + dates[0].raw.length, dates[1].index) : "";
        const isRange = dates.length >= 2 && RANGE_SEP_RE.test(between);
        if (isRange && OLD_NEW_BEFORE_RE.test(line.slice(0, dates[0].index))) {
          item.old_value = dates[0].raw;
          item.new_value = dates[1].raw;
        } else if (isRange) {
          item.old_value = null;
          item.new_value = `${dates[0].raw} to ${dates[1].raw}`;
        } else {
          item.old_value = null;
          item.new_value = dates[dates.length - 1].raw;
        }
        changes.push(item);
      } else if (AGE_RELAXATION_HI_RE.test(line)) {
        changes.push({ field: "age_relaxation", label: "आयु सीमा में छूट", old_value: null, new_value: null, page: page.page_number, evidence: line.slice(0, 240), source: SOURCE, confidence: "low" });
      }
      if (changes.length >= 20) return changes;
    }
  }
  return changes;
}

/**
 * @param {{ pages: Array<{page_number:number,text:string}>, links?: Array, identity?: object }} input
 * @returns {Record<string, object|object[]>}
 */
function extractLabelledSignals(input = {}) {
  const pages = Array.isArray(input.pages) ? input.pages : [];
  const signals = {};
  const identity = input.identity || {};
  for (const k of ["advertisement_no", "notification_no", "organization", "exam_name", "post_name", "recruitment_year"]) {
    const f = identity[k];
    if (f && f.value != null && f.source === "pdf") signals[k] = fact(f.value, f.page, f.evidence, f.confidence);
  }
  Object.assign(
    signals,
    dateFacts(pages),
    feeFacts(pages),
    ageFacts(pages),
    firstNonEmpty(
      labelledText(pages, QUALIFICATION_LABEL_RE, "educational_qualification"),
      headingBlockText(pages, QUALIFICATION_LABEL_RE, "educational_qualification")
    ),
    firstNonEmpty(
      labelledText(pages, /selection\s+(?:process|procedure)|scheme\s+of\s+(?:the\s+)?exam(?:ination)?|चयन\s+प्रक्रिया/iu, "selection_process"),
      selectionSentence(pages)
    ),
    salaryFacts(pages),
    vacancyFacts(pages),
    urlFacts(input.links)
  );
  const changes = changeFacts(pages);
  if (changes.length) signals.changes = changes;
  const tables = vacancyTableSignals(pages);
  if (tables.length) signals.vacancy_tables = tables;
  return signals;
}

/** Compact, JSON-safe vacancy-table analyses (validated rows only become facts later). */
function vacancyTableSignals(pages) {
  return findVacancyTables(pages)
    .slice(0, 6)
    .map((t) => {
      const rows = tableFactRows(t);
      return {
        page: t.page,
        header: t.header,
        ok: t.ok,
        rowCount: t.rows.length,
        grandTotal: t.grandTotal,
        totalRow: t.totalRow,
        issues: t.issues.slice(0, 12).map((x) => ({ code: x.code, severity: x.severity, message: x.message, page: x.page || t.page, label: x.label || null, evidence: x.evidence || null })),
        posts: rows.posts.map((r) => ({ ...r, source: SOURCE })),
        categories: rows.categories.map((r) => ({ ...r, source: SOURCE }))
      };
    });
}

module.exports = {
  extractLabelledSignals,
  dateFacts,
  feeFacts,
  ageFacts,
  vacancyFacts,
  vacancyTableSignals,
  urlFacts,
  changeFacts
};
