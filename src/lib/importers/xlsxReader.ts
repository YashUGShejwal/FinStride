/**
 * .xlsx → string grids, via read-excel-file.
 *
 * THE ONLY MODULE THAT IMPORTS read-excel-file. Like ecasParser.ts with
 * pdfjs-dist, it must never be imported statically from UI/route code — it is
 * only ever reached through `await import("./xlsxReader")` in
 * readImportFile.ts, so the library lands in its own lazy chunk and stays out
 * of the route bundles and the SSR server bundle. (Deliberately NOT the npm
 * `xlsx` package — unpatched advisories and a much heavier bundle.)
 *
 * The `/universal` entry reads a Blob / ArrayBuffer / typed array in both the
 * browser and Node, so this exact code path also runs under Vitest.
 */

import readExcelFile from "read-excel-file/universal";
import { cellToString, rawNumber } from "./cells";

export type XlsxSheetGrid = { sheet: string; grid: string[][] };

/**
 * Read every sheet of a workbook into a CSV-equivalent string grid. Throws on
 * a file that isn't a readable .xlsx (corrupt, password-protected, legacy
 * .xls) — callers turn that into a user-facing message.
 */
export async function readXlsxSheets(input: Blob | ArrayBuffer): Promise<XlsxSheetGrid[]> {
  // (The /universal entry accepts only Blob or ArrayBuffer — a File is a Blob;
  // typed arrays/Buffers are rejected despite what its README lists.)
  // parseNumber keeps numeric cells as their raw XML text (see cells.ts) —
  // read-excel-file decides date-vs-number from the cell's format BEFORE
  // parseNumber is consulted, so date cells still arrive as Date objects.
  const sheets = await readExcelFile(input, { parseNumber: rawNumber });
  return sheets.map(({ sheet, data }) => ({
    sheet,
    grid: data.map((row) => row.map((cell) => cellToString(cell))),
  }));
}
