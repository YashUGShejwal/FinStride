import { describe, expect, it } from "vitest";
import type { ParsedTradeRow } from "../parsers/tradebookParser";
import type { Trade } from "../store";
import {
  executionFingerprint,
  riskSuggestions,
  stageTradeRows,
  type StagedBuyRow,
  type StagedRoundTripRow,
  type StagedTradeRow,
  type StagedUnmatchedSellRow,
  type StagingContext,
} from "./tradeStagingEngine";

// Synthetic fills and trades only.

let nextIndex = 1;
function row(
  symbol: string,
  side: "buy" | "sell",
  quantity: number,
  price: number,
  dateISO: string,
  extra: Partial<ParsedTradeRow> = {},
): ParsedTradeRow {
  return {
    sourceIndex: nextIndex++,
    dateISO,
    rawDate: dateISO,
    symbol,
    rawSymbol: symbol,
    side,
    quantity,
    price,
    charges: 0,
    ...extra,
  };
}

const trade = (id: string, patch: Partial<Trade> = {}): Trade => ({
  id,
  ticker: "AAA",
  entryDate: "2026-10-01T09:30:00.000Z",
  direction: "LONG",
  qty: 10,
  entryPrice: 100,
  targetPrice: 110,
  stopLoss: 95,
  source: "Self",
  partition: "Primary Broker",
  status: "open",
  ...patch,
});

const ctx = (patch: Partial<StagingContext> = {}): StagingContext => ({
  trades: [],
  partition: "Primary Broker",
  enableFnoTracking: false,
  defaultRiskCapPct: 0.03,
  ...patch,
});

const ofKind = <K extends StagedTradeRow["kind"]>(rows: StagedTradeRow[], kind: K) =>
  rows.filter((r): r is Extract<StagedTradeRow, { kind: K }> => r.kind === kind);

describe("Pass 1 — intra-CSV round trips", () => {
  it("pairs BUY-then-SELL into a closed LONG, net of both legs' charges", () => {
    const { staged } = stageTradeRows(
      [
        row("AAA", "buy", 10, 100, "2026-11-02T09:30:00.000Z", { charges: 20 }),
        row("AAA", "sell", 10, 110, "2026-11-05T14:00:00.000Z", {
          charges: 23.6,
          executionId: "X1",
        }),
      ],
      ctx(),
    );
    expect(staged).toHaveLength(1);
    const rt = staged[0] as StagedRoundTripRow;
    expect(rt).toMatchObject({
      kind: "round-trip",
      side: "long",
      qty: 10,
      entryPrice: 100,
      exitPrice: 110,
      charges: 43.6,
      durationDays: 3,
      selected: true,
      closeExecutionId: "id:X1",
    });
    expect(rt.netPnl).toBeCloseTo(100 - 43.6, 10);
  });

  it("pairs SELL-then-BUY into a SHORT, by execution time not file order", () => {
    // File lists the cover first; the sell happened earlier that day.
    const { staged } = stageTradeRows(
      [
        row("BBB", "buy", 5, 190, "2026-11-02T14:00:00.000Z"),
        row("BBB", "sell", 5, 200, "2026-11-02T09:20:00.000Z"),
      ],
      ctx(),
    );
    const rt = staged[0] as StagedRoundTripRow;
    expect(rt).toMatchObject({
      kind: "round-trip",
      side: "short",
      entryPrice: 200,
      exitPrice: 190,
      durationDays: 0,
    });
    expect(rt.netPnl).toBe(50);
  });

  it("a split exit pairs only the first lot (flagged, unselected); the remainder is an orphan", () => {
    const { staged } = stageTradeRows(
      [
        row("CCC", "buy", 10, 100, "2026-11-02T09:30:00.000Z", { charges: 10 }),
        row("CCC", "sell", 4, 105, "2026-11-03T10:00:00.000Z", { charges: 4 }),
        row("CCC", "sell", 6, 108, "2026-11-04T10:00:00.000Z", { charges: 6 }),
      ],
      ctx(),
    );
    const rt = ofKind(staged, "round-trip")[0];
    expect(rt).toMatchObject({ qty: 4, qtyMismatch: true, selected: false, charges: 14 });
    expect(rt.netPnl).toBe(5 * 4 - 14);
    expect(ofKind(staged, "unmatched-sell").map((r) => r.quantity)).toEqual([6]);
  });

  it("marks a round trip whose SELL already closed a trade as a duplicate", () => {
    const fp = "id:DUP1";
    const { staged } = stageTradeRows(
      [
        row("AAA", "buy", 10, 100, "2026-11-02T09:30:00.000Z"),
        row("AAA", "sell", 10, 110, "2026-11-05T14:00:00.000Z", { executionId: "DUP1" }),
      ],
      ctx({ trades: [trade("old", { status: "closed", closeExecutionId: fp })] }),
    );
    expect(staged[0]).toMatchObject({ kind: "round-trip", isDuplicate: true, selected: false });
  });
});

describe("Pass 2 — DB open-position auto-close", () => {
  const older = trade("A", { entryDate: "2026-09-01T09:30:00.000Z", charges: 20 });
  const newer = trade("B", { entryDate: "2026-10-01T09:30:00.000Z" });

  it("closes the OLDEST open lot first, then the next, with combined charges", () => {
    const { staged } = stageTradeRows(
      [
        row("AAA", "sell", 10, 112, "2026-11-20T14:00:00.000Z", { charges: 23.6 }),
        row("AAA", "sell", 10, 115, "2026-11-21T14:00:00.000Z"),
      ],
      ctx({ trades: [newer, older] }),
    );
    const closes = ofKind(staged, "close");
    expect(closes.map((c) => c.matchedTradeId)).toEqual(["A", "B"]);
    expect(closes[0]).toMatchObject({
      pnl: 120,
      charges: 43.6,
      selected: true,
      qtyMismatch: false,
    });
    expect(closes[0].netPnl).toBeCloseTo(120 - 43.6, 10);
  });

  it("ignores open trades in another partition", () => {
    const { staged } = stageTradeRows(
      [row("AAA", "sell", 10, 112, "2026-11-20T14:00:00.000Z")],
      ctx({ trades: [trade("A", { partition: "Long-Term Portfolio" })] }),
    );
    expect(staged[0].kind).toBe("unmatched-sell");
  });

  it("suppresses a SELL whose execution already closed a trade (re-imported file)", () => {
    const r = row("AAA", "sell", 10, 112, "2026-11-20T14:00:00.000Z", { executionId: "E9" });
    const closed = trade("C", {
      status: "closed",
      closeExecutionId: executionFingerprint(r, "Primary Broker"),
    });
    const { staged } = stageTradeRows([r], ctx({ trades: [older, closed] }));
    expect(staged[0]).toMatchObject({ kind: "unmatched-sell", alreadyClosed: true });
  });

  it("a SELL with a DB-open position is never paired into a short with a later BUY", () => {
    const { staged } = stageTradeRows(
      [
        row("AAA", "sell", 10, 112, "2026-11-20T10:00:00.000Z"),
        row("AAA", "buy", 10, 105, "2026-11-20T15:00:00.000Z"),
      ],
      ctx({ trades: [older] }),
    );
    expect(staged.map((r) => r.kind)).toEqual(["close", "buy"]);
  });
});

describe("Pass 3 — unpaired BUYs become new open longs", () => {
  it("suggests a 1:2 target/stop from the risk cap, clamped below 100%", () => {
    const { staged } = stageTradeRows(
      [row("DDD", "buy", 5, 100, "2026-11-21T10:00:00.000Z")],
      ctx(),
    );
    expect(staged[0]).toMatchObject({
      kind: "buy",
      targetPrice: "106.00",
      stopLoss: "97.00",
      selected: true,
    });
    expect(riskSuggestions(1).suggestStop(100)).toBe("10.00"); // 100% cap → 90%
  });

  it("flags at most N duplicates for N matching existing trades (count-aware)", () => {
    const existing = trade("E", {
      ticker: "DDD",
      entryDate: "2026-11-21T00:00:00.000Z",
      qty: 5,
      entryPrice: 100,
      status: "closed",
    });
    const { staged } = stageTradeRows(
      [
        row("DDD", "buy", 5, 100, "2026-11-21T10:00:00.000Z"),
        row("DDD", "buy", 5, 100, "2026-11-21T11:00:00.000Z"),
      ],
      ctx({ trades: [existing] }),
    );
    const buys = ofKind(staged, "buy") as StagedBuyRow[];
    expect(buys.map((b) => b.isDuplicate)).toEqual([true, false]);
    expect(buys.map((b) => b.selected)).toEqual([false, true]);
  });
});

describe("Pass 4 — orphan SELLs", () => {
  it("a SELL with no CSV buy and no DB position is shown but never actionable", () => {
    const { staged } = stageTradeRows(
      [row("ZZZ", "sell", 3, 50, "2026-11-20T10:00:00.000Z")],
      ctx(),
    );
    const orphan = staged[0] as StagedUnmatchedSellRow;
    expect(orphan.kind).toBe("unmatched-sell");
    expect(orphan.alreadyClosed).toBeUndefined();
    expect("selected" in orphan).toBe(false);
  });
});

describe("F&O handling", () => {
  const optionRow = () => row("NIFTY24DEC24500CE", "buy", 50, 120, "2026-11-21T10:00:00.000Z");

  it("skips F&O rows when tracking is off", () => {
    const { staged, fnoSkipped } = stageTradeRows(
      [optionRow(), row("AAA", "buy", 1, 10, "2026-11-21T10:00:00.000Z")],
      ctx(),
    );
    expect(fnoSkipped).toBe(1);
    expect(staged.map((r) => (r as StagedBuyRow).symbol)).toEqual(["AAA"]);
  });

  it("decodes and stages F&O rows when tracking is on", () => {
    const { staged, fnoSkipped } = stageTradeRows([optionRow()], ctx({ enableFnoTracking: true }));
    expect(fnoSkipped).toBe(0);
    expect(staged[0]).toMatchObject({
      kind: "buy",
      assetClass: "fno",
      fno: { instrument: "NIFTY", expiry: "Dec-2024", strike: 24500, optionType: "CE" },
    });
  });
});

describe("merged output", () => {
  it("orders every pass by source row (a round trip sits at its SELL leg)", () => {
    const rows = [
      row("AAA", "buy", 10, 100, "2026-11-02T09:30:00.000Z"),
      row("DDD", "buy", 5, 100, "2026-11-03T10:00:00.000Z"),
      row("AAA", "sell", 10, 110, "2026-11-05T14:00:00.000Z"),
      row("ZZZ", "sell", 1, 1, "2026-11-06T10:00:00.000Z"),
    ];
    const { staged } = stageTradeRows(rows, ctx());
    expect(staged.map((r) => [r.kind, r.key])).toEqual([
      ["buy", rows[1].sourceIndex],
      ["round-trip", rows[2].sourceIndex],
      ["unmatched-sell", rows[3].sourceIndex],
    ]);
  });
});
