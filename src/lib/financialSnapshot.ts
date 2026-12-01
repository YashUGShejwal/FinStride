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
