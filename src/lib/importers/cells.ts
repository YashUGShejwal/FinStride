/**
 * Spreadsheet cell → grid string conversion for the .xlsx import path.
 *
 * The tabular parsers (tradebookParser / csvStatementParser) only ever see a
 * `string[][]` grid — exactly what a CSV produces. An .xlsx sheet, however,
 * arrives from read-excel-file as typed cells (string | number | boolean |
 * Date | null), so every cell is normalized here into the SAME textual shape
 * a CSV export of that sheet would have carried. Pure and dependency-free on
 * purpose: unit-testable without loading the xlsx reader.
 *
 * Dates — read-excel-file converts date-formatted serial numbers into JS
 * `Date`s whose UTC fields hold the spreadsheet's wall-clock value (Excel
 * stores no timezone). We therefore read the UTC fields and emit:
 *   - a time-only cell (Excel's 1899-12-30/31 base date) → "HH:MM:SS"
 *   - a date at exactly midnight                          → "YYYY-MM-DD"
 *   - a date with a time of day                           → "YYYY-MM-DD HH:MM:SS"
 * The date/time separator is a SPACE, never "T": normalizeStatementDate's
 * `^\d{4}-\d{1,2}-\d{1,2}\b` needs a word boundary after the day, and "T" is a
 * word character — "2026-01-15T09:20:11" would be rejected outright. Times are
 * rounded to the nearest second first, because Excel's fractional-day serials
 * routinely land a few ms short (09:20:10.999).
 *
 * Numbers — xlsxReader passes read-excel-file a `parseNumber` that wraps each
 * numeric cell's RAW XML text in a RawNumber instead of converting it to a JS
 * number, so long broker order/trade ids keep every digit the file stored.
 * Raw text in scientific notation (how Excel itself writes very large values,
 * e.g. "1.3000000000000123E+18") is expanded to plain digits by string
 * manipulation — no float round-trip, no "1.3e+18" ever reaching a parser.
 */

/** A numeric cell's raw text exactly as stored in the sheet XML. */
export type RawNumber = { readonly kind: "xlsx-number"; readonly raw: string };

/** `parseNumber` callback for read-excel-file — keep numeric cells as raw text. */
export function rawNumber(raw: string): RawNumber {
  return { kind: "xlsx-number", raw };
}

function isRawNumber(v: unknown): v is RawNumber {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as { kind?: unknown }).kind === "xlsx-number" &&
    typeof (v as { raw?: unknown }).raw === "string"
  );
}

/**
 * "1.3000000000000123E+18" → "1300000000000012300", "-2.5e-3" → "-0.0025".
 * Pure string shifting of the decimal point, so no digit is altered. Returns
 * null for anything that isn't scientific notation.
 */
export function expandExponent(text: string): string | null {
  const m = /^([+-]?)(\d+)(?:\.(\d*))?[eE]([+-]?\d+)$/.exec(text.trim());
  if (!m) return null;
  const sign = m[1] === "-" ? "-" : "";
  const intPart = m[2];
  const fracPart = m[3] ?? "";
  const exponent = Number(m[4]);
  const digits = intPart + fracPart;
  const point = intPart.length + exponent;

  let out: string;
  if (point >= digits.length) {
    out = digits + "0".repeat(point - digits.length);
  } else if (point <= 0) {
    out = "0." + "0".repeat(-point) + digits;
  } else {
    out = digits.slice(0, point) + "." + digits.slice(point);
  }
  // Tidy: no leading zeros on the integer part, no trailing zeros after a point.
  out = out.replace(/^0+(?=\d)/, "");
  if (out.includes(".")) out = out.replace(/\.?0+$/, "");
  return sign + out;
}

function numericText(text: string): string {
  const t = text.trim();
  return expandExponent(t) ?? t;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

function formatDate(value: Date): string {
  const ms = value.getTime();
  if (Number.isNaN(ms)) return "";
  const d = new Date(Math.round(ms / 1000) * 1000);
  const time = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
  if (d.getUTCFullYear() < 1900) return time; // time-only cell on Excel's base date
  const day = `${String(d.getUTCFullYear()).padStart(4, "0")}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  return time === "00:00:00" ? day : `${day} ${time}`;
}

/** Normalize one spreadsheet cell to the string a CSV export would have carried. */
export function cellToString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (isRawNumber(value)) return numericText(value.raw);
  if (typeof value === "number") return Number.isFinite(value) ? numericText(String(value)) : "";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) return formatDate(value);
  return String(value);
}
