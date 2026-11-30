import { describe, expect, it } from "vitest";
import writeXlsxFile from "write-excel-file/node";
import { readXlsxSheets } from "./xlsxReader";
import { parseTradebookCsv, parseTradebookGrid } from "../parsers/tradebookParser";

// Workbooks are generated in memory with write-excel-file (dev dependency) —
// synthetic values only, no fixture files on disk.

/** A 19-digit broker order/trade id — beyond the 15–17 significant digits an IEEE-754 double holds. */
const ORDER_ID_19 = "1300000000000012345";
const ORDER_ID_19_B = "1300000000000012399";

const dateCell = (y: number, m: number, d: number) => ({
  value: new Date(Date.UTC(y, m - 1, d)),
  type: Date,
  format: "yyyy-mm-dd",
});
const dateTimeCell = (y: number, m: number, d: number, hh: number, mm: number, ss: number) => ({
  value: new Date(Date.UTC(y, m - 1, d, hh, mm, ss)),
  type: Date,
  format: "yyyy-mm-dd hh:mm:ss",
});
const textCell = (value: string) => ({ value, type: String });

/** read-excel-file/universal takes a Blob (a File, in the app) — wrap Node's Buffer. */
const asBlob = (buffer: Buffer) => new Blob([new Uint8Array(buffer)]);

async function tradebookWorkbook() {
  const buffer = await writeXlsxFile([
    {
      sheet: "Summary",
      data: [
        ["Client ID", "XX0000"],
        ["Report", "Tradebook"],
      ],
    },
    {
      sheet: "Tradebook",
      data: [
        [
          "symbol",
          "trade_date",
          "trade_type",
          "quantity",
          "price",
          "trade_id",
          "order_id",
          "order_execution_time",
        ],
        [
          "RELIANCE",
          dateCell(2026, 1, 15),
          "buy",
          10,
          2450.5,
          textCell(ORDER_ID_19), // the id stored as TEXT
          Number(ORDER_ID_19), // the same id stored as a NUMBER
          dateTimeCell(2026, 1, 15, 9, 20, 11),
        ],
        [
          "RELIANCE",
          dateCell(2026, 1, 20),
          "sell",
          10,
          2510,
          textCell(ORDER_ID_19_B),
          Number(ORDER_ID_19_B),
          dateTimeCell(2026, 1, 20, 14, 5, 42),
        ],
      ],
    },
  ]).toBuffer();
  return asBlob(buffer);
}

describe("readXlsxSheets", () => {
  it("reads every sheet, in order, as CSV-equivalent string grids", async () => {
    const sheets = await readXlsxSheets(await tradebookWorkbook());
    expect(sheets.map((s) => s.sheet)).toEqual(["Summary", "Tradebook"]);
    expect(sheets[0].grid).toEqual([
      ["Client ID", "XX0000"],
      ["Report", "Tradebook"],
    ]);
    expect(sheets[1].grid[1]).toEqual([
      "RELIANCE",
      "2026-01-15",
      "buy",
      "10",
      "2450.5",
      ORDER_ID_19,
      "1300000000000012300",
      "2026-01-15 09:20:11",
    ]);
  });

  it("19-digit order id: a TEXT cell keeps every digit exactly", async () => {
    const [, tradebook] = await readXlsxSheets(await tradebookWorkbook());
    expect(tradebook.grid[1][5]).toBe(ORDER_ID_19);
    expect(tradebook.grid[2][5]).toBe(ORDER_ID_19_B);
  });

  it("19-digit order id: a NUMERIC cell comes back as the exact digits stored — plain, never exponent form — but the spreadsheet itself could not store all 19", async () => {
    const [, tradebook] = await readXlsxSheets(await tradebookWorkbook());
    const numericId = tradebook.grid[1][6];
    // What the file holds: a numeric cell is an IEEE-754 double, so the
    // spreadsheet (not the reader) already rounded the id when it was saved.
    expect(numericId).toBe(String(Number(ORDER_ID_19)));
    expect(numericId).toMatch(/^\d{19}$/);
    expect(numericId).not.toBe(ORDER_ID_19);
    // Two distinct ids that differ only past the 17th significant digit can
    // even collapse to the same stored number — why exports should keep ids as text.
    expect(tradebook.grid[2][6]).toBe(String(Number(ORDER_ID_19_B)));
  });

  it("feeds parseTradebookGrid exactly what the equivalent CSV would", async () => {
    const [, tradebook] = await readXlsxSheets(await tradebookWorkbook());
    const csv = [
      "symbol,trade_date,trade_type,quantity,price,trade_id,order_id,order_execution_time",
      `RELIANCE,2026-01-15,buy,10,2450.5,${ORDER_ID_19},1300000000000012300,2026-01-15 09:20:11`,
      `RELIANCE,2026-01-20,sell,10,2510,${ORDER_ID_19_B},${String(Number(ORDER_ID_19_B))},2026-01-20 14:05:42`,
    ].join("\n");

    const fromXlsx = parseTradebookGrid(tradebook.grid);
    expect(fromXlsx).toEqual(parseTradebookCsv(csv));
    expect(fromXlsx.status).toBe("ok");
    if (fromXlsx.status === "ok") {
      expect(fromXlsx.rows[0]).toMatchObject({
        executionId: ORDER_ID_19,
        dateISO: "2026-01-15T09:20:11.000Z",
        quantity: 10,
        price: 2450.5,
      });
      expect(fromXlsx.rows[1]).toMatchObject({ side: "sell", dateISO: "2026-01-20T14:05:42.000Z" });
    }
  });

  it("reads a time-only cell as HH:MM:SS", async () => {
    const buffer = await writeXlsxFile([
      ["label", "time"],
      [
        "exec",
        { value: new Date(Date.UTC(1899, 11, 30, 9, 20, 11)), type: Date, format: "hh:mm:ss" },
      ],
    ]).toBuffer();
    const [sheet] = await readXlsxSheets(asBlob(buffer));
    expect(sheet.grid[1]).toEqual(["exec", "09:20:11"]);
  });

  it("rejects bytes that aren't an .xlsx", async () => {
    await expect(readXlsxSheets(new Blob(["not a zip"]))).rejects.toThrow();
  });
});
