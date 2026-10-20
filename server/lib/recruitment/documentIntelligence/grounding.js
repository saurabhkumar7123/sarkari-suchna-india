"use strict";

/**
 * Deterministic grounding of AI-extracted facts against page-tagged source text.
 *
 * A non-null fact is VERIFIED only when:
 *  - its page exists and its evidence text is found on that page;
 *  - dates parse, are plausible, and every date in the value appears in the evidence;
 *  - every number in the value (vacancy, fee, age, marks, …) appears in the evidence;
 *  - URLs are in the allowed set (harvested PDF links / supplied official URLs).
 * Unverified facts are excluded from the draft and reported. Date-order
 * conflicts are flagged, never corrected.
 */

const { evidenceKey, looseKey, toAsciiDigits } = require("./unicodeText");
const { findDates, isPlausibleNoticeDate } = require("./dates");
const { fieldKind } = require("./aiSchemas");

const REASONS = Object.freeze({
  PAGE_MISSING: "evidence_page_missing",
  EVIDENCE_MISSING: "evidence_missing",
  EVIDENCE_NOT_ON_PAGE: "evidence_not_on_stated_page",
  DATE_INVALID: "date_invalid",
  DATE_IMPLAUSIBLE: "date_implausible",
  DATE_NOT_IN_EVIDENCE: "date_not_in_evidence",
  DATE_PURPOSE_NOT_ESTABLISHED: "date_purpose_not_established",
  NUMBER_NOT_IN_EVIDENCE: "number_not_in_evidence",
  URL_NOT_ALLOWED: "url_not_in_allowed_sources",
  URL_INVALID: "url_invalid",
  URL_PURPOSE_NOT_ESTABLISHED: "url_purpose_not_established",
  VALUE_NOT_IN_EVIDENCE: "value_not_supported_by_evidence",
  IDENTIFIER_NOT_LABELLED: "identifier_not_explicitly_labelled",
  IDENTIFIER_LOOKS_LIKE_DATE_OR_PAGE: "identifier_is_date_page_tier_or_year",
  VACANCY_CATEGORY_ROW: "vacancy_category_row_not_total"
});

const VALIDATION_STATUS = Object.freeze({
  VERIFIED: "verified",
  REJECTED: "rejected",
  CONFLICT: "conflict"
});

/**
 * A typed URL is accepted only when the source establishes its purpose (evidence,
 * link anchor/context or the URL path). An official homepage is not an apply link.
 */
const URL_PURPOSE_RE = Object.freeze({
  apply_online_url: /apply|application|registration|register|login|candidate\s+portal|online\s+form|आवेदन|पंजीकरण/iu,
  apply_url: /apply|application|registration|register|login|candidate\s+portal|online\s+form|आवेदन|पंजीकरण/iu,
  admit_card_url: /admit|admission\s+certificate|hall\s*ticket|call\s*letter|e-?admit|प्रवेश\s*पत्र/iu,
  answer_key_url: /answer[\s_-]*keys?|उत्तर\s*कुंजी/iu,
  objection_url: /objection|challenge|representation|आपत्ति/iu,
  result_url: /result|merit|qualified|परिणाम/iu,
  final_result_url: /result|merit|select(?:ed|ion)\s+list|परिणाम/iu,
  scorecard_url: /score\s*card|marks|अंक/iu,
  cutoff_url: /cut[\s-]*off|कट\s*ऑफ/iu,
  merit_list_url: /merit|select(?:ed|ion)\s+list|मेरिट/iu,
  notification_url: /notification|advertisement|notice|\.pdf|विज्ञापन|अधिसूचना|सूचना/iu
});

/** Stage dates are accepted only when their evidence names that kind of date. */
const DATE_PURPOSE_RE = Object.freeze({
  release_date: /admit|hall\s*ticket|call\s*letter|admission\s+certificate|city|intimation|answer\s*keys?|release|download|uploaded|available|प्रवेश\s*पत्र|उत्तर\s*कुंजी|जारी|उपलब्ध/iu,
  exam_date: /exam|test|cbt|cbe|tier|shift|schedul|conducted|held|परीक्षा/iu,
  objection_start_date: /objection|challenge|representation|आपत्ति/iu,
  objection_last_date: /objection|challenge|representation|आपत्ति/iu,
  result_date: /result|declared|merit|qualified|परिणाम/iu,
  final_result_date: /result|declared|merit|select|परिणाम/iu,
  fee_payment_last_date: /fee|payment|शुल्क|भुगतान/iu,
  correction_window: /correction|edit|modif|सुधार|संशोधन/iu,
  age_as_on_date: /\bage\b|as\s+on|आयु/iu
});

/** A category fee row may state a concession instead of an amount ("Exempted", "Nil"). */
const FEE_CONCESSION_RE = /exempt|\bnil\b|\bfree\b|no\s+fee|छूट|निःशुल्क|शुल्क\s+नहीं|शुल्क\s+(?:से\s+)?मुक्त|शून्य/iu;

/** Labels that make a value an advertisement / notification / notice number. */
const IDENTIFIER_LABEL_RE =
  /\b(?:advt|advertisement|notification|notice|cen|employment\s+notice|corrigendum)\b\.?\s*(?:no|number|sr\.?\s*no)?\.?|विज्ञापन\s*(?:संख्या|सं\.?|क्रमांक)|अधिसूचना\s*(?:संख्या|सं\.?|क्रमांक)|विज्ञप्ति\s*(?:संख्या|सं\.?)/iu;
const NOT_IDENTIFIER_RE = /^(?:(?:tier|phase|paper|stage|part|page|pg)[\s.:-]*(?:[ivx]+|\d{1,3})|(?:19|20)\d{2}|\d{1,3}|page\s+\d+\s+of\s+\d+)$/i;

/** A vacancy number printed right after a category label is a category row, not the total. */
const CATEGORY_LABEL_SRC = "(?:UR|GEN(?:ERAL)?|OBC(?:-NCL)?|SC|ST|EWS|PwBD|PH|ESM|ExSM|Ex-?SM|अनारक्षित|अनुसूचित\\s+(?:जाति|जनजाति)|अन्य\\s+पिछड़ा\\s+वर्ग|आर्थिक\\s+रूप\\s+से\\s+कमजोर)";
const TOTAL_LABEL_RE = /\btotal\b|\bgrand\s+total\b|कुल|योग/iu;

function normalizeUrl(url) {
  try {
    const u = new URL(String(url).trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${host}${path}${u.search}`.toLowerCase();
  } catch {
    return null;
  }
}

function numbersIn(text) {
  const src = toAsciiDigits(String(text || "")).replace(/(\d),(?=\d)/g, "$1");
  return (src.match(/\d+(?:\.\d+)?/g) || []).map((n) => String(Number(n)));
}

function buildPageIndex(pages) {
  const map = new Map();
  for (const p of pages || []) {
    const text = String(p.text || "");
    const linkText = (p.links || []).map((l) => `${l.anchor || ""} ${l.url}`).join("\n");
    map.set(Number(p.page_number), {
      raw: `${text}\n${linkText}`,
      exact: evidenceKey(`${text}\n${linkText}`),
      loose: looseKey(`${text}\n${linkText}`)
    });
  }
  return map;
}

function evidenceOnPage(pageEntry, evidence) {
  if (!pageEntry || !evidence) return false;
  const ek = evidenceKey(evidence);
  if (ek && pageEntry.exact.includes(ek)) return true;
  const lk = looseKey(evidence);
  if (lk && lk.length >= 3 && pageEntry.loose.includes(lk)) return true;
  // Tolerate evidence that spans a line break / table cell join.
  const tokens = lk.split(" ").filter((t) => t.length >= 2);
  if (tokens.length >= 4) {
    const hit = tokens.filter((t) => pageEntry.loose.includes(t)).length;
    if (hit / tokens.length >= 0.9) {
      const half = Math.ceil(tokens.length / 2);
      const head = tokens.slice(0, half).join(" ");
      const tail = tokens.slice(half).join(" ");
      return pageEntry.loose.includes(head) && pageEntry.loose.includes(tail);
    }
  }
  return false;
}

function verifyDates(value, evidence, referenceYear) {
  const valueDates = findDates(value);
  if (!valueDates.length) return { ok: false, reason: REASONS.DATE_INVALID };
  if (valueDates.some((d) => !d.valid)) return { ok: false, reason: REASONS.DATE_INVALID };
  if (valueDates.some((d) => !isPlausibleNoticeDate(d.iso, referenceYear))) {
    return { ok: false, reason: REASONS.DATE_IMPLAUSIBLE };
  }
  const evIsos = new Set(findDates(evidence).filter((d) => d.valid).map((d) => d.iso));
  if (!valueDates.every((d) => evIsos.has(d.iso))) return { ok: false, reason: REASONS.DATE_NOT_IN_EVIDENCE };
  return { ok: true, normalized: valueDates.map((d) => d.iso) };
}

function verifyNumbers(value, evidence) {
  const vn = numbersIn(value);
  if (!vn.length) return { ok: true };
  const en = new Set(numbersIn(evidence));
  if (!vn.every((n) => en.has(n))) return { ok: false, reason: REASONS.NUMBER_NOT_IN_EVIDENCE };
  return { ok: true, normalized: vn.map(Number) };
}

function verifyTextValue(value, evidence) {
  const nums = verifyNumbers(value, evidence);
  if (!nums.ok) return nums;
  const vk = looseKey(value);
  const ek = looseKey(evidence);
  if (!vk) return { ok: false, reason: REASONS.VALUE_NOT_IN_EVIDENCE };
  if (ek.includes(vk)) return { ok: true };
  const tokens = vk.split(" ").filter((t) => t.length >= 3);
  if (!tokens.length) return { ok: ek.includes(vk), reason: REASONS.VALUE_NOT_IN_EVIDENCE };
  const hit = tokens.filter((t) => ek.includes(t)).length;
  if (hit / tokens.length >= 0.7) return { ok: true };
  return { ok: false, reason: REASONS.VALUE_NOT_IN_EVIDENCE };
}

/**
 * An advertisement / notification number must be explicitly labelled in its evidence
 * and must not be a date, Tier/Phase/page number or a bare year.
 */
function verifyIdentifier(value, evidence) {
  const v = String(value).trim();
  if (NOT_IDENTIFIER_RE.test(v)) return { ok: false, reason: REASONS.IDENTIFIER_LOOKS_LIKE_DATE_OR_PAGE };
  const dates = findDates(v);
  if (dates.length && !v.replace(dates[0].raw, "").replace(/[^\p{L}\p{N}]/gu, "")) {
    return { ok: false, reason: REASONS.IDENTIFIER_LOOKS_LIKE_DATE_OR_PAGE };
  }
  if (!IDENTIFIER_LABEL_RE.test(evidence)) return { ok: false, reason: REASONS.IDENTIFIER_NOT_LABELLED };
  return verifyTextValue(v, evidence);
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isCategoryRowValue(value, evidence) {
  const ev = toAsciiDigits(String(evidence || ""));
  if (TOTAL_LABEL_RE.test(ev)) return false;
  return numbersIn(value).some((n) => new RegExp(`${CATEGORY_LABEL_SRC}\\s*[-:=–(]?\\s*${escapeRe(n)}(?!\\d)`, "iu").test(ev.replace(/(\d),(?=\d)/g, "$1")));
}

function urlPurposeEstablished(name, value, evidence, ctx) {
  const re = URL_PURPOSE_RE[name];
  if (!re) return true;
  const context = ctx.linkContext.get(normalizeUrl(value)) || "";
  let path = "";
  try {
    path = decodeURIComponent(new URL(value).pathname);
  } catch {
    path = "";
  }
  return re.test(`${evidence} ${context} ${path}`);
}

function verifiedFact(fields, ctx) {
  const fact = { ...fields, verified: true, validationStatus: VALIDATION_STATUS.VERIFIED };
  if (ctx.sourceUrl) fact.sourceUrl = ctx.sourceUrl;
  return fact;
}

/**
 * Ground one evidence envelope.
 * @returns {{ ok: boolean, fact?: object, reason?: string }}
 */
function groundEnvelope(name, env, ctx, kindOverride) {
  if (!env || env.value == null || String(env.value).trim() === "") return { ok: true, fact: null };
  const kind = kindOverride || fieldKind(name);
  const value = String(env.value).trim();
  const evidence = env.evidence == null ? "" : String(env.evidence);
  const page = env.page == null ? null : Number(env.page);

  if (kind === "url") {
    const norm = normalizeUrl(value);
    if (!norm) return { ok: false, reason: REASONS.URL_INVALID };
    if (!ctx.allowedUrls.has(norm)) return { ok: false, reason: REASONS.URL_NOT_ALLOWED };
    if (!urlPurposeEstablished(name, value, evidence, ctx)) return { ok: false, reason: REASONS.URL_PURPOSE_NOT_ESTABLISHED };
    return {
      ok: true,
      fact: verifiedFact({ value, page, evidence: evidence || null, confidence: env.confidence || "medium", kind }, ctx)
    };
  }

  if (page == null || !ctx.pageIndex.has(page)) return { ok: false, reason: REASONS.PAGE_MISSING };
  if (!evidence.trim()) return { ok: false, reason: REASONS.EVIDENCE_MISSING };
  if (!evidenceOnPage(ctx.pageIndex.get(page), evidence)) return { ok: false, reason: REASONS.EVIDENCE_NOT_ON_PAGE };
  // A table continued on the next page: each part must be on its own page.
  const cont = env.continuation && env.continuation.evidence ? env.continuation : null;
  const contPage = cont ? Number(cont.page) : null;
  if (cont && (contPage !== page + 1 || !ctx.pageIndex.has(contPage))) return { ok: false, reason: REASONS.PAGE_MISSING };
  if (cont && !evidenceOnPage(ctx.pageIndex.get(contPage), String(cont.evidence))) return { ok: false, reason: REASONS.EVIDENCE_NOT_ON_PAGE };
  const allEvidence = cont ? `${evidence}\n${cont.evidence}` : evidence;

  let check;
  if (kind === "date") {
    check = verifyDates(value, allEvidence, ctx.referenceYear);
    if (check.ok && DATE_PURPOSE_RE[name] && !DATE_PURPOSE_RE[name].test(allEvidence)) check = { ok: false, reason: REASONS.DATE_PURPOSE_NOT_ESTABLISHED };
  } else if (kind === "identifier") check = verifyIdentifier(value, allEvidence);
  else if (kind === "money" && !numbersIn(value).length && FEE_CONCESSION_RE.test(value)) {
    check = verifyTextValue(value, allEvidence);
  } else if (kind === "number" || kind === "money" || kind === "age" || kind === "year") {
    check = verifyNumbers(value, allEvidence);
    if (check.ok && !numbersIn(value).length) check = { ok: false, reason: REASONS.NUMBER_NOT_IN_EVIDENCE };
  } else check = verifyTextValue(value, allEvidence);
  if (check.ok && name === "vacancy_count" && isCategoryRowValue(value, allEvidence)) check = { ok: false, reason: REASONS.VACANCY_CATEGORY_ROW };
  if (!check.ok) return { ok: false, reason: check.reason };

  const fact = verifiedFact({ value, page, evidence: evidence.trim().slice(0, 300), confidence: env.confidence || "medium", kind }, ctx);
  if (cont) fact.continuation = { page: contPage, evidence: String(cont.evidence).trim().slice(0, 300) };
  if (check.normalized) fact.normalized = check.normalized;
  return { ok: true, fact };
}

function buildContext(input) {
  const allowed = new Set();
  const linkContext = new Map();
  for (const l of input.links || []) {
    const n = normalizeUrl(l && (l.url || l.uri));
    if (!n) continue;
    allowed.add(n);
    linkContext.set(n, `${linkContext.get(n) || ""} ${l.anchor || ""} ${l.context || ""}`.trim());
  }
  for (const u of input.officialUrls || []) {
    const n = normalizeUrl(u);
    if (n) allowed.add(n);
  }
  return {
    pageIndex: buildPageIndex(input.pages),
    allowedUrls: allowed,
    linkContext,
    sourceUrl: input.sourceUrl || null,
    referenceYear: input.referenceYear || new Date().getUTCFullYear()
  };
}

const DATE_ORDER_RULES = Object.freeze([
  ["application_start_date", "application_last_date"],
  ["application_last_date", "exam_date"],
  ["objection_start_date", "objection_last_date"],
  ["release_date", "exam_date"]
]);

/**
 * Ground a facts object (scalar envelopes, labelled lists, corrections).
 * @param {object} facts call-2 shaped object
 * @param {{ pages: Array, links?: Array, officialUrls?: string[], referenceYear?: number }} input
 */
function groundFacts(facts, input) {
  const ctx = buildContext(input);
  const verified = {};
  const unverified = [];
  const conflicts = [];
  const warnings = [];

  for (const [name, raw] of Object.entries(facts || {})) {
    if (name === "warnings") continue;
    if (name === "corrections") {
      const kept = [];
      for (const [i, c] of (Array.isArray(raw) ? raw : []).entries()) {
        if (!c || c.new_value == null) continue;
        const kind = fieldKind(c.field) === "url" ? "url" : fieldKind(c.field);
        const r = groundEnvelope(c.field, { value: c.new_value, page: c.page, evidence: c.evidence, confidence: c.confidence }, ctx, kind === "text" ? "text" : kind);
        if (r.ok && r.fact) {
          let oldOk = true;
          if (c.old_value != null && String(c.old_value).trim()) {
            oldOk = verifyNumbers(c.old_value, c.evidence || "").ok;
          }
          kept.push({ ...c, ...r.fact, field: c.field, label: c.label || null, old_value: oldOk ? c.old_value : null, new_value: c.new_value });
          if (!oldOk) warnings.push(`correction_old_value_unverified:${c.field}`);
        } else if (!r.ok) {
          unverified.push({ field: `corrections[${i}].${c.field}`, value: c.new_value, page: c.page, reason: r.reason });
        }
      }
      verified.corrections = kept;
      continue;
    }
    if (Array.isArray(raw)) {
      const kept = [];
      raw.forEach((item, i) => {
        const r = groundEnvelope(name, item, ctx);
        if (r.ok && r.fact) kept.push({ label: item.label || null, ...r.fact });
        else if (!r.ok) unverified.push({ field: `${name}[${i}]`, label: item && item.label, value: item && item.value, page: item && item.page, reason: r.reason });
      });
      verified[name] = kept;
      continue;
    }
    if (raw && typeof raw === "object" && "value" in raw) {
      const r = groundEnvelope(name, raw, ctx);
      if (r.ok) verified[name] = r.fact;
      else {
        verified[name] = null;
        unverified.push({ field: name, value: raw.value, page: raw.page, reason: r.reason });
      }
    }
  }

  for (const [a, b] of DATE_ORDER_RULES) {
    const fa = verified[a];
    const fb = verified[b];
    if (fa && fb && fa.normalized && fb.normalized) {
      const start = fa.normalized[0];
      const end = fb.normalized[fb.normalized.length - 1];
      if (start > end) {
        conflicts.push({ type: "date_order", fields: [a, b], values: [fa.value, fb.value], message: `${a} (${fa.value}) is after ${b} (${fb.value})` });
        fa.conflict = true;
        fb.conflict = true;
        fa.validationStatus = VALIDATION_STATUS.CONFLICT;
        fb.validationStatus = VALIDATION_STATUS.CONFLICT;
      }
    }
  }

  return { verified, unverified: unverified.map((u) => ({ ...u, validationStatus: VALIDATION_STATUS.REJECTED })), conflicts, warnings };
}

/** Ground AI call-1 identity envelopes (same rules; organization/title are text). */
function groundIdentity(identity, input) {
  const facts = {};
  for (const [k, v] of Object.entries(identity || {})) facts[k] = v;
  return groundFacts(facts, input);
}

function factKey(fact) {
  if (!fact) return null;
  if (Array.isArray(fact.normalized) && fact.normalized.length) return JSON.stringify(fact.normalized.map(String));
  if (fact.kind === "url") return normalizeUrl(fact.value);
  const nums = numbersIn(fact.value);
  if (nums.length) return JSON.stringify(nums);
  return looseKey(fact.value);
}

/**
 * Merge independently grounded AI facts and deterministic facts, field by field.
 *  - both verified and equal       → one fact, source "ai+deterministic"
 *  - both verified but different   → deterministic (labelled) value kept, CONFLICT raised
 *  - only one verified             → that one (source "ai" / "deterministic")
 * AI rejections are always reported; deterministic rejections only when nothing verified.
 * @param {{verified:object,unverified:object[],conflicts:object[],warnings:string[]}|null} ai
 * @param {{verified:object,unverified:object[],conflicts:object[],warnings:string[]}} det
 */
function mergeGroundedFacts(ai, det) {
  const verified = {};
  const conflicts = [...((ai && ai.conflicts) || []), ...((det && det.conflicts) || [])];
  const warnings = [...((ai && ai.warnings) || []), ...((det && det.warnings) || [])];
  const unverified = [...((ai && ai.unverified) || []).map((u) => ({ ...u, source: "ai" }))];
  const av = (ai && ai.verified) || {};
  const dv = (det && det.verified) || {};
  const sources = {};
  for (const name of new Set([...Object.keys(av), ...Object.keys(dv)])) {
    const a = av[name];
    const d = dv[name];
    if (Array.isArray(a) || Array.isArray(d)) {
      if (Array.isArray(a) && a.length) {
        verified[name] = a.map((x) => ({ ...x, source: "ai" }));
        sources[name] = "ai";
      } else if (Array.isArray(d) && d.length) {
        verified[name] = d.map((x) => ({ ...x, source: "deterministic" }));
        sources[name] = "deterministic";
      } else verified[name] = [];
      continue;
    }
    if (a && d) {
      if (factKey(a) === factKey(d)) {
        verified[name] = { ...a, source: "ai+deterministic" };
        sources[name] = "ai+deterministic";
      } else {
        verified[name] = { ...d, source: "deterministic", conflict: true, aiValue: a.value, validationStatus: VALIDATION_STATUS.CONFLICT };
        sources[name] = "conflict";
        conflicts.push({
          type: "ai_deterministic_mismatch",
          fields: [name],
          values: [a.value, d.value],
          message: `${name}: AI "${a.value}" (p${a.page}) vs labelled "${d.value}" (p${d.page})`
        });
      }
    } else if (a) {
      verified[name] = { ...a, source: "ai" };
      sources[name] = "ai";
    } else if (d) {
      verified[name] = { ...d, source: "deterministic" };
      sources[name] = "deterministic";
    } else {
      verified[name] = null;
    }
  }
  if (!ai) unverified.push(...((det && det.unverified) || []).map((u) => ({ ...u, source: "deterministic" })));
  return { verified, unverified, conflicts, warnings, sources };
}

/** Cross-check grounded facts against deterministic pre-pass values. */
function crossCheckWithPrepass(verified, prepass) {
  const conflicts = [];
  const vac = verified.vacancy_count;
  const labelledTotals = (prepass.vacancies || []).filter((v) => v.confidence === "high").map((v) => v.value);
  const totalRow = prepass.signals && prepass.signals.vacancy_total;
  if (totalRow && totalRow.confidence === "high") labelledTotals.push(Number(totalRow.value));
  if (vac && labelledTotals.length) {
    const n = Number(String(vac.value).replace(/[^\d]/g, ""));
    if (Number.isFinite(n) && !labelledTotals.includes(n)) {
      conflicts.push({ type: "vacancy_total_mismatch", fields: ["vacancy_count"], values: [vac.value, labelledTotals.join(", ")], message: "AI vacancy count differs from labelled total in the source" });
    }
  }
  return conflicts;
}

module.exports = {
  mergeGroundedFacts,
  REASONS,
  VALIDATION_STATUS,
  URL_PURPOSE_RE,
  normalizeUrl,
  numbersIn,
  groundEnvelope,
  buildGroundingContext: buildContext,
  groundFacts,
  groundIdentity,
  crossCheckWithPrepass,
  DATE_ORDER_RULES
};
