/**
 * Pure text heuristics for CAMS / KFintech mutual fund Consolidated Account
 * Statements (including the combined CAS MFCentral issues) — per folio, per
 * scheme. No pdf.js dependency, so it's unit-testable; ecasParser.ts feeds it
 * the decrypted text lines.
 *
 * Two layouts are handled:
 *   - DETAILED — one block per scheme: a "Folio No:" line, a scheme line
 *     carrying "ISIN: INF…" (the name can wrap onto the line above), the
 *     transactions, then "Closing Unit Balance: … NAV on <date>: INR …
 *     Total Cost Value: … Market Value on <date>: INR …" (or "Valuation on").
 *     Every figure is labelled, so each is read by its label.
 *   - SUMMARY — one table row per scheme: folio, scheme name, ISIN, unit
 *     balance, NAV date, NAV, cost value, market value, registrar. Column
 *     order differs between CAMS, KFintech and MFCentral, so the numbers are
 *     NOT read by position: the triple where units × NAV reproduces a value
 *     (within 2%) identifies units, NAV and market value, and the one number
 *     left over is the cost value.
 *
 * Like the eCAS heuristics this is best-effort: every scheme found goes
 * through the dialog's review/mapping step before anything is recorded.
 */

import { normalizeStatementDate } from "./csvStatementParser";
import { detectStatementDate } from "./ecasText";

// ─── Result shapes ───────────────────────────────────────────────────────────
export type MfScheme = {
  folio: string;
  schemeName: string;
  /** The scheme's ISIN (INF…), or "" when the statement row didn't print one. */
  isin: string;
  amc?: string;
  units: number;
  nav?: number;
  costValue?: number;
  marketValue: number;
  /** ISO day the market value / NAV is "as on", when the statement states one. */
  valuationDate?: string;
};

export type MfCasLayout = "detailed" | "summary";

export type MfCasParseResult = {
  layout: MfCasLayout;
  /** ISO day — the most common valuation date, else a statement-level date, else "". */
  statementDate: string;
  schemes: MfScheme[];
  /** Folios/schemes skipped for a zero closing balance or zero value (redeemed / closed). */
  skippedZeroBalance: number;
};

// ─── Shared patterns ─────────────────────────────────────────────────────────
/** Mutual fund ISINs are always "INF" + 9 alphanumerics. */
const ISIN_RE = /\b(INF[A-Z0-9]{9})\b/;
const ISIN_RE_G = /\bINF[A-Z0-9]{9}\b/g;

/** "Folio No: 1234567890 / 0" (also "Folio No.", "Folio Number"). The value must contain a digit — a table header's "Folio No. Scheme…" would otherwise capture "Scheme". */
const FOLIO_LABEL_RE =
  /\bFolio\s*(?:No\.?|Number|#)?\s*[:.]?\s*([0-9A-Z]{3,}(?:\s*\/\s*[0-9A-Z]+)?)/i;
/** A folio number leading a summary-table row: "1234567890 / 0 …", "91012345678 …". */
const LEADING_FOLIO_RE = /^(\d{5,}(?:\s*\/\s*\d+)?)(?=\s)/;

/** An AMC section heading on its own line — "Axis Mutual Fund", "ICICI Prudential Mutual Fund". */
const AMC_HEADING_RE = /^([A-Z][A-Za-z0-9.&'()\s-]*?\bMutual\s*Fund)$/i;

const DATE_SRC = "\\d{1,2}[-/. ](?:[A-Za-z]{3,9}|\\d{1,2})[-/. ]\\d{2,4}";
const DATE_RE_G = new RegExp(`\\b${DATE_SRC}\\b`, "g");
const NUMBER_SRC = "(-?\\d[\\d,]*(?:\\.\\d+)?)";
const MONEY_SRC = `(?:INR|Rs\\.?|₹)?\\s*${NUMBER_SRC}`;

const CLOSING_UNITS_RE = new RegExp(`Closing\\s+Unit\\s+Balance\\s*:?\\s*${NUMBER_SRC}`, "i");
const NAV_RE = new RegExp(`\\bNAV\\s+(?:as\\s+)?on\\s+(${DATE_SRC})\\s*:?\\s*${MONEY_SRC}`, "i");
const COST_RE = new RegExp(`Cost\\s+Value\\s*:?\\s*${MONEY_SRC}`, "i");
const MARKET_RE = new RegExp(
  `(?:Market\\s+Value|Valuation)\\s+(?:as\\s+)?on\\s+(${DATE_SRC})\\s*:?\\s*${MONEY_SRC}`,
  "i",
);

/** Decimal figures only (units, NAV, rupee values all print with decimals) — keeps "Nifty 50" / "Fund 2" out of the numbers. */
const DECIMAL_RE_G = /(?<![\w.])-?\d[\d,]*\.\d+(?![\w.])/g;
/** Non-global twin for .test() — a /g regex carries lastIndex between calls. */
const HAS_DECIMAL_RE = /(?<![\w.])-?\d[\d,]*\.\d+(?![\w.])/;

/** Registrar column values in a summary table. */
const REGISTRAR_TOKEN_RE_G = /\b(?:CAMS|KFINTECH|KFin\s*Tech(?:nologies)?|KARVY)\b/gi;

/** Lines that are never part of a scheme name. */
const NOISE_RE =
  /\b(?:PAN|KYC|Nominee|E-?mail|Mobile|Joint|Page\s+\d+|Opening\s+Unit\s+Balance|Closing\s+Unit\s+Balance|Registrar|Consolidated\s+Account|Statement|Folio|Total)\b/i;

const num = (s: string): number | null => {
  const n = Number(s.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};
const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp;
const normalizeFolio = (s: string) => s.replace(/\s+/g, "");
const isoDay = (raw: string | undefined): string | undefined =>
  raw ? (normalizeStatementDate(raw)?.slice(0, 10) ?? undefined) : undefined;

function folioOn(line: string): string | null {
  const m = FOLIO_LABEL_RE.exec(line);
  return m && /\d/.test(m[1]) ? normalizeFolio(m[1]) : null;
}

function amcHeading(line: string): string | null {
  const m = AMC_HEADING_RE.exec(line);
  return m ? m[1].replace(/\s+/g, " ").trim() : null;
}

// ─── Scheme names ────────────────────────────────────────────────────────────
/**
 * "128AXSGF-Axis ELSS Tax Saver Fund - Direct Growth (Non-Demat) - ISIN:
 * INF…(Advisor: DIRECT) Registrar : KFINTECH" → "Axis ELSS Tax Saver Fund -
 * Direct Growth". Strips the RTA scheme-code prefix (it always contains a
 * digit, so a real leading word like "ICICI" is never mistaken for one).
 */
function cleanSchemeName(raw: string): string {
  return raw
    .replace(/\(\s*Advisor\s*:[^)]*\)/gi, " ")
    .replace(/\bAdvisor\s*:\s*\S+/gi, " ")
    .replace(/\bRegistrar\s*:?.*$/i, " ")
    .replace(/\bISIN\s*:?/gi, " ")
    .replace(ISIN_RE_G, " ")
    .replace(/\((?:Non[-\s]?Demat|Demat)\)/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[A-Z0-9]*\d[A-Z0-9]*\s*-\s*/, "")
    .replace(/^[\s\-–:,]+|[\s\-–:,]+$/g, "")
    .slice(0, 120);
}

/** Text that continues a scheme name begun on an earlier line: empty, a leading dash/bracket, lowercase, or a plan/option word. */
function looksLikeContinuation(text: string): boolean {
  const t = text.trim();
  if (!t || /^[-–(&,]/.test(t) || /^[a-z]/.test(t)) return true;
  return /^(?:plan|option|growth|idcw|dividend|direct|regular|payout|reinvest\w*|bonus)\b/i.test(t);
}

const endsOpen = (text: string) => /[-–&(,]\s*$/.test(text);

/** A line that could be part of a wrapped scheme name — letters, no figures, no ISIN, no labels. */
function isNameFragment(line: string): boolean {
  if (!/[A-Za-z]{2}/.test(line)) return false;
  if (ISIN_RE.test(line) || NOISE_RE.test(line) || amcHeading(line)) return false;
  if (/^\d{1,2}[-/. ]/.test(line)) return false; // a date-led transaction row
  return !HAS_DECIMAL_RE.test(line);
}

/** Scheme name for the ISIN line at `i` — its text before "ISIN", plus up to two wrapped lines above it. */
function detailedSchemeName(lines: string[], i: number): string {
  const line = lines[i];
  const isinAt = line.search(ISIN_RE);
  const keywordAt = line.search(/\bISIN\b/i);
  let head = line.slice(0, keywordAt >= 0 && keywordAt <= isinAt ? keywordAt : isinAt);
  // A folio label sharing the scheme line: the name follows it.
  const folio = FOLIO_LABEL_RE.exec(head);
  if (folio && /\d/.test(folio[1])) head = head.slice(folio.index + folio[0].length);
  head = head.replace(/\b(?:KYC|PAN)\s*:\s*\S+/gi, " ");

  const parts = [head];
  for (let k = i - 1; k >= Math.max(0, i - 2); k--) {
    const prev = lines[k];
    if (!isNameFragment(prev)) break;
    if (!looksLikeContinuation(parts[0]) && !endsOpen(prev)) break;
    parts.unshift(prev);
  }
  const name = cleanSchemeName(parts.join(" "));
  // Some layouts print the name AFTER the ISIN instead.
  return name || cleanSchemeName(line.slice(isinAt + 12));
}

// ─── Detailed layout ─────────────────────────────────────────────────────────
function parseDetailed(lines: string[]): { schemes: MfScheme[]; skipped: number } {
  const schemes: MfScheme[] = [];
  let skipped = 0;
  let amc: string | undefined;
  let folio = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = amcHeading(line);
    if (heading) {
      amc = heading;
      continue;
    }
    const folioHere = folioOn(line);
    if (folioHere) folio = folioHere;

    const isin = ISIN_RE.exec(line)?.[1];
    if (!isin) continue;

    // This scheme's block runs until the next scheme line, folio or AMC heading.
    let end = i + 1;
    while (
      end < lines.length &&
      !ISIN_RE.test(lines[end]) &&
      !folioOn(lines[end]) &&
      !amcHeading(lines[end])
    ) {
      end++;
    }
    const block = lines.slice(i, end).join("\n");

    const unitsM = CLOSING_UNITS_RE.exec(block);
    const navM = NAV_RE.exec(block);
    const costM = COST_RE.exec(block);
    const marketM = MARKET_RE.exec(block);

    const nav = navM ? num(navM[2]) : null;
    let marketValue = marketM ? num(marketM[2]) : null;
    let units = unitsM ? num(unitsM[1]) : null;
    if (marketValue === null && units !== null && nav) marketValue = round(units * nav, 2);
    if (units === null && marketValue !== null && nav) units = round(marketValue / nav, 3);
    if (units === null || marketValue === null) continue; // an ISIN mention, not a holding block
    if (units <= 0 || marketValue <= 0) {
      skipped++;
      continue;
    }

    const costValue = costM ? num(costM[1]) : null;
    schemes.push({
      folio,
      schemeName: detailedSchemeName(lines, i),
      isin,
      amc,
      units,
      nav: nav ?? undefined,
      costValue: costValue !== null && costValue > 0 ? costValue : undefined,
      marketValue,
      valuationDate: isoDay(marketM?.[1] ?? navM?.[1]),
    });
  }
  return { schemes, skipped };
}

// ─── Summary layout ──────────────────────────────────────────────────────────
const HEADER_WORD_RE_G =
  /\b(?:folio|scheme|units?|balance|nav|cost|market|value|isin|registrar|rta)\b/gi;

function isTableHeader(line: string): boolean {
  return (line.match(HEADER_WORD_RE_G) ?? []).length >= 3 && !/\d[\d,]*\.\d+/.test(line);
}

type SummaryValues = { units: number; nav?: number; costValue?: number; marketValue: number };

/**
 * Identify units, NAV and market value among a row's figures without
 * trusting column order: try every (units, NAV, value) triple and keep the
 * one where units × NAV comes closest to the value (must be within 2%). The
 * single figure left over, if exactly one, is the cost value.
 *   → { values } for a live holding, "zero" for a redeemed/closed one, or
 *     null when the row can't be read with confidence.
 */
function assignSummaryValues(nums: number[]): SummaryValues | "zero" | null {
  let best: { u: number; n: number; m: number; err: number } | null = null;
  for (let m = 0; m < nums.length; m++) {
    if (nums[m] <= 0) continue;
    for (let u = 0; u < nums.length; u++) {
      if (u === m || nums[u] <= 0) continue;
      for (let n = 0; n < nums.length; n++) {
        if (n === m || n === u || nums[n] <= 0) continue;
        const err = Math.abs(nums[u] * nums[n] - nums[m]) / nums[m];
        // Ties (units ↔ NAV are interchangeable in a product): prefer the
        // earlier column as units, which is how every known layout prints them.
        if (!best || err < best.err - 1e-9) best = { u, n, m, err };
      }
    }
  }
  if (best && best.err <= 0.02) {
    const rest = nums.filter((_, idx) => idx !== best.u && idx !== best.n && idx !== best.m);
    return {
      units: nums[best.u],
      nav: nums[best.n],
      costValue: rest.length === 1 && rest[0] > 0 ? rest[0] : undefined,
      marketValue: nums[best.m],
    };
  }
  if (nums.some((v) => v === 0)) return "zero"; // a 0.000 balance / 0.00 value — closed folio
  return null;
}

type SummaryRowParts = {
  folio: string;
  isin: string;
  /** The name text as printed (uncleaned) — joined with wrapped lines before cleaning, so a "Fund -" / "Direct Plan" wrap keeps its dash. */
  rawName: string;
  nums: number[];
  date?: string;
};

function splitSummaryRow(line: string): SummaryRowParts {
  let rest = line;
  let folio = "";
  const leading = LEADING_FOLIO_RE.exec(rest);
  if (leading) {
    folio = normalizeFolio(leading[1]);
    rest = rest.slice(leading[0].length);
  } else {
    const labelled = FOLIO_LABEL_RE.exec(rest);
    if (labelled && /\d/.test(labelled[1])) {
      folio = normalizeFolio(labelled[1]);
      rest = rest.replace(labelled[0], " ");
    }
  }
  const isin = ISIN_RE.exec(rest)?.[1] ?? "";
  const date = rest.match(DATE_RE_G)?.[0];

  // Mask everything that isn't the scheme name, then keep the longest
  // remaining text run — robust to the name sitting before or after the ISIN.
  const MARK = "\u0001";
  const masked = rest
    .replace(/\(\s*Advisor\s*:[^)]*\)/gi, MARK)
    .replace(/\bISIN\s*:?/gi, MARK)
    .replace(ISIN_RE_G, MARK)
    .replace(DATE_RE_G, MARK)
    .replace(REGISTRAR_TOKEN_RE_G, MARK)
    .replace(/\bRegistrar\s*:?/gi, MARK);
  const nums = (masked.match(DECIMAL_RE_G) ?? []).map((s) => num(s) ?? 0);
  const rawName =
    masked
      .replace(DECIMAL_RE_G, MARK)
      .split(MARK)
      .filter((s) => /[A-Za-z]{2}/.test(cleanSchemeName(s)))
      .sort((a, b) => cleanSchemeName(b).length - cleanSchemeName(a).length)[0] ?? "";
  return { folio, isin, rawName: rawName.trim(), nums, date };
}

/** Words that only a scheme-name tail would carry — keeps a disclaimer sentence from being glued onto the last row. */
const NAME_TAIL_RE =
  /\b(?:fund|plan|growth|option|idcw|dividend|direct|regular|index|fof|etf|payout|reinvest\w*|bonus|series|cap|equity|debt|hybrid|liquid|gilt|bond|savings|tax|saver)\b/i;

function parseSummary(lines: string[]): { schemes: MfScheme[]; skipped: number } {
  const schemes: MfScheme[] = [];
  let skipped = 0;
  let amc: string | undefined;
  let currentFolio = "";
  /** A row's folio + name start printed on the line ABOVE its figures. */
  let pending: { folio: string; rawName: string } | null = null;
  /** The row a wrapped name tail on the next line belongs to. */
  let lastRow: { scheme: MfScheme; rawName: string; tails: number } | null = null;

  for (const line of lines) {
    const heading = amcHeading(line);
    if (heading) {
      amc = heading;
      pending = null;
      lastRow = null;
      continue;
    }
    if (isTableHeader(line)) {
      pending = null;
      lastRow = null;
      continue;
    }

    const parts = splitSummaryRow(line);
    const isRow = parts.nums.length >= 2 && (parts.isin !== "" || LEADING_FOLIO_RE.test(line));
    if (isRow) {
      const folio = parts.folio || pending?.folio || currentFolio;
      const rawName = pending ? `${pending.rawName} ${parts.rawName}` : parts.rawName;
      pending = null;
      lastRow = null;
      const values = assignSummaryValues(parts.nums);
      if (values === "zero") {
        skipped++;
        continue;
      }
      if (!values || values.units <= 0 || values.marketValue <= 0) continue;
      const scheme: MfScheme = {
        folio,
        schemeName: cleanSchemeName(rawName),
        isin: parts.isin,
        amc,
        ...values,
        valuationDate: isoDay(parts.date),
      };
      schemes.push(scheme);
      lastRow = { scheme, rawName, tails: 0 };
      continue;
    }

    const labelledFolio = folioOn(line);
    if (labelledFolio && parts.nums.length === 0) {
      // "Folio No: 123 / 0" on its own line, above that folio's rows.
      currentFolio = labelledFolio;
      pending = null;
      lastRow = null;
      continue;
    }
    if (LEADING_FOLIO_RE.test(line) && parts.nums.length === 0) {
      pending = { folio: parts.folio, rawName: parts.rawName };
      lastRow = null;
      continue;
    }
    if (isNameFragment(line) && line.length <= 60) {
      if (pending) {
        pending.rawName = `${pending.rawName} ${line}`;
        continue;
      }
      if (
        lastRow &&
        lastRow.tails < 2 &&
        (looksLikeContinuation(line) || NAME_TAIL_RE.test(line))
      ) {
        lastRow.rawName = `${lastRow.rawName} ${line}`;
        lastRow.scheme.schemeName = cleanSchemeName(lastRow.rawName);
        lastRow.tails++;
        continue;
      }
    }
    pending = null;
    lastRow = null;
  }
  return { schemes, skipped };
}

// ─── Entry point ─────────────────────────────────────────────────────────────
function mostCommon(values: string[]): string {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = "";
  let bestCount = 0;
  for (const [v, c] of counts) {
    if (c > bestCount) {
      best = v;
      bestCount = c;
    }
  }
  return best;
}

/**
 * Parse a CAMS / KFintech MF CAS from its extracted text lines. Picks the
 * layout by the "Closing Unit Balance" label only the detailed CAS prints.
 * Never throws; an unrecognised statement just yields no schemes.
 */
export function parseMfCasLines(rawLines: string[]): MfCasParseResult {
  const lines = rawLines.map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const layout: MfCasLayout = lines.some((l) => /Closing\s+Unit\s+Balance/i.test(l))
    ? "detailed"
    : "summary";
  const { schemes: found, skipped } =
    layout === "detailed" ? parseDetailed(lines) : parseSummary(lines);

  // A summary table repeated on a later page must not double-count a scheme.
  const seen = new Set<string>();
  const schemes = found.filter((s) => {
    const key = `${s.folio}|${s.isin}|${s.schemeName}|${s.units}|${s.marketValue}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const valuationDates = schemes.flatMap((s) => (s.valuationDate ? [s.valuationDate] : []));
  return {
    layout,
    statementDate: mostCommon(valuationDates) || detectStatementDate(lines),
    schemes,
    skippedZeroBalance: skipped,
  };
}
