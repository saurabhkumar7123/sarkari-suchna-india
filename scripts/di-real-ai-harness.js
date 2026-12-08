#!/usr/bin/env node
"use strict";

/**
 * Isolated real-PDF harness for document intelligence (FREE / LOCAL AI ONLY).
 *
 * Isolation (enforced, not configurable):
 *   - never loads .env; DB_* point at a non-existent local schema and no DB query is issued
 *   - analysis cache: temporary directory, file backend only
 *   - no productionRuntime, no publish endpoint, no worker/scheduler, no notifications
 *   - human review → publish is simulated against an in-memory recruitment repository
 *   - OPENAI_API_KEY is removed from the environment; paid AI is hard locked
 *
 * AI runs only when a local provider is configured and reachable
 * (LOCAL_AI_PROVIDER=openai_compatible, LOCAL_AI_MODEL, loopback LOCAL_AI_BASE_URL).
 * Otherwise every document is analysed deterministically and the report says so.
 *
 * Usage: node scripts/di-real-ai-harness.js [--out <dir>] [--summary] [pdf ...]
 */

delete process.env.OPENAI_API_KEY;

process.env.DB_HOST = "127.0.0.1";
process.env.DB_PORT = "1";
process.env.DB_NAME = "__ssi_isolated_harness__";
process.env.DB_USER = "__none__";
process.env.DB_PASSWORD = "";
process.env.DB_CONNECT_TIMEOUT_MS = "1";
for (const flag of [
  "RECRUITMENT_PIPELINE_ENABLED",
  "AUTO_DRAFT_ENABLED",
  "AUTO_PUBLISH_ENABLED",
  "TELEGRAM_DELIVERY_ENABLED",
  "NOTIFICATION_GATEWAY_ENABLED",
  "PRODUCTION_MONITORING_ENABLED",
  "LIVE_CRAWLER_ENABLED",
  "SCHEDULER_ACTIVATION_ENABLED",
  "WORKER_ACTIVATION_ENABLED"
]) {
  process.env[flag] = "false";
}

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const DEFAULT_PDFS = [
  "tests/fixtures/generator-pdf/ssc-cht-tentative-vacancies-09072026.pdf",
  "tests/fixtures/generator-pdf/e2e-download/Notice_16072025.pdf",
  "tests/fixtures/generator-pdf/e2e-download/Notice_30012026.pdf",
  "tests/fixtures/generator-pdf/e2e-download/Notice_31082026.pdf",
  "tests/fixtures/generator-pdf/e2e-download/Notice_of_CTGD_2026.pdf",
  "storage/uploads/pdf/01062026221107-UP_Police_Constable_2026_Age_Related_Notice.pdf",
  "storage/uploads/pdf/02062026163915-Railway_RRB_Technician_CEN_022026_Short_Notice.pdf",
  "storage/uploads/pdf/02062026164540-SSC_CGL_Syllabus_Exam_Pattern_2026.pdf",
  "storage/uploads/pdf/02062026164814-Railway_RRB_ALP_Syllabus_Exam_Pattern_2026.pdf",
  "storage/uploads/pdf/02062026165244-SSC_CG_Constable_2026_Correction_Notice.pdf",
  "storage/uploads/pdf/05052026195303-perfoma.pdf"
].map((p) => path.join(ROOT, p));

const DISPOSABLE_RECRUITMENTS = [
  { id: 9001, title: "SSC Combined Hindi Translators Examination 2026", department: "Staff Selection Commission", status: "active" },
  { id: 9002, title: "SSC Combined Graduate Level Examination 2026", department: "Staff Selection Commission", status: "active" },
  { id: 9003, title: "SSC Constable (GD) in CAPFs, NIA, SSF and Rifleman (GD) in Assam Rifles Examination 2026", department: "Staff Selection Commission", status: "active" }
];

function parseArgs(argv) {
  const out = { pdfs: [], outDir: null, summary: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") out.outDir = argv[(i += 1)];
    else if (argv[i] === "--summary") out.summary = true;
    else out.pdfs.push(path.resolve(argv[i]));
  }
  if (!out.pdfs.length) out.pdfs = DEFAULT_PDFS.filter((p) => fs.existsSync(p));
  return out;
}

function inMemoryRecruitmentRepo() {
  const rows = new Map();
  return {
    rows,
    async getByRecruitmentId(id) {
      return rows.get(Number(id)) || { metadata: {} };
    },
    async upsertExtended(id, patch) {
      const current = rows.get(Number(id)) || { metadata: {} };
      rows.set(Number(id), { ...current, ...patch, metadata: patch.metadata || current.metadata });
      return { ok: true };
    }
  };
}

function compactFact(f) {
  if (!f) return null;
  if (Array.isArray(f)) return f.length ? `${f.length} item(s)` : null;
  return f.value == null ? null : `${f.value} (p${f.page ?? "?"})`;
}

function verifiedSummary(verified) {
  const out = {};
  for (const [k, v] of Object.entries(verified || {})) {
    const c = compactFact(v);
    if (c) out[k] = c;
  }
  return out;
}

/** D6: re-check every accepted critical field directly against the page text. */
function auditGrounding(analysis, document, safeUrls) {
  const { CRITICAL_FIELDS, fieldKind } = require("../server/lib/recruitment/documentIntelligence/aiSchemas");
  const { findDates } = require("../server/lib/recruitment/documentIntelligence/dates");
  const { numbersIn, normalizeUrl } = require("../server/lib/recruitment/documentIntelligence/grounding");
  const { evidenceKey } = require("../server/lib/recruitment/documentIntelligence/unicodeText");
  const pages = new Map(document.pages.map((p) => [Number(p.page_number), p.text]));
  const issues = [];
  for (const field of CRITICAL_FIELDS) {
    const f = analysis.facts.verified[field];
    if (!f || f.value == null) continue;
    const pageText = pages.get(Number(f.page));
    if (!pageText) {
      issues.push({ field, problem: "page_missing" });
      continue;
    }
    const kind = fieldKind(field);
    if (kind !== "url" && (!f.evidence || !evidenceKey(pageText).includes(evidenceKey(f.evidence)))) issues.push({ field, problem: "evidence_not_on_page" });
    if (kind === "date") {
      const want = findDates(f.value).filter((d) => d.valid).map((d) => d.iso);
      const have = new Set(findDates(f.evidence || "").filter((d) => d.valid).map((d) => d.iso));
      if (!want.length || !want.every((iso) => have.has(iso))) issues.push({ field, problem: "date_not_in_evidence" });
    }
    if (kind === "number" || kind === "money" || kind === "age") {
      const have = new Set(numbersIn(f.evidence || ""));
      if (!numbersIn(f.value).every((n) => have.has(n))) issues.push({ field, problem: "number_not_in_evidence" });
    }
    if (kind === "url" && !safeUrls.has(String(normalizeUrl(f.value) || f.value).toLowerCase().replace(/\/+$/, ""))) issues.push({ field, problem: "url_not_harvested" });
  }
  return issues;
}

async function simulateHumanReviewAndPublish(analysis, summary) {
  const { storeVerifiedFactsAfterPublish } = require("../server/lib/recruitment/lifecycleAtomicPublish");
  const repo = inMemoryRecruitmentRepo();
  const recruitmentId = 9999;
  let text = analysis.draft.text;
  const edits = [];
  const posts = text.match(/^Total Posts : (.+)$/m);
  if (posts) {
    text = text.replace(posts[0], "Total Posts : 12345");
    edits.push({ field: "vacancy_count", from: posts[1], to: "12345" });
  }
  const anyDate = text.match(/^(.{3,60}?) : (\d{1,2}[./-]\d{1,2}[./-]\d{4})$/m);
  if (anyDate) {
    text = text.replace(anyDate[0], `${anyDate[1]} : 28/02/2031`);
    edits.push({ field: anyDate[1], from: anyDate[2], to: "28/02/2031" });
  }
  const result = await storeVerifiedFactsAfterPublish({
    recruitmentId,
    draft: { id: 1, payload: { data: analysis.draft.text, documentIntelligence: summary } },
    eventType: analysis.classification.eventType,
    publishedContent: { text, fields: {} },
    approvedBy: "isolated-harness-reviewer",
    repo
  });
  const stored = (repo.rows.get(recruitmentId) || {}).metadata || {};
  const vf = stored.verifiedFacts || {};
  const checks = [];
  if (posts) {
    checks.push({
      check: "edited vacancy is canonical",
      pass: Boolean(vf.vacancy_count && vf.vacancy_count.value === "12345" && vf.vacancy_count.humanEdited === true && vf.vacancy_count.evidence === null)
    });
  }

  const envelopes = [];
  for (const [field, value] of Object.entries(vf)) {
    if (field === "important_dates" && Array.isArray(value)) value.forEach((item) => envelopes.push({ key: `important_dates:${item.label}`, env: item }));
    else if (value && typeof value === "object" && !Array.isArray(value)) envelopes.push({ key: field, env: value });
  }
  const edited = envelopes.filter((e) => e.env.humanEdited === true);
  const fromSource = envelopes.filter((e) => e.env.humanEdited === false);
  if (edits.length) {
    checks.push({
      check: "human edit stored as canonical value without fabricated evidence",
      pass:
        edited.length === edits.length &&
        edited.every((e) => e.env.evidence == null && e.env.page == null && e.env.sourceVerified === false && e.env.sourceEvidence && e.env.sourceEvidence.evidence)
    });
  }
  checks.push({
    check: "unedited facts keep source evidence and human approval",
    pass: fromSource.every((e) => e.env.sourceVerified === true && e.env.humanApproved === true && e.env.evidence)
  });

  const { diffVerifiedFacts } = require("../server/lib/recruitment/documentIntelligence/factDiff");
  const { looseKey: looseLabel } = require("../server/lib/recruitment/documentIntelligence/unicodeText");
  const rediff = diffVerifiedFacts({ existing: vf, incoming: analysis.facts.verified, documentType: analysis.classification.documentType });
  const editedKeys = new Set(edited.map((e) => (e.key.startsWith("important_dates:") ? `important_dates:${looseLabel(e.env.label)}` : e.key)));
  const editedEntries = rediff.entries.filter((e) => editedKeys.has(e.field));
  if (edited.length) {
    checks.push({
      check: "re-processing the same PDF cannot overwrite a human-approved value (CONFLICT, not UPDATE)",
      pass: editedEntries.length === edited.length && editedEntries.every((e) => e.action === "CONFLICT" && e.reason === "differs_from_human_approved_value"),
      entries: editedEntries.map((e) => ({ field: e.field, action: e.action, reason: e.reason || null }))
    });
  }
  return { simulatedEdits: edits, store: result, checks, humanEdits: (stored.verifiedFactsSource || {}).humanEdits || [] };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = args.outDir || fs.mkdtempSync(path.join(os.tmpdir(), "ssi-di-real-ai-"));
  const cacheDir = path.join(outDir, "analysis-cache");
  fs.mkdirSync(cacheDir, { recursive: true });

  const { resolveAiProvider, providerModelLabel } = require("../server/lib/recruitment/documentIntelligence/aiProvider");
  const provider = resolveAiProvider();
  const probe = provider.kind === "local" ? await provider.probe() : provider.status();
  const realAi = provider.kind === "local" && probe.available === true;
  const { extractGeneratorPdfText } = require("../server/services/pdfGeneratorExtract.service");
  const { analyzeOfficialDocument, summarizeAnalysis, toDocumentModel } = require("../server/lib/recruitment/documentIntelligence/documentPipeline");
  const { decideAutomationDraft } = require("../server/lib/recruitment/documentIntelligence/automationDraftDecision");
  const { createDocumentAnalysisStore } = require("../server/repositories/documentAnalysisCache.repository");
  const { createAnalysisCache } = require("../server/lib/recruitment/documentIntelligence/durableAnalysisCache");
  const { normalizeUrl } = require("../server/lib/recruitment/documentIntelligence/grounding");
  const cache = createAnalysisCache({ store: createDocumentAnalysisStore({ dir: cacheDir, useDb: false }) });
  const model = providerModelLabel(provider);
  const aiProvider = realAi ? provider : resolveAiProvider({ env: {} });
  const notRun = `NOT RUN — local AI unavailable (${probe.reason || "unknown"})`;

  const reports = [];
  for (const pdfPath of args.pdfs) {
    const buffer = fs.readFileSync(pdfPath);
    const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
    let extraction;
    try {
      extraction = await extractGeneratorPdfText(buffer);
    } catch (err) {
      reports.push({ document: path.basename(pdfPath), sha256, error: `extraction_failed:${err.code || err.message}` });
      continue;
    }
    const sourcePdfUrl = `https://ssc.gov.in/harness/${encodeURIComponent(path.basename(pdfPath))}`;
    const analysis = await analyzeOfficialDocument({
      notice: { title: path.basename(pdfPath, ".pdf"), url: sourcePdfUrl },
      extraction,
      sourcePdfUrl,
      documentHash: sha256,
      candidateRecruitments: DISPOSABLE_RECRUITMENTS,
      aiProvider,
      model,
      analysisCache: cache,
      generateSummary: args.summary && realAi
    });
    const document = toDocumentModel(extraction);
    const safeUrls = new Set(
      [sourcePdfUrl, ...(extraction.links || []).map((l) => l.url), ...document.pages.flatMap((p) => (p.text.match(/https?:\/\/\S+/g) || []))]
        .map((u) => String(u).replace(/[.,;:!?'"\u2018\u2019\u201C\u201D\]})]+$/u, ""))
        .map((u) => String(normalizeUrl(u) || u).toLowerCase().replace(/\/+$/, ""))
    );
    const decision = decideAutomationDraft(analysis);
    const summary = summarizeAnalysis(analysis);
    const groundingIssues = auditGrounding(analysis, document, safeUrls);
    const review = await simulateHumanReviewAndPublish(analysis, summary);
    const identity = Object.fromEntries(
      Object.entries(analysis.identity || {})
        .filter(([, f]) => f && f.value != null)
        .map(([k, f]) => [k, `${f.value} [${f.source}${f.page ? ` p${f.page}` : ""}]`])
    );
    reports.push({
      document: path.basename(pdfPath),
      sha256,
      documentType: `${analysis.classification.documentType}${analysis.classification.subtype ? `/${analysis.classification.subtype}` : ""}`,
      classificationConfidence: `${analysis.classification.confidence} (${analysis.classification.source})`,
      identity,
      matchResult: `${analysis.matching.matchLevel}${analysis.matching.selectedRecruitmentId ? ` → disposable #${analysis.matching.selectedRecruitmentId}` : ""} · decision ${analysis.persistence.decision}`,
      extractionQuality: `${analysis.extraction.reliable ? "reliable" : "UNRELIABLE"} · ${analysis.extraction.documentKind || "?"} · ${analysis.extraction.pageCount} page(s) · status ${analysis.extraction.status || "?"}${analysis.extraction.reasons.length ? ` · ${analysis.extraction.reasons.join(",")}` : ""}`,
      classificationWarnings: analysis.classification.warnings,
      stage: analysis.classification.eventType,
      aiCall1: realAi ? (analysis.ai.call1.ok ? `ok (${analysis.ai.call1.model}${analysis.ai.call1.cached ? ", cached" : ""})` : `failed: ${analysis.ai.call1.error || analysis.ai.call1.skipped}`) : notRun,
      aiCall2: realAi ? (analysis.ai.call2.ok ? `ok (${analysis.ai.call2.schemaKey})` : `failed/skipped: ${analysis.ai.call2.error || analysis.ai.call2.skipped}`) : notRun,
      aiCall3: analysis.ai.call3,
      pagesSentToAi: { call1: analysis.ai.call1.pages, call2: analysis.ai.call2.pages },
      factSources: analysis.facts.sources,
      deterministicSignals: Object.fromEntries(
        Object.entries(analysis.prepass.signals || {}).map(([k, v]) => [k, Array.isArray(v) ? `${v.length} item(s)` : `${v.value} (p${v.page}, ${v.confidence}${v.ambiguous ? ", ambiguous" : ""})`])
      ),
      grounding: `${Object.keys(verifiedSummary(analysis.facts.verified)).length} verified field(s), ${analysis.facts.unverified.length} rejected, ${analysis.facts.conflicts.length} conflict(s); independent audit issues: ${groundingIssues.length}`,
      groundingAuditIssues: groundingIssues,
      verifiedFacts: verifiedSummary(analysis.facts.verified),
      factsSource: analysis.facts.source,
      rejectedFacts: analysis.facts.unverified.map((u) => `${u.field}: ${u.reason}`),
      warnings: analysis.validation.problems.concat(analysis.validation.warnings).map((w) => w.code + (w.field ? `:${w.field}` : "")),
      finalDraftSource: decision.draftSource,
      automationReasons: decision.reasons,
      humanReviewRequired: decision.humanReviewRequired,
      autoPublishAllowed: decision.autoPublishAllowed,
      humanReviewSimulation: review
    });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    realAiCalled: realAi,
    paidAiUsed: false,
    provider: { id: provider.id, kind: provider.kind, model: realAi ? model : null, probe },
    note: realAi
      ? `Local AI structured calls were made (${model}). No paid AI.`
      : `LOCAL AI NOT RUN — ${probe.reason || "unavailable"}. Deterministic pipeline only. No paid AI.`,
    isolation: { database: "none (DB_* forced to a non-existent local schema)", cacheDir, publish: "simulated, in-memory repository" },
    documents: reports
  };
  const file = path.join(outDir, "real-ai-report.json");
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  process.stdout.write(`${JSON.stringify({ report: file, realAiCalled: realAi, documents: reports.length })}\n`);
}

main().then(
  () => process.exit(0),
  (err) => {
    process.stderr.write(`harness failed: ${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  }
);
