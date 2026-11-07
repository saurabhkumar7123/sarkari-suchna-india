"use strict";

/** Generator "Manual Publish checks" panel (public/assets/js/admin-date-conflicts.js). */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");

function fakeDom() {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.ownText = "";
      this.className = "";
      this.listeners = {};
      this.attrs = {};
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes) {
      this.children = nodes;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    }
    focus() {}
    set textContent(v) {
      this.ownText = String(v);
      this.children = [];
    }
    get textContent() {
      return this.ownText + this.children.map((c) => c.textContent).join("");
    }
    set innerHTML(_v) {
      throw new Error("innerHTML must not be used");
    }
    all() {
      return [this, ...this.children.flatMap((c) => c.all())];
    }
  }
  const document = { createElement: (tag) => new FakeNode(tag) };
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "public/assets/js/admin-date-conflicts.js"), "utf8"), { window, document, URL, Node: FakeNode });
  return { panel: window.SSIDateConflicts, root: () => new FakeNode("div") };
}

const conflict = (extra = {}) => ({
  conflictId: "dc-0123456789abcdef",
  fact: "admit_card_release_date",
  factLabel: "Admit Card Date",
  kind: "different_dates",
  status: "unresolved",
  revision: 0,
  resolution: null,
  candidates: [
    {
      candidateId: "c-aaaaaaaaaaaa",
      origin: "existing",
      value: "05.02.2027",
      rows: [{ label: "Admit Card Release Date", value: "05.02.2027", origin: "existing", inContent: true }],
      sources: [{ name: "Published page /example", url: "/admin/page-manager?q=example", recordedAt: "2026-10-01T00:00:00.000Z" }],
      evidence: [],
      evidenceStatus: "unavailable"
    },
    {
      candidateId: "c-bbbbbbbbbbbb",
      origin: "proposed",
      value: '<img src=x onerror="alert(1)">',
      rows: [{ label: "Admit Card", value: "12.02.2027", origin: "proposed", inContent: true }],
      sources: [{ name: "Draft #5 source", url: "javascript:alert(1)" }],
      evidence: [{ origin: "proposed", kind: "draft_source_evidence", page: 1, excerpt: "Admit card from 12.02.2027", sourceFound: true }],
      evidenceStatus: "available"
    }
  ],
  ...extra
});

describe("Manual Publish checks panel", () => {
  test("an unresolved conflict is unmistakable and shows both values, labels, sources and evidence side by side", () => {
    const { panel, root } = fakeDom();
    const c = root();
    expect(panel.render(c, { available: true, conflicts: [conflict()], equivalents: [], labelUpdates: [], editorMatchesSavedDraft: true }, { onResolve: async () => null })).toBe(true);
    const text = c.textContent;
    expect(text).toContain("Date Conflict — Human Review Required (1 open)");
    expect(text).toContain("Unresolved");
    expect(text).toContain("Existing (published page)");
    expect(text).toContain("Proposed (this update)");
    expect(text).toContain("Admit Card Release Date");
    expect(text).toContain("Evidence unavailable — no evidence is recorded for this value.");
    expect(text).toContain("Draft source evidence · page 1: “Admit card from 12.02.2027”");
    expect(text).toContain('<img src=x onerror="alert(1)">');
    const links = c.all().filter((n) => n.tagName === "a");
    expect(links.map((a) => a.href)).toEqual(["/admin/page-manager?q=example"]);
    expect(text).toContain("Source URL not shown (not an http(s) address)");
    const blocking = c.all().find((n) => /\bssi-dc--blocking\b/.test(n.className));
    expect(blocking).toBeTruthy();
  });

  test("decision buttons send the conflict, decision, value and revision; a short reason is refused locally", async () => {
    const { panel, root } = fakeDom();
    const c = root();
    const calls = [];
    panel.render(c, { available: true, recruitmentId: 14, conflicts: [conflict()], editorMatchesSavedDraft: true }, { onResolve: async (d) => (calls.push(d), null) });
    const reason = c.all().find((n) => n.tagName === "textarea");
    const buttons = c.all().filter((n) => n.tagName === "button");
    expect(buttons.map((b) => b.textContent)).toEqual([
      "Keep existing value 05.02.2027",
      'Accept proposed value <img src=x onerror="alert(1)">',
      "Keep for review / reject"
    ]);
    expect(c.textContent).toContain('Current 05.02.2027 → Proposed <img src=x onerror="alert(1)">');
    expect(c.textContent).toContain("Recruitment #14");
    reason.value = "short";
    await buttons[0].listeners.click();
    expect(calls).toEqual([]);
    reason.value = "Checked the official admit card notice.";
    await buttons[1].listeners.click();
    expect(calls).toEqual([{ conflictId: "dc-0123456789abcdef", decision: "accept_proposed", candidateId: "c-bbbbbbbbbbbb", reason: "Checked the official admit card notice.", expectedRevision: 0, recruitmentId: 14 }]);
  });

  test("an open conflict shows Manual Publish as blocked even without a gate object", () => {
    const { panel, root } = fakeDom();
    const c = root();
    panel.render(c, { available: true, conflicts: [conflict()], editorMatchesSavedDraft: true });
    expect(c.textContent).toContain("Manual Publish: Blocked — 1 date conflict(s) need a decision below.");
    const d = root();
    panel.render(d, { available: true, conflicts: [], gate: { allowed: true }, linkGate: { allowed: true, conflicts: [] } });
    expect(d.textContent).toContain("Manual Publish checks passed");
  });

  test("decisions are disabled while the editor has unsaved changes", () => {
    const { panel, root } = fakeDom();
    const c = root();
    panel.render(c, { available: true, conflicts: [conflict()], editorMatchesSavedDraft: false }, { onResolve: async () => null });
    expect(c.all().filter((n) => n.tagName === "button").every((b) => b.disabled)).toBe(true);
    expect(c.textContent).toContain("Save the draft first");
  });

  test("resolved and unable-to-verify states show the recorded decision", () => {
    const { panel, root } = fakeDom();
    const c = root();
    const resolved = conflict({ status: "resolved", revision: 1, resolution: { decision: "accept_existing", chosenCandidateId: "c-aaaaaaaaaaaa", chosenValue: "05.02.2027", rejected: [{ value: "12.02.2027", origin: "proposed" }], reason: "Checked notice", by: "admin", at: "2026-10-19T10:00:00Z", revision: 1 } });
    const unable = conflict({ conflictId: "dc-1111111111111111", status: "unable_to_verify", revision: 1, resolution: { decision: "unable_to_verify", chosenCandidateId: null, chosenValue: null, rejected: [], reason: "No source", by: "admin", at: "2026-10-19T10:01:00Z", revision: 1 } });
    panel.render(c, { available: true, conflicts: [resolved, unable], editorMatchesSavedDraft: true }, { onResolve: async () => null });
    const text = c.textContent;
    expect(text).toContain("Accepted value: 05.02.2027");
    expect(text).toContain("Rejected (kept in history): 12.02.2027 (Proposed (this update))");
    expect(text).toContain("Decision by admin · 2026-10-19T10:00:00Z · revision 1");
    expect(text).toContain("Kept for review — neither value is accepted");
    expect(text).toContain("Date Conflict — Human Review Required (1 open)");
  });

  const linkConflict = (extra = {}) => ({
    conflictId: "lc-0123456789abcdef",
    section: "Important Links",
    label: "Official Notification",
    current: "https://upsc.gov.in/ese-2026.pdf",
    proposed: "https://upsc.gov.in/ese-2026-revised.pdf",
    reason: "same_label_different_url",
    status: "unresolved",
    revision: 0,
    resolution: null,
    currentSource: { name: "Published page /upsc-ese-2026", url: "/admin/page-manager?q=upsc-ese-2026" },
    proposedSource: { name: "Draft #32 source: upsc.gov.in", url: "https://upsc.gov.in/notice.pdf" },
    ...extra
  });
  const proposal = { version: 1, mode: "field_merge", eventType: "correction", sections: [], fields: [], notMerged: [], recruitmentId: 5, page: { id: 77, slug: "upsc-ese-2026" } };

  test("a link replacement shows current → proposed URL, sources, the three decisions, and blocks publish", async () => {
    const { panel, root } = fakeDom();
    const c = root();
    const calls = [];
    const lc = linkConflict();
    panel.render(
      c,
      { available: true, conflicts: [], gate: { allowed: true }, changeProposal: proposal, linkGate: { allowed: false, conflicts: [lc], applyFailures: [] }, editorMatchesSavedDraft: true },
      { onResolveLink: async (d) => (calls.push(d), null) }
    );
    const text = c.textContent;
    expect(text).toContain("Manual Publish: Blocked — 1 link replacement(s) need a decision below.");
    expect(text).toContain("Link Replacement — Human Review Required (1 open)");
    expect(text).toContain("Current URL https://upsc.gov.in/ese-2026.pdf → Proposed URL https://upsc.gov.in/ese-2026-revised.pdf");
    expect(text).toContain("Published page /upsc-ese-2026");
    expect(text).toContain("Draft #32 source: upsc.gov.in");
    const buttons = c.all().filter((n) => n.tagName === "button");
    expect(buttons.map((b) => b.textContent)).toEqual(["Accept Replacement", "Keep Existing", "Keep for Review / Reject"]);
    const reason = c.all().find((n) => n.tagName === "textarea");
    reason.value = "short";
    await buttons[0].listeners.click();
    expect(calls).toEqual([]);
    reason.value = "Revised notification on the official site.";
    await buttons[1].listeners.click();
    expect(calls).toEqual([{ conflictId: "lc-0123456789abcdef", decision: "keep_existing", reason: "Revised notification on the official site.", expectedRevision: 0, recruitmentId: 5 }]);
  });

  test("link decisions show the recorded result and a stale decision asks for a new one", () => {
    const { panel, root } = fakeDom();
    const c = root();
    const accepted = linkConflict({ status: "resolved", revision: 1, resolution: { decision: "accept_replacement", keptUrl: "https://upsc.gov.in/ese-2026-revised.pdf", removedUrl: "https://upsc.gov.in/ese-2026.pdf", reason: "Revised PDF", by: "admin", at: "2026-10-24T10:00:00Z", revision: 1 } });
    const stale = linkConflict({ conflictId: "lc-1111111111111111", label: "Apply Online", revision: 1, staleResolution: { reason: "recruitment_changed_since_decision", previous: { decision: "keep_existing", by: "admin", revision: 1 } } });
    panel.render(c, { available: true, conflicts: [], gate: { allowed: true }, changeProposal: proposal, linkGate: { allowed: false, conflicts: [accepted, stale], applyFailures: [] }, editorMatchesSavedDraft: true }, { onResolveLink: async () => null });
    const text = c.textContent;
    expect(text).toContain("Replacement accepted: https://upsc.gov.in/ese-2026-revised.pdf is published.");
    expect(text).toContain("Not published (kept in the decision history): https://upsc.gov.in/ese-2026.pdf");
    expect(text).toContain("Earlier decision no longer applies — record a new decision.");
    expect(text).toContain("it was recorded for another Recruitment or published page");
    const buttons = c.all().filter((n) => n.tagName === "button");
    expect(buttons.find((b) => b.textContent === "Replacement accepted").disabled).toBe(true);
  });

  test("link decisions are disabled while the editor has unsaved changes", () => {
    const { panel, root } = fakeDom();
    const c = root();
    panel.render(c, { available: true, conflicts: [], changeProposal: proposal, linkGate: { allowed: false, conflicts: [linkConflict()] }, editorMatchesSavedDraft: false }, { onResolveLink: async () => null });
    expect(c.all().filter((n) => n.tagName === "button").every((b) => b.disabled)).toBe(true);
  });

  test("equivalent dates and same-label updates are listed separately from conflicts; an unavailable check is never 'no conflicts'", () => {
    const { panel, root } = fakeDom();
    const c = root();
    panel.render(c, {
      available: true,
      conflicts: [],
      equivalents: [{ factLabel: "Application Last Date", existing: { label: "Application Last Date", value: "10.01.2027" }, proposed: { label: "Last Date to Apply", value: "10 January 2027" } }],
      labelUpdates: [{ label: "Exam Date", previousValue: "20.02.2027", value: "22.02.2027" }]
    });
    expect(c.textContent).toContain("Important Dates — no conflicting values");
    expect(c.textContent).toContain("Same date, different wording — not a conflict (1)");
    expect(c.textContent).toContain("Exam Date: 20.02.2027 → 22.02.2027");
    const u = root();
    panel.render(u, { available: false });
    expect(u.textContent).toMatch(/Date conflict check unavailable[\s\S]*Do not treat the dates as conflict-free/);
  });

  test("review-notes status uses the server's freshness determination", () => {
    const { panel, root } = fakeDom();
    const c = root();
    panel.render(c, { reviewNotesStatus: { status: "needs_refresh", reasons: ["body_changed"] } });
    expect(c.textContent).toContain("Review notes need refresh");
    const d = root();
    expect(panel.render(d, { reviewNotesStatus: { status: "not_recorded", reasons: ["not_template_builder_draft"] } })).toBe(false);
  });

  test("Draft Review hosts the panel and loads the renderer before its script; the Generator does not", () => {
    const tb = fs.readFileSync(path.join(ROOT, "private/admin-template-builder.html"), "utf8");
    expect(tb.indexOf("/js/admin-date-conflicts.js")).toBeGreaterThan(-1);
    expect(tb.indexOf("/js/admin-date-conflicts.js")).toBeLessThan(tb.indexOf("/js/admin-template-builder.js"));
    const tbJs = fs.readFileSync(path.join(ROOT, "public/assets/js/admin-template-builder.js"), "utf8");
    expect(tbJs).toContain("window.SSIDateConflicts.render(body, data, {");
    expect(tbJs).toContain('onResolve: (d) => resolve("date-conflicts", d)');
    expect(tbJs).toContain('onResolveLink: (d) => resolve("link-conflicts", d)');
    const gen = fs.readFileSync(path.join(ROOT, "private/generator.html"), "utf8");
    expect(gen).not.toContain('id="generatorPublishChecks"');
    expect(gen).not.toContain("/js/admin-date-conflicts.js");
  });
});
