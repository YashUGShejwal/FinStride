/**
 * /analytics → "Capital Gains" tab: FY tax estimate for realized trades,
 * ₹1.25L LTCG exemption meter, 4-bucket breakdown, and the LTCG cliff
 * watchlist — all from src/lib/capitalGainsEngine.ts. Assumptions (slab
 * rate, brought-forward losses, external LTCG) persist per device via
 * localSettings.ts. Default export: lazy-loaded by the analytics route.
 */

import { useMemo, useState } from "react";
import { AlertTriangle, ChevronDown, Hourglass, Landmark, Receipt, Wallet } from "lucide-react";
import {
  computeCapitalGains,
  DEFAULT_TAX_ASSUMPTIONS,
  GAIN_BUCKET_LABEL,
  LTCG_RADAR_WINDOW_DAYS,
  ltcgCliffRadar,
  TAX_RULES,
  type BucketBreakdown,
  type GainBucket,
  type TaxAssumptions,
} from "@/lib/capitalGainsEngine";
import { financialYearOf, financialYearRange, financialYearsFrom } from "@/lib/financialYear";
import { TAX_ASSUMPTIONS_KEY, useLocalSetting } from "@/lib/localSettings";
import { useStore } from "@/lib/store";
import { inr, todayLocalISO } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Sensitive } from "@/components/Sensitive";
import { Chip, ChipRow, MetricCard } from "@/components/decision/DecisionUi";
import { parseRupees } from "@/components/decision/tones";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const SLAB_PRESETS = [0, 10, 20, 30] as const;
const BUCKET_ORDER: readonly GainBucket[] = ["stcg", "ltcg", "intraday", "fno"];

const DATE_FMT = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});
const fmtDay = (day: string) => DATE_FMT.format(new Date(`${day}T00:00:00Z`));
const signed = (n: number) => `${n >= 0 ? "+" : "−"}${inr(Math.abs(n))}`;

function normalizeAssumptions(raw: unknown): TaxAssumptions {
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

function rateLabel(bucket: GainBucket, slab: number): string {
  switch (bucket) {
    case "stcg":
      return `${TAX_RULES.stcgRatePct}%`;
    case "ltcg":
      return `${TAX_RULES.ltcgRatePct}% > ₹1.25L`;
    default:
      return `Slab ${slab}%`;
  }
}

export default function CapitalGainsPanel() {
  const { trades, isSandboxMode } = useStore();
  const today = todayLocalISO();
  const currentFy = financialYearOf(today);
  const [assumptions, setAssumptions] = useLocalSetting(TAX_ASSUMPTIONS_KEY, normalizeAssumptions);
  const [showInputs, setShowInputs] = useState(false);

  const fys = useMemo(
    () =>
      financialYearsFrom(
        trades.filter((t) => t.status === "closed" && t.exitDate).map((t) => t.exitDate!),
        currentFy,
      ),
    [trades, currentFy],
  );
  const [fy, setFy] = useState(currentFy);
  const result = useMemo(
    () => computeCapitalGains(trades, fy, assumptions),
    [trades, fy, assumptions],
  );
  const radar = useMemo(() => ltcgCliffRadar(trades, today), [trades, today]);
  const fyEnd = financialYearRange(fy).to;

  const patch = (p: Partial<TaxAssumptions>) => setAssumptions({ ...assumptions, ...p });
  const ex = result.ltcgExemption;
  const usedPct = Math.min(100, (ex.used / ex.limit) * 100);

  return (
    <section className="space-y-4">
      {/* ── Controls ─────────────────────────────────────────────────────── */}
      <div className="glass rounded-2xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display font-semibold tracking-tight">
              Capital gains & tax harvesting
            </h2>
            <p className="text-[11px] text-muted-foreground">
              Realized Swing Desk trades, FY by exit date ·{" "}
              {isSandboxMode ? "demo sandbox numbers" : "your logged trades"}
            </p>
          </div>
          <label className="flex items-center gap-2 text-[10px] uppercase tracking-wider text-muted-foreground">
            Financial year
            <select
              value={fy}
              onChange={(e) => setFy(e.target.value)}
              className="h-8 rounded-lg border border-glass-border bg-input/40 px-2 text-xs text-foreground normal-case tracking-normal"
            >
              {fys.map((y) => (
                <option key={y} value={y}>
                  FY {y}
                  {y === currentFy ? " (current)" : ""}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <ChipRow label="Slab rate">
            {SLAB_PRESETS.map((s) => (
              <Chip
                key={s}
                active={assumptions.slabRatePct === s}
                onClick={() => patch({ slabRatePct: s })}
              >
                {s}%
              </Chip>
            ))}
          </ChipRow>
          <button
            type="button"
            aria-expanded={showInputs}
            onClick={() => setShowInputs((v) => !v)}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            <ChevronDown
              className={cn("size-3.5 transition-transform", showInputs && "rotate-180")}
            />
            Brought-forward losses & external LTCG
          </button>
        </div>
        {showInputs && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <RupeeInput
              id="tax-bf-stcl"
              label="Brought-forward STCL (₹)"
              value={assumptions.broughtForwardStcl}
              onChange={(v) => patch({ broughtForwardStcl: v })}
            />
            <RupeeInput
              id="tax-bf-ltcl"
              label="Brought-forward LTCL (₹)"
              value={assumptions.broughtForwardLtcl}
              onChange={(v) => patch({ broughtForwardLtcl: v })}
            />
            <RupeeInput
              id="tax-other-ltcg"
              label="Other equity / MF LTCG this FY (₹)"
              value={assumptions.otherEquityLtcg}
              onChange={(v) => patch({ otherEquityLtcg: v })}
            />
          </div>
        )}
      </div>

      {/* ── Headline ─────────────────────────────────────────────────────── */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <MetricCard
          icon={Wallet}
          label="Pre-tax realized P&L"
          value={<Sensitive>{signed(result.preTaxNetPnl)}</Sensitive>}
          hint={`FY ${fy}${result.excludedNoExit ? ` · ${result.excludedNoExit} without exit price skipped` : ""}`}
        />
        <MetricCard
          icon={Receipt}
          label="Estimated tax (incl. 4% cess)"
          verdict={result.tax.total > 0 ? "amber" : "green"}
          value={<Sensitive>{inr(result.tax.total)}</Sensitive>}
          hint={
            result.effectiveTaxRatePct === null
              ? "No taxable gain this year"
              : `${result.effectiveTaxRatePct.toFixed(1)}% effective rate`
          }
        />
        <MetricCard
          icon={Landmark}
          label="True post-tax P&L"
          verdict={result.postTaxNetPnl >= 0 ? "green" : "red"}
          value={<Sensitive>{signed(result.postTaxNetPnl)}</Sensitive>}
          hint={
            <>
              STCG <Sensitive>{inr(result.tax.stcg)}</Sensitive> · LTCG{" "}
              <Sensitive>{inr(result.tax.ltcg)}</Sensitive> · business{" "}
              <Sensitive>{inr(result.tax.business)}</Sensitive> (before cess)
            </>
          }
        />
      </div>

      {/* ── LTCG exemption meter ─────────────────────────────────────────── */}
      <div className="glass rounded-2xl p-5 space-y-2.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="font-display font-semibold tracking-tight">₹1.25L LTCG exemption</h3>
          <p className="text-xs text-muted-foreground tnum">
            <Sensitive>{inr(ex.used)}</Sensitive> used of {inr(ex.limit)}
          </p>
        </div>
        <div
          className="h-2.5 rounded-full bg-white/5 overflow-hidden"
          role="progressbar"
          aria-label="LTCG exemption used"
          aria-valuemin={0}
          aria-valuemax={ex.limit}
          aria-valuenow={ex.used}
        >
          <div
            className="h-full gradient-primary transition-all"
            style={{ width: `${usedPct}%` }}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          {ex.remaining > 0 ? (
            <>
              <span className="text-success font-medium">
                <Sensitive>{inr(ex.remaining)}</Sensitive>
              </span>{" "}
              of tax-free long-term gains still unused — booking (and re-buying) up to that much
              before {fmtDay(fyEnd)} saves up to{" "}
              <span className="text-success font-medium">
                <Sensitive>{inr(ex.maxHarvestableSavings)}</Sensitive>
              </span>{" "}
              of future tax.
            </>
          ) : (
            "Exemption fully used this year — further long-term gains are taxed at 12.5%."
          )}
        </p>
      </div>

      {/* ── 4-bucket breakdown ───────────────────────────────────────────── */}
      <div className="glass rounded-2xl p-5">
        <h3 className="font-display font-semibold tracking-tight mb-3">Tax breakdown by bucket</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-xs min-w-[560px]">
            <thead>
              <tr className="text-[10px] uppercase tracking-wider text-muted-foreground text-left">
                <th className="font-normal pb-2 pr-2">Bucket</th>
                <th className="font-normal pb-2 pr-2">Rate</th>
                <th className="font-normal pb-2 pr-2 text-right">Gains</th>
                <th className="font-normal pb-2 pr-2 text-right">Losses set off</th>
                <th className="font-normal pb-2 pr-2 text-right">Taxable</th>
                <th className="font-normal pb-2 pr-2 text-right">Tax</th>
                <th className="font-normal pb-2 text-right">Carry forward</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-glass-border">
              {BUCKET_ORDER.map((k) => (
                <BucketRow
                  key={k}
                  b={result.buckets[k]}
                  rate={rateLabel(k, assumptions.slabRatePct)}
                />
              ))}
            </tbody>
          </table>
        </div>
        {result.carryForward.business > 0 && (
          <p className="text-[11px] text-muted-foreground mt-3">
            An F&O loss can also be set off against capital gains in the same year — this estimate
            carries it forward instead, so actual tax may be lower.
          </p>
        )}
      </div>

      {/* ── LTCG cliff watchlist ─────────────────────────────────────────── */}
      <div className="glass rounded-2xl p-5">
        <h3 className="font-display font-semibold tracking-tight flex items-center gap-2">
          <Hourglass className="size-4 text-primary" /> LTCG cliff watchlist
        </h3>
        <p className="text-[11px] text-muted-foreground mb-3">
          Open equity positions turning long-term within {LTCG_RADAR_WINDOW_DAYS} days — selling
          before the date means 20% STCG instead of 12.5% (or 0% inside the exemption).
        </p>
        {radar.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No open positions are near the 12-month mark.
          </p>
        ) : (
          <ul className="divide-y divide-glass-border">
            {radar.map((r) => (
              <li
                key={r.tradeId}
                className="py-2.5 flex flex-wrap items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium">{r.ticker}</p>
                  <p className="text-[11px] text-muted-foreground">
                    Bought {fmtDay(r.entryDate)} · held {r.heldDays}d · invested{" "}
                    <Sensitive>{inr(r.invested)}</Sensitive>
                  </p>
                </div>
                <div className="text-right">
                  <p
                    className={cn(
                      "text-sm font-semibold tnum",
                      r.daysUntilLtcg <= 30 ? "text-warning" : "text-foreground",
                    )}
                  >
                    {r.daysUntilLtcg} day{r.daysUntilLtcg !== 1 ? "s" : ""} to go
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    Long-term from {fmtDay(r.ltcgEligibleDate)}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <p className="flex items-start gap-1.5 text-[11px] text-muted-foreground px-1">
        <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
        Estimate based on logged trades under Indian Tax Year rules (excl. surcharge). Verify with
        your broker tax P&L / CA before filing.
      </p>
    </section>
  );
}

function BucketRow({ b, rate }: { b: BucketBreakdown; rate: string }) {
  const losses = b.grossLoss + b.lossesSetOff;
  return (
    <tr>
      <td className="py-2 pr-2">
        {GAIN_BUCKET_LABEL[b.bucket]}
        <span className="text-muted-foreground"> · {b.trades}</span>
      </td>
      <td className="py-2 pr-2 text-muted-foreground">{rate}</td>
      <td className="py-2 pr-2 text-right tnum">
        <Sensitive>{inr(b.grossGain)}</Sensitive>
      </td>
      <td className="py-2 pr-2 text-right tnum text-muted-foreground">
        <Sensitive>{losses > 0 ? `−${inr(losses)}` : inr(0)}</Sensitive>
        {b.exemption > 0 && (
          <span className="block text-[10px]">
            exempt <Sensitive>{inr(b.exemption)}</Sensitive>
          </span>
        )}
      </td>
      <td className="py-2 pr-2 text-right tnum">
        <Sensitive>{inr(b.taxable)}</Sensitive>
      </td>
      <td className={cn("py-2 pr-2 text-right tnum font-medium", b.tax > 0 && "text-warning")}>
        <Sensitive>{inr(b.tax)}</Sensitive>
      </td>
      <td className={cn("py-2 text-right tnum", b.carryForwardLoss > 0 && "text-success")}>
        <Sensitive>{b.carryForwardLoss > 0 ? inr(b.carryForwardLoss) : "—"}</Sensitive>
      </td>
    </tr>
  );
}

function RupeeInput({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="min-w-0">
      <Label htmlFor={id} className="text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        inputMode="decimal"
        value={value === 0 ? "" : String(value)}
        placeholder="0"
        onChange={(e) => onChange(parseRupees(e.target.value))}
        className="mt-1.5 bg-input/40 border-glass-border tnum h-8"
        autoComplete="off"
      />
    </div>
  );
}
