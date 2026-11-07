(function () {
  "use strict";

  const API_BASE = "/api/admin/recruitment-review-queue";
  const PAGE_SIZE = 20;

  let currentPage = 1;
  let totalItems = 0;
  let selectedId = null;
  let selectedItem = null;
  let focusedUpdateId = null;
  /** Server-side origin filter: "" | manual | automation | unknown (GET ?origin=). */
  let originFilter = "";
  let syncingUrl = false;
  /** In-progress YES/NO while status is still needs_matching — restored from URL/sessionStorage. */
  let matchingBranch = null;
  let matchingBranchForId = null;

  const WorkflowState =
    (typeof window !== "undefined" && window.RrqWorkflowState) ||
    (typeof globalThis !== "undefined" && globalThis.RrqWorkflowState) ||
    null;

  function prettyJson(value) {
    if (value === undefined || value === null || value === "") return "—";
    if (typeof value === "string") return value;
    return JSON.stringify(value, null, 2);
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function resolveDraftId(item) {
    const processor =
      item && item.processor_output && typeof item.processor_output === "object"
        ? item.processor_output
        : {};
    const raw =
      item && (item.draft_id || item.draftId || item.generator_draft_id || processor.draftId);
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return String(n);
    return null;
  }

  /** Draft id only while the linked Generator draft exists — never a deleted or unloaded one. */
  function liveDraftId(item) {
    const linked = item && item.linked_draft;
    if (linked && (linked.status === "missing" || linked.status === "unavailable")) return null;
    return linked && linked.id ? String(linked.id) : resolveDraftId(item);
  }

  /** Text for a linked draft that can't be opened (deleted / not loaded), else null. */
  function draftUnavailableText(item) {
    const linked = item && item.linked_draft;
    if (!linked) return null;
    if (linked.status === "missing") return `Draft ID: ${linked.id} — deleted (no longer available)`;
    if (linked.status === "unavailable") return `Draft ID: ${linked.id} — could not be loaded (reload)`;
    return null;
  }

  /** The Template Builder run this item came from: a separate record with its own ID. */
  function sourceRunHtml(item) {
    const run = item && item.source_run;
    if (!run) return "";
    const id = escapeHtml(String(run.id));
    if (run.state === "deleted") return `Run #${id} — deleted (Template Builder)`;
    const note = run.state === "archived" ? " (archived)" : run.state === "unknown" ? " (not checked)" : "";
    return `<a href="/admin/template-builder#run=${encodeURIComponent(run.id)}">Template Builder Run #${id}</a>${note}`;
  }

  /** Published page of the linked draft as the server checked it: live / trash / missing / unknown. */
  function publishedPageStateOf(item) {
    const linked = item && item.linked_draft;
    const page = linked && linked.publishedPage;
    return page && page.state ? page.state : null;
  }

  /** Published is terminal: persisted review status or linked draft already published. */
  function isItemPublished(item) {
    if (!item) return false;
    if (String(item.status || "").toLowerCase() === "published") return true;
    const linked = item.linked_draft;
    return Boolean(linked && String(linked.status || "").toLowerCase() === "published");
  }

  function publicationOf(item) {
    const linked = (item && item.linked_draft) || {};
    const pub = (item && item.publication) || {};
    const slug = String(pub.publishedSlug || linked.publishedSlug || "").replace(/^\/+/, "");
    return {
      slug: slug || null,
      pageId: pub.publishedPageId != null ? pub.publishedPageId : linked.publishedPageId,
      draftId: pub.draftId != null ? pub.draftId : linked.id || resolveDraftId(item),
      publishedAt: pub.publishedAt || linked.publishedAt || null
    };
  }

  function itemNeedsMatchingDecision(item) {
    return String((item && item.status) || "").toLowerCase() === "needs_matching";
  }

  function readStoredMatchIntent(reviewId) {
    if (!WorkflowState) return null;
    const key = WorkflowState.storageKeyForReview(reviewId);
    if (!key) return null;
    try {
      return WorkflowState.normalizeIntent(sessionStorage.getItem(key));
    } catch {
      return null;
    }
  }

  function writeStoredMatchIntent(reviewId, intent) {
    if (!WorkflowState) return;
    const key = WorkflowState.storageKeyForReview(reviewId);
    if (!key) return;
    try {
      const normalized = WorkflowState.normalizeIntent(intent);
      if (normalized) sessionStorage.setItem(key, normalized);
      else sessionStorage.removeItem(key);
    } catch {
      /* ignore quota / private mode */
    }
  }

  function readStoredRecruitmentPick(reviewId) {
    if (!WorkflowState) return null;
    const key = WorkflowState.recruitmentStorageKey(reviewId);
    if (!key) return null;
    try {
      const raw = sessionStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return null;
      const id = String(parsed.id || "").trim();
      if (!id) return null;
      return { id, title: String(parsed.title || "") };
    } catch {
      return null;
    }
  }

  function writeStoredRecruitmentPick(reviewId, recruitmentId, title) {
    if (!WorkflowState) return;
    const key = WorkflowState.recruitmentStorageKey(reviewId);
    if (!key) return;
    try {
      const id = String(recruitmentId || "").trim();
      if (!id) {
        sessionStorage.removeItem(key);
        return;
      }
      sessionStorage.setItem(key, JSON.stringify({ id, title: String(title || "") }));
    } catch {
      /* ignore */
    }
  }

  function syncMatchIntentUrl(intent) {
    if (!WorkflowState) return;
    try {
      const nextSearch = WorkflowState.writeIntentIntoSearch(window.location.search, intent);
      const next = `${window.location.pathname}${nextSearch}${window.location.hash || ""}`;
      const current = `${window.location.pathname}${window.location.search}${window.location.hash || ""}`;
      if (next !== current) {
        window.history.replaceState({ reviewId: selectedId || null }, "", next);
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * Recruitment-style exclusive list/detail chrome.
   * Detail open → hide list + list-only controls; list → hide detail.
   */
  function syncListDetailChrome(detailVisible) {
    const layout = document.querySelector(".rrq-layout");
    const listPanel = document.querySelector(".rrq-card--list");
    if (layout) {
      layout.classList.toggle("rrq-layout--list-only", !detailVisible);
      layout.classList.toggle("rrq-layout--detail-only", detailVisible);
    }
    document.body.classList.toggle("rrq-detail-active", detailVisible);
    document.body.dataset.rrqMode = detailVisible ? "detail" : "list";
    if (listPanel) {
      listPanel.hidden = detailVisible;
      listPanel.setAttribute("aria-hidden", detailVisible ? "true" : "false");
    }
  }

  function syncReviewUrl(reviewId, { replace, updateId } = {}) {
    if (syncingUrl) return;
    try {
      const url = new URL(window.location.href);
      if (reviewId) {
        url.searchParams.delete("review_id");
        url.searchParams.set("id", String(reviewId));
        if (updateId) {
          url.searchParams.set("update_id", String(updateId));
        }
      } else {
        url.searchParams.delete("id");
        url.searchParams.delete("review_id");
        url.searchParams.delete("update_id");
        focusedUpdateId = null;
      }
      const next = `${url.pathname}${url.search}${url.hash}`;
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (next === current) return;
      syncingUrl = true;
      try {
        const state = { reviewId: reviewId || null };
        if (replace) window.history.replaceState(state, "", next);
        else window.history.pushState(state, "", next);
      } finally {
        syncingUrl = false;
      }
    } catch {
      /* ignore */
    }
  }

  function closeReviewDetail({ replaceUrl } = {}) {
    const priorId = selectedId;
    selectedId = null;
    selectedItem = null;
    clearMatchIntentArtifacts(priorId);
    renderDetail(null);
    syncReviewUrl(null, { replace: Boolean(replaceUrl) });
    loadList();
  }

  function persistMatchIntent(reviewId, intent) {
    const normalized = WorkflowState
      ? WorkflowState.normalizeIntent(intent)
      : intent === "yes" || intent === "no"
        ? intent
        : null;
    matchingBranch = normalized;
    matchingBranchForId = reviewId || null;
    if (reviewId) writeStoredMatchIntent(reviewId, normalized);
    syncMatchIntentUrl(normalized);
    if (!normalized && reviewId) writeStoredRecruitmentPick(reviewId, "", "");
  }

  function clearMatchIntentArtifacts(reviewId) {
    matchingBranch = null;
    matchingBranchForId = reviewId || null;
    if (reviewId) {
      writeStoredMatchIntent(reviewId, null);
      writeStoredRecruitmentPick(reviewId, "", "");
    }
    syncMatchIntentUrl(null);
  }

  function restoreMatchIntentForItem(item) {
    const id = item && item.id;
    if (!itemNeedsMatchingDecision(item)) {
      clearMatchIntentArtifacts(id);
      return null;
    }

    const fromUrl = WorkflowState
      ? WorkflowState.readIntentFromSearch(window.location.search)
      : null;
    const fromStore = readStoredMatchIntent(id);
    const restored = fromUrl || fromStore || null;

    matchingBranch = restored;
    matchingBranchForId = id || null;

    // Keep URL and storage aligned when either source has a value.
    if (restored) {
      writeStoredMatchIntent(id, restored);
      syncMatchIntentUrl(restored);
      const pick = readStoredRecruitmentPick(id);
      if (pick && restored === "yes") {
        setAttachSelection(pick.id, pick.title);
      }
    } else {
      syncMatchIntentUrl(null);
    }
    return restored;
  }

  function resolveUiPhase(item) {
    if (WorkflowState) {
      return WorkflowState.resolvePhase(item, matchingBranch);
    }
    if (!item) return "empty";
    const status = String(item.status || "").toLowerCase();
    if (status === "frozen") return "frozen";
    if (status === "rejected") return "rejected";
    if (isItemPublished(item)) return "published";
    if (status === "approved") return "approved";
    if (status === "needs_matching") {
      if (matchingBranch === "yes") return "attach";
      if (matchingBranch === "no") return "alternate";
      return "relation";
    }
    if (!item.recruitment_id) return "standalone_review";
    return "review";
  }

  function resetMatchingBranchIfNeeded(item) {
    restoreMatchIntentForItem(item);
  }

  function setStepVisibility(id, visible) {
    const el = document.getElementById(id);
    if (el) el.hidden = !visible;
  }

  function syncPipelineHighlight(stageKey) {
    const pipe = document.getElementById("rrqTreePipeline");
    if (!pipe) return;
    const order = ["source", "update", "recruitment", "draft", "preview", "publish"];
    const idx = Math.max(0, order.indexOf(stageKey));
    pipe.querySelectorAll("[data-rrq-pipe]").forEach((el) => {
      const key = el.getAttribute("data-rrq-pipe");
      const i = order.indexOf(key);
      el.classList.remove("is-done", "is-current");
      if (i < idx) el.classList.add("is-done");
      else if (i === idx) el.classList.add("is-current");
    });
  }

  function renderPublishedActions(item) {
    const pub = publicationOf(item);
    const rid = item && item.recruitment_id;
    const pageState = publishedPageStateOf(item);
    const pageLive = pageState === "live";
    const pageHref = pub.slug && pageLive ? "/" + encodeURIComponent(pub.slug).replace(/%2F/g, "/") : null;
    const pageText =
      pageState === "missing"
        ? `/${escapeHtml(pub.slug || "—")} — deleted (no longer public)`
        : pageState === "trash"
          ? `/${escapeHtml(pub.slug || "—")} — in Trash (not public)`
          : pageState === "unknown"
            ? `/${escapeHtml(pub.slug || "—")} — status could not be checked`
            : "—";
    const rows = [
      `<div><dt>Status</dt><dd><span class="${statusClass("published")}">Published</span></dd></div>`,
      `<div><dt>Published page</dt><dd>${
        pageHref
          ? `<a href="${escapeHtml(pageHref)}" target="_blank" rel="noopener noreferrer">/${escapeHtml(pub.slug)}</a>`
          : pageText
      }</dd></div>`,
      `<div><dt>Published draft</dt><dd>${pub.draftId ? `#${escapeHtml(String(pub.draftId))} (history — read-only)` : "—"}</dd></div>`,
      `<div><dt>Published at</dt><dd>${escapeHtml(formatDate(pub.publishedAt))}</dd></div>`,
      `<div><dt>Update</dt><dd>${escapeHtml(labelizeEvent(item && item.event_type) || "—")} · ${escapeHtml((item && item.title) || "—")}</dd></div>`,
      `<div><dt>Recruitment</dt><dd>${escapeHtml(recruitmentLabel(item))}</dd></div>`
    ];
    const actions = [];
    if (pageHref) {
      actions.push(
        `<a class="header-action-btn" href="${escapeHtml(pageHref)}" target="_blank" rel="noopener noreferrer">Open published page</a>`
      );
    }
    if (pageState === "trash") {
      actions.push(
        rid
          ? `<a class="header-action-btn" href="/admin/recruitments?recruitment_id=${encodeURIComponent(rid)}#canonicalPageLifecycle">Restore page (Recruitment Details)</a>`
          : `<a class="header-action-btn" href="/admin/recruitments?section=standalone&amp;view=trash">Open Trash (restore page)</a>`
      );
    }
    if (pub.draftId) {
      actions.push(
        `<a class="header-action-btn header-action-btn--ghost" href="/generator?draftId=${encodeURIComponent(pub.draftId)}">View published draft (history)</a>`
      );
    }
    if (pageLive) {
      actions.push(
        rid
          ? `<a class="header-action-btn header-action-btn--ghost" href="/admin/recruitments?recruitment_id=${encodeURIComponent(rid)}#canonicalPageLifecycle">Canonical page (Recruitment Details)</a>`
          : `<a class="header-action-btn header-action-btn--ghost" href="/admin/recruitments?section=standalone${
              pub.slug ? `&q=${encodeURIComponent(pub.slug)}` : ""
            }">Standalone Pages</a>`
      );
    }
    if (rid) {
      actions.push(
        `<a class="header-action-btn header-action-btn--ghost" href="/admin/recruitments?recruitment_id=${encodeURIComponent(rid)}">New Manual Update</a>`
      );
    }
    return `<dl class="rrq-history-grid rrq-published-summary">${rows.join("")}</dl>
      <div class="rrq-actions">${actions.join("")}</div>`;
  }

  function syncManualPublishLink(item) {
    const link = document.getElementById("rrqManualPublishLink");
    const editLink = document.getElementById("rrqEditDraftLink");
    const editLinkPublish = document.getElementById("rrqEditDraftLinkPublish");
    const draftId = liveDraftId(item);
    const draftGone = Boolean(draftUnavailableText(item));
    const status = String((item && item.status) || "").toLowerCase();
    const published = isItemPublished(item);

    function applyEditLink(el) {
      if (!el) return;
      if (draftId && !published && status !== "rejected" && status !== "frozen") {
        el.hidden = false;
        el.href = "/generator?draftId=" + encodeURIComponent(draftId);
        el.textContent =
          el.id === "rrqEditDraftLinkPublish"
            ? "Edit Draft / Combined Preview #" + draftId
            : "Edit Draft ID: " + draftId;
      } else {
        el.hidden = true;
      }
    }

    applyEditLink(editLink);
    applyEditLink(editLinkPublish);

    const publishedActions = document.getElementById("rrqPublishedActions");
    if (publishedActions) {
      publishedActions.hidden = !published;
      publishedActions.innerHTML = published ? renderPublishedActions(item) : "";
    }

    if (!link) return;

    // Published is terminal: no Manual Publish entry point (server also returns 409).
    if (published) {
      link.hidden = true;
      link.removeAttribute("href");
      return;
    }

    // Nothing can be published from an item whose draft was deleted (or did not load).
    if (status === "rejected" || status === "frozen" || draftGone) {
      link.hidden = true;
      return;
    }

    link.hidden = false;

    if (draftId) {
      link.href = "/generator?draftId=" + encodeURIComponent(draftId);
      link.textContent =
        status === "approved" ? "Manual Publish (required)" : "Manual Publish (Generator)";
      return;
    }
    link.href = "/generator#drafts";
    link.textContent = "Manual Publish (Generator)";
  }

  function syncActionAvailability(item) {
    const tree = document.getElementById("rrqDecisionTree");
    if (!item) {
      if (tree) tree.hidden = true;
      document.querySelectorAll("#rrqDecisionTree [data-action]").forEach((btn) => {
        btn.hidden = true;
        btn.disabled = true;
      });
      const editLink = document.getElementById("rrqEditDraftLink");
      const editLinkPublish = document.getElementById("rrqEditDraftLinkPublish");
      const pubLink = document.getElementById("rrqManualPublishLink");
      if (editLink) editLink.hidden = true;
      if (editLinkPublish) editLinkPublish.hidden = true;
      if (pubLink) pubLink.hidden = true;
      matchingBranch = null;
      matchingBranchForId = null;
      return;
    }

    const status = String((item && item.status) || "").toLowerCase();
    const frozen = status === "frozen";
    const rejected = status === "rejected";
    const approved = status === "approved";
    const published = isItemPublished(item);
    const needsMatching = itemNeedsMatchingDecision(item);

    const show = {
      approve: !frozen && !rejected && !approved && !published,
      reject: !frozen && !rejected && !published,
      "under-review": !frozen && !rejected && !approved && !published,
      freeze: !frozen && !rejected && !published,
      unfreeze: frozen
    };

    document.querySelectorAll("#rrqDecisionTree [data-action]").forEach((btn) => {
      const action = btn.getAttribute("data-action");
      const visible = show[action] === true;
      btn.hidden = !visible;
      btn.disabled = !visible;
    });

    const saveNotesBtn = document.getElementById("rrqSaveNotes");
    const notesEl = document.getElementById("rrqNotes");
    if (saveNotesBtn) saveNotesBtn.disabled = frozen;
    if (notesEl) notesEl.disabled = frozen;

    document
      .querySelectorAll("#rrqNeedsMatchingActions [data-match-action], #rrqAlternateActions [data-match-action]")
      .forEach((btn) => {
        btn.disabled = frozen || rejected || published;
      });

    syncDecisionTree(item, { frozen, rejected, approved, published, needsMatching, show });
  }

  function setPublishStepCopy(published) {
    const heading = document.getElementById("rrqPublishStepTitle");
    const actions = document.getElementById("rrqPublishActions");
    if (heading) heading.textContent = published ? "Published — work complete" : "Approved → Manual Publish";
    if (actions) actions.hidden = published;
  }

  function syncDecisionTree(item, flags) {
    const tree = document.getElementById("rrqDecisionTree");
    if (!tree || !item) {
      if (tree) tree.hidden = true;
      return;
    }
    tree.hidden = false;
    resetMatchingBranchIfNeeded(item);

    const { show } = flags;
    const phase = resolveUiPhase(item);

    setStepVisibility("rrqStepRelation", false);
    setStepVisibility("rrqStepAttach", false);
    setStepVisibility("rrqStepAlternate", false);
    setStepVisibility("rrqStepReview", false);
    setStepVisibility("rrqStepFrozen", false);
    setStepVisibility("rrqStepPublish", false);
    setStepVisibility("rrqStepTerminal", false);

    const hold = document.getElementById("rrqRelationHold");

    if (phase === "frozen") {
      setStepVisibility("rrqStepFrozen", true);
      syncPipelineHighlight("update");
      return;
    }

    if (phase === "rejected") {
      setStepVisibility("rrqStepTerminal", true);
      syncPipelineHighlight("update");
      const title = document.getElementById("rrqTerminalTitle");
      const note = document.getElementById("rrqTerminalNote");
      if (title) title.textContent = "Rejected";
      if (note) note.textContent = "Reason is in Notes.";
      return;
    }

    setPublishStepCopy(phase === "published");

    if (phase === "published") {
      setStepVisibility("rrqStepPublish", true);
      syncPipelineHighlight("publish");
      return;
    }

    if (phase === "relation") {
      setStepVisibility("rrqStepRelation", true);
      syncPipelineHighlight("update");
      if (hold) {
        const canHold = show["under-review"] || show.freeze;
        hold.hidden = !canHold;
      }
      return;
    }

    if (phase === "attach") {
      setStepVisibility("rrqStepAttach", true);
      syncPipelineHighlight("recruitment");
      return;
    }

    if (phase === "alternate") {
      setStepVisibility("rrqStepAlternate", true);
      syncPipelineHighlight("recruitment");
      return;
    }

    if (phase === "approved") {
      setStepVisibility("rrqStepPublish", true);
      syncPipelineHighlight("publish");
      return;
    }

    setStepVisibility("rrqStepReview", true);
    syncPipelineHighlight("draft");
  }

  function renderWorkflowGuidance(item) {
    const grid = document.getElementById("rrqWorkflowGrid");
    const focusNote = document.getElementById("rrqFocusedUpdateNote");
    if (!grid) return;
    if (!item) {
      grid.innerHTML = `
        <div><dt>Current status</dt><dd>—</dd></div>
        <div><dt>What this means</dt><dd>—</dd></div>
        <div><dt>Next available action</dt><dd>—</dd></div>
      `;
      if (focusNote) {
        focusNote.hidden = true;
        focusNote.textContent = "";
      }
      return;
    }
    const wf = (item && item.workflow) || {};
    const status = wf.currentStatus || item?.status || "—";
    grid.innerHTML = `
      <div>
        <dt>Current status</dt>
        <dd><span class="${statusClass(status)}">${escapeHtml(String(status).replace(/_/g, " "))}</span></dd>
      </div>
      <div>
        <dt>What this means</dt>
        <dd>${escapeHtml(wf.meaning || "—")}</dd>
      </div>
      <div>
        <dt>Next available action</dt>
        <dd>${escapeHtml(wf.nextAction || "—")}</dd>
      </div>
      <div>
        <dt>Approve meaning</dt>
        <dd>${escapeHtml(wf.approveMeans || "Approve is not publish.")}</dd>
      </div>
    `;
    if (focusNote) {
      const updateId = item && item.update_id;
      if (updateId) {
        focusNote.hidden = false;
        focusNote.textContent = `Focused from Monitoring update ID: ${updateId}. This detail is the selected review item — not a generic unrelated queue page.`;
      } else {
        focusNote.hidden = true;
        focusNote.textContent = "";
      }
    }
  }

  function renderContextPanel(item) {
    const grid = document.getElementById("rrqContextGrid");
    if (!grid) return;
    if (!item) {
      grid.innerHTML = "";
      return;
    }
    const processor =
      item.processor_output && typeof item.processor_output === "object" ? item.processor_output : {};
    const raw = item.raw_notice && typeof item.raw_notice === "object" ? item.raw_notice : {};
    const siteName = processor.siteName || raw.siteName || "—";
    const siteUrl = processor.siteUrl || raw.siteUrl || raw.site_url || "";
    const sourceUrl = item.source_url || raw.link || "";
    const updateId = item.update_id || raw.updateId || "—";
    const detectedAt = formatDate(item.created_at || raw.detectedAt);
    const draftId = liveDraftId(item);
    const draftGoneText = draftUnavailableText(item);
    const isPdf = sourceUrl && /\.pdf(\?|#|$)/i.test(String(sourceUrl));
    const verifyBits = [];
    if (siteUrl) {
      verifyBits.push(
        `<a class="header-action-btn header-action-btn--ghost" href="${escapeHtml(siteUrl)}" target="_blank" rel="noopener noreferrer">Open Official Site</a>`
      );
    }
    if (sourceUrl) {
      verifyBits.push(
        `<a class="header-action-btn header-action-btn--ghost" href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer">${
          isPdf ? "Open Official PDF" : "Open Official Notice"
        }</a>`
      );
    }
    if (draftId && isItemPublished(item)) {
      verifyBits.push(
        `<a class="header-action-btn header-action-btn--ghost" href="/generator?draftId=${encodeURIComponent(draftId)}">View published draft #${escapeHtml(draftId)} (history)</a>`
      );
    } else if (draftId && sourceUrl) {
      verifyBits.push(
        `<a class="header-action-btn header-action-btn--ghost" href="/generator?draftId=${encodeURIComponent(draftId)}&pdfUrl=${encodeURIComponent(sourceUrl)}">Verify PDF in Generator</a>`
      );
    } else if (draftId) {
      verifyBits.push(
        `<a class="header-action-btn header-action-btn--ghost" href="/generator?draftId=${encodeURIComponent(draftId)}">Edit Draft ID: ${escapeHtml(draftId)}</a>`
      );
    }
    grid.innerHTML = `
      <div><dt>SOURCE</dt><dd>${escapeHtml(siteName)}</dd></div>
      <div><dt>Official URL</dt><dd>${
        sourceUrl
          ? `<a class="rrq-source-link" href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(sourceUrl)}</a>`
          : "—"
      }</dd></div>
      <div><dt>UPDATE</dt><dd>${escapeHtml(item.title || "—")}</dd></div>
      <div><dt>Update type</dt><dd>${escapeHtml(labelizeEvent(item.event_type) || "—")}</dd></div>
      <div><dt>Detected</dt><dd>${escapeHtml(detectedAt)}</dd></div>
      <div><dt>Update ID</dt><dd>${escapeHtml(String(updateId))}</dd></div>
      <div><dt>RECRUITMENT</dt><dd>${escapeHtml(recruitmentLabel(item))}</dd></div>
      <div><dt>Review ID</dt><dd>${escapeHtml(String(item.id || "—"))}</dd></div>
      ${draftGoneText ? `<div><dt>Draft</dt><dd>${escapeHtml(draftGoneText)}</dd></div>` : ""}
      ${item.source_run ? `<div><dt>Extraction run</dt><dd>${sourceRunHtml(item)}</dd></div>` : ""}
      ${
        verifyBits.length
          ? `<div class="rrq-detail-full"><dt>Verify source</dt><dd class="rrq-verify-actions">${verifyBits.join(" ")}</dd></div>`
          : ""
      }
    `;
  }

  function setMessage(el, message, tone) {
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = "";
      el.classList.remove("is-success", "is-error");
      return;
    }
    el.hidden = false;
    el.textContent = message;
    el.classList.toggle("is-success", tone === "success");
    el.classList.toggle("is-error", tone === "error");
  }

  function formatDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString();
  }

  function statusClass(status) {
    const key = String(status || "").toLowerCase().replace(/\s+/g, "_");
    return `rrq-status is-${escapeHtml(key)}`;
  }

  const STATUS_LABELS = {
    needs_matching: "Needs Matching",
    pending: "Pending Review",
    under_review: "Under Review",
    approved: "Approved",
    published: "Published",
    rejected: "Rejected",
    frozen: "Frozen"
  };

  const STATUS_NEXT_STEPS = {
    needs_matching: "Next: choose the recruitment it belongs to",
    pending: "Next: check the draft, then Approve or Reject",
    under_review: "Decision deferred — open it to decide",
    approved: "Next: Manual Publish in the Generator",
    published: "Done — the page is live",
    rejected: "Closed — no further action",
    frozen: "On hold — Unfreeze to continue"
  };

  const EVENT_LABELS = {
    notification: "Notification",
    short_notification: "Short Notification",
    correction: "Correction",
    exam_date: "Exam Date",
    city_intimation: "City Intimation",
    admit_card: "Admit Card",
    answer_key: "Answer Key",
    objection: "Objection",
    result: "Result",
    final_result: "Final Result",
    dv: "Document Verification",
    medical: "Medical",
    joining: "Joining",
    unknown: "Unknown"
  };

  function statusLabel(status) {
    const key = String(status || "").toLowerCase();
    return STATUS_LABELS[key] || (key ? key.replace(/_/g, " ") : "—");
  }

  function eventLabel(eventType) {
    const key = String(eventType || "").toLowerCase();
    return EVENT_LABELS[key] || (key ? key.replace(/_/g, " ") : "—");
  }

  function readFilters() {
    return {
      search: document.getElementById("filterSearch")?.value.trim() || "",
      status: document.getElementById("filterStatus")?.value || "",
      event_type: document.getElementById("filterEventType")?.value || "",
      recruitment_id: document.getElementById("filterRecruitmentId")?.value || "",
      update_id: focusedUpdateId ? String(focusedUpdateId) : "",
      origin: originFilter
    };
  }

  const ORIGIN_FILTERS = {
    manual: "Manual / Template Builder",
    automation: "Monitoring / Automation",
    unknown: "Unknown origin"
  };

  /** Origin recorded by the server on each item; "unknown" when it does not say. */
  function originBadgeHtml(item) {
    const o = item && item.origin && typeof item.origin === "object" ? item.origin : null;
    const group = o && (o.group === "manual" || o.group === "automation") ? o.group : "unknown";
    const text = group === "manual" ? `Manual · ${o.label || "Manual"}` : group === "automation" ? o.label || "Monitoring" : "Unknown origin";
    const title = group === "unknown" ? "No origin is recorded on this review item." : `Origin read from the review record (${o.evidence || "recorded field"}).`;
    return `<span class="adm-origin-badge adm-origin-badge--${group}" title="${escapeHtml(title)}">${escapeHtml(text)}</span>`;
  }

  function buildListQuery(page) {
    const filters = readFilters();
    const params = new URLSearchParams();
    params.set("page", String(page));
    params.set("limit", String(PAGE_SIZE));
    if (filters.search) params.set("search", filters.search);
    if (filters.status) params.set("status", filters.status);
    if (filters.event_type) params.set("event_type", filters.event_type);
    if (filters.recruitment_id) params.set("recruitment_id", filters.recruitment_id);
    if (filters.update_id) params.set("update_id", filters.update_id);
    if (filters.origin) params.set("origin", filters.origin);
    return params.toString();
  }

  async function apiRequest(url, options) {
    const opts = options || {};
    const method = String(opts.method || "GET").toUpperCase();
    const headers = Object.assign({}, opts.headers || {});
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      if (typeof window.getAdminCsrfToken === "function") {
        headers["X-CSRF-Token"] = await window.getAdminCsrfToken();
      }
      if (opts.body && !headers["Content-Type"]) {
        headers["Content-Type"] = "application/json";
      }
    }

    const response = await fetch(url, {
      credentials: "include",
      ...opts,
      headers
    });

    let body = null;
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      body = await response.json().catch(() => null);
    }

    if (response.status === 401) {
      window.location.href = "/login?reason=expired";
      return { ok: false, status: 401, body };
    }

    return { ok: response.ok, status: response.status, body };
  }

  function recruitmentLabel(item) {
    if (!item) return "Not matched yet";
    const title =
      item.recruitment_title ||
      item.recruitmentTitle ||
      (item.assist && (item.assist.recruitmentTitle || item.assist.recruitment_title)) ||
      (item.payload && (item.payload.recruitmentTitle || item.payload.recruitment_title));
    if (title) return String(title);
    if (item.recruitment_id != null && item.recruitment_id !== "") {
      return `Recruitment ID: ${item.recruitment_id}`;
    }
    return "Not matched yet";
  }

  function detectedContentSummary(item) {
    if (!item) return "—";
    const normalized = item.normalized_notice;
    if (typeof normalized === "string" && normalized.trim()) return normalized.trim();
    if (normalized && typeof normalized === "object") {
      const text =
        normalized.text ||
        normalized.summary ||
        normalized.content ||
        normalized.title;
      if (text) return String(text);
      return prettyJson(normalized);
    }
    const raw = item.raw_notice;
    if (typeof raw === "string" && raw.trim()) return raw.trim().slice(0, 2000);
    if (raw && typeof raw === "object") {
      const text = raw.text || raw.content || raw.title || raw.snippet;
      if (text) return String(text).slice(0, 2000);
    }
    return item.title || "—";
  }

  function setAttachSelection(id, title, options) {
    const idEl = document.getElementById("rrqAttachRecruitmentId");
    const labelEl = document.getElementById("rrqAttachRecruitmentLabel");
    const searchEl = document.getElementById("rrqAttachRecruitmentSearch");
    const suggestions = document.getElementById("rrqAttachSuggestions");
    if (idEl) idEl.value = id ? String(id) : "";
    if (labelEl) {
      labelEl.textContent = id
        ? `Selected: ${title || `Recruitment ID: ${id}`}`
        : "No recruitment selected";
    }
    if (searchEl && title) searchEl.value = title;
    if (!id && searchEl) searchEl.value = "";
    if (suggestions) {
      suggestions.hidden = true;
      suggestions.innerHTML = "";
    }
    const persist = !options || options.persist !== false;
    if (persist && selectedId) {
      writeStoredRecruitmentPick(selectedId, id, title);
    }
  }

  function resolveUpdateId(item) {
    if (!item) return null;
    if (item.update_id != null && item.update_id !== "") return item.update_id;
    if (item.updateId != null && item.updateId !== "") return item.updateId;
    return null;
  }

  function renderRows(items) {
    const tbody = document.getElementById("rrqTableBody");
    if (!tbody) return;

    if (!items.length) {
      const filters = readFilters();
      const filtered = Boolean(
        filters.search || filters.status || filters.event_type || filters.recruitment_id || filters.update_id || filters.origin
      );
      const empty = filtered
        ? "<strong>No review items match these filters</strong>Choose another status chip, or use Reset to see every item."
        : "<strong>Nothing to review right now</strong>Items appear here when a detected update or a Manual Update needs a human decision.";
      tbody.innerHTML = `<tr><td colspan="9" class="rrq-empty"><div class="admin-empty-state">${empty}</div></td></tr>`;
      return;
    }

    tbody.innerHTML = items
      .map((item) => {
        const selected = selectedId === item.id ? " is-selected" : "";
        const recLabel = recruitmentLabel(item);
        const updateId = resolveUpdateId(item);
        const statusKey = String(item.status || "").toLowerCase();
        const nextStep = STATUS_NEXT_STEPS[statusKey] || "";
        return `<tr data-id="${item.id}" class="${selected}">
          <td><span class="rrq-cell-id" title="Review ID">${escapeHtml(String(item.id ?? "—"))}</span></td>
          <td><span class="rrq-cell-id rrq-cell-id--muted" title="Update ID">${escapeHtml(updateId != null ? String(updateId) : "—")}</span></td>
          <td><span class="rrq-cell-title" title="${escapeHtml(item.title || "")}">${escapeHtml(item.title || "—")}</span>${originBadgeHtml(item)}${
            nextStep ? `<span class="admin-next-step">${escapeHtml(nextStep)}</span>` : ""
          }</td>
          <td><span class="rrq-cell-clip" title="${escapeHtml(item.event_type || "")}">${escapeHtml(eventLabel(item.event_type))}</span></td>
          <td><span class="rrq-cell-recruitment" title="${escapeHtml(recLabel)}">${escapeHtml(recLabel)}</span></td>
          <td><span class="${statusClass(item.status)}">${escapeHtml(statusLabel(item.status))}</span></td>
          <td><span class="rrq-cell-clip" title="${escapeHtml(item.confidence || "")}">${escapeHtml(item.confidence || "—")}</span></td>
          <td><span class="rrq-cell-clip" title="${escapeHtml(formatDate(item.created_at))}">${escapeHtml(formatDate(item.created_at))}</span></td>
          <td>${
            item.source_url
              ? `<a class="rrq-source-link rrq-cell-clip" href="${escapeHtml(item.source_url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(item.source_url)}">${escapeHtml(item.source_url)}</a>`
              : "—"
          }</td>
        </tr>`;
      })
      .join("");
  }

  function updatePagination() {
    const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE) || 1);
    const label = document.getElementById("rrqPageLabel");
    const meta = document.getElementById("rrqListMeta");
    const prev = document.getElementById("rrqPrevPage");
    const next = document.getElementById("rrqNextPage");

    if (label) label.textContent = `Page ${currentPage} of ${totalPages}`;
    if (meta) meta.textContent = `${totalItems} item${totalItems === 1 ? "" : "s"}`;
    if (prev) prev.disabled = currentPage <= 1;
    if (next) next.disabled = currentPage >= totalPages;
  }

  function setField(name, value) {
    const el = document.querySelector(`[data-field="${name}"]`);
    if (el) el.textContent = prettyJson(value);
  }

  function recommendationClass(decision) {
    const value = String(decision || "").toLowerCase();
    if (value.includes("likely match") && !value.includes("different")) {
      return "is-likely-match";
    }
    if (value.includes("possible match")) return "is-possible-match";
    if (value.includes("different")) return "is-likely-different";
    return "is-needs-review";
  }

  function visualClass(status) {
    const key = String(status || "neutral").toLowerCase();
    return `rrq-field-status is-${escapeHtml(key)}`;
  }

  function renderComparison(assist) {
    const tbody = document.getElementById("rrqComparisonBody");
    if (!tbody) return;

    const rows = assist && Array.isArray(assist.comparison?.rows) ? assist.comparison.rows : [];
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="3" class="rrq-empty">No comparison data.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .map(
        (row) => `<tr class="${visualClass(row.visualStatus)}">
          <th scope="row">${escapeHtml(row.label)}</th>
          <td><span class="rrq-cmp-value">${escapeHtml(row.noticeValue)}</span></td>
          <td><span class="rrq-cmp-value">${escapeHtml(row.candidateValue)}</span></td>
        </tr>`
      )
      .join("");
  }

  function renderDecisionAssist(assist) {
    const decisionEl = document.getElementById("rrqRecommendedDecision");
    const rationaleEl = document.getElementById("rrqRecommendedRationale");
    const recommendation = assist && assist.recommendation ? assist.recommendation : null;
    const decision = recommendation?.decision || "—";

    if (decisionEl) {
      decisionEl.textContent = decision;
      decisionEl.className = recommendationClass(decision);
    }
    if (rationaleEl) {
      rationaleEl.textContent = recommendation?.rationale || "";
    }
  }

  function renderHistory(assist, item) {
    const grid = document.getElementById("rrqHistoryGrid");
    if (!grid) return;

    const history = (assist && assist.history) || {};
    const createdAt = history.createdAt ?? item?.created_at;
    const updatedAt = history.updatedAt ?? item?.updated_at;
    const status = history.status ?? item?.status;
    const decision = history.decision ?? item?.decision;
    const notes = history.notes ?? item?.notes;
    const frozen =
      history.frozen === true || String(status || "").toLowerCase() === "frozen";
    const trail = Array.isArray(history.trail) ? history.trail : [];

    const trailHtml = trail.length
      ? `<div class="rrq-detail-full">
          <dt>Trail</dt>
          <dd><ul class="rrq-history-trail">${trail
            .map(
              (step) =>
                `<li><strong>${escapeHtml(step.event || "event")}</strong>${
                  step.detail ? `: ${escapeHtml(step.detail)}` : ""
                }${step.at ? ` · ${escapeHtml(formatDate(step.at))}` : ""}</li>`
            )
            .join("")}</ul></dd>
        </div>`
      : "";

    grid.innerHTML = `
      <div>
        <dt>Created Time</dt>
        <dd>${escapeHtml(formatDate(createdAt))}</dd>
      </div>
      <div>
        <dt>Updated</dt>
        <dd>${escapeHtml(formatDate(updatedAt))}</dd>
      </div>
      <div>
        <dt>Current Status</dt>
        <dd><span class="${statusClass(status)}">${escapeHtml(status || "—")}</span></dd>
      </div>
      <div>
        <dt>Decision</dt>
        <dd>${escapeHtml(decision || "—")}</dd>
      </div>
      <div>
        <dt>Notes</dt>
        <dd>${escapeHtml(notes || "—")}</dd>
      </div>
      <div>
        <dt>Frozen state</dt>
        <dd>${frozen ? "Frozen" : "Not frozen"}</dd>
      </div>
      ${trailHtml}
    `;
  }

  function candidateIdentity(row) {
    const rid = Number(row && (row.recruitmentId || row.recruitment_id));
    if (Number.isFinite(rid) && rid > 0) return `recruitment:${rid}`;
    const kind = String((row && row.kind) || "").toLowerCase();
    if ((kind === "recruitment" || kind === "") && row && row.id != null) {
      const id = Number(row.id);
      if (Number.isFinite(id) && id > 0) return `recruitment:${id}`;
    }
    const pageId = Number(row && (row.pageId || row.page_id));
    if (Number.isFinite(pageId) && pageId > 0) return `page:${pageId}`;
    if (row && row.id != null) return `${kind || "unknown"}:${row.id}`;
    return `composite:${kind}|${String((row && row.title) || "").trim().toLowerCase()}|${String(
      (row && row.slug) || ""
    )
      .trim()
      .toLowerCase()}`;
  }

  function levelRank(level) {
    const key = String(level || "")
      .trim()
      .toLowerCase();
    const ranks = { high: 4, medium: 3, ambiguous: 2, low: 1, hard_negative: 0, no_match: 0 };
    return ranks[key] != null ? ranks[key] : -1;
  }

  function mergeCandidate(existing, incoming) {
    if (!existing) return Object.assign({}, incoming);
    if (!incoming) return Object.assign({}, existing);
    const existingScore = Number(existing.score);
    const incomingScore = Number(incoming.score);
    const es = Number.isFinite(existingScore) ? existingScore : Number.NEGATIVE_INFINITY;
    const is = Number.isFinite(incomingScore) ? incomingScore : Number.NEGATIVE_INFINITY;
    const preferIncoming =
      is > es ||
      (is === es &&
        levelRank(incoming.level || incoming.matchLevel) >
          levelRank(existing.level || existing.matchLevel));
    const primary = preferIncoming ? incoming : existing;
    const secondary = preferIncoming ? existing : incoming;
    const merged = Object.assign({}, secondary, primary);
    const rid = Number(primary.recruitmentId || primary.recruitment_id || secondary.recruitmentId || secondary.recruitment_id || primary.id || secondary.id);
    if (Number.isFinite(rid) && rid > 0) {
      merged.recruitmentId = rid;
      merged.recruitment_id = rid;
    }
    merged.title = primary.title || secondary.title || merged.title;
    merged.level = primary.level || primary.matchLevel || secondary.level || secondary.matchLevel;
    merged.matchLevel = primary.matchLevel || primary.level || secondary.matchLevel || secondary.level;
    merged.score = Math.max(es, is) === Number.NEGATIVE_INFINITY ? primary.score ?? secondary.score : Math.max(es, is);
    merged.confidence = primary.confidence || secondary.confidence;
    merged.reason = primary.reason || secondary.reason;
    merged.recommendation = primary.recommendation || secondary.recommendation;
    merged.recommendedAction = primary.recommendedAction || secondary.recommendedAction;
    return merged;
  }

  function normalizeNeedsMatchingCandidates(candidates) {
    const list = Array.isArray(candidates) ? candidates.filter((row) => row && typeof row === "object") : [];
    const byKey = new Map();
    const order = [];
    for (const row of list) {
      const key = candidateIdentity(row);
      if (!byKey.has(key)) {
        byKey.set(key, Object.assign({}, row));
        order.push(key);
      } else {
        byKey.set(key, mergeCandidate(byKey.get(key), row));
      }
    }
    return order.map((key) => byKey.get(key));
  }

  function renderNeedsMatching(item) {
    const panel = document.getElementById("rrqNeedsMatching");
    const body = document.getElementById("rrqCandidateBody");
    const reasonEl = document.getElementById("rrqNeedsMatchingReason");
    const contextHost = document.getElementById("rrqNeedsMatchingContext");
    if (!panel || !body) return;

    const payload = item && item.payload && typeof item.payload === "object" ? item.payload : {};
    const processor =
      item && item.processor_output && typeof item.processor_output === "object"
        ? item.processor_output
        : {};
    const needs =
      payload.needsMatching ||
      processor.needsMatching ||
      (String(item && item.status || "").toLowerCase() === "needs_matching" ? {} : null);

    if (!needs) {
      panel.hidden = true;
      return;
    }

    panel.hidden = false;
    if (reasonEl) {
      reasonEl.textContent =
        needs.reason ||
        processor.persistenceReason ||
        "AI MATCH: Uncertain — choose how this update relates to a Recruitment.";
    }

    const draftId = liveDraftId(item);
    const draftGoneText = draftUnavailableText(item);
    const linked = item && item.linked_draft;
    const pageSlug =
      (linked && linked.publishedSlug) ||
      item.canonical_page_slug ||
      item.public_page_slug ||
      null;
    if (contextHost) {
      const summary = document.getElementById("rrqNeedsMatchingSummary");
      if (summary) {
        const conversionRequired = Boolean(
          processor.conversionRequired ||
            (processor.conversionError && typeof processor.conversionError === "object")
        );
        const extractionQuality = processor.extractionQuality || null;
        const validationStatus =
          (processor.contentValidation && processor.contentValidation.status) ||
          (extractionQuality && extractionQuality.status) ||
          null;
        const validationProblems = []
          .concat(
            (processor.contentValidation && processor.contentValidation.problems) || []
          )
          .concat(
            (processor.contentValidation && processor.contentValidation.warnings) || []
          );
        const extractionNote =
          extractionQuality && extractionQuality.lowConfidence
            ? extractionQuality.code || "EXTRACTION_LOW_CONFIDENCE"
            : extractionQuality && extractionQuality.code
              ? extractionQuality.code
              : "—";
        const conversionReview =
          processor.conversionReview && typeof processor.conversionReview === "object" ? processor.conversionReview : null;
        const conversionNote =
          conversionReview && conversionReview.currentState === "HUMAN_EDITED_UNVERIFIED"
            ? `Draft edited by a person after automatic conversion (${conversionReview.status || "unknown"}); the edit is not a verification — check every field against the official notification.`
            : processor.draftMissing === true
              ? `No draft was created (${(processor.draftFailure && processor.draftFailure.reason) || "draft_missing"}) — Review item preserved; retry in Generator.`
              : conversionRequired
                ? "Conversion failed/weak — Review item preserved; retry in Generator."
                : validationProblems.length
                  ? validationProblems
                      .slice(0, 3)
                      .map((p) => p.message || p.code)
                      .join("; ")
                  : "—";
        const mode =
          processor.generatorMode ||
          (processor.mergeContext && processor.mergeContext.generatorMode) ||
          "—";
        const canon =
          pageSlug
            ? "/" + String(pageSlug).replace(/^\//, "")
            : (processor.canonicalPage && processor.canonicalPage.slug
                ? "/" + String(processor.canonicalPage.slug).replace(/^\//, "")
                : "Not linked yet");
        const matchLevel =
          processor.matchLevel ||
          (processor.matching && processor.matching.matchLevel) ||
          item.match_level ||
          "—";
        const decision = linked && linked.status === "missing"
          ? "The draft was deleted — nothing can be published from this item. Reject it with a reason in Notes to close it."
          : String(item.status || "").toLowerCase() === "needs_matching"
            ? "Human must answer YES/NO, then Attach or Create Parent / Standalone / Reject (never auto-publish)"
            : mode === "UPDATE" || mode === "UPDATE EXISTING PAGE"
              ? "Human: Edit Draft → Combined Preview → Approve → Manual Publish (UPDATE EXISTING PAGE)"
              : "Human: Edit Draft → Preview → Approve → Manual Publish (CREATE NEW CANONICAL PAGE)";
        const repairBits = [];
        if (!item.recruitment_id) repairBits.push("missing recruitment");
        if (canon === "Not linked yet" && ["admit_card", "answer_key", "result", "final_result"].includes(String(item.event_type || "").toLowerCase())) {
          repairBits.push("missing canonical page — BLOCK UPDATE");
        }
        if (processor.canonicalAmbiguous || (processor.mergeContext && processor.mergeContext.blocked)) {
          repairBits.push("canonical page blocked/ambiguous");
        }
        summary.innerHTML = `
          <div><dt>Detected document</dt><dd>${escapeHtml(labelizeEvent(item.event_type) || item.title || "—")}</dd></div>
          <div><dt>Document type</dt><dd>${escapeHtml(labelizeEvent(item.event_type) || "—")}</dd></div>
          <div><dt>Source</dt><dd>${
            item.source_url
              ? `<a class="rrq-source-link" href="${escapeHtml(item.source_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.source_url)}</a>`
              : "—"
          }</dd></div>
          <div><dt>Source verification</dt><dd>${
            item.source_url
              ? `<a class="header-action-btn header-action-btn--ghost" href="${escapeHtml(item.source_url)}" target="_blank" rel="noopener noreferrer">${
                  /\.pdf(\?|#|$)/i.test(String(item.source_url))
                    ? "Open Official PDF"
                    : "Open Official Notice"
                }</a>${
                  draftId
                    ? ` <a class="header-action-btn header-action-btn--ghost" href="/generator?draftId=${encodeURIComponent(draftId)}&pdfUrl=${encodeURIComponent(item.source_url)}">Verify PDF in Generator</a>`
                    : ""
                }`
              : "—"
          }</dd></div>
          <div><dt>Match confidence</dt><dd>${escapeHtml(matchLevel)}</dd></div>
          <div><dt>Recruitment candidate</dt><dd>${escapeHtml(recruitmentLabel(item))}</dd></div>
          <div><dt>Event</dt><dd>${escapeHtml(labelizeEvent(item.event_type) || "—")}</dd></div>
          <div><dt>Draft</dt><dd>${
            draftId
              ? `<a href="/generator?draftId=${encodeURIComponent(draftId)}">Draft ID: ${escapeHtml(draftId)}</a>`
              : escapeHtml(draftGoneText || "—")
          }</dd></div>
          ${item.source_run ? `<div><dt>Extraction run</dt><dd>${sourceRunHtml(item)}</dd></div>` : ""}
          <div><dt>Canonical Page</dt><dd>${escapeHtml(canon)}</dd></div>
          <div><dt>Generator Mode</dt><dd>${escapeHtml(mode)}</dd></div>
          <div><dt>Extraction</dt><dd>${escapeHtml(extractionNote)}</dd></div>
          <div><dt>Validation</dt><dd>${escapeHtml(validationStatus || "—")}</dd></div>
          <div><dt>Conversion / Warnings</dt><dd>${escapeHtml(conversionNote)}</dd></div>
          <div><dt>Required human decision</dt><dd>${escapeHtml(decision)}</dd></div>
          ${
            repairBits.length
              ? `<div><dt>REPAIR REQUIRED</dt><dd>${escapeHtml(repairBits.join("; "))}</dd></div>`
              : ""
          }`;
      }
    }

    const candidates = Array.isArray(item.needs_matching_candidates)
      ? item.needs_matching_candidates
      : normalizeNeedsMatchingCandidates(
          []
            .concat(needs.candidateRecruitments || [])
            .concat(needs.candidatePages || [])
            .concat(needs.candidates || [])
            .concat(processor.candidates || [])
        );

    if (!candidates.length) {
      body.innerHTML = '<tr><td colspan="4" class="rrq-empty">No candidates — search by name below to attach an existing Recruitment.</td></tr>';
      return;
    }

    body.innerHTML = candidates
      .map((row) => {
        const rid = row.recruitmentId || row.recruitment_id || (row.kind === "recruitment" ? row.id : "");
        const title = row.title || (rid ? `Recruitment ID: ${rid}` : "—");
        const match = row.level || row.matchLevel || row.kind || "—";
        const slug = row.canonicalSlug || row.page_slug || row.slug || "";
        return `<tr>
          <td>${escapeHtml(title)}${slug ? `<br><small>/${escapeHtml(slug)}</small>` : ""}</td>
          <td>${escapeHtml(match)}</td>
          <td>${escapeHtml(row.score ?? "—")}</td>
          <td>${
            rid
              ? `<button type="button" class="header-action-btn header-action-btn--ghost" data-pick-recruitment="${escapeHtml(
                  rid
                )}" data-pick-title="${escapeHtml(title)}">Use</button>`
              : "—"
          }</td>
        </tr>`;
      })
      .join("");
  }

  function labelizeEvent(value) {
    return String(value || "")
      .replace(/_/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function renderLinkage(item) {
    const panel = document.getElementById("rrqLinkagePanel");
    const meta = document.getElementById("rrqLinkageMeta");
    if (!panel || !meta) return;
    const status = String(item && item.status || "").toLowerCase();
    const hasRecruitment = item && item.recruitment_id;
    const show =
      hasRecruitment &&
      status !== "needs_matching" &&
      status !== "rejected";
    panel.hidden = !show;
    if (!show) {
      meta.innerHTML = "";
      return;
    }
    const draftId = liveDraftId(item) || draftUnavailableText(item) || "—";
    const eventType = item.event_type || "—";
    const updateId = item.update_id || "—";
    const pageSlug =
      (item.linked_draft && item.linked_draft.publishedSlug) ||
      item.canonical_page_slug ||
      null;
    const draftHref = liveDraftId(item) ? `/generator?draftId=${encodeURIComponent(draftId)}` : null;
    meta.innerHTML = `
      <div><dt>Recruitment</dt><dd>${escapeHtml(recruitmentLabel(item))}</dd></div>
      <div><dt>Update</dt><dd>${escapeHtml(updateId)}</dd></div>
      <div><dt>Event</dt><dd>${escapeHtml(labelizeEvent(eventType))}</dd></div>
      <div><dt>Draft</dt><dd>${
        draftHref
          ? `<a href="${escapeHtml(draftHref)}">Draft ID: ${escapeHtml(draftId)}</a> · <a href="${escapeHtml(draftHref)}">Open Draft</a>`
          : escapeHtml(draftId)
      }</dd></div>
      <div><dt>Public Page</dt><dd>${escapeHtml(
        pageSlug
          ? "/" + String(pageSlug).replace(/^\//, "") + ({ missing: " — deleted", trash: " — in Trash" }[publishedPageStateOf(item)] || "")
          : "Same permanent page after Manual Publish"
      )}</dd></div>
      <div><dt>Review</dt><dd>${escapeHtml(item.title || `Review ID: ${item.id}`)} · ${escapeHtml(item.status || "—")}</dd></div>
    `;
  }

  function syncStatusChips() {
    const status = document.getElementById("filterStatus")?.value || "";
    document.querySelectorAll("#rrqStatusChips [data-rrq-status]").forEach((btn) => {
      const active = (btn.getAttribute("data-rrq-status") || "") === status;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    document.querySelectorAll("#rrqOriginChips [data-rrq-origin]").forEach((btn) => {
      const active = (btn.getAttribute("data-rrq-origin") || "") === originFilter;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    const legend = document.getElementById("rrqFilterLegend");
    if (legend) {
      let text;
      if (status === "needs_matching") {
        text = "Showing: Needs Matching (Review Center filter — associate item with the correct recruitment)";
      } else if (status) {
        text = `Showing: ${statusLabel(status)}`;
      } else {
        text = "Showing: All review items";
      }
      legend.textContent = ORIGIN_FILTERS[originFilter] ? `${text} · Origin: ${ORIGIN_FILTERS[originFilter]}` : text;
    }
    const review = document.getElementById("admWfReviewCenter");
    const needs = document.getElementById("admWfNeedsMatching");
    if (review && needs) {
      const isNeeds = status === "needs_matching";
      review.hidden = isNeeds;
      needs.hidden = !isNeeds;
    }
  }

  function applyStatusFromUrl() {
    try {
      const params = new URLSearchParams(window.location.search || "");
      const origin = String(params.get("origin") || "").toLowerCase();
      if (ORIGIN_FILTERS[origin]) originFilter = origin;
      const status = params.get("status");
      if (status == null) return;
      const select = document.getElementById("filterStatus");
      if (!select) return;
      const allowed = new Set(Array.from(select.options).map((o) => o.value));
      if (allowed.has(status)) {
        select.value = status;
      }
    } catch {
      /* ignore */
    }
  }

  function readDeepLinkFromUrl() {
    try {
      const params = new URLSearchParams(window.location.search || "");
      const reviewIdRaw = params.get("id") || params.get("review_id");
      const updateIdRaw = params.get("update_id");
      const reviewId = reviewIdRaw ? parseInt(reviewIdRaw, 10) : null;
      const updateId = updateIdRaw ? parseInt(updateIdRaw, 10) : null;
      return {
        reviewId: Number.isInteger(reviewId) && reviewId > 0 ? reviewId : null,
        updateId: Number.isInteger(updateId) && updateId > 0 ? updateId : null
      };
    } catch {
      return { reviewId: null, updateId: null };
    }
  }

  async function openFocusedReviewFromUrl() {
    const deep = readDeepLinkFromUrl();
    focusedUpdateId = deep.updateId;
    const listMessage = document.getElementById("rrqListMessage");
    const detailMessage = document.getElementById("rrqDetailMessage");

    if (deep.reviewId) {
      await loadDetail(deep.reviewId, { syncUrl: false });
      syncReviewUrl(deep.reviewId, {
        replace: true,
        updateId: deep.updateId || undefined
      });
      setMessage(
        detailMessage,
        `Opened review ID: ${deep.reviewId}${deep.updateId ? ` for update ID: ${deep.updateId}` : ""}.`,
        "success"
      );
      return;
    }

    if (!deep.updateId) return;

    // Opening the link only reads; a review item is created only by the Create review button.
    const lookup = await apiRequest(`${API_BASE}/by-update/${encodeURIComponent(deep.updateId)}`);
    if (lookup.ok && lookup.body && lookup.body.success === true && lookup.body.data) {
      showFocusedReview(lookup.body.data, deep.updateId, false);
      return;
    }
    if (lookup.status === 404) {
      showCreateFromUpdate(deep.updateId);
      return;
    }
    setMessage(
      listMessage,
      (lookup.body && lookup.body.message) || `Could not open review for update ID: ${deep.updateId}.`,
      "error"
    );
  }

  function showCreateFromUpdate(updateId) {
    const panel = document.getElementById("rrqCreateFromUpdate");
    const text = document.getElementById("rrqCreateFromUpdateText");
    const button = document.getElementById("rrqCreateFromUpdateBtn");
    if (!panel || !text || !button) return;
    text.textContent = `Monitoring update ID: ${updateId} has no review item yet. Nothing was created by opening this link.`;
    button.dataset.updateId = String(updateId);
    button.disabled = false;
    panel.hidden = false;
  }

  async function createReviewFromUpdate() {
    const panel = document.getElementById("rrqCreateFromUpdate");
    const button = document.getElementById("rrqCreateFromUpdateBtn");
    const listMessage = document.getElementById("rrqListMessage");
    const updateId = button ? parseInt(button.dataset.updateId || "", 10) : NaN;
    if (!Number.isInteger(updateId) || updateId <= 0) return;
    button.disabled = true;
    const ensure = await apiRequest(`${API_BASE}/ensure-from-update`, {
      method: "POST",
      body: JSON.stringify({ update_id: updateId, create: true })
    });
    if (!ensure.ok || !ensure.body || ensure.body.success !== true) {
      button.disabled = false;
      setMessage(
        listMessage,
        (ensure.body && ensure.body.message) || `Could not create a review for update ID: ${updateId}.`,
        "error"
      );
      return;
    }
    if (panel) panel.hidden = true;
    showFocusedReview(ensure.body.data, updateId, Boolean(ensure.body.created));
    await loadList().catch(() => {});
  }

  function showFocusedReview(item, updateId, created) {
    const detailMessage = document.getElementById("rrqDetailMessage");
    renderDetail(item);
    if (item && item.id) {
      syncReviewUrl(item.id, {
        replace: true,
        updateId: updateId || undefined
      });
    }
    setMessage(
      detailMessage,
      created
        ? `Created review for Monitoring update ID: ${updateId}. Decide matching / next action below.`
        : `Opened existing review for Monitoring update ID: ${updateId}.`,
      "success"
    );
    // Prefer the focused item's real status over a stale URL status filter
    // so the list stays aligned with the opened review row.
    if (item && item.status) {
      const select = document.getElementById("filterStatus");
      if (select) {
        select.value = String(item.status);
        syncStatusChips();
      }
    }
  }

  function actionOutcomeMessage(action, item) {
    const wf = (item && item.workflow) || {};
    const status = item && item.status ? String(item.status) : action;
    const draftId = liveDraftId(item);
    const draftHint = draftId ? ` Open /generator?draftId=${draftId}` : "";
    if (action === "approve") {
      return `Approved (decision only — not published). Status: ${status}. Next: Combined Preview → Manual Publish.${draftHint}`;
    }
    if (action === "reject") {
      return `Rejected. Status: ${status}. Will not draft/publish from this item.`;
    }
    if (action === "under-review") {
      return `Marked Under Review — state preserved, no publish, no duplicate recruitment. Resume later from Under Review filter.`;
    }
    if (action === "freeze") {
      return `Frozen — hold without publishing or creating a page. Unfreeze restores Under Review (not Approve).`;
    }
    if (action === "unfreeze") {
      return `Unfrozen → Under Review. Continue Edit Draft → Approve → Manual Publish (Unfreeze ≠ Approve).`;
    }
    return `Updated: ${action}. Status: ${status}. ${wf.nextAction || ""}`;
  }

  function nextStepMessage(action, item) {
    const name = recruitmentLabel(item);
    const draftId = liveDraftId(item);
    const draftHint = draftId
      ? ` Open exact draft: /generator?draftId=${draftId}`
      : " Open Generator when a draft is ready.";
    const messages = {
      attach: `Attached to ${name}. This update is part of that recruitment lifecycle. Next: Edit Draft → Combined Preview → Approve → Manual Publish (same permanent page).${draftHint}`,
      create_parent: `Parent Recruitment created${item && item.recruitment_id ? ` (Recruitment ID: ${item.recruitment_id})` : ""}. Next: Edit Draft → Preview → Approve → Manual Publish (new canonical page once).${draftHint}`,
      standalone:
        "Left standalone — no Recruitment was created or attached. Content remains available. Next: Create Parent or Attach later, or Reject if not needed.",
      reject: "Rejected — will not proceed to publication. No Recruitment or page change from this item."
    };
    return messages[action] || `Resolved: ${action}`;
  }

  async function runAction(action) {
    if (!selectedId) return;
    const detailMessage = document.getElementById("rrqDetailMessage");
    setMessage(detailMessage, "");

    const notes = document.getElementById("rrqNotes")?.value ?? "";
    if (action === "reject" && !String(notes).trim()) {
      setMessage(detailMessage, "Reject requires a reason in Notes.", "error");
      document.getElementById("rrqNotes")?.focus();
      return;
    }

    const path =
      action === "under-review"
        ? `${API_BASE}/${selectedId}/under-review`
        : `${API_BASE}/${selectedId}/${action}`;

    const result = await apiRequest(path, {
      method: "POST",
      body: JSON.stringify({ notes })
    });

    if (!result.ok || !result.body || result.body.success !== true) {
      setMessage(
        detailMessage,
        (result.body && result.body.message) || `Could not ${action}.`,
        "error"
      );
      return;
    }

    renderDetail(result.body.data);
    setMessage(detailMessage, actionOutcomeMessage(action, result.body.data), "success");
    await loadList();
  }

  /** Extracted facts with page + verbatim evidence (documentIntelligence.reviewEvidence). */
  function renderEvidencePanel(item) {
    const section = document.getElementById("rrqEvidencePanel");
    const body = document.getElementById("rrqEvidenceBody");
    if (!section || !body) return;
    const processor = item && item.processor_output && typeof item.processor_output === "object" ? item.processor_output : null;
    const di = processor && processor.documentIntelligence && typeof processor.documentIntelligence === "object" ? processor.documentIntelligence : null;
    const evidence = di && di.reviewEvidence ? di.reviewEvidence : null;
    const shown = Boolean(window.SSIReviewEvidence && evidence && window.SSIReviewEvidence.render(body, evidence));
    if (!shown) body.replaceChildren();
    section.hidden = !shown;
  }

  /** Template Builder field states + publish gate (template_extraction). */
  function renderTemplatePanel(item) {
    const section = document.getElementById("rrqTemplatePanel");
    const body = document.getElementById("rrqTemplateBody");
    if (!section || !body) return;
    const te = item && item.template_extraction ? item.template_extraction : null;
    const shown = Boolean(window.SSITemplateReview && te && window.SSITemplateReview.render(body, te));
    if (!shown) body.replaceChildren();
    section.hidden = !shown;
  }

  /** Matching & decision panel (admin-review-decision.js); decisions re-render this detail. */
  function renderDecisionPanel(item) {
    const section = document.getElementById("rrqDecisionPanel");
    const body = document.getElementById("rrqDecisionBody");
    if (!section || !body) return;
    const shown = Boolean(
      window.SSIReviewDecision &&
        item &&
        window.SSIReviewDecision.render(body, item, {
          onApplied: (detail) => {
            renderDetail(detail);
            loadList();
          }
        })
    );
    if (!shown) body.replaceChildren();
    section.hidden = !shown;
  }

  function renderDetail(item) {
    selectedItem = item;
    selectedId = item ? item.id : null;
    const panel = document.getElementById("rrqDetailPanel");
    if (!panel) return;

    if (!item) {
      panel.hidden = true;
      syncListDetailChrome(false);
      syncManualPublishLink(null);
      syncActionAvailability(null);
      renderWorkflowGuidance(null);
      renderContextPanel(null);
      renderEvidencePanel(null);
      renderTemplatePanel(null);
      renderDecisionPanel(null);
      return;
    }

    panel.hidden = false;
    syncListDetailChrome(true);
    const matchResult = item.match_result || {};
    const assist = item.assist || null;
    const meta = document.getElementById("rrqDetailMeta");
    if (meta) {
      const updateId = resolveUpdateId(item);
      const draftGoneText = draftUnavailableText(item);
      meta.innerHTML = `
        <span class="rrq-meta-id"><span class="rrq-meta-label">Review Center item</span> <strong>${escapeHtml(String(item.id ?? "—"))}</strong></span>
        <span class="rrq-meta-id"><span class="rrq-meta-label">Update ID</span> <strong>${escapeHtml(updateId != null ? String(updateId) : "—")}</strong></span>
        <span class="rrq-meta-id"><span class="rrq-meta-label">Origin</span> ${originBadgeHtml(item)}</span>
        ${item.source_run ? `<span class="rrq-meta-id"><span class="rrq-meta-label">Source</span> ${sourceRunHtml(item)}</span>` : ""}
        ${draftGoneText ? `<span class="rrq-meta-id rrq-meta-id--warn">${escapeHtml(draftGoneText)}</span>` : ""}
        <span>Status: <span class="${statusClass(item.status)}">${escapeHtml(statusLabel(item.status))}</span></span>
        <span>Event: <strong>${escapeHtml(eventLabel(item.event_type))}</strong></span>
        <span>Recruitment: <strong>${escapeHtml(recruitmentLabel(item))}</strong></span>
        <span>Confidence: <strong>${escapeHtml(item.confidence || "—")}</strong></span>
        <span>Created: <strong>${escapeHtml(formatDate(item.created_at))}</strong></span>
      `;
    }

    renderDecisionAssist(assist);
    renderComparison(assist);
    renderNeedsMatching(item);
    renderLinkage(item);
    renderHistory(assist, item);
    renderWorkflowGuidance(item);
    renderContextPanel(item);
    renderEvidencePanel(item);
    renderTemplatePanel(item);
    renderDecisionPanel(item);
    syncManualPublishLink(item);
    syncActionAvailability(item);
    // Restore attach pick after sync; do not wipe YES-branch selection on refresh.
    if (resolveUiPhase(item) === "attach") {
      const pick = readStoredRecruitmentPick(item.id);
      if (pick) setAttachSelection(pick.id, pick.title, { persist: false });
    } else if (itemNeedsMatchingDecision(item) && matchingBranch !== "yes") {
      setAttachSelection("", "", { persist: false });
    }

    const notesEl = document.getElementById("rrqNotes");
    if (notesEl) notesEl.value = item.notes || "";

    const fields = {
      title: item.title,
      event_type: item.event_type,
      confidence: item.confidence,
      matchedSignals: matchResult.matchedSignals,
      conflictingSignals: matchResult.conflictingSignals,
      source_url: item.source_url,
      match_result: item.match_result,
      raw_notice: item.raw_notice,
      normalized_notice: item.normalized_notice,
      processor_output: item.processor_output,
      nm_title: item.title,
      nm_status: `${item.event_type || "—"} · ${item.status || "—"} · confidence ${item.confidence || "—"}`,
      nm_content: detectedContentSummary(item)
    };
    Object.keys(fields).forEach((key) => {
      const el = document.querySelector(`[data-field="${key}"]`);
      if (el) el.textContent = prettyJson(fields[key]);
    });
  }

  async function resolveMatching(action, recruitmentId) {
    if (!selectedId) return;
    const detailMessage = document.getElementById("rrqDetailMessage");
    setMessage(detailMessage, "");
    const body = {
      action,
      notes: document.getElementById("rrqNotes")?.value || undefined
    };
    if (recruitmentId) body.recruitment_id = recruitmentId;
    if (selectedItem && selectedItem.event_type) body.event_type = selectedItem.event_type;

    const result = await apiRequest(`${API_BASE}/${selectedId}/resolve-matching`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!result.ok || !result.body || result.body.success !== true) {
      setMessage(
        detailMessage,
        (result.body && result.body.message) || "Could not resolve matching.",
        "error"
      );
      return;
    }
    renderDetail(result.body.data);
    clearMatchIntentArtifacts(result.body.data && result.body.data.id);
    if (selectedItem) syncActionAvailability(selectedItem);
    setMessage(detailMessage, nextStepMessage(action, result.body.data), "success");
    await loadList();
  }

  async function loadList() {
    const listMessage = document.getElementById("rrqListMessage");
    setMessage(listMessage, "");

    const result = await apiRequest(`${API_BASE}?${buildListQuery(currentPage)}`);
    if (!result.ok || !result.body || result.body.success !== true) {
      const tbody = document.getElementById("rrqTableBody");
      if (tbody) {
        tbody.innerHTML = `<tr><td colspan="9" class="rrq-empty">Could not load review items.</td></tr>`;
      }
      setMessage(
        listMessage,
        (result.body && result.body.message) || "Could not load review items.",
        "error"
      );
      totalItems = 0;
      updatePagination();
      return;
    }

    const items = Array.isArray(result.body.data) ? result.body.data : [];
    totalItems = result.body.pagination?.total ?? items.length;
    renderRows(items);
    updatePagination();

    if (selectedId) {
      const stillPresent = items.some((item) => item.id === selectedId);
      if (!stillPresent) {
        // Keep detail open; selection row simply won't highlight on this page.
      }
    }
  }

  async function loadDetail(id, { syncUrl } = {}) {
    const detailMessage = document.getElementById("rrqDetailMessage");
    setMessage(detailMessage, "");
    const result = await apiRequest(`${API_BASE}/${id}`);
    if (!result.ok || !result.body || result.body.success !== true) {
      setMessage(
        detailMessage,
        (result.body && result.body.message) || "Could not load review item.",
        "error"
      );
      return;
    }
    renderDetail(result.body.data);
    if (syncUrl !== false) {
      const updateId = resolveUpdateId(result.body.data);
      syncReviewUrl(result.body.data.id, {
        replace: false,
        updateId: updateId || focusedUpdateId || undefined
      });
    }
    await loadList();
  }

  async function saveNotes() {
    if (!selectedId) return;
    const detailMessage = document.getElementById("rrqDetailMessage");
    setMessage(detailMessage, "");
    const notes = document.getElementById("rrqNotes")?.value ?? "";

    const result = await apiRequest(`${API_BASE}/${selectedId}/notes`, {
      method: "PATCH",
      body: JSON.stringify({ notes })
    });

    if (!result.ok || !result.body || result.body.success !== true) {
      setMessage(
        detailMessage,
        (result.body && result.body.message) || "Could not update notes.",
        "error"
      );
      return;
    }

    renderDetail(result.body.data);
    setMessage(detailMessage, "Notes updated", "success");
    await loadList();
  }

  document.getElementById("rrqFilters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    currentPage = 1;
    syncStatusChips();
    await loadList();
  });

  document.getElementById("resetFiltersBtn")?.addEventListener("click", async () => {
    document.getElementById("filterSearch").value = "";
    document.getElementById("filterStatus").value = "";
    document.getElementById("filterEventType").value = "";
    document.getElementById("filterRecruitmentId").value = "";
    focusedUpdateId = null;
    originFilter = "";
    currentPage = 1;
    syncStatusChips();
    await loadList();
  });

  document.getElementById("rrqOriginChips")?.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-rrq-origin]");
    if (!btn) return;
    const origin = btn.getAttribute("data-rrq-origin") || "";
    originFilter = ORIGIN_FILTERS[origin] ? origin : "";
    currentPage = 1;
    syncStatusChips();
    await loadList();
  });

  document.getElementById("filterStatus")?.addEventListener("change", () => {
    syncStatusChips();
  });

  document.getElementById("rrqStatusChips")?.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-rrq-status]");
    if (!btn) return;
    const status = btn.getAttribute("data-rrq-status") || "";
    const select = document.getElementById("filterStatus");
    if (select) select.value = status;
    currentPage = 1;
    syncStatusChips();
    await loadList();
  });

  document.getElementById("rrqPrevPage")?.addEventListener("click", async () => {
    if (currentPage <= 1) return;
    currentPage -= 1;
    await loadList();
  });

  document.getElementById("rrqNextPage")?.addEventListener("click", async () => {
    const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE) || 1);
    if (currentPage >= totalPages) return;
    currentPage += 1;
    await loadList();
  });

  document.getElementById("rrqTableBody")?.addEventListener("click", async (event) => {
    const row = event.target.closest("tr[data-id]");
    if (!row) return;
    if (event.target.closest("a")) return;
    const id = parseInt(row.getAttribute("data-id"), 10);
    if (!Number.isInteger(id) || id <= 0) return;
    await loadDetail(id);
  });

  document.getElementById("rrqDecisionTree")?.addEventListener("click", async (event) => {
    const branchBtn = event.target.closest("[data-rrq-branch]");
    if (branchBtn) {
      const intent = branchBtn.getAttribute("data-rrq-branch") === "yes" ? "yes" : "no";
      persistMatchIntent(selectedId, intent);
      if (selectedItem) syncActionAvailability(selectedItem);
      return;
    }

    if (event.target.closest("[data-rrq-branch-reset]")) {
      persistMatchIntent(selectedId, null);
      setAttachSelection("", "");
      if (selectedItem) syncActionAvailability(selectedItem);
      return;
    }

    const actionBtn = event.target.closest("[data-action]");
    if (actionBtn && !actionBtn.disabled) {
      await runAction(actionBtn.getAttribute("data-action"));
      return;
    }

    const matchBtn = event.target.closest("[data-match-action]");
    if (!matchBtn || matchBtn.disabled) return;
    const action = matchBtn.getAttribute("data-match-action");
    let recruitmentId = document.getElementById("rrqAttachRecruitmentId")?.value || "";
    if (action === "attach" && !recruitmentId) {
      setMessage(
        document.getElementById("rrqDetailMessage"),
        "Select an existing Recruitment (Use a candidate or search by name).",
        "error"
      );
      return;
    }
    if (action === "reject") {
      const notes = document.getElementById("rrqNotes")?.value || "";
      if (!String(notes).trim()) {
        setMessage(
          document.getElementById("rrqDetailMessage"),
          "Reject requires a reason in Notes.",
          "error"
        );
        document.getElementById("rrqNotes")?.focus();
        return;
      }
    }
    await resolveMatching(action, recruitmentId || undefined);
  });

  document.getElementById("rrqCloseDetail")?.addEventListener("click", () => {
    closeReviewDetail({ replaceUrl: true });
  });

  window.addEventListener("popstate", async () => {
    const deep = readDeepLinkFromUrl();
    if (deep.reviewId) {
      if (!selectedId || String(selectedId) !== String(deep.reviewId)) {
        await loadDetail(deep.reviewId, { syncUrl: false });
      } else if (selectedItem) {
        restoreMatchIntentForItem(selectedItem);
        syncActionAvailability(selectedItem);
      }
      return;
    }
    if (selectedItem || selectedId) {
      selectedId = null;
      selectedItem = null;
      renderDetail(null);
      await loadList();
      return;
    }
  });

  document.getElementById("rrqCandidateBody")?.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-pick-recruitment]");
    if (!btn) return;
    setAttachSelection(
      btn.getAttribute("data-pick-recruitment") || "",
      btn.getAttribute("data-pick-title") || ""
    );
  });

  let attachSearchTimer = null;
  async function searchRecruitmentsForAttach(query) {
    const suggestions = document.getElementById("rrqAttachSuggestions");
    if (!suggestions) return;
    const q = String(query || "").trim();
    if (q.length < 2) {
      suggestions.hidden = true;
      suggestions.innerHTML = "";
      return;
    }
    const result = await apiRequest(
      `/api/admin/recruitments?search=${encodeURIComponent(q)}&limit=8`
    );
    const rows =
      result.ok && result.body && result.body.success === true && Array.isArray(result.body.data)
        ? result.body.data
        : [];
    if (!rows.length) {
      suggestions.innerHTML = `<div class="rrq-attach-empty">No matching recruitments</div>`;
      suggestions.hidden = false;
      return;
    }
    suggestions.innerHTML = rows
      .map((row) => {
        const title = row.title || `Recruitment ID: ${row.id}`;
        return `<button type="button" class="rrq-attach-option" data-pick-recruitment="${escapeHtml(
          row.id
        )}" data-pick-title="${escapeHtml(title)}">${escapeHtml(title)}</button>`;
      })
      .join("");
    suggestions.hidden = false;
  }

  document.getElementById("rrqAttachRecruitmentSearch")?.addEventListener("input", (event) => {
    const value = event.target.value;
    if (attachSearchTimer) clearTimeout(attachSearchTimer);
    attachSearchTimer = setTimeout(() => searchRecruitmentsForAttach(value), 250);
  });

  document.getElementById("rrqAttachSuggestions")?.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-pick-recruitment]");
    if (!btn) return;
    setAttachSelection(
      btn.getAttribute("data-pick-recruitment") || "",
      btn.getAttribute("data-pick-title") || ""
    );
  });

  document.getElementById("rrqSaveNotes")?.addEventListener("click", saveNotes);
  document.getElementById("rrqCreateFromUpdateBtn")?.addEventListener("click", createReviewFromUpdate);

  applyStatusFromUrl();
  syncStatusChips();
  syncListDetailChrome(false);
  (async function initReviewCenter() {
    await openFocusedReviewFromUrl();
    await loadList();
  })();
})();
