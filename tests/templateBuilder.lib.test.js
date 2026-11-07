"use strict";

/**
 * Template Builder — pure library: field registry, definitions, typed validation,
 * publication blocks, template selection, source identity, recruitment matching status,
 * profile suggestions, layout fingerprints, AI boundary, publish gate.
 * No database, no network, no files.
 */

const tb = require("../server/lib/recruitment/templateBuilder");
const {
  MATCH_LEVELS,
  PERSISTENCE_DECISIONS
} = require("../server/lib/recruitment/lifecycleSafety");

const SITES = [{ id: 7, name: "Staff Selection Commission", url: "https://ssc.gov.in/" }];

function rule(key, extra = {}) {
  return {
    key,
    label: key,
    type: "text",
    source: "facts",
    sourceKey: key,
    requirement: "optional",
    requiredGroup: null,
    enabled: true,
    aliases: [],
    hints: "",
    validation: {},
    ...extra
  };
}

function field(key, state, extra = {}) {
  return {
    key,
    label: key,
    type: "text",
    requirement: "optional",
    requiredGroup: null,
    enabled: true,
    state,
    value: state === "missing" ? null : "x",
    page: 1,
    evidence: "x",
    typeErrors: [],
    warnings: [],
    ...extra
  };
}

describe("universal field registry", () => {
  test("covers the universal base schema with typed fields", () => {
    const keys = Object.keys(tb.FIELD_REGISTRY);
    for (const k of [
      "organization",
      "recruitment_title",
      "post_name",
      "advertisement_no",
      "recruitment_year",
      "notification_url",
      "apply_online_url",
      "official_source_url",
      "vacancy_count",
      "posts",
      "category_vacancy",
      "vacancy_tables",
      "notification_date",
      "application_start_date",
      "application_last_date",
      "fee_payment_last_date",
      "correction_window",
      "exam_date",
      "release_date",
      "result_date",
      "final_result_date",
      "educational_qualification",
      "age_minimum",
      "age_maximum",
      "age_as_on_date",
      "age_relaxation",
      "eligibility",
      "category_fee",
      "fee_payment_mode",
      "document_type",
      "official_notice_url",
      "admit_card_url",
      "answer_key_url",
      "result_url"
    ]) {
      expect(keys).toContain(k);
    }
    expect(tb.FIELD_REGISTRY.application_last_date.type).toBe("date");
    expect(tb.FIELD_REGISTRY.vacancy_count.type).toBe("number");
    expect(tb.FIELD_REGISTRY.category_vacancy.type).toBe("list");
    expect(tb.FIELD_REGISTRY.vacancy_tables.type).toBe("table");
    expect(tb.FIELD_REGISTRY.organization.source).toBe("identity");
  });

  test("required fields vary by document type", () => {
    const req = (family) =>
      tb
        .defaultFieldsForFamily(family)
        .filter((f) => f.requirement === "required")
        .map((f) => f.key);
    expect(req("NEW_RECRUITMENT")).toEqual(
      expect.arrayContaining([
        "application_last_date",
        "educational_qualification",
        "vacancy_count"
      ])
    );
    expect(req("ADMIT_CARD")).not.toContain("application_last_date");
    expect(req("ADMIT_CARD")).toEqual(
      expect.arrayContaining(["admit_card_url", "release_date", "exam_date"])
    );
    const admit = tb.defaultFieldsForFamily("ADMIT_CARD");
    expect(admit.find((f) => f.key === "admit_card_url").requiredGroup).toBe("stage");
    expect(req("RESULT")).toEqual(expect.arrayContaining(["result_url", "result_date"]));
  });

  test("every built-in universal template validates", () => {
    for (const fam of tb.DOCUMENT_FAMILIES) {
      const t = tb.systemTemplateFor(fam.key);
      expect(t).toBeTruthy();
      expect(tb.validateDefinition(t.version.definition).ok).toBe(true);
      expect(t.scope).toBe("universal");
    }
  });
});

describe("template definitions", () => {
  const base = () => ({
    fields: [rule("application_last_date", { type: "date", requirement: "required" })]
  });

  test("rejects duplicate keys, unsafe regex and alias-less custom fields", () => {
    const dup = tb.validateDefinition({ fields: [rule("exam_date"), rule("exam_date")] });
    expect(dup.ok).toBe(false);
    const unsafe = tb.validateDefinition({
      fields: [rule("exam_date", { validation: { pattern: "(a+)+$" } })]
    });
    expect(unsafe.ok).toBe(false);
    expect(JSON.stringify(unsafe.errors)).toMatch(/pattern_may_backtrack/);
    const custom = tb.validateDefinition({ fields: [rule("force_wise_split")] });
    expect(custom.ok).toBe(false);
    const customOk = tb.validateDefinition({
      fields: [rule("force_wise_split", { aliases: ["Force-wise vacancy"] })]
    });
    expect(customOk.ok).toBe(true);
  });

  test("hash is stable and diff reports changes", () => {
    const a = tb.validateDefinition(base()).value;
    const b = tb.validateDefinition({
      fields: [
        rule("application_last_date", { type: "date", requirement: "optional" }),
        rule("exam_date", { type: "date" })
      ]
    }).value;
    expect(tb.definitionHash(a)).toBe(tb.definitionHash(JSON.parse(JSON.stringify(a))));
    const d = tb.diffDefinitions(a, b);
    expect(d.added).toEqual(["exam_date"]);
    expect(d.changed[0].key).toBe("application_last_date");
    expect(d.changed[0].changes.map((c) => c.prop)).toContain("requirement");
  });

  test("active scope key separates universal and per-host profiles", () => {
    expect(
      tb.activeScopeKey({ scope: "universal", documentFamily: "RESULT", sourceHost: "x.gov.in" })
    ).toBe("universal|RESULT|*");
    expect(
      tb.activeScopeKey({
        scope: "source_profile",
        documentFamily: "RESULT",
        sourceHost: "SSC.gov.in"
      })
    ).toBe("source_profile|RESULT|ssc.gov.in");
  });
});

describe("typed value validation", () => {
  test.each([
    ["date", "30.11.2026", true],
    ["date", "31.02.2026", false],
    ["date", "soon", false],
    ["date_range", "05.12.2026 to 06.12.2026", true],
    ["date_range", "06.12.2026 to 05.12.2026", false],
    ["number", "१२३४", true],
    ["number", "-5", false],
    ["number", "many", false],
    ["age", "27", true],
    ["age", "300", false],
    ["year", "2026", true],
    ["year", "26", false],
    ["money", "Rs. 100/-", true],
    ["money", "Exempted", true],
    ["money", "see notice", false],
    ["url", "https://ssc.gov.in/login", true],
    ["url", "javascript:alert(1)", false],
    ["url", "https://user:pw@ssc.gov.in/", false],
    ["identifier", "SYN-CHSL-01/2026", true],
    ["identifier", "2026", false],
    ["identifier", "Tier-I", false]
  ])("%s %p → %p", (type, value, ok) => {
    expect(tb.validateValue(type, value).ok).toBe(ok);
  });

  test("min / max / allowedHosts / pattern rules", () => {
    expect(tb.validateValue("number", "50", { max: 10 }).errors).toContain("above_max");
    expect(
      tb.validateValue("url", "https://evil.example/x", { allowedHosts: ["ssc.gov.in"] }).errors
    ).toContain("host_not_allowed");
    expect(
      tb.validateValue("url", "https://www.ssc.gov.in/x", { allowedHosts: ["ssc.gov.in"] }).ok
    ).toBe(true);
    expect(tb.validateValue("text", "ABC", { pattern: "^\\d+$" }).errors).toContain(
      "pattern_mismatch"
    );
  });

  test("exception policy needs an allowed reason and a note", () => {
    expect(
      tb.validateException({
        reason: "not_stated_in_notice",
        note: "Notice has no fee section at all"
      }).ok
    ).toBe(true);
    expect(
      tb.validateException({ reason: "hide_warning", note: "Notice has no fee section at all" }).ok
    ).toBe(false);
    expect(tb.validateException({ reason: "not_stated_in_notice", note: "short" }).ok).toBe(false);
  });
});

describe("label-driven value parsing", () => {
  test("identifiers stop before an unclosed bracket; dates, money and URLs are typed", () => {
    expect(tb.parseTyped("identifier", "HQ-IT018/4/2024-IT (Comp. No.:10517) dated")).toBe(
      "HQ-IT018/4/2024-IT"
    );
    expect(tb.parseTyped("identifier", "SYN-CHSL-01/2026")).toBe("SYN-CHSL-01/2026");
    expect(tb.parseTyped("date", "on or before 30.11.2026 (23:00)")).toBe("30.11.2026");
    expect(tb.parseTyped("money", "Rs. 100/- (Rupees One Hundred)")).toBe("Rs. 100/-");
    expect(tb.parseTyped("money", "Exempted")).toBe("Exempted");
    expect(tb.parseTyped("url", "visit https://ssc.gov.in/login.")).toBe(
      "https://ssc.gov.in/login"
    );
    expect(tb.parseTyped("number", "कुल पद : १५००")).toBe("1500");
  });
});

describe("required-field publication blocks", () => {
  const rules = [
    rule("application_last_date", { requirement: "required" }),
    rule("application_fee", { requirement: "required", requiredGroup: "fee" }),
    rule("category_fee", { requirement: "required", requiredGroup: "fee" }),
    rule("salary")
  ];

  test("missing required blocks; optional missing does not", () => {
    const fields = [
      field("application_last_date", "missing", { requirement: "required" }),
      field("application_fee", "verified", { requirement: "required", requiredGroup: "fee" }),
      field("category_fee", "missing", { requirement: "required", requiredGroup: "fee" }),
      field("salary", "missing")
    ];
    const s = tb.summarizeFields(fields, rules);
    expect(s.missingRequired.map((g) => g.group)).toEqual(["application_last_date"]);
    const blocks = tb.publicationBlocks({ summary: s, rules });
    expect(blocks.map((b) => b.code)).toEqual(["REQUIRED_FIELD_UNRESOLVED"]);
    expect(blocks[0].field).toBe("application_last_date");
  });

  test("an extracted value is not resolved until a person verifies it", () => {
    const fields = [
      field("application_last_date", "extracted", { requirement: "required" }),
      field("application_fee", "extracted", { requirement: "required", requiredGroup: "fee" }),
      field("category_fee", "missing", { requirement: "required", requiredGroup: "fee" })
    ];
    const s = tb.summarizeFields(fields, rules);
    expect(s.missingRequired).toEqual([]);
    expect(s.unresolvedRequired.map((g) => g.group)).toEqual(["application_last_date", "fee"]);
  });

  test("verified, manually corrected and exception resolve; hiding does not", () => {
    const fields = [
      field("application_last_date", "exception", { requirement: "required", value: null }),
      field("application_fee", "manually_corrected", {
        requirement: "required",
        requiredGroup: "fee"
      }),
      field("category_fee", "missing", { requirement: "required", requiredGroup: "fee" })
    ];
    expect(tb.publicationBlocks({ summary: tb.summarizeFields(fields, rules), rules })).toEqual([]);
    const hidden = [
      field("application_last_date", "missing", {
        requirement: "required",
        hidden: true,
        warningsHidden: true
      })
    ];
    expect(
      tb.publicationBlocks({ summary: tb.summarizeFields(hidden, rules), rules }).length
    ).toBeGreaterThan(0);
  });

  test("optional conflicts / type errors are warnings, not blocks", () => {
    const fields = [
      field("application_last_date", "verified", { requirement: "required" }),
      field("application_fee", "verified", { requirement: "required", requiredGroup: "fee" }),
      field("salary", "conflicting")
    ];
    const s = tb.summarizeFields(fields, rules);
    expect(tb.publicationBlocks({ summary: s, rules })).toEqual([]);
    expect(tb.publicationWarnings(s, rules).map((w) => w.code)).toContain(
      "OPTIONAL_FIELD_CONFLICT"
    );
  });
});

describe("source identity and template selection", () => {
  test("a typed URL is not trusted unless it is a configured source", () => {
    expect(
      tb.resolveSourceIdentity({
        sourceUrl: "https://ssc.gov.in/notice.pdf",
        monitoredSites: SITES
      })
    ).toMatchObject({ authorized: true, monitoredSiteId: 7, host: "ssc.gov.in" });
    expect(
      tb.resolveSourceIdentity({
        sourceUrl: "https://ssc.gov.in.evil.example/x.pdf",
        monitoredSites: SITES
      }).authorized
    ).toBe(false);
    expect(
      tb.resolveSourceIdentity({ sourceUrl: "https://upsc.gov.in/x.pdf", monitoredSites: SITES })
    ).toMatchObject({ authorized: false, reason: "not_a_configured_official_source" });
    expect(
      tb.resolveSourceIdentity({ sourceUrl: "file:///etc/passwd", monitoredSites: SITES }).reason
    ).toBe("source_url_invalid");
    expect(tb.resolveSourceIdentity({ sourceUrl: null, monitoredSites: SITES }).reason).toBe(
      "source_url_missing"
    );
  });

  const profile = {
    id: 5,
    ref: "db:5",
    name: "SSC profile",
    scope: "source_profile",
    documentFamily: "NEW_RECRUITMENT",
    sourceHost: "ssc.gov.in",
    status: "active",
    version: { id: 9, definition: {} }
  };
  const universal = {
    id: 6,
    ref: "db:6",
    name: "My universal",
    scope: "universal",
    documentFamily: "NEW_RECRUITMENT",
    status: "active",
    version: { id: 10, definition: {} }
  };
  const authorized = { host: "ssc.gov.in", authorized: true };
  const unauthorized = { host: "ssc.gov.in", authorized: false };

  test("source profile → active universal → built-in fallback", () => {
    expect(
      tb.selectTemplate({
        documentType: "NEW_RECRUITMENT",
        source: authorized,
        activeTemplates: [profile, universal]
      })
    ).toMatchObject({ ok: true, level: "source_profile" });
    expect(
      tb.selectTemplate({
        documentType: "NEW_RECRUITMENT",
        source: authorized,
        activeTemplates: [universal]
      })
    ).toMatchObject({ ok: true, level: "universal" });
    const builtIn = tb.selectTemplate({
      documentType: "NEW_RECRUITMENT",
      source: authorized,
      activeTemplates: []
    });
    expect(builtIn).toMatchObject({ ok: true, level: "built_in" });
    expect(builtIn.template.ref).toBe("system:NEW_RECRUITMENT");
    expect(
      tb.selectTemplate({ documentType: "SCORECARD", source: authorized, activeTemplates: [] })
        .template.ref
    ).toBe("system:RESULT");
  });

  test("a profile is never used for an unauthorized source", () => {
    const r = tb.selectTemplate({
      documentType: "NEW_RECRUITMENT",
      source: unauthorized,
      activeTemplates: [profile]
    });
    expect(r.level).toBe("built_in");
    expect(r.reason).toBe("source_profile_skipped_unauthorized_source");
  });

  test("ambiguous active templates and unknown documents are configuration errors", () => {
    const amb = tb.selectTemplate({
      documentType: "NEW_RECRUITMENT",
      source: authorized,
      activeTemplates: [universal, { ...universal, id: 8, ref: "db:8" }]
    });
    expect(amb.ok).toBe(false);
    expect(amb.configurationError).toMatch(/More than one active universal/);
    const unknown = tb.selectTemplate({
      documentType: "UNKNOWN",
      source: authorized,
      activeTemplates: []
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.configurationError).toMatch(/No template applies/);
  });
});

describe("recruitment matching status", () => {
  const analysis = (matchLevel, decision, candidates = [], selectedRecruitmentId = null) => ({
    matching: {
      matchLevel,
      selectedRecruitmentId,
      candidates,
      identityNotice: { advertisement_no: "A-1/2026" }
    },
    persistence: { decision, reason: "x" }
  });
  const cand = (id, level) => ({
    kind: "recruitment",
    id,
    recruitmentId: id,
    title: `R${id}`,
    level,
    score: 5,
    matchedSignals: ["advertisement_no"],
    conflictingSignals: []
  });

  test("stage update with a HIGH ATTACH match is only proposed: unlinked, publication blocked", () => {
    const m = tb.deriveMatchStatus({
      family: "ADMIT_CARD",
      analysis: analysis(MATCH_LEVELS.HIGH, PERSISTENCE_DECISIONS.ATTACH, [cand(4, "HIGH")], 4)
    });
    expect(m).toMatchObject({ status: "proposed_match", recruitmentId: null, proposedRecruitmentId: 4, blocksPublication: true });
    expect(m.candidates.map((c) => c.recruitmentId)).toEqual([4]);
  });

  test("a person's selection of the proposed recruitment unblocks it", () => {
    const m = tb.deriveMatchStatus({
      family: "ADMIT_CARD",
      analysis: analysis(MATCH_LEVELS.HIGH, PERSISTENCE_DECISIONS.ATTACH, [cand(4, "HIGH")], 4),
      resolution: { action: "select", recruitmentId: 4, by: "editor" }
    });
    expect(m).toMatchObject({ status: "resolved_by_human", recruitmentId: 4, blocksPublication: false });
  });

  test("ambiguous stage update stays unlinked, keeps candidates, blocks publication", () => {
    const m = tb.deriveMatchStatus({
      family: "ADMIT_CARD",
      analysis: analysis(MATCH_LEVELS.AMBIGUOUS, PERSISTENCE_DECISIONS.NEEDS_MATCHING, [
        cand(4, "MEDIUM"),
        cand(5, "MEDIUM")
      ])
    });
    expect(m.status).toBe("unresolved");
    expect(m.recruitmentId).toBeNull();
    expect(m.candidates).toHaveLength(2);
    expect(m.blocksPublication).toBe(true);
  });

  test("a HIGH match the safety policy does not ATTACH is still unresolved", () => {
    const m = tb.deriveMatchStatus({
      family: "RESULT",
      analysis: analysis(
        MATCH_LEVELS.HIGH,
        PERSISTENCE_DECISIONS.NEEDS_MATCHING,
        [cand(4, "HIGH")],
        4
      )
    });
    expect(m.status).toBe("unresolved");
    expect(m.recruitmentId).toBeNull();
  });

  test("no match for a stage update never creates a recruitment", () => {
    const m = tb.deriveMatchStatus({
      family: "RESULT",
      analysis: analysis(MATCH_LEVELS.NO_MATCH, PERSISTENCE_DECISIONS.UNBOUND)
    });
    expect(m).toMatchObject({ status: "no_match", recruitmentId: null, blocksPublication: true });
    expect(m.message).toMatch(/no recruitment is created/);
  });

  test("new recruitment: no match is fine; an existing HIGH match is a possible duplicate", () => {
    expect(
      tb.deriveMatchStatus({
        family: "NEW_RECRUITMENT",
        analysis: analysis(MATCH_LEVELS.NO_MATCH, PERSISTENCE_DECISIONS.CREATE_ELIGIBLE)
      })
    ).toMatchObject({ status: "new_recruitment", blocksPublication: false });
    expect(
      tb.deriveMatchStatus({
        family: "NEW_RECRUITMENT",
        analysis: analysis(MATCH_LEVELS.HIGH, PERSISTENCE_DECISIONS.ATTACH, [cand(4, "HIGH")], 4)
      })
    ).toMatchObject({ status: "possible_existing_recruitment", blocksPublication: true });
  });

  test("a human selection resolves the association", () => {
    const m = tb.deriveMatchStatus({
      family: "ADMIT_CARD",
      analysis: analysis(MATCH_LEVELS.AMBIGUOUS, PERSISTENCE_DECISIONS.NEEDS_MATCHING),
      resolution: { action: "select", recruitmentId: 5, by: "admin" }
    });
    expect(m).toMatchObject({
      status: "resolved_by_human",
      recruitmentId: 5,
      blocksPublication: false
    });
  });
});

describe("source-profile suggestions and layout fingerprints", () => {
  const pagesA = [
    {
      page_number: 1,
      text: "Date of publication : 01.11.2026\nLast date for receipt : 30.11.2026\nFee : Rs. 100",
      headings: ["NOTICE"],
      tables: []
    }
  ];
  const pagesB = [
    {
      page_number: 1,
      text: "Date of publication : 05.03.2027\nLast date for receipt : 31.03.2027\nFee : Rs. 200",
      headings: ["NOTICE"],
      tables: []
    }
  ];

  test("same structure with different values shares a fingerprint", () => {
    expect(tb.computeLayoutFingerprint({ pages: pagesA }).fingerprint).toBe(
      tb.computeLayoutFingerprint({ pages: pagesB }).fingerprint
    );
    const other = tb.computeLayoutFingerprint({
      pages: [
        { page_number: 1, text: "Completely : different\nLayout : here", headings: [], tables: [] }
      ]
    });
    expect(other.fingerprint).not.toBe(tb.computeLayoutFingerprint({ pages: pagesA }).fingerprint);
  });

  const fp = tb.computeLayoutFingerprint({ pages: pagesA });
  const current = {
    runId: 3,
    fingerprint: fp.fingerprint,
    features: fp.features,
    missingRequired: ["fee"],
    corrections: {},
    mappingHints: {}
  };
  const source = { host: "ssc.gov.in", authorized: true };

  test("no suggestion for one PDF, an unauthorized source, or a clean universal result", () => {
    expect(
      tb.evaluateProfileSuggestion({
        source,
        family: "NEW_RECRUITMENT",
        level: "built_in",
        current,
        priorRuns: []
      })
    ).toMatchObject({ suggest: false, reason: "layout_not_recurring" });
    expect(
      tb.evaluateProfileSuggestion({
        source: { ...source, authorized: false },
        family: "NEW_RECRUITMENT",
        level: "built_in",
        current,
        priorRuns: [{ id: 1, ...current }]
      }).suggest
    ).toBe(false);
    const clean = { ...current, missingRequired: [] };
    expect(
      tb.evaluateProfileSuggestion({
        source,
        family: "NEW_RECRUITMENT",
        level: "built_in",
        current: clean,
        priorRuns: [{ id: 1, ...clean }]
      })
    ).toMatchObject({ suggest: false, reason: "universal_template_sufficient" });
  });

  test("recurring layout with recurring gaps / corrections is suggested with evidence", () => {
    const prior = {
      id: 1,
      fingerprint: fp.fingerprint,
      features: fp.features,
      missingRequired: ["fee"],
      corrections: {
        application_fee: {
          action: "set",
          value: "Rs. 100",
          evidence: "Examination charges : Rs. 100"
        }
      },
      mappingHints: { exam_date: ["Date of CBT"] }
    };
    const s = tb.evaluateProfileSuggestion({
      source,
      family: "NEW_RECRUITMENT",
      level: "universal",
      current,
      priorRuns: [prior]
    });
    expect(s.suggest).toBe(true);
    expect(s.evidence.recurrence).toBe(2);
    expect(s.evidence.recurringMissingRequired).toEqual(["fee"]);
    expect(s.evidence.suggestedAliases.application_fee).toEqual(["Examination charges"]);
    expect(s.evidence.suggestedAliases.exam_date).toEqual(["Date of CBT"]);
    expect(
      tb.evaluateProfileSuggestion({
        source,
        family: "NEW_RECRUITMENT",
        level: "source_profile",
        current,
        priorRuns: [prior]
      }).suggest
    ).toBe(false);
  });
});

describe("AI boundary (no provider installed)", () => {
  test("default: deterministic only, nothing resolved or called", () => {
    const resolve = jest.fn();
    const out = tb.templateBuilderAi({ env: {}, resolve });
    expect(out.status).toMatchObject({
      available: false,
      optedIn: false,
      mode: "deterministic_only",
      paidLocked: true
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(out.provider.kind).toBe("none");
  });

  test("opted in without a local provider stays unavailable; a paid provider id is refused", async () => {
    const fetchSpy = jest.fn();
    const none = tb.templateBuilderAi({ env: { TEMPLATE_BUILDER_AI_ASSIST: "true" } });
    expect(none.status).toMatchObject({ available: false, reason: "no_local_provider_configured" });
    const paid = tb.templateBuilderAi({
      env: {
        TEMPLATE_BUILDER_AI_ASSIST: "true",
        LOCAL_AI_PROVIDER: "openai",
        LOCAL_AI_MODEL: "gpt-4o"
      }
    });
    expect(paid.status).toMatchObject({ available: false, reason: "paid_provider_forbidden" });
    const remote = tb.templateBuilderAi({
      env: {
        TEMPLATE_BUILDER_AI_ASSIST: "true",
        LOCAL_AI_PROVIDER: "openai_compatible",
        LOCAL_AI_MODEL: "m",
        LOCAL_AI_BASE_URL: "https://api.openai.com"
      }
    });
    expect(remote.status).toMatchObject({ available: false, reason: "paid_provider_forbidden" });
    const r = await none.provider.structuredJson({ name: "x" });
    expect(r).toMatchObject({ ok: false, skipped: "local_ai_unavailable" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("publish gate for Template Builder drafts", () => {
  const rules = [
    {
      key: "application_last_date",
      label: "Last date",
      requirement: "required",
      requiredGroup: null,
      enabled: true
    }
  ];
  const te = (fieldState, extra = {}) => ({
    rules,
    fields: [
      {
        key: "application_last_date",
        label: "Last date",
        type: "date",
        requirement: "required",
        requiredGroup: null,
        enabled: true,
        state: fieldState,
        value: "30.11.2026",
        page: 1,
        evidence: "x",
        typeErrors: [],
        correction:
          fieldState === "verified"
            ? { action: "verify", by: "reviewer", at: "2026-10-18T05:00:00.000Z" }
            : null
      }
    ],
    classification: { family: "NEW_RECRUITMENT" },
    matching: { status: "new_recruitment", blocksPublication: false },
    extraction: { reliable: true },
    ...extra
  });

  test("drafts without template state are not affected", () => {
    expect(tb.evaluateTemplateDraftPublishGate({ payload: { title: "x" } })).toMatchObject({
      applies: false,
      allowed: true
    });
  });

  test("unverified required field blocks; verification unblocks", () => {
    expect(
      tb.evaluateTemplateDraftPublishGate({ payload: { templateExtraction: te("extracted") } })
        .allowed
    ).toBe(false);
    expect(
      tb.evaluateTemplateDraftPublishGate({ payload: { templateExtraction: te("verified") } })
    ).toMatchObject({ applies: true, allowed: true });
  });

  test("stage update blocks until the draft is bound to a recruitment", () => {
    const stage = te("verified", {
      classification: { family: "ADMIT_CARD" },
      matching: { status: "unresolved", blocksPublication: true, message: "uncertain" }
    });
    const blocked = tb.evaluateTemplateDraftPublishGate({
      payload: { templateExtraction: stage },
      recruitment_id: null
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.blocks.map((b) => b.code)).toContain("RECRUITMENT_MATCH_UNRESOLVED");
    expect(
      tb.evaluateTemplateDraftPublishGate({
        payload: { templateExtraction: stage },
        recruitment_id: 12
      }).allowed
    ).toBe(true);
  });

  test("possible existing recruitment blocks a new-recruitment draft until decided", () => {
    const dup = te("verified", {
      matching: { status: "possible_existing_recruitment", blocksPublication: true }
    });
    expect(
      tb.evaluateTemplateDraftPublishGate({ payload: { templateExtraction: dup } }).allowed
    ).toBe(false);
    expect(
      tb.evaluateTemplateDraftPublishGate({
        payload: { templateExtraction: { ...dup, matching: { status: "confirmed_new_by_human" } } }
      }).allowed
    ).toBe(true);
  });

  test("unreliable extraction needs an acknowledgement on top of resolved fields", () => {
    const bad = te("verified", { extraction: { reliable: false, reasons: ["no_text"] } });
    expect(
      tb
        .evaluateTemplateDraftPublishGate({ payload: { templateExtraction: bad } })
        .blocks.map((b) => b.code)
    ).toContain("EXTRACTION_UNRELIABLE");
    expect(
      tb.evaluateTemplateDraftPublishGate({
        payload: {
          templateExtraction: {
            ...bad,
            extractionAcknowledgement: { by: "admin", note: "checked every value" }
          }
        }
      }).allowed
    ).toBe(true);
  });

  test("unconfirmed duplicate notice blocks", () => {
    const d = te("verified", { duplicate: { isDuplicate: true, draftId: 3 } });
    expect(
      tb
        .evaluateTemplateDraftPublishGate({ payload: { templateExtraction: d } })
        .blocks.map((b) => b.code)
    ).toContain("DUPLICATE_NOTICE");
    expect(
      tb.evaluateTemplateDraftPublishGate({
        payload: {
          templateExtraction: { ...d, duplicate: { ...d.duplicate, confirmedBy: "admin" } }
        }
      }).allowed
    ).toBe(true);
  });

  test("missing field states fail closed", () => {
    expect(
      tb.evaluateTemplateDraftPublishGate({
        payload: { templateExtraction: { rules: [], fields: [] } }
      })
    ).toMatchObject({ applies: true, allowed: false });
  });
});
