"use strict";

/**
 * Public SEO serve-time checks.
 * Run: node tests/seoPublicFixes.test.js
 */

const assert = require("assert");
const { applyVacancySeoToHtml, buildVacancyMetaDescription } = require("../server/lib/seo/vacancySeo");
const {
  resolveHiringOrganization,
  isGenuineRecruitmentVacancy,
  classifyVacancyKind
} = require("../server/lib/seo/structuredData");
const { renderTaxonomySSRPage } = require("../server/lib/renderTaxonomySSRPage");
const { bannerOrgName } = require("../server/lib/highlightBanner");

const results = [];

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, detail: err && err.message ? err.message : String(err) });
    console.log(`FAIL  ${name} — ${err && err.message ? err.message : err}`);
  }
}

check("vacancy meta description strips markdown markers", () => {
  const description = buildVacancyMetaDescription({
    title: "SSC CHSL 10+2 Tier-I Admit Card 2026",
    html: "<html></html>",
    text: "Total Posts: 2536\nLast Date: **08 October 2026 At 11:00 PM**",
    facts: {
      organization: "",
      totalPosts: "2536",
      lastDate: "**08 October 2026 At 11:00 PM**",
      qualification: "12th"
    }
  });
  assert(!description.includes("**"), description);
  assert(description.includes("08 October 2026"), description);
});

check("UPTET hiring organization uses UPESSC from page evidence", () => {
  const org = resolveHiringOrganization({
    title: "UPTET Exam 2027 Online Form – Date Extend",
    department: "teaching",
    text: "Uttar Pradesh Education Service Selection Commission (UPESSC), Prayagraj has invited online applications for Uttar Pradesh Teacher Eligibility Test (UP-TET) 2026.",
    html: "<p>Uttar Pradesh Education Service Selection Commission (UPESSC), Prayagraj has invited online applications</p>"
  });
  assert.strictEqual(org, "Uttar Pradesh Education Service Selection Commission");
});

check("MPPSC hiring organization is the commission, not the state name", () => {
  const org = resolveHiringOrganization({
    title: "MPPSC Pre 2027 Online Form",
    department: "",
    text: "Madhya Pradesh Public Service Commission has released MPPSC Pre 2027.",
    html: "<p>Madhya Pradesh Public Service Commission has released MPPSC Pre 2027.</p>"
  });
  assert.strictEqual(org, "Madhya Pradesh Public Service Commission");
});

check("bare state names are rejected as hiring organizations", () => {
  const org = resolveHiringOrganization({
    title: "Sample Form",
    department: "Uttar Pradesh",
    text: "",
    html: ""
  });
  assert.notStrictEqual(org, "Uttar Pradesh");
});

check("admit-card status does not qualify for JobPosting", () => {
  assert.strictEqual(
    classifyVacancyKind({
      title: "RRB NTPC 10+2 UG Exam City Details 2026",
      slug: "rrb-ntpc-inter-level-07-2026",
      status: "admit card",
      html: "<h1>RRB NTPC 10+2 UG Exam City Details 2026</h1>"
    }),
    "admit_card"
  );
  assert.strictEqual(
    isGenuineRecruitmentVacancy({
      title: "RRB NTPC 10+2 UG Exam City Details 2026",
      slug: "rrb-ntpc-inter-level-07-2026",
      status: "admit card",
      html: "<h1>RRB NTPC 10+2 UG Exam City Details 2026</h1>"
    }),
    false
  );
});

check("exam city pages are not treated as job vacancies", () => {
  assert.strictEqual(
    classifyVacancyKind({
      title: "RRB NTPC 10+2 UG Exam City Details 2026",
      slug: "rrb-ntpc-inter-level-07-2026",
      html: "<h1>RRB NTPC 10+2 UG Exam City Details 2026</h1>"
    }),
    "exam_city"
  );
  assert.strictEqual(
    isGenuineRecruitmentVacancy({
      title: "RRB NTPC 10+2 UG Exam City Details 2026",
      slug: "rrb-ntpc-inter-level-07-2026",
      html: "<h1>RRB NTPC 10+2 UG Exam City Details 2026</h1>"
    }),
    false
  );
});

check("IBPS meta description does not use a state name as the recruiter", () => {
  const description = buildVacancyMetaDescription({
    title: "IBPS Clerk (CSA) 16Th Mains Admit Card 2026",
    html: '<html><body><h1>IBPS Clerk (CSA) 16Th Mains Admit Card 2026</h1><span class="highlight-banner-org-badge">Uttar Pradesh</span><p>Institute of Banking Personnel Selection (IBPS) has released the Mains Admit Card. Uttar Pradesh vacancies 1731.</p><a href="/rrb-ntpc-inter-level-07-2026">RRB NTPC</a></body></html>',
    text: "Institute of Banking Personnel Selection (IBPS) has released the Mains Admit Card."
  });
  assert(!/Uttar Pradesh recruitment/i.test(description), description);
  assert(!/RRB recruitment/i.test(description), description);
  assert(/IBPS/i.test(description), description);
});

check("UPTET meta description does not use UP Police from related jobs", () => {
  const description = buildVacancyMetaDescription({
    title: "UPTET Exam 2027 Online Form – Date Extend",
    html: '<html><body><h1>UPTET Exam 2027 Online Form – Date Extend</h1><span class="highlight-banner-org-badge">Uttar Pradesh</span><p>Uttar Pradesh Education Service Selection Commission (UPESSC) has invited online applications.</p><a href="/up-police-si-online-form-2026">UP Police SI Online Form 2026</a></body></html>',
    text: "Uttar Pradesh Education Service Selection Commission (UPESSC), Prayagraj has invited online applications for UPTET."
  });
  assert(!/UP Police recruitment/i.test(description), description);
  assert(!/Uttar Pradesh recruitment/i.test(description), description);
});

check("empty taxonomy hubs are noindex", () => {
  const html = renderTaxonomySSRPage({
    title: "PhD Jobs",
    description: "PhD jobs",
    h1: "PhD Jobs",
    canonicalPath: "/qualification/phd",
    items: []
  });
  assert(html.includes('content="noindex, follow"'));
});

check("populated taxonomy hubs stay indexable", () => {
  const html = renderTaxonomySSRPage({
    title: "Railway Jobs",
    description: "Railway jobs",
    h1: "Railway Jobs",
    canonicalPath: "/department/railway",
    items: [{ title: "RRB NTPC", slug: "rrb-ntpc-inter-level-07-2026" }]
  });
  assert(html.includes('content="index, follow"'));
});

check("banner org prefers UPESSC over the state name", () => {
  assert.strictEqual(
    bannerOrgName("UPTET Exam 2027", "teaching", "UPESSC Prayagraj Uttar Pradesh"),
    "UPESSC"
  );
});

check("public PDF responses declare a self canonical Link header", () => {
  const appSource = require("fs").readFileSync(require("path").join(__dirname, "..", "server", "app.js"), "utf8");
  const nginxSource = require("fs").readFileSync(require("path").join(__dirname, "..", "nginx.conf"), "utf8");
  assert(appSource.includes('rel="canonical"'));
  assert(/app\.use\("\/pdf", \(req, res, next\) => \{[\s\S]*existsSync[\s\S]*Link[\s\S]*rel="canonical"/.test(appSource));
  assert(/location \/pdf\/ \{[\s\S]*add_header Link "<https:\/\/www\.sarkarisuchnaindia\.com\$uri>; rel=\\"canonical\\""/.test(nginxSource));
});

check("listing pages pin listing.js to v=5", () => {
  const listingHtml = require("fs").readFileSync(require("path").join(__dirname, "..", "generated", "static", "listing.html"), "utf8");
  const appSource = require("fs").readFileSync(require("path").join(__dirname, "..", "server", "app.js"), "utf8");
  assert(listingHtml.includes("/js/listing.js?v=5"));
  assert(!listingHtml.includes("/js/listing.js?v=4"));
  assert(appSource.includes('/js/listing.js?v=5'));
});

check("unpublished leftover generated job HTML is not served as a public page", () => {
  const appSource = require("fs").readFileSync(require("path").join(__dirname, "..", "server", "app.js"), "utf8");
  assert(appSource.includes("async function hasPublicGeneratedPage"));
  assert(/if \(!\(await hasPublicGeneratedPage\(slug\)\)\) \{\s*return sendNotFoundHtml\(req, res\);/.test(appSource));
});

check("listing.js keeps SSR items when the public API fetch fails", () => {
  const listingSource = require("fs").readFileSync(require("path").join(__dirname, "..", "public", "assets", "js", "listing.js"), "utf8");
  assert(listingSource.includes("listingHasSsrItems"));
  assert(listingSource.includes("preserveSsr"));
  assert(/if \(!ok\) \{\s*if \(preserveSsr\)/.test(listingSource));
});

check("homepage cards keep SSR items when section APIs return nothing", () => {
  const indexSource = require("fs").readFileSync(require("path").join(__dirname, "..", "public", "assets", "js", "index.js"), "utf8");
  assert(indexSource.includes('container.querySelector(".job-list a[href]")'));
  assert(indexSource.includes("if (rendered > 0)"));
});

check("vacancy SEO rewrite keeps a single title tag", () => {
  const html = applyVacancySeoToHtml(
    `<html><head><title>Old</title><meta name="description" content="Old"></head><body><h1>UP Police SI Online Form 2026 (1668 Posts)</h1></body></html>`,
    { title: "UP Police SI Online Form 2026 (1668 Posts)", totalPosts: "1668", qualification: "graduation" }
  );
  assert.strictEqual((html.match(/<title\b/gi) || []).length, 1);
});

const failed = results.filter((row) => !row.ok);
if (failed.length) {
  process.exitCode = 1;
}
