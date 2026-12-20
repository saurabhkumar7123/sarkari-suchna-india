(function () {
  "use strict";

  const API_BASE = "/api/admin/recruitment-review-queue";
  const PAGE_SIZE = 20;

  let currentPage = 1;
  let totalItems = 0;
  let selectedId = null;
  let selectedItem = null;
  let focusedUpdateId = null;
  let syncingUrl = false;
  /** In-progress YES/NO while status is still needs_matching — restored from URL/sessionStorage. */
  let matchingBranch = null;
  let matchingBranchForId = null;
  /** UI-only unlock. The saved decision stays in force until Save Decision succeeds. */
  let geminiEditMode = false;
  let geminiPendingChoice = "";
  let geminiEditorForId = null;
  let latestSourceDocs = [];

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

  /** Recruitment this review is about, else the recruitment bound on the live draft. */
  function recruitmentIdOf(item) {
    const linked = item && item.linked_draft;
    const raw = (item && item.recruitment_id) || (linked && linked.recruitmentId);
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? String(n) : null;
  }

  /**
   * Open this review's live draft in the Generator.
   * preview: editor + full Combined Preview. review: Draft Review of that draft.
   * publish (default): the same draft, never the saved-draft list.
   */
  function generatorTargetHref(item, intent, draftIdOverride) {
    const draftId = draftIdOverride || liveDraftId(item);
    if (!draftId) return null;
    const params = new URLSearchParams();
    params.set("draftId", String(draftId));
    const recruitmentId = recruitmentIdOf(item);
    if (recruitmentId) params.set("recruitmentId", recruitmentId);
    const reviewRaw = Number(item && item.id);
    if (Number.isInteger(reviewRaw) && reviewRaw > 0) params.set("reviewId", String(reviewRaw));
    if (intent === "preview") params.set("preview", "combined");
    if (intent === "review") params.set("review", "draft");
    return `/generator?${params.toString()}`;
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
    return `Template Builder Run #${id} — retired${note}`;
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
          : `<a class="header-action-btn" href="/admin/published-pages?view=trash">Open Trash (restore page)</a>`
      );
    }
    if (pub.draftId) {
      const historyHref = generatorTargetHref(item, "publish") || generatorTargetHref(item, "publish", pub.draftId);
      actions.push(
        `<a class="header-action-btn header-action-btn--ghost" href="${escapeHtml(historyHref)}">View published draft (history)</a>`
      );
    }
    if (pageLive) {
      actions.push(
        rid
          ? `<a class="header-action-btn header-action-btn--ghost" href="/admin/recruitments?recruitment_id=${encodeURIComponent(rid)}#canonicalPageLifecycle">Canonical page (Recruitment Details)</a>`
          : `<a class="header-action-btn header-action-btn--ghost" href="/admin/published-pages${
              pub.slug ? `?q=${encodeURIComponent(pub.slug)}` : ""
            }">Published Pages</a>`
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

    const previewHref = generatorTargetHref(item, "preview");
    const publishHref = generatorTargetHref(item, "publish");

    function applyEditLink(el) {
      if (!el) return;
      if (previewHref && !published && status !== "rejected" && status !== "frozen") {
        el.hidden = false;
        el.href = previewHref;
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

    if (publishHref) {
      link.href = publishHref;
      link.textContent =
        status === "approved" ? "Manual Publish (required)" : "Manual Publish (Generator)";
      return;
    }
    link.hidden = true;
    link.removeAttribute("href");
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

    const processor = item.processor_output && typeof item.processor_output === "object" ? item.processor_output : {};
    if (processor.documentIntelligence || processor.reviewContentProposal) {
      [
        "rrqStepRelation",
        "rrqStepAttach",
        "rrqStepAlternate",
        "rrqStepReview",
        "rrqStepFrozen",
        "rrqStepPublish",
        "rrqStepTerminal"
      ].forEach((id) => setStepVisibility(id, false));
      setStepVisibility("rrqStepDraftCreate", false);
      const decided = !itemNeedsMatchingDecision(item);
      setStepVisibility("rrqStepTerminal", decided);
      if (decided) fillDecisionTerminal(item);
      if (tree) tree.hidden = !decided;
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
    setStepVisibility("rrqStepDraftCreate", false);

    const hold = document.getElementById("rrqRelationHold");

    if (phase === "frozen") {
      setStepVisibility("rrqStepFrozen", true);
      syncPipelineHighlight("update");
      return;
    }

    if (phase === "rejected") {
      setStepVisibility("rrqStepTerminal", true);
      syncPipelineHighlight("update");
      fillDecisionTerminal(item);
      return;
    }

    setPublishStepCopy(phase === "published");

    if (phase === "published") {
      setStepVisibility("rrqStepTerminal", true);
      syncPipelineHighlight("recruitment");
      fillDecisionTerminal(item);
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

    setStepVisibility("rrqStepTerminal", true);
    syncPipelineHighlight("recruitment");
    fillDecisionTerminal(item);
  }

  /** After a recruitment is linked, Gemini API YES/NO is a separate choice. It does not create a draft. */
  function fillDecisionTerminal(item) {
    const title = document.getElementById("rrqTerminalTitle");
    const note = document.getElementById("rrqTerminalNote");
    if (!title || !note) return;
    note.replaceChildren();
    const status = String((item && item.status) || "").toLowerCase();
    const rid = recruitmentIdOf(item);
    if (status === "rejected") {
      title.textContent = "Rejected";
      note.textContent = "This review is rejected and finished.";
      return;
    }
    if (isItemPublished(item)) {
      title.textContent = "Published";
      note.textContent = "Manual Publish already completed. This review is finished. Auto-Publish stays off.";
      return;
    }
    if (!rid) {
      const decision = String((item && item.decision) || "").toLowerCase();
      if (decision === "no_material_change") {
        title.textContent = "No Material Change";
        note.textContent = "Decision saved. No Recruitment or Draft was created. This review is finished.";
        return;
      }
      if (decision === "new_required" || status === "new_recruitment_required") {
        title.textContent = "New Recruitment Required";
        note.textContent = "Decision saved. No Recruitment or Draft was created. This review is finished.";
        return;
      }
      title.textContent = "Under review";
      note.textContent = "Decision saved. This review is finished. No draft is created from this page.";
      return;
    }
    title.textContent = "Recruitment linked";
    const link = document.createElement("a");
    link.href = `/admin/recruitments?recruitment_id=${encodeURIComponent(rid)}#recruitmentUpdatesPanel`;
    link.textContent = "Recruitment Detail → Add Stage";
    note.append(
      document.createTextNode("This update is linked. Choose Gemini API Draft YES or NO below. Neither choice rejects or deletes it, and neither choice creates a draft. Auto-Publish stays off. Manual processing continues at "),
      link,
      document.createTextNode(".")
    );
  }

  function asProcessor(value) {
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        return null;
      }
    }
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  }

  function historyList(processor) {
    if (!processor) return [];
    let stored = processor.geminiApiDecisionHistory;
    if (typeof stored === "string") {
      try {
        stored = JSON.parse(stored);
      } catch {
        stored = [];
      }
    }
    return Array.isArray(stored) ? stored.filter((row) => row && (row.decision === "yes" || row.decision === "no")) : [];
  }

  function processorOf(item) {
    const direct = asProcessor(item && item.processor_output);
    const nested = asProcessor(item && item.payload && item.payload.processor_output);
    const primary = direct || nested || {};
    if (direct && nested && historyList(nested).length > historyList(direct).length) {
      return { ...primary, geminiApiDecisionHistory: historyList(nested) };
    }
    return primary;
  }

  function geminiDecisionOf(item) {
    const decision = processorOf(item).geminiApiDecision;
    return decision === "yes" || decision === "no" ? decision : "";
  }

  function geminiDecisionLabel(decision) {
    if (decision === "yes") return "YES — Allow Gemini API Draft";
    if (decision === "no") return "NO — Do not allow Gemini API Draft";
    return "Not saved";
  }

  function syncGeminiEditor(item) {
    const id = item && item.id != null ? String(item.id) : "";
    if (geminiEditorForId !== id) {
      geminiEditorForId = id;
      geminiEditMode = false;
      geminiPendingChoice = "";
    }
  }

  function firstDisplay(...values) {
    for (const value of values) {
      if (value == null) continue;
      const text = String(value).trim();
      if (text) return text;
    }
    return "";
  }

  function noticeFields(item) {
    const raw = item && item.raw_notice && typeof item.raw_notice === "object" ? item.raw_notice : {};
    const notice = raw.notice && typeof raw.notice === "object" ? raw.notice : raw;
    const processor = processorOf(item);
    return {
      organization: firstDisplay(notice.organization, notice.department, notice.board, processor.organization),
      exam: firstDisplay(notice.exam_name, notice.examName, processor.exam_name, processor.examName),
      post: firstDisplay(notice.post_name, notice.postName, processor.post_name, processor.postName)
    };
  }

  function linkingStatusOf(item) {
    if (recruitmentLinkageVisible(item)) return { key: "linked", label: "Linked" };
    if (itemNeedsMatchingDecision(item) || String(item && item.status || "").toLowerCase() === "needs_matching") {
      return { key: "needs", label: "Needs linking" };
    }
    return { key: "open", label: statusLabel(item && item.status) };
  }

  function factRow(label, valueHtml) {
    return `<div><dt>${escapeHtml(label)}</dt><dd>${valueHtml}</dd></div>`;
  }

  function renderLinkingSummary(item) {
    const facts = document.getElementById("rrqLinkingFacts");
    const actions = document.getElementById("rrqLinkingActions");
    if (!facts) return;
    if (!item) {
      facts.innerHTML = "";
      if (actions) actions.hidden = true;
      return;
    }
    const fields = noticeFields(item);
    const identity = [fields.organization, fields.exam, fields.post].filter(Boolean).join(" · ");
    const status = linkingStatusOf(item);
    const linked = recruitmentLinkageVisible(item);
    const needsChoice = itemNeedsMatchingDecision(item);
    const sourceUrl = firstDisplay(item.source_url, item.raw_notice && item.raw_notice.link);
    facts.innerHTML = [
      factRow("Incoming Update", escapeHtml(item.title || `Update ID: ${item.update_id || "—"}`)),
      factRow("Update Type", escapeHtml(eventLabel(item.event_type))),
      identity ? factRow("Organization / Exam / Post", escapeHtml(identity)) : "",
      factRow("Current linked Recruitment", escapeHtml(linked ? recruitmentLabel(item) : "Not linked yet")),
      factRow("Recruitment Linking Status", `<span class="rrq-status-badge is-${status.key}">${escapeHtml(status.label)}</span>`)
    ].join("");
    if (sourceUrl) {
      const technical = document.createElement("details");
      technical.className = "rrq-tech";
      const summary = document.createElement("summary");
      summary.textContent = "Technical details";
      const url = document.createElement("p");
      url.textContent = sourceUrl;
      technical.append(summary, url);
      facts.appendChild(technical);
    }
    if (actions) actions.hidden = !needsChoice;
  }

  function selectedSourceDocument(docs) {
    return Array.isArray(docs) && docs.length ? docs[docs.length - 1] : null;
  }

  function renderSourceCard(docs, loadError) {
    const list = document.getElementById("rrqSourceList");
    if (!list) return;
    list.replaceChildren();
    const selected = selectedSourceDocument(docs);
    if (!selected) {
      const empty = document.createElement("p");
      empty.className = "rrq-assist-note";
      empty.textContent = loadError || "No source document stored yet. Upload one PDF or image to keep the original file private.";
      list.appendChild(empty);
      return;
    }
    const card = document.createElement("div");
    card.className = "rrq-source-card";
    const title = document.createElement("strong");
    title.textContent = "Selected Source Document";
    const file = document.createElement("div");
    file.textContent = selected.originalFilename || "File name unavailable";
    const meta = document.createElement("div");
    meta.className = "rrq-source-meta";
    const stage = document.createElement("span");
    stage.className = "rrq-status-badge is-open";
    stage.textContent = selected.stage ? eventLabel(selected.stage) : "Stage unset";
    const fileStatus = document.createElement("span");
    fileStatus.className = "rrq-status-badge is-open";
    const rawStatus = selected.processingStatus || "stored";
    fileStatus.textContent = rawStatus.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
    const availability = document.createElement("span");
    const available = Boolean(selected.viewUrl || selected.downloadUrl);
    availability.className = `rrq-status-badge ${available ? "is-available" : "is-missing"}`;
    availability.textContent = available ? "File available" : "File unavailable";
    meta.append(stage, fileStatus, availability);
    const actions = document.createElement("div");
    actions.className = "rrq-actions";
    if (selected.viewUrl) {
      const view = document.createElement("a");
      view.className = "header-action-btn header-action-btn--ghost";
      view.href = selected.viewUrl;
      view.target = "_blank";
      view.rel = "noopener noreferrer";
      view.textContent = "View";
      actions.appendChild(view);
    }
    if (selected.downloadUrl) {
      const download = document.createElement("a");
      download.className = "header-action-btn header-action-btn--ghost";
      download.href = selected.downloadUrl;
      download.textContent = "Download";
      actions.appendChild(download);
    }
    card.append(title, file, meta, actions);
    list.appendChild(card);
    const earlier = docs.slice(0, -1);
    if (earlier.length) {
      const details = document.createElement("details");
      details.className = "rrq-tech";
      const summary = document.createElement("summary");
      summary.textContent = `Earlier files for this update (${earlier.length})`;
      details.appendChild(summary);
      earlier.forEach((doc) => {
        const row = document.createElement("p");
        row.textContent = `${doc.originalFilename || "File"} · ${doc.stage || "stage unset"} · ${doc.processingStatus || "stored"}`;
        details.appendChild(row);
      });
      list.appendChild(details);
    }
  }

  function decisionHistoryRows(item) {
    const processor = processorOf(item);
    const stored = Array.isArray(processor.geminiApiDecisionHistory) ? processor.geminiApiDecisionHistory : [];
    return stored.filter((row) => row && (row.decision === "yes" || row.decision === "no"));
  }

  function renderGeminiHistory(item) {
    const host = document.getElementById("rrqGeminiHistory");
    if (!host) return;
    host.replaceChildren();
    const rows = decisionHistoryRows(item);
    if (!rows.length) {
      const empty = document.createElement("p");
      empty.className = "rrq-assist-note";
      empty.textContent = geminiDecisionOf(item)
        ? "This saved decision has no earlier change recorded."
        : "No decision has been saved yet.";
      host.appendChild(empty);
      return;
    }
    const list = document.createElement("ol");
    list.className = "rrq-history-list";
    rows.forEach((row) => {
      const li = document.createElement("li");
      const previous = row.previous === "yes" || row.previous === "no" ? row.previous.toUpperCase() : "unset";
      const who = row.by ? ` · ${row.by}` : "";
      const when = row.at ? ` · ${formatDate(row.at)}` : "";
      li.textContent = `${previous} → ${String(row.decision).toUpperCase()}${when}${who}`;
      list.appendChild(li);
    });
    host.appendChild(list);
  }

  function renderGeminiPermission(item, docs) {
    const saved = geminiDecisionOf(item);
    const locked = saved === "yes" || saved === "no";
    const editing = !locked || geminiEditMode;
    const badge = document.getElementById("rrqGeminiLockBadge");
    const lockedBox = document.getElementById("rrqGeminiLocked");
    const choices = document.getElementById("rrqGeminiChoices");
    const save = document.getElementById("rrqGeminiSave");
    const cancel = document.getElementById("rrqGeminiCancel");
    const unlock = document.getElementById("rrqGeminiUnlock");
    const note = document.getElementById("rrqGeminiDecisionNote");
    const next = document.getElementById("rrqGeminiNext");
    const yes = document.getElementById("rrqGeminiYes");
    const no = document.getElementById("rrqGeminiNo");
    if (badge) badge.hidden = !locked || editing;
    if (unlock) unlock.hidden = !locked || editing;
    if (cancel) cancel.hidden = !editing || !locked;
    if (choices) choices.hidden = !editing;
    if (save) {
      save.hidden = !editing;
      save.disabled = geminiPendingChoice !== "yes" && geminiPendingChoice !== "no";
    }
    if (yes) yes.setAttribute("aria-pressed", geminiPendingChoice === "yes" ? "true" : "false");
    if (no) no.setAttribute("aria-pressed", geminiPendingChoice === "no" ? "true" : "false");
    if (yes) yes.classList.toggle("is-selected", geminiPendingChoice === "yes");
    if (no) no.classList.toggle("is-selected", geminiPendingChoice === "no");
    if (lockedBox) {
      lockedBox.hidden = !locked;
      lockedBox.replaceChildren();
      if (locked) {
        const summary = document.createElement("div");
        summary.className = "rrq-locked-summary";
        const current = document.createElement("p");
        current.append(document.createTextNode("Current Decision: "), document.createTextNode(saved.toUpperCase()));
        const status = document.createElement("p");
        status.textContent = editing ? "Status: Locked until a new decision is saved" : "Status: Locked";
        const meaning = document.createElement("p");
        meaning.textContent = saved === "yes"
          ? "Allow Gemini API Draft. The API still waits for a confirmed file, the global API switch, and an API key."
          : "Do not allow Gemini API Draft. Gemini App/Web and manual Generator entry stay available.";
        summary.append(current, status, meaning);
        lockedBox.appendChild(summary);
      }
    }
    if (note) {
      note.textContent = editing && locked
        ? "The saved decision stays in effect until you choose YES or NO and press Save Decision. Cancel keeps the locked decision."
        : editing
          ? "Choose YES or NO, then press Save Decision. Nothing is sent or drafted until you continue separately. Auto-Publish stays off."
          : "";
    }
    if (!next) return;
    next.replaceChildren();
    const doc = selectedSourceDocument(docs);
    if (!editing && saved === "yes" && doc) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "header-action-btn";
      button.textContent = "Process source document with Gemini API and open Generator";
      button.addEventListener("click", () => processReviewSource(item, doc));
      next.appendChild(button);
    }
  }

  async function renderSourceDecision(item) {
    const workspace = document.getElementById("rrqReviewWorkspace");
    if (!item || !item.id) {
      if (workspace) workspace.hidden = true;
      return;
    }
    if (workspace) workspace.hidden = false;
    syncGeminiEditor(item);
    renderLinkingSummary(item);
    const list = document.getElementById("rrqSourceList");
    if (list) list.textContent = "Loading source documents…";
    const result = await apiRequest(`${API_BASE}/${encodeURIComponent(item.id)}/source-documents`);
    const docs = result.ok && result.body && Array.isArray(result.body.data) ? result.body.data : [];
    latestSourceDocs = docs;
    renderSourceCard(docs, result.ok ? "" : ((result.body && result.body.message) || "Source documents could not be loaded."));
    renderGeminiPermission(item, docs);
    renderGeminiHistory(item);
  }

  function selectGeminiChoice(decision) {
    if (decision !== "yes" && decision !== "no") return;
    const saved = geminiDecisionOf(selectedItem);
    const locked = saved === "yes" || saved === "no";
    if (locked && !geminiEditMode) return;
    geminiPendingChoice = decision;
    renderGeminiPermission(selectedItem, latestSourceDocs);
  }

  async function saveGeminiDecision() {
    if (!selectedId) return;
    const decision = geminiPendingChoice === "yes" || geminiPendingChoice === "no" ? geminiPendingChoice : "";
    const detailMessage = document.getElementById("rrqDetailMessage");
    if (!decision) {
      setMessage(detailMessage, "Choose YES or NO before saving. Nothing was changed.", "error");
      return;
    }
    const saved = geminiDecisionOf(selectedItem);
    const result = await apiRequest(`${API_BASE}/${encodeURIComponent(selectedId)}/gemini-api-decision`, {
      method: "POST",
      body: JSON.stringify({ decision, confirmChange: saved === "yes" || saved === "no" })
    });
    if (!result.ok || !result.body || result.body.success !== true) {
      setMessage(detailMessage, (result.body && result.body.message) || "The Gemini API choice was not saved.", "error");
      return;
    }
    geminiEditMode = false;
    geminiPendingChoice = "";
    setMessage(detailMessage, result.body.message || "Gemini API choice saved. No draft was created.", "success");
    await loadDetail(selectedId, { syncUrl: false });
  }

  function unlockGeminiDecision() {
    const saved = geminiDecisionOf(selectedItem);
    if (saved !== "yes" && saved !== "no") return;
    const confirmed = window.confirm("Unlock this Gemini API decision? The saved choice stays in effect until you save a new one. Cancel leaves it locked.");
    if (!confirmed) return;
    geminiEditMode = true;
    geminiPendingChoice = "";
    renderGeminiPermission(selectedItem, latestSourceDocs);
    renderGeminiHistory(selectedItem);
  }

  function cancelGeminiEdit() {
    geminiEditMode = false;
    geminiPendingChoice = "";
    renderGeminiPermission(selectedItem, latestSourceDocs);
  }

  async function uploadReviewSource(event) {
    event.preventDefault();
    if (!selectedId) return;
    const input = document.getElementById("rrqSourceFile");
    const file = input && input.files && input.files[0];
    const detailMessage = document.getElementById("rrqDetailMessage");
    if (!file) {
      setMessage(detailMessage, "Choose one PDF or image. Nothing was stored.", "error");
      return;
    }
    const form = new FormData();
    form.set("file", file);
    if (selectedItem && selectedItem.event_type) form.set("stage", selectedItem.event_type);
    const result = await apiRequest(`${API_BASE}/${encodeURIComponent(selectedId)}/source-documents`, {
      method: "POST",
      body: form
    });
    if (!result.ok || !result.body || result.body.success !== true) {
      setMessage(detailMessage, (result.body && result.body.message) || "The source document was not stored.", "error");
      return;
    }
    if (input) input.value = "";
    setMessage(detailMessage, result.body.message || "Source document stored.", "success");
    if (selectedItem) await renderSourceDecision(selectedItem);
  }

  async function processReviewSource(item, doc) {
    const detailMessage = document.getElementById("rrqDetailMessage");
    const rid = recruitmentIdOf(item);
    if (!rid) {
      setMessage(detailMessage, "Link this update to a recruitment before Gemini API processing. Nothing was sent.", "error");
      return;
    }
    if (!window.confirm("Send this one stored source document to the Gemini API? Nothing is published.")) return;
    setMessage(detailMessage, "Sending the stored source document to the Gemini API…");
    const processed = await apiRequest(`/api/admin/source-documents/${encodeURIComponent(doc.id)}/process`, {
      method: "POST",
      body: JSON.stringify({ confirm: true, recruitment_id: rid })
    });
    if (!processed.ok || !processed.body || processed.body.success !== true) {
      setMessage(detailMessage, (processed.body && processed.body.message) || "Gemini API was not called.", "error");
      return;
    }
    const text = processed.body.data && processed.body.data.text ? processed.body.data.text : "";
    const known = new Set([
      "notification", "short_notification", "correction", "exam_date", "city_intimation", "admit_card",
      "answer_key", "objection", "result", "final_result", "dv", "medical", "joining"
    ]);
    const stage = known.has(item.event_type) ? item.event_type : "notification";
    try {
      sessionStorage.setItem(`ssi-source-stage-text-${rid}`, text);
    } catch {
      /* the draft request still carries the text */
    }
    const started = await apiRequest(`/api/admin/recruitments/${encodeURIComponent(rid)}/update-workspaces`, {
      method: "POST",
      body: JSON.stringify({
        event_type: stage,
        update_text: text,
        source: "review_center",
        source_document_id: doc.id
      })
    });
    if (!started.ok || !started.body || started.body.success !== true) {
      setMessage(
        detailMessage,
        (started.body && started.body.message) || "The Generator draft was not opened. The source document was kept.",
        "error"
      );
      return;
    }
    const href = started.body.data && started.body.data.generatorHref;
    if (href) window.location.href = href;
  }

  function draftCreateEligible(item) {
    if (!item) return false;
    const status = String(item.status || "").toLowerCase();
    if (status === "rejected" || status === "frozen" || status === "needs_matching" || isItemPublished(item)) return false;
    if (!recruitmentIdOf(item) || liveDraftId(item)) return false;
    return true;
  }

  function writeReviewGeminiPrompt(item) {
    const box = document.getElementById("rrqGeminiPrompt");
    const builder = window.GeminiExternalPrompt && window.GeminiExternalPrompt.buildPrompt;
    if (!box || typeof builder !== "function" || !item) return "";
    const recruitmentId = recruitmentIdOf(item);
    const text = builder({
      kind: "pdf",
      fileName: "",
      label: item.title || "",
      recruitmentId: recruitmentId ? String(recruitmentId) : "",
      stage: item.event_type || ""
    });
    box.value = text;
    return text;
  }

  function showDraftMethodForm(method) {
    const choices = document.getElementById("rrqDraftMethodChoices");
    const forms = {
      gemini_app: document.getElementById("rrqDraftGeminiApp"),
      gemini_api: document.getElementById("rrqDraftGeminiApi"),
      direct: document.getElementById("rrqDraftDirect")
    };
    if (choices) choices.hidden = Boolean(method);
    Object.keys(forms).forEach((key) => {
      if (forms[key]) forms[key].hidden = key !== method;
    });
  }

  function syncDraftCreateStep(item) {
    const show = draftCreateEligible(item);
    setStepVisibility("rrqStepDraftCreate", show);
    if (!show) return;
    const note = document.getElementById("rrqDraftCreateNote");
    const missing = item.linked_draft && item.linked_draft.status === "missing" ? item.linked_draft : null;
    const ids = `Review ID: ${item.id} · Update ID: ${item.update_id || "—"} · Recruitment ID: ${recruitmentIdOf(item)}`;
    if (note) {
      note.textContent = missing
        ? `Draft #${missing.id} is missing. Create one replacement for ${ids}. The drafts list is not opened.`
        : `Create one draft for ${ids}. Nothing is published from this step.`;
    }
    writeReviewGeminiPrompt(item);
    const title = document.getElementById("rrqDirectTitle");
    if (title && !title.value) title.value = item.title || "";
    renderDetectedFiles(item);
    syncGeminiApiSubmit();
  }

  function renderDetectedFiles(item) {
    const host = document.getElementById("rrqDetectedFileChoices");
    if (!host) return;
    const files = item && Array.isArray(item.draft_files) ? item.draft_files : [];
    host.replaceChildren();
    if (!files.length) {
      const empty = document.createElement("p");
      empty.className = "rrq-assist-note";
      empty.textContent = "No detected PDF or image is listed. Nothing is sent until a detected file is selected and confirmed.";
      host.appendChild(empty);
      return;
    }
    const legend = document.createElement("p");
    legend.className = "rrq-assist-note";
    legend.textContent = "Detected files are listed only. Select one. The others are not sent.";
    host.appendChild(legend);
    files.forEach((file) => {
      const label = document.createElement("label");
      label.className = "rrq-detected-file";
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "rrqDetectedFile";
      input.value = file.id;
      input.dataset.kind = file.kind || "";
      input.dataset.fileName = detectedFileName(file);
      input.addEventListener("change", syncGeminiApiSubmit);
      const text = document.createElement("span");
      const fileName = detectedFileName(file);
      text.textContent = fileName ? `${file.label} (${file.kind}) — ${fileName}` : `${file.label} (${file.kind})`;
      label.append(input, text);
      host.appendChild(label);
    });
  }

  function detectedFileName(file) {
    const url = String((file && file.url) || "").split(/[?#]/)[0];
    let name = "";
    try {
      name = decodeURIComponent(url.split("/").pop() || "");
    } catch {
      name = url.split("/").pop() || "";
    }
    if (/\.(pdf|png|jpe?g|webp|gif)$/i.test(name)) return name;
    const label = String((file && file.label) || "");
    if (/\.(pdf|png|jpe?g|webp|gif)$/i.test(label)) return label;
    return "";
  }

  function uploadKind(file) {
    const name = String((file && file.name) || "").toLowerCase();
    const type = String((file && file.type) || "").toLowerCase();
    const pdfName = name.endsWith(".pdf");
    const imageName = /\.(png|jpe?g|webp|gif)$/.test(name);
    const pdfType = type === "application/pdf";
    const imageType = type.startsWith("image/");
    if ((pdfName || pdfType) && !imageName && !imageType) return "pdf";
    if ((imageName || imageType) && !pdfName && !pdfType) return "image";
    return "";
  }

  function selectedDetectedFile() {
    return document.querySelector("#rrqDetectedFileChoices input[name='rrqDetectedFile']:checked");
  }

  function uploadMatchesSelection(file, selected) {
    if (!file || !selected) return false;
    const expectedName = String(selected.dataset.fileName || "");
    const expectedKind = String(selected.dataset.kind || "");
    if (expectedName && String(file.name || "").trim().toLowerCase() !== expectedName.trim().toLowerCase()) return false;
    if (expectedKind && uploadKind(file) !== expectedKind) return false;
    return true;
  }

  function syncGeminiApiSubmit() {
    const button = document.getElementById("rrqGeminiApiSubmit");
    if (!button) return;
    const files = selectedItem && Array.isArray(selectedItem.draft_files) ? selectedItem.draft_files : [];
    const selected = selectedDetectedFile();
    const upload = document.getElementById("rrqGeminiApiFile");
    const confirm = document.getElementById("rrqGeminiApiConfirm");
    const file = upload && upload.files && upload.files.length === 1 ? upload.files[0] : null;
    const hasChoice = files.length > 0 && Boolean(selected);
    button.disabled = !(file && hasChoice && uploadMatchesSelection(file, selected) && confirm && confirm.checked);
  }

  function renderWorkflowGuidance(item) {
    const grid = document.getElementById("rrqWorkflowGrid");
    const focusNote = document.getElementById("rrqFocusedUpdateNote");
    if (!grid) return;
    if (!item) {
      grid.innerHTML = `
        <div><dt>Current status</dt><dd>—</dd></div>
        <div><dt>Next available action</dt><dd>—</dd></div>
      `;
      if (focusNote) {
        focusNote.hidden = true;
        focusNote.textContent = "";
      }
      return;
    }
    const wf = (item && item.workflow) || {};
    const ignored = String(shownStatus(item) || "").toLowerCase() === "ignored";
    const status = ignored ? "ignored" : wf.currentStatus || item?.status || "—";
    const nextAction = ignored
      ? "Restore this update to return it to the active list and the Review Queue. The review record is unchanged."
      : wf.nextAction || "—";
    grid.innerHTML = `
      <div>
        <dt>Current status</dt>
        <dd><span class="${statusClass(status)}">${escapeHtml(statusLabel(status))}</span></dd>
      </div>
      <div>
        <dt>Next available action</dt>
        <dd>${escapeHtml(nextAction)}</dd>
      </div>
    `;
    if (focusNote) {
      const updateId = item && item.update_id;
      if (updateId) {
        focusNote.hidden = false;
        focusNote.textContent = `Monitoring update ID: ${updateId}`;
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
    const previewHref = generatorTargetHref(item, "preview");
    const publishHref = generatorTargetHref(item, "publish");
    if (draftId && isItemPublished(item)) {
      verifyBits.push(
        `<a class="header-action-btn header-action-btn--ghost" href="${escapeHtml(publishHref)}">View published draft #${escapeHtml(draftId)} (history)</a>`
      );
    } else if (draftId && sourceUrl && previewHref) {
      verifyBits.push(
        `<a class="header-action-btn header-action-btn--ghost" href="${escapeHtml(previewHref)}">Verify PDF in Generator</a>`
      );
    } else if (draftId && previewHref) {
      verifyBits.push(
        `<a class="header-action-btn header-action-btn--ghost" href="${escapeHtml(previewHref)}">Edit Draft ID: ${escapeHtml(draftId)}</a>`
      );
    }
    grid.innerHTML = `
      <div><dt>SOURCE</dt><dd>${escapeHtml(siteName)}</dd></div>
      <div><dt>Official source</dt><dd>${
        sourceUrl
          ? `<a class="rrq-source-link" href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer">${isPdf ? "Open official PDF" : "Open official notice"}</a>`
          : "—"
      }</dd></div>
      <div><dt>UPDATE</dt><dd>${escapeHtml(item.title || "—")}</dd></div>
      <div><dt>Update type</dt><dd>${escapeHtml(labelizeEvent(item.event_type) || "—")}</dd></div>
      <div><dt>Detected</dt><dd>${escapeHtml(detectedAt)}</dd></div>
      <div><dt>Update ID</dt><dd>${escapeHtml(String(updateId))}</dd></div>
      <div><dt>RECRUITMENT</dt><dd>${escapeHtml(recruitmentLabel(item))}</dd></div>
      <div><dt>Review ID</dt><dd>${escapeHtml(String(item.id || "—"))}</dd></div>
      ${draftGoneText ? `<div><dt>Draft</dt><dd>${escapeHtml(draftGoneText)}</dd></div>` : ""}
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
    frozen: "Frozen",
    ignored: "Ignored",
    resolved: "Resolved",
    link_existing: "Linked to existing recruitment",
    no_material_change: "No Material Change",
    new_recruitment_required: "New Recruitment Required",
    duplicate: "Duplicate"
  };

  const STATUS_NEXT_STEPS = {
    needs_matching: "Next: choose the recruitment it belongs to",
    pending: "Next: check the draft, then Approve or Reject",
    under_review: "Under Review — decision deferred",
    approved: "Next: Manual Publish in the Generator",
    published: "Done — the page is live",
    rejected: "Closed — no further action",
    frozen: "On hold — Unfreeze restores the previous status",
    resolved: "Resolved",
    link_existing: "Linked to an existing recruitment",
    no_material_change: "No material change — nothing was created",
    new_recruitment_required: "New recruitment required — nothing was created",
    duplicate: "Duplicate — linked to the original update",
    ignored: "Ignored — Restore to return it to the active list"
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

  function shownStatus(item) {
    if (String((item && item.operator_status) || "").toLowerCase() === "ignored") return "ignored";
    const status = String((item && item.status) || "").toLowerCase();
    const decision = String((item && item.decision) || "").toLowerCase();
    if (decision === "no_material_change" && status !== "frozen") return "no_material_change";
    if (decision === "link_existing" && status !== "frozen") return "link_existing";
    return item && item.status;
  }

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
      update_id: focusedUpdateId ? String(focusedUpdateId) : ""
    };
  }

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
      if (opts.body && !(opts.body instanceof FormData) && !headers["Content-Type"]) {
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
        filters.search || filters.status || filters.event_type || filters.recruitment_id || filters.update_id
      );
      const empty = filtered
        ? "<strong>No review items match these filters</strong>Choose another status chip, or use Reset to see every item."
        : "<strong>Nothing to review right now</strong>Items appear here when a detected update or a Manual Update needs a human decision.";
      tbody.innerHTML = `<tr><td colspan="8" class="rrq-empty"><div class="admin-empty-state">${empty}</div></td></tr>`;
      return;
    }

    tbody.innerHTML = items
      .map((item) => {
        const selected = selectedId === item.id ? " is-selected" : "";
        const recLabel = recruitmentLabel(item);
        const updateId = resolveUpdateId(item);
        const statusKey = String(shownStatus(item) || "").toLowerCase();
        const nextStep = STATUS_NEXT_STEPS[statusKey] || STATUS_NEXT_STEPS[String(item.status || "").toLowerCase()] || "";
        return `<tr data-id="${item.id}" class="${selected}">
          <td><span class="rrq-cell-id" title="Review ID">${escapeHtml(String(item.id ?? "—"))}</span></td>
          <td><span class="rrq-cell-id rrq-cell-id--muted" title="Update ID">${escapeHtml(updateId != null ? String(updateId) : "—")}</span></td>
          <td><div class="ws-identity"><span class="rrq-cell-title ws-identity__title" title="${escapeHtml(item.title || "")}">${escapeHtml(item.title || "—")}</span>${originBadgeHtml(item)}${
            nextStep ? `<span class="admin-next-step">${escapeHtml(nextStep)}</span>` : ""
          }</div></td>
          <td><span class="rrq-cell-clip" title="${escapeHtml(item.event_type || "")}">${escapeHtml(eventLabel(item.event_type))}</span></td>
          <td><span class="rrq-cell-recruitment" title="${escapeHtml(recLabel)}">${escapeHtml(recLabel)}</span></td>
          <td><span class="${statusClass(statusKey)}">${escapeHtml(statusLabel(statusKey))}</span></td>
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
    const key = String(recommendation && recommendation.decision || "").toLowerCase().replace(/[_-]+/g, " ");
    const decision = /duplicate/.test(key) ? "Possible duplicate" : /likely|strong|existing/.test(key) ? "Likely existing Recruitment" : /possible|ambiguous/.test(key) ? "Possible match — needs review" : /different|new/.test(key) ? "Likely new Recruitment" : recommendation ? "Needs human review" : "—";
    if (decisionEl) { decisionEl.textContent = decision; decisionEl.className = recommendationClass(decision); }
    if (rationaleEl) rationaleEl.textContent = recommendation ? "Review the source and matching details before confirming." : "";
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
    const trail = Array.isArray(history.trail) ? history.trail : [];

    const trailHtml = trail.length
      ? `<div class="rrq-detail-full">
          <dt>Trail</dt>
          <dd><ul class="rrq-history-trail">${trail
            .map((step) => `<li><strong>${escapeHtml(eventLabel(step.event))}</strong>${step.at ? ` - ${escapeHtml(formatDate(step.at))}` : ""}</li>`)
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
        <dd><span class="${statusClass(status)}">${escapeHtml(statusLabel(status))}</span></dd>
      </div>
      <div>
        <dt>Decision</dt>
        <dd>${escapeHtml(decision ? String(decision).replace(/[_-]+/g, " ") : "Not available")}</dd>
      </div>
      <div>
        <dt>Notes</dt>
        <dd>${escapeHtml(notes || "No notes")}</dd>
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
    const processor = item && item.processor_output && typeof item.processor_output === "object" ? item.processor_output : {};
    const needs = payload.needsMatching || processor.needsMatching || (String(item && item.status || "").toLowerCase() === "needs_matching" ? {} : null);
    if (!needs) { panel.hidden = true; return; }
    panel.hidden = false;
    if (reasonEl) reasonEl.textContent = "This review needs a human to confirm the correct Recruitment.";
    if (contextHost) {
      const summary = document.getElementById("rrqNeedsMatchingSummary");
      if (summary) summary.innerHTML = `
        <div><dt>Current status</dt><dd>${escapeHtml(statusLabel(item.status))}</dd></div>
        <div><dt>Recruitment</dt><dd>${escapeHtml(recruitmentLabel(item))}</dd></div>
        <div><dt>Official source</dt><dd>${item.source_url ? `<a class="rrq-source-link" href="${escapeHtml(item.source_url)}" target="_blank" rel="noopener noreferrer">Open official notice</a>` : "Not provided"}</dd></div>
      `;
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
      body.innerHTML = '<tr><td colspan="3" class="rrq-empty">No candidates — search by name below to attach an existing Recruitment.</td></tr>';
      return;
    }

    body.innerHTML = candidates
      .map((row) => {
        const rid = row.recruitmentId || row.recruitment_id || (row.kind === "recruitment" ? row.id : "");
        const title = row.title || (rid ? `Recruitment ID: ${rid}` : "—");
        const matchKey = String(row.level || row.matchLevel || "").toLowerCase();
        const match = /strong|high/.test(matchKey) ? "Likely match" : /possible|medium/.test(matchKey) ? "Possible match" : /different/.test(matchKey) ? "Different Recruitment" : "Needs review";
        return `<tr>
          <td>${escapeHtml(title)}</td>
          <td>${escapeHtml(match)}</td>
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

  function recruitmentLinkageVisible(item) {
    if (!item || typeof item !== "object") return false;
    const raw = item.recruitment_id;
    if (raw == null || String(raw).trim() === "") return false;
    const id = Number(raw);
    return Number.isInteger(id) && id > 0;
  }

  function renderLinkage(item) {
    const panel = document.getElementById("rrqLinkagePanel");
    const meta = document.getElementById("rrqLinkageMeta");
    if (!panel || !meta) return;
    const show = recruitmentLinkageVisible(item);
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
    meta.innerHTML = `
      <div><dt>Recruitment</dt><dd>${escapeHtml(recruitmentLabel(item))}</dd></div>
      <div><dt>Update</dt><dd>${escapeHtml(updateId)}</dd></div>
      <div><dt>Event</dt><dd>${escapeHtml(labelizeEvent(eventType))}</dd></div>
      <div><dt>Draft</dt><dd>${escapeHtml(draftId)}</dd></div>
      <div><dt>Next</dt><dd><a href="/admin/recruitments?recruitment_id=${encodeURIComponent(item.recruitment_id)}#recruitmentUpdatesPanel">Recruitment Detail → Add Stage</a></dd></div>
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
    const legend = document.getElementById("rrqFilterLegend");
    if (legend) {
      if (status === "needs_matching") {
        legend.textContent = "Showing: Needs Matching";
      } else if (status) {
        legend.textContent = `Showing: ${statusLabel(status)}`;
      } else {
        legend.textContent = "Showing: All review items";
      }
    }
  }

  function applyStatusFromUrl() {
    try {
      const params = new URLSearchParams(window.location.search || "");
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
      "Could not open this review. Refresh and try again.",
      "error"
    );
  }

  function showCreateFromUpdate(updateId) {
    const panel = document.getElementById("rrqCreateFromUpdate");
    const text = document.getElementById("rrqCreateFromUpdateText");
    const button = document.getElementById("rrqCreateFromUpdateBtn");
    if (!panel || !text || !button) return;
    text.textContent = `Monitoring update ID: ${updateId} has no review item yet.`;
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
        "Could not create a review for this update. Try again.",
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
        ? `Created review for Monitoring update ID: ${updateId}.`
        : `Opened existing review for Monitoring update ID: ${updateId}.`,
      "success"
    );
    // Prefer the focused item's real status over a stale URL status filter
    // so the list stays aligned with the opened review row.
    const shown = shownStatus(item);
    if (shown) {
      const select = document.getElementById("filterStatus");
      const hasOption = select && Array.from(select.options).some((opt) => opt.value === String(shown));
      if (hasOption) {
        select.value = String(shown);
        syncStatusChips();
      }
    }
  }

  function actionOutcomeMessage(action, item) {
    const draftId = liveDraftId(item);
    const draftHref = generatorTargetHref(item);
    const draftHint = draftHref ? ` Open ${draftHref}` : "";
    if (action === "approve") {
      return `Approved (not published). Next: Manual Publish.${draftHint}`;
    }
    if (action === "reject") {
      return `Rejected.`;
    }
    if (action === "under-review") {
      return `Marked Under Review.`;
    }
    if (action === "freeze") {
      return `Frozen.`;
    }
    if (action === "unfreeze") {
      if (item && item.unfreeze_fallback) {
        return "Unfrozen. The previous status was not stored, so this item is Under Review.";
      }
      return `Unfrozen. Restored ${statusLabel(item && item.status)}.`;
    }
    return "Review updated. Continue with the next available step.";
  }

  function nextStepMessage(action, item) {
    const name = recruitmentLabel(item);
    const messages = {
      attach: `Linked to ${name}. No draft was created. Choose Gemini API Draft YES or NO. NO does not reject this update.`,
      create_linked: `Created ${name}. Notification stage assigned. No draft was created and Gemini was not called. Choose Gemini API Draft YES or NO.`,
      create_parent: "New Recruitment Required. No Recruitment or Draft was created.",
      standalone: "Ignored. Only the update operator status changed. The review status is unchanged. Restore brings it back.",
      reject: "Rejected. This review is finished."
    };
    return messages[action] || "Review updated. Continue with the next available step.";
  }

  async function runAction(action) {
    if (!selectedId) return;
    const detailMessage = document.getElementById("rrqDetailMessage");
    setMessage(detailMessage, "");

    let notes;
    if (action === "reject") {
      const reason = window.prompt("Reject this review? Enter a reason. This does not change the Gemini API decision.");
      if (reason == null) return;
      if (!String(reason).trim()) {
        setMessage(detailMessage, "Reject requires a reason", "error");
        return;
      }
      notes = String(reason).trim();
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
        "Could not apply that review action. Refresh and try again.",
        "error"
      );
      return;
    }

    renderDetail(result.body.data);
    setMessage(detailMessage, actionOutcomeMessage(action, result.body.data), "success");
    await loadList();
  }

  /** Keep source evidence available without exposing extraction diagnostics. */
  function renderEvidencePanel(item) {
    const section = document.getElementById("rrqEvidencePanel");
    const body = document.getElementById("rrqEvidenceBody");
    if (!section || !body) return;
    const processor = item && item.processor_output && typeof item.processor_output === "object" ? item.processor_output : null;
    const intelligence = processor && processor.documentIntelligence && typeof processor.documentIntelligence === "object" ? processor.documentIntelligence : null;
    const shown = Boolean(intelligence && intelligence.reviewEvidence);
    body.replaceChildren();
    if (shown) {
      const message = document.createElement("p");
      message.textContent = "Review the source and Matching & Decision details before confirming.";
      body.appendChild(message);
    }
    section.hidden = !shown;
  }

  /** Draft Review of the live draft. Does not open Template Builder. */
  function renderTemplatePanel(item) {
    const section = document.getElementById("rrqTemplatePanel");
    const body = document.getElementById("rrqTemplateBody");
    if (!section || !body) return;
    const href = generatorTargetHref(item, "review");
    const draftId = liveDraftId(item);
    body.replaceChildren();
    if (!href || !draftId) {
      section.hidden = true;
      return;
    }
    const link = document.createElement("a");
    link.className = "header-action-btn";
    link.href = href;
    link.textContent = `Open Draft Review ${draftId}`;
    body.appendChild(link);
    section.hidden = false;
  }

  /** Matching & decision panel (admin-review-decision.js); decisions re-render this detail. */
  function renderDecisionPanel(item) {
    const section = document.getElementById("rrqDecisionPanel");
    const body = document.getElementById("rrqDecisionBody");
    if (!section || !body) return;
    const processorOutput = item && item.processor_output && typeof item.processor_output === "object" ? item.processor_output : {};
    const decisionDriven = Boolean(processorOutput.documentIntelligence || processorOutput.reviewContentProposal);
    const previewContainer = document.getElementById("rrqContentPreview");
    const previewBody = document.getElementById("rrqContentPreviewBody");
    const detailsContainer = document.getElementById("rrqDecisionDetailsBody");
    const historyContainer = document.getElementById("rrqDecisionHistory");
    if (previewBody) previewBody.replaceChildren();
    if (previewContainer) previewContainer.hidden = true;
    if (detailsContainer) detailsContainer.replaceChildren();
    if (historyContainer) historyContainer.replaceChildren();
    const shown = Boolean(
      window.SSIReviewDecision &&
        decisionDriven &&
        item &&
        window.SSIReviewDecision.render(body, item, {
          previewContainer,
          previewBody,
          detailsContainer,
          historyContainer,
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
      const ignoredBanner = document.getElementById("rrqIgnoredBanner");
      if (ignoredBanner) ignoredBanner.hidden = true;
      syncListDetailChrome(false);
      const workspace = document.getElementById("rrqReviewWorkspace");
      if (workspace) workspace.hidden = true;
      renderLinkingSummary(null);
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
    const processorOutput = item.processor_output && typeof item.processor_output === "object" ? item.processor_output : {};
    const decisionDriven = Boolean(processorOutput.documentIntelligence || processorOutput.reviewContentProposal);
    const comparisonPanel = document.getElementById("rrqComparison");
    const decisionAssist = document.getElementById("rrqDecisionAssist");
    if (decisionAssist) decisionAssist.hidden = decisionDriven;
    if (comparisonPanel) comparisonPanel.hidden = decisionDriven;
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
        <span>Status: <span class="${statusClass(shownStatus(item))}">${escapeHtml(statusLabel(shownStatus(item)))}</span></span>
        ${
          String(shownStatus(item) || "").toLowerCase() === "ignored"
            ? `<span>Review status: <span class="${statusClass(item.status)}">${escapeHtml(statusLabel(item.status))}</span></span>`
            : ""
        }
        ${
          Number(item.duplicate_of_update_id) > 0
            ? `<span>Original update: <a href="/admin/recruitment-review-queue?update_id=${encodeURIComponent(String(item.duplicate_of_update_id))}">#${escapeHtml(String(item.duplicate_of_update_id))}</a></span>`
            : ""
        }
        <span>Event: <strong>${escapeHtml(eventLabel(item.event_type))}</strong></span>
        <span>Recruitment: <strong>${escapeHtml(recruitmentLabel(item))}</strong></span>
        <span>Created: <strong>${escapeHtml(formatDate(item.created_at))}</strong></span>
        <button type="button" class="header-action-btn header-action-btn--ghost" id="rrqDeleteRules">Permanent delete…</button>
      `;
    }

    const ignoredBanner = document.getElementById("rrqIgnoredBanner");
    if (ignoredBanner) ignoredBanner.hidden = String(shownStatus(item) || "").toLowerCase() !== "ignored";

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

    renderSourceDecision(item);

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
      nm_status: `${eventLabel(item.event_type)} · ${statusLabel(item.status)}`,
      nm_content: detectedContentSummary(item)
    };
    Object.keys(fields).forEach((key) => {
      const el = document.querySelector(`[data-field="${key}"]`);
      if (el) el.textContent = key === "nm_content" ? (typeof fields[key] === "string" ? fields[key] : "Readable detected details are not available.") : prettyJson(fields[key]);
    });
  }

  async function resolveMatching(action, recruitmentId) {
    if (!selectedId) return;
    const detailMessage = document.getElementById("rrqDetailMessage");
    setMessage(detailMessage, "");
    const body = { action };
    if (action === "reject") {
      const reason = window.prompt("Reject this review? Enter a reason. This does not change the Gemini API decision.");
      if (reason == null) return;
      if (!String(reason).trim()) {
        setMessage(detailMessage, "Reject requires a reason", "error");
        return;
      }
      body.notes = String(reason).trim();
    }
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
        (result.body && result.body.message) || "Could not update the Recruitment match. Refresh and try again.",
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
        tbody.innerHTML = `<tr><td colspan="8" class="rrq-empty">Could not load review items.</td></tr>`;
      }
      setMessage(
        listMessage,
        "Could not load review items. Refresh and try again.",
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
        "Could not load this review. Refresh and try again.",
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

  document.getElementById("rrqDetailPanel")?.addEventListener("click", async (event) => {
    const button = event.target.closest("#rrqDeleteRules");
    if (!button || !selectedItem) return;
    const detailMessage = document.getElementById("rrqDetailMessage");
    const id = selectedItem.id;
    const checkRes = await apiRequest(`/api/admin/recruitment-review-queue/${encodeURIComponent(id)}/delete-check`);
    const check = checkRes.body && checkRes.body.data ? checkRes.body.data : null;
    if (!checkRes.ok || !check) {
      setMessage(detailMessage, (checkRes.body && checkRes.body.message) || "Could not check whether this review can be deleted.", "error");
      return;
    }
    let choice = "permanent_delete";
    if (window.AdminDeleteGuide) {
      choice = await window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildReviewGuide({
        id,
        title: selectedItem.title || eventLabel(selectedItem.event_type) || `Review ID: ${id}`,
        status: selectedItem.status,
        recruitmentId: check.recruitmentId || selectedItem.recruitment_id || selectedItem.recruitmentId,
        allowed: check.canDelete === true,
        canDelete: check.canDelete === true,
        pairedUpdateId: check.pairedUpdateId,
        blockers: check.blockers || []
      }));
    }
    if (choice !== "permanent_delete" || check.canDelete !== true) return;
    const typed = window.prompt(`Permanently delete review ${id}? Type the review id to confirm.${check.pairedUpdateId ? ` Update ID: ${check.pairedUpdateId} is deleted with it.` : ""}`, "");
    if (typed == null || String(typed).trim() !== String(id)) {
      setMessage(detailMessage, "The review id did not match. Nothing was deleted.", "error");
      return;
    }
    const deleted = await apiRequest(`/api/admin/recruitment-review-queue/${encodeURIComponent(id)}/permanent-delete`, {
      method: "POST",
      body: JSON.stringify({ confirm: true, confirmReviewId: Number(id) })
    });
    if (!deleted.ok || !deleted.body || deleted.body.success !== true) {
      setMessage(detailMessage, (deleted.body && deleted.body.message) || "This review was not deleted.", "error");
      return;
    }
    setMessage(detailMessage, check.pairedUpdateId ? `Review ID: ${id} and update ID: ${check.pairedUpdateId} were permanently deleted.` : `Review ID: ${id} was permanently deleted.`, "success");
    selectedItem = null;
    await loadList();
  });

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
    currentPage = 1;
    syncStatusChips();
    await loadList();
  });

  document.getElementById("filterStatus")?.addEventListener("change", () => {
    syncStatusChips();
  });

  document.getElementById("rrqRestoreUpdate")?.addEventListener("click", async () => {
    const updateId = resolveUpdateId(selectedItem);
    const detailMessage = document.getElementById("rrqDetailMessage");
    if (!updateId) {
      setMessage(detailMessage, "This review item has no update to restore.", "error");
      return;
    }
    const result = await apiRequest(`/api/admin/updates/${encodeURIComponent(updateId)}/restore`, {
      method: "POST",
      body: "{}"
    });
    if (!result.ok || !result.body || result.body.success !== true) {
      setMessage(detailMessage, (result.body && result.body.message) || "Could not restore this update.", "error");
      return;
    }
    setMessage(detailMessage, "Update restored. It is back on the active list and in the Review Queue.", "success");
    await loadList();
    if (selectedId) await loadDetail(selectedId, { syncUrl: false });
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

  function seenDraftIds() {
    const body = { seen_review_id: selectedItem && selectedItem.id ? String(selectedItem.id) : "" };
    const recruitmentId = recruitmentIdOf(selectedItem);
    if (recruitmentId) body.seen_recruitment_id = recruitmentId;
    if (selectedItem && selectedItem.update_id) body.seen_update_id = String(selectedItem.update_id);
    return body;
  }

  async function submitDraftCreation(method, extra, file) {
    if (!selectedId || !selectedItem) return;
    const detailMessage = document.getElementById("rrqDetailMessage");
    setMessage(detailMessage, "");
    let result;
    if (file) {
      const form = new FormData();
      form.set("method", method);
      const seen = seenDraftIds();
      Object.keys(seen).forEach((key) => form.set(key, seen[key]));
      Object.keys(extra || {}).forEach((key) => form.set(key, extra[key]));
      form.set("file", file);
      result = await apiRequest(`${API_BASE}/${selectedId}/drafts`, { method: "POST", body: form });
    } else {
      result = await apiRequest(`${API_BASE}/${selectedId}/drafts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method, ...seenDraftIds(), ...(extra || {}) })
      });
    }
    if (!result.ok || !result.body || result.body.success !== true) {
      const message = (result.body && result.body.message) || (result.status === 429
        ? "Too many requests. Please wait a moment and try again."
        : "The draft was not created. Nothing was published.");
      setMessage(detailMessage, message, "error");
      return;
    }
    if (result.body.data && result.body.data.review) renderDetail(result.body.data.review);
    const href = result.body.data && result.body.data.generatorHref;
    if (href) window.location.href = href;
  }

  document.getElementById("rrqStepDraftCreate")?.addEventListener("click", (event) => {
    const methodBtn = event.target.closest("[data-draft-method]");
    if (methodBtn) {
      showDraftMethodForm(methodBtn.getAttribute("data-draft-method"));
      return;
    }
    if (event.target.closest("[data-draft-method-back]")) showDraftMethodForm(null);
  });

  document.getElementById("rrqGeminiGenerate")?.addEventListener("click", () => {
    if (selectedItem) writeReviewGeminiPrompt(selectedItem);
  });
  document.getElementById("rrqGeminiCopy")?.addEventListener("click", async () => {
    const box = document.getElementById("rrqGeminiPrompt");
    const text = box && box.value ? box.value : selectedItem ? writeReviewGeminiPrompt(selectedItem) : "";
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {
        /* the prompt stays selected for a manual copy */
      }
    }
    if (box && typeof box.select === "function") {
      box.focus();
      box.select();
    }
  });

  document.getElementById("rrqDraftGeminiApp")?.addEventListener("submit", (event) => {
    event.preventDefault();
    submitDraftCreation("gemini_app", { content: document.getElementById("rrqGeminiAppPaste")?.value || "" });
  });

  document.getElementById("rrqGeminiApiFile")?.addEventListener("change", syncGeminiApiSubmit);
  document.getElementById("rrqGeminiApiConfirm")?.addEventListener("change", syncGeminiApiSubmit);

  document.getElementById("rrqDraftGeminiApi")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const upload = document.getElementById("rrqGeminiApiFile");
    const file = upload && upload.files && upload.files.length === 1 ? upload.files[0] : null;
    const selected = selectedDetectedFile();
    if (!file || upload.files.length !== 1) {
      setMessage(document.getElementById("rrqDetailMessage"), "Choose one PDF or image. Nothing was sent.", "error");
      return;
    }
    if (!selected) {
      setMessage(document.getElementById("rrqDetailMessage"), "Select one detected PDF or image. Other detected files are not sent.", "error");
      return;
    }
    if (!uploadMatchesSelection(file, selected)) {
      setMessage(document.getElementById("rrqDetailMessage"), "The uploaded file is not the selected PDF or image. Nothing was sent.", "error");
      return;
    }
    if (!document.getElementById("rrqGeminiApiConfirm")?.checked) {
      setMessage(document.getElementById("rrqDetailMessage"), "Confirm the Gemini API send before this file is processed. Nothing was sent.", "error");
      return;
    }
    submitDraftCreation("gemini_api", {
      confirm_api: "true",
      selected_file_id: selected ? selected.value : ""
    }, file);
  });

  document.getElementById("rrqDraftDirect")?.addEventListener("submit", (event) => {
    event.preventDefault();
    submitDraftCreation("direct", {
      title: document.getElementById("rrqDirectTitle")?.value || "",
      content: document.getElementById("rrqDirectContent")?.value || ""
    });
  });

  document.getElementById("rrqGeminiYes")?.addEventListener("click", () => selectGeminiChoice("yes"));
  document.getElementById("rrqGeminiNo")?.addEventListener("click", () => selectGeminiChoice("no"));
  document.getElementById("rrqGeminiSave")?.addEventListener("click", () => saveGeminiDecision());
  document.getElementById("rrqGeminiUnlock")?.addEventListener("click", unlockGeminiDecision);
  document.getElementById("rrqGeminiCancel")?.addEventListener("click", cancelGeminiEdit);
  document.getElementById("rrqChooseExisting")?.addEventListener("click", () => {
    if (!selectedId || !itemNeedsMatchingDecision(selectedItem)) return;
    persistMatchIntent(selectedId, "yes");
    syncActionAvailability(selectedItem);
    document.getElementById("rrqStepAttach")?.scrollIntoView({ block: "nearest" });
  });
  document.getElementById("rrqCreateRecruitment")?.addEventListener("click", () => {
    if (!selectedId || !itemNeedsMatchingDecision(selectedItem)) return;
    persistMatchIntent(selectedId, "no");
    syncActionAvailability(selectedItem);
    document.getElementById("rrqStepAlternate")?.scrollIntoView({ block: "nearest" });
  });
  document.getElementById("rrqSourceUpload")?.addEventListener("submit", uploadReviewSource);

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

  document.getElementById("rrqCreateFromUpdateBtn")?.addEventListener("click", createReviewFromUpdate);

  applyStatusFromUrl();
  syncStatusChips();
  syncListDetailChrome(false);
  (async function initReviewCenter() {
    await openFocusedReviewFromUrl();
    await loadList();
  })();
})();
