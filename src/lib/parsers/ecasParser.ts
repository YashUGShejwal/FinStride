/**
 * Client-side CDSL/NSDL eCAS (Consolidated Account Statement) PDF parser.
 *
 * Everything runs in the browser: the PDF bytes and the user's password never
 * leave the device — pdf.js decrypts and extracts text entirely in-memory
 * (via its own web worker), and nothing in this module makes a network call.
 *
 * pdfjs-dist is a heavy, browser/worker-only dependency (Workers, no Node
 * entry this app relies on), and this app is server-rendered (TanStack
 * Start). It must NEVER be a static top-level import anywhere it could reach
 * the SSR bundle. This whole module is therefore only ever loaded via a
 * dynamic `import()` from a client event handler (see EcasImportDialog) —
 * never imported eagerly, and never touched during render.
 *
 * eCAS layouts vary meaningfully between CDSL/NSDL and across broker
 * back-office systems, and there is no way to unit-test this against a real
 * statement without a live PAN-holder's actual document. The extraction is a
 * best-effort heuristic: every candidate it finds still goes through the
 * dialog's manual review/mapping step before anything is committed, and it
 * never silently drops money it found evidence of — an unrecognized source
 * still surfaces as a row with whatever label was nearby.
 *
 * The text heuristics themselves (statement date, broker holdings, MF total)
 * live in ./ecasText.ts — pdf.js-free so they're unit-testable — and are
 * re-exported from here so existing imports keep working. This module only
 * owns PDF decryption + text extraction.
 */

import pdfjsWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {
  getDocument,
  GlobalWorkerOptions,
  PasswordResponses,
  type PDFDocumentProxy,
} from "pdfjs-dist";
import {
  detectStatementDate,
  extractBrokerHoldings,
  extractMutualFundTotal,
  type EcasHolding,
} from "./ecasText";

export {
  detectStatementDate,
  extractBrokerHoldings,
  extractMutualFundTotal,
  type EcasHolding,
  type EcasHoldingCategory,
} from "./ecasText";

GlobalWorkerOptions.workerSrc = pdfjsWorker;

// ─── Result shapes ───────────────────────────────────────────────────────────
/** Matches the requested public shape exactly — the success payload. */
export type EcasParseResult = {
  statementDate: string;
  holdings: EcasHolding[];
  rawTextPreview?: string;
};

/**
 * The function's actual return type. Password/format failures are expected,
 * routine outcomes for a user-supplied PDF — they're data the dialog renders,
 * not exceptions to catch, mirroring the ParseResult pattern already used by
 * the CSV statement importer (src/lib/parsers/csvStatementParser.ts).
 */
export type EcasParseOutcome =
  | ({ status: "ok" } & EcasParseResult)
  | { status: "password-required" }
  | { status: "wrong-password" }
  | { status: "error"; reason: string };

// ─── Text extraction ─────────────────────────────────────────────────────────
/**
 * All text on one page, grouped into lines using pdf.js's own `hasEOL` flag
 * (true when the NEXT item starts a new line) rather than raw item order —
 * items in a row of a table are otherwise concatenated with no separator.
 */
async function extractPageLines(pdf: PDFDocumentProxy, pageNum: number): Promise<string[]> {
  const page = await pdf.getPage(pageNum);
  const content = await page.getTextContent();
  const lines: string[] = [];
  let current = "";
  for (const item of content.items) {
    if (!("str" in item)) continue; // TextMarkedContent — no text of its own
    current += (current && item.str ? " " : "") + item.str;
    if (item.hasEOL) {
      lines.push(current.trim());
      current = "";
    }
  }
  if (current.trim()) lines.push(current.trim());
  return lines.filter((l) => l.length > 0);
}

async function extractAllLines(pdf: PDFDocumentProxy): Promise<string[]> {
  const lines: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    lines.push(...(await extractPageLines(pdf, i)));
  }
  return lines;
}

// ─── Entry point ─────────────────────────────────────────────────────────────
export async function parseEcasPdf(data: ArrayBuffer, password: string): Promise<EcasParseOutcome> {
  const trimmedPassword = password.trim();
  const loadingTask = getDocument({ data, password: trimmedPassword || undefined });
  // One try/finally around the WHOLE function: destroy() must run on every
  // exit path, including a rejected loadingTask.promise (wrong password is
  // the single most common outcome on a first attempt) — an early return
  // from a narrower try block would skip cleanup on exactly that path and
  // leak the underlying pdf.js worker.
  try {
    let pdf: PDFDocumentProxy;
    try {
      pdf = await loadingTask.promise;
    } catch (err) {
      if (err && typeof err === "object" && "name" in err && err.name === "PasswordException") {
        const code = "code" in err ? err.code : undefined;
        return {
          status: code === PasswordResponses.NEED_PASSWORD ? "password-required" : "wrong-password",
        };
      }
      return {
        status: "error",
        reason: "Couldn't read this PDF — it may be corrupted or not a real eCAS statement.",
      };
    }

    const lines = await extractAllLines(pdf);
    if (lines.length === 0) {
      return { status: "error", reason: "No readable text found in this PDF." };
    }
    const holdings = extractBrokerHoldings(lines);
    const mf = extractMutualFundTotal(lines);
    if (mf) holdings.push(mf);

    return {
      status: "ok",
      statementDate: detectStatementDate(lines),
      holdings,
      rawTextPreview: lines.join("\n").slice(0, 2000),
    };
  } catch {
    return { status: "error", reason: "Couldn't extract text from this PDF." };
  } finally {
    // Cleanup lives on the loading task, not the resolved PDFDocumentProxy —
    // it releases the worker + decoded page/font caches. Safe to call
    // regardless of whether loading succeeded or failed.
    void loadingTask.destroy();
  }
}
