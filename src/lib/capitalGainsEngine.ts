/**
 * Indian capital-gains & tax-harvesting ESTIMATE for realized trades — pure,
 * no store, no React. ₹ amounts are plain rupees; rates plain percents.
 *
 * Rules modelled (equity, post-23-July-2024 rates, FY = 1 April – 31 March,
 * the FY being the one the EXIT day falls in):
 *   - Intraday equity (entry and exit on the same day, not F&O) —
 *     speculative business income, taxed at the user's slab rate.
 *   - F&O — non-speculative business income, taxed at the slab rate.
 *   - Equity delivery held 12 months or less — STCG at 20% (the 1961 Act's
 *     s.111A regime).
 *   - Equity delivery held MORE than 12 months — LTCG at 12.5% above a
 *     ₹1,25,000 yearly exemption (s.112A regime).
 *   - 4% Health & Education Cess on the total; surcharge and the s.87A
 *     rebate are not modelled.
 *
 * "More than 12 months" is calendar-based, not a 365-day count: a lot bought
 * on 10 Apr 2025 becomes long-term on 11 Apr 2026 (and one bought on 29 Feb
 * rolls over from 28 Feb). Across a leap year that's 366 days, which a plain
 * "> 365 days" rule would misclassify.
 *
 * Set-off sequence (before the exemption, as the statute orders it):
 *   1. Gains and losses net within each head (STCG/STCL, LTCG/LTCL).
 *   2. Remaining current-year STCL → current-year LTCG.
 *   3. Brought-forward STCL → remaining STCG, then remaining LTCG.
 *   4. Brought-forward LTCL → remaining LTCG only (never STCG).
 *   5. ₹1.25L exemption → remaining LTCG; the excess is taxed.
 * Speculative (intraday) losses only offset speculative gains. A net F&O
 * loss is carried forward here; in reality it may also be set off against
 * capital gains in the same year — this estimate doesn't, so it can only
 * overstate tax, never understate it.
 *
 * Realized P&L is `netPnl ?? pnl` (net of all charges). Strictly, STT isn't
 * deductible from capital gains — another reason this is an estimate.
 */

import type { Trade } from "./store";
import { dayNumber, financialYearOf, isoDay } from "./financialYear";

// ─── Rates & defaults ────────────────────────────────────────────────────────
export const TAX_RULES = {
  stcgRatePct: 20,
  ltcgRatePct: 12.5,
  ltcgExemption: 125_000,
  cessPct: 4,
} as const;

export const DEFAULT_SLAB_RATE_PCT = 30;
/** The LTCG cliff radar watches open positions this many days (or fewer) from turning long-term. */
export const LTCG_RADAR_WINDOW_DAYS = 90;

export type GainBucket = "stcg" | "ltcg" | "intraday" | "fno";

export const GAIN_BUCKET_LABEL: Record<GainBucket, string> = {
  stcg: "Equity STCG",
  ltcg: "Equity LTCG",
  intraday: "Intraday (speculative)",
  fno: "F&O (business)",
};

export type TaxAssumptions = {
  /** Marginal slab rate for intraday and F&O income, %. */
  slabRatePct: number;
  /** Short-term capital loss brought forward from earlier years, ₹ (positive). */
  broughtForwardStcl: number;
  /** Long-term capital loss brought forward from earlier years, ₹ (positive). */
  broughtForwardLtcl: number;
  /** Equity LTCG realized outside the Swing Desk this FY (e.g. MF redemptions), ₹. */
  otherEquityLtcg: number;
};

export const DEFAULT_TAX_ASSUMPTIONS: TaxAssumptions = {
  slabRatePct: DEFAULT_SLAB_RATE_PCT,
  broughtForwardStcl: 0,
  broughtForwardLtcl: 0,
  otherEquityLtcg: 0,
};

/** A stored assumptions blob (localSettings TAX_ASSUMPTIONS_KEY) → valid assumptions. */
export function normalizeTaxAssumptions(raw: unknown): TaxAssumptions {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const num = (v: unknown, d: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d;
  return {
    slabRatePct: Math.min(100, num(r.slabRatePct, DEFAULT_TAX_ASSUMPTIONS.slabRatePct)),
    broughtForwardStcl: num(r.broughtForwardStcl, 0),
    broughtForwardLtcl: num(r.broughtForwardLtcl, 0),
    otherEquityLtcg: num(r.otherEquityLtcg, 0),
  };
}

// ─── Classification ──────────────────────────────────────────────────────────
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** First day a lot bought on `entryISO` counts as long-term (held more than 12 months). */
export function ltcgEligibleDay(entryISO: string): string {
  const [y, m, d] = isoDay(entryISO).split("-").map(Number);
  const anniversaryDay = Math.min(d, daysInMonth(y + 1, m));
  const eligible = new Date(Date.UTC(y + 1, m - 1, anniversaryDay + 1));
  return eligible.toISOString().slice(0, 10);
}

export function classifyGainBucket(
  t: Pick<Trade, "assetClass" | "entryDate" | "exitDate">,
): GainBucket {
  if (t.assetClass === "fno") return "fno";
  const exit = isoDay(t.exitDate ?? t.entryDate);
  if (exit === isoDay(t.entryDate)) return "intraday";
  return exit >= ltcgEligibleDay(t.entryDate) ? "ltcg" : "stcg";
}

const realized = (t: Pick<Trade, "netPnl" | "pnl">): number | undefined => t.netPnl ?? t.pnl;

// ─── Results ─────────────────────────────────────────────────────────────────
export type BucketBreakdown = {
  bucket: GainBucket;
  trades: number;
  /** Sum of winning trades, ₹. */
  grossGain: number;
  /** Sum of losing trades, ₹ (positive). */
  grossLoss: number;
  /** grossGain − grossLoss. */
  net: number;
  /** Losses from OTHER sources applied against this bucket (current STCL into LTCG, brought-forward losses), ₹. */
  lossesSetOff: number;
  /** LTCG only: the ₹1.25L exemption applied. */
  exemption: number;
  taxable: number;
  /** Tax before cess. */
  tax: number;
  /** Loss left over in this head after every permitted set-off. */
  carryForwardLoss: number;
};

export type CapitalGainsResult = {
  fy: string;
  /** Realized net P&L of the FY's logged trades (external LTCG excluded). */
  preTaxNetPnl: number;
  buckets: Record<GainBucket, BucketBreakdown>;
  tax: {
    stcg: number;
    ltcg: number;
    business: number;
    beforeCess: number;
    cess: number;
    total: number;
  };
  postTaxNetPnl: number;
  /** total tax ÷ pre-tax P&L × 100; null when pre-tax P&L ≤ 0. */
  effectiveTaxRatePct: number | null;
  carryForward: { stcl: number; ltcl: number; speculative: number; business: number };
  ltcgExemption: {
    limit: number;
    used: number;
    remaining: number;
    /** Tax (incl. cess) still avoidable by realizing up to `remaining` more LTCG before 31 March. */
    maxHarvestableSavings: number;
  };
  /** Closed trades in this FY without a recorded exit price — not counted. */
  excludedNoExit: number;
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const pos = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

function emptyBucket(bucket: GainBucket): BucketBreakdown {
  return {
    bucket,
    trades: 0,
    grossGain: 0,
    grossLoss: 0,
    net: 0,
    lossesSetOff: 0,
    exemption: 0,
    taxable: 0,
    tax: 0,
    carryForwardLoss: 0,
  };
}

// ─── Engine ──────────────────────────────────────────────────────────────────
export function computeCapitalGains(
  trades: readonly Trade[],
  fy: string,
  assumptions: Partial<TaxAssumptions> = {},
): CapitalGainsResult {
  const a = { ...DEFAULT_TAX_ASSUMPTIONS, ...assumptions };
  const slab = Math.min(100, pos(a.slabRatePct));
  const buckets: Record<GainBucket, BucketBreakdown> = {
    stcg: emptyBucket("stcg"),
    ltcg: emptyBucket("ltcg"),
    intraday: emptyBucket("intraday"),
    fno: emptyBucket("fno"),
  };

  let preTaxNetPnl = 0;
  let excludedNoExit = 0;
  for (const t of trades) {
    if (t.status !== "closed" || !t.exitDate || financialYearOf(t.exitDate) !== fy) continue;
    const pnl = realized(t);
    if (pnl === undefined || !Number.isFinite(pnl)) {
      excludedNoExit++;
      continue;
    }
    const b = buckets[classifyGainBucket(t)];
    b.trades++;
    if (pnl >= 0) b.grossGain += pnl;
    else b.grossLoss += -pnl;
    preTaxNetPnl += pnl;
  }
  for (const b of Object.values(buckets)) b.net = b.grossGain - b.grossLoss;

  // ── Capital gains set-off ────────────────────────────────────────────────
  const { stcg, ltcg, intraday, fno } = buckets;
  let stcgLeft = Math.max(0, stcg.net);
  let stclLeft = Math.max(0, -stcg.net); // current-year STCL after netting with STCG
  let ltcgLeft = Math.max(0, ltcg.net) + pos(a.otherEquityLtcg);
  const ltclCurrent = Math.max(0, -ltcg.net);

  // 2. Current-year STCL → current-year LTCG.
  const stclToLtcg = Math.min(stclLeft, ltcgLeft);
  stclLeft -= stclToLtcg;
  ltcgLeft -= stclToLtcg;
  ltcg.lossesSetOff += stclToLtcg;

  // 3. Brought-forward STCL → STCG, then LTCG.
  let bfStcl = pos(a.broughtForwardStcl);
  const bfStclToStcg = Math.min(bfStcl, stcgLeft);
  bfStcl -= bfStclToStcg;
  stcgLeft -= bfStclToStcg;
  stcg.lossesSetOff += bfStclToStcg;
  const bfStclToLtcg = Math.min(bfStcl, ltcgLeft);
  bfStcl -= bfStclToLtcg;
  ltcgLeft -= bfStclToLtcg;
  ltcg.lossesSetOff += bfStclToLtcg;

  // 4. Brought-forward LTCL → LTCG only.
  let bfLtcl = pos(a.broughtForwardLtcl);
  const bfLtclToLtcg = Math.min(bfLtcl, ltcgLeft);
  bfLtcl -= bfLtclToLtcg;
  ltcgLeft -= bfLtclToLtcg;
  ltcg.lossesSetOff += bfLtclToLtcg;

  // 5. ₹1.25L exemption on what's left of LTCG.
  const exemptionUsed = Math.min(ltcgLeft, TAX_RULES.ltcgExemption);
  ltcg.exemption = exemptionUsed;
  stcg.taxable = stcgLeft;
  ltcg.taxable = ltcgLeft - exemptionUsed;
  stcg.carryForwardLoss = stclLeft + bfStcl;
  ltcg.carryForwardLoss = ltclCurrent + bfLtcl;

  // ── Business income: speculative and F&O stand alone ─────────────────────
  intraday.taxable = Math.max(0, intraday.net);
  intraday.carryForwardLoss = Math.max(0, -intraday.net);
  fno.taxable = Math.max(0, fno.net);
  fno.carryForwardLoss = Math.max(0, -fno.net);

  stcg.tax = (stcg.taxable * TAX_RULES.stcgRatePct) / 100;
  ltcg.tax = (ltcg.taxable * TAX_RULES.ltcgRatePct) / 100;
  intraday.tax = (intraday.taxable * slab) / 100;
  fno.tax = (fno.taxable * slab) / 100;

  const beforeCess = stcg.tax + ltcg.tax + intraday.tax + fno.tax;
  const cess = (beforeCess * TAX_RULES.cessPct) / 100;
  const total = beforeCess + cess;
  const remaining = TAX_RULES.ltcgExemption - exemptionUsed;

  for (const b of Object.values(buckets)) {
    for (const k of [
      "grossGain",
      "grossLoss",
      "net",
      "lossesSetOff",
      "exemption",
      "taxable",
      "tax",
      "carryForwardLoss",
    ] as const) {
      b[k] = round2(b[k]);
    }
  }

  return {
    fy,
    preTaxNetPnl: round2(preTaxNetPnl),
    buckets,
    tax: {
      stcg: stcg.tax,
      ltcg: ltcg.tax,
      business: round2(intraday.tax + fno.tax),
      beforeCess: round2(beforeCess),
      cess: round2(cess),
      total: round2(total),
    },
    postTaxNetPnl: round2(preTaxNetPnl - total),
    effectiveTaxRatePct: preTaxNetPnl > 0 ? (total / preTaxNetPnl) * 100 : null,
    carryForward: {
      stcl: stcg.carryForwardLoss,
      ltcl: ltcg.carryForwardLoss,
      speculative: intraday.carryForwardLoss,
      business: fno.carryForwardLoss,
    },
    ltcgExemption: {
      limit: TAX_RULES.ltcgExemption,
      used: round2(exemptionUsed),
      remaining: round2(remaining),
      maxHarvestableSavings: round2(
        ((remaining * TAX_RULES.ltcgRatePct) / 100) * (1 + TAX_RULES.cessPct / 100),
      ),
    },
    excludedNoExit,
  };
}

// ─── LTCG cliff radar ────────────────────────────────────────────────────────
export type LtcgCliffItem = {
  tradeId: string;
  ticker: string;
  entryDate: string;
  heldDays: number;
  ltcgEligibleDate: string;
  daysUntilLtcg: number;
  /** Cost basis (entry price × qty), ₹ — what's at stake if sold early. */
  invested: number;
};

/**
 * Open equity (non-F&O) positions that turn long-term within `windowDays`
 * of `asOfDay` — selling one before its date means 20% STCG instead of
 * 12.5% (or 0% inside the exemption). Soonest first.
 */
export function ltcgCliffRadar(
  trades: readonly Trade[],
  asOfDay: string,
  windowDays = LTCG_RADAR_WINDOW_DAYS,
): LtcgCliffItem[] {
  const today = dayNumber(asOfDay);
  return trades
    .filter((t) => t.status === "open" && t.assetClass !== "fno")
    .map((t) => {
      const eligible = ltcgEligibleDay(t.entryDate);
      return {
        tradeId: t.id,
        ticker: t.ticker,
        entryDate: isoDay(t.entryDate),
        heldDays: Math.max(0, today - dayNumber(t.entryDate)),
        ltcgEligibleDate: eligible,
        daysUntilLtcg: dayNumber(eligible) - today,
        invested: round2(t.entryPrice * t.qty),
      };
    })
    .filter((i) => i.daysUntilLtcg > 0 && i.daysUntilLtcg <= windowDays)
    .sort((a, b) => a.daysUntilLtcg - b.daysUntilLtcg || a.ticker.localeCompare(b.ticker));
}
