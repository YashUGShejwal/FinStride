import { describe, expect, it } from "vitest";
import { parseMfCasLines } from "./camsCasText";

// Synthetic statement text only — shaped like the lines pdf.js extracts from
// CAMS / KFintech mutual fund CAS PDFs, with made-up folios, ISINs and values.

const DETAILED = [
  "Consolidated Account Statement",
  "01-Apr-2026 To 31-Oct-2026",
  "PORTFOLIO SUMMARY",
  "Mutual Fund Cost Value Market Value",
  "Sample Mutual Fund 59,000.00 62,657.37",
  "Total 59,000.00 62,657.37",
  "Sample Mutual Fund",
  "Folio No: 1234567890 / 0 KYC: OK PAN: OK",
  "128SMPGF-Sample ELSS Tax Saver Fund - Direct Growth (Non-Demat) - ISIN: INF000K01AB1(Advisor: DIRECT) Registrar : KFINTECH",
  "TEST INVESTOR",
  "Nominee 1: TEST NOMINEE",
  "Opening Unit Balance: 100.000",
  "05-Apr-2026 Purchase - SIP 2,000.00 20.500 97.5610 120.500",
  "Closing Unit Balance: 120.500 NAV on 31-Oct-2026: INR 85.1234 Total Cost Value: 9,000.00 Market Value on 31-Oct-2026: INR 10,257.37",
  "Folio No: 9876543 / 21 KYC: OK PAN: OK",
  // Scheme name wrapped over two lines, ISIN on the second.
  "B205RG-Sample Flexi Cap Fund - Growth -",
  "Direct Plan - ISIN: INF000K01CD2(Advisor: ARN-0000) Registrar : CAMS",
  "Opening Unit Balance: 0.000",
  // Figures on separate lines this time, KFintech-style "Valuation on".
  "Closing Unit Balance: 1,000.000",
  "NAV on 31-Oct-2026: INR 52.4000",
  "Total Cost Value: 50,000.00",
  "Valuation on 31-Oct-2026: INR 52,400.00",
  "Other Mutual Fund",
  "Folio No: 5555555 / 0",
  "OTH1-Other Liquid Fund - Regular Growth - ISIN: INF000K01EF3(Advisor: DIRECT) Registrar : CAMS",
  "10-May-2026 Redemption 5,000.00 -4.050 1,234.5678 0.000",
  "Closing Unit Balance: 0.000 NAV on 31-Oct-2026: INR 1,234.5678 Total Cost Value: 0.00 Market Value on 31-Oct-2026: INR 0.00",
  "Page 2 of 2",
];

describe("parseMfCasLines — detailed CAS", () => {
  const result = parseMfCasLines(DETAILED);

  it("reads the layout, the valuation date and every live scheme", () => {
    expect(result.layout).toBe("detailed");
    expect(result.statementDate).toBe("2026-10-31");
    expect(result.schemes).toHaveLength(2);
  });

  it("extracts folio, cleaned name, ISIN, AMC, units, NAV, cost and market value", () => {
    expect(result.schemes[0]).toEqual({
      folio: "1234567890/0",
      schemeName: "Sample ELSS Tax Saver Fund - Direct Growth",
      isin: "INF000K01AB1",
      amc: "Sample Mutual Fund",
      units: 120.5,
      nav: 85.1234,
      costValue: 9000,
      marketValue: 10257.37,
      valuationDate: "2026-10-31",
    });
  });

  it("joins a scheme name wrapped above its ISIN line and reads 'Valuation on' figures", () => {
    expect(result.schemes[1]).toMatchObject({
      folio: "9876543/21",
      schemeName: "Sample Flexi Cap Fund - Growth - Direct Plan",
      isin: "INF000K01CD2",
      units: 1000,
      nav: 52.4,
      costValue: 50000,
      marketValue: 52400,
    });
  });

  it("skips a zero-balance (fully redeemed) folio and counts it", () => {
    expect(result.schemes.some((s) => s.isin === "INF000K01EF3")).toBe(false);
    expect(result.skippedZeroBalance).toBe(1);
  });

  it("derives the market value from units × NAV when no value line is printed", () => {
    const r = parseMfCasLines([
      "Folio No: 111111 / 1",
      "Sample Index Fund - Direct Growth - ISIN: INF000K01JK5 Registrar : CAMS",
      "Closing Unit Balance: 10.000 NAV on 31-Oct-2026: INR 25.5000",
    ]);
    expect(r.schemes[0]).toMatchObject({ units: 10, nav: 25.5, marketValue: 255 });
    expect(r.schemes[0].costValue).toBeUndefined();
  });
});

const SUMMARY = [
  "Consolidated Account Summary",
  "As on 31-Oct-2026",
  "Folio No. Scheme Name Unit Balance NAV Date NAV Cost Value Market Value ISIN Registrar",
  "1234567890/0 128SMPGF-Sample ELSS Tax Saver Fund - Direct Growth 120.500 31-Oct-2026 85.1234 9,000.00 10,257.37 INF000K01AB1 KFINTECH",
  "9876543/21 Sample Flexi Cap Fund - Growth - 1,000.000 31-Oct-2026 52.4000 50,000.00 52,400.00 INF000K01CD2 CAMS",
  "Direct Plan",
  "5555555/0 Other Liquid Fund - Regular Growth 0.000 31-Oct-2026 1,234.5678 0.00 0.00 INF000K01EF3 CAMS",
  "Total 59,000.00 62,657.37",
  "This statement is computer generated and does not require a signature.",
];

describe("parseMfCasLines — summary CAS", () => {
  const result = parseMfCasLines(SUMMARY);

  it("reads one row per live scheme and the 'as on' date", () => {
    expect(result.layout).toBe("summary");
    expect(result.statementDate).toBe("2026-10-31");
    expect(result.schemes.map((s) => s.isin)).toEqual(["INF000K01AB1", "INF000K01CD2"]);
    expect(result.skippedZeroBalance).toBe(1);
  });

  it("tells units, NAV, cost and market value apart by units × NAV, not column order", () => {
    expect(result.schemes[0]).toMatchObject({
      folio: "1234567890/0",
      schemeName: "Sample ELSS Tax Saver Fund - Direct Growth",
      units: 120.5,
      nav: 85.1234,
      costValue: 9000,
      marketValue: 10257.37,
      valuationDate: "2026-10-31",
    });
    // Same figures, value column BEFORE cost and no NAV date (another registrar's order).
    const swapped = parseMfCasLines([
      "Consolidated Account Summary",
      "777777/1 INF000K01LM6 Sample Gilt Fund - Direct Growth 200.000 25.5000 5,100.00 4,800.00 CAMS",
    ]);
    expect(swapped.schemes[0]).toMatchObject({
      folio: "777777/1",
      schemeName: "Sample Gilt Fund - Direct Growth",
      units: 200,
      nav: 25.5,
      marketValue: 5100,
      costValue: 4800,
    });
  });

  it("appends a wrapped name tail on the next line, keeping its dash", () => {
    expect(result.schemes[1].schemeName).toBe("Sample Flexi Cap Fund - Growth - Direct Plan");
  });

  it("joins a name that starts on the line above the figures", () => {
    const r = parseMfCasLines([
      "Folio No. Scheme Name Unit Balance NAV Date NAV Cost Value Market Value ISIN Registrar",
      "1234567890/0 Sample Large & Midcap Fund -",
      "Direct Growth 50.000 31-Oct-2026 100.0000 4,000.00 5,000.00 INF000K01GH4 CAMS",
    ]);
    expect(r.schemes).toEqual([
      expect.objectContaining({
        folio: "1234567890/0",
        schemeName: "Sample Large & Midcap Fund - Direct Growth",
        units: 50,
        marketValue: 5000,
        costValue: 4000,
      }),
    ]);
  });

  it("doesn't double-count a row repeated on a later page", () => {
    const row =
      "1234567890/0 Sample ELSS Tax Saver Fund - Direct Growth 120.500 31-Oct-2026 85.1234 9,000.00 10,257.37 INF000K01AB1 KFINTECH";
    expect(
      parseMfCasLines(["Consolidated Account Summary", row, "Page 2 of 2", row]).schemes,
    ).toHaveLength(1);
  });

  it("returns no schemes (and no throw) for unrelated text", () => {
    expect(parseMfCasLines(["Nothing to see", "Page 1"])).toEqual({
      layout: "summary",
      statementDate: "",
      schemes: [],
      skippedZeroBalance: 0,
    });
  });
});
