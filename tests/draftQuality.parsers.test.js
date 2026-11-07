"use strict";

/**
 * Draft-quality regressions: fee / date / age / vacancy-total parsing in the
 * deterministic labelled-signal pre-pass. Synthetic notices only; no network.
 */

jest.mock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { extractLabelledSignals, feeFacts, ageFacts, vacancyFacts, dateFacts } = require("../server/lib/recruitment/documentIntelligence/labelledSignals");
const { deterministicStageFacts } = require("../server/lib/recruitment/documentIntelligence/structuredAi");

const pages = (...texts) => texts.map((text, i) => ({ page_number: i + 1, text }));

describe("fee parsing", () => {
  test("category amount + Nil row: both rows kept with labels, no single application_fee", () => {
    const out = feeFacts(pages("Application Fee\nGeneral/OBC/EWS: Rs. 100/-\nSC/ST/Female/PwBD/ESM: Nil\nFee payment mode: Online"));
    expect(out.application_fee).toBeUndefined();
    expect(out.category_fee).toEqual([
      expect.objectContaining({ label: "General/OBC/EWS", value: "Rs. 100/-", page: 1 }),
      expect.objectContaining({ label: "SC/ST/Female/PwBD/ESM", value: "Nil", concession: true, evidence: "SC/ST/Female/PwBD/ESM: Nil" })
    ]);
  });

  test("explicit Rs. 0 row is a value, not missing", () => {
    const out = feeFacts(pages("Examination Fee\nUR/OBC : Rs. 500/-\nSC/ST : Rs. 0/-"));
    expect(out.category_fee.map((r) => [r.label, r.value])).toEqual([
      ["UR/OBC", "Rs. 500/-"],
      ["SC/ST", "Rs. 0/-"]
    ]);
    expect(out.application_fee).toBeUndefined();
  });

  test("different category amounts are not collapsed into one fee", () => {
    const out = feeFacts(pages("Application Fee:\nGeneral : Rs. 750/-\nOBC : Rs. 750/-\nSC/ST : Rs. 375/-"));
    expect(out.application_fee).toBeUndefined();
    expect(out.category_fee).toHaveLength(3);
  });

  test("same amount listed for some categories is not generalised to all categories", () => {
    const out = feeFacts(pages("Application Fee\nGeneral/OBC : Rs. 200/-"));
    expect(out.application_fee).toBeUndefined();
    expect(out.category_fee[0]).toMatchObject({ label: "General/OBC", value: "Rs. 200/-" });
  });

  test("a single fee with no category distinction stays application_fee", () => {
    const out = feeFacts(pages("Application Fee: Rs. 100/- (Rupees One Hundred only)"));
    expect(out.application_fee).toMatchObject({ value: "Rs. 100/-" });
  });

  test("wrapped exemption sentence is captured whole; repeated clause de-duplicated", () => {
    const clause =
      "9 Application Fee:\n9.1 Fee payable: ₹100/- (Rupees One Hundred Only).\n9.2 Women candidates and candidates belonging to Scheduled Castes (SC), Scheduled\nTribes (ST) and Ex-Servicemen (ESM) eligible for reservation are exempted from\npayment of fee.";
    const out = feeFacts(pages(clause, `Annexure\n${clause}`));
    expect(out.application_fee).toBeUndefined();
    expect(out.category_fee).toHaveLength(2);
    expect(out.category_fee[0]).toMatchObject({ label: "Fee payable", value: "₹100/-" });
    expect(out.category_fee[1].label).toBe("Fee exemption");
    expect(out.category_fee[1].value).toBe(
      "Women candidates and candidates belonging to Scheduled Castes (SC), Scheduled Tribes (ST) and Ex-Servicemen (ESM) eligible for reservation are exempted from payment of fee."
    );
  });

  test("Hindi concession row (निःशुल्क) is kept", () => {
    const out = feeFacts(pages("आवेदन शुल्क\nसामान्य वर्ग : रु. 300/-\nअनुसूचित जाति/महिला : निःशुल्क"));
    expect(out.category_fee.map((r) => r.value)).toEqual(["रु. 300/-", "निःशुल्क"]);
  });

  test("stage facts keep category rows when there is no single application fee", () => {
    const signals = extractLabelledSignals({ pages: pages("Application Fee\nGeneral/OBC/EWS: Rs. 100/-\nSC/ST/Female: Nil") });
    const { facts } = deterministicStageFacts("NEW_RECRUITMENT", { signals, dates: [], links: [] }, 2026);
    expect(facts.category_fee.map((r) => `${r.label}=${r.value}`)).toEqual(["General/OBC/EWS=Rs. 100/-", "SC/ST/Female=Nil"]);
  });
});

describe("date label disambiguation", () => {
  const schedule = pages(
    "Important Dates\nOnline application start date: 01.11.2026\nLast date for receipt of online applications: 30.11.2026\n" +
      "Last date for online fee payment: 02.12.2026\nLast date for downloading admit card: 10.01.2027\n" +
      "Last date for submission of objections against answer key: 20.02.2027\nLast date for result representation: 01.03.2027"
  );

  test("admit-card / objection / result 'last date' lines do not compete with the application last date", () => {
    const d = dateFacts(schedule);
    expect(d.application_last_date).toMatchObject({ value: "30.11.2026", confidence: "medium" });
    expect(d.application_last_date.ambiguous).toBeUndefined();
    expect(d.admit_card_date).toMatchObject({ value: "10.01.2027" });
  });

  test("two different application last dates stay ambiguous (not picked)", () => {
    const d = dateFacts(pages("Last date for online application (Zone A): 30.11.2026\nLast date for online application (Zone B): 05.12.2026"));
    expect(d.application_last_date).toMatchObject({ ambiguous: true, confidence: "low" });
    expect(d.application_last_date.alternatives).toEqual(["2026-11-30", "2026-12-05"]);
  });

  test("dates without a year are never completed", () => {
    const d = dateFacts(pages("Last date for receipt of online applications: 30 November"));
    expect(d.application_last_date).toBeUndefined();
  });
});

describe("age parsing", () => {
  test("single range + one-line relaxation", () => {
    const a = ageFacts(pages("Age Limit\nAge: 18-25 years as on 01.01.2026.\nAge Relaxation: SC/ST 5 years, OBC 3 years, PwBD 10 years."));
    expect(a.age_minimum.value).toBe("18");
    expect(a.age_maximum.value).toBe("25");
    expect(a.age_relaxation.value).toBe("SC/ST 5 years, OBC 3 years, PwBD 10 years.");
  });

  test("category-specific ranges are relaxation evidence, not the general limit", () => {
    const a = ageFacts(pages("Age Limit\nGeneral: 18-27 years\nOBC: 18-30 years\nSC/ST: 18-32 years"));
    expect(a.age_minimum).toMatchObject({ value: "18" });
    expect(a.age_maximum).toMatchObject({ value: "27" });
    expect(a.age_maximum.ambiguous).toBeUndefined();
    expect(a.age_relaxation.value).toBe("OBC: 18-30 years");
  });

  test("post-wise different limits are ambiguous (left for review)", () => {
    const a = ageFacts(pages("Age Limit\nPost 1 Junior Clerk: 18-27 years\nPost 2 Stenographer: 18-30 years"));
    expect(a.age_maximum).toMatchObject({ ambiguous: true, alternatives: ["27", "30"] });
    expect(a.age_minimum.ambiguous).toBeUndefined();
  });

  test("relaxation table rows with wrapped continuation lines", () => {
    const a = ageFacts(
      pages(
        "Age limit: 18-23 years\n5.1. Permissible relaxations in upper age limit for different categories are as under:\nCode No Category Age-Relaxation Permissible\n1 SC/ ST 5 years\n2 OBC 3 years\n3 Ex-Servicemen 3 years after deduction of the\nmilitary service rendered.\nOther text"
      )
    );
    expect(a.age_relaxation.value).toBe("1 SC/ ST 5 years; 2 OBC 3 years; 3 Ex-Servicemen 3 years after deduction of the military service rendered.");
    expect(a.age_relaxation.evidence.split("\n")).toHaveLength(4);
  });
});

describe("vacancy TOTAL row", () => {
  test("grouped Male | Female table: grand total, not the first group subtotal", () => {
    const v = vacancyFacts(pages("Vacancies\nTotal 3433 2091 5329 2416 10198 23467 269 222 436 189 904 2020 25487"));
    expect(v.vacancy_total).toMatchObject({ value: "25487", confidence: "high", consistency: "category_sum_matches" });
  });

  test("simple category row + total still works", () => {
    const v = vacancyFacts(pages("Total posts\nTotal 100 50 30 20 200"));
    expect(v.vacancy_total).toMatchObject({ value: "200", confidence: "high" });
  });

  test("grouped table without a grand-total column is not marked consistent", () => {
    const v = vacancyFacts(pages("Vacancies\nTotal 10 20 30 5 5 10"));
    expect(v.vacancy_total.confidence).toBe("medium");
    expect(v.vacancy_total.warning).toBe("total_row_does_not_equal_category_sum");
  });
});
