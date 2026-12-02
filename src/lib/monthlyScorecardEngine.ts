/**
 * Monthly financial scorecard — pure, deterministic, no store, no React.
 * Synthesises one calendar month ("YYYY-MM") from the existing engines; no
 * figure is re-derived here:
 *   - cashflowAnomalyEngine   → income, burn, savings rate, Blueprint drift, anomalies
 *   - financialSnapshot       → liquid cash and fixed monthly costs (deriveFinancialSnapshot)
 *   - recurringDetectorEngine → overdue recurring debits, detected EMI load
 *   - tradeEdgeEngine         → trades closed in the month (computeEdgeMetrics)
 *   - rebalanceEngine         → allocation drift against the saved targets
 *   - capitalGainsEngine      → unused ₹1.25L LTCG exemption, LTCG cliff radar
 *
 * Everything is "as of" the review day = the month's last day, or today
 * while the month is still running — rows dated later are ignored, so a
 * past month always scores the same.
 *
 * Health score (0–100) = weighted sub-scores (each 0–1):
 *   Savings discipline (30) — savings rate ÷ Blueprint target, capped at 1.
 *   Runway resilience  (30) — liquid cash ÷ fixed costs, 6 months = full marks.
 *   Debt / EMI load    (20) — EMIs ≤ 10% of income = 1, ≥ 40% = 0, linear between.
 *   Execution / allocation discipline (20) — the mean of
 *       execution  (trades closed this month): profit factor ÷ 2, capped at 1;
 *       allocation (saved rebalance targets): within the drift band = 1,
 *                  3× the band = 0, linear between.
 *     With no closed trades it's allocation alone — a passive investor isn't
 *     penalised for not trading.
 * A pillar with no data (no income logged, no snapshots…) is left out and
 * the remaining weights are re-scaled to 100. Grades: A ≥ 85, B ≥ 70,
 * C ≥ 55, D below.
 */

import type {
  BlueprintSettings,
  CustomObligation,
  PortfolioSnapshot,
  SnapshotTarget,
  Trade,
} from "./store";
import { inr } from "./format";
import { deriveFinancialSnapshot } from "./financialSnapshot";
import { financialYearOf, isoDay } from "./financialYear";
import {
  analyzeCashflow,
  blueprintBaseline,
  DEFAULT_SAVINGS_PCT,
  type Anomaly,
  type AnomalyTx,
} from "./cashflowAnomalyEngine";
import {
  detectRecurring,
  RECURRING_KIND_LABEL,
  type RecurringKind,
  type RecurringStream,
} from "./recurringDetectorEngine";
import { computeEdgeMetrics } from "./tradeEdgeEngine";
import {
  computeCapitalGains,
  ltcgCliffRadar,
  type LtcgCliffItem,
  type TaxAssumptions,
} from "./capitalGainsEngine";
import {
  analyzeRebalance,
  ASSET_BUCKET_LABEL,
  bucketHoldings,
  type AssetBucket,
  type TargetWeights,
} from "./rebalanceEngine";

// ─── Types ───────────────────────────────────────────────────────────────────
export type ScorecardInput = {
  /** "YYYY-MM". */
  month: string;
  /** Today, "YYYY-MM-DD". */
  asOfDate: string;
  transactions: readonly AnomalyTx[];
  trades: readonly Trade[];
  portfolioSnapshots: readonly Pick<
    PortfolioSnapshot,
    "snapshotDate" | "brokerPartition" | "currentValue"
  >[];
  snapshotTargets: readonly SnapshotTarget[];
  blueprint: Pick<
    BlueprintSettings,
    "defaultSalary" | "fixedRunrate" | "scooterEmi" | "growwMfSip"
  >;
  customObligations: readonly Pick<CustomObligation, "amount">[];
  rebalance: { weights: TargetWeights; driftThresholdPct: number };
  taxAssumptions?: Partial<TaxAssumptions>;
  dismissedRecurringKeys?: ReadonlySet<string>;
  dismissedAnomalyIds?: ReadonlySet<string>;
};

export type PillarKey = "savings" | "runway" | "debt" | "discipline";
export type Grade = "A" | "B" | "C" | "D";

export type Pillar = {
  key: PillarKey;
  label: string;
  /** Base weight out of 100. */
  weight: number;
  available: boolean;
  /** 0–1; null when not available. */
  subScore: number | null;
  /** Weight after re-scaling the available pillars to 100. */
  effectiveWeight: number;
  /** subScore × effectiveWeight — the pillar's share of the score. */
  points: number;
  detail: string;
};

export type ActionHub = "cashflow" | "analytics" | "swing" | "settings";

export type ScorecardAction = {
  id: string;
  priority: number;
  text: string;
  hub: ActionHub;
  /** The hub's tab, when the action lives on one. */
  tab?: string;
};

export type MonthlyScorecard = {
  month: string;
  monthLabel: string;
  /** The day everything is measured at. */
  reviewDate: string;
  /** The month is still running (review date = today). */
  inProgress: boolean;
  score: number | null;
  grade: Grade | null;
  pillars: Pillar[];
  cashflow: {
    hasData: boolean;
    income: number;
    expenses: number;
    investments: number;
    netSurplus: number;
    savingsRatePct: number | null;
    targetSavingsRatePct: number | null;
    /** Burn − (Needs + Wants targets); positive = over the Blueprint. */
    burnVarianceRs: number;
    anomalyCount: number;
  };
  wealth: {
    hasSnapshots: boolean;
    netWorth: number;
    prevNetWorth: number | null;
    momChangeRs: number | null;
    momChangePct: number | null;
    liquidCash: number;
    monthlyFixedCosts: number;
    /** null when there are no fixed costs to cover. */
    runwayMonths: number | null;
  };
  swing: {
    closedTrades: number;
    winRatePct: number | null;
    grossPnl: number;
    charges: number;
    netPnl: number;
    profitFactor: number | null;
  };
  portfolio: {
    hasHoldings: boolean;
    maxDriftPct: number | null;
    driftThresholdPct: number;
    overweight: { bucket: AssetBucket; label: string; driftPct: number; driftRs: number }[];
    fy: string;
    ltcgExemptionUsed: number;
    ltcgExemptionRemaining: number;
    maxHarvestableSavings: number;
    nearestCliff: LtcgCliffItem | null;
  };
  actions: ScorecardAction[];
};

// ─── Tunables ────────────────────────────────────────────────────────────────
export const PILLAR_WEIGHTS: Record<PillarKey, number> = {
  savings: 30,
  runway: 30,
  debt: 20,
  discipline: 20,
};
export const PILLAR_LABEL: Record<PillarKey, string> = {
  savings: "Savings discipline",
  runway: "Runway resilience",
  debt: "Debt / EMI load",
  discipline: "Execution & allocation",
};
export const RUNWAY_TARGET_MONTHS = 6;
export const EMI_LOAD_IDEAL_PCT = 10;
export const EMI_LOAD_MAX_PCT = 40;
/** EMI load above this earns a next-month action. */
export const EMI_LOAD_ACTION_PCT = 30;
/** LTCG cliff positions this close make the action list. */
export const CLIFF_ACTION_DAYS = 45;
export const MAX_ACTIONS = 3;

// ─── Helpers ─────────────────────────────────────────────────────────────────
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const pos = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

const MONTH_LABEL = new Intl.DateTimeFormat("en-IN", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const DAY_LABEL = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
export const monthLabelOf = (month: string) =>
  MONTH_LABEL.format(new Date(`${month}-01T00:00:00Z`));
const dayLabel = (day: string) => DAY_LABEL.format(new Date(`${day}T00:00:00Z`));
const signedInr = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${inr(Math.abs(n))}`;
const signedPct = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(round1(n))}%`;

/** "2026-02" → "2026-02-28". */
export function monthEndDay(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** "2026-03" → "2026-02". */
export function previousMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Each partition's latest snapshot on or before `day` (an exact-date tie
 * keeps the first row seen — the store's newest-edit-first order).
 */
export function snapshotValuesAsOf(
  snapshots: ScorecardInput["portfolioSnapshots"],
  day: string,
): Partial<Record<string, number>> {
  const latest = new Map<string, { date: string; value: number }>();
  for (const s of snapshots) {
    if (isoDay(s.snapshotDate) > day) continue;
    const ex = latest.get(s.brokerPartition);
    if (!ex || s.snapshotDate > ex.date)
      latest.set(s.brokerPartition, { date: s.snapshotDate, value: s.currentValue });
  }
  const out: Partial<Record<string, number>> = {};
  for (const [id, v] of latest) out[id] = v.value;
  return out;
}

export function gradeFor(score: number): Grade {
  if (score >= 85) return "A";
  if (score >= 70) return "B";
  if (score >= 55) return "C";
  return "D";
}

const sumValues = (v: Partial<Record<string, number>>) =>
  Object.values(v).reduce<number>((s, x) => s + (x ?? 0), 0);

// ─── Engine ──────────────────────────────────────────────────────────────────
const OVERDUE_PRIORITY: Record<RecurringKind, number> = {
  emi: 100,
  rent: 100,
  sip: 96,
  utility: 90,
  subscription: 90,
  salary: 90,
  other: 86,
};

export function computeMonthlyScorecard(input: ScorecardInput): MonthlyScorecard {
  const { month } = input;
  const monthEnd = monthEndDay(month);
  const reviewDate = input.asOfDate < monthEnd ? input.asOfDate : monthEnd;
  const inProgress = reviewDate !== monthEnd;
  const seen = <T extends { date: string }>(rows: readonly T[]) =>
    rows.filter((t) => /^\d{4}-\d{2}-\d{2}/.test(t.date ?? "") && isoDay(t.date) <= reviewDate);
  const transactions = seen(input.transactions);

  // ── Cashflow ─────────────────────────────────────────────────────────────
  const baseline = blueprintBaseline({
    blueprint: input.blueprint,
    customObligations: input.customObligations,
  });
  const cash = analyzeCashflow({
    transactions,
    targetMonth: month,
    baseline,
    dismissedAnomalyIds: input.dismissedAnomalyIds,
  });
  const drift = cash.drift;

  // ── Wealth & runway ──────────────────────────────────────────────────────
  const values = snapshotValuesAsOf(input.portfolioSnapshots, reviewDate);
  const hasSnapshots = Object.keys(values).length > 0;
  const netWorth = sumValues(values);
  const prevValues = snapshotValuesAsOf(
    input.portfolioSnapshots,
    monthEndDay(previousMonth(month)),
  );
  const prevNetWorth = Object.keys(prevValues).length > 0 ? sumValues(prevValues) : null;
  const fin = deriveFinancialSnapshot({
    blueprint: input.blueprint,
    customObligations: input.customObligations,
    snapshotTargets: input.snapshotTargets,
    latestSnapshotValues: values,
    currentNetWorth: netWorth,
    projection: { expectedCagr: 0, inflationRate: 0 },
  });
  const monthlyFixedCosts = fin.monthlyFixedObligations + fin.existingMonthlyEmis;
  const runwayMonths = monthlyFixedCosts > 0 ? fin.liquidCash / monthlyFixedCosts : null;

  // ── Recurring (as of the review day) ─────────────────────────────────────
  const recurring = detectRecurring({
    transactions,
    blueprintObligations: {
      fixedRunrate: input.blueprint.fixedRunrate,
      loanEmi: input.blueprint.scooterEmi,
      sip: input.blueprint.growwMfSip,
      customDues: input.customObligations.reduce((s, o) => s + pos(o.amount), 0),
    },
    dismissedKeys: input.dismissedRecurringKeys,
    asOfDate: reviewDate,
  });

  // ── Swing desk ───────────────────────────────────────────────────────────
  const edge = computeEdgeMetrics(input.trades, { from: `${month}-01`, to: monthEnd });

  // ── Portfolio & tax ──────────────────────────────────────────────────────
  const { balances } = bucketHoldings(input.snapshotTargets, values);
  const rebalance = analyzeRebalance({
    balances,
    targetWeights: input.rebalance.weights,
    driftThresholdPct: input.rebalance.driftThresholdPct,
  });
  const threshold = input.rebalance.driftThresholdPct;
  const maxDriftPct = rebalance.ok
    ? Math.max(...rebalance.rows.map((r) => Math.abs(r.driftPct)))
    : null;
  const fy = financialYearOf(reviewDate);
  const gains = computeCapitalGains(
    input.trades.filter((t) => !t.exitDate || isoDay(t.exitDate) <= reviewDate),
    fy,
    input.taxAssumptions,
  );
  const radar = ltcgCliffRadar(
    input.trades.filter((t) => isoDay(t.entryDate) <= reviewDate),
    reviewDate,
  );

  // ── Pillars ──────────────────────────────────────────────────────────────
  const targetRate =
    drift.targetSavingsRatePct !== null && drift.targetSavingsRatePct > 0
      ? drift.targetSavingsRatePct
      : DEFAULT_SAVINGS_PCT;
  const savingsSub =
    drift.income > 0 && drift.savingsRatePct !== null
      ? clamp01(drift.savingsRatePct / targetRate)
      : null;

  const runwaySub = !hasSnapshots
    ? null
    : runwayMonths === null
      ? 1
      : clamp01(runwayMonths / RUNWAY_TARGET_MONTHS);

  const incomeBasis = drift.income > 0 ? drift.income : pos(input.blueprint.defaultSalary);
  const detectedEmi = recurring.streams
    .filter((s) => s.direction === "debit" && s.kind === "emi")
    .reduce((s, x) => s + x.monthlyEquivalent, 0);
  const emi = Math.max(pos(input.blueprint.scooterEmi), detectedEmi);
  const emiLoadPct = incomeBasis > 0 ? (emi / incomeBasis) * 100 : null;
  const debtSub =
    emiLoadPct === null
      ? null
      : clamp01(1 - (emiLoadPct - EMI_LOAD_IDEAL_PCT) / (EMI_LOAD_MAX_PCT - EMI_LOAD_IDEAL_PCT));

  const executionSub =
    edge.totalClosed === 0
      ? null
      : edge.profitFactor !== null
        ? clamp01(edge.profitFactor / 2)
        : edge.winCount > 0
          ? 1
          : 0.5;
  const allocationSub =
    maxDriftPct === null
      ? null
      : maxDriftPct <= threshold
        ? 1
        : clamp01(1 - (maxDriftPct - threshold) / (2 * threshold));
  const disciplineParts = [executionSub, allocationSub].filter((x): x is number => x !== null);
  const disciplineSub =
    disciplineParts.length > 0
      ? disciplineParts.reduce((s, x) => s + x, 0) / disciplineParts.length
      : null;

  const subs: Record<PillarKey, number | null> = {
    savings: savingsSub,
    runway: runwaySub,
    debt: debtSub,
    discipline: disciplineSub,
  };
  const details: Record<PillarKey, string> = {
    savings:
      savingsSub === null
        ? "No income logged this month — not scored"
        : `Kept ${Math.round(drift.savingsRatePct ?? 0)}% of income vs a ${Math.round(targetRate)}% target`,
    runway: !hasSnapshots
      ? "No portfolio snapshots yet — not scored"
      : runwayMonths === null
        ? "No fixed costs in the Blueprint — fully covered"
        : `${round1(runwayMonths)} months of fixed costs in liquid cash (target ${RUNWAY_TARGET_MONTHS})`,
    debt:
      emiLoadPct === null
        ? "No income baseline — not scored"
        : emi === 0
          ? "No EMIs"
          : `EMIs take ${Math.round(emiLoadPct)}% of income (≤ ${EMI_LOAD_IDEAL_PCT}% is ideal)`,
    discipline:
      disciplineSub === null
        ? "No closed trades or holdings — not scored"
        : [
            executionSub === null
              ? `No trades closed — scored on allocation only`
              : `${edge.totalClosed} closed trade${edge.totalClosed === 1 ? "" : "s"}, profit factor ${
                  edge.profitFactor === null ? "∞" : edge.profitFactor.toFixed(2)
                }`,
            allocationSub === null
              ? null
              : `max drift ${round1(maxDriftPct ?? 0)}% vs ±${threshold}% band`,
          ]
            .filter(Boolean)
            .join(" · "),
  };

  const keys = Object.keys(PILLAR_WEIGHTS) as PillarKey[];
  const activeWeight = keys.reduce((s, k) => s + (subs[k] !== null ? PILLAR_WEIGHTS[k] : 0), 0);
  const pillars: Pillar[] = keys.map((k) => {
    const sub = subs[k];
    const effectiveWeight =
      sub !== null && activeWeight > 0 ? (PILLAR_WEIGHTS[k] / activeWeight) * 100 : 0;
    return {
      key: k,
      label: PILLAR_LABEL[k],
      weight: PILLAR_WEIGHTS[k],
      available: sub !== null,
      subScore: sub === null ? null : round2(sub),
      effectiveWeight: round1(effectiveWeight),
      points: sub === null ? 0 : round1(sub * effectiveWeight),
      detail: details[k],
    };
  });
  const score =
    activeWeight > 0
      ? Math.round(
          (keys.reduce((s, k) => s + (subs[k] ?? 0) * PILLAR_WEIGHTS[k], 0) / activeWeight) * 100,
        )
      : null;

  // ── Next-month actions ───────────────────────────────────────────────────
  const actions: ScorecardAction[] = [];
  const top = (list: Anomaly[], kind: Anomaly["kind"]) =>
    list.filter((a) => a.kind === kind).sort((a, b) => b.impactRs - a.impactRs)[0];

  const overdue = recurring.streams
    .filter((s) => s.direction === "debit" && s.status === "overdue")
    .sort(
      (a, b) =>
        OVERDUE_PRIORITY[b.kind] - OVERDUE_PRIORITY[a.kind] ||
        b.typicalAmount - a.typicalAmount ||
        a.key.localeCompare(b.key),
    );
  if (overdue.length > 0) {
    const s: RecurringStream = overdue[0];
    const more = overdue.length - 1;
    actions.push({
      id: `overdue:${s.key}`,
      priority: OVERDUE_PRIORITY[s.kind],
      text: `Clear the overdue ${s.label} (${RECURRING_KIND_LABEL[s.kind]}) — ${inr(s.typicalAmount)} was due ${dayLabel(s.nextExpectedDate)}, ${s.daysLate} days ago${more > 0 ? ` (+${more} more overdue)` : ""}.`,
      hub: "cashflow",
      tab: "autopilot",
    });
  }

  const dup = top(cash.anomalies, "duplicate_charge");
  if (dup) {
    actions.push({
      id: dup.id,
      priority: 92,
      text: `Dispute the possible duplicate charge — ${inr(dup.current ?? 0)} × ${dup.transactionIds.length} (${inr(dup.impactRs)} extra).`,
      hub: "cashflow",
      tab: "autopilot",
    });
  }

  if (hasSnapshots && runwayMonths !== null && runwayMonths < RUNWAY_TARGET_MONTHS) {
    const gap = RUNWAY_TARGET_MONTHS * monthlyFixedCosts - fin.liquidCash;
    actions.push({
      id: "runway",
      priority: runwayMonths < 3 ? 95 : 84,
      text: `Top up liquid cash by ${inr(gap)} to reach ${RUNWAY_TARGET_MONTHS} months of fixed costs (${round1(runwayMonths)} today).`,
      hub: "analytics",
    });
  }

  const slip = top(cash.anomalies, "savings_slip");
  if (slip) {
    actions.push({
      id: slip.id,
      priority: 88,
      text: `Lift savings by ${inr(slip.impactRs)} next month to get back to your ${Math.round(slip.baseline ?? 0)}% Blueprint rate (${Math.round(slip.current ?? 0)}% this month).`,
      hub: "cashflow",
      tab: "autopilot",
    });
  }

  const creep = top(cash.anomalies, "category_creep");
  if (creep) {
    actions.push({
      id: creep.id,
      priority: 80,
      text: `Rein in ${creep.category}: ${inr(creep.impactRs)} over its ${creep.baselineMonths ?? 3}-month average (+${Math.round(creep.changePct ?? 0)}%).`,
      hub: "cashflow",
      tab: "autopilot",
    });
  }

  const cliff = radar.find((c) => c.daysUntilLtcg <= CLIFF_ACTION_DAYS);
  if (cliff) {
    actions.push({
      id: `cliff:${cliff.tradeId}`,
      priority: 78,
      text: `Hold ${cliff.ticker} ${cliff.daysUntilLtcg} more day${cliff.daysUntilLtcg === 1 ? "" : "s"} — it turns long-term on ${dayLabel(cliff.ltcgEligibleDate)}, taxed at 12.5% instead of 20%.`,
      hub: "analytics",
      tab: "tax",
    });
  }

  if (rebalance.ok) {
    const over = rebalance.rows
      .filter((r) => r.status === "overweight")
      .sort((a, b) => b.driftPct - a.driftPct)[0];
    const under = rebalance.rows
      .filter((r) => r.status === "underweight")
      .sort((a, b) => a.driftPct - b.driftPct)[0];
    if (over) {
      actions.push({
        id: `drift:${over.bucket}`,
        priority: 75,
        text: `Route new money away from ${ASSET_BUCKET_LABEL[over.bucket]}: ${round1(over.driftPct)}% over target (${inr(over.driftRs)})${under ? ` — point next month's SIP at ${ASSET_BUCKET_LABEL[under.bucket]}` : ""}.`,
        hub: "analytics",
        tab: "rebalance",
      });
    }
  }

  const [, monthNo] = month.split("-").map(Number);
  const remaining = gains.ltcgExemption.remaining;
  if (monthNo >= 1 && monthNo <= 3 && remaining > 0) {
    actions.push({
      id: `ltcg-q4:${fy}`,
      priority: 72,
      text: `${inr(remaining)} of this FY's LTCG exemption is unused — book long-term gains tax-free before 31 March (saves up to ${inr(gains.ltcgExemption.maxHarvestableSavings)}).`,
      hub: "analytics",
      tab: "tax",
    });
  }

  const outlier = top(cash.anomalies, "outlier_debit");
  if (outlier) {
    actions.push({
      id: outlier.id,
      priority: 70,
      text: `Review the ${inr(outlier.current ?? 0)} ${outlier.category} debit on ${dayLabel(outlier.date ?? reviewDate)} — ${((outlier.current ?? 0) / (outlier.baseline || 1)).toFixed(1)}× your usual.`,
      hub: "cashflow",
      tab: "autopilot",
    });
  }

  if (emiLoadPct !== null && emiLoadPct > EMI_LOAD_ACTION_PCT) {
    actions.push({
      id: "emi-load",
      priority: 65,
      text: `EMIs take ${Math.round(emiLoadPct)}% of income — avoid new loans and prepay the costliest one first.`,
      hub: "cashflow",
      tab: "obligations",
    });
  }

  actions.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));

  const overweight = rebalance.ok
    ? rebalance.rows
        .filter((r) => r.status === "overweight")
        .map((r) => ({
          bucket: r.bucket,
          label: ASSET_BUCKET_LABEL[r.bucket],
          driftPct: round2(r.driftPct),
          driftRs: round2(r.driftRs),
        }))
    : [];

  return {
    month,
    monthLabel: monthLabelOf(month),
    reviewDate,
    inProgress,
    score,
    grade: score === null ? null : gradeFor(score),
    pillars,
    cashflow: {
      hasData: drift.hasData,
      income: drift.income,
      expenses: drift.expenses,
      investments: drift.investments,
      netSurplus: drift.netSurplus,
      savingsRatePct: drift.savingsRatePct,
      targetSavingsRatePct: drift.targetSavingsRatePct,
      burnVarianceRs: drift.burnVarianceRs,
      anomalyCount: cash.anomalies.length,
    },
    wealth: {
      hasSnapshots,
      netWorth: round2(netWorth),
      prevNetWorth: prevNetWorth === null ? null : round2(prevNetWorth),
      momChangeRs: prevNetWorth === null ? null : round2(netWorth - prevNetWorth),
      momChangePct:
        prevNetWorth !== null && prevNetWorth > 0
          ? round2(((netWorth - prevNetWorth) / prevNetWorth) * 100)
          : null,
      liquidCash: round2(fin.liquidCash),
      monthlyFixedCosts: round2(monthlyFixedCosts),
      runwayMonths: runwayMonths === null ? null : round1(runwayMonths),
    },
    swing: {
      closedTrades: edge.totalClosed,
      winRatePct: edge.winRatePct === null ? null : round1(edge.winRatePct),
      grossPnl: round2(edge.totalGrossPnl),
      charges: round2(edge.totalCharges),
      netPnl: round2(edge.totalNetPnl),
      profitFactor: edge.profitFactor === null ? null : round2(edge.profitFactor),
    },
    portfolio: {
      hasHoldings: Object.values(balances).some((v) => v > 0),
      maxDriftPct: maxDriftPct === null ? null : round2(maxDriftPct),
      driftThresholdPct: threshold,
      overweight,
      fy,
      ltcgExemptionUsed: gains.ltcgExemption.used,
      ltcgExemptionRemaining: gains.ltcgExemption.remaining,
      maxHarvestableSavings: gains.ltcgExemption.maxHarvestableSavings,
      nearestCliff: radar[0] ?? null,
    },
    actions: actions.slice(0, MAX_ACTIONS),
  };
}

// ─── Markdown ────────────────────────────────────────────────────────────────
const naOr = (v: number | null, f: (n: number) => string) => (v === null ? "n/a" : f(v));

/** A paste-ready monthly review block for a journal or notes app. */
export function formatScorecardMarkdown(sc: MonthlyScorecard): string {
  const c = sc.cashflow;
  const w = sc.wealth;
  const s = sc.swing;
  const p = sc.portfolio;
  const lines: string[] = [];
  lines.push(`## FinStride Monthly Review — ${sc.monthLabel}`);
  lines.push("");
  lines.push(
    sc.score === null
      ? "**Health score: not enough data yet**"
      : `**Health score: ${sc.score}/100 (${sc.grade})**${sc.inProgress ? ` · month in progress, as of ${dayLabel(sc.reviewDate)}` : ""}`,
  );
  lines.push("");
  lines.push("| Pillar | Points | Weight | Notes |");
  lines.push("|---|---|---|---|");
  for (const pl of sc.pillars) {
    lines.push(
      pl.available
        ? `| ${pl.label} | ${pl.points} / ${pl.effectiveWeight} | ${pl.weight} | ${pl.detail} |`
        : `| ${pl.label} | — | ${pl.weight} | ${pl.detail} |`,
    );
  }
  lines.push("");
  lines.push("### Cashflow");
  lines.push(
    `- Income ${inr(c.income)} · Expenses ${inr(c.expenses)} · Net surplus ${signedInr(c.netSurplus)}`,
  );
  lines.push(
    `- Savings rate ${naOr(c.savingsRatePct, (n) => `${round1(n)}%`)}${
      c.targetSavingsRatePct !== null
        ? ` (Blueprint target ${round1(c.targetSavingsRatePct)}%)`
        : ""
    } · Burn vs Blueprint ${signedInr(c.burnVarianceRs)}${c.investments > 0 ? ` · Invested ${inr(c.investments)}` : ""}`,
  );
  lines.push("");
  lines.push("### Net worth & runway");
  lines.push(
    w.hasSnapshots
      ? `- Net worth ${inr(w.netWorth)}${
          w.momChangeRs !== null
            ? ` (${signedInr(w.momChangeRs)}${w.momChangePct !== null ? ` / ${signedPct(w.momChangePct)}` : ""} MoM)`
            : " (no prior-month snapshot)"
        }`
      : "- No portfolio snapshots yet",
  );
  lines.push(
    `- Liquid cash ${inr(w.liquidCash)} · Runway ${naOr(w.runwayMonths, (n) => `${n} months`)} of fixed costs`,
  );
  lines.push("");
  lines.push("### Swing desk");
  lines.push(
    s.closedTrades === 0
      ? "- No trades closed this month"
      : `- ${s.closedTrades} closed · Win rate ${naOr(s.winRatePct, (n) => `${n}%`)} · Gross ${signedInr(s.grossPnl)} · Charges ${inr(s.charges)} · Net ${signedInr(s.netPnl)}`,
  );
  lines.push("");
  lines.push("### Allocation & tax");
  lines.push(
    `- Max allocation drift ${naOr(p.maxDriftPct, (n) => `${round1(n)}%`)} (band ±${p.driftThresholdPct}%)${
      p.overweight.length > 0
        ? ` · Overweight: ${p.overweight.map((o) => `${o.label} ${signedPct(o.driftPct)}`).join(", ")}`
        : ""
    }`,
  );
  lines.push(`- FY ${p.fy} LTCG exemption unused: ${inr(p.ltcgExemptionRemaining)}`);
  lines.push("");
  lines.push("### Next-month focus");
  if (sc.actions.length === 0) lines.push("- No gaps detected — keep the streak going.");
  else sc.actions.forEach((a, i) => lines.push(`${i + 1}. ${a.text}`));
  return lines.join("\n");
}

/** Months the review can go back to: the earliest with any ledger, trade or snapshot row. */
export function earliestScorecardMonth(input: {
  transactions: readonly Pick<AnomalyTx, "date">[];
  trades: readonly Pick<Trade, "entryDate" | "exitDate">[];
  portfolioSnapshots: readonly Pick<PortfolioSnapshot, "snapshotDate">[];
  currentMonth: string;
}): string {
  let earliest = input.currentMonth;
  const consider = (iso: string | undefined) => {
    if (!iso || !/^\d{4}-\d{2}/.test(iso)) return;
    const m = iso.slice(0, 7);
    if (m < earliest) earliest = m;
  };
  for (const t of input.transactions) consider(t.date);
  for (const t of input.trades) consider(t.exitDate ?? t.entryDate);
  for (const s of input.portfolioSnapshots) consider(s.snapshotDate);
  return earliest;
}
