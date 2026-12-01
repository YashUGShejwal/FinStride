/**
 * "Can I Afford This?" — pure purchase-affordability math. No store, no React,
 * no formatting: every ₹ amount is a plain number of rupees and every rate a
 * plain percent (12 means 12%), matching projectionEngine.ts.
 *
 * A purchase is judged by up to three rules; the verdict is the WORST of them:
 *   1. Liquid runway — months of fixed obligations + EMIs that liquid cash
 *      covers, before vs. after paying the upfront amount (the full price in
 *      cash mode, the down payment in EMI mode, where the new EMI also joins
 *      the monthly burn). Below the category's amber floor is red, below its
 *      green floor amber. Discretionary purchases use a stricter floor: they
 *      must never dig into a 6-month emergency fund.
 *   2. Net-worth safety multiplier — net worth ÷ price against the category's
 *      milestone band (MILESTONE_TARGET_TYPE_META): the band's default
 *      multiplier (Need 2×, Major Want 5×, Discretionary = Minor Want 10×)
 *      is green — the same target a Wealth milestone for this item tracks —
 *      and at least half of it is amber.
 *   3. EMI stress (EMI mode only) — total EMIs ÷ income above 30% is amber;
 *      above 40%, or a negative monthly surplus after the new EMI, is red.
 *
 * Plus a 10-year opportunity cost (what the outflow would have grown to at
 * the Wealth Hub CAGR, nominal and in today's rupees) and, for an amber/red
 * verdict, a "Path to Green": the cash still needed and how many months of
 * surplus that takes.
 */

import type { FinancialSnapshot } from "./financialSnapshot";
import { MILESTONE_TARGET_TYPE_META, type MilestoneTargetType } from "./milestoneMeta";
import { affordabilityMultiplier } from "./projectionEngine";

// ─── Inputs ──────────────────────────────────────────────────────────────────
export type PurchaseCategory = "need" | "major_want" | "discretionary";
export type PaymentMode = "cash" | "emi";

/** The milestone band each simulator category reuses — also the Wealth milestone type the handoff creates. */
export const CATEGORY_TARGET_TYPE: Record<
  PurchaseCategory,
  Exclude<MilestoneTargetType, "net_worth">
> = {
  need: "need",
  major_want: "major_want",
  discretionary: "minor_want",
};

export const CATEGORY_LABEL: Record<PurchaseCategory, string> = {
  need: "Need",
  major_want: "Major Want",
  discretionary: "Discretionary",
};

/** Default EMI interest rate (% p.a.) when the user hasn't entered one. */
export const DEFAULT_EMI_RATE = 12;
export const EMI_TENURE_RANGE = { min: 3, max: 60 } as const;

export type PurchaseInput = {
  itemName?: string;
  price: number;
  category: PurchaseCategory;
  paymentMode: PaymentMode;
  /** EMI mode only. Clamped to [0, price]. */
  downPayment?: number;
  /** EMI mode only, months. Clamped to EMI_TENURE_RANGE. */
  tenureMonths?: number;
  /** EMI mode only, % p.a. 0 = No-Cost EMI. Defaults to DEFAULT_EMI_RATE. */
  annualInterestRate?: number;
};

// ─── Rules & thresholds ──────────────────────────────────────────────────────
export type Verdict = "green" | "amber" | "red";

export const VERDICT_HEADLINE: Record<Verdict, string> = {
  green: "Safe to Buy",
  amber: "Stretch — Proceed with Caution",
  red: "Hold Off for Now",
};

/** Runway floors in months: below `amber` is red, below `green` is amber. */
export const RUNWAY_THRESHOLDS: Record<PurchaseCategory, { amber: number; green: number }> = {
  need: { amber: 3, green: 6 },
  major_want: { amber: 3, green: 6 },
  // A want must never eat into a 6-month emergency fund.
  discretionary: { amber: 6, green: 9 },
};

/** Share of the target multiplier that still counts as amber (a "stretch"). */
export const MULTIPLIER_AMBER_SHARE = 0.5;
/** Total EMIs ÷ income: above `amber` is amber, above `red` is red. */
export const EMI_INCOME_LIMITS = { amber: 0.3, red: 0.4 } as const;
export const OPPORTUNITY_COST_YEARS = 10;

const VERDICT_RANK: Record<Verdict, number> = { green: 0, amber: 1, red: 2 };
const worst = (...vs: Verdict[]): Verdict =>
  vs.reduce((a, b) => (VERDICT_RANK[b] > VERDICT_RANK[a] ? b : a), "green");

// ─── Results ─────────────────────────────────────────────────────────────────
export type RunwayRule = {
  status: Verdict;
  /** Months of runway; null when there is no monthly burn to divide by ("N/A"). */
  beforeMonths: number | null;
  afterMonths: number | null;
  upfrontOutflow: number;
  liquidAfter: number;
  monthlyBurnBefore: number;
  monthlyBurnAfter: number;
  thresholds: { amber: number; green: number };
};

export type MultiplierRule = {
  status: Verdict;
  /** Net worth ÷ price (0 when net worth is zero or negative). */
  multiple: number;
  targetMultiple: number;
  amberMultiple: number;
  /** The category's full band, e.g. Need 2×–5×. */
  band: { min: number; max: number };
};

export type EmiRule = {
  status: Verdict;
  principal: number;
  monthlyEmi: number;
  totalInterest: number;
  /** Down payment + every EMI. */
  totalOutflow: number;
  tenureMonths: number;
  annualInterestRate: number;
  noCost: boolean;
  /** The down payment already covers the price — nothing to finance. */
  coveredByDownPayment: boolean;
  /** Existing + new EMIs. */
  totalMonthlyEmis: number;
  /** totalMonthlyEmis ÷ income; null when income is 0. */
  emiToIncome: number | null;
  postEmiSurplus: number;
};

export type OpportunityCost = {
  years: number;
  /** Total cash paid out (price, or down payment + EMIs). */
  outflow: number;
  /** What that outflow would have grown to, nominal ₹. */
  nominal: number;
  /** The same, in today's purchasing power. */
  real: number;
};

export type PathToGreen = {
  /** Extra liquid cash needed for the runway rule to turn green. */
  liquidGap: number;
  /** Extra net worth needed for the multiplier rule to turn green. */
  netWorthGap: number;
  /** Cash to save — saving raises liquid cash and net worth together, so the larger gap. */
  totalGap: number;
  /** Months of current surplus to close totalGap; null when surplus ≤ 0 (or nothing to save but still blocked). */
  monthsToGreen: number | null;
  /** EMI mode: the down payment that brings EMIs within limits (when that's possible). */
  requiredDownPayment?: number;
  extraDownPayment?: number;
  /** No down payment makes the EMI rule green — the plan is to save up and pay in full. */
  switchToCash: boolean;
  /** Plain-language reasons a gap alone won't fix it. */
  blockers: string[];
};

export type AffordabilityResult =
  | { ok: false; reason: string }
  | {
      ok: true;
      verdict: Verdict;
      headline: string;
      summary: string;
      runway: RunwayRule;
      multiplier: MultiplierRule;
      emi: EmiRule | null;
      opportunityCost: OpportunityCost;
      pathToGreen: PathToGreen | null;
    };

// ─── Math helpers ────────────────────────────────────────────────────────────
const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);
const finite = (n: number | undefined, fallback = 0) =>
  typeof n === "number" && Number.isFinite(n) ? n : fallback;
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Standard reducing-balance EMI: P·r·(1+r)^n / ((1+r)^n − 1), r = monthly
 * rate. A 0% rate (No-Cost EMI) is simply P ÷ n — the formula itself would
 * be 0/0 there.
 */
export function calculateEmi(
  principal: number,
  annualRatePercent: number,
  tenureMonths: number,
): number {
  if (!(principal > 0) || !(tenureMonths > 0)) return 0;
  const r = annualRatePercent / 100 / 12;
  if (r === 0) return principal / tenureMonths;
  const growth = Math.pow(1 + r, tenureMonths);
  return (principal * r * growth) / (growth - 1);
}

/** Inverse of calculateEmi: the largest principal a given EMI can service. */
export function principalForEmi(
  emi: number,
  annualRatePercent: number,
  tenureMonths: number,
): number {
  if (!(emi > 0) || !(tenureMonths > 0)) return 0;
  const r = annualRatePercent / 100 / 12;
  if (r === 0) return emi * tenureMonths;
  const growth = Math.pow(1 + r, tenureMonths);
  return (emi * (growth - 1)) / (r * growth);
}

/** Months of `burn` that `liquid` covers; null when there is no burn. Never negative. */
export function runwayMonths(liquid: number, monthlyBurn: number): number | null {
  if (!(monthlyBurn > 0)) return null;
  return Math.max(0, liquid) / monthlyBurn;
}

/**
 * Future value of an upfront outflow plus `emiMonths` monthly payments,
 * compounded for `years` at `annualReturnPercent` — the same convention as
 * projectionEngine.generateProjectionSeries (nominal rate compounded monthly,
 * each month's payment added before that month's growth), so the cash case
 * reproduces its numbers exactly. The real value deflates by
 * (1 + inflation)^years, guarding the degenerate ≤ −100% inflation case.
 */
export function futureValueOfOutflows(
  upfront: number,
  monthlyPayment: number,
  paymentMonths: number,
  annualReturnPercent: number,
  inflationPercent: number,
  years: number,
): { nominal: number; real: number } {
  const r = annualReturnPercent / 100 / 12;
  const totalMonths = Math.round(years * 12);
  let balance = Math.max(0, upfront);
  for (let m = 1; m <= totalMonths; m++) {
    const payment = m <= paymentMonths ? Math.max(0, monthlyPayment) : 0;
    balance = (balance + payment) * (1 + r);
  }
  // Payments beyond the horizon still count as outflow, uncompounded.
  if (paymentMonths > totalMonths)
    balance += Math.max(0, monthlyPayment) * (paymentMonths - totalMonths);
  const base = 1 + inflationPercent / 100;
  const real = base <= 0 || years === 0 ? balance : balance / Math.pow(base, years);
  return { nominal: balance, real };
}

function runwayStatus(
  months: number | null,
  liquidAfter: number,
  t: { amber: number; green: number },
): Verdict {
  if (liquidAfter < 0) return "red"; // can't even pay the upfront amount from liquid cash
  if (months === null) return "green"; // no monthly burn at all — nothing to run out of
  if (months < t.amber) return "red";
  if (months < t.green) return "amber";
  return "green";
}

// ─── Entry point ─────────────────────────────────────────────────────────────
export function evaluatePurchase(
  input: PurchaseInput,
  fin: FinancialSnapshot,
): AffordabilityResult {
  const price = finite(input.price);
  if (!(price > 0)) return { ok: false, reason: "Enter a price above ₹0 to see a verdict." };

  const liquid = finite(fin.liquidCash);
  const netWorth = finite(fin.totalNetWorth);
  const income = Math.max(0, finite(fin.monthlyIncome));
  const fixed = Math.max(0, finite(fin.monthlyFixedObligations));
  const existingEmis = Math.max(0, finite(fin.existingMonthlyEmis));
  const surplus = finite(fin.monthlySurplus);
  const category = input.category;

  // ── Payment plan ─────────────────────────────────────────────────────────
  const isEmi = input.paymentMode === "emi";
  const tenure = Math.round(
    clamp(finite(input.tenureMonths, 12), EMI_TENURE_RANGE.min, EMI_TENURE_RANGE.max),
  );
  const rate = Math.max(0, finite(input.annualInterestRate, DEFAULT_EMI_RATE));
  const downPayment = isEmi ? clamp(finite(input.downPayment), 0, price) : price;
  const principal = isEmi ? price - downPayment : 0;
  const newEmi = isEmi ? calculateEmi(principal, rate, tenure) : 0;
  const upfront = downPayment;

  // ── Rule 1: liquid runway ────────────────────────────────────────────────
  const thresholds = RUNWAY_THRESHOLDS[category];
  const burnBefore = fixed + existingEmis;
  const burnAfter = burnBefore + newEmi;
  const liquidAfter = liquid - upfront;
  const runway: RunwayRule = {
    status: "green",
    beforeMonths: runwayMonths(liquid, burnBefore),
    afterMonths: runwayMonths(liquidAfter, burnAfter),
    upfrontOutflow: upfront,
    liquidAfter,
    monthlyBurnBefore: burnBefore,
    monthlyBurnAfter: burnAfter,
    thresholds,
  };
  runway.status = runwayStatus(runway.afterMonths, liquidAfter, thresholds);

  // ── Rule 2: net-worth safety multiplier ──────────────────────────────────
  const meta = MILESTONE_TARGET_TYPE_META[CATEGORY_TARGET_TYPE[category]];
  const targetMultiple = affordabilityMultiplier(meta.defaultAllocationPercent);
  const amberMultiple = targetMultiple * MULTIPLIER_AMBER_SHARE;
  const multiple = netWorth > 0 ? netWorth / price : 0;
  const multiplier: MultiplierRule = {
    status: multiple >= targetMultiple ? "green" : multiple >= amberMultiple ? "amber" : "red",
    multiple,
    targetMultiple,
    amberMultiple,
    band: {
      min: affordabilityMultiplier(meta.maxAllocationPercent),
      max: affordabilityMultiplier(meta.minAllocationPercent),
    },
  };

  // ── Rule 3: EMI / cashflow stress ────────────────────────────────────────
  let emi: EmiRule | null = null;
  if (isEmi) {
    const totalMonthlyEmis = existingEmis + newEmi;
    const emiToIncome = income > 0 ? totalMonthlyEmis / income : null;
    const postEmiSurplus = surplus - newEmi;
    let status: Verdict;
    if (principal <= 0) status = "green";
    else if (emiToIncome === null || emiToIncome > EMI_INCOME_LIMITS.red || postEmiSurplus < 0)
      status = "red";
    else if (emiToIncome > EMI_INCOME_LIMITS.amber) status = "amber";
    else status = "green";
    emi = {
      status,
      principal,
      monthlyEmi: newEmi,
      totalInterest: Math.max(0, newEmi * tenure - principal),
      totalOutflow: downPayment + newEmi * tenure,
      tenureMonths: tenure,
      annualInterestRate: rate,
      noCost: rate === 0,
      coveredByDownPayment: principal <= 0,
      totalMonthlyEmis,
      emiToIncome,
      postEmiSurplus,
    };
  }

  // ── 10-year opportunity cost ─────────────────────────────────────────────
  const fv = futureValueOfOutflows(
    upfront,
    newEmi,
    isEmi ? tenure : 0,
    finite(fin.expectedCagr),
    finite(fin.inflationRate),
    OPPORTUNITY_COST_YEARS,
  );
  const opportunityCost: OpportunityCost = {
    years: OPPORTUNITY_COST_YEARS,
    outflow: emi ? emi.totalOutflow : price,
    nominal: fv.nominal,
    real: fv.real,
  };

  const verdict = worst(runway.status, multiplier.status, emi?.status ?? "green");
  const pathToGreen =
    verdict === "green"
      ? null
      : buildPathToGreen({
          price,
          isEmi,
          downPayment,
          tenure,
          rate,
          liquid,
          netWorth,
          income,
          existingEmis,
          surplus,
          burnBefore,
          thresholds,
          targetMultiple,
          emiStatus: emi?.status ?? "green",
        });

  return {
    ok: true,
    verdict,
    headline: VERDICT_HEADLINE[verdict],
    summary: summarize(verdict, runway, multiplier, emi),
    runway,
    multiplier,
    emi,
    opportunityCost,
    pathToGreen,
  };
}

// ─── Path to Green ───────────────────────────────────────────────────────────
function buildPathToGreen(p: {
  price: number;
  isEmi: boolean;
  downPayment: number;
  tenure: number;
  rate: number;
  liquid: number;
  netWorth: number;
  income: number;
  existingEmis: number;
  surplus: number;
  burnBefore: number;
  thresholds: { amber: number; green: number };
  targetMultiple: number;
  emiStatus: Verdict;
}): PathToGreen {
  const blockers: string[] = [];
  let planDownPayment = p.isEmi ? p.downPayment : p.price;
  let requiredDownPayment: number | undefined;
  let extraDownPayment: number | undefined;
  let switchToCash = false;

  if (p.isEmi && p.emiStatus !== "green") {
    // The largest new EMI that keeps total EMIs ≤ the amber ratio AND the
    // monthly surplus non-negative.
    const maxNewEmi = Math.min(EMI_INCOME_LIMITS.amber * p.income - p.existingEmis, p.surplus);
    if (maxNewEmi > 0) {
      const maxPrincipal = principalForEmi(maxNewEmi, p.rate, p.tenure);
      requiredDownPayment = Math.max(p.downPayment, round2(p.price - maxPrincipal));
      extraDownPayment = Math.max(0, requiredDownPayment - p.downPayment);
      planDownPayment = requiredDownPayment;
    } else {
      // No EMI fits — existing EMIs already use the headroom, or there's no income/surplus.
      switchToCash = true;
      planDownPayment = p.price;
      blockers.push(
        p.income <= 0
          ? "No monthly income to service an EMI — save up and pay in full."
          : "Existing EMIs and obligations leave no room for a new EMI — save up and pay in full.",
      );
    }
  }

  const planEmi = calculateEmi(p.price - planDownPayment, p.rate, p.tenure);
  const burnAfter = p.burnBefore + planEmi;
  const requiredLiquid = planDownPayment + p.thresholds.green * burnAfter;
  const liquidGap = Math.max(0, round2(requiredLiquid - p.liquid));
  const netWorthGap = Math.max(0, round2(p.price * p.targetMultiple - p.netWorth));
  const totalGap = Math.max(liquidGap, netWorthGap);

  let monthsToGreen: number | null;
  if (totalGap === 0) {
    monthsToGreen = blockers.length > 0 ? null : 0;
  } else if (p.surplus > 0) {
    monthsToGreen = Math.ceil(totalGap / p.surplus);
  } else {
    monthsToGreen = null;
    blockers.push(
      "Your monthly surplus is ₹0 or negative — trim obligations or raise income before saving toward this.",
    );
  }

  return {
    liquidGap,
    netWorthGap,
    totalGap,
    monthsToGreen,
    requiredDownPayment,
    extraDownPayment,
    switchToCash,
    blockers,
  };
}

// ─── Summary line ────────────────────────────────────────────────────────────
const fmtMonths = (m: number) => `${m.toFixed(1)} mo`;
const fmtX = (x: number) => `${x.toFixed(1)}×`;

function summarize(
  verdict: Verdict,
  runway: RunwayRule,
  multiplier: MultiplierRule,
  emi: EmiRule | null,
): string {
  if (verdict === "green") {
    if (runway.afterMonths === null) {
      return `Net worth covers it ${fmtX(multiplier.multiple)} over, with no monthly obligations to protect.`;
    }
    return `Keeps ${fmtMonths(runway.afterMonths)} of runway and a ${fmtX(multiplier.multiple)} net-worth cushion.`;
  }
  // Lead with the most severe rule, runway first (it's the one that bites soonest).
  const severe: Verdict = verdict;
  if (runway.status === severe) {
    if (runway.liquidAfter < 0) return "Your liquid cash doesn't cover the upfront amount.";
    return `Leaves ${fmtMonths(runway.afterMonths ?? 0)} of runway — below the ${runway.thresholds[severe === "red" ? "amber" : "green"]}-month floor.`;
  }
  if (emi && emi.status === severe) {
    if (emi.postEmiSurplus < 0) return "The new EMI would push your monthly surplus below ₹0.";
    if (emi.emiToIncome === null) return "There's no monthly income to service an EMI.";
    return `EMIs would take ${Math.round(emi.emiToIncome * 100)}% of your income — above the ${Math.round(
      (severe === "red" ? EMI_INCOME_LIMITS.red : EMI_INCOME_LIMITS.amber) * 100,
    )}% line.`;
  }
  return `Net worth is ${fmtX(multiplier.multiple)} the price — short of the ${fmtX(multiplier.targetMultiple)} target.`;
}
