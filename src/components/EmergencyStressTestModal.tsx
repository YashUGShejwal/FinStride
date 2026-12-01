/**
 * Emergency-fund zero-income stress test. Tiers come from the user's latest
 * holdings (classifyLiquidityTiers) and the burn profile from the blueprint +
 * last 3 months of ledger (deriveBurnProfile); every control re-runs
 * runStressTest (src/lib/stressTestEngine.ts) live. Nothing is saved — works
 * the same in the demo sandbox. "Save Emergency Target as Milestone" reuses
 * the Wealth hand-off (milestoneHandoff.ts).
 */

import { useEffect, useMemo, useState } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ArrowRight, CalendarX, ChevronDown, Flame, LifeBuoy, Sparkles, Timer } from "lucide-react";
import { classifyLiquidityTiers, deriveBurnProfile } from "@/lib/financialSnapshot";
import { stashMilestoneDraft } from "@/lib/milestoneHandoff";
import {
  RESILIENCE_LABEL,
  RESILIENCE_THRESHOLDS,
  STRESS_DEFAULTS,
  runStressTest,
  type Resilience,
  type StressResult,
} from "@/lib/stressTestEngine";
import type { Verdict } from "@/lib/affordabilityEngine";
import { useFinancialSnapshot } from "@/lib/useFinancialSnapshot";
import { getSnapshotTargets, useStore } from "@/lib/store";
import { inr, inrCompact } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Sensitive } from "@/components/Sensitive";
import { Chip, ChipRow, MetricCard, VerdictBanner } from "@/components/decision/DecisionUi";
import { parseRupees } from "@/components/decision/tones";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const HORIZON_PRESETS = [3, 6, 9, 12, 18] as const;
const SHOCK_PRESETS = [
  { label: "₹0", value: 0 },
  { label: "₹50K", value: 50_000 },
  { label: "₹1L", value: 100_000 },
  { label: "₹2L", value: 200_000 },
] as const;

const RESILIENCE_VERDICT: Record<Resilience, Verdict> = {
  resilient: "green",
  vulnerable: "amber",
  critical: "red",
};

const TIER_COLORS = {
  tier1: "oklch(0.72 0.18 155)",
  tier2: "oklch(0.72 0.14 195)",
  tier3: "oklch(0.78 0.16 75)",
  shortfall: "oklch(0.7 0.22 20)",
} as const;

const fmtMonths = (m: number | null) => (m === null ? "Indefinite" : `${m.toFixed(1)} mo`);

export function EmergencyStressTestModal({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const {
    transactions,
    blueprintSettings,
    customObligations,
    brokerPartitions,
    accountModes,
    latestSnapshotValues,
    currentNetWorth,
    isSandboxMode,
    isStealthMode,
  } = useStore();
  const fin = useFinancialSnapshot();
  const nav = useNavigate();
  const path = useRouterState({ select: (s) => s.location.pathname });

  const tiers = useMemo(
    () =>
      classifyLiquidityTiers(
        getSnapshotTargets(brokerPartitions, accountModes),
        latestSnapshotValues,
      ),
    [brokerPartitions, accountModes, latestSnapshotValues],
  );
  const profile = useMemo(
    () =>
      deriveBurnProfile({
        transactions,
        blueprint: blueprintSettings,
        customObligations,
        now: new Date(),
      }),
    [transactions, blueprintSettings, customObligations],
  );

  const [horizon, setHorizon] = useState<number>(STRESS_DEFAULTS.horizonMonths);
  const [cutPct, setCutPct] = useState<number>(STRESS_DEFAULTS.discretionaryCutPct);
  const [shockText, setShockText] = useState("0");
  const [showBuffers, setShowBuffers] = useState(false);
  const [severanceText, setSeveranceText] = useState("");
  const [sideIncomeText, setSideIncomeText] = useState("");
  const [includeTier3, setIncludeTier3] = useState(false);
  const [tier3Haircut, setTier3Haircut] = useState<number>(STRESS_DEFAULTS.tier3CrashHaircutPct);
  const [showBurn, setShowBurn] = useState(false);
  const [fixedText, setFixedText] = useState("");
  const [essentialText, setEssentialText] = useState("");
  const [discretionaryText, setDiscretionaryText] = useState("");
  const [showHoldings, setShowHoldings] = useState(false);

  // Re-seed the burn profile from live data every time the dialog opens.
  useEffect(() => {
    if (!open) return;
    setFixedText(String(Math.round(profile.fixedObligations)));
    setEssentialText(String(Math.round(profile.essentialLiving)));
    setDiscretionaryText(String(Math.round(profile.discretionarySpend)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const reset = () => {
    setHorizon(STRESS_DEFAULTS.horizonMonths);
    setCutPct(STRESS_DEFAULTS.discretionaryCutPct);
    setShockText("0");
    setShowBuffers(false);
    setSeveranceText("");
    setSideIncomeText("");
    setIncludeTier3(false);
    setTier3Haircut(STRESS_DEFAULTS.tier3CrashHaircutPct);
    setShowBurn(false);
    setShowHoldings(false);
  };

  const shock = parseRupees(shockText);
  const discretionary = parseRupees(discretionaryText);
  const result = useMemo<StressResult>(
    () =>
      runStressTest({
        tier1Liquid: tiers.tier1,
        tier2NearLiquid: tiers.tier2,
        tier3MarketAssets: tiers.tier3,
        includeTier3,
        tier3CrashHaircutPct: tier3Haircut,
        fixedObligations: parseRupees(fixedText),
        essentialLiving: parseRupees(essentialText),
        discretionarySpend: discretionary,
        discretionaryCutPct: cutPct,
        oneTimeShock: shock,
        severanceOrBuffer: parseRupees(severanceText),
        sideIncomeMonthly: parseRupees(sideIncomeText),
        horizonMonths: horizon,
        monthlyNormalSurplus: fin.monthlySurplus,
        startDate: new Date(),
      }),
    [
      tiers,
      includeTier3,
      tier3Haircut,
      fixedText,
      essentialText,
      discretionary,
      cutPct,
      shock,
      severanceText,
      sideIncomeText,
      horizon,
      fin.monthlySurplus,
    ],
  );

  const verdict = RESILIENCE_VERDICT[result.resilience];
  const nextTarget = result.targets.find((t) => t.gap > 0) ?? null;

  const saveTargetAsMilestone = () => {
    if (!nextTarget) return;
    stashMilestoneDraft({
      name: `Emergency fund · ${nextTarget.months}-month target`,
      targetType: "net_worth",
      // Saving the gap in cash raises net worth by exactly the gap.
      targetAmount: Math.round(currentNetWorth + nextTarget.gap),
      isFinanced: false,
    });
    onOpenChange(false);
    reset();
    void nav({
      to: "/wealth",
      search: { action: "add-milestone" },
      replace: path.startsWith("/wealth"),
    });
  };

  const chartData = result.series.map((p) => ({
    month: p.month,
    label: p.label,
    tier1: p.tier1Remaining,
    tier2: p.tier2Remaining,
    tier3: p.tier3Remaining,
    shortfall: -p.shortfall,
  }));

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        onOpenChange(v);
        if (!v) reset();
      }}
    >
      <DialogContent className="glass-strong border-glass-border sm:max-w-4xl w-[calc(100vw-2rem)] max-h-[92vh] flex flex-col gap-0 p-0 overflow-hidden">
        <DialogHeader className="px-6 pt-6 pb-4 border-b border-glass-border shrink-0">
          <DialogTitle className="font-display tracking-tight flex items-center gap-2 flex-wrap">
            <LifeBuoy className="size-4 text-primary" /> Emergency fund stress test
            {isSandboxMode && (
              <span className="inline-flex items-center gap-1 text-[10px] font-sans font-medium px-2 py-0.5 rounded-full border border-primary/30 bg-primary/10 text-primary">
                <Sparkles className="size-3" /> Stress-testing demo numbers
              </span>
            )}
          </DialogTitle>
          <DialogDescription>
            What if your income stopped today? See how long your cash lasts, tier by tier.
          </DialogDescription>
        </DialogHeader>

        <div className="overflow-y-auto">
          {/* ── Hero ─────────────────────────────────────────────────────── */}
          <div className="px-6 pt-5" aria-live="polite">
            <VerdictBanner
              verdict={verdict}
              headline={`${RESILIENCE_LABEL[result.resilience]} — ${fmtMonths(result.survivalMonths.tier1Only)} on Tier 1`}
              summary={
                result.resilience === "resilient"
                  ? `Your liquid cash alone covers at least ${RESILIENCE_THRESHOLDS.resilient} months of crisis spending.`
                  : result.resilience === "vulnerable"
                    ? `Liquid cash covers ${RESILIENCE_THRESHOLDS.vulnerable}–${RESILIENCE_THRESHOLDS.resilient} months — a gap worth closing.`
                    : `Liquid cash runs out within ${RESILIENCE_THRESHOLDS.vulnerable} months of losing your income.`
              }
            />
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 mt-3">
              <MetricCard
                icon={Timer}
                label="Tier-1 survival"
                verdict={verdict}
                value={fmtMonths(result.survivalMonths.tier1Only)}
                hint={`All enabled tiers: ${fmtMonths(result.survivalMonths.allEnabledTiers)}`}
              />
              <MetricCard
                icon={CalendarX}
                label="Zero-cash date"
                verdict={verdict}
                value={result.zeroCashDate.tier1?.label ?? "Never"}
                hint={
                  result.zeroCashDate.allEnabledTiers
                    ? `All tiers: ${result.zeroCashDate.allEnabledTiers.label}`
                    : "Side income covers the burn"
                }
              />
              <MetricCard
                icon={Flame}
                label="Crisis burn"
                value={
                  <>
                    <Sensitive>{inr(result.effectiveMonthlyBurn)}</Sensitive>
                    <span className="text-xs text-muted-foreground font-sans font-normal">
                      {" "}
                      /mo
                    </span>
                  </>
                }
                hint={
                  result.austeritySavings > 0 ? (
                    <>
                      Austerity saves <Sensitive>{inr(result.austeritySavings)}</Sensitive>/mo
                    </>
                  ) : (
                    "No discretionary cut applied"
                  )
                }
              />
            </div>
          </div>

          <div className="grid md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            {/* ── Controls ──────────────────────────────────────────────── */}
            <div className="px-6 py-5 space-y-5 md:border-r border-glass-border">
              <ChipRow label="Horizon">
                {HORIZON_PRESETS.map((m) => (
                  <Chip key={m} active={horizon === m} onClick={() => setHorizon(m)}>
                    {m}m
                  </Chip>
                ))}
              </ChipRow>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <Label className="text-sm text-muted-foreground">Cut discretionary spend</Label>
                  <span className="text-sm font-semibold tnum">{cutPct}%</span>
                </div>
                <Slider
                  aria-label="Cut discretionary spend (percent)"
                  value={[cutPct]}
                  min={0}
                  max={100}
                  step={5}
                  onValueChange={([v]) => setCutPct(v)}
                />
                <p className="text-[11px] text-muted-foreground mt-1.5">
                  Saves <Sensitive>{inr(result.austeritySavings)}</Sensitive>/mo of{" "}
                  <Sensitive>{inr(discretionary)}</Sensitive> discretionary spend.
                </p>
              </div>

              <div className="space-y-2">
                <ChipRow label="One-time shock">
                  {SHOCK_PRESETS.map((s) => (
                    <Chip
                      key={s.value}
                      active={shock === s.value}
                      onClick={() => setShockText(String(s.value))}
                    >
                      {s.label}
                    </Chip>
                  ))}
                </ChipRow>
                <Input
                  aria-label="One-time shock amount (₹)"
                  inputMode="decimal"
                  value={shockText}
                  onChange={(e) => setShockText(e.target.value)}
                  className="bg-input/40 border-glass-border tnum h-8 max-w-[10rem]"
                />
              </div>

              <Disclosure
                open={showBuffers}
                onToggle={() => setShowBuffers((v) => !v)}
                label="Severance & side income"
              >
                <div className="grid grid-cols-2 gap-3">
                  <RupeeField
                    id="stress-severance"
                    label="Severance / buffer (₹)"
                    value={severanceText}
                    onChange={setSeveranceText}
                  />
                  <RupeeField
                    id="stress-side"
                    label="Side income (₹/mo)"
                    value={sideIncomeText}
                    onChange={setSideIncomeText}
                  />
                </div>
              </Disclosure>

              <div className="rounded-2xl border border-glass-border bg-white/[0.03] p-4 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <Label htmlFor="stress-tier3" className="text-sm">
                    Include Equity / MF as last resort
                  </Label>
                  <Switch
                    id="stress-tier3"
                    checked={includeTier3}
                    onCheckedChange={setIncludeTier3}
                  />
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Off by default: job losses tend to arrive in downturns, and selling equities then
                  locks in the fall.
                </p>
                {includeTier3 && (
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <Label className="text-xs text-muted-foreground">Bear-market haircut</Label>
                      <span className="text-sm font-semibold tnum">−{tier3Haircut}%</span>
                    </div>
                    <Slider
                      aria-label="Bear-market haircut on equities (percent)"
                      value={[tier3Haircut]}
                      min={0}
                      max={60}
                      step={5}
                      onValueChange={([v]) => setTier3Haircut(v)}
                    />
                  </div>
                )}
              </div>

              <Disclosure
                open={showBurn}
                onToggle={() => setShowBurn((v) => !v)}
                label="Adjust monthly burn"
              >
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <RupeeField
                    id="stress-fixed"
                    label="Fixed (₹/mo)"
                    value={fixedText}
                    onChange={setFixedText}
                  />
                  <RupeeField
                    id="stress-essential"
                    label="Essentials (₹/mo)"
                    value={essentialText}
                    onChange={setEssentialText}
                  />
                  <RupeeField
                    id="stress-discretionary"
                    label="Discretionary (₹/mo)"
                    value={discretionaryText}
                    onChange={setDiscretionaryText}
                  />
                </div>
                <p className="text-[11px] text-muted-foreground mt-2">
                  Fixed = runrate + EMI + custom dues.{" "}
                  {profile.monthsSampled > 0
                    ? `Essentials and discretionary average your last ${profile.monthsSampled} month${profile.monthsSampled !== 1 ? "s" : ""} of logged spend.`
                    : "No recent ledger spend found — enter your usual monthly spend."}
                </p>
              </Disclosure>

              <div className="space-y-1.5 text-xs">
                <TierRow
                  color={TIER_COLORS.tier1}
                  label="Tier 1 · cash & bank"
                  value={result.available.tier1}
                />
                <TierRow
                  color={TIER_COLORS.tier2}
                  label={`Tier 2 · FDs & debt funds (−${STRESS_DEFAULTS.tier2HaircutPct}%)`}
                  value={result.available.tier2}
                />
                <TierRow
                  color={TIER_COLORS.tier3}
                  label={
                    includeTier3
                      ? `Tier 3 · equity & MFs (−${tier3Haircut}%)`
                      : "Tier 3 · equity & MFs (excluded)"
                  }
                  value={includeTier3 ? result.available.tier3 : tiers.tier3}
                  muted={!includeTier3}
                />
                <button
                  type="button"
                  onClick={() => setShowHoldings((v) => !v)}
                  className="text-[11px] text-primary hover:underline"
                >
                  {showHoldings ? "Hide" : "Show"} which holdings count where
                </button>
                {showHoldings && (
                  <ul className="text-[11px] text-muted-foreground space-y-0.5">
                    {tiers.holdings.length === 0 && (
                      <li>No holdings recorded yet — add portfolio snapshots.</li>
                    )}
                    {tiers.holdings.map((h) => (
                      <li key={h.id} className="flex justify-between gap-2">
                        <span className="truncate">
                          T{h.tier} · {h.name}
                        </span>
                        <Sensitive>{inr(h.value)}</Sensitive>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {/* ── Chart + targets ────────────────────────────────────────── */}
            <div className="px-6 py-5 space-y-4 min-w-0">
              <div>
                <p className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
                  Month-by-month depletion
                </p>
                <div
                  className="h-[260px] -ml-2"
                  role="img"
                  aria-label="Chart of cash remaining in each tier, month by month"
                >
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={chartData} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
                      <CartesianGrid stroke="oklch(0.5 0 0 / 0.12)" vertical={false} />
                      <XAxis
                        dataKey="month"
                        type="number"
                        domain={[0, result.horizonMonths]}
                        tickFormatter={(m: number) => chartData[m]?.label ?? ""}
                        tick={{
                          fontSize: 10,
                          fill: "oklch(1 0 0 / 0.65)",
                          fontFamily: "var(--font-mono-nums)",
                        }}
                        axisLine={{ stroke: "oklch(1 0 0 / 0.1)" }}
                        tickLine={false}
                        interval="preserveStartEnd"
                      />
                      <YAxis
                        tickFormatter={(v: number) => (isStealthMode ? "₹•••" : inrCompact(v))}
                        tick={{
                          fontSize: 10,
                          fill: "oklch(1 0 0 / 0.65)",
                          fontFamily: "var(--font-mono-nums)",
                        }}
                        axisLine={false}
                        tickLine={false}
                        width={56}
                      />
                      <Tooltip content={<DepletionTooltip isStealthMode={isStealthMode} />} />
                      <ReferenceLine y={0} stroke="oklch(1 0 0 / 0.25)" />
                      {result.tier1DepletedMonth !== null && (
                        <ReferenceLine
                          x={result.tier1DepletedMonth}
                          stroke={TIER_COLORS.shortfall}
                          strokeDasharray="4 4"
                          label={{
                            value: "Tier 1 hits ₹0",
                            position: "insideTopRight",
                            fill: TIER_COLORS.shortfall,
                            fontSize: 10,
                          }}
                        />
                      )}
                      <Area
                        type="stepAfter"
                        dataKey="tier1"
                        stackId="cash"
                        stroke={TIER_COLORS.tier1}
                        fill={TIER_COLORS.tier1}
                        fillOpacity={0.35}
                        isAnimationActive={false}
                      />
                      <Area
                        type="stepAfter"
                        dataKey="tier2"
                        stackId="cash"
                        stroke={TIER_COLORS.tier2}
                        fill={TIER_COLORS.tier2}
                        fillOpacity={0.3}
                        isAnimationActive={false}
                      />
                      {includeTier3 && (
                        <Area
                          type="stepAfter"
                          dataKey="tier3"
                          stackId="cash"
                          stroke={TIER_COLORS.tier3}
                          fill={TIER_COLORS.tier3}
                          fillOpacity={0.25}
                          isAnimationActive={false}
                        />
                      )}
                      <Area
                        type="stepAfter"
                        dataKey="shortfall"
                        stroke={TIER_COLORS.shortfall}
                        fill={TIER_COLORS.shortfall}
                        fillOpacity={0.25}
                        isAnimationActive={false}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-muted-foreground mt-1">
                  <Legend color={TIER_COLORS.tier1} label="Tier 1" />
                  <Legend color={TIER_COLORS.tier2} label="Tier 2" />
                  {includeTier3 && <Legend color={TIER_COLORS.tier3} label="Tier 3" />}
                  <Legend color={TIER_COLORS.shortfall} label="Shortfall" />
                </div>
              </div>

              <div className="rounded-2xl border border-glass-border bg-white/[0.03] p-4 space-y-3">
                <p className="text-[10px] uppercase tracking-wider text-muted-foreground">
                  Emergency fund targets (Tier 1)
                </p>
                <div className="grid grid-cols-2 gap-3">
                  {result.targets.map((t) => (
                    <div key={t.months} className="min-w-0">
                      <p className="text-xs text-muted-foreground">{t.months} months</p>
                      <p className="font-display text-base font-semibold tnum">
                        <Sensitive>{inr(t.targetAmount)}</Sensitive>
                      </p>
                      <p className={cn("text-[11px]", t.gap > 0 ? "text-warning" : "text-success")}>
                        {t.gap > 0 ? (
                          <>
                            Gap <Sensitive>{inr(t.gap)}</Sensitive>
                            {t.monthsToBuild !== null
                              ? ` · ~${t.monthsToBuild} mo to build`
                              : " · no surplus to build it"}
                          </>
                        ) : (
                          "Covered"
                        )}
                      </p>
                    </div>
                  ))}
                </div>
                <Button
                  type="button"
                  onClick={saveTargetAsMilestone}
                  disabled={!nextTarget}
                  className="w-full gradient-primary text-primary-foreground border-0 gap-2"
                >
                  {nextTarget
                    ? `Save ${nextTarget.months}-month target as milestone`
                    : "Both targets covered"}
                  {nextTarget && <ArrowRight className="size-4" />}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ─── Pieces ──────────────────────────────────────────────────────────────────
function Disclosure({
  open,
  onToggle,
  label,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} />
        {label}
      </button>
      {open && <div className="mt-3">{children}</div>}
    </div>
  );
}

function RupeeField({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="min-w-0">
      <Label htmlFor={id} className="text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        inputMode="decimal"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="0"
        className="mt-1.5 bg-input/40 border-glass-border tnum h-8"
        autoComplete="off"
      />
    </div>
  );
}

function TierRow({
  color,
  label,
  value,
  muted,
}: {
  color: string;
  label: string;
  value: number;
  muted?: boolean;
}) {
  return (
    <div className={cn("flex items-center justify-between gap-2", muted && "opacity-60")}>
      <span className="flex items-center gap-2 min-w-0">
        <span className="size-2 rounded-full shrink-0" style={{ background: color }} />
        <span className="truncate text-muted-foreground">{label}</span>
      </span>
      <span className="tnum font-medium">
        <Sensitive>{inr(value)}</Sensitive>
      </span>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="size-2 rounded-sm" style={{ background: color }} />
      {label}
    </span>
  );
}

type TooltipPayload = {
  payload?: { label: string; tier1: number; tier2: number; tier3: number; shortfall: number };
};

function DepletionTooltip({
  active,
  payload,
  isStealthMode,
}: {
  active?: boolean;
  payload?: TooltipPayload[];
  isStealthMode: boolean;
}) {
  const p = payload?.[0]?.payload;
  if (!active || !p) return null;
  const fmt = (v: number) => (isStealthMode ? "₹•••" : inr(v));
  return (
    <div className="glass-strong border border-glass-border rounded-xl px-3 py-2 text-xs space-y-0.5">
      <p className="font-medium">{p.label}</p>
      <p style={{ color: TIER_COLORS.tier1 }}>Tier 1 {fmt(p.tier1)}</p>
      <p style={{ color: TIER_COLORS.tier2 }}>Tier 2 {fmt(p.tier2)}</p>
      {p.tier3 > 0 && <p style={{ color: TIER_COLORS.tier3 }}>Tier 3 {fmt(p.tier3)}</p>}
      {p.shortfall < 0 && (
        <p style={{ color: TIER_COLORS.shortfall }}>Shortfall {fmt(-p.shortfall)}</p>
      )}
    </div>
  );
}
