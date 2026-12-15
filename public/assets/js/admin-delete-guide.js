/**
 * Delete & Archive Guide.
 * Presentation only. Callers still use the existing confirmations and delete APIs.
 * This module never deletes, unlinks, or force-deletes a record.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.AdminDeleteGuide = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const STATUS = {
    complete: { key: "complete", label: "Complete", icon: "✓" },
    blocked: { key: "blocked", label: "Action Required", icon: "!" },
    check: { key: "check", label: "Check Required", icon: "•" },
    protected: { key: "protected", label: "Protected History", icon: "▣" }
  };

  const RECOMMENDATIONS = {
    permanent_delete: {
      tone: "delete",
      title: "Permanent delete",
      body: "No dependent records are blocking this delete. Only this record is removed. Audit history stays. The existing confirmation still runs before anything is deleted."
    },
    archive: {
      tone: "archive",
      title: "Archive",
      body: "Close or Bulk Archive keeps this recruitment and every dependent record. Nothing is deleted, unlinked, or detached."
    },
    close: {
      tone: "archive",
      title: "Close",
      body: "Close the recruitment first. Its pages, drafts, updates and reviews stay. Take Offline is next."
    },
    move_to_trash: {
      tone: "archive",
      title: "Move to Trash",
      body: "The recruitment is closed and its canonical page is offline. Move it to Trash. From Trash you can Restore it or permanently delete the records that belong only to it. Ids, the canonical slug and page versions are not changed by this step."
    },
    restore: {
      tone: "archive",
      title: "Restore",
      body: "Restore removes the trash marker only. The recruitment id, canonical URL, slug and page versions stay as they are."
    },
    ignore: {
      tone: "keep",
      title: "Ignore",
      body: "Ignore removes the update from the active list and keeps the record so it can be restored. The update is not deleted."
    },
    keep: {
      tone: "keep",
      title: "Keep",
      body: "This record is protected history. No deletion is required, and nothing was deleted."
    },
    take_offline: {
      tone: "archive",
      title: "Take offline",
      body: "Take the canonical page offline in Recruitment Details. The page, its content, and its versions stay. It is not permanently deleted from Admin."
    },
    trash_first: {
      tone: "archive",
      title: "Move to Trash",
      body: "Move the live page to Trash first. Permanent delete is only offered for a trashed standalone page, and page versions stay."
    },
    refuse: {
      tone: "keep",
      title: "Keep",
      body: "Permanent delete is not available. Nothing was deleted. Force delete is not available."
    }
  };

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function statusOf(key) {
    return STATUS[key] || STATUS.check;
  }

  function recruitmentHref(id, hash) {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) return "/admin/recruitments";
    return `/admin/recruitments?recruitment_id=${encodeURIComponent(n)}${hash || ""}`;
  }

  function reviewHref(ctx) {
    const id = ctx && ctx.recruitmentId;
    return id ? `/admin/recruitment-review-queue?recruitment_id=${encodeURIComponent(id)}` : "/admin/recruitment-review-queue";
  }

  function firstId(blocker) {
    const ids = blocker && Array.isArray(blocker.ids) ? blocker.ids : [];
    const n = Number(ids[0]);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  function listedIds(blocker) {
    const out = [];
    const push = (prefix, id) => {
      const n = Number(id);
      if (Number.isInteger(n) && n > 0) out.push(prefix ? `${prefix} #${n}` : String(n));
    };
    (blocker.ids || []).forEach((id) => push("", id));
    (blocker.pages || []).forEach((id) => push("Page", id));
    (blocker.drafts || []).forEach((id) => push("Draft", id));
    (blocker.reviewItems || []).forEach((id) => push("Review", id));
    return out;
  }

  function countOf(blocker) {
    const n = Number(blocker && blocker.count);
    if (Number.isFinite(n) && n > 0) return n;
    const listed = listedIds(blocker || {});
    return listed.length;
  }

  function navFor(code, ctx, blocker) {
    const id = ctx && ctx.recruitmentId;
    const moduleName = ctx && ctx.module;
    const linkedId = firstId(blocker);
    const table = {
      live_page: { href: recruitmentHref(id, "#canonicalPageLifecycle"), label: "Open Recruitment Details" },
      published_history: { href: recruitmentHref(id), label: "Open Recruitment Details" },
      open_review: { href: reviewHref(ctx), label: "Open Review Center" },
      review_history: { href: reviewHref(ctx), label: "Open Review Center" },
      linked_draft: {
        href: moduleName === "update" && linkedId ? `/generator?draftId=${encodeURIComponent(linkedId)}` : "/generator",
        label: "Open Generator Drafts"
      },
      linked_events: { href: recruitmentHref(id, "#eventTimeline"), label: "Open Stage Events" },
      linked_update_history: { href: "/admin/monitoring/updates", label: "Open Monitoring Updates" },
      linked_workspace: { href: recruitmentHref(id, "#eventTimeline"), label: "Open Recruitment Details" },
      page_versions: { href: recruitmentHref(id), label: "Open Recruitment Details" },
      linked_recruitment: { href: recruitmentHref(linkedId || id, "#canonicalPageLifecycle"), label: "Open Recruitment Details" },
      linked_recruitment_event: { href: recruitmentHref(id, "#eventTimeline"), label: "Open Stage Events" },
      linked_review: { href: reviewHref(ctx), label: "Open Review Center" },
      linked_publish_page: { href: recruitmentHref(id, "#canonicalPageLifecycle"), label: "Open Recruitment Details" },
      linked_standalone_page: { href: "/admin/recruitments?section=standalone", label: "Open Standalone Pages" },
      recruitment_not_closed: { href: recruitmentHref(id), label: "Open Recruitment Details" },
      recruitment_not_in_trash: { href: recruitmentHref(id), label: "Open Recruitment Details" },
      shared_record: { href: recruitmentHref(id), label: "Open Recruitment Details" },
      duplicate_original: { href: reviewHref(ctx), label: "Open Review Center" },
      superseded_by: { href: "/admin/monitoring/updates", label: "Open Monitoring Updates" },
      canonical_page_history: { href: recruitmentHref(linkedId || id, "#canonicalPageLifecycle"), label: "Open Recruitment Details" },
      page_not_in_trash: { href: "/admin/recruitments?section=standalone", label: "Open Standalone Pages" },
      draft_in_pending_update: { href: recruitmentHref(id), label: "Open Recruitment Details" },
      draft_discarded_update: { href: recruitmentHref(id, "#eventTimeline"), label: "Open Stage Events" },
      draft_already_published: { href: "/generator", label: "Open Generator Drafts" },
      draft_stage_history: { href: recruitmentHref(id, "#eventTimeline"), label: "Open Stage Events" },
      event_published_stage: { href: recruitmentHref(id, "#eventTimeline"), label: "Open Stage Events" },
      event_pages: { href: recruitmentHref(id, "#canonicalPageLifecycle"), label: "Open Recruitment Details" },
      event_published_drafts: { href: "/generator", label: "Open Generator Drafts" },
      event_workspace: { href: recruitmentHref(id), label: "Open Recruitment Details" },
      event_page_versions: { href: recruitmentHref(id), label: "Open Recruitment Details" },
      event_not_pending: { href: recruitmentHref(id, "#eventTimeline"), label: "Open Stage Events" },
      media_in_use: blocker && blocker.href ? { href: blocker.href, label: blocker.navLabel || "Open the record" } : null
    };
    const nav = table[code];
    if (!nav || !nav.href) return null;
    return nav;
  }

  function entryFor(code, ctx) {
    const updateDraft = {
      title: "Linked draft",
      status: "protected",
      blocking: "A generator draft still stores this update.",
      why: "The draft is history for that update. Deleting the update would break the draft.",
      next: "Keep the update. Use Ignore to remove it from the active list.",
      actionRequired: false
    };
    const recruitmentDraft = {
      title: "Drafts",
      status: "check",
      blocking: "One or more drafts are still linked to this recruitment.",
      why: "A draft is deleted on its own only when it was never published and has no other dependency. Otherwise it stays.",
      next: "Open Generator Drafts. Delete an unpublished draft only when the guide says it is clear, or archive the recruitment.",
      actionRequired: true
    };
    const table = {
      live_page: {
        title: "Live page",
        status: "blocked",
        blocking: "A live canonical page is still linked.",
        why: "The public page and its versions stay with this recruitment. Deleting the recruitment would leave that page without its record.",
        next: "Take the canonical page offline in Recruitment Details. The page and its versions stay.",
        actionRequired: true
      },
      published_history: {
        title: "Published history",
        status: "protected",
        blocking: "Published pages, published drafts, or published reviews are still linked.",
        why: "Published history is kept so the public record can be explained later.",
        next: "Keep this history. Archive the recruitment. No deletion is required.",
        actionRequired: false
      },
      open_review: {
        title: "Open review",
        status: "blocked",
        blocking: "A review item is still open.",
        why: "Review records are decisions. They are closed in Review Center and are never deleted.",
        next: "Close the review in Review Center. The review row stays.",
        actionRequired: true
      },
      review_history: {
        title: "Review history",
        status: "protected",
        blocking: "Review records still name this item.",
        why: "Review records are never permanently deleted from Admin.",
        next: ctx && ctx.module === "review"
          ? "Close this item with its decision. Ignore only hides the linked update, and Restore brings that update back. The review row stays."
          : "Keep the review. No deletion is required. Archive the recruitment if this is a recruitment delete.",
        actionRequired: false
      },
      linked_draft: ctx && ctx.module === "update" ? updateDraft : recruitmentDraft,
      linked_events: {
        title: "Stage events",
        status: "check",
        blocking: "Stage events still belong to this recruitment.",
        why: "Published and discarded stage history is protected. Only a pending unused event can be deleted on its own.",
        next: "Open Stage Events. Keep published or discarded events. Delete a pending event only when it has no other dependency, or archive the recruitment.",
        actionRequired: true
      },
      linked_update_history: {
        title: "Monitored updates",
        status: "protected",
        blocking: "Monitored updates are still linked.",
        why: "Updates are not deleted from the recruitment. A linked update stays so its detection history remains.",
        next: "Keep these updates. Ignore an update from Monitoring Updates only when that update has no other dependency.",
        actionRequired: false
      },
      linked_workspace: {
        title: "Update workspace",
        status: "protected",
        blocking: "An update workspace still belongs to this recruitment.",
        why: "Workspace history is kept. An open update is discarded in Recruitment Details, not deleted from here.",
        next: "Keep the workspace. Discard an open update in Recruitment Details, then archive the recruitment.",
        actionRequired: false
      },
      page_versions: {
        title: "Page versions",
        status: "protected",
        blocking: "Page versions still name this recruitment.",
        why: "Page versions are kept. They are not a delete target.",
        next: "Keep the page versions. No deletion is required. Archive the recruitment.",
        actionRequired: false
      },
      linked_recruitment: {
        title: "Linked recruitment",
        status: "protected",
        blocking: "This update is linked to a recruitment.",
        why: "The recruitment relationship is kept. Deleting the update would drop that link.",
        next: "Keep this update. Use Ignore to remove it from the active list.",
        actionRequired: false
      },
      linked_recruitment_event: {
        title: "Linked stage event",
        status: "protected",
        blocking: "This update is linked to a stage event.",
        why: "Stage history is protected. The update stays with that event.",
        next: "Keep this update. Use Ignore to remove it from the active list. No deletion is required.",
        actionRequired: false
      },
      linked_review: {
        title: "Linked review",
        status: "blocked",
        blocking: "A review names this update and is also linked to a recruitment.",
        why: "A review linked only to this update is deleted with it. A review that still belongs to a recruitment stays.",
        next: "Unlink that review from the recruitment, or leave both records.",
        actionRequired: true
      },
      linked_publish_page: {
        title: "Publish page",
        status: "blocked",
        blocking: "A canonical publish page still names this record.",
        why: "The public page stays until the recruitment that owns it is handled on its own.",
        next: "Leave this record. Use Recruitment Details for the page.",
        actionRequired: true
      },
      linked_standalone_page: {
        title: "Standalone page",
        status: "blocked",
        blocking: "A standalone page still names this record.",
        why: "Standalone pages keep their own trash and delete lifecycle.",
        next: "Leave this record. Manage that page under Standalone Pages.",
        actionRequired: true
      },
      recruitment_not_closed: {
        title: "Close",
        status: "blocked",
        blocking: "The recruitment is still open.",
        why: "Permanent delete follows Close, then Take Offline, then Move to Trash.",
        next: "Close the recruitment. Its pages, drafts, updates and reviews stay.",
        actionRequired: true
      },
      recruitment_not_in_trash: {
        title: "Trash",
        status: "blocked",
        blocking: "The recruitment is not in Trash.",
        why: "Restore and permanent delete are available only from Trash.",
        next: "Move the recruitment to Trash after it is closed and its canonical page is offline.",
        actionRequired: true
      },
      shared_record: {
        title: "Shared record",
        status: "protected",
        blocking: "A linked record belongs to another recruitment or a standalone page.",
        why: "Shared rows and another recruitment's data are never deleted from here.",
        next: "Leave the shared record. Nothing was deleted.",
        actionRequired: false
      },
      duplicate_original: {
        title: "Duplicate original",
        status: "protected",
        blocking: "This update is the original for a duplicate review.",
        why: "The duplicate relationship is kept so the review still points at its original.",
        next: "Keep this update. No deletion is required.",
        actionRequired: false
      },
      superseded_by: {
        title: "Newer revision",
        status: "protected",
        blocking: "A newer update lists this one as its previous revision.",
        why: "The revision chain is protected history.",
        next: "Keep this update. Use Ignore instead of deleting it.",
        actionRequired: false
      },
      audit_history: {
        title: "Audit history",
        status: "protected",
        blocking: "Audit logs, deletion history, or page versions describe this record.",
        why: "Those logs outlive the record they describe.",
        next: "Keep this history. It is never deleted from Admin.",
        actionRequired: false
      },
      draft_already_published: {
        title: "Published draft",
        status: "protected",
        blocking: "This draft was published.",
        why: "Published drafts are read-only history.",
        next: "Keep this draft. No deletion is required.",
        actionRequired: false
      },
      draft_stage_history: {
        title: "Stage history",
        status: "protected",
        blocking: "This draft was published and reopened for a later stage.",
        why: "Stage history is protected.",
        next: "Keep this draft. No deletion is required.",
        actionRequired: false
      },
      draft_discarded_update: {
        title: "Discarded update",
        status: "protected",
        blocking: "This draft belongs to a discarded stage update.",
        why: "It is kept for the recruitment's next stage.",
        next: "Keep this draft. No deletion is required.",
        actionRequired: false
      },
      draft_in_pending_update: {
        title: "Pending update",
        status: "blocked",
        blocking: "This draft belongs to a pending recruitment update.",
        why: "The open update still uses this draft.",
        next: "Discard that update in Recruitment Details. Do not delete the draft from here.",
        actionRequired: true
      },
      draft_not_deletable: {
        title: "Draft",
        status: "check",
        blocking: "This draft cannot be deleted with the current rules.",
        why: "Unpublished drafts are deleted only when they were never published and have no open or discarded update.",
        next: "Read the status below. If the draft is history, keep it.",
        actionRequired: true
      },
      event_published_stage: {
        title: "Published stage",
        status: "protected",
        blocking: "This stage was published or superseded.",
        why: "Stage history is protected.",
        next: "Keep this event. Publish a newer stage instead of deleting this one. No deletion is required.",
        actionRequired: false
      },
      event_pages: {
        title: "Linked pages",
        status: "protected",
        blocking: "One or more pages name this stage event.",
        why: "Those pages keep their stage through this event.",
        next: "Keep this event. No deletion is required.",
        actionRequired: false
      },
      event_published_drafts: {
        title: "Published drafts",
        status: "protected",
        blocking: "Published drafts name this stage event.",
        why: "Published draft history is kept.",
        next: "Keep this event. No deletion is required.",
        actionRequired: false
      },
      event_workspace: {
        title: "Update workspace",
        status: "check",
        blocking: "This event belongs to a recruitment update workspace.",
        why: "Stage history is protected. An open update is discarded; a discarded update is already kept.",
        next: "If the update is discarded, keep this event. If it is open, discard the update in Recruitment Details. No event deletion is required.",
        actionRequired: false
      },
      event_page_versions: {
        title: "Page versions",
        status: "protected",
        blocking: "Page versions name this stage event.",
        why: "Page versions are kept.",
        next: "Keep this event. No deletion is required.",
        actionRequired: false
      },
      event_not_pending: {
        title: "Event status",
        status: "protected",
        blocking: "This event is not a pending unused event.",
        why: "Stage history is protected. Only a pending event with no page, published draft, workspace, or page version can be deleted.",
        next: "Keep this event. No deletion is required.",
        actionRequired: false
      },
      canonical_page_history: {
        title: "Canonical page",
        status: "protected",
        blocking: "This page belongs to a recruitment.",
        why: "Canonical pages are taken offline or restored in Recruitment Details. Content, slug, binding, and page versions stay.",
        next: "Open Recruitment Details. Take the page offline or restore it there. Permanent delete is not available.",
        actionRequired: false
      },
      page_not_in_trash: {
        title: "Live page",
        status: "blocked",
        blocking: "This page is still live.",
        why: "Only a trashed standalone page can be permanently deleted, and only after a page-version snapshot.",
        next: "Move it to Trash first. Page versions and audit logs stay.",
        actionRequired: true
      },
      media_in_use: mediaEntry(ctx, code)
    };
    return table[code] || null;
  }

  function mediaEntry(ctx, code) {
    if (code !== "media_in_use") return null;
    const kind = String((ctx && ctx.mediaKind) || "").toLowerCase();
    if (kind === "page_version" || kind === "review") {
      return {
        title: kind === "review" ? "Review reference" : "Page version",
        status: "protected",
        blocking: kind === "review" ? "A review record still names this file." : "A page version still names this file.",
        why: kind === "review" ? "Review history is kept." : "Page versions are kept.",
        next: "Keep the file while that history names it. Force delete is not available. No history deletion is required.",
        actionRequired: false
      };
    }
    if (kind === "update") {
      return {
        title: "Detected update",
        status: "check",
        blocking: "A detected update still names this file.",
        why: "The file stays while a record names it.",
        next: "Open Monitoring Updates and remove the reference from that update. Force delete is not available.",
        actionRequired: true
      };
    }
    const label = kind === "draft" ? "Draft" : kind === "page_trash" ? "Trashed page" : "Live page";
    return {
      title: label,
      status: "blocked",
      blocking: `${label} still names this file.`,
      why: "The file stays until the record that names it no longer does. Force delete is not available.",
      next: kind === "draft"
        ? "Open the draft and remove this file from it."
        : kind === "page_trash"
          ? "Open the trashed page and remove this file, or leave the file in the library."
          : "Open the page and remove this file from it.",
      actionRequired: true
    };
  }

  function presentBlocker(blocker, ctx) {
    const code = blocker && blocker.code ? String(blocker.code) : "unknown";
    const context = Object.assign({}, ctx || {}, { mediaKind: blocker && (blocker.kind || blocker.label) });
    const entry = entryFor(code, context) || {
      title: (blocker && blocker.label) || "Dependency",
      status: "check",
      blocking: "This dependency still has to be checked.",
      why: "Permanent delete stops while a dependent record exists.",
      next: "Review the record below. If it is history, keep it.",
      actionRequired: true
    };
    const tone = statusOf(entry.status);
    const nav = navFor(code, context, blocker);
    const ids = listedIds(blocker || {});
    const records = (blocker && blocker.records) || ids.map((label) => ({
      title: /^(Page|Draft|Review) #/.test(label) ? label : `${entry.title} #${label}`,
      reason: entry.why,
      next: entry.next,
      status: entry.status
    }));
    return {
      code,
      title: entry.title,
      count: countOf(blocker || {}),
      status: tone.key,
      statusLabel: tone.label,
      icon: tone.icon,
      blocking: entry.blocking,
      why: entry.why,
      next: entry.next,
      actionRequired: Boolean(entry.actionRequired),
      href: nav && nav.href,
      navLabel: nav && nav.label,
      records
    };
  }

  function eventStatusLabel(status) {
    const value = String(status || "").toLowerCase();
    if (value === "cancelled") return "Discarded";
    if (value === "active") return "Published";
    if (value === "superseded") return "Published earlier";
    if (value === "pending") return "Pending";
    return value ? value.replace(/_/g, " ") : "Unknown";
  }

  function eventRecord(event, updates) {
    const status = String(event && event.status || "").toLowerCase();
    const pending = status === "pending";
    const linked = (updates || []).filter((row) => Number(row.recruitment_event_id || row.recruitmentEventId) === Number(event.id));
    return {
      title: `Stage Event #${event.id}`,
      meta: linked.map((row) => `Linked Update #${row.id != null ? row.id : row.update_id}`).filter(Boolean).join(" · "),
      recordStatus: eventStatusLabel(status),
      reason: pending ? "Only a pending unused event can be deleted on its own." : "Stage history is protected.",
      next: pending
        ? "Delete it only when it has no page, published draft, workspace, or page version."
        : "Keep this event. No deletion required.",
      status: pending ? "check" : "protected",
      actionRequired: pending
    };
  }

  function alignItemWithRecords(item) {
    if (!item.records || !item.records.length) return item;
    const pending = item.records.some((row) => row.actionRequired);
    if (!pending && item.records.every((row) => row.status === "protected" || row.status === "complete")) {
      item.status = "protected";
      item.statusLabel = STATUS.protected.label;
      item.icon = STATUS.protected.icon;
      item.actionRequired = false;
      item.why = item.why || "Stage history is protected.";
      item.next = "Keep these records. No deletion required. Archive the recruitment if you want it off the active list.";
    }
    return item;
  }

  function decorateRecruitmentItem(item, blocker, ctx) {
    if (blocker.code === "linked_events" && Array.isArray(ctx.events) && ctx.events.length) {
      item.records = ctx.events.map((event) => eventRecord(event, ctx.updates));
      if (Number(item.count) > item.records.length) item.truncated = true;
    }
    if (blocker.code === "linked_update_history" && Array.isArray(ctx.updates) && ctx.updates.length) {
      item.records = ctx.updates.map((row) => ({
        title: `Monitored update #${row.id != null ? row.id : row.update_id}`,
        recordStatus: row.operator_status || row.status || "Linked",
        reason: "The update stays linked. It is not deleted from here.",
        next: "Keep this update. No deletion required.",
        status: "protected",
        actionRequired: false
      }));
    }
    if (blocker.code === "live_page" && Array.isArray(ctx.pages) && ctx.pages.length) {
      const live = ctx.pages.filter((page) => Number(page.deleted) !== 1);
      if (live.length) {
        item.records = live.map((page) => ({
          title: page.slug ? `/${page.slug}` : `Page #${page.id}`,
          recordStatus: "Live",
          reason: "The canonical page is still public.",
          next: "Take it offline in Recruitment Details. The page stays.",
          status: "blocked",
          actionRequired: true
        }));
      }
    }
    return alignItemWithRecords(item);
  }

  function emptyCompleteItem(text) {
    const tone = STATUS.complete;
    return {
      code: "clear",
      title: "Dependent records",
      count: 0,
      status: tone.key,
      statusLabel: tone.label,
      icon: tone.icon,
      blocking: "Nothing is blocking deletion.",
      why: "Protected history is kept even when this row is removed. Audit logs stay.",
      next: text || "Continue to the existing permanent-delete confirmation.",
      actionRequired: false,
      records: []
    };
  }

  function finalize(spec) {
    const items = (spec.items || []).map((item, index) => Object.assign({ step: index + 1 }, item));
    const total = spec.totalDependents != null
      ? Number(spec.totalDependents) || 0
      : items.reduce((sum, item) => sum + (Number(item.count) || 0), 0);
    const action = spec.recommendedAction || (spec.allowed ? "permanent_delete" : "keep");
    const recommendation = spec.recommendation || RECOMMENDATIONS[action] || RECOMMENDATIONS.keep;
    return {
      surface: spec.surface || "Admin",
      module: spec.module || "record",
      entityLabel: spec.entityLabel || "Record",
      entityName: spec.entityName || "Untitled",
      entityId: spec.entityId == null ? "—" : spec.entityId,
      entityMeta: spec.entityMeta || "",
      allowed: Boolean(spec.allowed),
      recommendedAction: action,
      recommendation,
      totalDependents: total,
      actionRequiredCount: items.filter((item) => item.actionRequired).length,
      protectedCount: items.filter((item) => item.status === "protected").length,
      items,
      offerArchive: Boolean(spec.offerArchive),
      offerIgnore: action === "ignore",
      offerTrash: action === "trash_first",
      offerMoveToTrash: Boolean(spec.offerMoveToTrash),
      offerRestore: Boolean(spec.offerRestore),
      alreadyArchived: Boolean(spec.alreadyArchived),
      preserves: spec.preserves || ["automation_audit_log", "soft_delete_log", "page_versions"],
      parent: spec.parent || null,
      relation: spec.relation || "",
      offerTakeOffline: Boolean(spec.offerTakeOffline)
    };
  }

  function buildRecruitmentGuide(check, context) {
    const ctx = Object.assign({ module: "recruitment", recruitmentId: check && check.recruitmentId }, context || {});
    const blockers = (check && check.blockers) || [];
    const items = blockers.map((blocker) => decorateRecruitmentItem(presentBlocker(blocker, ctx), blocker, ctx));
    const allowed = Boolean(check && (check.canDelete || check.allowed));
    const action = (check && check.recommendedAction) || (allowed ? "permanent_delete" : "archive");
    return finalize({
      surface: ctx.surface || "Recruitment Details",
      module: "recruitment",
      entityLabel: "Recruitment",
      entityName: (check && check.title) || "Untitled recruitment",
      entityId: check && check.recruitmentId,
      entityMeta: check && check.lifecycleState ? `Lifecycle: ${check.lifecycleState}${check.inTrash ? " · In Trash" : ""}` : "",
      allowed,
      recommendedAction: action,
      totalDependents: items.reduce((sum, item) => sum + (Number(item.count) || 0), 0),
      items: items.length ? items : [emptyCompleteItem("This recruitment is closed and in Trash. Permanent delete removes records that belong only to it. Updates and reviews are unlinked, not deleted. Page versions stay. Continue to the existing confirmation.")],
      offerArchive: !allowed && (action === "archive" || action === "close") && ctx.closed !== true,
      offerTakeOffline: action === "take_offline",
      offerMoveToTrash: action === "move_to_trash",
      offerRestore: Boolean(check && check.inTrash),
      alreadyArchived: ctx.closed === true && action !== "move_to_trash",
      preserves: check && check.preserves,
      relation: "This is the parent record. Permanent delete follows Close, Take Offline, then Move to Trash. It removes the canonical page and drafts that belong only to this recruitment, and unlinks updates and reviews."
    });
  }

  function buildRecruitmentBatchGuide(checks) {
    const list = Array.isArray(checks) ? checks : [];
    const items = [];
    list.forEach((check) => {
      const ctx = { module: "recruitment", recruitmentId: check.recruitmentId, surface: "Recruitment Manager" };
      if (check.canDelete || check.allowed) {
        items.push(Object.assign(emptyCompleteItem("This recruitment can be deleted on its own after the blocked ones are deselected."), {
          title: `Recruitment #${check.recruitmentId}`,
          code: "clear"
        }));
        return;
      }
      ((check.blockers || [])).forEach((blocker) => {
        const item = presentBlocker(blocker, ctx);
        item.title = `Recruitment #${check.recruitmentId} · ${item.title}`;
        items.push(item);
      });
    });
    const blocked = list.filter((check) => !(check.canDelete || check.allowed)).length;
    return finalize({
      surface: "Recruitment Manager",
      module: "recruitment",
      entityLabel: "Selected recruitments",
      entityName: `${list.length} selected`,
      entityId: list.map((check) => check.recruitmentId).filter((id) => id != null).join(", ") || "—",
      allowed: false,
      recommendedAction: "archive",
      recommendation: {
        tone: "archive",
        title: "Archive the blocked recruitments",
        body: `${blocked} of ${list.length} recruitment(s) still have dependent records. Permanent delete was not started. Use Bulk Close for the blocked ones. Nothing was deleted.`
      },
      items: items.length ? items : [emptyCompleteItem()],
      offerArchive: false,
      preserves: list[0] && list[0].preserves,
      relation: "Each recruitment is the parent. Closing one does not delete its stage events, updates, drafts, pages, or history."
    });
  }

  function buildEventGuide(input) {
    const source = input || {};
    const event = source.event || {};
    const ctx = { module: "event", recruitmentId: source.recruitmentId || event.recruitment_id };
    let items = [];
    if (Array.isArray(source.blockers) && source.blockers.length) {
      items = source.blockers.map((blocker) => presentBlocker(blocker, ctx));
    }
    if (event && event.id != null) {
      const record = eventRecord(event, source.updates);
      if (!items.length) {
        const tone = statusOf(record.status);
        items = [{
          code: record.status === "protected" ? "event_not_pending" : "event_not_pending",
          title: record.title,
          count: 1,
          status: tone.key,
          statusLabel: tone.label,
          icon: tone.icon,
          blocking: record.reason,
          why: "Stage history is protected.",
          next: record.next,
          actionRequired: Boolean(record.actionRequired),
          href: recruitmentHref(ctx.recruitmentId, "#eventTimeline"),
          navLabel: "Open Stage Events",
          records: [record]
        }];
      } else {
        items[0].records = [record].concat(items[0].records || []).filter((row, index, all) => all.findIndex((other) => other.title === row.title) === index);
        items[0] = alignItemWithRecords(items[0]);
      }
    }
    const allowed = Boolean(source.allowed);
    return finalize({
      surface: "Stage Events",
      module: "event",
      entityLabel: "Stage event",
      entityName: event && event.event_type ? String(event.event_type).replace(/_/g, " ") : "Stage event",
      entityId: event && event.id != null ? event.id : source.entityId,
      entityMeta: event && event.status ? `Record status: ${eventStatusLabel(event.status)}` : "",
      allowed,
      recommendedAction: source.recommendedAction || (allowed ? "permanent_delete" : "keep"),
      items: items.length ? items : [emptyCompleteItem("This pending event has no page, published draft, workspace, or page version.")],
      preserves: source.preserves,
      parent: ctx.recruitmentId
        ? {
            label: `Recruitment #${ctx.recruitmentId}`,
            note: "Deleting or keeping this stage event does not delete or change the recruitment."
          }
        : null
    });
  }

  function buildDraftGuide(row) {
    const source = row || {};
    const published = String(source.status || "").toLowerCase() === "published" || source.isPublished === true;
    const allowed = source.canDelete === true && !published;
    const code = allowed ? null : (source.deleteBlockedCode || (published ? "draft_already_published" : "draft_not_deletable"));
    const ctx = { module: "draft", recruitmentId: source.recruitmentId || source.recruitment_id };
    const items = allowed
      ? [emptyCompleteItem("This unpublished draft has no open or discarded update and was never published.")]
      : [presentBlocker({ code, label: "draft", ids: source.id ? [source.id] : [], count: 1 }, ctx)];
    return finalize({
      surface: "Generator Drafts",
      module: "draft",
      entityLabel: "Draft",
      entityName: source.title || "Untitled draft",
      entityId: source.id,
      entityMeta: ctx.recruitmentId ? `Recruitment #${ctx.recruitmentId}` : "Not bound to a recruitment",
      allowed,
      recommendedAction: allowed ? "permanent_delete" : (code === "draft_in_pending_update" ? "refuse" : "keep"),
      items,
      preserves: source.preserves,
      parent: ctx.recruitmentId
        ? {
            label: `Recruitment #${ctx.recruitmentId}`,
            note: "Deleting this draft does not delete the recruitment, the public page, or review history."
          }
        : {
            label: "No recruitment",
            note: "This draft is not bound to a recruitment. A published page is not changed."
          }
    });
  }

  function blockersFromUpdateRow(row) {
    const source = row || {};
    const blockers = [];
    const push = (code, label, id) => {
      const n = Number(id);
      if (Number.isInteger(n) && n > 0) blockers.push({ code, label, ids: [n], count: 1 });
    };
    push("linked_recruitment", "recruitment", source.recruitment_id != null ? source.recruitment_id : source.recruitmentId);
    push("linked_recruitment_event", "recruitment event", source.recruitment_event_id != null ? source.recruitment_event_id : source.recruitmentEventId);
    push("linked_draft", "draft", source.draft_id != null ? source.draft_id : source.draftId);
    return blockers;
  }

  function buildUpdateGuide(input) {
    const source = input || {};
    const ctx = { module: "update", recruitmentId: source.recruitmentId };
    const checked = source.dependencyChecked === true;
    const reported = Array.isArray(source.blockers) ? source.blockers : null;
    const blockers = checked
      ? (reported || [])
      : (reported && reported.length ? reported : blockersFromUpdateRow(source.row || source));
    const allowed = checked && reported != null && source.allowed === true && blockers.length === 0;
    const recruitmentId = source.recruitmentId || (source.row && (source.row.recruitment_id || source.row.recruitmentId));
    const items = allowed
      ? [emptyCompleteItem("This update has no recruitment, draft, publish page, or standalone page. A review linked only to it is deleted with it.")]
      : blockers.length
        ? blockers.map((blocker) => presentBlocker(blocker, ctx))
        : [{
            code: "dependency_unchecked",
            title: "Dependency check",
            count: 0,
            status: STATUS.check.key,
            statusLabel: STATUS.check.label,
            icon: STATUS.check.icon,
            blocking: "Permanent delete is offered only after the dependency check.",
            why: "A cached update row is not permission to delete it.",
            next: "Nothing was deleted. Run the dependency check again.",
            actionRequired: true,
            records: []
          }];
    return finalize({
      surface: "Monitoring Updates",
      module: "update",
      entityLabel: "Monitored update",
      entityName: source.title || (source.row && (source.row.title || source.row.summary)) || "Detected update",
      entityId: source.updateId || source.id || (source.row && source.row.id),
      allowed,
      recommendedAction: allowed
        ? "permanent_delete"
        : (source.recommendedAction && source.recommendedAction !== "permanent_delete" ? source.recommendedAction : "ignore"),
      items,
      preserves: source.preserves,
      parent: recruitmentId
        ? {
            label: `Recruitment #${recruitmentId}`,
            note: "Ignoring or deleting this update does not delete the recruitment, its stage event, or its public page."
          }
        : {
            label: "No recruitment",
            note: "This update is not linked to a recruitment."
          }
    });
  }

  function buildMediaGuide(input) {
    const source = input || {};
    if (source.scanFailed) {
      const tone = STATUS.check;
      return finalize({
        surface: "Media Library",
        module: "media",
        entityLabel: "Media file",
        entityName: source.title || source.file || "Media file",
        entityId: source.file || "—",
        allowed: false,
        recommendedAction: "refuse",
        items: [{
          code: "media_scan",
          title: "Reference scan",
          count: 0,
          status: tone.key,
          statusLabel: tone.label,
          icon: tone.icon,
          blocking: "Media references could not be fully scanned.",
          why: "A file is deleted only after every reference check finishes.",
          next: "Nothing was deleted. Retry after the scan can complete. Force delete is not available.",
          actionRequired: true,
          records: []
        }],
        relation: "This file has no single parent. A page, draft, review, update, or page version that names it stays. Those records are not deleted from here."
      });
    }
    const usages = Array.isArray(source.usages) ? source.usages : [];
    const blockers = Array.isArray(source.blockers) && source.blockers.length
      ? source.blockers.map((blocker, index) => {
        const usage = usages[index] || {};
        return Object.assign({}, usage, blocker, {
          kind: blocker.kind || usage.kind || blocker.label,
          href: blocker.href || usage.href || null,
          titleText: blocker.titleText || usage.title || null
        });
      })
      : usages.map((usage) => ({
        code: "media_in_use",
        label: usage.kind || "reference",
        kind: usage.kind,
        ids: usage.id ? [usage.id] : [],
        count: 1,
        href: usage.href || null,
        navLabel: usage.href ? "Open the record" : null,
        titleText: usage.title
      }));
    const items = blockers.map((blocker) => {
      const item = presentBlocker(blocker, { module: "media", mediaKind: blocker.kind || blocker.label });
      if (blocker.titleText) {
        item.records = [{
          title: `${item.title} #${(blocker.ids && blocker.ids[0]) || ""}`.trim(),
          meta: blocker.titleText,
          reason: item.why,
          next: item.next,
          status: item.status,
          actionRequired: item.actionRequired
        }];
      }
      if (blocker.href) {
        item.href = blocker.href;
        item.navLabel = blocker.navLabel || "Open the record";
      }
      return item;
    });
    const allowed = items.length === 0;
    return finalize({
      surface: "Media Library",
      module: "media",
      entityLabel: "Media file",
      entityName: source.title || source.file || "Media file",
      entityId: source.file || "—",
      allowed,
      recommendedAction: allowed ? "permanent_delete" : "refuse",
      items: items.length ? items : [emptyCompleteItem("No live page, trashed page, draft, page version, review, or detected update names this file.")],
      totalDependents: items.length,
      relation: "This file has no single parent. A page, draft, review, update, or page version that names it stays. Those records are not deleted from here."
    });
  }

  function buildStandaloneGuide(input) {
    const source = input || {};
    const ctx = { module: "page", recruitmentId: source.recruitmentId };
    let items = [];
    let action = "permanent_delete";
    let allowed = false;
    if (Array.isArray(source.blockers) && source.blockers.length) {
      items = source.blockers.map((blocker) => presentBlocker(blocker, ctx));
      action = source.recommendedAction || (items.some((item) => item.code === "canonical_page_history") ? "take_offline" : "trash_first");
    } else if (source.managedByRecruitment) {
      items = [presentBlocker({ code: "canonical_page_history", ids: source.recruitmentId ? [source.recruitmentId] : [], count: 1 }, ctx)];
      action = "take_offline";
    } else if (source.inTrash === false) {
      items = [presentBlocker({ code: "page_not_in_trash", ids: source.pageId ? [source.pageId] : [], count: 1 }, ctx)];
      action = "trash_first";
    } else {
      const kept = STATUS.protected;
      const ready = STATUS.complete;
      items = [
        {
          code: "in_trash",
          title: "Trash",
          count: 0,
          status: ready.key,
          statusLabel: ready.label,
          icon: ready.icon,
          blocking: "Nothing is blocking the trash check.",
          why: "The page is already in Trash.",
          next: "Continue to the existing permanent-delete confirmation.",
          actionRequired: false,
          records: []
        },
        {
          code: "page_versions",
          title: "Page versions and audit logs",
          count: 0,
          status: kept.key,
          statusLabel: kept.label,
          icon: kept.icon,
          blocking: "Page versions are not a delete target.",
          why: "The last HTML is snapshotted as a page version, then the delete is audited. Those rows stay.",
          next: "Keep the version and the audit row. No extra deletion is required.",
          actionRequired: false,
          records: []
        }
      ];
      allowed = true;
      action = "permanent_delete";
    }
    return finalize({
      surface: "Standalone Pages",
      module: "page",
      entityLabel: "Standalone page",
      entityName: source.title || (source.slug ? `/${source.slug}` : "Page"),
      entityId: source.pageId || source.slug || "—",
      entityMeta: source.slug ? `/${source.slug}` : "",
      allowed,
      recommendedAction: action,
      items,
      parent: source.managedByRecruitment || (source.blockers || []).some((item) => item.code === "canonical_page_history")
        ? {
            label: source.recruitmentId ? `Recruitment #${source.recruitmentId}` : "Recruitment",
            note: "Taking this page offline does not delete the recruitment, its stage events, or its page versions."
          }
        : {
            label: "No recruitment",
            note: "Deleting this standalone page does not change a recruitment. Page versions and the audit row stay."
          }
    });
  }

  function buildReviewGuide(input) {
    const source = input || {};
    const id = source.id != null ? source.id : source.reviewId;
    const recruitmentId = source.recruitmentId || source.recruitment_id;
    const ctx = { module: "review", recruitmentId };
    const allowed = source.allowed === true || source.canDelete === true;
    if (!allowed && Array.isArray(source.blockers) && source.blockers.length) {
      return finalize({
        surface: "Review Queue",
        module: "review",
        entityLabel: "Review",
        entityName: source.title || (id == null ? "Review" : `Review #${id}`),
        entityId: id == null ? "—" : id,
        allowed: false,
        recommendedAction: source.recommendedAction || "refuse",
        items: source.blockers.map((item) => presentBlocker(item, ctx)),
        parent: recruitmentId
          ? { label: `Recruitment #${recruitmentId}`, note: "Deleting this review does not delete the recruitment." }
          : { label: "No recruitment", note: "A draft, publish page, or standalone page still blocks permanent delete." }
      });
    }
    if (allowed) {
      const paired = source.pairedUpdateId || source.paired_update_id;
      return finalize({
        surface: "Review Queue",
        module: "review",
        entityLabel: "Review",
        entityName: source.title || (id == null ? "Review" : `Review #${id}`),
        entityId: id == null ? "—" : id,
        allowed: true,
        recommendedAction: "permanent_delete",
        items: [emptyCompleteItem(paired
          ? `This review is linked only to update #${paired}. Permanent delete removes both. The existing confirmation still runs.`
          : "This review has no recruitment, draft, or page link. Permanent delete removes only this review. The existing confirmation still runs.")],
        parent: {
          label: paired ? `Update #${paired}` : "No recruitment",
          note: "A recruitment, draft, publish page, or standalone page still blocks this delete on the server."
        }
      });
    }
    const item = presentBlocker({ code: "review_history", label: "review record", ids: id ? [id] : [], count: 1 }, ctx);
    item.records = [{
      title: `Review #${id == null ? "—" : id}`,
      recordStatus: source.status ? String(source.status).replace(/_/g, " ") : "Kept",
      reason: "Review records are never permanently deleted.",
      next: item.next,
      status: "protected",
      actionRequired: false
    }];
    return finalize({
      surface: "Review Queue",
      module: "review",
      entityLabel: "Review",
      entityName: source.title || (id == null ? "Review" : `Review #${id}`),
      entityId: id == null ? "—" : id,
      entityMeta: source.status ? `Status: ${String(source.status).replace(/_/g, " ")}` : "",
      allowed: false,
      recommendedAction: "refuse",
      recommendation: {
        tone: "keep",
        title: "Close or keep",
        body: "Permanent delete is blocked. Close the item with its decision, or Ignore the linked update. The review row and its history stay. The recruitment and the update are not deleted."
      },
      items: [item],
      parent: recruitmentId
        ? {
            label: `Recruitment #${recruitmentId}`,
            note: "Closing or ignoring this review does not delete the recruitment or the update."
          }
        : {
            label: "No recruitment",
            note: "This review stays even when it is not attached to a recruitment."
          }
    });
  }

  function buildCanonicalGuide(input) {
    const source = input || {};
    const status = source.status || (source.pageId ? "live" : "none");
    const ctx = { module: "page", recruitmentId: source.recruitmentId };
    const item = presentBlocker({
      code: "canonical_page_history",
      ids: source.recruitmentId ? [source.recruitmentId] : [],
      count: status === "none" ? 0 : 1
    }, ctx);
    const pageTitle = source.slug ? `/${source.slug}` : (source.pageId ? `Page #${source.pageId}` : "Canonical page");
    let action = "take_offline";
    let recommendation = {
      tone: "archive",
      title: "Take offline",
      body: "Permanent delete is blocked. Take the page offline in Recruitment Details. Content, slug, binding, and page versions stay. The recruitment is not deleted."
    };
    let recordStatus = "Live";
    let next = "Take it offline in Recruitment Details, or leave it live. The page and its versions stay.";
    if (status === "none") {
      action = "keep";
      recordStatus = "Not published";
      item.blocking = "There is no canonical page yet.";
      item.count = 0;
      next = "Publish from the Generator when a page is needed. There is nothing to delete.";
      recommendation = {
        tone: "keep",
        title: "Keep",
        body: "No canonical page exists yet, so there is nothing to delete or take offline."
      };
    } else if (status === "ambiguous") {
      action = "refuse";
      recordStatus = "Needs repair";
      item.blocking = "Several pages are bound to this recruitment.";
      next = "Leave the pages until one canonical page remains. Pages are not deleted from here.";
      recommendation = {
        tone: "keep",
        title: "Keep",
        body: "Permanent delete is blocked. No page action is offered until one canonical page remains."
      };
    } else if (status === "in_trash") {
      action = "keep";
      recordStatus = "Offline";
      next = "Restore it in Recruitment Details. The page, slug, and versions stay.";
      recommendation = {
        tone: "archive",
        title: "Restore",
        body: "The page is already offline. Restore brings it back with the same content. Permanent delete is blocked."
      };
    }
    item.next = next;
    item.records = [{
      title: pageTitle,
      recordStatus,
      reason: item.why,
      next,
      status: "protected",
      actionRequired: false
    }];
    return finalize({
      surface: "Canonical Public Pages",
      module: "page",
      entityLabel: "Canonical page",
      entityName: source.title || pageTitle,
      entityId: source.pageId || "—",
      entityMeta: source.slug ? `/${source.slug}` : "",
      allowed: false,
      recommendedAction: action,
      recommendation,
      items: [item],
      offerTakeOffline: status === "live" && source.takeOfflineAllowed !== false,
      parent: {
        label: source.recruitmentId ? `Recruitment #${source.recruitmentId}` : "Recruitment",
        note: "Taking this page offline or restoring it does not delete the recruitment, its stage events, or its page versions."
      }
    });
  }

  function buildHistoryGuide(input) {
    const source = input || {};
    const audit = source.kind === "audit";
    const item = presentBlocker({ code: "audit_history", label: audit ? "audit history" : "page version", ids: [], count: Number(source.count) || 0 }, {
      module: audit ? "audit" : "page_version"
    });
    item.title = audit ? "Audit history" : "Page versions";
    item.blocking = audit
      ? "Activity and deletion logs are never deleted from Admin."
      : "Page versions are never deleted from Admin.";
    item.why = "This history stays after the record it describes is archived, taken offline, or removed.";
    item.next = "Keep this history. No deletion is required.";
    item.actionRequired = false;
    item.status = "protected";
    item.statusLabel = STATUS.protected.label;
    item.icon = STATUS.protected.icon;
    item.records = [{
      title: audit ? "Audit and deletion logs" : "Published page versions",
      recordStatus: "Protected",
      reason: item.why,
      next: item.next,
      status: "protected",
      actionRequired: false
    }];
    return finalize({
      surface: audit ? "Audit History" : "Page Versions",
      module: audit ? "audit" : "page_version",
      entityLabel: audit ? "Audit history" : "Page version history",
      entityName: source.title || (audit ? "Activity log" : "Published versions"),
      entityId: source.entityId == null ? "—" : source.entityId,
      allowed: false,
      recommendedAction: "refuse",
      recommendation: {
        tone: "keep",
        title: "Keep",
        body: audit
          ? "Audit history is protected. There is no delete action for these rows."
          : "Page versions are protected. Compare a version with the live page. There is no delete action for a version."
      },
      items: [item],
      parent: {
        label: source.parentLabel || (audit ? "The record the log describes" : "The published page"),
        note: "This history is not removed when another record is deleted, and the history itself cannot be deleted from Admin."
      }
    });
  }

  function renderRecords(records, truncated) {
    if (!records || !records.length) return "";
    const open = records.length <= 3 ? " open" : "";
    const rows = records.map((row) => {
      const tone = statusOf(row.status || "protected");
      return `<li class="dag-record">
        <div class="dag-record__head">
          <strong>${escapeHtml(row.title)}</strong>
          ${row.recordStatus ? `<span class="dag-record-status">${escapeHtml(row.recordStatus)}</span>` : ""}
          <span class="dag-status dag-status--${tone.key}">${escapeHtml(tone.label)}</span>
        </div>
        ${row.meta ? `<p class="dag-record__meta">${escapeHtml(row.meta)}</p>` : ""}
        <p><span>Reason</span> ${escapeHtml(row.reason || "")}</p>
        <p><span>Next action</span> ${escapeHtml(row.next || "")}</p>
      </li>`;
    }).join("");
    return `<details class="dag-card__more"${open}>
      <summary>Records in this dependency (${records.length}${truncated ? "+" : ""})</summary>
      <ul class="dag-records">${rows}</ul>
      ${truncated ? `<p class="dag-note">Showing the records already loaded on this page. The count above is the full dependency count.</p>` : ""}
    </details>`;
  }

  function decisionText(guide) {
    const reasons = [...new Set((guide.items || []).map((item) => item.blocking).filter(Boolean))];
    const blockReason = guide.allowed
      ? "None. Nothing in this check is blocking permanent delete."
      : (reasons.join(" ") || "Permanent delete is blocked.");
    const parent = guide.parent && guide.parent.label
      ? `${guide.parent.label}. ${guide.parent.note || "Deleting this record does not change the parent."}`
      : (guide.relation || "No parent record.");
    return { blockReason, parent };
  }

  function renderGuideHtml(model) {
    const guide = model || finalize({});
    const rec = guide.recommendation || RECOMMENDATIONS.keep;
    const decision = decisionText(guide);
    const deleteState = guide.allowed ? "Allowed" : "Blocked";
    const cards = (guide.items || []).map((item) => {
      const tone = statusOf(item.status);
      return `<li class="dag-card" data-dag-status="${escapeHtml(tone.key)}" data-dag-code="${escapeHtml(item.code || "")}">
        <div class="dag-card__top">
          <span class="dag-step">${item.step}</span>
          <div class="dag-card__title">
            <h3>${escapeHtml(item.title)}</h3>
            <p class="dag-count">${Number(item.count) || 0} record${Number(item.count) === 1 ? "" : "s"}</p>
          </div>
          <span class="dag-status dag-status--${tone.key}"><span aria-hidden="true">${escapeHtml(tone.icon)}</span> ${escapeHtml(item.statusLabel || tone.label)}</span>
        </div>
        <dl class="dag-facts">
          <div><dt>Block reason</dt><dd>${escapeHtml(item.blocking || "")}</dd></div>
          <div><dt>Why it stays</dt><dd>${escapeHtml(item.why || "")}</dd></div>
          <div><dt>Next required action</dt><dd>${escapeHtml(item.next || "")}</dd></div>
          <div><dt>Dependency status</dt><dd>${escapeHtml(item.statusLabel || tone.label)}${item.actionRequired ? ". An admin step is still open." : ". No deletion is required for this dependency."}</dd></div>
        </dl>
        ${item.href ? `<a class="dag-nav" href="${escapeHtml(item.href)}">${escapeHtml(item.navLabel || "Open")}</a>` : ""}
        ${renderRecords(item.records, item.truncated)}
      </li>`;
    }).join("");
    const archiveBtn = guide.offerArchive
      ? `<button type="button" class="dag-btn dag-btn--archive" data-dag-action="archive">Close recruitment</button>`
      : "";
    const ignoreBtn = guide.offerIgnore
      ? `<button type="button" class="dag-btn dag-btn--archive" data-dag-action="ignore">Ignore update</button>`
      : "";
    const trashBtn = guide.offerTrash
      ? `<button type="button" class="dag-btn dag-btn--archive" data-dag-action="trash_first">Move to Trash</button>`
      : "";
    const moveTrashBtn = guide.offerMoveToTrash
      ? `<button type="button" class="dag-btn dag-btn--archive" data-dag-action="move_to_trash">Move to Trash</button>`
      : "";
    const restoreBtn = guide.offerRestore
      ? `<button type="button" class="dag-btn dag-btn--archive" data-dag-action="restore">Restore</button>`
      : "";
    const deleteBtn = guide.allowed
      ? `<button type="button" class="dag-btn dag-btn--danger" data-dag-action="permanent_delete">Continue to permanent delete</button>`
      : "";
    const offlineBtn = guide.offerTakeOffline
      ? `<button type="button" class="dag-btn dag-btn--archive" data-dag-action="take_offline">Take offline</button>`
      : "";
    const archived = guide.alreadyArchived
      ? `<p class="dag-note dag-note--inline">This recruitment is already closed. Dependent records stay.</p>`
      : "";
    return `<div class="dag" role="dialog" aria-modal="true" aria-labelledby="dagTitle">
      <header class="dag__head">
        <div>
          <p class="dag-kicker">${escapeHtml(guide.surface)} · Delete &amp; Archive Guide</p>
          <h2 id="dagTitle">${escapeHtml(guide.entityLabel)}</h2>
        </div>
        <button type="button" class="dag-close" data-dag-action="close" aria-label="Close guide">×</button>
      </header>
      <div class="dag__scroll">
        <dl class="dag-decision">
          <div><dt>Record</dt><dd>${escapeHtml(guide.entityName)}</dd></div>
          <div><dt>ID</dt><dd>${escapeHtml(guide.entityId)}</dd></div>
          <div><dt>Delete</dt><dd class="dag-delete dag-delete--${guide.allowed ? "allowed" : "blocked"}" data-dag-delete="${guide.allowed ? "allowed" : "blocked"}">${deleteState}</dd></div>
          <div><dt>Final available action</dt><dd>${escapeHtml(rec.title || "")}</dd></div>
          <div class="dag-decision__wide"><dt>Block reason</dt><dd>${escapeHtml(decision.blockReason)}</dd></div>
          <div class="dag-decision__wide"><dt>Parent</dt><dd>${escapeHtml(decision.parent)}</dd></div>
        </dl>
        <section class="dag-recommend dag-recommend--${escapeHtml(rec.tone || "keep")}">
          <p class="dag-recommend__label">Final available action</p>
          <h3>${escapeHtml(rec.title)}</h3>
          <p>${escapeHtml(rec.body)}</p>
        </section>
        <div class="dag-summary">
          <article class="dag-stat">
            <p class="dag-stat__label">${escapeHtml(guide.entityLabel)}</p>
            <h3>${escapeHtml(guide.entityName)}</h3>
            <p class="dag-stat__id">ID ${escapeHtml(guide.entityId)}</p>
            ${guide.entityMeta ? `<p class="dag-stat__meta">${escapeHtml(guide.entityMeta)}</p>` : ""}
          </article>
          <article class="dag-stat">
            <p class="dag-stat__label">Dependent records</p>
            <h3>${guide.totalDependents}</h3>
            <p class="dag-stat__meta">Counted from the current dependency check.</p>
          </article>
          <article class="dag-stat">
            <p class="dag-stat__label">Checklist</p>
            <h3>${guide.actionRequiredCount} to do</h3>
            <p class="dag-stat__meta">${guide.protectedCount} protected. Nothing is deleted from this guide.</p>
          </article>
        </div>
        ${archived}
        <ol class="dag-list">${cards}</ol>
        <p class="dag-preserves">Kept with every outcome: audit logs, deletion history, and page versions. This guide does not delete, unlink, or force-delete anything.</p>
      </div>
      <footer class="dag__foot">
        <button type="button" class="dag-btn dag-btn--ghost" data-dag-action="close">Close</button>
        <div class="dag__foot-actions">${archiveBtn}${offlineBtn}${moveTrashBtn}${restoreBtn}${ignoreBtn}${trashBtn}${deleteBtn}</div>
      </footer>
    </div>`;
  }

  function ensureCss() {
    if (typeof document === "undefined") return;
    if (document.getElementById("adminDeleteGuideCss")) return;
    const link = document.createElement("link");
    link.id = "adminDeleteGuideCss";
    link.rel = "stylesheet";
    link.href = "/css/admin/admin-delete-guide.css?v=2";
    document.head.appendChild(link);
  }

  function open(model) {
    if (typeof document === "undefined") return Promise.resolve(null);
    ensureCss();
    const html = renderGuideHtml(model);
    let host = document.getElementById("adminDeleteGuideHost");
    if (!host) {
      host = document.createElement("div");
      host.id = "adminDeleteGuideHost";
      host.className = "dag-host";
      document.body.appendChild(host);
    }
    host.innerHTML = html;
    host.hidden = false;
    document.body.classList.add("dag-open");
    const dialog = host.querySelector(".dag");
    if (dialog && typeof dialog.focus === "function") dialog.setAttribute("tabindex", "-1");
    return new Promise((resolve) => {
      let settled = false;
      const finish = (action) => {
        if (settled) return;
        settled = true;
        host.hidden = true;
        host.innerHTML = "";
        document.body.classList.remove("dag-open");
        document.removeEventListener("keydown", onKey);
        resolve(action || null);
      };
      const onKey = (event) => {
        if (event.key === "Escape") finish(null);
      };
      document.addEventListener("keydown", onKey);
      host.addEventListener("click", (event) => {
        if (event.target === host) finish(null);
        const button = event.target.closest("[data-dag-action]");
        if (!button || !host.contains(button)) return;
        const action = button.getAttribute("data-dag-action");
        finish(action === "close" ? null : action);
      });
      if (dialog && typeof dialog.focus === "function") dialog.focus();
    });
  }

  return {
    STATUS,
    presentBlocker,
    buildRecruitmentGuide,
    buildRecruitmentBatchGuide,
    buildEventGuide,
    buildDraftGuide,
    buildUpdateGuide,
    buildMediaGuide,
    buildStandaloneGuide,
    buildReviewGuide,
    buildCanonicalGuide,
    buildHistoryGuide,
    blockersFromUpdateRow,
    renderGuideHtml,
    open
  };
});
