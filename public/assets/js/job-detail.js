(function () {
  "use strict";

  function getJobIdFromQuery() {
    const params = new URLSearchParams(window.location.search);
    return (params.get("id") || "").trim();
  }

  function textValue(value) {
    if (value == null) return "";
    return String(value);
  }

  function appendText(parent, tagName, className, text) {
    const el = document.createElement(tagName);
    if (className) el.className = className;
    el.textContent = textValue(text);
    parent.appendChild(el);
    return el;
  }

  function renderNotFound(container) {
    container.replaceChildren();
    appendText(container, "p", "job-not-found", "Job not found");
  }

  function formatLastDateDisplay(lastDate) {
    if (!lastDate) return null;
    const m = String(lastDate).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    return `${m[3]}/${m[2]}/${m[1]}`;
  }

  function isLatestJobStatus(status) {
    const s = String(status || "").trim().toLowerCase();
    return s === "latest job" || s === "new form";
  }

  function appendDetailItem(list, label, value, valueClass) {
    const item = document.createElement("li");
    item.className = "job-detail-item";
    appendText(item, "span", "job-detail-label", label);
    appendText(item, "span", valueClass || "", value);
    list.appendChild(item);
  }

  function renderJob(container, job) {
    const formattedLastDate = formatLastDateDisplay(job.lastDate);
    container.replaceChildren();

    const article = document.createElement("article");
    article.className = "job-detail-card";
    appendText(article, "h1", "job-detail-title", job.title);

    const list = document.createElement("ul");
    list.className = "job-detail-list";
    appendDetailItem(list, "Department:", job.department);
    appendDetailItem(list, "Qualification:", job.qualification);
    appendDetailItem(list, "State:", job.state);
    appendDetailItem(list, "Job Type:", job.jobType);
    appendDetailItem(list, "Status:", job.status);
    if (isLatestJobStatus(job.status) && formattedLastDate) {
      appendDetailItem(list, "Last Date:", formattedLastDate, "job-last-date-badge");
    }

    article.appendChild(list);
    container.appendChild(article);
  }

  async function loadJob(jobId) {
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return data && typeof data === "object" ? data : null;
    } catch {
      return null;
    }
  }

  async function initJobDetailPage() {
    const container = document.getElementById("jobDetailContainer");
    if (!container) return;

    const jobId = getJobIdFromQuery();
    if (!jobId) {
      renderNotFound(container);
      return;
    }

    const job = await loadJob(jobId);
    if (!job) {
      renderNotFound(container);
      return;
    }

    renderJob(container, job);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initJobDetailPage);
  } else {
    initJobDetailPage();
  }
})();
