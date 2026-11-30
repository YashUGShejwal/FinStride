import { describe, expect, it } from "vitest";
import {
  detectStatementDate,
  extractBrokerHoldings,
  extractMutualFundTotal,
  matchBrokerAlias,
} from "./ecasText";

// Synthetic statement text only — shaped like lines pdf.js extracts from a
// CDSL/NSDL eCAS, with made-up ids and values.

describe("detectStatementDate", () => {
  it("prefers a 'CAS Summary as on' date", () => {
    expect(
      detectStatementDate([
        "NSDL Consolidated Account Statement",
        "CAS Summary as on 31-Oct-2026",
        "Page 1 of 3",
      ]),
    ).toBe("2026-10-31");
  });

  it("reads 'Statement as of' dates", () => {
    expect(detectStatementDate(["Statement as of 15/09/2026"])).toBe("2026-09-15");
  });

  it("finds an end-of-period date on a line that isn't the last line (regression: `$` without the multiline flag)", () => {
    expect(
      detectStatementDate([
        "Consolidated Account Statement",
        "Period: 01-Apr-2026 to 30-Sep-2026",
        "Page 1 of 4",
      ]),
    ).toBe("2026-09-30");
  });

  it("skips a date-shaped match that doesn't normalize and keeps looking", () => {
    expect(
      detectStatementDate(["Helpline: 1800-22 5577 99", "Period: 01-Apr-2026 to 30-Sep-2026"]),
    ).toBe("2026-09-30");
  });

  it("returns an empty string when there's no date", () => {
    expect(detectStatementDate(["No dates here", "Page 1"])).toBe("");
  });
});

describe("extractBrokerHoldings", () => {
  it("takes the value from a keyword line in the window after a broker mention", () => {
    expect(
      extractBrokerHoldings([
        "Demat Account held with ZERODHA BROKING LIMITED",
        "DP Id: IN000000 Client Id: 0000",
        "ISIN Security Qty Price Value",
        "INE000A01001 SAMPLECO 10 2,450.50 24,505.00",
        "Total Value 1,24,505.00",
      ]),
    ).toEqual([{ sourceName: "Zerodha", amount: 124505, category: "equity_swing" }]);
  });

  it("tags a holding as long-term ETF when its window mentions an ETF", () => {
    expect(
      extractBrokerHoldings([
        "Demat Account held with GROWW (NEXTBILLION TECHNOLOGY)",
        "SAMPLEBEES ETF 100 250.00 25,000.00",
        "Portfolio Value 25,000.00",
      ]),
    ).toEqual([{ sourceName: "Groww", amount: 25000, category: "long_term_etf" }]);
  });

  it("numbers repeat mentions of the same broker", () => {
    const holdings = extractBrokerHoldings([
      "ZERODHA BROKING LTD",
      "Total Value 10,000.00",
      "ZERODHA BROKING LTD",
      "Total Value 20,000.00",
    ]);
    expect(holdings.map((h) => [h.sourceName, h.amount])).toEqual([
      ["Zerodha", 10000],
      ["Zerodha (2)", 20000],
    ]);
  });

  it("ignores a broker mention with no value nearby", () => {
    expect(extractBrokerHoldings(["Zerodha is a SEBI registered stock broker"])).toEqual([]);
  });

  it("doesn't read 'Dhanlaxmi' as the Dhan broker (regression: substring alias match)", () => {
    expect(
      extractBrokerHoldings(["Bank Account: DHANLAXMI BANK LTD", "Total Value 50,000.00"]),
    ).toEqual([]);
  });
});

describe("matchBrokerAlias", () => {
  it("matches aliases only as whole words", () => {
    expect(matchBrokerAlias("Dhanlaxmi Bank")).toBeNull();
    expect(matchBrokerAlias("DHAN (RAISE FINANCIAL SERVICES)")).toBe("Dhan");
    expect(matchBrokerAlias("Demat with Dhan")).toBe("Dhan");
    expect(matchBrokerAlias("Grower Mutual Fund")).toBeNull();
  });

  it("keeps multi-word and legal-entity aliases working", () => {
    expect(matchBrokerAlias("ANGEL  ONE LIMITED")).toBe("Angel One");
    expect(matchBrokerAlias("HDFC SEC LTD")).toBe("HDFC Securities");
    expect(matchBrokerAlias("HDFC Securities Ltd")).toBe("HDFC Securities");
    expect(matchBrokerAlias("RKSV Securities")).toBe("Upstox");
  });
});

describe("extractMutualFundTotal", () => {
  it("prefers an explicit mutual-fund total line", () => {
    expect(
      extractMutualFundTotal([
        "Mutual Fund Folios",
        "Scheme Name Units NAV Value",
        "SAMPLE Flexi Cap Fund 100.000 55.1234 5,512.34",
        "Total Mutual Fund Value 15,512.34",
      ]),
    ).toEqual({ sourceName: "Mutual Funds", amount: 15512.34, category: "mutual_funds" });
  });

  it("falls back to the largest amount in the section window", () => {
    expect(
      extractMutualFundTotal(["Scheme Name", "ABC Fund 1,000.00", "DEF Fund 2,500.00"])?.amount,
    ).toBe(2500);
  });

  it("returns null when there's no mutual-fund section", () => {
    expect(extractMutualFundTotal(["Equity holdings only", "Total Value 1,000.00"])).toBeNull();
  });
});
