"use strict";

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * @param {string} sourceSlug
 * @param {{ title: string, slug: string }[]} items
 */
function renderRelatedJobsSectionHtml(sourceSlug, items) {
  if (!Array.isArray(items) || !items.length) return "";
  const from = escapeHtml(String(sourceSlug || "").trim());
  const cards = items
    .map((item) => {
      const slug = String(item.slug || "").trim();
      const href = slug ? `/${encodeURIComponent(slug)}` : "#";
      const title = escapeHtml(item.title || slug);
      return `<div class="related-card"><a href="${href}" data-related-to="${escapeHtml(slug)}">${title}</a></div>`;
    })
    .join("");

  return `
<div class="related-section" data-related-embedded="1" data-related-from="${from}">
<div class="related-header">
<h2>Related Jobs</h2>
</div>
<div class="related-grid">
${cards}
</div>
</div>`;
}

function findRelatedPostsRange(html) {
  const source = String(html || "");
  const openMatch = /<div\b[^>]*\bid=["']related-posts["'][^>]*>/i.exec(source);
  if (!openMatch) return null;
  const start = openMatch.index;
  let i = start + openMatch[0].length;
  let depth = 1;
  const lower = source.toLowerCase();
  while (i < source.length && depth > 0) {
    const nextOpen = lower.indexOf("<div", i);
    const nextClose = lower.indexOf("</div>", i);
    if (nextClose < 0) return null;
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth += 1;
      i = nextOpen + 4;
    } else {
      depth -= 1;
      i = nextClose + 6;
    }
  }
  if (depth !== 0) return null;
  return { start, end: i };
}

/**
 * Embed related jobs into generated job HTML (publish-time / restore-time).
 * Empty item lists hide the section instead of keeping a previous block.
 * @param {string} html
 * @param {string} sourceSlug
 * @param {{ title: string, slug: string }[]} items
 */
function embedRelatedJobsInJobHtml(html, sourceSlug, items) {
  const source = String(html || "");
  const range = findRelatedPostsRange(source);
  if (!range) return html;

  const block = renderRelatedJobsSectionHtml(sourceSlug, items);
  const wrapped = block
    ? `<div id="related-posts" data-related-embedded="1">${block}</div>`
    : `<div id="related-posts" data-related-embedded="1"></div>`;

  return `${source.slice(0, range.start)}${wrapped}${source.slice(range.end)}`;
}

module.exports = {
  renderRelatedJobsSectionHtml,
  embedRelatedJobsInJobHtml
};
