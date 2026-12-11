"use strict";

/**
 * PDF run → draft → association → publish workflow: the field-level checklist model, the
 * readiness summary, and the browser wiring of each run action (distinct handler, distinct
 * next state). Pure / static — no MySQL, no browser.
 */

const fs = require("fs");
const path = require("path");
const { buildPublishChecklist } = require("../server/lib/recruitment/templateBuilder/publishChecklist");
const { evaluateCriticalChecks } = require("../server/lib/recruitment/templateBuilder/criticalChecks");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const by = { by: "rev", at: "2026-10-29T00:00:00.000Z" };

function field(key, state, extra = {}) {
  return { key, label: key.toUpperCase(), type: "text", requirement: "required", enabled: true, state, value: state === "missing" ? null : `${key}-v`, page: 2, evidence: `${key} on p2`, ...extra };
}

describe("publish checklist model", () => {
  test("groups blocks by what the reviewer has to do, with labels, values and evidence", () => {
    const fields = [
      field("organization", "extracted"),
      field("age_minimum", "missing", { requiredGroup: "age" }),
      field("age_maximum", "extracted", { requiredGroup: "age" }),
      field("application_fee", "conflicting", { requiredGroup: "fee", alternatives: [{ value: "100", page: 3, evidence: "Fee 100" }, { value: "150", page: 4, evidence: "Fee 150" }] }),
      field("category_fee", "missing", { requiredGroup: "fee" }),
      field("recruitment_title", "verified", { correction: { action: "verify", ...by } })
    ];
    const blocks = [
      { code: "EXTRACTION_UNRELIABLE", message: "x" },
      { code: "REQUIRED_FIELD_UNRESOLVED", field: "organization", group: "organization", message: "Required: ORG" },
      { code: "REQUIRED_FIELD_UNRESOLVED", field: "age_minimum", group: "age", message: "Required: ages" },
      { code: "REQUIRED_FIELD_UNRESOLVED", field: "application_fee", group: "fee", message: "Required: fee" },
      { code: "FIELD_CONFLICT", field: "application_fee", message: "application_fee: conflicting values" }
    ];
    const c = buildPublishChecklist({ fields, gate: { applies: true, allowed: false, blocks }, extraction: { reliable: false, reasons: ["low"] }, acknowledgement: null, matching: { status: "new_recruitment" } });
    expect(c.allowed).toBe(false);
    expect(c.groups.map((g) => g.id)).toEqual(["extraction", "required", "conflicts"]);
    const required = c.groups.find((g) => g.id === "required").items;
    expect(required.map((i) => i.fields.map((f) => f.key))).toEqual([["organization"], ["age_minimum", "age_maximum"]]);
    expect(required[0].fields[0]).toMatchObject({ label: "ORGANIZATION", value: "organization-v", page: 2, evidence: "organization on p2" });
    // The fee group is covered by its conflict entry; it is not listed twice.
    const conflict = c.groups.find((g) => g.id === "conflicts").items[0].fields[0];
    expect(conflict.alternatives.map((a) => a.value)).toEqual(["100", "150"]);
    expect(c.open).toBe(4);
    expect(c.passed.find((p) => p.key === "recruitment_title")).toMatchObject({ resolvedBy: { action: "verify", by: "rev" } });
  });

  test("an acknowledgement is shown on the extraction item but does not remove it", () => {
    const c = buildPublishChecklist({
      fields: [field("organization", "extracted")],
      gate: { applies: true, allowed: false, blocks: [{ code: "EXTRACTION_UNRELIABLE" }, { code: "REQUIRED_FIELD_UNRESOLVED", field: "organization" }] },
      extraction: { reliable: false, reasons: [] },
      acknowledgement: { by: "rev", at: "t", note: "checked" }
    });
    expect(c.groups[0]).toMatchObject({ id: "extraction", items: [{ acknowledgement: { by: "rev" } }] });
    expect(c.allowed).toBe(false);
  });

  test("unreadable stored state reports nothing as passed", () => {
    const c = buildPublishChecklist({ fields: [field("organization", "verified", { correction: { action: "verify", ...by } })], gate: { applies: true, allowed: false, blocks: [{ code: "TEMPLATE_STATE_INVALID", message: "malformed" }] } });
    expect(c.passed).toEqual([]);
    expect(c.groups).toEqual([{ id: "other", items: [{ kind: "other", code: "TEMPLATE_STATE_INVALID", text: "malformed" }] }]);
  });

  test("a verified-looking field without reviewer provenance is not reported as passed", () => {
    const c = buildPublishChecklist({ fields: [field("organization", "verified")], gate: { applies: true, allowed: true, blocks: [] } });
    expect(c.passed.filter((p) => p.kind === "field")).toEqual([]);
  });

  test("cross-checks list every open field; association checks go to the recruitment group", () => {
    const fields = [field("vacancy_count", "extracted"), field("posts", "extracted")];
    const critical = evaluateCriticalChecks({
      checks: [
        { code: "VACANCY_TOTAL_MISMATCH", scope: "field", fields: ["vacancy_count", "posts"], message: "Total 100 vs table 120" },
        { code: "STAGE_DISAGREEMENT", scope: "association", fields: [], message: "Stage differs" }
      ],
      fields,
      associationDecidedByHuman: false
    });
    expect(critical.blocks[0]).toMatchObject({ field: "vacancy_count", fields: ["vacancy_count", "posts"] });
    const c = buildPublishChecklist({ fields, gate: { applies: true, allowed: false, blocks: critical.blocks } });
    expect(c.groups.find((g) => g.id === "checks").items[0]).toMatchObject({ text: "Total 100 vs table 120", fields: [{ key: "vacancy_count" }, { key: "posts" }] });
    expect(c.groups.find((g) => g.id === "association").items[0]).toMatchObject({ kind: "association_check", text: "Stage differs" });
  });
});

describe("publish readiness summary", () => {
  test("template blocks are summarised with a link to the draft checks; codes stay available", async () => {
    const { evaluatePublishReadiness, STATES } = require("../server/services/publishReadiness.service");
    const out = await evaluatePublishReadiness(7, {
      getDraftById: async () => ({ id: 7, status: "draft", payload: { data: "" } }),
      evaluateDraftForPublish: () => ({
        ok: false,
        code: "template_validation_blocks_publish",
        message: "Publishing is blocked until the Template Builder checks are resolved: a · b",
        templateBuilderHref: "/admin/template-builder#draft=7",
        blocks: [{ code: "FIELD_CONFLICT", field: "application_fee", message: "a" }, { code: "EXTRACTION_UNRELIABLE", message: "b" }]
      }),
      evaluateDraftReviewState: async () => ({ ok: true }),
      listReviewItemsForDraft: async () => [],
      buildPublishPreview: async () => ({ applies: false }),
      evaluateRejectedContentForPublish: async () => ({ ok: true }),
      approvalRequiredFor: () => false
    });
    const draft = out.checks.find((c) => c.id === "draft");
    expect(draft).toMatchObject({ state: STATES.BLOCKED, message: "2 Template Builder checks still open.", href: "/admin/template-builder#draft=7" });
    expect(draft.blocks).toEqual([
      { code: "FIELD_CONFLICT", field: "application_fee", message: "a" },
      { code: "EXTRACTION_UNRELIABLE", message: "b" }
    ]);
  });
});

describe("run screen wiring: each action has its own handler and next state", () => {
  const js = read("public/assets/js/admin-template-builder.js");
  const fn = (name) => {
    const start = js.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const next = js.indexOf("\n  function ", start + 10);
    const nextAsync = js.indexOf("\n  async function ", start + 10);
    const ends = [next, nextAsync].filter((x) => x > -1);
    return js.slice(start, ends.length ? Math.min(...ends) : undefined);
  };
  const render = fn("renderRun");

  test("no shared generic success message for different actions", () => {
    expect(js).not.toContain("Updated — extraction and validation were re-run");
    expect(render).toContain('act(e.currentTarget, "/revalidate", {}, (next) => `Checks re-run');
    expect(render).toContain('act(e.currentTarget, "/rerun-extraction", {}, (next) => {');
    expect(render).toContain("PDF read again");
    expect(render).toContain('act(btn, "/document-type", { documentType: docType.value || null }, (next) => `Document type');
    expect(render).toContain('act(btn, "/acknowledge-extraction", { note }, () => "Extraction limits acknowledged.');
  });

  test("one request at a time: action controls are locked and a stale revision reloads the run", () => {
    expect(render).toContain('if (inFlight) return "Another change is still being saved.";');
    expect(render).toContain("for (const c of lockable) c.disabled = true;");
    expect(render).toContain('r.body.code === "STALE_REVISION" && (await reloadStale())');
  });

  test("changing the document type asks first when it clears recorded field checks", () => {
    expect(render).toContain('confirmSimple("Change the document type?"');
    expect(render).toContain('applyBtn.dataset.tbDisabled = docType.value === currentType ? "1" : "0";');
  });

  test("Discard goes back to the list with its own message; Create draft opens the draft in the Generator", () => {
    expect(render).toContain('go(isTest && run.templateId ? `#template=${run.templateId}/test` : "#process", `${isTest ? "Test" : "Preview"} #${run.id} discarded. No draft was created.`, "ok");');
    expect(render).toContain("window.location.assign(`/generator?draftId=${encodeURIComponent(d.draftId)}`);");
    expect(render).not.toContain("Review Center item #${d.reviewId}");
    expect(render).not.toContain("/admin/recruitment-review-queue?id=${reviewLink.id}");
    expect(render).toContain("`${API}/runs/${run.id}/discard`, { revision: run.revision }");
    expect(render).toContain("Create a draft from Run #${run.id}?");
    expect(render).toContain('"Create draft"');
    expect(render).toContain("confirmTyped(");
    expect(js).not.toMatch(/async function createDraft\(run\)/);
  });

  test("manual flow: no Review Center step, link or prompt unless a legacy item still needs a person", () => {
    expect(js).toContain('["publish", "Generator · Manual Publish"]');
    expect(js).toContain("if (steps[key] === null) return;");
    expect(fn("runFlow")).toContain("review: reviewOpen ? {");
    expect(fn("runFlow")).toContain(": null,");
    expect(fn("draftFlow")).toContain('const reviewNeeded = Boolean(w.review && w.review !== "not_required" && w.review !== "done");');
    const draft = fn("renderDraft");
    expect(draft).toContain("const reviewHref = reviewNeedsAction ?");
    expect(draft).toContain("reviewLine: reviewNeedsAction ? reviewLineNode(review) : null");
    const html = read("private/admin-template-builder.html");
    expect(html).not.toContain("A draft and a Review Center item are created");
    expect(html).not.toContain('id="tbManualSteps"');
  });

  test("acknowledgement is an inline form, not a browser prompt", () => {
    expect(js).not.toMatch(/prompt\(`How were the values checked/);
    expect(fn("acknowledgeForm")).toContain('button("Record acknowledgement"');
  });

  test("the router passes #draft=<id>&field=<key> through to the draft screen", () => {
    expect(js).toContain('return openDraft(value, { field: extra.get("field"), focus: extra.get("focus") });');
  });
});

describe("draft screen and association wiring", () => {
  const js = read("public/assets/js/admin-template-builder.js");

  test("the draft never offers a server action it does not support", () => {
    expect(js).toContain('if (editable && opts.scope === "run" && res) buttons.push(button("Clear selection"');
  });

  test("association uses the existing recruitment search API and saves only through the server", () => {
    expect(js).toContain('const RECRUITMENT_API = "/api/admin/recruitments";');
    expect(js).toContain("`${RECRUITMENT_API}?search=${encodeURIComponent(q)}&limit=8`");
    expect(js).toContain('save({ action: "select", recruitmentId: Number(selected.id), note: note.value.trim() || null }');
    expect(js).toContain('save({ action: "confirm_new", note: note.value.trim() }');
    expect(js).toContain("Possible existing recruitments");
  });

  test("field-level checks are rendered by the shared checklist with inline editing", () => {
    expect(js).toContain("window.SSITemplateChecklist.render(checks, d, {");
    expect(js).toContain('onChoose: editable ? (item, index, btn) => submitField(item.key, { action: "choose", alternativeIndex: index }, btn) : null');
  });
});

describe("Generator: a blocked publish is not a failed save", () => {
  const gen = read("public/assets/js/generator.js");

  test("template, date and placeholder refusals render as Manual Publish blocked with the draft kept", () => {
    expect(gen).toContain('["template_validation_blocks_publish", "stage_update_date_conflict", "draft_template_placeholders"].includes(String(b.code || ""))');
    expect(gen).toContain('setSaveState("refused", "Manual Publish blocked — draft saved");');
    expect(gen).toContain('setGeneratorFeedback("error", "Manual Publish blocked", {');
    expect(gen).toContain('&amp;focus=${b.code === "template_validation_blocks_publish" ? "template_checks" : "checks"}');
  });

  test("blocked checks are fixed in Draft Review, which links each field to its editor", () => {
    expect(gen).toContain("return `/generator?draftId=${id}${recruitment}&review=draft${review}`;");
    expect(gen).not.toContain("/admin/template-builder#draft=");
    expect(gen).not.toContain("loadTemplateBuilderChecks");
    const tb = read("public/assets/js/admin-template-builder.js");
    expect(tb).toContain('if (key === "draft" && value) return openDraft(value, { field: extra.get("field"), focus: extra.get("focus") });');
    expect(tb).toContain("focusKey: focus.field || null");
  });

  test("Draft Review loads the shared checklist before its script; the Generator no longer hosts template checks", () => {
    const html = read("private/admin-template-builder.html");
    expect(html.indexOf("/js/admin-template-checklist.js")).toBeGreaterThan(-1);
    expect(html.indexOf("/js/admin-template-checklist.js")).toBeLessThan(html.indexOf("/js/admin-template-builder.js"));
    const gen = read("private/generator.html");
    expect(gen).not.toContain('id="generatorTemplateChecks"');
    expect(gen).not.toContain("/js/admin-template-checklist.js");
  });

  test("the shared checklist never writes PDF-derived text as HTML", () => {
    const src = read("public/assets/js/admin-template-checklist.js");
    expect(src).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/);
  });
});
