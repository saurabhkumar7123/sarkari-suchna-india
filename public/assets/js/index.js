// ================= SAFE LINKS =================
function escapeAttr(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

/** Text nodes inside HTML strings (titles, etc.). */
function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Allow only http(s) URLs or same-origin relative paths starting with "/".
 * Blocks javascript:, data:, vbscript:, file:, and protocol-relative "//".
 */
function safeUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s === "#") return "#";
  const colonIdx = s.indexOf(":");
  if (colonIdx !== -1) {
    const proto = s.slice(0, colonIdx).toLowerCase();
    if (proto === "javascript" || proto === "data" || proto === "vbscript" || proto === "file") return "#";
  }
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol !== "http:" && u.protocol !== "https:") return "#";
      return u.href;
    } catch {
      return "#";
    }
  }
  if (s.startsWith("//")) return "#";
  if (s.startsWith("/")) return s;
  return "#";
}

function isInvalidHrefToken(v) {
  if (v == null) return true;
  const t = String(v).trim();
  return t === "" || t === "undefined" || t === "null";
}

/** Internal listing / page card: prefer url, else slug path; fallback "#". */
function safePageHref(item) {
  if (!item || typeof item !== "object") {
    console.error("Invalid URL: missing item");
    return "#";
  }
  const rawUrl = item.url != null ? String(item.url).trim() : "";
  const rawSlug = item.slug != null ? String(item.slug).trim() : "";
  if (!isInvalidHrefToken(rawUrl) && rawUrl !== "#") return safeUrl(rawUrl);
  if (!isInvalidHrefToken(rawSlug)) {
    const path = rawSlug.replace(/^\/+/, "");
    return path ? safeUrl(`/${path}`) : "#";
  }
  console.error("Invalid URL: missing url and slug", item);
  return "#";
}

// ================= SAFE FETCH =================
// Default cache lets browser + CDN respect Cache-Control from API (faster repeat visits).
async function safeFetch(url, opts = {}){
  try{
    const res = await fetch(url, { cache: opts.cache ?? "default", ...opts });
    if(!res.ok) throw new Error("API error");
    return await res.json();
  }catch(err){
    console.error("Fetch error:", url, err);
    return null;
  }
}

/** API may expose `eventTime` or `event_time`. */
function rowEventTime(n) {
  if (!n || typeof n !== "object") return null;
  const v = n.eventTime != null ? n.eventTime : n.event_time;
  if (v == null) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
}

/** Parse DB/API event time (MySQL datetime or datetime-local). */
function parseEventDate(value) {
  const s = rowEventTime({ eventTime: value });
  if (!s) return null;
  const normalized = s.includes("T") ? s : s.replace(" ", "T");
  const d = new Date(normalized);
  if (!isNaN(d.getTime())) return d;
  const fallback = new Date(s);
  return isNaN(fallback.getTime()) ? null : fallback;
}

function hideCountdownBox(box) {
  if (!box) return;
  box.classList.add("is-hidden");
  box.style.removeProperty("display");
  box.setAttribute("aria-hidden", "true");
}

function showCountdownBox(box) {
  if (!box) return;
  box.classList.remove("is-hidden");
  box.style.display = "flex";
  box.setAttribute("aria-hidden", "false");
}

/**
 * Homepage badges — cards use group + en-dash (.home-badge).
 */
const BADGE_CODE_ALIASES = { DECLARED: "OUT" };

const HOMEPAGE_CARD_BADGE_CSS = {
  NEW: "home-badge home-badge--new",
  OUT: "home-badge home-badge--out",
  START: "home-badge home-badge--start",
  SOON: "home-badge home-badge--soon"
};

const HOMEPAGE_BADGE_MAX = 2;

function normalizeBadgeCode(raw) {
  const code = String(raw || "").trim().toUpperCase();
  if (!code) return "";
  return BADGE_CODE_ALIASES[code] || code;
}

function renderBadgesFromArray(badges, cssMap, max = HOMEPAGE_BADGE_MAX) {
  if (!Array.isArray(badges) || badges.length === 0) return "";
  const seen = new Set();
  const html = [];
  for (const raw of badges) {
    if (html.length >= max) break;
    const code = normalizeBadgeCode(raw);
    if (!code || seen.has(code)) continue;
    const cssClass = cssMap[code];
    if (!cssClass) continue;
    seen.add(code);
    html.push(`<span class="${cssClass}">${escapeHtml(code)}</span>`);
  }
  return html.join(" ");
}

/** Card grid (#dynamicSections) — en-dash + home-badge pills. */
function renderHomeCardBadgesFromArray(badges) {
  const badgeHtml = renderBadgesFromArray(badges, HOMEPAGE_CARD_BADGE_CSS);
  if (!badgeHtml) return "";
  return `<span class="home-card-badge-group"><span class="home-card-badge-sep" aria-hidden="true">–</span>${badgeHtml}</span>`;
}

function resolveHomeCardBadgeHtml(item) {
  if (!item || typeof item !== "object") return "";
  return renderHomeCardBadgesFromArray(item.badges);
}

function parseHomeSectionUpdatedDate(value) {
  if (value == null || value === "") return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const raw = String(value).trim();
  if (!raw) return null;
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const date = new Date(normalized);
  if (!Number.isNaN(date.getTime())) return date;
  const fallback = new Date(raw);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

/** Public homepage timestamp: contentUpdatedAt, else created_at/`date`. */
function homeSectionUpdatedAt(item) {
  if (!item || typeof item !== "object") return null;
  return (
    parseHomeSectionUpdatedDate(item.contentUpdatedAt) ||
    parseHomeSectionUpdatedDate(item.content_updated_at) ||
    parseHomeSectionUpdatedDate(item.createdAt) ||
    parseHomeSectionUpdatedDate(item.created_at) ||
    parseHomeSectionUpdatedDate(item.date)
  );
}

function homeSectionUnitLabel(count, singular, plural) {
  return count === 1 ? `1 ${singular} ago` : `${count} ${plural} ago`;
}

function formatHomeSectionRelativeUpdated(value, nowMs = Date.now()) {
  const date = parseHomeSectionUpdatedDate(value);
  if (!date) return "";
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const diffMs = Math.max(0, now - date.getTime());
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return "Updated just now";

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `Updated ${homeSectionUnitLabel(minutes, "min", "mins")}`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Updated ${homeSectionUnitLabel(hours, "hr", "hrs")}`;

  const days = Math.floor(hours / 24);
  if (days < 7) return `Updated ${homeSectionUnitLabel(days, "day", "days")}`;

  if (days < 30) {
    const weeks = Math.max(1, Math.floor(days / 7));
    return `Updated ${homeSectionUnitLabel(weeks, "week", "weeks")}`;
  }

  if (days < 365) {
    const months = Math.max(1, Math.floor(days / 30));
    return `Updated ${homeSectionUnitLabel(months, "month", "months")}`;
  }

  const years = Math.max(1, Math.floor(days / 365));
  return `Updated ${homeSectionUnitLabel(years, "year", "years")}`;
}

function renderHomeSectionUpdatedHtml(item) {
  const date = homeSectionUpdatedAt(item);
  if (!date) return "";
  const iso = date.toISOString();
  const label = formatHomeSectionRelativeUpdated(date);
  if (!label) return "";
  return `<time class="home-section-link__updated" datetime="${escapeAttr(iso)}" data-home-section-updated>${escapeHtml(label)}</time>`;
}

function refreshHomeSectionUpdatedTimes() {
  const nodes = document.querySelectorAll("#dynamicSections [data-home-section-updated]");
  nodes.forEach((el) => {
    const label = formatHomeSectionRelativeUpdated(el.getAttribute("datetime"));
    if (label) el.textContent = label;
  });
}

function startHomeSectionUpdatedTicker() {
  refreshHomeSectionUpdatedTimes();
  if (window.homeSectionUpdatedInterval) {
    clearInterval(window.homeSectionUpdatedInterval);
  }
  window.homeSectionUpdatedInterval = setInterval(refreshHomeSectionUpdatedTimes, 30000);
}

function escapeRibbonInnerText(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** True when ribbon label is the "Latest Jobs" section (dropdown / sections API). */
function isLatestJobRibbonStatus(status) {
  const t = String(status ?? "").trim().toLowerCase();
  return t === "latest job" || t.startsWith("latest job ")
    || t === "new form" || t.startsWith("new form ");
}

/** Ribbon label plural, e.g. RESULT → RESULTS, LATEST JOB → LATEST JOBS. */
function formatRibbonLabelText(status) {
  const line = String(status ?? "").trim() || "SECTION";
  const upper = line.toUpperCase();
  if (upper.endsWith("S")) return upper;
  return `${upper}S`;
}

/**
 * Ribbon title HTML. "Latest Job" → mini-badge "Latest" + title "JOBS"; others uppercase + s.
 */
function buildRibbonTitleHtml(status) {
  if (isLatestJobRibbonStatus(status)) {
    return `<span class="mini-badge">Latest</span><span class="title">${escapeRibbonInnerText("JOBS")}</span>`;
  }
  return `<span class="title">${escapeRibbonInnerText(formatRibbonLabelText(status))}</span>`;
}

// ================= HOME BOOTSTRAP =================
function readHomeBootstrap() {
  const el = document.getElementById("home-bootstrap");
  if (!el || !el.textContent) return null;
  try {
    const data = JSON.parse(el.textContent);
    return data && data.v === 1 ? data : null;
  } catch (err) {
    console.warn("home bootstrap parse failed", err);
    return null;
  }
}

function initCountdownFromBootstrap(countdownEvents) {
  startCountdown(countdownEvents);
}

async function loadCountdown() {
  const countdownEvents = await safeFetch("/api/countdown-events", { cache: "no-store" });
  startCountdown(countdownEvents);
}

// ================= COUNTDOWN =================
const COUNTDOWN_MAX_EVENTS = 8;
const COUNTDOWN_LIVE_MS = 60 * 60 * 1000;

function padTime(n) {
  return String(Math.floor(Math.max(0, n))).padStart(2, "0");
}

function formatCountdownHMS(ms) {
  if (ms <= 0) return "00:00:00";
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${padTime(h)}:${padTime(m)}:${padTime(s)}`;
}

function clearCountdownInterval() {
  if (window.countdownInterval) {
    clearInterval(window.countdownInterval);
    window.countdownInterval = null;
  }
}

function buildCountdownEvents(data, now = Date.now()) {
  if (!Array.isArray(data) || !data.length) return [];
  const events = [];

  for (const n of data) {
    const eventDate = parseEventDate(rowEventTime(n));
    if (!eventDate) continue;
    const t = eventDate.getTime();
    const liveEnds = t + COUNTDOWN_LIVE_MS;
    if (now > liveEnds) continue;
    events.push({
      n,
      t,
      liveEnds,
      phase: t > now ? "upcoming" : "live"
    });
  }

  events.sort((a, b) => a.t - b.t);
  return events.slice(0, COUNTDOWN_MAX_EVENTS);
}

function countdownItemHref(item) {
  if (!item || typeof item !== "object") return "";
  const rawUrl = item.url != null ? String(item.url).trim() : "";
  const rawSlug = item.slug != null ? String(item.slug).trim() : "";
  const href = rawUrl
    ? safePageHref({ url: rawUrl, slug: rawSlug })
    : rawSlug
      ? safePageHref({ slug: rawSlug })
      : "#";
  return href === "#" ? "" : href;
}

const LIVE_TIMER_INNER =
  '<span class="countdown-item__live-dot" aria-hidden="true"></span><span class="countdown-item__live-text">LIVE</span>';

function setLiveTimerEl(timerEl) {
  timerEl.classList.add("countdown-item__timer--live");
  timerEl.setAttribute("aria-label", "Live now");
  timerEl.innerHTML = LIVE_TIMER_INNER;
}

function countdownTimerMarkup(item) {
  if (item.phase === "live") {
    return `<span class="countdown-item__timer countdown-item__timer--live" aria-label="Live now">${LIVE_TIMER_INNER}</span>`;
  }
  return `<span class="countdown-item__timer" aria-label="Time remaining">${formatCountdownHMS(item.t - Date.now())}</span>`;
}

function renderCountdownListMarkup(events) {
  return events
    .map((item) => {
      const title = escapeHtml(String(item.n.title || "Result").slice(0, 88));
      const href = countdownItemHref(item.n);
      const rowInner = `<span class="countdown-item__title">${title}</span>${countdownTimerMarkup(item)}`;
      const attrs = `data-event-ms="${item.t}" data-live-ends="${item.liveEnds}" data-phase="${item.phase}"`;
      if (href) {
        return `<li class="countdown-item countdown-item--${item.phase}" ${attrs}><a class="countdown-item__link" href="${escapeAttr(href)}">${rowInner}</a></li>`;
      }
      return `<li class="countdown-item countdown-item--${item.phase}" ${attrs}><div class="countdown-item__row">${rowInner}</div></li>`;
    })
    .join("");
}

function syncCountdownListDom(list, events) {
  const signature = events
    .map((item) => `${item.phase}:${item.t}:${item.n.title || ""}`)
    .join("|");
  if (list.dataset.countdownSig === signature) return;
  list.dataset.countdownSig = signature;
  list.innerHTML = renderCountdownListMarkup(events);
}

function tickCountdownTimers(list, events, nowTick) {
  const active = events.filter((item) => nowTick <= item.liveEnds);
  active.forEach((item) => {
    item.phase = item.t > nowTick ? "upcoming" : "live";
  });
  syncCountdownListDom(list, active);

  list.querySelectorAll(".countdown-item").forEach((el) => {
    const ms = Number(el.getAttribute("data-event-ms"));
    const liveEnds = Number(el.getAttribute("data-live-ends"));
    const timerEl = el.querySelector(".countdown-item__timer");
    if (!timerEl || !Number.isFinite(ms) || !Number.isFinite(liveEnds)) return;

    if (nowTick > liveEnds) {
      el.remove();
      return;
    }

    const diff = ms - nowTick;
    if (diff <= 0) {
      el.classList.remove("countdown-item--upcoming");
      el.classList.add("countdown-item--live");
      el.setAttribute("data-phase", "live");
      setLiveTimerEl(timerEl);
      return;
    }

    el.classList.remove("countdown-item--live");
    el.classList.add("countdown-item--upcoming");
    el.setAttribute("data-phase", "upcoming");
    timerEl.classList.remove("countdown-item__timer--live");
    timerEl.setAttribute("aria-label", "Time remaining");
    timerEl.textContent = formatCountdownHMS(diff);
  });

  return active;
}

/**
 * Countdown panel — upcoming timers; after event_time shows LIVE for 1 hour (or until event_time cleared in admin).
 */
function startCountdown(data) {
  const box = document.getElementById("countdownBox");
  const list = document.getElementById("countdownList");

  clearCountdownInterval();

  if (!box || !list) return;

  const source = Array.isArray(data) ? data : [];

  function update() {
    const nowTick = Date.now();
    const events = tickCountdownTimers(list, buildCountdownEvents(source, nowTick), nowTick);
    if (!events.length) {
      clearCountdownInterval();
      hideCountdownBox(box);
      list.innerHTML = "";
      delete list.dataset.countdownSig;
      return;
    }
    showCountdownBox(box);
  }

  update();
  if (list.children.length) {
    window.countdownInterval = setInterval(update, 1000);
  }
}

// ================= SMALL BOX =================
async function loadTopCategories(){

  // Replaces the server-rendered boxes, so a cached (older) list must never be used.
  const data = await safeFetch("/api/small-boxes", { cache: "no-store" });
  if(!data) return;

  const container = document.getElementById("smallBoxes");
  if (!container) return;

  container.innerHTML = "";

  const colors = ["blue","green","orange","purple"];

  data.slice(0, 8).forEach((item, i) => {
    const slot = item && item.smallBoxSlot != null ? Number(item.smallBoxSlot) : null;
    const colorIdx = slot >= 1 && slot <= 8 ? (slot - 1) % 4 : i % colors.length;
    const a = document.createElement("a");
    a.href = safePageHref(item);
    a.className = `cat ${colors[colorIdx % colors.length]}`;
    if (slot >= 1 && slot <= 8) {
      a.setAttribute("data-small-box-slot", String(slot));
    }
    a.textContent = item.title;
    container.appendChild(a);
  });
}
// ================= PAGE GENERATE =================  
function getRibbonClass(status) {
  const s = String(status || "").toLowerCase().trim();

  if (s === "latest job" || s.startsWith("latest job ")) return "navy-ribbon";
  if (s === "new form" || s.startsWith("new form ")) return "navy-ribbon";
  if (s === "admission" || s.startsWith("admission ")) return "navy-ribbon";
  if (s.includes("admit card") || s === "admit") return "orange-ribbon";
  if (s.includes("answer key") || s === "answer") return "purple-ribbon";
  if (s.includes("result")) return "green-ribbon";
  if (s.includes("syllabus")) return "darkblue-ribbon";
  if (s.includes("document")) return "orange-ribbon";
  if (/\bnew\b/.test(s)) return "blue-ribbon";

  return "green-ribbon";
}

/** Listing routes use listing.js only (avoid wrong pathname / double load). */
function normalizePathname() {
  let p = window.location.pathname || "/";
  p = p.replace(/\/+/g, "/").replace(/\/+$/, "");
  return p === "" ? "/" : p;
}

const LISTING_ROUTES = new Set([
  "/latest-job",
  "/admission",
  "/result",
  "/admit-card",
  "/answer-key",
  "/syllabus",
  "/document"
]);

const HOME_SECTION_LIMIT = 20;

async function getHomeSectionDefs() {
  const defs = await safeFetch("/api/sections");
  if (!Array.isArray(defs) || defs.length === 0) return [];
  return defs;
}

const HOME_SECTION_DESKTOP_MQ = "(min-width: 769px)";

function currentHomeSectionPlatform() {
  return window.matchMedia(HOME_SECTION_DESKTOP_MQ).matches ? "desktop" : "mobile";
}

function sortHomeSectionResultsClient(sectionResults) {
  const orderKey = currentHomeSectionPlatform() === "mobile" ? "orderMobile" : "orderDesktop";
  return [...sectionResults].sort((a, b) => {
    const ao = Number(a?.def?.[orderKey]);
    const bo = Number(b?.def?.[orderKey]);
    const av = Number.isFinite(ao) && ao > 0 ? ao : 99;
    const bv = Number.isFinite(bo) && bo > 0 ? bo : 99;
    return av - bv;
  });
}

let cachedHomeSectionResults = null;
let cachedHomeSectionPlatform = null;

// ================= MAIN CARDS =================
function renderHomeSectionCards(sectionResults) {
  const container = document.getElementById("dynamicSections");
  if (!container) return;

  cachedHomeSectionResults = sectionResults;
  cachedHomeSectionPlatform = currentHomeSectionPlatform();

  const frag = document.createDocumentFragment();
  let rendered = 0;

  sortHomeSectionResultsClient(sectionResults).forEach(({ def, res }) => {
    if (!def || !res || !Array.isArray(res.data) || res.data.length === 0) {
      console.log("[home] section empty — skip render:", def && def.section);
      return;
    }
    // Featured vacancies can exceed the requested limit; cap what is displayed.
    if (res.data.length > HOME_SECTION_LIMIT) {
      res = { ...res, data: res.data.slice(0, HOME_SECTION_LIMIT) };
    }
    console.log(
      "[home] section=%s items=%s pagination=%o",
      def.section,
      res.data.length,
      res.pagination || null
    );

    const ribbonText = def.ribbonStatus;
    const ribbonClass = getRibbonClass(ribbonText);
    const ribbonFormClass = isLatestJobRibbonStatus(ribbonText) ? " form-ribbon" : "";

    let html = `<ul class="job-list">`;
    res.data.forEach((item) => {
      const badge = resolveHomeCardBadgeHtml(item);
      const href = safePageHref(item);
      const updated = renderHomeSectionUpdatedHtml(item);
      html += `<li><a href="${escapeAttr(href)}">${escapeHtml(item.title)}${badge || ""}${updated}</a></li>`;
    });
    html += `</ul>`;

    const div = document.createElement("div");
    div.className = "card";
    if (def.section) {
      div.dataset.homeSection = def.section;
    }
    const orderDesktop = Number(def.orderDesktop) > 0 ? Number(def.orderDesktop) : 99;
    const orderMobile = Number(def.orderMobile) > 0 ? Number(def.orderMobile) : 99;
    div.style.setProperty("--home-order-desktop", String(orderDesktop));
    div.style.setProperty("--home-order-mobile", String(orderMobile));
    div.innerHTML = `
      <div class="ribbon ${ribbonClass}${ribbonFormClass}">
        ${buildRibbonTitleHtml(ribbonText)}
      </div>
      <div class="card-content">
        ${html}
        ${window.HomeViewMore ? window.HomeViewMore.buildHomeViewMoreLinkHtml(def, res, escapeHtml, escapeAttr) : `<div class="card-view-more"><a href="${escapeAttr(def.href)}" class="view-more view-more--green">View all</a></div>`}
      </div>
    `;
    frag.appendChild(div);
    rendered += 1;
  });

  if (rendered > 0) {
    container.innerHTML = "";
    container.appendChild(frag);
    startHomeSectionUpdatedTicker();
  }
}

function initHomeCardsFromBootstrap(boot) {
  if (!boot || !Array.isArray(boot.sectionPages) || !boot.sectionPages.length) {
    return false;
  }
  const results = boot.sectionPages.map((entry) => ({
    def: entry.def,
    res: entry.payload || null
  }));
  renderHomeSectionCards(results);
  return true;
}

async function loadHomeCards() {
  const sectionDefs = await getHomeSectionDefs();
  if (!sectionDefs.length) {
    const container = document.getElementById("dynamicSections");
    if (container && !container.querySelector(".job-list a[href]")) {
      container.innerHTML = "";
    }
    return;
  }

  const results = await Promise.all(
    sectionDefs.map(async (def) => {
      const mode = def.queryMode === "status" ? "status" : "section";
      const queryValue = mode === "status" ? def.queryValue : def.section;
      const url = `/api/pages?${mode}=${encodeURIComponent(queryValue)}&limit=${HOME_SECTION_LIMIT}&page=1&pinFeatured=1`;
      const res = await safeFetch(url);
      return { def, res };
    })
  );

  renderHomeSectionCards(results);
}

// ================= TRENDING =================
function setTrendingSectionVisible(visible) {
  const section =
    document.getElementById("trendingSection") ||
    document.querySelector(".trending-section");
  if (!section) return;
  section.classList.toggle("is-hidden", !visible);
  section.setAttribute("aria-hidden", visible ? "false" : "true");
}

function ensureTrendingViewMore(section) {
  if (!section || section.querySelector(".trending-view-more")) return;
  const wrap = document.createElement("div");
  wrap.className = "trending-view-more";
  const link = document.createElement("a");
  link.href = "/search";
  link.className = "view-more view-more--green";
  link.textContent = "View all trending jobs";
  wrap.appendChild(link);
  section.appendChild(wrap);
}

function renderTrendingJobsList(list) {
  const container = document.getElementById("trendingJobs");
  if (!container) return;

  const items = Array.isArray(list) ? list : [];
  setTrendingSectionVisible(items.length > 0);
  container.innerHTML = "";
  if (!items.length) return;

  const section =
    document.getElementById("trendingSection") ||
    container.closest(".trending-section");
  const frag = document.createDocumentFragment();

  items.forEach((item) => {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = safePageHref(item);
    a.textContent = item.title || "";
    const badge = resolveHomeCardBadgeHtml(item);
    if (badge) a.insertAdjacentHTML("beforeend", badge);
    li.appendChild(a);
    frag.appendChild(li);
  });

  container.appendChild(frag);
  ensureTrendingViewMore(section);
}

function initTrendingFromBootstrap(boot) {
  const container = document.getElementById("trendingJobs");
  if (!container) return false;

  if (container.children.length > 0) {
    setTrendingSectionVisible(true);
    const section =
      document.getElementById("trendingSection") ||
      container.closest(".trending-section");
    ensureTrendingViewMore(section);
    return true;
  }

  const trending = boot && boot.trending;
  if (!trending || !Array.isArray(trending.data) || !trending.data.length) {
    setTrendingSectionVisible(false);
    return false;
  }

  renderTrendingJobsList(trending.data);
  return true;
}

async function loadTrendingJobs() {
  const res = await safeFetch("/api/top-views");
  if (!res) {
    setTrendingSectionVisible(false);
    return;
  }

  const list = Array.isArray(res.data) ? res.data : [];
  renderTrendingJobsList(list);
}

// ================= SECTION =================
function showSection(sectionId){
  document.querySelectorAll(".home-section").forEach(sec=>{
    sec.style.display="none";
  });

  const section = document.getElementById(sectionId);
  if(section) section.style.display="block";
}

function initHomeFilters() {
  const root = document.getElementById("homeFilters");
  if (!root) return;
  root.querySelectorAll("select").forEach((select) => {
    select.addEventListener("change", () => {
      const href = String(select.value || "").trim();
      if (!href.startsWith("/")) return;
      window.location.assign(href);
    });
  });
}

// ================= INIT =================
document.addEventListener("DOMContentLoaded", () => {
  try {
    const path = normalizePathname();
    if (LISTING_ROUTES.has(path)) {
      return;
    }

    initHomeFilters();
    startHomeSectionUpdatedTicker();

    const boot = readHomeBootstrap();
    if (boot) {
      initCountdownFromBootstrap(boot.countdownEvents);
      initTrendingFromBootstrap(boot);
      loadTopCategories();
      if (!initHomeCardsFromBootstrap(boot)) {
        loadHomeCards();
      } else {
        startHomeSectionUpdatedTicker();
      }
    } else {
      loadCountdown();
      loadTopCategories();
      loadHomeCards();
      loadTrendingJobs();
    }

    if (window.matchMedia) {
      const mq = window.matchMedia(HOME_SECTION_DESKTOP_MQ);
      const onPlatformChange = () => {
        if (!cachedHomeSectionResults) return;
        const next = currentHomeSectionPlatform();
        if (next === cachedHomeSectionPlatform) return;
        cachedHomeSectionPlatform = next;
        renderHomeSectionCards(cachedHomeSectionResults);
      };
      if (typeof mq.addEventListener === "function") {
        mq.addEventListener("change", onPlatformChange);
      } else if (typeof mq.addListener === "function") {
        mq.addListener(onPlatformChange);
      }
    }
  } catch (err) {
    console.error("index.js init:", err);
  }
});