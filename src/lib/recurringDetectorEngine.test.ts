import { describe, expect, it } from "vitest";
import {
  detectRecurring,
  merchantFingerprint,
  transactionFingerprint,
  type BlueprintObligations,
  type RecurringTx,
} from "./recurringDetectorEngine";

// Synthetic ledger rows only — narrations shaped like Indian bank exports.

let seq = 0;
const tx = (
  day: string,
  type: RecurringTx["type"],
  amount: number,
  notes?: string,
  category = "Other",
): RecurringTx => ({
  id: `t${++seq}`,
  date: `${day}T00:00:00.000Z`,
  type,
  category,
  amount,
  notes,
});
/** What CsvImportDrawer stores: cleaned narration + " · Ref <no>". */
const imported = (narration: string, ref: string) => `${narration} · Ref ${ref}`;

const NO_BLUEPRINT: BlueprintObligations = { fixedRunrate: 0, loanEmi: 0, sip: 0, customDues: 0 };

const run = (
  transactions: RecurringTx[],
  asOfDate: string,
  extra: { dismissedKeys?: Set<string>; blueprintObligations?: BlueprintObligations } = {},
) =>
  detectRecurring({
    transactions,
    asOfDate,
    blueprintObligations: extra.blueprintObligations ?? NO_BLUEPRINT,
    dismissedKeys: extra.dismissedKeys,
  });

// Three months of a typical salaried ledger, every reference number different.
const MONTHS = ["2026-09", "2026-10", "2026-11"] as const;
const MON = ["SEP", "OCT", "NOV"] as const;
function salariedLedger(): RecurringTx[] {
  return MONTHS.flatMap((m, i) => [
    tx(
      `${m}-01`,
      "income",
      150_000,
      imported(
        `NEFT CR-HDFC0000123-ACME TECHNOLOGIES PVT LTD-SALARY ${MON[i]} 2026-N01234567${i}`,
        `N01234567${i}`,
      ),
    ),
    tx(
      `${m}-03`,
      "expense",
      9_000,
      imported(`NACH DR BAJAJ FINANCE LTD EMI 3001234${i}`, `3001234${i}`),
    ),
    tx(
      `${m}-05`,
      "expense",
      10_000,
      imported(`NACH/ICCL MUTUAL FUND SIP/NACH00001234${i}`, `77${i}`),
    ),
    tx(
      `${m}-12`,
      "expense",
      649,
      imported(`UPI/41234567890${i}/NETFLIX/netflix@icici/Monthly autopay`, `41234567890${i}`),
    ),
  ]);
}

describe("merchant fingerprint", () => {
  it("ignores UPI references, handles' banks and the import's Ref suffix", () => {
    const a = merchantFingerprint("UPI/412345678901/NETFLIX/netflix@icici/Monthly autopay");
    const b = merchantFingerprint(
      imported("Upi 498765432109 Netflix Netflix@icici Monthly Autopay", "498765432109"),
    );
    expect(a).toBe("netflix monthly");
    expect(b).toBe(a);
  });

  it("drops IFSC codes, months, years, company suffixes and reference ids", () => {
    expect(
      merchantFingerprint(
        "NEFT CR-HDFC0000123-ACME TECHNOLOGIES PVT LTD-SALARY JAN 2026-N0123456789",
      ),
    ).toBe("acme technologies salary");
  });

  it("falls back to the category for a manual entry without notes", () => {
    expect(transactionFingerprint({ category: "Rent" })).toBe("#rent");
    expect(transactionFingerprint({ category: "Rent", notes: "UPI 12345678" })).toBe("#rent");
  });
});

describe("monthly clustering", () => {
  it("finds salary, EMI, SIP and OTT streams across changing reference numbers", () => {
    const r = run(salariedLedger(), "2026-11-20");
    const byKind = Object.fromEntries(r.streams.map((s) => [s.kind, s]));
    expect(Object.keys(byKind).sort()).toEqual(["emi", "salary", "sip", "subscription"]);
    for (const s of r.streams) {
      expect(s.cadence).toBe("monthly");
      expect(s.occurrences).toBe(3);
      expect(s.fixedAmount).toBe(true);
    }
    expect(byKind.salary).toMatchObject({
      direction: "credit",
      label: "Acme Technologies Salary",
      typicalAmount: 150_000,
      nextExpectedDate: "2026-12-01",
      status: "active",
    });
    expect(byKind.subscription).toMatchObject({
      label: "Netflix Monthly",
      nextExpectedDate: "2026-12-12",
    });
    expect(r.summary).toMatchObject({
      monthlyRecurringOutflow: 19_649,
      monthlyRecurringInflow: 150_000,
      annualizedSubscriptions: 7_788,
      overdueCount: 0,
    });
  });

  it("keeps two SIPs to the same AMC apart — by amount, or by day when amounts match", () => {
    const narr = (i: number) => imported(`NACH/ICCL MUTUAL FUND SIP/${i}`, `${i}`);
    const byAmount = run(
      MONTHS.flatMap((m, i) => [
        tx(`${m}-05`, "expense", 5_000, narr(i)),
        tx(`${m}-10`, "expense", 10_000, narr(i + 10)),
      ]),
      "2026-11-20",
    );
    expect(byAmount.streams.map((s) => [s.kind, s.typicalAmount]).sort()).toEqual([
      ["sip", 10_000],
      ["sip", 5_000],
    ]);
    expect(new Set(byAmount.streams.map((s) => s.key)).size).toBe(2);

    const byDay = run(
      MONTHS.flatMap((m, i) => [
        tx(`${m}-05`, "expense", 5_000, narr(i)),
        tx(`${m}-20`, "expense", 5_000, narr(i + 10)),
      ]),
      "2026-11-21",
    );
    expect(byDay.streams.map((s) => s.typicalDayOfMonth).sort()).toEqual([20, 5]);
    expect(new Set(byDay.streams.map((s) => s.key)).size).toBe(2);
  });

  it("carries a price hike and a bonus month instead of stranding an 'overdue' stream", () => {
    const spotify = (d: string, amt: number, i: number) =>
      tx(d, "expense", amt, imported(`UPI/5550000${i}/SPOTIFY INDIA/spotify@hdfc`, `5550000${i}`));
    const salary = (d: string, amt: number) => tx(d, "income", amt, undefined, "Salary");
    const r = run(
      [
        spotify("2026-07-15", 119, 1),
        spotify("2026-08-15", 119, 2),
        spotify("2026-09-15", 119, 3),
        spotify("2026-10-15", 139, 4),
        spotify("2026-11-15", 139, 5),
        salary("2026-09-01", 150_000),
        salary("2026-10-01", 150_000),
        salary("2026-11-01", 375_000),
      ],
      "2026-11-20",
    );
    expect(r.streams).toHaveLength(2);
    const sub = r.streams.find((s) => s.kind === "subscription")!;
    expect(sub).toMatchObject({
      occurrences: 5,
      typicalAmount: 139,
      status: "active",
      fixedAmount: false,
    });
    const pay = r.streams.find((s) => s.kind === "salary")!;
    expect(pay).toMatchObject({ occurrences: 3, typicalAmount: 150_000, lastDate: "2026-11-01" });
  });
});

describe("cadence and tolerance", () => {
  it("detects a quarterly premium", () => {
    const narr = (i: number) => imported(`ACH D- ICICI LOMBARD INSURANCE PREMIUM-99${i}`, `99${i}`);
    const r = run(
      [
        tx("2026-02-15", "expense", 4_500, narr(1)),
        tx("2026-05-15", "expense", 4_500, narr(2)),
        tx("2026-08-15", "expense", 4_500, narr(3)),
      ],
      "2026-11-10",
    );
    expect(r.streams).toHaveLength(1);
    expect(r.streams[0]).toMatchObject({
      cadence: "quarterly",
      monthlyEquivalent: 1_500,
      annualizedAmount: 18_000,
      nextExpectedDate: "2026-11-15",
      status: "due_soon",
    });
  });

  it("accepts a ±10% utility bill and reports its median", () => {
    const bill = (d: string, amt: number) =>
      tx(d, "expense", amt, imported("BESCOM ELECTRICITY BILL PAYMENT", d));
    const r = run(
      [
        bill("2026-08-07", 2_100),
        bill("2026-09-06", 2_310),
        bill("2026-10-07", 1_890),
        bill("2026-11-06", 2_050),
      ],
      "2026-11-20",
    );
    expect(r.streams).toHaveLength(1);
    expect(r.streams[0]).toMatchObject({
      kind: "utility",
      occurrences: 4,
      typicalAmount: 2_050,
      fixedAmount: false,
    });
  });

  it("ignores irregular transfers and a frequent merchant's chance ~30-day cluster", () => {
    const friend = (d: string, amt: number) =>
      tx(d, "expense", amt, imported("UPI/RAHUL SHARMA/rahul@okaxis", d));
    // Weekly groceries — the ~₹1,500 orders happen to fall 28 days apart.
    const amounts = [1_500, 800, 2_600, 900, 1_520, 750, 2_500, 950, 1_490];
    const groceries = amounts.map((amt, w) => {
      const d = new Date(Date.UTC(2026, 8, 1 + 7 * w)).toISOString().slice(0, 10);
      return tx(d, "expense", amt, imported(`UPI/BIGBASKET/bigbasket@ybl/${w}`, `${w}`));
    });
    const r = run(
      [
        friend("2026-08-02", 500),
        friend("2026-08-05", 2_000),
        friend("2026-08-22", 500),
        friend("2026-10-06", 1_500),
        friend("2026-10-15", 500),
        ...groceries,
      ],
      "2026-11-20",
    );
    expect(r.streams).toEqual([]);
  });

  it("a manual monthly lump in a spending category isn't a recurring bill", () => {
    const lump = (d: string, amt: number) => tx(d, "expense", amt, undefined, "Groceries");
    const r = run(
      [lump("2026-09-07", 8_800), lump("2026-10-07", 9_200), lump("2026-11-07", 9_500)],
      "2026-11-20",
    );
    expect(r.streams).toEqual([]);
  });
});

describe("status transitions", () => {
  const ledger = salariedLedger().filter((t) => /netflix/i.test(t.notes ?? ""));
  const at = (asOf: string) => run(ledger, asOf);

  it("active → due_soon → (grace) → overdue → ended", () => {
    expect(at("2026-11-20").streams[0]).toMatchObject({ status: "active", daysUntilDue: 22 });
    expect(at("2026-12-03").streams[0]).toMatchObject({ status: "due_soon", daysLate: 0 });
    expect(at("2026-12-15").streams[0]).toMatchObject({ status: "due_soon", daysLate: 3 });
    const late = at("2026-12-18");
    expect(late.streams[0]).toMatchObject({ status: "overdue", daysLate: 6 });
    expect(late.summary.overdueCount).toBe(1);
    const gone = at("2027-02-15");
    expect(gone.streams).toEqual([]);
    expect(gone.ended).toHaveLength(1);
    expect(gone.summary.monthlyRecurringOutflow).toBe(0);
  });

  it("counts debits due within 14 days (and still-in-grace ones) as upcoming", () => {
    const r = run(salariedLedger(), "2026-11-25");
    // EMI Dec 3 (8d), SIP Dec 5 (10d); Netflix Dec 12 is 17 days out.
    expect(r.summary).toMatchObject({ upcoming14DaysTotal: 19_000, upcoming14DaysCount: 2 });
  });
});

describe("month-end dates", () => {
  const rent = (d: string) => tx(d, "expense", 25_000, undefined, "Rent");

  it("clamps a 31st to Feb 28 and back to Mar 31", () => {
    const base = [rent("2025-11-30"), rent("2025-12-31"), rent("2026-01-31")];
    const jan = run(base, "2026-02-10").streams[0];
    expect(jan).toMatchObject({ kind: "rent", label: "Rent", typicalDayOfMonth: 31 });
    expect(jan.nextExpectedDate).toBe("2026-02-28");
    const feb = run([...base, rent("2026-02-28")], "2026-03-05").streams[0];
    expect(feb.nextExpectedDate).toBe("2026-03-31");
  });

  it("lands on Feb 29 in a leap year", () => {
    const r = run([rent("2027-11-30"), rent("2027-12-31"), rent("2028-01-31")], "2028-02-10");
    expect(r.streams[0].nextExpectedDate).toBe("2028-02-29");
  });
});

describe("dismissals and Blueprint delta", () => {
  const blueprint: BlueprintObligations = {
    fixedRunrate: 0,
    loanEmi: 9_000,
    sip: 10_000,
    customDues: 0,
  };

  it("flags recurring outflow the Blueprint doesn't cover", () => {
    const r = run(salariedLedger(), "2026-11-20", { blueprintObligations: blueprint });
    expect(r.summary).toMatchObject({ blueprintCommitted: 19_000, untrackedInBlueprintDelta: 649 });
  });

  it("a dismissed stream leaves every total but stays restorable", () => {
    const all = run(salariedLedger(), "2026-11-20", { blueprintObligations: blueprint });
    const netflix = all.streams.find((s) => s.kind === "subscription")!;
    const hidden = run(salariedLedger(), "2026-11-20", {
      blueprintObligations: blueprint,
      dismissedKeys: new Set([netflix.key]),
    });
    expect(hidden.streams.map((s) => s.key)).not.toContain(netflix.key);
    expect(hidden.dismissed.map((s) => s.key)).toEqual([netflix.key]);
    expect(hidden.summary).toMatchObject({
      monthlyRecurringOutflow: 19_000,
      annualizedSubscriptions: 0,
      untrackedInBlueprintDelta: 0,
    });
    // Restoring = dropping the key: back to the full picture.
    const restored = run(salariedLedger(), "2026-11-20", {
      blueprintObligations: blueprint,
      dismissedKeys: new Set(),
    });
    expect(restored.summary).toEqual(all.summary);
  });
});

describe("degenerate input", () => {
  it("empty history, a single row and junk values give zeros, never NaN", () => {
    for (const txs of [
      [],
      [tx("2026-11-01", "expense", 499, "NETFLIX")],
      [
        tx("not-a-date", "expense", 100),
        tx("2026-11-01", "expense", Number.NaN),
        tx("2026-11-02", "expense", -50),
      ],
    ]) {
      const r = run(txs, "2026-11-20");
      expect(r.streams).toEqual([]);
      for (const v of Object.values(r.summary)) expect(Number.isFinite(v)).toBe(true);
      expect(r.summary.monthlyRecurringOutflow).toBe(0);
    }
  });
});
