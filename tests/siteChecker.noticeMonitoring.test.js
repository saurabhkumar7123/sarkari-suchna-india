"use strict";

const fs = require("fs");
const path = require("path");
const {
  buildSignature,
  buildSignatureSet,
  fingerprintHash,
  normalizeStoredBaseline,
  itemMatchesBaseline,
  extractLatestItems,
  resolveNoticeMonitoring,
  applyNoticeFilter,
  evaluateNoticeChange,
  SIGSET_PREFIX
} = require("../server/services/updates/siteChecker");

const FIXTURE_HTML = fs.readFileSync(
  path.join(__dirname, "fixtures/monitoring/uppsc-home-marquee-2026-09-27.html"),
  "utf8"
);

const UPPSC_SITE = Object.freeze({
  id: 23,
  name: "UPPSC notice marquee",
  url: "https://uppsc.up.nic.in/",
  selector: "marquee a",
  purpose: "admit_card"
});

const UPPSC_OVERRIDES = { sources: { 23: { noticeMonitoring: { baselineMode: "multi" } } } };

const AUG27_BASELINE =
  "sig:083bcabb4f5c6bf5f2125a42b51fe2f826c270a0:notice regarding admit card of advt. no. a-9/e-1/2025, research assistant (engi.. https://uppsc.up.nic.in/open_pdf_db.aspx?i4pnq0tbagnm8dhr1vionohgfzbkchy6";

function monitoring() {
  return resolveNoticeMonitoring(UPPSC_SITE, { overrides: UPPSC_OVERRIDES });
}

function extractAll(html = FIXTURE_HTML) {
  const extracted = extractLatestItems(html, UPPSC_SITE, monitoring());
  expect(extracted.invalid).toBeUndefined();
  return extracted.items;
}

function relevant(items) {
  return applyNoticeFilter(items, monitoring(), 5);
}

function withTopItems(extraLis) {
  return FIXTURE_HTML.replace("<ul>", `<ul>\n${extraLis.join("\n")}`);
}

describe("siteChecker notice monitoring (opt-in multi baseline + purpose filter)", () => {
  test("resolveNoticeMonitoring is null for sources without an override", () => {
    expect(resolveNoticeMonitoring(UPPSC_SITE, { overrides: { sources: {} } })).toBeNull();
    expect(
      resolveNoticeMonitoring(UPPSC_SITE, {
        overrides: { sources: { 23: { noticeMonitoring: { enabled: false } } } }
      })
    ).toBeNull();
  });

  test("admit_card purpose keywords apply only to that purpose", () => {
    expect(monitoring().includeKeywords).toContain("admit card");
    const other = resolveNoticeMonitoring(
      { ...UPPSC_SITE, purpose: "result" },
      { overrides: UPPSC_OVERRIDES }
    );
    expect(other.includeKeywords).toEqual([]);
  });

  test("fixture marquee: only real admit-card notices are relevant", () => {
    const items = extractAll();
    expect(items.length).toBe(17);
    const titles = relevant(items).map((i) => i.title);
    expect(titles).toEqual([
      "NOTICE REGARDING ADMIT CARD FOR ADVT.NO.D-6/E-1/2025, SWASTHYA SHIKSHA ADHIKARI ..",
      "NOTICE REGARDING ADMIT CARD FOR ADVT.NO.D-6/E-1/2025, VETERINARY OFFICER (SCREEN..",
      "NOTICE REGARDING ADMIT CARD OF ADVT. NO. A-7/E-1/2025, ASSISTANT PROFESSOR, GOVT..",
      "NOTICE REGARDING ADMIT CARD OF ADVT. NO. A-7/E-1/2025, ASSISTANT PROFESSOR, GOVT.."
    ]);
  });

  test("permanent portal links (OTR / apply / click-here download) are excluded", () => {
    const filtered = relevant(extractAll());
    for (const item of filtered) {
      expect(item.title).not.toMatch(/^click here|^fill online|one time registration/i);
      expect(item.link).not.toMatch(/otr\.|CandidatePages/i);
      expect(item.link).toMatch(/Open_PDF_DB\.aspx/);
    }
  });

  test("old single Aug-27 baseline: compatible, flags admit-card notices and upgrades to sigset", () => {
    const items = extractAll();
    const result = evaluateNoticeChange(items, AUG27_BASELINE, monitoring());
    expect(result.changed).toBe(true);
    expect(result.shouldNotify).toBe(true);
    expect(result.items).toHaveLength(4);
    expect(result.baselineFingerprint.startsWith(SIGSET_PREFIX)).toBe(true);
    const next = normalizeStoredBaseline(result.baselineFingerprint);
    expect(next.hashes.has(fingerprintHash(AUG27_BASELINE))).toBe(true);
    for (const item of result.items) expect(next.hashes.has(fingerprintHash(item.fingerprint))).toBe(true);
  });

  test("old single baseline still present: only notices above it are new", () => {
    const rel = relevant(extractAll());
    const result = evaluateNoticeChange(extractAll(), rel[1].fingerprint, monitoring());
    expect(result.changed).toBe(true);
    expect(result.items.map((i) => i.link)).toEqual([rel[0].link]);
  });

  test("multiple notices tracked: unchanged marquee is no_change", () => {
    const items = extractAll();
    const baseline = buildSignatureSet(relevant(items).map((i) => fingerprintHash(i.fingerprint)));
    const result = evaluateNoticeChange(items, baseline, monitoring());
    expect(result.changed).toBe(false);
    expect(result.reason).toBe("no_change");
    expect(result.items).toEqual([]);
  });

  test("reordering / removing a tracked notice is not a change", () => {
    const items = extractAll();
    const rel = relevant(items);
    const baseline = buildSignatureSet(rel.map((i) => fingerprintHash(i.fingerprint)));
    const reordered = [items[1], items[0], ...items.slice(2)].filter((i) => i !== rel[2]);
    expect(evaluateNoticeChange(reordered, baseline, monitoring()).changed).toBe(false);
  });

  test("new admit-card notice is detected alone", () => {
    const rel = relevant(extractAll());
    const baseline = buildSignatureSet(rel.map((i) => fingerprintHash(i.fingerprint)));
    const html = withTopItems([
      '<li><a href="Open_PDF_DB.aspx?NEWADMITCARD0001">NOTICE REGARDING ADMIT CARD OF ADVT. NO. A-11/E-1/2025, LECTURER (TEST)..</a></li>'
    ]);
    const result = evaluateNoticeChange(extractAll(html), baseline, monitoring());
    expect(result.changed).toBe(true);
    expect(result.shouldNotify).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].link).toBe("https://uppsc.up.nic.in/Open_PDF_DB.aspx?NEWADMITCARD0001");
    const next = normalizeStoredBaseline(result.baselineFingerprint);
    expect(next.hashes.has(fingerprintHash(result.items[0].fingerprint))).toBe(true);
    for (const item of rel) expect(next.hashes.has(fingerprintHash(item.fingerprint))).toBe(true);
  });

  test("new result / corrigendum / non-admit-card notices and portal links are ignored", () => {
    const rel = relevant(extractAll());
    const baseline = buildSignatureSet(rel.map((i) => fingerprintHash(i.fingerprint)));
    const html = withTopItems([
      '<li><a href="Open_PDF_DB.aspx?NEWRESULT0001">RESULT OF ADVT. NO. A-3/E-1/2025, STAFF NURSE..</a></li>',
      '<li><a href="Open_PDF_DB.aspx?NEWCORR0001">CORRIGENDUM NOTICE REGARDING ADVT. NO. D-7/E-1/2025, LABOUR..</a></li>',
      '<li><a href="Open_PDF_DB.aspx?NEWINTV0001">NOTICE REGARDING INTERVIEW SCHEDULE OF ADVT. NO. A-2/E-1/2025..</a></li>',
      '<li><a href="CandidatePages/AdmitCard.aspx">CLICK HERE TO DOWNLOAD ADMIT CARD FOR ADVT. NO. A-11/E-1/2025, LECTURER MAINS EXAM.</a></li>',
      '<li><a href="https://otr.pariksha.nic.in/">One Time Registration admit card help</a></li>'
    ]);
    const result = evaluateNoticeChange(extractAll(html), baseline, monitoring());
    expect(result.changed).toBe(false);
    expect(result.reason).toBe("no_change");
  });

  test("no relevant items at all is a no-change, not an invalid check", () => {
    const html = FIXTURE_HTML.replace(/ADMIT CARD/g, "SCHEDULE");
    const result = evaluateNoticeChange(extractAll(html), AUG27_BASELINE, monitoring());
    expect(result.changed).toBe(false);
    expect(result.invalid).toBeUndefined();
    expect(result.reason).toBe("no_relevant_items");
  });

  test("first run with multi mode establishes a sigset baseline", () => {
    const result = evaluateNoticeChange(extractAll(), "", monitoring());
    expect(result.establishBaseline).toBe(true);
    expect(normalizeStoredBaseline(result.baselineFingerprint).hashes.size).toBe(4);
  });

  test("sources without override keep legacy single-fingerprint behavior", () => {
    const legacyItems = extractLatestItems(FIXTURE_HTML, UPPSC_SITE).items;
    expect(legacyItems).toHaveLength(5);
    const top = legacyItems[0];
    const noChange = evaluateNoticeChange(legacyItems, top.fingerprint, null);
    expect(noChange).toEqual(
      expect.objectContaining({ changed: false, reason: "no_change", baselineFingerprint: top.fingerprint })
    );
    const changed = evaluateNoticeChange(legacyItems, AUG27_BASELINE, null);
    expect(changed.changed).toBe(true);
    expect(changed.items).toHaveLength(5);
    expect(changed.baselineFingerprint).toBe(top.fingerprint);
    const established = evaluateNoticeChange(legacyItems, "", null);
    expect(established.baselineFingerprint).toMatch(/^sig:[a-f0-9]{40}:/);
  });

  test("sigset baselines are readable by the single-item matcher", () => {
    const fp = buildSignature("Some Notice https://example.gov.in/a.pdf");
    const baseline = normalizeStoredBaseline(buildSignatureSet([fingerprintHash(fp)]));
    expect(itemMatchesBaseline(fp, baseline)).toBe(true);
    expect(itemMatchesBaseline(buildSignature("Other"), baseline)).toBe(false);
    expect(normalizeStoredBaseline(`${SIGSET_PREFIX}not-a-hash`).hasBaseline).toBe(false);
  });
});
