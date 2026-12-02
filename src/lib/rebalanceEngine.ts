/**
 * Portfolio rebalancing & tax-free SIP routing — pure, no store, no React.
 * ₹ amounts are plain rupees; weights and drift plain percents.
 *
 * Holdings are grouped into four asset classes using the SAME classifier as
 * the Emergency Stress Test (classifyLiquidityTiers), so both tools agree on
 * what's what:
 *   - cash         ← Tier 1 (bank / cash / liquid partitions)
 *   - debt_fd      ← Tier 2 (FDs, debt / liquid funds, bonds — by name)
 *   - mutual_funds ← Tier 3 partitions with category "mutual_funds"
 *   - equity       ← every other Tier 3 holding (stocks, ETFs, crypto)
 *
 * Two plans:
 *   - Tax-free SIP route: next month's contribution goes ONLY to buckets
 *     below target (at the post-contribution total), in proportion to how
 *     far each is short — nothing is sold, so no capital gain is triggered.
 *     Because the post-contribution shortfalls always add up to at least the
 *     contribution, every rupee lands in an underweight bucket and no bucket
 *     is pushed past its target.
 *   - Full rebalance: sell overweight / buy underweight to hit target today
 *     (sells always equal buys). Sells can realise STCG/LTCG.
 */

import { classifyLiquidityTiers, type TieredHolding } from "./financialSnapshot";
import type { PartitionId, SnapshotTarget } from "./store";

// ─── Buckets, presets, thresholds ────────────────────────────────────────────
export type AssetBucket = "equity" | "mutual_funds" | "debt_fd" | "cash";
export const ASSET_BUCKETS: readonly AssetBucket[] = ["equity", "mutual_funds", "debt_fd", "cash"];

export const ASSET_BUCKET_LABEL: Record<AssetBucket, string> = {
  equity: "Equity",
  mutual_funds: "Mutual Funds",
  debt_fd: "Debt / FD",
  cash: "Cash",
};

export type TargetWeights = Record<AssetBucket, number>;

export type RebalancePreset = "growth" | "balanced" | "conservative";

export const REBALANCE_PRESETS: Record<RebalancePreset, { label: string; weights: TargetWeights }> =
  {
    growth: { label: "Growth", weights: { equity: 45, mutual_funds: 35, debt_fd: 10, cash: 10 } },
    balanced: {
      label: "Balanced",
      weights: { equity: 30, mutual_funds: 35, debt_fd: 20, cash: 15 },
    },
    conservative: {
      label: "Conservative",
      weights: { equity: 15, mutual_funds: 25, debt_fd: 40, cash: 20 },
    },
  };

export const DEFAULT_DRIFT_THRESHOLD_PCT = 5;

// ─── Saved settings (localSettings REBALANCE_SETTINGS_KEY) ──────────────────
export type RebalanceMode = "sip" | "full";

export type RebalanceSettings = {
  preset: RebalancePreset | "custom";
  weights: TargetWeights;
  driftThresholdPct: number;
  mode: RebalanceMode;
};

export const DEFAULT_REBALANCE_PRESET: RebalancePreset = "balanced";
export const REBALANCE_PRESET_ORDER: readonly RebalancePreset[] = [
  "growth",
  "balanced",
  "conservative",
];

/** The preset these weights spell out, if any — typing 45/35/10/10 lights up "Growth". */
export function presetFor(weights: TargetWeights): RebalanceSettings["preset"] {
  return (
    REBALANCE_PRESET_ORDER.find((p) =>
      ASSET_BUCKETS.every((b) => REBALANCE_PRESETS[p].weights[b] === weights[b]),
    ) ?? "custom"
  );
}

/** A stored settings blob → valid settings (Balanced / ±5% / SIP route by default). */
export function normalizeRebalanceSettings(raw: unknown): RebalanceSettings {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const fallback = REBALANCE_PRESETS[DEFAULT_REBALANCE_PRESET].weights;
  const rw =
    r.weights && typeof r.weights === "object" ? (r.weights as Record<string, unknown>) : null;
  const weights = { ...fallback };
  if (rw) {
    for (const b of ASSET_BUCKETS) {
      const v = rw[b];
      weights[b] =
        typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : fallback[b];
    }
  }
  const t = r.driftThresholdPct;
  return {
    preset: presetFor(weights),
    weights,
    driftThresholdPct:
      typeof t === "number" && Number.isFinite(t) && t > 0 && t <= 50
        ? t
        : DEFAULT_DRIFT_THRESHOLD_PCT,
    mode: r.mode === "full" ? "full" : "sip",
  };
}
/** Months-to-balance gives up (returns null) beyond this many monthly contributions. */
export const MAX_SIMULATED_MONTHS = 600;

/** Buckets whose sells can realise capital gains. */
export const TAXABLE_ON_SALE: ReadonlySet<AssetBucket> = new Set([
  "equity",
  "mutual_funds",
  "debt_fd",
]);

// ─── Classification ──────────────────────────────────────────────────────────
export type BucketedHolding = TieredHolding & { bucket: AssetBucket };

export function assetBucketOf(h: Pick<TieredHolding, "tier" | "category">): AssetBucket {
  if (h.tier === 1) return "cash";
  if (h.tier === 2) return "debt_fd";
  return h.category === "mutual_funds" ? "mutual_funds" : "equity";
}

export function bucketHoldings(
  targets: readonly Pick<
    SnapshotTarget,
    "id" | "name" | "group" | "brokerOrBankName" | "category"
  >[],
  latestSnapshotValues: Partial<Record<PartitionId, number>>,
): { balances: Record<AssetBucket, number>; holdings: BucketedHolding[] } {
  const holdings = classifyLiquidityTiers(targets, latestSnapshotValues).holdings.map((h) => ({
    ...h,
    bucket: assetBucketOf(h),
  }));
  const balances = zeroBuckets();
  for (const h of holdings) balances[h.bucket] += h.value;
  return { balances, holdings };
}

// ─── Validation & helpers ────────────────────────────────────────────────────
const zeroBuckets = (): Record<AssetBucket, number> => ({
  equity: 0,
  mutual_funds: 0,
  debt_fd: 0,
  cash: 0,
});
const round2 = (n: number) => Math.round(n * 100) / 100;
const sumOf = (r: Record<AssetBucket, number>) => ASSET_BUCKETS.reduce((s, b) => s + r[b], 0);

export function validateWeights(w: TargetWeights): { ok: boolean; total: number } {
  const total = round2(sumOf(w));
  const allValid = ASSET_BUCKETS.every((b) => Number.isFinite(w[b]) && w[b] >= 0);
  return { ok: allValid && Math.abs(total - 100) < 0.01, total };
}

// ─── Results ─────────────────────────────────────────────────────────────────
export type DriftStatus = "on_target" | "overweight" | "underweight";

export type BucketRow = {
  bucket: AssetBucket;
  currentValue: number;
  currentPct: number;
  targetPct: number;
  /** currentPct − targetPct (positive = overweight). */
  driftPct: number;
  /** currentValue − target value at today's total (positive = overweight). */
  driftRs: number;
  status: DriftStatus;
};

export type SipPlan = {
  contribution: number;
  /** ₹ to put into each bucket next month (0 for buckets at/over target). */
  allocation: Record<AssetBucket, number>;
  /** Weights after this contribution, %. */
  postWeights: Record<AssetBucket, number>;
  /** Monthly contributions (this one included) until every bucket is within the threshold — 0 if already, null if never (no contribution or beyond the cap). */
  monthsToBalance: number | null;
};

export type FullRebalancePlan = {
  /** Positive = buy, negative = sell, ₹. */
  trades: Record<AssetBucket, number>;
  totalSell: number;
  totalBuy: number;
  /** Overweight buckets whose sale may realise capital gains. */
  taxableSells: AssetBucket[];
};

export type RebalanceResult =
  | { ok: false; reason: "weights"; total: number }
  | { ok: false; reason: "empty" }
  | {
      ok: true;
      total: number;
      rows: BucketRow[];
      /** Every bucket within the drift threshold. */
      balanced: boolean;
      sip: SipPlan;
      full: FullRebalancePlan;
    };

// ─── Engine ──────────────────────────────────────────────────────────────────
function driftRows(
  balances: Record<AssetBucket, number>,
  weights: TargetWeights,
  threshold: number,
): BucketRow[] {
  const total = sumOf(balances);
  return ASSET_BUCKETS.map((bucket) => {
    const currentValue = balances[bucket];
    const currentPct = total > 0 ? (currentValue / total) * 100 : 0;
    const driftPct = currentPct - weights[bucket];
    return {
      bucket,
      currentValue,
      currentPct,
      targetPct: weights[bucket],
      driftPct,
      driftRs: currentValue - (weights[bucket] / 100) * total,
      status:
        Math.abs(driftPct) <= threshold ? "on_target" : driftPct > 0 ? "overweight" : "underweight",
    };
  });
}

const isBalanced = (
  balances: Record<AssetBucket, number>,
  weights: TargetWeights,
  threshold: number,
) => driftRows(balances, weights, threshold).every((r) => r.status === "on_target");

/**
 * Contribution-only routing: shortfalls are measured against targets at the
 * POST-contribution total, and the contribution is split in proportion to
 * them. Never allocates to a bucket at or above target; never sells.
 */
export function routeContribution(
  balances: Record<AssetBucket, number>,
  weights: TargetWeights,
  contribution: number,
): Record<AssetBucket, number> {
  const allocation = zeroBuckets();
  if (!(contribution > 0)) return allocation;
  const newTotal = sumOf(balances) + contribution;
  const shortfall = zeroBuckets();
  for (const b of ASSET_BUCKETS)
    shortfall[b] = Math.max(0, (weights[b] / 100) * newTotal - balances[b]);
  const totalShortfall = sumOf(shortfall);
  if (totalShortfall <= 0) {
    // Only reachable with degenerate weights — fall back to the target mix.
    for (const b of ASSET_BUCKETS) allocation[b] = (weights[b] / 100) * contribution;
    return allocation;
  }
  for (const b of ASSET_BUCKETS) allocation[b] = (contribution * shortfall[b]) / totalShortfall;
  return allocation;
}

export function analyzeRebalance(input: {
  balances: Record<AssetBucket, number>;
  targetWeights: TargetWeights;
  driftThresholdPct?: number;
  monthlyContribution?: number;
}): RebalanceResult {
  const weights = input.targetWeights;
  const check = validateWeights(weights);
  if (!check.ok) return { ok: false, reason: "weights", total: check.total };

  const balances = zeroBuckets();
  for (const b of ASSET_BUCKETS) balances[b] = Math.max(0, input.balances[b] || 0);
  const total = sumOf(balances);
  if (!(total > 0)) return { ok: false, reason: "empty" };

  const threshold = Math.max(0, input.driftThresholdPct ?? DEFAULT_DRIFT_THRESHOLD_PCT);
  const contribution = Math.max(0, input.monthlyContribution ?? 0);
  const rows = driftRows(balances, weights, threshold);
  const balanced = rows.every((r) => r.status === "on_target");

  // ── SIP route ────────────────────────────────────────────────────────────
  const allocation = routeContribution(balances, weights, contribution);
  const after = zeroBuckets();
  for (const b of ASSET_BUCKETS) after[b] = balances[b] + allocation[b];
  const afterTotal = sumOf(after);
  const postWeights = zeroBuckets();
  for (const b of ASSET_BUCKETS) postWeights[b] = (after[b] / afterTotal) * 100;

  let monthsToBalance: number | null = balanced ? 0 : null;
  if (!balanced && contribution > 0) {
    let state = { ...balances };
    for (let m = 1; m <= MAX_SIMULATED_MONTHS; m++) {
      const step = routeContribution(state, weights, contribution);
      state = { ...state };
      for (const b of ASSET_BUCKETS) state[b] += step[b];
      if (isBalanced(state, weights, threshold)) {
        monthsToBalance = m;
        break;
      }
    }
  }

  // ── Full rebalance ───────────────────────────────────────────────────────
  // Totals from the unrounded trades: they sum to exactly 0 (weights sum to
  // 100), so buys and sells match to the paisa after rounding.
  const raw = zeroBuckets();
  for (const b of ASSET_BUCKETS) raw[b] = (weights[b] / 100) * total - balances[b];
  const totalBuy = round2(ASSET_BUCKETS.reduce((s, b) => s + Math.max(0, raw[b]), 0));
  const totalSell = round2(ASSET_BUCKETS.reduce((s, b) => s + Math.max(0, -raw[b]), 0));
  const trades = zeroBuckets();
  for (const b of ASSET_BUCKETS) trades[b] = round2(raw[b]);

  for (const b of ASSET_BUCKETS) allocation[b] = round2(allocation[b]);

  return {
    ok: true,
    total,
    rows,
    balanced,
    sip: { contribution, allocation, postWeights, monthsToBalance },
    full: {
      trades,
      totalSell,
      totalBuy,
      taxableSells: ASSET_BUCKETS.filter((b) => trades[b] < 0 && TAXABLE_ON_SALE.has(b)),
    },
  };
}
