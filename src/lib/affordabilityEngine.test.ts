import { describe, expect, it } from "vitest";
import {
  calculateEmi,
  evaluatePurchase,
  futureValueOfOutflows,
  principalForEmi,
  runwayMonths,
  type AffordabilityResult,
  type PurchaseInput,
} from "./affordabilityEngine";
import type { FinancialSnapshot } from "./financialSnapshot";
import { generateProjectionSeries } from "./projectionEngine";

// ₹6L liquid, ₹30L net worth, ₹1L income, ₹40K fixed + ₹10K EMI = ₹50K/mo
// burn (12 months of runway today), ₹50K/mo surplus.
const FIN: FinancialSnapshot = {
  liquidCash: 600_000,
  totalNetWorth: 3_000_000,
  monthlyIncome: 100_000,
  monthlyFixedObligations: 40_000,
  existingMonthlyEmis: 10_000,
  monthlySurplus: 50_000,
  expectedCagr: 12,
  inflationRate: 6,
};

const cash = (price: number, category: PurchaseInput["category"]): PurchaseInput => ({
  price,
  category,
  paymentMode: "cash",
});

function ok(r: AffordabilityResult) {
  if (!r.ok) throw new Error(r.reason);
  return r;
}

describe("calculateEmi / principalForEmi", () => {
  it("matches the standard reducing-balance EMI", () => {
    expect(calculateEmi(100_000, 12, 12)).toBeCloseTo(8884.88, 2);
  });

  it("handles a 0% No-Cost EMI without 0/0", () => {
    expect(calculateEmi(120_000, 0, 12)).toBe(10_000);
    expect(principalForEmi(10_000, 0, 12)).toBe(120_000);
  });

  it("inverts cleanly and returns 0 for nothing to finance", () => {
    expect(calculateEmi(principalForEmi(20_000, 12, 24), 12, 24)).toBeCloseTo(20_000, 6);
    expect(calculateEmi(0, 12, 12)).toBe(0);
    expect(calculateEmi(-5, 12, 12)).toBe(0);
  });
});

describe("runwayMonths", () => {
  it("returns null (not Infinity) with no monthly burn, and never goes negative", () => {
    expect(runwayMonths(500_000, 0)).toBeNull();
    expect(runwayMonths(-10_000, 50_000)).toBe(0);
    expect(runwayMonths(300_000, 50_000)).toBe(6);
  });
});

describe("evaluatePurchase — verdicts across categories (cash)", () => {
  it("Need: green when runway and net worth both clear", () => {
    const r = ok(evaluatePurchase(cash(100_000, "need"), FIN));
    expect(r.verdict).toBe("green");
    expect(r.headline).toBe("Safe to Buy");
    expect(r.runway.beforeMonths).toBe(12);
    expect(r.runway.afterMonths).toBe(10);
    expect(r.multiplier.multiple).toBe(30);
    expect(r.pathToGreen).toBeNull();
  });

  it("Need: the 2× default multiplier is green, 1×–2× amber, below 1× red", () => {
    const rich = { ...FIN, liquidCash: 100_000_000 }; // isolate the multiplier rule
    expect(ok(evaluatePurchase(cash(1_000_000, "need"), rich)).multiplier).toMatchObject({
      status: "green",
      targetMultiple: 2,
      amberMultiple: 1,
      band: { min: 2, max: 5 },
    });
    expect(ok(evaluatePurchase(cash(2_000_000, "need"), rich)).multiplier.status).toBe("amber");
    expect(ok(evaluatePurchase(cash(4_000_000, "need"), rich)).multiplier.status).toBe("red");
  });

  it("Major Want: amber at 4 months of runway, red at 2", () => {
    const amber = ok(evaluatePurchase(cash(400_000, "major_want"), FIN));
    expect(amber.runway.afterMonths).toBe(4);
    expect(amber.verdict).toBe("amber");
    expect(amber.headline).toBe("Stretch — Proceed with Caution");

    const red = ok(evaluatePurchase(cash(500_000, "major_want"), FIN));
    expect(red.runway.afterMonths).toBe(2);
    expect(red.verdict).toBe("red");
    expect(red.headline).toBe("Hold Off for Now");
    expect(red.summary).toMatch(/runway/);
  });

  it("runway floors are inclusive: exactly 3 months is amber, exactly 6 is green", () => {
    expect(ok(evaluatePurchase(cash(450_000, "need"), FIN)).runway).toMatchObject({
      afterMonths: 3,
      status: "amber",
    });
    expect(ok(evaluatePurchase(cash(300_000, "need"), FIN)).runway).toMatchObject({
      afterMonths: 6,
      status: "green",
    });
  });

  it("Discretionary uses the stricter 6/9-month floor and the 10× Minor Want multiplier", () => {
    expect(ok(evaluatePurchase(cash(100_000, "discretionary"), FIN)).verdict).toBe("green"); // 10 mo, 30×
    const stretch = ok(evaluatePurchase(cash(200_000, "discretionary"), FIN)); // 8 mo
    expect(stretch.runway.status).toBe("amber");
    expect(stretch.verdict).toBe("amber");
    expect(ok(evaluatePurchase(cash(350_000, "discretionary"), FIN)).runway.status).toBe("red"); // 5 mo

    const rich = { ...FIN, liquidCash: 100_000_000 };
    const mult = ok(evaluatePurchase(cash(500_000, "discretionary"), rich)).multiplier;
    expect(mult).toMatchObject({ multiple: 6, targetMultiple: 10, status: "amber" });
    expect(ok(evaluatePurchase(cash(700_000, "discretionary"), rich)).multiplier.status).toBe(
      "red",
    );
  });

  it("is red when liquid cash can't cover the price at all", () => {
    const r = ok(evaluatePurchase(cash(700_000, "need"), FIN));
    expect(r.runway.liquidAfter).toBe(-100_000);
    expect(r.runway.status).toBe("red");
    expect(r.summary).toMatch(/doesn't cover/);
  });
});

describe("evaluatePurchase — EMI mode", () => {
  it("0% No-Cost EMI: exact EMI, zero interest, runway counts the new EMI", () => {
    const r = ok(
      evaluatePurchase(
        {
          price: 120_000,
          category: "major_want",
          paymentMode: "emi",
          downPayment: 0,
          tenureMonths: 12,
          annualInterestRate: 0,
        },
        FIN,
      ),
    );
    expect(r.emi).toMatchObject({
      monthlyEmi: 10_000,
      totalInterest: 0,
      totalOutflow: 120_000,
      noCost: true,
    });
    expect(r.emi?.emiToIncome).toBeCloseTo(0.2, 10); // (10K existing + 10K new) / 1L
    expect(r.runway.upfrontOutflow).toBe(0);
    expect(r.runway.monthlyBurnAfter).toBe(60_000);
    expect(r.runway.afterMonths).toBe(10);
    expect(r.verdict).toBe("green");
  });

  it("over 40% of income is red, with a Path to Green down payment that fixes it", () => {
    const r = ok(
      evaluatePurchase(
        {
          price: 1_000_000,
          category: "need",
          paymentMode: "emi",
          downPayment: 100_000,
          tenureMonths: 24,
          annualInterestRate: 12,
        },
        { ...FIN, liquidCash: 2_000_000, totalNetWorth: 10_000_000 },
      ),
    );
    expect(r.emi?.monthlyEmi).toBeCloseTo(calculateEmi(900_000, 12, 24), 6);
    expect(r.emi?.emiToIncome).toBeGreaterThan(0.4);
    expect(r.emi?.status).toBe("red");
    expect(r.verdict).toBe("red");
    expect(r.summary).toMatch(/% of your income/);

    const path = r.pathToGreen!;
    expect(path.switchToCash).toBe(false);
    // Max new EMI = 30% × ₹1L − ₹10K existing = ₹20K.
    expect(calculateEmi(1_000_000 - path.requiredDownPayment!, 12, 24)).toBeCloseTo(20_000, 0);
    expect(path.extraDownPayment).toBeCloseTo(path.requiredDownPayment! - 100_000, 6);
  });

  it("is amber between 30% and 40% of income", () => {
    // New EMI ₹25K → (10K + 25K) / 1L = 35%.
    const r = ok(
      evaluatePurchase(
        {
          price: 300_000,
          category: "need",
          paymentMode: "emi",
          downPayment: 0,
          tenureMonths: 12,
          annualInterestRate: 0,
        },
        { ...FIN, liquidCash: 5_000_000 },
      ),
    );
    expect(r.emi).toMatchObject({ monthlyEmi: 25_000, status: "amber" });
  });

  it("a negative post-EMI surplus is red even under 40%", () => {
    const r = ok(
      evaluatePurchase(
        {
          price: 120_000,
          category: "need",
          paymentMode: "emi",
          downPayment: 0,
          tenureMonths: 12,
          annualInterestRate: 0,
        },
        { ...FIN, monthlySurplus: 5_000 },
      ),
    );
    expect(r.emi?.postEmiSurplus).toBe(-5_000);
    expect(r.emi?.status).toBe("red");
  });

  it("zero income: EMI is red with no ratio, and the plan switches to paying in full", () => {
    const r = ok(
      evaluatePurchase(
        { price: 100_000, category: "need", paymentMode: "emi", downPayment: 0, tenureMonths: 12 },
        { ...FIN, monthlyIncome: 0, monthlySurplus: -50_000 },
      ),
    );
    expect(r.emi?.emiToIncome).toBeNull();
    expect(r.emi?.status).toBe("red");
    expect(r.pathToGreen?.switchToCash).toBe(true);
    expect(r.pathToGreen?.monthsToGreen).toBeNull();
    expect(r.pathToGreen?.blockers.length).toBeGreaterThan(0);
  });

  it("a down payment at or above the price finances nothing", () => {
    const r = ok(
      evaluatePurchase(
        {
          price: 100_000,
          category: "need",
          paymentMode: "emi",
          downPayment: 250_000,
          tenureMonths: 12,
        },
        FIN,
      ),
    );
    expect(r.emi).toMatchObject({
      principal: 0,
      monthlyEmi: 0,
      coveredByDownPayment: true,
      status: "green",
    });
    expect(r.runway.upfrontOutflow).toBe(100_000); // clamped to the price
    expect(r.opportunityCost.outflow).toBe(100_000);
  });

  it("defaults the rate to 12% and clamps tenure to 3–60 months", () => {
    const r = ok(
      evaluatePurchase(
        { price: 100_000, category: "need", paymentMode: "emi", tenureMonths: 120 },
        FIN,
      ),
    );
    expect(r.emi).toMatchObject({ tenureMonths: 60, annualInterestRate: 12 });
  });
});

describe("10-year opportunity cost", () => {
  it("cash: reproduces projectionEngine's compounding exactly, nominal and real", () => {
    const r = ok(evaluatePurchase(cash(100_000, "need"), FIN));
    const series = generateProjectionSeries({
      currentNetWorth: 100_000,
      monthlyContribution: 0,
      stepUpPercent: 0,
      annualReturnPercent: 12,
      inflationPercent: 6,
      horizonYears: 10,
    });
    const last = series[series.length - 1];
    expect(r.opportunityCost.nominal).toBeCloseTo(last.nominalValue, 6);
    expect(r.opportunityCost.real).toBeCloseTo(last.realValue, 6);
    expect(r.opportunityCost.nominal).toBeCloseTo(100_000 * Math.pow(1.01, 120), 6);
    expect(r.opportunityCost.real).toBeLessThan(r.opportunityCost.nominal);
  });

  it("EMI: compounds the down payment and each EMI from the month it's paid", () => {
    const fv = futureValueOfOutflows(10_000, 1_000, 12, 12, 0, 10);
    let expected = 10_000;
    for (let m = 1; m <= 120; m++) expected = (expected + (m <= 12 ? 1_000 : 0)) * 1.01;
    expect(fv.nominal).toBeCloseTo(expected, 6);
    expect(fv.real).toBe(fv.nominal); // 0% inflation
  });
});

describe("Path to Green", () => {
  // ₹5L Major Want, cash: 2 months of runway left (red). Green needs ₹5L + 6 × ₹50K = ₹8L liquid.
  const RED = cash(500_000, "major_want");

  it("positive surplus: exact gap and months to close it", () => {
    const path = ok(evaluatePurchase(RED, FIN)).pathToGreen!;
    expect(path).toMatchObject({
      liquidGap: 200_000,
      netWorthGap: 0,
      totalGap: 200_000,
      monthsToGreen: 4,
      blockers: [],
    });
  });

  it("the larger of the liquid and net-worth gaps is what has to be saved", () => {
    const path = ok(evaluatePurchase(RED, { ...FIN, totalNetWorth: 1_000_000 })).pathToGreen!;
    expect(path.netWorthGap).toBe(1_500_000); // 5× ₹5L − ₹10L
    expect(path.totalGap).toBe(1_500_000);
    expect(path.monthsToGreen).toBe(30);
  });

  it("zero or negative surplus: no month count (never Infinity/NaN), with a blocker", () => {
    for (const monthlySurplus of [0, -20_000]) {
      const path = ok(evaluatePurchase(RED, { ...FIN, monthlySurplus })).pathToGreen!;
      expect(path.monthsToGreen).toBeNull();
      expect(path.totalGap).toBe(200_000);
      expect(path.blockers.join(" ")).toMatch(/surplus/);
    }
  });
});

describe("edge cases", () => {
  it("rejects a zero or negative price", () => {
    expect(evaluatePurchase(cash(0, "need"), FIN)).toEqual({
      ok: false,
      reason: expect.any(String),
    });
    expect(evaluatePurchase(cash(-1, "need"), FIN).ok).toBe(false);
  });

  it("no monthly obligations: runway is N/A (null), not Infinity", () => {
    const r = ok(
      evaluatePurchase(cash(100_000, "need"), {
        ...FIN,
        monthlyFixedObligations: 0,
        existingMonthlyEmis: 0,
      }),
    );
    expect(r.runway.beforeMonths).toBeNull();
    expect(r.runway.afterMonths).toBeNull();
    expect(r.runway.status).toBe("green");
    expect(r.verdict).toBe("green");
  });

  it("zero net worth is red on the multiplier, not NaN", () => {
    const r = ok(evaluatePurchase(cash(10_000, "need"), { ...FIN, totalNetWorth: 0 }));
    expect(r.multiplier.multiple).toBe(0);
    expect(r.multiplier.status).toBe("red");
  });

  it("every number in a result is finite", () => {
    const inputs: PurchaseInput[] = [
      cash(1, "discretionary"),
      {
        price: 5_000_000,
        category: "need",
        paymentMode: "emi",
        downPayment: 0,
        tenureMonths: 3,
        annualInterestRate: 0,
      },
    ];
    const fins: FinancialSnapshot[] = [
      FIN,
      {
        ...FIN,
        monthlyIncome: 0,
        monthlySurplus: 0,
        monthlyFixedObligations: 0,
        existingMonthlyEmis: 0,
        liquidCash: 0,
        totalNetWorth: 0,
      },
    ];
    const walk = (v: unknown): void => {
      if (typeof v === "number") expect(Number.isFinite(v)).toBe(true);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    for (const i of inputs) for (const f of fins) walk(evaluatePurchase(i, f));
  });
});
