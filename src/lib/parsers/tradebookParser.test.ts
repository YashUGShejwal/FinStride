import { describe, expect, it } from "vitest";
import {
  applyTradeMapping,
  buildManualTradeMapping,
  cleanTicker,
  parseTradebookCsv,
  parseTradebookGrid,
  suggestTradeColumns,
  type TradeParseResult,
} from "./tradebookParser";
import { csvTextToGrid } from "./grid";

// All fixtures below are SYNTHETIC — shaped like the broker exports they're
// named after (header names, column order, date/time conventions) but with
// made-up symbols, ids and values. No real tradebook data lives in this repo.

function expectOk(result: TradeParseResult) {
  if (result.status !== "ok") {
    throw new Error(`expected status "ok", got "${result.status}"`);
  }
  return result;
}

describe("parseTradebookCsv — broker-shaped exports", () => {
  it("Zerodha-like: date-only trade_date refined by order_execution_time, trade_id as execution id", () => {
    const csv = [
      "symbol,isin,trade_date,exchange,segment,series,trade_type,auction,quantity,price,trade_id,order_id,order_execution_time",
      "RELIANCE,INE000A01001,2026-01-15,NSE,EQ,EQ,buy,false,10,2450.50,55001,1100000001,2026-01-15T09:20:11",
      "RELIANCE,INE000A01001,2026-01-20,NSE,EQ,EQ,sell,false,10,2510.00,55002,1100000002,2026-01-20T14:05:42",
    ].join("\n");

    const r = expectOk(parseTradebookCsv(csv));
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0]).toMatchObject({
      symbol: "RELIANCE",
      side: "buy",
      quantity: 10,
      price: 2450.5,
      executionId: "55001",
      charges: 0,
      dateISO: "2026-01-15T09:20:11.000Z",
    });
    expect(r.rows[1]).toMatchObject({
      side: "sell",
      price: 2510,
      dateISO: "2026-01-20T14:05:42.000Z",
    });
    // "segment" must never be bound as the symbol column.
    expect(r.mapping.symbol).toBe(0);
  });

  it("Groww-like: Stock Name as symbol, Execution Date beats Order Date, combined Charges is not double-counted", () => {
    const csv = [
      "Stock Name,Order Date,Execution Date,Type,Quantity,Price,Charges,STT,GST",
      'Tata Motors,14-01-2026,15-01-2026,BUY,5,"₹1,020.00",15.25,1.02,2.70',
    ].join("\n");

    const r = expectOk(parseTradebookCsv(csv));
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({
      symbol: "TATA MOTORS",
      side: "buy",
      quantity: 5,
      price: 1020,
      charges: 15.25, // the "Charges" total alone — NOT 15.25 + STT + GST
      dateISO: "2026-01-15T00:00:00.000Z",
    });
    expect(r.rows[0].executionId).toBeUndefined();
  });

  it("Dhan-like: 'Name' symbol column, date+time combined in 'Trade Time'", () => {
    const csv = [
      "Name,Trade Time,Buy/Sell,Qty,Avg Price,Exchange Trade ID",
      "INFY,15/01/2026 10:31:05,Sell,3,1500.5,T-778",
    ].join("\n");

    const r = expectOk(parseTradebookCsv(csv));
    expect(r.rows[0]).toMatchObject({
      symbol: "INFY",
      side: "sell",
      quantity: 3,
      price: 1500.5,
      executionId: "T-778",
      dateISO: "2026-01-15T10:31:05.000Z",
    });
  });

  it("sums itemized charge columns when there's no combined total", () => {
    const csv = [
      "Symbol,Date,Side,Qty,Price,Brokerage,STT,Stamp Duty,GST",
      "SBIN,2026-02-02,BUY,10,600,20,6,0.9,3.6",
    ].join("\n");

    const r = expectOk(parseTradebookCsv(csv));
    expect(r.rows[0].charges).toBeCloseTo(30.5, 10);
  });

  it("scans past an account-info preamble, cleans tickers, and counts footer rows as skipped", () => {
    const csv = [
      "Client ID,XX0000",
      "Tradebook for Equity,,",
      "From,2026-01-01,To,2026-01-31",
      ",,,,",
      "symbol,trade_date,trade_type,quantity,price",
      "NSE:HDFCBANK-EQ,2026-01-05,BUY,2,1650",
      "BSE:ITC-BE,2026-01-06,s,4,450.25",
      "Total,,,6,",
    ].join("\n");

    const r = expectOk(parseTradebookCsv(csv));
    expect(r.headers[0]).toBe("symbol");
    expect(r.rows.map((row) => [row.symbol, row.side])).toEqual([
      ["HDFCBANK", "buy"],
      ["ITC", "sell"],
    ]);
    expect(r.skippedRows).toBe(1);
  });

  it("accepts buy/sell synonyms and skips rows whose side it can't read", () => {
    const csv = [
      "Symbol,Date,Side,Qty,Price",
      "AAA,2026-03-01,Bought,1,10",
      "BBB,2026-03-01,Sold,1,10",
      "CCC,2026-03-01,LONG,1,10",
      "DDD,2026-03-01,short,1,10",
      "EEE,2026-03-01,B,1,10",
      "FFF,2026-03-01,Purchase,1,10",
    ].join("\n");

    const r = expectOk(parseTradebookCsv(csv));
    expect(r.rows.map((row) => row.side)).toEqual(["buy", "sell", "buy", "sell", "buy"]);
    expect(r.skippedRows).toBe(1);
  });
});

describe("parseTradebookCsv — failure modes", () => {
  it("refuses a header where one cell would bind as both price and side ('Rate Type')", () => {
    const csv = [
      "Symbol,Date,Rate Type,Quantity",
      "AAA,2026-03-01,buy,1",
      "BBB,2026-03-02,sell,1",
    ].join("\n");
    expect(parseTradebookCsv(csv).status).toBe("needs-mapping");
  });

  it("degrades to needs-mapping with the raw grid for an unrecognized CSV", () => {
    const r = parseTradebookCsv("foo,bar,baz\n1,2,3\n4,5,6");
    expect(r.status).toBe("needs-mapping");
    if (r.status === "needs-mapping") {
      expect(r.headers).toEqual(["foo", "bar", "baz"]);
      expect(r.grid).toHaveLength(3);
    }
  });

  it("errors on an empty file and on a header with no data rows", () => {
    expect(parseTradebookCsv("").status).toBe("error");
    expect(parseTradebookCsv("symbol,trade_date,trade_type,quantity,price\n").status).toBe("error");
  });
});

describe("parseTradebookGrid", () => {
  it("returns exactly what parseTradebookCsv returns for the same content", () => {
    const csv = [
      "symbol,trade_date,trade_type,quantity,price",
      "AAA,2026-01-05,buy,2,100",
      "AAA,2026-01-06,sell,2,110",
    ].join("\n");
    expect(parseTradebookGrid(csvTextToGrid(csv))).toEqual(parseTradebookCsv(csv));
  });

  it("errors on an empty grid", () => {
    expect(parseTradebookGrid([]).status).toBe("error");
  });
});

describe("applyTradeMapping (manual mapping path)", () => {
  it("extracts rows from an explicit column mapping", () => {
    const grid = [
      ["when", "what", "dir", "n", "px"],
      ["2026-04-01", "NSE:TCS-EQ", "BUY", "1", "3,500.00"],
      ["not a date", "TCS", "SELL", "1", "3600"],
    ];
    const { rows, skippedRows } = applyTradeMapping(grid, 0, {
      date: 0,
      symbol: 1,
      side: 2,
      quantity: 3,
      price: 4,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      symbol: "TCS",
      side: "buy",
      quantity: 1,
      price: 3500,
      charges: 0,
    });
    expect(skippedRows).toBe(1);
  });

  // A header auto-detection can't read ("Scrip" isn't a symbol synonym), so
  // the user maps it by hand — including the optional id, charges and time.
  const MANUAL_GRID = [
    ["Scrip", "Day", "B/S", "Qty", "Rate", "Order No", "Brokerage", "GST", "Order Time"],
    ["AAA", "2026-04-01", "S", "5", "110.00", "9000000000000000002", "20.00", "3.60", "14:05:42"],
    ["AAA", "2026-04-01", "B", "5", "100.00", "9000000000000000001", "20.00", "3.60", "09:20:11"],
  ];

  it("needs manual mapping for that header in the first place", () => {
    expect(parseTradebookGrid(MANUAL_GRID).status).toBe("needs-mapping");
  });

  it("preserves the order/trade id, summed charges and execution time from a manual mapping", () => {
    const built = buildManualTradeMapping({
      symbol: 0,
      date: 1,
      side: 2,
      quantity: 3,
      price: 4,
      executionId: 5,
      chargeColumns: [6, 7],
      executionTime: 8,
    });
    if (!built.ok) throw new Error(built.reason);
    const { rows } = applyTradeMapping(MANUAL_GRID, 0, built.mapping);
    expect(rows.map((r) => [r.side, r.executionId, r.charges, r.dateISO])).toEqual([
      ["sell", "9000000000000000002", 23.6, "2026-04-01T14:05:42.000Z"],
      ["buy", "9000000000000000001", 23.6, "2026-04-01T09:20:11.000Z"],
    ]);
    // Same-day fills now sort buy-then-sell by time — what FIFO reconciliation relies on.
    const ordered = [...rows].sort((a, b) => a.dateISO.localeCompare(b.dateISO));
    expect(ordered.map((r) => r.side)).toEqual(["buy", "sell"]);
  });

  it("pre-fills the mapper from the header, optional columns included", () => {
    expect(suggestTradeColumns(MANUAL_GRID[0])).toEqual({
      symbol: undefined,
      date: undefined,
      side: undefined,
      quantity: 3,
      price: 4,
      executionId: 5,
      executionTime: 8,
      chargeColumns: [6, 7],
    });
    expect(
      suggestTradeColumns(["Symbol", "Date", "Side", "Qty", "Price", "Order ID", "Charges"]),
    ).toMatchObject({ symbol: 0, date: 1, side: 2, quantity: 3, price: 4, executionId: 5, chargeColumns: [6] });
  });

  it("rejects missing, shared or clashing column picks", () => {
    const core = { symbol: 0, date: 1, side: 2, quantity: 3, price: 4 };
    expect(buildManualTradeMapping({ ...core, price: undefined }).ok).toBe(false);
    expect(buildManualTradeMapping({ ...core, price: 3 }).ok).toBe(false);
    expect(buildManualTradeMapping({ ...core, chargeColumns: [4] }).ok).toBe(false);
    expect(buildManualTradeMapping({ ...core, executionId: 5, executionTime: 5 }).ok).toBe(false);
    expect(buildManualTradeMapping({ ...core, chargeColumns: [6, 6] })).toEqual({
      ok: true,
      mapping: { ...core, executionId: undefined, chargeColumns: [6], executionTime: undefined },
    });
  });
});

describe("cleanTicker", () => {
  it("strips exchange prefixes and equity series suffixes", () => {
    expect(cleanTicker("nse:reliance-eq")).toBe("RELIANCE");
    expect(cleanTicker("BSE:ITC-BE")).toBe("ITC");
    expect(cleanTicker("NFO:NIFTY26JAN24500CE")).toBe("NIFTY26JAN24500CE");
    expect(cleanTicker("  tcs  ")).toBe("TCS");
  });

  it("caps runaway values at 24 characters", () => {
    expect(cleanTicker("A".repeat(40))).toHaveLength(24);
  });
});
