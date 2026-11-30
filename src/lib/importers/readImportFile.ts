/**
 * File → sheets of string grids, for every tabular import format.
 *
 * One entry point the importers (TradeImportModal, CsvImportDrawer) and the
 * global ImportHub share: CSV/TXT is split with papaparse into a single
 * pseudo-sheet; .xlsx is read sheet-by-sheet through the lazily-loaded
 * xlsxReader. Either way the parsers then run on plain grids via
 * parseTradebookGrid / parseStatementGrid.
 */

import { csvTextToGrid } from "../parsers/grid";

export type ImportFileKind = "csv" | "xlsx" | "xls" | "pdf" | "json" | "other";

/** `accept` value for the tabular importers' file inputs. */
export const SPREADSHEET_ACCEPT =
  ".csv,.txt,.xlsx,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const LEGACY_XLS_REASON =
  "Legacy .xls files aren't supported — open it in Excel or Google Sheets and save it as .xlsx or CSV.";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * Classify by extension first, MIME type second. Extension wins because
 * Windows reports plain .csv files as "application/vnd.ms-excel" whenever
 * Excel is installed — trusting the MIME would misfile every CSV as .xls.
 */
export function classifyImportFile(file: { name: string; type: string }): ImportFileKind {
  const name = file.name.toLowerCase();
  if (/\.(csv|txt)$/.test(name)) return "csv";
  if (name.endsWith(".xlsx")) return "xlsx";
  if (name.endsWith(".xls")) return "xls";
  if (name.endsWith(".pdf")) return "pdf";
  if (name.endsWith(".json")) return "json";
  const type = file.type.toLowerCase();
  if (type === XLSX_MIME) return "xlsx";
  if (type === "application/pdf") return "pdf";
  if (type === "application/json") return "json";
  if (type === "application/vnd.ms-excel") return "xls";
  if (type.startsWith("text/")) return "csv";
  return "other";
}

export type SheetGrid = {
  /** Workbook sheet name, or null for a CSV (which has no sheets). */
  sheet: string | null;
  grid: string[][];
};

export type ReadSheetsResult =
  | { status: "ok"; format: "csv" | "xlsx"; sheets: SheetGrid[] }
  | { status: "error"; reason: string };

/** Read a CSV/TXT/XLSX file into string grids. Never throws. */
export async function readImportSheets(file: File): Promise<ReadSheetsResult> {
  const kind = classifyImportFile(file);

  if (kind === "csv") {
    let text: string;
    try {
      text = await file.text();
    } catch {
      return { status: "error", reason: "Couldn't read that file." };
    }
    return { status: "ok", format: "csv", sheets: [{ sheet: null, grid: csvTextToGrid(text) }] };
  }

  if (kind === "xlsx") {
    try {
      const { readXlsxSheets } = await import("./xlsxReader");
      const sheets = (await readXlsxSheets(file)).filter((s) =>
        s.grid.some((row) => row.some((c) => c.trim())),
      );
      if (sheets.length === 0) {
        return { status: "error", reason: "That workbook has no data in any sheet." };
      }
      return { status: "ok", format: "xlsx", sheets };
    } catch {
      return {
        status: "error",
        reason:
          "Couldn't read this Excel file — it may be corrupted, password-protected, or not a real .xlsx.",
      };
    }
  }

  if (kind === "xls") return { status: "error", reason: LEGACY_XLS_REASON };
  return { status: "error", reason: "Unsupported file type — use a CSV, TXT or XLSX export." };
}

/** The shape both grid parsers' results share — enough to rank sheets. */
type RankableResult =
  | { status: "ok"; rows: readonly unknown[] }
  | { status: "needs-mapping"; grid: string[][] }
  | { status: "error"; reason: string };

/**
 * Run a grid parser over every sheet and keep the most useful outcome: the
 * "ok" sheet with the most rows; failing that, the needs-mapping result from
 * the largest sheet (so the manual mapper gets the real table); failing that,
 * the first sheet's error.
 */
export function pickBestSheet<R extends RankableResult>(
  sheets: SheetGrid[],
  parseGrid: (grid: string[][]) => R,
): { result: R; sheet: string | null } {
  if (sheets.length === 0) {
    return { result: parseGrid([]), sheet: null };
  }
  const results = sheets.map((s) => ({
    sheet: s.sheet,
    size: s.grid.length,
    result: parseGrid(s.grid),
  }));

  let bestOk: (typeof results)[number] | null = null;
  for (const r of results) {
    if (r.result.status !== "ok") continue;
    const rows = (r.result as Extract<RankableResult, { status: "ok" }>).rows.length;
    const bestRows = bestOk
      ? (bestOk.result as Extract<RankableResult, { status: "ok" }>).rows.length
      : -1;
    if (rows > bestRows) bestOk = r;
  }
  if (bestOk) return { result: bestOk.result, sheet: bestOk.sheet };

  const mappable = results
    .filter((r) => r.result.status === "needs-mapping")
    .sort((a, b) => b.size - a.size)[0];
  if (mappable) return { result: mappable.result, sheet: mappable.sheet };

  return { result: results[0].result, sheet: results[0].sheet };
}
