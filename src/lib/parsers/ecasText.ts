/**
 * Pure text heuristics for CDSL/NSDL eCAS statements — everything that works
 * on already-extracted text lines, with NO dependency on pdf.js. Also owns
 * detectStatementKind(), which tells an eCAS apart from a CAMS/KFintech MF
 * CAS (parsed separately in ./camsCasText.ts).
 *
 * Split out of ecasParser.ts so these functions can be unit-tested (and
 * reused) without loading pdfjs-dist, which ecasParser.ts imports at module
 * scope and which must only ever be reached through a dynamic import (see the
 * SSR note there). ecasParser.ts re-exports everything public from here, so
 * existing imports keep working.
 */

import { normalizeStatementDate } from "./csvStatementParser";

// ─── Result shapes ───────────────────────────────────────────────────────────
export type EcasHoldingCategory = "equity_swing" | "long_term_etf" | "mutual_funds";

export type EcasHolding = {
  sourceName: string;
  amount: number;
  category: EcasHoldingCategory;
};

// ─── Statement kind ──────────────────────────────────────────────────────────
/**
 * Which family a decrypted CAS PDF belongs to:
 *   - "nsdl_cdsl_ecas"   — a depository eCAS (demat accounts with a DP Id /
 *                          BO Id / Client Id, plus an MF-folio section).
 *   - "cams_kfintech_cas" — an RTA mutual fund CAS from CAMS / KFintech
 *                          (incl. MFCentral), itemised per folio and scheme.
 */
export type StatementKind = "nsdl_cdsl_ecas" | "cams_kfintech_cas";

/** A demat account identifier — an RTA CAS lists folios, never one of these. */
const DEMAT_ID_MARKERS = [/\bDP\s*ID\b/i, /\bBO\s*ID\b/i, /\bClient\s*ID\b/i];

/** CAMS / KFintech fingerprints. An eCAS's MF section can carry a few of these too, which is why a demat id overrides them. */
const RTA_MARKERS = [
  /\bCAMS\b/,
  /\bKFin\s*Tech(?:nologies)?\b/i,
  /\bKarvy\b/i,
  /\bMF\s*Central\b/i,
  /Consolidated\s+Account\s+Summary/i,
  /Closing\s+Unit\s+Balance/i,
  /\bRegistrar\s*:/i,
  /\bFolio\s*No/i,
  /\bINF[A-Z0-9]{9}\b/,
];

/**
 * Classify a decrypted statement from its text. A DP/BO/Client Id means a
 * depository eCAS outright; otherwise two or more RTA fingerprints mean a
 * CAMS/KFintech MF CAS. Anything else stays on the (original) eCAS path.
 */
export function detectStatementKind(lines: string[]): StatementKind {
  const text = lines.join("\n");
  if (DEMAT_ID_MARKERS.some((re) => re.test(text))) return "nsdl_cdsl_ecas";
  const rtaHits = RTA_MARKERS.filter((re) => re.test(text)).length;
  return rtaHits >= 2 ? "cams_kfintech_cas" : "nsdl_cdsl_ecas";
}

// ─── Known DP / broker aliases ───────────────────────────────────────────────
// Brand names + known legal-entity variants, matched case-insensitively as
// WHOLE WORDS against extracted lines (a plain substring match let "dhan" hit
// "Dhanlaxmi Bank" and invent a Dhan holding). Legal entity names shift over
// time (rebrands, corporate restructuring) and eCAS layouts render them
// inconsistently, so this list is deliberately generous rather than exact —
// a miss here just means the row surfaces under its raw statement label
// instead of a friendly one; the mapping step (EcasImportDialog) still lets
// the user route it to the right brokerPartition regardless.
const BROKER_ALIASES: { label: string; aliases: string[] }[] = [
  { label: "Zerodha", aliases: ["zerodha"] },
  { label: "Groww", aliases: ["groww", "nextbillion"] },
  { label: "Dhan", aliases: ["dhan", "raise financial"] },
  { label: "Angel One", aliases: ["angel one", "angel broking"] },
  { label: "Upstox", aliases: ["upstox", "rksv"] },
  { label: "ICICI Securities", aliases: ["icici securities", "icicidirect"] },
  { label: "HDFC Securities", aliases: ["hdfc securities", "hdfc sec"] },
];

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One whole-word, case-insensitive matcher per broker ("angel one" also matches "Angel  One"). */
const BROKER_MATCHERS = BROKER_ALIASES.map(({ label, aliases }) => ({
  label,
  re: new RegExp(
    `\\b(?:${aliases.map((a) => escapeRegExp(a.trim()).replace(/\s+/g, "\\s+")).join("|")})\\b`,
    "i",
  ),
}));

/** The broker a line names, or null. Exported for testing. */
export function matchBrokerAlias(line: string): string | null {
  return BROKER_MATCHERS.find((b) => b.re.test(line))?.label ?? null;
}

const MF_SECTION_ALIASES = ["mutual fund", "amc name", "folio no", "scheme name"];
const ETF_HINT = /\betf\b/i;

/** Lines containing one of these near a value make that value a HIGH-confidence total. */
const VALUE_KEYWORDS = /\b(value|valuation|total|market\s*value|current\s*value|amount)\b/i;

// ─── Statement date detection ────────────────────────────────────────────────
// Broad net over the phrasings CDSL/NSDL and broker-generated eCAS PDFs
// actually use ("CAS Summary as of…", "Statement as on…", a bare date near
// "as on"/"as of", or a "Period: … to <end>" range where the END date is what
// the snapshot should be dated against).
//
// Every pattern is global ("g") so detectStatementDate can walk ALL matches —
// the first textual match of a broad pattern can be junk (a phone number that
// happens to look date-shaped) that fails normalization, and giving up on the
// whole pattern at that point would skip a real date further down.
const DATE_TOKEN = "([0-9]{1,2}[-/.\\s][A-Za-z0-9]{2,9}[-/.\\s][0-9]{2,4})";
const DATE_PATTERNS = [
  new RegExp(`CAS\\s+Summary\\s+as\\s+(?:of|on)\\s+${DATE_TOKEN}`, "gi"),
  new RegExp(`Statement\\s+as\\s+(?:of|on)\\s+${DATE_TOKEN}`, "gi"),
  new RegExp(`as\\s+(?:of|on)\\s+${DATE_TOKEN}`, "gi"),
  // Trailing end-of-period date. Multiline ("m") so `$` means end of a LINE —
  // without it `$` only matched at the very end of the whole joined document,
  // so a "Period … to <date>" line anywhere else never matched.
  new RegExp(`(?:to|–|-)\\s*${DATE_TOKEN}\\s*$`, "gim"),
];

/** Exported for testing against synthetic statement text — see csvStatementParser.ts's identical convention. */
export function detectStatementDate(lines: string[]): string {
  const text = lines.join("\n");
  for (const pattern of DATE_PATTERNS) {
    for (const m of text.matchAll(pattern)) {
      const iso = normalizeStatementDate(m[1]);
      if (iso) return iso.slice(0, 10);
    }
  }
  return "";
}

// ─── Value extraction ────────────────────────────────────────────────────────
/** Every decimal-formatted (2dp) currency-shaped number on a line, e.g. "1,25,430.50". */
function decimalAmountsOn(line: string): number[] {
  const matches = line.matchAll(/(?:₹|rs\.?|inr)?\s*([\d,]{1,3}(?:,\d{2,3})*\.\d{2})\b/gi);
  const out: number[] = [];
  for (const m of matches) {
    const n = Number(m[1].replace(/,/g, ""));
    if (Number.isFinite(n) && n > 0) out.push(n);
  }
  return out;
}

/** Whole-rupee fallback (no decimals) — only trusted with a thousands separator, to avoid picking up bare quantities/page numbers. */
function integerAmountsOn(line: string): number[] {
  const matches = line.matchAll(/(?:₹|rs\.?|inr)?\s*(\d{1,3}(?:,\d{2,3})+)\b/gi);
  const out: number[] = [];
  for (const m of matches) {
    const n = Number(m[1].replace(/,/g, ""));
    if (Number.isFinite(n) && n > 0) out.push(n);
  }
  return out;
}

/**
 * Best value in a window of lines following a source-name hit. Two-tier:
 * a line carrying a value keyword ("Value", "Total"…) wins outright; absent
 * that, fall back to the largest currency-shaped number in the window (a
 * summary total is virtually always the largest figure near per-line
 * quantities/prices). Returns null if nothing currency-shaped is present.
 */
function bestValueInWindow(windowLines: string[]): number | null {
  for (const line of windowLines) {
    if (!VALUE_KEYWORDS.test(line)) continue;
    const amounts = decimalAmountsOn(line);
    if (amounts.length > 0) return Math.max(...amounts);
  }
  const allDecimals = windowLines.flatMap(decimalAmountsOn);
  if (allDecimals.length > 0) return Math.max(...allDecimals);
  const allIntegers = windowLines.flatMap(integerAmountsOn);
  if (allIntegers.length > 0) return Math.max(...allIntegers);
  return null;
}

const BROKER_SCAN_WINDOW = 14;

/**
 * Scan for known-broker demat holdings — each hit's value comes from the
 * lines immediately following it. Exported for testing.
 */
export function extractBrokerHoldings(lines: string[]): EcasHolding[] {
  const holdings: EcasHolding[] = [];
  const seenCount = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const label = matchBrokerAlias(lines[i]);
    if (!label) continue;

    const window = lines.slice(i, Math.min(lines.length, i + BROKER_SCAN_WINDOW));
    const amount = bestValueInWindow(window);
    if (amount === null) continue; // mention with no nearby value — likely boilerplate, not a holding

    const n = (seenCount.get(label) ?? 0) + 1;
    seenCount.set(label, n);
    const category: EcasHoldingCategory = window.some((l) => ETF_HINT.test(l))
      ? "long_term_etf"
      : "equity_swing";
    holdings.push({
      sourceName: n === 1 ? label : `${label} (${n})`,
      amount,
      category,
    });
  }
  return holdings;
}

/**
 * Mutual funds are modeled in this app as ONE partition-level figure (see the
 * built-in "Mutual Funds" BrokerPartition), not per-folio — so rather than
 * itemizing every AMC/folio line (which layouts render wildly differently),
 * this looks for ONE aggregate MF total and surfaces it as a single holding.
 * Exported for testing.
 */
export function extractMutualFundTotal(lines: string[]): EcasHolding | null {
  const sectionStart = lines.findIndex((l) => {
    const lower = l.toLowerCase();
    return MF_SECTION_ALIASES.some((a) => lower.includes(a));
  });
  if (sectionStart < 0) return null;
  const window = lines.slice(sectionStart, Math.min(lines.length, sectionStart + 60));
  // Prefer a line that pairs "total"/"grand total" with "mutual fund" —
  // otherwise fall back to the same keyword-or-largest heuristic as brokers.
  const grandTotalLine = window.find((l) => /\btotal\b/i.test(l) && /mutual\s*fund/i.test(l));
  const amount = grandTotalLine
    ? Math.max(...decimalAmountsOn(grandTotalLine), 0) || null
    : bestValueInWindow(window);
  if (!amount) return null;
  return { sourceName: "Mutual Funds", amount, category: "mutual_funds" };
}
