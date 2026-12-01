import { describe, expect, it } from "vitest";
import {
  classifyLiquidityTiers,
  deriveBurnProfile,
  deriveFinancialSnapshot,
} from "./financialSnapshot";

// Synthetic holdings and ledger rows only.

describe("deriveFinancialSnapshot", () => {
  it("sums liquid targets only, and derives the surplus from blueprint + custom dues", () => {
    const fin = deriveFinancialSnapshot({
      blueprint: { defaultSalary: 100_000, fixedRunrate: 30_000, scooterEmi: 5_000 },
      customObligations: [{ amount: 2_000 }, { amount: -10 }],
      snapshotTargets: [
        { id: "Cash", group: "liquid" },
        { id: "HDFC Bank", group: "liquid" },
        { id: "Primary Broker", group: "investment" },
      ],
      latestSnapshotValues: { Cash: 10_000, "HDFC Bank": 90_000, "Primary Broker": 400_000 },
      currentNetWorth: 500_000,
      projection: { expectedCagr: 12, inflationRate: 6 },
    });
    expect(fin).toEqual({
      liquidCash: 100_000,
      totalNetWorth: 500_000,
      monthlyIncome: 100_000,
      monthlyFixedObligations: 32_000,
      existingMonthlyEmis: 5_000,
      monthlySurplus: 63_000,
      expectedCagr: 12,
      inflationRate: 6,
    });
  });
});

describe("classifyLiquidityTiers", () => {
  it("liquid → Tier 1, FD / debt / liquid funds → Tier 2, everything else → Tier 3", () => {
    const tiers = classifyLiquidityTiers(
      [
        { id: "HDFC Bank", name: "HDFC Bank", group: "liquid" },
        { id: "fd", name: "Fixed Deposits", group: "investment", brokerOrBankName: "SBI" },
        { id: "debt", name: "Short Debt Fund", group: "investment" },
        { id: "mf", name: "Mutual Funds", group: "investment", brokerOrBankName: "Groww" },
        { id: "swing", name: "Primary Broker", group: "investment", brokerOrBankName: "Zerodha" },
        { id: "empty", name: "Crypto Wallet", group: "investment" },
      ],
      {
        "HDFC Bank": 100_000,
        fd: 200_000,
        debt: 50_000,
        mf: 300_000,
        swing: 150_000,
        empty: 0,
        "Deleted Partition": 20_000,
      },
    );
    expect(tiers).toMatchObject({ tier1: 100_000, tier2: 250_000, tier3: 470_000 });
    expect(tiers.holdings.find((h) => h.id === "Deleted Partition")?.tier).toBe(3);
    expect(tiers.holdings.some((h) => h.id === "empty")).toBe(false);
  });
});

describe("deriveBurnProfile", () => {
  const now = new Date(2027, 0, 20); // samples Oct, Nov, Dec 2026
  const tx = (
    date: string,
    category: string,
    amount: number,
    type: "income" | "expense" = "expense",
  ) => ({
    date,
    category,
    amount,
    type,
  });

  it("averages essential vs discretionary spend over the last 3 full months, excluding fixed lines", () => {
    const profile = deriveBurnProfile({
      now,
      blueprint: { fixedRunrate: 25_000, scooterEmi: 5_000 },
      customObligations: [{ amount: 1_000 }],
      transactions: [
        tx("2026-10-05", "Groceries", 9_000),
        tx("2026-11-05", "Groceries", 12_000),
        tx("2026-12-05", "Fuel", 3_000),
        tx("2026-12-09", "Dining", 6_000),
        tx("2026-11-12", "Subscriptions", 600),
        tx("2026-12-01", "Fixed Runrate", 25_000), // already in fixedObligations
        tx("2026-12-02", "Loan/EMI", 5_000), // already in fixedObligations
        tx("2026-11-20", "Capital Transfer (Out)", 50_000), // moves money, not spend
        tx("2026-12-28", "Salary", 100_000, "income"),
        tx("2027-01-04", "Groceries", 99_000), // current month — skipped
        tx("2026-09-30", "Groceries", 99_000), // outside the window
      ],
    });
    expect(profile.fixedObligations).toBe(31_000);
    expect(profile.monthsSampled).toBe(3);
    expect(profile.essentialLiving).toBe(8_000); // (9K + 12K + 3K) / 3
    expect(profile.discretionarySpend).toBe(2_200); // (6K + 600) / 3
  });

  it("no ledger data: zero spend, zero months sampled", () => {
    expect(
      deriveBurnProfile({
        now,
        blueprint: { fixedRunrate: 0, scooterEmi: 0 },
        customObligations: [],
        transactions: [],
      }),
    ).toEqual({ fixedObligations: 0, essentialLiving: 0, discretionarySpend: 0, monthsSampled: 0 });
  });
});
