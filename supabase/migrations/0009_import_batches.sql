-- ============================================================================
-- FinStride — 0009_import_batches.sql
-- ============================================================================
--
-- WHAT THIS MIGRATION DOES
-- ------------------------
-- Adds public.import_batches (v3.6.0) — one row per committed file import
-- (broker tradebook, bank/card statement, CDSL/NSDL eCAS, CAMS/KFintech MF
-- CAS), backing the ImportHub "History & Undo" tab and its one-click undo.
--
-- WHY THE ROLLBACK PAYLOAD IS SELF-CONTAINED
-- ------------------------------------------
-- rollback_payload carries everything undo needs: the ids a batch created
-- plus exact pre-import copies of every row it changed (trades it
-- auto-closed, portfolio snapshots it overwrote) — see
-- src/lib/importers/importHistory.ts. So this migration deliberately does NOT
-- add an import_batch_id column to swing_trades / cashflow_ledger /
-- portfolio_snapshots: the app never sends one, and those tables keep
-- working unchanged whether or not this file has been applied.
--
-- BEFORE THIS IS APPLIED
-- ----------------------
-- Imports never block on it. When import_batches is missing (PostgREST
-- PGRST205 / Postgres 42P01), history and undo keep working from
-- localStorage and the History tab shows a "local history only" note.
--
-- Safe to re-run: CREATE TABLE / INDEX IF NOT EXISTS, DROP POLICY IF EXISTS
-- before each CREATE POLICY.
-- ============================================================================

-- ─── import_batches ─────────────────────────────────────────────────────────
create table if not exists public.import_batches (
  id                uuid        primary key default gen_random_uuid(),
  user_id           uuid        not null references auth.users (id) on delete cascade,
  kind              text        not null,
  file_name         text        not null,
  sheet_name        text,
  source_label      text        not null,
  summary           jsonb       not null default '{}'::jsonb,
  rollback_payload  jsonb       not null default '{}'::jsonb,
  created_at        timestamptz not null default now(),
  undone_at         timestamptz,

  constraint import_batches_kind_check
    check (kind in ('tradebook', 'statement', 'ecas', 'cams_cas'))
);

comment on table public.import_batches is
  'One row per committed file import (ImportHub History & Undo, v3.6.0). rollback_payload is self-contained — see the migration doc comment — so the data tables need no import_batch_id column.';
comment on column public.import_batches.kind is
  'tradebook | statement | ecas | cams_cas — which importer committed the batch.';
comment on column public.import_batches.summary is
  'Counts shown in the history list: {added, updated, closed, skipped}.';
comment on column public.import_batches.rollback_payload is
  'statement: {createdTransactionIds}. tradebook: {createdTradeIds, restoredTrades (exact pre-close copies)}. ecas / cams_cas: {createdSnapshotIds, restoredSnapshots (exact pre-overwrite copies)}. Shape: ImportRollbackPayload in src/lib/importers/importHistory.ts.';
comment on column public.import_batches.undone_at is
  'NULL while the batch is active; set when the user undoes it (undo is rejected once set).';

create index if not exists import_batches_user_id_created_at_idx
  on public.import_batches (user_id, created_at desc);

alter table public.import_batches enable row level security;

drop policy if exists import_batches_select_own on public.import_batches;
create policy import_batches_select_own
  on public.import_batches
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists import_batches_insert_own on public.import_batches;
create policy import_batches_insert_own
  on public.import_batches
  for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists import_batches_update_own on public.import_batches;
create policy import_batches_update_own
  on public.import_batches
  for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists import_batches_delete_own on public.import_batches;
create policy import_batches_delete_own
  on public.import_batches
  for delete
  to authenticated
  using ((select auth.uid()) = user_id);
