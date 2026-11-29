import { describe, expect, it } from "vitest";
import {
  applyMapping,
  categorizeNarration,
  normalizeStatementDate,
  parseStatementAmount,
  parseStatementCsv,
  parseStatementGrid,
  type ParseResult,
} from "./csvStatementParser";
import { csvTextToGrid } from "./grid";

// All fixtures below are SYNTHETIC — shaped like the bank/card exports they're
// named after (preambles, header names, amount conventions) but with made-up
// narrations, references and values. No real statement data lives in this repo.

function expectOk(result: ParseResult) {
  if (result.status !== "ok") {
    throw new Error(`expected status "ok", got "${result.status}"`);
  }
  return result;
}

describe("parseStatementCsv — bank-shaped exports", () => {
  it("HDFC-like: preamble lines, split Withdrawal/Deposit columns, ref column, footer skipped", () => {
    const csv = [
      "HDFC BANK Ltd.,,,,,,",
      "Statement of account,,,,,,",
      "Account No :,XXXXXX0000,,,,,",
      ",,,,,,",
      "Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance",
      '01/04/26,UPI-SWIGGY-SWIGGY@BANK-0000001-PAYMENT,0000400000000001,01/04/26,450.00,,"1,20,550.00"',
      '02/04/26,SALARY APR 2026 ACME CORP,SAL0426,02/04/26,,"85,000.00","2,05,550.00"',
      '03/04/26,NEFT-ZERODHA BROKING LTD,N0001,03/04/26,"10,000.00",,"1,95,550.00"',
      "STATEMENT SUMMARY :-,,,,,,",
    ].join("\n");

    const r = expectOk(parseStatementCsv(csv));
    expect(r.rows).toHaveLength(3);
    expect(r.skippedRows).toBe(1);
    expect(r.rows[0]).toMatchObject({
      dateISO: "2026-04-01T00:00:00.000Z",
      amount: 450,
      direction: "debit",
      refNo: "0000400000000001",
      suggestedCategory: "Dining",
      suggestedType: "expense",
    });
    expect(r.rows[1]).toMatchObject({
      amount: 85000,
      direction: "credit",
      suggestedCategory: "Salary",
    });
    expect(r.rows[2]).toMatchObject({
      amount: 10000,
      direction: "debit",
      suggestedCategory: "Capital Transfer (Out)",
    });
  });

  it("ICICI-like: one Amount (INR) column disambiguated by a Cr/Dr column; Transaction Date beats Value Date", () => {
    const csv = [
      "S No.,Value Date,Transaction Date,Cheque Number,Transaction Remarks,Amount (INR),Cr/Dr,Balance",
      '1,04-Apr-2026,05-Apr-2026,,UPI/NETFLIX/000123,649.00,DR,"10,000.00"',
      '2,06-Apr-2026,06-Apr-2026,,IMPS/UPWORK ESCROW/000999,"25,000.00",CR,"35,000.00"',
    ].join("\n");

    const r = expectOk(parseStatementCsv(csv));
    expect(r.rows[0]).toMatchObject({
      dateISO: "2026-04-05T00:00:00.000Z",
      amount: 649,
      direction: "debit",
      suggestedCategory: "Subscriptions",
    });
    expect(r.rows[1]).toMatchObject({
      amount: 25000,
      direction: "credit",
      suggestedCategory: "Freelance",
    });
  });

  it("SBI-like: 'DD MMM YYYY' dates, exact Debit/Credit columns with blank cells", () => {
    const csv = [
      "Txn Date,Value Date,Description,Ref No./Cheque No.,Debit,Credit,Balance",
      '1 Apr 2026,1 Apr 2026,BY TRANSFER-NEFT*FREELANCE INVOICE 42,REF42, ,"5,000.00","15,000.00"',
      '2 Apr 2026,2 Apr 2026,TO TRANSFER-UPI/DR/ELECTRICITY BILL,REF43,"1,200.00", ,"13,800.00"',
    ].join("\n");

    const r = expectOk(parseStatementCsv(csv));
    expect(r.rows[0]).toMatchObject({
      dateISO: "2026-04-01T00:00:00.000Z",
      amount: 5000,
      direction: "credit",
      refNo: "REF42",
      suggestedCategory: "Freelance",
    });
    expect(r.rows[1]).toMatchObject({
      amount: 1200,
      direction: "debit",
      suggestedCategory: "Fixed Runrate",
    });
  });

  it("card-like: signed Dr/Cr-suffixed Amount, and a 'Credit Limit' column is never bound as a value column", () => {
    const csv = [
      "Date,Transaction Details,Amount,Credit Limit",
      '10/04/2026,AMAZON PRIME,"1,499.00 Dr","2,00,000"',
      '11/04/2026,PAYMENT RECEIVED,"5,000.00 Cr","2,00,000"',
    ].join("\n");

    const r = expectOk(parseStatementCsv(csv));
    expect(r.mapping.amount).toBe(2);
    expect(r.mapping.credit).toBeUndefined();
    expect(r.rows[0]).toMatchObject({
      amount: 1499,
      direction: "debit",
      suggestedCategory: "Subscriptions",
    });
    expect(r.rows[1]).toMatchObject({
      amount: 5000,
      direction: "credit",
      suggestedCategory: "Other",
    });
  });
});

describe("parseStatementCsv — failure modes", () => {
  it("degrades to needs-mapping with the raw grid for an unrecognized CSV", () => {
    const r = parseStatementCsv("a,b,c\n1,2,3\n4,5,6");
    expect(r.status).toBe("needs-mapping");
  });

  it("errors on an empty file and on a header with no transaction rows", () => {
    expect(parseStatementCsv("").status).toBe("error");
    expect(parseStatementCsv("Date,Narration,Amount\n").status).toBe("error");
  });
});

describe("parseStatementGrid", () => {
  it("returns exactly what parseStatementCsv returns for the same content", () => {
    const csv = [
      "Date,Narration,Amount",
      "01/04/2026,SWIGGY,-250.00",
      "02/04/2026,SALARY,50000",
    ].join("\n");
    expect(parseStatementGrid(csvTextToGrid(csv))).toEqual(parseStatementCsv(csv));
  });
});

describe("applyMapping (manual mapping path)", () => {
  it("extracts rows from an explicit column mapping, signed amount deciding direction", () => {
    const grid = [
      ["d", "n", "v"],
      ["01/04/2026", "COFFEE", "-120"],
      ["02/04/2026", "REFUND", "80"],
      ["--", "footer", ""],
    ];
    const { rows, skippedRows } = applyMapping(grid, 0, { date: 0, narration: 1, amount: 2 });
    expect(rows.map((r) => [r.amount, r.direction])).toEqual([
      [120, "debit"],
      [80, "credit"],
    ]);
    expect(skippedRows).toBe(1);
  });
});

describe("normalizeStatementDate", () => {
  it.each([
    ["2026-04-01", "2026-04-01T00:00:00.000Z"],
    ["2026/4/1", "2026-04-01T00:00:00.000Z"],
    // A trailing time is ignored — this is the shape xlsx date-time cells are converted to.
    ["2026-04-01 09:30:00", "2026-04-01T00:00:00.000Z"],
    ["01-Apr-2026", "2026-04-01T00:00:00.000Z"],
    ["1 APR 26", "2026-04-01T00:00:00.000Z"],
    ["01/04/2026", "2026-04-01T00:00:00.000Z"],
    ["01-04-26", "2026-04-01T00:00:00.000Z"],
    ["01.04.2026", "2026-04-01T00:00:00.000Z"],
  ])("parses %s", (raw, expected) => {
    expect(normalizeStatementDate(raw)).toBe(expected);
  });

  it.each([
    ["31/02/2026"], // impossible day
    ["21/08/202"], // typo'd year
    ["Opening Balance"],
    [""],
    // An ISO "T" separator is NOT accepted: the day must be followed by a word
    // boundary. src/lib/importers/cells.ts formats xlsx date-times with a SPACE
    // for exactly this reason.
    ["2026-04-01T09:30:00"],
  ])("rejects %s", (raw) => {
    expect(normalizeStatementDate(raw)).toBeNull();
  });
});

describe("parseStatementAmount", () => {
  it.each([
    ["1,23,456.78", 123456.78],
    ["₹2,500", 2500],
    ["(500.00)", -500],
    ["-1200", -1200],
    ["1,234.00Cr", 1234],
    ["450.00 Dr", -450],
    ["INR 99", 99],
    ["Rs. 10", 10],
  ])("parses %s", (raw, expected) => {
    expect(parseStatementAmount(raw)).toBe(expected);
  });

  it.each([["-"], ["--"], [""], ["abc"], ["1.234,56"]])("rejects %s", (raw) => {
    expect(parseStatementAmount(raw)).toBeNull();
  });
});

describe("categorizeNarration", () => {
  it("uses token-bounded keywords so substrings don't false-hit", () => {
    // "ola" inside CHOLAMANDALAM and "emi" inside PREMIUM must not match.
    expect(categorizeNarration("CHOLAMANDALAM INVESTMENT", "debit")).toEqual({
      category: "Other",
      type: "expense",
    });
    expect(categorizeNarration("PREMIUM PAYMENT", "debit")).toEqual({
      category: "Other",
      type: "expense",
    });
  });

  it("lets direction pick the income vs expense rule table", () => {
    expect(categorizeNarration("ZERODHA PAYOUT", "credit")).toEqual({
      category: "Capital Transfer (In)",
      type: "income",
    });
    expect(categorizeNarration("ZERODHA FUNDS", "debit")).toEqual({
      category: "Capital Transfer (Out)",
      type: "expense",
    });
  });
});
