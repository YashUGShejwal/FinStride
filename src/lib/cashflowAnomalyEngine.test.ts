import { describe, expect, it } from "vitest";
import {
  addMonths,
  analyzeCashflow,
  blueprintBaseline,
  defaultTargetMonth,
  ledgerMonths,
  type AnomalyTx,
  type BlueprintBaseline,
} from "./cashflowAnomalyEngine";

// Synthetic ledger rows only.

let seq = 0;
const row = (
  day: string,
  type: AnomalyTx["type"],
  category: string,
  amount: number,
  extra: Partial<AnomalyTx> = {},
): AnomalyTx => ({
  id: `r${++seq}`,
  date: `${day}T00:00:00.000Z`,
  type,
  category,
  amount,
  ...extra,
});
const spend = (day: string, category: string, amount: number, extra: Partial<AnomalyTx> = {}) =>
  row(day, "expense", category, amount, extra);
const imported = (
  day: string,
  amount: number,
  narration: string,
  ref: string,
  category = "Dining",
) => spend(day, category, amount, { notes: `${narration} · Ref ${ref}`, tags: ["imported"] });

// Salary ₹1L, runrate ₹30K + EMI ₹10K, SIP ₹20K → Needs 50K / Wants 30K / Savings 20K.
const BASELINE: BlueprintBaseline = blueprintBaseline({
  blueprint: {
    defaultSalary: 100_000,
    fixedRunrate: 30_000,
    scooterEmi: 10_000,
    growwMfSip: 20_000,
  },
  customObligations: [],
});

const analyze = (
  transactions: AnomalyTx[],
  targetMonth = "2026-11",
  extra: { baseline?: BlueprintBaseline; dismissed?: Set<string> } = {},
) =>
  analyzeCashflow({
    transactions,
    targetMonth,
    baseline: extra.baseline ?? BASELINE,
    dismissedAnomalyIds: extra.dismissed,
  });
const kinds = (r: ReturnType<typeof analyze>) => r.anomalies.map((a) => a.kind);
/** A quiet month of activity so the creep detector has history to average. */
const quietMonth = (m: string) => [row(`${m}-01`, "income", "Salary", 100_000)];

describe("Blueprint baseline", () => {
  it("50/30/20 around the Blueprint's SIP and fixed obligations", () => {
    expect(BASELINE).toEqual({
      monthlyIncome: 100_000,
      fixedObligations: 40_000,
      needsTarget: 50_000,
      wantsTarget: 30_000,
      savingsTarget: 20_000,
    });
    const heavy = blueprintBaseline({
      blueprint: { defaultSalary: 100_000, fixedRunrate: 60_000, scooterEmi: 0, growwMfSip: 0 },
      customObligations: [{ amount: 2_000 }],
    });
    // No SIP → 20% savings; fixed 62K beats 50% for Needs.
    expect(heavy).toMatchObject({
      needsTarget: 62_000,
      savingsTarget: 20_000,
      wantsTarget: 18_000,
    });
  });
});

describe("Blueprint vs actual drift", () => {
  const november = [
    row("2026-11-01", "income", "Salary", 100_000),
    row("2026-11-02", "income", "Capital Transfer (In)", 5_000),
    spend("2026-11-03", "Fixed Runrate", 30_000),
    spend("2026-11-04", "Loan/EMI", 10_000),
    spend("2026-11-05", "Groceries", 8_000),
    spend("2026-11-06", "Dining", 6_000),
    spend("2026-11-07", "Subscriptions", 1_000),
    spend("2026-11-08", "Other", 4_000, { notes: "Shopping" }),
    spend("2026-11-09", "Capital Transfer (Out)", 20_000),
  ];

  it("splits Needs / Wants / Savings with ₹ variance, transfers excluded", () => {
    const { drift } = analyze(november);
    expect(drift).toMatchObject({
      hasData: true,
      income: 100_000,
      expenses: 59_000,
      investments: 20_000,
      netSurplus: 41_000,
      savingsRatePct: 41,
      targetSavingsRatePct: 20,
      incomeVarianceRs: 0,
      burnVarianceRs: -21_000,
    });
    expect(drift.rows).toEqual([
      {
        bucket: "needs",
        actual: 48_000,
        target: 50_000,
        varianceRs: -2_000,
        overBudgetRs: 0,
        underBudgetRs: 2_000,
      },
      {
        bucket: "wants",
        actual: 11_000,
        target: 30_000,
        varianceRs: -19_000,
        overBudgetRs: 0,
        underBudgetRs: 19_000,
      },
      {
        bucket: "savings",
        actual: 41_000,
        target: 20_000,
        varianceRs: 21_000,
        overBudgetRs: 21_000,
        underBudgetRs: 0,
      },
    ]);
  });

  it("six-month trend, oldest first, null savings rate without income", () => {
    const { trend } = analyze([...november, ...quietMonth("2026-09")]).drift;
    expect(trend.map((p) => p.month)).toEqual([
      "2026-06",
      "2026-07",
      "2026-08",
      "2026-09",
      "2026-10",
      "2026-11",
    ]);
    expect(trend[0]).toEqual({ month: "2026-06", income: 0, expenses: 0, savingsRatePct: null });
    expect(trend[3].savingsRatePct).toBe(100);
    expect(trend[5].savingsRatePct).toBe(41);
  });

  it("an empty month has no data and no anomalies", () => {
    const r = analyze([], "2026-11");
    expect(r.drift).toMatchObject({ hasData: false, income: 0, expenses: 0, savingsRatePct: null });
    expect(r.anomalies).toEqual([]);
  });
});

describe("category creep", () => {
  const history = (amount: number) =>
    ["2026-08", "2026-09", "2026-10"].flatMap((m) => [
      ...quietMonth(m),
      spend(`${m}-12`, "Dining", amount),
    ]);

  it("flags > 25% AND ≥ ₹1,500 over the trailing average", () => {
    const r = analyze([
      ...history(4_000),
      ...quietMonth("2026-11"),
      spend("2026-11-12", "Dining", 6_000),
    ]);
    const creep = r.anomalies.find((a) => a.kind === "category_creep")!;
    expect(creep).toMatchObject({
      id: "creep:2026-11:Dining",
      category: "Dining",
      baseline: 4_000,
      current: 6_000,
      changePct: 50,
      impactRs: 2_000,
      severity: "medium",
    });
  });

  it("stays quiet at +22.5%, under ₹1,500, for new categories, or without history", () => {
    expect(
      kinds(
        analyze([
          ...history(4_000),
          ...quietMonth("2026-11"),
          spend("2026-11-12", "Dining", 4_900),
        ]),
      ),
    ).not.toContain("category_creep");
    expect(
      kinds(
        analyze([
          ...history(1_000),
          ...quietMonth("2026-11"),
          spend("2026-11-12", "Dining", 1_400),
        ]),
      ),
    ).not.toContain("category_creep");
    expect(
      kinds(
        analyze([
          ...history(4_000),
          ...quietMonth("2026-11"),
          spend("2026-11-12", "Travel", 9_000),
        ]),
      ),
    ).not.toContain("category_creep");
    // Only one prior month with any data — not a trend yet.
    expect(
      kinds(
        analyze([
          ...quietMonth("2026-10"),
          spend("2026-10-12", "Dining", 1_000),
          spend("2026-11-12", "Dining", 9_000),
        ]),
      ),
    ).not.toContain("category_creep");
  });
});

describe("outlier debits", () => {
  const groceries = ["2026-07-10", "2026-08-10", "2026-09-10", "2026-10-10"].map((d, i) =>
    spend(d, "Groceries", [1_400, 1_500, 1_600, 1_500][i]),
  );

  it("flags > 2.5× the category median when it's at least ₹2,000", () => {
    const r = analyze([...groceries, spend("2026-11-10", "Groceries", 5_000)]);
    const o = r.anomalies.find((a) => a.kind === "outlier_debit")!;
    expect(o).toMatchObject({
      baseline: 1_500,
      current: 5_000,
      impactRs: 3_500,
      date: "2026-11-10",
    });
    expect(o.id).toMatch(/^outlier:/);
  });

  it("needs ≥ 3 prior rows and ≥ ₹2,000", () => {
    expect(
      kinds(analyze([...groceries.slice(2), spend("2026-11-10", "Groceries", 5_000)])),
    ).not.toContain("outlier_debit");
    const small = ["2026-08-01", "2026-09-01", "2026-10-01"].map((d) => spend(d, "Fuel", 600));
    expect(kinds(analyze([...small, spend("2026-11-01", "Fuel", 1_800)]))).not.toContain(
      "outlier_debit",
    );
  });
});

describe("suspect duplicate charges", () => {
  it("same merchant, same ₹, within 48h", () => {
    const r = analyze([
      imported("2026-11-10", 649, "UPI/ZOMATO/zomato@hdfc", "111"),
      imported("2026-11-11", 649, "UPI/ZOMATO/zomato@hdfc", "222"),
    ]);
    expect(r.anomalies).toHaveLength(1);
    expect(r.anomalies[0]).toMatchObject({
      kind: "duplicate_charge",
      impactRs: 649,
      severity: "medium",
      date: "2026-11-11",
      title: "Possible duplicate: UPI/ZOMATO/zomato@hdfc",
    });
    expect(r.anomalies[0].transactionIds).toHaveLength(2);
  });

  it("not three days apart, not a different amount, not SIPs, not under ₹100", () => {
    const r = analyze([
      imported("2026-11-10", 649, "UPI/ZOMATO/zomato@hdfc", "1"),
      imported("2026-11-13", 649, "UPI/ZOMATO/zomato@hdfc", "2"),
      imported("2026-11-20", 650, "UPI/ZOMATO/zomato@hdfc", "3"),
      spend("2026-11-05", "Capital Transfer (Out)", 5_000, {
        notes: "NACH ICCL SIP · Ref 9",
        tags: ["imported"],
      }),
      spend("2026-11-05", "Other", 5_000, {
        notes: "NACH/ICCL MUTUAL FUND SIP · Ref 8",
        tags: ["imported"],
      }),
      spend("2026-11-05", "Other", 5_000, {
        notes: "NACH/ICCL MUTUAL FUND SIP · Ref 7",
        tags: ["imported"],
      }),
      imported("2026-11-22", 60, "UPI/CHAI POINT/chai@ybl", "4"),
      imported("2026-11-22", 60, "UPI/CHAI POINT/chai@ybl", "5"),
    ]);
    expect(kinds(r)).not.toContain("duplicate_charge");
  });

  it("an identical manual double entry on the same day", () => {
    const r = analyze([
      spend("2026-11-14", "Dining", 2_800),
      spend("2026-11-14", "Dining", 2_800),
      spend("2026-11-15", "Dining", 2_800),
    ]);
    const dups = r.anomalies.filter((a) => a.kind === "duplicate_charge");
    expect(dups).toHaveLength(1);
    expect(dups[0].transactionIds).toHaveLength(2);
  });
});

describe("savings-rate slip", () => {
  // SIP ₹40K on ₹1L → 40% target.
  const strict = blueprintBaseline({
    blueprint: { defaultSalary: 100_000, fixedRunrate: 30_000, scooterEmi: 0, growwMfSip: 40_000 },
    customObligations: [],
  });

  it("flags > 10 points below target, with the ₹ shortfall", () => {
    const r = analyze(
      [
        row("2026-11-01", "income", "Salary", 100_000),
        spend("2026-11-02", "Fixed Runrate", 75_000),
      ],
      "2026-11",
      { baseline: strict },
    );
    expect(r.anomalies[0]).toMatchObject({
      id: "slip:2026-11",
      kind: "savings_slip",
      baseline: 40,
      current: 25,
      impactRs: 15_000,
      severity: "medium",
    });
  });

  it("not at exactly 10 points, and not without income that month", () => {
    const at10 = analyze(
      [
        row("2026-11-01", "income", "Salary", 100_000),
        spend("2026-11-02", "Fixed Runrate", 70_000),
      ],
      "2026-11",
      { baseline: strict },
    );
    expect(kinds(at10)).not.toContain("savings_slip");
    const noIncome = analyze([spend("2026-11-02", "Fixed Runrate", 70_000)], "2026-11", {
      baseline: strict,
    });
    expect(kinds(noIncome)).not.toContain("savings_slip");
  });
});

describe("dismissals and ordering", () => {
  const busy = [
    ...["2026-08", "2026-09", "2026-10"].flatMap((m) => [
      ...quietMonth(m),
      spend(`${m}-12`, "Dining", 4_000),
    ]),
    row("2026-11-01", "income", "Salary", 100_000),
    spend("2026-11-12", "Dining", 9_000),
    imported("2026-11-20", 6_000, "UPI/CROMA/croma@icici", "1", "Shopping"),
    imported("2026-11-21", 6_000, "UPI/CROMA/croma@icici", "2", "Shopping"),
  ];

  it("high severity first, then by ₹ impact", () => {
    const r = analyze(busy);
    expect(r.anomalies.map((a) => [a.kind, a.severity])).toEqual([
      ["duplicate_charge", "high"],
      ["category_creep", "high"],
    ]);
  });

  it("a dismissed anomaly moves to `dismissed` and comes back without its id", () => {
    const id = "creep:2026-11:Dining";
    const hidden = analyze(busy, "2026-11", { dismissed: new Set([id]) });
    expect(hidden.anomalies.map((a) => a.id)).not.toContain(id);
    expect(hidden.dismissed.map((a) => a.id)).toEqual([id]);
    expect(analyze(busy, "2026-11", { dismissed: new Set() }).anomalies.map((a) => a.id)).toContain(
      id,
    );
  });
});

describe("month helpers", () => {
  it("month arithmetic, default month and the selector list", () => {
    expect(addMonths("2026-01", -2)).toBe("2025-11");
    expect(addMonths("2026-11", 3)).toBe("2027-02");
    const txs = [
      { date: "2026-09-04T00:00:00Z" },
      { date: "2026-10-30T00:00:00Z" },
      { date: "2027-01-01T00:00:00Z" },
    ];
    expect(defaultTargetMonth(txs, "2026-12")).toBe("2026-10");
    expect(defaultTargetMonth([], "2026-12")).toBe("2026-12");
    expect(ledgerMonths(txs, "2026-12")).toEqual(["2026-12", "2026-10", "2026-09"]);
  });
});
