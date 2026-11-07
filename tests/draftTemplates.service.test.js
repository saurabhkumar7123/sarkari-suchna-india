"use strict";

/**
 * Draft Template service with an in-memory repository and draft service (no MySQL).
 * Versions are immutable; editing a template never touches drafts; stage updates go into the
 * same canonical recruitment draft without creating a recruitment or losing earlier facts.
 */

const dt = require("../server/lib/recruitment/draftTemplates");
const { createDraftTemplateService } = require("../server/services/draftTemplate.service");
const createService = createDraftTemplateService;

function fakeRepo({ ready = true } = {}) {
  const templates = new Map();
  const versions = new Map();
  const audit = [];
  let tSeq = 0;
  let vSeq = 0;
  const view = (t) => {
    if (!t) return null;
    const v = t.current_version_id ? versions.get(t.current_version_id) : null;
    return {
      id: t.id,
      ref: String(t.id),
      name: t.name,
      description: t.description || "",
      stage: t.stage,
      status: t.status,
      isDefault: t.default_stage_key != null,
      currentVersionId: t.current_version_id,
      currentVersionNo: v ? v.versionNo : null,
      sha: v ? v.sha : null,
      versionCount: [...versions.values()].filter((x) => x.templateId === t.id).length,
      rowVersion: t.row_version,
      definition: v ? JSON.parse(JSON.stringify(v.definition)) : null
    };
  };
  const conn = { beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} };
  return {
    templates,
    versions,
    audit,
    tablesReady: async () => ready,
    getConnection: async () => conn,
    listTemplates: async ({ stage } = {}) => [...templates.values()].filter((t) => !stage || t.stage === stage).map(view),
    getTemplate: async (id) => view(templates.get(Number(id))),
    lockTemplate: async (_c, id) => view(templates.get(Number(id))),
    getDefaultForStage: async (stage) => view([...templates.values()].find((t) => t.default_stage_key === stage && t.status === "available")),
    insertTemplate: async (_c, t) => {
      const id = ++tSeq;
      templates.set(id, { id, name: t.name, description: t.description, stage: t.stage, status: "available", current_version_id: null, default_stage_key: null, row_version: 1 });
      return id;
    },
    nextVersionNo: async (_c, templateId) => [...versions.values()].filter((v) => v.templateId === templateId).length + 1,
    insertVersion: async (_c, v) => {
      const id = ++vSeq;
      versions.set(id, Object.freeze({ id, templateId: v.templateId, versionNo: v.versionNo, sha: v.sha, changeNote: v.changeNote, definition: JSON.parse(JSON.stringify(v.definition)) }));
      return id;
    },
    updateTemplate: async (_c, id, p) => {
      const t = templates.get(id);
      if (!t || t.row_version !== p.expectedRowVersion) return false;
      if (p.name !== undefined) t.name = p.name;
      if (p.description !== undefined) t.description = p.description;
      if (p.currentVersionId !== undefined) t.current_version_id = p.currentVersionId;
      t.row_version += 1;
      return true;
    },
    clearDefaultForStage: async (_c, stage) => {
      for (const t of templates.values())
        if (t.default_stage_key === stage) {
          t.default_stage_key = null;
          t.row_version += 1;
        }
    },
    setDefault: async (_c, id, { stage, expectedRowVersion }) => {
      const t = templates.get(id);
      if (!t || t.row_version !== expectedRowVersion || t.status !== "available") return false;
      t.default_stage_key = stage;
      t.row_version += 1;
      return true;
    },
    clearDefault: async (_c, id, { expectedRowVersion }) => {
      const t = templates.get(id);
      if (!t || t.row_version !== expectedRowVersion) return false;
      t.default_stage_key = null;
      t.row_version += 1;
      return true;
    },
    setStatus: async (_c, id, { status, expectedRowVersion }) => {
      const t = templates.get(id);
      if (!t || t.row_version !== expectedRowVersion || t.default_stage_key) return false;
      t.status = status;
      t.row_version += 1;
      return true;
    },
    listVersions: async (templateId) =>
      [...versions.values()].filter((v) => v.templateId === templateId).map((v) => ({ id: v.id, templateId: v.templateId, versionNo: v.versionNo, sha: v.sha, changeNote: v.changeNote })),
    getVersion: async (id) => {
      const v = versions.get(Number(id));
      return v ? JSON.parse(JSON.stringify(v)) : null;
    },
    insertAudit: async (_c, e) => {
      audit.push(e);
    },
    listAudit: async () => audit
  };
}

function fakeDrafts(rows) {
  const writes = [];
  const byId = new Map(rows.map((r) => [r.id, JSON.parse(JSON.stringify(r))]));
  return {
    writes,
    byId,
    getDraftById: async (id) => {
      const r = byId.get(Number(id));
      if (!r) throw Object.assign(new Error("Draft not found"), { statusCode: 404 });
      return JSON.parse(JSON.stringify(r));
    },
    lockDraftForUpdate: async (_c, id) => (byId.has(Number(id)) ? JSON.parse(JSON.stringify(byId.get(Number(id)))) : null),
    listDraftsByRecruitmentId: async (rid) => [...byId.values()].filter((r) => r.recruitment_id === rid),
    writeTemplateDraftState: async (_c, locked, { payload, serverOwnedMeta }) => {
      writes.push({ id: locked.id, payload, serverOwnedMeta });
      const row = byId.get(locked.id);
      row.payload = { ...payload, ...serverOwnedMeta };
      row.updated_at = "2026-10-20T10:00:00.000Z";
      return { previousRecruitmentId: row.recruitment_id, recruitmentId: row.recruitment_id };
    }
  };
}

const USER = { username: "editor" };
const NOW = () => new Date("2026-10-20T09:00:00.000Z");

function nvDefinition(mutate) {
  const d = dt.builtinDefinition("NEW_VACANCY");
  if (mutate) mutate(d);
  return d;
}

describe("templates and versions", () => {
  test("create → version 1; editing adds version 2 and leaves version 1 unchanged", async () => {
    const repo = fakeRepo();
    const svc = createDraftTemplateService({ repo, generatorDraftService: fakeDrafts([]), now: NOW });
    const created = await svc.createTemplate({ name: "NV custom", stage: "NEW_VACANCY", definition: nvDefinition(), basedOn: "builtin:NEW_VACANCY" }, USER);
    expect(created).toMatchObject({ currentVersionNo: 1, rowVersion: 2, stage: "NEW_VACANCY" });
    const v1 = await svc.resolve(created.ref, created.currentVersionId);

    const edited = nvDefinition((d) => {
      const [fee] = d.sections.splice(2, 1);
      d.sections.splice(3, 0, fee);
      d.sections.find((s) => s.id === "important_dates").rows.push("Admit Card Date");
    });
    const saved = await svc.saveTemplate(created.id, { expectedRowVersion: created.rowVersion, definition: edited, changeNote: "Fee after age" }, USER);
    expect(saved).toMatchObject({ currentVersionNo: 2 });
    expect(saved.versions).toHaveLength(2);

    const again = await svc.resolve(created.ref, created.currentVersionId);
    expect(again.definition).toEqual(v1.definition);
    expect(again.sha).toBe(v1.sha);
    expect((await svc.resolve(created.ref)).definition.sections[3].id).toBe("application_fee");
  });

  test("stale row version → 409; unchanged save → no new version", async () => {
    const repo = fakeRepo();
    const svc = createDraftTemplateService({ repo, generatorDraftService: fakeDrafts([]), now: NOW });
    const t = await svc.createTemplate({ name: "AC custom", stage: "ADMIT_CARD", definition: dt.builtinDefinition("ADMIT_CARD") }, USER);
    await expect(svc.saveTemplate(t.id, { expectedRowVersion: 1, definition: dt.builtinDefinition("ADMIT_CARD") }, USER)).rejects.toMatchObject({ statusCode: 409, code: "STALE_TEMPLATE" });
    const same = await svc.saveTemplate(t.id, { expectedRowVersion: t.rowVersion, definition: dt.builtinDefinition("ADMIT_CARD") }, USER);
    expect(same.saved.unchanged).toBe(true);
    expect(same.versions).toHaveLength(1);
  });

  test("invalid definitions are refused with field paths", async () => {
    const svc = createDraftTemplateService({ repo: fakeRepo(), generatorDraftService: fakeDrafts([]), now: NOW });
    const bad = nvDefinition((d) => d.sections.find((s) => s.id === "important_dates").rows.push("Release Date"));
    await expect(svc.createTemplate({ name: "Bad", stage: "NEW_VACANCY", definition: bad }, USER)).rejects.toMatchObject({
      statusCode: 400,
      errors: [expect.objectContaining({ path: "sections.1.rows.6" })]
    });
  });

  test("stage default: saved default wins, clearing it falls back to the built-in; default cannot be archived", async () => {
    const repo = fakeRepo();
    const svc = createDraftTemplateService({ repo, generatorDraftService: fakeDrafts([]), now: NOW });
    expect((await svc.resolveForStage("RESULT")).ref).toBe("builtin:RESULT");
    const t = await svc.createTemplate({ name: "Result custom", stage: "RESULT", definition: dt.builtinDefinition("RESULT") }, USER);
    const def = await svc.setDefault(t.id, { expectedRowVersion: t.rowVersion }, USER);
    expect(def.isDefault).toBe(true);
    expect((await svc.resolveForStage("RESULT")).ref).toBe(String(t.id));
    await expect(svc.archive(t.id, { expectedRowVersion: def.rowVersion }, USER)).rejects.toMatchObject({ code: "TEMPLATE_IS_DEFAULT" });
    const cleared = await svc.clearDefault(t.id, { expectedRowVersion: def.rowVersion }, USER);
    expect(cleared.isDefault).toBe(false);
    expect((await svc.resolveForStage("RESULT")).ref).toBe("builtin:RESULT");
    const second = await svc.createTemplate({ name: "Result B", stage: "RESULT", definition: dt.builtinDefinition("RESULT") }, USER);
    await svc.setDefault(cleared.id, { expectedRowVersion: cleared.rowVersion }, USER);
    const b = await svc.getTemplate(String(second.id));
    await svc.setDefault(second.id, { expectedRowVersion: b.rowVersion }, USER);
    expect((await svc.getTemplate(String(t.id))).isDefault).toBe(false);
    expect((await svc.resolveForStage("RESULT")).ref).toBe(String(second.id));
  });

  test("without the migration: built-ins work read-only, writes answer 503", async () => {
    const svc = createDraftTemplateService({ repo: fakeRepo({ ready: false }), generatorDraftService: fakeDrafts([]), now: NOW });
    const list = await svc.listTemplates({});
    expect(list.ready).toBe(false);
    expect(list.builtins).toHaveLength(7);
    expect(list.defaults.ADMIT_CARD.ref).toBe("builtin:ADMIT_CARD");
    expect((await svc.resolveForStage("ADMIT_CARD")).builtin).toBe(true);
    await expect(svc.createTemplate({ name: "x", stage: "ADMIT_CARD", definition: dt.builtinDefinition("ADMIT_CARD") }, USER)).rejects.toMatchObject({ statusCode: 503 });
  });

  test("template edits never write to drafts", async () => {
    const drafts = fakeDrafts([{ id: 5, status: "draft", recruitment_id: 7, payload: { data: "[Section: Information]\nx" } }]);
    const svc = createDraftTemplateService({ repo: fakeRepo(), generatorDraftService: drafts, now: NOW });
    const t = await svc.createTemplate({ name: "NV", stage: "NEW_VACANCY", definition: nvDefinition() }, USER);
    await svc.saveTemplate(t.id, { expectedRowVersion: t.rowVersion, definition: nvDefinition((d) => (d.sections[0].title = "Overview")) }, USER);
    expect(drafts.writes).toEqual([]);
  });
});

describe("layout for the Generator", () => {
  test("returns text, report and a pin to the exact version", async () => {
    const repo = fakeRepo();
    const svc = createDraftTemplateService({ repo, generatorDraftService: fakeDrafts([]), now: NOW });
    const t = await svc.createTemplate({ name: "NV", stage: "NEW_VACANCY", definition: nvDefinition() }, USER);
    const out = await svc.layout({ ref: t.ref, text: "", mode: "order" });
    expect(out.pin).toMatchObject({ ref: t.ref, versionId: t.currentVersionId, versionNo: 1, stage: "NEW_VACANCY", mode: "order" });
    expect(out.report.added.map((a) => a.sectionId)).toContain("important_dates");
    expect(out.checks.emptyRows.length).toBeGreaterThan(0);
  });

  test("a stored definition that no longer validates is never applied", async () => {
    const repo = fakeRepo();
    const svc = createDraftTemplateService({ repo, generatorDraftService: fakeDrafts([]), now: NOW });
    const t = await svc.createTemplate({ name: "NV", stage: "NEW_VACANCY", definition: nvDefinition() }, USER);
    const v = repo.versions.get(t.currentVersionId);
    repo.versions.set(t.currentVersionId, { ...v, definition: { stage: "NEW_VACANCY", sections: [{ id: "x", title: "[bad]", type: "html" }] } });
    await expect(svc.layout({ ref: t.ref, text: "" })).rejects.toMatchObject({ statusCode: 409, code: "TEMPLATE_DEFINITION_INVALID" });
  });
});

describe("stage update into the canonical recruitment draft", () => {
  const CANONICAL = `[Section: Information]
Example Board has released a recruitment notification.

[Section: Important Dates]
Online Apply Last Date : 30.11.2026
Exam Date : 15.01.2027

[Section: Vacancy Details]
---table---
Post Name,UR,OBC,Total
Clerk,10,5,15
---endtable---

[Section: Important Links]
Apply Online=https://example.gov.in/apply
`;
  const ADMIT = `[Section: Important Dates]
Exam Date : 15.01.2027
Admit Card Date : 05.01.2027

[Section: Admit Card Details]
Exam Shift / Time : 10:00 AM

[Section: Important Links]
Download Admit Card=https://example.gov.in/admit
`;
  const rows = () => [
    { id: 10, status: "draft", recruitment_id: 7, recruitment_event_id: 70, updated_at: "2026-10-19T08:00:00.000Z", payload: { title: "Exam 2026", data: CANONICAL, mergeContext: { recruitment: { id: 7 } } } },
    { id: 11, status: "draft", recruitment_id: 7, payload: { title: "Exam 2026 — Admit Card", data: ADMIT } },
    { id: 12, status: "draft", recruitment_id: 8, payload: { title: "Other", data: ADMIT } },
    { id: 13, status: "draft", recruitment_id: null, payload: { title: "Unbound", data: CANONICAL } },
    { id: 14, status: "published", recruitment_id: 7, payload: { title: "Old", data: CANONICAL } },
    { id: 15, status: "draft", recruitment_id: 7, recruitment_event_id: null, payload: { title: "Recruitment-level", data: CANONICAL } }
  ];
  // Stage events of recruitment 7 (a draft template stage never creates one).
  const EVENTS = {
    70: { id: 70, recruitment_id: 7, event_type: "admit_card", status: "pending" },
    71: { id: 71, recruitment_id: 7, event_type: "answer_key", status: "pending" },
    72: { id: 72, recruitment_id: 7, event_type: "result", status: "pending" },
    73: { id: 73, recruitment_id: 7, event_type: "admit_card", status: "superseded" }
  };
  const lockRecruitmentEvent = async (_conn, id) => (EVENTS[id] ? { ...EVENTS[id] } : null);
  const createDraftTemplateService = (deps) => createService({ lockRecruitmentEvent, ...deps });

  test("merges the admit-card draft into the same draft and recruitment; old facts and the table stay", async () => {
    const drafts = fakeDrafts(rows());
    const repo = fakeRepo();
    const svc = createDraftTemplateService({ repo, generatorDraftService: drafts, now: NOW });
    const out = await svc.stageUpdate({ draftId: 10, stage: "ADMIT_CARD", sourceDraftId: 11 }, USER);
    expect(out).toMatchObject({ draftId: 10, recruitmentId: 7, publishBlocked: false });
    expect(drafts.writes).toHaveLength(1);
    expect(drafts.writes[0].id).toBe(10);
    const text = out.text;
    expect(text).toContain("Online Apply Last Date : 30.11.2026");
    expect(text).toContain("Admit Card Date : 05.01.2027");
    expect(text).not.toMatch(/Admit Card Date :\s*$/m);
    expect(text).toContain("Clerk,10,5,15");
    expect(text).toContain("Download Admit Card=https://example.gov.in/admit");
    expect(text).toContain("Apply Online=https://example.gov.in/apply");
    expect(text).toContain("Exam Shift / Time : 10:00 AM");
    expect(drafts.byId.get(10).recruitment_id).toBe(7);
    expect(drafts.writes[0].serverOwnedMeta.draftTemplateStageUpdates).toEqual([expect.objectContaining({ stage: "ADMIT_CARD", sourceDraftId: 11, merged: true })]);
    expect(drafts.writes[0].payload.draftTemplate).toMatchObject({ ref: "builtin:ADMIT_CARD", stage: "ADMIT_CARD", mode: "stage" });
    expect(repo.audit.find((a) => a.action === "draft.stage_update")).toMatchObject({ draftId: 10 });
  });

  test("empty layout sections survive the merge and the stage section lands next to Important Dates", async () => {
    const withEmpty = `[Section: Information]\n\n${CANONICAL}\n[Section: Eligibility]\n\n[Section: Important Links]\nOfficial Website|Click Here=https://example.gov.in/`;
    const drafts = fakeDrafts([{ ...rows()[0], payload: { title: "Exam 2026", data: withEmpty.replace(/\[Section: Important Links\]\nApply Online=https:\/\/example\.gov\.in\/apply\n/, "") } }, rows()[1]]);
    const svc = createDraftTemplateService({ repo: fakeRepo(), generatorDraftService: drafts, now: NOW });
    const out = await svc.stageUpdate({ draftId: 10, stage: "ADMIT_CARD", sourceDraftId: 11 }, USER);
    const order = dt.parseDraftSections(out.text).sections.map((s) => s.title);
    expect(order[0]).toBe("Information");
    expect(order).toContain("Eligibility");
    expect(order.indexOf("Admit Card Details")).toBe(order.indexOf("Important Dates") + 1);
    expect(out.report.missingLinks.flatMap((m) => m.labels)).not.toContain("Official Website");
    expect(out.report.addedRows.flatMap((r) => r.labels)).not.toContain("Admit Card Date");
  });

  test("answer key after admit card (its own stage event): both dates stay", async () => {
    const drafts = fakeDrafts(rows());
    const svc = createDraftTemplateService({ repo: fakeRepo(), generatorDraftService: drafts, now: NOW });
    await svc.stageUpdate({ draftId: 10, stage: "ADMIT_CARD", sourceDraftId: 11 }, USER);
    // The Answer Key is the next update of the recruitment: a draft bound to the answer_key event.
    drafts.byId.get(10).recruitment_event_id = 71;
    const ak = await svc.stageUpdate({ draftId: 10, stage: "ANSWER_KEY", updateText: "[Section: Important Dates]\nAnswer Key Date : 01.02.2027" }, USER);
    expect(ak.text).toContain("Admit Card Date : 05.01.2027");
    expect(ak.text).toContain("Answer Key Date : 01.02.2027");
    expect(ak.publishBlocked).toBe(false);
  });

  test("a disagreeing admit-card date keeps both rows and blocks publish", async () => {
    const drafts = fakeDrafts(rows());
    const svc = createDraftTemplateService({ repo: fakeRepo(), generatorDraftService: drafts, now: NOW });
    await svc.stageUpdate({ draftId: 10, stage: "ADMIT_CARD", sourceDraftId: 11 }, USER);
    const clash = await svc.stageUpdate({ draftId: 10, stage: "ADMIT_CARD", updateText: "[Section: Important Dates]\nAdmit Card Release Date : 07.01.2027" }, USER);
    expect(clash.text).toContain("Admit Card Date : 05.01.2027");
    expect(clash.text).toContain("Admit Card Release Date : 07.01.2027");
    expect(clash.publishBlocked).toBe(true);
    expect(clash.conflicts[0]).toMatchObject({ fact: "admit_card_release_date" });
    expect(dt.evaluateStageMergeGate(drafts.byId.get(10)).allowed).toBe(false);
  });

  test("the editor text can be the base (unsaved edits are kept, not discarded)", async () => {
    const drafts = fakeDrafts(rows());
    drafts.byId.get(10).recruitment_event_id = 72;
    const svc = createDraftTemplateService({ repo: fakeRepo(), generatorDraftService: drafts, now: NOW });
    const out = await svc.stageUpdate({ draftId: 10, stage: "RESULT", baseText: `${CANONICAL}\n[Section: Helpline]\nPhone : 011-000` }, USER);
    expect(out.text).toContain("Phone : 011-000");
    expect(out.text).toContain("[Section: Result Details]");
    expect(out.text).toContain("Result Date :");
  });

  test.each([
    [{ draftId: 13, stage: "ADMIT_CARD", sourceDraftId: 11 }, 409, "STAGE_UPDATE_NEEDS_RECRUITMENT"],
    [{ draftId: 10, stage: "ADMIT_CARD", sourceDraftId: 12 }, 409, "SOURCE_DRAFT_OTHER_RECRUITMENT"],
    [{ draftId: 14, stage: "ADMIT_CARD", sourceDraftId: 11 }, 409, "DRAFT_NOT_OPEN"],
    [{ draftId: 10, stage: "NEW_VACANCY", updateText: "x" }, 400, "NOT_A_STAGE_UPDATE"],
    [{ draftId: 10, stage: "ADMIT_CARD", expectedUpdatedAt: "2026-10-01T00:00:00.000Z" }, 409, "STALE_DRAFT"],
    // A template stage is layout only: no bound stage event, or another stage's event, is refused.
    [{ draftId: 15, stage: "ADMIT_CARD", sourceDraftId: 11 }, 409, "STAGE_UPDATE_NEEDS_EVENT"],
    [{ draftId: 10, stage: "RESULT", updateText: "[Section: Important Dates]\nResult Date : 01.03.2027" }, 409, "STAGE_UPDATE_EVENT_MISMATCH"]
  ])("refuses %p", async (body, statusCode, code) => {
    const drafts = fakeDrafts(rows());
    const svc = createDraftTemplateService({ repo: fakeRepo(), generatorDraftService: drafts, now: NOW });
    await expect(svc.stageUpdate(body, USER)).rejects.toMatchObject({ statusCode, code });
    expect(drafts.writes).toEqual([]);
  });

  test("a superseded stage event refuses the template", async () => {
    const drafts = fakeDrafts(rows());
    drafts.byId.get(10).recruitment_event_id = 73;
    const svc = createDraftTemplateService({ repo: fakeRepo(), generatorDraftService: drafts, now: NOW });
    await expect(svc.stageUpdate({ draftId: 10, stage: "ADMIT_CARD", sourceDraftId: 11 }, USER)).rejects.toMatchObject({ statusCode: 409, code: "STAGE_UPDATE_EVENT_MISMATCH" });
    expect(drafts.writes).toEqual([]);
  });

  test("candidates are the other open drafts of the same recruitment", async () => {
    const svc = createDraftTemplateService({ repo: fakeRepo(), generatorDraftService: fakeDrafts(rows()), now: NOW });
    const c = await svc.stageUpdateCandidates(10);
    expect(c.recruitmentId).toBe(7);
    expect(c.candidates.map((x) => x.id)).toEqual([11, 15]);
  });
});
