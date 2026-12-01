import { describe, expect, it } from "vitest";
import {
  classifyResilience,
  dateAfterMonths,
  monthYearLabel,
  runStressTest,
  type StressInput,
} from "./stressTestEngine";

// ₹3L Tier 1, ₹1L Tier 2 (2% haircut → ₹98K), ₹5L Tier 3 (off by default).
// Burn: ₹30K fixed + ₹15K essentials + ₹10K discretionary cut 50% = ₹50K/mo.
const BASE: StressInput = {
  tier1Liquid: 300_000,
  tier2NearLiquid: 100_000,
  tier3MarketAssets: 500_000,
  fixedObligations: 30_000,
  essentialLiving: 15_000,
  discretionarySpend: 10_000,
  monthlyNormalSurplus: 25_000,
  startDate: new Date(2027, 0, 1),
};

describe("crisis burn", () => {
  it("applies the 50% default austerity cut to discretionary spend only", () => {
    const r = runStressTest(BASE);
    expect(r.effectiveMonthlyBurn).toBe(50_000);
    expect(r.austeritySavings).toBe(5_000);
  });

  it("the austerity slider spans 0%–100%", () => {
    expect(runStressTest({ ...BASE, discretionaryCutPct: 0 }).effectiveMonthlyBurn).toBe(55_000);
    const full = runStressTest({ ...BASE, discretionaryCutPct: 100 });
    expect(full.effectiveMonthlyBurn).toBe(45_000);
    expect(full.austeritySavings).toBe(10_000);
  });

  it("side income that covers the burn makes survival indefinite (null, never Infinity)", () => {
    const r = runStressTest({ ...BASE, sideIncomeMonthly: 60_000, severanceOrBuffer: 100_000 });
    expect(r.effectiveMonthlyBurn).toBe(0);
    expect(r.survivalMonths).toEqual({ tier1Only: null, tier1And2: null, allEnabledTiers: null });
    expect(r.zeroCashDate).toEqual({ tier1: null, allEnabledTiers: null });
    expect(r.resilience).toBe("resilient");
    expect(r.tier1DepletedMonth).toBeNull();
    expect(r.series.at(-1)?.tier1Remaining).toBe(400_000); // severance in, nothing burned
    expect(r.targets.every((t) => t.targetAmount === 0 && t.gap === 0)).toBe(true);
  });
});

describe("tiered depletion", () => {
  it("drains Tier 1, then Tier 2 (after its 2% haircut), then records a shortfall", () => {
    const r = runStressTest(BASE);
    expect(r.available).toEqual({ tier1: 300_000, tier2: 98_000, tier3: 0 });
    expect(r.survivalMonths.tier1Only).toBe(6);
    expect(r.survivalMonths.tier1And2).toBeCloseTo(7.96, 10);
    expect(r.survivalMonths.allEnabledTiers).toBeCloseTo(7.96, 10);

    expect(r.series).toHaveLength(13); // months 0..12
    expect(r.series[0]).toMatchObject({
      month: 0,
      label: "Now",
      tier1Remaining: 300_000,
      tier2Remaining: 98_000,
    });
    expect(r.series[1]).toMatchObject({
      label: "Feb '27",
      tier1Remaining: 250_000,
      tier2Remaining: 98_000,
    });
    expect(r.series[6]).toMatchObject({ tier1Remaining: 0, tier2Remaining: 98_000, shortfall: 0 });
    expect(r.series[7]).toMatchObject({ tier1Remaining: 0, tier2Remaining: 48_000, shortfall: 0 });
    expect(r.series[8]).toMatchObject({ tier2Remaining: 0, totalRemaining: 0, shortfall: 2_000 });
    expect(r.series[9].shortfall).toBe(52_000);
    expect(r.tier1DepletedMonth).toBe(6);
    // Balances never go negative.
    expect(
      r.series.every(
        (p) => p.tier1Remaining >= 0 && p.tier2Remaining >= 0 && p.tier3Remaining >= 0,
      ),
    ).toBe(true);
  });

  it("Tier 3 joins as a last resort with the 30% bear-market haircut", () => {
    const r = runStressTest({ ...BASE, includeTier3: true });
    expect(r.available.tier3).toBe(350_000);
    expect(r.survivalMonths.allEnabledTiers).toBeCloseTo(748_000 / 50_000, 10);
    expect(r.series[8]).toMatchObject({ tier2Remaining: 0, tier3Remaining: 348_000, shortfall: 0 });
    // Tier 1 survival — and so the grade — ignores Tier 3.
    expect(r.survivalMonths.tier1Only).toBe(6);

    const deeper = runStressTest({ ...BASE, includeTier3: true, tier3CrashHaircutPct: 50 });
    expect(deeper.available.tier3).toBe(250_000);
  });

  it("a one-time shock bigger than Tier 1 spills into Tier 2 at month 0", () => {
    const r = runStressTest({ ...BASE, oneTimeShock: 350_000 });
    expect(r.series[0]).toMatchObject({ tier1Remaining: 0, tier2Remaining: 48_000, shortfall: 0 });
    expect(r.survivalMonths.tier1Only).toBe(0);
    expect(r.resilience).toBe("critical");
    expect(r.tier1DepletedMonth).toBe(0);
    expect(r.zeroCashDate.tier1).toEqual({ iso: "2027-01-01", label: "Jan 2027" });
  });

  it("a shock bigger than every tier is a month-0 shortfall", () => {
    const r = runStressTest({
      ...BASE,
      tier1Liquid: 100_000,
      tier2NearLiquid: 0,
      oneTimeShock: 200_000,
    });
    expect(r.series[0]).toMatchObject({ totalRemaining: 0, shortfall: 100_000 });
    expect(r.series[1].shortfall).toBe(150_000);
  });

  it("severance lands in Tier 1 before the shock is paid", () => {
    const r = runStressTest({ ...BASE, severanceOrBuffer: 100_000, oneTimeShock: 50_000 });
    expect(r.series[0].tier1Remaining).toBe(350_000);
    expect(r.survivalMonths.tier1Only).toBe(7);
  });

  it("clamps the horizon to 3–24 months", () => {
    expect(runStressTest({ ...BASE, horizonMonths: 30 }).series).toHaveLength(25);
    expect(runStressTest({ ...BASE, horizonMonths: 1 }).horizonMonths).toBe(3);
  });
});

describe("Zero-Cash Date", () => {
  it("is exact for whole months: 6 months from 1 Jan 2027 is Jul 2027", () => {
    expect(runStressTest(BASE).zeroCashDate.tier1).toEqual({
      iso: "2027-07-01",
      label: "Jul 2027",
    });
  });

  it("adds a fractional month as average-length days", () => {
    const r = runStressTest({ ...BASE, tier1Liquid: 325_000 }); // 6.5 months
    expect(r.zeroCashDate.tier1).toEqual({ iso: "2027-07-16", label: "Jul 2027" });
  });

  it("rolls over year ends", () => {
    expect(monthYearLabel(dateAfterMonths(new Date(2027, 10, 15), 3))).toBe("Feb 2028");
  });
});

describe("resilience grade (Tier-1 months)", () => {
  it("< 3 critical, 3–6 vulnerable, ≥ 6 resilient", () => {
    expect(classifyResilience(2.99)).toBe("critical");
    expect(classifyResilience(3)).toBe("vulnerable");
    expect(classifyResilience(5.99)).toBe("vulnerable");
    expect(classifyResilience(6)).toBe("resilient");
    expect(classifyResilience(null)).toBe("resilient");
  });

  it("grades the scenario from Tier 1 alone", () => {
    expect(runStressTest({ ...BASE, tier1Liquid: 149_500 }).resilience).toBe("critical"); // 2.99 mo
    expect(runStressTest({ ...BASE, tier1Liquid: 150_000 }).resilience).toBe("vulnerable");
    expect(runStressTest(BASE).resilience).toBe("resilient");
  });
});

describe("emergency-fund targets", () => {
  it("6- and 12-month Tier-1 gaps with months of surplus to build them", () => {
    const [six, twelve] = runStressTest(BASE).targets;
    expect(six).toEqual({ months: 6, targetAmount: 300_000, gap: 0, monthsToBuild: 0 });
    expect(twelve).toEqual({ months: 12, targetAmount: 600_000, gap: 300_000, monthsToBuild: 12 });
  });

  it("counts the scenario's shock and severance", () => {
    const [six] = runStressTest({
      ...BASE,
      oneTimeShock: 100_000,
      severanceOrBuffer: 50_000,
    }).targets;
    expect(six.gap).toBe(50_000);
    expect(six.monthsToBuild).toBe(2);
  });

  it("no surplus: the gap stands but there's no month count", () => {
    const [, twelve] = runStressTest({ ...BASE, monthlyNormalSurplus: 0 }).targets;
    expect(twelve.gap).toBe(300_000);
    expect(twelve.monthsToBuild).toBeNull();
  });
});
