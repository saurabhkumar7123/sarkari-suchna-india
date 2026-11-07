/**
 * Template Builder admin UI (/admin/template-builder).
 *
 * Views (hash routes): #templates · #new · #template=<ref>[/test] · #process · #run=<id> ·
 * #draft=<id> · #suggestions · #activity. The list tabs share one hub header; #new,
 * #template, #run and #draft are focused screens with their own header, intro and actions.
 * All PDF-derived text is inserted with textContent — never innerHTML. Mutations go
 * through fetchAdminWithCsrf.
 *
 * Client-side checks only mirror the server rules (templateDefinition / validation schemas)
 * so problems show next to the input; the server stays the authority.
 */
(function () {
  "use strict";

  const API = "/api/admin/template-builder";
  const state = { meta: null, list: { page: 1 }, runs: {}, view: null, unsaved: false, unsavedText: null, hash: null, routeSeq: 0, editorStep: {}, templateNames: {}, historyView: {} };

  /**
   * Recruitment + stage chosen in Recruitment Detail (?recruitmentId=&stage=). Only pre-fills the
   * association and the stage; a person still confirms both, and the server binds the draft to a
   * NEW pending stage event. The extraction template never decides recruitment or stage.
   */
  const LIFECYCLE_TARGET = (() => {
    const q = new URLSearchParams(window.location.search);
    const rid = Number(q.get("recruitmentId"));
    const stage = String(q.get("stage") || "").trim().toLowerCase();
    return { recruitmentId: Number.isInteger(rid) && rid > 0 ? rid : null, stage: /^[a-z_]{3,32}$/.test(stage) ? stage : "" };
  })();
  const STAGE_CHOICES = [
    ["admit_card", "Admit Card"],
    ["answer_key", "Answer Key"],
    ["objection", "Answer Key Objection"],
    ["result", "Result"],
    ["final_result", "Final Result"],
    ["exam_date", "Exam Date"],
    ["city_intimation", "Exam City Intimation"],
    ["correction", "Corrigendum"],
    ["notification", "Notification (re-issue)"]
  ];
  /** Suggestion only, from the PDF classification; the person picks the stage. */
  const FAMILY_STAGE_SUGGESTION = {
    ADMIT_CARD: "admit_card",
    ANSWER_KEY: "answer_key",
    ANSWER_KEY_OBJECTION: "objection",
    RESULT: "result",
    SCORECARD: "result",
    CUTOFF: "result",
    MERIT_LIST: "result",
    FINAL_RESULT: "final_result",
    CORRIGENDUM: "correction",
    APPLICATION_UPDATE: "correction",
    EXAM_NOTICE: "exam_date",
    CITY_INTIMATION: "city_intimation"
  };

  const STATE_TEXT = {
    extracted: "Extracted (unverified)",
    unverified: "Not checkable in PDF",
    missing: "Missing",
    uncertain: "Uncertain",
    conflicting: "Conflicting",
    manually_corrected: "Manually corrected",
    verified: "Verified",
    exception: "Exception"
  };
  const METHOD_TEXT = {
    deterministic_pipeline: "Deterministic extraction",
    ai_grounded: "Local AI (grounded)",
    template_alias: "Template label match",
    vacancy_table: "Vacancy table",
    deterministic_classifier: "Classifier",
    source_configuration: "Source configuration",
    manual: "Manual"
  };
  const EXCEPTION_TEXT = {
    not_stated_in_notice: "Not stated in this notice",
    not_applicable_to_document: "Not applicable to this document",
    stated_in_separate_document: "Stated in a separate official document"
  };
  const TYPE_TEXT = {
    text: "Text",
    date: "Date",
    date_range: "Date range",
    number: "Number",
    money: "Amount / fee",
    age: "Age",
    year: "Year",
    url: "Web link (URL)",
    identifier: "Reference number / ID",
    list: "List (label: value rows)",
    table: "Table"
  };
  const SOURCE_TEXT = {
    facts: "PDF facts (dates, fees, posts…)",
    identity: "Document identity (organisation, title…)",
    document: "Document details (type, source link)",
    table: "Vacancy table",
    manual: "Entered manually by a reviewer"
  };
  const SOURCE_SHORT = { facts: "PDF facts", identity: "Identity", document: "Document", table: "Vacancy table", manual: "Manual" };
  const SOURCE_HINT = {
    facts: "Read from the PDF text using the labels below.",
    identity: "Who issued the notice and what it is about.",
    document: "Document-level details such as type and official link.",
    table: "Taken from vacancy tables whose totals add up.",
    manual: "Not read from the PDF — a reviewer types the value."
  };
  const SERVER_MESSAGE_TEXT = {
    pattern_invalid: "This is not a valid pattern.",
    pattern_may_backtrack: "This pattern could be very slow on large PDFs — please simplify it.",
    pattern_too_long: "The pattern is too long (max 200 characters)."
  };

  const FIELD_KEY_RE = /^[a-z][a-z0-9_]{1,63}$/;
  const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;
  const SETTLED_STATES = new Set(["verified", "manually_corrected", "exception"]);
  const MIN_NOTE = 10;

  /* ------------------------------------------------------------------ */
  /* helpers                                                            */
  /* ------------------------------------------------------------------ */

  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    const p = props || {};
    if (p.className) node.className = p.className;
    if (p.text != null) node.textContent = String(p.text);
    if (p.attrs) for (const [k, v] of Object.entries(p.attrs)) if (v != null && v !== false) node.setAttribute(k, v === true ? "" : String(v));
    if (p.on) for (const [k, fn] of Object.entries(p.on)) node.addEventListener(k, fn);
    if (p.value != null) node.value = p.value;
    if (p.checked != null) node.checked = Boolean(p.checked);
    if (p.disabled) node.disabled = true;
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  /** replaceChildren() turns null into the text "null"; optional sections are passed as null. */
  function setChildren(el, ...nodes) {
    el.replaceChildren(...nodes.flat().filter((n) => n != null && n !== false));
  }

  let uidSeq = 0;
  const uid = (prefix) => `tb-${prefix || "f"}-${++uidSeq}`;

  function fmtDate(v) {
    if (!v) return "—";
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
  }

  function safeHttpUrl(value) {
    try {
      const u = new URL(String(value));
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
    } catch {
      return null;
    }
  }

  function familyLabel(key) {
    const f = state.meta && state.meta.families.find((x) => x.key === key);
    return f ? f.label : key || "—";
  }

  async function api(method, path, body, opts = {}) {
    const init = { method, headers: {} };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = method === "GET" ? await fetch(path, { credentials: "include", cache: "no-store" }) : await window.fetchAdminWithCsrf(path, init);
    } catch {
      return { ok: false, status: 0, body: { message: "Network error — is the local server running?" } };
    }
    if (res.status === 401 && !opts.allow401) {
      window.location.href = "/login";
      return { ok: false, status: 401, body: {} };
    }
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok && json.success !== false, status: res.status, body: json };
  }

  function errorText(r) {
    const b = (r && r.body) || {};
    const parts = [b.message || b.error || `Request failed (${r.status})`];
    if (Array.isArray(b.errors)) parts.push(b.errors.map((e) => `${e.path || e.field}: ${SERVER_MESSAGE_TEXT[e.message] || e.message}`).join("; "));
    return parts.join(" — ");
  }

  function message(text, kind) {
    const el = document.getElementById("tbMessage");
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = "";
      return;
    }
    el.hidden = false;
    el.className = `tb-message tb-message--${kind || "info"}`;
    el.textContent = text;
  }

  function toast(text, kind) {
    if (window.AdminUI) (kind === "error" ? window.AdminUI.toastError : window.AdminUI.toastSuccess)(text);
    else message(text, kind);
  }

  async function confirmTyped(title, details, word, label, variant) {
    if (window.AdminUI && window.AdminUI.typedConfirm) return window.AdminUI.typedConfirm({ title, details, requireText: word, confirmLabel: label, warnText: "This is recorded in the audit log.", variant });
    return window.prompt(`${title}\n${details}\nType ${word} to confirm`) === word;
  }

  async function confirmSimple(title, details, label, variant) {
    if (window.AdminUI && window.AdminUI.simpleConfirm) return window.AdminUI.simpleConfirm({ title, details, warnText: "", confirmLabel: label, variant });
    return window.confirm(`${title}\n${details}`);
  }

  function busy(button, fn) {
    if (!button) return fn();
    if (window.AdminUI && window.AdminUI.withLoading) return window.AdminUI.withLoading(button, fn, "Working…");
    return fn();
  }

  /** Buttons use the shared Admin action system (header-action-btn + variants). */
  function button(text, opts = {}) {
    const cls = ["header-action-btn"];
    if (opts.size !== "md") cls.push("header-action-btn--sm");
    if (opts.variant) cls.push(`header-action-btn--${opts.variant}`);
    if (opts.className) cls.push(opts.className);
    return h("button", { className: cls.join(" "), attrs: { type: opts.type || "button", title: opts.title || null }, text, disabled: opts.disabled, on: opts.onClick ? { click: opts.onClick } : null });
  }

  function linkButton(text, href, variant, opts = {}) {
    const cls = ["header-action-btn"];
    if (opts.size !== "md") cls.push("header-action-btn--sm");
    if (variant) cls.push(`header-action-btn--${variant}`);
    return h("a", { className: cls.join(" "), attrs: { href, target: opts.target || null, rel: opts.target ? "noopener" : null }, text });
  }

  function option(value, text, selected) {
    return h("option", { attrs: { value, selected: Boolean(selected) }, text });
  }

  function card(title, ...children) {
    return h("section", { className: "tb-card" }, title ? h("h3", { className: "tb-card__title", text: title }) : null, ...children);
  }

  function panel(title, lead, ...children) {
    return h("section", { className: "tb-panel" }, title ? h("h3", { className: "tb-panel__title", text: title }) : null, lead ? h("p", { className: "tb-panel__lead", text: lead }) : null, ...children);
  }

  function loadingCard(text) {
    return h("div", { className: "tb-loading", attrs: { role: "status" } }, h("span", { className: "tb-spinner", attrs: { "aria-hidden": "true" } }), text || "Loading…");
  }

  function callout(kind, ...children) {
    return h("div", { className: `tb-callout tb-callout--${kind || "info"}` }, ...children);
  }

  function emptyState(title, text, actions) {
    return h("div", { className: "tb-emptystate" }, h("p", { className: "tb-emptystate__title", text: title }), text ? h("p", { className: "tb-emptystate__text", text }) : null, actions && actions.length ? h("div", { className: "tb-emptystate__actions" }, actions) : null);
  }

  function dl(rows) {
    const list = h("dl", { className: "tb-kv" });
    for (const [k, v] of rows) {
      if (v === undefined) continue;
      list.appendChild(h("dt", { text: k }));
      list.appendChild(h("dd", null, v instanceof Node ? v : v == null || v === "" ? "—" : String(v)));
    }
    return list;
  }

  function badge(text, kind) {
    return h("span", { className: `tb-badge tb-badge--${kind || "neutral"}`, text });
  }

  function emptyRow(cols, text) {
    return h("tr", null, h("td", { className: "tb-empty", attrs: { colspan: cols }, text }));
  }

  /** Labelled form control with an optional hint and an inline error line. */
  function fieldBox(labelText, control, opts = {}) {
    if (!control.id) control.id = uid();
    const hintId = `${control.id}-hint`;
    const errId = `${control.id}-err`;
    const marker = h("span", { className: opts.required ? "tb-f__req" : "tb-f__opt", text: opts.required ? " *" : opts.optional ? " (optional)" : "" });
    const label = h("label", { className: "tb-f__label", attrs: { for: control.id } }, labelText, marker);
    const hint = h("p", { className: "tb-f__hint", attrs: { id: hintId, hidden: !opts.hint }, text: opts.hint || "" });
    const error = h("p", { className: "tb-f__error", attrs: { id: errId, "aria-live": "polite", hidden: true } });
    control.setAttribute("aria-describedby", `${hintId} ${errId}`);
    const wrap = h("div", { className: `tb-f${opts.wide ? " tb-f--wide" : ""}${opts.grow ? " tb-f--grow" : ""}` }, label, control, hint, error);
    wrap.tbControl = control;
    wrap.tbError = error;
    wrap.tbHint = hint;
    wrap.tbMarker = marker;
    return wrap;
  }

  function setError(wrap, msg) {
    if (!wrap || !wrap.tbError) return !msg;
    wrap.tbError.hidden = !msg;
    wrap.tbError.textContent = msg || "";
    wrap.classList.toggle("has-error", Boolean(msg));
    wrap.tbControl.classList.toggle("is-invalid", Boolean(msg));
    if (msg) wrap.tbControl.setAttribute("aria-invalid", "true");
    else wrap.tbControl.removeAttribute("aria-invalid");
    return !msg;
  }

  function setHint(wrap, text) {
    wrap.tbHint.textContent = text || "";
    wrap.tbHint.hidden = !text;
  }

  function setRequiredMarker(wrap, required, optional) {
    wrap.tbMarker.className = required ? "tb-f__req" : "tb-f__opt";
    wrap.tbMarker.textContent = required ? " *" : optional ? " (optional)" : "";
  }

  /** Validate on blur; once an error is shown, re-check while typing. */
  function liveValidate(wrap, check) {
    const c = wrap.tbControl;
    if (c.type !== "file") c.addEventListener("blur", () => setError(wrap, check()));
    c.addEventListener(c.tagName === "SELECT" || c.type === "file" ? "change" : "input", () => {
      if (wrap.classList.contains("has-error")) setError(wrap, check());
    });
  }

  function checkRow(input, text, hint) {
    return h("label", { className: "tb-check" }, input, h("span", { className: "tb-check__body" }, h("span", { className: "tb-check__text", text }), hint ? h("span", { className: "tb-f__hint", text: hint }) : null));
  }

  function formStatus(extraClass) {
    const base = `tb-form-status${extraClass ? ` ${extraClass}` : ""}`;
    const el = h("p", { className: base, attrs: { "aria-live": "polite", hidden: true } });
    el.set = (text, kind) => {
      el.hidden = !text;
      el.textContent = text || "";
      el.className = `${base}${kind ? ` tb-form-status--${kind}` : ""}`;
    };
    return el;
  }

  function nameProblem(value) {
    const v = String(value || "").trim();
    if (v.length < 3) return "Enter at least 3 characters.";
    if (v.length > 200) return "Use 200 characters or fewer.";
    return null;
  }

  function urlProblem(value, required) {
    const v = String(value || "").trim();
    if (!v) return required ? "Enter the official URL." : null;
    if (v.length > 2000 || !safeHttpUrl(v)) return "Enter a full web address that starts with http:// or https://";
    return null;
  }

  function pdfProblem(file) {
    if (!file) return null;
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") return "Choose a PDF file (.pdf).";
    const max = state.meta && state.meta.limits && state.meta.limits.maxPdfBytes;
    if (max && file.size > max) return `This PDF is too large. The limit is ${Math.floor(max / (1024 * 1024))} MB.`;
    return null;
  }

  function pdfLimitText() {
    const max = state.meta && state.meta.limits && state.meta.limits.maxPdfBytes;
    return max ? ` Up to ${Math.floor(max / (1024 * 1024))} MB.` : "";
  }

  /** Read-only progress strip, or clickable step navigation when onSelect is given. */
  function stepper(steps, current, onSelect) {
    const items = new Map();
    const nav = h("nav", { className: `tb-steps${onSelect ? " tb-steps--nav" : ""}`, attrs: { "aria-label": "Steps" } });
    steps.forEach((s, i) => {
      const note = h("span", { className: "tb-step__note", text: s.note || "" });
      const el = h(
        onSelect ? "button" : "div",
        { className: "tb-step", attrs: onSelect ? { type: "button" } : null, on: onSelect ? { click: () => onSelect(s.key) } : null },
        h("span", { className: "tb-step__no", attrs: { "aria-hidden": "true" }, text: String(i + 1) }),
        h("span", { className: "tb-step__body" }, h("span", { className: "tb-step__label", text: s.label }), note)
      );
      if (s.state) el.dataset.state = s.state;
      items.set(s.key, { el, note });
      nav.appendChild(el);
    });
    const ctl = {
      node: nav,
      setCurrent(key) {
        for (const [k, it] of items) {
          it.el.classList.toggle("is-current", k === key);
          if (k === key) it.el.setAttribute("aria-current", "step");
          else it.el.removeAttribute("aria-current");
        }
      },
      setNote(key, text, kind) {
        const it = items.get(key);
        if (!it) return;
        it.note.textContent = text || "";
        if (kind) it.el.dataset.state = kind;
        else delete it.el.dataset.state;
      }
    };
    ctl.setCurrent(current);
    return ctl;
  }

  /* ------------------------------------------------------------------ */
  /* routing                                                            */
  /* ------------------------------------------------------------------ */

  const VIEWS = ["Templates", "Template", "New", "Process", "Run", "Draft", "Suggestions", "Activity"];
  /** Focused screens: they replace the hub header and tabs, and are emptied when left. */
  const FOCUS_VIEWS = new Set(["Template", "New", "Run", "Draft"]);
  const hubHead = {};

  function show(view) {
    for (const v of VIEWS) {
      const el = document.getElementById(`tbView${v}`);
      if (!el) continue;
      el.hidden = v !== view;
      if (v !== view && FOCUS_VIEWS.has(v)) setChildren(el);
    }
    const tab = { Templates: "templates", Process: "process", Suggestions: "suggestions", Activity: "activity" }[view];
    document.querySelectorAll(".tb-tab").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
    if (!FOCUS_VIEWS.has(view)) setPageHead(null);
    if (state.view !== view) window.scrollTo({ top: 0 });
    state.view = view;
  }

  function captureHubHead() {
    const clone = (id) => [...document.getElementById(id).childNodes].map((n) => n.cloneNode(true));
    hubHead.eyebrow = clone("tbEyebrow");
    hubHead.title = document.getElementById("tbPageTitle").textContent;
    hubHead.intro = clone("tbPageIntro");
  }

  /**
   * Page header for the current screen. `null` restores the hub header (tabs + “New template”);
   * a context replaces title, intro, badges and actions, and hides the hub-only controls.
   * ctx: { mode, crumbs: [{ text, href? }], title, intro, badges: [Node], actions: [Node] }
   */
  function setPageHead(ctx) {
    const eyebrow = document.getElementById("tbEyebrow");
    const title = document.getElementById("tbPageTitle");
    const intro = document.getElementById("tbPageIntro");
    const badges = document.getElementById("tbHeadBadges");
    const actions = document.getElementById("tbHeadActions");
    const newBtn = document.getElementById("tbNewTemplateBtn");
    const tabs = document.querySelector(".tb-tabs");
    if (!eyebrow || !hubHead.eyebrow) return;
    document.body.dataset.tbMode = ctx ? ctx.mode : "hub";
    if (!ctx) {
      setChildren(eyebrow, hubHead.eyebrow.map((n) => n.cloneNode(true)));
      title.textContent = hubHead.title;
      setChildren(intro, hubHead.intro.map((n) => n.cloneNode(true)));
      intro.hidden = !hubHead.intro.length;
      setChildren(badges);
      badges.hidden = true;
      setChildren(actions);
      newBtn.hidden = false;
      if (tabs) tabs.hidden = false;
      document.title = "Template Builder";
      return;
    }
    const crumbs = [{ text: "Template Builder", href: "#templates" }, ...(ctx.crumbs || [])];
    setChildren(
      eyebrow,
      crumbs.flatMap((c, i) => [i ? h("span", { className: "tb-crumb-sep", attrs: { "aria-hidden": "true" }, text: " › " }) : null, c.href ? h("a", { className: "tb-crumb-link", attrs: { href: c.href }, text: c.text }) : h("span", { text: c.text })])
    );
    title.textContent = ctx.title;
    setChildren(intro, ctx.intro || "");
    intro.hidden = !ctx.intro;
    setChildren(badges, ctx.badges || []);
    badges.hidden = !(ctx.badges && ctx.badges.length);
    setChildren(actions, ctx.actions || []);
    newBtn.hidden = true;
    if (tabs) tabs.hidden = true;
    document.title = `${ctx.title} · Template Builder`;
  }

  /** Marks the current screen as holding input that a hash change would throw away. */
  function setUnsaved(on, text) {
    state.unsaved = Boolean(on);
    state.unsavedText = on ? text || null : null;
  }

  function go(hash, flashText, flashKind) {
    state.flash = flashText ? { text: flashText, kind: flashKind || "info" } : null;
    if (window.location.hash === hash) route();
    else window.location.hash = hash;
  }

  async function route() {
    const raw = window.location.hash;
    if (state.unsaved && raw !== state.hash) {
      if (!window.confirm(state.unsavedText || "This template has unsaved field changes. Leave and discard them?")) {
        history.replaceState(null, "", state.hash || "#templates");
        return;
      }
    }
    setUnsaved(false);
    state.hash = raw;
    state.routeSeq += 1;
    state.editorKeep = null;
    message("");
    if (state.flash) {
      message(state.flash.text, state.flash.kind);
      state.flash = null;
    }
    const hash = decodeURIComponent(raw.replace(/^#/, ""));
    const [head, ...rest] = hash.split("&");
    const [key, value] = head.split("=");
    const extra = new URLSearchParams(rest.join("&"));
    if (key === "template" && value) {
      const [ref, step] = value.split("/");
      if (step === "test") state.editorStep[ref] = "test";
      return openTemplate(ref);
    }
    if (key === "new") return openNewTemplate(value || "");
    if (key === "run" && value) return openRun(value);
    if (key === "draft" && value) return openDraft(value, { field: extra.get("field"), focus: extra.get("focus") });
    if (key === "process") return openProcess();
    if (key === "suggestions") return openSuggestions();
    if (key === "activity") return openActivity();
    return openTemplates();
  }

  /** True while the route that started a request is still the one on screen. */
  function routeIsCurrent(seq) {
    return seq === state.routeSeq;
  }

  /* ------------------------------------------------------------------ */
  /* status strip                                                       */
  /* ------------------------------------------------------------------ */

  function renderStatus() {
    const el = document.getElementById("tbStatus");
    if (!el || !state.meta) return;
    const m = state.meta;
    const problems = [
      m.automation && m.automation.dormant ? null : badge("Automation: check Control Center", "warn"),
      m.automation && m.automation.autoPublishBlocked ? null : badge("Auto-Publish: CHECK", "danger"),
      m.tablesReady ? null : badge("Storage: migration not applied", "danger")
    ].filter(Boolean);
    el.hidden = !problems.length;
    if (!problems.length) return setChildren(el);
    setChildren(el, 
      h("div", { className: "tb-status__row" }, h("span", { className: "tb-status__label", text: "System" }), problems),
      m.tablesReady ? null : h("p", { className: "tb-small tb-small--warn", text: "Run `npm run migrate:template-builder:local` (local database only) to enable saving templates and previews." })
    );
  }

  /* ------------------------------------------------------------------ */
  /* templates list                                                     */
  /* ------------------------------------------------------------------ */

  const FILTER_IDS = ["tbSearch", "tbFilterFamily", "tbFilterScope", "tbFilterStatus"];

  function kindLabel(t) {
    if (t.system) return "Universal (built-in)";
    return t.scope === "source_profile" ? "Source profile" : "Universal";
  }

  const STATUS_TEXT = { active: "Active", draft: "Draft", disabled: "Disabled" };

  function statusBadge(t) {
    if (t.system) return t.overriddenByActiveUniversal ? badge("Built-in (replaced)", "neutral") : badge("Active (built-in)", "ok");
    if (t.archivedAt) return badge("Archived", "neutral");
    return badge(STATUS_TEXT[t.status] || t.status, t.status === "active" ? "ok" : t.status === "disabled" ? "danger" : "warn");
  }

  function ownerBadge(t) {
    return t.system ? badge("Built-in · System (read-only)", "info") : badge("My template", "neutral");
  }

  function templateNextStep(t) {
    if (t.system) return t.overriddenByActiveUniversal ? "Your active universal template is used instead" : "Used when no saved template applies";
    if (t.archivedAt) return "Kept for history · not used for new PDFs";
    if (t.status === "disabled") return "Not used for new PDFs";
    if (t.status === "active") {
      return t.latestVersionNo > t.activeVersionNo ? "In use · a newer draft version still needs a test" : "In use for new PDFs";
    }
    if (!t.lastTest) return "Next: test it on a sample PDF";
    return t.lastTest.eligible ? "Next: activate this version" : "Next: fix the fields, save and test again";
  }

  function statusCell(t) {
    return h("span", { className: "tb-stack" }, statusBadge(t), h("span", { className: "admin-next-step", text: templateNextStep(t) }));
  }

  function lastTestNode(t) {
    if (!t.lastTest) return t.system ? h("span", { className: "tb-muted", text: "—" }) : badge("Not tested", "neutral");
    return h("span", { className: "tb-stack" }, badge(t.lastTest.eligible ? "Eligible" : "Not eligible", t.lastTest.eligible ? "ok" : "warn"), h("span", { className: "tb-cell-sub", text: fmtDate(t.lastTest.at) }));
  }

  function versionText(t) {
    if (t.system) return t.versionLabel;
    if (t.activeVersionNo) return `v${t.activeVersionNo} active${t.latestVersionNo > t.activeVersionNo ? ` · v${t.latestVersionNo} draft` : ""}`;
    if (t.latestVersionNo) return `v${t.latestVersionNo}${t.status === "disabled" ? " · retired" : " draft"}`;
    return "—";
  }

  function filtersActive() {
    return FILTER_IDS.some((id) => document.getElementById(id).value.trim());
  }

  function clearFilters() {
    FILTER_IDS.forEach((id) => (document.getElementById(id).value = ""));
    state.list.page = 1;
    openTemplates();
  }

  /** duplicated_from is "system:<FAMILY>" for a built-in base, or "db:<id>@v<n>" for a saved one. */
  function originNode(from) {
    const s = String(from || "");
    if (s.startsWith("system:")) {
      const name = state.templateNames[s] || `Universal — ${familyLabel(s.slice(7))}`;
      return h("a", { attrs: { href: `#template=${s}` }, text: `${name} (built-in)` });
    }
    const m = s.match(/^db:(\d+)(?:@v(\d+))?$/);
    if (!m) return h("span", { text: s });
    const name = state.templateNames[`db:${m[1]}`] || `Template #${m[1]}`;
    return h("a", { attrs: { href: `#template=${m[1]}` }, text: `${name}${m[2] ? ` v${m[2]}` : ""}` });
  }

  function closeMenus(except) {
    document.querySelectorAll("details.tb-more[open]").forEach((d) => {
      if (d !== except) d.open = false;
    });
  }

  function moreMenu(items) {
    const menu = h(
      "details",
      { className: "tb-more" },
      h("summary", { className: "header-action-btn header-action-btn--sm header-action-btn--ghost tb-more__toggle", attrs: { title: "More actions", "aria-label": "More actions" }, text: "⋯" }),
      h("div", { className: "tb-more__menu", attrs: { role: "menu" } }, items)
    );
    // Fixed position: the table wrapper scrolls horizontally and would clip an absolute menu.
    menu.addEventListener("toggle", () => {
      if (!menu.open) return;
      closeMenus(menu);
      const r = menu.firstElementChild.getBoundingClientRect();
      const list = menu.lastElementChild;
      const { width, height } = list.getBoundingClientRect();
      const left = r.right - width >= 8 ? r.right - width : Math.min(r.left, window.innerWidth - width - 8);
      list.style.left = `${Math.max(8, left)}px`;
      list.style.top = `${r.bottom + 4}px`;
      if (r.bottom + 4 + height > window.innerHeight && r.top - 4 - height > 0) list.style.top = `${r.top - 4 - height}px`;
    });
    return menu;
  }

  function menuItem(text, opts = {}) {
    const onClick = opts.onClick
      ? (e) => {
          const menu = e.currentTarget.closest("details");
          if (menu) menu.open = false;
          opts.onClick();
        }
      : null;
    return h(
      "button",
      { className: `tb-more__item${opts.danger ? " tb-more__item--danger" : ""}`, attrs: { type: "button", role: "menuitem", title: opts.title || null }, disabled: opts.disabled, on: onClick ? { click: onClick } : null },
      h("span", { text }),
      opts.note ? h("span", { className: "tb-more__note", text: opts.note }) : null
    );
  }

  function archiveMenuItem(t, after) {
    if (t.status === "active") return menuItem("Archive", { disabled: true, note: "Disable first", title: "An active template is in use for new PDFs. Disable it, then archive it." });
    if (!state.meta.archiveReady) return menuItem("Archive", { disabled: true, note: "Archive migration not applied", title: "Run npm run migrate:template-builder:local (local database only)." });
    return menuItem("Archive…", { danger: true, note: "Removes it from this list · history is kept", onClick: () => archiveTemplate(t, after) });
  }

  async function archiveTemplate(t, after) {
    const ok = await confirmTyped(
      `Archive ${t.name}?`,
      "It is removed from the template list and can no longer be edited, tested or activated. Its versions, test runs, drafts and audit history are kept, and it can still be opened from Status → Archived.",
      "ARCHIVE",
      "Archive"
    );
    if (!ok) return;
    const r = await api("POST", `${API}/templates/${t.id}/archive`, { confirm: true });
    if (!r.ok) return toast(errorText(r), "error");
    toast("Template archived");
    after();
  }

  function rowActions(t, href) {
    if (t.system) {
      return h(
        "div",
        { className: "tb-row-actions" },
        linkButton("View", href),
        button("Customise (make a copy)", { variant: "primary", onClick: () => duplicate(t) }),
        h("span", { className: "tb-row-lock", attrs: { title: "System template, can't be deleted", "aria-label": "System template, can't be deleted", tabindex: "0" }, text: "Protected" })
      );
    }
    const key = String(t.id);
    const more = [menuItem("Duplicate", { onClick: () => duplicate(t) })];
    if (t.archivedAt) return h("div", { className: "tb-row-actions" }, linkButton("View", href), moreMenu(more));
    more.push(archiveMenuItem(t, openTemplates));
    const edit = linkButton("Edit", href, "primary");
    edit.addEventListener("click", () => delete state.editorStep[key]);
    return h("div", { className: "tb-row-actions" }, edit, linkButton("Test", `${href}/test`), moreMenu(more));
  }

  function templateRow(t) {
    const ref = t.ref.replace(/^db:/, "");
    const href = `#template=${ref}`;
    return h(
      "tr",
      { className: t.system ? "is-system" : t.archivedAt ? "is-archived" : "" },
      h(
        "td",
        { className: "tb-cell-name", attrs: { "data-label": "Template" } },
        h("a", { className: "tb-name-link", attrs: { href }, text: t.name }),
        h("span", { className: "tb-cell-badges" }, ownerBadge(t)),
        !t.system && t.duplicatedFrom ? h("span", { className: "tb-cell-sub" }, "Copied from: ", originNode(t.duplicatedFrom)) : null,
        h("span", { className: "tb-cell-sub tb-mono", text: t.templateKey })
      ),
      h("td", { attrs: { "data-label": "Source" }, text: t.system ? "All sources" : t.sourceName || t.sourceHost || "All sources" }),
      h("td", { attrs: { "data-label": "Document type" }, text: familyLabel(t.documentFamily) }),
      h("td", { attrs: { "data-label": "Kind" }, text: kindLabel(t) }),
      h("td", { attrs: { "data-label": "Version" }, text: versionText(t) }),
      h("td", { attrs: { "data-label": "Status" } }, statusCell(t)),
      h("td", { attrs: { "data-label": "Last test" } }, lastTestNode(t)),
      h("td", { attrs: { "data-label": "Modified" }, text: fmtDate(t.updatedAt) }),
      h("td", { className: "tb-cell-actions", attrs: { "data-label": "" } }, rowActions(t, href))
    );
  }

  function groupRow(title, note) {
    return h("tr", { className: "tb-group-row" }, h("th", { attrs: { colspan: 9, scope: "rowgroup" } }, h("span", { className: "tb-group-row__title", text: title }), note ? h("span", { className: "tb-group-row__note", text: note }) : null));
  }

  async function openTemplates() {
    show("Templates");
    const tbody = document.getElementById("tbTemplateRows");
    const count = document.getElementById("tbListCount");
    document.getElementById("tbClearFilters").hidden = !filtersActive();
    setChildren(tbody, emptyRow(9, "Loading templates…"));
    const q = new URLSearchParams({
      search: document.getElementById("tbSearch").value.trim(),
      family: document.getElementById("tbFilterFamily").value,
      scope: document.getElementById("tbFilterScope").value,
      status: document.getElementById("tbFilterStatus").value,
      page: String(state.list.page || 1),
      limit: "25"
    });
    const r = await api("GET", `${API}/templates?${q}`);
    if (!r.ok) {
      setChildren(tbody, emptyRow(9, errorText(r)));
      count.textContent = "";
      return;
    }
    const data = r.body.data;
    const saved = data.templates || [];
    const system = data.system || [];
    for (const t of [...system, ...saved]) state.templateNames[t.ref] = t.name;
    const archivedView = document.getElementById("tbFilterStatus").value === "archived";
    const total = (data.pagination && data.pagination.total) || saved.length;
    count.textContent = `${total} saved template${total === 1 ? "" : "s"} · ${system.length} built-in${filtersActive() ? " · filtered" : ""}`;
    if (!saved.length && !system.length) {
      const actions = filtersActive() ? [button("Clear filters", { onClick: clearFilters })] : [button("+ New template", { variant: "primary", onClick: () => go("#new") })];
      setChildren(
        tbody,
        h(
          "tr",
          null,
          h("td", { className: "tb-empty-cell", attrs: { colspan: 9 } }, filtersActive() ? emptyState("No templates match these filters", "Try a different search, or clear the filters to see every template.", actions) : emptyState("No templates yet", "Create your first template. It starts from the universal fields for its document type.", actions))
        )
      );
    } else {
      const rows = [];
      if (data.tablesReady !== false) {
        if (archivedView) rows.push(groupRow("Archived templates", "Removed from the list · kept for history · can be viewed and copied"));
        else rows.push(groupRow("Your templates", "Created by admins · editable · drafts become live only after testing and activation"));
        if (saved.length) rows.push(...saved.map(templateRow));
        else rows.push(emptyRow(9, archivedView ? "No archived templates." : filtersActive() ? "No saved templates match these filters." : "No saved templates yet — use “New template”, or “Customise (make a copy)” on a built-in template below."));
      }
      if (system.length) {
        rows.push(groupRow("Built-in system templates", "Read-only · can't be deleted · always available as the fallback · use “Customise (make a copy)” to change one"));
        rows.push(...system.map(templateRow));
      }
      setChildren(tbody, ...rows);
    }
    renderPager(data.pagination);
    if (!data.tablesReady) message("Saved templates are unavailable until the local migration is applied; built-in templates are shown.", "warn");
  }

  function renderPager(p) {
    const el = document.getElementById("tbPager");
    if (!el) return;
    if (!p) return setChildren(el);
    const pages = Math.max(1, Math.ceil((p.total || 0) / (p.limit || 25)));
    if (pages <= 1) return setChildren(el);
    setChildren(el, 
      button("← Previous", { variant: "ghost", disabled: p.page <= 1, onClick: () => ((state.list.page = p.page - 1), openTemplates()) }),
      h("span", { className: "tb-small", text: `Page ${p.page} of ${pages} · ${p.total} saved template(s)` }),
      button("Next →", { variant: "ghost", disabled: p.page >= pages, onClick: () => ((state.list.page = p.page + 1), openTemplates()) })
    );
  }

  async function duplicate(t) {
    const name = window.prompt("Name for the copy (at least 3 characters)", `${t.name} (copy)`);
    if (!name) return;
    if (nameProblem(name)) return toast(`Copy not created: ${nameProblem(name)}`, "error");
    const r = await api("POST", `${API}/templates/${encodeURIComponent(t.ref.replace(/^db:/, ""))}/duplicate`, { name });
    if (!r.ok) return toast(errorText(r), "error");
    toast("Draft copy created — it is not active until tested and activated.");
    state.editorStep[String(r.body.data.template.id)] = "fields";
    go(`#template=${r.body.data.template.id}`);
  }

  /* ------------------------------------------------------------------ */
  /* new template                                                       */
  /* ------------------------------------------------------------------ */

  function familyOptions(selected) {
    return state.meta.families.map((f) => h("option", { attrs: { value: f.key, selected: f.key === selected }, text: `${f.label} (${f.documentTypes.join(", ")})` }));
  }

  function editorSteps(system) {
    return system
      ? [
          { key: "details", label: "Overview" },
          { key: "fields", label: "Fields" },
          { key: "test", label: "Test with a PDF" }
        ]
      : [
          { key: "details", label: "Details & source" },
          { key: "fields", label: "Fields & rules" },
          { key: "test", label: "Test with a PDF" },
          { key: "versions", label: "Activate a version" }
        ];
  }

  const NEW_UNSAVED_TEXT = "The new template has not been created yet. Leave this page and discard what you entered?";

  /** #new — only the inputs needed to create a template; fields, tests and activation come after. */
  function openNewTemplate(prefill) {
    show("New");
    const view = document.getElementById("tbViewNew");
    setPageHead({
      mode: "new",
      crumbs: [{ text: "New template" }],
      title: "Create an Extraction Template",
      intro: "Start a new template that decides which fields are read from a kind of official PDF. Give it a name, choose the document type and where it applies — fields, testing and activation come after it is created.",
      badges: [badge("New · not created yet", "mode-new")]
    });
    const known = state.meta.families.some((f) => f.key === prefill);
    const name = h("input", { attrs: { type: "text", maxlength: 200, required: true, placeholder: "e.g. SSC notification — CHSL layout", autocomplete: "off" } });
    const family = h("select", { attrs: { required: true } }, option("", "Choose a document type…", !known), familyOptions(known ? prefill : null));
    const scope = h("select", null, option("universal", "Universal — every official source", true), option("source_profile", "Source profile — one official website", false));
    const sourceName = h("input", { attrs: { type: "text", maxlength: 200, placeholder: "e.g. Staff Selection Commission", autocomplete: "off" } });
    const sourceUrl = h("input", { attrs: { type: "url", maxlength: 2000, placeholder: "https://…", autocomplete: "off" } });
    const wName = fieldBox("Template name", name, { required: true, hint: "A clear name other admins will recognise. At least 3 characters." });
    const wFamily = fieldBox("Document type", family, { required: true, hint: "The kind of official PDF this template reads. It starts with the universal fields for this type and cannot be changed later." });
    const wScope = fieldBox("Applies to", scope, { required: true });
    const wSourceName = fieldBox("Official website name", sourceName, { optional: true, hint: "Shown in the template list." });
    const wSourceUrl = fieldBox("Official URL", sourceUrl, { required: true, hint: "A typed URL is not trusted on its own: its host must match a source already configured in Monitoring." });
    const status = formStatus();
    const submit = button("Create template & continue", { type: "submit", variant: "primary", size: "md" });
    const cancel = button("Cancel", { variant: "ghost", size: "md", onClick: () => go("#templates") });
    const isProfile = () => scope.value === "source_profile";
    const familyProblem = () => (family.value ? null : "Choose the document type this template reads.");
    const syncScope = () => {
      setHint(wScope, isProfile() ? "Used only for PDFs from one official website, before the universal template is tried." : "Used for every official source of this document type, unless a source profile matches first.");
      wSourceUrl.hidden = !isProfile();
      if (!isProfile()) setError(wSourceUrl, null);
    };
    scope.addEventListener("change", syncScope);
    syncScope();
    liveValidate(wName, () => nameProblem(name.value));
    liveValidate(wFamily, familyProblem);
    liveValidate(wSourceUrl, () => urlProblem(sourceUrl.value, isProfile()));

    const form = h(
      "form",
      { className: "tb-form", attrs: { novalidate: true, "aria-label": "Create an extraction template" }, on: { submit: onSubmit, input: markEntered, change: markEntered } },
      h("fieldset", { className: "tb-fieldset" }, h("legend", { className: "tb-fieldset__legend", text: "What it reads" }), h("div", { className: "tb-fgrid" }, wName, wFamily)),
      h("fieldset", { className: "tb-fieldset" }, h("legend", { className: "tb-fieldset__legend", text: "Where it applies" }), h("div", { className: "tb-fgrid" }, wScope, wSourceName, wSourceUrl)),
      status,
      h("div", { className: "tb-form-actions" }, cancel, submit)
    );
    setChildren(view, panel(null, null, form));
    name.focus();

    function markEntered() {
      const entered = Boolean(name.value.trim() || sourceName.value.trim() || sourceUrl.value.trim() || (family.value && !known) || isProfile());
      setUnsaved(entered, NEW_UNSAVED_TEXT);
    }

    async function onSubmit(e) {
      e.preventDefault();
      const ok = [setError(wName, nameProblem(name.value)), setError(wFamily, familyProblem()), setError(wSourceUrl, isProfile() ? urlProblem(sourceUrl.value, true) : null)].every(Boolean);
      if (!ok) {
        status.set("The template was not created. Please fix the highlighted fields.", "error");
        (view.querySelector(".tb-f.has-error input, .tb-f.has-error select") || name).focus();
        return;
      }
      status.set("");
      const seq = state.routeSeq;
      await busy(submit, async () => {
        status.set("Creating the draft template…");
        const r = await api("POST", `${API}/templates`, { name: name.value.trim(), documentFamily: family.value, scope: scope.value, sourceName: sourceName.value.trim() || null, sourceUrl: isProfile() ? sourceUrl.value.trim() || null : null });
        if (!r.ok) {
          status.set(`The template was not created: ${errorText(r)}`, "error");
          return;
        }
        toast("Draft template created — next, configure its fields");
        state.editorStep[String(r.body.data.template.id)] = "fields";
        if (!routeIsCurrent(seq)) return;
        setUnsaved(false);
        go(`#template=${r.body.data.template.id}`);
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* template editor                                                    */
  /* ------------------------------------------------------------------ */

  function cloneDef(def) {
    return JSON.parse(JSON.stringify(def || { fields: [], tableRules: { validateTotals: true, headerAliases: [] }, extractionHints: "" }));
  }

  function linesOf(text) {
    return String(text || "")
      .split(/\n|,(?![^()]*\))/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function isRegistryKey(key) {
    return Boolean(state.meta && state.meta.registry.some((x) => x.key === key));
  }

  /** "1-3, 5" → [1, 2, 3, 5] (at most 50 pages; ranges up to 200 pages). */
  function parsePageList(text) {
    const out = new Set();
    for (const part of String(text || "").split(/[,\s]+/)) {
      const m = /^(\d{1,4})(?:-(\d{1,4}))?$/.exec(part.trim());
      if (!m) continue;
      const a = Number(m[1]);
      const b = m[2] ? Number(m[2]) : a;
      if (a < 1 || b < a || b - a > 200) continue;
      for (let p = a; p <= b && out.size < 50; p += 1) out.add(p);
    }
    return [...out].sort((x, y) => x - y);
  }

  function pageListText(pages) {
    const list = (pages || []).map(Number).filter((n) => n > 0).sort((a, b) => a - b);
    const parts = [];
    for (let i = 0; i < list.length; i += 1) {
      let j = i;
      while (j + 1 < list.length && list[j + 1] === list[j] + 1) j += 1;
      parts.push(j > i ? `${list[i]}-${list[j]}` : String(list[i]));
      i = j;
    }
    return parts.join(", ");
  }

  function fieldProblems(f) {
    const p = {};
    if (!String(f.label || "").trim()) p.label = "Enter a label.";
    const aliases = f.aliases || [];
    if (aliases.some((a) => a.length < 2 || a.length > 120)) p.aliases = "Each PDF label must be 2–120 characters.";
    else if (f.source !== "manual" && !isRegistryKey(f.sourceKey || f.key) && !aliases.length) p.aliases = "This custom field needs at least one PDF label — or set “Where the value comes from” to Manual.";
    if (f.requirement === "required" && f.requiredGroup && !FIELD_KEY_RE.test(f.requiredGroup)) p.requiredGroup = "Use lowercase letters, digits and _ (2–64 characters, starting with a letter).";
    const v = f.validation || {};
    if (v.pattern) {
      if (v.pattern.length > 200) p.pattern = SERVER_MESSAGE_TEXT.pattern_too_long;
      else {
        try {
          new RegExp(v.pattern, "u");
        } catch {
          p.pattern = SERVER_MESSAGE_TEXT.pattern_invalid;
        }
      }
    }
    if (v.min != null && v.max != null && v.min > v.max) p.range = "The minimum is greater than the maximum.";
    if ((v.allowedHosts || []).some((x) => !HOST_RE.test(x))) p.hosts = "Enter host names only, e.g. ssc.gov.in (no https:// or paths).";
    if ((v.allowedHosts || []).length > 20) p.hosts = "Up to 20 hosts.";
    return p;
  }

  function definitionProblems(def) {
    const out = [];
    const max = (state.meta.limits && state.meta.limits.maxFields) || 120;
    if (!def.fields.length) out.push("Add at least one field.");
    else if (!def.fields.some((f) => f.enabled)) out.push("Turn on “Use” for at least one field.");
    if (def.fields.length > max) out.push(`A template can have at most ${max} fields.`);
    const ha = (def.tableRules && def.tableRules.headerAliases) || [];
    if (ha.some((x) => x.length > 80)) out.push("Table header labels must be 80 characters or fewer each.");
    return out;
  }

  /** One field rule as an expandable card. Mutates `field` in place, exactly like the old table editor. */
  function fieldCard(field, o) {
    const v = field.validation || (field.validation = {});
    const dis = o.readOnly ? { disabled: true } : {};
    const bodyId = uid("field");
    let serverErrors = [];
    let problemCount = 0;
    let firstProblem = "";

    const useBox = h("input", { attrs: { type: "checkbox", "aria-label": `Use ${field.label || field.key}` }, checked: field.enabled, ...dis });
    const nameEl = h("span", { className: "tb-fcard__name" });
    const tagsEl = h("span", { className: "tb-fcard__tags" });
    const errBadge = h("span", { className: "tb-fcard__err", attrs: { hidden: true } });
    const chevron = h("span", { className: "tb-fcard__chev", attrs: { "aria-hidden": "true" }, text: "▸" });
    const toggle = h("button", { className: "tb-fcard__toggle", attrs: { type: "button", "aria-expanded": "false", "aria-controls": bodyId } }, chevron, h("span", { className: "tb-fcard__summary" }, h("span", { className: "tb-fcard__titleline" }, nameEl, h("code", { className: "tb-key tb-key--inline", text: field.key })), tagsEl));
    const head = h("div", { className: "tb-fcard__head" }, h("label", { className: "tb-switch", attrs: { title: "Read this field from PDFs" } }, useBox, h("span", { text: "Use" })), toggle, errBadge);

    const label = h("input", { attrs: { type: "text", maxlength: 120 }, value: field.label, ...dis });
    const type = h("select", dis, state.meta.fieldTypes.map((t) => option(t, TYPE_TEXT[t] || t, t === field.type)));
    const req = h("select", dis, option("required", "Required", field.requirement === "required"), option("optional", "Optional", field.requirement !== "required"));
    const group = h("input", { attrs: { type: "text", maxlength: 64, placeholder: "e.g. apply_link", spellcheck: "false" }, value: field.requiredGroup || "", ...dis });
    const source = h("select", dis, state.meta.fieldSources.map((s) => option(s, SOURCE_TEXT[s] || s, s === field.source)));
    const aliases = h("textarea", { attrs: { rows: 3, maxlength: 2400, placeholder: "One label per line, e.g.\nLast Date of Application" }, value: (field.aliases || []).join("\n"), ...dis });
    const hints = h("textarea", { attrs: { rows: 2, maxlength: 500, placeholder: "e.g. Use the date printed in the schedule table" }, value: field.hints || "", ...dis });
    const pattern = h("input", { attrs: { type: "text", maxlength: 200, placeholder: "e.g. ^[A-Z0-9/-]+$", spellcheck: "false" }, value: v.pattern || "", ...dis });
    const min = h("input", { attrs: { type: "number", placeholder: "No minimum" }, value: v.min != null ? v.min : "", ...dis });
    const max = h("input", { attrs: { type: "number", placeholder: "No maximum" }, value: v.max != null ? v.max : "", ...dis });
    const hosts = h("input", { attrs: { type: "text", placeholder: "e.g. ssc.gov.in, upsc.gov.in", spellcheck: "false" }, value: (v.allowedHosts || []).join(", "), ...dis });
    const pageHintsInput = h("input", { attrs: { type: "text", maxlength: 120, placeholder: "e.g. 1-3, 5", spellcheck: "false" }, value: pageListText(field.pageHints), ...dis });
    const keywordsInput = h("input", { attrs: { type: "text", maxlength: 600, placeholder: "e.g. online, application" }, value: (field.keywords || []).join(", "), ...dis });

    const wLabel = fieldBox("Label", label, { required: true, hint: "The name reviewers see." });
    const wType = fieldBox("Value type", type, { hint: "Used to check the value, e.g. a real date or amount." });
    const wReq = fieldBox("Required?", req, { hint: "Required fields block publishing until verified, corrected or excused." });
    const wGroup = fieldBox("One-of group", group, { optional: true, hint: "Only for required fields: give several fields the same group name when any one of them is enough." });
    const wSource = fieldBox("Where the value comes from", source, { hint: SOURCE_HINT[field.source] || "" });
    const wAliases = fieldBox("PDF labels to look for", aliases, { wide: true, optional: true, hint: "Words printed in the PDF next to this value, one per line (up to 20)." });
    const wHints = fieldBox("Extraction hint", hints, { wide: true, optional: true, hint: "A short note for reviewers. Hints never override validation." });
    const wPattern = fieldBox("Pattern (regular expression)", pattern, { optional: true, hint: "Technical: the value must match this pattern. Leave empty if unsure." });
    const wMin = fieldBox("Minimum", min, { optional: true, hint: "For numbers, amounts, ages and years." });
    const wMax = fieldBox("Maximum", max, { optional: true });
    const wHosts = fieldBox("Allowed website hosts", hosts, { optional: true, hint: "For web links: only these hosts are accepted. Separate with commas." });
    const wPages = fieldBox("Look only on pages", pageHintsInput, { optional: true, hint: "Page numbers, e.g. 1-3, 5. A value found on another page is shown as a rejected candidate, never used." });
    const wKeywords = fieldBox("Words on the same line", keywordsInput, { optional: true, hint: "If set, one of these words must be on the value's line (e.g. “online” for the online application last date)." });

    const advSummary = h("summary", { text: "Advanced validation" });
    const advanced = h("details", { className: "tb-advanced" }, advSummary, h("div", { className: "tb-fgrid" }, wPattern, wMin, wMax, wHosts));
    const generalErr = h("p", { className: "tb-fcard__general", attrs: { hidden: true, "aria-live": "polite" } });
    const sourceNote = field.sourceKey && field.sourceKey !== field.key ? ` · reads ${field.sourceKey}` : "";
    const body = h(
      "div",
      { className: "tb-fcard__body", attrs: { id: bodyId, hidden: true } },
      generalErr,
      h("div", { className: "tb-fgrid" }, wLabel, wType, wReq, wGroup, wSource, wAliases, wHints),
      h("div", { className: "tb-fgrid" }, wPages, wKeywords),
      advanced,
      h("div", { className: "tb-fcard__foot" }, h("span", { className: "tb-small", text: `Field key: ${field.key}${sourceNote}${isRegistryKey(field.sourceKey || field.key) ? " · standard field" : " · custom field"}` }), o.onRemove ? button("Remove field", { variant: "danger", onClick: o.onRemove }) : null)
    );
    const root = h("div", { className: "tb-fcard" }, head, body);

    const bind = (el, evt, fn) =>
      el.addEventListener(evt, () => {
        serverErrors = [];
        fn(el);
        refresh();
        o.onChange();
      });
    bind(useBox, "change", (el) => (field.enabled = el.checked));
    bind(label, "input", (el) => (field.label = el.value.trim()));
    bind(type, "change", (el) => (field.type = el.value));
    bind(req, "change", (el) => (field.requirement = el.value));
    bind(group, "input", (el) => (field.requiredGroup = el.value.trim() || null));
    bind(source, "change", (el) => (field.source = el.value));
    bind(aliases, "input", (el) => (field.aliases = linesOf(el.value).slice(0, 20)));
    bind(hints, "input", (el) => (field.hints = el.value));
    bind(pattern, "input", (el) => (v.pattern = el.value || null));
    bind(min, "input", (el) => (v.min = el.value === "" ? null : Number(el.value)));
    bind(max, "input", (el) => (v.max = el.value === "" ? null : Number(el.value)));
    bind(hosts, "input", (el) => (v.allowedHosts = linesOf(el.value)));
    bind(pageHintsInput, "input", (el) => {
      const pages = parsePageList(el.value);
      if (pages.length) field.pageHints = pages;
      else delete field.pageHints;
    });
    bind(keywordsInput, "input", (el) => {
      const words = linesOf(el.value.replace(/,/g, "\n")).slice(0, 10);
      if (words.length) field.keywords = words;
      else delete field.keywords;
    });
    toggle.addEventListener("click", () => setOpen(body.hidden));

    function setOpen(open) {
      body.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      root.classList.toggle("is-open", open);
      chevron.textContent = open ? "▾" : "▸";
      if (o.onToggle) o.onToggle(open);
    }

    function validate() {
      const p = fieldProblems(field);
      const targets = { label: wLabel, aliases: wAliases, requiredGroup: wGroup, pattern: wPattern, range: wMin, hosts: wHosts };
      const msgs = { label: p.label, aliases: p.aliases, requiredGroup: p.requiredGroup, pattern: p.pattern, range: p.range, hosts: p.hosts };
      const general = [];
      for (const e of serverErrors) {
        if (e.target && !msgs[e.target]) msgs[e.target] = e.message;
        else if (!e.target) general.push(e.message);
      }
      problemCount = 0;
      firstProblem = "";
      for (const [k, w] of Object.entries(targets)) {
        setError(w, msgs[k]);
        if (msgs[k]) {
          problemCount += 1;
          firstProblem = firstProblem || msgs[k];
        }
      }
      generalErr.hidden = !general.length;
      generalErr.textContent = general.join(" ");
      problemCount += general.length;
      firstProblem = firstProblem || general[0] || "";
      errBadge.hidden = !problemCount;
      errBadge.textContent = problemCount === 1 ? "1 problem" : `${problemCount} problems`;
      root.classList.toggle("has-error", problemCount > 0);
      if (msgs.pattern || msgs.range || msgs.hosts) advanced.open = true;
      return problemCount;
    }

    function refresh() {
      nameEl.textContent = field.label || field.key;
      const aliasCount = (field.aliases || []).length;
      setChildren(
        tagsEl,
        badge(TYPE_TEXT[field.type] || field.type, "neutral"),
        field.requirement === "required" ? badge(field.requiredGroup ? `Required · one of “${field.requiredGroup}”` : "Required", "info") : badge("Optional", "neutral"),
        h("span", { className: "tb-fcard__meta", text: `${SOURCE_SHORT[field.source] || field.source} · ${aliasCount} PDF label${aliasCount === 1 ? "" : "s"}` })
      );
      root.classList.toggle("is-disabled", !field.enabled);
      group.disabled = Boolean(o.readOnly) || field.requirement !== "required";
      setHint(wSource, SOURCE_HINT[field.source] || "");
      const needsAliases = field.source !== "manual" && !isRegistryKey(field.sourceKey || field.key);
      setRequiredMarker(wAliases, needsAliases, !needsAliases);
      const advCount = [v.pattern, v.min != null ? 1 : null, v.max != null ? 1 : null, (v.allowedHosts || []).length ? 1 : null].filter(Boolean).length;
      advSummary.textContent = advCount ? `Advanced validation · ${advCount} rule${advCount === 1 ? "" : "s"} set` : "Advanced validation (optional)";
      return validate();
    }

    refresh();
    if (o.open) setOpen(true);
    root.tb = {
      field,
      validate,
      setOpen,
      problems: () => problemCount,
      firstProblem: () => firstProblem,
      focus: () => (o.readOnly ? toggle : label).focus(),
      setServerErrors(list) {
        serverErrors = list || [];
        validate();
        if (serverErrors.length) setOpen(true);
      },
      matches(q, mode) {
        const text = `${field.label} ${field.key} ${(field.aliases || []).join(" ")}`.toLowerCase();
        if (q && !text.includes(q)) return false;
        if (mode === "enabled") return Boolean(field.enabled);
        if (mode === "disabled") return !field.enabled;
        if (mode === "required") return field.requirement === "required";
        if (mode === "problems") return problemCount > 0;
        return true;
      }
    };
    return root;
  }

  function serverErrorsByField(errors) {
    const byIndex = new Map();
    const other = [];
    for (const e of errors || []) {
      const path = String(e.path || e.field || "").replace(/^definition\./, "");
      const msg = SERVER_MESSAGE_TEXT[e.message] || e.message;
      const m = path.match(/^fields\.(\d+)(?:\.(.+))?$/);
      if (!m) {
        other.push(path ? `${path}: ${msg}` : msg);
        continue;
      }
      const sub = m[2] || "";
      const target = /pattern/.test(sub) ? "pattern" : /allowedHosts/.test(sub) ? "hosts" : /^validation/.test(sub) ? "range" : /^aliases/.test(sub) ? "aliases" : sub === "label" ? "label" : sub === "requiredGroup" ? "requiredGroup" : null;
      const i = Number(m[1]);
      if (!byIndex.has(i)) byIndex.set(i, []);
      byIndex.get(i).push({ target, message: msg });
    }
    return { byIndex, other };
  }

  /** Step 2: field cards, add-field controls, table rules and the sticky save bar. */
  function fieldsEditor(ctx) {
    const { template, def, readOnly, draftVersion, editing } = ctx;
    const open = new Set(ctx.openKeys || []);
    let cards = [];
    let dirty = Boolean(ctx.startDirty);

    const listEl = h("div", { className: "tb-flist" });
    const noMatch = h("p", { className: "tb-empty", attrs: { hidden: true }, text: "No fields match this filter." });
    const stats = h("p", { className: "tb-fstats", attrs: { "aria-live": "polite" } });
    const search = h("input", { attrs: { type: "search", maxlength: 120, autocomplete: "off", placeholder: "Name, key or PDF label" } });
    const showSel = h("select", null, option("all", "All fields", true), option("enabled", "In use"), option("disabled", "Not in use"), option("required", "Required"), option("problems", "Needs attention"));
    search.addEventListener("input", applyFilter);
    showSel.addEventListener("change", applyFilter);

    const summary = h("div", { className: "tb-errsummary", attrs: { hidden: true, role: "alert", tabindex: "-1" } });

    function setDirty(value) {
      dirty = value;
      state.unsaved = value;
      updateSavebar();
      if (ctx.onDirty) ctx.onDirty(value);
    }
    function changed() {
      setDirty(true);
      updateStats();
    }

    function renderCards() {
      cards = def.fields.map((f, i) =>
        fieldCard(f, {
          readOnly,
          open: open.has(f.key),
          onToggle: (isOpen) => (isOpen ? open.add(f.key) : open.delete(f.key)),
          onChange: changed,
          onRemove: readOnly ? null : () => removeField(i)
        })
      );
      setChildren(listEl, cards.length ? cards : emptyState("No fields yet", readOnly ? null : "Add a standard or custom field below.", null));
      applyFilter();
      updateStats();
      if (fillRegistry) fillRegistry();
    }

    function applyFilter() {
      const q = search.value.trim().toLowerCase();
      const mode = showSel.value;
      let shown = 0;
      for (const c of cards) {
        const ok = c.tb.matches(q, mode);
        c.hidden = !ok;
        if (ok) shown += 1;
      }
      noMatch.hidden = shown > 0 || !cards.length;
    }

    function updateStats() {
      const total = def.fields.length;
      const inUse = def.fields.filter((f) => f.enabled).length;
      const required = def.fields.filter((f) => f.enabled && f.requirement === "required").length;
      const problems = cards.filter((c) => c.tb.problems() > 0).length;
      setChildren(stats, h("strong", { text: `${total} field${total === 1 ? "" : "s"}` }), ` · ${inUse} in use · ${required} required`, problems ? h("span", { className: "tb-fstats__bad", text: ` · ${problems} need${problems === 1 ? "s" : ""} attention` }) : null);
      if (ctx.onStats) ctx.onStats({ total, inUse, problems });
    }

    async function removeField(i) {
      const f = def.fields[i];
      const ok = await confirmSimple(`Remove “${f.label || f.key}”?`, "The field is removed from this draft when you save. Saved versions are not changed.", "Remove field", "danger");
      if (!ok) return;
      def.fields.splice(i, 1);
      open.delete(f.key);
      renderCards();
      changed();
    }

    function openCard(c) {
      c.tb.setOpen(true);
      if (c.hidden) {
        search.value = "";
        showSel.value = "all";
        applyFilter();
      }
      c.scrollIntoView({ behavior: "smooth", block: "center" });
      setTimeout(() => c.tb.focus(), 250);
    }

    function showSummary(title, items) {
      setChildren(
        summary,
        h("p", { className: "tb-errsummary__title", text: title }),
        items.length
          ? h(
              "ul",
              { className: "tb-errsummary__list" },
              items.map((it) => h("li", null, it.card ? h("button", { className: "tb-errsummary__link", attrs: { type: "button" }, text: it.text, on: { click: () => openCard(it.card) } }) : h("span", { text: it.text })))
            )
          : null
      );
      summary.hidden = false;
      summary.focus({ preventScroll: true });
      summary.scrollIntoView({ behavior: "smooth", block: "center" });
    }

    /* add field */
    let fillRegistry = null;
    function addFieldSection() {
      const family = template.documentFamily;
      const reg = h("select");
      fillRegistry = () => {
        const present = new Set(def.fields.map((f) => f.key));
        const avail = state.meta.registry.filter((x) => !present.has(x.key));
        const fits = avail.filter((x) => x.families.includes(family));
        const other = avail.filter((x) => !x.families.includes(family));
        setChildren(
          reg,
          option("", avail.length ? "Choose a standard field…" : "All standard fields are already added", true),
          fits.length ? h("optgroup", { attrs: { label: `Suggested for ${familyLabel(family)}` } }, fits.map((x) => option(x.key, `${x.label} (${x.key})`))) : null,
          other.length ? h("optgroup", { attrs: { label: "Other document types" } }, other.map((x) => option(x.key, `${x.label} (${x.key})`))) : null
        );
      };
      const customKey = h("input", { attrs: { type: "text", maxlength: 64, placeholder: "e.g. interview_venue", spellcheck: "false", autocomplete: "off" } });
      const customLabel = h("input", { attrs: { type: "text", maxlength: 120, placeholder: "e.g. Interview venue" } });
      const wReg = fieldBox("Standard field", reg, { grow: true, hint: "Standard fields already know their usual PDF labels." });
      const wKey = fieldBox("Custom field key", customKey, { hint: "Lowercase letters, digits and _, starting with a letter. Cannot be changed later." });
      const wCLabel = fieldBox("Custom field label", customLabel, { optional: true, hint: "Shown to reviewers. Defaults to the key." });
      const maxFields = (state.meta.limits && state.meta.limits.maxFields) || 120;
      const added = (key) => {
        open.add(key);
        renderCards();
        changed();
        const c = cards.find((x) => x.tb.field.key === key);
        if (c) openCard(c);
      };
      const addReg = button("Add field", {
        onClick: () => {
          const e = state.meta.registry.find((x) => x.key === reg.value);
          if (!e) return setError(wReg, "Choose a field to add.");
          if (def.fields.length >= maxFields) return setError(wReg, `A template can have at most ${maxFields} fields.`);
          setError(wReg, null);
          def.fields.push({ key: e.key, label: e.label, type: e.type, source: e.source, sourceKey: e.key, requirement: "optional", requiredGroup: null, enabled: true, aliases: [...e.aliases], hints: e.hint || "", validation: {} });
          added(e.key);
          toast(`“${e.label}” added as an optional field`);
        }
      });
      const keyProblem = () => {
        const key = customKey.value.trim();
        if (!key) return "Enter a key for the custom field.";
        if (!FIELD_KEY_RE.test(key)) return "Use lowercase letters, digits and _ (2–64 characters, starting with a letter).";
        if (def.fields.some((f) => f.key === key)) return "A field with this key already exists in this template.";
        return null;
      };
      liveValidate(wKey, keyProblem);
      const addCustom = button("Add custom field", {
        onClick: () => {
          if (!setError(wKey, keyProblem())) return customKey.focus();
          if (def.fields.length >= maxFields) return setError(wKey, `A template can have at most ${maxFields} fields.`);
          const key = customKey.value.trim();
          def.fields.push({ key, label: customLabel.value.trim() || key, type: "text", source: "facts", sourceKey: key, requirement: "optional", requiredGroup: null, enabled: true, aliases: [], hints: "", validation: {} });
          customKey.value = "";
          customLabel.value = "";
          added(key);
          toast("Custom field added — add at least one PDF label (alias), or set its source to Manual.");
        }
      });
      return h(
        "div",
        { className: "tb-addfield" },
        h("h4", { className: "tb-addfield__title", text: "Add a field" }),
        h("div", { className: "tb-addfield__row" }, wReg, h("div", { className: "tb-addfield__btn" }, addReg)),
        h("p", { className: "tb-addfield__or", text: "or create a custom field" }),
        h("div", { className: "tb-addfield__row" }, wKey, wCLabel, h("div", { className: "tb-addfield__btn" }, addCustom))
      );
    }

    /* table rules + template notes */
    const rules = () => def.tableRules || (def.tableRules = { validateTotals: true, headerAliases: [] });
    const validateTotals = h("input", { attrs: { type: "checkbox" }, checked: def.tableRules && def.tableRules.validateTotals !== false, disabled: readOnly });
    validateTotals.addEventListener("change", () => {
      rules().validateTotals = validateTotals.checked;
      changed();
    });
    const headerAliases = h("textarea", { attrs: { rows: 3, maxlength: 2400, placeholder: "e.g. Category-wise vacancies" }, value: ((def.tableRules && def.tableRules.headerAliases) || []).join("\n"), disabled: readOnly });
    headerAliases.addEventListener("input", () => {
      rules().headerAliases = linesOf(headerAliases.value).slice(0, 30);
      changed();
    });
    const hints = h("textarea", { attrs: { rows: 3, maxlength: 2000, placeholder: "Notes for reviewers / a future approved AI provider." }, value: def.extractionHints || "", disabled: readOnly });
    hints.addEventListener("input", () => {
      def.extractionHints = hints.value;
      changed();
    });
    const hasRules = (def.tableRules && (def.tableRules.headerAliases || []).length) || def.extractionHints;
    const rulesSection = h(
      "details",
      { className: "tb-advanced tb-advanced--block", attrs: { open: hasRules ? true : null } },
      h("summary", { text: "Table rules & template notes" }),
      h(
        "div",
        { className: "tb-advanced__body" },
      checkRow(validateTotals, "Check vacancy table totals before using table values (recommended)", "Table values are used only when the row and column totals add up. When off, tables are shown for reference only and a person enters the values."),
      h("div", { className: "tb-fgrid" }, fieldBox("Table headings", headerAliases, { optional: true, hint: "If set, only a vacancy table printed under one of these headings (one per line, up to 30) is used for table fields; other tables are shown for reference." }), fieldBox("Extraction hints", hints, { optional: true, hint: "Shown to reviewers with every preview. Hints never override validation." }))
      )
    );

    /* save bar */
    const changeNote = h("input", { attrs: { type: "text", maxlength: 1000, placeholder: "What changed? (optional)", "aria-label": "Change note" }, disabled: readOnly });
    const saveBtn = button(draftVersion ? `Save draft v${draftVersion.versionNo}` : "Save as new draft version", { variant: "primary", size: "md", disabled: readOnly, onClick: () => save() });
    const discardBtn = button("Discard changes", { variant: "ghost", size: "md", onClick: () => discard() });
    const saveState = h("span", { className: "tb-savebar__state" });
    const saveInfo = draftVersion ? `Saves into draft v${draftVersion.versionNo}.` : `Viewing v${editing.versionNo} (${editing.state}). Saving creates a new draft version; live PDFs are unaffected until you activate it.`;
    const savebar = h("div", { className: "tb-savebar" }, h("div", { className: "tb-savebar__info" }, saveState, h("span", { className: "tb-small", text: saveInfo })), changeNote, h("div", { className: "tb-savebar__btns" }, discardBtn, saveBtn));
    function updateSavebar() {
      saveState.textContent = dirty ? "Unsaved changes" : "No unsaved changes";
      savebar.classList.toggle("is-dirty", dirty);
      discardBtn.disabled = !dirty;
    }

    async function discard() {
      const ok = await confirmSimple("Discard unsaved changes?", "The fields go back to the last saved version.", "Discard changes", "danger");
      if (!ok) return;
      setDirty(false);
      ctx.onDiscard();
    }

    async function save() {
      const bad = cards.filter((c) => c.tb.validate() > 0);
      const defProblems = definitionProblems(def);
      updateStats();
      if (bad.length || defProblems.length) {
        showSummary("Please fix these before saving:", [...defProblems.map((text) => ({ text })), ...bad.map((c) => ({ text: `${c.tb.field.label || c.tb.field.key}: ${c.tb.firstProblem()}`, card: c }))]);
        if (bad[0]) bad[0].tb.setOpen(true);
        return;
      }
      summary.hidden = true;
      await busy(saveBtn, async () => {
        const r2 = await api("PUT", `${API}/templates/${template.id}/draft`, { definition: def, versionId: draftVersion ? draftVersion.id : null, changeNote: changeNote.value.trim() || null });
        if (!r2.ok) {
          const { byIndex, other } = serverErrorsByField(r2.body && r2.body.errors);
          cards.forEach((c, i) => c.tb.setServerErrors(byIndex.get(i) || []));
          updateStats();
          const flagged = cards.filter((c) => c.tb.problems() > 0);
          showSummary((r2.body && r2.body.message) || errorText(r2), [...other.map((text) => ({ text })), ...flagged.map((c) => ({ text: `${c.tb.field.label || c.tb.field.key}: ${c.tb.firstProblem()}`, card: c }))]);
          return;
        }
        setDirty(false);
        ctx.onSaved();
      });
    }

    const toolbar = h(
      "div",
      { className: "tb-ftoolbar" },
      fieldBox("Find a field", search, { grow: true }),
      fieldBox("Show", showSel),
      h(
        "div",
        { className: "tb-ftoolbar__btns" },
        button("Expand all", { variant: "ghost", onClick: () => cards.filter((c) => !c.hidden).forEach((c) => c.tb.setOpen(true)) }),
        button("Collapse all", { variant: "ghost", onClick: () => cards.forEach((c) => c.tb.setOpen(false)) })
      )
    );

    const addSection = readOnly ? null : addFieldSection();
    renderCards();
    updateSavebar();

    const node = h(
      "div",
      { className: "tb-fields-editor" },
      readOnly ? callout("info", h("div", null, h("strong", { text: template.system ? "Built-in fields are read-only. " : "Archived templates are read-only. " }), "Make a copy to change fields, labels or rules."), button("Customise (make a copy)", { variant: "primary", onClick: ctx.onDuplicate })) : null,
      toolbar,
      stats,
      listEl,
      noMatch,
      addSection,
      rulesSection,
      summary,
      readOnly ? null : savebar
    );
    return { node, isDirty: () => dirty, openKeys: () => [...open] };
  }

  function detailsPanel(template, onSaved) {
    const isProfile = template.scope === "source_profile";
    const name = h("input", { attrs: { type: "text", maxlength: 200, autocomplete: "off" }, value: template.name });
    const sourceName = h("input", { attrs: { type: "text", maxlength: 200, placeholder: "e.g. Staff Selection Commission" }, value: template.sourceName || "" });
    const sourceUrl = h("input", { attrs: { type: "url", maxlength: 2000, placeholder: isProfile ? "https://…" : "Not used by universal templates" }, value: template.sourceUrl || "", disabled: !isProfile });
    const wName = fieldBox("Template name", name, { required: true, hint: "At least 3 characters." });
    const wSN = fieldBox("Official website name", sourceName, { optional: true });
    const wSU = fieldBox("Official URL (source profiles)", sourceUrl, { hint: isProfile ? "The host must match a source configured in Monitoring." : "Only source profiles use an official URL. Universal templates apply to all sources." });
    liveValidate(wName, () => nameProblem(name.value));
    if (isProfile) liveValidate(wSU, () => urlProblem(sourceUrl.value, false));
    const status = formStatus();
    const saveBtn = button("Save details", { variant: "primary", size: "md", onClick: submit });
    const resetBtn = button("Reset", {
      variant: "ghost",
      size: "md",
      onClick: () => {
        name.value = template.name;
        sourceName.value = template.sourceName || "";
        sourceUrl.value = template.sourceUrl || "";
        [wName, wSU].forEach((w) => setError(w, null));
        status.set("");
      }
    });
    function submit() {
      const ok = [setError(wName, nameProblem(name.value)), setError(wSU, isProfile ? urlProblem(sourceUrl.value, false) : null)].every(Boolean);
      if (!ok) return status.set("Please fix the highlighted fields.", "error");
      return busy(saveBtn, async () => {
        const r = await api("PATCH", `${API}/templates/${template.id}`, { name: name.value.trim(), sourceName: sourceName.value.trim() || null, sourceUrl: isProfile ? sourceUrl.value.trim() || null : null, rowVersion: template.rowVersion });
        if (!r.ok) return status.set(errorText(r), "error");
        toast("Details saved");
        onSaved();
      });
    }
    return h(
      "div",
      null,
      h("div", { className: "tb-fgrid" }, wName, wSN, wSU),
      h("div", { className: "tb-form-actions tb-form-actions--start" }, saveBtn, resetBtn),
      status,
      h(
        "div",
        { className: "tb-facts" },
        h("h4", { className: "tb-facts__title", text: "Fixed after creation" }),
        dl([
          ["Kind", kindLabel(template)],
          ["Document type", `${familyLabel(template.documentFamily)} (${(template.documentTypes || (state.meta.families.find((f) => f.key === template.documentFamily) || {}).documentTypes || []).join(", ")})`],
          ["Template key", template.templateKey || undefined],
          ["Source host", isProfile ? template.sourceHost || "—" : "All sources"],
          ["Copied from", template.duplicatedFrom ? originNode(template.duplicatedFrom) : undefined]
        ])
      )
    );
  }

  function docTypeSelect(selected, autoLabel) {
    return h("select", null, h("option", { attrs: { value: "" }, text: autoLabel || "Detect automatically" }), state.meta.documentTypes.map((t) => h("option", { attrs: { value: t, selected: t === selected }, text: t })));
  }

  function processLinkCallout() {
    return callout(
      "info",
      h("div", null, h("strong", { text: "Test vs. Process. " }), "A test reads one sample PDF with this template only and creates nothing. To turn a real official PDF into a draft, use Process official PDF — it uses Auto-detect (the active template) or the extraction template you choose there."),
      linkButton("Process official PDF →", "#process")
    );
  }

  function testPanel(template, versions, editing, tests) {
    if (template.archivedAt) {
      return {
        node: h("div", null, callout("info", h("div", null, h("strong", { text: "Archived templates can't be tested. " }), "Make a copy to test changes.")), h("h4", { className: "tb-subhead", text: "Test history" }), testHistory(template, tests)),
        refresh: () => {}
      };
    }
    const file = h("input", { attrs: { type: "file", accept: ".pdf,application/pdf" } });
    const fromRun = h("input", { attrs: { type: "number", min: 1, placeholder: "e.g. 12" } });
    const sourceUrl = h("input", { attrs: { type: "url", maxlength: 2000, placeholder: "https://… (optional)" }, value: template.sourceUrl || "" });
    const docType = docTypeSelect("", "Detect document type automatically");
    const versionSel = template.system ? null : h("select", null, versions.map((v) => h("option", { attrs: { value: v.id, selected: editing && v.id === editing.id }, text: `v${v.versionNo} (${v.state})` })));
    const wFile = fieldBox("Sample PDF", file, { hint: `A real official PDF of this document type.${pdfLimitText()}` });
    const wRun = fieldBox("…or reuse the PDF of an earlier run #", fromRun, { optional: true, hint: "Run numbers are shown in Test history and Recent previews." });
    const wUrl = fieldBox("Official URL of this PDF", sourceUrl, { optional: true });
    const wDoc = fieldBox("Document type", docType);
    const wVer = versionSel ? fieldBox("Version to test", versionSel, { hint: "Activation needs a passing test of the exact saved version." }) : null;
    const unsavedNote = callout("warn", h("div", null, h("strong", { text: "You have unsaved field changes. " }), "Tests run on the saved version — save the draft in “Fields & rules” first."));
    unsavedNote.hidden = true;
    const status = formStatus();
    const sourceProblem = () => {
      if (!file.files[0] && !fromRun.value) return "Choose a sample PDF, or enter an earlier run number.";
      return pdfProblem(file.files[0]);
    };
    const runProblem = () => (fromRun.value && !(Number.isInteger(Number(fromRun.value)) && Number(fromRun.value) > 0) ? "Enter a whole run number, e.g. 12." : null);
    liveValidate(wFile, sourceProblem);
    liveValidate(wRun, runProblem);
    liveValidate(wUrl, () => urlProblem(sourceUrl.value, false));
    file.addEventListener("change", () => setError(wFile, file.files[0] ? pdfProblem(file.files[0]) : null));
    fromRun.addEventListener("input", () => {
      if (wFile.classList.contains("has-error")) setError(wFile, sourceProblem());
    });
    const btn = button("Run test", {
      variant: "primary",
      size: "md",
      onClick: () => {
        const ok = [setError(wFile, sourceProblem()), setError(wRun, runProblem()), setError(wUrl, urlProblem(sourceUrl.value, false))].every(Boolean);
        if (!ok) return status.set("Please fix the highlighted fields.", "error");
        status.set("");
        return busy(btn, async () => {
          status.set("Extracting the sample PDF… large or scanned PDFs can take a while.");
          const fd = new FormData();
          if (file.files[0]) fd.append("pdf", file.files[0]);
          if (fromRun.value) fd.append("fromRunId", fromRun.value);
          if (versionSel) fd.append("versionId", versionSel.value);
          if (sourceUrl.value.trim()) fd.append("sourceUrl", sourceUrl.value.trim());
          if (docType.value) fd.append("documentTypeOverride", docType.value);
          const r = await api("POST", `${API}/templates/${encodeURIComponent(template.ref.replace(/^db:/, ""))}/test`, fd);
          if (!r.ok) return status.set(errorText(r), "error");
          go(`#run=${r.body.data.id}`);
        });
      }
    });
    const node = h(
      "div",
      null,
      processLinkCallout(),
      unsavedNote,
      h("div", { className: "tb-fgrid" }, wFile, wRun, wVer, wDoc, wUrl),
      status,
      h("div", { className: "tb-form-actions tb-form-actions--start" }, btn),
      h("h4", { className: "tb-subhead", text: "Test history" }),
      testHistory(template, tests)
    );
    return { node, refresh: () => (unsavedNote.hidden = !state.unsaved) };
  }

  const TEST_COLUMNS = [
    ["Run", (t) => h("a", { attrs: { href: `#run=${t.id}` }, text: `#${t.id}` })],
    ["When", (t) => fmtDate(t.createdAt)],
    ["Sample", (t) => t.sampleName || t.sampleSha256.slice(0, 12)],
    ["Document type", (t) => t.documentType || "—"],
    ["Missing required", (t) => String(t.missingRequiredCount)],
    ["Evidence", (t) => (t.evidenceCoverage != null ? `${t.evidenceCoverage}%` : "—")],
    ["Activation", (t) => badge(t.activationEligible ? "eligible" : "not eligible", t.activationEligible ? "ok" : "warn")]
  ];

  /** Live state of the draft / review item a run points at (server-checked). */
  function runLink(run, kind) {
    const l = run && run.links ? run.links[kind] : null;
    if (l) return l;
    const id = kind === "draft" ? run && run.draftId : run && run.reviewId;
    return id ? { id, state: "unknown" } : null;
  }

  function linkedDraftNode(run, prefix = "Draft ") {
    const d = runLink(run, "draft");
    if (!d) return null;
    if (d.state === "deleted") return h("span", { className: "tb-muted", text: `${prefix}#${d.id} — deleted` });
    return h("a", { attrs: { href: `#draft=${d.id}` }, text: `${prefix}#${d.id}${d.state === "exists" && d.status === "published" ? " (published)" : ""}` });
  }

  function linkedReviewNode(run) {
    const r = runLink(run, "review");
    if (!r) return null;
    if (r.state === "deleted") return h("span", { className: "tb-muted", text: `Review Center item #${r.id} — deleted` });
    return h("span", null, h("a", { attrs: { href: `/admin/recruitment-review-queue?id=${r.id}` }, text: `Review Center item #${r.id}` }), r.status ? ` · ${String(r.status).replace(/_/g, " ")}` : "");
  }

  const PREVIEW_COLUMNS = [
    ["Run", (x) => h("a", { attrs: { href: `#run=${x.id}` }, text: `#${x.id}` })],
    ["When", (x) => fmtDate(x.createdAt)],
    ["PDF", (x) => x.sampleName || "—"],
    ["Document type", (x) => x.documentType || "—"],
    ["Status", (x) => runStatusBadge(x.status)],
    ["Blocks", (x) => String(x.blockCount)],
    ["Draft", (x) => linkedDraftNode(x, "") || "—"]
  ];

  const ARCHIVE_KEEPS = (run) => {
    const d = runLink(run, "draft");
    const r = runLink(run, "review");
    return [d && d.state !== "deleted" ? `Draft #${d.id}` : null, r && r.state !== "deleted" ? `Review Center item #${r.id}` : null].filter(Boolean);
  };

  function testsTable(tests) {
    if (!tests || !tests.length) return emptyState("No tests yet", "Run a test above. The result shows every field with its PDF page and evidence.", null);
    return runTable(TEST_COLUMNS, tests, null);
  }

  /** Built-in templates keep no per-template history; saved templates get Archive / Restore / Delete. */
  function testHistory(template, tests) {
    if (template.system || template.id == null) return testsTable(tests);
    return runHistory({
      key: `tests:${template.id}`,
      query: `templateId=${template.id}&purpose=template_test`,
      columns: TEST_COLUMNS,
      initial: tests,
      emptyActive: emptyState("No tests yet", "Run a test above. The result shows every field with its PDF page and evidence.", null),
      onChanged: () => openTemplate(String(template.id), state.editorKeep ? state.editorKeep() : null)
    });
  }

  function runTable(columns, rows, actions) {
    const head = [...columns.map(([label]) => label), ...(actions ? ["Actions"] : [])];
    return h(
      "div",
      { className: "tb-table-wrap tb-table-wrap--card" },
      h(
        "table",
        { className: "tb-table tb-table--stack" },
        h("thead", null, h("tr", null, head.map((t) => h("th", { attrs: { scope: "col" } }, t === "Actions" ? h("span", { className: "tb-sr-only", text: t }) : t)))),
        h(
          "tbody",
          null,
          rows.map((x) =>
            h(
              "tr",
              { className: [x.archivedAt ? "is-archived" : "", x.status === "discarded" ? "is-closed" : ""].filter(Boolean).join(" ") },
              columns.map(([label, cell]) => h("td", { attrs: { "data-label": label } }, cell(x))),
              actions ? h("td", { className: "tb-cell-actions", attrs: { "data-label": "" } }, actions(x)) : null
            )
          )
        )
      )
    );
  }

  const HISTORY_LIMIT = 50;

  /**
   * Active / Archived run history. Archive and Delete are server actions (archive marker row /
   * permanent delete); the Archived list is a separate server query, not a client-side filter.
   */
  function runHistory(opts) {
    const lists = { active: opts.initial || null, archived: null };
    const errors = { active: null, archived: null };
    let view = state.historyView[opts.key] === "archived" ? "archived" : "active";
    const tab = (which) => h("button", { className: "tb-history__tab", attrs: { type: "button", role: "tab" }, on: { click: () => switchTo(which) } });
    const tabs = { active: tab("active"), archived: tab("archived") };
    const status = h("p", { className: "tb-history__status", attrs: { role: "status", "aria-live": "polite", hidden: true } });
    const body = h("div", { className: "tb-history__body" });
    const node = h("div", { className: "tb-history" }, h("div", { className: "tb-history__tabs", attrs: { role: "tablist", "aria-label": "Run history" } }, tabs.active, tabs.archived), status, body);

    const count = (rows) => (rows ? ` (${rows.length >= HISTORY_LIMIT ? `${HISTORY_LIMIT}+` : rows.length})` : "");
    async function load(which) {
      const r = await api("GET", `${API}/runs?${opts.query}&limit=${HISTORY_LIMIT}${which === "archived" ? "&archived=true" : ""}`);
      if (r.ok) {
        lists[which] = r.body.data || [];
        errors[which] = null;
      } else errors[which] = errorText(r);
    }
    function render() {
      tabs.active.textContent = `Active${count(lists.active)}`;
      tabs.archived.textContent = `Archived${count(lists.archived)}`;
      for (const which of ["active", "archived"]) {
        tabs[which].setAttribute("aria-selected", String(view === which));
        tabs[which].classList.toggle("is-active", view === which);
      }
      const rows = lists[view];
      if (errors[view]) return setChildren(body, callout("warn", h("div", null, h("strong", { text: "History could not be loaded. " }), errors[view])));
      if (!rows) return setChildren(body, loadingCard("Loading history…"));
      if (!rows.length)
        return setChildren(body, view === "archived" ? emptyState("No archived runs", "Archived runs are listed here. They stay in the database and can be restored.", null) : opts.emptyActive);
      const columns = view === "archived" ? [...opts.columns, ["Archived", (x) => `${fmtDate(x.archivedAt)}${x.archivedBy ? ` · ${x.archivedBy}` : ""}`]] : opts.columns;
      setChildren(body, runTable(columns, rows, (x) => runHistoryActions(x, done, say)));
    }
    function say(text, kind) {
      status.hidden = !text;
      status.textContent = text || "";
      status.className = `tb-history__status${kind ? ` tb-history__status--${kind}` : ""}`;
    }
    async function refresh() {
      await Promise.all([load("active"), load("archived")]);
      render();
    }
    function done() {
      if (opts.onChanged) return opts.onChanged();
      return refresh();
    }
    function switchTo(which) {
      view = which;
      state.historyView[opts.key] = which;
      render();
      if (!lists[which] && !errors[which]) load(which).then(render);
    }
    render();
    (lists.active ? load("archived") : refresh()).then(render);
    return node;
  }

  function runHistoryActions(run, done, say) {
    const del = button("Delete…", { variant: "danger", title: "Permanently delete this run from the database", onClick: () => busy(del, () => deleteRunAction(run, done, say)) });
    if (run.archivedAt) {
      const restore = button("Restore", { title: "Show this run in the active history again", onClick: () => busy(restore, () => restoreRunAction(run, done, say)) });
      return h("div", { className: "tb-row-actions" }, restore, del);
    }
    const archive = button("Archive", { variant: "ghost", title: "Hide from the active history; the run and anything it created are kept and can be restored", onClick: () => busy(archive, () => archiveRunAction(run, done, say, false)) });
    return h("div", { className: "tb-row-actions" }, archive, del);
  }

  function runWhat(run) {
    return `Run #${run.id}${run.sampleName ? ` · ${run.sampleName}` : ""} · ${run.purpose === "template_test" ? "template test" : "PDF preview"} from ${fmtDate(run.createdAt)}`;
  }

  async function historyRequest(path, body, run, done, say) {
    say("Saving…");
    const r = await api("POST", `${API}/runs/${run.id}/${path}`, body);
    if (!r.ok) {
      const text = errorText(r);
      say(text, "error");
      toast(text, "error");
      if (r.status === 404 || r.status === 409) await done();
      return null;
    }
    return r.body.data;
  }

  async function archiveRunAction(run, done, say, confirmed) {
    if (!confirmed) {
      const ok = await confirmSimple(
        `Archive run #${run.id}?`,
        `${runWhat(run)}. It leaves the active history and is listed under “Archived”. The run, its result${ARCHIVE_KEEPS(run).map((x) => `, ${x}`).join("")}, the PDF and the audit log are kept. You can restore it at any time.`,
        "Archive",
        "default"
      );
      if (!ok) return;
    }
    const out = await historyRequest("archive", { confirm: true }, run, done, say);
    if (!out) return;
    toast(`Run #${run.id} archived — it is listed under “Archived”.`);
    say(`Run #${run.id} archived.`, "ok");
    await done();
  }

  async function restoreRunAction(run, done, say) {
    const out = await historyRequest("restore", { confirm: true }, run, done, say);
    if (!out) return;
    toast(`Run #${run.id} restored to the active history.`);
    say(`Run #${run.id} restored.`, "ok");
    await done();
  }

  async function deleteRunAction(run, done, say) {
    say("Checking what depends on this run…");
    const check = await api("GET", `${API}/runs/${run.id}/delete-check`);
    if (!check.ok) {
      const text = errorText(check);
      say(text, "error");
      toast(text, "error");
      if (check.status === 404) await done();
      return;
    }
    say("");
    const c = check.body.data;
    if (!c.canDelete) {
      const reasons = c.blockers.map((b) => b.message).join(" ");
      if (c.archivedAt) {
        say(`Run #${run.id} can't be permanently deleted: ${reasons} It stays archived.`, "error");
        return;
      }
      const ok = await confirmSimple(`Run #${run.id} can't be permanently deleted`, `${runWhat(run)}. ${reasons} Archive it instead? It leaves the active history and everything it is linked to is kept.`, "Archive instead", "default");
      if (ok) await archiveRunAction(run, done, say, true);
      return;
    }
    const effects = (c.effects || []).map((e) => ` ${e.message}`).join("");
    const ok = await confirmTyped(
      `Permanently delete run #${run.id}?`,
      `${runWhat(run)}. The run and its stored result are removed from the database and cannot be restored.${effects} Kept: the sample PDF file (other runs may use it), drafts, recruitments, other runs and the audit log.`,
      `DELETE ${run.id}`,
      "Delete permanently"
    );
    if (!ok) return;
    const out = await historyRequest("delete", { confirm: true, confirmRunId: run.id }, run, done, say);
    if (!out) return;
    const cleared = (out.clearedVersionTests || []).map((v) => `v${v.versionNo}`).join(", ");
    toast(`Run #${run.id} permanently deleted${cleared ? ` — ${cleared} must be tested again before activation` : ""}.`);
    say(`Run #${run.id} deleted.`, "ok");
    await done();
  }

  function versionsPanel(template, versions, readOnly) {
    const a = h("select", { attrs: { "aria-label": "Compare from version" } }, versions.map((v) => h("option", { attrs: { value: v.id }, text: `v${v.versionNo} (${v.state})` })));
    const b = h("select", { attrs: { "aria-label": "Compare to version" } }, versions.map((v, i) => h("option", { attrs: { value: v.id, selected: i === 0 }, text: `v${v.versionNo} (${v.state})` })));
    if (versions[1]) a.value = String(versions[1].id);
    const diffOut = h("div", { className: "tb-diff" });
    const compare = button("Compare", {
      onClick: async () => {
        const r = await api("GET", `${API}/templates/${template.id}/compare?from=${a.value}&to=${b.value}`);
        if (!r.ok) return setChildren(diffOut, h("p", { className: "tb-small tb-small--warn", text: errorText(r) }));
        const d = r.body.data.diff;
        setChildren(diffOut, 
          h("p", { text: `v${r.body.data.from.versionNo} → v${r.body.data.to.versionNo}: ${d.added.length} added, ${d.removed.length} removed, ${d.changed.length} changed${d.tableRulesChanged ? ", table rules changed" : ""}${d.hintsChanged ? ", hints changed" : ""}` }),
          h("ul", { className: "tb-list" }, ...d.added.map((k) => h("li", { text: `+ ${k}` })), ...d.removed.map((k) => h("li", { text: `− ${k}` })), ...d.changed.map((c) => h("li", { text: `~ ${c.key}: ${c.changes.map((x) => `${x.prop} ${JSON.stringify(x.from)} → ${JSON.stringify(x.to)}`).join("; ")}` })))
        );
      }
    });
    const rows = versions.map((v) =>
      h(
        "tr",
        { className: v.state === "active" ? "is-current" : "" },
        h("td", { attrs: { "data-label": "Version" }, text: `v${v.versionNo}` }),
        h("td", { attrs: { "data-label": "State" } }, badge(v.state, v.state === "active" ? "ok" : v.state === "draft" ? "warn" : "neutral")),
        h("td", { attrs: { "data-label": "Created" }, text: `${fmtDate(v.createdAt)}${v.createdBy ? ` · ${v.createdBy}` : ""}` }),
        h("td", { attrs: { "data-label": "Change note" }, text: v.changeNote || "—" }),
        h("td", { attrs: { "data-label": "Last test" } }, v.lastTestRunId ? h("a", { attrs: { href: `#run=${v.lastTestRunId}` }, text: `run #${v.lastTestRunId}` }) : h("span", { className: "tb-muted", text: "not tested" })),
        h("td", { attrs: { "data-label": "Activated" }, text: v.activatedAt ? `${fmtDate(v.activatedAt)} · ${v.activatedBy || ""}` : "—" }),
        h("td", { className: "tb-cell-actions", attrs: { "data-label": "" } }, readOnly ? null : v.state !== "active" ? button("Activate…", { variant: "primary", onClick: () => activate(template, v) }) : button("Disable…", { variant: "danger", onClick: () => disable(template) }))
      )
    );
    return h(
      "div",
      null,
      versions.length
        ? h("div", { className: "tb-table-wrap tb-table-wrap--card" }, h("table", { className: "tb-table tb-table--stack" }, h("thead", null, h("tr", null, ...["Version", "State", "Created", "Change note", "Last test", "Activated", ""].map((t) => h("th", { attrs: { scope: "col" }, text: t })))), h("tbody", null, rows)))
        : emptyState("No saved versions yet", "Save the fields first.", null),
      versions.length > 1 ? h("div", { className: "tb-compare" }, h("span", { className: "tb-small", text: "Compare" }), a, h("span", { className: "tb-small", text: "with" }), b, compare) : null,
      diffOut
    );
  }

  async function activate(template, version) {
    const ok = await confirmTyped(
      `Activate ${template.name} v${version.versionNo}?`,
      `${template.activeVersionNo ? `v${template.activeVersionNo} is active now and will be superseded (kept in history). ` : ""}New PDFs of this document type${template.scope === "source_profile" ? ` from ${template.sourceHost}` : ""} will use this version. Drafts are still reviewed and published by a person.`,
      "ACTIVATE",
      "Activate"
    );
    if (!ok) return;
    const r = await api("POST", `${API}/templates/${template.id}/activate`, { versionId: version.id, expectedActiveVersionId: template.activeVersionId || null, confirm: true });
    if (!r.ok) return toast(errorText(r), "error");
    toast(`v${version.versionNo} is active`);
    openTemplate(String(template.id), state.editorKeep ? state.editorKeep() : null);
  }

  async function disable(template) {
    const ok = await confirmTyped(`Disable ${template.name}?`, "PDFs will fall back to the universal template for this document type. History is kept.", "DISABLE", "Disable");
    if (!ok) return;
    const r = await api("POST", `${API}/templates/${template.id}/disable`, { confirm: true });
    if (!r.ok) return toast(errorText(r), "error");
    toast("Template disabled");
    openTemplate(String(template.id), state.editorKeep ? state.editorKeep() : null);
  }

  function auditList(rows) {
    if (!rows || !rows.length) return null;
    return h("details", { className: "tb-advanced tb-advanced--block" }, h("summary", { text: `Audit history (${Math.min(rows.length, 30)})` }), h("ul", { className: "tb-list tb-list--audit" }, rows.slice(0, 30).map((a) => h("li", { text: `${fmtDate(a.createdAt)} · ${a.actor || "?"} · ${a.action}${a.entity === "version" ? ` (version #${a.entityId})` : ""}` }))));
  }

  function stepFooter(steps, key, select) {
    const i = steps.findIndex((s) => s.key === key);
    const prev = steps[i - 1];
    const next = steps[i + 1];
    return h("div", { className: "tb-step-footer" }, prev ? button(`← ${prev.label}`, { variant: "ghost", size: "md", onClick: () => select(prev.key) }) : h("span"), next ? button(`Next: ${next.label} →`, { size: "md", onClick: () => select(next.key) }) : null);
  }

  async function openTemplate(ref, keep) {
    show("Template");
    const seq = state.routeSeq;
    const view = document.getElementById("tbViewTemplate");
    const allTemplates = linkButton("← All templates", "#templates", "ghost", { size: "md" });
    if (!keep) {
      setPageHead({ mode: "template", crumbs: [{ text: "Templates", href: "#templates" }, { text: "Template" }], title: "Template", intro: "Loading the template…", actions: [allTemplates] });
      setChildren(view, loadingCard("Loading template…"));
    }
    const r = await api("GET", `${API}/templates/${encodeURIComponent(ref)}`);
    if (!routeIsCurrent(seq)) return;
    if (!r.ok) {
      setPageHead({ mode: "template", crumbs: [{ text: "Templates", href: "#templates" }, { text: "Template" }], title: "Template not found", intro: "This template could not be opened.", actions: [allTemplates] });
      setChildren(view, card("This template could not be opened", h("p", { className: "tb-small tb-small--warn", text: errorText(r) }), linkButton("← All templates", "#templates")));
      return;
    }
    const { template, versions, tests, audit } = r.body.data;
    const system = Boolean(template.system);
    const draftVersion = versions.find((x) => x.state === "draft");
    const activeVersion = versions.find((x) => x.state === "active");
    const editing = draftVersion || activeVersion || versions[0] || template.version;
    const keepDef = Boolean(keep && keep.dirty && keep.def && editing && keep.versionId === editing.id);
    const def = keepDef ? keep.def : cloneDef(editing.definition);
    state.unsaved = keepDef;
    const archived = !system && Boolean(template.archivedAt);
    const readOnly = system || archived;
    const stepKey = String(template.id != null ? template.id : template.ref);
    const steps = editorSteps(system);
    let current = steps.some((s) => s.key === state.editorStep[stepKey]) ? state.editorStep[stepKey] : "details";
    const reload = (opts) => openTemplate(String(template.id), opts);

    const nav = stepper(steps, current, (key) => select(key));
    const lastTest = tests && tests[0];
    nav.setNote("details", system ? "Read-only" : template.scope === "source_profile" ? template.sourceHost || "Source profile" : "All sources");
    nav.setNote("test", lastTest ? (lastTest.activationEligible ? "Last test eligible" : "Last test not eligible") : "Not tested yet", lastTest ? (lastTest.activationEligible ? "ok" : "warn") : null);
    if (!system) nav.setNote("versions", activeVersion ? `v${activeVersion.versionNo} active${draftVersion ? ` · v${draftVersion.versionNo} draft` : ""}` : "Not active yet", activeVersion ? "ok" : "warn");

    const fieldsStats = { total: 0, inUse: 0, problems: 0 };
    const updateFieldsNote = () => {
      const unsaved = state.unsaved;
      nav.setNote("fields", unsaved ? "Unsaved changes" : fieldsStats.problems ? `${fieldsStats.problems} need attention` : `${fieldsStats.inUse} of ${fieldsStats.total} in use`, unsaved ? "warn" : fieldsStats.problems ? "error" : null);
    };
    const editor = fieldsEditor({
      template,
      def,
      readOnly,
      draftVersion,
      editing,
      startDirty: keepDef,
      openKeys: keep ? keep.openKeys : null,
      onStats: (s) => {
        Object.assign(fieldsStats, s);
        updateFieldsNote();
      },
      onDirty: () => updateFieldsNote(),
      onSaved: () => {
        state.editorStep[stepKey] = "test";
        toast("Draft saved — next, test it with a sample PDF");
        reload({ openKeys: editor.openKeys() });
      },
      onDiscard: () => reload(),
      onDuplicate: () => duplicate(template)
    });
    state.editorKeep = () => ({ def, versionId: editing && editing.id, dirty: editor.isDirty(), openKeys: editor.openKeys() });
    updateFieldsNote();

    const test = testPanel(template, versions, editing, tests);
    const panels = {
      details: panel(
        system ? "Overview" : "Details & source",
        null,
        system
          ? h(
              "div",
              null,
              dl([
                ["Kind", kindLabel(template)],
                ["Document type", `${familyLabel(template.documentFamily)} (${(template.documentTypes || (state.meta.families.find((f) => f.key === template.documentFamily) || {}).documentTypes || []).join(", ")})`],
                ["Source", "All sources"],
                ["Status", "Built-in, always available as the universal fallback"],
                ["Version", `read-only ${editing.label || ""}`]
              ]),
              h("div", { className: "tb-form-actions tb-form-actions--start" }, button("Customise (make a copy)", { variant: "primary", size: "md", onClick: () => duplicate(template) }))
            )
          : archived
            ? h(
                "div",
                null,
                callout("info", h("div", null, h("strong", { text: "Archived. " }), `Archived ${fmtDate(template.archivedAt)}${template.archivedBy ? ` by ${template.archivedBy}` : ""}. It is not used for new PDFs and can't be edited, tested or activated; its versions, runs and audit history are kept.`)),
                dl([
                  ["Kind", kindLabel(template)],
                  ["Document type", familyLabel(template.documentFamily)],
                  ["Source", template.scope === "source_profile" ? template.sourceHost || "—" : "All sources"],
                  ["Copied from", template.duplicatedFrom ? originNode(template.duplicatedFrom) : undefined]
                ]),
                h("div", { className: "tb-form-actions tb-form-actions--start" }, button("Customise (make a copy)", { variant: "primary", size: "md", onClick: () => duplicate(template) }))
              )
            : detailsPanel(template, () => reload(state.editorKeep()))
      ),
      fields: panel(system ? "Fields" : "Fields & rules", null, editor.node),
      test: panel("Test with a sample PDF", null, test.node, system ? auditList(audit) : null),
      versions: system
        ? null
        : panel(
            "Activate a version",
            null,
            versionsPanel(template, versions, archived),
            auditList(audit)
          )
    };
    for (const s of steps) panels[s.key].appendChild(stepFooter(steps, s.key, (k) => select(k)));

    function select(key) {
      current = key;
      state.editorStep[stepKey] = key;
      nav.setCurrent(key);
      for (const s of steps) panels[s.key].hidden = s.key !== key;
      test.refresh();
      const top = nav.node.getBoundingClientRect().top;
      if (top < 0 || top > window.innerHeight) nav.node.scrollIntoView({ block: "start" });
    }

    const editingText = system ? `read-only ${editing.label || ""}` : archived ? "archived, read-only" : draftVersion ? `draft v${draftVersion.versionNo}` : `v${editing.versionNo} (${editing.state}) — saving creates a new draft version`;
    const sourceText = system ? "All sources" : template.scope === "source_profile" ? `${template.sourceName || template.sourceHost || "—"}${template.sourceUrl && safeHttpUrl(template.sourceUrl) ? ` · ${template.sourceHost}` : ""}` : "All sources";
    const processLink = linkButton("Process official PDF →", "#process", "ghost", { size: "md" });
    const actions = [allTemplates, processLink];
    if (system) actions.push(button("Customise (make a copy)", { variant: "primary", size: "md", onClick: () => duplicate(template) }));
    else {
      actions.push(button("Duplicate", { size: "md", onClick: () => duplicate(template) }));
      if (!archived) {
        const active = template.status === "active";
        const ready = Boolean(state.meta.archiveReady);
        actions.push(
          button("Archive…", {
            size: "md",
            variant: "ghost",
            disabled: active || !ready,
            title: active ? "An active template is in use for new PDFs. Disable it, then archive it." : ready ? "Removes it from the list; history is kept" : "Archive migration not applied (npm run migrate:template-builder:local)",
            onClick: () => archiveTemplate(template, () => go("#templates"))
          })
        );
      }
    }
    setPageHead({
      mode: "template",
      crumbs: [{ text: "Templates", href: "#templates" }, { text: system ? "Built-in template" : `Template #${template.id}` }],
      title: template.name,
      intro: `Source: ${sourceText} · Editing: ${editingText}${!system && template.activeVersionNo ? ` · Active: v${template.activeVersionNo}` : ""}`,
      badges: [ownerBadge(template), statusBadge(template), badge(kindLabel(template), "neutral"), badge(familyLabel(template.documentFamily), "neutral")],
      actions
    });

    setChildren(view, nav.node, ...steps.map((s) => panels[s.key]));
    select(current);
  }

  /* ------------------------------------------------------------------ */
  /* process PDF                                                        */
  /* ------------------------------------------------------------------ */

  const FLOW_STEPS = [
    ["run", "PDF run"],
    ["check", "Check values"],
    ["recruitment", "Recruitment"],
    ["draft", "Draft"],
    ["review", "Review"],
    ["publish", "Generator · Manual Publish"]
  ];
  const FLOW_MARK = { done: "✓", blocked: "!", skip: "–" };
  /** Legacy Review Center item states that still need a person (manual drafts no longer get an item). */
  const REVIEW_ACTION_STATUSES = new Set(["needs_matching", "rejected", "frozen"]);

  /**
   * Compact progress strip. `steps[key] = { state: done|current|open|blocked|skip|todo, note?, href? }`;
   * a step is marked done only from persisted state passed in by the caller. `null` leaves a step out.
   */
  function flowSteps(steps) {
    const list = h("ol", { className: "tb-flow__list" });
    let no = 0;
    FLOW_STEPS.forEach(([key, label]) => {
      if (steps[key] === null) return;
      no += 1;
      const s = steps[key] || { state: "todo" };
      const body = [h("span", { className: "tb-flow__mark", attrs: { "aria-hidden": "true" }, text: FLOW_MARK[s.state] || String(no) }), h("span", { className: "tb-flow__label", text: label }), s.note ? h("span", { className: "tb-flow__note", text: s.note }) : null];
      const inner = s.href ? h("a", { className: "tb-flow__link", attrs: { href: s.href } }, body) : h("span", { className: "tb-flow__link" }, body);
      list.appendChild(h("li", { className: `tb-flow__step is-${s.state}`, attrs: s.state === "current" ? { "aria-current": "step" } : null }, inner));
    });
    return h("nav", { className: "tb-flow", attrs: { "aria-label": "Progress" } }, list);
  }

  function processSteps() {
    return flowSteps({ run: { state: "current", note: "Upload" }, review: null });
  }

  /** Progress of a run, from its stored status, result and links. */
  function runFlow(run) {
    const result = run.result || {};
    const m = result.matching || {};
    const blocks = result.publicationBlocks || [];
    const fieldBlocks = blocks.filter((b) => b.code !== "RECRUITMENT_MATCH_UNRESOLVED").length;
    const draft = runLink(run, "draft");
    const review = runLink(run, "review");
    const draftLive = Boolean(draft && draft.state !== "deleted");
    if (run.status === "discarded") return flowSteps({ run: { state: "done", note: `#${run.id}` }, check: { state: "skip", note: "Discarded" }, review: null });
    const resolved = m.status === "resolved_by_human" || m.status === "confirmed_new_by_human";
    const reviewOpen = review && review.state === "exists" && REVIEW_ACTION_STATUSES.has(review.status);
    return flowSteps({
      run: { state: "done", note: `#${run.id}` },
      check: run.status === "previewed" ? { state: "current", note: fieldBlocks ? `${fieldBlocks} open` : "No blocks" } : { state: "done" },
      draft: draftLive ? { state: "done", note: `#${draft.id}`, href: `#draft=${draft.id}` } : { state: run.status === "previewed" ? "todo" : "skip" },
      recruitment: resolved ? { state: "done", note: m.recruitmentId ? `#${m.recruitmentId}` : "New" } : !m.blocksPublication ? { state: "done", note: "Not needed" } : { state: "todo" },
      review: reviewOpen ? { state: "blocked", note: `#${review.id}`, href: `/admin/recruitment-review-queue?id=${review.id}` } : null,
      publish: draftLive ? { state: "todo", href: `/generator?draftId=${draft.id}` } : { state: "todo" }
    });
  }

  const REVIEW_STEP = {
    done: { state: "done" },
    not_required: { state: "skip", note: "Not required" },
    needs_matching: { state: "blocked", note: "Needs recruitment" },
    needs_approval: { state: "open", note: "Needs approval" },
    blocked: { state: "blocked" },
    unknown: { state: "todo", note: "Unavailable" }
  };

  /** Progress of a saved draft, from the server's workflow summary (persisted state only). */
  function draftFlow(d) {
    const w = d.workflow || {};
    const links = d.links || {};
    const review = links.review && links.review.state === "exists" ? links.review : null;
    const run = links.run && links.run.state !== "deleted" ? links.run : null;
    const open = (d.checklist && d.checklist.groups ? d.checklist.groups.filter((g) => g.id !== "association").reduce((n, g) => n + g.items.length, 0) : 0);
    // Only a legacy item that still needs a person is a step; a manual draft has none.
    const reviewNeeded = Boolean(w.review && w.review !== "not_required" && w.review !== "done");
    const current = w.association === "open" ? "recruitment" : w.fields === "open" ? "check" : reviewNeeded ? "review" : "publish";
    const at = (key, s) => (key === current && s.state !== "done" ? { ...s, state: s.state === "blocked" ? "blocked" : "current" } : s);
    const reviewHref = review ? `/admin/recruitment-review-queue?id=${review.id}` : null;
    return flowSteps({
      run: { state: "done", note: run ? `#${run.id}` : null, href: run ? `#run=${run.id}` : null },
      check: at("check", w.fields === "open" ? { state: "open", note: `${open} open` } : { state: "done" }),
      draft: { state: "done", note: `#${d.draftId}` },
      recruitment: at("recruitment", w.association === "open" ? { state: "open" } : { state: "done", note: d.recruitmentId ? `#${d.recruitmentId}` : "Not needed" }),
      review: reviewNeeded ? at("review", { ...(REVIEW_STEP[w.review] || { state: "todo" }), ...(review ? { href: reviewHref, note: (REVIEW_STEP[w.review] || {}).note || `#${review.id}` } : {}) }) : null,
      publish: w.publish === "published" ? { state: "done", note: "Published" } : at("publish", { state: w.publish === "ready" ? "open" : "todo", note: w.publish === "ready" ? "Ready" : "Blocked", href: `/generator?draftId=${d.draftId}` })
    });
  }

  function runStatusBadge(status) {
    return badge(String(status || "").replace(/_/g, " "), status === "draft_created" ? "ok" : status === "discarded" ? "neutral" : status === "failed" ? "danger" : "warn");
  }

  const LEVEL_TEXT = { source_profile: "active source profile for this official source", universal: "your active universal template", built_in: "built-in system template (no active template of yours for this type)" };

  function familyForDocType(type) {
    const f = state.meta.families.find((x) => x.documentTypes.includes(type));
    return f ? f.key : null;
  }

  function selectionLine(f, source, single) {
    if (!f.ok || !f.template) return h("span", { className: "tb-small--warn", text: `${single ? "" : `${f.label}: `}${f.configurationError || "No template applies."}` });
    const t = f.template;
    const name = `${t.name}${t.versionNo ? ` v${t.versionNo}` : ""}`;
    const unused = f.profiles.filter((p) => !(f.level === "source_profile" && p.ref === t.ref));
    let note = null;
    if (single && unused.length) {
      const hosts = unused.map((p) => p.sourceHost).join(", ");
      note = source.authorized ? `Source profile for ${hosts} is not used: the Official URL is a different source.` : `Source profile for ${hosts} is used only when the Official URL is that configured official source.`;
    }
    const href = `#template=${String(t.ref).replace(/^db:/, "")}`;
    return h(
      "span",
      null,
      single ? "This PDF will use: " : `${f.label}: `,
      h("a", { attrs: { href }, text: name }),
      ` — ${LEVEL_TEXT[f.level] || f.level}`,
      single ? h("span", null, " · ", h("a", { attrs: { href: `${href}/test` }, text: "Test this template →" })) : null,
      note ? h("span", { className: "tb-cell-sub", text: note }) : null
    );
  }

  function choiceKind(c) {
    return c.system ? "built-in universal" : c.scope === "source_profile" ? `source profile · ${c.sourceHost}` : "universal";
  }

  function choiceLabel(c) {
    return `${c.name}${c.versionNo ? ` v${c.versionNo}` : c.versionLabel ? ` (${c.versionLabel})` : ""} · ${choiceKind(c)}`;
  }

  /**
   * Extraction template for a new run: Auto-detect (the live selection rule) or one built-in /
   * active saved template. The server re-checks the choice; nothing here falls back silently.
   */
  function templateChooser(docType) {
    const AUTO = "auto";
    const autoText = "Auto-detect (default)";
    const select = h("select", null, option(AUTO, autoText, true));
    const details = h("p", { className: "tb-f__hint tb-choice-details", attrs: { "aria-live": "polite", hidden: true } });
    const wrap = fieldBox("Extraction template", select);
    wrap.appendChild(details);
    let choices = [];
    const current = () => choices.find((c) => c.ref === select.value) || null;
    function problem() {
      if (select.value === AUTO) return null;
      const c = current();
      if (!c) return "This template is no longer available. Choose another template or Auto-detect.";
      if (!c.available) return c.unavailableReason || "This template can't be used for this PDF.";
      if (docType.value && familyForDocType(docType.value) !== c.documentFamily)
        return `“${c.name}” is for ${c.familyLabel}; document type ${docType.value} is not. Change the template or the document type.`;
      return null;
    }
    function describe() {
      const c = select.value === AUTO ? null : current();
      details.textContent = c ? `For: ${c.familyLabel}${c.documentTypes && c.documentTypes.length ? ` (${c.documentTypes.join(", ")})` : ""} · ${choiceKind(c)} · ${plural(c.fieldCount, "field")}${c.purpose ? ` · Purpose: ${c.purpose}` : ""}` : "";
      details.hidden = !c;
    }
    function update(list) {
      const keep = select.value;
      choices = Array.isArray(list) ? list : [];
      const groups = new Map();
      for (const c of choices) {
        if (!groups.has(c.familyLabel)) groups.set(c.familyLabel, []);
        groups.get(c.familyLabel).push(c);
      }
      const missing = keep !== AUTO && !choices.some((c) => c.ref === keep) ? h("option", { attrs: { value: keep, disabled: true }, text: "(previously chosen template — no longer available)" }) : null;
      setChildren(
        select,
        option(AUTO, autoText, keep === AUTO),
        missing,
        [...groups].map(([label, items]) => h("optgroup", { attrs: { label } }, items.map((c) => h("option", { attrs: { value: c.ref, disabled: !c.available }, text: `${choiceLabel(c)}${c.available ? "" : " — not for this source"}` }))))
      );
      select.value = keep;
      describe();
      if (wrap.classList.contains("has-error") || (keep !== AUTO && problem())) setError(wrap, problem());
    }
    select.addEventListener("change", () => {
      describe();
      setError(wrap, problem());
    });
    docType.addEventListener("change", () => {
      if (select.value !== AUTO) setError(wrap, problem());
    });
    describe();
    return {
      wrap,
      select,
      update,
      problem,
      validate: () => setError(wrap, problem()),
      chosen: () => (select.value === AUTO ? null : current())
    };
  }

  /** Read-only: the same selection rule processPdf applies, refreshed as the form changes. */
  function selectionPreview(docType, sourceUrl, chooser) {
    const out = h("div", { className: "tb-selection__result", attrs: { "aria-live": "polite" } }, h("p", { className: "tb-small", text: "Checking the active templates…" }));
    let data = null;
    let seq = 0;
    let timer = null;
    function render() {
      if (!data) return;
      const src = data.source || {};
      const srcNote = src.host && !src.authorized ? h("p", { className: "tb-small", text: `The Official URL (${src.host}) is not a configured official source, so source profiles are skipped.` }) : null;
      const chosen = chooser && chooser.chosen();
      if (chosen) {
        const href = `#template=${String(chosen.ref).replace(/^db:/, "")}`;
        return setChildren(out, h("p", null, "This PDF will use: ", h("a", { attrs: { href }, text: choiceLabel(chosen) }), " — chosen by you (Auto-detect is off). The run records this choice."), srcNote);
      }
      if (docType.value) {
        const f = data.families.find((x) => x.family === familyForDocType(docType.value));
        return setChildren(out, h("p", null, f ? selectionLine(f, src, true) : h("span", { className: "tb-small--warn", text: `No template applies to ${docType.value}.` })), srcNote);
      }
      setChildren(
        out,
        h("p", { className: "tb-small", text: "Active template per document type:" }),
        h("ul", { className: "tb-list tb-list--tight tb-selection__list" }, data.families.map((f) => h("li", null, selectionLine(f, src, false)))),
        srcNote
      );
    }
    async function load() {
      const url = sourceUrl.value.trim();
      const q = url && !urlProblem(url, false) ? `?sourceUrl=${encodeURIComponent(url)}` : "";
      const mine = ++seq;
      const r = await api("GET", `${API}/selection-preview${q}`);
      if (mine !== seq) return;
      if (!r.ok) {
        data = null;
        return setChildren(out, h("p", { className: "tb-small tb-small--warn", text: errorText(r) }));
      }
      data = r.body.data;
      if (chooser) chooser.update(data.choices);
      render();
    }
    docType.addEventListener("change", render);
    if (chooser) chooser.select.addEventListener("change", render);
    sourceUrl.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(load, 400);
    });
    load();
    return callout("info", h("div", { className: "tb-selection" }, out, h("p", { className: "tb-small" }, h("a", { attrs: { href: "#templates" }, text: "Templates → Test" }))));
  }

  async function openProcess() {
    show("Process");
    const view = document.getElementById("tbViewProcess");
    const sourceName = h("input", { attrs: { type: "text", maxlength: 200, placeholder: "e.g. Staff Selection Commission" } });
    const sourceUrl = h("input", { attrs: { type: "url", maxlength: 2000, placeholder: "https://… (PDF or notice page)" } });
    const docType = docTypeSelect("", "Detect automatically");
    const file = h("input", { attrs: { type: "file", accept: ".pdf,application/pdf", required: true } });
    const confirmBox = h("input", { attrs: { type: "checkbox" } });
    const wFile = fieldBox("Official PDF", file, { required: true, hint: pdfLimitText().trim() });
    const wDoc = fieldBox("Document type", docType);
    const chooser = templateChooser(docType);
    const wName = fieldBox("Official website name", sourceName, { optional: true });
    const wUrl = fieldBox("Official URL", sourceUrl, { optional: true });
    const confirmWrap = h("div", { className: "tb-f" }, checkRow(confirmBox, "Process this PDF now"));
    const confirmErr = h("p", { className: "tb-f__error", attrs: { hidden: true, "aria-live": "polite" } });
    confirmWrap.appendChild(confirmErr);
    const status = formStatus();
    const btn = button("Process PDF", { type: "submit", variant: "primary", size: "md" });
    liveValidate(wFile, () => (file.files[0] ? pdfProblem(file.files[0]) : "Choose a PDF file."));
    liveValidate(wUrl, () => urlProblem(sourceUrl.value, false));
    file.addEventListener("change", () => setError(wFile, file.files[0] ? pdfProblem(file.files[0]) : null));
    confirmBox.addEventListener("change", () => {
      if (confirmBox.checked) confirmErr.hidden = true;
    });
    const form = h(
      "form",
      { className: "tb-form", attrs: { novalidate: true }, on: { submit: onSubmit } },
      h("fieldset", { className: "tb-fieldset" }, h("legend", { className: "tb-fieldset__legend", text: "PDF" }), h("div", { className: "tb-fgrid" }, wFile, wDoc)),
      h("fieldset", { className: "tb-fieldset" }, h("legend", { className: "tb-fieldset__legend", text: "Extraction template" }), h("div", { className: "tb-fgrid" }, chooser.wrap)),
      h("fieldset", { className: "tb-fieldset" }, h("legend", { className: "tb-fieldset__legend", text: "Official source (optional)" }), h("div", { className: "tb-fgrid" }, wName, wUrl)),
      confirmWrap,
      status,
      h("div", { className: "tb-form-actions tb-form-actions--start" }, btn)
    );
    const recent = runHistory({
      key: "process",
      query: "purpose=generator_preview",
      columns: PREVIEW_COLUMNS,
      emptyActive: emptyState("No previews yet", "Process an official PDF above — its preview appears here.", null)
    });
    setChildren(view, 
      processSteps("upload"),
      panel("Process an official PDF", null, selectionPreview(docType, sourceUrl, chooser), form),
      panel("Recent previews", null, recent)
    );
    async function onSubmit(e) {
      e.preventDefault();
      const ok = [setError(wFile, file.files[0] ? pdfProblem(file.files[0]) : "Choose a PDF file."), setError(wUrl, urlProblem(sourceUrl.value, false)), chooser.validate()].every(Boolean);
      confirmErr.hidden = confirmBox.checked;
      confirmErr.textContent = confirmBox.checked ? "" : "Tick this box to confirm you want to process the PDF.";
      if (!ok || !confirmBox.checked) return status.set("Please fix the highlighted fields.", "error");
      status.set("");
      await busy(btn, async () => {
        status.set("Extracting text, tables and links… large or scanned PDFs can take a while.");
        const fd = new FormData();
        fd.append("pdf", file.files[0]);
        fd.append("confirm", "true");
        if (sourceName.value.trim()) fd.append("sourceName", sourceName.value.trim());
        if (sourceUrl.value.trim()) fd.append("sourceUrl", sourceUrl.value.trim());
        if (docType.value) fd.append("documentTypeOverride", docType.value);
        const chosen = chooser.chosen();
        if (chosen) {
          fd.append("templateRef", chosen.ref);
          if (chosen.versionId) fd.append("templateVersionId", String(chosen.versionId));
        }
        const r = await api("POST", `${API}/runs`, fd);
        if (!r.ok) return status.set(errorText(r), "error");
        go(`#run=${r.body.data.id}`);
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* run (preview / test result)                                        */
  /* ------------------------------------------------------------------ */

  function valueNode(f) {
    if (f.type === "table") return h("span", { text: Array.isArray(f.value) ? `${f.value.length} table(s) — see Tables` : "—" });
    if (f.value == null) return h("span", { className: "tb-muted", text: f.state === "exception" ? `— (${EXCEPTION_TEXT[f.correction && f.correction.reason] || "exception"})` : "—" });
    if (Array.isArray(f.value)) return h("ul", { className: "tb-list tb-list--tight" }, f.value.slice(0, 12).map((r) => h("li", { text: r.label ? `${r.label}: ${r.value}` : r.value })));
    const url = f.type === "url" ? safeHttpUrl(f.value) : null;
    return url ? h("a", { attrs: { href: url, target: "_blank", rel: "noopener noreferrer" }, text: f.value }) : h("span", { text: f.value });
  }

  function actionSection(title, hint, ...children) {
    return h("div", { className: "tb-action-section" }, h("p", { className: "tb-action-section__title", text: title }), hint ? h("p", { className: "tb-f__hint", text: hint }) : null, ...children);
  }

  function fieldActionPanel(f, submit) {
    const out = formStatus();
    const run = (body, btn) => submit(body, btn).then((err) => out.set(err || "", err ? "error" : null));
    const quick = [];
    if (["extracted", "unverified"].includes(f.state)) quick.push(button("Verify against PDF", { variant: "primary", onClick: (e) => run({ action: "verify" }, e.currentTarget) }));
    (f.alternatives || []).forEach((a, i) => quick.push(button(`Choose “${String(a.value).slice(0, 40)}” (p${a.page || "?"})`, { onClick: (e) => run({ action: "choose", alternativeIndex: i }, e.currentTarget) })));
    if (f.correction) quick.push(button("Undo correction", { variant: "ghost", onClick: (e) => run({ action: "clear" }, e.currentTarget) }));
    const sections = [];
    if (quick.length) sections.push(actionSection("Confirm or choose", "Verify only after checking the value on the PDF page.", h("div", { className: "tb-buttons" }, quick)));
    if (f.type !== "table") {
      const isList = f.type === "list";
      const value = h(isList ? "textarea" : "input", { attrs: isList ? { rows: 3, placeholder: "label: value — one row per line" } : { type: "text", maxlength: 2000, placeholder: `Correct value (${f.type})` }, value: isList ? (Array.isArray(f.value) ? f.value.map((r) => (r.label ? `${r.label}: ${r.value}` : r.value)).join("\n") : "") : f.value != null ? String(f.value) : "" });
      const page = h("input", { attrs: { type: "number", min: 1, placeholder: "e.g. 2" }, value: f.page || "" });
      const evidence = h("input", { attrs: { type: "text", maxlength: 400, placeholder: "Text on that page that shows the value" }, value: f.evidence || "" });
      const note = h("input", { attrs: { type: "text", maxlength: 500, placeholder: "Note (optional)" } });
      sections.push(
        actionSection(
          "Correct the value",
          "Type the value as printed, with the page number and the text that shows it. The previous value stays in the audit log.",
          h("div", { className: "tb-fgrid tb-fgrid--tight" }, fieldBox(isList ? "Rows" : "Correct value", value, { wide: isList }), fieldBox("PDF page", page), fieldBox("PDF evidence", evidence), fieldBox("Note", note, { optional: true })),
          h(
            "div",
            { className: "tb-buttons" },
            button("Save correction", {
              onClick: (e) => {
                const v = isList
                  ? value.value
                      .split("\n")
                      .map((l) => l.trim())
                      .filter(Boolean)
                      .map((l) => {
                        const m = l.match(/^([^:：]{1,160})[:：]\s*(.+)$/u);
                        return m ? { label: m[1].trim(), value: m[2].trim() } : { label: null, value: l };
                      })
                  : value.value;
                run({ action: "set", value: v, page: page.value ? Number(page.value) : null, evidence: evidence.value || null, note: note.value || null }, e.currentTarget);
              }
            })
          )
        )
      );
    }
    const reason = h("select", null, state.meta.exceptionReasons.map((x) => h("option", { attrs: { value: x }, text: EXCEPTION_TEXT[x] || x })));
    const exNote = h("input", { attrs: { type: "text", maxlength: 500, placeholder: "Why? At least 10 characters" } });
    const wNote = fieldBox("Reason note", exNote, { hint: "Audited." });
    liveValidate(wNote, () => (exNote.value.trim().length < MIN_NOTE ? `Write at least ${MIN_NOTE} characters explaining why.` : null));
    sections.push(
      actionSection(
        "Value not in this PDF?",
        "Record an allowed exception instead of a value.",
        h("div", { className: "tb-fgrid tb-fgrid--tight" }, fieldBox("Reason", reason), wNote),
        h(
          "div",
          { className: "tb-buttons" },
          button("Record exception", {
            onClick: (e) => {
              if (!setError(wNote, exNote.value.trim().length < MIN_NOTE ? `Write at least ${MIN_NOTE} characters explaining why.` : null)) return exNote.focus();
              run({ action: "exception", reason: reason.value, note: exNote.value }, e.currentTarget);
            }
          })
        )
      )
    );
    return h("div", { className: "tb-field-actions" }, ...sections, out);
  }

  function needsAttention(f) {
    return ["uncertain", "conflicting"].includes(f.state) || Boolean(f.typeErrors && f.typeErrors.length) || (f.requirement === "required" && !SETTLED_STATES.has(f.state));
  }

  /** Field results with page + evidence. Without `submitField` the table is read-only (no Review… column). */
  function fieldsTable(result, submitField, submitAlias, onPage) {
    const readOnly = !submitField;
    const tbody = h("tbody");
    const fields = result.fields.filter((x) => x.enabled !== false);
    const pairs = [];
    for (const f of fields) {
      const actionsRow = h("tr", { className: "tb-actions-row", attrs: { hidden: true, "data-field-key": f.key } });
      let open = false;
      const toggle = button("Review…", {
        onClick: () => {
          open = !open;
          actionsRow.hidden = !open;
          toggle.textContent = open ? "Close" : "Review…";
          toggle.setAttribute("aria-expanded", String(open));
        }
      });
      toggle.setAttribute("aria-expanded", "false");
      const row = h(
        "tr",
        { className: `tb-frow tb-frow--${f.state}` },
        h("td", { className: "tb-cell-name", attrs: { "data-label": "Field" } }, h("span", { className: "tb-frow__label", text: f.label }), h("code", { className: "tb-key", text: f.key })),
        h("td", { attrs: { "data-label": "Value" } }, valueNode(f)),
        h("td", { attrs: { "data-label": "Type" }, text: TYPE_TEXT[f.type] || f.type }),
        h("td", { attrs: { "data-label": "Required" }, text: f.requirement === "required" ? (f.requiredGroup ? `Required · one of ${f.requiredGroup}` : "Required") : "Optional" }),
        h("td", { attrs: { "data-label": "Page" } }, f.page ? button(`p${f.page}`, { variant: "ghost", title: "Show this page with the evidence highlighted", onClick: () => onPage(f.page, f.evidence) }) : "—"),
        h("td", { className: "tb-evidence", attrs: { "data-label": "PDF evidence" }, text: f.evidence || "—" }),
        h("td", { attrs: { "data-label": "Method" }, text: METHOD_TEXT[f.method] || f.method || "—" }),
        h(
          "td",
          { attrs: { "data-label": "Validation" } },
          h("span", { className: `tb-state tb-state--${f.state}`, text: STATE_TEXT[f.state] || f.state }),
          f.typeErrors && f.typeErrors.length ? h("div", { className: "tb-small tb-small--warn", text: `type: ${f.typeErrors.join(", ")}` }) : null,
          ...(f.warnings || []).slice(0, 3).map((w) => h("div", { className: "tb-small", text: w })),
          f.method === "ai_grounded" && f.confidence ? h("div", { className: "tb-small", text: `model confidence: ${f.confidence} (not proof)` }) : null,
          f.correction && f.correction.by ? h("div", { className: "tb-small", text: `${f.correction.action} by ${f.correction.by} · ${fmtDate(f.correction.at)}` }) : null
        ),
        readOnly ? null : h("td", { className: "tb-cell-actions", attrs: { "data-label": "" } }, toggle)
      );
      tbody.appendChild(row);
      pairs.push({ f, row, actionsRow, isOpen: () => open });
      if (readOnly) continue;
      actionsRow.appendChild(
        h(
          "td",
          { attrs: { colspan: 9 } },
          fieldActionPanel(f, (body, btn) => submitField(f.key, body, btn)),
          submitAlias && f.type !== "table" && f.type !== "list"
            ? (() => {
                const alias = h("input", { attrs: { type: "text", maxlength: 120, placeholder: "PDF label that identifies this field" } });
                const wAlias = fieldBox("Add a PDF label mapping", alias, { hint: "Adds the label for this field and re-runs extraction." });
                return actionSection(
                  "Teach the template a label",
                  null,
                  h("div", { className: "tb-fgrid tb-fgrid--tight" }, wAlias),
                  h(
                    "div",
                    { className: "tb-buttons" },
                    button("Add label mapping & rerun", {
                      onClick: (e) => {
                        if (!setError(wAlias, alias.value.trim().length < 2 ? "Enter a label of at least 2 characters." : null)) return alias.focus();
                        submitAlias(f.key, alias.value, e.currentTarget);
                      }
                    })
                  )
                );
              })()
            : null
        )
      );
      tbody.appendChild(actionsRow);
    }
    const attention = fields.filter(needsAttention).length;
    const settled = fields.filter((f) => SETTLED_STATES.has(f.state)).length;
    const onlyBox = h("input", { attrs: { type: "checkbox" }, disabled: !attention });
    onlyBox.addEventListener("change", () => {
      for (const p of pairs) {
        const hide = onlyBox.checked && !needsAttention(p.f);
        p.row.hidden = hide;
        p.actionsRow.hidden = hide || !p.isOpen();
      }
    });
    return h(
      "div",
      null,
      h(
        "div",
        { className: "tb-fields-toolbar" },
        h("p", { className: "tb-fstats" }, h("strong", { text: `${fields.length} fields` }), ` · ${settled} verified, corrected or excused`, attention ? h("span", { className: "tb-fstats__bad", text: ` · ${attention} need attention` }) : h("span", { className: "tb-fstats__ok", text: " · nothing needs attention" })),
        checkRow(onlyBox, "Show only fields that need attention")
      ),
      h("div", { className: "tb-table-wrap tb-table-wrap--card" }, h("table", { className: "tb-table tb-table--fields" }, h("thead", null, h("tr", null, ...["Field", "Value", "Type", "Required", "Page", "PDF evidence", "Method", "Validation", ...(readOnly ? [] : [""])].map((t) => h("th", { attrs: { scope: "col" }, text: t })))), tbody))
    );
  }

  /* shared by the run result and the draft editor */

  const BLOCK_GROUPS = [
    { codes: ["REQUIRED_FIELD_UNRESOLVED"], title: "Required fields not resolved", hint: "Verify, correct or record an allowed exception for each one." },
    { codes: ["FIELD_CONFLICT"], title: "Conflicting values", hint: "The PDF gives more than one value — choose and verify one." },
    { codes: ["EXTRACTION_UNRELIABLE"], title: "PDF extraction", hint: "Every value must be checked against the PDF, and how it was checked recorded." },
    { codes: ["RECRUITMENT_MATCH_UNRESOLVED"], title: "Recruitment association", hint: "Select the recruitment this notice belongs to, or confirm a new one." }
  ];
  const WARNING_GROUPS = [{ codes: ["OPTIONAL_FIELD_CONFLICT"], title: "Optional fields with conflicting values", hint: "Kept out of the draft until someone chooses a value." }];
  const FINDING_LIST_MAX = 10;

  function plural(n, word) {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
  }

  function keyCode(key) {
    return h("code", { className: "tb-key tb-key--inline", text: key });
  }

  function issueItem(issue, labels) {
    const required = issue.code === "REQUIRED_FIELD_UNRESOLVED" && /^Required:\s*/.test(issue.message || "");
    const label = required ? issue.message.replace(/^Required:\s*/, "").replace(/\s+—.*$/, "") : issue.field ? labels.get(issue.field) : null;
    if (!label) return h("li", { text: issue.message || issue.code });
    return h("li", null, h("strong", { text: label }), issue.field ? " " : null, issue.field ? keyCode(issue.field) : null);
  }

  function groupIssues(list, groups, otherTitle) {
    const out = groups.map((g) => ({ ...g, items: [] }));
    const other = { codes: [], title: otherTitle, hint: null, items: [] };
    for (const it of list || []) (out.find((g) => g.codes.includes(it.code)) || other).items.push(it);
    return [...out, other].filter((g) => g.items.length);
  }

  function findingGroup(tone, title, hint, items) {
    const list = (arr) => h("ul", { className: "tb-finding__list" }, arr);
    return h(
      "section",
      { className: `tb-finding tb-finding--${tone}` },
      h("h4", { className: "tb-finding__title" }, h("span", { text: title }), h("span", { className: "tb-finding__count", text: String(items.length) })),
      hint ? h("p", { className: "tb-finding__hint", text: hint }) : null,
      list(items.slice(0, FINDING_LIST_MAX)),
      items.length > FINDING_LIST_MAX ? h("details", { className: "tb-finding__more" }, h("summary", { text: `Show ${items.length - FINDING_LIST_MAX} more` }), list(items.slice(FINDING_LIST_MAX))) : null
    );
  }

  /** Publication blocks, warnings and field gaps of one extraction, grouped by what has to be done. */
  function findingsNode({ fields, blocks, warnings, extraction, tables }) {
    const enabled = (fields || []).filter((f) => f.enabled !== false);
    const labels = new Map(enabled.map((f) => [f.key, f.label || f.key]));
    const fieldItem = (f, note) => h("li", null, h("strong", { text: f.label || f.key }), " ", keyCode(f.key), note ? h("span", { className: "tb-finding__meta", text: ` · ${note}` }) : null);
    const groups = [];
    for (const g of groupIssues(blocks, BLOCK_GROUPS, "Other publication blocks")) {
      let hint = g.hint;
      if (g.codes.includes("EXTRACTION_UNRELIABLE") && extraction) {
        const ocr = (extraction.ocrPages || []).length ? ` Pages read by OCR: p${extraction.ocrPages.join(", p")}.` : "";
        hint = `${hint}${ocr}`;
      }
      groups.push(findingGroup("block", g.title, hint, g.items.map((it) => issueItem(it, labels))));
    }
    const badType = enabled.filter((f) => f.typeErrors && f.typeErrors.length);
    if (badType.length) groups.push(findingGroup("warn", "Values in the wrong format", "The value does not match the field’s type rules.", badType.map((f) => fieldItem(f, f.typeErrors.join(", ")))));
    for (const g of groupIssues(warnings, WARNING_GROUPS, "Other warnings")) groups.push(findingGroup("warn", g.title, g.hint, g.items.map((it) => issueItem(it, labels))));
    const noEvidence = enabled.filter((f) => f.value != null && f.type !== "table" && !f.evidence && f.state !== "exception");
    if (noEvidence.length) groups.push(findingGroup("warn", "Values without PDF evidence", "No PDF text backs these values — check them against the PDF.", noEvidence.map((f) => fieldItem(f, f.page ? `p${f.page}` : "no page"))));
    const tableIssues = (tables || []).flatMap((t) => (t.issues || []).filter((i) => i.severity !== "info").map((i) => ({ page: t.page, message: i.message })));
    if (tableIssues.length) groups.push(findingGroup("warn", "Vacancy table warnings", "Rows of a table whose totals do not agree are not used as facts.", tableIssues.map((i) => h("li", { text: `Page ${i.page}: ${i.message}` }))));
    const missing = enabled.filter((f) => f.state === "missing");
    if (missing.length) groups.push(findingGroup("info", "Not found in the PDF", "Missing values stay empty — nothing is invented.", missing.map((f) => fieldItem(f, f.requirement === "required" ? "required" : "optional"))));
    const n = (blocks || []).length;
    const gate = n
      ? h("p", { className: "tb-findings__gate tb-findings__gate--blocked" }, h("strong", { text: `Publishing is blocked by ${plural(n, "item")}.` }), " Resolve them first; a person always reviews and publishes.")
      : h("p", { className: "tb-findings__gate tb-findings__gate--ok" }, h("strong", { text: "No template-level block." }), " A person still reviews and publishes.");
    return h("div", { className: "tb-findings" }, gate, groups.length ? h("div", { className: "tb-findings__grid" }, groups) : h("p", { className: "tb-small", text: "No missing fields, conflicts or warnings." }));
  }

  /** `summary` is the server's run summary when there is one; otherwise counts come from the fields. */
  function statsNode(fields, blocks, warnings, summary) {
    const s = summary || {};
    const enabled = (fields || []).filter((f) => f.enabled !== false);
    const count = (states) => enabled.filter((f) => states.includes(f.state)).length;
    const valued = enabled.filter((f) => f.value != null && f.state !== "conflicting");
    const withValue = s.withValue != null ? s.withValue : valued.length;
    const cov = s.evidenceCoverage != null ? s.evidenceCoverage : valued.length ? Math.round((valued.filter((f) => f.evidence).length / valued.length) * 100) : null;
    const missing = count(["missing"]);
    const unsure = count(["conflicting", "uncertain"]);
    const tiles = [
      ["Fields read", enabled.length, null],
      ["With a value", withValue, null],
      ["Evidence coverage", cov == null ? "—" : `${cov}%`, cov == null ? null : cov >= 90 ? "ok" : "warn"],
      ["Verified / corrected / excused", count([...SETTLED_STATES]), null],
      ["Missing", missing, missing ? "info" : null],
      ["Conflicting / uncertain", unsure, unsure ? "warn" : null],
      ["Publication blocks", (blocks || []).length, (blocks || []).length ? "bad" : "ok"],
      ["Warnings", (warnings || []).length, (warnings || []).length ? "warn" : null]
    ];
    return h("div", { className: "tb-stats" }, tiles.map(([label, value, tone]) => h("div", { className: `tb-stat${tone ? ` tb-stat--${tone}` : ""}` }, h("span", { className: "tb-stat__value", text: String(value) }), h("span", { className: "tb-stat__label", text: label }))));
  }

  function templateHref(t) {
    if (!t) return null;
    if (t.id != null) return `#template=${t.id}`;
    return t.ref ? `#template=${String(t.ref).replace(/^db:/, "")}` : null;
  }

  function templateText(t) {
    if (!t) return "No template";
    const kind = t.system ? "built-in universal" : t.scope === "source_profile" ? "source profile" : "universal";
    return `${t.name}${t.versionNo ? ` v${t.versionNo}` : ""} · ${kind}${t.versionLabel ? ` (${t.versionLabel})` : ""}`;
  }

  function templateLink(t) {
    const href = templateHref(t);
    return href ? h("a", { attrs: { href }, text: templateText(t) }) : templateText(t);
  }

  function selectionText(sel) {
    if (!sel) return undefined;
    if (sel.mode === "admin_selected") return `Chosen before extraction${sel.selectedBy ? ` by ${sel.selectedBy}` : ""}${sel.selectedAt ? ` · ${fmtDate(sel.selectedAt)}` : ""} (Auto-detect off)`;
    const level = sel.level === "built_in" ? "built-in universal" : String(sel.level || "—").replace(/_/g, " ");
    return `${sel.mode === "auto" ? "Auto-detect · " : ""}${level}${sel.reason ? ` (${String(sel.reason).replace(/_/g, " ")})` : ""}`;
  }

  function selectionBadge(sel) {
    if (!sel || !sel.mode) return null;
    return badge(sel.mode === "admin_selected" ? "Template chosen by admin" : "Template auto-detected", "neutral");
  }

  function sourceText(s) {
    if (!s) return undefined;
    return `${s.url || "no official URL"} — ${s.authorized ? `configured official source${s.siteName ? ` (${s.siteName})` : ""}` : `not trusted (${String(s.reason || "unknown").replace(/_/g, " ")})`}`;
  }

  function classificationText(c) {
    if (!c) return undefined;
    return `${c.documentType || "—"}${c.overridden ? ` (set manually; classifier said ${c.classifiedType})` : ""} · ${c.family ? familyLabel(c.family) : "no template family"}${c.confidence != null ? ` · classifier confidence ${c.confidence}` : ""}`;
  }

  function extractionText(ex, note) {
    if (!ex) return undefined;
    const list = (a) => (Array.isArray(a) ? a : []);
    return `${ex.reliable === false ? "UNRELIABLE" : "readable"}${ex.pageCount ? ` · ${plural(ex.pageCount, "page")}` : ""}${ex.documentKind ? ` · ${ex.documentKind}` : ""}${list(ex.ocrPages).length ? ` · OCR on p${ex.ocrPages.join(", p")}` : ""}${list(ex.languages).length ? ` · ${ex.languages.join("/")}` : ""}${list(ex.reasons).length ? ` · ${ex.reasons.join(", ")}` : ""}${note ? ` · ${note}` : ""}`;
  }

  function duplicateText(dup) {
    if (!dup || !dup.isDuplicate) return undefined;
    return `same PDF as ${dup.draftId ? `draft #${dup.draftId}` : `update #${dup.updateId}`}${dup.confirmedBy ? ` (confirmed by ${dup.confirmedBy})` : ""}`;
  }

  function reviewStateText(s) {
    const map = window.SSITemplateReview && window.SSITemplateReview.REVIEW_STATE_TEXT;
    return s ? (map && map[s]) || String(s).replace(/_/g, " ") : undefined;
  }

  function runTitle(run) {
    return `${run.purpose === "template_test" ? "Test Run" : "PDF Extraction Run"} #${run.id}`;
  }

  function runFactsNode(run, result) {
    const isTest = run.purpose === "template_test";
    const ex = result.extraction || {};
    const pdf = h(
      "span",
      null,
      `${run.sampleName || "sample.pdf"}${ex.pageCount ? ` · ${plural(ex.pageCount, "page")}` : ""}${run.sampleSha256 ? ` · sha256 ${run.sampleSha256.slice(0, 12)}…` : ""}`,
      run.sampleAvailable ? [" · ", h("a", { attrs: { href: `${API}/runs/${run.id}/sample.pdf`, target: "_blank", rel: "noopener" }, text: "Open the PDF" })] : null
    );
    const ai = result.ai || {};
    const act = result.activation;
    return dl([
      ["Run type", isTest ? "Template test — a sample PDF read with one saved template version" : "Official PDF preview — extraction before a draft is created"],
      ["Status", String(run.status || "—").replace(/_/g, " ")],
      ["Started", `${fmtDate(run.createdAt)}${run.createdBy ? ` · ${run.createdBy}` : ""}`],
      ["PDF", pdf],
      ["Template used", templateLink(result.template)],
      ["Template selection", selectionText(result.selection)],
      ["Document type", classificationText(result.classification)],
      ["Source", sourceText(result.source)],
      ["Extraction", extractionText(ex, result.extractionNote)],
      ["Extraction checked", result.extractionAcknowledgement && result.extractionAcknowledgement.by ? `${result.extractionAcknowledgement.by} · ${fmtDate(result.extractionAcknowledgement.at)}${result.extractionAcknowledgement.note ? ` — ${result.extractionAcknowledgement.note}` : ""}` : undefined],
      ["Values from", ai.factsSource === "ai" ? "local AI, grounded against the PDF" : `deterministic extraction (AI: ${ai.available ? "available" : `unavailable — ${ai.reason || "not configured"}`})`],
      ["Review state", reviewStateText(result.reviewState)],
      ["Duplicate", duplicateText(result.duplicate)],
      ["Activation check", act ? `${act.eligible ? "eligible" : "not eligible"}${(act.blockers || []).length ? ` — ${act.blockers.join("; ")}` : ""}${(act.warnings || []).length ? ` · warnings: ${act.warnings.join("; ")}` : ""}` : undefined],
      ["Configuration", result.configurationError || undefined],
      ["Draft created", linkedDraftNode(run) || undefined],
      ["Review Center", linkedReviewNode(run) || undefined]
    ]);
  }

  const RECRUITMENT_API = "/api/admin/recruitments";

  function recruitmentMeta(r) {
    return [r.department || r.organization, r.post_name || r.exam_name, r.advertisement_no ? `Advt ${r.advertisement_no}` : null, r.cycle_year, r.lifecycle_state ? String(r.lifecycle_state).replace(/_/g, " ") : null].filter(Boolean).join(" · ");
  }

  function recruitmentOption(r, selected, onSelect) {
    const meta = h("span", { className: "tb-rec__meta", text: recruitmentMeta(r) || "—" });
    // Match candidates carry only title and signals; the details come from the recruitment record.
    if (!recruitmentMeta(r))
      api("GET", `${RECRUITMENT_API}/${encodeURIComponent(r.id)}`).then((x) => {
        if (x.ok && x.body && x.body.data) meta.textContent = recruitmentMeta(x.body.data) || "—";
      });
    return h(
      "button",
      { className: `tb-rec${selected ? " is-selected" : ""}`, attrs: { type: "button", "aria-pressed": String(Boolean(selected)), "data-recruitment-id": r.id }, on: { click: () => onSelect(r) } },
      h("span", { className: "tb-rec__title", text: `#${r.id} ${r.title || "Untitled recruitment"}` }),
      meta,
      r.signals ? h("span", { className: "tb-rec__signals", text: r.signals }) : null
    );
  }

  async function searchRecruitments(q) {
    const r = await api("GET", `${RECRUITMENT_API}?search=${encodeURIComponent(q)}&limit=8`);
    if (!r.ok) return { error: errorText(r), rows: [] };
    return { rows: Array.isArray(r.body.data) ? r.body.data : [] };
  }

  /**
   * Recruitment association on a run (before the draft) or a saved draft. `submitMatch(body)`
   * saves through the server (select / confirm_new / clear) and re-renders the screen; it
   * resolves to an error text or null. Nothing is attached or created without that call.
   */
  function associationNode(result, submitMatch, opts = {}) {
    const m = result.matching || { status: "unresolved", candidates: [] };
    const family = result.classification && result.classification.family;
    const bound = opts.boundRecruitmentId != null ? Number(opts.boundRecruitmentId) : null;
    const res = m.resolution || null;
    const currentId = bound != null ? bound : m.status === "resolved_by_human" ? m.recruitmentId : null;
    const decided = currentId != null || m.status === "confirmed_new_by_human" || !m.blocksPublication;
    // Attached automatically by an earlier version: publishing waits for a person to confirm it.
    const autoAttached = bound != null && m.status === "matched";
    const editable = Boolean(submitMatch);
    const box = h("div", { className: "tb-assoc", attrs: { "data-assoc-state": decided ? "decided" : "open" } });
    const out = formStatus();
    let picking = editable && !decided;

    const save = async (body, btn) => {
      out.set("");
      const err = await busy(btn, () => submitMatch(body));
      if (err) out.set(err, "error");
    };

    function decidedView() {
      const wrap = h("div", { className: "tb-assoc__current" });
      if (currentId != null) {
        const title = h("strong", { text: `Recruitment #${currentId}` });
        const meta = h("span", { className: "tb-rec__meta", text: "" });
        api("GET", `${RECRUITMENT_API}/${encodeURIComponent(currentId)}`).then((r) => {
          if (!r.ok || !r.body || !r.body.data) return (meta.textContent = r.status === 404 ? "This recruitment no longer exists." : "");
          title.textContent = `#${currentId} ${r.body.data.title || ""}`.trim();
          meta.textContent = recruitmentMeta(r.body.data);
        });
        wrap.append(h("span", { className: "tb-assoc__mark", attrs: { "aria-hidden": "true" }, text: "✓" }), h("span", { className: "tb-assoc__body" }, title, meta));
      } else if (m.status === "confirmed_new_by_human") {
        wrap.append(h("span", { className: "tb-assoc__mark", attrs: { "aria-hidden": "true" }, text: "✓" }), h("span", { className: "tb-assoc__body" }, h("strong", { text: "New recruitment" }), h("span", { className: "tb-rec__meta", text: "Not linked to an existing recruitment" })));
      } else {
        wrap.append(h("span", { className: "tb-assoc__body" }, h("strong", { text: "Not needed" }), h("span", { className: "tb-rec__meta", text: m.message || "" })));
      }
      const by = res && res.by ? h("p", { className: "tb-small", text: `${res.action === "confirm_new" ? "Confirmed" : "Selected"} by ${res.by} · ${fmtDate(res.at)}${res.note ? ` — ${res.note}` : ""}` }) : null;
      const buttons = [];
      if (autoAttached) {
        wrap.classList.add("tb-assoc__current--unconfirmed");
        wrap.firstChild.textContent = "!";
        if (editable) buttons.push(button(`Confirm #${currentId}`, { variant: "primary", onClick: (e) => save({ action: "select", recruitmentId: currentId, note: null }, e.currentTarget) }));
      }
      if (editable && opts.syncReviewId && currentId != null && !autoAttached)
        buttons.push(button(`Link Review Center item #${opts.syncReviewId} to #${currentId}`, { variant: "primary", onClick: (e) => save({ action: "select", recruitmentId: currentId, note: null }, e.currentTarget) }));
      if (editable) buttons.push(button(currentId != null || m.status === "confirmed_new_by_human" ? "Change" : "Choose recruitment", { onClick: () => ((picking = true), render(true)) }));
      if (editable && opts.scope === "run" && res) buttons.push(button("Clear selection", { variant: "ghost", onClick: (e) => save({ action: "clear" }, e.currentTarget) }));
      return h("div", null, wrap, by, opts.reviewLine || null, buttons.length ? h("div", { className: "tb-buttons" }, buttons) : null);
    }

    function pickerView() {
      let selected = null;
      const changing = currentId != null;
      const candidates = (m.candidates || [])
        .filter((c) => c.recruitmentId || c.id)
        .map((c) => ({
          ...c,
          id: c.recruitmentId || c.id,
          signals: [c.level ? `${c.level}${c.score != null ? ` ${c.score}` : ""}` : null, (c.matchedSignals || []).length ? `matches ${c.matchedSignals.join(", ").toLowerCase()}` : null, (c.conflictingSignals || []).length ? `differs: ${c.conflictingSignals.join(", ").toLowerCase()}` : null].filter(Boolean).join(" · ")
        }));
      const options = [];
      const selectedLine = h("p", { className: "tb-assoc__selected", attrs: { "aria-live": "polite" } });
      const note = h("input", { attrs: { type: "text", maxlength: 500, placeholder: changing ? "Why it moves (10+ characters)" : "Optional" } });
      const wNote = fieldBox("Note", note, changing ? { required: true } : { optional: true });
      const saveBtn = button("Save association", { variant: "primary", disabled: true, onClick: (e) => {
        if (!selected) return;
        if (changing && selected.id !== currentId && !setError(wNote, note.value.trim().length < MIN_NOTE ? `Write at least ${MIN_NOTE} characters: the draft moves from #${currentId}.` : null)) return note.focus();
        save({ action: "select", recruitmentId: Number(selected.id), note: note.value.trim() || null }, e.currentTarget);
      } });
      const pick = (r) => {
        selected = r;
        for (const o of options) {
          const on = String(o.dataset.recruitmentId) === String(r.id);
          o.classList.toggle("is-selected", on);
          o.setAttribute("aria-pressed", String(on));
        }
        selectedLine.textContent = `Selected: #${r.id} ${r.title || ""}`;
        saveBtn.disabled = changing && Number(r.id) === currentId;
      };
      const optionNode = (r) => {
        const o = recruitmentOption(r, false, pick);
        options.push(o);
        return o;
      };

      const results = h("div", { className: "tb-rec-list", attrs: { "aria-live": "polite" } });
      const search = h("input", { className: "tb-assoc__search", attrs: { type: "search", maxlength: 120, placeholder: "Title, department, post or advt no.", "aria-label": "Search recruitments", autocomplete: "off" } });
      let timer = null;
      let seq = 0;
      search.addEventListener("input", () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const q = search.value.trim();
          const mine = ++seq;
          if (q.length < 2) return setChildren(results);
          setChildren(results, h("p", { className: "tb-small", text: "Searching…" }));
          const found = await searchRecruitments(q);
          if (mine !== seq) return;
          if (found.error) return setChildren(results, h("p", { className: "tb-small tb-small--warn", text: found.error }));
          options.splice(0, options.length, ...options.filter((o) => !results.contains(o)));
          setChildren(results, found.rows.length ? found.rows.map(optionNode) : h("p", { className: "tb-small", text: `No recruitment matches “${q}”.` }));
          if (selected) pick(selected);
        }, 250);
      });

      const candidateList = candidates.length ? h("div", { className: "tb-rec-list" }, candidates.map(optionNode)) : null;
      const status = h("p", { className: `tb-match tb-match--${m.blocksPublication && !changing ? "blocked" : "ok"}`, text: changing ? `Linked to #${currentId}. Choose another recruitment to move it.` : candidates.length ? "Choose the recruitment this notice belongs to." : "No suggested match." });
      const fromDetail =
        editable && !changing && LIFECYCLE_TARGET.recruitmentId
          ? h(
              "div",
              { className: "tb-assoc__section" },
              h("p", { className: "tb-action-section__title", text: "From Recruitment Detail" }),
              button(`Use Recruitment #${LIFECYCLE_TARGET.recruitmentId}`, {
                variant: "primary",
                onClick: (e) => save({ action: "select", recruitmentId: LIFECYCLE_TARGET.recruitmentId, note: null }, e.currentTarget)
              })
            )
          : null;
      const sections = [
        status,
        fromDetail,
        candidateList ? h("div", { className: "tb-assoc__section" }, h("p", { className: "tb-action-section__title", text: "Suggested" }), candidateList) : null,
        h("div", { className: "tb-assoc__section" }, fieldBox("Search recruitments", search, { wide: true }), results),
        h("div", { className: "tb-assoc__save" }, selectedLine, h("div", { className: "tb-fgrid tb-fgrid--tight" }, wNote), h("div", { className: "tb-buttons" }, saveBtn, decided ? button("Cancel", { variant: "ghost", onClick: () => ((picking = false), render()) }) : null))
      ];
      if (family === "NEW_RECRUITMENT" && m.status !== "confirmed_new_by_human") sections.push(newRecruitmentSection());
      return h("div", null, sections);
    }

    /** Confirming “new” is a separate decision, checked against existing recruitments first. */
    function newRecruitmentSection() {
      const wrap = h("div", { className: "tb-assoc__section tb-assoc__new" });
      const open = button("This is a new recruitment…", { variant: "ghost", onClick: () => start() });
      wrap.append(open);
      async function start() {
        open.hidden = true;
        const idv = m.identityEvidence || {};
        const q = String(idv.exam_name || idv.post_name || idv.organization || "").trim();
        const list = h("div", { className: "tb-rec-list" }, h("p", { className: "tb-small", text: "Checking existing recruitments…" }));
        const none = h("input", { attrs: { type: "checkbox" } });
        const noneRow = checkRow(none, "None of these is this notice");
        const note = h("textarea", { attrs: { rows: 2, maxlength: 500, placeholder: "Why this is a new recruitment (10+ characters)" } });
        const wNote = fieldBox("Reason", note, { required: true });
        const confirmBtn = button("Confirm new recruitment", { variant: "primary", onClick: (e) => {
          if (!noneRow.hidden && !none.checked) return setError(wNote, "Tick “None of these is this notice” first, or choose the existing recruitment above.");
          if (!setError(wNote, note.value.trim().length < MIN_NOTE ? `Write at least ${MIN_NOTE} characters.` : null)) return note.focus();
          save({ action: "confirm_new", note: note.value.trim() }, e.currentTarget);
        } });
        wrap.append(h("p", { className: "tb-action-section__title", text: "Possible existing recruitments" }), list, noneRow, h("div", { className: "tb-fgrid tb-fgrid--tight" }, wNote), h("div", { className: "tb-buttons" }, confirmBtn, button("Cancel", { variant: "ghost", onClick: () => ((picking = editable && !decided), render()) })));
        const found = q.length >= 2 ? await searchRecruitments(q) : { rows: [] };
        const rows = found.rows.filter((r) => !(m.candidates || []).some((c) => String(c.recruitmentId || c.id) === String(r.id)));
        const all = [...(m.candidates || []).filter((c) => c.recruitmentId || c.id).map((c) => ({ ...c, id: c.recruitmentId || c.id })), ...rows];
        noneRow.hidden = !all.length;
        setChildren(list, all.length ? all.map((r) => h("div", { className: "tb-rec tb-rec--static" }, h("span", { className: "tb-rec__title", text: `#${r.id} ${r.title || ""}` }), h("span", { className: "tb-rec__meta", text: recruitmentMeta(r) || "—" }))) : h("p", { className: "tb-small", text: found.error || (q ? `No existing recruitment matches “${q}”.` : "No identity was read from the PDF to search with.") }));
      }
      return wrap;
    }

    function render(focus) {
      setChildren(box, picking ? pickerView() : decidedView(), out);
      if (focus) {
        const s = box.querySelector(".tb-assoc__search");
        if (s) s.focus();
      }
    }
    render();
    const node = card(opts.title || "Recruitment association", box);
    node.classList.add("tb-card--assoc");
    node.tbFocus = () => {
      node.scrollIntoView({ behavior: "smooth", block: "start" });
      if (!picking && editable) {
        picking = true;
        render(true);
      } else render(true);
    };
    return node;
  }

  function tablesNode(result) {
    const nodes = [];
    for (const t of result.tables || []) {
      nodes.push(
        h(
          "div",
          { className: `tb-vtable ${t.ok ? "tb-vtable--ok" : "tb-vtable--warn"}` },
          h("p", null, h("strong", { text: `Page ${t.page}: ${t.ok ? "row and column totals agree" : "not validated — rows are not used as facts"}` }), t.grandTotal != null ? ` · grand total ${t.grandTotal}` : "", t.header ? h("div", { className: "tb-small", text: t.header }) : null),
          h("div", { className: "tb-table-wrap" }, h("table", { className: "tb-table tb-table--compact" }, h("thead", null, h("tr", null, h("th", { text: "Row" }), ...(t.categories || []).map((c) => h("th", { text: c })), h("th", { text: "Row total" }))), h("tbody", null, t.rows.map((r) => h("tr", null, h("td", { text: r.label || "—" }), ...r.numbers.map((n) => h("td", { text: String(n) })), h("td", { text: r.total != null ? String(r.total) : "—" })))))),
          (t.issues || []).filter((x) => x.severity !== "info").length ? h("ul", { className: "tb-list tb-list--warn" }, t.issues.filter((x) => x.severity !== "info").map((x) => h("li", { text: `${x.severity}: ${x.message}` }))) : null
        )
      );
    }
    for (const t of result.rawTables || []) {
      nodes.push(
        h(
          "details",
          { className: "tb-rawtable" },
          h("summary", { text: `Page ${t.page}: extracted table ${t.rowCount} × ${t.columnCount}${t.columnPositions ? ` · column x: ${t.columnPositions.join(", ")}` : " · column positions unknown"}` }),
          h("div", { className: "tb-table-wrap" }, h("table", { className: "tb-table tb-table--compact" }, h("tbody", null, t.rows.map((r) => h("tr", null, r.map((c) => h("td", { text: c || "" })))))))
        )
      );
    }
    return nodes.length ? card("Tables", ...nodes) : null;
  }

  function highlight(text, evidence) {
    const pre = h("pre", { className: "tb-page-text" });
    const src = String(text || "");
    const ev = String(evidence || "").replace(/\s+/g, " ").trim();
    if (!ev) {
      pre.textContent = src;
      return pre;
    }
    const flat = src.replace(/\s+/g, " ");
    let idx = flat.toLowerCase().indexOf(ev.toLowerCase());
    let len = ev.length;
    if (idx < 0 && ev.length > 40) {
      idx = flat.toLowerCase().indexOf(ev.slice(0, 40).toLowerCase());
      len = 40;
    }
    if (idx < 0) {
      pre.textContent = flat;
      pre.appendChild(h("div", { className: "tb-small tb-small--warn", text: "Evidence text not found verbatim on this page." }));
      return pre;
    }
    pre.appendChild(document.createTextNode(flat.slice(0, idx)));
    pre.appendChild(h("mark", { text: flat.slice(idx, idx + len) }));
    pre.appendChild(document.createTextNode(flat.slice(idx + len)));
    return pre;
  }

  function pageViewer(run) {
    const out = h("div", { className: "tb-page-view" }, h("p", { className: "tb-small", text: "Choose a page." }));
    const pageButtons = new Map();
    const nav = h(
      "div",
      { className: "tb-buttons tb-page-nav" },
      (run.pages || []).map((p) => {
        const b = button(`p${p.page}${p.ocrUsed ? "·OCR" : ""}`, { variant: "ghost", className: "tb-page-btn", title: `${p.chars} chars${p.ocrUsed ? " · OCR" : ""}${p.status ? ` · ${p.status}` : ""}`, onClick: () => open(p.page, null) });
        pageButtons.set(p.page, b);
        return b;
      })
    );
    async function open(pageNo, evidence) {
      for (const [n, b] of pageButtons) b.classList.toggle("is-current", n === pageNo);
      setChildren(out, h("p", { className: "tb-small", text: `Loading page ${pageNo}…` }));
      const r = await api("GET", `${API}/runs/${run.id}/pages/${pageNo}`);
      if (!r.ok) return setChildren(out, h("p", { text: errorText(r) }));
      const pdfLink = run.sampleAvailable ? h("a", { attrs: { href: `${API}/runs/${run.id}/sample.pdf#page=${pageNo}`, target: "_blank", rel: "noopener" }, text: `Open the PDF at page ${pageNo}` }) : h("span", { className: "tb-small", text: "Original PDF not stored" });
      setChildren(out, h("p", null, h("strong", { text: `Page ${pageNo} — extracted text` }), " · ", pdfLink, r.body.data.quality && r.body.data.quality.ocrUsed ? h("span", { className: "tb-small tb-small--warn", text: " · read by OCR" }) : null), highlight(r.body.data.text, evidence));
      out.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    return { node: card("PDF pages · evidence viewer", run.pages && run.pages.length ? nav : h("p", { className: "tb-small", text: "No extracted pages (the PDF could not be read)." }), out), open };
  }

  /** #run=<id> — the result of one extraction run: what was read, what is missing, and why. */
  async function openRun(id) {
    show("Run");
    const seq = state.routeSeq;
    const view = document.getElementById("tbViewRun");
    const back = linkButton("← PDF runs", "#process", "ghost", { size: "md" });
    setPageHead({ mode: "run", crumbs: [{ text: `Run #${id}` }], title: `Run #${id}`, intro: "Loading the run result…", actions: [back] });
    setChildren(view, loadingCard("Loading the run result…"));
    const r = await api("GET", `${API}/runs/${encodeURIComponent(id)}`);
    if (!routeIsCurrent(seq)) return;
    if (!r.ok) {
      setPageHead({ mode: "run", crumbs: [{ text: `Run #${id}` }], title: `Run #${id}`, intro: "This run could not be opened.", actions: [back] });
      return setChildren(view, card("This run could not be opened", h("p", { className: "tb-small tb-small--warn", text: errorText(r) })));
    }
    renderRun(r.body.data, seq);
  }

  /** Inline “acknowledge extraction limits” form; `onSubmit(note, button)` saves it. */
  function acknowledgeForm(onSubmit) {
    const note = h("textarea", { attrs: { rows: 2, maxlength: 500, placeholder: "How the values were checked against the PDF" } });
    const wNote = fieldBox("How were the values checked?", note, { wide: true, hint: `At least ${MIN_NOTE} characters. Audited. Does not verify any value.` });
    const form = h("div", { className: "tb-ack__form", attrs: { hidden: true } });
    const toggle = button("Acknowledge extraction limits…", {
      onClick: () => {
        form.hidden = !form.hidden;
        toggle.setAttribute("aria-expanded", String(!form.hidden));
        if (!form.hidden) note.focus();
      }
    });
    toggle.setAttribute("aria-expanded", "false");
    const save = button("Record acknowledgement", {
      variant: "primary",
      onClick: async (e) => {
        if (!setError(wNote, note.value.trim().length < MIN_NOTE ? `Write at least ${MIN_NOTE} characters.` : null)) return note.focus();
        const err = await onSubmit(note.value.trim(), e.currentTarget);
        if (err) setError(wNote, err);
      }
    });
    const cancel = button("Cancel", { variant: "ghost", onClick: () => ((form.hidden = true), toggle.setAttribute("aria-expanded", "false")) });
    form.append(wNote, h("div", { className: "tb-buttons" }, save, cancel));
    return h("div", { className: "tb-ack" }, toggle, form);
  }

  function ackDoneNode(ack) {
    return h("p", { className: "tb-ack tb-ack--done" }, h("strong", { text: "Extraction limits acknowledged" }), ` by ${ack.by} · ${fmtDate(ack.at)}`, h("span", { className: "tb-small", text: " · values still need verification" }));
  }

  const blockCount = (x) => ((x && x.result && x.result.publicationBlocks) || []).length;
  const fieldIn = (x, key) => ((x && x.result && x.result.fields) || []).find((f) => f.key === key) || null;
  const blocksText = (n) => (n ? plural(n, "publish block") : "no publish blocks");

  /** What a re-extraction changed: values, and verifications that no longer match the new text. */
  function extractionDiff(before, after) {
    let changed = 0;
    let stale = 0;
    for (const f of (after.result && after.result.fields) || []) {
      const old = fieldIn(before, f.key);
      if (!old) continue;
      if (JSON.stringify(old.value) !== JSON.stringify(f.value)) changed += 1;
      if (SETTLED_STATES.has(old.state) && !SETTLED_STATES.has(f.state)) stale += 1;
    }
    return { changed, stale };
  }

  function renderRun(run, seq, flash) {
    if (!routeIsCurrent(seq)) return;
    const view = document.getElementById("tbViewRun");
    const result = run.result;
    const isTest = run.purpose === "template_test";
    const archivedRun = Boolean(run.archivedAt);
    const editable = run.status === "previewed" && !archivedRun;
    const t = result && result.template;
    const tplHref = templateHref(t);
    const statusText = String(run.status || "").replace(/_/g, " ");
    const headActions = [isTest ? linkButton(tplHref ? "← Back to the template" : "← All templates", tplHref || "#templates", "ghost", { size: "md" }) : linkButton("← PDF runs", "#process", "ghost", { size: "md" })];
    const draftLink = runLink(run, "draft");
    const draftLive = Boolean(draftLink && draftLink.state !== "deleted");
    if (draftLive) headActions.push(linkButton(`Open Draft #${draftLink.id}`, `#draft=${draftLink.id}`, null, { size: "md" }), linkButton("Open in Generator", `/generator?draftId=${draftLink.id}`, "primary", { size: "md" }));
    const pages = result && result.extraction && result.extraction.pageCount;
    setPageHead({
      mode: "run",
      crumbs: isTest ? [{ text: "Templates", href: "#templates" }, ...(tplHref ? [{ text: t.name, href: tplHref }] : []), { text: `Test Run #${run.id}` }] : [{ text: "Process official PDF", href: "#process" }, { text: `Run #${run.id}` }],
      title: runTitle(run),
      intro: result ? `${run.sampleName || "Sample PDF"}${pages ? ` · ${plural(pages, "page")}` : ""} · ${t ? `“${t.name}”` : "no template"}` : "This run has no stored result.",
      badges: [badge(editable ? "Open for checking" : "Read-only", "mode-run"), badge(isTest ? "Template test" : "Official PDF preview", "neutral"), isTest || !result ? null : selectionBadge(result.selection), runStatusBadge(run.status), archivedRun ? badge("archived", "neutral") : null].filter(Boolean),
      actions: headActions
    });
    if (!result) return setChildren(view, card("No result", h("p", { text: "This run has no result to show." })));
    const viewer = pageViewer(run);
    const resultLine = formStatus("tb-action-result");
    if (flash) resultLine.set(flash.text, flash.kind);

    /* one request at a time: every action control is locked while a request is in flight */
    const lockable = [];
    let inFlight = false;
    const lock = () => {
      inFlight = true;
      for (const c of lockable) c.disabled = true;
      return () => {
        inFlight = false;
        for (const c of lockable) c.disabled = c.dataset.tbDisabled === "1";
      };
    };
    const reloadStale = async () => {
      const fresh = await api("GET", `${API}/runs/${run.id}`);
      if (!fresh.ok || !routeIsCurrent(seq)) return false;
      renderRun(fresh.body.data, seq, { text: "This preview changed in another window. The latest version is shown; your click changed nothing.", kind: "warn" });
      return true;
    };
    /** POST a run action, then show the saved run with a message built from the server response. */
    const act = async (btn, path, body, describe, opts = {}) => {
      if (inFlight) return "Another change is still being saved.";
      const release = lock();
      if (!opts.quiet) resultLine.set("");
      let r;
      try {
        r = await busy(btn, () => api("POST", `${API}/runs/${run.id}${path}`, { revision: run.revision, ...body }));
      } finally {
        release();
      }
      if (!routeIsCurrent(seq)) return null;
      if (!r.ok) {
        if (r.body && r.body.code === "STALE_REVISION" && (await reloadStale())) return null;
        if (!opts.quiet) resultLine.set(errorText(r), "error");
        return errorText(r);
      }
      const next = r.body.data;
      renderRun(next, seq, describe ? { text: describe(next), kind: "ok" } : null);
      if (next.profileSuggestion && next.profileSuggestion.suggested) message("A source-profile suggestion is waiting in “Profile suggestions”.", "info");
      return null;
    };
    const lockableButton = (b, disabled) => {
      b.dataset.tbDisabled = disabled ? "1" : "0";
      b.disabled = Boolean(disabled);
      lockable.push(b);
      return b;
    };

    const currentType = run.documentTypeOverride || "";
    const docType = docTypeSelect(currentType, "Use detected type");
    docType.id = uid();
    const clearedChecks = Object.keys((run.corrections && run.corrections.fields) || {}).length;
    const applyBtn = lockableButton(
      button("Apply document type", {
        onClick: async (e) => {
          const btn = e.currentTarget;
          if (clearedChecks && !(await confirmSimple("Change the document type?", `${plural(clearedChecks, "field check")} recorded on this preview will be cleared, because a different template may apply.`, "Change document type", "danger"))) return;
          act(btn, "/document-type", { documentType: docType.value || null }, (next) => `Document type ${(next.result.classification && next.result.classification.documentType) || "—"} · ${next.result.template ? `template “${next.result.template.name}”` : "no template"} · ${blocksText(blockCount(next))}${clearedChecks ? ` · ${plural(clearedChecks, "field check")} cleared` : ""}.`);
        }
      }),
      true
    );
    docType.addEventListener("change", () => {
      applyBtn.dataset.tbDisabled = docType.value === currentType ? "1" : "0";
      if (!inFlight) applyBtn.disabled = applyBtn.dataset.tbDisabled === "1";
    });
    lockable.push(docType);
    docType.dataset.tbDisabled = "0";
    const revalidateBtn = lockableButton(
      button("Re-run validation", {
        variant: "ghost",
        onClick: (e) => {
          const was = blockCount(run);
          act(e.currentTarget, "/revalidate", {}, (next) => `Checks re-run · ${blocksText(blockCount(next))}${blockCount(next) !== was ? ` (was ${was})` : ""}.`);
        }
      })
    );
    const rerunBtn = run.sampleAvailable
      ? lockableButton(
          button("Re-run extraction", {
            variant: "ghost",
            onClick: (e) =>
              act(e.currentTarget, "/rerun-extraction", {}, (next) => {
                const diff = extractionDiff(run, next);
                const p = next.result.extraction && next.result.extraction.pageCount;
                return `PDF read again${p ? ` · ${plural(p, "page")}` : ""} · ${diff.changed ? plural(diff.changed, "value") + " changed" : "no value changed"}${diff.stale ? ` · ${plural(diff.stale, "verification")} no longer match the PDF and need checking again` : ""} · ${blocksText(blockCount(next))}.`;
              })
          })
        )
      : null;
    const ack = result.extractionAcknowledgement || (run.corrections && run.corrections.extractionAcknowledgement);
    const ackNode = result.extraction && result.extraction.reliable === false ? (ack && ack.by ? ackDoneNode(ack) : editable ? acknowledgeForm((note, btn) => act(btn, "/acknowledge-extraction", { note }, () => "Extraction limits acknowledged. Each required value still needs verification.", { quiet: true })) : null) : null;
    if (ackNode) ackNode.querySelectorAll("button").forEach((b) => lockableButton(b));

    const discardBtn = lockableButton(
      button("Discard preview", {
        variant: "danger",
        onClick: async (e) => {
          const btn = e.currentTarget;
          if (inFlight) return;
          const ok = await confirmSimple(`Discard ${isTest ? "test" : "preview"} #${run.id}?`, "It is closed and no draft is created from it.", "Discard", "danger");
          if (!ok) return;
          const release = lock();
          let r;
          try {
            r = await busy(btn, () => api("POST", `${API}/runs/${run.id}/discard`, { revision: run.revision }));
          } finally {
            release();
          }
          if (!routeIsCurrent(seq)) return;
          if (!r.ok) {
            if (r.body && r.body.code === "STALE_REVISION" && (await reloadStale())) return;
            return resultLine.set(errorText(r), "error");
          }
          go(isTest && run.templateId ? `#template=${run.templateId}/test` : "#process", `${isTest ? "Test" : "Preview"} #${run.id} discarded. No draft was created.`, "ok");
        }
      })
    );

    async function createDraft(btn) {
      if (inFlight) return;
      const blocks = result.publicationBlocks || [];
      const ok = await confirmTyped(
        `Create a draft from Run #${run.id}?`,
        `The draft opens in the Generator for preview, publish checks and Manual Publish. ${blocks.length ? `${plural(blocks.length, "check")} will still block Manual Publish until resolved on the draft.` : "Manual Publish by a person is still required."} Nothing is published.`,
        "CREATE",
        "Create draft",
        "default"
      );
      if (!ok) return;
      // Used only when the draft is associated with an existing recruitment.
      const eventType = stageSelect && stageSelect.value ? stageSelect.value : null;
      const stageField = eventType ? { eventType } : {};
      const release = lock();
      let r;
      try {
        r = await busy(btn, () => api("POST", `${API}/runs/${run.id}/create-draft`, { revision: run.revision, confirm: true, ...stageField }));
        if (!r.ok && r.body && r.body.code === "DUPLICATE_NOTICE") {
          const again = await confirmTyped("Duplicate notice", `${r.body.message}`, "DUPLICATE", "Create another draft");
          if (!again) return;
          const note = window.prompt("Why is another draft needed for the same PDF? (10+ characters, audited)");
          if (!note) return;
          const fresh = await api("GET", `${API}/runs/${run.id}`);
          const revision = fresh.ok && fresh.body && fresh.body.data ? fresh.body.data.revision : run.revision;
          r = await busy(btn, () => api("POST", `${API}/runs/${run.id}/create-draft`, { revision, confirm: true, confirmDuplicate: true, note, ...stageField }));
        }
      } finally {
        release();
      }
      if (!routeIsCurrent(seq)) return;
      if (!r.ok) {
        if (r.body && r.body.code === "STALE_REVISION" && (await reloadStale())) return;
        return resultLine.set(errorText(r), "error");
      }
      const d = r.body.data;
      const binding = d.stageBinding || null;
      resultLine.set(
        `${d.created ? `Draft #${d.draftId} created from Run #${run.id}.` : d.reused ? `This PDF already has Draft #${d.draftId}; it was reused. No second draft was created.` : `Draft #${d.draftId} was already created from Run #${run.id}.`}${
          binding ? (binding.ok ? ` Bound to a new pending stage (update #${binding.workspaceId}).` : ` Stage not bound: ${binding.message}`) : ""
        } Opening it in the Generator…`,
        binding && !binding.ok ? "error" : "ok"
      );
      const open = () => window.location.assign(`/generator?draftId=${encodeURIComponent(d.draftId)}`);
      if (binding && !binding.ok) setTimeout(open, 2500);
      else open();
    }
    const stageSelect =
      run.purpose === "generator_preview"
        ? h("select", { attrs: { id: `tbStageForRun${run.id}`, "aria-label": "Stage of the existing recruitment" } })
        : null;
    if (stageSelect) {
      const family = (result.classification && result.classification.family) || "";
      const suggested = LIFECYCLE_TARGET.stage || FAMILY_STAGE_SUGGESTION[family] || "";
      stageSelect.append(h("option", { attrs: { value: "" }, text: "Stage (existing recruitment)…" }));
      for (const [value, text] of STAGE_CHOICES) {
        const o = h("option", { attrs: { value }, text });
        if (value === suggested) o.selected = true;
        stageSelect.append(o);
      }
    }
    const createBtn = run.purpose === "generator_preview" ? lockableButton(button("Create draft…", { variant: "primary", size: "md", onClick: (e) => createDraft(e.currentTarget) })) : null;

    const actions = editable
      ? h(
          "div",
          { className: "tb-actionbar" },
          h("div", { className: "tb-actionbar__group" }, h("div", { className: "tb-inline-field" }, h("label", { className: "tb-f__label", attrs: { for: docType.id }, text: "Document type" }), docType), applyBtn, revalidateBtn, rerunBtn),
          h(
            "div",
            { className: "tb-actionbar__group tb-actionbar__group--end" },
            discardBtn,
            stageSelect ? h("div", { className: "tb-inline-field" }, h("label", { className: "tb-f__label", attrs: { for: stageSelect.id }, text: "Stage" }), stageSelect) : null,
            createBtn
          )
        )
      : null;
    const restoreBtn = button("Restore to history", {
      onClick: () =>
        busy(restoreBtn, async () => {
          const r = await api("POST", `${API}/runs/${run.id}/restore`, { confirm: true });
          if (!r.ok) return toast(errorText(r), "error");
          toast(`Run #${run.id} restored to the active history.`);
          openRun(run.id);
        })
    });
    const notice = archivedRun
      ? callout(
          "neutral",
          h(
            "div",
            null,
            h("strong", { text: "Archived run. " }),
            `Archived ${fmtDate(run.archivedAt)}${run.archivedBy ? ` by ${run.archivedBy}` : ""}. Hidden from ${isTest ? "Test history" : "Recent previews"}${draftLive ? `; Draft #${draftLink.id} is kept` : ""}.`
          ),
          h("div", { className: "tb-buttons" }, restoreBtn)
        )
      : editable
        ? null
        : callout(
            "neutral",
            h(
              "div",
              null,
              h("strong", { text: "Read-only. " }),
              `${{ draft_created: "Closed: a draft was created from this run", discarded: "Discarded — no draft was created", failed: "Failed" }[run.status] || statusText}.`,
              draftLive ? ` Corrections happen on Draft #${draftLink.id}.` : draftLink ? ` Draft #${draftLink.id} was deleted; process the PDF again for a new draft.` : ""
            ),
            draftLive ? h("div", { className: "tb-buttons" }, linkButton(`Open Draft #${draftLink.id}`, `#draft=${draftLink.id}`, "primary")) : null
          );
    const act2 = result.activation;
    const activationNote =
      isTest && act2
        ? callout(
            act2.eligible ? "ok" : "warn",
            h("div", null, h("strong", { text: act2.eligible ? "Eligible for activation. " : "Not eligible for activation. " }), act2.eligible ? "" : (act2.blockers || []).join("; ") || "Fix the fields, save and test again."),
            tplHref ? linkButton("Back to the template", tplHref) : null
          )
        : null;
    const blocks = result.publicationBlocks || [];
    const warnings = result.publicationWarnings || [];
    const summary = result.summary || {};
    const describeField = (key, action) => (next) => {
      const f = fieldIn(next, key);
      return `${(f && f.label) || key}: ${f ? STATE_TEXT[f.state] || f.state : action} · ${blocksText(blockCount(next))}.`;
    };
    const fields = card(
      "Extracted fields",
      fieldsTable(
        result,
        editable ? (key, body, btn) => act(btn, `/fields/${encodeURIComponent(key)}`, body, describeField(key, body.action), { quiet: true }) : null,
        editable ? (key, alias, btn) => act(btn, `/mapping/${encodeURIComponent(key)}`, { alias }, (next) => `Label “${alias}” added · ${describeField(key, "mapped")(next)}`, { quiet: true }) : null,
        (page, evidence) => viewer.open(page, evidence)
      )
    );
    const describeMatch = (body) => (next) =>
      body.action === "select"
        ? `Recruitment #${body.recruitmentId} selected · ${blocksText(blockCount(next))}.`
        : body.action === "confirm_new"
          ? `Confirmed as a new recruitment · ${blocksText(blockCount(next))}.`
          : `Recruitment selection cleared · ${blocksText(blockCount(next))}.`;
    const association = associationNode(result, editable ? (body) => act(null, "/match", body, describeMatch(body), { quiet: true }) : null, { title: "Recruitment association", scope: "run" });
    setChildren(
      view,
      notice,
      isTest ? null : runFlow(run),
      actions ? card("Run actions", actions, ackNode, resultLine) : resultLine,
      card("Result at a glance", statsNode(result.fields, blocks, warnings, summary), activationNote),
      card("Missing, failed and warnings", findingsNode({ fields: result.fields, blocks, warnings, extraction: result.extraction, tables: result.tables })),
      fields,
      association,
      tablesNode(result),
      viewer.node,
      card("Run details", runFactsNode(run, result)),
      runRecordCard(run, seq)
    );
  }

  /**
   * This run as a record: its own ID, the separate records it links to (with their real state),
   * what the server says depends on it, and Archive / Restore / permanent Delete.
   */
  function runRecordCard(run, seq) {
    const back = run.purpose === "template_test" && run.templateId ? `#template=${run.templateId}` : "#process";
    const status = h("p", { className: "tb-history__status", attrs: { role: "status", "aria-live": "polite", hidden: true } });
    const say = (text, kind) => {
      status.hidden = !text;
      status.textContent = text || "";
      status.className = `tb-history__status${kind ? ` tb-history__status--${kind}` : ""}`;
    };
    const done = async () => {
      const again = await api("GET", `${API}/runs/${run.id}`);
      if (!routeIsCurrent(seq)) return;
      if (again.ok) return renderRun(again.body.data, seq);
      go(back);
    };
    const deps = h("div", { className: "tb-run-deps" }, h("p", { className: "tb-small", text: "Checking what depends on this run…" }));
    api("GET", `${API}/runs/${run.id}/delete-check`).then((r) => {
      if (!routeIsCurrent(seq)) return;
      if (!r.ok) return setChildren(deps, h("p", { className: "tb-small tb-small--warn", text: `Dependency check failed: ${errorText(r)}` }));
      const c = r.body.data;
      setChildren(
        deps,
        h("p", null, h("strong", { text: c.canDelete ? "Permanent delete is possible. " : "Permanent delete is blocked. " }), c.canDelete ? "Nothing that still exists depends on this run." : "Archive keeps it out of the active history instead."),
        c.blockers.length ? h("ul", { className: "tb-list tb-list--warn" }, c.blockers.map((b) => h("li", { text: b.message }))) : null,
        (c.effects || []).length ? h("div", null, h("p", { className: "tb-small", text: "What a permanent delete changes:" }), h("ul", { className: "tb-list" }, c.effects.map((e) => h("li", { text: e.message })))) : null
      );
    });
    return card(
      "Run record",
      dl([
        ["Record", `${run.purpose === "template_test" ? "Template test" : "PDF preview"} run #${run.id} — a Template Builder extraction record (not a Review Center item)`],
        ["History", run.archivedAt ? `Archived ${fmtDate(run.archivedAt)}${run.archivedBy ? ` by ${run.archivedBy}` : ""}` : "Active"],
        ["Generator draft", linkedDraftNode(run) || "none"],
        ["Review Center item", linkedReviewNode(run) || undefined],
        ["Permissions", "Admin session with CSRF. Delete needs a typed confirmation and is re-checked on the server."]
      ]),
      deps,
      runHistoryActions(run, done, say),
      status
    );
  }

  /* ------------------------------------------------------------------ */
  /* template draft editor                                              */
  /* ------------------------------------------------------------------ */

  const DRAFT_UNSAVED_TEXT = "You typed corrections on this draft that are not saved yet. Leave and discard them?";

  /** Presentation review notes, rendered by the shared Review Center panel (only its notes section is used). */
  function reviewNotesNode(d) {
    if (!window.SSITemplateReview) return null;
    const tmp = h("div");
    window.SSITemplateReview.render(tmp, { ...d.templateExtraction, draftId: d.draftId, recruitmentId: d.recruitmentId, gate: d.gate, reviewNotesStatus: d.reviewNotesStatus || null });
    return tmp.querySelector(".tbr-notes");
  }

  /* ------------------------------------------------------------------ */
  /* draft review — every saved draft (#draft=<id>)                      */
  /* ------------------------------------------------------------------ */

  const DRAFTS_API = "/api/admin/generator-drafts";
  const CHECK_STATE_TEXT = { passed: "Passed", needs_review: "Needs Review", failed: "Failed", not_checked: "Not Checked", not_applicable: "Not applicable" };
  const CHECK_STATE_KIND = { passed: "ok", needs_review: "warn", failed: "danger", not_checked: "neutral", not_applicable: "neutral" };
  const OVERALL_REVIEW_TEXT = {
    blocked: "Failed — Manual Publish will refuse this draft until the failed checks are fixed.",
    needs_human_review: "Needs Review — a person must decide the items marked Needs Review before Manual Publish.",
    not_checked: "Not Checked — some checks could not run, so readiness is unknown. Check again.",
    ready_by_checked_gates: "Passed — every check that ran passed. Manual Publish still runs every check again."
  };
  const CREATION_KIND = { ai_generated: "info", manual: "ok", automated: "neutral", unknown: "warn" };
  const REVIEW_KIND = { complete: "ok", changed_after_review: "warn", in_review: "info", not_reviewed: "neutral" };
  const REVIEW_SECTIONS = { checks: "drChecks", content: "drContent", source: "drSource", template_checks: "drTemplateChecks", publish_checks: "drPublishChecks", review: "drReview" };
  const CONTENT_LABELS = { title: "Title", post_name: "Post Name", total_posts: "Total Posts", advertisement_no: "Advertisement No", lastDate: "Last Date", data: "Content" };

  function creationText(c) {
    if (!c) return "Unknown / Legacy";
    return `${c.label}${c.channelLabel ? ` · ${c.channelLabel}` : ""}${c.aiConversionLater ? " · AI Conversion used later" : ""}`;
  }

  function creationHint(c) {
    if (!c || c.method === "unknown")
      return "No reliable creation record is stored for this draft (an older draft, or the editor did not report how the content was made). It is not guessed.";
    if (c.evidence && c.evidence.indexOf("creationOrigin") === 0) return `Recorded by the server when the draft was created${c.recordedAt ? ` (${fmtDate(c.recordedAt)})` : ""}.`;
    return `Read from the draft's stored ${c.evidence || "provenance"} (saved before creation records existed).`;
  }

  function scrollToReviewSection(key) {
    const node = document.getElementById(REVIEW_SECTIONS[key] || key);
    if (!node) return false;
    if (node.tagName === "DETAILS") node.open = true;
    node.scrollIntoView({ behavior: "smooth", block: "start" });
    return true;
  }

  function fixNode(fix) {
    if (!fix) return null;
    if (fix.href) return linkButton(fix.label, fix.href, null);
    if (fix.target) return button(fix.label, { onClick: () => scrollToReviewSection(fix.target) });
    return null;
  }

  function lastDateProblem(value) {
    const s = String(value || "").trim().replace(/[\u2044\u2215\uff0f／]/g, "/").replace(/\./g, "/").replace(/\s+/g, "");
    if (!s) return null;
    const isoM = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    const parts = isoM ? [Number(isoM[3]), Number(isoM[2]), Number(isoM[1])] : s.split("/").map(Number);
    if (parts.length !== 3) return "Use DD/MM/YYYY or YYYY-MM-DD.";
    const [d, m, y] = parts;
    const date = new Date(Date.UTC(y, m - 1, d));
    return Number.isInteger(y) && y >= 1000 && y <= 9999 && date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? null : "Use DD/MM/YYYY or YYYY-MM-DD.";
  }

  async function loadDraftReview(id) {
    const [r, t] = await Promise.all([api("GET", `${DRAFTS_API}/${encodeURIComponent(id)}/review`), api("GET", `${API}/drafts/${encodeURIComponent(id)}`)]);
    if (!r.ok) return { ok: false, status: r.status, error: errorText(r) };
    const review = r.body.data;
    return { ok: true, review, template: t.ok ? t.body.data : null, templateError: !t.ok && review.templateBuilder && review.templateBuilder.hasState ? errorText(t) : null };
  }

  /** #draft=<id>[&field=<key>|&focus=association|checks|content|source|publish_checks|review] — Draft Review of any saved draft. */
  async function openDraft(id, focus = {}) {
    show("Draft");
    const seq = state.routeSeq;
    const view = document.getElementById("tbViewDraft");
    const back = linkButton("← Saved drafts", "/generator#drafts", "ghost", { size: "md" });
    setPageHead({ mode: "draft", crumbs: [{ text: `Draft #${id}` }], title: `Draft Review #${id}`, intro: "Loading the saved draft and its checks…", actions: [back] });
    setChildren(view, loadingCard("Loading the saved draft and its checks…"));
    const loaded = await loadDraftReview(id);
    if (!routeIsCurrent(seq)) return;
    if (!loaded.ok) {
      setPageHead({ mode: "draft", crumbs: [{ text: `Draft #${id}` }], title: `Draft Review #${id}`, intro: "This draft could not be opened.", actions: [back] });
      return setChildren(
        view,
        card(
          "This draft could not be opened",
          h("p", { className: "tb-small tb-small--warn", text: loaded.status === 404 ? `Draft #${id} does not exist. It may have been deleted.` : loaded.error }),
          h("div", { className: "tb-buttons" }, linkButton("Open saved drafts", "/generator#drafts", null))
        )
      );
    }
    renderDraftReview(loaded, seq, null, focus);
  }

  function renderDraftReview(loaded, seq, flash, focus = {}) {
    if (!routeIsCurrent(seq)) return;
    const rv = loaded.review;
    const view = document.getElementById("tbViewDraft");
    const open = rv.status === "draft";
    const dirty = { content: false, fields: 0 };
    const syncUnsaved = () => setUnsaved(dirty.content || dirty.fields > 0, DRAFT_UNSAVED_TEXT);
    const resultLine = formStatus("tb-action-result");
    if (flash) resultLine.set(flash.text, flash.kind);
    let reloading = false;
    const host = {
      draftId: rv.draftId,
      revision: rv.revision,
      flash: (text, kind) => resultLine.set(text, kind),
      setContentDirty(on) {
        dirty.content = Boolean(on);
        syncUnsaved();
      },
      setFieldsDirty(n) {
        dirty.fields = n;
        syncUnsaved();
      },
      /** Every action reloads the whole review; typed input of another section is lost, so ask first. */
      async confirmLeave(section) {
        const pending = [section !== "content" && dirty.content ? "Draft content" : null, section !== "fields" && dirty.fields ? plural(dirty.fields, "template field") : null].filter(Boolean);
        if (!pending.length) return true;
        return confirmSimple("Unsaved corrections will be cleared", `This reloads the draft. What you typed but did not save in ${pending.join(" and ")} will be cleared.`, "Continue");
      },
      async reload(msg) {
        if (reloading) return;
        reloading = true;
        const again = await loadDraftReview(rv.draftId);
        reloading = false;
        if (!routeIsCurrent(seq)) return;
        if (!again.ok) return resultLine.set(`The draft could not be reloaded: ${again.error}`, "warn");
        setUnsaved(false);
        renderDraftReview(again, seq, msg || null, {});
      }
    };

    const counts = rv.checkCounts || {};
    const checksBadge = !open
      ? null
      : counts.failed
        ? badge(`${plural(counts.failed, "check")} failed`, "danger")
        : counts.needs_review
          ? badge(`${plural(counts.needs_review, "check")} need review`, "warn")
          : counts.not_checked
            ? badge(`${plural(counts.not_checked, "check")} not checked`, "neutral")
            : badge("Checks passed", "ok");
    setPageHead({
      mode: "draft",
      crumbs: [{ text: "Saved drafts", href: "/generator#drafts" }, { text: `Draft #${rv.draftId}` }],
      title: `Draft Review #${rv.draftId}`,
      intro: rv.title || "Untitled draft",
      badges: [
        badge(open ? "Saved draft · not public" : "Published · read-only", "mode-draft"),
        badge(`Created: ${creationText(rv.creation)}`, CREATION_KIND[rv.creation && rv.creation.method] || "warn"),
        badge(rv.review.label, REVIEW_KIND[rv.review.status] || "neutral"),
        checksBadge
      ].filter(Boolean),
      actions: [
        linkButton("← Saved drafts", "/generator#drafts", "ghost", { size: "md" }),
        open
          ? button("Check again", {
              size: "md",
              onClick: async (e) => {
                if (!(await host.confirmLeave(null))) return;
                await busy(e.currentTarget, () => host.reload({ text: "Checks re-run on the saved draft.", kind: "ok" }));
              }
            })
          : null,
        linkButton("Open in Generator", rv.hrefs.generator, open ? "primary" : null, { size: "md" })
      ].filter(Boolean)
    });

    let template = null;
    if (loaded.template) template = renderDraft(loaded.template, seq, null, focus, host);
    const templateNodes = template
      ? template.nodes
      : [
          (() => {
            const c = loaded.templateError
              ? card("Template Builder checks", h("p", { className: "tb-small tb-small--warn", text: `The Template Builder field checks could not be loaded: ${loaded.templateError}` }))
              : card(
                  "Template Builder checks",
                  h("p", { className: "tb-small" }, badge("Not applicable", "neutral"), " This draft was not created from a Template Builder PDF run, so it has no field-level template checks. Its content is checked by the publish checks above.")
                );
            c.id = REVIEW_SECTIONS.template_checks;
            return c;
          })()
        ];

    setChildren(
      view,
      open ? null : callout("neutral", h("div", null, h("strong", { text: "Published. " }), "This draft is history and cannot be corrected. The published page is edited through its recruitment or the Generator.")),
      rv.payloadInvalid ? callout("danger", h("div", null, h("strong", { text: "Stored content is unreadable. " }), "Manual Publish refuses this draft. Delete it and create a new one.")) : null,
      resultLine,
      template && template.flow ? template.flow : null,
      draftSummaryCard(rv),
      draftChecksCard(rv),
      draftContentCard(rv, host),
      draftSourceCard(rv),
      templateNodes,
      draftPublishChecksCard(rv, host),
      draftReviewCard(rv, host)
    );
    if (template && template.applyFocus && (focus.field || focus.focus === "association")) template.applyFocus();
    else if (focus.focus) setTimeout(() => scrollToReviewSection(focus.focus), 0);
  }

  function draftSummaryCard(rv) {
    const r = rv.recruitment || {};
    const ws = rv.updateWorkspace;
    return card(
      "Draft",
      dl([
        ["Draft ID", `#${rv.draftId}`],
        ["Title", rv.title || "Untitled draft"],
        ["Status", rv.status === "draft" ? "Saved draft — not public" : `Published${rv.publishedSlug ? ` → /${String(rv.publishedSlug).replace(/^\/+/, "")}` : ""}`],
        ["Created as", h("span", null, badge(creationText(rv.creation), CREATION_KIND[rv.creation && rv.creation.method] || "warn"), h("span", { className: "tb-small", text: ` ${creationHint(rv.creation)}` }))],
        ["Created", fmtDate(rv.createdAt)],
        ["Updated", fmtDate(rv.updatedAt)],
        [
          "Recruitment",
          r.id ? h("span", null, h("a", { attrs: { href: r.href }, text: `${r.title || "Recruitment"} · #${r.id}` }), r.eventId ? ` · ${r.eventLabel || "event"} (event #${r.eventId})` : " · no stage event") : "Not linked to a recruitment"
        ],
        ["Pending update", ws && ws.id ? `Update #${ws.id} · ${String(ws.status || "").replace(/_/g, " ")}` : undefined],
        ["Review", rv.review.label]
      ])
    );
  }

  function checkRowNode(item, opts = {}) {
    const stateText = item.state === "passed" && opts.preliminary ? "Passed (preliminary)" : CHECK_STATE_TEXT[item.state] || item.state;
    const blocks = Array.isArray(item.blocks) && item.blocks.length ? h("ul", { className: "tb-list tb-list--warn" }, item.blocks.slice(0, 12).map((b) => h("li", { text: (b && b.message) || String(b) }))) : null;
    const issues =
      Array.isArray(item.issues) && item.issues.length
        ? h("ul", { className: `tb-list${item.issues.some((i) => i.severity === "problem") ? " tb-list--warn" : ""}` }, item.issues.map((i) => h("li", { text: i.message })))
        : null;
    return h(
      "li",
      { className: `tb-dr-check is-${item.state}`, attrs: { "data-check": item.id } },
      h("span", { className: `tb-badge tb-badge--${CHECK_STATE_KIND[item.state] || "neutral"} tb-dr-check__state`, text: stateText }),
      h("div", { className: "tb-dr-check__body" }, h("strong", { className: "tb-dr-check__label", text: item.label }), item.message ? h("p", { className: "tb-dr-check__msg", text: item.message }) : null, blocks, issues),
      h("div", { className: "tb-dr-check__fix" }, fixNode(item.fix))
    );
  }

  /** Every check with Passed / Needs Review / Failed / Not Checked, what is wrong and where to fix it. */
  function draftChecksCard(rv) {
    let section;
    if (rv.status !== "draft") {
      section = card("Review checklist", h("p", { className: "tb-small", text: "Published history — the publish checks are not run on a published draft." }));
    } else {
      const r = rv.readiness;
      const c = rv.checkCounts || {};
      const overall = r ? r.overall : "not_checked";
      const publishItems = rv.checks.filter((x) => x.group === "readiness");
      const onlyAtPublish = rv.checks.filter((x) => x.group === "manual_publish_only");
      const approval = r && r.approval ? r.approval : null;
      section = card(
        "Review checklist — all checks",
        h(
          "div",
          { className: `tb-dr-overall is-${overall}`, attrs: { role: "status" } },
          h("strong", { text: OVERALL_REVIEW_TEXT[overall] || OVERALL_REVIEW_TEXT.not_checked }),
          h("span", { className: "tb-dr-overall__counts", text: `${c.passed || 0} passed · ${c.needs_review || 0} need review · ${c.failed || 0} failed · ${c.not_checked || 0} not checked` })
        ),
        h("h4", { className: "tb-dr-sub", text: "Publish checks — the same server rules Manual Publish runs, on the saved draft" }),
        h("ul", { className: "tb-dr-checks" }, publishItems.map((x) => checkRowNode(x))),
        h(
          "details",
          { className: "tb-dr-only-publish", attrs: { open: true } },
          h("summary", { text: `Checked only at Manual Publish (${onlyAtPublish.length})` }),
          h("ul", { className: "tb-dr-checks" }, onlyAtPublish.map((x) => checkRowNode(x, { preliminary: true })))
        ),
        approval
          ? h(
              "p",
              { className: "tb-small" },
              h("strong", { text: "Approve ≠ Publish. " }),
              approval.requiredByServer === true ? "Approve is required for this draft (it comes from monitoring). " : approval.requiredByServer === false ? "Approve is not required for this draft. " : "",
              approval.note || ""
            )
          : null,
        h("p", { className: "tb-small", text: r ? `Checked ${fmtDate(r.evaluatedAt)} on the saved draft. This is not a publish permission.` : "" })
      );
    }
    section.id = REVIEW_SECTIONS.checks;
    return section;
  }

  function contentOutline(text) {
    const out = [];
    String(text)
      .split(/\r?\n/)
      .forEach((line, i) => {
        const m = line.match(/^\s*\[Section:\s*([^\]]{1,200})\]\s*$/i);
        if (m && out.length < 80) out.push({ title: m[1].trim(), line: i });
      });
    return out;
  }

  /** Correct the saved content: title, post fields, Last Date and the full body (headings, paragraphs, rows, tables). */
  function draftContentCard(rv, host) {
    const c = rv.content || {};
    const editable = Boolean(c.editable);
    const orig = {};
    Object.keys(CONTENT_LABELS).forEach((k) => (orig[k] = c[k] == null ? "" : String(c[k])));
    const input = (key, attrs) => h("input", { attrs: { type: "text", ...attrs, readonly: editable ? null : true }, value: orig[key] });
    const ctl = {
      title: input("title", { maxlength: 500 }),
      post_name: input("post_name", { maxlength: 512 }),
      total_posts: input("total_posts", { maxlength: 64, inputmode: "numeric" }),
      advertisement_no: input("advertisement_no", { maxlength: 128 }),
      lastDate: input("lastDate", { maxlength: 40, placeholder: "DD/MM/YYYY" }),
      data: h("textarea", { className: "tb-dr-editor", attrs: { rows: 22, spellcheck: "false", readonly: editable ? null : true }, value: orig.data })
    };
    const boxes = {};
    for (const k of Object.keys(ctl)) boxes[k] = fieldBox(CONTENT_LABELS[k], ctl[k], { wide: k === "title" || k === "data", hint: k === "lastDate" ? "Used by Manual Publish only when Section is Latest Jobs." : null });
    const status = formStatus();
    const stats = h("p", { className: "tb-small tb-dr-stats" });
    const outline = h("div", { className: "tb-dr-outline", attrs: { "aria-label": "Sections" } });
    const saveBtn = button("Save corrections", { variant: "primary", size: "md", disabled: true });
    const revertBtn = button("Revert typed changes", { variant: "ghost", size: "md", disabled: true });
    const changed = () => Object.keys(ctl).filter((k) => ctl[k].value !== orig[k]);

    const jumpTo = (line) => {
      const lines = ctl.data.value.split("\n");
      const start = lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0);
      ctl.data.focus();
      ctl.data.setSelectionRange(start, start + (lines[line] || "").length);
      const lh = parseFloat(window.getComputedStyle(ctl.data).lineHeight) || 20;
      ctl.data.scrollTop = Math.max(0, line * lh - lh * 2);
    };
    const refreshOutline = () => {
      const sections = contentOutline(ctl.data.value);
      setChildren(outline, sections.length ? sections.map((s) => button(s.title, { className: "tb-dr-outline__item", onClick: () => jumpTo(s.line) })) : h("span", { className: "tb-small", text: "No [Section: …] headings found." }));
      const text = ctl.data.value;
      const tableRows = text.split(/\r?\n/).filter((l) => l.split("|").length >= 3).length;
      stats.textContent = `${text.split(/\r?\n/).length} lines · ${text.length} characters · ${sections.length} sections${tableRows ? ` · ${tableRows} table rows` : ""}`;
    };
    const onInput = () => {
      const n = changed().length;
      saveBtn.disabled = !n;
      revertBtn.disabled = !n;
      host.setContentDirty(n > 0);
      status.set(n ? `Unsaved changes: ${changed().map((k) => CONTENT_LABELS[k]).join(", ")}` : "", n ? "warn" : null);
    };
    let outlineTimer = null;
    Object.values(ctl).forEach((x) =>
      x.addEventListener("input", () => {
        onInput();
        clearTimeout(outlineTimer);
        outlineTimer = setTimeout(refreshOutline, 250);
      })
    );
    revertBtn.addEventListener("click", () => {
      for (const k of Object.keys(ctl)) ctl[k].value = orig[k];
      setError(boxes.lastDate, null);
      onInput();
      refreshOutline();
    });
    saveBtn.addEventListener("click", async () => {
      const keys = changed();
      if (!keys.length) return;
      if (!setError(boxes.lastDate, lastDateProblem(ctl.lastDate.value))) return;
      if (ctl.title.value.trim().length < 3 && ctl.data.value.trim().length < 20) return status.set("Add a title (3+ characters) or content (20+ characters).", "error");
      if (!(await host.confirmLeave("content"))) return;
      const fields = {};
      keys.forEach((k) => (fields[k] = ctl[k].value));
      const r = await busy(saveBtn, () => api("POST", `${DRAFTS_API}/${rv.draftId}/review/content`, { revision: rv.revision, fields }));
      if (!routeIsCurrent(state.routeSeq)) return;
      if (!r.ok) {
        if (r.body && r.body.code === "STALE_DRAFT_REVISION") {
          status.set(`${errorText(r)} Copy your changes before reloading.`, "warn");
          return;
        }
        return status.set(errorText(r), "error");
      }
      host.setContentDirty(false);
      host.reload({ text: `Saved: ${keys.map((k) => CONTENT_LABELS[k]).join(", ")}. Checks re-run on the saved draft.`, kind: "ok" });
    });
    refreshOutline();

    const section = card(
      "Draft content — correct the extracted text",
      editable
        ? h(
            "p",
            { className: "tb-small" },
            "Correct wrong text, headings ",
            h("code", { text: "[Section: …]" }),
            ", paragraphs, “Label : value” date rows and tables (",
            h("code", { text: "|" }),
            " separated) here. Saving uses the same rules as a Generator save: checks owned by the server stay, date decisions on changed rows become stale, and the draft is marked human-edited. The Generator's Section Builder offers visual formatting."
          )
        : h("p", { className: "tb-small", text: "Read-only: published history cannot be corrected." }),
      h("div", { className: "tb-form-grid tb-dr-fields" }, boxes.title, boxes.post_name, boxes.total_posts, boxes.advertisement_no, boxes.lastDate),
      c.section ? h("p", { className: "tb-small", text: `Section (Generator setting): ${c.section}` }) : null,
      h("div", { className: "tb-dr-outline-wrap" }, h("span", { className: "tb-f__label", text: "Jump to section" }), outline),
      boxes.data,
      stats,
      editable ? h("div", { className: "tb-savebar tb-savebar--static" }, h("div", { className: "tb-savebar__info" }, status), h("div", { className: "tb-savebar__btns" }, revertBtn, saveBtn)) : null
    );
    section.id = REVIEW_SECTIONS.content;
    return section;
  }

  function draftSourceCard(rv) {
    const s = rv.source || {};
    const pdf = s.pdf;
    const ex = s.extractionQuality;
    const cr = s.conversionReview;
    const cls = s.classification || null;
    const evidenceBox = h("div", { className: "ssi-rev tb-dr-evidence" });
    const flagsBox = h("div", { className: "ssi-rev tb-dr-evidence" });
    const evidenceShown = Boolean(window.SSIReviewEvidence && rv.evidence && window.SSIReviewEvidence.render(evidenceBox, rv.evidence));
    const flagCount =
      window.SSIReviewEvidence && rv.aiReviewFlags
        ? window.SSIReviewEvidence.renderFlags(flagsBox, rv.aiReviewFlags.flags, { title: `AI Conversion — vacancy table checks${rv.aiReviewFlags.issuedAt ? ` (${fmtDate(rv.aiReviewFlags.issuedAt)})` : ""}` })
        : 0;
    const section = card(
      "Source PDF, evidence & review flags",
      dl([
        ["Official source", s.officialUrl ? h("a", { attrs: { href: s.officialUrl, target: "_blank", rel: "noopener noreferrer" }, text: s.officialUrl }) : "Not recorded on this draft"],
        [
          "Source PDF",
          pdf
            ? h(
                "span",
                null,
                h("a", { attrs: { href: pdf.pdfHref, target: "_blank", rel: "noopener" }, text: "Open the uploaded PDF" }),
                " · ",
                h("a", { attrs: { href: pdf.runHref }, text: `PDF Extraction Run #${pdf.runId}` }),
                pdf.sampleSha256 ? ` · sha256 ${String(pdf.sampleSha256).slice(0, 12)}…` : ""
              )
            : "No uploaded PDF is linked to this draft"
        ],
        ["Document type", cls ? cls.documentType || (cls.event_type ? String(cls.event_type).replace(/_/g, " ") : undefined) : undefined],
        ["Extraction", ex ? `${ex.status || "—"}${ex.code ? ` (${ex.code})` : ""}${ex.reliable === false ? " · not reliable" : ""}` : undefined],
        ["Values from", s.factsSource ? (s.factsSource === "ai" ? "local AI, grounded against the PDF" : "deterministic extraction (no AI)") : undefined],
        ["Conversion", cr ? `${cr.status || "—"}${cr.currentState ? ` · ${String(cr.currentState).replace(/_/g, " ").toLowerCase()}` : ""}${cr.verified ? " · verified" : " · not verified by a person"}` : undefined]
      ]),
      cr && cr.message ? callout("warn", h("p", { text: cr.message })) : null,
      h("h4", { className: "tb-dr-sub", text: "Source evidence & review flags" }),
      evidenceShown ? evidenceBox : null,
      flagCount ? flagsBox : null,
      !evidenceShown && !flagCount ? h("p", { className: "tb-small", text: "No extracted evidence or review flags are stored for this draft." }) : null
    );
    section.id = REVIEW_SECTIONS.source;
    return section;
  }

  /** Important Dates / Links decisions and stage fields — the server's Manual Publish comparison of the saved draft. */
  function draftPublishChecksCard(rv, host) {
    const body = h("div", { className: "tb-dr-publish-checks" });
    const data = rv.publishChecks;
    let shown = false;
    if (rv.status === "draft" && data) {
      const resolve = async (kind, decision) => {
        if (!(await host.confirmLeave(null))) return "Not recorded — nothing was changed.";
        const r = await api("POST", `${DRAFTS_API}/${rv.draftId}/${kind}/resolve`, decision);
        if (!r.ok) return errorText(r);
        host.reload({ text: r.body.data && r.body.data.unchanged ? "That decision was already recorded." : "Decision recorded · checks re-run.", kind: "ok" });
        return null;
      };
      const setLastDate = async (field, iso) => {
        if (field !== "lastDate") return "Only Last Date can be set here.";
        if (!(await host.confirmLeave(null))) return "Not saved — nothing was changed.";
        const r = await api("POST", `${DRAFTS_API}/${rv.draftId}/review/content`, { revision: rv.revision, fields: { lastDate: iso || "" } });
        if (!r.ok) return errorText(r);
        host.reload({ text: iso ? `Last Date set to ${iso} · checks re-run.` : "Last Date cleared · checks re-run.", kind: "ok" });
        return null;
      };
      if (window.SSIDateConflicts)
        shown = window.SSIDateConflicts.render(body, data, {
          onResolve: (d) => resolve("date-conflicts", d),
          onResolveLink: (d) => resolve("link-conflicts", d),
          onSetFormDate: setLastDate
        });
      const stage = data.stageContent;
      if (stage && stage.ok === false) {
        body.insertBefore(
          h(
            "div",
            { className: "ssi-dc-panel__warn", attrs: { role: "alert" } },
            h("strong", { text: "Stage fields — Manual Publish will refuse" }),
            h("ul", null, (stage.blocks || []).slice(0, 12).map((b) => h("li", { text: b.message })))
          ),
          body.firstChild
        );
        shown = true;
      }
    }
    if (!shown)
      body.appendChild(
        h(
          "p",
          { className: "tb-small" },
          badge(rv.status === "draft" ? "Not applicable" : "Not checked", "neutral"),
          rv.status === "draft"
            ? " Nothing to decide: this draft does not update an existing published page, so no Important Dates / Links comparison applies."
            : " Published history — nothing is compared."
        )
      );
    const section = card("Manual Publish checks — Important Dates, Links and stage fields", body);
    section.id = REVIEW_SECTIONS.publish_checks;
    return section;
  }

  /** The reviewer's sign-off: recorded only when every check passed; never a publish permission. */
  function draftReviewCard(rv, host) {
    const r = rv.review;
    const open = rv.status === "draft";
    const status = formStatus();
    const parts = [];
    if (open && rv.completion.allowed) {
      const note = h("textarea", { attrs: { rows: 2, maxlength: 500, placeholder: "What you checked (optional)" } });
      const btn = button("Mark review complete", { variant: "primary", size: "md" });
      btn.addEventListener("click", async () => {
        if (!(await host.confirmLeave(null))) return;
        const res = await busy(btn, () => api("POST", `${DRAFTS_API}/${rv.draftId}/review/complete`, { revision: rv.revision, note: note.value.trim() || null }));
        if (!res.ok) return status.set(`${errorText(res)}${res.body && Array.isArray(res.body.reasons) ? ` ${res.body.reasons.join(" · ")}` : ""}`, "error");
        host.reload({ text: "Review recorded as complete. Manual Publish still runs every check.", kind: "ok" });
      });
      parts.push(fieldBox("Review note", note, { optional: true, wide: true }), h("div", { className: "tb-buttons" }, btn));
    } else if (open && r.status !== "complete") {
      parts.push(
        h("p", { className: "tb-small", text: "Open checks:" }),
        h("ul", { className: "tb-list tb-list--warn" }, rv.completion.reasons.slice(0, 12).map((x) => h("li", { text: x }))),
        h("div", { className: "tb-buttons" }, button("Mark review complete", { size: "md", disabled: true, title: "Resolve the open checks first" }))
      );
    }
    if (open && (r.status === "complete" || r.status === "changed_after_review")) {
      const reason = h("input", { attrs: { type: "text", maxlength: 500, placeholder: "Why the review is reopened (10+ characters)" } });
      const box = fieldBox("Reopen the review", reason, { wide: true });
      const btn = button("Reopen review", { variant: "ghost", size: "md" });
      btn.addEventListener("click", async () => {
        if (!setError(box, reason.value.trim().length >= 10 ? null : "Explain the reason in 10+ characters.")) return;
        if (!(await host.confirmLeave(null))) return;
        const res = await busy(btn, () => api("POST", `${DRAFTS_API}/${rv.draftId}/review/reopen`, { revision: rv.revision, reason: reason.value.trim() }));
        if (!res.ok) return status.set(errorText(res), "error");
        host.reload({ text: "Review reopened.", kind: "ok" });
      });
      parts.push(box, h("div", { className: "tb-buttons" }, btn));
    }
    const history = (r.history || []).slice().reverse();
    const section = card(
      "Review status",
      dl([
        ["Status", badge(r.label, REVIEW_KIND[r.status] || "neutral")],
        ["By", r.by || undefined],
        ["When", r.at ? fmtDate(r.at) : undefined],
        ["Note", r.note || undefined]
      ]),
      ...parts,
      status,
      history.length
        ? h("details", { className: "tb-dr-history" }, h("summary", { text: `Earlier review records (${history.length})` }), h("ul", { className: "tb-list" }, history.map((x) => h("li", { text: `${x.status === "complete" ? "Completed" : "Reopened"} by ${x.by || "—"} · ${fmtDate(x.at)}${x.note ? ` — ${x.note}` : ""}` }))))
        : null
    );
    section.id = REVIEW_SECTIONS.review;
    return section;
  }

  const REVIEW_STATUS_TEXT = { needs_matching: "needs a recruitment match", pending: "pending", under_review: "under review", approved: "approved", rejected: "rejected", frozen: "frozen", resolved: "resolved", published: "published" };

  function reviewLineNode(review) {
    if (!review) return null;
    if (review.state !== "exists") return h("p", { className: "tb-small tb-small--warn", text: review.state === "deleted" ? `Review Center item #${review.id} was deleted.` : `Review Center item #${review.id} could not be read.` });
    const tone = review.status === "needs_matching" || review.status === "frozen" || review.status === "rejected" ? "warn" : "ok";
    return h("p", { className: `tb-review-line tb-review-line--${tone}` }, h("a", { attrs: { href: `/admin/recruitment-review-queue?id=${review.id}` }, text: `Review Center item #${review.id}` }), ` · ${REVIEW_STATUS_TEXT[review.status] || String(review.status || "—").replace(/_/g, " ")}${review.recruitmentId ? ` · recruitment #${review.recruitmentId}` : ""}`);
  }

  /**
   * Template Builder part of Draft Review (drafts created from a PDF run): recruitment association,
   * field-level checks with inline correction, all fields and the source / template record.
   * Every saved correction reloads the whole review through `host`.
   */
  function renderDraft(d, seq, flash, focus = {}, host) {
    const te = d.templateExtraction;
    const editable = d.status === "draft";
    const t = te.template;
    const gate = d.gate && d.gate.applies ? d.gate : { blocks: [], warnings: [] };
    const blocks = gate.blocks || [];
    const links = d.links || {};
    const review = links.review || null;
    const workflow = d.workflow || {};
    const fieldOf = (key) => te.fields.find((x) => x.key === key) || null;
    const labelOf = (key) => {
      const f = fieldOf(key);
      return f ? f.label || key : key;
    };

    /* save state: corrections are saved one by one; typed but unsent input is “unsaved” */
    const dirtyKeys = new Set();
    const barState = h("span", { className: "tb-savebar__state" });
    const discardBtn = button("Discard typed changes", {
      variant: "ghost",
      size: "md",
      onClick: async () => {
        const ok = await confirmSimple("Discard typed changes?", "What you typed but did not save is cleared. The saved draft is not changed.", "Discard", "danger");
        if (ok) host.reload(null);
      }
    });
    const savebar = h("div", { className: "tb-savebar tb-savebar--static" }, h("div", { className: "tb-savebar__info" }, barState), h("div", { className: "tb-savebar__btns" }, discardBtn));
    function updateSaveState(saving) {
      if (!routeIsCurrent(seq)) return;
      const n = dirtyKeys.size;
      const kind = saving ? "saving" : n ? "dirty" : "saved";
      barState.textContent = saving ? "Saving…" : n ? `Unsaved input in ${plural(n, "field")}` : editable ? "All field corrections saved" : "Read-only";
      savebar.classList.toggle("is-dirty", kind === "dirty");
      savebar.classList.toggle("is-saving", kind === "saving");
      discardBtn.hidden = !n || saving;
      host.setFieldsDirty(n);
    }

    const checksText = (x) => {
      const open = x.checklist ? x.checklist.open : ((x.gate && x.gate.blocks) || []).length;
      return x.checklist && x.checklist.allowed ? "all template checks passed" : `${plural(open, "check")} open`;
    };

    const rerender = h("input", { attrs: { type: "checkbox" } });
    let inFlight = false;
    /** Save one correction / decision, then reload the whole review with a message from the response. */
    const post = async (body, key, describe, btn) => {
      if (inFlight) return "Another change is still being saved.";
      const others = [...dirtyKeys].filter((k) => k !== key);
      if (others.length) {
        const ok = await confirmSimple("Other typed changes will be cleared", `Saving reloads the draft. What you typed but did not save for ${others.map(labelOf).join(", ")} will be cleared.`, "Save anyway");
        if (!ok) return "Not saved — nothing was changed.";
      }
      if (!(await host.confirmLeave("fields"))) return "Not saved — nothing was changed.";
      inFlight = true;
      updateSaveState(true);
      const send = (extra) => api("POST", `${API}/drafts/${d.draftId}/corrections`, { ...body, ...(d.runRevision ? { revision: d.runRevision } : {}), rerenderBody: rerender.checked, ...extra });
      let r;
      try {
        r = await busy(btn, () => send({}));
        if (!r.ok && r.body && r.body.code === "MANUAL_EDITS_WOULD_BE_REPLACED") {
          const replace = await confirmTyped("Replace the edited Generator body?", `${r.body.message} The current body is saved in the draft history (server-side) before it is replaced.`, "REPLACE", "Re-render and replace");
          if (!replace) {
            updateSaveState(false);
            return "Not re-rendered: the Generator body keeps its manual edits.";
          }
          r = await busy(btn, () => send({ confirmReplaceManualEdits: true }));
        }
      } finally {
        inFlight = false;
      }
      if (!routeIsCurrent(seq)) return null;
      if (!r.ok) {
        if (r.body && r.body.code === "STALE_REVISION") {
          host.reload({ text: "This draft changed in another window. The latest version is shown; your change was not saved.", kind: "warn" });
          return null;
        }
        updateSaveState(false);
        return errorText(r);
      }
      const next = r.body.data;
      const msg = describe ? describe(next) : { text: "Saved.", kind: "ok" };
      host.reload(typeof msg === "string" ? { text: msg, kind: "ok" } : msg);
      return null;
    };
    const describeField = (key) => (next) => {
      const f = (next.templateExtraction.fields || []).find((x) => x.key === key);
      return `${labelOf(key)}: ${f ? STATE_TEXT[f.state] || f.state : "saved"} · ${checksText(next)}.`;
    };
    const submitField = (key, body, btn) => post({ kind: "field", key, ...body }, key, describeField(key), btn);

    const runRef = links.run && links.run.state !== "deleted" ? links.run : te.runId ? { id: te.runId } : null;
    const runHref = runRef ? `#run=${runRef.id}` : null;
    // Manual drafts have no Review Center item; a legacy one is shown only while it needs a person.
    const reviewNeedsAction = Boolean(review && review.state === "exists" && (REVIEW_ACTION_STATUSES.has(review.status) || (review.approvalRequired && review.status !== "approved")));
    const reviewHref = reviewNeedsAction ? `/admin/recruitment-review-queue?id=${review.id}` : null;

    /* association */
    const sync = d.reviewSync;
    const describeMatch = (body) => (next) => {
      const s = next.reviewSync;
      const base = body.action === "select" ? `Linked to recruitment #${body.recruitmentId}` : "Confirmed as a new recruitment";
      const rv = next.links && next.links.review;
      if (s && s.ok && s.attached) return { text: `${base} · Review Center item #${s.reviewId} is out of Needs Matching (${REVIEW_STATUS_TEXT[s.status] || s.status || "updated"}) · ${checksText(next)}.`, kind: "ok" };
      if (s && !s.ok) return { text: `${base}. ${s.message}`, kind: "warn" };
      if (rv && rv.state === "exists" && rv.status === "needs_matching") return { text: `${base} · Review Center item #${rv.id} still needs a decision in the Review Center · ${checksText(next)}.`, kind: "warn" };
      return { text: `${base} · ${checksText(next)}.`, kind: "ok" };
    };
    const association = te.matching
      ? associationNode(
          { matching: te.matching, classification: te.classification },
          editable ? (body) => post({ kind: "match", action: body.action, recruitmentId: body.recruitmentId, note: body.note }, null, describeMatch(body)) : null,
          {
            title: "Recruitment",
            scope: "draft",
            boundRecruitmentId: d.recruitmentId,
            reviewLine: reviewNeedsAction ? reviewLineNode(review) : null,
            syncReviewId: review && review.state === "exists" && review.status === "needs_matching" && d.recruitmentId != null ? review.id : null
          }
        )
      : null;
    if (sync && !sync.ok && !flash) host.flash(sync.message, "warn");

    /* field-level publish checks */
    const checks = h("div", { className: "tb-checklist" });
    const rendered =
      window.SSITemplateChecklist &&
      window.SSITemplateChecklist.render(checks, d, {
        editor: editable
          ? (item) => {
              const f = fieldOf(item.key);
              return f ? fieldActionPanel({ ...f, alternatives: f.alternatives || [], warnings: f.warnings || [] }, (body, btn) => submitField(item.key, body, btn)) : h("p", { className: "tb-small", text: "This field is not in the template." });
            }
          : null,
        onChoose: editable ? (item, index, btn) => submitField(item.key, { action: "choose", alternativeIndex: index }, btn) : null,
        acknowledge: editable ? () => acknowledgeForm((note, btn) => post({ kind: "acknowledge_extraction", note }, null, (next) => `Extraction limits acknowledged · ${checksText(next)}.${next.checklist && next.checklist.allowed ? "" : " Required values still need verification."}`, btn)) : null,
        onAssociation: association ? () => association.tbFocus() : null,
        focusKey: focus.field || null
      });
    const checksCard = card(
      "Template Builder checks",
      h("p", { className: "tb-small" }, `Field-level checks of the PDF extraction (template ${t ? `“${t.name}”${t.versionNo ? ` v${t.versionNo}` : ""}` : "none"}). `, blocks.length ? badge(`Manual Publish blocked · ${plural(blocks.length, "check")}`, "danger") : badge("Template checks passed", "ok"), " ", selectionBadge(te.selection)),
      reviewHref ? h("div", { className: "tb-buttons" }, linkButton(`Review Center item #${review.id}`, reviewHref, null)) : null,
      rendered ? checks : findingsNode({ fields: te.fields, blocks, warnings: gate.warnings || [], extraction: te.extraction, tables: te.tables }),
      reviewNotesNode(d)
    );
    checksCard.id = REVIEW_SECTIONS.template_checks;

    /* all fields */
    const result = { fields: te.fields.map((f) => ({ ...f, alternatives: f.alternatives || [], warnings: f.warnings || [] })), template: t };
    const allFields = editable
      ? h("details", { className: "tb-card tb-card--details" }, h("summary", { className: "tb-card__title", text: `All extracted fields (${result.fields.filter((f) => f.enabled !== false).length})` }), savebar, checkRow(rerender, "Also re-render the draft body from the corrected fields", "Replaces the Generator text; manual edits need a separate confirmation."), fieldsTable(result, (key, body, btn) => submitField(key, body, btn), null, () => runHref && go(runHref)))
      : h("details", { className: "tb-card tb-card--details" }, h("summary", { className: "tb-card__title", text: "Extracted fields" }), fieldsTable(result, null, null, () => runHref && go(runHref)));
    if (editable)
      allFields.addEventListener("input", (e) => {
        const row = e.target.closest("[data-field-key]");
        if (!row) return;
        dirtyKeys.add(row.dataset.fieldKey);
        updateSaveState(false);
      });
    updateSaveState(false);

    const ack = te.extractionAcknowledgement;
    const versionCard = h(
      "details",
      { className: "tb-card tb-card--details" },
      h("summary", { className: "tb-card__title", text: "Extraction source and template" }),
      dl([
        ["Template used", templateLink(t)],
        ["Template selection", selectionText(te.selection)],
        ["Definition", t && t.definitionSha ? `sha256 ${t.definitionSha.slice(0, 12)}…` : undefined],
        ["Document type", classificationText(te.classification)],
        ["Source", sourceText(te.source) || "Uploaded PDF (no official URL)"],
        ["Extraction", extractionText(te.extraction)],
        ["Extraction checked", ack && ack.by ? `${ack.by} · ${fmtDate(ack.at)}${ack.note ? ` — ${ack.note}` : ""}` : undefined],
        ["Values from", te.factsSource === "ai" ? "local AI, grounded against the PDF" : "deterministic extraction (no AI)"],
        ["Review state", reviewStateText(te.reviewState)],
        ["Duplicate", duplicateText(te.duplicate)],
        ["Configuration", te.configurationError || undefined],
        ["Source run", runHref ? h("a", { attrs: { href: runHref }, text: `PDF Extraction Run #${runRef.id}` }) : undefined]
      ])
    );
    const associationFirst = workflow.association === "open";
    const reviewWarn = !associationFirst && review && review.state === "exists" && ["needs_matching", "frozen", "rejected"].includes(review.status) ? callout("warn", reviewLineNode(review)) : null;
    const applyFocus = () => {
      if (focus.focus === "association" && association) return setTimeout(() => association.tbFocus(), 0);
      if (!focus.field) return null;
      return setTimeout(() => {
        const row = checks.querySelector(`[data-field-key="${CSS.escape(focus.field)}"]`);
        if (row) row.scrollIntoView({ behavior: "smooth", block: "center" });
        else {
          allFields.open = true;
          const fr = allFields.querySelector(`tr[data-field-key="${CSS.escape(focus.field)}"]`);
          if (fr && fr.previousSibling) {
            fr.previousSibling.scrollIntoView({ behavior: "smooth", block: "center" });
            const toggle = fr.previousSibling.querySelector(".tb-cell-actions button");
            if (toggle) toggle.click();
          }
        }
      }, 0);
    };
    return {
      flow: draftFlow(d),
      nodes: [reviewWarn, associationFirst ? association : null, checksCard, associationFirst ? null : association, allFields, versionCard],
      applyFocus
    };
  }

  /* ------------------------------------------------------------------ */
  /* suggestions + activity                                             */
  /* ------------------------------------------------------------------ */

  async function openSuggestions() {
    show("Suggestions");
    const view = document.getElementById("tbViewSuggestions");
    setChildren(view, loadingCard("Loading suggestions…"));
    const r = await api("GET", `${API}/suggestions`);
    if (!r.ok) return setChildren(view, card("Profile suggestions", h("p", { className: "tb-small tb-small--warn", text: errorText(r) })));
    const rows = r.body.data || [];
    setChildren(view, 
      panel(
        "Source-profile suggestions",
        null,
        rows.length
          ? h(
              "div",
              { className: "tb-suggestions" },
              rows.map((s) => {
                const ev = s.evidence || {};
                const note = h("input", { attrs: { type: "text", maxlength: 1000, placeholder: "Decision note (optional)", "aria-label": "Decision note" } });
                const decide = async (decision) => {
                  const r2 = await api("POST", `${API}/suggestions/${s.id}/decision`, { decision, note: note.value || null });
                  if (!r2.ok) return toast(errorText(r2), "error");
                  toast(decision === "accept" ? "Draft source profile created" : "Suggestion rejected");
                  if (decision === "accept" && r2.body.data.createdTemplateId) go(`#template=${r2.body.data.createdTemplateId}`);
                  else openSuggestions();
                };
                return h(
                  "div",
                  { className: "tb-card tb-card--inner" },
                  h("p", { className: "tb-suggestion__head" }, h("strong", { text: `${s.sourceHost} · ${familyLabel(s.documentFamily)}` }), " ", badge(s.status, s.status === "pending" ? "warn" : s.status === "accepted" ? "ok" : "neutral")),
                  dl([
                    ["Recurring layout", `${ev.recurrence || "?"} PDFs share fingerprint ${String(s.layoutFingerprint).slice(0, 10)}…`],
                    ["Runs", (ev.runIds || []).map((x) => `#${x}`).join(", ") || "—"],
                    ["Required fields missed by the universal template", (ev.recurringMissingRequired || []).join(", ") || "none"],
                    ["Fields corrected by reviewers", Object.entries(ev.correctedFields || {}).map(([k, n]) => `${k} ×${n}`).join(", ") || "none"],
                    ["Suggested PDF labels", Object.entries(ev.suggestedAliases || {}).map(([k, list]) => `${k}: ${list.join(" | ")}`).join(" · ") || "none"],
                    ["Decision", s.decidedBy ? `${s.status} by ${s.decidedBy} · ${fmtDate(s.decidedAt)}${s.createdTemplateId ? ` · template #${s.createdTemplateId}` : ""}` : undefined]
                  ]),
                  s.status === "pending" ? h("div", { className: "tb-inline-form" }, note, button("Accept (create draft profile)", { variant: "primary", onClick: () => decide("accept") }), button("Reject", { variant: "ghost", onClick: () => decide("reject") })) : null
                );
              })
            )
          : emptyState("No suggestions", "The universal templates are handling the PDFs processed so far.", null)
      )
    );
  }

  async function openActivity() {
    show("Activity");
    const view = document.getElementById("tbViewActivity");
    setChildren(view, loadingCard("Loading…"));
    const r = await api("GET", `${API}/audit?limit=100`);
    if (!r.ok) return setChildren(view, card("Activity", h("p", { className: "tb-small tb-small--warn", text: errorText(r) })));
    const rows = r.body.data || [];
    setChildren(view, 
      panel(
        "Template Builder audit log",
        null,
        rows.length
          ? h(
              "div",
              { className: "tb-table-wrap tb-table-wrap--card" },
              h(
                "table",
                { className: "tb-table tb-table--stack" },
                h("thead", null, h("tr", null, ...["When", "Who", "Action", "Entity", "Template"].map((t) => h("th", { attrs: { scope: "col" }, text: t })))),
                h(
                  "tbody",
                  null,
                  rows.map((a) =>
                    h(
                      "tr",
                      null,
                      h("td", { attrs: { "data-label": "When" }, text: fmtDate(a.createdAt) }),
                      h("td", { attrs: { "data-label": "Who" }, text: a.actor || "—" }),
                      h("td", { attrs: { "data-label": "Action" }, text: a.action }),
                      h("td", { attrs: { "data-label": "Entity" } }, a.entity === "run" ? h("a", { attrs: { href: `#run=${a.entityId}` }, text: `run #${a.entityId}` }) : a.entity === "draft" ? h("a", { attrs: { href: `#draft=${a.entityId}` }, text: `draft #${a.entityId}` }) : `${a.entity} #${a.entityId}`),
                      h("td", { attrs: { "data-label": "Template" } }, a.templateId ? h("a", { attrs: { href: `#template=${a.templateId}` }, text: `#${a.templateId}` }) : "—")
                    )
                  )
                )
              )
            )
          : emptyState("No activity yet", null, null)
      )
    );
  }

  /* ------------------------------------------------------------------ */
  /* boot                                                               */
  /* ------------------------------------------------------------------ */

  async function boot() {
    captureHubHead();
    const r = await api("GET", `${API}/meta`);
    if (!r.ok) {
      message(errorText(r), "error");
      return;
    }
    state.meta = r.body.data;
    renderStatus();
    const fam = document.getElementById("tbFilterFamily");
    state.meta.families.forEach((f) => fam.appendChild(h("option", { attrs: { value: f.key }, text: f.label })));
    let searchTimer = null;
    document.getElementById("tbSearch").addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => ((state.list.page = 1), openTemplates()), 300);
    });
    ["tbFilterFamily", "tbFilterScope", "tbFilterStatus"].forEach((id) => document.getElementById(id).addEventListener("change", () => ((state.list.page = 1), openTemplates())));
    document.getElementById("tbClearFilters").addEventListener("click", clearFilters);
    document.querySelectorAll(".tb-tab").forEach((b) => b.addEventListener("click", () => go(`#${b.dataset.tab}`)));
    document.getElementById("tbNewTemplateBtn").addEventListener("click", () => go("#new"));
    const processBtn = document.getElementById("tbProcessBtn");
    if (processBtn) processBtn.addEventListener("click", () => go("#process"));
    document.addEventListener("click", (e) => {
      if (!e.target.closest || !e.target.closest("details.tb-more")) closeMenus(null);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeMenus(null);
    });
    window.addEventListener("scroll", () => closeMenus(null), true);
    window.addEventListener("resize", () => closeMenus(null));
    window.addEventListener("hashchange", route);
    window.addEventListener("beforeunload", (e) => {
      if (!state.unsaved) return;
      e.preventDefault();
      e.returnValue = "";
    });
    route();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
