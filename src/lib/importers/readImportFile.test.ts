import { describe, expect, it } from "vitest";
import writeXlsxFile from "write-excel-file/node";
import {
  classifyImportFile,
  LEGACY_XLS_REASON,
  pickBestSheet,
  readImportSheets,
} from "./readImportFile";
import { parseTradebookGrid } from "../parsers/tradebookParser";
import { parseStatementGrid } from "../parsers/csvStatementParser";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

describe("classifyImportFile", () => {
  it.each([
    [{ name: "tradebook.CSV", type: "application/vnd.ms-excel" }, "csv"], // Windows + Excel MIME quirk
    [{ name: "statement.txt", type: "text/plain" }, "csv"],
    [{ name: "tradebook.xlsx", type: "" }, "xlsx"],
    [{ name: "download", type: XLSX_MIME }, "xlsx"],
    [{ name: "old.xls", type: "application/vnd.ms-excel" }, "xls"],
    [{ name: "ecas.pdf", type: "" }, "pdf"],
    [{ name: "backup.json", type: "application/json" }, "json"],
    [{ name: "photo.png", type: "image/png" }, "other"],
  ])("%o → %s", (file, expected) => {
    expect(classifyImportFile(file)).toBe(expected);
  });
});

describe("readImportSheets", () => {
  it("reads a CSV as one sheet-less grid", async () => {
    const r = await readImportSheets(new File(["a,b\n1,2"], "x.csv", { type: "text/csv" }));
    expect(r).toEqual({
      status: "ok",
      format: "csv",
      sheets: [
        {
          sheet: null,
          grid: [
            ["a", "b"],
            ["1", "2"],
          ],
        },
      ],
    });
  });

  it("reads an .xlsx through the lazily-imported reader, dropping empty sheets", async () => {
    const buffer = await writeXlsxFile([
      { sheet: "Empty", data: [[null]] },
      {
        sheet: "Data",
        data: [
          ["a", "b"],
          [1, 2],
        ],
      },
    ]).toBuffer();
    const r = await readImportSheets(
      new File([new Uint8Array(buffer)], "book.xlsx", { type: XLSX_MIME }),
    );
    expect(r).toEqual({
      status: "ok",
      format: "xlsx",
      sheets: [
        {
          sheet: "Data",
          grid: [
            ["a", "b"],
            ["1", "2"],
          ],
        },
      ],
    });
  });

  it("turns an unreadable .xlsx into an error result instead of throwing", async () => {
    const r = await readImportSheets(new File(["not a zip"], "broken.xlsx"));
    expect(r.status).toBe("error");
  });

  it("rejects legacy .xls with a re-save hint", async () => {
    expect(await readImportSheets(new File(["x"], "old.xls"))).toEqual({
      status: "error",
      reason: LEGACY_XLS_REASON,
    });
  });

  it("rejects non-tabular files", async () => {
    expect((await readImportSheets(new File(["{}"], "backup.json"))).status).toBe("error");
  });
});

describe("pickBestSheet", () => {
  const summary = { sheet: "Summary", grid: [["Client ID", "XX0000"]] };
  const trades = {
    sheet: "Trades",
    grid: [
      ["symbol", "trade_date", "trade_type", "quantity", "price"],
      ["AAA", "2026-01-05", "buy", "2", "100"],
    ],
  };

  it("picks the sheet the parser can read, wherever it sits in the workbook", () => {
    const { result, sheet } = pickBestSheet([summary, trades], parseTradebookGrid);
    expect(sheet).toBe("Trades");
    expect(result.status).toBe("ok");
  });

  it("falls back to the largest sheet's needs-mapping result when no sheet auto-detects", () => {
    const big = {
      sheet: "Big",
      grid: [
        ["x", "y"],
        ["1", "2"],
        ["3", "4"],
      ],
    };
    const small = {
      sheet: "Small",
      grid: [
        ["p", "q"],
        ["5", "6"],
      ],
    };
    const { result, sheet } = pickBestSheet([small, big], parseStatementGrid);
    expect(sheet).toBe("Big");
    expect(result.status).toBe("needs-mapping");
  });

  it("returns the parser's error for an empty sheet list", () => {
    expect(pickBestSheet([], parseTradebookGrid).result.status).toBe("error");
  });
});
