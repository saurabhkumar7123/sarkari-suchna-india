"use strict";

const { createCanvas } = require("canvas");
const pageRepository = require("../../repositories/page.repository");
const { extractTotalPosts } = require("../../utils/extractTotalPosts");

const W = 1200;
const H = 675;
const PAD = 48;
const FONT = '"Segoe UI", Arial, sans-serif';
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December"
];

const PLACEHOLDER_VALUE =
  /^(?:-|—|–|n\/a|na|null|undefined|tba|tbd|none|nil|as per notification|as per official notification|will be updated(?: here)? soon|available soon|coming soon|not available|to be announced|notify soon)$/i;

function normalizeSlug(raw) {
  return String(raw || "")
    .trim()
    .replace(/\.html$/i, "");
}

function presentText(value) {
  const text = String(value == null ? "" : value)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  if (/\{\{[^}]+\}\}/.test(text)) return "";
  if (PLACEHOLDER_VALUE.test(text)) return "";
  return text;
}

function formatCount(digits) {
  const n = Number(String(digits || "").replace(/,/g, ""));
  if (!Number.isFinite(n) || n <= 0) return "";
  return n.toLocaleString("en-IN");
}

function presentTotalPosts(page) {
  const column = presentText(page && (page.total_posts != null ? page.total_posts : page.totalPosts));
  const columnMatch = column.match(/^([\d,]+)\s*(?:posts?)?$/i);
  if (columnMatch) {
    const formatted = formatCount(columnMatch[1]);
    if (formatted) return formatted;
  }
  const extracted = extractTotalPosts(String((page && page.raw_text) || ""));
  return extracted ? formatCount(extracted) : "";
}

function formatParts(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1990 || year > 2100) return "";
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

function formatLastDate(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    return formatParts(value.getFullYear(), value.getMonth() + 1, value.getDate());
  }
  const text = presentText(value);
  if (!text || text === "0000-00-00") return "";
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return formatParts(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  if (/\d/.test(text) && /[A-Za-z]/.test(text)) return text;
  return "";
}

/**
 * Public page title plus only the recruitment facts that are actually stored.
 * @param {object} page
 */
function collectFeaturedImageFields(page) {
  const source = page || {};
  const title = presentText(source.title);
  const postName = presentText(source.post_name != null ? source.post_name : source.postName);
  const totalPosts = presentTotalPosts(source);
  const lastDate = formatLastDate(source.last_date != null ? source.last_date : source.lastDate);
  const cards = [];
  if (postName) cards.push({ label: "Post Name", value: postName });
  if (totalPosts) cards.push({ label: "Total Posts", value: totalPosts });
  if (lastDate) cards.push({ label: "Last Date", value: lastDate });
  return { title, postName, totalPosts, lastDate, cards };
}

function breakLines(ctx, text, maxWidth) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width <= maxWidth) {
      line = test;
      continue;
    }
    if (line) lines.push(line);
    if (ctx.measureText(word).width <= maxWidth) {
      line = word;
      continue;
    }
    let chunk = "";
    for (const ch of word) {
      const next = chunk + ch;
      if (ctx.measureText(next).width > maxWidth && chunk) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk = next;
      }
    }
    line = chunk;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

function fitLines(ctx, text, maxWidth, maxLines, startPx, minPx, weight) {
  for (let fontPx = startPx; fontPx >= minPx; fontPx -= 2) {
    ctx.font = `${weight} ${fontPx}px ${FONT}`;
    const lines = breakLines(ctx, text, maxWidth);
    if (lines.length <= maxLines) return { lines, fontPx };
  }
  ctx.font = `${weight} ${minPx}px ${FONT}`;
  const lines = breakLines(ctx, text, maxWidth).slice(0, maxLines);
  if (lines.length) {
    let last = lines[lines.length - 1];
    while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) {
      last = last.slice(0, -1).trimEnd();
    }
    lines[lines.length - 1] = `${last}…`;
  }
  return { lines, fontPx: minPx };
}

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawCard(ctx, x, y, w, h, card) {
  roundRect(ctx, x, y, w, h, 14);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.strokeStyle = "#D5E4F5";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = "#F8D55D";
  ctx.fillRect(x, y + 16, 6, h - 32);

  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#334155";
  ctx.font = `600 16px ${FONT}`;
  ctx.fillText(card.label, x + 24, y + 42);

  const valueMax = w - 40;
  const startPx = card.label === "Total Posts" ? 40 : 26;
  const fitted = fitLines(ctx, card.value, valueMax, 2, startPx, 18, 800);
  ctx.fillStyle = "#1e3c72";
  let vy = fitted.lines.length > 1 ? y + 74 : y + 88;
  for (const line of fitted.lines) {
    ctx.font = `800 ${fitted.fontPx}px ${FONT}`;
    ctx.fillText(line, x + 24, vy);
    vy += fitted.fontPx * 1.12;
  }
}

function renderFeaturedImageBuffer(page) {
  const fields = collectFeaturedImageFields(page);
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");

  const background = ctx.createLinearGradient(0, 0, 0, H);
  background.addColorStop(0, "#0B2C5C");
  background.addColorStop(1, "#021D46");
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = "#F8D55D";
  ctx.fillRect(0, 0, W, 8);

  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#F8D55D";
  ctx.font = `700 26px ${FONT}`;
  const brand = "Sarkari Suchna India";
  ctx.fillText(brand, PAD, 64);
  const brandWidth = ctx.measureText(brand).width;
  ctx.fillRect(PAD, 76, Math.min(brandWidth, 320), 4);

  ctx.fillStyle = "rgba(255,255,255,0.82)";
  ctx.font = `600 18px ${FONT}`;
  ctx.fillText("sarkarisuchnaindia.com", PAD, 106);

  const maxWidth = W - PAD * 2;
  const cardH = 128;
  const cardGap = 18;
  const cardY = H - 36 - cardH;
  const titleTop = 148;
  const titleBottom = fields.cards.length ? cardY - 28 : H - 40;

  if (fields.title) {
    let drawn = null;
    for (let fontPx = 52; fontPx >= 26; fontPx -= 2) {
      const fitted = fitLines(ctx, fields.title, maxWidth, 4, fontPx, fontPx, 800);
      const blockHeight = fitted.lines.length * fontPx * 1.16;
      if (titleTop + blockHeight <= titleBottom) {
        drawn = fitted;
        break;
      }
    }
    if (!drawn) drawn = fitLines(ctx, fields.title, maxWidth, 4, 26, 26, 800);
    ctx.fillStyle = "#ffffff";
    let y = titleTop + drawn.fontPx;
    for (const line of drawn.lines) {
      ctx.font = `800 ${drawn.fontPx}px ${FONT}`;
      ctx.fillText(line, PAD, y);
      y += drawn.fontPx * 1.16;
    }
  }

  if (fields.cards.length) {
    const cardW = (maxWidth - cardGap * (fields.cards.length - 1)) / fields.cards.length;
    fields.cards.forEach((card, index) => {
      drawCard(ctx, PAD + index * (cardW + cardGap), cardY, cardW, cardH, card);
    });
  }

  return canvas.toBuffer("image/png");
}

async function renderOgJobImage(req, res) {
  const slug = normalizeSlug(req.params.slug);
  if (!slug) {
    res.status(400).end();
    return;
  }

  let page;
  try {
    page = await pageRepository.findPublicRowBySlug(slug);
  } catch {
    res.status(500).end();
    return;
  }

  if (!page) {
    res.status(404).end();
    return;
  }

  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400");
  res.send(renderFeaturedImageBuffer(page));
}

module.exports = {
  renderOgJobImage,
  collectFeaturedImageFields,
  renderFeaturedImageBuffer,
  FEATURED_IMAGE_WIDTH: W,
  FEATURED_IMAGE_HEIGHT: H
};
