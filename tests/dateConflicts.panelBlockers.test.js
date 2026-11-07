"use strict";

/** Manual Publish checks panel: stale decisions and the post-decision consistency blockers are shown. */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

function fakeDom() {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.ownText = "";
      this.className = "";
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
      this.listeners = { ...(this.listeners || {}), [type]: fn };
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
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "public/assets/js/admin-date-conflicts.js"), "utf8"), { window, document: { createElement: (t) => new FakeNode(t) }, URL, Node: FakeNode });
  return { panel: window.SSIDateConflicts, root: () => new FakeNode("div") };
}

const candidate = (origin, value, label) => ({ candidateId: origin === "existing" ? "c-aaaaaaaaaaaa" : "c-bbbbbbbbbbbb", origin, value, rows: [{ label, value, origin, inContent: true }], sources: [], evidence: [] });

test("a stale decision is shown as no longer applying, with the earlier decision and why", () => {
  const { panel, root } = fakeDom();
  const c = root();
  panel.render(c, {
    available: true,
    conflicts: [
      {
        conflictId: "dc-0123456789abcdef",
        fact: "application_last_date",
        factLabel: "Application Last Date",
        kind: "different_dates",
        status: "unresolved",
        revision: 1,
        resolution: null,
        staleResolution: { reason: "draft_dates_changed", previous: { decision: "accept_proposed", chosenValue: "15 July 2026", by: "admin", at: "2026-10-20T00:00:00.000Z", revision: 1 } },
        candidates: [candidate("existing", "30 June 2026", "Online Apply Last Date"), candidate("proposed", "15 July 2026", "Last Date to Apply")]
      }
    ],
    gate: { allowed: false, unresolved: 1, stale: 1, fieldMismatches: [], rejectedMentions: [], reviewRequired: [] }
  });
  const text = c.textContent;
  expect(text).toContain("Earlier decision no longer applies — record a new decision.");
  expect(text).toContain("the draft's rows for this date were edited (or removed) after it was recorded");
  expect(text).toContain("Earlier: accept_proposed (15 July 2026) by admin");
});

test("form-field, rejected-date and review-required blockers are listed even when every conflict is resolved", () => {
  const { panel, root } = fakeDom();
  const c = root();
  panel.render(c, {
    available: true,
    conflicts: [],
    gate: {
      allowed: false,
      unresolved: 0,
      stale: 0,
      fieldMismatches: [{ field: "lastDate", formValue: "30/06/2026", factLabel: "Application Last Date", acceptedValue: "15 July 2026", rejectedValueMatch: true }],
      rejectedMentions: [{ rejectedValue: "30 June 2026", factLabel: "Application Last Date", section: "Short Information", reason: "same_fact_context", excerpt: "Last date to apply is 30 June 2026." }],
      reviewRequired: [{ kind: "multi_column_table_row", message: "A table row with several columns.", line: "Online Application | 01/07/2026 | 15/07/2026" }]
    }
  });
  const section = c.all().find((n) => n.tagName === "section");
  expect(section.className).toMatch(/ssi-dc--blocking/);
  const text = c.textContent;
  expect(text).toContain("Last Date = 30/06/2026, but the accepted Application Last Date is 15 July 2026 (the form holds the rejected value)");
  expect(text).toContain("30 June 2026 (Application Last Date, rejected) in Short Information — text about the same date");
  expect(text).toContain("Human Review Required");
  expect(text).toContain("Online Application | 01/07/2026 | 15/07/2026");
});

test("the hidden Last Date can be set to the accepted date (or cleared) only by an explicit click", async () => {
  const { panel, root } = fakeDom();
  const c = root();
  const calls = [];
  panel.render(
    c,
    { available: true, conflicts: [], gate: { allowed: false, fieldMismatches: [{ field: "lastDate", formValue: "2026-06-30", factLabel: "Application Last Date", acceptedValue: "15 July 2026", acceptedIso: "2026-07-15", rejectedValueMatch: true }], rejectedMentions: [], reviewRequired: [] } },
    { onSetFormDate: async (field, iso) => (calls.push([field, iso]), null) }
  );
  const buttons = c.all().filter((n) => n.tagName === "button");
  const set = buttons.find((b) => b.textContent === "Set Last Date to the accepted date (15 July 2026)");
  const clear = buttons.find((b) => b.textContent === "Clear Last Date");
  expect(set && clear).toBeTruthy();
  expect(calls).toEqual([]);
  await set.listeners.click();
  await clear.listeners.click();
  expect(calls).toEqual([["lastDate", "2026-07-15"], ["lastDate", ""]]);
  expect(c.textContent).toContain("Last Date cleared. The checks were refreshed.");
});
