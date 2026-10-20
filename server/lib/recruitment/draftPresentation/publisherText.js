"use strict";

/**
 * Presentation model → Generator publisher text.
 *
 * The output is the draft body the reviewer edits; the Generator preview and the public
 * page render it with the same section builder, so there is one presentation contract:
 *
 *   paragraph → plain line (a single-item [list] when the line would otherwise parse as a row / link / FAQ)
 *   heading   → [b]…[/b]
 *   rows      → "Label : value"
 *   list      → [list] … [/list]
 *   steps     → [list] 1. … 2. … [/list]   (rendered as an ordered list)
 *   table     → ---table--- CSV rows ---endtable---   ("-" / "=" only as explicit merge cells)
 *   links     → "Label=https://…"            (rendered as "Label — Click Here")
 *   qa        → "Q: …" / "A: …"
 */

const { inlineSafe, labelSafe, isPlainParagraph, cellSafe, csvCell } = require("./format");

function serializeParagraph(textValue) {
  const line = inlineSafe(textValue);
  if (!line) return [];
  return isPlainParagraph(line) ? [line] : ["[list]", line, "[/list]"];
}

function serializeRows(rows) {
  return rows
    .map((r) => {
      const label = labelSafe(r.label);
      const value = inlineSafe(r.value);
      return label && value ? `${label} : ${value}` : null;
    })
    .filter(Boolean);
}

function serializeList(items, ordered) {
  const lines = items.map(inlineSafe).filter(Boolean);
  if (!lines.length) return [];
  return ["[list]", ...lines.map((l, i) => (ordered ? `${i + 1}. ${l}` : l)), "[/list]"];
}

function serializeTable(block) {
  const grid = block.rows.map((row) =>
    row.map((cell) => {
      if (cell && typeof cell === "object") return cell.merge === "up" ? "-" : "=";
      return cellSafe(cell) || "–";
    })
  );
  if (grid.length < 2 || grid[0].length < 2) return [];
  // Quote every cell when one needs it, so the whole table is read as quoted CSV.
  const quote = grid.some((row) => row.some((c) => /[,"]/.test(c)));
  return ["---table---", ...grid.map((row) => row.map((c) => csvCell(c, quote)).join(",")), "---endtable---"];
}

function serializeLinks(links) {
  return links
    .map((l) => {
      const label = labelSafe(l.label).replace(/\|/g, "/");
      return label && l.url ? `${label}=${l.url}` : null;
    })
    .filter(Boolean);
}

function serializeQa(items) {
  return items.flatMap((q) => {
    const question = inlineSafe(q.question);
    const answer = inlineSafe(q.answer);
    return question && answer ? [`Q: ${question}`, `A: ${answer}`] : [];
  });
}

function serializeBlock(block) {
  switch (block.type) {
    case "paragraph":
      return serializeParagraph(block.text);
    case "heading": {
      const h = labelSafe(block.text);
      return h ? [`[b]${h}[/b]`] : [];
    }
    case "rows":
      return serializeRows(block.rows);
    case "list":
      return serializeList(block.items, false);
    case "steps":
      return serializeList(block.items, true);
    case "table":
      return serializeTable(block);
    case "links":
      return serializeLinks(block.links);
    case "qa":
      return serializeQa(block.items);
    default:
      return [];
  }
}

function sectionTitleSafe(title) {
  return labelSafe(title).replace(/\|/g, "/");
}

/**
 * @param {{ sections: Array<{ title: string, blocks: object[] }> }} model
 * @returns {{ text: string, sections: string[] }}
 */
function serializePresentation(model) {
  const sections = [];
  for (const sec of (model && model.sections) || []) {
    const body = sec.blocks.flatMap(serializeBlock);
    if (!body.length) continue;
    sections.push(`[Section: ${sectionTitleSafe(sec.title)}]\n${body.join("\n")}`);
  }
  return { text: sections.length ? `${sections.join("\n\n")}\n` : "", sections };
}

module.exports = {
  serializePresentation,
  serializeBlock
};
