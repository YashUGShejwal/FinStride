/**
 * "What is this file?" — the routing brain behind ImportHub.
 *
 * Deliberately adds NO header-matching logic of its own: it runs the existing
 * grid parsers over the file and lets their results decide, so detection can
 * never disagree with what the destination importer will actually do.
 *
 *   - PDF (extension, MIME, or a "%PDF-" signature)  → CAS importer (CDSL/NSDL
 *     eCAS or CAMS/KFintech MF CAS). An encrypted CAS can't be read before
 *     the password, so no deeper check — the importer tells the two apart
 *     after decrypting.
 *   - CSV / TXT / XLSX:
 *       tradebook parser "ok" → tradebook. Checked FIRST: it requires
 *         quantity + side + price columns, which bank statements never carry,
 *         while a tradebook with a "Remarks" + "Amount" column could also
 *         satisfy the statement parser.
 *       else statement parser "ok" → bank/card statement.
 *       else unknown — the user picks, and the importer's manual column
 *         mapper takes over.
 *   - .xls / JSON / anything else → unsupported, with a hint.
 */

import { parseStatementGrid } from "../parsers/csvStatementParser";
import { parseTradebookGrid } from "../parsers/tradebookParser";
import {
  classifyImportFile,
  LEGACY_XLS_REASON,
  pickBestSheet,
  readImportSheets,
} from "./readImportFile";

export type ImportKind = "tradebook" | "statement" | "ecas";

/** Where each kind of file is imported — hub route, hub name, and a human label for the file. */
export const IMPORT_DESTINATIONS = {
  tradebook: { route: "/swing", hub: "Swing Desk", label: "Broker tradebook" },
  statement: { route: "/cashflow", hub: "Cash Flow", label: "Bank / card statement" },
  ecas: { route: "/analytics", hub: "Portfolio", label: "eCAS / MF CAS statement (PDF)" },
} as const satisfies Record<ImportKind, { route: string; hub: string; label: string }>;

export type DetectionResult =
  | {
      kind: ImportKind;
      format: "csv" | "xlsx" | "pdf";
      /** Workbook sheet the match came from (an .xlsx), else null. */
      sheet: string | null;
      /** Data rows the parser found, when known (not for PDFs). */
      rowCount: number | null;
      reason: string;
    }
  | { kind: "unknown"; format: "csv" | "xlsx"; reason: string }
  | { kind: "unsupported"; reason: string };

async function hasPdfSignature(file: Blob): Promise<boolean> {
  try {
    const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
    return String.fromCharCode(...head) === "%PDF-";
  } catch {
    return false;
  }
}

/** Never throws — every failure is a typed result ImportHub renders. */
export async function detectImport(file: File): Promise<DetectionResult> {
  const fileKind = classifyImportFile(file);

  if (fileKind === "pdf" || (fileKind === "other" && (await hasPdfSignature(file)))) {
    return {
      kind: "ecas",
      format: "pdf",
      sheet: null,
      rowCount: null,
      reason:
        "PDF statement — a CDSL/NSDL eCAS or a CAMS/KFintech MF CAS. Opens in the CAS importer, which decrypts it with your password and works out which one it is.",
    };
  }
  if (fileKind === "xls") return { kind: "unsupported", reason: LEGACY_XLS_REASON };
  if (fileKind === "json") {
    return {
      kind: "unsupported",
      reason:
        "That looks like a FinStride backup — restore it from Settings › Data Management instead.",
    };
  }
  if (fileKind === "other") {
    return {
      kind: "unsupported",
      reason: "Unsupported file type — drop a CSV or Excel (.xlsx) export, or an eCAS PDF.",
    };
  }

  const read = await readImportSheets(file);
  if (read.status === "error") return { kind: "unsupported", reason: read.reason };

  const tradebook = pickBestSheet(read.sheets, parseTradebookGrid);
  if (tradebook.result.status === "ok") {
    return {
      kind: "tradebook",
      format: read.format,
      sheet: tradebook.sheet,
      rowCount: tradebook.result.rows.length,
      reason: "Found Symbol, Date, Buy/Sell, Quantity and Price columns.",
    };
  }

  const statement = pickBestSheet(read.sheets, parseStatementGrid);
  if (statement.result.status === "ok") {
    return {
      kind: "statement",
      format: read.format,
      sheet: statement.sheet,
      rowCount: statement.result.rows.length,
      reason: "Found Date, Narration and Amount (or Debit / Credit) columns.",
    };
  }

  return {
    kind: "unknown",
    format: read.format,
    reason: "Couldn't recognise the columns — tell us what this file is and map them by hand.",
  };
}
