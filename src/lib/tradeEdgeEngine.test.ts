import { describe, expect, it } from "vitest";
import type { Trade } from "./store";
import { computeEdgeMetrics, exitBucket, tradeStyle } from "./tradeEdgeEngine";
import {
  daysBetween,
  financialYearOf,
  financialYearRange,
  financialYearsFrom,
} from "./financialYear";

// Synthetic trades only.

const closed = (id: string, patch: Partial<Trade>): Trade => ({
  id,
  ticker: id,
  entryDate: "2026-04-01T09:30:00.000Z",
  direction: "LONG",
  qty: 1,
  entryPrice: 100,
  targetPrice: 110,
  stopLoss: 95,
  source: "Self",
  partition: "Primary Broker",
  status: "closed",
  ...patch,
});

// Chronological exits: +1000, −500, −300, +2000, −200 → equity 1000, 500, 200, 2200, 2000.
const T1 = closed("T1", {
  exitDate: "2026-04-10T15:00:00.000Z",
  pnl: 1100,
  netPnl: 1000,
  charges: 100,
  exitReason: "target",
});
const T2 = closed("T2", {
  entryDate: "2026-05-01T09:30:00.000Z",
  exitDate: "2026-05-01T15:00:00.000Z",
  pnl: -450,
  netPnl: -500,
  charges: 50,
  exitReason: "stop_loss",
});
const T3 = closed("T3", {
  direction: "SHORT",
  entryDate: "2026-06-01T09:20:00.000Z",
  exitDate: "2026-06-01T14:00:00.000Z",
  pnl: -280,
  netPnl: -300,
  charges: 20,
  exitReason: "tradebook_sync",
});
const T4 = closed("T4", {
  entryDate: "2025-01-01T09:30:00.000Z",
  exitDate: "2026-07-01T15:00:00.000Z",
  pnl: 2000,
  closeReason: "other",
});
const T5 = closed("T5", {
  assetClass: "fno",
  entryDate: "2026-08-01T09:30:00.000Z",
  exitDate: "2026-08-05T15:00:00.000Z",
  pnl: -150,
  netPnl: -200,
  charges: 50,
  exitReason: "manual",
});
const NO_EXIT = closed("T6", { exitDate: "2026-09-01T15:00:00.000Z" }); // closed manually, no exit price
const OPEN = closed("T7", { status: "open", pnl: 999 });
const ALL = [T5, OPEN, T3, T1, NO_EXIT, T4, T2]; // deliberately out of order

describe("financial year helpers", () => {
  it("splits on 31 March / 1 April", () => {
    expect(financialYearOf("2026-03-31T23:00:00.000Z")).toBe("2025-26");
    expect(financialYearOf("2026-04-01T00:00:00.000Z")).toBe("2026-27");
    expect(financialYearOf("2099-12-31")).toBe("2099-00");
    expect(financialYearRange("2026-27")).toEqual({ from: "2026-04-01", to: "2027-03-31" });
  });

  it("counts calendar days and lists FYs newest first", () => {
    expect(daysBetween("2025-01-01T09:30:00.000Z", "2026-07-01T15:00:00.000Z")).toBe(546);
    expect(daysBetween("2026-05-01", "2026-04-01")).toBe(0);
    expect(financialYearsFrom(["2026-05-01", "2025-06-01"], "2027-28")).toEqual([
      "2027-28",
      "2026-27",
      "2025-26",
    ]);
  });
});

describe("classification", () => {
  it("styles trades by asset class and holding days", () => {
    expect([T1, T2, T3, T4, T5].map(tradeStyle)).toEqual([
      "swing",
      "intraday",
      "intraday",
      "positional",
      "fno",
    ]);
  });

  it("buckets exits by exitReason, falling back to the manual close pick", () => {
    expect([T1, T2, T3, T4, T5].map(exitBucket)).toEqual([
      "target",
      "stop_loss",
      "tradebook",
      "manual",
      "manual",
    ]);
    expect(exitBucket({})).toBe("unspecified");
  });
});

describe("computeEdgeMetrics — core metrics", () => {
  const m = computeEdgeMetrics(ALL);

  it("counts closed trades with an exit, skipping open and no-exit ones", () => {
    expect(m).toMatchObject({
      totalClosed: 5,
      excludedNoExit: 1,
      winCount: 2,
      lossCount: 3,
      breakevenCount: 0,
    });
    expect(m.winRatePct).toBe(40);
    expect(m.lossRatePct).toBe(60);
  });

  it("averages, payoff, profit factor and expectancy", () => {
    expect(m.avgWin).toBe(1500);
    expect(m.avgLoss).toBeCloseTo(1000 / 3, 10);
    expect(m.payoffRatio).toBeCloseTo(4.5, 10);
    expect(m.profitFactor).toBe(3);
    // 0.4 × 1500 − 0.6 × 333.33 = 400 = total net ÷ 5.
    expect(m.expectancyPerTrade).toBeCloseTo(400, 10);
  });

  it("gross, charges, net and charges drag", () => {
    expect(m.totalNetPnl).toBe(2000);
    expect(m.totalCharges).toBe(220);
    expect(m.totalGrossPnl).toBe(2220); // T4 has no netPnl → pnl counts as both
    expect(m.chargesDragPct).toBeCloseTo((220 / 3100) * 100, 10);
  });

  it("max drawdown on the chronological net equity curve", () => {
    expect(m.series.map((p) => p.cumulativeNet)).toEqual([1000, 500, 200, 2200, 2000]);
    expect(m.series.map((p) => p.drawdown)).toEqual([0, -500, -800, 0, -200]);
    expect(Object.is(m.series[0].drawdown, 0)).toBe(true); // a clean 0, never -0
    expect(m.maxDrawdownRs).toBe(800);
    expect(m.maxDrawdownPct).toBe(80);
  });

  it("streaks and holding days", () => {
    expect(m.longestWinStreak).toBe(1);
    expect(m.longestLossStreak).toBe(2);
    expect(m.avgHoldingDaysWinners).toBe((9 + 546) / 2);
    expect(m.avgHoldingDaysLosers).toBeCloseTo(4 / 3, 10);
  });
});

describe("computeEdgeMetrics — attribution", () => {
  const m = computeEdgeMetrics(ALL);

  it("by exit reason", () => {
    expect(m.byExitReason.map((b) => [b.bucket, b.stats.count, b.stats.netPnl])).toEqual([
      ["target", 1, 1000],
      ["stop_loss", 1, -500],
      ["manual", 2, 1800],
      ["tradebook", 1, -300],
    ]);
    expect(m.byExitReason.find((b) => b.bucket === "manual")?.stats).toMatchObject({
      wins: 1,
      winRatePct: 50,
      avgPnl: 900,
    });
  });

  it("by side and by style", () => {
    expect(m.bySide.map((b) => [b.side, b.stats.netPnl])).toEqual([
      ["LONG", 2300],
      ["SHORT", -300],
    ]);
    expect(m.byStyle.map((b) => [b.style, b.stats.count, b.stats.netPnl])).toEqual([
      ["intraday", 2, -800],
      ["swing", 1, 1000],
      ["positional", 1, 2000],
      ["fno", 1, -200],
    ]);
  });
});

describe("filters", () => {
  it("delivery = swing + positional; intraday and F&O on their own", () => {
    expect(computeEdgeMetrics(ALL, { style: "delivery" }).totalNetPnl).toBe(3000);
    expect(computeEdgeMetrics(ALL, { style: "intraday" }).totalClosed).toBe(2);
    expect(computeEdgeMetrics(ALL, { style: "fno" }).totalNetPnl).toBe(-200);
  });

  it("financial year and date range use the exit day", () => {
    const lastYear = closed("T8", {
      entryDate: "2026-03-02T09:30:00.000Z",
      exitDate: "2026-03-31T15:00:00.000Z",
      netPnl: 50,
    });
    expect(computeEdgeMetrics([...ALL, lastYear], { fy: "2026-27" }).totalClosed).toBe(5);
    expect(computeEdgeMetrics([...ALL, lastYear], { fy: "2025-26" }).totalNetPnl).toBe(50);
    expect(computeEdgeMetrics(ALL, { from: "2026-05-01", to: "2026-06-30" }).totalNetPnl).toBe(
      -800,
    );
  });
});

describe("edge cases — never NaN or Infinity", () => {
  const finite = (v: unknown): void => {
    if (typeof v === "number") expect(Number.isFinite(v)).toBe(true);
    else if (v && typeof v === "object") Object.values(v).forEach(finite);
  };

  it("empty list", () => {
    const m = computeEdgeMetrics([]);
    expect(m).toMatchObject({
      totalClosed: 0,
      winRatePct: null,
      payoffRatio: null,
      profitFactor: null,
      expectancyPerTrade: null,
      maxDrawdownRs: 0,
      maxDrawdownPct: null,
      chargesDragPct: null,
      avgHoldingDaysWinners: null,
      series: [],
    });
    finite(m);
  });

  it("all winners: no losses → null payoff and profit factor, zero drawdown", () => {
    const m = computeEdgeMetrics([T1, T4]);
    expect(m).toMatchObject({
      payoffRatio: null,
      profitFactor: null,
      maxDrawdownRs: 0,
      maxDrawdownPct: 0,
      longestWinStreak: 2,
    });
    finite(m);
  });

  it("all losers: drawdown in ₹ but no % (the curve never rose above ₹0)", () => {
    const m = computeEdgeMetrics([T2, T3, T5]);
    expect(m).toMatchObject({
      profitFactor: 0,
      maxDrawdownRs: 1000,
      maxDrawdownPct: null,
      chargesDragPct: null,
      longestLossStreak: 3,
    });
    finite(m);
  });

  it("zero-charge winners: 0% drag", () => {
    expect(computeEdgeMetrics([T4]).chargesDragPct).toBe(0);
  });

  it("a breakeven breaks both streaks and isn't a win or loss", () => {
    const flat = closed("F", { exitDate: "2026-04-20T15:00:00.000Z", netPnl: 0 });
    const m = computeEdgeMetrics([
      T1,
      flat,
      closed("W2", { exitDate: "2026-04-25T15:00:00.000Z", netPnl: 10 }),
    ]);
    expect(m).toMatchObject({ winCount: 2, breakevenCount: 1, longestWinStreak: 1 });
  });
});
