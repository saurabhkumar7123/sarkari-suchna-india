"use strict";

/**
 * SYNTHETIC TEST FIXTURE — NOT AN OFFICIAL NOTIFICATION.
 *
 * A long, SSC-CHSL-shaped new-recruitment notification used only to test that the
 * New Recruitment template keeps the relevant sections and drops everything else.
 * All numbers, dates and URLs below are fictional. No official SSC CHSL PDF exists
 * in the repository, so this fixture must never be treated as a source of facts,
 * seeded into a database or rendered to a public page.
 */

const SYNTHETIC_MARKER = "SYNTHETIC TEST FIXTURE - NOT AN OFFICIAL NOTIFICATION";
const BOILERPLATE_SENTINEL = "BOILERPLATE-SENTINEL";
const REFERENCE_DATE_LINE = "O.M. No. 36039/1/2019-Estt (Res) dated 10.05.2019 regarding reservation.";

const APPLY_URL = "https://ssc.gov.in/login";
const NOTIFICATION_PDF_URL = "https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/SYNTHETIC_CHSL_2026.pdf";

const META = Object.freeze({
  synthetic: true,
  official: false,
  description: "Synthetic SSC CHSL-shaped notification for template tests. Fictional values only.",
  pageCount: 40
});

function header(n) {
  return `${SYNTHETIC_MARKER}\nStaff Selection Commission | Page ${n} of ${META.pageCount}`;
}

const PAGE_1 = `${header(1)}
STAFF SELECTION COMMISSION
NOTICE
Combined Higher Secondary (10+2) Level Examination, 2026
Advertisement No. SYN-CHSL-01/2026
Dates for submission of online applications
Date of publication of notification : 01.11.2026
Online application start date : 01.11.2026
Last date for receipt of online applications : 30.11.2026
Last date for making online fee payment : 01.12.2026
Window for Application Form Correction : 05.12.2026 to 06.12.2026
Date of Computer Based Examination (Tier-I) : 15.01.2027`;

const PAGE_2 = `${header(2)}
1. Vacancies
Total vacancies : 1234
Category-wise vacancies:
UR 500
OBC 334
SC 200
ST 100
EWS 100
Total 500 334 200 100 100 1234
Lower Divisional Clerk / Junior Secretariat Assistant : 1000
Data Entry Operator : 234
2. Application Fee
Fee payable : Rs. 100/- (Rupees One Hundred only)
Women candidates and candidates belonging to SC, ST, PwBD and ESM are exempted from payment of fee.
3. Age Limit
Age Limit : 18-27 years as on 01.01.2027
${REFERENCE_DATE_LINE}`;

const PAGE_3 = `${header(3)}
4. Educational Qualification : Candidates must have passed 12th Standard or equivalent examination from a recognized Board or University.
5. Selection Process : The examination will be conducted in two tiers, Tier-I Computer Based Examination and Tier-II Computer Based Examination with Skill Test.
6. Pay Scale : Pay Level-2 (Rs. 19,900-63,200) for LDC/JSA and Pay Level-4 (Rs. 25,500-81,100) for DEO.`;

const PAGE_4 = `${header(4)}
7. How to Apply : Applications must be submitted only in online mode on the official website of the Commission after completing One-Time Registration.
8. Documents to be uploaded : recent photograph, scanned signature and caste certificate where applicable.`;

const PAGE_5_HINDI = `${header(5)}
कर्मचारी चयन आयोग
संयुक्त उच्चतर माध्यमिक (10+2) स्तरीय परीक्षा, 2026
ऑनलाइन आवेदन की अंतिम तिथि : 30.11.2026
आयु सीमा : 18-27 वर्ष`;

function boilerplatePage(n) {
  return `${header(n)}
${BOILERPLATE_SENTINEL} ${n}: Candidates are advised to read the instructions carefully before filling the application form.
Mobile phones, calculators and other electronic gadgets are not permitted inside the examination venue (${BOILERPLATE_SENTINEL}).
Instructions for candidates using a scribe: the scribe must not be a candidate of the same examination.
Annexure-${n}: List of examination centres with centre codes ${3000 + n}, ${4000 + n} and ${5000 + n}.
For details visit the official website https://ssc.gov.in
Admit cards will be uploaded on the regional websites; answer keys will be uploaded after the examination.
${REFERENCE_DATE_LINE}`;
}

function syntheticPages() {
  const fixed = [PAGE_1, PAGE_2, PAGE_3, PAGE_4, PAGE_5_HINDI];
  const pages = fixed.map((text, i) => ({ page_number: i + 1, text, links: [] }));
  for (let n = fixed.length + 1; n <= META.pageCount; n += 1) pages.push({ page_number: n, text: boilerplatePage(n), links: [] });
  pages[3].links = [
    { url: APPLY_URL, anchor: "Apply Online", page_number: 4, context: "Applications must be submitted only in online mode" },
    { url: NOTIFICATION_PDF_URL, anchor: "Detailed Notification", page_number: 4, context: "Detailed notification" }
  ];
  return pages;
}

/** Extractor-shaped payload ({ text, pages, links }) for analyzeOfficialDocument. */
function syntheticExtraction() {
  const pages = syntheticPages();
  return {
    text: pages.map((p) => p.text).join("\n\n"),
    pages,
    links: pages.flatMap((p) => p.links),
    documentKind: "text",
    pageCount: pages.length,
    // Simulated extractor verdict: the real extractor removes running headers by position and
    // reports quality itself; this synthetic text keeps them to test header handling downstream.
    extractionQuality: { status: "PASS", code: "EXTRACTION_READY", codes: [], confidence: "high", lowConfidence: false }
  };
}

module.exports = {
  META,
  SYNTHETIC_MARKER,
  BOILERPLATE_SENTINEL,
  REFERENCE_DATE_LINE,
  APPLY_URL,
  NOTIFICATION_PDF_URL,
  syntheticPages,
  syntheticExtraction
};
