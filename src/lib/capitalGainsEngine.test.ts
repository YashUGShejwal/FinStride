import { describe, expect, it } from "vitest";
import type { Trade } from "./store";
import {
  classifyGainBucket,
  computeCapitalGains,
  ltcgCliffRadar,
  ltcgEligibleDay,
} from "./capitalGainsEngine";

// Synthetic trades only.

let n = 0;
const closed = (
  entryDay: string,
  exitDay: string,
  netPnl: number,
  patch: Partial<Trade> = {},
): Trade => ({
  id: `t${++n}`,
  ticker: `T${n}`,
  entryDate: `${entryDay}T09:30:00.000Z`,
  exitDate: `${exitDay}T15:00:00.000Z`,
  direction: "LONG",
  qty: 1,
  entryPrice: 100,
  targetPrice: 110,
  stopLoss: 95,
  source: "Self",
  partition: "Primary Broker",
  status: "closed",
  netPnl,
  ...patch,
});
const open = (entryDay: string, patch: Partial<Trade> = {}): Trade =>
  closed(entryDay, entryDay, 0, {
    status: "open",
    exitDate: undefined,
    netPnl: undefined,
    qty: 10,
    entryPrice: 250,
    ...patch,
  });

const FY = "2026-27";

describe("bucket classification", () => {
  it("LTCG starts the day after the 12-month anniversary (calendar months, not 365 days)", () => {
    expect(ltcgEligibleDay("2025-04-10T09:30:00.000Z")).toBe("2026-04-11");
    expect(ltcgEligibleDay("2028-02-29")).toBe("2029-03-01"); // leap-day purchase rolls from 28 Feb
    // 1 Mar 2027 → 1 Mar 2028 is 366 days (leap year) but exactly 12 months: still short-term.
    expect(ltcgEligibleDay("2027-03-01")).toBe("2028-03-02");
    expect(classifyGainBucket({ entryDate: "2027-03-01", exitDate: "2028-03-01" })).toBe("stcg");
  });

  it("intraday, F&O, STCG and LTCG", () => {
    expect(
      classifyGainBucket({ entryDate: "2026-05-01T09:30Z", exitDate: "2026-05-01T15:00Z" }),
    ).toBe("intraday");
    expect(
      classifyGainBucket({ assetClass: "fno", entryDate: "2026-05-01", exitDate: "2026-05-01" }),
    ).toBe("fno");
    expect(classifyGainBucket({ entryDate: "2025-04-10", exitDate: "2026-04-10" })).toBe("stcg");
    expect(classifyGainBucket({ entryDate: "2025-04-10", exitDate: "2026-04-11" })).toBe("ltcg");
  });
});

describe("rates and cess", () => {
  it("STCG at 20% + 4% cess", () => {
    const r = computeCapitalGains([closed("2026-05-01", "2026-09-01", 100_000)], FY);
    expect(r.buckets.stcg).toMatchObject({ taxable: 100_000, tax: 20_000 });
    expect(r.tax).toMatchObject({ stcg: 20_000, beforeCess: 20_000, cess: 800, total: 20_800 });
    expect(r.postTaxNetPnl).toBe(79_200);
    expect(r.effectiveTaxRatePct).toBeCloseTo(20.8, 10);
  });

  it("LTCG at 12.5% above the ₹1.25L exemption + cess", () => {
    const r = computeCapitalGains([closed("2025-04-10", "2026-04-11", 325_000)], FY);
    expect(r.buckets.ltcg).toMatchObject({ exemption: 125_000, taxable: 200_000, tax: 25_000 });
    expect(r.tax.total).toBe(26_000);
    expect(r.ltcgExemption).toMatchObject({
      used: 125_000,
      remaining: 0,
      maxHarvestableSavings: 0,
    });
  });

  it("intraday and F&O are business income at the slab rate, never STCG", () => {
    const trades = [
      closed("2026-05-04", "2026-05-04", 50_000),
      closed("2026-06-01", "2026-06-03", 40_000, { assetClass: "fno" }),
    ];
    const r = computeCapitalGains(trades, FY);
    expect(r.buckets.intraday).toMatchObject({ trades: 1, taxable: 50_000, tax: 15_000 });
    expect(r.buckets.fno).toMatchObject({ trades: 1, taxable: 40_000, tax: 12_000 });
    expect(r.buckets.stcg.trades).toBe(0);
    expect(r.tax.business).toBe(27_000);
    expect(computeCapitalGains(trades, FY, { slabRatePct: 0 }).tax.total).toBe(0);
  });
});

describe("set-off rules", () => {
  it("STCL nets against STCG first, then the rest against LTCG (before the exemption)", () => {
    const r = computeCapitalGains(
      [
        closed("2026-05-01", "2026-06-01", 30_000),
        closed("2026-05-01", "2026-07-01", -50_000),
        closed("2025-01-01", "2026-08-01", 200_000),
      ],
      FY,
    );
    expect(r.buckets.stcg).toMatchObject({ net: -20_000, taxable: 0, carryForwardLoss: 0 });
    expect(r.buckets.ltcg).toMatchObject({
      lossesSetOff: 20_000,
      exemption: 125_000,
      taxable: 55_000,
    });
  });

  it("LTCL offsets only LTCG — never STCG — and carries forward", () => {
    const r = computeCapitalGains(
      [closed("2026-05-01", "2026-06-01", 60_000), closed("2025-01-01", "2026-08-01", -40_000)],
      FY,
    );
    expect(r.buckets.stcg.taxable).toBe(60_000);
    expect(r.carryForward.ltcl).toBe(40_000);
  });

  it("brought-forward LTCL applies before the ₹1.25L exemption", () => {
    const r = computeCapitalGains([closed("2025-01-01", "2026-08-01", 200_000)], FY, {
      broughtForwardLtcl: 100_000,
    });
    expect(r.buckets.ltcg).toMatchObject({ lossesSetOff: 100_000, exemption: 100_000, taxable: 0 });
    expect(r.ltcgExemption).toMatchObject({ remaining: 25_000, maxHarvestableSavings: 3_250 });
  });

  it("brought-forward STCL goes to STCG first, then LTCG", () => {
    const r = computeCapitalGains(
      [closed("2026-05-01", "2026-06-01", 10_000), closed("2025-01-01", "2026-08-01", 50_000)],
      FY,
      { broughtForwardStcl: 30_000 },
    );
    expect(r.buckets.stcg).toMatchObject({ lossesSetOff: 10_000, taxable: 0 });
    expect(r.buckets.ltcg).toMatchObject({ lossesSetOff: 20_000, exemption: 30_000, taxable: 0 });
    expect(r.carryForward.stcl).toBe(0);
  });

  it("speculative losses only offset speculative gains", () => {
    const r = computeCapitalGains(
      [closed("2026-05-04", "2026-05-04", -20_000), closed("2026-05-01", "2026-06-01", 50_000)],
      FY,
    );
    expect(r.buckets.stcg.taxable).toBe(50_000);
    expect(r.carryForward.speculative).toBe(20_000);
  });

  it("an F&O loss is carried forward, not set against capital gains", () => {
    const r = computeCapitalGains(
      [
        closed("2026-06-01", "2026-06-03", -10_000, { assetClass: "fno" }),
        closed("2026-05-01", "2026-06-01", 50_000),
      ],
      FY,
    );
    expect(r.buckets.stcg.taxable).toBe(50_000);
    expect(r.carryForward.business).toBe(10_000);
  });

  it("external equity LTCG shares the exemption but isn't in the logged P&L", () => {
    const r = computeCapitalGains([closed("2025-01-01", "2026-08-01", 50_000)], FY, {
      otherEquityLtcg: 100_000,
    });
    expect(r.buckets.ltcg).toMatchObject({ exemption: 125_000, taxable: 25_000, tax: 3_125 });
    expect(r.preTaxNetPnl).toBe(50_000);
  });
});

describe("financial year boundaries", () => {
  it("31 March belongs to the previous FY, 1 April to the next", () => {
    const trades = [
      closed("2026-03-02", "2026-03-31", 1_000),
      closed("2026-03-02", "2026-04-01", 2_000),
    ];
    expect(computeCapitalGains(trades, "2025-26").preTaxNetPnl).toBe(1_000);
    expect(computeCapitalGains(trades, "2026-27").preTaxNetPnl).toBe(2_000);
  });
});

describe("loss-only and empty years", () => {
  it("a loss year: no tax, losses carried forward, full exemption harvestable", () => {
    const r = computeCapitalGains([closed("2026-05-01", "2026-06-01", -10_000)], FY);
    expect(r.tax.total).toBe(0);
    expect(r.carryForward.stcl).toBe(10_000);
    expect(r.effectiveTaxRatePct).toBeNull();
    expect(r.postTaxNetPnl).toBe(-10_000);
    expect(r.ltcgExemption).toMatchObject({ remaining: 125_000, maxHarvestableSavings: 16_250 });
  });

  it("skips open trades and counts closed ones without an exit price", () => {
    const r = computeCapitalGains(
      [open("2026-05-01"), closed("2026-05-01", "2026-06-01", 0, { netPnl: undefined })],
      FY,
    );
    expect(r.excludedNoExit).toBe(1);
    expect(r.preTaxNetPnl).toBe(0);
    expect(r.tax.total).toBe(0);
  });
});

describe("LTCG cliff radar", () => {
  it("lists open equity lots turning long-term within 90 days, soonest first", () => {
    const radar = ltcgCliffRadar(
      [
        open("2025-12-15", { ticker: "SOON" }), // eligible 2026-12-16 → 15 days
        open("2025-09-10", { ticker: "ALREADY" }), // already long-term
        open("2026-02-01", { ticker: "LATER" }), // eligible 2027-02-02 → 63 days
        open("2026-06-01", { ticker: "FAR" }), // 183 days away
        open("2025-12-20", { ticker: "OPTION", assetClass: "fno" }),
        closed("2025-12-15", "2026-11-01", 500, { ticker: "SOLD" }),
      ],
      "2026-12-01",
    );
    expect(radar.map((r) => [r.ticker, r.daysUntilLtcg, r.ltcgEligibleDate])).toEqual([
      ["SOON", 15, "2026-12-16"],
      ["LATER", 63, "2027-02-02"],
    ]);
    expect(radar[0]).toMatchObject({ heldDays: 351, invested: 2_500 });
  });
});
