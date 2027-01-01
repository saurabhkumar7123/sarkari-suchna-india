"use strict";

/**
 * Homepage section-link relative update time.
 * Run: node tests/relativeUpdateTime.test.js
 */

const assert = require("assert");
const {
  pagePublicUpdatedAt,
  pagePublicUpdatedAtIso,
  formatRelativeUpdatedLabel,
  renderHomeSectionUpdatedHtml
} = require("../server/lib/relativeUpdateTime");

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail: detail || "" });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function check(name, fn) {
  try {
    await fn();
    record(name, true);
  } catch (err) {
    record(name, false, err && err.message ? err.message : String(err));
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

(async () => {
  const now = Date.parse("2027-01-01T00:00:00.000Z");

  await check("uses content_updated_at when present", () => {
    const iso = pagePublicUpdatedAtIso({
      content_updated_at: "2026-12-31T21:00:00.000Z",
      created_at: "2026-12-01T00:00:00.000Z"
    });
    assert.strictEqual(iso, "2026-12-31T21:00:00.000Z");
  });

  await check("falls back to created_at when content_updated_at is empty", () => {
    const date = pagePublicUpdatedAt({
      content_updated_at: null,
      created_at: "2026-12-30T00:00:00.000Z"
    });
    assert.ok(date);
    assert.strictEqual(date.toISOString(), "2026-12-30T00:00:00.000Z");
  });

  await check("API camelCase contentUpdatedAt wins over created date", () => {
    const iso = pagePublicUpdatedAtIso({
      contentUpdatedAt: "2026-12-31T18:00:00.000Z",
      date: "2026-12-01T00:00:00.000Z"
    });
    assert.strictEqual(iso, "2026-12-31T18:00:00.000Z");
  });

  await check("formats just now / mins / hrs / days", () => {
    assert.strictEqual(formatRelativeUpdatedLabel(now - 15 * 1000, now), "Updated just now");
    assert.strictEqual(formatRelativeUpdatedLabel(now - 3 * 60 * 1000, now), "Updated 3 mins ago");
    assert.strictEqual(formatRelativeUpdatedLabel(now - 60 * 1000, now), "Updated 1 min ago");
    assert.strictEqual(formatRelativeUpdatedLabel(now - 3 * 60 * 60 * 1000, now), "Updated 3 hrs ago");
    assert.strictEqual(formatRelativeUpdatedLabel(now - 60 * 60 * 1000, now), "Updated 1 hr ago");
    assert.strictEqual(formatRelativeUpdatedLabel(now - 24 * 60 * 60 * 1000, now), "Updated 1 day ago");
    assert.strictEqual(formatRelativeUpdatedLabel(now - 2 * 24 * 60 * 60 * 1000, now), "Updated 2 days ago");
  });

  await check("renders homepage time markup from the public timestamp", () => {
    const html = renderHomeSectionUpdatedHtml(
      {
        contentUpdatedAt: "2026-12-31T21:00:00.000Z",
        date: "2026-12-01T00:00:00.000Z"
      },
      escapeHtml,
      now
    );
    assert.match(html, /datetime="2026-12-31T21:00:00.000Z"/);
    assert.match(html, /Updated 3 hrs ago/);
    assert.match(html, /data-home-section-updated/);
  });

  await check("omits markup when no public timestamp exists", () => {
    assert.strictEqual(renderHomeSectionUpdatedHtml({}, escapeHtml, now), "");
  });

  const failed = results.filter((row) => !row.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
})();
