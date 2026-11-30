import { describe, expect, it } from "vitest";
import writeXlsxFile from "write-excel-file/node";
import { detectImport } from "./detect";
import { stashImportFile, takeImportFile } from "./handoff";
import { LEGACY_XLS_REASON } from "./readImportFile";

// Synthetic files only.

const csvFile = (lines: string[], name = "export.csv") =>
  new File([lines.join("\n")], name, { type: "text/csv" });

describe("detectImport", () => {
  it("routes a broker tradebook CSV to the tradebook importer", async () => {
    const r = await detectImport(
      csvFile([
        "symbol,trade_date,trade_type,quantity,price",
        "AAA,2026-01-05,buy,2,100",
        "AAA,2026-01-06,sell,2,110",
      ]),
    );
    expect(r).toMatchObject({ kind: "tradebook", format: "csv", sheet: null, rowCount: 2 });
  });

  it("routes a bank statement CSV to the statement importer", async () => {
    const r = await detectImport(
      csvFile([
        "Date,Narration,Withdrawal Amt.,Deposit Amt.",
        "01/04/2026,SWIGGY,250.00,",
        "02/04/2026,SALARY,,50000",
      ]),
    );
    expect(r).toMatchObject({ kind: "statement", format: "csv", rowCount: 2 });
  });

  it("prefers tradebook when a file satisfies both parsers", async () => {
    // Has a narration-ish "Remarks" + "Amount" (statement-shaped) AND the
    // full symbol/side/qty/price set (tradebook-shaped).
    const r = await detectImport(
      csvFile([
        "Date,Symbol,Side,Qty,Price,Amount,Remarks",
        "2026-01-05,AAA,BUY,2,100,200,first fill",
        "2026-01-06,AAA,SELL,2,110,220,second fill",
      ]),
    );
    expect(r.kind).toBe("tradebook");
  });

  it("finds the tradebook sheet inside a multi-sheet .xlsx", async () => {
    const buffer = await writeXlsxFile([
      { sheet: "Summary", data: [["Client ID", "XX0000"]] },
      {
        sheet: "Trades",
        data: [
          ["symbol", "trade_date", "trade_type", "quantity", "price"],
          ["AAA", "2026-01-05", "buy", 2, 100],
        ],
      },
    ]).toBuffer();
    const r = await detectImport(new File([new Uint8Array(buffer)], "tradebook.xlsx"));
    expect(r).toMatchObject({ kind: "tradebook", format: "xlsx", sheet: "Trades", rowCount: 1 });
  });

  it("routes PDFs to the eCAS importer — by extension or by %PDF- signature", async () => {
    expect((await detectImport(new File(["%PDF-1.7 …"], "ecas.pdf"))).kind).toBe("ecas");
    expect((await detectImport(new File(["%PDF-1.4 …"], "download"))).kind).toBe("ecas");
  });

  it("reports an unrecognized CSV as unknown, so the user can choose", async () => {
    const r = await detectImport(csvFile(["foo,bar", "1,2", "3,4"]));
    expect(r).toMatchObject({ kind: "unknown", format: "csv" });
  });

  it("marks .xls, JSON backups and other files unsupported with a hint", async () => {
    expect(await detectImport(new File(["x"], "old.xls"))).toEqual({
      kind: "unsupported",
      reason: LEGACY_XLS_REASON,
    });
    const json = await detectImport(
      new File(["{}"], "finstride-backup.json", { type: "application/json" }),
    );
    expect(json.kind).toBe("unsupported");
    expect(json.reason).toMatch(/Settings/);
    expect((await detectImport(new File(["x"], "photo.png", { type: "image/png" }))).kind).toBe(
      "unsupported",
    );
  });
});

describe("import hand-off slot", () => {
  it("hands a stashed file to the matching kind exactly once", () => {
    const file = new File(["x"], "t.csv");
    stashImportFile("tradebook", file);
    expect(takeImportFile("statement")).toBeNull(); // other kinds don't consume it
    expect(takeImportFile("tradebook")).toBe(file);
    expect(takeImportFile("tradebook")).toBeNull(); // take-once
  });

  it("keeps only the latest stash", () => {
    const first = new File(["1"], "a.csv");
    const second = new File(["2"], "b.pdf");
    stashImportFile("tradebook", first);
    stashImportFile("ecas", second);
    expect(takeImportFile("tradebook")).toBeNull();
    expect(takeImportFile("ecas")).toBe(second);
  });
});
