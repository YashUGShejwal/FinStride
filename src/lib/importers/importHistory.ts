/**
 * Import history & one-click undo — the pure half. No store, no Supabase:
 * the store (src/lib/store.tsx) feeds state in and applies what comes back,
 * so every rollback rule here is deterministic and unit-tested.
 *
 * Each committed import records an ImportBatch whose rollback payload is
 * SELF-CONTAINED: the ids it created plus exact pre-import copies of every
 * row it changed. Undo never needs an import_batch_id column on the data
 * tables, so it works the same before and after migration 0009 is applied —
 * and the existing tables are never asked for a column they may not have.
 */

import type { PortfolioSnapshot, Trade, Transaction } from "../store";

// ─── Types ───────────────────────────────────────────────────────────────────
export type ImportBatchKind = "tradebook" | "statement" | "ecas" | "cams_cas";

export const IMPORT_BATCH_KIND_LABEL: Record<ImportBatchKind, string> = {
  tradebook: "Tradebook",
  statement: "Bank Statement",
  ecas: "eCAS",
  cams_cas: "CAMS/KFintech CAS",
};

/** An open trade exactly as it was before an import auto-closed it — every field, so undo reopens it losslessly. */
export type TradeSnapshot = Trade;
/** A portfolio snapshot exactly as it was before an import overwrote its (date, partition) slot. */
export type PortfolioSnapshotRecord = PortfolioSnapshot;

export type ImportRollbackPayload =
  | { kind: "statement"; createdTransactionIds: string[] }
  | { kind: "tradebook"; createdTradeIds: string[]; restoredTrades: TradeSnapshot[] }
  | {
      kind: "ecas" | "cams_cas";
      createdSnapshotIds: string[];
      restoredSnapshots: PortfolioSnapshotRecord[];
    };

export type ImportBatchSummary = {
  added: number;
  updated: number;
  closed: number;
  skipped: number;
};

export type ImportBatch = {
  id: string;
  kind: ImportBatchKind;
  fileName: string;
  /** .xlsx sheet the rows came from, else null. */
  sheetName: string | null;
  /** Human context, e.g. "HDFC Bank" or "Primary Broker". */
  sourceLabel: string;
  summary: ImportBatchSummary;
  rollback: ImportRollbackPayload;
  /** ISO timestamp. */
  createdAt: string;
  /** ISO timestamp once undone, else null. */
  undoneAt: string | null;
};

export type ImportBatchInput = Omit<ImportBatch, "id" | "createdAt" | "undoneAt">;

// ─── Rollback builders ───────────────────────────────────────────────────────
const unique = (ids: readonly string[]) => [...new Set(ids)];
/** Detached copy, so later edits to live state can never mutate a recorded snapshot. */
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * Tradebook rollback: the trades this batch created (new open longs and
 * round trips) plus a pre-close copy of every pre-existing open trade it
 * auto-closed. `closedTradesBefore` must be captured BEFORE closeTrade runs.
 */
export function computeTradebookRollback(input: {
  createdTradeIds: readonly string[];
  closedTradesBefore: readonly Trade[];
}): Extract<ImportRollbackPayload, { kind: "tradebook" }> {
  const seen = new Set<string>();
  const restoredTrades = input.closedTradesBefore
    .filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)))
    .map(clone);
  return { kind: "tradebook", createdTradeIds: unique(input.createdTradeIds), restoredTrades };
}

/**
 * Snapshot rollback from the snapshot list BEFORE the batch and the rows it
 * WROTE: a written id that didn't exist before is brand new (delete on undo);
 * one that did was an overwrite of a (date, partition) slot (restore the
 * prior record on undo).
 */
export function computeSnapshotRollback(input: {
  kind: "ecas" | "cams_cas";
  before: readonly PortfolioSnapshot[];
  written: readonly PortfolioSnapshot[];
}): Extract<ImportRollbackPayload, { kind: "ecas" | "cams_cas" }> {
  const beforeById = new Map(input.before.map((s) => [s.id, s]));
  const createdSnapshotIds: string[] = [];
  const restoredSnapshots: PortfolioSnapshot[] = [];
  for (const w of input.written) {
    const prior = beforeById.get(w.id);
    if (prior) restoredSnapshots.push(clone(prior));
    else createdSnapshotIds.push(w.id);
  }
  return { kind: input.kind, createdSnapshotIds: unique(createdSnapshotIds), restoredSnapshots };
}

// ─── Undo ────────────────────────────────────────────────────────────────────
export type UndoableState = {
  transactions: Transaction[];
  trades: Trade[];
  portfolioSnapshots: PortfolioSnapshot[];
};

export type UndoReport = {
  /** Rows this batch created that were deleted. */
  removed: number;
  /** Rows this batch changed that were put back exactly as they were. */
  restored: number;
  /** Rows the batch touched that no longer exist (the user deleted them since) — skipped. */
  missing: number;
};

/** What changed, for the store's remote sync. */
export type UndoChanges = {
  removedTransactionIds: string[];
  removedTradeIds: string[];
  restoredTrades: Trade[];
  removedSnapshotIds: string[];
  restoredSnapshots: PortfolioSnapshot[];
};

export type UndoOutcome =
  | { ok: true; state: UndoableState; report: UndoReport; changes: UndoChanges }
  | { ok: false; reason: string };

const EMPTY_CHANGES: UndoChanges = {
  removedTransactionIds: [],
  removedTradeIds: [],
  restoredTrades: [],
  removedSnapshotIds: [],
  restoredSnapshots: [],
};

/**
 * Apply a batch's rollback to state. Idempotent and safe: an already-undone
 * batch is rejected; ids that no longer exist are skipped and counted as
 * missing instead of throwing; untouched rows are returned unchanged. A
 * restored row the user deleted since is NOT resurrected — undoing the
 * import must not bring back something they removed on purpose.
 */
export function applyBatchUndoToState(state: UndoableState, batch: ImportBatch): UndoOutcome {
  if (batch.undoneAt) return { ok: false, reason: "This import was already undone." };
  const rb = batch.rollback;

  if (rb.kind === "statement") {
    const ids = new Set(rb.createdTransactionIds);
    const present = state.transactions.filter((t) => ids.has(t.id)).map((t) => t.id);
    return {
      ok: true,
      state: { ...state, transactions: state.transactions.filter((t) => !ids.has(t.id)) },
      report: { removed: present.length, restored: 0, missing: ids.size - present.length },
      changes: { ...EMPTY_CHANGES, removedTransactionIds: present },
    };
  }

  if (rb.kind === "tradebook") {
    const createdIds = new Set(rb.createdTradeIds);
    const restoreById = new Map(rb.restoredTrades.map((t) => [t.id, t]));
    const currentIds = new Set(state.trades.map((t) => t.id));
    const removedTradeIds = rb.createdTradeIds.filter((id) => currentIds.has(id));
    const restoredTrades = rb.restoredTrades.filter((t) => currentIds.has(t.id)).map(clone);
    const trades = state.trades
      .filter((t) => !createdIds.has(t.id))
      .map((t) => (restoreById.has(t.id) ? clone(restoreById.get(t.id)!) : t));
    return {
      ok: true,
      state: { ...state, trades },
      report: {
        removed: removedTradeIds.length,
        restored: restoredTrades.length,
        missing:
          createdIds.size - removedTradeIds.length + (restoreById.size - restoredTrades.length),
      },
      changes: { ...EMPTY_CHANGES, removedTradeIds, restoredTrades },
    };
  }

  const createdIds = new Set(rb.createdSnapshotIds);
  const restoreById = new Map(rb.restoredSnapshots.map((s) => [s.id, s]));
  const currentIds = new Set(state.portfolioSnapshots.map((s) => s.id));
  const removedSnapshotIds = rb.createdSnapshotIds.filter((id) => currentIds.has(id));
  const restoredSnapshots = rb.restoredSnapshots.filter((s) => currentIds.has(s.id)).map(clone);
  const portfolioSnapshots = state.portfolioSnapshots
    .filter((s) => !createdIds.has(s.id))
    .map((s) => (restoreById.has(s.id) ? clone(restoreById.get(s.id)!) : s));
  return {
    ok: true,
    state: { ...state, portfolioSnapshots },
    report: {
      removed: removedSnapshotIds.length,
      restored: restoredSnapshots.length,
      missing:
        createdIds.size - removedSnapshotIds.length + (restoreById.size - restoredSnapshots.length),
    },
    changes: { ...EMPTY_CHANGES, removedSnapshotIds, restoredSnapshots },
  };
}

/** e.g. "Will delete 12 trades and reopen 3 auto-closed trades." */
export function describeUndo(batch: ImportBatch): string {
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const rb = batch.rollback;
  if (rb.kind === "statement") {
    return `Will delete ${plural(rb.createdTransactionIds.length, "transaction")}.`;
  }
  if (rb.kind === "tradebook") {
    const parts: string[] = [];
    if (rb.createdTradeIds.length)
      parts.push(`delete ${plural(rb.createdTradeIds.length, "trade")}`);
    if (rb.restoredTrades.length)
      parts.push(`reopen ${plural(rb.restoredTrades.length, "auto-closed trade")}`);
    return parts.length ? `Will ${parts.join(" and ")}.` : "Nothing left to revert.";
  }
  const parts: string[] = [];
  if (rb.createdSnapshotIds.length)
    parts.push(`delete ${plural(rb.createdSnapshotIds.length, "snapshot")}`);
  const n = rb.restoredSnapshots.length;
  if (n) {
    parts.push(
      n === 1
        ? "restore 1 overwritten snapshot to its earlier value"
        : `restore ${n} overwritten snapshots to their earlier values`,
    );
  }
  return parts.length ? `Will ${parts.join(" and ")}.` : "Nothing left to revert.";
}

/** e.g. "12 added · 3 closed" / "2 snapshots recorded · 1 updated". */
export function summarizeBatch(batch: ImportBatch): string {
  const { added, updated, closed, skipped } = batch.summary;
  const isSnapshot = batch.kind === "ecas" || batch.kind === "cams_cas";
  const parts: string[] = [];
  if (added)
    parts.push(
      isSnapshot ? `${added} snapshot${added !== 1 ? "s" : ""} recorded` : `${added} added`,
    );
  if (updated) parts.push(`${updated} updated`);
  if (closed) parts.push(`${closed} closed`);
  if (skipped) parts.push(`${skipped} skipped`);
  return parts.join(" · ") || "No changes";
}

// ─── Persistence: row mapping + cloud fallback ───────────────────────────────
/** Mirrors public.import_batches — supabase/migrations/0009_import_batches.sql. */
export type ImportBatchRow = {
  id: string;
  user_id: string;
  kind: ImportBatchKind;
  file_name: string;
  sheet_name: string | null;
  source_label: string;
  summary: ImportBatchSummary;
  rollback_payload: ImportRollbackPayload;
  created_at: string;
  undone_at: string | null;
};

export function importBatchToRow(b: ImportBatch, userId: string): ImportBatchRow {
  return {
    id: b.id,
    user_id: userId,
    kind: b.kind,
    file_name: b.fileName,
    sheet_name: b.sheetName,
    source_label: b.sourceLabel,
    summary: b.summary,
    rollback_payload: b.rollback,
    created_at: b.createdAt,
    undone_at: b.undoneAt,
  };
}

export function rowToImportBatch(r: ImportBatchRow): ImportBatch {
  return {
    id: r.id,
    kind: r.kind,
    fileName: r.file_name,
    sheetName: r.sheet_name,
    sourceLabel: r.source_label,
    summary: {
      added: Number(r.summary?.added) || 0,
      updated: Number(r.summary?.updated) || 0,
      closed: Number(r.summary?.closed) || 0,
      skipped: Number(r.summary?.skipped) || 0,
    },
    rollback: r.rollback_payload,
    createdAt: r.created_at,
    undoneAt: r.undone_at,
  };
}

/**
 * PostgREST / Postgres codes meaning "that table or column doesn't exist" —
 * migration 0009 hasn't been run in this Supabase project yet.
 */
const MISSING_SCHEMA_CODES = new Set(["PGRST204", "PGRST205", "42P01", "42703"]);

export function isMissingSchemaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? String((error as { code: unknown }).code) : "";
  return MISSING_SCHEMA_CODES.has(code);
}

export type CloudSaveResult = "cloud" | "local-only" | "failed";

/**
 * Write a batch to the cloud without ever blocking or failing the import:
 * "cloud" on success, "local-only" when import_batches doesn't exist yet
 * (migration 0009 not applied — history stays in localStorage), "failed" for
 * anything else (offline, RLS…). `upsert` is injected so this stays pure.
 */
export async function saveImportBatchToCloud(
  batch: ImportBatch,
  userId: string,
  upsert: (row: ImportBatchRow) => PromiseLike<{ error: unknown }>,
): Promise<CloudSaveResult> {
  try {
    const { error } = await upsert(importBatchToRow(batch, userId));
    if (!error) return "cloud";
    return isMissingSchemaError(error) ? "local-only" : "failed";
  } catch (error) {
    return isMissingSchemaError(error) ? "local-only" : "failed";
  }
}

/**
 * Union of local and cloud history by id, newest first. When both sides have
 * a batch, the undone copy wins (an undo on another device must show here),
 * else the cloud copy.
 */
export function mergeImportBatches(
  local: readonly ImportBatch[],
  remote: readonly ImportBatch[],
): ImportBatch[] {
  const byId = new Map<string, ImportBatch>();
  for (const b of local) byId.set(b.id, b);
  for (const r of remote) {
    const l = byId.get(r.id);
    byId.set(r.id, l && l.undoneAt && !r.undoneAt ? l : r);
  }
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Local history cap — oldest batches beyond this are dropped from localStorage. */
export const MAX_LOCAL_IMPORT_BATCHES = 50;

export function normalizeImportBatches(raw: unknown): ImportBatch[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (b): b is ImportBatch =>
        !!b &&
        typeof b === "object" &&
        typeof (b as ImportBatch).id === "string" &&
        typeof (b as ImportBatch).kind === "string" &&
        !!(b as ImportBatch).rollback,
    )
    .slice(0, MAX_LOCAL_IMPORT_BATCHES);
}
