/**
 * Data access for the Supabase-backed tables.
 *
 * Every function here is defensive: a network failure or an RLS rejection must
 * never take down the UI, because localStorage remains a complete local mirror
 * (see src/lib/store.tsx). Reads return null on failure so callers can fall back
 * to local data; writes resolve to a boolean success flag.
 */

import type { FinStrideClient } from "./client";
import type { DbImportBatchRow } from "./types";
import type {
  AccountMode,
  BlueprintSettings,
  BrokerPartition,
  CustomCategories,
  GrindLogEntry,
  GrindMetricKey,
  GrindState,
  HustleEntry,
  Milestone,
  MonthlyPending,
  PortfolioSnapshot,
  ProjectionSettings,
  Trade,
  Transaction,
} from "@/lib/store";
import {
  grindLogToRow,
  hustleToRow,
  milestoneToRow,
  pendingToRow,
  rowToGrindLog,
  rowToHustle,
  rowToMilestone,
  rowToPending,
  rowToSettings,
  rowToSnapshot,
  rowToTrade,
  rowToTransaction,
  settingsToRow,
  snapshotToRow,
  tradeToRow,
  transactionToRow,
  type SettingsBundle,
} from "./mappers";

/** Everything the store needs for one authenticated user. */
export type RemoteBundle = {
  transactions: Transaction[];
  trades: Trade[];
  portfolioSnapshots: PortfolioSnapshot[];
  grind: GrindState;
  settings: SettingsBundle | null;
  pending: MonthlyPending | null;
  /** Null means the read failed (see fetchAllUserData's SOFT vs HARD note) — callers must NOT treat that as "the user has zero milestones." */
  milestones: Milestone[] | null;
};

function logFailure(op: string, error: unknown): void {
  console.error(`[finstride/db] ${op} failed:`, error);
}

/** True when the bundle holds no user-authored rows at all. */
export function isBundleEmpty(b: RemoteBundle): boolean {
  const grindCount =
    b.grind.metrics.systemDesign.length +
    b.grind.metrics.leetcode.length +
    b.grind.metrics.linkedinOutreach.length +
    b.grind.hustle.length;
  return (
    b.transactions.length === 0 &&
    b.trades.length === 0 &&
    b.portfolioSnapshots.length === 0 &&
    grindCount === 0
  );
}

// ─── Reads ─────────────────────────────────────────────────────────────────
/** Result of fetchAllUserData — see its doc comment for what `authError` means. */
export type FetchAllUserDataResult = {
  /** Null on any failure (network, RLS, unrecoverable auth). */
  bundle: RemoteBundle | null;
  /**
   * True only when `bundle` is null AND the failure was specifically an
   * unresolved 401 (a silent refreshSession() attempt was made and either it
   * failed, or the retried queries 401'd again). Callers should treat this as
   * an expected background condition — a session that quietly expired mid-app,
   * not yet signed in on this tab, etc. — rather than surfacing the same
   * "couldn't reach the cloud" messaging used for genuine connectivity/RLS
   * failures, which would be alarming and misleading for what is really just
   * "please sign in again."
   */
  authError: boolean;
};

async function fetchAllTables(client: FinStrideClient, userId: string, yearMonth: string) {
  return Promise.all([
    client
      .from("cashflow_ledger")
      .select("*")
      .eq("user_id", userId)
      .order("date", { ascending: false }),
    client
      .from("swing_trades")
      .select("*")
      .eq("user_id", userId)
      .order("entry_date", { ascending: false }),
    client
      .from("portfolio_snapshots")
      .select("*")
      .eq("user_id", userId)
      .order("snapshot_date", { ascending: false }),
    client
      .from("grind_logs")
      .select("*")
      .eq("user_id", userId)
      .order("logged_at", { ascending: false }),
    client
      .from("hustle_entries")
      .select("*")
      .eq("user_id", userId)
      .order("date", { ascending: false }),
    client.from("user_settings").select("*").eq("user_id", userId).maybeSingle(),
    client
      .from("pending_obligations")
      .select("*")
      .eq("user_id", userId)
      .eq("year_month", yearMonth)
      .maybeSingle(),
    client
      .from("user_milestones")
      .select("*")
      .eq("user_id", userId)
      .order("target_amount", { ascending: true }),
  ]);
}

type TableResults = Awaited<ReturnType<typeof fetchAllTables>>;

// user_milestones is deliberately NOT in this list — see the "SOFT vs HARD
// table failures" note on fetchAllUserData below.
const HARD_TABLE_NAMES = [
  "cashflow_ledger",
  "swing_trades",
  "portfolio_snapshots",
  "grind_logs",
  "hustle_entries",
  "user_settings",
  "pending_obligations",
] as const;

const TABLE_NAMES = [...HARD_TABLE_NAMES, "user_milestones"] as const;

function isHardTable(name: string): boolean {
  return (HARD_TABLE_NAMES as readonly string[]).includes(name);
}

/** First table (in fetch order) whose response resolved with an error, if any. */
function pickFailure(
  results: TableResults,
): { name: string; error: unknown; status: number } | undefined {
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.error) return { name: TABLE_NAMES[i], error: r.error, status: r.status };
  }
  return undefined;
}

/**
 * Load every table for one user in parallel. Returns a null bundle if ANY
 * table read fails — including a resolved-but-failed PostgREST response, not
 * just a thrown/rejected request.
 *
 * This must NOT degrade a failed read to an empty list. postgrest-js resolves
 * with `{ data: null, error }` on a non-2xx response or even a network
 * failure (it does not reject by default), so a `data ?? []` fallback would
 * make "the request failed" indistinguishable from "the table is genuinely
 * empty" — and the caller (src/lib/store.tsx) treats an empty remote bundle as
 * authoritative, replacing and then persisting local state with it. A single
 * transient error would silently blank the user's entire ledger.
 *
 * A 401 gets one recovery attempt before being treated as a failure: an
 * access token can quietly expire between page load and this fetch firing
 * (e.g. a long-idle tab), and the client-side auto-refresh timer doesn't
 * always win that race. `client.auth.refreshSession()` re-derives a fresh
 * access token from the still-valid refresh token and updates this SAME
 * client's stored session in place, so simply re-running the identical
 * queries afterward picks up the new token automatically — no need to thread
 * a new client/token through by hand.
 *
 * SOFT vs HARD table failures — user_milestones is exempt from the
 * whole-bundle-fails rule above. It ships its own migration
 * (0007_wealth_milestones.sql) independently of the 7 tables that have
 * existed since 0001, so a project where that migration hasn't been applied
 * yet (PGRST205 "table not found") would otherwise fail EVERY read —
 * transactions, trades, settings, all of it — for a reason that has nothing
 * to do with any of them. A failed milestones read degrades to an empty
 * list instead; everything else still loads normally.
 */
export async function fetchAllUserData(
  client: FinStrideClient,
  userId: string,
  yearMonth: string,
): Promise<FetchAllUserDataResult> {
  try {
    let results = await fetchAllTables(client, userId, yearMonth);
    let failed = pickFailure(results);

    if (failed && failed.status === 401) {
      const { error: refreshError } = await client.auth.refreshSession();
      if (!refreshError) {
        results = await fetchAllTables(client, userId, yearMonth);
        failed = pickFailure(results);
      }
      if (failed && isHardTable(failed.name)) {
        logFailure(`fetchAllUserData (${failed.name})`, failed.error);
        // Still failing after a refresh attempt (or refreshSession() itself
        // failed) is an auth problem ONLY if the (possibly retried) failure
        // is itself still a 401 — if a *different* error surfaced after the
        // token issue was resolved, that's a genuine, separate failure and
        // deserves the normal "couldn't reach the cloud" treatment.
        return { bundle: null, authError: failed.status === 401 };
      }
    } else if (failed && isHardTable(failed.name)) {
      logFailure(`fetchAllUserData (${failed.name})`, failed.error);
      return { bundle: null, authError: false };
    }

    const [txRes, trRes, snapRes, grindRes, hustleRes, settingsRes, pendingRes, milestonesRes] = results;

    if (milestonesRes.error) {
      logFailure("fetchAllUserData (user_milestones)", milestonesRes.error);
    }

    const metrics: GrindState["metrics"] = {
      systemDesign: [],
      leetcode: [],
      linkedinOutreach: [],
    };
    for (const row of grindRes.data ?? []) {
      const { metric, entry } = rowToGrindLog(row);
      metrics[metric].push(entry);
    }

    return {
      bundle: {
        transactions: (txRes.data ?? []).map(rowToTransaction),
        trades: (trRes.data ?? []).map(rowToTrade),
        portfolioSnapshots: (snapRes.data ?? []).map(rowToSnapshot),
        grind: { metrics, hustle: (hustleRes.data ?? []).map(rowToHustle) },
        settings: settingsRes.data ? rowToSettings(settingsRes.data) : null,
        pending: pendingRes.data ? rowToPending(pendingRes.data) : null,
        // null (not []) on error, same reasoning as settings/pending above:
        // an unmigrated/unreachable user_milestones must not read as "the
        // user really has zero milestones" and overwrite their local
        // defaults/customizations — see RemoteBundle.milestones.
        milestones: milestonesRes.error ? null : (milestonesRes.data ?? []).map(rowToMilestone),
      },
      authError: false,
    };
  } catch (error) {
    logFailure("fetchAllUserData", error);
    return { bundle: null, authError: false };
  }
}

// ─── Writes: cashflow ──────────────────────────────────────────────────────
export async function upsertTransaction(
  client: FinStrideClient,
  userId: string,
  t: Transaction,
): Promise<boolean> {
  const { error } = await client.from("cashflow_ledger").upsert(transactionToRow(t, userId));
  if (error) logFailure("upsertTransaction", error);
  return !error;
}

/**
 * Batch upsert for CSV statement imports. Chunked so a 2000-row statement
 * doesn't ride on one oversized PostgREST payload; the result is the AND of
 * every chunk, so a single failed chunk keeps the pending-write safety net in
 * src/lib/store.tsx engaged (localStorage still holds every row either way).
 */
const TX_BATCH_CHUNK = 500;

export async function upsertTransactions(
  client: FinStrideClient,
  userId: string,
  txs: Transaction[],
): Promise<boolean> {
  if (txs.length === 0) return true;
  let ok = true;
  for (let i = 0; i < txs.length; i += TX_BATCH_CHUNK) {
    const chunk = txs.slice(i, i + TX_BATCH_CHUNK);
    const { error } = await client
      .from("cashflow_ledger")
      .upsert(chunk.map((t) => transactionToRow(t, userId)));
    if (error) {
      logFailure(`upsertTransactions (rows ${i}–${i + chunk.length - 1})`, error);
      ok = false;
    }
  }
  return ok;
}

export async function deleteTransactionRow(
  client: FinStrideClient,
  userId: string,
  id: string,
): Promise<boolean> {
  const { error } = await client
    .from("cashflow_ledger")
    .delete()
    .eq("id", id)
    .eq("user_id", userId);
  if (error) logFailure("deleteTransaction", error);
  return !error;
}

// ─── Writes: trades ────────────────────────────────────────────────────────
export async function upsertTrade(
  client: FinStrideClient,
  userId: string,
  t: Trade,
): Promise<boolean> {
  const { error } = await client.from("swing_trades").upsert(tradeToRow(t, userId));
  if (error) logFailure("upsertTrade", error);
  return !error;
}

/**
 * Batch upsert for tradebook CSV imports. Chunked so a large tradebook
 * doesn't ride on one oversized PostgREST payload; mirrors upsertTransactions
 * above exactly — same chunk size, same AND-of-chunk-results semantics.
 */
export async function upsertTrades(
  client: FinStrideClient,
  userId: string,
  trades: Trade[],
): Promise<boolean> {
  if (trades.length === 0) return true;
  let ok = true;
  for (let i = 0; i < trades.length; i += TX_BATCH_CHUNK) {
    const chunk = trades.slice(i, i + TX_BATCH_CHUNK);
    const { error } = await client.from("swing_trades").upsert(chunk.map((t) => tradeToRow(t, userId)));
    if (error) {
      logFailure(`upsertTrades (rows ${i}–${i + chunk.length - 1})`, error);
      ok = false;
    }
  }
  return ok;
}

export async function deleteTradeRow(
  client: FinStrideClient,
  userId: string,
  id: string,
): Promise<boolean> {
  const { error } = await client.from("swing_trades").delete().eq("id", id).eq("user_id", userId);
  if (error) logFailure("deleteTrade", error);
  return !error;
}

// ─── Writes: snapshots ─────────────────────────────────────────────────────
export async function upsertSnapshots(
  client: FinStrideClient,
  userId: string,
  rows: PortfolioSnapshot[],
): Promise<boolean> {
  if (rows.length === 0) return true;
  // Conflict target matches the table's UNIQUE(user_id, snapshot_date, broker_partition):
  // re-recording the same partition at the same instant updates in place.
  const { error } = await client.from("portfolio_snapshots").upsert(
    rows.map((s) => snapshotToRow(s, userId)),
    {
      onConflict: "user_id,snapshot_date,broker_partition",
    },
  );
  if (error) logFailure("upsertSnapshots", error);
  return !error;
}

export async function deleteSnapshotRow(
  client: FinStrideClient,
  userId: string,
  id: string,
): Promise<boolean> {
  const { error } = await client
    .from("portfolio_snapshots")
    .delete()
    .eq("id", id)
    .eq("user_id", userId);
  if (error) logFailure("deleteSnapshot", error);
  return !error;
}

/** Deletes EVERY portfolio_snapshots row for this user — the remote half of "Clear All History". */
export async function deleteAllSnapshotRows(
  client: FinStrideClient,
  userId: string,
): Promise<boolean> {
  const { error } = await client.from("portfolio_snapshots").delete().eq("user_id", userId);
  if (error) logFailure("deleteAllSnapshots", error);
  return !error;
}

// ─── Writes: grind + hustle ────────────────────────────────────────────────
export async function upsertGrindLog(
  client: FinStrideClient,
  userId: string,
  metric: GrindMetricKey,
  entry: GrindLogEntry,
): Promise<boolean> {
  const { error } = await client.from("grind_logs").upsert(grindLogToRow(entry, metric, userId));
  if (error) logFailure("upsertGrindLog", error);
  return !error;
}

export async function deleteGrindLogRow(
  client: FinStrideClient,
  userId: string,
  id: string,
): Promise<boolean> {
  const { error } = await client.from("grind_logs").delete().eq("id", id).eq("user_id", userId);
  if (error) logFailure("deleteGrindLog", error);
  return !error;
}

export async function upsertHustleEntry(
  client: FinStrideClient,
  userId: string,
  e: HustleEntry,
): Promise<boolean> {
  const { error } = await client.from("hustle_entries").upsert(hustleToRow(e, userId));
  if (error) logFailure("upsertHustleEntry", error);
  return !error;
}

export async function deleteHustleEntryRow(
  client: FinStrideClient,
  userId: string,
  id: string,
): Promise<boolean> {
  const { error } = await client.from("hustle_entries").delete().eq("id", id).eq("user_id", userId);
  if (error) logFailure("deleteHustleEntry", error);
  return !error;
}

// ─── Writes: settings + obligations ────────────────────────────────────────
export async function upsertSettings(
  client: FinStrideClient,
  userId: string,
  bundle: {
    blueprint: BlueprintSettings;
    showPersonalQuotes: boolean;
    enableFnoTracking: boolean;
    customAccountModes: AccountMode[];
    customBrokerPartitions: BrokerPartition[];
    customIncomeCategories: string[];
    customExpenseCategories: string[];
    hiddenDefaultCategories: CustomCategories;
    hiddenDefaultAccountIds: string[];
    hiddenDefaultPartitionIds: string[];
    projectionSettings: ProjectionSettings;
    hasCompletedTour: boolean;
  },
): Promise<boolean> {
  const { error } = await client
    .from("user_settings")
    .upsert(settingsToRow(bundle, userId), { onConflict: "user_id" });
  if (error) logFailure("upsertSettings", error);
  return !error;
}

export async function upsertPendingObligations(
  client: FinStrideClient,
  userId: string,
  yearMonth: string,
  pending: MonthlyPending,
): Promise<boolean> {
  const { error } = await client
    .from("pending_obligations")
    .upsert(pendingToRow(pending, yearMonth, userId), { onConflict: "user_id,year_month" });
  if (error) logFailure("upsertPendingObligations", error);
  return !error;
}

// ─── Writes: batch deletes (import undo) ───────────────────────────────────
// One request per table instead of N single-row deletes — an undone
// statement import can remove hundreds of ledger rows at once.
export async function deleteTransactionRows(
  client: FinStrideClient,
  userId: string,
  ids: string[],
): Promise<boolean> {
  if (ids.length === 0) return true;
  const { error } = await client.from("cashflow_ledger").delete().in("id", ids).eq("user_id", userId);
  if (error) logFailure("deleteTransactionRows", error);
  return !error;
}

export async function deleteTradeRows(
  client: FinStrideClient,
  userId: string,
  ids: string[],
): Promise<boolean> {
  if (ids.length === 0) return true;
  const { error } = await client.from("swing_trades").delete().in("id", ids).eq("user_id", userId);
  if (error) logFailure("deleteTradeRows", error);
  return !error;
}

export async function deleteSnapshotRows(
  client: FinStrideClient,
  userId: string,
  ids: string[],
): Promise<boolean> {
  if (ids.length === 0) return true;
  const { error } = await client.from("portfolio_snapshots").delete().in("id", ids).eq("user_id", userId);
  if (error) logFailure("deleteSnapshotRows", error);
  return !error;
}

// ─── Import history (0009_import_batches — may not be applied yet) ─────────
/**
 * Raw upsert — returns the error instead of logging it, so the caller
 * (saveImportBatchToCloud) can tell "table missing" (expected before
 * migration 0009) from a real failure.
 */
export async function upsertImportBatchRow(
  client: FinStrideClient,
  row: DbImportBatchRow,
): Promise<{ error: unknown }> {
  const { error } = await client.from("import_batches").upsert(row);
  return { error };
}

/** The user's recent import batches, or the error (a missing table is expected before 0009). */
export async function fetchImportBatchRows(
  client: FinStrideClient,
  userId: string,
  limit: number,
): Promise<{ rows: DbImportBatchRow[] | null; error: unknown }> {
  const { data, error } = await client
    .from("import_batches")
    .select("*")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(limit);
  return { rows: error ? null : ((data ?? []) as DbImportBatchRow[]), error };
}

// ─── Writes: milestones ────────────────────────────────────────────────────
export async function upsertMilestone(
  client: FinStrideClient,
  userId: string,
  m: Milestone,
): Promise<boolean> {
  const { error } = await client.from("user_milestones").upsert(milestoneToRow(m, userId));
  if (error) logFailure("upsertMilestone", error);
  return !error;
}

export async function deleteMilestoneRow(
  client: FinStrideClient,
  userId: string,
  id: string,
): Promise<boolean> {
  const { error } = await client.from("user_milestones").delete().eq("id", id).eq("user_id", userId);
  if (error) logFailure("deleteMilestone", error);
  return !error;
}
