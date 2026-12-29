"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

describe("public shell UI consistency — search + header", () => {
  const headerCss = read("public/assets/css/components/header.css");
  const overlayCss = read("public/assets/css/components/search-overlay.css");
  const searchJs = read("public/assets/js/search.js");
  const headerJs = read("public/assets/js/header.js");
  const headerHtml = read("generated/static/header.html");
  const indexHtml = read("generated/static/index.html");
  const homeCss = read("public/assets/css/pages/home.css");
  const appJs = read("server/app.js");

  test("header search controls are icon-only (no circle/pill chrome)", () => {
    expect(headerCss).toMatch(/\.header-search-desktop-btn\s*\{[\s\S]*?border\s*:\s*none/);
    expect(headerCss).toMatch(/\.header-search-desktop-btn\s*\{[\s\S]*?background\s*:\s*transparent/);
    expect(headerCss).toMatch(/\.header-search-desktop-btn\s*\{[\s\S]*?border-radius\s*:\s*0/);
    expect(headerCss).toMatch(/\.header-search-mobile-btn[\s\S]*?border-radius\s*:\s*0/);
    expect(headerCss).toMatch(/\.header-search-mobile-btn[\s\S]*?background\s*:\s*transparent/);
    expect(headerCss).not.toMatch(
      /\.header-search-desktop-btn\s*\{[^}]*border-radius\s*:\s*50%/
    );
  });

  test("search overlay is compact and submit is icon-only", () => {
    expect(overlayCss).toMatch(/\.search-overlay\s+\.search-box\s*\{[\s\S]*?max-width\s*:\s*420px/);
    expect(overlayCss).toMatch(/\.search-overlay\s+\.search-icon\s*\{[\s\S]*?display\s*:\s*none/);
    expect(searchJs).toMatch(/aria-label="Search"/);
    expect(searchJs).toMatch(/fa-magnifying-glass/);
    expect(searchJs).not.toMatch(/id="searchBtn">Search</);
    expect(indexHtml).toMatch(/id="searchBtn"[^>]*>[\s\S]*?fa-magnifying-glass/);
    expect(indexHtml).not.toMatch(/id="searchBtn">Search</);
  });

  test("search overlay closes on backdrop click and Escape", () => {
    expect(searchJs).toMatch(/e\.target\s*===\s*overlay/);
    expect(searchJs).toMatch(/e\.key\s*!==\s*"Escape"/);
    expect(searchJs).toMatch(/closeSearch\s*\(/);
    expect(headerJs).toMatch(/searchOverlay[\s\S]*closeSearch|closeSearch[\s\S]*searchOverlay/);
  });

  test("shared header remains text-only nav without Job Finder / social / Tools", () => {
    expect(headerHtml).not.toMatch(/Job Finder|#openFinder/);
    expect(headerHtml).not.toMatch(/social-icons/);
    expect(headerHtml).not.toMatch(/tools-btn|mobile-tools|toolsMenu|Open tools menu/i);
    expect(headerHtml).not.toMatch(/>\s*Tools\s*</);
    expect(headerHtml).toMatch(/Latest Jobs/);
    expect(headerHtml).toMatch(/header-search-desktop-btn/);
    expect(headerHtml).toMatch(/id="navbar"/);
    expect(headerHtml).not.toMatch(/class="hamburger"/);
    expect(headerCss).toMatch(/\.navbar\s+\.nav-item\s+i\s*\{[\s\S]*?display\s*:\s*none/);
    expect(headerCss).toMatch(/#navbar\s+\.nav-item\s+i[\s\S]*?display\s*:\s*none/);
  });

  test("homepage Tools entry links to /tools landing", () => {
    expect(indexHtml).toMatch(/href="\/tools"/);
    expect(indexHtml).toMatch(/class="home-tools-btn"/);
    expect(indexHtml).toMatch(/SarkariSuchnaIndia Tools/);
  });

  test("homepage keeps description below nav and shell width tokens", () => {
    expect(indexHtml).toMatch(/home-site-description/);
    expect(indexHtml).toMatch(/Latest Govt Jobs, Results, Admit Cards, Answer Keys/);
    expect(indexHtml).toMatch(/href="#useful-tools"/);
    expect(indexHtml).toMatch(/Sarkari Suchna India Tools/);
    expect(indexHtml).toMatch(/home-page-shell/);
    expect(homeCss).toMatch(/--home-shell-width\s*:\s*86%/);
    expect(homeCss).toMatch(/--home-shell-max\s*:\s*1360px/);
    expect(homeCss).toMatch(/body\.page-home\s+\.home-site-description/);
  });

  test("injectHeader wraps non-home public pages in shared site-page-shell", () => {
    expect(appJs).toMatch(/function wrapPublicPageShell/);
    expect(appJs).toMatch(/site-page-shell/);
    expect(appJs).toMatch(/wrapPublicPageShell\(source\)/);
    expect(headerCss).toMatch(/\.site-page-shell\s*\{/);
    expect(headerJs).toMatch(/function ensureSitePageShell/);
  });

  test("wrapPublicPageShell keeps global footer outside the shell", () => {
    // Prefer #footer / main-footer — never a generic in-page <footer>
    expect(appJs).toMatch(/id=\["'\]footer\["'\]/);
    expect(appJs).toMatch(/main-footer\|site-footer/);
    expect(appJs).toContain("</div><!-- /.site-page-shell -->\\n${after}");
    expect(headerJs).toMatch(/getElementById\("footer"\)/);
    expect(headerJs).toMatch(/footer\.main-footer,\s*footer\.site-footer/);
    // Do not scoop arbitrary page <footer> elements into the shell stop condition
    expect(headerJs).not.toMatch(
      /querySelector\("footer\.site-footer,\s*footer\.main-footer,\s*footer"\)/
    );
  });

  test("global footer is independent of page shell width and content-sized", () => {
    const footerCss = read("public/assets/css/components/footer.css");
    const footerHtml = read("generated/static/footer.html");
    expect(footerHtml).toMatch(/<footer class="main-footer">/);
    expect(footerHtml).toMatch(/Privacy Policy/);
    expect(footerHtml).toMatch(/footer-copy/);
    expect(footerCss).toMatch(/--site-footer-max\s*:\s*1200px/);
    expect(footerCss).toMatch(/--site-footer-width\s*:\s*90%/);
    expect(footerCss).toMatch(/\.main-footer\s*\{[\s\S]*?max-width\s*:\s*var\(--site-footer-max\)/);
    expect(footerCss).toMatch(/\.main-footer\s*\{[\s\S]*?margin\s*:\s*var\(--site-footer-gap-top\)\s+auto/);
    expect(footerCss).toMatch(/\.main-footer\s*\{[\s\S]*?height\s*:\s*auto/);
    expect(footerCss).not.toMatch(/\.main-footer\s*\{[^}]*height\s*:\s*\d+px/);
    // Mobile must not keep desktop width
    expect(footerCss).toMatch(
      /@media\s*\(\s*max-width:\s*768px\s*\)\s*\{[\s\S]*?\.main-footer\s*\{[\s\S]*?width\s*:\s*100%/
    );
  });

  test("homepage keeps footer outside home-page-shell", () => {
    const shellClose = indexHtml.indexOf("</div><!-- /.home-page-shell -->");
    const footerIdx = indexHtml.search(/id=["']footer["']|<footer\b[^>]*\bmain-footer\b/);
    expect(shellClose).toBeGreaterThan(0);
    expect(footerIdx).toBeGreaterThan(shellClose);
    expect(indexHtml).toMatch(/home-page-shell[\s\S]*\/\.home-page-shell -->\s*[\s\S]*?(id=["']footer["']|<footer\b[^>]*main-footer)/);
  });

  test("shared footer asset is used across public tool and home surfaces", () => {
    const toolsIndex = read("generated/tools/index.html");
    const ageCalc = read("generated/tools/age-calculator.html");
    const imageResizer = read("generated/tools/image-resizer.html");
    const footerJs = read("public/assets/js/footer.js");
    for (const html of [indexHtml, toolsIndex, ageCalc, imageResizer]) {
      expect(html).toMatch(/id=["']footer["']|footer\.js/);
      expect(html).toMatch(/\/js\/footer\.js/);
    }
    expect(footerJs).toMatch(/getElementById\("footer"\)/);
    expect(footerJs).toMatch(/\/static\/footer\.html/);
  });

  test("mobile nav stays always visible without a hamburger toggle", () => {
    expect(headerHtml).not.toMatch(/class="hamburger"/);
    expect(headerHtml).not.toMatch(/fa-bars/);
    expect(headerHtml).toMatch(/class="mobile-nav-scroll"/);
    expect(headerHtml).toMatch(/>Home</);
    expect(headerHtml).toMatch(/>Latest Jobs</);
    expect(headerHtml).toMatch(/More/);
    expect(headerCss).toMatch(/#navbar\s+\.mobile-nav-scroll[\s\S]*?overflow-x\s*:\s*auto/);
    expect(headerCss).toMatch(/#navbar\s+\.mobile-nav-scroll[\s\S]*?white-space\s*:\s*nowrap/);
  });

  test("shared mobile header uses the same compact overlay chrome as the homepage", () => {
    const chromeCss = read("public/assets/css/components/public-chrome.css");
    const redesignCss = read("public/assets/css/pages/home-redesign.css");
    expect(headerCss).toMatch(/@media\s*\(max-width:\s*768px\)\s*\{[\s\S]*?\.top-banner\s*\{[\s\S]*?min-height\s*:\s*78px/);
    expect(headerCss).toMatch(/\.mobile-header\s*\{[\s\S]*?position\s*:\s*absolute/);
    expect(headerCss).toMatch(/#navbar\s+\.mobile-nav-scroll\s*\{[\s\S]*?padding\s*:\s*5px 8px/);
    expect(headerCss).toMatch(/#navbar\s+\.nav-item\s*\{[\s\S]*?min-height\s*:\s*32px/);
    expect(chromeCss).toMatch(/body:not\(\.page-home\)\s+\.top-banner\s*\{[\s\S]*?min-height:\s*78px/);
    expect(chromeCss).toMatch(/body:not\(\.page-home\)\s+\.mobile-header\s*\{[\s\S]*?height:\s*78px/);
    expect(chromeCss).toMatch(/body:not\(\.page-home\)\s+#navbar\s+\.mobile-nav-scroll\s*\{[\s\S]*?padding:\s*5px 8px/);
    expect(redesignCss).toMatch(/body\.page-home\s+\.top-banner\s*\{[\s\S]*?min-height:\s*78px/);
    expect(indexHtml).toContain("home-redesign.css?v=13");
    expect(indexHtml).toContain('id="homeFilters"');
    expect(indexHtml).toContain("All Departments");
    expect(indexHtml).toContain("All Qualifications");
    expect(indexHtml).toContain("All States");
  });

  test("homepage sections show at most 20 links on desktop and mobile", () => {
    const redesignCss = read("public/assets/css/pages/home-redesign.css");
    const indexJs = read("public/assets/js/index.js");
    expect(redesignCss.match(/#dynamicSections \.job-list li:nth-child\([^)]*\)/g)).toEqual([
      "#dynamicSections .job-list li:nth-child(n + 21)"
    ]);
    expect(redesignCss).toMatch(/#dynamicSections \.job-list li:nth-child\(n \+ 21\)\s*\{\s*display:\s*none;/);
    expect(appJs).toMatch(/const HOME_SECTION_LIMIT = 20;/);
    expect(appJs).toMatch(/limit:\s*HOME_SECTION_LIMIT/);
    expect(indexJs).toMatch(/const HOME_SECTION_LIMIT = 20;/);
    expect(indexJs).toMatch(/slice\(0, HOME_SECTION_LIMIT\)/);
    expect(indexHtml).toContain('<script src="/js/index.js?v=6" defer></script>');
    expect(appJs).toContain('<script src="/js/index.js?v=6" defer></script>');
  });

  test("public pages load the current header CSS and JS cache versions", () => {
    const mainMin = read("public/assets/css/main.min.css");
    const listingHtml = read("generated/static/listing.html");
    expect(mainMin).toContain("header.css?v=32");
    expect(listingHtml).toContain("main.min.css?v=23");
    expect(listingHtml).toContain("header.js?v=5");
    expect(appJs).toContain('/css/main.min.css?v=23');
    expect(appJs).toContain('/css/components/header.css?v=32');
    expect(appJs).toContain('/css/components/public-chrome.css?v=7');
    expect(appJs).toContain('/js/header.js?v=5');
  });
});
