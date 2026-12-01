/**
 * Spending anomaly radar & Blueprint drift — pure, deterministic, no store,
 * no React. ₹ amounts are plain rupees; months are "YYYY-MM" keys taken from
 * the first 7 characters of each row's ISO date (the burn profile's
 * convention), percentages plain percents.
 *
 * Scope matches the Dashboard and the Ledger totals: capital transfers only
 * move money between the user's own accounts, so "Capital Transfer (In)" is
 * not income and "Capital Transfer (Out)" is not burn — the latter is
 * reported separately as `investments`.
 *
 * The Blueprint baseline is the app's own 50/30/20 reading of Settings →
 * Blueprint: Investments/savings = the SIP (20% of salary when no SIP is
 * set), Needs = 50% of salary but never less than the fixed obligations,
 * Wants = whatever is left. Actual Needs vs Wants uses the stress test's
 * discretionary keywords (isDiscretionarySpend); actual savings = net surplus.
 *
 * Four detectors, each tuned for signal over noise:
 *   1. Category creep — a category > 25% AND ≥ ₹1,500 above its average over
 *      the prior three months that had any ledger activity (needs ≥ 2 such
 *      months; a brand-new category is not "creep").
 *   2. Outlier debit — one debit > 2.5× its category's median over the prior
 *      180 days (≥ 3 prior rows) AND ≥ ₹2,000.
 *   3. Suspect duplicate — statement-imported debits with the same merchant
 *      fingerprint and the exact same amount at most 2 calendar days apart
 *      (≥ ₹100; investments and transfers excluded), plus manual rows that
 *      are identical in day, category, amount and notes (a double entry).
 *   4. Savings-rate slip — the month's savings rate > 10 points below the
 *      Blueprint target (only when income was logged that month).
 * Every anomaly has a deterministic id, so a dismissal survives reloads.
 */

import type { BlueprintSettings, CustomObligation, Transaction } from "./store";
import { isDiscretionarySpend } from "./financialSnapshot";
import { dayNumber, isoDay } from "./financialYear";
import { classifyRecurringKind, transactionFingerprint } from "./recurringDetectorEngine";

// ─── Types ───────────────────────────────────────────────────────────────────
export type AnomalyTx = Pick<Transaction, "id" | "date" | "type" | "category" | "amount"> & {
  notes?: string;
  tags?: readonly string[];
};

export type BlueprintBaseline = {
  monthlyIncome: number;
  fixedObligations: number;
  needsTarget: number;
  wantsTarget: number;
  savingsTarget: number;
};

export type SpendBucket = "needs" | "wants" | "savings";

export const SPEND_BUCKET_LABEL: Record<SpendBucket, string> = {
  needs: "Needs",
  wants: "Wants",
  savings: "Savings & investments",
};

export type DriftRow = {
  bucket: SpendBucket;
  actual: number;
  target: number;
  /** actual − target. */
  varianceRs: number;
  overBudgetRs: number;
  underBudgetRs: number;
};

export type TrendPoint = {
  month: string;
  income: number;
  expenses: number;
  /** null when no income was logged that month. */
  savingsRatePct: number | null;
};

export type CashflowDrift = {
  month: string;
  /** Any ledger row (transfers included) dated in the month. */
  hasData: boolean;
  income: number;
  expenses: number;
  /** Capital Transfer (Out) — money moved to brokers/MFs; not burn. */
  investments: number;
  netSurplus: number;
  savingsRatePct: number | null;
  /** Blueprint savings target ÷ Blueprint income; null without a Blueprint salary. */
  targetSavingsRatePct: number | null;
  /** income − Blueprint income. */
  incomeVarianceRs: number;
  /** expenses − (Needs + Wants targets); positive = over the Blueprint. */
  burnVarianceRs: number;
  rows: DriftRow[];
  /** Six months ending with `month`, oldest first. */
  trend: TrendPoint[];
};

export type AnomalyKind = "category_creep" | "outlier_debit" | "duplicate_charge" | "savings_slip";
export type AnomalySeverity = "high" | "medium" | "info";

export const ANOMALY_KIND_LABEL: Record<AnomalyKind, string> = {
  category_creep: "Category creep",
  outlier_debit: "Outlier debit",
  duplicate_charge: "Suspect duplicate",
  savings_slip: "Savings-rate slip",
};

export type Anomaly = {
  id: string;
  kind: AnomalyKind;
  severity: AnomalySeverity;
  title: string;
  /** One line, plain language. */
  reason: string;
  /** ₹ at stake: the excess, the extra charge, or the savings shortfall. */
  impactRs: number;
  category?: string;
  /** Day the anomaly happened ("YYYY-MM-DD"), when it's a single row. */
  date?: string;
  transactionIds: string[];
  /** Comparison figures: creep → average and current; outlier → median and amount; slip → rates. */
  baseline?: number;
  current?: number;
  changePct?: number;
  /** Creep only: how many prior active months the average covers (2 or 3). */
  baselineMonths?: number;
};

export type CashflowAnalysis = {
  drift: CashflowDrift;
  anomalies: Anomaly[];
  dismissed: Anomaly[];
};

// ─── Tunables ────────────────────────────────────────────────────────────────
export const CREEP_MIN_PCT = 25;
export const CREEP_MIN_RS = 1_500;
export const CREEP_LOOKBACK_MONTHS = 3;
export const CREEP_MIN_ACTIVE_MONTHS = 2;
export const OUTLIER_MULTIPLE = 2.5;
export const OUTLIER_MIN_RS = 2_000;
export const OUTLIER_MIN_HISTORY = 3;
export const OUTLIER_LOOKBACK_DAYS = 180;
export const DUPLICATE_MAX_DAYS_APART = 2;
export const DUPLICATE_MIN_RS = 100;
export const SAVINGS_SLIP_PP = 10;
export const TREND_MONTHS = 6;

const TRANSFER_IN = "Capital Transfer (In)";
const TRANSFER_OUT = "Capital Transfer (Out)";
const isTransfer = (c: string) => c === TRANSFER_IN || c === TRANSFER_OUT;

// ─── Helpers ─────────────────────────────────────────────────────────────────
const round2 = (n: number) => Math.round(n * 100) / 100;
const pos = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);
const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const validRow = (t: AnomalyTx) =>
  /^\d{4}-\d{2}-\d{2}/.test(t.date ?? "") && Number.isFinite(t.amount) && t.amount > 0;
export const monthOf = (iso: string) => iso.slice(0, 7);

/** "2026-03" + (−3) → "2025-12". */
export function addMonths(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Months with any ledger row, newest first, never later than `currentMonth`, always including it. */
export function ledgerMonths(
  transactions: readonly Pick<AnomalyTx, "date">[],
  currentMonth: string,
): string[] {
  const set = new Set<string>([currentMonth]);
  for (const t of transactions) {
    if (!/^\d{4}-\d{2}/.test(t.date ?? "")) continue;
    const m = monthOf(t.date);
    if (m <= currentMonth) set.add(m);
  }
  return [...set].sort((a, b) => b.localeCompare(a));
}

/** The latest month (≤ the current one) that has ledger rows, else the current month. */
export function defaultTargetMonth(
  transactions: readonly Pick<AnomalyTx, "date">[],
  currentMonth: string,
): string {
  let best: string | null = null;
  for (const t of transactions) {
    if (!/^\d{4}-\d{2}/.test(t.date ?? "")) continue;
    const m = monthOf(t.date);
    if (m <= currentMonth && (best === null || m > best)) best = m;
  }
  return best ?? currentMonth;
}

// ─── Blueprint baseline ──────────────────────────────────────────────────────
export const DEFAULT_NEEDS_PCT = 50;
export const DEFAULT_SAVINGS_PCT = 20;

export function blueprintBaseline(input: {
  blueprint: Pick<
    BlueprintSettings,
    "defaultSalary" | "fixedRunrate" | "scooterEmi" | "growwMfSip"
  >;
  customObligations: readonly Pick<CustomObligation, "amount">[];
}): BlueprintBaseline {
  const income = pos(input.blueprint.defaultSalary);
  const fixed =
    pos(input.blueprint.fixedRunrate) +
    pos(input.blueprint.scooterEmi) +
    input.customObligations.reduce((s, o) => s + pos(o.amount), 0);
  const sip = pos(input.blueprint.growwMfSip);
  const savingsTarget = sip > 0 ? sip : (income * DEFAULT_SAVINGS_PCT) / 100;
  const needsTarget = Math.max(fixed, (income * DEFAULT_NEEDS_PCT) / 100);
  return {
    monthlyIncome: round2(income),
    fixedObligations: round2(fixed),
    needsTarget: round2(needsTarget),
    wantsTarget: round2(Math.max(0, income - needsTarget - savingsTarget)),
    savingsTarget: round2(savingsTarget),
  };
}

// ─── Month actuals ───────────────────────────────────────────────────────────
type MonthActuals = {
  hasData: boolean;
  income: number;
  expenses: number;
  investments: number;
  needs: number;
  wants: number;
  byCategory: Map<string, number>;
};

function monthActuals(rows: readonly AnomalyTx[], month: string): MonthActuals {
  const a: MonthActuals = {
    hasData: false,
    income: 0,
    expenses: 0,
    investments: 0,
    needs: 0,
    wants: 0,
    byCategory: new Map(),
  };
  for (const t of rows) {
    if (monthOf(t.date) !== month) continue;
    a.hasData = true;
    if (t.type === "income") {
      if (t.category !== TRANSFER_IN) a.income += t.amount;
      continue;
    }
    if (t.category === TRANSFER_OUT) {
      a.investments += t.amount;
      continue;
    }
    if (t.category === TRANSFER_IN) continue;
    a.expenses += t.amount;
    if (isDiscretionarySpend(t.category, t.notes)) a.wants += t.amount;
    else a.needs += t.amount;
    a.byCategory.set(t.category, (a.byCategory.get(t.category) ?? 0) + t.amount);
  }
  return a;
}

const savingsRate = (income: number, expenses: number) =>
  income > 0 ? round2(((income - expenses) * 100) / income) : null;

function driftRow(bucket: SpendBucket, actual: number, target: number): DriftRow {
  const v = round2(actual - target);
  return {
    bucket,
    actual: round2(actual),
    target: round2(target),
    varianceRs: v,
    overBudgetRs: Math.max(0, v),
    underBudgetRs: Math.max(0, -v),
  };
}

// ─── Detectors ───────────────────────────────────────────────────────────────
function detectCategoryCreep(
  rows: readonly AnomalyTx[],
  month: string,
  cur: MonthActuals,
): Anomaly[] {
  const prior = Array.from({ length: CREEP_LOOKBACK_MONTHS }, (_, i) => addMonths(month, -(i + 1)));
  const active = prior.map((m) => monthActuals(rows, m)).filter((a) => a.hasData);
  if (active.length < CREEP_MIN_ACTIVE_MONTHS) return [];
  const out: Anomaly[] = [];
  for (const [category, current] of cur.byCategory) {
    const avg = active.reduce((s, a) => s + (a.byCategory.get(category) ?? 0), 0) / active.length;
    if (!(avg > 0)) continue; // new category — not creep
    const delta = current - avg;
    const pct = (delta / avg) * 100;
    if (pct <= CREEP_MIN_PCT || delta < CREEP_MIN_RS) continue;
    out.push({
      id: `creep:${month}:${category}`,
      kind: "category_creep",
      severity: pct >= 75 && delta >= 5_000 ? "high" : "medium",
      title: `${category} spend up ${Math.round(pct)}%`,
      reason: `${category} is running ${Math.round(pct)}% above its ${active.length}-month average.`,
      impactRs: round2(delta),
      category,
      transactionIds: rows
        .filter((t) => monthOf(t.date) === month && t.type === "expense" && t.category === category)
        .map((t) => t.id),
      baseline: round2(avg),
      current: round2(current),
      changePct: round2(pct),
      baselineMonths: active.length,
    });
  }
  return out;
}

function detectOutliers(rows: readonly AnomalyTx[], month: string): Anomaly[] {
  const spend = rows.filter((t) => t.type === "expense" && !isTransfer(t.category));
  const out: Anomaly[] = [];
  for (const t of spend) {
    if (monthOf(t.date) !== month || t.amount < OUTLIER_MIN_RS) continue;
    const day = dayNumber(t.date);
    const history = spend.filter((h) => {
      if (h.category !== t.category) return false;
      const d = dayNumber(h.date);
      return d < day && day - d <= OUTLIER_LOOKBACK_DAYS;
    });
    if (history.length < OUTLIER_MIN_HISTORY) continue;
    const med = median(history.map((h) => h.amount));
    if (!(med > 0) || t.amount <= OUTLIER_MULTIPLE * med) continue;
    const multiple = t.amount / med;
    out.push({
      id: `outlier:${t.id}`,
      kind: "outlier_debit",
      severity: multiple >= 5 && t.amount >= 10_000 ? "high" : "medium",
      title: `Unusually large ${t.category} debit`,
      reason: `${multiple.toFixed(1)}× your usual ${t.category} spend (median of the last ${history.length}).`,
      impactRs: round2(t.amount - med),
      category: t.category,
      date: isoDay(t.date),
      transactionIds: [t.id],
      baseline: round2(med),
      current: round2(t.amount),
      changePct: round2((multiple - 1) * 100),
    });
  }
  return out;
}

function detectDuplicates(rows: readonly AnomalyTx[], month: string): Anomaly[] {
  const eligible = rows.filter(
    (t) =>
      t.type === "expense" &&
      t.amount >= DUPLICATE_MIN_RS &&
      !isTransfer(t.category) &&
      classifyRecurringKind(t, "debit") !== "sip",
  );
  const groups = new Map<string, AnomalyTx[]>();
  for (const t of eligible) {
    const imported = t.tags?.includes("imported") ?? false;
    const fp = transactionFingerprint(t);
    let key: string | null = null;
    if (imported && !fp.startsWith("#")) key = `i|${fp}|${t.amount}`;
    else if (!imported) key = `m|${isoDay(t.date)}|${t.category}|${t.amount}|${t.notes ?? ""}`;
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }

  const out: Anomaly[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const sorted = [...members].sort(
      (a, b) => dayNumber(a.date) - dayNumber(b.date) || a.id.localeCompare(b.id),
    );
    // Chain rows at most DUPLICATE_MAX_DAYS_APART from the previous one.
    let run: AnomalyTx[] = [sorted[0]];
    const runs: AnomalyTx[][] = [];
    for (const t of sorted.slice(1)) {
      if (dayNumber(t.date) - dayNumber(run[run.length - 1].date) <= DUPLICATE_MAX_DAYS_APART)
        run.push(t);
      else {
        runs.push(run);
        run = [t];
      }
    }
    runs.push(run);
    for (const r of runs) {
      if (r.length < 2 || !r.slice(1).some((t) => monthOf(t.date) === month)) continue;
      const extra = r[0].amount * (r.length - 1);
      const label = r[0].notes?.replace(/\s*·\s*ref\b.*$/i, "").trim() || r[0].category;
      out.push({
        id: `dup:${r[0].id}`,
        kind: "duplicate_charge",
        severity: extra >= 5_000 ? "high" : extra >= 500 ? "medium" : "info",
        title: `Possible duplicate: ${label}`,
        reason: `${r.length} identical charges within ${DUPLICATE_MAX_DAYS_APART * 24}h — check for a double debit.`,
        impactRs: round2(extra),
        category: r[0].category,
        date: isoDay(r[r.length - 1].date),
        transactionIds: r.map((t) => t.id),
        current: r[0].amount,
      });
    }
  }
  return out;
}

function detectSavingsSlip(drift: CashflowDrift): Anomaly[] {
  const { savingsRatePct: actual, targetSavingsRatePct: target, income, month } = drift;
  if (!(income > 0) || actual === null || target === null) return [];
  const slip = target - actual;
  if (slip <= SAVINGS_SLIP_PP) return [];
  return [
    {
      id: `slip:${month}`,
      kind: "savings_slip",
      severity: slip >= 20 ? "high" : "medium",
      title: `Savings rate ${Math.round(actual)}% vs ${Math.round(target)}% target`,
      reason: `You kept ${Math.round(slip)} points less of your income than the Blueprint plans for.`,
      impactRs: round2((slip / 100) * income),
      transactionIds: [],
      baseline: round2(target),
      current: round2(actual),
      changePct: round2(-slip),
    },
  ];
}

// ─── Engine ──────────────────────────────────────────────────────────────────
const SEVERITY_ORDER: Record<AnomalySeverity, number> = { high: 0, medium: 1, info: 2 };

export function analyzeCashflow(input: {
  transactions: readonly AnomalyTx[];
  /** "YYYY-MM". */
  targetMonth: string;
  baseline: BlueprintBaseline;
  dismissedAnomalyIds?: ReadonlySet<string>;
}): CashflowAnalysis {
  const rows = input.transactions.filter(validRow);
  const month = input.targetMonth;
  const b = input.baseline;
  const cur = monthActuals(rows, month);

  const trend: TrendPoint[] = Array.from({ length: TREND_MONTHS }, (_, i) => {
    const m = addMonths(month, i - (TREND_MONTHS - 1));
    const a = m === month ? cur : monthActuals(rows, m);
    return {
      month: m,
      income: round2(a.income),
      expenses: round2(a.expenses),
      savingsRatePct: savingsRate(a.income, a.expenses),
    };
  });

  const netSurplus = cur.income - cur.expenses;
  const drift: CashflowDrift = {
    month,
    hasData: cur.hasData,
    income: round2(cur.income),
    expenses: round2(cur.expenses),
    investments: round2(cur.investments),
    netSurplus: round2(netSurplus),
    savingsRatePct: savingsRate(cur.income, cur.expenses),
    targetSavingsRatePct:
      b.monthlyIncome > 0 ? round2((b.savingsTarget / b.monthlyIncome) * 100) : null,
    incomeVarianceRs: round2(cur.income - b.monthlyIncome),
    burnVarianceRs: round2(cur.expenses - (b.needsTarget + b.wantsTarget)),
    rows: [
      driftRow("needs", cur.needs, b.needsTarget),
      driftRow("wants", cur.wants, b.wantsTarget),
      driftRow("savings", netSurplus, b.savingsTarget),
    ],
    trend,
  };

  const all = [
    ...detectSavingsSlip(drift),
    ...detectDuplicates(rows, month),
    ...detectOutliers(rows, month),
    ...detectCategoryCreep(rows, month, cur),
  ].sort(
    (a, b2) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b2.severity] ||
      b2.impactRs - a.impactRs ||
      a.id.localeCompare(b2.id),
  );
  const dismissedIds = input.dismissedAnomalyIds ?? new Set<string>();
  return {
    drift,
    anomalies: all.filter((a) => !dismissedIds.has(a.id)),
    dismissed: all.filter((a) => dismissedIds.has(a.id)),
  };
}
