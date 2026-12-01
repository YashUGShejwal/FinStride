import { describe, expect, it } from "vitest";
import {
  computeMonthlyScorecard,
  earliestScorecardMonth,
  formatScorecardMarkdown,
  gradeFor,
  monthEndDay,
  snapshotValuesAsOf,
  type ScorecardInput,
} from "./monthlyScorecardEngine";
import type { AnomalyTx } from "./cashflowAnomalyEngine";
import type { SnapshotTarget, Trade } from "./store";

// Synthetic data only.

let seq = 0;
const tx = (
  day: string,
  type: AnomalyTx["type"],
  category: string,
  amount: number,
  notes?: string,
): AnomalyTx => ({
  id: `x${++seq}`,
  date: `${day}T00:00:00.000Z`,
  type,
  category,
  amount,
  notes,
  tags: notes ? ["imported"] : [],
});
const snap = (day: string, id: string, value: number) => ({
  snapshotDate: `${day}T12:00:00.000Z`,
  brokerPartition: id,
  currentValue: value,
});
const trade = (over: Partial<Trade>): Trade => ({
  id: `t${++seq}`,
  ticker: "ABC",
  entryDate: "2026-10-01T00:00:00.000Z",
  direction: "LONG",
  qty: 10,
  entryPrice: 100,
  targetPrice: 120,
  stopLoss: 90,
  source: "Self",
  partition: "Primary Broker",
  status: "closed",
  ...over,
});

const TARGETS: SnapshotTarget[] = [
  { id: "Bank", name: "HDFC Bank", group: "liquid", category: "liquid" },
  { id: "MF", name: "Mutual Funds", group: "investment", category: "mutual_funds" },
  { id: "Broker", name: "Primary Broker", group: "investment", category: "equity_swing" },
];
/** Salary ₹1L, runrate ₹30K + EMI ₹10K (₹40K fixed), SIP ₹20K → 20% savings target. */
const BLUEPRINT = {
  defaultSalary: 100_000,
  fixedRunrate: 30_000,
  scooterEmi: 10_000,
  growwMfSip: 20_000,
};
/** Exactly today's mix of the October snapshots below: 30 / 50 / 0 / 20. */
const OWN_MIX = {
  weights: { equity: 30, mutual_funds: 50, debt_fd: 0, cash: 20 },
  driftThresholdPct: 5,
};

const october = () => [
  tx("2026-10-01", "income", "Salary", 100_000),
  tx("2026-10-03", "expense", "Fixed Runrate", 30_000),
  tx("2026-10-05", "expense", "Loan/EMI", 10_000),
  tx("2026-10-10", "expense", "Groceries", 20_000),
];
const octoberSnaps = (bank = 120_000) => [
  snap("2026-10-20", "Bank", bank),
  snap("2026-10-20", "MF", 300_000),
  snap("2026-10-20", "Broker", 180_000),
];

const input = (over: Partial<ScorecardInput> = {}): ScorecardInput => ({
  month: "2026-10",
  asOfDate: "2026-12-02",
  transactions: october(),
  trades: [],
  portfolioSnapshots: octoberSnaps(),
  snapshotTargets: TARGETS,
  blueprint: BLUEPRINT,
  customObligations: [],
  rebalance: OWN_MIX,
  ...over,
});

describe("health score", () => {
  it("weights the four pillars 30 / 30 / 20 / 20", () => {
    const sc = computeMonthlyScorecard(input());
    // Savings 40% vs 20% → 1; runway ₹1.2L ÷ ₹40K = 3 of 6 months → 0.5;
    // EMIs 10% of income → 1; allocation on target and no trades → 1.
    expect(sc.pillars.map((p) => [p.key, p.subScore, p.points])).toEqual([
      ["savings", 1, 30],
      ["runway", 0.5, 15],
      ["debt", 1, 20],
      ["discipline", 1, 20],
    ]);
    expect(sc).toMatchObject({
      score: 85,
      grade: "A",
      inProgress: false,
      reviewDate: "2026-10-31",
    });
    expect(sc.wealth).toMatchObject({ netWorth: 600_000, liquidCash: 120_000, runwayMonths: 3 });
  });

  it("drift beyond the band costs allocation points linearly", () => {
    // Balanced 30/35/20/15 vs the actual 30/50/0/20 → max drift 20%. Band ±10% → 0.5.
    const sc = computeMonthlyScorecard(
      input({
        rebalance: {
          weights: { equity: 30, mutual_funds: 35, debt_fd: 20, cash: 15 },
          driftThresholdPct: 10,
        },
      }),
    );
    expect(sc.portfolio.maxDriftPct).toBe(20);
    expect(sc.pillars.find((p) => p.key === "discipline")!.subScore).toBe(0.5);
    expect(sc).toMatchObject({ score: 75, grade: "B" });
  });

  it("grade bands", () => {
    expect([100, 85, 84, 70, 69, 55, 54, 0].map(gradeFor)).toEqual([
      "A",
      "A",
      "B",
      "B",
      "C",
      "C",
      "D",
      "D",
    ]);
  });
});

describe("fair re-weighting", () => {
  it("no closed trades → allocation alone; a losing month's trades do count", () => {
    const passive = computeMonthlyScorecard(input());
    expect(passive.pillars.find((p) => p.key === "discipline")!.detail).toMatch(
      /scored on allocation only/,
    );
    const loser = trade({
      exitDate: "2026-10-15T00:00:00.000Z",
      pnl: -480,
      netPnl: -500,
      charges: 20,
    });
    const active = computeMonthlyScorecard(input({ trades: [loser] }));
    // Profit factor 0 → execution 0; mean with allocation 1 → 0.5.
    expect(active.pillars.find((p) => p.key === "discipline")!.subScore).toBe(0.5);
    expect(active.score).toBe(75);
    expect(passive.score).toBe(85);
    expect(active.swing).toMatchObject({
      closedTrades: 1,
      winRatePct: 0,
      netPnl: -500,
      charges: 20,
    });
  });

  it("pillars without data drop out and the rest re-scale to 100", () => {
    const sc = computeMonthlyScorecard(input({ portfolioSnapshots: [] }));
    expect(sc.pillars.map((p) => [p.key, p.available, p.effectiveWeight])).toEqual([
      ["savings", true, 60],
      ["runway", false, 0],
      ["debt", true, 40],
      ["discipline", false, 0],
    ]);
    expect(sc.score).toBe(100);
    const empty = computeMonthlyScorecard(
      input({
        transactions: [],
        portfolioSnapshots: [],
        blueprint: { ...BLUEPRINT, defaultSalary: 0 },
      }),
    );
    expect(empty).toMatchObject({ score: null, grade: null });
  });
});

describe("net worth month over month", () => {
  it("compares against the previous month-end, carrying older snapshots forward", () => {
    const sc = computeMonthlyScorecard(
      input({
        portfolioSnapshots: [
          ...octoberSnaps(),
          snap("2026-09-30", "Bank", 100_000),
          snap("2026-09-30", "MF", 280_000),
          snap("2026-08-15", "Broker", 170_000),
        ],
      }),
    );
    expect(sc.wealth).toMatchObject({
      netWorth: 600_000,
      prevNetWorth: 550_000,
      momChangeRs: 50_000,
      momChangePct: 9.09,
    });
  });

  it("no prior-month snapshot → no MoM figure", () => {
    expect(computeMonthlyScorecard(input()).wealth).toMatchObject({
      prevNetWorth: null,
      momChangeRs: null,
      momChangePct: null,
    });
  });

  it("snapshots dated after the review day are ignored", () => {
    expect(
      snapshotValuesAsOf(
        [snap("2026-11-02", "Bank", 1), snap("2026-10-02", "Bank", 2)],
        "2026-10-31",
      ),
    ).toEqual({
      Bank: 2,
    });
  });
});

describe("next-month actions", () => {
  it("overdue EMI, then thin runway, then category creep — top three only", () => {
    const emi = (d: string) =>
      tx(d, "expense", "Other", 10_000, `NACH DR BAJAJ FINANCE LTD EMI · Ref ${d}`);
    const history = ["2026-07", "2026-08", "2026-09"].flatMap((m) => [
      tx(`${m}-01`, "income", "Salary", 100_000),
      emi(`${m}-03`),
      tx(`${m}-12`, "expense", "Dining", 4_000),
    ]);
    const sc = computeMonthlyScorecard(
      input({
        transactions: [
          ...history,
          tx("2026-10-01", "income", "Salary", 100_000),
          tx("2026-10-03", "expense", "Fixed Runrate", 30_000),
          tx("2026-10-12", "expense", "Dining", 9_000),
        ],
        portfolioSnapshots: octoberSnaps(50_000),
      }),
    );
    expect(sc.actions.map((a) => a.id)).toEqual([
      "overdue:debit|bajaj finance emi",
      "runway",
      "creep:2026-10:Dining",
    ]);
    expect(sc.actions[0].text).toMatch(
      /^Clear the overdue Bajaj Finance Emi \(Loan \/ EMI\) — ₹10,000 was due 3 Oct, 28 days ago\.$/,
    );
    expect(sc.actions[1].text).toBe(
      "Top up liquid cash by ₹1,90,000 to reach 6 months of fixed costs (1.3 today).",
    );
    expect(sc.actions[2]).toMatchObject({
      hub: "cashflow",
      tab: "autopilot",
      text: "Rein in Dining: ₹5,000 over its 3-month average (+125%).",
    });
  });

  it("Q4: an LTCG cliff beats the unused-exemption nudge; nothing else to say", () => {
    const sc = computeMonthlyScorecard(
      input({
        month: "2027-02",
        asOfDate: "2027-02-17",
        transactions: [],
        portfolioSnapshots: [],
        trades: [trade({ ticker: "INFY", status: "open", entryDate: "2026-03-10T00:00:00.000Z" })],
      }),
    );
    expect(sc).toMatchObject({ inProgress: true, reviewDate: "2027-02-17" });
    expect(sc.actions.map((a) => a.id)).toEqual([
      "cliff:" + sc.portfolio.nearestCliff!.tradeId,
      "ltcg-q4:2026-27",
    ]);
    expect(sc.actions[0].text).toMatch(/^Hold INFY 22 more days — it turns long-term on 11 Mar/);
    expect(sc.actions[1].text).toMatch(/₹1,25,000 of this FY's LTCG exemption is unused/);
  });

  it("a healthy month has nothing to fix", () => {
    const sc = computeMonthlyScorecard(
      input({ blueprint: { ...BLUEPRINT, fixedRunrate: 10_000 } }),
    );
    expect(sc.wealth.runwayMonths).toBe(6);
    expect(sc.actions).toEqual([]);
    expect(sc.score).toBe(100);
  });
});

describe("markdown export", () => {
  it("one paste-ready block with every section", () => {
    const md = formatScorecardMarkdown(computeMonthlyScorecard(input()));
    const lines = md.split("\n");
    expect(lines[0]).toBe("## FinStride Monthly Review — October 2026");
    expect(md).toContain("**Health score: 85/100 (A)**");
    expect(md).toContain("| Pillar | Points | Weight | Notes |");
    expect(md).toContain(
      "| Runway resilience | 15 / 30 | 30 | 3 months of fixed costs in liquid cash (target 6) |",
    );
    for (const h of [
      "### Cashflow",
      "### Net worth & runway",
      "### Swing desk",
      "### Allocation & tax",
      "### Next-month focus",
    ])
      expect(lines).toContain(h);
    expect(md).toContain("- Income ₹1,00,000 · Expenses ₹60,000 · Net surplus +₹40,000");
    expect(md).toContain("- No trades closed this month");
    expect(lines[lines.length - 1]).toMatch(/^1\. Top up liquid cash by ₹1,20,000/);
  });
});

describe("helpers", () => {
  it("month ends and the earliest reviewable month", () => {
    expect(monthEndDay("2026-02")).toBe("2026-02-28");
    expect(monthEndDay("2028-02")).toBe("2028-02-29");
    expect(
      earliestScorecardMonth({
        transactions: [{ date: "2026-05-04T00:00:00Z" }],
        trades: [{ entryDate: "2026-01-02T00:00:00Z", exitDate: "2026-03-01T00:00:00Z" }],
        portfolioSnapshots: [{ snapshotDate: "2026-04-01T12:00:00Z" }],
        currentMonth: "2026-12",
      }),
    ).toBe("2026-03");
  });
});
