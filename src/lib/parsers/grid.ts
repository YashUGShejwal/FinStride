/**
 * Shared CSV → string-grid reader for the tabular parsers.
 *
 * Both tradebookParser.ts and csvStatementParser.ts operate on a plain
 * `string[][]` grid. Their CSV entry points (parseTradebookCsv /
 * parseStatementCsv) feed it from text via this function; their grid entry
 * points (parseTradebookGrid / parseStatementGrid) accept a grid from any
 * source — e.g. a sheet read out of an .xlsx workbook by
 * src/lib/importers/xlsxReader.ts — so one header-detection pipeline serves
 * every file format.
 */

import Papa from "papaparse";

/**
 * Parse CSV text into a raw grid. Papaparse reports recoverable structural
 * issues (ragged rows etc.) as errors while still returning data — only a
 * fully empty grid is fatal, and that's for the caller to decide.
 */
export function csvTextToGrid(csvText: string): string[][] {
  const parsed = Papa.parse<string[]>(csvText, { skipEmptyLines: "greedy" });
  return (parsed.data ?? []).filter((r): r is string[] => Array.isArray(r));
}
