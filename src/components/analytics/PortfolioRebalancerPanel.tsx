/**
 * /analytics → "Rebalancer & SIP Router" tab: current vs target mix across
 * Equity / Mutual Funds / Debt-FD / Cash, drift against a threshold, and two
 * plans from src/lib/rebalanceEngine.ts — route next month's contribution
 * into underweight buckets only (nothing sold, no tax), or a full sell + buy
 * rebalance. Targets, threshold and mode persist per device via
 * localSettings.ts; the contribution starts from the blueprint's monthly
 * surplus. Default export: lazy-loaded by the analytics route.
 */

import { useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowDownRight,
  ArrowUpRight,
  CalendarClock,
  ChevronDown,
  CircleCheck,
  FlaskConical,
  Info,
  Scale,
  Wallet,
} from "lucide-react";
import {
  analyzeRebalance,
  ASSET_BUCKET_LABEL,
  ASSET_BUCKETS,
  bucketHoldings,
  DEFAULT_DRIFT_THRESHOLD_PCT,
  REBALANCE_PRESETS,
  validateWeights,
  type AssetBucket,
  type BucketRow,
  type RebalancePreset,
  type TargetWeights,
} from "@/lib/rebalanceEngine";
import { REBALANCE_SETTINGS_KEY, useLocalSetting } from "@/lib/localSettings";
import { getSnapshotTargets, useStore } from "@/lib/store";
import { useFinancialSnapshot } from "@/lib/useFinancialSnapshot";
import { inr } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Sensitive } from "@/components/Sensitive";
import { Chip, ChipRow, MetricCard, Segmented } from "@/components/decision/DecisionUi";
import { parseRupees } from "@/components/decision/tones";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type RebalanceMode = "sip" | "full";

type RebalanceSettings = {
  preset: RebalancePreset | "custom";
  weights: TargetWeights;
  driftThresholdPct: number;
  mode: RebalanceMode;
};

const DEFAULT_PRESET: RebalancePreset = "balanced";
const THRESHOLD_CHOICES = [3, 5, 10] as const;
const PRESET_ORDER: readonly RebalancePreset[] = ["growth", "balanced", "conservative"];

const BUCKET_COLOR: Record<AssetBucket, string> = {
  equity: "#6366F1",
  mutual_funds: "#10B981",
  debt_fd: "#F59E0B",
  cash: "#06B6D4",
};

const MODE_OPTIONS: { value: RebalanceMode; label: string }[] = [
  { value: "sip", label: "Tax-Free SIP Route (Recommended)" },
  { value: "full", label: "Full Rebalance (Sell + Buy)" },
];

const pct = (n: number) => `${n.toFixed(1)}%`;
const signedPct = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(1)}%`;

function normalizeSettings(raw: unknown): RebalanceSettings {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const fallback = REBALANCE_PRESETS[DEFAULT_PRESET].weights;
  const rw =
    r.weights && typeof r.weights === "object" ? (r.weights as Record<string, unknown>) : null;
  const weights = { ...fallback };
  if (rw) {
    for (const b of ASSET_BUCKETS) {
      const v = rw[b];
      weights[b] =
        typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : fallback[b];
    }
  }
  const t = r.driftThresholdPct;
  return {
    preset: presetFor(weights),
    weights,
    driftThresholdPct:
      typeof t === "number" && Number.isFinite(t) && t > 0 && t <= 50
        ? t
        : DEFAULT_DRIFT_THRESHOLD_PCT,
    mode: r.mode === "full" ? "full" : "sip",
  };
}

/** The preset these weights spell out, if any — typing 45/35/10/10 lights up "Growth". */
function presetFor(weights: TargetWeights): RebalanceSettings["preset"] {
  return (
    PRESET_ORDER.find((p) =>
      ASSET_BUCKETS.every((b) => REBALANCE_PRESETS[p].weights[b] === weights[b]),
    ) ?? "custom"
  );
}

/** "" → 0; "12.5" → 12.5; anything else → NaN (the input reverts). */
function parsePct(text: string): number {
  const s = text.trim();
  if (s === "") return 0;
  return /^\d*\.?\d*$/.test(s) ? Number(s) : Number.NaN;
}

function monthsLabel(m: number): string {
  if (m < 12) return `${m} month${m !== 1 ? "s" : ""}`;
  return `${m} months (~${(m / 12).toFixed(1)} yrs)`;
}

export default function PortfolioRebalancerPanel() {
  const { brokerPartitions, accountModes, latestSnapshotValues, isSandboxMode } = useStore();
  const fin = useFinancialSnapshot();
  const nav = useNavigate();
  const [settings, setSettings] = useLocalSetting(REBALANCE_SETTINGS_KEY, normalizeSettings);
  const [weightDrafts, setWeightDrafts] = useState<Partial<Record<AssetBucket, string>>>({});
  const [contribDraft, setContribDraft] = useState<string | null>(null);
  const [showMapping, setShowMapping] = useState(false);

  const surplus = Math.max(0, Math.round(fin.monthlySurplus));
  const contribution = contribDraft === null ? surplus : parseRupees(contribDraft);

  const { balances, holdings } = useMemo(
    () => bucketHoldings(getSnapshotTargets(brokerPartitions, accountModes), latestSnapshotValues),
    [brokerPartitions, accountModes, latestSnapshotValues],
  );
  const result = useMemo(
    () =>
      analyzeRebalance({
        balances,
        targetWeights: settings.weights,
        driftThresholdPct: settings.driftThresholdPct,
        monthlyContribution: contribution,
      }),
    [balances, settings.weights, settings.driftThresholdPct, contribution],
  );
  const weightCheck = validateWeights(settings.weights);

  const patch = (p: Partial<RebalanceSettings>) => setSettings({ ...settings, ...p });
  const pickPreset = (p: RebalancePreset) => {
    setWeightDrafts({});
    patch({ preset: p, weights: { ...REBALANCE_PRESETS[p].weights } });
  };
  const editWeight = (b: AssetBucket, text: string) => {
    setWeightDrafts((d) => ({ ...d, [b]: text }));
    const v = parsePct(text);
    if (!Number.isFinite(v)) return;
    const weights = { ...settings.weights, [b]: v };
    patch({ preset: presetFor(weights), weights });
  };
  // A draft shows only while it still says the stored weight ("12." while typing).
  const shownWeight = (b: AssetBucket) => {
    const d = weightDrafts[b];
    return d !== undefined && parsePct(d) === settings.weights[b] ? d : String(settings.weights[b]);
  };

  const sortedHoldings = useMemo(
    () =>
      [...holdings].sort(
        (a, b) =>
          ASSET_BUCKETS.indexOf(a.bucket) - ASSET_BUCKETS.indexOf(b.bucket) || b.value - a.value,
      ),
    [holdings],
  );

  return (
    <section className="space-y-4">
      {/* ── Targets ──────────────────────────────────────────────────────── */}
      <div className="glass rounded-2xl p-4 space-y-3">
        <div>
          <h2 className="font-display font-semibold tracking-tight">
            Portfolio rebalancer & SIP router
          </h2>
          <p className="text-[11px] text-muted-foreground">
            Latest snapshot of every partition and bank account ·{" "}
            {isSandboxMode ? "demo sandbox numbers" : "your recorded holdings"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <ChipRow label="Target mix">
            {PRESET_ORDER.map((p) => (
              <Chip key={p} active={settings.preset === p} onClick={() => pickPreset(p)}>
                {REBALANCE_PRESETS[p].label}
              </Chip>
            ))}
            {settings.preset === "custom" && (
              <span className="text-xs px-2.5 py-1 rounded-full border border-primary/50 bg-primary/15">
                Custom
              </span>
            )}
          </ChipRow>
          <ChipRow label="Drift band">
            {THRESHOLD_CHOICES.map((t) => (
              <Chip
                key={t}
                active={settings.driftThresholdPct === t}
                onClick={() => patch({ driftThresholdPct: t })}
              >
                ±{t}%
              </Chip>
            ))}
          </ChipRow>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {ASSET_BUCKETS.map((b) => (
            <div key={b} className="min-w-0">
              <Label
                htmlFor={`rebalance-w-${b}`}
                className="text-[10px] uppercase tracking-wider text-muted-foreground flex items-center gap-1.5"
              >
                <span className="size-2 rounded-full" style={{ background: BUCKET_COLOR[b] }} />
                {ASSET_BUCKET_LABEL[b]} %
              </Label>
              <Input
                id={`rebalance-w-${b}`}
                inputMode="decimal"
                value={shownWeight(b)}
                onChange={(e) => editWeight(b, e.target.value)}
                className="mt-1.5 bg-input/40 border-glass-border tnum h-8"
                autoComplete="off"
              />
            </div>
          ))}
        </div>
        <p
          className={cn(
            "text-xs tnum",
            weightCheck.ok ? "text-muted-foreground" : "text-destructive font-medium",
          )}
          role={weightCheck.ok ? undefined : "alert"}
        >
          Total {weightCheck.total}%
          {weightCheck.ok
            ? " ✓"
            : ` — targets must add up to 100% (${weightCheck.total > 100 ? "remove" : "add"} ${Math.abs(Math.round((100 - weightCheck.total) * 100) / 100)}%)`}
        </p>
      </div>

      {!result.ok && result.reason === "empty" && (
        <div className="glass rounded-2xl p-8 text-center space-y-3">
          <Scale className="size-8 text-primary mx-auto" />
          <p className="font-display font-semibold">No holdings to rebalance yet</p>
          <p className="text-sm text-muted-foreground max-w-md mx-auto">
            Record a portfolio snapshot for your partitions and bank accounts — the rebalancer reads
            the latest value of each.
          </p>
          <Button
            size="sm"
            onClick={() => void nav({ to: "/analytics", search: { action: "add-snapshot" } })}
          >
            Record a snapshot
          </Button>
        </div>
      )}

      {!result.ok && result.reason === "weights" && (
        <div className="glass rounded-2xl p-6 text-center text-sm text-muted-foreground">
          Fix the target mix above (it adds up to {result.total}%) to see your drift and plan.
        </div>
      )}

      {result.ok && (
        <>
          {/* ── Headline ─────────────────────────────────────────────────── */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <MetricCard
              icon={Wallet}
              label="Portfolio value"
              value={<Sensitive>{inr(result.total)}</Sensitive>}
              hint={`${holdings.length} holding${holdings.length !== 1 ? "s" : ""} across 4 asset classes`}
            />
            <MetricCard
              icon={Scale}
              label="Allocation status"
              verdict={result.balanced ? "green" : "amber"}
              value={
                result.balanced
                  ? "Within band"
                  : `${result.rows.filter((r) => r.status !== "on_target").length} off target`
              }
              hint={`Drift band ±${settings.driftThresholdPct}% of the portfolio`}
            />
            <MetricCard
              icon={CalendarClock}
              label="Balanced via SIP in"
              verdict={
                result.sip.monthsToBalance === null
                  ? "amber"
                  : result.sip.monthsToBalance <= 12
                    ? "green"
                    : "amber"
              }
              value={
                result.sip.monthsToBalance === 0
                  ? "Already"
                  : result.sip.monthsToBalance === null
                    ? "—"
                    : monthsLabel(result.sip.monthsToBalance)
              }
              hint={
                result.sip.contribution > 0 ? (
                  <>
                    at <Sensitive>{inr(result.sip.contribution)}</Sensitive>/month, nothing sold
                  </>
                ) : (
                  "Add a monthly contribution below"
                )
              }
            />
          </div>

          {/* ── Current vs target ────────────────────────────────────────── */}
          <div className="glass rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="font-display font-semibold tracking-tight">Current vs target</h3>
              <p className="text-[11px] text-muted-foreground flex items-center gap-1.5">
                <span className="inline-block h-3 w-0.5 bg-foreground/70" /> target
              </p>
            </div>
            <ul className="space-y-3.5">
              {result.rows.map((r) => (
                <DriftRow key={r.bucket} row={r} />
              ))}
            </ul>
            <button
              type="button"
              aria-expanded={showMapping}
              onClick={() => setShowMapping((v) => !v)}
              className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              <ChevronDown
                className={cn("size-3.5 transition-transform", showMapping && "rotate-180")}
              />
              How your holdings were classified
            </button>
            {showMapping && (
              <div className="space-y-2">
                <ul className="divide-y divide-glass-border text-xs">
                  {sortedHoldings.map((h) => (
                    <li key={h.id} className="py-1.5 flex items-center justify-between gap-3">
                      <span className="min-w-0 truncate">{h.name}</span>
                      <span className="flex items-center gap-3 shrink-0">
                        <span className="text-muted-foreground flex items-center gap-1.5">
                          <span
                            className="size-2 rounded-full"
                            style={{ background: BUCKET_COLOR[h.bucket] }}
                          />
                          {ASSET_BUCKET_LABEL[h.bucket]}
                        </span>
                        <span className="tnum w-24 text-right">
                          <Sensitive>{inr(h.value)}</Sensitive>
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="text-[11px] text-muted-foreground">
                  Bank, cash and liquid partitions → Cash · names with FD, RD, debt, liquid fund,
                  bond or gilt → Debt / FD · Mutual Funds partitions → Mutual Funds · everything
                  else (stocks, ETFs, crypto) → Equity. Same rules as the Emergency Stress Test.
                </p>
              </div>
            )}
          </div>

          {/* ── Plan ─────────────────────────────────────────────────────── */}
          <div className="glass rounded-2xl p-5 space-y-4">
            <Segmented
              ariaLabel="Rebalancing method"
              value={settings.mode}
              onChange={(mode) => patch({ mode })}
              options={MODE_OPTIONS}
            />

            {settings.mode === "sip" ? (
              <div className="space-y-3">
                <div className="max-w-xs">
                  <Label
                    htmlFor="rebalance-contribution"
                    className="text-[10px] uppercase tracking-wider text-muted-foreground"
                  >
                    Monthly contribution (₹)
                  </Label>
                  <Input
                    id="rebalance-contribution"
                    inputMode="decimal"
                    value={contribDraft ?? (surplus === 0 ? "" : String(surplus))}
                    placeholder="0"
                    onChange={(e) => setContribDraft(e.target.value)}
                    className="mt-1.5 bg-input/40 border-glass-border tnum h-8"
                    autoComplete="off"
                  />
                  <p className="text-[10px] text-muted-foreground mt-1">
                    {contribDraft === null ? (
                      "Pre-filled from your blueprint's monthly surplus."
                    ) : (
                      <button
                        type="button"
                        className="underline underline-offset-2 hover:text-foreground"
                        onClick={() => setContribDraft(null)}
                      >
                        Reset to blueprint surplus (<Sensitive>{inr(surplus)}</Sensitive>)
                      </button>
                    )}
                  </p>
                </div>

                {result.sip.contribution > 0 ? (
                  <ul className="divide-y divide-glass-border">
                    {ASSET_BUCKETS.map((b) => {
                      const amount = result.sip.allocation[b];
                      return (
                        <li
                          key={b}
                          className="py-2 flex flex-wrap items-center justify-between gap-2 text-sm"
                        >
                          <span className="flex items-center gap-2">
                            <span
                              className="size-2 rounded-full"
                              style={{ background: BUCKET_COLOR[b] }}
                            />
                            {ASSET_BUCKET_LABEL[b]}
                          </span>
                          <span className="flex items-center gap-3">
                            <span className="text-[11px] text-muted-foreground tnum">
                              {pct(result.rows.find((r) => r.bucket === b)!.currentPct)} →{" "}
                              {pct(result.sip.postWeights[b])}
                            </span>
                            <span
                              className={cn(
                                "tnum font-medium w-28 text-right",
                                amount > 0 ? "text-success" : "text-muted-foreground",
                              )}
                            >
                              {amount > 0 ? <Sensitive>+{inr(amount)}</Sensitive> : "skip"}
                            </span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Enter a monthly contribution to see where it should go.
                  </p>
                )}
                <p className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
                  <CircleCheck className="size-3.5 shrink-0 mt-0.5 text-success" />
                  New money goes only to buckets below target, split by how far each is short —
                  nothing is sold, so no capital gains tax is triggered.
                  {result.sip.monthsToBalance === null && result.sip.contribution > 0
                    ? " At this amount the mix won't come within the band for 50 years — consider a partial rebalance."
                    : ""}
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {result.full.totalSell === 0 ? (
                  <p className="text-sm text-muted-foreground">Already exactly on target.</p>
                ) : (
                  <ul className="divide-y divide-glass-border">
                    {ASSET_BUCKETS.map((b) => {
                      const t = result.full.trades[b];
                      return (
                        <li
                          key={b}
                          className="py-2 flex items-center justify-between gap-2 text-sm"
                        >
                          <span className="flex items-center gap-2">
                            <span
                              className="size-2 rounded-full"
                              style={{ background: BUCKET_COLOR[b] }}
                            />
                            {ASSET_BUCKET_LABEL[b]}
                          </span>
                          <span
                            className={cn(
                              "tnum font-medium flex items-center gap-1",
                              t > 0
                                ? "text-success"
                                : t < 0
                                  ? "text-warning"
                                  : "text-muted-foreground",
                            )}
                          >
                            {t > 0 ? (
                              <>
                                <ArrowUpRight className="size-3.5" /> Buy{" "}
                                <Sensitive>{inr(t)}</Sensitive>
                              </>
                            ) : t < 0 ? (
                              <>
                                <ArrowDownRight className="size-3.5" /> Sell{" "}
                                <Sensitive>{inr(-t)}</Sensitive>
                              </>
                            ) : (
                              "hold"
                            )}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <p className="text-xs text-muted-foreground tnum">
                  Total sell <Sensitive>{inr(result.full.totalSell)}</Sensitive> · total buy{" "}
                  <Sensitive>{inr(result.full.totalBuy)}</Sensitive>
                </p>
                {result.full.taxableSells.length > 0 && (
                  <div className="rounded-xl border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs flex items-start gap-2">
                    <Info className="size-3.5 shrink-0 mt-0.5 text-warning" />
                    <p>
                      Selling{" "}
                      {result.full.taxableSells.map((b) => ASSET_BUCKET_LABEL[b]).join(" and ")} can
                      realise capital gains
                      {result.full.taxableSells.some((b) => b !== "debt_fd") &&
                        " — equity and equity-fund gains are taxed at 20% (held ≤ 12 months) or 12.5% above ₹1.25L a year"}
                      {result.full.taxableSells.includes("debt_fd") &&
                        "; debt-fund gains and broken-FD interest at your slab rate"}
                      .{" "}
                      <Link
                        to="/analytics"
                        search={{ tab: "tax" }}
                        replace
                        className="text-primary underline underline-offset-2"
                      >
                        Check your FY tax first →
                      </Link>
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}

      <p className="flex items-start gap-1.5 text-[11px] text-muted-foreground px-1">
        <FlaskConical className="size-3.5 shrink-0 mt-0.5" />
        Planning sandbox — FinStride never places orders or moves money. Use these figures as a
        guide for your next investment; they don't change your recorded portfolio.
      </p>
    </section>
  );
}

function DriftRow({ row }: { row: BucketRow }) {
  const tone =
    row.status === "on_target"
      ? "text-success border-success/30 bg-success/10"
      : "text-warning border-warning/30 bg-warning/10";
  return (
    <li className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm flex items-center gap-2">
          <span className="size-2 rounded-full" style={{ background: BUCKET_COLOR[row.bucket] }} />
          {ASSET_BUCKET_LABEL[row.bucket]}
        </span>
        <span className={cn("text-[11px] px-2 py-0.5 rounded-full border tnum", tone)}>
          {row.status === "on_target"
            ? `On target ${signedPct(row.driftPct)}`
            : `${row.status === "overweight" ? "Overweight" : "Underweight"} ${signedPct(row.driftPct)}`}
        </span>
      </div>
      <div
        className="relative h-2.5 rounded-full bg-white/5"
        role="img"
        aria-label={`${ASSET_BUCKET_LABEL[row.bucket]}: ${pct(row.currentPct)} now, target ${pct(row.targetPct)}`}
      >
        <div
          className="absolute inset-y-0 left-0 rounded-full transition-all"
          style={{
            width: `${Math.min(100, row.currentPct)}%`,
            background: BUCKET_COLOR[row.bucket],
          }}
        />
        <div
          className="absolute -top-1 -bottom-1 w-0.5 bg-foreground/70"
          style={{ left: `calc(${Math.min(100, row.targetPct)}% - 1px)` }}
        />
      </div>
      <p className="text-[11px] text-muted-foreground tnum">
        <Sensitive>{inr(row.currentValue)}</Sensitive> · {pct(row.currentPct)} now · target{" "}
        {pct(row.targetPct)}
        {Math.abs(row.driftRs) >= 1 && (
          <>
            {" · "}
            <Sensitive>{inr(Math.abs(row.driftRs))}</Sensitive> {row.driftRs > 0 ? "over" : "under"}
          </>
        )}
      </p>
    </li>
  );
}
