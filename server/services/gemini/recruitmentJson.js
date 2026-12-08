"use strict";

/**
 * One recruitment JSON shape for Gemini Web paste and a future Gemini API response.
 * Parsing never calls a network and never publishes.
 */

const SCHEMA_VERSION = 1;
const SOURCES = new Set(["gemini_web", "gemini_api"]);
const DATE_KEYS = ["notificationDate", "startDate", "lastDate", "examDate", "admitCardDate", "resultDate"];

const GEMINI_WEB_PROMPT = [
  "Read this official recruitment notice (PDF or image). Reply with ONLY JSON, no markdown, using this shape:",
  "{",
  '  "title": "",',
  '  "organization": "",',
  '  "postName": "",',
  '  "advertisementNo": "",',
  '  "totalPosts": "",',
  '  "qualification": "",',
  '  "ageLimit": "",',
  '  "applicationFee": "",',
  '  "eligibility": "",',
  '  "importantDates": { "notificationDate": "", "startDate": "", "lastDate": "", "examDate": "", "admitCardDate": "", "resultDate": "" },',
  '  "vacancies": [{ "post": "", "posts": "", "category": "" }],',
  '  "importantSections": [{ "heading": "", "body": "" }],',
  '  "links": { "official": "", "apply": "", "notificationPdf": "" }',
  "}",
  "Copy only text that is visible in the notice. Leave unknown fields as empty strings. Do not invent dates, fees, or vacancy counts."
].join("\n");

function clip(value, max) {
  const text = String(value == null ? "" : value).replace(/\u0000/g, "").trim();
  return text.length > max ? text.slice(0, max) : text;
}

function emptyRecruitment() {
  return {
    title: "",
    organization: "",
    postName: "",
    advertisementNo: "",
    totalPosts: "",
    qualification: "",
    ageLimit: "",
    applicationFee: "",
    eligibility: "",
    importantDates: {
      notificationDate: "",
      startDate: "",
      lastDate: "",
      examDate: "",
      admitCardDate: "",
      resultDate: ""
    },
    vacancies: [],
    importantSections: [],
    links: { official: "", apply: "", notificationPdf: "" }
  };
}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeVacancies(list) {
  const rows = Array.isArray(list) ? list : [];
  return rows.slice(0, 50).map((row) => {
    const item = asObject(row);
    return {
      post: clip(item.post || item.name || item.postName, 160),
      posts: clip(item.posts || item.vacancies || item.count || item.total, 40),
      category: clip(item.category || "", 80)
    };
  }).filter((row) => row.post || row.posts);
}

function normalizeSections(list) {
  const rows = Array.isArray(list) ? list : [];
  return rows.slice(0, 30).map((row) => {
    const item = asObject(row);
    return {
      heading: clip(item.heading || item.title || "Section", 160),
      body: clip(item.body || item.text || item.content, 8000)
    };
  }).filter((row) => row.body);
}

function normalizeLinks(links) {
  const item = asObject(links);
  return {
    official: clip(item.official || item.officialWebsite || item.website, 500),
    apply: clip(item.apply || item.applyOnline || item.application, 500),
    notificationPdf: clip(item.notificationPdf || item.pdf || item.notification, 500)
  };
}

function normalizeDates(raw, flat) {
  const item = asObject(raw);
  const dates = {};
  for (const key of DATE_KEYS) dates[key] = clip(item[key], 40);
  if (!dates.lastDate) dates.lastDate = clip(flat.lastDate || flat.last_date, 40);
  if (!dates.startDate) dates.startDate = clip(flat.startDate || flat.start_date, 40);
  if (!dates.examDate) dates.examDate = clip(flat.examDate || flat.exam_date, 40);
  return dates;
}

function normalizeRecruitment(input) {
  const raw = asObject(input);
  const nested = asObject(raw.recruitment);
  const src = Object.keys(nested).length ? { ...raw, ...nested } : raw;
  const recruitment = emptyRecruitment();
  recruitment.title = clip(src.title || src.recruitmentTitle, 300);
  recruitment.organization = clip(src.organization || src.department || src.organisation, 200);
  recruitment.postName = clip(src.postName || src.post_name || src.post, 200);
  recruitment.advertisementNo = clip(src.advertisementNo || src.advertisement_no || src.advtNo || src.advt, 80);
  recruitment.totalPosts = clip(src.totalPosts || src.total_posts || src.vacanciesTotal, 40);
  recruitment.qualification = clip(src.qualification, 500);
  recruitment.ageLimit = clip(src.ageLimit || src.age, 120);
  recruitment.applicationFee = clip(src.applicationFee || src.fee, 120);
  recruitment.eligibility = clip(src.eligibility, 4000);
  recruitment.importantDates = normalizeDates(src.importantDates || src.dates, src);
  recruitment.vacancies = normalizeVacancies(src.vacancies);
  recruitment.importantSections = normalizeSections(src.importantSections || src.sections);
  recruitment.links = normalizeLinks(src.links);
  return recruitment;
}

function stripFence(text) {
  const trimmed = String(text || "").trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function parseLabeled(text) {
  const recruitment = emptyRecruitment();
  const lines = String(text || "").split(/\r?\n/);
  let section = null;
  const sectionLines = [];
  function flushSection() {
    if (!section) return;
    const body = sectionLines.join("\n").trim();
    if (body) recruitment.importantSections.push({ heading: section, body: body.slice(0, 8000) });
    section = null;
    sectionLines.length = 0;
  }
  const fieldMap = {
    title: "title",
    organization: "organization",
    organisation: "organization",
    department: "organization",
    "post name": "postName",
    post: "postName",
    "advertisement no": "advertisementNo",
    "advertisement number": "advertisementNo",
    advt: "advertisementNo",
    "advt no": "advertisementNo",
    "total posts": "totalPosts",
    "total vacancies": "totalPosts",
    qualification: "qualification",
    "age limit": "ageLimit",
    age: "ageLimit",
    "application fee": "applicationFee",
    fee: "applicationFee",
    eligibility: "eligibility",
    "last date": "lastDate",
    "start date": "startDate",
    "exam date": "examDate",
    "notification date": "notificationDate",
    "admit card date": "admitCardDate",
    "result date": "resultDate",
    "official link": "official",
    "official website": "official",
    "apply link": "apply",
    "notification pdf": "notificationPdf"
  };
  for (const line of lines) {
    const sectionMatch = line.match(/^\s*section\s*:\s*(.+)\s*$/i);
    if (sectionMatch) {
      flushSection();
      section = clip(sectionMatch[1], 160);
      continue;
    }
    if (section) {
      sectionLines.push(line);
      continue;
    }
    const vacancy = line.match(/^\s*vacancy\s*:\s*(.+)\s*$/i);
    if (vacancy) {
      const parts = vacancy[1].split("|").map((part) => part.trim());
      recruitment.vacancies.push({
        post: clip(parts[0], 160),
        posts: clip(parts[1] || "", 40),
        category: clip(parts[2] || "", 80)
      });
      continue;
    }
    const labeled = line.match(/^\s*([^:]{2,40})\s*:\s*(.*)\s*$/);
    if (!labeled) continue;
    const key = fieldMap[labeled[1].trim().toLowerCase()];
    const value = labeled[2].trim();
    if (!key || !value) continue;
    if (DATE_KEYS.includes(key) || key === "lastDate" || key === "startDate" || key === "examDate") {
      const dateKey = key === "lastDate" ? "lastDate" : key === "startDate" ? "startDate" : key === "examDate" ? "examDate" : key;
      recruitment.importantDates[dateKey] = clip(value, 40);
    } else if (key === "official" || key === "apply" || key === "notificationPdf") {
      recruitment.links[key] = clip(value, 500);
    } else {
      recruitment[key] = clip(value, key === "eligibility" ? 4000 : 300);
    }
  }
  flushSection();
  recruitment.vacancies = recruitment.vacancies.filter((row) => row.post || row.posts).slice(0, 50);
  recruitment.importantSections = recruitment.importantSections.slice(0, 30);
  return recruitment;
}

function parsePastedRecruitment(text, source) {
  const cleaned = stripFence(text);
  if (!cleaned) {
    const err = new Error("Paste the Gemini output before validation.");
    err.statusCode = 400;
    err.code = "gemini_output_empty";
    throw err;
  }
  if (cleaned.length > 400000) {
    const err = new Error("Gemini output is too long (max 400000 characters).");
    err.statusCode = 400;
    err.code = "gemini_output_too_long";
    throw err;
  }
  let recruitment;
  if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      const err = new Error("Gemini JSON could not be parsed. Paste the JSON only, or use Title: / Section: lines.");
      err.statusCode = 400;
      err.code = "gemini_json_invalid";
      throw err;
    }
    if (Array.isArray(parsed)) {
      const err = new Error("Gemini output must be one recruitment object, not a list.");
      err.statusCode = 400;
      err.code = "gemini_json_invalid";
      throw err;
    }
    recruitment = normalizeRecruitment(parsed);
  } else {
    recruitment = parseLabeled(cleaned);
  }
  const channel = SOURCES.has(source) ? source : "gemini_web";
  return {
    schemaVersion: SCHEMA_VERSION,
    source: channel,
    recruitment
  };
}

function looksLikeUrl(value) {
  return value === "" || /^https?:\/\/[^\s]+$/i.test(value);
}

function validateRecruitmentDocument(doc) {
  const recruitment = doc && doc.recruitment ? doc.recruitment : emptyRecruitment();
  const errors = [];
  const warnings = [];
  const body = [recruitment.eligibility, ...recruitment.importantSections.map((row) => row.body)].join("\n").trim();
  if (recruitment.title.length < 3 && body.length < 20) {
    errors.push({ field: "title", message: "Add a title (3+ characters) or notice text (20+ characters)." });
  }
  if (recruitment.title && recruitment.title.length < 3) {
    warnings.push({ field: "title", message: "Title is shorter than 3 characters." });
  }
  if (!recruitment.organization) warnings.push({ field: "organization", message: "Organization is missing." });
  if (!recruitment.advertisementNo) warnings.push({ field: "advertisementNo", message: "Advertisement number is missing, so duplicate matching is weaker." });
  if (!recruitment.postName) warnings.push({ field: "postName", message: "Post name is missing." });
  if (!recruitment.totalPosts && recruitment.vacancies.length === 0) {
    warnings.push({ field: "vacancies", message: "Vacancy count is missing." });
  }
  if (!recruitment.importantDates.lastDate) warnings.push({ field: "lastDate", message: "Last date is missing." });
  if (!recruitment.eligibility) warnings.push({ field: "eligibility", message: "Eligibility is missing." });
  for (const [key, value] of Object.entries(recruitment.links)) {
    if (value && !looksLikeUrl(value)) warnings.push({ field: `links.${key}`, message: "Link is not an http(s) URL." });
  }
  if (!recruitment.links.official) warnings.push({ field: "links.official", message: "Official website link is missing." });
  return {
    ok: errors.length === 0,
    errors,
    warnings
  };
}

function slugHintFromTitle(title) {
  const slug = String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug || "recruitment";
}

function renderDraftText(doc) {
  const r = doc.recruitment;
  const lines = [];
  if (r.organization) lines.push(`Organization: ${r.organization}`);
  if (r.postName) lines.push(`Post: ${r.postName}`);
  if (r.advertisementNo) lines.push(`Advertisement No: ${r.advertisementNo}`);
  if (r.totalPosts) lines.push(`Total posts: ${r.totalPosts}`);
  if (r.qualification) lines.push(`Qualification: ${r.qualification}`);
  if (r.ageLimit) lines.push(`Age limit: ${r.ageLimit}`);
  if (r.applicationFee) lines.push(`Application fee: ${r.applicationFee}`);
  const dates = Object.entries(r.importantDates).filter(([, value]) => value);
  if (dates.length) {
    lines.push("Important dates");
    for (const [key, value] of dates) lines.push(`${key}: ${value}`);
  }
  if (r.eligibility) {
    lines.push("Eligibility");
    lines.push(r.eligibility);
  }
  if (r.vacancies.length) {
    lines.push("Vacancies");
    for (const row of r.vacancies) {
      lines.push([row.post, row.posts, row.category].filter(Boolean).join(" | "));
    }
  }
  for (const [label, value] of [["Official website", r.links.official], ["Apply online", r.links.apply], ["Notification PDF", r.links.notificationPdf]]) {
    if (value) lines.push(`${label}: ${value}`);
  }
  for (const section of r.importantSections) {
    lines.push(section.heading);
    lines.push(section.body);
  }
  lines.push("Prepared from reviewed Gemini output. Check every field against the official notice before Manual Publish.");
  return lines.join("\n\n");
}

function toGeneratorPayload(doc, sessionId) {
  const r = doc.recruitment;
  return {
    title: r.title || "Recruitment draft",
    data: renderDraftText(doc),
    lastDate: r.importantDates.lastDate || "",
    post_name: r.postName || "",
    total_posts: r.totalPosts || "",
    advertisement_no: r.advertisementNo || "",
    pageUrl: slugHintFromTitle(r.title),
    geminiImport: {
      sessionId: String(sessionId || ""),
      source: doc.source,
      schemaVersion: doc.schemaVersion,
      reviewedAt: new Date().toISOString()
    }
  };
}

module.exports = {
  SCHEMA_VERSION,
  GEMINI_WEB_PROMPT,
  emptyRecruitment,
  parsePastedRecruitment,
  validateRecruitmentDocument,
  toGeneratorPayload,
  slugHintFromTitle
};
