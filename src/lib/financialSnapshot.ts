/**
 * The user's money picture, reduced to the plain numbers the decision engines
 * (affordabilityEngine, stressTestEngine) take. Pure: callers pass store
 * values in (see useFinancialSnapshot), so this stays Vitest-testable without
 * loading the store.
 *
 * Definitions — chosen to match what the rest of the app already shows:
 *   - liquidCash: latest snapshot value of every "liquid" snapshot target
 *     (liquid partitions + bank/cash accounts — getSnapshotTargets' group).
 *   - totalNetWorth: the store's currentNetWorth (sum of every latest snapshot).
 *   - monthlyFixedObligations: blueprint fixed runrate + custom monthly dues.
 *   - existingMonthlyEmis: the blueprint Loan/EMI line.
 *   - monthlySurplus: salary − fixed obligations − EMIs (the Dashboard's
 *     "Fixed Operational Runway" figure, plus custom dues).
 */

import type {
  BlueprintSettings,
  CustomObligation,
  PartitionId,
  ProjectionSettings,
  SnapshotTarget,
  Transaction,
} from "./store";

export type FinancialSnapshot = {
  liquidCash: number;
  totalNetWorth: number;
  monthlyIncome: number;
  monthlyFixedObligations: number;
  existingMonthlyEmis: number;
  monthlySurplus: number;
  /** Wealth Hub expected return (%), nominal. */
  expectedCagr: number;
  /** Wealth Hub inflation rate (%). */
  inflationRate: number;
};

export type FinancialSnapshotInput = {
  blueprint: Pick<BlueprintSettings, "defaultSalary" | "fixedRunrate" | "scooterEmi">;
  customObligations: readonly Pick<CustomObligation, "amount">[];
  snapshotTargets: readonly Pick<SnapshotTarget, "id" | "group">[];
  latestSnapshotValues: Partial<Record<PartitionId, number>>;
  currentNetWorth: number;
  projection: Pick<ProjectionSettings, "expectedCagr" | "inflationRate">;
};

const nonNegative = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

export function deriveFinancialSnapshot(input: FinancialSnapshotInput): FinancialSnapshot {
  const liquidIds = new Set(
    input.snapshotTargets.filter((t) => t.group === "liquid").map((t) => t.id),
  );
  const liquidCash = Object.entries(input.latestSnapshotValues).reduce(
    (sum, [id, v]) => (liquidIds.has(id) ? sum + (v ?? 0) : sum),
    0,
  );
  const monthlyIncome = nonNegative(input.blueprint.defaultSalary);
  const customDues = input.customObligations.reduce((s, o) => s + nonNegative(o.amount), 0);
  const monthlyFixedObligations = nonNegative(input.blueprint.fixedRunrate) + customDues;
  const existingMonthlyEmis = nonNegative(input.blueprint.scooterEmi);
  return {
    liquidCash,
    totalNetWorth: Number.isFinite(input.currentNetWorth) ? input.currentNetWorth : 0,
    monthlyIncome,
    monthlyFixedObligations,
    existingMonthlyEmis,
    monthlySurplus: monthlyIncome - monthlyFixedObligations - existingMonthlyEmis,
    expectedCagr: input.projection.expectedCagr,
    inflationRate: input.projection.inflationRate,
  };
}

// ─── Liquidity tiers (stress test) ───────────────────────────────────────────
export type LiquidityTier = 1 | 2 | 3;

export type TieredHolding = {
  id: string;
  name: string;
  value: number;
  tier: LiquidityTier;
  /** The partition's category when known — the rebalancer splits Tier 3 into MFs vs equity with it. */
  category?: SnapshotTarget["category"];
};

export type LiquidityTiers = {
  tier1: number;
  tier2: number;
  tier3: number;
  holdings: TieredHolding[];
};

/**
 * Near-liquid instruments, recognised by the partition's name or app (the
 * app has no FD / debt-fund category): FDs, recurring deposits, debt /
 * liquid / arbitrage / gilt / overnight / money-market funds, bonds.
 */
const NEAR_LIQUID_RE =
  /\b(?:fds?|fixed\s*deposits?|rds?|recurring\s*deposits?|debt|liquid\s*funds?|arbitrage|gilts?|bonds?|overnight|money\s*market)\b/i;

/**
 * Split latest holdings into stress-test tiers: liquid snapshot targets →
 * Tier 1; investment partitions whose name or app says FD / debt / liquid
 * fund → Tier 2; every other holding (equity, ETFs, equity MFs, crypto, and
 * snapshot ids no longer in the target list) → Tier 3.
 */
export function classifyLiquidityTiers(
  targets: readonly (Pick<SnapshotTarget, "id" | "name" | "group" | "brokerOrBankName"> & {
    category?: SnapshotTarget["category"];
  })[],
  latestSnapshotValues: Partial<Record<PartitionId, number>>,
): LiquidityTiers {
  const byId = new Map(targets.map((t) => [t.id, t]));
  const holdings: TieredHolding[] = [];
  for (const [id, raw] of Object.entries(latestSnapshotValues)) {
    const value = raw ?? 0;
    if (!(value > 0)) continue;
    const t = byId.get(id);
    const tier: LiquidityTier =
      t?.group === "liquid"
        ? 1
        : t && NEAR_LIQUID_RE.test(`${t.name} ${t.brokerOrBankName ?? ""}`)
          ? 2
          : 3;
    holdings.push({ id, name: t?.name ?? id, value, tier, category: t?.category });
  }
  const sum = (tier: LiquidityTier) =>
    holdings.filter((h) => h.tier === tier).reduce((s, h) => s + h.value, 0);
  return { tier1: sum(1), tier2: sum(2), tier3: sum(3), holdings };
}

// ─── Monthly burn profile (stress test) ──────────────────────────────────────
export type BurnProfile = {
  /** Blueprint runrate + Loan/EMI + custom monthly dues — non-negotiable. */
  fixedObligations: number;
  /** Average monthly essential spend from the ledger (groceries, fuel, anything unclassified). */
  essentialLiving: number;
  /** Average monthly discretionary spend from the ledger (dining, shopping, subscriptions…). */
  discretionarySpend: number;
  /** How many of the sampled months had any spend logged (0 = no ledger data). */
  monthsSampled: number;
};

/** Ledger categories already counted in fixedObligations, or that only move money — never re-counted as spend. */
const FIXED_OR_TRANSFER_RE = /\b(?:fixed\s*runrate|runrate|rent|loan|emi|capital\s*transfer)\b/i;
/** Spend a crisis can cut. Anything else counts as essential — the conservative default. */
const DISCRETIONARY_RE =
  /\b(?:dining|restaurants?|food\s*delivery|swiggy|zomato|shopping|entertainment|movies?|subscriptions?|ott|travel|vacation|holiday|gaming|leisure|hobb(?:y|ies)|gifts?|party|parties|alcohol)\b/i;

export const BURN_SAMPLE_MONTHS = 3;

/**
 * Wants vs needs for one ledger expense — the same discretionary keywords the
 * burn profile uses. A generic "Other" row is judged by its notes as well
 * ("Other · Shopping" is a want).
 */
export function isDiscretionarySpend(category: string, notes?: string): boolean {
  if (DISCRETIONARY_RE.test(category)) return true;
  return category.trim().toLowerCase() === "other" && !!notes && DISCRETIONARY_RE.test(notes);
}

/**
 * Crisis burn defaults: fixed obligations from the blueprint, plus essential
 * and discretionary averages over the last BURN_SAMPLE_MONTHS full calendar
 * months of logged expenses (the current, partial month is skipped).
 */
export function deriveBurnProfile(input: {
  transactions: readonly Pick<Transaction, "date" | "type" | "category" | "amount">[];
  blueprint: Pick<BlueprintSettings, "fixedRunrate" | "scooterEmi">;
  customObligations: readonly Pick<CustomObligation, "amount">[];
  now: Date;
}): BurnProfile {
  const fixedObligations =
    nonNegative(input.blueprint.fixedRunrate) +
    nonNegative(input.blueprint.scooterEmi) +
    input.customObligations.reduce((s, o) => s + nonNegative(o.amount), 0);

  const monthKey = (y: number, m: number) => `${y}-${String(m + 1).padStart(2, "0")}`;
  const sampleKeys = new Set<string>();
  for (let i = 1; i <= BURN_SAMPLE_MONTHS; i++) {
    const d = new Date(input.now.getFullYear(), input.now.getMonth() - i, 1);
    sampleKeys.add(monthKey(d.getFullYear(), d.getMonth()));
  }

  let essential = 0;
  let discretionary = 0;
  const monthsWithSpend = new Set<string>();
  for (const t of input.transactions) {
    if (t.type !== "expense" || !(t.amount > 0)) continue;
    const key = t.date.slice(0, 7);
    if (!sampleKeys.has(key)) continue;
    if (FIXED_OR_TRANSFER_RE.test(t.category)) continue;
    monthsWithSpend.add(key);
    if (DISCRETIONARY_RE.test(t.category)) discretionary += t.amount;
    else essential += t.amount;
  }
  const months = monthsWithSpend.size;
  return {
    fixedObligations,
    essentialLiving: months > 0 ? essential / months : 0,
    discretionarySpend: months > 0 ? discretionary / months : 0,
    monthsSampled: months,
  };
}
