"use strict";

/**
 * Recruitment ↔ Draft ↔ Event ↔ Page integrity.
 *
 * 1. Report (read-only): every query runs inside `START TRANSACTION READ ONLY` and is rolled back,
 *    so MySQL itself refuses any write. Rows carry record ids, the detected issue and a suggested
 *    action; nothing is corrected.
 * 2. Backfill proposals (dry run, read-only): only mappings whose evidence is unambiguous are
 *    proposed; everything else is listed as "manual review" and left untouched.
 * 3. Backfill apply / rollback: OFF unless RECRUITMENT_LIFECYCLE_BACKFILL_ENABLED is true, and even
 *    then one proposal at a time, with explicit confirmation, a written reason, the exact expected
 *    "before" values, an audit row and a ledger row (before / after) that a rollback restores from.
 */

const db = require("../config/db");
const { parseEnvFlag } = require("../config/recruitmentLifecycle");
const associationAudit = require("./associationAudit.service");

const BACKFILL_FLAG = "RECRUITMENT_LIFECYCLE_BACKFILL_ENABLED";
const ROW_LIMIT = 500;
const LEDGER = "recruitment_backfill_actions";

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function isBackfillEnabled() {
  return parseEnvFlag(process.env[BACKFILL_FLAG]);
}

function idOrNull(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parsePayload(text) {
  if (!text) return {};
  try {
    const p = typeof text === "string" ? JSON.parse(text) : text;
    return p && typeof p === "object" && !Array.isArray(p) ? p : {};
  } catch {
    return null;
  }
}

function payloadHints(payload) {
  const p = payload || {};
  const mc = p.mergeContext && typeof p.mergeContext === "object" ? p.mergeContext : {};
  const te = p.templateExtraction && typeof p.templateExtraction === "object" ? p.templateExtraction : null;
  return {
    recruitmentId: idOrNull(mc.recruitment && mc.recruitment.id),
    eventId: idOrNull(mc.event && mc.event.id),
    eventType: mc.event && mc.event.type ? String(mc.event.type) : null,
    canonicalPageId: idOrNull(mc.canonicalPage && mc.canonicalPage.pageId),
    origin: p.origin || null,
    updateId: idOrNull(p.updateId != null ? p.updateId : p.update_id),
    family: te && te.classification ? te.classification.family || null : null
  };
}

/** Run `work(query)` in a READ ONLY transaction that is always rolled back. */
async function withReadOnly(work) {
  const conn = await db.getConnection();
  try {
    await conn.query("START TRANSACTION READ ONLY");
    const query = async (sql, params = []) => {
      if (!/^\s*SELECT\b/i.test(sql)) throw new Error("integrity report runs SELECT statements only");
      const [rows] = await conn.query(sql, params);
      return Array.isArray(rows) ? rows : [];
    };
    return await work(query);
  } finally {
    try {
      await conn.query("ROLLBACK");
    } catch {
      /* the read-only transaction holds no changes */
    }
    conn.release();
  }
}

async function tablePresence(query) {
  const rows = await query(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name IN ('generator_drafts','pages','recruitments','recruitment_events','recruitment_update_workspaces','page_versions')`
  );
  const names = new Set(rows.map((r) => r.name || r.NAME || r.TABLE_NAME));
  return {
    drafts: names.has("generator_drafts"),
    pages: names.has("pages"),
    recruitments: names.has("recruitments"),
    events: names.has("recruitment_events"),
    workspaces: names.has("recruitment_update_workspaces"),
    versions: names.has("page_versions")
  };
}

function row(issue, severity, ids, detail, suggestedAction) {
  return { issue, severity, ids, detail, suggestedAction };
}

const CHECKS = Object.freeze([
  "unlinked_draft",
  "draft_missing_recruitment_id",
  "draft_missing_event_id",
  "draft_event_recruitment_mismatch",
  "draft_event_missing_or_invalid",
  "draft_page_mismatch",
  "duplicate_pending_drafts",
  "recruitment_page_without_lifecycle_history",
  "possible_duplicate_recruitment",
  "published_draft_missing_page_linkage",
  "recruitment_multiple_pages",
  "multiple_active_events_same_type",
  "published_draft_without_event",
  "stale_open_update_workspace",
  "recruitment_draft_without_workspace",
  "update_workspace_binding_mismatch",
  "update_workspace_event_not_pending",
  "recruitment_publish_without_workspace"
]);

/** Read-only integrity report. */
async function buildReport() {
  return withReadOnly(async (query) => {
    const t = await tablePresence(query);
    const rows = [];
    const unavailable = [];
    if (!t.drafts || !t.pages || !t.recruitments || !t.events) {
      unavailable.push("core lifecycle tables missing");
      return { generatedAt: new Date().toISOString(), readOnly: true, tables: t, checks: CHECKS, unavailable, rows, summary: {} };
    }

    const openDrafts = await query(
      `SELECT id, title, recruitment_id, recruitment_event_id, payload, updated_at FROM generator_drafts WHERE status = 'draft' ORDER BY id LIMIT ${ROW_LIMIT}`
    );
    const linkedPages = await query(
      `SELECT id, slug, recruitment_id, recruitment_event_id FROM pages WHERE deleted = 0 AND recruitment_id IS NOT NULL ORDER BY id LIMIT ${ROW_LIMIT * 4}`
    );
    const pagesByRecruitment = new Map();
    for (const p of linkedPages) {
      const rid = Number(p.recruitment_id);
      if (!pagesByRecruitment.has(rid)) pagesByRecruitment.set(rid, []);
      pagesByRecruitment.get(rid).push(p);
    }

    for (const d of openDrafts) {
      const payload = parsePayload(d.payload);
      const ids = { draftId: Number(d.id), recruitmentId: idOrNull(d.recruitment_id), eventId: idOrNull(d.recruitment_event_id) };
      if (payload === null) {
        rows.push(row("draft_missing_recruitment_id", "warning", ids, "Draft payload is unreadable JSON; its association cannot be checked.", "Open the draft; re-create it if the content is lost. Publishing is refused while unreadable."));
        continue;
      }
      const h = payloadHints(payload);
      if (ids.recruitmentId == null) {
        const hinted = h.recruitmentId || h.updateId || h.origin === "manual_update" || (h.family && h.family !== "NEW_RECRUITMENT");
        if (hinted)
          rows.push(
            row(
              "draft_missing_recruitment_id",
              "warning",
              { ...ids, hintRecruitmentId: h.recruitmentId, hintEventId: h.eventId, updateId: h.updateId },
              `Open draft is not bound to a recruitment but its content refers to ${h.recruitmentId ? `recruitment #${h.recruitmentId}` : h.updateId ? `monitored update #${h.updateId}` : h.family ? `a ${h.family} document` : "a manual update"}.`,
              "Bind it (Recruitment selector in the Generator or Draft Review) after checking the content, or leave it unpublished."
            )
          );
        else
          rows.push(row("unlinked_draft", "info", ids, "Open draft without recruitment binding (may be non-recruitment content).", "No action if it is not a recruitment update; otherwise bind it before publishing."));
        continue;
      }
      if (ids.eventId == null)
        rows.push(
          row(
            "draft_missing_event_id",
            "warning",
            { ...ids, hintEventId: h.eventId },
            `Draft is bound to recruitment #${ids.recruitmentId} but to no stage event; Manual Publish refuses it.`,
            h.eventId ? `Content names event #${h.eventId}: review the backfill proposal, or set the stage event in the Generator.` : "Set the correct stage event in the Generator or start the stage from Recruitment Detail."
          )
        );
      const pages = pagesByRecruitment.get(ids.recruitmentId) || [];
      if (h.canonicalPageId && pages.length === 1 && Number(pages[0].id) !== h.canonicalPageId)
        rows.push(
          row(
            "draft_page_mismatch",
            "warning",
            { ...ids, expectedPageId: h.canonicalPageId, canonicalPageId: Number(pages[0].id) },
            `Draft was prepared for page #${h.canonicalPageId}, but the recruitment's page is #${pages[0].id} (/${pages[0].slug}).`,
            "Do not publish it; start a new update from Recruitment Detail."
          )
        );
    }

    for (const r of await query(
      `SELECT d.id, d.status, d.recruitment_id, d.recruitment_event_id, e.recruitment_id AS event_recruitment_id
       FROM generator_drafts d JOIN recruitment_events e ON e.id = d.recruitment_event_id
       WHERE d.recruitment_id IS NULL OR e.recruitment_id <> d.recruitment_id LIMIT ${ROW_LIMIT}`
    ))
      rows.push(
        row(
          "draft_event_recruitment_mismatch",
          "critical",
          { draftId: Number(r.id), recruitmentId: idOrNull(r.recruitment_id), eventId: Number(r.recruitment_event_id), eventRecruitmentId: Number(r.event_recruitment_id) },
          `Draft (${r.status}) is bound to event #${r.recruitment_event_id} of recruitment #${r.event_recruitment_id}, not of its own recruitment #${r.recruitment_id ?? "none"}.`,
          "Manual review: correct the stage event in the Generator (audited). Not proposed for automatic backfill."
        )
      );

    for (const r of await query(
      `SELECT d.id, d.recruitment_id, d.recruitment_event_id, e.id AS event_id, e.status AS event_status
       FROM generator_drafts d LEFT JOIN recruitment_events e ON e.id = d.recruitment_event_id
       WHERE d.status = 'draft' AND d.recruitment_event_id IS NOT NULL AND (e.id IS NULL OR e.status IN ('cancelled', 'superseded')) LIMIT ${ROW_LIMIT}`
    ))
      rows.push(
        row(
          "draft_event_missing_or_invalid",
          "warning",
          { draftId: Number(r.id), recruitmentId: idOrNull(r.recruitment_id), eventId: Number(r.recruitment_event_id) },
          r.event_id == null ? `Bound event #${r.recruitment_event_id} does not exist.` : `Bound event #${r.recruitment_event_id} is ${r.event_status}; Manual Publish refuses it.`,
          "Discard the draft's update or bind the current stage event."
        )
      );

    for (const r of await query(
      `SELECT d.id, d.recruitment_id, d.published_page_id, p.recruitment_id AS page_recruitment_id, p.slug
       FROM generator_drafts d JOIN pages p ON p.id = d.published_page_id
       WHERE d.status = 'published' AND d.recruitment_id IS NOT NULL AND p.recruitment_id IS NOT NULL AND p.recruitment_id <> d.recruitment_id LIMIT ${ROW_LIMIT}`
    ))
      rows.push(
        row(
          "draft_page_mismatch",
          "critical",
          { draftId: Number(r.id), recruitmentId: Number(r.recruitment_id), pageId: Number(r.published_page_id), pageRecruitmentId: Number(r.page_recruitment_id) },
          `Published draft of recruitment #${r.recruitment_id} wrote page /${r.slug}, which is now linked to recruitment #${r.page_recruitment_id}.`,
          "Manual review of the page linkage history; never moved automatically."
        )
      );

    for (const r of await query(
      `SELECT recruitment_id, COUNT(*) AS n, GROUP_CONCAT(id ORDER BY id) AS ids FROM generator_drafts
       WHERE status = 'draft' AND recruitment_id IS NOT NULL GROUP BY recruitment_id HAVING COUNT(*) > 1 LIMIT ${ROW_LIMIT}`
    ))
      rows.push(
        row(
          "duplicate_pending_drafts",
          "warning",
          { recruitmentId: Number(r.recruitment_id), draftIds: String(r.ids).split(",").map(Number) },
          `${r.n} open drafts are bound to recruitment #${r.recruitment_id}.`,
          "Keep one pending update; publish or discard the others (nothing is deleted automatically)."
        )
      );

    for (const r of await query(
      `SELECT p.id, p.slug, p.recruitment_id, p.recruitment_event_id,
              (SELECT COUNT(*) FROM recruitment_events e WHERE e.recruitment_id = p.recruitment_id AND e.status = 'active') AS active_events
       FROM pages p WHERE p.deleted = 0 AND p.recruitment_id IS NOT NULL
         AND (p.recruitment_event_id IS NULL OR NOT EXISTS (SELECT 1 FROM recruitment_events e2 WHERE e2.recruitment_id = p.recruitment_id AND e2.status = 'active'))
       LIMIT ${ROW_LIMIT}`
    ))
      rows.push(
        row(
          "recruitment_page_without_lifecycle_history",
          "info",
          { pageId: Number(r.id), recruitmentId: Number(r.recruitment_id), eventId: idOrNull(r.recruitment_event_id) },
          `Page /${r.slug} is linked to recruitment #${r.recruitment_id} ${r.recruitment_event_id == null ? "without a stage event" : ""}${Number(r.active_events) === 0 ? " and the recruitment has no active stage" : ""}.`,
          "Record the current stage through the next Combined Update Draft publish."
        )
      );

    for (const r of await query(
      `SELECT LOWER(TRIM(COALESCE(department, ''))) AS dept, LOWER(TRIM(advertisement_no)) AS adv, COUNT(*) AS n, GROUP_CONCAT(id ORDER BY id) AS ids
       FROM recruitments WHERE advertisement_no IS NOT NULL AND TRIM(advertisement_no) <> ''
       GROUP BY dept, adv HAVING COUNT(*) > 1 LIMIT ${ROW_LIMIT}`
    ))
      rows.push(
        row(
          "possible_duplicate_recruitment",
          "warning",
          { recruitmentIds: String(r.ids).split(",").map(Number) },
          `Same advertisement number "${r.adv}"${r.dept ? ` (${r.dept})` : ""} on ${r.n} recruitments.`,
          "Manual review; recruitments are never merged automatically."
        )
      );
    for (const r of await query(
      `SELECT LOWER(TRIM(COALESCE(department, ''))) AS dept, LOWER(TRIM(post_name)) AS post, cycle_year, COUNT(*) AS n, GROUP_CONCAT(id ORDER BY id) AS ids
       FROM recruitments WHERE post_name IS NOT NULL AND TRIM(post_name) <> ''
       GROUP BY dept, post, cycle_year HAVING COUNT(*) > 1 LIMIT ${ROW_LIMIT}`
    ))
      rows.push(
        row(
          "possible_duplicate_recruitment",
          "info",
          { recruitmentIds: String(r.ids).split(",").map(Number) },
          `Same department / post / year (${r.dept || "-"} · ${r.post} · ${r.cycle_year || "-"}) on ${r.n} recruitments.`,
          "Manual review; recruitments are never merged automatically."
        )
      );

    for (const r of await query(
      `SELECT d.id, d.recruitment_id, d.recruitment_event_id, d.published_page_id, d.published_slug, p.id AS page_id, p.deleted, p.recruitment_id AS page_recruitment_id
       FROM generator_drafts d LEFT JOIN pages p ON p.id = d.published_page_id
       WHERE d.status = 'published' AND d.recruitment_id IS NOT NULL AND (p.id IS NULL OR p.recruitment_id IS NULL OR p.deleted = 1)
       ORDER BY d.id LIMIT ${ROW_LIMIT}`
    ))
      rows.push(
        row(
          "published_draft_missing_page_linkage",
          r.page_id == null || Number(r.deleted) === 1 ? "info" : "warning",
          { draftId: Number(r.id), recruitmentId: Number(r.recruitment_id), eventId: idOrNull(r.recruitment_event_id), pageId: idOrNull(r.published_page_id) },
          r.page_id == null
            ? `Published draft's page (#${r.published_page_id ?? "?"}, /${r.published_slug || "?"}) no longer exists.`
            : Number(r.deleted) === 1
              ? `Published draft's page /${r.published_slug} is in Trash.`
              : `Published draft wrote page /${r.published_slug} (#${r.published_page_id}), but the page is not linked to recruitment #${r.recruitment_id}.`,
          r.page_id == null || Number(r.deleted) === 1 ? "History only; no action." : "Review the backfill proposal (link page to the draft's recruitment)."
        )
      );

    for (const [rid, pages] of pagesByRecruitment)
      if (pages.length > 1)
        rows.push(
          row(
            "recruitment_multiple_pages",
            "critical",
            { recruitmentId: rid, pageIds: pages.map((p) => Number(p.id)) },
            `Recruitment #${rid} has ${pages.length} linked live pages; stage updates are blocked until one canonical page remains.`,
            "Manual review: pages are never moved or unlinked automatically."
          )
        );

    for (const r of await query(
      `SELECT recruitment_id, event_type, COUNT(*) AS n, GROUP_CONCAT(id ORDER BY id) AS ids FROM recruitment_events
       WHERE status = 'active' GROUP BY recruitment_id, event_type HAVING COUNT(*) > 1 LIMIT ${ROW_LIMIT}`
    ))
      rows.push(
        row(
          "multiple_active_events_same_type",
          "warning",
          { recruitmentId: Number(r.recruitment_id), eventIds: String(r.ids).split(",").map(Number) },
          `${r.n} active "${r.event_type}" events (older ones were not superseded).`,
          "Manual review in Recruitment Detail → Stage History; the next publish of that stage supersedes the older ones."
        )
      );

    for (const r of await query(
      `SELECT id, recruitment_id, published_page_id FROM generator_drafts
       WHERE status = 'published' AND recruitment_id IS NOT NULL AND recruitment_event_id IS NULL ORDER BY id LIMIT ${ROW_LIMIT}`
    ))
      rows.push(
        row(
          "published_draft_without_event",
          "info",
          { draftId: Number(r.id), recruitmentId: Number(r.recruitment_id), pageId: idOrNull(r.published_page_id) },
          "Published before stage events were mandatory; its stage is not in the event history.",
          "History only; published drafts are immutable."
        )
      );

    if (t.workspaces) {
      for (const r of await query(
        `SELECT w.id, w.recruitment_id, w.draft_id, w.status, d.status AS draft_status
         FROM recruitment_update_workspaces w LEFT JOIN generator_drafts d ON d.id = w.draft_id
         WHERE w.open_recruitment_id IS NOT NULL AND (d.id IS NULL OR d.status <> 'draft') LIMIT ${ROW_LIMIT}`
      ))
        rows.push(
          row(
            "stale_open_update_workspace",
            "warning",
            { workspaceId: Number(r.id), recruitmentId: Number(r.recruitment_id), draftId: idOrNull(r.draft_id) },
            `Open update #${r.id} points at ${r.draft_status ? `a ${r.draft_status} draft` : "a missing draft"}.`,
            "Discard the update in Recruitment Detail (with a reason)."
          )
        );

      for (const r of await query(
        `SELECT d.id, d.recruitment_id, d.recruitment_event_id, e.status AS event_status, e.event_type
         FROM generator_drafts d
         LEFT JOIN recruitment_update_workspaces w ON w.draft_id = d.id
         LEFT JOIN recruitment_events e ON e.id = d.recruitment_event_id
         WHERE d.status = 'draft' AND d.recruitment_id IS NOT NULL AND d.recruitment_event_id IS NOT NULL AND w.id IS NULL
         ORDER BY d.id LIMIT ${ROW_LIMIT}`
      ))
        rows.push(
          row(
            "recruitment_draft_without_workspace",
            "warning",
            { draftId: Number(r.id), recruitmentId: Number(r.recruitment_id), eventId: Number(r.recruitment_event_id) },
            `Open draft is bound to recruitment #${r.recruitment_id} and stage event #${r.recruitment_event_id}${r.event_status ? ` (${r.event_type}, ${r.event_status})` : ""} but has no update workspace; Manual Publish refuses it.`,
            r.event_status === "pending"
              ? "Open it in the Generator and use “Register as recruitment update”, or clear its stage event there."
              : "Clear the stage event in the Generator (keep the recruitment), then bind a stage; or leave it unpublished."
          )
        );

      for (const r of await query(
        `SELECT w.id, w.recruitment_id, w.recruitment_event_id, w.draft_id, d.recruitment_id AS draft_recruitment_id, d.recruitment_event_id AS draft_event_id
         FROM recruitment_update_workspaces w JOIN generator_drafts d ON d.id = w.draft_id
         WHERE w.open_recruitment_id IS NOT NULL
           AND (NOT (d.recruitment_id <=> w.recruitment_id) OR NOT (d.recruitment_event_id <=> w.recruitment_event_id))
         LIMIT ${ROW_LIMIT}`
      ))
        rows.push(
          row(
            "update_workspace_binding_mismatch",
            "critical",
            { workspaceId: Number(r.id), recruitmentId: Number(r.recruitment_id), eventId: idOrNull(r.recruitment_event_id), draftId: Number(r.draft_id), draftRecruitmentId: idOrNull(r.draft_recruitment_id), draftEventId: idOrNull(r.draft_event_id) },
            `Open update #${r.id} (recruitment #${r.recruitment_id}, event #${r.recruitment_event_id}) holds draft #${r.draft_id}, which is bound to recruitment #${r.draft_recruitment_id ?? "none"} / event #${r.draft_event_id ?? "none"}. Manual Publish refuses it.`,
            "Discard the update in Recruitment Detail (with a reason) and start the stage again."
          )
        );

      for (const r of await query(
        `SELECT w.id, w.recruitment_id, w.recruitment_event_id, e.status AS event_status
         FROM recruitment_update_workspaces w LEFT JOIN recruitment_events e ON e.id = w.recruitment_event_id
         WHERE w.open_recruitment_id IS NOT NULL AND (e.id IS NULL OR e.status <> 'pending')
         LIMIT ${ROW_LIMIT}`
      ))
        rows.push(
          row(
            "update_workspace_event_not_pending",
            "warning",
            { workspaceId: Number(r.id), recruitmentId: Number(r.recruitment_id), eventId: idOrNull(r.recruitment_event_id) },
            r.event_status ? `Open update #${r.id}'s stage event #${r.recruitment_event_id} is ${r.event_status}, not pending; Manual Publish refuses it.` : `Open update #${r.id}'s stage event no longer exists.`,
            "Discard the update in Recruitment Detail (with a reason) and start the stage again."
          )
        );
    }

    if (t.versions) {
      for (const r of await query(
        `SELECT v.id, v.page_id, v.recruitment_id, v.replaced_by_draft_id, v.replaced_by_event_id, v.created_at
         FROM page_versions v
         WHERE v.recruitment_id IS NOT NULL AND v.replaced_by_draft_id IS NOT NULL AND v.replaced_by_workspace_id IS NULL
         ORDER BY v.id LIMIT ${ROW_LIMIT}`
      ))
        rows.push(
          row(
            "recruitment_publish_without_workspace",
            "critical",
            { pageVersionId: Number(r.id), pageId: Number(r.page_id), recruitmentId: Number(r.recruitment_id), draftId: Number(r.replaced_by_draft_id), eventId: idOrNull(r.replaced_by_event_id) },
            `Page #${r.page_id} of recruitment #${r.recruitment_id} was published from draft #${r.replaced_by_draft_id} without a recruitment update workspace (version #${r.id}).`,
            "Manual review: compare the version with the live page in Version History; recruitment pages are now published only from their update workspace."
          )
        );
    }

    const summary = {};
    for (const r of rows) summary[r.issue] = (summary[r.issue] || 0) + 1;
    return { generatedAt: new Date().toISOString(), readOnly: true, tables: t, checks: CHECKS, unavailable, rows, summary };
  });
}

function csvCell(v) {
  const s = v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function reportToCsv(report) {
  const lines = ["issue,severity,ids,detail,suggested_action"];
  for (const r of report.rows) lines.push([r.issue, r.severity, r.ids, r.detail, r.suggestedAction].map(csvCell).join(","));
  return `${lines.join("\n")}\n`;
}

/* ------------------------------ backfill ------------------------------ */

/** Dry run: proposals with unambiguous evidence only; read-only. */
async function buildBackfillProposals() {
  return withReadOnly(async (query) => {
    const t = await tablePresence(query);
    if (!t.drafts || !t.pages || !t.recruitments || !t.events) return { generatedAt: new Date().toISOString(), dryRun: true, proposals: [], manualReview: [] };
    const proposals = [];
    const manualReview = [];
    const eventById = async (id) => (await query("SELECT id, recruitment_id, event_type, status FROM recruitment_events WHERE id = ? LIMIT 1", [id]))[0] || null;

    for (const r of await query(
      `SELECT d.id AS draft_id, d.recruitment_id, d.recruitment_event_id, d.published_page_id, p.slug, p.recruitment_event_id AS page_event_id
       FROM generator_drafts d JOIN pages p ON p.id = d.published_page_id
       WHERE d.status = 'published' AND d.recruitment_id IS NOT NULL AND p.deleted = 0 AND p.recruitment_id IS NULL
       ORDER BY d.id LIMIT ${ROW_LIMIT}`
    )) {
      const pageId = Number(r.published_page_id);
      const rid = Number(r.recruitment_id);
      const writers = await query(
        "SELECT DISTINCT recruitment_id FROM generator_drafts WHERE status = 'published' AND published_page_id = ? AND recruitment_id IS NOT NULL",
        [pageId]
      );
      const others = await query("SELECT id FROM pages WHERE deleted = 0 AND recruitment_id = ? AND id <> ?", [rid, pageId]);
      const ev = r.recruitment_event_id != null ? await eventById(r.recruitment_event_id) : null;
      const evOk = ev && Number(ev.recruitment_id) === rid && ["active", "pending"].includes(String(ev.status));
      const key = `link_page_recruitment:page:${pageId}`;
      if (proposals.some((p) => p.proposalKey === key) || manualReview.some((m) => m.proposalKey === key)) continue;
      if (writers.length !== 1 || others.length) {
        manualReview.push({
          proposalKey: key,
          reason: writers.length !== 1 ? `Page #${pageId} was written by drafts of ${writers.length} recruitments.` : `Recruitment #${rid} already has page #${others[0].id}.`,
          ids: { pageId, recruitmentId: rid, draftId: Number(r.draft_id) }
        });
        continue;
      }
      proposals.push({
        proposalKey: key,
        actionType: "link_page_recruitment",
        entityType: "page",
        entityId: pageId,
        before: { recruitmentId: null, recruitmentEventId: idOrNull(r.page_event_id) },
        after: { recruitmentId: rid, recruitmentEventId: evOk ? Number(ev.id) : null },
        evidence: { publishedByDraftId: Number(r.draft_id), slug: r.slug, draftEventId: idOrNull(r.recruitment_event_id), eventUsable: Boolean(evOk) },
        summary: `Link page /${r.slug} (#${pageId}) to recruitment #${rid}${evOk ? ` and stage event #${ev.id}` : ""} — published by draft #${r.draft_id}.`
      });
    }

    for (const d of await query(
      `SELECT id, recruitment_id, recruitment_event_id, payload FROM generator_drafts WHERE status = 'draft' AND (recruitment_id IS NULL OR recruitment_event_id IS NULL) ORDER BY id LIMIT ${ROW_LIMIT}`
    )) {
      const payload = parsePayload(d.payload);
      if (!payload) continue;
      const h = payloadHints(payload);
      const draftId = Number(d.id);
      const rid = idOrNull(d.recruitment_id);
      if (rid != null && h.eventId) {
        const ev = await eventById(h.eventId);
        const key = `bind_draft_event:draft:${draftId}`;
        if (ev && Number(ev.recruitment_id) === rid && ["active", "pending"].includes(String(ev.status)) && (!h.recruitmentId || h.recruitmentId === rid))
          proposals.push({
            proposalKey: key,
            actionType: "bind_draft_event",
            entityType: "generator_draft",
            entityId: draftId,
            before: { recruitmentId: rid, recruitmentEventId: null },
            after: { recruitmentId: rid, recruitmentEventId: Number(ev.id) },
            evidence: { contentEventId: h.eventId, contentEventType: h.eventType, eventStatus: ev.status, eventType: ev.event_type },
            summary: `Bind draft #${draftId} to its content's stage event #${ev.id} (${ev.event_type}, ${ev.status}).`
          });
        else manualReview.push({ proposalKey: key, reason: `Content names event #${h.eventId}, which is missing, closed or of another recruitment.`, ids: { draftId, recruitmentId: rid } });
      } else if (rid == null && h.recruitmentId) {
        const rec = (await query("SELECT id FROM recruitments WHERE id = ? LIMIT 1", [h.recruitmentId]))[0];
        const ev = h.eventId ? await eventById(h.eventId) : null;
        const key = `bind_draft_recruitment:draft:${draftId}`;
        const evOk = !h.eventId || (ev && Number(ev.recruitment_id) === h.recruitmentId && ["active", "pending"].includes(String(ev.status)));
        if (rec && evOk)
          proposals.push({
            proposalKey: key,
            actionType: "bind_draft_recruitment",
            entityType: "generator_draft",
            entityId: draftId,
            before: { recruitmentId: null, recruitmentEventId: idOrNull(d.recruitment_event_id) },
            after: { recruitmentId: h.recruitmentId, recruitmentEventId: ev ? Number(ev.id) : null },
            evidence: { contentRecruitmentId: h.recruitmentId, contentEventId: h.eventId, origin: h.origin },
            summary: `Bind draft #${draftId} to recruitment #${h.recruitmentId}${ev ? ` / stage event #${ev.id}` : ""} named in its content.`
          });
        else manualReview.push({ proposalKey: key, reason: "Content names a recruitment / event that does not exist or does not match.", ids: { draftId, hintRecruitmentId: h.recruitmentId, hintEventId: h.eventId } });
      }
    }
    return { generatedAt: new Date().toISOString(), dryRun: true, enabled: isBackfillEnabled(), flag: BACKFILL_FLAG, proposals, manualReview };
  });
}

function sameBinding(a, b) {
  return idOrNull(a && a.recruitmentId) === idOrNull(b && b.recruitmentId) && idOrNull(a && a.recruitmentEventId) === idOrNull(b && b.recruitmentEventId);
}

function assertEnabled() {
  if (!isBackfillEnabled())
    throw httpError(403, "backfill_disabled", `Backfill is OFF (${BACKFILL_FLAG} is not enabled). Only the read-only report and dry run are available. Nothing was changed.`);
}

async function assertLedgerReady(conn) {
  const [rows] = await conn.query("SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1", [LEDGER]);
  if (!Array.isArray(rows) || !rows.length)
    throw httpError(503, "backfill_ledger_unavailable", "Backfill needs db/migrations/2026-11-04-recruitment-unified-publish.sql (ledger table missing). Nothing was changed.");
}

async function lockBinding(conn, entityType, entityId) {
  if (entityType === "page") {
    const [rows] = await conn.query("SELECT id, recruitment_id, recruitment_event_id, deleted FROM pages WHERE id = ? LIMIT 1 FOR UPDATE", [entityId]);
    const r = rows && rows[0];
    return r && Number(r.deleted) === 0 ? { recruitmentId: idOrNull(r.recruitment_id), recruitmentEventId: idOrNull(r.recruitment_event_id) } : null;
  }
  const [rows] = await conn.query("SELECT id, status, recruitment_id, recruitment_event_id FROM generator_drafts WHERE id = ? LIMIT 1 FOR UPDATE", [entityId]);
  const r = rows && rows[0];
  return r && String(r.status) === "draft" ? { recruitmentId: idOrNull(r.recruitment_id), recruitmentEventId: idOrNull(r.recruitment_event_id) } : null;
}

/** Guarded repository writers (event must belong to the recruitment; record must be unchanged). */
async function writeBinding(conn, entityType, entityId, binding, expected) {
  const ok =
    entityType === "page"
      ? (await require("../repositories/recruitmentPageLink.repository").setPageLinkageGuarded(conn, entityId, binding, expected.recruitmentId)) === 1
      : await require("../repositories/generatorDraft.repository").updateDraftLinkage(entityId, binding, conn);
  if (!ok) throw httpError(409, "backfill_write_refused", "The binding could not be written (the event does not belong to the recruitment, or the record changed). Nothing was changed.");
}

/**
 * Apply ONE dry-run proposal after human confirmation. The proposal is recomputed; it must still be
 * proposed (unambiguous) and its `before` must equal both `expectedBefore` and the locked row.
 */
async function applyProposal({ proposalKey, expectedBefore, confirm, reason, audit } = {}) {
  assertEnabled();
  if (confirm !== true) throw httpError(400, "backfill_confirmation_required", "Applying a backfill needs explicit confirmation (confirm: true). Nothing was changed.");
  const text = associationAudit.normalizeReason(reason, { required: true });
  if (!audit || !audit.actor) throw httpError(500, "association_audit_actor_missing", "Backfill has no authenticated actor. Nothing was changed.");
  const dry = await buildBackfillProposals();
  const proposal = dry.proposals.find((p) => p.proposalKey === proposalKey);
  if (!proposal) throw httpError(409, "backfill_proposal_not_available", "This proposal is no longer proposed (the data changed or it became ambiguous). Re-run the dry run. Nothing was changed.");
  if (!sameBinding(proposal.before, expectedBefore))
    throw httpError(409, "backfill_before_mismatch", "The reviewed 'before' values no longer match the current record. Re-run the dry run. Nothing was changed.", { current: proposal.before });

  const context = { ...audit, workflow: "recruitment_integrity.backfill" };
  return associationAudit.runAuditedAssociationChange(
    { entityType: proposal.entityType, entityId: proposal.entityId, action: `backfill.${proposal.actionType}`, context, requested: proposal.after },
    async (conn) => {
      await assertLedgerReady(conn);
      const current = await lockBinding(conn, proposal.entityType, proposal.entityId);
      if (!current || !sameBinding(current, proposal.before))
        throw httpError(409, "backfill_before_mismatch", "The record changed after the dry run. Nothing was changed.", { current });
      if (proposal.entityType === "page") {
        const [others] = await conn.query("SELECT id FROM pages WHERE deleted = 0 AND recruitment_id = ? AND id <> ? FOR UPDATE", [proposal.after.recruitmentId, proposal.entityId]);
        if (Array.isArray(others) && others.length) throw httpError(409, "backfill_ambiguous", `Recruitment #${proposal.after.recruitmentId} already has page #${others[0].id}. Nothing was changed.`);
      }
      await writeBinding(conn, proposal.entityType, proposal.entityId, proposal.after, proposal.before);
      const [ins] = await conn.query(
        `INSERT INTO ${LEDGER} (proposal_key, action_type, entity_type, entity_id, status, before_json, after_json, evidence_json, reason, approved_by)
         VALUES (?, ?, ?, ?, 'applied', ?, ?, ?, ?, ?)`,
        [proposal.proposalKey, proposal.actionType, proposal.entityType, proposal.entityId, JSON.stringify(proposal.before), JSON.stringify(proposal.after), JSON.stringify(proposal.evidence || {}), text, String(audit.actor).slice(0, 128)]
      );
      await associationAudit.recordAssociationChange(conn, {
        entityType: proposal.entityType,
        entityId: proposal.entityId,
        action: `backfill.${proposal.actionType}`,
        previous: proposal.before,
        next: proposal.after,
        reason: text,
        context,
        extra: { backfillActionId: ins && ins.insertId ? Number(ins.insertId) : null, proposalKey: proposal.proposalKey, evidence: proposal.evidence || {} }
      });
      return { applied: true, actionId: ins && ins.insertId ? Number(ins.insertId) : null, proposal };
    }
  );
}

/** Restore the `before` values of one applied action, only if the record still has its `after` values. */
async function rollbackAction(actionId, { confirm, reason, audit } = {}) {
  assertEnabled();
  if (confirm !== true) throw httpError(400, "backfill_confirmation_required", "Rolling back needs explicit confirmation (confirm: true). Nothing was changed.");
  const text = associationAudit.normalizeReason(reason, { required: true });
  if (!audit || !audit.actor) throw httpError(500, "association_audit_actor_missing", "Rollback has no authenticated actor. Nothing was changed.");
  const id = idOrNull(actionId);
  if (!id) throw httpError(400, "invalid_action_id", "action id must be a positive integer");
  const context = { ...audit, workflow: "recruitment_integrity.backfill_rollback" };
  return associationAudit.withAssociationTransaction(async (conn) => {
    await assertLedgerReady(conn);
    const [rows] = await conn.query(`SELECT * FROM ${LEDGER} WHERE id = ? LIMIT 1 FOR UPDATE`, [id]);
    const action = rows && rows[0];
    if (!action) throw httpError(404, "backfill_action_not_found", "Backfill action not found");
    if (action.status !== "applied") throw httpError(409, "backfill_action_closed", `Action #${id} is ${action.status}.`);
    const before = JSON.parse(action.before_json);
    const after = JSON.parse(action.after_json);
    const current = await lockBinding(conn, action.entity_type, Number(action.entity_id));
    if (!current || !sameBinding(current, after))
      throw httpError(409, "backfill_rollback_state_changed", "The record changed after the backfill; restore it manually (audited) instead. Nothing was changed.", { current });
    await writeBinding(conn, action.entity_type, Number(action.entity_id), before, after);
    await conn.query(`UPDATE ${LEDGER} SET status = 'rolled_back', rolled_back_by = ?, rolled_back_at = NOW(), rollback_reason = ? WHERE id = ? AND status = 'applied'`, [
      String(audit.actor).slice(0, 128),
      text,
      id
    ]);
    await associationAudit.recordAssociationChange(conn, {
      entityType: action.entity_type,
      entityId: Number(action.entity_id),
      action: `backfill.rollback.${action.action_type}`,
      previous: after,
      next: before,
      reason: text,
      context,
      extra: { backfillActionId: id }
    });
    return { rolledBack: true, actionId: id, restored: before };
  });
}

async function listActions({ limit = 100 } = {}) {
  const [t] = await db.query("SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1", [LEDGER]);
  if (!Array.isArray(t) || !t.length) return { ledgerReady: false, actions: [] };
  const n = Math.min(500, Math.max(1, parseInt(String(limit), 10) || 100));
  const [rows] = await db.query(`SELECT * FROM ${LEDGER} ORDER BY id DESC LIMIT ?`, [n]);
  return { ledgerReady: true, actions: rows || [] };
}

module.exports = {
  BACKFILL_FLAG,
  CHECKS,
  isBackfillEnabled,
  buildReport,
  reportToCsv,
  buildBackfillProposals,
  applyProposal,
  rollbackAction,
  listActions
};
