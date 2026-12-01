/**
 * Indian financial-year helpers (1 April – 31 March), shared by the Swing
 * Desk edge analytics and the capital-gains engine. Every date here is a
 * calendar DAY taken from the first 10 characters of an ISO string — the
 * same UTC-sliced convention the tradebook parser, PnlHeatmap and the
 * import pipeline already use — so no timezone can shift a trade across a
 * 31 March / 1 April boundary.
 */

/** "2026-11-05T14:00:00.000Z" → "2026-11-05". */
export const isoDay = (iso: string): string => iso.slice(0, 10);

/** Whole days since 1970-01-01 for an ISO date (UTC), for exact day arithmetic. */
export function dayNumber(iso: string): number {
  const [y, m, d] = isoDay(iso).split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

/** Calendar days between two ISO dates (b − a), never negative. */
export function daysBetween(a: string, b: string): number {
  return Math.max(0, dayNumber(b) - dayNumber(a));
}

/** "2026-27" for any day from 2026-04-01 to 2027-03-31. */
export function financialYearOf(iso: string): string {
  const [y, m] = isoDay(iso).split("-").map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

/** "2026-27" → { from: "2026-04-01", to: "2027-03-31" } (inclusive). */
export function financialYearRange(fy: string): { from: string; to: string } {
  const start = Number(fy.slice(0, 4));
  return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

/** Distinct FYs among the given dates, newest first, always including `ensure` (e.g. the current FY). */
export function financialYearsFrom(dates: readonly string[], ensure?: string): string[] {
  const set = new Set(dates.map(financialYearOf));
  if (ensure) set.add(ensure);
  return [...set].sort((a, b) => b.localeCompare(a));
}
