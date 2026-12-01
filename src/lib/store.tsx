import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useAuth } from "@/lib/auth";
import { getDemoSnapshot } from "@/lib/demoData";
import { isRunningStandalone, type BeforeInstallPromptEvent } from "@/lib/platform";
import { LOCAL_SETTING_KEYS } from "@/lib/localSettings";
import {
  hasUnsyncedWrites,
  PENDING_WRITES_KEY,
  recoverInterruptedWrites,
  trackedWrite,
  UNSYNCED_WRITE_KEY,
} from "@/lib/pendingWrites";
import {
  applyBatchUndoToState,
  MAX_LOCAL_IMPORT_BATCHES,
  mergeImportBatches,
  normalizeImportBatches,
  rowToImportBatch,
  saveImportBatchToCloud,
  isMissingSchemaError,
  type ImportBatch,
  type ImportBatchInput,
  type UndoReport,
} from "@/lib/importers/importHistory";
import {
  deleteAllSnapshotRows,
  deleteGrindLogRow,
  deleteHustleEntryRow,
  deleteMilestoneRow,
  deleteSnapshotRow,
  deleteSnapshotRows,
  deleteTradeRow,
  deleteTradeRows,
  deleteTransactionRow,
  deleteTransactionRows,
  fetchAllUserData,
  fetchImportBatchRows,
  upsertImportBatchRow,
  getSupabaseBrowserClient,
  hasMigrated,
  isBundleEmpty,
  isSupabaseConfigured,
  markMigrated,
  migrateLocalDataToSupabase,
  upsertGrindLog as dbUpsertGrindLog,
  upsertHustleEntry as dbUpsertHustleEntry,
  upsertMilestone as dbUpsertMilestone,
  upsertPendingObligations,
  upsertSettings as dbUpsertSettings,
  upsertSnapshots as dbUpsertSnapshots,
  upsertTrade as dbUpsertTrade,
  upsertTrades as dbUpsertTrades,
  upsertTransaction as dbUpsertTransaction,
  upsertTransactions as dbUpsertTransactions,
  type FinStrideClient,
} from "@/lib/db";

// ─── Account modes (Cashflow ledger) ────────────────────────────────────────
// Extensible: DEFAULT_ACCOUNT_MODES are always available, and — like every
// other list in this file — fully editable and deletable, not just
// supplementable. Existing transactions keep working regardless of what's
// configured later: Transaction.account stores a PaymentMode (a plain id
// string referencing AccountMode.id), so renaming/removing an AccountMode
// never breaks a historical row — it just falls back to rendering the raw id
// if nothing in the current list matches it anymore.
export type AccountType = "bank" | "credit_card" | "upi" | "cash" | "wallet";

/**
 * Suggested channel labels offered in the pickers. `channelLabel` itself is a
 * free string, not this union — a user's channel ("AutoPay", "IMPS", a card
 * network) shouldn't be rejected just because it isn't one of the four we
 * happen to suggest.
 */
export type PaymentChannel = "UPI" | "Card" | "NetBanking" | "Cash";
export const PAYMENT_CHANNEL_SUGGESTIONS: readonly PaymentChannel[] = [
  "UPI",
  "Card",
  "NetBanking",
  "Cash",
];

/**
 * A place money moves through. Relational: a credit card or UPI handle points
 * at the bank account that actually funds it via `linkedBankId`, so the ledger
 * can render "Amazon Pay (ICICI Credit Card)" instead of a bare "Amazon Pay"
 * that tells you nothing about which account it settles against.
 *
 * `linkedBankId` is only meaningful for credit_card / upi (and is ignored for
 * the rest). It's a soft reference by design — see deleteAccountMode, which
 * clears dangling links, and formatAccountLabel, which degrades to the plain
 * name if the target is missing.
 */
export type AccountMode = {
  id: string;
  name: string;
  type: AccountType;
  /** Bank AccountMode.id that funds this card / UPI handle. */
  linkedBankId?: string;
  /** Free-form channel shown in the label, e.g. "UPI", "Card", "NetBanking". */
  channelLabel?: string;
};

/** Id reference into AccountMode[] — what Transaction.account actually stores. */
export type PaymentMode = string;

export const DEFAULT_ACCOUNT_MODES: readonly AccountMode[] = [
  { id: "Bank Account", name: "Bank Account", type: "bank" },
  { id: "Credit Card", name: "Credit Card", type: "credit_card" },
  { id: "UPI", name: "UPI", type: "upi" },
  { id: "Cash", name: "Cash", type: "cash" },
] as const;

/** Channel shown when an account doesn't set its own `channelLabel`. */
const CHANNEL_BY_TYPE: Record<AccountType, string | undefined> = {
  bank: undefined, // a bank IS the account — "HDFC Bank (NetBanking)" adds nothing
  credit_card: "Credit Card",
  upi: "UPI",
  cash: undefined,
  wallet: "Wallet",
};

/**
 * "ICICI Bank" -> "ICICI". Used only inside a parenthetical qualifier, where
 * the account type already says "Credit Card"/"UPI" — so repeating the word
 * "Bank" ("Amazon Pay (ICICI Bank Credit Card)") is pure noise.
 */
function bankShortName(name: string): string {
  return name.replace(/\s+bank$/i, "").trim() || name;
}

/**
 * Ledger-facing label for an account, showing its funding relationship:
 *   bank         -> "HDFC Bank"
 *   credit card  -> "Amazon Pay (ICICI Credit Card)"
 *   UPI handle   -> "GPay (HDFC UPI)"
 *
 * `all` is needed to resolve `linkedBankId`; pass the full merged list. An
 * unlinked account falls back to its own channel ("Amazon Pay (Credit Card)"),
 * and an account whose channel would just restate its name renders bare, so
 * the built-in "UPI"/"Credit Card" defaults never read as "UPI (UPI)".
 */
export function formatAccountLabel(a: AccountMode, all: readonly AccountMode[] = []): string {
  const channel = a.channelLabel?.trim() || CHANNEL_BY_TYPE[a.type];
  // A link only means "this is funded by that bank" when BOTH sides agree:
  // this account is one of the two fundable types, and the target really is a
  // bank. Anything else (a stale link left by a type change, a hand-edited
  // import, a card pointing at another card) is not a funding relationship,
  // so it degrades to the plain channel rather than asserting something false.
  const bank =
    isLinkableType(a.type) && a.linkedBankId
      ? all.find((x) => x.id === a.linkedBankId && x.type === "bank")
      : undefined;
  const qualifier = [bank ? bankShortName(bank.name) : null, channel]
    .filter((part): part is string => !!part && part !== a.name)
    .join(" ");
  return qualifier ? `${a.name} (${qualifier})` : a.name;
}

/** Only credit cards and UPI handles are funded by a bank — see AccountMode.linkedBankId. */
export function isLinkableType(t: AccountType): boolean {
  return t === "credit_card" || t === "upi";
}

/**
 * First id not already taken. `base` is normally just the trimmed name — but
 * `id` (not the display name) is what Transaction.account actually stores, so
 * it's the one thing that MUST stay unique. Two accounts are allowed to share
 * a display name when they're linked to different banks ("GPay" via HDFC and
 * "GPay" via ICICI are two real, distinct accounts), which is exactly the case
 * this exists for — `base` is bank-qualified by the caller before reaching
 * here whenever that's the situation, so the counter fallback below only ever
 * fires in the vanishingly unlikely event even a qualified id collides.
 */
function uniqueAccountId(base: string, existing: readonly AccountMode[]): string {
  if (!existing.some((a) => a.id === base)) return base;
  let n = 2;
  while (existing.some((a) => a.id === `${base} (${n})`)) n++;
  return `${base} (${n})`;
}

// ─── Broker/investment partitions (Swing logger, Cashflow, Analytics) ──────
// Extensible and fully editable/deletable, same as account modes above. One
// canonical list backs both the swing-trade partition selector AND the
// portfolio-snapshot partition selector — previously these were two separate
// lists (investmentApps / portfolioPartitions) that could silently drift out
// of sync (a partition addable to trades but not snapshots, or vice versa);
// merging them removes that class of bug entirely.
export type PartitionCategory = "equity_swing" | "long_term_etf" | "mutual_funds" | "crypto" | "liquid";

/**
 * WHY the partition owns money — the axis users actually organise by ("my
 * long-term money", "my swing money"), independent of which app holds it or
 * what instrument it's in. Several partitions can share one purpose, which is
 * the whole point: "Long-Term (Zerodha)" and "Long-Term (Groww)" are one
 * strategy split across two brokers, and the Settings/Onboarding UIs group by
 * this field so they read that way.
 *
 * Distinct from `category` (WHAT the instrument is, which drives allocation
 * analytics) — a long_term purpose can hold long_term_etf or mutual_funds.
 */
export type PartitionPurpose = "long_term" | "swing" | "international" | "crypto" | "liquid" | "custom";

export type BrokerPartition = {
  id: string;
  name: string;
  purpose: PartitionPurpose;
  brokerApp?: string;
  category: PartitionCategory;
  description?: string;
};

/** Id reference into BrokerPartition[] — what Trade.partition and PortfolioSnapshot.brokerPartition store. */
export type PartitionId = string;

/**
 * Purpose inferred from category, for legacy rows saved before `purpose`
 * existed. Deliberately lossy in one direction only (many categories map onto
 * long_term), which is fine — it's a starting classification the user can
 * correct in Settings, never a value that overwrites an explicit choice.
 */
const PURPOSE_BY_CATEGORY: Record<PartitionCategory, PartitionPurpose> = {
  equity_swing: "swing",
  long_term_etf: "long_term",
  mutual_funds: "long_term",
  crypto: "crypto",
  liquid: "liquid",
};

/** Instrument type a purpose usually implies — the starting `category` when only a purpose is picked. */
export const CATEGORY_BY_PURPOSE: Record<PartitionPurpose, PartitionCategory> = {
  long_term: "long_term_etf",
  swing: "equity_swing",
  international: "equity_swing",
  crypto: "crypto",
  liquid: "liquid",
  custom: "equity_swing",
};

export const DEFAULT_BROKER_PARTITIONS: readonly BrokerPartition[] = [
  {
    id: "Long-Term Portfolio",
    name: "Long-Term Portfolio",
    purpose: "long_term",
    category: "long_term_etf",
    description: "Long-hold equity vault (delivery)",
  },
  {
    id: "Primary Broker",
    name: "Primary Broker",
    purpose: "swing",
    category: "equity_swing",
    description: "Active swing book — equity only",
  },
  {
    id: "International Broker",
    name: "International Broker",
    purpose: "international",
    category: "equity_swing",
    description: "International equities partition",
  },
  {
    id: "Crypto Wallet",
    name: "Crypto Wallet",
    purpose: "crypto",
    category: "crypto",
    description: "Crypto holdings",
  },
  {
    id: "Mutual Funds",
    name: "Mutual Funds",
    purpose: "long_term",
    category: "mutual_funds",
    description: "Mutual fund SIPs",
  },
  {
    id: "Cash",
    name: "Cash",
    // "liquid" (not "custom") since the purpose gained a first-class liquid
    // member — this is what routes the built-in Cash bucket into the
    // "Bank / Liquid" side of the unified snapshot-target split below.
    purpose: "liquid",
    category: "liquid",
    description: "Physical cash & liquid reserves",
  },
] as const;

// NOTE: there is deliberately no formatPartitionLabel() counterpart to
// formatAccountLabel(). Settings renders a partition's name and brokerApp as
// separately-styled elements, and every other surface wants the bare name, so
// a combined-string helper had no caller — it was dead the moment it was
// written. partitionLabel(id) in the store covers the id -> name lookup.

// ─── Unified snapshot targets ───────────────────────────────────────────────
/**
 * One row in the "what can a portfolio snapshot be recorded against?" list:
 * every broker partition PLUS every bank/cash account mode. Both kinds store
 * their id in PortfolioSnapshot.brokerPartition — the DB column is a plain
 * text id, so bank accounts participate with no schema change.
 */
export type SnapshotTarget = {
  id: string;
  name: string;
  /** Investment rows chart as market capital; liquid rows (liquid partitions + bank/cash accounts) are the "Bank / Liquid" layer. */
  group: "investment" | "liquid";
  category: PartitionCategory;
  /** A partition's brokerApp. Unset for bank/cash accounts — the account IS the bank. */
  brokerOrBankName?: string;
};

/**
 * Merge broker partitions and bank/cash account modes into one snapshot-target
 * list. Partitions come first (they are the established snapshot ids), then
 * bank/cash accounts. Both lists are name-derived-id namespaces, so an id
 * collision — the built-in "Cash" ships as BOTH a default partition and a
 * default account — resolves in the partition's favour: the two would be
 * indistinguishable in snapshot data anyway, since
 * PortfolioSnapshot.brokerPartition stores just the id string.
 */
export function getSnapshotTargets(
  brokerPartitions: readonly BrokerPartition[],
  accountModes: readonly AccountMode[],
): SnapshotTarget[] {
  const targets: SnapshotTarget[] = brokerPartitions.map((p) => ({
    id: p.id,
    name: p.name,
    group: p.category === "liquid" || p.purpose === "liquid" ? "liquid" : "investment",
    category: p.category,
    brokerOrBankName: p.brokerApp,
  }));
  // Case-insensitive, matching the duplicate checks in addAccountMode /
  // addBrokerPartition — differently-cased same-name entries are already one
  // identity everywhere else in this file.
  const seen = new Set(targets.map((t) => t.id.toLowerCase()));
  for (const a of accountModes) {
    if (a.type !== "bank" && a.type !== "cash") continue;
    if (seen.has(a.id.toLowerCase())) continue; // dedup: e.g. the generic "Cash" default exists on both sides
    seen.add(a.id.toLowerCase());
    targets.push({ id: a.id, name: a.name, group: "liquid", category: "liquid" });
  }
  return targets;
}

// ─── Portfolio snapshots ───────────────────────────────────────────────────
/**
 * One per-partition row — mirrors portfolio_snapshots DB schema exactly.
 */
export type PortfolioSnapshot = {
  id: string;
  snapshotDate: string;
  brokerPartition: PartitionId;
  currentValue: number;
  notes?: string;
};

function normalizeSnapshot(raw: Record<string, unknown>): PortfolioSnapshot | PortfolioSnapshot[] {
  if (raw.brokerPartition !== undefined) {
    const partition = raw.brokerPartition;
    return {
      id: String(raw.id),
      snapshotDate: String(raw.snapshotDate ?? raw.recordedAt ?? new Date().toISOString()),
      brokerPartition: typeof partition === "string" && partition.trim() ? partition : "Cash",
      currentValue: Number(raw.currentValue) || 0,
      notes: raw.notes ? String(raw.notes) : undefined,
    };
  }
  // Legacy grouped shape migration — only the original 4 legacy partitions ever used this shape.
  const legacyValues = (raw.values ?? {}) as Record<string, unknown>;
  const date = String(raw.recordedAt ?? new Date().toISOString());
  const rows: PortfolioSnapshot[] = [];
  for (const p of DEFAULT_BROKER_PARTITIONS) {
    const v = legacyValues[p.id];
    if (typeof v === "number" && !isNaN(v)) {
      rows.push({
        id: crypto.randomUUID(),
        snapshotDate: date,
        brokerPartition: p.id,
        currentValue: v,
        notes: raw.notes ? String(raw.notes) : undefined,
      });
    }
  }
  return rows;
}

// ─── Dynamic Blueprint Settings ────────────────────────────────────────────
export type BlueprintSettings = {
  defaultSalary: number;
  fixedRunrate: number;
  scooterEmi: number;
  defaultRiskCapPct: number; // 0–1, e.g. 0.03
  growwMfSip: number;
  /** Which partition's latest snapshot backs the swing-trade risk cap. */
  riskCapPartition: PartitionId;
};

// A fresh install must show ₹0 everywhere until the user configures their own
// numbers — these fallbacks are the initial state / "reset to defaults" value,
// never a stand-in for real financial data. riskCapPct stays 3% since it's a
// risk-management RULE, not a personal financial figure the way the ₹ amounts are.
export const DEFAULT_BLUEPRINT: BlueprintSettings = {
  defaultSalary: 0,
  fixedRunrate: 0,
  scooterEmi: 0,
  defaultRiskCapPct: 0.03,
  growwMfSip: 0,
  riskCapPartition: "Primary Broker",
};

const BLUEPRINT_KEY = "finstride.blueprint.settings";

function normalizeBlueprint(raw: unknown): BlueprintSettings {
  if (!raw || typeof raw !== "object") return DEFAULT_BLUEPRINT;
  const r = raw as Record<string, unknown>;
  // typeof === "number" (not `Number(x) || fallback`) so an intentionally-saved
  // 0 (e.g. "EMI paid off") isn't silently reverted to the hardcoded default —
  // 0 is falsy in JS, so `||` would otherwise always prefer the fallback.
  return {
    defaultSalary:
      typeof r.defaultSalary === "number" ? r.defaultSalary : DEFAULT_BLUEPRINT.defaultSalary,
    fixedRunrate:
      typeof r.fixedRunrate === "number" ? r.fixedRunrate : DEFAULT_BLUEPRINT.fixedRunrate,
    scooterEmi: typeof r.scooterEmi === "number" ? r.scooterEmi : DEFAULT_BLUEPRINT.scooterEmi,
    defaultRiskCapPct:
      typeof r.defaultRiskCapPct === "number"
        ? r.defaultRiskCapPct
        : DEFAULT_BLUEPRINT.defaultRiskCapPct,
    growwMfSip: typeof r.growwMfSip === "number" ? r.growwMfSip : DEFAULT_BLUEPRINT.growwMfSip,
    riskCapPartition:
      typeof r.riskCapPartition === "string" && r.riskCapPartition.trim()
        ? r.riskCapPartition
        : DEFAULT_BLUEPRINT.riskCapPartition,
  };
}

// ─── Net Worth Projection & Milestones ─────────────────────────────────────
// Cloud-synced as of supabase/migrations/0007_wealth_milestones.sql:
// projectionSettings lives in user_settings.projection_settings (a jsonb blob,
// synced through the same single-row settings bundle as blueprintSettings —
// see the remote-sync effect below), and milestones live in their own
// user_milestones table (synced per-row, the same shape as trades/
// transactions). localStorage remains the offline cache/first-paint source
// for both, exactly like every other cloud-backed slice in this file.
export type Scenario = "conservative" | "base" | "aggressive";

export type ProjectionSettings = {
  /**
   * Monthly SIP the projection assumes, ₹. Auto-seeded ONCE from
   * blueprintSettings.growwMfSip the first time projection settings are
   * read (see normalizeProjectionSettings) — after that it's a plain
   * user-editable override that no longer tracks growwMfSip live.
   */
  monthlySip: number;
  /** Annual step-up applied to monthlySip every 12 months, e.g. 10 = 10%. */
  stepUpPercent: number;
  /** Expected annual return (%), nominal, compounded monthly — see projectionEngine.ts. */
  expectedCagr: number;
  /** Annual inflation rate (%) driving the real (purchasing-power) curve. */
  inflationRate: number;
  /** Projection horizon, in years. */
  horizonYears: number;
  /** Which preset button last set expectedCagr — see SCENARIO_CAGR in projectionEngine.ts. */
  scenario: Scenario;
  /** Whether the chart's headline figure defaults to the inflation-adjusted (real) value. */
  adjustForInflation: boolean;
};

export const DEFAULT_PROJECTION_SETTINGS: ProjectionSettings = {
  monthlySip: 0,
  stepUpPercent: 10,
  expectedCagr: 12,
  inflationRate: 6,
  horizonYears: 15,
  scenario: "base",
  adjustForInflation: false,
};

const PROJECTION_SETTINGS_KEY = "finstride.projection.settings";

function normalizeProjectionSettings(raw: unknown, autoMonthlySip: number): ProjectionSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_PROJECTION_SETTINGS, monthlySip: autoMonthlySip };
  }
  const r = raw as Record<string, unknown>;
  const scenario: Scenario =
    r.scenario === "conservative" || r.scenario === "base" || r.scenario === "aggressive"
      ? r.scenario
      : DEFAULT_PROJECTION_SETTINGS.scenario;
  return {
    monthlySip: typeof r.monthlySip === "number" ? r.monthlySip : autoMonthlySip,
    stepUpPercent:
      typeof r.stepUpPercent === "number" ? r.stepUpPercent : DEFAULT_PROJECTION_SETTINGS.stepUpPercent,
    expectedCagr:
      typeof r.expectedCagr === "number" ? r.expectedCagr : DEFAULT_PROJECTION_SETTINGS.expectedCagr,
    inflationRate:
      typeof r.inflationRate === "number" ? r.inflationRate : DEFAULT_PROJECTION_SETTINGS.inflationRate,
    horizonYears:
      typeof r.horizonYears === "number" ? r.horizonYears : DEFAULT_PROJECTION_SETTINGS.horizonYears,
    scenario,
    adjustForInflation:
      typeof r.adjustForInflation === "boolean"
        ? r.adjustForInflation
        : DEFAULT_PROJECTION_SETTINGS.adjustForInflation,
  };
}

// Milestone categories + affordability bands live in ./milestoneMeta.ts (pure
// data the decision engines import without loading this module); re-exported
// here so `@/lib/store` imports keep working.
import type { MilestoneTargetType } from "./milestoneMeta";
export {
  MILESTONE_TARGET_TYPE_META,
  MILESTONE_TARGET_TYPE_ORDER,
  type MilestoneTargetType,
} from "./milestoneMeta";

/**
 * A wealth target the Milestone Tracker watches for. Deletable regardless of
 * origin (matching AccountMode/BrokerPartition); editable via MilestoneModal
 * only when isCustom is true — see updateMilestone's doc comment.
 */
export type Milestone = {
  id: string;
  name: string;
  /** Direct value for net_worth; DERIVED via calculateRequiredNetWorth for the 3 affordability types. */
  targetAmount: number;
  targetType: MilestoneTargetType;
  /** Only set for need/major_want/minor_want — the actual item/purchase price the target is derived from. When isFinanced, this MIRRORS downpaymentAmount (the multiplier evaluates against real out-of-pocket cash, not the full asset price). */
  itemCost?: number;
  /** Only set for need/major_want/minor_want — the % of net worth this category is capped at. */
  allocationPercent?: number;
  /** Down-payment financing mode — see MilestoneModal's "Financed Purchase" toggle. Only meaningful (and only ever true) for the 3 affordability types. */
  isFinanced: boolean;
  /** Only set when isFinanced — the full asset price (e.g. a house's price), kept for display context ("Asset: X"). Not itself used in the safety-multiplier math. */
  totalAssetCost?: number;
  /** Only set when isFinanced — the actual out-of-pocket cash; itemCost mirrors this value. */
  downpaymentAmount?: number;
  /** false only for the 6 seeded net-worth defaults below. */
  isCustom: boolean;
};

/** The user-editable fields of a Milestone — everything but id/isCustom, which the store owns. */
export type MilestoneInput = {
  name: string;
  targetAmount: number;
  targetType: MilestoneTargetType;
  itemCost?: number;
  allocationPercent?: number;
  isFinanced?: boolean;
  totalAssetCost?: number;
  downpaymentAmount?: number;
};

export const DEFAULT_MILESTONES: readonly Milestone[] = [
  { id: "milestone-25l", name: "₹25L", targetAmount: 2_500_000, targetType: "net_worth", isFinanced: false, isCustom: false },
  { id: "milestone-50l", name: "₹50L", targetAmount: 5_000_000, targetType: "net_worth", isFinanced: false, isCustom: false },
  { id: "milestone-1cr", name: "₹1Cr", targetAmount: 10_000_000, targetType: "net_worth", isFinanced: false, isCustom: false },
  { id: "milestone-2.5cr", name: "₹2.5Cr", targetAmount: 25_000_000, targetType: "net_worth", isFinanced: false, isCustom: false },
  { id: "milestone-5cr", name: "₹5Cr", targetAmount: 50_000_000, targetType: "net_worth", isFinanced: false, isCustom: false },
  { id: "milestone-10cr", name: "₹10Cr", targetAmount: 100_000_000, targetType: "net_worth", isFinanced: false, isCustom: false },
];

const MILESTONES_KEY = "finstride.milestones";

// Legacy values map onto the closest new category rather than collapsing
// everything to one default — a device that already saved milestones under
// the prior (net_worth | asset_goal | custom) taxonomy keeps a sensible
// category instead of silently losing the distinction.
function normalizeMilestoneTargetType(raw: unknown): MilestoneTargetType {
  if (raw === "net_worth" || raw === "need" || raw === "major_want" || raw === "minor_want") return raw;
  if (raw === "asset_goal") return "major_want";
  return "minor_want";
}

// raw === null means "never saved" (fresh install) -> seed the defaults.
// A saved-but-empty array means the user deliberately deleted every
// milestone, which must round-trip as empty rather than resurrecting
// defaults on every reload.
function normalizeMilestones(raw: unknown): Milestone[] {
  if (raw === null || raw === undefined || !Array.isArray(raw)) return [...DEFAULT_MILESTONES];
  return raw
    .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
    .map((r) => {
      const targetType = normalizeMilestoneTargetType(r.targetType);
      const isAffordability = targetType !== "net_worth";
      const isFinanced = isAffordability && r.isFinanced === true;
      return {
        id: String(r.id ?? ""),
        name: typeof r.name === "string" && r.name.trim() ? r.name : String(r.label ?? ""),
        targetAmount: Number(r.targetAmount) || 0,
        targetType,
        itemCost: isAffordability && typeof r.itemCost === "number" && r.itemCost > 0 ? r.itemCost : undefined,
        allocationPercent:
          isAffordability && typeof r.allocationPercent === "number" && r.allocationPercent > 0
            ? r.allocationPercent
            : undefined,
        isFinanced,
        totalAssetCost:
          isFinanced && typeof r.totalAssetCost === "number" && r.totalAssetCost > 0
            ? r.totalAssetCost
            : undefined,
        downpaymentAmount:
          isFinanced && typeof r.downpaymentAmount === "number" && r.downpaymentAmount > 0
            ? r.downpaymentAmount
            : undefined,
        isCustom: typeof r.isCustom === "boolean" ? r.isCustom : true,
      };
    })
    .filter((m) => m.id.trim() !== "" && m.name.trim() !== "" && m.targetAmount > 0);
}

// ─── Dynamic Categories ────────────────────────────────────────────────────
export const DEFAULT_INCOME_CATEGORIES: readonly string[] = [
  "Salary",
  "Freelance",
  "Capital Transfer (In)",
  "Other",
];
export const DEFAULT_EXPENSE_CATEGORIES: readonly string[] = [
  "Fixed Runrate",
  "Loan/EMI",
  "Groceries",
  "Dining",
  "Subscriptions",
  "Fuel",
  "Capital Transfer (Out)",
  "Other",
];

export type CustomCategories = { income: string[]; expense: string[] };
const CATEGORIES_KEY = "finstride.categories.custom";
const DEFAULT_CUSTOM_CATEGORIES: CustomCategories = { income: [], expense: [] };

function normalizeCustomCategories(raw: unknown): CustomCategories {
  if (!raw || typeof raw !== "object") return DEFAULT_CUSTOM_CATEGORIES;
  const r = raw as Record<string, unknown>;
  return {
    income: Array.isArray(r.income)
      ? (r.income as string[]).filter((s) => typeof s === "string")
      : [],
    expense: Array.isArray(r.expense)
      ? (r.expense as string[]).filter((s) => typeof s === "string")
      : [],
  };
}

/**
 * Which DEFAULT categories the user has deleted — a tombstone list, not the
 * customs list. income/expenseCategories below always splice
 * DEFAULT_INCOME_CATEGORIES/DEFAULT_EXPENSE_CATEGORIES back in, so a default
 * can only ever be made to disappear by being named here; there is no other
 * mechanism that removes a member of those readonly arrays from what's shown.
 * Same shape as CustomCategories (reused rather than duplicated), but a
 * distinct semantic meaning — see addCategory/deleteCategory.
 */
const HIDDEN_CATEGORIES_KEY = "finstride.categories.hiddenDefaults";
const EMPTY_HIDDEN_CATEGORIES: CustomCategories = { income: [], expense: [] };

// ─── Dynamic account modes ──────────────────────────────────────────────────
const CUSTOM_ACCOUNT_MODES_KEY = "finstride.accountmodes.custom";
export const ACCOUNT_TYPES: readonly AccountType[] = [
  "bank",
  "credit_card",
  "upi",
  "cash",
  "wallet",
];

function normalizeCustomAccountModes(raw: unknown): AccountMode[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
    .map((r) => {
      const id = String(r.id ?? "");
      // `defaultChannel` is the pre-relational field name — read it as a
      // fallback so accounts saved before this model round-trip with their
      // channel intact instead of silently losing it.
      const channelRaw = r.channelLabel ?? r.defaultChannel;
      const linked = typeof r.linkedBankId === "string" ? r.linkedBankId.trim() : "";
      return {
        id,
        name: r.name ? String(r.name) : id,
        type: (ACCOUNT_TYPES as readonly string[]).includes(r.type as string)
          ? (r.type as AccountType)
          : "bank",
        linkedBankId: linked || undefined,
        channelLabel: typeof channelRaw === "string" && channelRaw.trim() ? channelRaw.trim() : undefined,
      };
    })
    .filter((a) => a.id.trim() !== "");
}

/** Generic string-array validator, shared by every hidden-defaults tombstone list below. */
function normalizeStringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string") : [];
}

/**
 * Which DEFAULT_ACCOUNT_MODES ids the user has deleted — see the doc comment
 * on HIDDEN_CATEGORIES_KEY above for why this tombstone-list approach exists.
 */
const HIDDEN_ACCOUNT_IDS_KEY = "finstride.accountmodes.hiddenDefaults";

// ─── Dynamic broker/investment partitions ──────────────────────────────────
const CUSTOM_BROKER_PARTITIONS_KEY = "finstride.partitions.custom";
export const PARTITION_CATEGORIES: readonly PartitionCategory[] = [
  "equity_swing",
  "long_term_etf",
  "mutual_funds",
  "crypto",
  "liquid",
];

export const PARTITION_PURPOSES: readonly PartitionPurpose[] = [
  "long_term",
  "swing",
  "international",
  "crypto",
  "liquid",
  "custom",
];

function normalizeCustomBrokerPartitions(raw: unknown): BrokerPartition[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
    .map((r) => {
      const id = String(r.id ?? "");
      const category = (PARTITION_CATEGORIES as readonly string[]).includes(r.category as string)
        ? (r.category as PartitionCategory)
        : "equity_swing";
      return {
        id,
        name: r.name ? String(r.name) : id,
        // Partitions saved before `purpose` existed have none — infer it from
        // category rather than dropping them into a single bucket, so an
        // existing user's list still groups sensibly on first load.
        purpose: (PARTITION_PURPOSES as readonly string[]).includes(r.purpose as string)
          ? (r.purpose as PartitionPurpose)
          : PURPOSE_BY_CATEGORY[category],
        category,
        brokerApp: r.brokerApp ? String(r.brokerApp) : undefined,
        description: r.description ? String(r.description) : undefined,
      };
    })
    .filter((p) => p.id.trim() !== "");
}

/** Which DEFAULT_BROKER_PARTITIONS ids the user has deleted — see HIDDEN_CATEGORIES_KEY above. */
const HIDDEN_PARTITION_IDS_KEY = "finstride.partitions.hiddenDefaults";

// ─── Quote preferences ──────────────────────────────────────────────────────
// Whether the app-owner's personal reflection quotes are shown alongside the
// general pool — driven by an explicit user setting rather than a hardcoded
// owner-email check, and defaults off so a fresh install never shows someone
// else's personal notes without opting in.
const SHOW_PERSONAL_QUOTES_KEY = "finstride.quotes.showPersonal";

// ─── F&O tracking preference ────────────────────────────────────────────────
// Opt-in (default off) gating whether the tradebook importer treats an F&O
// row as importable and whether the Swing Desk shows the "F&O Desk" segmented
// view. Unlike showPersonalQuotes, this carries no owner-PIN gate — it's a
// plain trading preference, not something that needs device-level unlocking.
const ENABLE_FNO_TRACKING_KEY = "finstride.fno.enabled";
// InteractiveTour completion flag (Track 5) — cloud-synced like every other
// settings field above, unlike ONBOARDING_KEY below which stays local-only.
const HAS_COMPLETED_TOUR_KEY = "finstride.tour.completed";

// ─── Owner passcode gate ────────────────────────────────────────────────────
// A lightweight, DEVICE-local speed bump — not real security. This value ships
// inside the JS bundle like any other `import.meta.env.VITE_*` constant, so
// anyone who opens devtools can read it; it only prevents a casual toggle,
// never a determined inspection of the code. Device-local and excluded from
// "Delete All Data" for the same reason isStealthMode is: it's a standing
// device-trust flag, not user financial data, so wiping the ledger shouldn't
// force re-entering the PIN.
const OWNER_REFLECTIONS_PIN = String(import.meta.env.VITE_OWNER_PIN ?? "hagemaru9966");
const OWNER_UNLOCKED_KEY = "finstride.owner.unlocked";

/**
 * Direct (non-React-state) localStorage read for isOwnerUnlocked, used inside
 * the load effect below to gate showPersonalQuotes. The load effect's deps
 * are [userId, cloudEnabled, authLoading] — NOT isOwnerUnlocked — so a plain
 * closure read of the React state would go stale after the mount-time effect
 * that hydrates isOwnerUnlocked runs (same render batch, but the load effect's
 * closure is already captured with the pre-hydration `false`). Reading straight
 * from localStorage here sidesteps that instead of adding isOwnerUnlocked to
 * the load effect's deps, which would re-run the entire fetch on every unlock.
 */
function readOwnerUnlocked(): boolean {
  try {
    return localStorage.getItem(OWNER_UNLOCKED_KEY) === "true";
  } catch {
    return false;
  }
}

// ─── Connectivity & installability ─────────────────────────────────────────
// Neither has a localStorage key: both are live browser/OS facts (network
// state, install state) that must always reflect the CURRENT device/session,
// never a persisted value from a previous one.

// ─── Stealth privacy mode ───────────────────────────────────────────────────
// Blurs sensitive figures (net worth, balances, trade sizes, returns) across
// the app. A pure UI preference: persisted immediately, never synced to the
// cloud, and deliberately NOT part of ALL_LOCAL_KEYS so "Delete All Data"
// doesn't quietly switch privacy off.
const STEALTH_KEY = "finstride.ui.stealth";

// ─── Monthly obligations checklist ────────────────────────────────────────
export type ObligationKey = "fixedRunrate" | "scooterEmi" | "growwMfSip" | "ccSettled";
export type MonthlyPending = Partial<Record<ObligationKey, boolean>>;

const PENDING_KEY = "finstride.pending";

function loadAllPending(): Record<string, MonthlyPending> {
  try {
    const raw = localStorage.getItem(PENDING_KEY);
    return raw ? (JSON.parse(raw) as Record<string, MonthlyPending>) : {};
  } catch {
    return {};
  }
}

export function currentMonthKey(): string {
  return new Date().toISOString().slice(0, 7);
}

// ─── Custom monthly obligations ────────────────────────────────────────────
// User-added obligations beyond the 4 built-in ones above (e.g. "Netflix",
// "Car Loan EMI"). Local-only for now: user_settings/pending_obligations are
// fixed-column schemas (see supabase/migrations/0001_initial_schema.sql) with
// no jsonb column for an arbitrary list, so there's nowhere to sync this to
// without a schema migration. Kept fully functional device-locally rather
// than blocked on that — same tradeoff this file already makes for
// isStealthMode, just for a different reason (schema gap vs. deliberate scope).
export type CustomObligation = { id: string; label: string; amount: number };
const CUSTOM_OBLIGATIONS_KEY = "finstride.obligations.custom";
const CUSTOM_OBLIGATIONS_PENDING_KEY = "finstride.obligations.custom.pending";

function normalizeCustomObligations(raw: unknown): CustomObligation[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
    .map((r) => ({
      id: String(r.id ?? ""),
      label: r.label ? String(r.label) : String(r.id ?? ""),
      amount: Number(r.amount) || 0,
    }))
    .filter((o) => o.id.trim() !== "");
}

function loadAllCustomObligationsPending(): Record<string, Record<string, boolean>> {
  try {
    const raw = localStorage.getItem(CUSTOM_OBLIGATIONS_PENDING_KEY);
    return raw ? (JSON.parse(raw) as Record<string, Record<string, boolean>>) : {};
  } catch {
    return {};
  }
}

// ─── First-time onboarding ──────────────────────────────────────────────────
// Device-local: a returning user's real cloud data (once loaded) already
// makes isFirstTimeUser false on its own, so this flag only needs to cover
// the "picked defaults and skipped" case on THIS device — see isFirstTimeUser.
const ONBOARDING_KEY = "finstride.onboarding.completed";

// ─── Legacy data normalizers ───────────────────────────────────────────────
// Maps both the old underscore-formatted names AND the earlier (specific
// broker-branded) canonical names to the current generic defaults, so any
// trade/snapshot recorded before this pass still resolves to a real default
// partition instead of surviving as an orphaned literal string.
const LEGACY_PARTITION_MAP: Record<string, string> = {
  Zerodha_Vault: "Long-Term Portfolio",
  Dhan_Swing: "Primary Broker",
  INDmoney_US: "International Broker",
  Liquid_Cash: "Cash",
  "Zerodha Vault": "Long-Term Portfolio",
  "Dhan Swing": "Primary Broker",
  "INDmoney US": "International Broker",
  "CoinDCX Crypto": "Crypto Wallet",
  "Groww MF": "Mutual Funds",
};

// Any non-empty string is a valid partition (built-in default or user custom) —
// only a missing/empty value falls back to a default. This must stay permissive
// (not restricted to an enumerated list) so custom partitions round-trip through
// localStorage correctly instead of being silently reset on reload.
function normalizePartition(raw: unknown): string {
  if (typeof raw === "string" && raw.trim()) {
    return LEGACY_PARTITION_MAP[raw] ?? raw;
  }
  return "Primary Broker";
}

// Same reasoning as normalizePartition — any non-empty string is valid.
function normalizePaymentMode(raw: unknown): string {
  return typeof raw === "string" && raw.trim() ? raw : "Bank Account";
}

// ─── Data types ────────────────────────────────────────────────────────────
export type TxType = "income" | "expense";
/**
 * User-extensible string. Default values live in DEFAULT_INCOME_CATEGORIES /
 * DEFAULT_EXPENSE_CATEGORIES. Custom additions are persisted separately.
 */
export type TxCategory = string;

/**
 * Mirrors cashflow_ledger DB columns (camelCase) — including `tags`, which
 * round-trips through the cashflow_ledger.tags text[] column (see
 * src/lib/db/mappers.ts transactionToRow/rowToTransaction).
 */
export type Transaction = {
  id: string;
  date: string;
  type: TxType;
  category: TxCategory;
  account: PaymentMode;
  amount: number;
  tags: string[];
  notes?: string;
};

// Accepts new schema (account), previous interim (paymentMode), and legacy (partition)
function normalizeTransaction(raw: Record<string, unknown>): Transaction {
  return {
    id: String(raw.id),
    date: String(raw.date),
    type: raw.type === "income" ? "income" : "expense",
    category: raw.category ? String(raw.category) : "Other",
    account: normalizePaymentMode(raw.account ?? raw.paymentMode ?? raw.partition),
    amount: Number(raw.amount),
    tags: Array.isArray(raw.tags) ? (raw.tags as string[]) : [],
    notes: raw.notes ? String(raw.notes) : undefined,
  };
}

export type TradeStatus = "open" | "closed";
export type CloseReason = "target" | "stoploss" | "other";
/**
 * A coarser, ALWAYS-populated-on-close companion to CloseReason — see
 * classifyExitReason below. CloseReason is the user's own pick in the manual
 * close panel (unchanged); exitReason is auto-computed for every close
 * (manual or tradebook-driven) so the closed-position card has one
 * consistent field to key its outcome badge off regardless of which flow
 * produced the close.
 */
export type ExitReason = "target" | "stop_loss" | "manual" | "tradebook_sync";

/**
 * Classifies how an IMPORT-DRIVEN close relates to the trade's plan, by
 * comparing the real exit price against target/stop — never used for a
 * manual close, which maps directly from the user's CloseReason pick instead
 * (see closeTrade). Falls back to "tradebook_sync" (a real close, but not
 * clearly a target or stop trigger) rather than guessing between the two.
 */
export function classifyExitReason(
  exitPrice: number,
  targetPrice: number,
  stopLoss: number,
): "target" | "stop_loss" | "tradebook_sync" {
  if (exitPrice >= targetPrice) return "target";
  if (exitPrice <= stopLoss) return "stop_loss";
  return "tradebook_sync";
}

/**
 * "LONG" for every manually-entered trade (the Blueprint's equity-swing rule
 * stays long-only there) and for a tradebook BUY that opens a new position
 * with no matching sell in the file. "SHORT" is recognized ONLY when the
 * tradebook reconciliation engine's Pass 1 finds a SELL fill followed by a
 * later BUY for the same ticker within the same file (sell-to-open,
 * buy-to-cover) — see TradeImportModal's round-trip pairing. There is no
 * "open a standalone short and leave it open" path: a short only ever exists
 * as a fully-reconciled round trip.
 */
export type TradeDirection = "LONG" | "SHORT";

/**
 * Mirrors swing_trades DB columns (camelCase).
 * direction, partition, closeReason, closeNotes are local-only extensions.
 */
export type Trade = {
  id: string;
  ticker: string;
  entryDate: string;
  direction: TradeDirection;
  qty: number;
  entryPrice: number;
  targetPrice: number;
  stopLoss: number;
  source: "TheDoji" | "Self";
  partition: PartitionId;
  notes?: string;
  status: TradeStatus;
  closeReason?: CloseReason;
  closeNotes?: string;
  exitDate?: string;
  /** Realized exit price — set only when a tradebook SELL row auto-closed this trade (see closeTrade's `historical` option). Undefined for manually-closed trades. */
  exitPrice?: number;
  /** (exitPrice - entryPrice) * matched quantity, stamped at close time — see closeTrade. */
  pnl?: number;
  /** Dedup fingerprint of the SELL execution that closed this trade — checked by TradeImportModal so a re-imported/overlapping tradebook can never re-apply the same close twice. */
  closeExecutionId?: string;
  /** "fno" for a derivatives contract (created only via tradebook import, never manual entry); undefined/absent means equity — see decodeFnoSymbol in blueprintRules.ts. */
  assetClass?: "equity" | "fno";
  /** F&O only — best-effort human string decoded from the tradingsymbol. */
  expiry?: string;
  /** F&O only — option strike; absent for futures or an undecodable weekly contract. */
  strike?: number;
  /** F&O only — NOT auto-populated (NSE lot sizes change periodically and this app has no current lookup table); reserved for a future manual-edit affordance. */
  lotSize?: number;
  /** F&O only. */
  optionType?: "CE" | "PE" | "FUT";
  /** Brokerage/STT/stamp duty/GST etc. for this trade's fill(s), summed from a tradebook CSV import. Undefined for manually-entered trades or trades imported before charge-tracking existed — distinct from a genuine 0. */
  charges?: number;
  /** (exitPrice - entryPrice) * qty - charges — the realized-after-costs figure surfaced in the Performance Ribbon and closed-position cards. `pnl` stays the gross figure with no charges deducted. */
  netPnl?: number;
  /** Auto-computed at close time for every close — see classifyExitReason. */
  exitReason?: ExitReason;
};

function normalizeTrade(raw: Record<string, unknown>): Trade {
  return {
    id: String(raw.id),
    ticker: String(raw.ticker),
    entryDate: String(raw.entryDate),
    direction: raw.direction === "SHORT" ? "SHORT" : "LONG",
    qty: Number(raw.qty ?? raw.quantity ?? 0),
    entryPrice: Number(raw.entryPrice),
    targetPrice: Number(raw.targetPrice),
    stopLoss: Number(raw.stopLoss),
    source: raw.source === "Self" ? "Self" : "TheDoji",
    partition: normalizePartition(raw.partition ?? "Primary Broker"),
    notes: raw.notes ? String(raw.notes) : undefined,
    status: raw.status === "closed" ? "closed" : "open",
    closeReason: (raw.closeReason as CloseReason | undefined) ?? undefined,
    closeNotes: raw.closeNotes ? String(raw.closeNotes) : undefined,
    exitDate: raw.exitDate ? String(raw.exitDate) : raw.closedAt ? String(raw.closedAt) : undefined,
    exitPrice: typeof raw.exitPrice === "number" ? raw.exitPrice : undefined,
    pnl: typeof raw.pnl === "number" ? raw.pnl : undefined,
    closeExecutionId: raw.closeExecutionId ? String(raw.closeExecutionId) : undefined,
    assetClass: raw.assetClass === "fno" ? "fno" : undefined,
    expiry: raw.expiry ? String(raw.expiry) : undefined,
    strike: typeof raw.strike === "number" ? raw.strike : undefined,
    lotSize: typeof raw.lotSize === "number" ? raw.lotSize : undefined,
    optionType:
      raw.optionType === "CE" || raw.optionType === "PE" || raw.optionType === "FUT"
        ? raw.optionType
        : undefined,
    charges: typeof raw.charges === "number" ? raw.charges : undefined,
    netPnl: typeof raw.netPnl === "number" ? raw.netPnl : undefined,
    exitReason:
      raw.exitReason === "target" ||
      raw.exitReason === "stop_loss" ||
      raw.exitReason === "manual" ||
      raw.exitReason === "tradebook_sync"
        ? raw.exitReason
        : undefined,
  };
}

// ─── Grind Deck ───────────────────────────────────────────────────────────
export type GrindMetricKey = "systemDesign" | "leetcode" | "linkedinOutreach";

export const GRIND_METRIC_META: Record<
  GrindMetricKey,
  {
    label: string;
    inputLabel: string;
    metaLabel?: string;
    placeholder: string;
    metaPlaceholder?: string;
  }
> = {
  systemDesign: {
    label: "System Design",
    inputLabel: "Topic",
    metaLabel: "Domain",
    placeholder: "e.g. URL Shortener, Rate Limiter, Kafka Design…",
    metaPlaceholder: "e.g. Distributed Systems, Caching…",
  },
  leetcode: {
    label: "LeetCode",
    inputLabel: "Problem",
    metaLabel: "Difficulty",
    placeholder: "e.g. 146 LRU Cache, 23 Merge K Lists…",
    metaPlaceholder: "Easy / Medium / Hard",
  },
  linkedinOutreach: {
    label: "LinkedIn Outreaches",
    inputLabel: "Name @ Company",
    metaLabel: "Title",
    placeholder: "e.g. Priya Sharma @ Google…",
    metaPlaceholder: "e.g. Engineering Manager, VP Engineering…",
  },
};

export type GrindLogEntry = {
  id: string;
  loggedAt: string;
  label: string;
  meta?: string;
};

export type GrindMetrics = Record<GrindMetricKey, GrindLogEntry[]>;

export type HustleCategory = "Freelance" | "Consulting" | "Media Production";
export const HUSTLE_CATEGORIES: readonly HustleCategory[] = [
  "Freelance",
  "Consulting",
  "Media Production",
];

export type HustleEntry = {
  id: string;
  date: string;
  category: HustleCategory;
  description: string;
  amount: number;
};

export type GrindState = {
  metrics: GrindMetrics;
  hustle: HustleEntry[];
};

const EMPTY_GRIND: GrindState = {
  metrics: { systemDesign: [], leetcode: [], linkedinOutreach: [] },
  hustle: [],
};

const GRIND_KEY = "finstride.grind.metrics";

function normalizeGrindLogEntry(raw: Record<string, unknown>): GrindLogEntry {
  return {
    id: String(raw.id),
    loggedAt: String(raw.loggedAt),
    label: String(raw.label ?? ""),
    meta: raw.meta ? String(raw.meta) : undefined,
  };
}

function normalizeHustleEntry(raw: Record<string, unknown>): HustleEntry {
  return {
    id: String(raw.id),
    date: String(raw.date),
    category: HUSTLE_CATEGORIES.includes(raw.category as HustleCategory)
      ? (raw.category as HustleCategory)
      : "Freelance",
    description: String(raw.description ?? ""),
    amount: Number(raw.amount) || 0,
  };
}

function normalizeGrindState(raw: unknown): GrindState {
  if (!raw || typeof raw !== "object") return EMPTY_GRIND;
  const r = raw as Record<string, unknown>;
  const rawM = (r.metrics ?? {}) as Record<string, unknown>;
  const metricKey = (k: string): GrindLogEntry[] =>
    Array.isArray(rawM[k])
      ? (rawM[k] as Record<string, unknown>[]).map(normalizeGrindLogEntry)
      : [];
  return {
    metrics: {
      systemDesign: metricKey("systemDesign"),
      leetcode: metricKey("leetcode"),
      linkedinOutreach: metricKey("linkedinOutreach"),
    },
    hustle: Array.isArray(r.hustle)
      ? (r.hustle as Record<string, unknown>[]).map(normalizeHustleEntry)
      : [],
  };
}

// ─── Store context ─────────────────────────────────────────────────────────
type StoreCtx = {
  transactions: Transaction[];
  trades: Trade[];
  creditCardDues: number;
  pendingChecklist: MonthlyPending;
  portfolioSnapshots: PortfolioSnapshot[];
  latestSnapshotValues: Partial<Record<PartitionId, number>>;
  /** Latest snapshot value for blueprintSettings.riskCapPartition; 0 if none recorded yet. */
  riskCapCapital: number;
  /** Sum of latestSnapshotValues across every partition — the Wealth page's starting principal. */
  currentNetWorth: number;
  // Blueprint — user-editable
  blueprintSettings: BlueprintSettings;
  updateBlueprintSettings: (patch: Partial<BlueprintSettings>) => void;
  // Net worth projection settings — cloud-synced via user_settings.projection_settings
  projectionSettings: ProjectionSettings;
  updateProjectionSettings: (patch: Partial<ProjectionSettings>) => void;
  // Wealth milestones — cloud-synced via user_milestones, defaults included
  milestones: Milestone[];
  addMilestone: (milestone: MilestoneInput) => void;
  /** Returns false if id isn't a CUSTOM milestone (defaults can't be edited in place — delete + add instead). */
  updateMilestone: (id: string, updates: Partial<MilestoneInput>) => boolean;
  deleteMilestone: (id: string) => void;
  // Dynamic categories — fully editable/deletable, defaults included
  incomeCategories: string[];
  expenseCategories: string[];
  addCategory: (type: "income" | "expense", name: string) => void;
  deleteCategory: (type: "income" | "expense", name: string) => void;
  /** Rename a CUSTOM category (defaults have no custom-list entry to rename — delete + add instead). Returns false if oldName isn't a custom entry, or newName collides with an existing one. */
  renameCategory: (type: "income" | "expense", oldName: string, newName: string) => boolean;
  // Dynamic account modes (payment modes / bank accounts / cards) — fully editable/deletable
  accountModes: AccountMode[];
  /** Only the bank-type accounts — the linkable targets for cards/UPI handles. */
  bankAccounts: AccountMode[];
  addAccountMode: (
    name: string,
    type: AccountType,
    opts?: { linkedBankId?: string; channelLabel?: string },
  ) => void;
  /** Returns false (and does not delete) if still referenced by existing transactions. */
  deleteAccountMode: (id: string) => boolean;
  /** Returns false if id isn't a CUSTOM account mode (defaults can't be edited in place). */
  updateAccountMode: (id: string, patch: Partial<Omit<AccountMode, "id">>) => boolean;
  /** Relationship-aware label, e.g. "Amazon Pay (ICICI Credit Card)". */
  accountLabel: (id: string) => string;
  // Dynamic broker/investment partitions — fully editable/deletable
  brokerPartitions: BrokerPartition[];
  addBrokerPartition: (
    name: string,
    purpose: PartitionPurpose,
    opts?: { category?: PartitionCategory; brokerApp?: string; description?: string },
  ) => void;
  /** Returns false (and does not delete) if the id is still referenced by trades/snapshots. */
  deleteBrokerPartition: (id: string) => boolean;
  /** Returns false if id isn't a CUSTOM partition (defaults can't be edited in place). */
  updateBrokerPartition: (id: string, patch: Partial<Omit<BrokerPartition, "id">>) => boolean;
  partitionLabel: (id: string) => string;
  // Quote preferences
  showPersonalQuotes: boolean;
  setShowPersonalQuotes: (v: boolean) => void;
  // F&O tracking preference (see ENABLE_FNO_TRACKING_KEY doc comment)
  enableFnoTracking: boolean;
  setEnableFnoTracking: (v: boolean) => void;
  // Owner passcode gate (see OWNER_REFLECTIONS_PIN doc comment — not real security)
  isOwnerUnlocked: boolean;
  /** Checks pin against the owner passcode; on match sets isOwnerUnlocked and returns true. */
  unlockOwnerReflections: (pin: string) => boolean;
  // Stealth privacy mode
  isStealthMode: boolean;
  toggleStealthMode: () => void;
  // Connectivity
  isOffline: boolean;
  // PWA installability — captured once here so it's caught regardless of
  // which route is mounted when the browser fires the prompt.
  canInstallApp: boolean;
  isAppInstalled: boolean;
  /** Resolves true if the user accepted the native install prompt. False if none was captured, or they dismissed it. */
  installApp: () => Promise<boolean>;
  // Transactions
  addTransaction: (t: Omit<Transaction, "id">) => void;
  /**
   * Batch insert (CSV statement imports): one optimistic state update, one
   * tracked remote batch upsert. Synchronous like every other mutator here —
   * the local commit IS the source of truth (offline-first), so callers never
   * await the remote write; the pending-write safety net covers failures.
   */
  addTransactions: (txs: Omit<Transaction, "id">[]) => { ids: string[] };
  deleteTransaction: (id: string) => void;
  // Trades
  addTrade: (t: Omit<Trade, "id" | "status">) => void;
  /**
   * Batch insert (tradebook CSV imports) — see addTransactions for the
   * identical batching reasoning. Each entry may set its own `status`
   * ("closed" for a completed round-trip staged directly from a matched
   * BUY+SELL pair in the same CSV — see TradeImportModal's Pass 1); omitting
   * it defaults to "open", preserving every existing call site unchanged.
   */
  /** Returns the created ids (import history records them for undo). */
  addTrades: (ts: Array<Omit<Trade, "id" | "status"> & { status?: TradeStatus }>) => { ids: string[] };
  /**
   * `historical` carries the real exit data a tradebook SELL row provides
   * (TradeImportModal) — omit it for the manual close flow, which has never
   * collected an exit price and keeps stamping exitDate as "now".
   * Returns a copy of the trade as it was BEFORE closing (null if the id
   * doesn't exist) — import history keeps it so undo can reopen it exactly.
   */
  closeTrade: (
    id: string,
    closeReason: CloseReason,
    closeNotes?: string,
    historical?: {
      exitDate?: string;
      exitPrice?: number;
      pnl?: number;
      netPnl?: number;
      charges?: number;
      closeExecutionId?: string;
    },
  ) => Trade | null;
  /** Full manual edit (EditTradeModal) — a plain shallow merge, unlike closeTrade's status-transition bookkeeping. Never touched by the import/close flows. */
  updateTrade: (tradeId: string, updates: Partial<Trade>) => void;
  deleteTrade: (id: string) => void;
  // Obligations
  toggleObligation: (key: ObligationKey) => void;
  // Custom monthly obligations (local-only — see comment above CustomObligation)
  customObligations: CustomObligation[];
  addObligation: (label: string, amount: number) => void;
  deleteObligation: (id: string) => void;
  customObligationsPending: Record<string, boolean>;
  toggleCustomObligation: (id: string) => void;
  // Portfolio snapshots
  /**
   * Returns the rows written plus copies of the existing rows they replaced
   * (same date + partition) — import history records both for undo.
   */
  addPortfolioSnapshots: (
    entries: Array<{ brokerPartition: PartitionId; currentValue: number }>,
    notes?: string,
    snapshotDate?: string,
  ) => { written: PortfolioSnapshot[]; replaced: PortfolioSnapshot[] };
  deletePortfolioSnapshot: (id: string) => void;
  // Import history & undo (see src/lib/importers/importHistory.ts)
  /** Newest first. Local always; also cloud-synced once migration 0009 is applied. */
  importBatches: ImportBatch[];
  /** "local-only" once Supabase reports import_batches missing (migration 0009 not run). */
  importHistorySync: "local" | "cloud" | "local-only";
  /** Records a committed import. Returns null (records nothing) in the demo sandbox. */
  recordImportBatch: (batch: ImportBatchInput) => ImportBatch | null;
  /** Reverts a batch. Rejected when already undone, unknown, or in the demo sandbox. */
  undoImportBatch: (id: string) => { ok: true; report: UndoReport } | { ok: false; reason: string };
  /** Wipes every recorded portfolio snapshot — local state, localStorage, and (if synced) every remote row for this user. */
  clearAllSnapshots: () => void;
  // Grind Deck
  grind: GrindState;
  addGrindLog: (metric: GrindMetricKey, label: string, meta?: string) => void;
  deleteGrindLog: (metric: GrindMetricKey, id: string) => void;
  addHustleEntry: (entry: Omit<HustleEntry, "id">) => void;
  deleteHustleEntry: (id: string) => void;
  // Local data management
  /** Downloads everything below as a single .json file. Returns false if the browser blocked it. */
  exportData: () => boolean;
  /** Replaces current state with a previously-exported backup. Any field missing from the file is left untouched. */
  importData: (json: string) => { success: boolean; error?: string };
  /** Wipes every finstride.* localStorage key and resets all in-memory state to empty/default. */
  resetAllData: () => void;
  // Onboarding
  /** True once the initial load for the current identity has fully settled — arrays below are trustworthy only after this. */
  hydrated: boolean;
  /** All financial data AND all customizations are empty — the genuine first-run state, not just "currently empty view". */
  isFirstTimeUser: boolean;
  onboardingCompleted: boolean;
  completeOnboarding: () => void;
  // App-wide walkthrough tour (Track 5) — cloud-synced, unlike onboardingCompleted.
  hasCompletedTour: boolean;
  setHasCompletedTour: (v: boolean) => void;
  /** True while the store holds the demo sandbox bundle instead of the user's real data — see loadDemoData/exitSandboxMode. */
  isSandboxMode: boolean;
  /** Backs up current state, then swaps every mutable slice for a realistic demo bundle. No-op if already in sandbox mode. */
  loadDemoData: () => void;
  /** Restores the state backed up by loadDemoData() and clears sandbox mode. No-op (beyond clearing the flag) if no backup exists. */
  exitSandboxMode: () => void;
};

/** Shape of a file produced by exportData() / accepted by importData(). */
export type FinStrideBackup = {
  version: 1;
  exportedAt: string;
  transactions: Transaction[];
  trades: Trade[];
  portfolioSnapshots: PortfolioSnapshot[];
  grind: GrindState;
  /** Full multi-month history, not just the current month. */
  pendingByMonth: Record<string, MonthlyPending>;
  blueprintSettings: BlueprintSettings;
  customAccountModes: AccountMode[];
  customBrokerPartitions: BrokerPartition[];
  customCategories: CustomCategories;
  hiddenDefaultCategories: CustomCategories;
  hiddenDefaultAccountIds: string[];
  hiddenDefaultPartitionIds: string[];
  showPersonalQuotes: boolean;
  customObligations: CustomObligation[];
  /** Full multi-month history, not just the current month. */
  customObligationsPendingByMonth: Record<string, Record<string, boolean>>;
  enableFnoTracking: boolean;
  projectionSettings: ProjectionSettings;
  milestones: Milestone[];
  hasCompletedTour: boolean;
};

const Ctx = createContext<StoreCtx | null>(null);
const TX_KEY = "finstride.transactions";
const TR_KEY = "finstride.trades";
const SNAP_KEY = "finstride.portfolio.snapshots";

/**
 * Which identity the localStorage cache belongs to: a Supabase user id, or
 * "local" for data created before/without authentication.
 *
 * This only matters when Supabase is configured. In pure-localStorage mode the
 * mock auth mints a brand-new random id on every sign-in, so owner-scoping
 * there would wipe the user's data on every login — hence the isSupabaseConfigured()
 * guard everywhere this is used.
 */
const CACHE_OWNER_KEY = "finstride.cache.owner";
const LOCAL_OWNER = "local";


/** Import history (see src/lib/importers/importHistory.ts) — the full record, kept locally even when cloud-synced. */
const IMPORT_BATCHES_KEY = "finstride.importBatches";

function readLocalImportBatches(): ImportBatch[] {
  try {
    const raw = localStorage.getItem(IMPORT_BATCHES_KEY);
    return raw ? normalizeImportBatches(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

const ALL_LOCAL_KEYS = [
  TX_KEY,
  TR_KEY,
  SNAP_KEY,
  IMPORT_BATCHES_KEY,
  // Panel preferences (tax assumptions, rebalance targets, autopilot dismissals).
  ...LOCAL_SETTING_KEYS,
  GRIND_KEY,
  BLUEPRINT_KEY,
  CATEGORIES_KEY,
  HIDDEN_CATEGORIES_KEY,
  CUSTOM_ACCOUNT_MODES_KEY,
  HIDDEN_ACCOUNT_IDS_KEY,
  CUSTOM_BROKER_PARTITIONS_KEY,
  HIDDEN_PARTITION_IDS_KEY,
  SHOW_PERSONAL_QUOTES_KEY,
  ENABLE_FNO_TRACKING_KEY,
  HAS_COMPLETED_TOUR_KEY,
  PENDING_KEY,
  PENDING_WRITES_KEY,
  UNSYNCED_WRITE_KEY,
  CUSTOM_OBLIGATIONS_KEY,
  CUSTOM_OBLIGATIONS_PENDING_KEY,
  PROJECTION_SETTINGS_KEY,
  MILESTONES_KEY,
  // Not a UI-only preference like isStealthMode: after a full data wipe,
  // re-showing onboarding matches the "fresh start" intent of that action.
  ONBOARDING_KEY,
];

/** Full local snapshot — also the payload shape the first-login migration pushes up. */
type LocalState = {
  transactions: Transaction[];
  trades: Trade[];
  portfolioSnapshots: PortfolioSnapshot[];
  grind: GrindState;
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
  pending: MonthlyPending;
  customObligations: CustomObligation[];
  customObligationsPending: Record<string, boolean>;
  projectionSettings: ProjectionSettings;
  milestones: Milestone[];
  hasCompletedTour: boolean;
};

const EMPTY_LOCAL_STATE: LocalState = {
  transactions: [],
  trades: [],
  portfolioSnapshots: [],
  grind: EMPTY_GRIND,
  blueprint: DEFAULT_BLUEPRINT,
  showPersonalQuotes: false,
  enableFnoTracking: false,
  customAccountModes: [],
  customBrokerPartitions: [],
  customIncomeCategories: [],
  customExpenseCategories: [],
  hiddenDefaultCategories: EMPTY_HIDDEN_CATEGORIES,
  hiddenDefaultAccountIds: [],
  hiddenDefaultPartitionIds: [],
  pending: {},
  customObligations: [],
  customObligationsPending: {},
  projectionSettings: DEFAULT_PROJECTION_SETTINGS,
  milestones: [...DEFAULT_MILESTONES],
  hasCompletedTour: false,
};

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

/** Read and normalize everything the app persists locally. Never throws. */
function readLocalState(): LocalState {
  try {
    const rawSnaps = readJson<Record<string, unknown>[]>(SNAP_KEY, []);
    const snapshots: PortfolioSnapshot[] = [];
    for (const raw of rawSnaps) {
      const result = normalizeSnapshot(raw);
      if (Array.isArray(result)) snapshots.push(...result);
      else snapshots.push(result);
    }
    const cats = normalizeCustomCategories(readJson<unknown>(CATEGORIES_KEY, null));
    const hiddenCats = normalizeCustomCategories(readJson<unknown>(HIDDEN_CATEGORIES_KEY, null));
    let showPersonal = false;
    try {
      showPersonal = localStorage.getItem(SHOW_PERSONAL_QUOTES_KEY) === "true";
    } catch {
      showPersonal = false;
    }
    let enableFno = false;
    try {
      enableFno = localStorage.getItem(ENABLE_FNO_TRACKING_KEY) === "true";
    } catch {
      enableFno = false;
    }
    let hasCompletedTour = false;
    try {
      hasCompletedTour = localStorage.getItem(HAS_COMPLETED_TOUR_KEY) === "true";
    } catch {
      hasCompletedTour = false;
    }
    const blueprint = normalizeBlueprint(readJson<unknown>(BLUEPRINT_KEY, null));
    return {
      transactions: readJson<Record<string, unknown>[]>(TX_KEY, []).map(normalizeTransaction),
      trades: readJson<Record<string, unknown>[]>(TR_KEY, []).map(normalizeTrade),
      portfolioSnapshots: snapshots,
      grind: normalizeGrindState(readJson<unknown>(GRIND_KEY, null)),
      blueprint,
      // Clamped by the owner-unlock gate, not just the raw persisted toggle —
      // see readOwnerUnlocked()'s doc comment for why this can never be
      // silently true on a device that hasn't itself passed the PIN check.
      showPersonalQuotes: showPersonal && readOwnerUnlocked(),
      enableFnoTracking: enableFno,
      hasCompletedTour,
      customAccountModes: normalizeCustomAccountModes(
        readJson<unknown>(CUSTOM_ACCOUNT_MODES_KEY, null),
      ),
      customBrokerPartitions: normalizeCustomBrokerPartitions(
        readJson<unknown>(CUSTOM_BROKER_PARTITIONS_KEY, null),
      ),
      customIncomeCategories: cats.income,
      customExpenseCategories: cats.expense,
      hiddenDefaultCategories: hiddenCats,
      hiddenDefaultAccountIds: normalizeStringArray(readJson<unknown>(HIDDEN_ACCOUNT_IDS_KEY, null)),
      hiddenDefaultPartitionIds: normalizeStringArray(
        readJson<unknown>(HIDDEN_PARTITION_IDS_KEY, null),
      ),
      pending: loadAllPending()[currentMonthKey()] ?? {},
      customObligations: normalizeCustomObligations(readJson<unknown>(CUSTOM_OBLIGATIONS_KEY, null)),
      customObligationsPending: loadAllCustomObligationsPending()[currentMonthKey()] ?? {},
      projectionSettings: normalizeProjectionSettings(
        readJson<unknown>(PROJECTION_SETTINGS_KEY, null),
        blueprint.growwMfSip,
      ),
      milestones: normalizeMilestones(readJson<unknown>(MILESTONES_KEY, null)),
    };
  } catch {
    return EMPTY_LOCAL_STATE;
  }
}

function localStateHasData(s: LocalState): boolean {
  return (
    s.transactions.length > 0 ||
    s.trades.length > 0 ||
    s.portfolioSnapshots.length > 0 ||
    s.grind.hustle.length > 0 ||
    s.grind.metrics.systemDesign.length > 0 ||
    s.grind.metrics.leetcode.length > 0 ||
    s.grind.metrics.linkedinOutreach.length > 0 ||
    s.customObligations.length > 0 ||
    // Always true on a fresh install too (readLocalState seeds the 6 net-worth
    // defaults) — that's intentional: it's what makes a brand-new signup's
    // first login migrate those defaults into user_milestones instead of the
    // "cloud wins" branch overwriting them with an empty remote table.
    s.milestones.length > 0
  );
}

function clearLocalCache(): void {
  try {
    for (const k of ALL_LOCAL_KEYS) localStorage.removeItem(k);
  } catch {
    // Nothing actionable — the in-memory state is authoritative for this session.
  }
}

function readCacheOwner(): string {
  try {
    return localStorage.getItem(CACHE_OWNER_KEY) ?? LOCAL_OWNER;
  } catch {
    return LOCAL_OWNER;
  }
}

function writeCacheOwner(owner: string): void {
  try {
    localStorage.setItem(CACHE_OWNER_KEY, owner);
  } catch {
    // Ignore — owner scoping degrades to "treat as local", which is safe.
  }
}

// Remote-write tracking — trackedWrite() and the "cloud wins" guard
// (hasUnsyncedWrites) live in ./pendingWrites.ts. Its one job is to block the
// load effect's wholesale state replacement while a write is in flight or a
// failed one hasn't been followed by a success — without it, a write that
// failed (offline, expired token, RLS rejection — repository.ts logs these to
// the console and nothing else) would be silently erased the next time a load
// succeeds and overwrites local state with the cloud's version.

export function StoreProvider({ children }: { children: ReactNode }) {
  const { user, loading: authLoading } = useAuth();
  const userId = user?.id ?? null;
  const cloudEnabled = isSupabaseConfigured();

  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [pendingChecklist, setPendingChecklist] = useState<MonthlyPending>({});
  const [portfolioSnapshots, setPortfolioSnapshots] = useState<PortfolioSnapshot[]>([]);
  const [importBatches, setImportBatches] = useState<ImportBatch[]>([]);
  const [importHistorySync, setImportHistorySync] = useState<"local" | "cloud" | "local-only">("local");
  const [grind, setGrind] = useState<GrindState>(EMPTY_GRIND);
  const [blueprintSettings, setBlueprintSettings] = useState<BlueprintSettings>(DEFAULT_BLUEPRINT);
  const [customCategories, setCustomCategories] =
    useState<CustomCategories>(DEFAULT_CUSTOM_CATEGORIES);
  const [customAccountModes, setCustomAccountModes] = useState<AccountMode[]>([]);
  const [customBrokerPartitions, setCustomBrokerPartitions] = useState<BrokerPartition[]>([]);
  const [hiddenDefaultCategories, setHiddenDefaultCategories] =
    useState<CustomCategories>(EMPTY_HIDDEN_CATEGORIES);
  const [hiddenDefaultAccountIds, setHiddenDefaultAccountIds] = useState<string[]>([]);
  const [hiddenDefaultPartitionIds, setHiddenDefaultPartitionIds] = useState<string[]>([]);
  const [customObligations, setCustomObligations] = useState<CustomObligation[]>([]);
  const [customObligationsPending, setCustomObligationsPending] = useState<Record<string, boolean>>(
    {},
  );
  const [projectionSettings, setProjectionSettings] =
    useState<ProjectionSettings>(DEFAULT_PROJECTION_SETTINGS);
  const [milestones, setMilestones] = useState<Milestone[]>([...DEFAULT_MILESTONES]);
  const [showPersonalQuotes, setShowPersonalQuotesState] = useState(false);
  const [enableFnoTracking, setEnableFnoTrackingState] = useState(false);
  const [hasCompletedTour, setHasCompletedTourState] = useState(false);
  // Runtime-only — never persisted to localStorage or synced to Supabase.
  // See loadDemoData/exitSandboxMode and demoBackupRef below.
  const [isSandboxMode, setIsSandboxMode] = useState(false);
  // Always starts false and reads localStorage after mount: SSR has no
  // localStorage, so initializing from it lazily would make the server and
  // first client render disagree on the blur classes (hydration mismatch).
  const [isStealthMode, setIsStealthMode] = useState(false);
  // Same SSR-hydration-mismatch reasoning as isStealthMode.
  const [isOwnerUnlocked, setIsOwnerUnlockedState] = useState(false);

  useEffect(() => {
    try {
      setIsStealthMode(localStorage.getItem(STEALTH_KEY) === "true");
    } catch {
      // Ignore — stealth simply stays off this session.
    }
    setIsOwnerUnlockedState(readOwnerUnlocked());
  }, []);

  // Onboarding flag. UNLIKE isStealthMode, this IS owner-scoped: read once
  // more inside the load effect below (right after clearLocalCache(), never
  // on a bare mount-only effect) so signing out of one identity and into
  // another on the same tab doesn't leave the PREVIOUS identity's flag
  // stuck true — StoreProvider never remounts across sign-in/out, so a
  // mount-only read would otherwise go stale for the rest of the tab's life.
  const [onboardingCompleted, setOnboardingCompleted] = useState(false);

  // Starts false (assume online) and corrects on mount: navigator.onLine
  // doesn't exist during SSR, and "online" is the overwhelmingly common case
  // for a fresh load anyway, so there's nothing jarring to correct visually.
  const [isOffline, setIsOffline] = useState(false);
  useEffect(() => {
    setIsOffline(!navigator.onLine);
    const onOnline = () => setIsOffline(false);
    const onOffline = () => setIsOffline(true);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const [installPromptEvent, setInstallPromptEvent] = useState<BeforeInstallPromptEvent | null>(
    null,
  );
  const [isAppInstalled, setIsAppInstalled] = useState(false);
  useEffect(() => {
    setIsAppInstalled(isRunningStandalone());
    const onBeforeInstallPrompt = (e: Event) => {
      // Suppress the browser's own mini-infobar — the app decides when/where
      // to offer installation (the banner, and Settings' install button).
      e.preventDefault();
      setInstallPromptEvent(e as BeforeInstallPromptEvent);
    };
    const onAppInstalled = () => {
      setIsAppInstalled(true);
      setInstallPromptEvent(null);
    };
    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    window.addEventListener("appinstalled", onAppInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
      window.removeEventListener("appinstalled", onAppInstalled);
    };
  }, []);

  const owner = userId ?? LOCAL_OWNER;

  /**
   * Which identity's load has fully completed — null until then, and re-armed
   * (via `owner` changing) on every sign-in/sign-out.
   *
   * This is owner-scoped rather than a bare boolean because StoreProvider
   * stays mounted across sign-in: on the commit where `userId` flips, a bare
   * "have we ever hydrated" flag would still read true from the PREVIOUS
   * identity's completed load, letting the settings/pending remote-sync
   * effects below fire — with state that is either the previous user's, or
   * this device's pre-login local defaults — against the NEWLY authenticated
   * account, before that account's own data has even been fetched. Comparing
   * against the current `owner` makes those effects correctly see "not yet
   * hydrated for THIS identity" during that transition.
   */
  const [hydratedOwner, setHydratedOwner] = useState<string | null>(null);
  const hydrated = hydratedOwner === owner;

  /** Latest state, readable from mutation closures without re-subscribing effects. */
  const stateRef = useRef({
    trades, grind, milestones, isSandboxMode, transactions, portfolioSnapshots, importBatches,
  });
  stateRef.current = {
    trades, grind, milestones, isSandboxMode, transactions, portfolioSnapshots, importBatches,
  };

  /**
   * Snapshot of every slice loadDemoData() overwrites, captured right before
   * it does so — exitSandboxMode() restores from this and clears it. A ref
   * (not state) because it's write-once/read-once bookkeeping the UI never
   * renders from directly.
   */
  const demoBackupRef = useRef<{
    transactions: Transaction[];
    trades: Trade[];
    portfolioSnapshots: PortfolioSnapshot[];
    blueprintSettings: BlueprintSettings;
    projectionSettings: ProjectionSettings;
    milestones: Milestone[];
    enableFnoTracking: boolean;
  } | null>(null);

  /**
   * Set by every mutator; cleared at the start of each load. Guards the
   * "cloud wins" replacement below from silently discarding an edit the user
   * made during the load's network round-trip — that fetch's snapshot
   * necessarily predates any such edit, so applying it afterward would erase
   * the edit from state and then, once `hydrated` flips, from localStorage too.
   */
  const localWriteDuringLoadRef = useRef(false);
  const markLocalWrite = () => {
    localWriteDuringLoadRef.current = true;
  };

  /**
   * Live sync target, or null when running local-only (offline/unauthenticated/
   * unconfigured) OR while the demo sandbox is active — this single guard is
   * what keeps every mutator's remote write, plus both remote-sync effects
   * below, from ever pushing demo data to the user's real Supabase rows.
   */
  const getSync = (): { client: FinStrideClient; userId: string } | null => {
    if (isSandboxMode || !cloudEnabled || !userId) return null;
    const client = getSupabaseBrowserClient();
    return client ? { client, userId } : null;
  };

  /**
   * Best-effort cloud copy of an import batch. Deliberately NOT a
   * trackedWrite: before migration 0009 the table doesn't exist, and that
   * expected failure must not flag local data as "unsynced" (which would
   * hold off every future cloud load). The batch is always kept locally.
   */
  const persistBatchToCloud = (batch: ImportBatch) => {
    const sync = getSync();
    if (!sync) return;
    void saveImportBatchToCloud(batch, sync.userId, (row) => upsertImportBatchRow(sync.client, row)).then(
      (result) => {
        if (result === "local-only") setImportHistorySync("local-only");
        else if (result === "cloud") setImportHistorySync("cloud");
        else console.warn("[finstride/db] import history sync failed — kept locally");
      },
    );
  };

  // ── Load / sync ──────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    localWriteDuringLoadRef.current = false;

    void (async () => {
      // The demo sandbox is active — never let a re-fetch (e.g. a sign-out/
      // sign-in that happens mid-demo) clobber the demo bundle with real
      // cloud data or stamp cache ownership against it. stateRef, not the
      // isSandboxMode closure variable, because this effect's dependency
      // array doesn't include isSandboxMode and would otherwise see a stale
      // value from whenever it last actually re-ran.
      if (stateRef.current.isSandboxMode) return;

      const identity = userId ?? LOCAL_OWNER;
      const priorOwner = cloudEnabled ? readCacheOwner() : LOCAL_OWNER;
      // An in-flight count left by a page that closed mid-write would
      // otherwise never reach zero — fold it into the "unsynced" flag.
      recoverInterruptedWrites();

      // Cross-tenant guard: if this browser's cache belongs to a different
      // Supabase user, drop it rather than rendering — or worse, uploading —
      // one person's finances under another's account.
      if (cloudEnabled && priorOwner !== LOCAL_OWNER && priorOwner !== identity) {
        clearLocalCache();
      }

      // Re-sync onboardingCompleted for THIS identity now, after any clear
      // above has run — must happen here, not in a bare mount-only effect,
      // or a previous identity's completed-onboarding flag (still true in
      // React state) would silently suppress the wizard for a genuinely
      // new identity signing into this same tab.
      try {
        setOnboardingCompleted(localStorage.getItem(ONBOARDING_KEY) === "true");
      } catch {
        setOnboardingCompleted(false);
      }

      // Local first: instant paint, and the only source when offline.
      const local = readLocalState();
      if (cancelled) return;
      setTransactions(local.transactions);
      setTrades(local.trades);
      setPortfolioSnapshots(local.portfolioSnapshots);
      // Import history: local first; the cloud copy (if migration 0009 is
      // applied) is merged in by its own soft effect once hydrated.
      setImportBatches(readLocalImportBatches());
      setImportHistorySync("local");
      setGrind(local.grind);
      setBlueprintSettings(local.blueprint);
      setShowPersonalQuotesState(local.showPersonalQuotes);
      setEnableFnoTrackingState(local.enableFnoTracking);
      setHasCompletedTourState(local.hasCompletedTour);
      setCustomAccountModes(local.customAccountModes);
      setCustomBrokerPartitions(local.customBrokerPartitions);
      setCustomCategories({
        income: local.customIncomeCategories,
        expense: local.customExpenseCategories,
      });
      setHiddenDefaultCategories(local.hiddenDefaultCategories);
      setHiddenDefaultAccountIds(local.hiddenDefaultAccountIds);
      setHiddenDefaultPartitionIds(local.hiddenDefaultPartitionIds);
      setPendingChecklist(local.pending);
      setCustomObligations(local.customObligations);
      setCustomObligationsPending(local.customObligationsPending);
      setProjectionSettings(local.projectionSettings);
      setMilestones(local.milestones);

      // Auth is still resolving — the initial getSession() restore, or an
      // active OAuth code exchange on /auth/callback. `userId` here could be
      // a stale localStorage-mirrored value (AuthProvider paints from it
      // optimistically before its own check resolves) or about to change
      // again the moment the exchange finishes. Fetching remote data against
      // either is exactly the race that produced 401s: the request goes out
      // before the client's in-memory session is the authoritative one. Do
      // nothing remote yet — re-run (authLoading is a dependency below) once
      // auth settles, with whatever userId turns out to be the authoritative
      // one. The local snapshot already applied above still paints instantly,
      // so this adds no visible delay for the common (already-signed-in) case.
      if (authLoading) return;

      const client = cloudEnabled && userId ? getSupabaseBrowserClient() : null;
      if (!client || !userId) {
        // Local-only session (offline / unauthenticated / Supabase not
        // configured) — safe to stamp ownership unconditionally, nothing
        // remote is at risk of being mis-attributed.
        if (cloudEnabled) writeCacheOwner(identity);
        if (!cancelled) setHydratedOwner(identity);
        return;
      }

      const fetchResult = await fetchAllUserData(client, userId, currentMonthKey());
      if (cancelled) return;

      if (!fetchResult.bundle) {
        // Read failed (network, RLS, expired token, Supabase outage).
        // Deliberately do NOT stamp the cache owner or touch the migration
        // flag here — both must only ever be set once we've gotten a real
        // answer from the cloud, or a single transient failure permanently
        // poisons the "empty cloud vs. real local data" migration gate and
        // the cross-tenant clear on every subsequent load. Keep running on
        // the local snapshot already applied above for this session.
        //
        // authError (fetchAllUserData already attempted a silent
        // refreshSession() and it didn't help) means this is an expected
        // background condition — a session that quietly expired, or hasn't
        // been established yet on this tab — not a surprising connectivity
        // failure, so it's deliberately silent rather than alarming the user
        // with a toast over something that just means "sign in again".
        if (!fetchResult.authError) {
          toast.error("Couldn't reach the cloud — showing your last saved data.");
        }
        if (!cancelled) setHydratedOwner(identity);
        return;
      }
      const remote = fetchResult.bundle;

      const firstLoginWithLocalData =
        isBundleEmpty(remote) &&
        localStateHasData(local) &&
        priorOwner === LOCAL_OWNER &&
        !hasMigrated(userId);

      if (firstLoginWithLocalData) {
        // Pre-auth data on this device, empty cloud account: push it up and
        // keep the state we already applied (it is exactly what was sent).
        const result = await migrateLocalDataToSupabase(client, userId, local, currentMonthKey());
        if (cancelled) return;
        if (result.failures === 0) {
          markMigrated(userId);
          writeCacheOwner(identity);
        } else {
          // Partial failure: leave both the migration flag and the cache
          // owner unset. priorOwner stays LOCAL_OWNER, so the NEXT load
          // re-opens this exact branch and retries — instead of falling
          // through to "cloud wins" and deleting the rows that never made it
          // for merely being absent remotely.
          toast.error(
            `${result.failures} item(s) didn't sync to the cloud yet — will retry next time you're online.`,
          );
        }
      } else if (localWriteDuringLoadRef.current) {
        // An edit landed locally while this fetch was in flight — trust it
        // over this now-stale snapshot instead of silently discarding it.
        // The read itself succeeded, so ownership bookkeeping is still accurate.
        writeCacheOwner(identity);
      } else if (hasUnsyncedWrites()) {
        // A write from THIS or an earlier (possibly offline) session is still
        // in flight or failed. Applying "cloud wins" now would silently delete
        // exactly those rows, since the cloud never received them — keep
        // local authoritative until a later write succeeds and clears the
        // flag, rather than trusting a read that's known to be incomplete.
        toast.error("Some earlier changes haven't synced yet — keeping your local copy for now.");
        writeCacheOwner(identity);
      } else {
        // Cloud is the source of truth for an authenticated user.
        setTransactions(remote.transactions);
        setTrades(remote.trades);
        setPortfolioSnapshots(remote.portfolioSnapshots);
        setGrind(remote.grind);
        if (remote.settings) {
          setBlueprintSettings(remote.settings.blueprint);
          // Clamped by the owner-unlock gate — see readOwnerUnlocked()'s doc
          // comment. Without this, unlocking + toggling on one device would
          // silently turn personal quotes on for every other device/session
          // that syncs this account, with no PIN check on the receiving side.
          setShowPersonalQuotesState(remote.settings.showPersonalQuotes && readOwnerUnlocked());
          setEnableFnoTrackingState(remote.settings.enableFnoTracking);
          setHasCompletedTourState(remote.settings.hasCompletedTour);
          setCustomAccountModes(remote.settings.customAccountModes);
          setCustomBrokerPartitions(remote.settings.customBrokerPartitions);
          setCustomCategories({
            income: remote.settings.customIncomeCategories,
            expense: remote.settings.customExpenseCategories,
          });
          setHiddenDefaultCategories(remote.settings.hiddenDefaultCategories);
          setHiddenDefaultAccountIds(remote.settings.hiddenDefaultAccountIds);
          setHiddenDefaultPartitionIds(remote.settings.hiddenDefaultPartitionIds);
          setProjectionSettings(remote.settings.projectionSettings);
        }
        setPendingChecklist(remote.pending ?? {});
        // null means the read failed (see RemoteBundle.milestones) — keep
        // whatever readLocalState() already applied earlier in this effect
        // rather than blanking the user's milestones to an empty list.
        if (remote.milestones !== null) setMilestones(remote.milestones);
        writeCacheOwner(identity);
      }

      if (!cancelled) setHydratedOwner(identity);
    })();

    return () => {
      cancelled = true;
    };
  }, [userId, cloudEnabled, authLoading]);

  // ── Persist effects (localStorage = offline cache + local-only store) ────
  // All gated on `hydrated` so they never write pre-load empty state over real data.
  useEffect(() => {
    // !isSandboxMode on every slice loadDemoData()/exitSandboxMode() touches —
    // see getSync()'s doc comment for the matching guard on remote writes.
    if (hydrated && !isSandboxMode) localStorage.setItem(TX_KEY, JSON.stringify(transactions));
  }, [hydrated, transactions, isSandboxMode]);

  useEffect(() => {
    if (hydrated && !isSandboxMode) localStorage.setItem(TR_KEY, JSON.stringify(trades));
  }, [hydrated, trades, isSandboxMode]);

  useEffect(() => {
    if (!hydrated) return;
    const allPending = loadAllPending();
    allPending[currentMonthKey()] = pendingChecklist;
    localStorage.setItem(PENDING_KEY, JSON.stringify(allPending));
  }, [hydrated, pendingChecklist]);

  useEffect(() => {
    if (hydrated && !isSandboxMode) localStorage.setItem(SNAP_KEY, JSON.stringify(portfolioSnapshots));
  }, [hydrated, portfolioSnapshots, isSandboxMode]);

  useEffect(() => {
    if (!hydrated || isSandboxMode) return;
    try {
      localStorage.setItem(
        IMPORT_BATCHES_KEY,
        JSON.stringify(importBatches.slice(0, MAX_LOCAL_IMPORT_BATCHES)),
      );
    } catch {
      // Storage full/blocked — history still lives in memory for this session.
    }
  }, [hydrated, importBatches, isSandboxMode]);

  // Import history from the cloud — a SOFT read, separate from the main load:
  // before migration 0009 the table doesn't exist, which must never affect
  // the rest of the user's data. Missing table → "local-only" (the History
  // tab says so); any other failure just keeps the local copy.
  useEffect(() => {
    if (!hydrated || isSandboxMode || !cloudEnabled || !userId) return;
    const client = getSupabaseBrowserClient();
    if (!client) return;
    let cancelled = false;
    void (async () => {
      try {
        const { rows, error } = await fetchImportBatchRows(client, userId, MAX_LOCAL_IMPORT_BATCHES);
        if (cancelled) return;
        if (error) {
          if (isMissingSchemaError(error)) setImportHistorySync("local-only");
          return;
        }
        setImportHistorySync("cloud");
        setImportBatches((local) =>
          mergeImportBatches(local, (rows ?? []).map(rowToImportBatch)).slice(0, MAX_LOCAL_IMPORT_BATCHES),
        );
      } catch {
        // Network failure — the local history stands.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hydrated, isSandboxMode, cloudEnabled, userId]);

  useEffect(() => {
    if (hydrated) localStorage.setItem(GRIND_KEY, JSON.stringify(grind));
  }, [hydrated, grind]);

  useEffect(() => {
    if (hydrated && !isSandboxMode) localStorage.setItem(BLUEPRINT_KEY, JSON.stringify(blueprintSettings));
  }, [hydrated, blueprintSettings, isSandboxMode]);

  useEffect(() => {
    if (hydrated) localStorage.setItem(CATEGORIES_KEY, JSON.stringify(customCategories));
  }, [hydrated, customCategories]);

  useEffect(() => {
    if (hydrated)
      localStorage.setItem(CUSTOM_ACCOUNT_MODES_KEY, JSON.stringify(customAccountModes));
  }, [hydrated, customAccountModes]);

  useEffect(() => {
    if (hydrated)
      localStorage.setItem(CUSTOM_BROKER_PARTITIONS_KEY, JSON.stringify(customBrokerPartitions));
  }, [hydrated, customBrokerPartitions]);

  useEffect(() => {
    if (hydrated) localStorage.setItem(HIDDEN_CATEGORIES_KEY, JSON.stringify(hiddenDefaultCategories));
  }, [hydrated, hiddenDefaultCategories]);

  useEffect(() => {
    if (hydrated) localStorage.setItem(HIDDEN_ACCOUNT_IDS_KEY, JSON.stringify(hiddenDefaultAccountIds));
  }, [hydrated, hiddenDefaultAccountIds]);

  useEffect(() => {
    if (hydrated)
      localStorage.setItem(HIDDEN_PARTITION_IDS_KEY, JSON.stringify(hiddenDefaultPartitionIds));
  }, [hydrated, hiddenDefaultPartitionIds]);

  useEffect(() => {
    if (hydrated) localStorage.setItem(SHOW_PERSONAL_QUOTES_KEY, String(showPersonalQuotes));
  }, [hydrated, showPersonalQuotes]);

  useEffect(() => {
    if (hydrated && !isSandboxMode) localStorage.setItem(ENABLE_FNO_TRACKING_KEY, String(enableFnoTracking));
  }, [hydrated, enableFnoTracking, isSandboxMode]);

  useEffect(() => {
    if (hydrated) localStorage.setItem(HAS_COMPLETED_TOUR_KEY, String(hasCompletedTour));
  }, [hydrated, hasCompletedTour]);

  useEffect(() => {
    if (hydrated) localStorage.setItem(CUSTOM_OBLIGATIONS_KEY, JSON.stringify(customObligations));
  }, [hydrated, customObligations]);

  useEffect(() => {
    if (!hydrated) return;
    const all = loadAllCustomObligationsPending();
    all[currentMonthKey()] = customObligationsPending;
    localStorage.setItem(CUSTOM_OBLIGATIONS_PENDING_KEY, JSON.stringify(all));
  }, [hydrated, customObligationsPending]);

  useEffect(() => {
    if (hydrated && !isSandboxMode)
      localStorage.setItem(PROJECTION_SETTINGS_KEY, JSON.stringify(projectionSettings));
  }, [hydrated, projectionSettings, isSandboxMode]);

  useEffect(() => {
    if (hydrated && !isSandboxMode) localStorage.setItem(MILESTONES_KEY, JSON.stringify(milestones));
  }, [hydrated, milestones, isSandboxMode]);

  // ── Remote sync for the single-row tables ────────────────────────────────
  // Settings live in one row, so the whole bundle is upserted whenever any
  // part changes — simpler and cheaper than threading a write through each
  // individual settings mutation.
  useEffect(() => {
    if (!hydrated) return;
    const sync = getSync();
    if (!sync) return;
    trackedWrite(
      dbUpsertSettings(sync.client, sync.userId, {
        blueprint: blueprintSettings,
        showPersonalQuotes,
        enableFnoTracking,
        customAccountModes,
        customBrokerPartitions,
        customIncomeCategories: customCategories.income,
        customExpenseCategories: customCategories.expense,
        hiddenDefaultCategories,
        hiddenDefaultAccountIds,
        hiddenDefaultPartitionIds,
        projectionSettings,
        hasCompletedTour,
      }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    hydrated,
    userId,
    cloudEnabled,
    blueprintSettings,
    showPersonalQuotes,
    enableFnoTracking,
    customAccountModes,
    customBrokerPartitions,
    customCategories,
    hiddenDefaultCategories,
    hiddenDefaultAccountIds,
    hiddenDefaultPartitionIds,
    projectionSettings,
    hasCompletedTour,
  ]);

  useEffect(() => {
    if (!hydrated) return;
    const sync = getSync();
    if (!sync) return;
    trackedWrite(upsertPendingObligations(sync.client, sync.userId, currentMonthKey(), pendingChecklist));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, userId, cloudEnabled, pendingChecklist]);

  // ── Derived values ───────────────────────────────────────────────────────
  // Every merged list below EXCLUDES defaults the user has deleted (tracked in
  // the hiddenDefault* tombstone lists) — without that filter, a "deleted"
  // default just gets spliced right back in by DEFAULT_*, which is exactly the
  // bug this exclusion exists to prevent (see addCategory/deleteCategory etc.).
  // These are declared FIRST because the totals below resolve against them.
  const incomeCategories = [
    ...DEFAULT_INCOME_CATEGORIES.filter((c) => !hiddenDefaultCategories.income.includes(c)),
    ...customCategories.income,
  ];
  const expenseCategories = [
    ...DEFAULT_EXPENSE_CATEGORIES.filter((c) => !hiddenDefaultCategories.expense.includes(c)),
    ...customCategories.expense,
  ];

  const accountModes: AccountMode[] = [
    ...DEFAULT_ACCOUNT_MODES.filter((a) => !hiddenDefaultAccountIds.includes(a.id)),
    ...customAccountModes,
  ];
  const brokerPartitions: BrokerPartition[] = [
    ...DEFAULT_BROKER_PARTITIONS.filter((p) => !hiddenDefaultPartitionIds.includes(p.id)),
    ...customBrokerPartitions,
  ];

  const bankAccounts = accountModes.filter((a) => a.type === "bank");

  // Every account whose TYPE is a credit card, not the one built-in account
  // that happens to be named "Credit Card". Matching that literal id was
  // correct only while payment modes were flat strings — under the relational
  // model the whole point is that users add their real cards ("Amazon Pay",
  // "HDFC Regalia"), and an id-match silently excluded every one of them from
  // the outstanding total while the tile still claimed to show "all logged
  // card spends". The built-in "Credit Card" account is also deletable, which
  // would have pinned this to 0 forever.
  const creditCardAccountIds = new Set(
    accountModes.filter((a) => a.type === "credit_card").map((a) => a.id),
  );
  const creditCardDues = transactions
    .filter((t) => t.type === "expense" && creditCardAccountIds.has(t.account))
    .reduce((sum, t) => sum + t.amount, 0);

  // Latest value per partition, derived straight from recorded snapshots — works
  // for any partition (default or custom), not just an enumerated list.
  const latestSnapshotValues = (() => {
    // portfolioSnapshots is newest-inserted-first (addPortfolioSnapshots prepends),
    // so on an exact snapshotDate tie (e.g. re-entering today's value to correct a
    // mistake) the FIRST occurrence encountered here is the most recent edit —
    // strict `>` preserves that instead of letting a later (older) tie overwrite it.
    const latest = new Map<string, PortfolioSnapshot>();
    for (const s of portfolioSnapshots) {
      const existing = latest.get(s.brokerPartition);
      if (!existing || s.snapshotDate > existing.snapshotDate) {
        latest.set(s.brokerPartition, s);
      }
    }
    const result: Partial<Record<PartitionId, number>> = {};
    for (const [key, snap] of latest) result[key] = snap.currentValue;
    return result;
  })();

  const riskCapCapital = latestSnapshotValues[blueprintSettings.riskCapPartition] ?? 0;

  // Same "sum every partition's latest snapshot" reduce analytics.tsx uses for
  // its Total Capital figure — kept here too since the Wealth page's
  // projection engine needs it as a plain number, not JSX.
  const currentNetWorth = Object.values(latestSnapshotValues).reduce<number>(
    (sum, v) => sum + (v ?? 0),
    0,
  );

  const partitionLabel = (id: string): string =>
    brokerPartitions.find((p) => p.id === id)?.name ?? id;

  // Passes the full list so linkedBankId resolves — an unknown id (a deleted
  // account still referenced by an old transaction) falls back to the raw id.
  const accountLabel = (id: string): string => {
    const a = accountModes.find((m) => m.id === id);
    return a ? formatAccountLabel(a, accountModes) : id;
  };

  const toggleObligation = (key: ObligationKey) => {
    markLocalWrite();
    setPendingChecklist((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // ── Context value ────────────────────────────────────────────────────────
  const value: StoreCtx = {
    transactions,
    trades,
    creditCardDues,
    pendingChecklist,
    portfolioSnapshots,
    latestSnapshotValues,
    riskCapCapital,
    currentNetWorth,
    blueprintSettings,
    updateBlueprintSettings: (patch) => {
      markLocalWrite();
      setBlueprintSettings((prev) => ({ ...prev, ...patch }));
    },
    projectionSettings,
    updateProjectionSettings: (patch) => {
      markLocalWrite();
      setProjectionSettings((prev) => ({ ...prev, ...patch }));
    },
    milestones,
    addMilestone: ({
      name,
      targetAmount,
      targetType,
      itemCost,
      allocationPercent,
      isFinanced,
      totalAssetCost,
      downpaymentAmount,
    }) => {
      const trimmed = name.trim();
      if (!trimmed || !(targetAmount > 0)) return;
      const isAffordability = targetType !== "net_worth";
      const financed = isAffordability && isFinanced === true;
      // Never persist a 0/negative cost/percent field — that's not a
      // meaningful "no value", it's invalid input, and downstream display
      // (categoryPillText, the Cost:/Asset:/DP: subtext) treats "field is a
      // number" as "field is meaningful," so a stray 0 would render as a
      // real (wrong) figure instead of correctly omitting the line.
      const safeDownpayment =
        financed && downpaymentAmount !== undefined && downpaymentAmount > 0 ? downpaymentAmount : undefined;
      markLocalWrite();
      const row: Milestone = {
        id: crypto.randomUUID(),
        name: trimmed,
        targetAmount,
        targetType,
        // When financed, itemCost always MIRRORS downpaymentAmount — the
        // safety multiplier evaluates against real out-of-pocket cash, never
        // the full asset price. Enforced here (not just in the modal) so the
        // two can never drift out of sync.
        itemCost: financed
          ? safeDownpayment
          : isAffordability && itemCost !== undefined && itemCost > 0
            ? itemCost
            : undefined,
        allocationPercent:
          isAffordability && allocationPercent !== undefined && allocationPercent > 0
            ? allocationPercent
            : undefined,
        isFinanced: financed,
        totalAssetCost: financed && totalAssetCost !== undefined && totalAssetCost > 0 ? totalAssetCost : undefined,
        downpaymentAmount: safeDownpayment,
        isCustom: true,
      };
      setMilestones((prev) => [...prev, row]);
      const sync = getSync();
      if (sync) trackedWrite(dbUpsertMilestone(sync.client, sync.userId, row));
    },
    updateMilestone: (id, updates) => {
      const existing = stateRef.current.milestones.find((m) => m.id === id);
      if (!existing || !existing.isCustom) return false;
      if (updates.name !== undefined && !updates.name.trim()) return false;
      if (updates.targetAmount !== undefined && !(updates.targetAmount > 0)) return false;
      markLocalWrite();
      const merged = {
        ...existing,
        ...updates,
        name: updates.name !== undefined ? updates.name.trim() : existing.name,
      };
      const isAffordability = merged.targetType !== "net_worth";
      const financed = isAffordability && merged.isFinanced === true;
      const safeDownpayment =
        financed && merged.downpaymentAmount !== undefined && merged.downpaymentAmount > 0
          ? merged.downpaymentAmount
          : undefined;
      const next: Milestone = {
        ...merged,
        itemCost: financed
          ? safeDownpayment
          : isAffordability && merged.itemCost !== undefined && merged.itemCost > 0
            ? merged.itemCost
            : undefined,
        allocationPercent:
          isAffordability && merged.allocationPercent !== undefined && merged.allocationPercent > 0
            ? merged.allocationPercent
            : undefined,
        isFinanced: financed,
        totalAssetCost:
          financed && merged.totalAssetCost !== undefined && merged.totalAssetCost > 0
            ? merged.totalAssetCost
            : undefined,
        downpaymentAmount: safeDownpayment,
      };
      setMilestones((prev) => prev.map((m) => (m.id === id ? next : m)));
      const sync = getSync();
      if (sync) trackedWrite(dbUpsertMilestone(sync.client, sync.userId, next));
      return true;
    },
    deleteMilestone: (id) => {
      markLocalWrite();
      setMilestones((prev) => prev.filter((m) => m.id !== id));
      const sync = getSync();
      if (sync) trackedWrite(deleteMilestoneRow(sync.client, sync.userId, id));
    },
    incomeCategories,
    expenseCategories,
    addCategory: (type, name) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const defaults = type === "income" ? DEFAULT_INCOME_CATEGORIES : DEFAULT_EXPENSE_CATEGORIES;
      // Re-adding a name that matches a previously-deleted default restores
      // (un-hides) that default rather than creating a redundant custom entry
      // with the same identity.
      const restoredDefault = defaults.find((c) => c.toLowerCase() === trimmed.toLowerCase());
      if (restoredDefault && hiddenDefaultCategories[type].includes(restoredDefault)) {
        markLocalWrite();
        setHiddenDefaultCategories((prev) => ({
          ...prev,
          [type]: prev[type].filter((c) => c !== restoredDefault),
        }));
        return;
      }
      const all = type === "income" ? incomeCategories : expenseCategories;
      if (all.some((c) => c.toLowerCase() === trimmed.toLowerCase())) return; // already on the (visible) list
      markLocalWrite();
      setCustomCategories((prev) => ({ ...prev, [type]: [...prev[type], trimmed] }));
    },
    deleteCategory: (type, name) => {
      // 100% deletable — including defaults. Categories are plain strings with
      // no structural FK, so deleting one that's still used by existing
      // transactions is harmless: those rows simply keep their old category
      // string and stop appearing in the add-transaction dropdown's options.
      //
      // A default isn't a member of customCategories (it lives in the
      // DEFAULT_INCOME_CATEGORIES/DEFAULT_EXPENSE_CATEGORIES constant instead),
      // so "deleting" one can't mean filtering it out of a list it was never
      // in — it has to be recorded in the hiddenDefaultCategories tombstone
      // list, which incomeCategories/expenseCategories subtract out above.
      markLocalWrite();
      const defaults = type === "income" ? DEFAULT_INCOME_CATEGORIES : DEFAULT_EXPENSE_CATEGORIES;
      if (defaults.includes(name)) {
        setHiddenDefaultCategories((prev) =>
          prev[type].includes(name) ? prev : { ...prev, [type]: [...prev[type], name] },
        );
      } else {
        setCustomCategories((prev) => ({
          ...prev,
          [type]: prev[type].filter((c) => c !== name),
        }));
      }
    },
    renameCategory: (type, oldName, newName) => {
      const trimmed = newName.trim();
      if (!trimmed) return false;
      const isCustom = customCategories[type].includes(oldName);
      if (!isCustom) return false; // defaults have no custom-list entry to rename in place
      const all = type === "income" ? incomeCategories : expenseCategories;
      if (all.some((c) => c.toLowerCase() === trimmed.toLowerCase() && c !== oldName)) return false;
      markLocalWrite();
      setCustomCategories((prev) => ({
        ...prev,
        [type]: prev[type].map((c) => (c === oldName ? trimmed : c)),
      }));
      return true;
    },
    accountModes,
    bankAccounts,
    addAccountMode: (name, type, opts) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      // Re-adding a name that matches a previously-deleted default restores
      // (un-hides) the ORIGINAL default — by its canonical id/casing — rather
      // than creating a redundant custom entry with a near-duplicate identity.
      const restoredDefault = DEFAULT_ACCOUNT_MODES.find(
        (a) => a.id.toLowerCase() === trimmed.toLowerCase(),
      );
      if (restoredDefault && hiddenDefaultAccountIds.includes(restoredDefault.id)) {
        markLocalWrite();
        const wantsOverride = !!(opts?.linkedBankId || opts?.channelLabel);
        if (!wantsOverride) {
          // Plain restore — un-hide the built-in and we're done.
          setHiddenDefaultAccountIds((prev) => prev.filter((id) => id !== restoredDefault.id));
          return;
        }
        // The caller supplied a link/channel, but the BUILT-IN definition has
        // neither, so a plain un-hide would silently drop them. Instead leave
        // the default tombstoned and add a custom entry under the SAME id
        // carrying the extras. Exactly one entry with that id ends up in the
        // merged list — un-hiding as well would produce a duplicate id.
        const linkable = isLinkableType(restoredDefault.type);
        setCustomAccountModes((prev) =>
          prev.some((a) => a.id === restoredDefault.id)
            ? prev
            : [
                ...prev,
                {
                  ...restoredDefault,
                  linkedBankId:
                    linkable &&
                    opts?.linkedBankId &&
                    bankAccounts.some((b) => b.id === opts.linkedBankId)
                      ? opts.linkedBankId
                      : undefined,
                  channelLabel: opts?.channelLabel?.trim() || undefined,
                },
              ],
        );
        return;
      }
      // Cross-namespace guard: bank/cash account ids share the snapshot-target
      // id namespace with broker partitions (see getSnapshotTargets), and a
      // colliding account would lose the dedup — silently never becoming a
      // snapshot target at all. Reject the collision up front instead. (The
      // built-in "Cash"/"Cash" pair is the one sanctioned collision; it's
      // handled by the restore path above and the dedup itself.)
      if (
        (type === "bank" || type === "cash") &&
        brokerPartitions.some((p) => p.id.toLowerCase() === trimmed.toLowerCase())
      ) {
        return;
      }
      // Only cards and UPI handles are funded by a bank; silently ignore a
      // link on anything else rather than persisting a field that would never
      // be read but would show up in exports and confuse the next reader.
      const linkable = isLinkableType(type);
      const linkedBankId =
        linkable && opts?.linkedBankId && bankAccounts.some((b) => b.id === opts.linkedBankId)
          ? opts.linkedBankId
          : undefined;
      // A name is only a duplicate when it's paired with the SAME funding bank
      // (or "no bank" on both sides) — "GPay via HDFC" and "GPay via ICICI" are
      // two distinct real-world accounts that happen to share a display name,
      // not the same account typed twice. Case-insensitive so a differently-
      // cased retype ("bank account" vs "Bank Account") still counts as a match.
      const isDuplicate = accountModes.some(
        (a) =>
          a.name.toLowerCase() === trimmed.toLowerCase() &&
          (a.linkedBankId ?? "") === (linkedBankId ?? ""),
      );
      if (isDuplicate) return;
      markLocalWrite();
      setCustomAccountModes((prev) => [
        ...prev,
        {
          id: uniqueAccountId(linkedBankId ? `${trimmed}::${linkedBankId}` : trimmed, accountModes),
          name: trimmed,
          type,
          linkedBankId,
          channelLabel: opts?.channelLabel?.trim() || undefined,
        },
      ]);
    },
    deleteAccountMode: (id) => {
      // Block deletion while transactions still reference this account — every
      // account-scoped view (ledger table/cards, credit-card-dues total) reads
      // from accountModes, so deleting it out from under existing data would
      // orphan that data: still summed into totals, but unlabeled everywhere else.
      // Portfolio snapshots can reference bank/cash accounts too (they're
      // snapshot targets — see getSnapshotTargets), so a snapshot reference
      // blocks deletion for the same reason deleteBrokerPartition's does — but
      // ONLY when this account is the target those snapshots actually resolve
      // to. A non-bank/cash account is never a target, and a same-id broker
      // partition wins the getSnapshotTargets dedup (the built-in "Cash" ships
      // as both), in which case the PARTITION owns the reference and
      // deleteBrokerPartition already guards it — blocking the account too
      // would force deleting real snapshot data just to remove an unused
      // payment mode.
      const account = accountModes.find((a) => a.id === id);
      const ownsSnapshotTarget =
        (account?.type === "bank" || account?.type === "cash") &&
        // Case-insensitive to mirror getSnapshotTargets' dedup exactly.
        !brokerPartitions.some((p) => p.id.toLowerCase() === id.toLowerCase());
      const hasReferences =
        transactions.some((t) => t.account === id) ||
        (ownsSnapshotTarget && portfolioSnapshots.some((s) => s.brokerPartition === id));
      if (hasReferences) return false;
      markLocalWrite();
      // A default isn't a member of customAccountModes (it lives in
      // DEFAULT_ACCOUNT_MODES instead), so "deleting" one can't mean filtering
      // it out of a list it was never in — it has to be recorded in the
      // hiddenDefaultAccountIds tombstone list, which accountModes subtracts
      // out above. Custom entries are still removed outright, same as before.
      if (DEFAULT_ACCOUNT_MODES.some((a) => a.id === id)) {
        setHiddenDefaultAccountIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
      } else {
        setCustomAccountModes((prev) => prev.filter((a) => a.id !== id));
      }
      // Clear links pointing at the account just removed, in the same update.
      // Ids are name-derived, so leaving them dangling would silently re-link
      // these cards if an account with the same name were added again later —
      // a "resurrected" relationship the user never asked for.
      setCustomAccountModes((prev) =>
        prev.some((a) => a.linkedBankId === id)
          ? prev.map((a) => (a.linkedBankId === id ? { ...a, linkedBankId: undefined } : a))
          : prev,
      );
      return true;
    },
    updateAccountMode: (id, patch) => {
      const existing = customAccountModes.find((a) => a.id === id);
      if (!existing) return false; // defaults can't be edited in place
      // Retyping a bank/cash account to any other type silently pulls it out
      // of the snapshot-target list (getSnapshotTargets only admits bank|cash)
      // while its snapshots remain — the exact orphaning the deleteAccountMode
      // guard above exists to prevent, just reached through edit instead.
      // Block it under the same ownership condition: the account is the live
      // target (no same-id partition shadows it) and snapshots reference it.
      const nextType = patch.type ?? existing.type;
      const leavesTargetSet =
        (existing.type === "bank" || existing.type === "cash") &&
        nextType !== "bank" &&
        nextType !== "cash";
      if (
        leavesTargetSet &&
        !brokerPartitions.some((p) => p.id.toLowerCase() === id.toLowerCase()) &&
        portfolioSnapshots.some((s) => s.brokerPartition === id)
      ) {
        return false;
      }
      markLocalWrite();
      setCustomAccountModes((prev) => {
        const next = prev.map((a) => {
          if (a.id !== id) return a;
          const merged = { ...a, ...patch };
          // Same validation addAccountMode applies, enforced here too: a patch
          // can change `type`, and a card that becomes a wallet must not keep
          // claiming bank funding. Self-links are rejected outright.
          const target = merged.linkedBankId
            ? [...DEFAULT_ACCOUNT_MODES, ...prev].find((x) => x.id === merged.linkedBankId)
            : undefined;
          const linkValid =
            isLinkableType(merged.type) &&
            !!target &&
            target.type === "bank" &&
            merged.linkedBankId !== merged.id;
          return { ...merged, linkedBankId: linkValid ? merged.linkedBankId : undefined };
        });
        // Cascade: if this edit stopped the account being a bank, every card /
        // UPI handle still pointing at it is now claiming a funding source
        // that isn't a bank. Clear those too, in the same update — otherwise
        // the stale link survives, renders a false "via X" badge, and gets
        // re-persisted on the next unrelated save.
        const stillBank = next.some((a) => a.id === id && a.type === "bank");
        if (stillBank) return next;
        return next.map((a) => (a.linkedBankId === id ? { ...a, linkedBankId: undefined } : a));
      });
      return true;
    },
    accountLabel,
    brokerPartitions,
    addBrokerPartition: (name, purpose, opts) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      // Re-adding a name that matches a previously-deleted default restores
      // (un-hides) the ORIGINAL default rather than creating a redundant
      // custom entry with a near-duplicate identity.
      const restoredDefault = DEFAULT_BROKER_PARTITIONS.find(
        (p) => p.id.toLowerCase() === trimmed.toLowerCase(),
      );
      if (restoredDefault && hiddenDefaultPartitionIds.includes(restoredDefault.id)) {
        markLocalWrite();
        setHiddenDefaultPartitionIds((prev) => prev.filter((id) => id !== restoredDefault.id));
        return;
      }
      // Case-insensitive so a differently-cased retype of an existing entry
      // is treated as the same partition instead of silently creating a
      // near-duplicate.
      if (brokerPartitions.some((p) => p.id.toLowerCase() === trimmed.toLowerCase())) return;
      // Cross-namespace guard (mirror of addAccountMode's): a new partition
      // colliding with a bank/cash ACCOUNT id would win the getSnapshotTargets
      // dedup — instantly reclassifying every snapshot recorded against that
      // bank account as investment capital and cutting the account off from
      // ever being snapshotted again. Reject the collision instead of silently
      // reassigning history.
      if (
        accountModes.some(
          (a) =>
            (a.type === "bank" || a.type === "cash") &&
            a.id.toLowerCase() === trimmed.toLowerCase(),
        )
      ) {
        return;
      }
      markLocalWrite();
      setCustomBrokerPartitions((prev) => [
        ...prev,
        {
          id: trimmed,
          name: trimmed,
          purpose,
          // Purpose is what the user picks; category (the analytics/allocation
          // axis) defaults to the instrument type that purpose usually implies,
          // and stays independently editable in Settings.
          category: opts?.category ?? CATEGORY_BY_PURPOSE[purpose],
          brokerApp: opts?.brokerApp?.trim() || undefined,
          description: opts?.description?.trim() || undefined,
        },
      ]);
    },
    deleteBrokerPartition: (id) => {
      // Block deletion while trades/snapshots still reference this partition —
      // every partition-scoped view (Analytics charts, Snapshot history) reads
      // from brokerPartitions, so deleting it out from under existing data
      // would orphan that data: still summed into totals, but invisible everywhere else.
      const hasReferences =
        portfolioSnapshots.some((s) => s.brokerPartition === id) ||
        trades.some((t) => t.partition === id);
      if (hasReferences) return false;
      markLocalWrite();
      // A default isn't a member of customBrokerPartitions (it lives in
      // DEFAULT_BROKER_PARTITIONS instead), so "deleting" one can't mean
      // filtering it out of a list it was never in — it has to be recorded in
      // the hiddenDefaultPartitionIds tombstone list, which brokerPartitions
      // subtracts out above. Custom entries are still removed outright.
      if (DEFAULT_BROKER_PARTITIONS.some((p) => p.id === id)) {
        setHiddenDefaultPartitionIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
      } else {
        setCustomBrokerPartitions((prev) => prev.filter((p) => p.id !== id));
      }
      // The risk cap is sized against ONE partition's latest snapshot. If that
      // partition just went away, riskCapCapital silently reads 0 forever and
      // the Swing page shows a ₹0 cap with no hint why — repoint it at the
      // first surviving partition instead of leaving a dangling reference.
      if (blueprintSettings.riskCapPartition === id) {
        const fallback = brokerPartitions.find((p) => p.id !== id);
        if (fallback) setBlueprintSettings((prev) => ({ ...prev, riskCapPartition: fallback.id }));
      }
      return true;
    },
    updateBrokerPartition: (id, patch) => {
      if (!customBrokerPartitions.some((p) => p.id === id)) return false; // defaults can't be edited in place
      markLocalWrite();
      setCustomBrokerPartitions((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
      return true;
    },
    partitionLabel,
    showPersonalQuotes,
    setShowPersonalQuotes: (v) => {
      markLocalWrite();
      setShowPersonalQuotesState(v);
    },
    enableFnoTracking,
    setEnableFnoTracking: (v) => {
      markLocalWrite();
      setEnableFnoTrackingState(v);
    },
    isOwnerUnlocked,
    unlockOwnerReflections: (pin) => {
      if (pin !== OWNER_REFLECTIONS_PIN) return false;
      setIsOwnerUnlockedState(true);
      try {
        localStorage.setItem(OWNER_UNLOCKED_KEY, "true");
      } catch {
        // Ignore — the in-memory unlock still applies for this session.
      }
      return true;
    },
    isStealthMode,
    toggleStealthMode: () => {
      setIsStealthMode((prev) => {
        const next = !prev;
        try {
          localStorage.setItem(STEALTH_KEY, String(next));
        } catch {
          // Ignore — the in-memory toggle still applies for this session.
        }
        return next;
      });
    },
    isOffline,
    canInstallApp: installPromptEvent !== null,
    isAppInstalled,
    installApp: async () => {
      if (!installPromptEvent) return false;
      await installPromptEvent.prompt();
      const choice = await installPromptEvent.userChoice;
      setInstallPromptEvent(null);
      if (choice.outcome === "accepted") setIsAppInstalled(true);
      return choice.outcome === "accepted";
    },
    // Each mutation updates local state first (instant, and the offline record
    // of truth), then fires the matching remote write. Remote failures are
    // logged by the repository layer and never surface as UI exceptions —
    // localStorage still holds the row either way.
    addTransaction: (t) => {
      markLocalWrite();
      const row: Transaction = { ...t, id: crypto.randomUUID() };
      setTransactions((s) => [row, ...s]);
      const sync = getSync();
      if (sync) trackedWrite(dbUpsertTransaction(sync.client, sync.userId, row));
    },
    addTransactions: (txs) => {
      if (txs.length === 0) return { ids: [] };
      markLocalWrite();
      const rows: Transaction[] = txs.map((t) => ({ ...t, id: crypto.randomUUID() }));
      // Single state update (not N addTransaction calls): one render, and one
      // localStorage persist once the effect runs — a 1000-row import must not
      // serialize the whole ledger 1000 times.
      setTransactions((s) => [...rows, ...s]);
      const sync = getSync();
      if (sync) trackedWrite(dbUpsertTransactions(sync.client, sync.userId, rows));
      return { ids: rows.map((r) => r.id) };
    },
    deleteTransaction: (id) => {
      markLocalWrite();
      setTransactions((s) => s.filter((x) => x.id !== id));
      const sync = getSync();
      if (sync) trackedWrite(deleteTransactionRow(sync.client, sync.userId, id));
    },
    addTrade: (t) => {
      markLocalWrite();
      const row: Trade = { ...t, id: crypto.randomUUID(), status: "open" };
      setTrades((s) => [row, ...s]);
      const sync = getSync();
      if (sync) trackedWrite(dbUpsertTrade(sync.client, sync.userId, row));
    },
    addTrades: (ts) => {
      if (ts.length === 0) return { ids: [] };
      markLocalWrite();
      const rows: Trade[] = ts.map((t) => ({
        ...t,
        id: crypto.randomUUID(),
        status: t.status ?? "open",
      }));
      // Single state update (not N addTrade calls) — a tradebook import can be
      // hundreds of rows, and this mirrors addTransactions' exact reasoning:
      // one render, one localStorage persist, one batched remote upsert.
      setTrades((s) => [...rows, ...s]);
      const sync = getSync();
      if (sync) trackedWrite(dbUpsertTrades(sync.client, sync.userId, rows));
      return { ids: rows.map((r) => r.id) };
    },
    closeTrade: (id, closeReason, closeNotes, historical) => {
      markLocalWrite();
      // Compute the exit stamp once so local state and the remote row agree.
      // `historical` (import-driven closes only) supplies the REAL exit data;
      // the manual close flow has never collected this, so it keeps
      // defaulting exitDate to "now" and leaves exitPrice/pnl/charges/
      // closeExecutionId untouched (undefined, same as before this feature existed).
      const exitDate = historical?.exitDate ?? new Date().toISOString();
      const patch = (t: Trade): Trade => {
        const exitPrice = historical?.exitPrice ?? t.exitPrice;
        // Import-driven: classify against the trade's own plan. Manual: map
        // straight from the user's CloseReason pick — see classifyExitReason's
        // doc comment for why these two paths compute this differently.
        const exitReason: ExitReason =
          historical?.exitPrice !== undefined
            ? classifyExitReason(historical.exitPrice, t.targetPrice, t.stopLoss)
            : closeReason === "target"
              ? "target"
              : closeReason === "stoploss"
                ? "stop_loss"
                : "manual";
        return {
          ...t,
          status: "closed",
          closeReason,
          closeNotes: closeNotes || undefined,
          exitDate,
          exitPrice,
          pnl: historical?.pnl ?? t.pnl,
          netPnl: historical?.netPnl ?? t.netPnl,
          charges: historical?.charges ?? t.charges,
          closeExecutionId: historical?.closeExecutionId ?? t.closeExecutionId,
          exitReason,
        };
      };
      // Read BEFORE the update lands — this is the pre-close copy undo needs.
      const existing = stateRef.current.trades.find((t) => t.id === id);
      setTrades((s) => s.map((t) => (t.id === id ? patch(t) : t)));
      const sync = getSync();
      if (sync && existing) trackedWrite(dbUpsertTrade(sync.client, sync.userId, patch(existing)));
      return existing ? { ...existing } : null;
    },
    updateTrade: (id, updates) => {
      markLocalWrite();
      setTrades((s) => s.map((t) => (t.id === id ? { ...t, ...updates } : t)));
      const existing = stateRef.current.trades.find((t) => t.id === id);
      const sync = getSync();
      if (sync && existing) trackedWrite(dbUpsertTrade(sync.client, sync.userId, { ...existing, ...updates }));
    },
    deleteTrade: (id) => {
      markLocalWrite();
      setTrades((s) => s.filter((x) => x.id !== id));
      const sync = getSync();
      if (sync) trackedWrite(deleteTradeRow(sync.client, sync.userId, id));
    },
    toggleObligation,
    customObligations,
    addObligation: (label, amount) => {
      const trimmed = label.trim();
      if (!trimmed) return;
      markLocalWrite();
      setCustomObligations((prev) =>
        prev.some((o) => o.label.toLowerCase() === trimmed.toLowerCase())
          ? prev
          : [...prev, { id: crypto.randomUUID(), label: trimmed, amount: amount > 0 ? amount : 0 }],
      );
    },
    deleteObligation: (id) => {
      markLocalWrite();
      setCustomObligations((prev) => prev.filter((o) => o.id !== id));
      setCustomObligationsPending((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    },
    customObligationsPending,
    toggleCustomObligation: (id) => {
      markLocalWrite();
      setCustomObligationsPending((prev) => ({ ...prev, [id]: !prev[id] }));
    },
    addPortfolioSnapshots: (entries, notes, snapshotDate) => {
      markLocalWrite();
      const date = snapshotDate ?? new Date().toISOString();
      // Match the remote's ON CONFLICT (user_id, snapshot_date, broker_partition)
      // DO UPDATE: replace an existing row for the same (date, partition) in
      // place (same id) instead of always prepending a new one. Without this,
      // re-recording a partition for a day that already has an entry (e.g.
      // correcting a typo via the Analytics dialog, which pins the date to a
      // fixed instant per calendar day) created two local rows that collapsed
      // into the remote's one — a phantom duplicate that also made "delete the
      // row you can see" remove the wrong id relative to what the cloud held.
      //
      // Rows are resolved from the latest committed state up front (not
      // inside the setState updater, which React may run later) so the
      // remote upsert and the returned rows are always the ones written.
      const keyOf = (row: { snapshotDate: string; brokerPartition: string }) =>
        `${row.snapshotDate}|${row.brokerPartition}`;
      const byKey = new Map(stateRef.current.portfolioSnapshots.map((row) => [keyOf(row), row]));
      const replaced: PortfolioSnapshot[] = [];
      const resolvedRows: PortfolioSnapshot[] = entries.map((e) => {
        const existing = byKey.get(`${date}|${e.brokerPartition}`);
        if (existing) replaced.push({ ...existing });
        return {
          id: existing?.id ?? crypto.randomUUID(),
          snapshotDate: date,
          brokerPartition: e.brokerPartition,
          currentValue: e.currentValue,
          notes,
        };
      });
      const touchedKeys = new Set(resolvedRows.map(keyOf));
      setPortfolioSnapshots((s) => [...resolvedRows, ...s.filter((row) => !touchedKeys.has(keyOf(row)))]);
      const sync = getSync();
      if (sync) trackedWrite(dbUpsertSnapshots(sync.client, sync.userId, resolvedRows));
      return { written: resolvedRows, replaced };
    },
    deletePortfolioSnapshot: (id) => {
      markLocalWrite();
      setPortfolioSnapshots((s) => s.filter((x) => x.id !== id));
      const sync = getSync();
      if (sync) trackedWrite(deleteSnapshotRow(sync.client, sync.userId, id));
    },
    importBatches,
    importHistorySync,
    recordImportBatch: (input) => {
      // Sandbox imports are already blocked by every importer; this is the
      // belt-and-braces guard so demo data can never create real history.
      if (stateRef.current.isSandboxMode) return null;
      const batch: ImportBatch = {
        ...input,
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
        undoneAt: null,
      };
      setImportBatches((prev) => [batch, ...prev].slice(0, MAX_LOCAL_IMPORT_BATCHES));
      persistBatchToCloud(batch);
      return batch;
    },
    undoImportBatch: (id) => {
      if (stateRef.current.isSandboxMode) {
        return { ok: false, reason: "Exit the demo sandbox to undo real imports." };
      }
      const batch = stateRef.current.importBatches.find((b) => b.id === id);
      if (!batch) return { ok: false, reason: "That import is no longer in your history." };
      const outcome = applyBatchUndoToState(
        {
          transactions: stateRef.current.transactions,
          trades: stateRef.current.trades,
          portfolioSnapshots: stateRef.current.portfolioSnapshots,
        },
        batch,
      );
      if (!outcome.ok) return outcome;

      markLocalWrite();
      const c = outcome.changes;
      // Functional updates applying exactly the computed changes — never a
      // wholesale replace from the (possibly one-render-stale) snapshot above.
      if (c.removedTransactionIds.length) {
        const ids = new Set(c.removedTransactionIds);
        setTransactions((s) => s.filter((t) => !ids.has(t.id)));
      }
      if (c.removedTradeIds.length || c.restoredTrades.length) {
        const ids = new Set(c.removedTradeIds);
        const restore = new Map(c.restoredTrades.map((t) => [t.id, t]));
        setTrades((s) => s.filter((t) => !ids.has(t.id)).map((t) => restore.get(t.id) ?? t));
      }
      if (c.removedSnapshotIds.length || c.restoredSnapshots.length) {
        const ids = new Set(c.removedSnapshotIds);
        const restore = new Map(c.restoredSnapshots.map((s) => [s.id, s]));
        setPortfolioSnapshots((s) => s.filter((x) => !ids.has(x.id)).map((x) => restore.get(x.id) ?? x));
      }
      const sync = getSync();
      if (sync) {
        // Through trackedWrite like every other data write, so a failure
        // keeps "cloud wins" from resurrecting the undone rows on next load.
        if (c.removedTransactionIds.length)
          trackedWrite(deleteTransactionRows(sync.client, sync.userId, c.removedTransactionIds));
        if (c.removedTradeIds.length) trackedWrite(deleteTradeRows(sync.client, sync.userId, c.removedTradeIds));
        if (c.restoredTrades.length) trackedWrite(dbUpsertTrades(sync.client, sync.userId, c.restoredTrades));
        if (c.removedSnapshotIds.length)
          trackedWrite(deleteSnapshotRows(sync.client, sync.userId, c.removedSnapshotIds));
        if (c.restoredSnapshots.length)
          trackedWrite(dbUpsertSnapshots(sync.client, sync.userId, c.restoredSnapshots));
      }

      const undone: ImportBatch = { ...batch, undoneAt: new Date().toISOString() };
      setImportBatches((prev) => prev.map((b) => (b.id === id ? undone : b)));
      persistBatchToCloud(undone);
      return { ok: true, report: outcome.report };
    },
    clearAllSnapshots: () => {
      markLocalWrite();
      setPortfolioSnapshots([]);
      // Explicit and immediate, mirroring resetAllData's treatment of this
      // same key — the persist effect below would also write the (now empty)
      // array once hydrated, but this guarantees the on-disk state agrees
      // with memory the instant the action runs, not on the next render.
      try {
        localStorage.removeItem(SNAP_KEY);
      } catch {
        // Ignore — in-memory state is what the rest of the app reads from.
      }
      const sync = getSync();
      if (sync) trackedWrite(deleteAllSnapshotRows(sync.client, sync.userId));
    },
    grind,
    addGrindLog: (metric, label, meta) => {
      markLocalWrite();
      const entry: GrindLogEntry = {
        id: crypto.randomUUID(),
        loggedAt: new Date().toISOString(),
        label,
        meta,
      };
      setGrind((s) => ({
        ...s,
        metrics: { ...s.metrics, [metric]: [entry, ...s.metrics[metric]] },
      }));
      const sync = getSync();
      if (sync) trackedWrite(dbUpsertGrindLog(sync.client, sync.userId, metric, entry));
    },
    deleteGrindLog: (metric, id) => {
      markLocalWrite();
      setGrind((s) => ({
        ...s,
        metrics: {
          ...s.metrics,
          [metric]: s.metrics[metric].filter((e) => e.id !== id),
        },
      }));
      const sync = getSync();
      if (sync) trackedWrite(deleteGrindLogRow(sync.client, sync.userId, id));
    },
    addHustleEntry: (entry) => {
      markLocalWrite();
      const row: HustleEntry = { ...entry, id: crypto.randomUUID() };
      setGrind((s) => ({ ...s, hustle: [row, ...s.hustle] }));
      const sync = getSync();
      if (sync) trackedWrite(dbUpsertHustleEntry(sync.client, sync.userId, row));
    },
    deleteHustleEntry: (id) => {
      markLocalWrite();
      setGrind((s) => ({ ...s, hustle: s.hustle.filter((e) => e.id !== id) }));
      const sync = getSync();
      if (sync) trackedWrite(deleteHustleEntryRow(sync.client, sync.userId, id));
    },
    exportData: () => {
      try {
        const backup: FinStrideBackup = {
          version: 1,
          exportedAt: new Date().toISOString(),
          transactions,
          trades,
          portfolioSnapshots,
          grind,
          pendingByMonth: loadAllPending(),
          blueprintSettings,
          customAccountModes,
          customBrokerPartitions,
          customCategories,
          hiddenDefaultCategories,
          hiddenDefaultAccountIds,
          hiddenDefaultPartitionIds,
          showPersonalQuotes,
          customObligations,
          customObligationsPendingByMonth: loadAllCustomObligationsPending(),
          enableFnoTracking,
          projectionSettings,
          milestones,
          hasCompletedTour,
        };
        const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `finstride-backup-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        return true;
      } catch {
        return false;
      }
    },
    importData: (json) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch {
        return { success: false, error: "That file isn't valid JSON." };
      }
      if (!parsed || typeof parsed !== "object") {
        return { success: false, error: "That file doesn't look like a FinStride backup." };
      }
      const b = parsed as Record<string, unknown>;

      // Every field is optional and independently defaulted to the CURRENT
      // value (not a blank default) when absent or malformed, so importing an
      // older or hand-edited partial backup can't silently wipe data the file
      // simply didn't mention. Reuses the exact normalizers the initial
      // localStorage/remote load already trusts for untrusted raw JSON.
      const importedTransactions = Array.isArray(b.transactions)
        ? (b.transactions as Record<string, unknown>[]).map(normalizeTransaction)
        : transactions;
      const importedTrades = Array.isArray(b.trades)
        ? (b.trades as Record<string, unknown>[]).map(normalizeTrade)
        : trades;
      let importedSnapshots = portfolioSnapshots;
      if (Array.isArray(b.portfolioSnapshots)) {
        const rows: PortfolioSnapshot[] = [];
        for (const raw of b.portfolioSnapshots as Record<string, unknown>[]) {
          const result = normalizeSnapshot(raw);
          if (Array.isArray(result)) rows.push(...result);
          else rows.push(result);
        }
        importedSnapshots = rows;
      }
      const importedGrind = b.grind !== undefined ? normalizeGrindState(b.grind) : grind;
      const importedBlueprint =
        b.blueprintSettings !== undefined ? normalizeBlueprint(b.blueprintSettings) : blueprintSettings;
      const importedCats =
        b.customCategories !== undefined
          ? normalizeCustomCategories(b.customCategories)
          : customCategories;
      const importedAccountModes =
        b.customAccountModes !== undefined
          ? normalizeCustomAccountModes(b.customAccountModes)
          : customAccountModes;
      const importedBrokerPartitions =
        b.customBrokerPartitions !== undefined
          ? normalizeCustomBrokerPartitions(b.customBrokerPartitions)
          : customBrokerPartitions;
      const importedHiddenCategories =
        b.hiddenDefaultCategories !== undefined
          ? normalizeCustomCategories(b.hiddenDefaultCategories)
          : hiddenDefaultCategories;
      const importedHiddenAccountIds =
        b.hiddenDefaultAccountIds !== undefined
          ? normalizeStringArray(b.hiddenDefaultAccountIds)
          : hiddenDefaultAccountIds;
      const importedHiddenPartitionIds =
        b.hiddenDefaultPartitionIds !== undefined
          ? normalizeStringArray(b.hiddenDefaultPartitionIds)
          : hiddenDefaultPartitionIds;
      // Clamped by the owner-unlock gate (React state is safe to read directly
      // here — unlike the load effect, importData is a plain callback, not a
      // mount-time effect closure, so there's no stale-value risk). Otherwise
      // a hand-edited or shared backup file could flip personal quotes on
      // without ever passing the PIN check on this device.
      const importedShowPersonal =
        (typeof b.showPersonalQuotes === "boolean" ? b.showPersonalQuotes : showPersonalQuotes) &&
        isOwnerUnlocked;
      const importedObligations =
        b.customObligations !== undefined
          ? normalizeCustomObligations(b.customObligations)
          : customObligations;
      const importedEnableFno =
        typeof b.enableFnoTracking === "boolean" ? b.enableFnoTracking : enableFnoTracking;
      const importedHasCompletedTour =
        typeof b.hasCompletedTour === "boolean" ? b.hasCompletedTour : hasCompletedTour;
      const importedProjectionSettings =
        b.projectionSettings !== undefined
          ? normalizeProjectionSettings(b.projectionSettings, projectionSettings.monthlySip)
          : projectionSettings;
      const importedMilestones =
        b.milestones !== undefined ? normalizeMilestones(b.milestones) : milestones;

      markLocalWrite();
      setTransactions(importedTransactions);
      setTrades(importedTrades);
      setPortfolioSnapshots(importedSnapshots);
      setGrind(importedGrind);
      setBlueprintSettings(importedBlueprint);
      setCustomCategories(importedCats);
      setCustomAccountModes(importedAccountModes);
      setCustomBrokerPartitions(importedBrokerPartitions);
      setHiddenDefaultCategories(importedHiddenCategories);
      setHiddenDefaultAccountIds(importedHiddenAccountIds);
      setHiddenDefaultPartitionIds(importedHiddenPartitionIds);
      setShowPersonalQuotesState(importedShowPersonal);
      setCustomObligations(importedObligations);
      setEnableFnoTrackingState(importedEnableFno);
      setProjectionSettings(importedProjectionSettings);
      setMilestones(importedMilestones);
      setHasCompletedTourState(importedHasCompletedTour);

      if (b.pendingByMonth && typeof b.pendingByMonth === "object") {
        const monthMap = b.pendingByMonth as Record<string, MonthlyPending>;
        try {
          localStorage.setItem(PENDING_KEY, JSON.stringify(monthMap));
        } catch {
          // Non-fatal — the current month's slice below still applies in memory.
        }
        setPendingChecklist(monthMap[currentMonthKey()] ?? {});
      }

      if (b.customObligationsPendingByMonth && typeof b.customObligationsPendingByMonth === "object") {
        const monthMap = b.customObligationsPendingByMonth as Record<string, Record<string, boolean>>;
        try {
          localStorage.setItem(CUSTOM_OBLIGATIONS_PENDING_KEY, JSON.stringify(monthMap));
        } catch {
          // Non-fatal — the current month's slice below still applies in memory.
        }
        setCustomObligationsPending(monthMap[currentMonthKey()] ?? {});
      }

      // Mirror the import to the cloud too, if this account is synced.
      const sync = getSync();
      if (sync) {
        for (const t of importedTransactions) trackedWrite(dbUpsertTransaction(sync.client, sync.userId, t));
        for (const t of importedTrades) trackedWrite(dbUpsertTrade(sync.client, sync.userId, t));
        if (importedSnapshots.length) {
          trackedWrite(dbUpsertSnapshots(sync.client, sync.userId, importedSnapshots));
        }
        trackedWrite(
          dbUpsertSettings(sync.client, sync.userId, {
            blueprint: importedBlueprint,
            showPersonalQuotes: importedShowPersonal,
            enableFnoTracking: importedEnableFno,
            customAccountModes: importedAccountModes,
            customBrokerPartitions: importedBrokerPartitions,
            customIncomeCategories: importedCats.income,
            customExpenseCategories: importedCats.expense,
            hiddenDefaultCategories: importedHiddenCategories,
            hiddenDefaultAccountIds: importedHiddenAccountIds,
            hiddenDefaultPartitionIds: importedHiddenPartitionIds,
            projectionSettings: importedProjectionSettings,
            hasCompletedTour: importedHasCompletedTour,
          }),
        );
        for (const m of importedMilestones) trackedWrite(dbUpsertMilestone(sync.client, sync.userId, m));
      }

      return { success: true };
    },
    resetAllData: () => {
      markLocalWrite();
      for (const key of ALL_LOCAL_KEYS) {
        try {
          localStorage.removeItem(key);
        } catch {
          // Nothing actionable — in-memory state below is reset regardless.
        }
      }
      setTransactions([]);
      setTrades([]);
      setPortfolioSnapshots([]);
      setImportBatches([]);
      setGrind(EMPTY_GRIND);
      setBlueprintSettings(DEFAULT_BLUEPRINT);
      setShowPersonalQuotesState(false);
      setEnableFnoTrackingState(false);
      setCustomAccountModes([]);
      setCustomBrokerPartitions([]);
      setCustomCategories(DEFAULT_CUSTOM_CATEGORIES);
      setHiddenDefaultCategories(EMPTY_HIDDEN_CATEGORIES);
      setHiddenDefaultAccountIds([]);
      setHiddenDefaultPartitionIds([]);
      setPendingChecklist({});
      setCustomObligations([]);
      setCustomObligationsPending({});
      setProjectionSettings(DEFAULT_PROJECTION_SETTINGS);
      setMilestones([...DEFAULT_MILESTONES]);
      setOnboardingCompleted(false);
      setHasCompletedTourState(false);
      // If triggered mid-demo, make the wipe stick instead of letting a later
      // exitSandboxMode() silently resurrect the just-deleted backup.
      demoBackupRef.current = null;
      setIsSandboxMode(false);
      // Deliberately does NOT touch remote Supabase rows or sign the user out —
      // this clears the LOCAL cache only. For a cloud-synced account, the next
      // full reload's "cloud wins" load would otherwise just re-populate
      // everything from the account's still-intact remote data; the caller
      // should navigate client-side (not a hard reload) immediately after this
      // so the in-memory reset actually sticks for the current session.
      // isStealthMode/isOwnerUnlocked are deliberately left untouched — both
      // are device-trust/UI preferences, not financial data, so a data wipe
      // shouldn't force switching privacy off or re-entering the owner PIN.
    },
    hydrated,
    isFirstTimeUser:
      transactions.length === 0 &&
      trades.length === 0 &&
      portfolioSnapshots.length === 0 &&
      customAccountModes.length === 0 &&
      customBrokerPartitions.length === 0 &&
      customCategories.income.length === 0 &&
      customCategories.expense.length === 0 &&
      hiddenDefaultCategories.income.length === 0 &&
      hiddenDefaultCategories.expense.length === 0 &&
      hiddenDefaultAccountIds.length === 0 &&
      hiddenDefaultPartitionIds.length === 0 &&
      customObligations.length === 0,
    onboardingCompleted,
    completeOnboarding: () => {
      setOnboardingCompleted(true);
      try {
        localStorage.setItem(ONBOARDING_KEY, "true");
      } catch {
        // Ignore — the in-memory flag still suppresses the wizard this session.
      }
    },
    hasCompletedTour,
    setHasCompletedTour: (v) => {
      setHasCompletedTourState(v);
    },
    isSandboxMode,
    loadDemoData: () => {
      if (isSandboxMode) return; // already demoing — don't clobber the one real backup with demo-over-demo data
      demoBackupRef.current = {
        transactions,
        trades,
        portfolioSnapshots,
        blueprintSettings,
        projectionSettings,
        milestones,
        enableFnoTracking,
      };
      const demo = getDemoSnapshot();
      setTransactions(demo.transactions);
      setTrades(demo.trades);
      setPortfolioSnapshots(demo.portfolioSnapshots);
      setBlueprintSettings(demo.blueprintSettings);
      setProjectionSettings(demo.projectionSettings);
      setMilestones(demo.milestones);
      setEnableFnoTrackingState(demo.enableFnoTracking);
      setIsSandboxMode(true);
    },
    exitSandboxMode: () => {
      const backup = demoBackupRef.current;
      if (backup) {
        setTransactions(backup.transactions);
        setTrades(backup.trades);
        setPortfolioSnapshots(backup.portfolioSnapshots);
        setBlueprintSettings(backup.blueprintSettings);
        setProjectionSettings(backup.projectionSettings);
        setMilestones(backup.milestones);
        setEnableFnoTrackingState(backup.enableFnoTracking);
        demoBackupRef.current = null;
      }
      setIsSandboxMode(false);
    },
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useStore = () => {
  const v = useContext(Ctx);
  if (!v) throw new Error("useStore must be used within StoreProvider");
  return v;
};
