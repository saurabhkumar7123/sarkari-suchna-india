"use strict";

/**
 * Canonical Department / Qualification / State categories.
 * Homepage filters, Recruitment Generator, browse lists, and hub routes
 * all read from this registry so names and order stay identical.
 */

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toPathSlug(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
}

/** @typedef {{ slug: string, label: string, pathSlug: string }} CategoryEntry */

/** @type {CategoryEntry[]} */
const DEPARTMENT_CATEGORIES = Object.freeze([
  { slug: "ssc", label: "SSC", pathSlug: "ssc" },
  { slug: "railway", label: "Railway", pathSlug: "railway" },
  { slug: "upsc", label: "UPSC", pathSlug: "upsc" },
  { slug: "bank", label: "Banking", pathSlug: "bank" },
  { slug: "police", label: "Police", pathSlug: "police" },
  { slug: "teaching", label: "Teaching", pathSlug: "teaching" },
  { slug: "army", label: "Defence", pathSlug: "army" },
  { slug: "upsssc", label: "UPSSSC", pathSlug: "upsssc" },
  { slug: "state-psc", label: "State PSC", pathSlug: "state-psc" },
  { slug: "state-government", label: "State Government", pathSlug: "state-government" },
  { slug: "health", label: "Health & Medical", pathSlug: "health" },
  { slug: "engineering", label: "Engineering", pathSlug: "engineering" },
  { slug: "judiciary-court", label: "Judiciary & Court", pathSlug: "judiciary-court" },
  { slug: "psu", label: "Public Sector Undertakings (PSU)", pathSlug: "psu" },
  { slug: "forest-department", label: "Forest Department", pathSlug: "forest-department" },
  { slug: "agriculture-department", label: "Agriculture Department", pathSlug: "agriculture-department" },
  { slug: "postal-department", label: "Postal Department", pathSlug: "postal-department" },
  { slug: "electricity-department", label: "Electricity Department", pathSlug: "electricity-department" },
  { slug: "pwd", label: "Public Works Department (PWD)", pathSlug: "pwd" },
  { slug: "revenue-department", label: "Revenue Department", pathSlug: "revenue-department" },
  { slug: "municipal-corporation", label: "Municipal Corporation", pathSlug: "municipal-corporation" },
  { slug: "transport-department", label: "Transport Department", pathSlug: "transport-department" },
  { slug: "women-child-development", label: "Women & Child Development", pathSlug: "women-child-development" },
  { slug: "paramilitary-forces", label: "Paramilitary Forces", pathSlug: "paramilitary-forces" },
  { slug: "research-science", label: "Research & Science", pathSlug: "research-science" },
  { slug: "information-technology", label: "Information Technology (IT)", pathSlug: "information-technology" },
  { slug: "insurance", label: "Insurance", pathSlug: "insurance" },
  { slug: "intelligence-agencies", label: "Intelligence Agencies", pathSlug: "intelligence-agencies" },
  { slug: "parliament-legislature", label: "Parliament & Legislature", pathSlug: "parliament-legislature" },
  { slug: "defence-research", label: "Defence Research", pathSlug: "defence-research" },
  { slug: "cooperative-department", label: "Cooperative Department", pathSlug: "cooperative-department" },
  { slug: "social-welfare-department", label: "Social Welfare Department", pathSlug: "social-welfare-department" },
  { slug: "tourism-department", label: "Tourism Department", pathSlug: "tourism-department" },
  { slug: "other-recruitment", label: "Other Recruitment", pathSlug: "other-recruitment" }
]);

/** @type {CategoryEntry[]} */
const QUALIFICATION_CATEGORIES = Object.freeze([
  { slug: "5th", label: "5th Pass", pathSlug: "5th" },
  { slug: "8th", label: "8th Pass", pathSlug: "8th" },
  { slug: "10th", label: "10th Pass", pathSlug: "10th" },
  { slug: "12th", label: "12th Pass", pathSlug: "12th" },
  { slug: "iti", label: "ITI", pathSlug: "iti" },
  { slug: "diploma", label: "Diploma", pathSlug: "diploma" },
  { slug: "polytechnic", label: "Polytechnic", pathSlug: "polytechnic" },
  { slug: "graduation", label: "Graduation", pathSlug: "graduation" },
  { slug: "post graduation", label: "Post Graduation", pathSlug: "post-graduation" },
  { slug: "b.ed", label: "B.Ed", pathSlug: "b.ed" },
  { slug: "d.el.ed / btc", label: "D.El.Ed / BTC", pathSlug: "d-el-ed-btc" },
  { slug: "engineering", label: "Engineering", pathSlug: "engineering" },
  { slug: "nursing", label: "Nursing", pathSlug: "nursing" },
  { slug: "medical", label: "Medical", pathSlug: "medical" },
  { slug: "pharmacy", label: "Pharmacy", pathSlug: "pharmacy" },
  { slug: "law", label: "Law", pathSlug: "law" },
  { slug: "ca / cs", label: "CA / CS", pathSlug: "ca-cs" },
  { slug: "mba", label: "MBA", pathSlug: "mba" },
  { slug: "mca", label: "MCA", pathSlug: "mca" },
  { slug: "computer qualification", label: "Computer Qualification", pathSlug: "computer-qualification" },
  { slug: "agriculture", label: "Agriculture", pathSlug: "agriculture" },
  { slug: "veterinary", label: "Veterinary", pathSlug: "veterinary" },
  { slug: "research qualification", label: "Research Qualification", pathSlug: "research-qualification" },
  { slug: "phd", label: "PhD", pathSlug: "phd" },
  { slug: "other qualification", label: "Other Qualification", pathSlug: "other-qualification" }
]);

/** @type {CategoryEntry[]} */
const STATE_CATEGORIES = Object.freeze([
  { slug: "all india", label: "All India", pathSlug: "all-india" },
  { slug: "central", label: "Central Government", pathSlug: "central" },
  { slug: "multiple states", label: "Multiple States", pathSlug: "multiple-states" },
  { slug: "other", label: "Other / Not Specified", pathSlug: "other" },
  { slug: "andhra pradesh", label: "Andhra Pradesh", pathSlug: "andhra-pradesh" },
  { slug: "arunachal pradesh", label: "Arunachal Pradesh", pathSlug: "arunachal-pradesh" },
  { slug: "assam", label: "Assam", pathSlug: "assam" },
  { slug: "bihar", label: "Bihar", pathSlug: "bihar" },
  { slug: "chhattisgarh", label: "Chhattisgarh", pathSlug: "chhattisgarh" },
  { slug: "goa", label: "Goa", pathSlug: "goa" },
  { slug: "gujarat", label: "Gujarat", pathSlug: "gujarat" },
  { slug: "haryana", label: "Haryana", pathSlug: "haryana" },
  { slug: "himachal pradesh", label: "Himachal Pradesh", pathSlug: "himachal-pradesh" },
  { slug: "jharkhand", label: "Jharkhand", pathSlug: "jharkhand" },
  { slug: "karnataka", label: "Karnataka", pathSlug: "karnataka" },
  { slug: "kerala", label: "Kerala", pathSlug: "kerala" },
  { slug: "madhya pradesh", label: "Madhya Pradesh", pathSlug: "madhya-pradesh" },
  { slug: "maharashtra", label: "Maharashtra", pathSlug: "maharashtra" },
  { slug: "manipur", label: "Manipur", pathSlug: "manipur" },
  { slug: "meghalaya", label: "Meghalaya", pathSlug: "meghalaya" },
  { slug: "mizoram", label: "Mizoram", pathSlug: "mizoram" },
  { slug: "nagaland", label: "Nagaland", pathSlug: "nagaland" },
  { slug: "odisha", label: "Odisha", pathSlug: "odisha" },
  { slug: "punjab", label: "Punjab", pathSlug: "punjab" },
  { slug: "rajasthan", label: "Rajasthan", pathSlug: "rajasthan" },
  { slug: "sikkim", label: "Sikkim", pathSlug: "sikkim" },
  { slug: "tamil nadu", label: "Tamil Nadu", pathSlug: "tamil-nadu" },
  { slug: "telangana", label: "Telangana", pathSlug: "telangana" },
  { slug: "tripura", label: "Tripura", pathSlug: "tripura" },
  { slug: "uttar pradesh", label: "Uttar Pradesh", pathSlug: "uttar-pradesh" },
  { slug: "uttarakhand", label: "Uttarakhand", pathSlug: "uttarakhand" },
  { slug: "west bengal", label: "West Bengal", pathSlug: "west-bengal" },
  { slug: "andaman and nicobar islands", label: "Andaman and Nicobar Islands", pathSlug: "andaman-and-nicobar-islands" },
  { slug: "chandigarh", label: "Chandigarh", pathSlug: "chandigarh" },
  {
    slug: "dadra and nagar haveli and daman and diu",
    label: "Dadra and Nagar Haveli and Daman and Diu",
    pathSlug: "dadra-and-nagar-haveli-and-daman-and-diu"
  },
  { slug: "delhi", label: "Delhi", pathSlug: "delhi" },
  { slug: "jammu and kashmir", label: "Jammu and Kashmir", pathSlug: "jammu-and-kashmir" },
  { slug: "ladakh", label: "Ladakh", pathSlug: "ladakh" },
  { slug: "lakshadweep", label: "Lakshadweep", pathSlug: "lakshadweep" },
  { slug: "puducherry", label: "Puducherry", pathSlug: "puducherry" }
]);

const DEPARTMENT_SLUG_SET = new Set(DEPARTMENT_CATEGORIES.map((entry) => entry.slug));
const QUALIFICATION_SLUG_SET = new Set(QUALIFICATION_CATEGORIES.map((entry) => entry.slug));
const STATE_SLUG_SET = new Set(STATE_CATEGORIES.map((entry) => entry.slug));

const DEPARTMENT_BY_SLUG = new Map(DEPARTMENT_CATEGORIES.map((entry) => [entry.slug, entry]));
const QUALIFICATION_BY_SLUG = new Map(QUALIFICATION_CATEGORIES.map((entry) => [entry.slug, entry]));
const STATE_BY_SLUG = new Map(STATE_CATEGORIES.map((entry) => [entry.slug, entry]));

const QUALIFICATION_BY_PATH = new Map(QUALIFICATION_CATEGORIES.map((entry) => [entry.pathSlug, entry]));
const STATE_BY_PATH = new Map(STATE_CATEGORIES.map((entry) => [entry.pathSlug, entry]));

function departmentHref(entry) {
  return `/department/${encodeURIComponent(entry.pathSlug || entry.slug)}`;
}

function qualificationHref(entry) {
  return `/qualification/${encodeURIComponent(entry.pathSlug || toPathSlug(entry.slug))}`;
}

function stateHref(entry) {
  return `/state/${encodeURIComponent(entry.pathSlug || toPathSlug(entry.slug))}`;
}

function getDepartmentCategory(slug) {
  return DEPARTMENT_BY_SLUG.get(String(slug || "").trim().toLowerCase()) || null;
}

function getQualificationCategory(slug) {
  return QUALIFICATION_BY_SLUG.get(String(slug || "").trim().toLowerCase()) || null;
}

function getStateCategory(slug) {
  return STATE_BY_SLUG.get(String(slug || "").trim().toLowerCase()) || null;
}

function resolveQualificationFromPathSlug(pathSlug) {
  const key = String(pathSlug || "")
    .trim()
    .toLowerCase();
  if (!key) return null;
  const byPath = QUALIFICATION_BY_PATH.get(key);
  if (byPath) return byPath.slug;
  const spaced = key.replace(/-/g, " ").replace(/\s+/g, " ");
  return QUALIFICATION_SLUG_SET.has(spaced) ? spaced : QUALIFICATION_SLUG_SET.has(key) ? key : null;
}

function resolveStateFromPathSlug(pathSlug) {
  const key = String(pathSlug || "")
    .trim()
    .toLowerCase();
  if (!key) return null;
  const byPath = STATE_BY_PATH.get(key);
  if (byPath) return byPath.slug;
  const spaced = key.replace(/-/g, " ").replace(/\s+/g, " ");
  return STATE_SLUG_SET.has(spaced) ? spaced : STATE_SLUG_SET.has(key) ? key : null;
}

function renderOptionHtml(value, label) {
  return `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`;
}

function renderHomepageFiltersHtml() {
  const departmentOptions = [
    renderOptionHtml("", "All Departments"),
    ...DEPARTMENT_CATEGORIES.map((entry) => renderOptionHtml(departmentHref(entry), entry.label))
  ].join("\n      ");
  const qualificationOptions = [
    renderOptionHtml("", "All Qualifications"),
    ...QUALIFICATION_CATEGORIES.map((entry) => renderOptionHtml(qualificationHref(entry), entry.label))
  ].join("\n      ");
  const stateOptions = [
    renderOptionHtml("", "All States"),
    ...STATE_CATEGORIES.map((entry) => renderOptionHtml(stateHref(entry), entry.label))
  ].join("\n      ");

  return `<div class="home-filters" id="homeFilters">
  <label class="home-filter">
    <i class="fa-solid fa-building-columns" aria-hidden="true"></i>
    <select id="homeFilterDepartment" class="home-filter__select" aria-label="All Departments">
      ${departmentOptions}
    </select>
  </label>
  <label class="home-filter">
    <i class="fa-solid fa-graduation-cap" aria-hidden="true"></i>
    <select id="homeFilterQualification" class="home-filter__select" aria-label="All Qualifications">
      ${qualificationOptions}
    </select>
  </label>
  <label class="home-filter">
    <i class="fa-solid fa-location-dot" aria-hidden="true"></i>
    <select id="homeFilterState" class="home-filter__select" aria-label="All States">
      ${stateOptions}
    </select>
  </label>
</div>`;
}

function renderGeneratorSelectInnerHtml() {
  const qualificationOptions = [
    renderOptionHtml("", "Qualification (optional)"),
    ...QUALIFICATION_CATEGORIES.map((entry) => renderOptionHtml(entry.slug, entry.label))
  ].join("\n                ");
  const stateOptions = [
    renderOptionHtml("", "State (optional)"),
    ...STATE_CATEGORIES.map((entry) => renderOptionHtml(entry.slug, entry.label))
  ].join("\n                ");
  const departmentOptions = [
    renderOptionHtml("", "Department (optional)"),
    ...DEPARTMENT_CATEGORIES.map((entry) => renderOptionHtml(entry.slug, entry.label))
  ].join("\n                ");

  return {
    qualification: qualificationOptions,
    state: stateOptions,
    department: departmentOptions
  };
}

function injectHomepageFiltersHtml(html) {
  return String(html || "").replace(
    /<div class="home-filters" id="homeFilters">[\s\S]*?<\/div>/,
    renderHomepageFiltersHtml()
  );
}

function injectGeneratorCategorySelectsHtml(html) {
  const options = renderGeneratorSelectInnerHtml();
  return String(html || "")
    .replace(
      /<select id="structuredQualification">[\s\S]*?<\/select>/,
      `<select id="structuredQualification">\n                ${options.qualification}\n              </select>`
    )
    .replace(
      /<select id="structuredState">[\s\S]*?<\/select>/,
      `<select id="structuredState">\n                ${options.state}\n              </select>`
    )
    .replace(
      /<select id="structuredDepartment">[\s\S]*?<\/select>/,
      `<select id="structuredDepartment">\n                ${options.department}\n              </select>`
    );
}

module.exports = {
  DEPARTMENT_CATEGORIES,
  QUALIFICATION_CATEGORIES,
  STATE_CATEGORIES,
  DEPARTMENT_SLUG_SET,
  QUALIFICATION_SLUG_SET,
  STATE_SLUG_SET,
  departmentHref,
  qualificationHref,
  stateHref,
  getDepartmentCategory,
  getQualificationCategory,
  getStateCategory,
  resolveQualificationFromPathSlug,
  resolveStateFromPathSlug,
  renderHomepageFiltersHtml,
  renderGeneratorSelectInnerHtml,
  injectHomepageFiltersHtml,
  injectGeneratorCategorySelectsHtml
};
