/**
 * Client-side tradebook CSV parser for Indian broker equity exports (Zerodha
 * Console, Groww, Dhan, and a fuzzy generic fallback).
 *
 * Architecturally this mirrors csvStatementParser.ts closely on purpose —
 * same house pattern: preamble/header scanning, fuzzy header synonym
 * matching, a typed ParseResult ("ok" | "needs-mapping" | "error"), and a
 * needs-mapping escape hatch carrying the raw grid for manual column mapping.
 * Date normalization is imported from there rather than re-implemented.
 *
 * IMPORTANT MODELING NOTE — why this parser only classifies BUY/SELL and
 * does not itself decide what becomes a Trade:
 * FinStride's Trade model (src/lib/store.tsx) represents one LONG swing
 * position with a planned targetPrice/stopLoss and an open/closed lifecycle —
 * it has no concept of a standalone execution fill. A tradebook's BUY rows
 * map cleanly onto "open a new position" (entryDate/entryPrice/qty), but a
 * SELL row represents EXITING a position that must already exist somewhere —
 * there is no such thing as "a new LONG trade whose first event is a sell".
 * Reconciling sells against opens (lot-matching, partial fills, FIFO) is a
 * real feature in its own right that full brokerage tools spend a lot of
 * surface area on; this parser deliberately stays a dumb, honest CSV reader
 * that reports what each row IS (a buy or a sell fill) and leaves the
 * decision of what to DO with that to the import UI, which is where the
 * user's actual open positions are known.
 *
 * Each row also carries `charges` (brokerage/STT/stamp duty/GST/etc, summed
 * from whatever charge columns the export has — 0 when it has none), so the
 * import UI's P&L math can net them out rather than reporting a gross figure.
 *
 * `dateISO` carries real time-of-day precision when the export provides one
 * (a dedicated execution-time column, or a combined date+time value in the
 * date cell itself) — see applyExecutionTime. This is what lets the import
 * UI's Pass 1 reconciliation tell same-day fills apart in the right order,
 * which is what separates a LONG round trip (buy-then-sell) from a SHORT one
 * (sell-then-buy).
 */

import { normalizeStatementDate, parseStatementAmount } from "./csvStatementParser";
import { csvTextToGrid } from "./grid";

// ─── Result shapes ───────────────────────────────────────────────────────────
export type TradeSide = "buy" | "sell";

export type ParsedTradeRow = {
  /** Position in the source grid — stable identity for the staging UI. */
  sourceIndex: number;
  dateISO: string;
  rawDate: string;
  symbol: string;
  rawSymbol: string;
  side: TradeSide;
  quantity: number;
  price: number;
  /** The broker's own trade/order id for this fill, when the export has one — used to fingerprint a SELL execution so re-importing an overlapping tradebook can't re-apply the same close twice. Undefined when no such column was found (the importer falls back to a synthetic date+symbol+qty+price key). */
  executionId?: string;
  /** Sum of every charge column found for this fill (brokerage/STT/stamp duty/GST/etc, or one combined "charges" column) — 0 when the export has no charge data at all, never undefined (see CHARGE_COLUMNS below). */
  charges: number;
};

export type TradeColumnMapping = {
  symbol: number;
  date: number;
  side: number;
  quantity: number;
  price: number;
  /** Optional — most exports don't carry a distinct trade/order id column, and its absence must never block an otherwise-valid header match. */
  executionId?: number;
  /** Column indices to SUM for this row's total charges — see mappingFromHeaderRow's doc comment. Empty/undefined when the export has no charge data. */
  chargeColumns?: number[];
  /** Optional dedicated execution-timestamp column — see EXECUTION_TIME_HEADERS. */
  executionTime?: number;
};

export type TradeParseSuccess = {
  status: "ok";
  rows: ParsedTradeRow[];
  mapping: TradeColumnMapping;
  headers: string[];
  headerRowIndex: number;
  skippedRows: number;
  grid: string[][];
};

export type TradeParseNeedsMapping = {
  status: "needs-mapping";
  headers: string[];
  headerRowIndex: number;
  grid: string[][];
  reason: string;
};

export type TradeParseFailure = { status: "error"; reason: string };

export type TradeParseResult = TradeParseSuccess | TradeParseNeedsMapping | TradeParseFailure;

// ─── Fuzzy header matching ───────────────────────────────────────────────────
function normalizeHeader(h: string): string {
  return h.toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Order is priority order — when a sheet carries more than one plausible
// match (Groww ships both "Order Date" and "Execution Date"), the first
// listed alias wins.
const SYMBOL_HEADERS = ["symbol", "tradingsymbol", "stockname", "scripname", "name", "ticker", "instrument"];
const DATE_HEADERS = [
  "tradedate", "executiondate", "tradetime", "orderdate", "date", "transactiondate", "exectime",
];
const SIDE_HEADERS = ["tradetype", "buysell", "side", "type", "transactiontype", "action"];
const QUANTITY_HEADERS = ["quantity", "qty", "tradedqty", "filledqty"];
const PRICE_HEADERS = ["price", "averageprice", "avgprice", "tradeprice", "rate"];
const TRADE_ID_HEADERS = [
  "tradeid", "orderid", "exchangetradeid", "exchangeorderid", "tradenumber", "orderno", "orderreference",
];

/**
 * A dedicated execution-timestamp column, separate from the main date column
 * — Zerodha's tradebook ships exactly this ("order_execution_time" alongside
 * a date-only "trade_date"). Checked as its own optional column rather than
 * folded into DATE_HEADERS: the main `date` resolution must keep picking the
 * plain calendar-day column when both exist, and this one only ever REFINES
 * that day with a time-of-day (see applyExecutionTime).
 */
const EXECUTION_TIME_HEADERS = ["orderexecutiontime", "executiontimestamp", "exectimestamp", "ordertime"];

/**
 * A single column already holding the COMBINED total (Groww/Dhan sometimes
 * ship one "Charges"/"Brokerage" figure that already bundles STT/GST/stamp
 * duty together). Checked FIRST and, if found, used EXCLUSIVELY — see
 * mappingFromHeaderRow for why itemized columns are never also added on top
 * of this (double-counting).
 */
const TOTAL_CHARGES_HEADERS = ["charges", "totalcharges", "brokerageandtaxes", "totaltax", "totalfees"];

/**
 * Separate charge-type columns, used only when no combined total column
 * exists. Matched by EXACT header equality only (not the fuzzy contains-pass
 * findColumn uses for the other fields) — "stt"/"gst"/"tax" are short enough
 * that fuzzy containment would false-hit on unrelated columns.
 */
const ITEMIZED_CHARGE_HEADERS = [
  "brokerage", "stt", "stampduty", "gst", "tax", "turnovercharges", "sebicharges", "exchangetxncharges",
];

/**
 * Headers that CONTAIN a symbol synonym by accident but never hold a ticker —
 * "Client Name", "Account Name", "Instrument Type" all contain "name"/
 * "instrument", which are legitimate EXACT headers (Dhan really does call its
 * column "Name") but false hits on the containment pass. Binding one of
 * these would stage every row with the account holder's name or a segment
 * code as its "ticker" — mirrors csvStatementParser's VALUE_HEADER_TRAPS.
 */
const SYMBOL_HEADER_TRAPS = /(client|account|instrumenttype|segment)/;

function findColumn(normalized: string[], synonyms: string[], traps?: RegExp): number | undefined {
  for (const syn of synonyms) {
    const exact = normalized.findIndex((h) => h === syn);
    if (exact >= 0) return exact;
  }
  for (const syn of synonyms) {
    if (syn.length <= 2) continue;
    const contains = normalized.findIndex((h) => h.includes(syn) && !(traps && traps.test(h)));
    if (contains >= 0) return contains;
  }
  return undefined;
}

/**
 * Try to interpret one grid row as the tradebook header. Rejects a candidate
 * outright if two fields resolved to the SAME column — a header cell whose
 * text happens to satisfy two synonym sets at once ("Rate Type" contains
 * both PRICE_HEADERS' bare "rate" and SIDE_HEADERS' bare "type") must not
 * silently bind one column to two different meanings.
 */
function mappingFromHeaderRow(row: string[]): TradeColumnMapping | null {
  const normalized = row.map(normalizeHeader);
  const symbol = findColumn(normalized, SYMBOL_HEADERS, SYMBOL_HEADER_TRAPS);
  const date = findColumn(normalized, DATE_HEADERS);
  const side = findColumn(normalized, SIDE_HEADERS);
  const quantity = findColumn(normalized, QUANTITY_HEADERS);
  const price = findColumn(normalized, PRICE_HEADERS);
  if (
    symbol === undefined ||
    date === undefined ||
    side === undefined ||
    quantity === undefined ||
    price === undefined
  ) {
    return null;
  }
  const indices = [symbol, date, side, quantity, price];
  if (new Set(indices).size !== indices.length) return null;
  // Optional sixth column — a header without one still matches (unlike the
  // five above, which are all required), and a spurious collision with one
  // of the required columns is simply dropped rather than rejecting the
  // whole header.
  const executionIdCandidate = findColumn(normalized, TRADE_ID_HEADERS);
  const executionId =
    executionIdCandidate !== undefined && !indices.includes(executionIdCandidate)
      ? executionIdCandidate
      : undefined;

  // Charges: a combined total column wins outright when present (summing it
  // together with itemized columns would double-count — a "Charges" total
  // already includes whatever STT/GST/stamp-duty columns sit next to it).
  // Only when no such total exists do we fall back to summing whichever
  // itemized columns actually appear.
  const totalChargesCandidate = findColumn(normalized, TOTAL_CHARGES_HEADERS);
  let chargeColumns: number[] | undefined;
  if (totalChargesCandidate !== undefined && !indices.includes(totalChargesCandidate)) {
    chargeColumns = [totalChargesCandidate];
  } else {
    const itemized = ITEMIZED_CHARGE_HEADERS.map((h) => normalized.findIndex((n) => n === h)).filter(
      (idx) => idx >= 0 && !indices.includes(idx),
    );
    chargeColumns = itemized.length > 0 ? itemized : undefined;
  }

  const executionTimeCandidate = findColumn(normalized, EXECUTION_TIME_HEADERS);
  const executionTime =
    executionTimeCandidate !== undefined && !indices.includes(executionTimeCandidate)
      ? executionTimeCandidate
      : undefined;

  return { symbol, date, side, quantity, price, executionId, chargeColumns, executionTime };
}

// ─── Manual mapping ──────────────────────────────────────────────────────────
/** The manual mapper's column picks — an index per field, undefined when not chosen. */
export type ManualTradeColumns = {
  symbol?: number;
  date?: number;
  side?: number;
  quantity?: number;
  price?: number;
  executionId?: number;
  chargeColumns?: number[];
  executionTime?: number;
};

/**
 * Best-guess picks to pre-fill the manual mapper, using the same synonym
 * lists as auto-detection but matching each field on its own — a header that
 * missed ONE required column still pre-fills the other four, plus the
 * optional trade id / charges / execution time columns, instead of starting
 * blank (and silently dropping those three, which dedup, net P&L and
 * same-day ordering depend on).
 */
export function suggestTradeColumns(headers: string[]): ManualTradeColumns {
  const normalized = headers.map(normalizeHeader);
  const taken = new Set<number>();
  const pick = (synonyms: string[], traps?: RegExp) => {
    const idx = findColumn(normalized, synonyms, traps);
    if (idx === undefined || taken.has(idx)) return undefined;
    taken.add(idx);
    return idx;
  };
  const symbol = pick(SYMBOL_HEADERS, SYMBOL_HEADER_TRAPS);
  const date = pick(DATE_HEADERS);
  const side = pick(SIDE_HEADERS);
  const quantity = pick(QUANTITY_HEADERS);
  const price = pick(PRICE_HEADERS);
  const executionId = pick(TRADE_ID_HEADERS);
  const executionTime = pick(EXECUTION_TIME_HEADERS);
  const total = pick(TOTAL_CHARGES_HEADERS);
  const chargeColumns =
    total !== undefined
      ? [total]
      : ITEMIZED_CHARGE_HEADERS.map((h) => normalized.findIndex((n) => n === h)).filter(
          (idx) => idx >= 0 && !taken.has(idx),
        );
  return {
    symbol,
    date,
    side,
    quantity,
    price,
    executionId,
    executionTime,
    chargeColumns: chargeColumns.length > 0 ? chargeColumns : undefined,
  };
}

export type ManualMappingResult =
  | { ok: true; mapping: TradeColumnMapping }
  | { ok: false; reason: string };

/**
 * Turn the manual mapper's picks into a TradeColumnMapping for
 * applyTradeMapping. The five core columns are required and distinct; the
 * optional ones must not reuse a core column or each other — a price column
 * also picked as "charges" would quietly subtract the price from every P&L.
 */
export function buildManualTradeMapping(cols: ManualTradeColumns): ManualMappingResult {
  const { symbol, date, side, quantity, price } = cols;
  if (
    symbol === undefined ||
    date === undefined ||
    side === undefined ||
    quantity === undefined ||
    price === undefined
  ) {
    return { ok: false, reason: "Map the Symbol, Date, Buy/Sell, Quantity and Price columns first" };
  }
  const core = [symbol, date, side, quantity, price];
  if (new Set(core).size !== core.length) {
    return { ok: false, reason: "Symbol, Date, Buy/Sell, Quantity and Price each need their own column" };
  }
  const chargeColumns = [...new Set(cols.chargeColumns ?? [])];
  const optional = [
    ...(cols.executionId !== undefined ? [cols.executionId] : []),
    ...(cols.executionTime !== undefined ? [cols.executionTime] : []),
    ...chargeColumns,
  ];
  if (optional.some((idx) => core.includes(idx))) {
    return { ok: false, reason: "Order ID, Charges and Execution time can't reuse one of the five main columns" };
  }
  if (new Set(optional).size !== optional.length) {
    return { ok: false, reason: "Order ID, Charges and Execution time need different columns" };
  }
  return {
    ok: true,
    mapping: {
      symbol,
      date,
      side,
      quantity,
      price,
      executionId: cols.executionId,
      chargeColumns: chargeColumns.length > 0 ? chargeColumns : undefined,
      executionTime: cols.executionTime,
    },
  };
}

// ─── Symbol cleaning ─────────────────────────────────────────────────────────
/** Real NSE/BSE tickers never run this long — a defensive cap against a malformed CSV cell. */
const MAX_TICKER_LEN = 24;

/**
 * "NSE:RELIANCE-EQ" -> "RELIANCE". Strips exchange prefixes (NSE:/BSE:/NFO:)
 * and the series suffixes NSE/BSE equity tickers commonly carry in broker
 * exports (-EQ delivery, -BE trade-to-trade, -BZ, -BL, -SM SME).
 */
export function cleanTicker(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/^(NSE|BSE|NFO):/, "")
    .replace(/-(EQ|BE|BZ|BL|SM)$/, "")
    .trim()
    .slice(0, MAX_TICKER_LEN);
}

// ─── Side normalization ──────────────────────────────────────────────────────
function normalizeSide(raw: string): TradeSide | null {
  const s = raw.trim().toLowerCase();
  if (/^(buy|b|bought|long)$/.test(s)) return "buy";
  if (/^(sell|s|sold|short)$/.test(s)) return "sell";
  return null;
}

// ─── Execution-time refinement ───────────────────────────────────────────────
/**
 * normalizeStatementDate (shared with csvStatementParser.ts) is DAY-only — it
 * always returns UTC midnight, discarding any time-of-day the source cell
 * had, since bank-statement dates never need finer precision than a
 * calendar day. Tradebook reconciliation is different: correctly telling a
 * LONG round trip (buy-then-sell) apart from a SHORT one (sell-then-buy)
 * depends on knowing which of two SAME-DAY fills happened first, so this
 * parser refines the day-level dateISO with a real time-of-day whenever one
 * is available — from a dedicated execution-time column (Zerodha's
 * "order_execution_time"), or failing that, from the date cell itself when
 * the broker already combines date+time in one value (Dhan's "Trade Time").
 *
 * Deliberately NOT timezone-aware: the extracted digits are stamped straight
 * onto the UTC instant (no IST offset applied), matching how
 * normalizeStatementDate already treats the calendar day. That's fine here —
 * every ordering/duration comparison this feeds is RELATIVE (which fill was
 * first, how many days between two fills), and a constant offset shared by
 * every timestamp never changes relative order.
 */
function extractTimeOfDay(raw: string): { h: number; m: number; s: number } | null {
  const match = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(raw);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = match[3] !== undefined ? Number(match[3]) : 0;
  if (h > 23 || m > 59 || s > 59) return null;
  return { h, m, s };
}

/** Merges a time-of-day (if one can be found in `raw`) onto `dateISO`'s calendar day. Returns `dateISO` unchanged when `raw` has no recognizable time. */
function applyExecutionTime(dateISO: string, raw: string): string {
  const time = extractTimeOfDay(raw);
  if (!time) return dateISO;
  const day = dateISO.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, "0");
  const merged = new Date(`${day}T${pad(time.h)}:${pad(time.m)}:${pad(time.s)}.000Z`);
  return Number.isNaN(merged.getTime()) ? dateISO : merged.toISOString();
}

// ─── Row extraction ──────────────────────────────────────────────────────────
export function applyTradeMapping(
  grid: string[][],
  headerRowIndex: number,
  mapping: TradeColumnMapping,
): { rows: ParsedTradeRow[]; skippedRows: number } {
  const rows: ParsedTradeRow[] = [];
  let skippedRows = 0;

  for (let i = headerRowIndex + 1; i < grid.length; i++) {
    const cells = grid[i];
    if (!cells || cells.every((c) => !c?.trim())) continue; // blank spacer line — not worth counting

    const dateISO = normalizeStatementDate(cells[mapping.date] ?? "");
    const side = normalizeSide(cells[mapping.side] ?? "");
    const rawSymbol = (cells[mapping.symbol] ?? "").trim();
    const symbol = cleanTicker(rawSymbol);
    // parseStatementAmount (shared with csvStatementParser) strips ₹/Rs/INR
    // prefixes and lakh-comma grouping — a plain Number()+comma-strip missed
    // currency-symbol-prefixed cells entirely, silently dropping valid rows.
    const quantity = parseStatementAmount(cells[mapping.quantity] ?? "");
    const price = parseStatementAmount(cells[mapping.price] ?? "");

    if (
      !dateISO ||
      !side ||
      !rawSymbol ||
      !symbol || // rawSymbol can be non-empty but clean to "" (e.g. a stray "NSE:" or "-EQ" with no ticker)
      quantity === null ||
      quantity <= 0 ||
      price === null ||
      price <= 0
    ) {
      skippedRows++;
      continue;
    }

    const executionIdRaw =
      mapping.executionId !== undefined ? (cells[mapping.executionId] ?? "").trim() : "";

    // Never blocks the row on a malformed/blank charge cell — charges are
    // best-effort metadata, not a validity gate the way quantity/price are.
    const charges = (mapping.chargeColumns ?? []).reduce((sum, idx) => {
      const v = parseStatementAmount(cells[idx] ?? "");
      return sum + (v !== null ? Math.max(0, v) : 0);
    }, 0);

    // Prefer a dedicated execution-time column; fall back to hunting for a
    // time-of-day inside the date cell itself (some exports combine
    // date+time in one value) — see applyExecutionTime's doc comment.
    const rawExecutionTime =
      mapping.executionTime !== undefined ? (cells[mapping.executionTime] ?? "").trim() : "";
    const timeSource = rawExecutionTime || (cells[mapping.date] ?? "");
    const refinedDateISO = applyExecutionTime(dateISO, timeSource);

    rows.push({
      sourceIndex: i,
      dateISO: refinedDateISO,
      rawDate: (cells[mapping.date] ?? "").trim(),
      symbol,
      // Only used for display/tooltip/notes — capped so a malformed row
      // (e.g. an unmatched CSV quote swallowing the rest of the file into
      // one cell) can't blow out layout or bloat a persisted Trade record.
      rawSymbol: rawSymbol.slice(0, 60),
      side,
      quantity,
      price,
      // Capped for the same reason rawSymbol is — a stray broken-quote row
      // must not be able to smuggle an oversized value into a fingerprint.
      executionId: executionIdRaw ? executionIdRaw.slice(0, 60) : undefined,
      charges,
    });
  }

  return { rows, skippedRows };
}

// ─── Header detection ────────────────────────────────────────────────────────
const HEADER_SCAN_LIMIT = 40;

function guessHeaderRow(grid: string[][]): number {
  let best = 0;
  let bestScore = -1;
  const limit = Math.min(grid.length, HEADER_SCAN_LIMIT);
  for (let i = 0; i < limit; i++) {
    const cells = grid[i] ?? [];
    const filled = cells.filter((c) => c?.trim()).length;
    const texty = cells.filter((c) => c?.trim() && !/^[\d,.()\-₹\s]+$/.test(c)).length;
    const score = filled + texty * 2;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return best;
}

// ─── Entry point ─────────────────────────────────────────────────────────────
/**
 * Parse a raw tradebook CSV string into staged trade rows. Never throws —
 * every failure mode is a typed result the modal can render.
 */
export function parseTradebookCsv(csvText: string): TradeParseResult {
  return parseTradebookGrid(csvTextToGrid(csvText));
}

/**
 * Same pipeline as parseTradebookCsv, starting from an already-split grid
 * (a CSV via csvTextToGrid, or one sheet of an .xlsx workbook).
 */
export function parseTradebookGrid(grid: string[][]): TradeParseResult {
  if (grid.length === 0) {
    return { status: "error", reason: "The file is empty or has no readable rows." };
  }

  // Evaluate every candidate header row in the scan window and take the
  // highest-yielding one — the same max-yield selection csvStatementParser
  // uses, so a summary block or account-info preamble above the real
  // tradebook table can't hijack the column positions.
  const limit = Math.min(grid.length, HEADER_SCAN_LIMIT);
  let best:
    | { mapping: TradeColumnMapping; headerRowIndex: number; rows: ParsedTradeRow[]; skippedRows: number }
    | null = null;
  for (let i = 0; i < limit; i++) {
    const mapping = mappingFromHeaderRow(grid[i]);
    if (!mapping) continue;
    const { rows, skippedRows } = applyTradeMapping(grid, i, mapping);
    if (rows.length === 0) continue;
    if (!best || rows.length > best.rows.length) {
      best = { mapping, headerRowIndex: i, rows, skippedRows };
    }
  }
  if (best) {
    return {
      status: "ok",
      rows: best.rows,
      mapping: best.mapping,
      headers: grid[best.headerRowIndex].map((h) => h.trim()),
      headerRowIndex: best.headerRowIndex,
      skippedRows: best.skippedRows,
      grid,
    };
  }

  const headerRowIndex = guessHeaderRow(grid);
  const headers = (grid[headerRowIndex] ?? []).map((h, idx) => h.trim() || `Column ${idx + 1}`);
  if (grid.length - headerRowIndex < 2) {
    return { status: "error", reason: "No trade rows found below the header." };
  }
  return {
    status: "needs-mapping",
    headers,
    headerRowIndex,
    grid,
    reason:
      "Couldn't auto-detect the Symbol / Date / Type / Quantity / Price columns — map them manually below.",
  };
}
