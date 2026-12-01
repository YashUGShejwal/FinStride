import { describe, expect, it } from "vitest";
import {
  analyzeRebalance,
  bucketHoldings,
  REBALANCE_PRESETS,
  routeContribution,
  validateWeights,
  type AssetBucket,
  type TargetWeights,
} from "./rebalanceEngine";

// Synthetic balances only (₹).

const b = (
  equity: number,
  mutual_funds: number,
  debt_fd: number,
  cash: number,
): Record<AssetBucket, number> => ({
  equity,
  mutual_funds,
  debt_fd,
  cash,
});
const w = (equity: number, mutual_funds: number, debt_fd: number, cash: number): TargetWeights => ({
  equity,
  mutual_funds,
  debt_fd,
  cash,
});
const sum = (r: Record<AssetBucket, number>) => r.equity + r.mutual_funds + r.debt_fd + r.cash;

function ok(r: ReturnType<typeof analyzeRebalance>) {
  if (!r.ok) throw new Error(`expected ok, got ${r.reason}`);
  return r;
}

describe("bucketHoldings — same classifier as the stress test", () => {
  it("cash / debt-FD / mutual funds / equity", () => {
    const { balances, holdings } = bucketHoldings(
      [
        { id: "bank", name: "HDFC Bank", group: "liquid", category: "liquid" },
        { id: "fd", name: "Fixed Deposits", group: "investment", category: "long_term_etf" },
        { id: "mf", name: "Mutual Funds", group: "investment", category: "mutual_funds" },
        { id: "swing", name: "Primary Broker", group: "investment", category: "equity_swing" },
        { id: "crypto", name: "Crypto Wallet", group: "investment", category: "crypto" },
      ],
      { bank: 100, fd: 200, mf: 300, swing: 400, crypto: 50, gone: 25 },
    );
    expect(balances).toEqual(b(475, 300, 200, 100));
    expect(holdings.find((h) => h.id === "gone")?.bucket).toBe("equity");
  });
});

describe("weights", () => {
  it("every preset sums to 100", () => {
    for (const p of Object.values(REBALANCE_PRESETS))
      expect(validateWeights(p.weights).ok).toBe(true);
  });

  it("rejects sums other than 100 and negative weights", () => {
    expect(validateWeights(w(30, 30, 30, 9))).toEqual({ ok: false, total: 99 });
    expect(validateWeights(w(110, 0, 0, -10)).ok).toBe(false);
  });

  it("blocks the analysis until weights sum to 100", () => {
    expect(analyzeRebalance({ balances: b(1, 1, 1, 1), targetWeights: w(50, 50, 50, 0) })).toEqual({
      ok: false,
      reason: "weights",
      total: 150,
    });
  });
});

describe("drift", () => {
  it("₹ and % drift with the threshold inclusive", () => {
    const r = ok(
      analyzeRebalance({
        balances: b(60_000, 20_000, 10_000, 10_000),
        targetWeights: REBALANCE_PRESETS.balanced.weights, // 30 / 35 / 20 / 15
      }),
    );
    expect(r.rows.map((x) => [x.bucket, x.driftPct, x.status])).toEqual([
      ["equity", 30, "overweight"],
      ["mutual_funds", -15, "underweight"],
      ["debt_fd", -10, "underweight"],
      ["cash", -5, "on_target"], // exactly at the 5% threshold
    ]);
    expect(r.rows[0].driftRs).toBe(30_000);
    expect(r.balanced).toBe(false);
  });
});

describe("tax-free SIP routing", () => {
  it("a single underweight bucket gets the whole contribution", () => {
    const alloc = routeContribution(
      b(45_000, 25_000, 10_000, 10_000),
      REBALANCE_PRESETS.growth.weights,
      5_000,
    );
    expect(alloc).toEqual(b(0, 5_000, 0, 0));
  });

  it("several underweight buckets share it in proportion to their shortfall — never an overweight one", () => {
    // Post-contribution total ₹1,05,000 → MF short ₹6,750, debt and cash ₹500 each.
    const alloc = routeContribution(
      b(50_000, 30_000, 10_000, 10_000),
      REBALANCE_PRESETS.growth.weights,
      5_000,
    );
    expect(alloc.equity).toBe(0);
    expect(alloc.mutual_funds).toBeCloseTo((5_000 * 6_750) / 7_750, 6);
    expect(alloc.debt_fd).toBeCloseTo((5_000 * 500) / 7_750, 6);
    expect(sum(alloc)).toBeCloseTo(5_000, 6);
  });

  it("a contribution larger than today's shortfall lands exactly on target", () => {
    // Today MF is short only ₹100, yet ₹1,000 goes in: at the post-contribution
    // total (₹2,000) both buckets are below their ₹1,000 target, so the
    // contribution fills both exactly — nothing is over-bought.
    const r = ok(
      analyzeRebalance({
        balances: b(600, 400, 0, 0),
        targetWeights: w(50, 50, 0, 0),
        monthlyContribution: 1_000,
      }),
    );
    expect(r.sip.allocation).toEqual(b(400, 600, 0, 0));
    expect(r.sip.postWeights.equity).toBeCloseTo(50, 10);
    expect(r.sip.postWeights.mutual_funds).toBeCloseTo(50, 10);
  });

  it("months of contributions until every bucket is within the threshold", () => {
    const base = {
      balances: b(70_000, 30_000, 0, 0),
      targetWeights: w(50, 50, 0, 0),
      driftThresholdPct: 5,
    };
    expect(ok(analyzeRebalance({ ...base, monthlyContribution: 10_000 })).sip.monthsToBalance).toBe(
      3,
    );
    expect(
      ok(analyzeRebalance({ ...base, monthlyContribution: 0 })).sip.monthsToBalance,
    ).toBeNull();
    expect(ok(analyzeRebalance({ ...base, monthlyContribution: -500 })).sip).toMatchObject({
      contribution: 0,
      monthsToBalance: null,
      allocation: b(0, 0, 0, 0),
    });
  });

  it("an already-balanced portfolio needs 0 months", () => {
    const r = ok(
      analyzeRebalance({
        balances: b(45, 35, 10, 10),
        targetWeights: REBALANCE_PRESETS.growth.weights,
        monthlyContribution: 0,
      }),
    );
    expect(r.balanced).toBe(true);
    expect(r.sip.monthsToBalance).toBe(0);
    expect(r.full).toMatchObject({ totalBuy: 0, totalSell: 0, taxableSells: [] });
  });
});

describe("full rebalance (sell + buy)", () => {
  it("sells equal buys and land every bucket on target", () => {
    const balances = b(60_123.45, 20_000, 10_000, 9_876.55);
    const r = ok(analyzeRebalance({ balances, targetWeights: REBALANCE_PRESETS.balanced.weights }));
    expect(r.full.totalSell).toBe(r.full.totalBuy);
    expect(sum(r.full.trades)).toBeCloseTo(0, 6);
    for (const k of ["equity", "mutual_funds", "debt_fd", "cash"] as const) {
      expect(((balances[k] + r.full.trades[k]) / r.total) * 100).toBeCloseTo(
        REBALANCE_PRESETS.balanced.weights[k],
        4,
      );
    }
    expect(r.full.taxableSells).toEqual(["equity"]);
  });
});

describe("empty portfolio", () => {
  it("is reported instead of dividing by zero", () => {
    expect(
      analyzeRebalance({
        balances: b(0, 0, 0, 0),
        targetWeights: REBALANCE_PRESETS.growth.weights,
      }),
    ).toEqual({
      ok: false,
      reason: "empty",
    });
  });
});
