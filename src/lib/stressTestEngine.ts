/**
 * Emergency-fund zero-income stress test — pure math, no store, no React.
 * ₹ amounts are plain rupees, percentages plain percents (30 means 30%).
 *
 * Scenario: income stops today (job loss, sabbatical, unpaid leave). Money is
 * drawn tier by tier:
 *   Tier 1 — bank balances, cash, liquid partitions (no haircut).
 *   Tier 2 — near-liquid: FDs, debt / liquid funds (small exit haircut,
 *            default 2%).
 *   Tier 3 — equities / equity MFs / crypto, OFF by default: selling into a
 *            downturn locks in losses, so it's a last resort with a
 *            bear-market haircut (default 30%).
 * At month 0 a severance / buffer is added and a one-time shock (medical
 * deductible, relocation) is paid — the shock drains Tier 1, then 2, then 3.
 * Every later month burns fixed obligations + essentials + whatever
 * discretionary spend survives the austerity cut, net of any side income.
 */

// ─── Defaults & thresholds ───────────────────────────────────────────────────
export const STRESS_DEFAULTS = {
  tier2HaircutPct: 2,
  tier3CrashHaircutPct: 30,
  discretionaryCutPct: 50,
  horizonMonths: 12,
} as const;

export const HORIZON_RANGE = { min: 3, max: 24 } as const;

export type Resilience = "resilient" | "vulnerable" | "critical";

/** Tier-1 survival months: ≥ resilient is resilient, ≥ vulnerable is vulnerable, below is critical. */
export const RESILIENCE_THRESHOLDS = { resilient: 6, vulnerable: 3 } as const;

export const RESILIENCE_LABEL: Record<Resilience, string> = {
  resilient: "Resilient",
  vulnerable: "Vulnerable",
  critical: "Critical",
};

/** Emergency-fund targets, in months of crisis burn. */
export const TARGET_MONTHS = [6, 12] as const;

// ─── Input / output ──────────────────────────────────────────────────────────
export type StressInput = {
  tier1Liquid: number;
  tier2NearLiquid: number;
  tier2HaircutPct?: number;
  tier3MarketAssets: number;
  includeTier3?: boolean;
  tier3CrashHaircutPct?: number;

  fixedObligations: number;
  essentialLiving: number;
  discretionarySpend: number;
  /** 0–100: how much discretionary spend is cut during the crisis. */
  discretionaryCutPct?: number;

  oneTimeShock?: number;
  severanceOrBuffer?: number;
  sideIncomeMonthly?: number;

  /** Clamped to HORIZON_RANGE. */
  horizonMonths?: number;
  /** Normal-times monthly surplus — how fast an emergency-fund gap can be filled. */
  monthlyNormalSurplus: number;
  /** "Today" — month 0 of the scenario. */
  startDate: Date;
};

export type DepletionPoint = {
  month: number;
  /** "Now" for month 0, else e.g. "Feb '27". */
  label: string;
  tier1Remaining: number;
  tier2Remaining: number;
  tier3Remaining: number;
  totalRemaining: number;
  /** Cumulative burn no tier could cover. */
  shortfall: number;
};

export type ZeroCashDate = { iso: string; label: string } | null;

export type TargetGap = {
  months: number;
  /** Fund size: months × crisis burn. */
  targetAmount: number;
  /** Extra Tier-1 cash needed for this many months of survival (shock and severance included). */
  gap: number;
  /** Months of normal surplus to close the gap; null when surplus ≤ 0 and there is a gap. */
  monthsToBuild: number | null;
};

export type StressResult = {
  horizonMonths: number;
  effectiveMonthlyBurn: number;
  /** ₹/month the austerity cut removes from discretionary spend. */
  austeritySavings: number;
  /** Balances actually available after haircuts (Tier 3 is 0 unless included). */
  available: { tier1: number; tier2: number; tier3: number };
  /** Months each tier set lasts after the month-0 shock/severance; null when burn is 0 ("Indefinite"). */
  survivalMonths: {
    tier1Only: number | null;
    tier1And2: number | null;
    allEnabledTiers: number | null;
  };
  zeroCashDate: { tier1: ZeroCashDate; allEnabledTiers: ZeroCashDate };
  resilience: Resilience;
  /** Month index where Tier 1 first reaches ₹0 within the horizon, else null. */
  tier1DepletedMonth: number | null;
  series: DepletionPoint[];
  targets: TargetGap[];
};

// ─── Helpers ─────────────────────────────────────────────────────────────────
const MONTH_ABBR = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const AVG_DAYS_PER_MONTH = 365.25 / 12;

const num = (n: number | undefined, fallback = 0) =>
  typeof n === "number" && Number.isFinite(n) ? n : fallback;
const pos = (n: number | undefined) => Math.max(0, num(n));
const pct = (n: number | undefined, fallback: number) =>
  Math.min(100, Math.max(0, num(n, fallback)));

export function addMonths(date: Date, months: number): Date {
  const d = new Date(date);
  d.setMonth(d.getMonth() + months);
  return d;
}

/** "Jul 2027" — fixed English month names, independent of the runtime locale. */
export function monthYearLabel(d: Date): string {
  return `${MONTH_ABBR[d.getMonth()]} ${d.getFullYear()}`;
}

function shortMonthLabel(d: Date): string {
  return `${MONTH_ABBR[d.getMonth()]} '${String(d.getFullYear()).slice(-2)}`;
}

/** Calendar date `months` (fractional) after `start`: whole months by calendar, the remainder as average-length days. */
export function dateAfterMonths(start: Date, months: number): Date {
  const whole = Math.floor(months);
  const d = addMonths(start, whole);
  const fractionDays = Math.round((months - whole) * AVG_DAYS_PER_MONTH);
  d.setDate(d.getDate() + fractionDays);
  return d;
}

function zeroCashDate(start: Date, months: number | null): ZeroCashDate {
  if (months === null) return null;
  const d = dateAfterMonths(start, months);
  const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return { iso, label: monthYearLabel(d) };
}

/** Draw `amount` from the tiers in order; returns what couldn't be covered. Mutates `tiers`. */
function drawDown(tiers: number[], amount: number): number {
  let need = amount;
  for (let i = 0; i < tiers.length && need > 0; i++) {
    const take = Math.min(tiers[i], need);
    tiers[i] -= take;
    need -= take;
  }
  return need;
}

export function classifyResilience(tier1Months: number | null): Resilience {
  if (tier1Months === null || tier1Months >= RESILIENCE_THRESHOLDS.resilient) return "resilient";
  if (tier1Months >= RESILIENCE_THRESHOLDS.vulnerable) return "vulnerable";
  return "critical";
}

// ─── Entry point ─────────────────────────────────────────────────────────────
export function runStressTest(input: StressInput): StressResult {
  const horizonMonths = Math.round(
    Math.min(
      HORIZON_RANGE.max,
      Math.max(HORIZON_RANGE.min, num(input.horizonMonths, STRESS_DEFAULTS.horizonMonths)),
    ),
  );

  // ── Available balances after haircuts ────────────────────────────────────
  const tier1 = pos(input.tier1Liquid);
  const tier2 =
    pos(input.tier2NearLiquid) *
    (1 - pct(input.tier2HaircutPct, STRESS_DEFAULTS.tier2HaircutPct) / 100);
  const tier3 = input.includeTier3
    ? pos(input.tier3MarketAssets) *
      (1 - pct(input.tier3CrashHaircutPct, STRESS_DEFAULTS.tier3CrashHaircutPct) / 100)
    : 0;

  // ── Crisis burn ──────────────────────────────────────────────────────────
  const discretionary = pos(input.discretionarySpend);
  const cut = pct(input.discretionaryCutPct, STRESS_DEFAULTS.discretionaryCutPct);
  const austeritySavings = discretionary * (cut / 100);
  const effectiveMonthlyBurn = Math.max(
    0,
    pos(input.fixedObligations) +
      pos(input.essentialLiving) +
      discretionary -
      austeritySavings -
      pos(input.sideIncomeMonthly),
  );

  // ── Month 0: severance in, shock out ─────────────────────────────────────
  const balances = [tier1 + pos(input.severanceOrBuffer), tier2, tier3];
  let shortfall = drawDown(balances, pos(input.oneTimeShock));
  const [t1AfterShock, t2AfterShock, t3AfterShock] = balances;

  // ── Survival ─────────────────────────────────────────────────────────────
  const months = (cash: number) => (effectiveMonthlyBurn > 0 ? cash / effectiveMonthlyBurn : null);
  const survivalMonths = {
    tier1Only: months(t1AfterShock),
    tier1And2: months(t1AfterShock + t2AfterShock),
    allEnabledTiers: months(t1AfterShock + t2AfterShock + t3AfterShock),
  };

  // ── Month-by-month depletion ─────────────────────────────────────────────
  const point = (month: number): DepletionPoint => ({
    month,
    label: month === 0 ? "Now" : shortMonthLabel(addMonths(input.startDate, month)),
    tier1Remaining: balances[0],
    tier2Remaining: balances[1],
    tier3Remaining: balances[2],
    totalRemaining: balances[0] + balances[1] + balances[2],
    shortfall,
  });
  const series: DepletionPoint[] = [point(0)];
  let tier1DepletedMonth: number | null = effectiveMonthlyBurn > 0 && balances[0] === 0 ? 0 : null;
  for (let m = 1; m <= horizonMonths; m++) {
    shortfall += drawDown(balances, effectiveMonthlyBurn);
    series.push(point(m));
    if (tier1DepletedMonth === null && effectiveMonthlyBurn > 0 && balances[0] === 0)
      tier1DepletedMonth = m;
  }

  // ── Emergency-fund targets (Tier-1 survival) ─────────────────────────────
  const surplus = num(input.monthlyNormalSurplus);
  const netMonthZero = pos(input.severanceOrBuffer) - pos(input.oneTimeShock);
  const targets: TargetGap[] = TARGET_MONTHS.map((n) => {
    const targetAmount = n * effectiveMonthlyBurn;
    const gap = Math.max(0, Math.round((targetAmount - netMonthZero - tier1) * 100) / 100);
    return {
      months: n,
      targetAmount,
      gap,
      monthsToBuild: gap === 0 ? 0 : surplus > 0 ? Math.ceil(gap / surplus) : null,
    };
  });

  return {
    horizonMonths,
    effectiveMonthlyBurn,
    austeritySavings,
    available: { tier1, tier2, tier3 },
    survivalMonths,
    zeroCashDate: {
      tier1: zeroCashDate(input.startDate, survivalMonths.tier1Only),
      allEnabledTiers: zeroCashDate(input.startDate, survivalMonths.allEnabledTiers),
    },
    resilience: classifyResilience(survivalMonths.tier1Only),
    tier1DepletedMonth,
    series,
    targets,
  };
}
