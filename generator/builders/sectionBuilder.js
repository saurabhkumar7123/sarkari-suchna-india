const { escapeDisplayText } = require("../lib/displayTextNormalize");
const { buildTable } = require("./tableBuilder");
const { renderLinesToHtml } = require("./lineRenderer");
const { buildMixedSectionHtml } = require("./mixedSectionBuilder");
const {
  parseSectionsFromText,
  resolveSectionRenderMode
} = require("../parse/sectionParse");
const { shouldUseMixedSectionBlocks } = require("../parse/sectionBlocks");
const { isImportantLinksSection, isImportantQuestionsSection } = require("./lineRenderer");
const { resolveSectionHeaderTone } = require("../lib/sectionHeaderTone");
const { renderUniversalNoteHtml, isImportantLinksNoteTarget } = require("../lib/universalNote");

function resolveCardLayoutClass(sectionContent) {
  const html = String(sectionContent || "");
  if (
    html.includes('class="table-responsive') ||
    html.includes('class="link-box"') ||
    html.includes('class="rd-link') ||
    html.includes('class="rd-links"') ||
    html.includes('class="faq-item"')
  ) {
    return "card--wide";
  }
  return "card--compact";
}

function collectParsingWarnings(text) {
  const { analyzeJobContent } = require("../analysis/contentAnalysis");
  return analyzeJobContent(text).legacyWarnings;
}

function buildDynamicSectionsWithWarnings(text) {
  if (!text) {
    return {
      html: "",
      warnings: collectParsingWarnings(text)
    };
  }

  let html = "";
  let htmlBeforeBanner = "";
  let htmlAfterBanner = "";
  let passedImportantLinks = false;
  let holdQuestionsBeforeBanner = false;
  let insertedUniversalNote = false;
  const sections = parseSectionsFromText(text);

  for (const sec of sections) {
    const forceTable = sec.forceTable;
    const title = escapeDisplayText(sec.cleanHeaderTitle, { mode: "title" });
    const content = sec.content;
    const lines = sec.lines;

    let sectionContent = "";

    if (shouldUseMixedSectionBlocks(sec)) {
      sectionContent = buildMixedSectionHtml(content, sec.cleanHeaderTitle);
    } else {
      const renderMode = resolveSectionRenderMode(lines, forceTable, content);
      const isTable =
        renderMode === "table_forced" ||
        renderMode === "table_auto_safe" ||
        renderMode === "table_auto_numbered";

      if (isTable) {
        sectionContent = buildTable(content);
      }

      if (!sectionContent && !forceTable) {
        sectionContent = renderLinesToHtml(lines, { sectionName: sec.cleanHeaderTitle });
      }
    }

    const cardLayoutClass = resolveCardLayoutClass(sectionContent);
    const headerToneClass = resolveSectionHeaderTone(sec);
    const subtypeAttr = sec.displaySubtype ? ` data-rd-subtype="${sec.displaySubtype}"` : "";
    const stateAttr = sec.pageState ? ` data-rd-state="${sec.pageState}"` : "";

    const cardHtml = `
      <section class="card ${cardLayoutClass}"${subtypeAttr}${stateAttr}>
        <header class="card-header ${headerToneClass}">
          <h2 class="section-title">
            ${title} <span class="section-icon">➜</span>
          </h2>
        </header>
        <div class="card-content">
          ${sectionContent}
        </div>
      </section>
    `;
    const notePrefix =
      isImportantLinksNoteTarget(sec.cleanHeaderTitle) && !insertedUniversalNote
        ? `${renderUniversalNoteHtml()}\n`
        : "";
    if (notePrefix) insertedUniversalNote = true;
    const sectionHtml = `${notePrefix}${cardHtml}`;

    html += sectionHtml;

    // Important Questions that sits immediately under Important Links stays above the banner.
    if (isImportantLinksSection(sec.cleanHeaderTitle)) {
      htmlBeforeBanner += sectionHtml;
      passedImportantLinks = true;
      holdQuestionsBeforeBanner = true;
    } else if (holdQuestionsBeforeBanner && isImportantQuestionsSection(sec.cleanHeaderTitle)) {
      htmlBeforeBanner += sectionHtml;
      holdQuestionsBeforeBanner = false;
    } else if (passedImportantLinks) {
      holdQuestionsBeforeBanner = false;
      htmlAfterBanner += sectionHtml;
    } else {
      htmlBeforeBanner += sectionHtml;
    }
  }

  if (!passedImportantLinks) {
    htmlBeforeBanner = html;
    htmlAfterBanner = "";
  }

  return {
    html,
    htmlBeforeBanner,
    htmlAfterBanner,
    warnings: collectParsingWarnings(text)
  };
}

function buildDynamicSections(text) {
  return buildDynamicSectionsWithWarnings(text).html;
}

module.exports = {
  buildDynamicSections,
  buildDynamicSectionsWithWarnings,
  collectParsingWarnings,
  parseSectionsFromText,
  resolveSectionRenderMode,
  resolveCardLayoutClass,
  resolveSectionHeaderTone,
  isSafeCsvTable: require("../parse/sectionParse").isSafeCsvTable,
  isNumberedRowsTable: require("../parse/sectionParse").isNumberedRowsTable
};
