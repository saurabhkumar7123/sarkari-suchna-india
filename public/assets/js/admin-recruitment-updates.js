/* Recruitment Detail — Actions → Add Stage, Draft Management, Source Documents.
 * History stays read only. Publishing stays the Generator's Manual Publish. Auto-Publish stays off. */
(function () {
  "use strict";

  const STAGES = [
    ["short_notification", "Short Notification", "Short first notice of this recruitment.", "latest job"],
    ["notification", "Notification", "Full official notification and application details.", "latest job"],
    ["correction", "Corrigendum", "Corrigendum or amendment to a published notice.", "latest job"],
    ["exam_date", "Exam Date", "Exam date announcement.", "latest job"],
    ["city_intimation", "Exam City Intimation", "Exam city or centre intimation.", "admit card"],
    ["admit_card", "Admit Card", "Admit card release.", "admit card"],
    ["answer_key", "Answer Key", "Answer key release.", "answer key"],
    ["objection", "Answer Key Objection", "Answer key objection window.", "answer key"],
    ["result", "Result", "Result declaration.", "result"],
    ["final_result", "Final Result", "Final result after later stages.", "result"],
    ["dv", "Document Verification", "Document verification.", "result"],
    ["medical", "Medical", "Medical examination.", "result"],
    ["joining", "Joining", "Joining or appointment.", "result"]
  ];
  const STAGE_LABEL = { ...Object.fromEntries(STAGES.map(([type, text]) => [type, text])), notification: "Notification", short_notification: "Short Notification" };
  const STAGE_META = Object.fromEntries(STAGES.map(([type, text, description, homepage]) => [type, { label: text, description, homepage }]));

  let current = null;
  /** GET /recruitments/:id/stage-options of the open recruitment (live event status, draft, compatibility). */
  let stageOptions = null;
  let selectedStage = "";
  let stageConfirmed = false;
  let correctionOpen = false;
  let correctionStage = "";
  let correctionHistory = [];

  const byId = (id) => document.getElementById(id);

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function label(type) {
    return STAGE_LABEL[type] || String(type || "").replace(/_/g, " ");
  }

  function homepageLabel(status) {
    return String(status || "")
      .trim()
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function stageInfo(type) {
    const fromApi = ((stageOptions && stageOptions.stages) || []).find((s) => s.eventType === type);
    const meta = STAGE_META[type] || {};
    return {
      eventType: type,
      label: (fromApi && fromApi.label) || meta.label || label(type),
      description: (fromApi && fromApi.description) || meta.description || "",
      homepageSection: (fromApi && fromApi.homepageSection) || meta.homepage || "latest job",
      homepageSectionLabel: (fromApi && fromApi.homepageSectionLabel) || homepageLabel((fromApi && fromApi.homepageSection) || meta.homepage || "latest job"),
      current: Boolean(fromApi && fromApi.current),
      published: Boolean(fromApi && fromApi.published),
      upcoming: Boolean(fromApi && fromApi.upcoming),
      available: fromApi ? fromApi.available !== false : true,
      compatible: fromApi ? fromApi.compatible !== false : true,
      requiresCorrection: Boolean(fromApi && fromApi.requiresCorrection),
      reason: (fromApi && fromApi.reason) || ""
    };
  }

  function contentName() {
    const page = current && canonicalPage(current.pages);
    if (page && page.title) return page.title;
    const draft = unlinkedDraft();
    if (draft && draft.title) return draft.title;
    return (current && current.recruitment && current.recruitment.title) || "Recruitment content";
  }

  function when(value) {
    if (!value) return "—";
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
  }

  async function api(url, options = {}) {
    const opts = { ...options };
    if (opts.body && typeof opts.body !== "string") {
      opts.headers = { ...(opts.headers || {}), "Content-Type": "application/json" };
      opts.body = JSON.stringify(opts.body);
    }
    const response =
      typeof window.fetchAdminWithCsrf === "function" ? await window.fetchAdminWithCsrf(url, opts) : await fetch(url, { credentials: "include", ...opts });
    if (response.status === 401) {
      window.location.href = "/login?reason=expired";
      throw new Error("Admin session expired");
    }
    const body = await response.json().catch(() => null);
    if (!response.ok || !body || body.success === false) {
      const err = new Error((body && body.message) || `Request failed (${response.status})`);
      err.code = body && body.code;
      err.pendingUpdate = body && body.pendingUpdate;
      err.generatorHref = body && body.generatorHref;
      throw err;
    }
    return body.data;
  }

  function setStatus(text, cls) {
    const el = byId("rupStatus");
    if (!el) return;
    el.textContent = text;
    el.className = `rom-status${cls ? ` ${cls}` : ""}`;
  }

  function note(html, isError) {
    const el = byId("rupNote");
    if (!el) return;
    el.hidden = !html;
    el.innerHTML = html || "";
    el.classList.toggle("is-warn", Boolean(isError));
  }

  function canonicalPage(pages) {
    const live = (pages || []).filter((p) => p && p.slug && Number(p.deleted || 0) === 0);
    return live.length === 1 ? live[0] : null;
  }

  function activeStageType(events) {
    const active = (events || []).filter((e) => String(e.status) === "active");
    active.sort((a, b) => (Number(b.sequence_order) - Number(a.sequence_order)) || Number(b.id) - Number(a.id));
    return active[0] ? active[0].event_type : null;
  }

  function eventRef(no, id) {
    return no != null ? `Event ${esc(no)} (ID #${esc(id)})` : `Event #${esc(id)}`;
  }

  function pendingHtml(ws) {
    const ready = ws.status === "ready_for_review";
    return `
      <div class="rup-pending" data-workspace-id="${esc(ws.id)}">
        <p><strong>Pending update #${esc(ws.id)}</strong> — ${esc(label(ws.eventType))} · ${esc(ws.status.replace(/_/g, " "))}</p>
        <p class="rom-overview-meta">Draft #${esc(ws.draftId)} · Stage ${eventRef(ws.eventNo, ws.recruitmentEventId)} (pending until publish) · ${ws.mode === "combined" ? "full page (live page + new stage)" : "update merged onto the live page at publish"} · started ${esc(when(ws.createdAt))}${ws.createdBy ? ` by ${esc(ws.createdBy)}` : ""}</p>
        <div class="rom-form-actions rom-actions-row">
          <a class="header-action-btn header-action-btn--primary" href="${esc(withCombinedPreview(ws.generatorHref))}">Continue Pending Update</a>
          ${
            ready
              ? `<button type="button" class="header-action-btn rom-secondary" data-rup-action="reopen">Back to editing</button>`
              : `<button type="button" class="header-action-btn rom-secondary" data-rup-action="submit-review">Submit for Review</button>`
          }
          <button type="button" class="header-action-btn header-action-btn--danger rom-danger" data-rup-action="discard-open">Discard Pending Update</button>
        </div>
        <form class="rom-link-form rup-discard" id="rupDiscardForm" hidden>
          <label class="rom-span-2">Reason (required, 10+ characters — kept in the audit log)
            <textarea id="rupDiscardReason" rows="2" maxlength="500"></textarea>
          </label>
          <p class="rom-overview-meta">Discarding closes the update and cancels its pending stage event. The live page and the current stage are not changed; the draft content is kept.</p>
          <button type="submit" class="header-action-btn header-action-btn--danger rom-danger">Discard</button>
          <button type="button" class="header-action-btn rom-secondary" data-rup-action="discard-cancel">Keep</button>
        </form>
      </div>`;
  }

  /** The recruitment's open draft that is not a recruitment update yet (Template Builder / Generator work). */
  function unlinkedDraft() {
    const d = stageOptions && stageOptions.draft;
    return d && d.status === "draft" && !d.registered ? d : null;
  }

  function withCombinedPreview(href) {
    const raw = String(href || "").trim();
    if (!raw) return raw;
    try {
      const url = new URL(raw, window.location.origin);
      if (!url.searchParams.get("preview")) url.searchParams.set("preview", "combined");
      return `${url.pathname}${url.search}`;
    } catch {
      return raw;
    }
  }

  let sourceDocumentList = [];
  let sourceDocumentError = "";
  let documentPermission = null;
  let permissionRequest = 0;
  let geminiPromptReady = false;

  /** A private PDF that arrived through Monitoring / Review and is linked to this recruitment. */
  function isReviewSourcePdf(doc) {
    if (!doc) return false;
    const fromReview = Number(doc.reviewId) > 0 || Number(doc.updateId) > 0;
    if (!fromReview) return false;
    const mime = String(doc.mimeType || "").toLowerCase();
    const name = String(doc.originalFilename || "").toLowerCase();
    return mime === "application/pdf" || name.endsWith(".pdf");
  }

  function eligibleSourceDocuments() {
    return sourceDocumentList.filter(isReviewSourcePdf);
  }

  function selectedExistingDocument() {
    const sel = byId("rupExistingSource");
    const id = sel && sel.value ? Number(sel.value) : 0;
    if (!id) return null;
    const doc = sourceDocumentList.find((item) => Number(item.id) === id) || null;
    return isReviewSourcePdf(doc) ? doc : null;
  }

  function stageLabelOf(stage) {
    if (stage == null || String(stage).trim() === "" || String(stage).toLowerCase() === "unknown") return "unknown";
    return label(stage);
  }

  function showExtractMethod(method) {
    ["App", "Api", "Openai"].forEach((key) => {
      const panel = byId(`rupExtract${key}`);
      if (panel) panel.hidden = key.toLowerCase() !== method;
    });
    if (method === "app" && geminiPromptReady) writeGeminiPrompt(false);
    if (method === "api") syncGeminiApiButton();
    if (method === "openai") loadOpenAiStatus();
    if (method === "manual") byId("rupContent")?.focus();
  }

  function paintSelectedPdf() {
    const host = byId("rupSelectedPdfMeta");
    const field = byId("rupExistingPdf");
    const docs = eligibleSourceDocuments();
    if (field) field.hidden = docs.length === 0;
    if (!host) return;
    const doc = selectedExistingDocument();
    if (!docs.length) {
      host.textContent = "";
      return;
    }
    if (!doc) {
      host.textContent = "Select the PDF saved from Monitoring / Review. This step does not upload another file.";
      return;
    }
    host.innerHTML = `${esc(doc.originalFilename || `Source Document #${doc.id}`)} · Source Document #${esc(doc.id)} · <a href="${esc(doc.viewUrl)}">View</a> · <a href="${esc(doc.downloadUrl)}">Download</a>`;
  }

  function syncSourceChoice() {
    paintSelectedPdf();
    if (geminiPromptReady) writeGeminiPrompt(false);
    syncGeminiApiButton();
  }

  function writeGeminiPrompt(announce) {
    const prompt = byId("rupGeminiPrompt");
    const stage = byId("rupStage");
    const rid = current && current.recruitment && current.recruitment.id;
    if (!prompt || !window.GeminiExternalPrompt || typeof window.GeminiExternalPrompt.buildPrompt !== "function") {
      if (announce) note("The prompt could not be built.", true);
      return "";
    }
    if (!rid || !stage || !stage.value) {
      if (announce) note("Select a stage before generating the prompt.", true);
      return "";
    }
    const existing = selectedExistingDocument();
    const fileName = existing ? existing.originalFilename || `Source Document #${existing.id}` : "";
    const text = window.GeminiExternalPrompt.buildPrompt({
      kind: "pdf",
      fileName,
      label: label(stage.value),
      recruitmentId: String(rid),
      stage: stage.value,
      sourceDocumentId: existing ? String(existing.id) : ""
    });
    prompt.value = text;
    geminiPromptReady = true;
    if (announce) {
      note(
        existing
          ? `Prompt is ready for Recruitment #${esc(rid)}, ${esc(label(stage.value))}, using ${esc(fileName)}. Upload that PDF in Gemini, paste the prompt, then paste the reply below. The Gemini API was not called.`
          : `Prompt is ready for Recruitment #${esc(rid)}, ${esc(label(stage.value))}. Upload the PDF in Gemini, paste the prompt, then paste the reply below. The Gemini API was not called.`
      );
    }
    return text;
  }

  function copyPromptText(text) {
    let copied = false;
    function onCopy(event) {
      event.preventDefault();
      if (event.clipboardData) {
        event.clipboardData.setData("text/plain", text);
        copied = true;
      }
    }
    document.addEventListener("copy", onCopy);
    const box = byId("rupGeminiPrompt");
    if (box) {
      box.focus();
      if (typeof box.select === "function") box.select();
    }
    try {
      copied = document.execCommand("copy") || copied;
    } catch {
      copied = false;
    }
    document.removeEventListener("copy", onCopy);
    return copied;
  }

  function syncGeminiApiButton() {
    const button = byId("rupGeminiApiExtract");
    if (!button) return;
    const confirm = byId("rupGeminiApiConfirm");
    const authorize = byId("rupGeminiApiAuthorize");
    const permission = documentPermission;
    const offered = Boolean(permission && permission.geminiApiOffered && permission.geminiApiConfigured);
    const needsAuth = Boolean(permission && permission.requiresExplicitAuthorization);
    const selected = Boolean(selectedExistingDocument());
    const authorized = !needsAuth || Boolean(authorize && authorize.checked);
    button.disabled = !(offered && selected && confirm && confirm.checked && authorized);
  }

  function applyProcessingPermission(permission) {
    documentPermission = permission || null;
    const offered = Boolean(permission && permission.geminiApiOffered);
    const apiLabel = byId("rupMethodApi");
    const openaiLabel = byId("rupMethodOpenai");
    if (apiLabel) apiLabel.hidden = !offered;
    if (openaiLabel) openaiLabel.hidden = !(permission && permission.openaiAvailable);
    const note = byId("rupGeminiPermissionNote");
    if (note) {
      const text = permission && permission.message ? String(permission.message) : "";
      note.hidden = !text;
      note.textContent = text;
    }
    const authField = byId("rupGeminiApiAuthorizeField");
    if (authField) authField.hidden = !(permission && permission.requiresExplicitAuthorization && offered);
    const configNote = byId("rupGeminiApiConfigNote");
    if (configNote) {
      const unconfigured = Boolean(offered && permission && permission.geminiApiConfigured === false);
      configNote.hidden = !unconfigured;
      configNote.textContent = unconfigured
        ? "Gemini API is not configured. Nothing will be sent until the API is enabled and a key is saved."
        : "";
    }
    const selected = document.querySelector('input[name="rupMethod"]:checked');
    if (selected) {
      const label = selected.closest("label");
      if (label && label.hidden) {
        selected.checked = false;
        showExtractMethod("");
      }
    }
    syncGeminiApiButton();
  }

  async function refreshProcessingPermission() {
    const rid = current && current.recruitment && current.recruitment.id;
    const token = ++permissionRequest;
    if (!rid) return;
    const existing = selectedExistingDocument();
    const params = new URLSearchParams();
    if (existing && existing.id) params.set("source_document_id", String(existing.id));
    try {
      const data = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/stage-processing-permission?${params.toString()}`);
      if (token !== permissionRequest) return;
      applyProcessingPermission(data);
    } catch (err) {
      if (token !== permissionRequest) return;
      applyProcessingPermission({
        geminiApiOffered: false,
        geminiApiConfigured: false,
        openaiAvailable: false,
        permissionCase: "review_unset",
        requiresExplicitAuthorization: false,
        message: err.message
      });
    }
  }

  async function loadOpenAiStatus() {
    const host = byId("rupOpenAiStatus");
    if (!host) return;
    host.textContent = "Reading the existing OpenAI settings…";
    try {
      const data = await api("/api/admin/openai-draft/status");
      const state = data.statusLabel || "बंद";
      const reason = data.reason || "OpenAI draft processing is off.";
      host.textContent = `${state}. ${reason} This form does not send the file to OpenAI. Auto-Publish stays off.`;
    } catch (err) {
      host.textContent = err.message;
    }
  }

  function sourceOptionsHtml() {
    const options = eligibleSourceDocuments()
      .map(
        (doc) =>
          `<option value="${esc(doc.id)}">#${esc(doc.id)} · ${esc(doc.originalFilename)} · ${esc(stageLabelOf(doc.stage))}</option>`
      )
      .join("");
    return `<option value="">Select a saved PDF</option>${options}`;
  }

  function sourceDocumentsTableHtml() {
    if (sourceDocumentError) return `<p class="rom-validation is-warn">${esc(sourceDocumentError)}</p>`;
    if (!sourceDocumentList.length) return '<p class="rom-overview-meta">No private source documents for this recruitment.</p>';
    const rows = sourceDocumentList
      .map((doc) => {
        const busy = doc.processingStatus === "processing";
        return `<tr>
          <td>#${esc(doc.id)}</td>
          <td>${esc(doc.originalFilename)}</td>
          <td>${esc(stageLabelOf(doc.stage))}</td>
          <td>${esc(doc.processingStatus || "stored")}</td>
          <td>${esc(doc.uploadedBy || "—")}</td>
          <td class="rup-doc-actions">
            <a href="${esc(doc.viewUrl)}">View</a>
            <a href="${esc(doc.downloadUrl)}">Download</a>
            <button type="button" class="rom-row-btn" data-rup-delete-source="${esc(doc.id)}" ${busy ? "disabled" : ""}>Delete</button>
          </td>
        </tr>`;
      })
      .join("");
    return `<div class="rom-table-wrap"><table class="rom-table rup-docs"><thead><tr><th>Document ID</th><th>Filename</th><th>Stage</th><th>Status</th><th>Uploader</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function paintSourceDocuments() {
    const host = byId("rupSourceDocuments");
    if (host) host.innerHTML = sourceDocumentsTableHtml();
  }

  async function refreshSourceDocuments(rid) {
    const host = byId("rupSourceDocuments");
    if (!host || !rid) return;
    host.textContent = "Loading source documents…";
    sourceDocumentError = "";
    try {
      const docs = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/source-documents`);
      sourceDocumentList = Array.isArray(docs) ? docs : [];
    } catch (err) {
      sourceDocumentList = [];
      sourceDocumentError = err.message;
    }
    paintSourceDocuments();
    const sel = byId("rupExistingSource");
    if (sel) {
      const currentValue = sel.value;
      const docs = eligibleSourceDocuments();
      sel.innerHTML = sourceOptionsHtml();
      sel.value = currentValue && docs.some((doc) => String(doc.id) === currentValue) ? currentValue : docs.length === 1 ? String(docs[0].id) : "";
      syncSourceChoice();
    } else {
      paintSelectedPdf();
    }
  }

  async function deleteSourceDocument(id) {
    const ok = window.confirm(`Delete Source Document #${id}? The recruitment, draft, events, and published page stay. This does not delete another stage's file.`);
    if (!ok) return;
    const rid = current && current.recruitment && current.recruitment.id;
    try {
      await api(`/api/admin/source-documents/${encodeURIComponent(id)}/delete`, { method: "POST", body: { confirm: true } });
      note(`Source Document #${esc(id)} deleted. The recruitment was not changed.`);
      await refreshSourceDocuments(rid);
    } catch (err) {
      note(esc(err.message), true);
    }
  }
  async function extractWithGeminiApi() {
    const existing = selectedExistingDocument();
    const permission = documentPermission;
    const confirm = byId("rupGeminiApiConfirm");
    const authorize = byId("rupGeminiApiAuthorize");
    const rid = current && current.recruitment && current.recruitment.id;
    if (!permission || !permission.geminiApiOffered) {
      note("Gemini API processing was not authorized for this update. Nothing was sent.", true);
      return;
    }
    if (!existing) {
      note("Choose the PDF saved from Monitoring / Review. Nothing was uploaded and nothing was sent.", true);
      return;
    }
    if (!confirm || !confirm.checked) {
      note("Confirm the Gemini API send before this file is processed. Nothing was sent.", true);
      return;
    }
    if (permission.requiresExplicitAuthorization && (!authorize || !authorize.checked)) {
      note("Authorize Gemini API processing for this manual stage update. Nothing was sent.", true);
      return;
    }
    note(`Sending Source Document #${existing.id} to the Gemini API…`);
    try {
      const doc = existing;
      if (!doc || !doc.id) {
        note("Choose the PDF saved from Monitoring / Review. Nothing was sent.", true);
        return;
      }
      const data = await api(`/api/admin/source-documents/${encodeURIComponent(doc.id)}/process`, {
        method: "POST",
        body: {
          confirm: true,
          recruitment_id: rid,
          ...(permission.requiresExplicitAuthorization ? { authorize: true } : {})
        }
      });
      const box = byId("rupContent");
      if (box) box.value = (data && data.text) || "";
      note("Response preview is ready. Correct it, then Add Stage updates this recruitment's existing draft. Nothing was published.");
      const rid = current && current.recruitment && current.recruitment.id;
      await refreshSourceDocuments(rid);
    } catch (err) {
      note(esc(err.message), true);
    }
  }

  function stageCardsHtml({ selected, mode }) {
    const currentType = (stageOptions && stageOptions.currentStage && stageOptions.currentStage.eventType) || activeStageType(current && current.events);
    return `<div class="rup-stage-cards" role="listbox" aria-label="Recruitment stages">${STAGES.map(([type]) => {
      const info = stageInfo(type);
      const isSelected = selected === type;
      const blocked = mode === "correct" ? info.current : info.requiresCorrection || info.available === false;
      const classes = [
        "rup-stage-card",
        isSelected ? "is-selected" : "",
        info.current ? "is-current" : "",
        info.published && !info.current ? "is-published" : "",
        info.upcoming ? "is-upcoming" : "",
        blocked ? "is-blocked" : ""
      ]
        .filter(Boolean)
        .join(" ");
      return `<button type="button" class="${classes}" role="option" aria-selected="${isSelected ? "true" : "false"}" data-rup-stage="${esc(type)}" data-rup-stage-mode="${esc(mode)}"${blocked ? " disabled" : ""}>
        <span class="rup-stage-card__title">${esc(info.label)}</span>
        ${info.current ? '<span class="rup-stage-card__current">CURRENT</span>' : ""}
        <span class="rup-stage-card__check" aria-hidden="true">${isSelected ? "✓" : ""}</span>
      </button>`;
    }).join("")}</div>${currentType ? `<p class="rom-overview-meta">Current published stage: <strong>${esc(label(currentType))}</strong></p>` : '<p class="rom-overview-meta">No published stage yet. Choose the stage this content belongs to.</p>'}`;
  }

  function selectionPreviewHtml() {
    if (!selectedStage) return '<div id="rupStagePreview" class="rup-stage-preview" hidden></div>';
    const info = stageInfo(selectedStage);
    return `<div id="rupStagePreview" class="rup-stage-preview">
      <dl>
        <div><dt>Selected Stage</dt><dd>${esc(info.label)}</dd></div>
        <div><dt>Homepage Section</dt><dd>${esc(info.homepageSectionLabel)}</dd></div>
        <div><dt>Content</dt><dd>${esc(contentName())}</dd></div>
      </dl>
      <label class="rup-stage-preview__confirm"><input id="rupStageConfirm" type="checkbox"${stageConfirmed ? " checked" : ""}> I confirm this is the correct stage for this content</label>
    </div>`;
  }

  function correctionPanelHtml(page) {
    if (!page) return "";
    const currentType = (stageOptions && stageOptions.currentStage && stageOptions.currentStage.eventType) || activeStageType(current && current.events);
    if (!currentType) return "";
    const history = (correctionHistory || [])
      .map(
        (row) =>
          `<li><strong>${esc(row.oldStageLabel || row.oldStage || "—")} → ${esc(row.newStageLabel || row.newStage || "—")}</strong> · ${esc(row.actor || "admin")} · ${esc(when(row.at))}${row.reason ? ` · ${esc(row.reason)}` : ""}</li>`
      )
      .join("");
    if (!correctionOpen) {
      return `<div class="rup-correct-stage">
        <p class="rom-overview-meta">Use Correct Stage only when content was published under the wrong stage. Normal Add Stage cannot move the recruitment back.</p>
        ${history ? `<div class="rup-correct-history"><h3>Stage correction history</h3><ul>${history}</ul></div>` : ""}
      </div>`;
    }
    const oldInfo = stageInfo(currentType);
    const nextInfo = correctionStage ? stageInfo(correctionStage) : null;
    return `<div class="rup-correct-stage is-open">
      <h3>Correct Stage</h3>
      <p class="rom-overview-meta">Old published history stays. The wrongly published stage is kept as superseded history.</p>
      <p class="rom-overview-meta">Old Stage: <strong>${esc(oldInfo.label)}</strong></p>
      ${stageCardsHtml({ selected: correctionStage, mode: "correct" })}
      <label>Reason (required, 10+ characters — kept in the audit log)
        <textarea id="rupCorrectReason" rows="2" maxlength="500"></textarea>
      </label>
      ${
        nextInfo
          ? `<div class="rup-stage-preview">
        <dl>
          <div><dt>Selected Stage</dt><dd>${esc(nextInfo.label)}</dd></div>
          <div><dt>Homepage Section</dt><dd>${esc(nextInfo.homepageSectionLabel)}</dd></div>
          <div><dt>Content</dt><dd>${esc(contentName())}</dd></div>
        </dl>
        <label class="rup-stage-preview__confirm"><input id="rupCorrectConfirm" type="checkbox"> I confirm this stage correction</label>
      </div>`
          : '<label class="rup-stage-preview__confirm" hidden><input id="rupCorrectConfirm" type="checkbox"> I confirm this stage correction</label>'
      }
      <div class="rom-form-actions rom-actions-row">
        <button type="button" class="header-action-btn header-action-btn--primary" data-rup-action="correct-stage-apply" disabled>Apply Correction</button>
        <button type="button" class="header-action-btn rom-secondary" data-rup-action="correct-stage-cancel">Cancel</button>
      </div>
      ${history ? `<div class="rup-correct-history"><h3>Stage correction history</h3><ul>${history}</ul></div>` : ""}
    </div>`;
  }

  function startFormHtml(page, activeType) {
    const draft = unlinkedDraft();
    const existingStageButton =
      activeType && page && activeType !== "short_notification"
        ? `<button type="button" class="header-action-btn rom-secondary" data-rup-action="update-existing" data-stage="${esc(activeType)}">Existing Stage Update (${esc(label(activeType))})</button>`
        : "";
    const contentHint = page
      ? "Optional. Mapped into the existing draft’s sections, including this stage’s date and link rows."
      : draft
        ? `Optional. Leave empty to use the recruitment's Draft #${esc(draft.id)}.`
        : "Required for a first page when this recruitment has no draft yet.";
    const reviewPdfs = eligibleSourceDocuments();
    return `
      <form class="rom-link-form" id="rupStartForm">
        <p class="rom-overview-meta rom-span-2">Auto-Publish is off and locked. Add Stage does not publish.</p>
        <div class="rom-span-2 rup-stage-select">
          <div class="rup-stage-select__head">
            <strong>Select Stage</strong>
            ${page ? '<button type="button" class="header-action-btn rom-secondary" data-rup-action="correct-stage-open">Correct Stage</button>' : ""}
          </div>
          <input type="hidden" id="rupStage" value="${esc(selectedStage)}">
          ${stageCardsHtml({ selected: selectedStage, mode: "select" })}
          ${selectionPreviewHtml()}
        </div>
        ${correctionPanelHtml(page)}
        <div id="rupExistingPdf" class="rom-span-2" ${reviewPdfs.length ? "" : "hidden"}>
          <label>Choose Existing PDF / Source Document
            <select id="rupExistingSource">${sourceOptionsHtml()}</select>
          </label>
          <p id="rupSelectedPdfMeta" class="rom-overview-meta"></p>
        </div>
        <fieldset class="rup-methods rom-span-2">
          <legend>Processing Method</legend>
          <label><input type="radio" name="rupMethod" value="app"> Gemini App/Web</label>
          <label id="rupMethodApi" hidden><input type="radio" name="rupMethod" value="api"> Gemini API</label>
          <label><input type="radio" name="rupMethod" value="manual"> Manual Generator Entry</label>
          <label id="rupMethodOpenai" hidden><input type="radio" name="rupMethod" value="openai"> OpenAI</label>
        </fieldset>
        <p id="rupGeminiPermissionNote" class="rom-overview-meta rom-span-2" hidden></p>
        <div id="rupExtractApp" class="rup-extract rom-span-2" hidden>
          <p class="rom-overview-meta">Gemini App/Web builds the prompt here. It does not upload a file and it does not call the Gemini API. Upload the PDF in Gemini, paste the prompt, then paste the reply into the correction box. Add Stage reuses this recruitment's existing draft.</p>
          <p class="rom-form-actions rom-actions-row">
            <button type="button" class="header-action-btn header-action-btn--primary" data-rup-extract="generate-prompt">Generate Prompt</button>
            <button type="button" class="header-action-btn rom-secondary" data-rup-extract="copy-prompt">Copy Prompt</button>
            <a class="header-action-btn rom-secondary" id="rupGeminiOpen" href="https://gemini.google.com/app" target="_blank" rel="noopener noreferrer">Open Gemini</a>
          </p>
          <label>Prompt
            <textarea id="rupGeminiPrompt" rows="6" readonly></textarea>
          </label>
        </div>
        <div id="rupExtractApi" class="rup-extract rom-span-2" hidden>
          <p class="rom-overview-meta">Uses the existing Gemini API. A review that already said YES uses the selected Monitoring / Review source document and does not upload another copy. This form does not upload a new PDF. Only that one document is sent. The Gemini API screen remains /api/admin/gemini/process. The reply fills the correction box and Add Stage reuses this recruitment's existing draft. It does not create a second draft and it does not publish. Manual Gemini App/Web does not call the Gemini API.</p>
          <p id="rupGeminiApiConfigNote" class="rom-overview-meta" hidden></p>
          <label>
            <input id="rupGeminiApiConfirm" type="checkbox"> I confirm sending this one selected file to the Gemini API
          </label>
          <label id="rupGeminiApiAuthorizeField" hidden>
            <input id="rupGeminiApiAuthorize" type="checkbox"> I authorize Gemini API processing for this manual stage update
          </label>
          <button type="button" class="header-action-btn" id="rupGeminiApiExtract" disabled>Start Processing</button>
        </div>
        <div id="rupExtractOpenai" class="rup-extract rom-span-2" hidden>
          <p id="rupOpenAiStatus" class="rom-overview-meta">Reading the existing OpenAI settings…</p>
          <p><a href="/admin/automation-control-center/openai-draft">OpenAI settings</a></p>
        </div>
        <label class="rup-content rom-span-2" id="rupContentField">Response preview and correction — ${esc(contentHint)}
          <textarea id="rupContent" rows="8" maxlength="500000" placeholder="[Section: Important Dates]&#10;Admit Card : DD/MM/YYYY&#10;&#10;[Section: Important Links]&#10;Admit Card = https://example.gov.in/admit-card"></textarea>
        </label>
        <div class="rom-form-actions rom-actions-row rom-span-2">
          <button type="submit" class="header-action-btn header-action-btn--primary" data-rup-mode="add"${selectedStage && stageConfirmed ? "" : " disabled"}>Add Stage</button>
          ${existingStageButton}
        </div>
        ${page ? "" : '<p class="rom-overview-meta rom-span-2">No published page yet. Any stage can create this recruitment\'s page. Publishing one stage does not publish another.</p>'}
      </form>`;
  }

  function captureStartForm() {
    if (!byId("rupStartForm") && !byId("rupCorrectReason")) return null;
    return {
      content: String((byId("rupContent") || {}).value || ""),
      method: String((document.querySelector('input[name="rupMethod"]:checked') || {}).value || ""),
      prompt: String((byId("rupGeminiPrompt") || {}).value || ""),
      source: String((byId("rupExistingSource") || {}).value || ""),
      reason: String((byId("rupCorrectReason") || {}).value || ""),
      confirmCorrect: Boolean(byId("rupCorrectConfirm") && byId("rupCorrectConfirm").checked)
    };
  }

  function restoreStartForm(saved) {
    if (!saved) return;
    if (byId("rupContent") && saved.content) byId("rupContent").value = saved.content;
    if (saved.method) {
      const input = document.querySelector(`input[name="rupMethod"][value="${saved.method}"]`);
      if (input) {
        input.checked = true;
        showExtractMethod(saved.method);
      }
    }
    if (byId("rupGeminiPrompt") && saved.prompt) byId("rupGeminiPrompt").value = saved.prompt;
    if (byId("rupExistingSource") && saved.source) byId("rupExistingSource").value = saved.source;
    if (byId("rupCorrectReason") && saved.reason) byId("rupCorrectReason").value = saved.reason;
    if (byId("rupCorrectConfirm")) byId("rupCorrectConfirm").checked = saved.confirmCorrect;
  }

  async function render() {
    const panel = byId("recruitmentUpdatesPanel");
    const body = byId("rupBody");
    if (!panel || !body) return;
    const savedForm = captureStartForm();
    if (!current || !current.recruitment || !current.recruitment.id) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    const rid = current.recruitment.id;
    const page = canonicalPage(current.pages);
    let data;
    try {
      data = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/update-workspaces`);
    } catch (err) {
      body.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
      setStatus("Unavailable", "is-warn");
      await refreshSourceDocuments(rid);
      return;
    }
    if (!data.storeReady) {
      setStatus("Not migrated", "is-warn");
      body.innerHTML = '<p class="rom-validation is-warn">Combined Update Drafts need db/migrations/2026-11-04-recruitment-unified-publish.sql (not applied on this database).</p>';
      await refreshSourceDocuments(rid);
      return;
    }
    try {
      stageOptions = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/stage-options`);
    } catch {
      stageOptions = null;
    }
    try {
      const history = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/stage-corrections`);
      correctionHistory = (history && history.corrections) || [];
    } catch {
      correctionHistory = [];
    }
    if (!current || !current.recruitment || current.recruitment.id !== rid) return;
    const open = data.open;
    const trashed = !page && current.canonicalPage && current.canonicalPage.status === "in_trash" ? current.canonicalPage.page : null;
    setStatus(open ? `Pending: ${label(open.eventType)}` : trashed ? "Page in Trash" : "No pending update", open ? "is-pending" : trashed ? "is-warn" : "");
    await refreshSourceDocuments(rid);
    if (!current || !current.recruitment || current.recruitment.id !== rid) return;
    const start = trashed
      ? `<p class="rom-validation is-warn">The canonical page <strong>/${esc(trashed.slug)}</strong> is in Trash. Restore it below in Canonical Page before adding a stage — a second page is never created for this recruitment.</p>`
      : startFormHtml(page, activeStageType(current.events));
    body.innerHTML = `${open ? pendingHtml(open) : start}<p id="rupNote" class="rom-validation" hidden role="status"></p>`;
    byId("rupStageConfirm")?.addEventListener("change", (e) => {
      stageConfirmed = Boolean(e.target && e.target.checked);
      const submit = document.querySelector('#rupStartForm button[data-rup-mode="add"]');
      if (submit) submit.disabled = !(selectedStage && stageConfirmed);
    });
    byId("rupCorrectReason")?.addEventListener("input", syncCorrectionApply);
    byId("rupCorrectConfirm")?.addEventListener("change", syncCorrectionApply);
    byId("rupExistingSource")?.addEventListener("change", () => {
      syncSourceChoice();
      refreshProcessingPermission();
    });
    byId("rupGeminiApiConfirm")?.addEventListener("change", syncGeminiApiButton);
    byId("rupGeminiApiAuthorize")?.addEventListener("change", syncGeminiApiButton);
    document.querySelectorAll('input[name="rupMethod"]').forEach((input) => {
      input.addEventListener("change", () => {
        if (input.checked) showExtractMethod(input.value);
      });
    });
    const pdfSelect = byId("rupExistingSource");
    const reviewPdfs = eligibleSourceDocuments();
    if (pdfSelect && !pdfSelect.value && reviewPdfs.length === 1) pdfSelect.value = String(reviewPdfs[0].id);
    restoreStartForm(savedForm);
    paintSelectedPdf();
    syncGeminiApiButton();
    refreshProcessingPermission();
    syncCorrectionApply();
  }

  function syncCorrectionApply() {
    const btn = document.querySelector('[data-rup-action="correct-stage-apply"]');
    if (!btn) return;
    const reason = String((byId("rupCorrectReason") || {}).value || "").trim();
    const confirmed = Boolean(byId("rupCorrectConfirm") && byId("rupCorrectConfirm").checked);
    btn.disabled = !(correctionStage && reason.length >= 10 && confirmed);
  }

  async function applyStageCorrection() {
    const rid = current && current.recruitment && current.recruitment.id;
    if (!rid) return;
    const reason = String((byId("rupCorrectReason") || {}).value || "").trim();
    const confirmed = Boolean(byId("rupCorrectConfirm") && byId("rupCorrectConfirm").checked);
    if (!correctionStage) {
      note("Choose the correct stage.", true);
      return;
    }
    if (reason.length < 10) {
      note("Give a correction reason of at least 10 characters.", true);
      return;
    }
    if (!confirmed) {
      note("Confirm the stage correction before applying it.", true);
      return;
    }
    note("Applying the stage correction…");
    try {
      const out = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/correct-stage`, {
        method: "POST",
        body: { event_type: correctionStage, reason, confirm: true }
      });
      correctionOpen = false;
      correctionStage = "";
      selectedStage = "";
      stageConfirmed = false;
      note(
        `Stage corrected from ${esc((out.oldStage && out.oldStage.label) || "the previous stage")} to ${esc((out.newStage && out.newStage.label) || correctionStage)}. Homepage Section: ${esc(out.homepageSectionLabel || out.homepageSection || "updated")}.`
      );
      document.dispatchEvent(new CustomEvent("recruitment:reload"));
    } catch (err) {
      note(esc(err.message), true);
    }
  }

  async function startStage(eventType, updateText = "") {
    const rid = current && current.recruitment && current.recruitment.id;
    if (!rid) return;
    if (!updateText && !canonicalPage(current.pages) && !unlinkedDraft()) {
      note(
        "This recruitment has no draft yet. Paste the stage content, or create the draft in the Generator, then use Add Stage.",
        true
      );
      return;
    }
    note(unlinkedDraft() && !updateText ? `Reusing Draft #${esc(unlinkedDraft().id)} for ${esc(label(eventType))}…` : "Starting the update…");
    try {
      const existingPdf = selectedExistingDocument();
      const sourceDocumentId = existingPdf && existingPdf.id ? existingPdf.id : null;
      let text = String(updateText || "").trim();
      if (!text) {
        try {
          text = sessionStorage.getItem(`ssi-source-stage-text-${rid}`) || "";
        } catch {
          text = "";
        }
      }
      const out = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/update-workspaces`, {
        method: "POST",
        body: {
          event_type: eventType,
          source: "recruitment_detail",
          ...(text ? { update_text: text } : {}),
          ...(sourceDocumentId ? { source_document_id: sourceDocumentId } : {})
        }
      });
      window.location.href = withCombinedPreview(out.generatorHref || `/generator?draftId=${encodeURIComponent(out.draftId)}`);
    } catch (err) {
      const pending = err.pendingUpdate
        ? ` <a href="${esc(err.pendingUpdate.generatorHref)}">Continue pending update #${esc(err.pendingUpdate.id)}</a>`
        : err.generatorHref
          ? ` <a href="${esc(err.generatorHref)}">Open the recruitment's draft</a>`
          : "";
      note(`${esc(err.message)}${pending}`, true);
    }
  }

  async function workspaceAction(action, extra) {
    const ws = document.querySelector(".rup-pending[data-workspace-id]");
    const id = ws && ws.getAttribute("data-workspace-id");
    if (!id) return;
    try {
      const out = await api(`/api/admin/update-workspaces/${encodeURIComponent(id)}/${action}`, { method: "POST", body: extra || {} });
      await render();
      if (action === "submit-review" && out && out.readiness) {
        const r = out.readiness;
        const blockers = Array.isArray(r.checks) ? r.checks.filter((c) => c && c.ok === false) : [];
        note(
          blockers.length
            ? `Submitted for review. Checks still open: ${blockers.map((c) => esc(c.label || c.code || "check")).join(", ")}.`
            : "Submitted for review. Open the draft in the Generator for Preview and Manual Publish.",
          blockers.length > 0
        );
      } else if (action === "discard") {
        note(`Update discarded.${out && out.eventCancelled ? " Its pending stage event was cancelled." : ""} The live page was not changed.`);
      }
    } catch (err) {
      note(esc(err.message), true);
    }
  }

  async function showStageHistory() {
    const host = byId("rupStageHistory");
    const rid = current && current.recruitment && current.recruitment.id;
    if (!host || !rid) return;
    host.innerHTML = "<p>Loading…</p>";
    try {
      const h = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/lifecycle-history`);
      const events = (h.stageHistory || [])
        .map((e) => `<tr><td>${eventRef(e.event_no, e.id)}</td><td>${esc(label(e.event_type))}</td><td>${esc(e.status)}</td><td>${esc(when(e.created_at))}</td></tr>`)
        .join("");
      const updates = ((h.updates && h.updates.history) || [])
        .map(
          (w) =>
            `<tr><td>#${esc(w.id)}</td><td>${esc(label(w.eventType))}${w.recruitmentEventId ? ` · ${eventRef(w.eventNo, w.recruitmentEventId)}` : ""}</td><td>${esc(w.status.replace(/_/g, " "))}</td><td>Draft #${esc(w.draftId)}${w.publishedPageVersionId ? ` · replaced version #${esc(w.publishedPageVersionId)}` : ""}${w.discardReason ? ` · ${esc(w.discardReason)}` : ""}</td></tr>`
        )
        .join("");
      host.innerHTML = `
        <h3>Stage events</h3>
        <div class="rom-table-wrap"><table class="rom-table"><thead><tr><th>Event</th><th>Stage</th><th>Status</th><th>Created</th></tr></thead><tbody>${events || '<tr><td colspan="4">No events</td></tr>'}</tbody></table></div>
        <h3>Stage updates (Combined Update Drafts)</h3>
        <div class="rom-table-wrap"><table class="rom-table"><thead><tr><th>Update</th><th>Stage</th><th>Status</th><th>Detail</th></tr></thead><tbody>${updates || '<tr><td colspan="4">No updates yet</td></tr>'}</tbody></table></div>`;
    } catch (err) {
      host.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
    }
  }

  async function showVersionHistory() {
    const host = byId("rupVersionHistory");
    const rid = current && current.recruitment && current.recruitment.id;
    if (!host || !rid) return;
    host.innerHTML = "<p>Loading…</p>";
    try {
      const v = await api(`/api/admin/recruitments/${encodeURIComponent(rid)}/page-versions`);
      if (!v.storeReady) {
        host.innerHTML = '<p class="rom-validation is-warn">Page version history needs the 2026-11-04 migration.</p>';
        return;
      }
      const rows = (v.versions || [])
        .map(
          (x) =>
            `<tr><td>v${esc(x.versionNo)} (#${esc(x.id)})${x.snapshotReason && x.snapshotReason !== "pre_publish_update" ? `<br><small>${esc(String(x.snapshotReason).replace(/_/g, " "))}</small>` : ""}</td><td>/${esc(x.slug)}</td><td>${esc(x.previousEventType ? label(x.previousEventType) : "—")} → ${esc(x.replacedByEventType ? label(x.replacedByEventType) : "—")}</td><td>${esc(when(x.createdAt))}${x.actor ? ` · ${esc(x.actor)}` : ""}</td><td><code>${esc(String(x.contentSha256).slice(0, 12))}</code></td><td><button type="button" class="rom-view-link" data-rup-compare="${esc(x.id)}">Compare with live page</button></td></tr>`
        )
        .join("");
      host.innerHTML = `
        <p class="rom-overview-meta">Page versions are protected history. They stay with the page and are not deleted. <button type="button" class="rom-row-btn rom-row-btn--edit" data-history-rules="page_version">Why delete is blocked</button></p>
        <div class="rom-table-wrap"><table class="rom-table"><thead><tr><th>Version</th><th>Page</th><th>Stage before → after</th><th>Replaced</th><th>Hash</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="6">No earlier versions yet</td></tr>'}</tbody></table></div>
        <div id="rupCompare"></div>`;
    } catch (err) {
      host.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
    }
  }

  async function compareVersion(id) {
    const host = byId("rupCompare");
    if (!host) return;
    host.innerHTML = "<p>Comparing…</p>";
    try {
      const c = await api(`/api/admin/page-versions/${encodeURIComponent(id)}/compare?against=current`);
      const lines = Array.isArray(c.lines)
        ? c.lines
            .filter((l) => l.op !== "same")
            .slice(0, 400)
            .map((l) => `<div class="rup-diff rup-diff--${esc(l.op)}">${l.op === "added" ? "+" : "−"} ${esc(l.text)}</div>`)
            .join("")
        : "<p>Too long for a line comparison; see the section summary.</p>";
      host.innerHTML = `
        <h4>${esc(c.base.label)} → ${esc(c.target.label)} ${c.identical ? "(identical)" : ""}</h4>
        <p class="rom-overview-meta">Sections added: ${esc((c.sections.added || []).join(", ") || "none")} · changed: ${esc((c.sections.modified || []).join(", ") || "none")} · removed: ${esc((c.sections.removed || []).join(", ") || "none")}</p>
        <div class="rup-diff-box">${lines || "<p>No line differences.</p>"}</div>`;
    } catch (err) {
      host.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
    }
  }

  /* ---------------------------- integrity report ---------------------------- */

  function integrityShell() {
    const host = byId("rupIntegrityBody");
    if (!host || host.dataset.ready) return;
    host.dataset.ready = "1";
    host.innerHTML = `
      <div class="rom-form-actions rom-actions-row">
        <button type="button" class="header-action-btn header-action-btn--primary" data-rup-integrity="report">Run read-only report</button>
        <a class="header-action-btn rom-secondary" href="/api/admin/recruitment-integrity/report?format=csv">Export CSV</a>
        <button type="button" class="header-action-btn rom-secondary" data-rup-integrity="dry-run">Backfill dry run</button>
      </div>
      <div id="rupIntegrityResult"></div>`;
  }

  async function runIntegrity(kind) {
    const out = byId("rupIntegrityResult");
    if (!out) return;
    out.innerHTML = "<p>Loading…</p>";
    try {
      if (kind === "report") {
        const r = await api("/api/admin/recruitment-integrity/report");
        const rows = (r.rows || [])
          .map(
            (x) =>
              `<tr><td>${esc(x.issue)}</td><td>${esc(x.severity)}</td><td><code>${esc(JSON.stringify(x.ids))}</code></td><td>${esc(x.detail)}</td><td>${esc(x.suggestedAction)}</td></tr>`
          )
          .join("");
        out.innerHTML = `<p class="rom-overview-meta">Generated ${esc(when(r.generatedAt))} · read-only · ${esc((r.rows || []).length)} finding(s)</p>
          <div class="rom-table-wrap"><table class="rom-table"><thead><tr><th>Issue</th><th>Severity</th><th>Records</th><th>Detail</th><th>Suggested action</th></tr></thead><tbody>${rows || '<tr><td colspan="5">No findings</td></tr>'}</tbody></table></div>`;
      } else {
        const d = await api("/api/admin/recruitment-integrity/backfill/dry-run");
        const rows = (d.proposals || [])
          .map(
            (p) =>
              `<tr><td>${esc(p.summary)}</td><td><code>${esc(JSON.stringify(p.before))}</code> → <code>${esc(JSON.stringify(p.after))}</code></td><td>${
                d.enabled
                  ? `<button type="button" class="header-action-btn header-action-btn--primary" data-rup-apply="${esc(p.proposalKey)}" data-before="${esc(JSON.stringify(p.before))}">Apply…</button>`
                  : "Backfill OFF"
              }</td></tr>`
          )
          .join("");
        const manual = (d.manualReview || []).map((m) => `<li>${esc(m.proposalKey)} — ${esc(m.reason)}</li>`).join("");
        out.innerHTML = `<p class="rom-overview-meta">Dry run — nothing was changed. Backfill is <strong>${d.enabled ? "ON" : "OFF"}</strong> (${esc(d.flag || "")}).</p>
          <div class="rom-table-wrap"><table class="rom-table"><thead><tr><th>Proposal</th><th>Before → after</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="3">No unambiguous proposals</td></tr>'}</tbody></table></div>
          ${manual ? `<h4>Left for manual review (ambiguous)</h4><ul>${manual}</ul>` : ""}`;
      }
    } catch (err) {
      out.innerHTML = `<p class="rom-validation is-warn">${esc(err.message)}</p>`;
    }
  }

  async function applyProposal(key, before) {
    const reason =
      window.AdminUI && typeof window.AdminUI.reasonConfirm === "function"
        ? await window.AdminUI.reasonConfirm({
            title: `Apply backfill ${key}?`,
            details: "This is recorded with your account and can be rolled back.",
            warnText: "",
            minLength: 10,
            confirmLabel: "Apply",
            variant: "default"
          })
        : window.prompt(`Apply backfill ${key}?\nReason (10+ characters). This is recorded with your account and can be rolled back.`);
    if (!reason) return;
    try {
      await api("/api/admin/recruitment-integrity/backfill/apply", {
        method: "POST",
        body: { proposalKey: key, expectedBefore: JSON.parse(before), confirm: true, reason }
      });
      await runIntegrity("dry-run");
    } catch (err) {
      const out = byId("rupIntegrityResult");
      if (out) out.insertAdjacentHTML("afterbegin", `<p class="rom-validation is-warn">${esc(err.message)}</p>`);
    }
  }

  /* --------------------------------- wiring --------------------------------- */

  function historyTabOpen() {
    const panel = document.querySelector('#romAccordionGroup details[data-rom-acc="history"]');
    return Boolean(panel && panel.open);
  }

  // History is read only and loaded each time its tab opens, so it reflects the latest publish.
  function loadHistory() {
    showStageHistory();
    showVersionHistory();
  }

  function clearHistory() {
    ["rupStageHistory", "rupVersionHistory"].forEach((id) => {
      const host = byId(id);
      if (host) host.innerHTML = "";
    });
  }

  document.addEventListener("recruitment:selected", (e) => {
    current = e.detail || null;
    geminiPromptReady = false;
    sourceDocumentList = [];
    sourceDocumentError = "";
    selectedStage = "";
    stageConfirmed = false;
    correctionOpen = false;
    correctionStage = "";
    render();
    if (current && current.recruitment && current.recruitment.id && historyTabOpen()) loadHistory();
    else clearHistory();
  });

  document.addEventListener("recruitment:tab", (e) => {
    if (e.detail && e.detail.tab === "history" && current && current.recruitment && current.recruitment.id) loadHistory();
  });

  document.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const action = t.getAttribute("data-rup-action");
    const extract = t.getAttribute("data-rup-extract");
    if (extract === "generate-prompt") {
      writeGeminiPrompt(true);
      return;
    }
    if (extract === "copy-prompt") {
      const prompt = byId("rupGeminiPrompt");
      const text = prompt && prompt.value ? prompt.value : writeGeminiPrompt(false);
      if (!text) {
        note("Generate the prompt first.", true);
        return;
      }
      const copied = copyPromptText(text);
      if (copied) {
        note("Prompt copied. Open Gemini, upload the PDF there, paste the prompt, then paste the reply below.");
        return;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(
          () => note("Prompt copied. Open Gemini, upload the PDF there, paste the prompt, then paste the reply below."),
          () => note("Select the prompt and copy it, then paste the Gemini reply below.", true)
        );
        return;
      }
      note("Select the prompt and copy it, then paste the Gemini reply below.", true);
      return;
    }
    if (extract === "app" || extract === "api" || extract === "openai" || extract === "manual") {
      showExtractMethod(extract);
      return;
    }
    if (t.id === "rupGeminiApiExtract") {
      extractWithGeminiApi();
      return;
    }
    const sourceId = t.getAttribute("data-rup-delete-source");
    if (sourceId) {
      deleteSourceDocument(sourceId);
      return;
    }
    const stageCard = t.closest("[data-rup-stage]");
    if (stageCard) {
      const type = stageCard.getAttribute("data-rup-stage");
      const mode = stageCard.getAttribute("data-rup-stage-mode") || "select";
      if (mode === "correct") {
        if (stageCard.disabled) return;
        correctionStage = type;
        render();
        return;
      }
      if (stageCard.disabled) return;
      selectedStage = type;
      stageConfirmed = false;
      render();
      if (geminiPromptReady) writeGeminiPrompt(false);
      return;
    }
    if (action === "correct-stage-open") {
      correctionOpen = true;
      correctionStage = "";
      render();
      return;
    }
    if (action === "correct-stage-cancel") {
      correctionOpen = false;
      correctionStage = "";
      render();
      return;
    }
    if (action === "correct-stage-apply") {
      applyStageCorrection();
      return;
    }
    if (action === "update-existing") {
      const stageType = t.getAttribute("data-stage");
      if (stageType && stageType !== "short_notification") {
        const content = String((byId("rupContent") || {}).value || "").trim();
        startStage(stageType, content);
      }
      return;
    }
    if (action === "submit-review" || action === "reopen") workspaceAction(action);
    else if (action === "discard-open" || action === "discard-cancel") {
      const form = byId("rupDiscardForm");
      if (form) form.hidden = action === "discard-cancel";
    }
    if (t.hasAttribute("data-rup-compare")) compareVersion(t.getAttribute("data-rup-compare"));
    if (t.hasAttribute("data-history-rules") && window.AdminDeleteGuide) {
      const rid = current && current.recruitment && current.recruitment.id;
      window.AdminDeleteGuide.open(window.AdminDeleteGuide.buildHistoryGuide({
        kind: "page_version",
        parentLabel: rid ? `Recruitment #${rid}` : "The published page",
        title: "Published version history"
      }));
    }
    if (t.hasAttribute("data-rup-integrity")) runIntegrity(t.getAttribute("data-rup-integrity"));
    if (t.hasAttribute("data-rup-apply")) applyProposal(t.getAttribute("data-rup-apply"), t.getAttribute("data-before"));
  });

  document.addEventListener("submit", (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.id === "rupStartForm") {
      e.preventDefault();
      const stage = byId("rupStage");
      const content = String((byId("rupContent") || {}).value || "").trim();
      if (!stage || !stage.value) {
        note("Select a stage card first.", true);
        return;
      }
      if (!stageConfirmed) {
        note("Confirm the selected stage, homepage section and content before continuing.", true);
        return;
      }
      startStage(stage.value, content);
    } else if (form.id === "rupDiscardForm") {
      e.preventDefault();
      const reason = String((byId("rupDiscardReason") || {}).value || "").trim();
      if (reason.length < 10) {
        note("Give a reason of at least 10 characters.", true);
        return;
      }
      workspaceAction("discard", { reason });
    }
  });

  const integrity = byId("recruitmentIntegrityPanel");
  if (integrity) integrity.addEventListener("toggle", () => integrity.open && integrityShell());
})();
