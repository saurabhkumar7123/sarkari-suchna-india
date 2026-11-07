"use strict";

/**
 * Fix 5 — an extracted value is never presented as human-verified.
 * Adapter (toReviewEvidence), shared evidence renderer (admin-review-evidence.js), Template
 * Builder Review Center panel labels, and the gate's resolution conditions. No network.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { toReviewEvidence, reviewEvidenceStatus } = require("../server/lib/recruitment/templateBuilder/templateExtraction");
const { evaluateTemplateDraftPublishGate } = require("../server/lib/recruitment/templateBuilder/publishGate");

const ROOT = path.join(__dirname, "..");
const AT = "2026-10-18T05:00:00.000Z";

function f(key, state, extra = {}) {
  return {
    key,
    label: key,
    type: "text",
    requirement: "required",
    requiredGroup: null,
    enabled: true,
    state,
    value: state === "missing" || state === "exception" ? null : `value of ${key}`,
    page: state === "missing" ? null : 2,
    evidence: state === "missing" ? null : `Source line for ${key}`,
    method: "alias",
    warnings: [],
    correction: null,
    ...extra
  };
}

const FIELDS = [
  f("a_extracted", "extracted"),
  f("b_verified", "verified", { correction: { action: "verify", by: "asha", at: AT } }),
  f("c_corrected", "manually_corrected", { method: "manual", correction: { action: "set", by: "ravi", at: AT, note: "typo in PDF" } }),
  f("d_uncertain", "uncertain"),
  f("e_conflicting", "conflicting"),
  f("f_missing", "missing"),
  f("g_exception", "exception", {
    correction: { action: "exception", by: "asha", at: AT, reason: "not_stated_in_notice", note: "Not printed in this notice" }
  }),
  f("h_unverified", "unverified"),
  f("i_verified_no_record", "verified"),
  f("j_corrected_no_record", "manually_corrected"),
  f("k_unknown", "looks_fine")
];

function result(fields = FIELDS) {
  return {
    fields,
    publicationBlocks: [],
    pipelineValidation: { warnings: [] },
    classification: { documentType: "NEW_RECRUITMENT" },
    source: { authorized: false, url: null },
    matching: { matchLevel: null, persistenceDecision: null },
    tables: []
  };
}

describe("toReviewEvidence keeps every state distinct", () => {
  const ev = toReviewEvidence(result(), "a".repeat(64));
  const byKey = new Map(ev.fields.map((x) => [x.field, x]));

  test("extracted is extracted (not verified)", () => {
    expect(byKey.get("a_extracted")).toMatchObject({ status: "extracted", review: null, sourceFound: true });
  });

  test("verified only with the reviewer's verify action", () => {
    expect(byKey.get("b_verified")).toMatchObject({ status: "verified", review: { action: "verify", by: "asha", at: AT } });
    expect(byKey.get("i_verified_no_record").status).toBe("extracted");
  });

  test("manual correction keeps its provenance; without a record it is not trusted", () => {
    expect(byKey.get("c_corrected")).toMatchObject({
      status: "manually_corrected",
      source: "manual",
      review: { action: "set", by: "ravi", note: "typo in PDF" }
    });
    expect(byKey.get("j_corrected_no_record").status).toBe("uncertain");
  });

  test("uncertain, conflicting, missing, exception and unverified stay distinct", () => {
    expect(byKey.get("d_uncertain").status).toBe("uncertain");
    expect(byKey.get("e_conflicting").status).toBe("conflicting");
    expect(byKey.get("f_missing")).toMatchObject({ status: "missing", sourceFound: false });
    expect(byKey.get("g_exception")).toMatchObject({
      status: "exception",
      review: { reason: "not_stated_in_notice", note: "Not printed in this notice" }
    });
    expect(byKey.get("h_unverified").status).toBe("unverified");
  });

  test("unknown state is never verified; the model is declared", () => {
    expect(byKey.get("k_unknown").status).toBe("uncertain");
    expect(ev.statusModel).toBe("template_field_state");
    expect(ev.fields.filter((x) => x.status === "verified").map((x) => x.field)).toEqual(["b_verified"]);
  });

  test("a stale verification is not verified", () => {
    expect(reviewEvidenceStatus(f("x", "verified", { correction: { action: "verify", by: "a", at: AT, stale: true } }))).toBe("extracted");
    expect(reviewEvidenceStatus(f("x", "verified", { correction: { action: "set", by: "a", at: AT } }))).toBe("extracted");
  });

  test("source repository: no adapter maps extracted to verified", () => {
    const src = fs.readFileSync(path.join(ROOT, "server/lib/recruitment/templateBuilder/templateExtraction.js"), "utf8");
    expect(src).not.toMatch(/\[FIELD_STATES\.EXTRACTED\]:\s*"verified"/);
    expect(src).not.toMatch(/\[FIELD_STATES\.MANUALLY_CORRECTED\]:\s*"verified"/);
  });
});

/* ------------------------------------------------------------------ */
/* Renderer                                                             */
/* ------------------------------------------------------------------ */

function fakeDom(file) {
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
  const document = {
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const n = new FakeNode("#text");
      n.ownText = String(text);
      return n;
    }
  };
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, file), "utf8"), { window, document, URL, Node: FakeNode });
  return { window, root: new FakeNode("div") };
}

function deepFreeze(o) {
  if (o && typeof o === "object") {
    Object.values(o).forEach(deepFreeze);
    Object.freeze(o);
  }
  return o;
}

function rowText(root, field) {
  const rows = root.all().filter((n) => n.tagName === "tr");
  const row = rows.find((r) => r.children[0] && r.children[0].textContent.startsWith(field.replace(/_/g, " ")));
  return row ? row.children.map((c) => c.textContent) : null;
}

describe("evidence panel rendering (admin-review-evidence.js)", () => {
  test("template evidence: extracted renders as unverified, verified only when stored so", () => {
    const { window, root } = fakeDom("public/assets/js/admin-review-evidence.js");
    const ev = deepFreeze(toReviewEvidence(result(), null));
    const before = JSON.stringify(ev);
    window.SSIReviewEvidence.render(root, ev);
    expect(JSON.stringify(ev)).toBe(before);

    const extracted = rowText(root, "a_extracted");
    expect(extracted[4]).toBe("Extracted — not yet verified by a person");
    expect(extracted[3]).toBe("Source line for a_extracted");
    expect(extracted[4]).not.toMatch(/Verified by/);

    const verified = rowText(root, "b_verified");
    expect(verified[4]).toMatch(/^Verified by a reviewer against the PDF/);
    expect(verified[4]).toMatch(/Verified by asha · 2026-10-18/);

    expect(rowText(root, "i_verified_no_record")[4]).toBe("Extracted — not yet verified by a person");
    expect(rowText(root, "c_corrected")[4]).toMatch(/^Corrected by a reviewer.*Corrected by ravi/);
    expect(rowText(root, "d_uncertain")[4]).toBe("Uncertain — needs a decision");
    expect(rowText(root, "e_conflicting")[4]).toBe("Conflicting values — choose one");
    expect(rowText(root, "f_missing")[4]).toBe("Missing — not found in the PDF");
    expect(rowText(root, "g_exception")[4]).toMatch(/^Exception recorded by a reviewer.*not stated in notice/);
    expect(root.textContent).not.toMatch(/Verified in source/);
  });

  test("an unexpected status in template evidence is shown as not verified", () => {
    const { window, root } = fakeDom("public/assets/js/admin-review-evidence.js");
    window.SSIReviewEvidence.render(root, {
      statusModel: "template_field_state",
      fields: [{ field: "zz_field", value: "x", status: "approved" }]
    });
    expect(rowText(root, "zz_field")[4]).toBe("Unknown state — treat as not verified");
  });

  test("document-intelligence evidence: an automatic grounding check is not labelled as verification", () => {
    const { window, root } = fakeDom("public/assets/js/admin-review-evidence.js");
    window.SSIReviewEvidence.render(root, { fields: [{ field: "yy_fee", value: "100", page: 1, evidence: "Fee 100", status: "verified" }] });
    const cells = rowText(root, "yy_fee");
    expect(cells[4]).toBe("Found in source text (automatic check — not verified by a person)");
    expect(root.textContent).not.toMatch(/Verified in source/);
  });

  test("labels are distinct for every template state", () => {
    const { window } = fakeDom("public/assets/js/admin-review-evidence.js");
    const labels = Object.values(window.SSIReviewEvidence.TEMPLATE_STATUS_TEXT);
    expect(new Set(labels).size).toBe(labels.length);
    expect(window.SSIReviewEvidence.TEMPLATE_STATUS_TEXT.extracted).toMatch(/not yet verified/);
  });

  test("Review Center template panel labels extracted values as unverified", () => {
    const { window } = fakeDom("public/assets/js/admin-template-review.js");
    expect(window.SSITemplateReview.STATE_TEXT.extracted).toMatch(/unverified/i);
    expect(window.SSITemplateReview.STATE_TEXT.verified).toMatch(/reviewer/i);
  });
});

/* ------------------------------------------------------------------ */
/* Resolution conditions                                                */
/* ------------------------------------------------------------------ */

describe("required fields stay blocked until their documented resolution", () => {
  const rules = [{ key: "a", label: "A", requirement: "required", requiredGroup: null, enabled: true }];
  const gate = (field) =>
    evaluateTemplateDraftPublishGate({
      recruitment_id: null,
      payload: {
        templateExtraction: {
          rules,
          fields: [{ ...field, key: "a" }],
          classification: { family: "NEW_RECRUITMENT" },
          matching: { status: "confirmed_new_by_human" },
          extraction: { reliable: true }
        }
      }
    });

  test.each([
    ["extracted", f("a", "extracted")],
    ["uncertain", f("a", "uncertain")],
    ["conflicting", f("a", "conflicting")],
    ["missing", f("a", "missing")],
    ["unverified", f("a", "unverified")]
  ])("%s → blocked", (_s, field) => {
    const g = gate(field);
    expect(g.allowed).toBe(false);
    expect(g.blocks.map((b) => b.code)).toContain("REQUIRED_FIELD_UNRESOLVED");
  });

  test.each([
    ["verified (verify)", f("a", "verified", { correction: { action: "verify", by: "x", at: AT } })],
    ["verified (choose)", f("a", "verified", { correction: { action: "choose", by: "x", at: AT } })],
    ["manually corrected", f("a", "manually_corrected", { correction: { action: "set", by: "x", at: AT } })],
    ["exception", f("a", "exception", { correction: { action: "exception", by: "x", at: AT, reason: "not_stated_in_notice", note: "not in this notice" } })]
  ])("%s with a reviewer record → resolves", (_s, field) => {
    expect(gate(field).allowed).toBe(true);
  });

  test.each([
    ["verified", f("a", "verified")],
    ["manually corrected", f("a", "manually_corrected", { correction: { action: "set", at: AT } })],
    ["exception", f("a", "exception", { correction: { action: "verify", by: "x", at: AT } })]
  ])("%s without a matching reviewer record → blocked", (_s, field) => {
    const g = gate(field);
    expect(g.allowed).toBe(false);
    expect(g.blocks.map((b) => b.code)).toContain("TEMPLATE_STATE_INVALID");
  });
});
