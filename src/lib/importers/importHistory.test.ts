import { describe, expect, it } from "vitest";
import type { PortfolioSnapshot, Trade, Transaction } from "../store";
import {
  applyBatchUndoToState,
  computeSnapshotRollback,
  computeTradebookRollback,
  describeUndo,
  importBatchToRow,
  isMissingSchemaError,
  mergeImportBatches,
  rowToImportBatch,
  saveImportBatchToCloud,
  summarizeBatch,
  type ImportBatch,
  type ImportRollbackPayload,
  type UndoableState,
} from "./importHistory";

// Synthetic rows only.

const tx = (id: string): Transaction => ({
  id,
  date: "2026-11-01",
  type: "expense",
  category: "Groceries",
  account: "Bank Account",
  amount: 100,
  tags: [],
});

const trade = (id: string, patch: Partial<Trade> = {}): Trade => ({
  id,
  ticker: "QATEST",
  entryDate: "2026-11-01T09:20:11.000Z",
  direction: "LONG",
  qty: 5,
  entryPrice: 100,
  targetPrice: 110,
  stopLoss: 95,
  source: "Self",
  partition: "Primary Broker",
  status: "open",
  ...patch,
});

const snap = (id: string, brokerPartition: string, currentValue: number): PortfolioSnapshot => ({
  id,
  snapshotDate: "2026-10-31T12:00:00.000Z",
  brokerPartition,
  currentValue,
});

const batch = (rollback: ImportRollbackPayload, patch: Partial<ImportBatch> = {}): ImportBatch => ({
  id: "b1",
  kind: rollback.kind,
  fileName: "export.csv",
  sheetName: null,
  sourceLabel: "Test",
  summary: { added: 0, updated: 0, closed: 0, skipped: 0 },
  rollback,
  createdAt: "2026-12-01T10:00:00.000Z",
  undoneAt: null,
  ...patch,
});

const EMPTY: UndoableState = { transactions: [], trades: [], portfolioSnapshots: [] };

describe("statement undo", () => {
  it("removes only that batch's transactions", () => {
    const state = { ...EMPTY, transactions: [tx("new1"), tx("new2"), tx("old1"), tx("old2")] };
    const r = applyBatchUndoToState(
      state,
      batch({ kind: "statement", createdTransactionIds: ["new1", "new2"] }),
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.state.transactions.map((t) => t.id)).toEqual(["old1", "old2"]);
    expect(r.report).toEqual({ removed: 2, restored: 0, missing: 0 });
    expect(r.changes.removedTransactionIds).toEqual(["new1", "new2"]);
  });
});

describe("tradebook undo", () => {
  // Before the import: one open trade A (entry-leg charges ₹20).
  const aBefore = trade("A", { charges: 20, notes: "manual entry" });
  // The import closed A, created open trade B and a closed round trip C.
  const aAfter = trade("A", {
    status: "closed",
    exitPrice: 110,
    exitDate: "2026-11-05T14:05:42.000Z",
    pnl: 50,
    netPnl: 2.8,
    charges: 47.2,
    closeReason: "other",
    closeNotes: "Auto-closed from tradebook SELL (QATEST)",
    closeExecutionId: "id:9000000000000000002",
    exitReason: "tradebook_sync",
  });

  it("deletes the batch's new trades and reopens auto-closed trades exactly as they were", () => {
    const rollback = computeTradebookRollback({
      createdTradeIds: ["B", "C", "B"],
      closedTradesBefore: [aBefore],
    });
    expect(rollback.createdTradeIds).toEqual(["B", "C"]);

    const state = {
      ...EMPTY,
      trades: [trade("B"), trade("C", { status: "closed" }), aAfter, trade("D")],
    };
    const r = applyBatchUndoToState(state, batch(rollback, { kind: "tradebook" }));
    if (!r.ok) throw new Error(r.reason);

    expect(r.state.trades.map((t) => t.id)).toEqual(["A", "D"]);
    const a = r.state.trades[0];
    expect(a).toEqual(aBefore);
    expect(a.status).toBe("open");
    expect(a.exitPrice).toBeUndefined();
    expect(a.closeExecutionId).toBeUndefined();
    expect(a.netPnl).toBeUndefined();
    expect(a.charges).toBe(20);
    expect(r.report).toEqual({ removed: 2, restored: 1, missing: 0 });
    expect(r.changes).toMatchObject({ removedTradeIds: ["B", "C"], restoredTrades: [aBefore] });
  });

  it("records a detached copy — later edits to the live trade can't change it", () => {
    const live = trade("A", { charges: 20 });
    const rollback = computeTradebookRollback({ createdTradeIds: [], closedTradesBefore: [live] });
    live.charges = 999;
    expect(rollback.restoredTrades[0].charges).toBe(20);
  });
});

describe("eCAS / CAMS CAS undo", () => {
  it("deletes brand-new snapshots and restores overwritten ones to their prior values", () => {
    const before = [snap("s1", "Mutual Funds", 50_000), snap("s2", "Primary Broker", 10_000)];
    const written = [
      snap("s1", "Mutual Funds", 62_657),
      snap("new1", "Long-Term Portfolio", 5_000),
    ];
    const rollback = computeSnapshotRollback({ kind: "cams_cas", before, written });
    expect(rollback).toEqual({
      kind: "cams_cas",
      createdSnapshotIds: ["new1"],
      restoredSnapshots: [before[0]],
    });

    const after = { ...EMPTY, portfolioSnapshots: [written[0], written[1], before[1]] };
    const r = applyBatchUndoToState(after, batch(rollback));
    if (!r.ok) throw new Error(r.reason);
    expect(r.state.portfolioSnapshots).toEqual([before[0], before[1]]);
    expect(r.report).toEqual({ removed: 1, restored: 1, missing: 0 });
  });
});

describe("idempotent, safe undo", () => {
  it("skips rows the user already deleted instead of throwing, and reports them", () => {
    const aBefore = trade("A");
    const rollback = computeTradebookRollback({
      createdTradeIds: ["B", "C"],
      closedTradesBefore: [aBefore],
    });
    // User deleted B and the auto-closed A after importing.
    const r = applyBatchUndoToState(
      { ...EMPTY, trades: [trade("C"), trade("D")] },
      batch(rollback),
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.state.trades.map((t) => t.id)).toEqual(["D"]); // A is NOT resurrected
    expect(r.report).toEqual({ removed: 1, restored: 0, missing: 2 });
  });

  it("rejects undoing an already-undone batch", () => {
    const r = applyBatchUndoToState(
      { ...EMPTY, transactions: [tx("new1")] },
      batch(
        { kind: "statement", createdTransactionIds: ["new1"] },
        { undoneAt: "2026-12-01T11:00:00.000Z" },
      ),
    );
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/already undone/) });
  });
});

describe("cloud persistence fallback", () => {
  const b = batch({ kind: "statement", createdTransactionIds: ["x"] });

  it("missing table or column (migration 0009 not run) falls back to local-only history", async () => {
    for (const code of ["PGRST205", "PGRST204", "42P01", "42703"]) {
      expect(
        await saveImportBatchToCloud(b, "u1", async () => ({
          error: { code, message: "not found" },
        })),
      ).toBe("local-only");
    }
  });

  it("other errors and thrown requests are 'failed', success is 'cloud' — never a throw", async () => {
    expect(await saveImportBatchToCloud(b, "u1", async () => ({ error: { code: "42501" } }))).toBe(
      "failed",
    );
    expect(
      await saveImportBatchToCloud(b, "u1", async () => {
        throw new Error("offline");
      }),
    ).toBe("failed");
    let sent: unknown;
    expect(
      await saveImportBatchToCloud(b, "u1", async (row) => {
        sent = row;
        return { error: null };
      }),
    ).toBe("cloud");
    expect(sent).toMatchObject({
      id: "b1",
      user_id: "u1",
      kind: "statement",
      rollback_payload: b.rollback,
    });
  });

  it("isMissingSchemaError only matches the missing-schema codes", () => {
    expect(isMissingSchemaError({ code: "PGRST205" })).toBe(true);
    expect(isMissingSchemaError({ code: "23505" })).toBe(false);
    expect(isMissingSchemaError(null)).toBe(false);
    expect(isMissingSchemaError("PGRST205")).toBe(false);
  });

  it("row mapping round-trips", () => {
    expect(rowToImportBatch(importBatchToRow(b, "u1"))).toEqual(b);
  });
});

describe("history helpers", () => {
  it("merge keeps newest first and lets an undone copy win", () => {
    const older = batch(
      { kind: "statement", createdTransactionIds: [] },
      { id: "old", createdAt: "2026-11-01T00:00:00.000Z" },
    );
    const local = batch(
      { kind: "statement", createdTransactionIds: [] },
      { id: "b1", undoneAt: "2026-12-02T00:00:00.000Z" },
    );
    const remote = batch({ kind: "statement", createdTransactionIds: [] }, { id: "b1" });
    const merged = mergeImportBatches([local, older], [remote]);
    expect(merged.map((m) => m.id)).toEqual(["b1", "old"]);
    expect(merged[0].undoneAt).toBe("2026-12-02T00:00:00.000Z");
  });

  it("describes undo and the batch impact in plain words", () => {
    const tb = batch(
      computeTradebookRollback({ createdTradeIds: ["B", "C"], closedTradesBefore: [trade("A")] }),
      { summary: { added: 2, updated: 0, closed: 1, skipped: 0 } },
    );
    expect(describeUndo(tb)).toBe("Will delete 2 trades and reopen 1 auto-closed trade.");
    expect(summarizeBatch(tb)).toBe("2 added · 1 closed");

    const cas = batch(
      { kind: "ecas", createdSnapshotIds: ["n1", "n2"], restoredSnapshots: [snap("s1", "MF", 1)] },
      { summary: { added: 2, updated: 1, closed: 0, skipped: 0 } },
    );
    expect(describeUndo(cas)).toBe(
      "Will delete 2 snapshots and restore 1 overwritten snapshot to its earlier value.",
    );
    expect(summarizeBatch(cas)).toBe("2 snapshots recorded · 1 updated");
    expect(describeUndo(batch({ kind: "statement", createdTransactionIds: ["a"] }))).toBe(
      "Will delete 1 transaction.",
    );
  });
});
