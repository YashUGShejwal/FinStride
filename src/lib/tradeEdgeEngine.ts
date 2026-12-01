/**
 * Swing Desk edge analytics — pure functions over CLOSED trades. No store,
 * no React. ₹ amounts are plain rupees; percentages plain percents.
 *
 * Realized P&L uses the same definition as the Swing Desk's Performance
 * Ribbon: `netPnl ?? pnl` (net of charges when known). Trades closed
 * manually without an exit price have neither, so they're left out of every
 * P&L metric and counted in `excludedNoExit` instead.
 *
 * Expectancy is the average realized result per trade —
 * winRate·avgWin − lossRate·avgLoss with both rates taken over ALL closed
 * trades (breakevens included), which is algebraically totalNet ÷ count.
 * Drawdown runs on the cumulative realized net equity curve, ordered by exit
 * day (then entry day), starting from ₹0.
 */

import type { Trade } from "./store";
import { daysBetween, financialYearOf, isoDay } from "./financialYear";

// ─── Filters & classification ────────────────────────────────────────────────
export type TradeStyle = "intraday" | "swing" | "positional" | "fno";
export type StyleFilter = "all" | "delivery" | "intraday" | "fno";

export type EdgeFilter = {
  style?: StyleFilter;
  /** Inclusive exit-day bounds, "YYYY-MM-DD". */
  from?: string;
  to?: string;
  /** Indian financial year by exit day, e.g. "2026-27". */
  fy?: string;
};

export const TRADE_STYLE_LABEL: Record<TradeStyle, string> = {
  intraday: "Intraday",
  swing: "Swing (1–365d)",
  positional: "Positional (>365d)",
  fno: "F&O",
};

/** Holding days beyond which an equity trade counts as positional rather than swing. */
export const POSITIONAL_AFTER_DAYS = 365;

export function tradeStyle(t: Pick<Trade, "assetClass" | "entryDate" | "exitDate">): TradeStyle {
  if (t.assetClass === "fno") return "fno";
  const days = t.exitDate ? daysBetween(t.entryDate, t.exitDate) : 0;
  if (days === 0) return "intraday";
  return days > POSITIONAL_AFTER_DAYS ? "positional" : "swing";
}

export type ExitBucket = "target" | "stop_loss" | "manual" | "tradebook" | "unspecified";

export const EXIT_BUCKET_LABEL: Record<ExitBucket, string> = {
  target: "Target Hit",
  stop_loss: "Stop Loss",
  manual: "Manual",
  tradebook: "Tradebook Exit",
  unspecified: "Unspecified",
};

/** exitReason first (auto-computed on every close), else the manual close panel's pick. */
export function exitBucket(t: Pick<Trade, "exitReason" | "closeReason">): ExitBucket {
  switch (t.exitReason) {
    case "target":
      return "target";
    case "stop_loss":
      return "stop_loss";
    case "manual":
      return "manual";
    case "tradebook_sync":
      return "tradebook";
  }
  if (t.closeReason === "target") return "target";
  if (t.closeReason === "stoploss") return "stop_loss";
  if (t.closeReason === "other") return "manual";
  return "unspecified";
}

/** Realized net P&L (same as the Performance Ribbon), or undefined when no exit was recorded. */
export const realizedNet = (t: Pick<Trade, "netPnl" | "pnl">): number | undefined =>
  t.netPnl ?? t.pnl;

const chargesOf = (t: Pick<Trade, "charges">) => (t.charges && t.charges > 0 ? t.charges : 0);
/** Gross P&L before charges: `pnl` when stamped, else net + charges. */
const grossOf = (t: Pick<Trade, "pnl" | "netPnl" | "charges">, net: number) =>
  t.pnl ?? net + chargesOf(t);

/** |net| below half a paisa is a breakeven, not a win or loss. */
const BREAKEVEN_EPSILON = 0.005;

export function matchesFilter(t: Trade, f: EdgeFilter): boolean {
  const style = tradeStyle(t);
  switch (f.style ?? "all") {
    case "delivery":
      if (style !== "swing" && style !== "positional") return false;
      break;
    case "intraday":
      if (style !== "intraday") return false;
      break;
    case "fno":
      if (style !== "fno") return false;
      break;
  }
  const exit = t.exitDate ? isoDay(t.exitDate) : null;
  if ((f.from || f.to || f.fy) && !exit) return false;
  if (exit && f.from && exit < f.from) return false;
  if (exit && f.to && exit > f.to) return false;
  if (exit && f.fy && financialYearOf(exit) !== f.fy) return false;
  return true;
}

// ─── Results ─────────────────────────────────────────────────────────────────
export type BucketStats = {
  count: number;
  wins: number;
  /** wins ÷ count × 100; null when count is 0. */
  winRatePct: number | null;
  netPnl: number;
  /** netPnl ÷ count; null when count is 0. */
  avgPnl: number | null;
};

export type EquityPoint = {
  index: number;
  tradeId: string;
  ticker: string;
  exitDay: string;
  net: number;
  cumulativeNet: number;
  /** Peak-to-here decline, ≤ 0 (0 at a new high). */
  drawdown: number;
};

export type EdgeMetrics = {
  totalClosed: number;
  /** Closed trades in the filter with no recorded exit price — left out of every P&L figure. */
  excludedNoExit: number;
  winCount: number;
  lossCount: number;
  breakevenCount: number;
  winRatePct: number | null;
  lossRatePct: number | null;
  avgWin: number;
  avgLoss: number;
  payoffRatio: number | null;
  profitFactor: number | null;
  expectancyPerTrade: number | null;
  totalGrossPnl: number;
  totalCharges: number;
  totalNetPnl: number;
  /** Charges as a % of gross profit (sum of positive gross P&L); null when there's none. */
  chargesDragPct: number | null;
  maxDrawdownRs: number;
  /** Max decline as a % of the running peak; null while the curve never rose above ₹0. */
  maxDrawdownPct: number | null;
  longestWinStreak: number;
  longestLossStreak: number;
  avgHoldingDaysWinners: number | null;
  avgHoldingDaysLosers: number | null;
  byExitReason: { bucket: ExitBucket; label: string; stats: BucketStats }[];
  bySide: { side: Trade["direction"]; stats: BucketStats }[];
  byStyle: { style: TradeStyle; label: string; stats: BucketStats }[];
  series: EquityPoint[];
};

// ─── Engine ──────────────────────────────────────────────────────────────────
type Scored = { t: Trade; net: number; gross: number; charges: number };

function bucketStats(rows: readonly Scored[]): BucketStats {
  const count = rows.length;
  const wins = rows.filter((r) => r.net > BREAKEVEN_EPSILON).length;
  const netPnl = rows.reduce((s, r) => s + r.net, 0);
  return {
    count,
    wins,
    winRatePct: count > 0 ? (wins / count) * 100 : null,
    netPnl,
    avgPnl: count > 0 ? netPnl / count : null,
  };
}

const mean = (xs: number[]) => (xs.length > 0 ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

export function computeEdgeMetrics(trades: readonly Trade[], filter: EdgeFilter = {}): EdgeMetrics {
  const inScope = trades.filter((t) => t.status === "closed" && matchesFilter(t, filter));
  const scored: Scored[] = [];
  let excludedNoExit = 0;
  for (const t of inScope) {
    const net = realizedNet(t);
    if (net === undefined || !Number.isFinite(net)) {
      excludedNoExit++;
      continue;
    }
    scored.push({ t, net, gross: grossOf(t, net), charges: chargesOf(t) });
  }

  // Chronological: exit day, then entry day, then id — deterministic ties.
  scored.sort(
    (a, b) =>
      isoDay(a.t.exitDate ?? a.t.entryDate).localeCompare(isoDay(b.t.exitDate ?? b.t.entryDate)) ||
      a.t.entryDate.localeCompare(b.t.entryDate) ||
      a.t.id.localeCompare(b.t.id),
  );

  const wins = scored.filter((r) => r.net > BREAKEVEN_EPSILON);
  const losses = scored.filter((r) => r.net < -BREAKEVEN_EPSILON);
  const total = scored.length;
  const grossWins = wins.reduce((s, r) => s + r.net, 0);
  const grossLosses = Math.abs(losses.reduce((s, r) => s + r.net, 0));
  const avgWin = wins.length > 0 ? grossWins / wins.length : 0;
  const avgLoss = losses.length > 0 ? grossLosses / losses.length : 0;
  const totalNetPnl = scored.reduce((s, r) => s + r.net, 0);
  const totalCharges = scored.reduce((s, r) => s + r.charges, 0);
  const totalGrossPnl = scored.reduce((s, r) => s + r.gross, 0);
  const grossProfit = scored.reduce((s, r) => s + Math.max(0, r.gross), 0);

  // Equity curve, drawdown and streaks in one chronological walk.
  let cumulative = 0;
  let peak = 0;
  let maxDrawdownRs = 0;
  let maxDrawdownPct: number | null = null;
  let winRun = 0;
  let lossRun = 0;
  let longestWinStreak = 0;
  let longestLossStreak = 0;
  const series: EquityPoint[] = scored.map((r, index) => {
    cumulative += r.net;
    peak = Math.max(peak, cumulative);
    const decline = peak - cumulative;
    if (decline > maxDrawdownRs) maxDrawdownRs = decline;
    if (peak > 0) {
      const pct = (decline / peak) * 100;
      if (maxDrawdownPct === null || pct > maxDrawdownPct) maxDrawdownPct = pct;
    }
    if (r.net > BREAKEVEN_EPSILON) {
      winRun++;
      lossRun = 0;
    } else if (r.net < -BREAKEVEN_EPSILON) {
      lossRun++;
      winRun = 0;
    } else {
      winRun = 0;
      lossRun = 0;
    }
    longestWinStreak = Math.max(longestWinStreak, winRun);
    longestLossStreak = Math.max(longestLossStreak, lossRun);
    return {
      index,
      tradeId: r.t.id,
      ticker: r.t.ticker,
      exitDay: isoDay(r.t.exitDate ?? r.t.entryDate),
      net: r.net,
      cumulativeNet: cumulative,
      drawdown: decline > 0 ? -decline : 0,
    };
  });

  const holdDays = (rows: Scored[]) =>
    mean(rows.filter((r) => r.t.exitDate).map((r) => daysBetween(r.t.entryDate, r.t.exitDate!)));

  const groupBy = <K extends string>(keyOf: (r: Scored) => K, order: readonly K[]) =>
    order
      .map((k) => ({ key: k, stats: bucketStats(scored.filter((r) => keyOf(r) === k)) }))
      .filter((g) => g.stats.count > 0);

  const EXIT_ORDER: readonly ExitBucket[] = [
    "target",
    "stop_loss",
    "manual",
    "tradebook",
    "unspecified",
  ];
  const STYLE_ORDER: readonly TradeStyle[] = ["intraday", "swing", "positional", "fno"];
  const SIDE_ORDER: readonly Trade["direction"][] = ["LONG", "SHORT"];

  return {
    totalClosed: total,
    excludedNoExit,
    winCount: wins.length,
    lossCount: losses.length,
    breakevenCount: total - wins.length - losses.length,
    winRatePct: total > 0 ? (wins.length / total) * 100 : null,
    lossRatePct: total > 0 ? (losses.length / total) * 100 : null,
    avgWin,
    avgLoss,
    payoffRatio: losses.length > 0 && avgLoss > 0 ? avgWin / avgLoss : null,
    profitFactor: grossLosses > 0 ? grossWins / grossLosses : null,
    expectancyPerTrade: total > 0 ? totalNetPnl / total : null,
    totalGrossPnl,
    totalCharges,
    totalNetPnl,
    chargesDragPct: grossProfit > 0 ? (totalCharges / grossProfit) * 100 : null,
    maxDrawdownRs,
    maxDrawdownPct,
    longestWinStreak,
    longestLossStreak,
    avgHoldingDaysWinners: holdDays(wins),
    avgHoldingDaysLosers: holdDays(losses),
    byExitReason: groupBy((r) => exitBucket(r.t), EXIT_ORDER).map((g) => ({
      bucket: g.key,
      label: EXIT_BUCKET_LABEL[g.key],
      stats: g.stats,
    })),
    bySide: groupBy((r) => r.t.direction, SIDE_ORDER).map((g) => ({ side: g.key, stats: g.stats })),
    byStyle: groupBy((r) => tradeStyle(r.t), STYLE_ORDER).map((g) => ({
      style: g.key,
      label: TRADE_STYLE_LABEL[g.key],
      stats: g.stats,
    })),
    series,
  };
}
