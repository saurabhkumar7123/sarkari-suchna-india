"use strict";

/**
 * Prompt text for the external Gemini App / Web.
 * This file does not call Gemini, read an API key, or touch the API automation.
 */
(function (factory) {
  const api = factory();
  if (typeof window !== "undefined") window.GeminiExternalPrompt = api;
  if (typeof module === "object" && module.exports && typeof window === "undefined") module.exports = api;
})(function () {
  const FORMAT_EXAMPLE = [
    "[Section: Short Information]",
    "Organization Name has released a recruitment notification for Post Name.",
    "",
    "[Section: Important Dates]",
    "Application Start : 01/07/2026",
    "Last Date to Apply : 21/07/2026",
    "",
    "[Section: Application Fee]",
    "General / OBC / EWS : 100/-",
    "SC / ST : 0/-",
    "",
    "[Section: Age Limit]",
    "Minimum Age : 21 Years",
    "Maximum Age : 30 Years",
    "",
    "[Section: Vacancy Details | table]",
    "Post Name, UR, EWS, OBC, SC, ST, Total",
    "Clerk, 10, 2, 5, 3, 1, 21",
    "",
    "[Section: Educational Qualification]",
    "Clerk : 12th pass from a recognized board",
    "",
    "[Section: Physical Standard Test]",
    "Male Height : 168 cm",
    "",
    "[Section: Physical Efficiency Test]",
    "Male Race : 4.8 km in 25 minutes",
    "",
    "[Section: Selection Process]",
    "1. Written Examination",
    "2. Physical Standard Test",
    "3. Physical Efficiency Test",
    "",
    "[Section: Exam Pattern | table]",
    "Subject, Questions, Marks, Duration",
    "General Knowledge, 100, 100, 2 Hours",
    "",
    "[Section: Salary Details]",
    "Pay Level : Level-2",
    "Pay Scale : 19900-63200",
    "",
    "[Section: Required Documents]",
    "- Aadhaar Card",
    "- Educational certificate",
    "",
    "[Section: Important Instructions]",
    "Read the notification before applying.",
    "",
    "[Section: Important Links]",
    "Apply Online=https://example.gov.in/apply",
    "Official Website=https://example.gov.in",
    "Notification PDF=https://example.gov.in/notice.pdf",
    "",
    "[Section: FAQ]",
    "Q: What is the last date to apply?",
    "A: 21/07/2026."
  ].join("\n");

  function clip(value, max) {
    return String(value == null ? "" : value)
      .replace(/[\u0000-\u001F]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);
  }

  function buildPrompt(details) {
    const input = details && typeof details === "object" ? details : {};
    const kind = String(input.kind || "").toLowerCase() === "image" ? "image" : "PDF";
    const attachedAs = kind === "image" ? "an image" : "a PDF";
    const fileName = clip(input.fileName, 180);
    const label = clip(input.label, 200);
    const recruitmentId = clip(input.recruitmentId, 20);
    const stage = clip(input.stage, 64);
    const sourceDocumentId = clip(input.sourceDocumentId, 20);
    const identity = [
      "The recruitment notification is attached to this chat as " + attachedAs + ".",
      recruitmentId ? "Recruitment ID (identification only — not a fact source): " + recruitmentId + "." : "",
      stage ? "Selected stage (identification only — not a fact source): " + stage + "." : "",
      fileName
        ? "Attached file name (identification only — not a fact source): " + fileName + "."
        : "No file name was supplied. Read the attachment itself.",
      sourceDocumentId
        ? "Private source document (identification only — not a fact source): #" + sourceDocumentId + "."
        : "",
      label ? "Admin label (identification only — not a fact source): " + label + "." : ""
    ].filter(Boolean);

    return [
      "Read the attached recruitment notification " + kind + " carefully and extract all available recruitment information.",
      "",
      ...identity,
      "",
      "Rules:",
      "- Use only information supported by the attached document.",
      "- Never invent, assume, estimate, translate, or fill gaps from the file name, the admin label, or general knowledge.",
      "- Preserve exact dates, numbers, fees, category-wise vacancies, eligibility, ages, and other printed details. Do not reformat a date into a different style.",
      "- Do not output JSON, markdown, code fences, introductions, summaries, or explanations.",
      "- Output only the complete Generator-ready content, starting with the first [Section: …] line.",
      "- Write each heading on its own line as [Section: Section Name]. That is the Generator section marker.",
      "- Do not generate empty or unsupported sections. If the document has no information for a section, omit that section entirely.",
      "- If the document names a field but does not give its value, write Not Mentioned as that value. Do not use Not Mentioned for a field the document never mentions, and do not create a section whose only content is Not Mentioned.",
      "- Include a section only when the notification contains relevant information for it. Add further [Section: …] sections after the list below when the document has other useful recruitment information (for example How To Apply, Syllabus, or Helpline).",
      "",
      "Look for these sections, in this order, and keep only the ones the document supports:",
      "- Short Information",
      "- Important Dates",
      "- Application Fee",
      "- Age Limit",
      "- Vacancy Details",
      "- Educational Qualification",
      "- Physical Standard Test",
      "- Physical Efficiency Test",
      "- Selection Process",
      "- Exam Pattern",
      "- Salary Details",
      "- Required Documents",
      "- Important Instructions",
      "- Important Links",
      "- FAQ",
      "",
      "Formatting:",
      "- Row-based sections (dates, fees, age, qualification, salary, physical standards, and similar labeled facts) use one field per line: Field Name : Value",
      "- Tables, including category-wise vacancies and exam patterns, use the Generator comma-separated format. Put | table on the section heading. The first line is the header. Each following line is one row. Keep every category column printed in the document. If any cell contains a comma, wrap every cell on that row in double quotes.",
      "- Important Links use one link per line: Link Name=https://...",
      "- FAQ uses one question and answer per pair: Q: … then A: …",
      "- Short Information is a short paragraph taken from the document, not a list of guessed facts.",
      "- Selection Process, Required Documents, and Important Instructions may be short lines or a numbered list copied from the document.",
      "",
      "FORMAT EXAMPLE ONLY. These values are invented so you can see the shape. Do not copy them. Do not output a section from this example unless the attached document supports that section.",
      "",
      FORMAT_EXAMPLE
    ].join("\n");
  }

  return { FORMAT_EXAMPLE: FORMAT_EXAMPLE, buildPrompt: buildPrompt };
});
