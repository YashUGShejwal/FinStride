import { describe, expect, it } from "vitest";
import { analyzeCasLines } from "./casAnalysis";
import { detectStatementKind } from "./ecasText";

// Synthetic statement text only — made-up ids, names and values.

const NSDL_ECAS = [
  "NSDL Consolidated Account Statement",
  "CAS Summary as on 31-Oct-2026",
  "Demat Account held with ZERODHA BROKING LIMITED",
  "DP ID: IN000000 Client ID: 00000000",
  "Total Value 1,24,505.00",
  // An eCAS's MF section carries RTA-looking text too — the DP/Client ID must still win.
  "Mutual Fund Folios",
  "Folio No 1234567 Sample Flexi Cap Fund INF000K01CD2 Registrar: CAMS",
  "Total Mutual Fund Value 52,400.00",
];

const CAMS_CAS = [
  "Consolidated Account Statement",
  "01-Apr-2026 To 31-Oct-2026",
  "Bank: DHANLAXMI BANK A/c XXXXXX1234",
  "Groww Mutual Fund",
  "Folio No: 1234567890 / 0 KYC: OK PAN: OK",
  "GRW1-Groww Sample Flexi Cap Fund - Direct Growth - ISIN: INF000K01AB1(Advisor: DIRECT) Registrar : CAMS",
  "Closing Unit Balance: 120.500 NAV on 31-Oct-2026: INR 85.1234 Total Cost Value: 9,000.00 Market Value on 31-Oct-2026: INR 10,257.37",
];

const KFIN_SUMMARY = [
  "Consolidated Account Summary",
  "As on 31-Oct-2026",
  "1234567890/0 Sample ELSS Tax Saver Fund - Direct Growth 120.500 31-Oct-2026 85.1234 9,000.00 10,257.37 INF000K01AB1 KFINTECH",
];

describe("detectStatementKind", () => {
  it("classifies a depository eCAS — even one whose MF section mentions folios, ISINs and CAMS", () => {
    expect(detectStatementKind(NSDL_ECAS)).toBe("nsdl_cdsl_ecas");
    expect(detectStatementKind(["CDSL", "BO ID: 1200000000000000", "Total Value 10,000.00"])).toBe(
      "nsdl_cdsl_ecas",
    );
  });

  it("classifies CAMS detailed and KFintech summary statements as an MF CAS", () => {
    expect(detectStatementKind(CAMS_CAS)).toBe("cams_kfintech_cas");
    expect(detectStatementKind(KFIN_SUMMARY)).toBe("cams_kfintech_cas");
  });

  it("stays on the eCAS path when there's only one weak RTA hint", () => {
    expect(detectStatementKind(["Some statement", "Folio No 123", "Total 1,000.00"])).toBe(
      "nsdl_cdsl_ecas",
    );
  });
});

describe("analyzeCasLines", () => {
  it("routes an eCAS to broker holdings + one MF total", () => {
    const r = analyzeCasLines(NSDL_ECAS);
    expect(r.statementKind).toBe("nsdl_cdsl_ecas");
    expect(r.statementDate).toBe("2026-10-31");
    expect(r.schemes).toEqual([]);
    expect(r.holdings.map((h) => h.sourceName)).toEqual(["Zerodha", "Mutual Funds"]);
  });

  it("routes an MF CAS to per-scheme rows and never runs broker aliases on it", () => {
    const r = analyzeCasLines(CAMS_CAS);
    expect(r.statementKind).toBe("cams_kfintech_cas");
    expect(r.mfLayout).toBe("detailed");
    // "Groww Mutual Fund" and "DHANLAXMI BANK" must not become broker holdings.
    expect(r.holdings).toEqual([]);
    expect(r.schemes).toEqual([
      expect.objectContaining({
        amc: "Groww Mutual Fund",
        schemeName: "Groww Sample Flexi Cap Fund - Direct Growth",
        marketValue: 10257.37,
      }),
    ]);
  });
});
