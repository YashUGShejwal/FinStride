/**
 * Monthly financial scorecard — one dialog that reviews a calendar month
 * across every hub (src/lib/monthlyScorecardEngine.ts): a 0–100 health
 * score with its four pillars, cashflow / net worth / swing / allocation
 * summaries with deep links, the top three next-month actions, and a
 * paste-ready Markdown export. Lazy-loaded by the authenticated shell on
 * first open (M, the palette, or the Dashboard's "Monthly Review →").
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Copy,
  Landmark,
  PieChart,
  Sparkles,
  Target,
  TrendingUp,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import {
  computeMonthlyScorecard,
  earliestScorecardMonth,
  formatScorecardMarkdown,
  previousMonth,
  type ActionHub,
  type Grade,
  type MonthlyScorecard,
  type Pillar,
} from "@/lib/monthlyScorecardEngine";
import { normalizeRebalanceSettings } from "@/lib/rebalanceEngine";
import { normalizeTaxAssumptions } from "@/lib/capitalGainsEngine";
import {
  DISMISSED_ANOMALIES_KEY,
  DISMISSED_RECURRING_KEY,
  normalizeIdList,
  REBALANCE_SETTINGS_KEY,
  TAX_ASSUMPTIONS_KEY,
  useLocalSetting,
} from "@/lib/localSettings";
import { getSnapshotTargets, useStore } from "@/lib/store";
import { inr, todayLocalISO } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Sensitive } from "@/components/Sensitive";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const DAY_LABEL = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const dayLabel = (d: string) => DAY_LABEL.format(new Date(`${d}T00:00:00Z`));
const signedInr = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${inr(Math.abs(n))}`;
const nextMonth = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  const d = new Date(Date.UTC(y, mo, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

/**
 * Clipboard API first; where clipboard-write is denied (some embedded
 * webviews) fall back to a hidden textarea + execCommand("copy"). The
 * textarea goes inside the dialog so its focus trap doesn't fight the
 * selection.
 */
async function copyText(text: string, host: HTMLElement | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // fall through to the legacy path
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.setAttribute("aria-hidden", "true");
  Object.assign(ta.style, { position: "fixed", top: "0", left: "0", opacity: "0" });
  (host ?? document.body).appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

/** In a month's first week the review defaults to the month that just closed. */
const JUST_CLOSED_DAYS = 7;

const GRADE_TONE: Record<Grade, { text: string; bar: string }> = {
  A: { text: "text-success", bar: "bg-success/80" },
  B: { text: "text-primary", bar: "bg-primary/80" },
  C: { text: "text-warning", bar: "bg-warning/80" },
  D: { text: "text-destructive", bar: "bg-destructive/80" },
};
const subTone = (s: number) =>
  s >= 0.85 ? GRADE_TONE.A : s >= 0.7 ? GRADE_TONE.B : s >= 0.55 ? GRADE_TONE.C : GRADE_TONE.D;

export function MonthlyScorecardModal({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const {
    transactions,
    trades,
    portfolioSnapshots,
    brokerPartitions,
    accountModes,
    blueprintSettings,
    customObligations,
    isSandboxMode,
  } = useStore();
  const nav = useNavigate();
  const [rebalance] = useLocalSetting(REBALANCE_SETTINGS_KEY, normalizeRebalanceSettings);
  const [tax] = useLocalSetting(TAX_ASSUMPTIONS_KEY, normalizeTaxAssumptions);
  const [ignoredStreams] = useLocalSetting(DISMISSED_RECURRING_KEY, normalizeIdList);
  const [dismissedAnomalies] = useLocalSetting(DISMISSED_ANOMALIES_KEY, normalizeIdList);

  const today = todayLocalISO();
  const currentMonth = today.slice(0, 7);
  const defaultMonth =
    Number(today.slice(8, 10)) <= JUST_CLOSED_DAYS ? previousMonth(currentMonth) : currentMonth;
  const [month, setMonth] = useState(defaultMonth);
  const [copied, setCopied] = useState(false);

  // Every open starts from the default month.
  useEffect(() => {
    if (open) {
      setMonth(defaultMonth);
      setCopied(false);
    }
  }, [open, defaultMonth]);

  const earliest = useMemo(
    () => earliestScorecardMonth({ transactions, trades, portfolioSnapshots, currentMonth }),
    [transactions, trades, portfolioSnapshots, currentMonth],
  );

  const scorecard = useMemo(
    () =>
      computeMonthlyScorecard({
        month,
        asOfDate: today,
        transactions,
        trades,
        portfolioSnapshots,
        snapshotTargets: getSnapshotTargets(brokerPartitions, accountModes),
        blueprint: blueprintSettings,
        customObligations,
        rebalance: { weights: rebalance.weights, driftThresholdPct: rebalance.driftThresholdPct },
        taxAssumptions: tax,
        // Real dismissals don't apply to the demo sandbox's data.
        dismissedRecurringKeys: new Set(isSandboxMode ? [] : ignoredStreams),
        dismissedAnomalyIds: new Set(isSandboxMode ? [] : dismissedAnomalies),
      }),
    [
      month,
      today,
      transactions,
      trades,
      portfolioSnapshots,
      brokerPartitions,
      accountModes,
      blueprintSettings,
      customObligations,
      rebalance,
      tax,
      isSandboxMode,
      ignoredStreams,
      dismissedAnomalies,
    ],
  );

  const go = (hub: ActionHub, tab?: string) => {
    onOpenChange(false);
    switch (hub) {
      case "cashflow":
        void nav({
          to: "/cashflow",
          search: {
            tab: tab === "obligations" ? "obligations" : tab === "ledger" ? "ledger" : "autopilot",
          },
        });
        break;
      case "analytics":
        void nav({
          to: "/analytics",
          search: { tab: tab === "tax" ? "tax" : tab === "rebalance" ? "rebalance" : undefined },
        });
        break;
      case "swing":
        void nav({ to: "/swing" });
        break;
      case "settings":
        void nav({ to: "/settings" });
        break;
    }
  };

  const footerRef = useRef<HTMLDivElement>(null);
  const copy = async () => {
    if (await copyText(formatScorecardMarkdown(scorecard), footerRef.current)) {
      setCopied(true);
      toast.success(`${scorecard.monthLabel} review copied as Markdown`);
      setTimeout(() => setCopied(false), 2_000);
    } else {
      toast.error("Couldn't reach the clipboard — check the browser's permission");
    }
  };

  const sc = scorecard;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="glass-strong border-glass-border sm:max-w-3xl w-[calc(100vw-2rem)] max-h-[92vh] flex flex-col gap-0 p-0 overflow-hidden">
        <DialogHeader className="px-5 sm:px-6 pt-6 pb-4 border-b border-glass-border shrink-0">
          <DialogTitle className="font-display tracking-tight flex items-center gap-2 flex-wrap">
            <ClipboardCheck className="size-4 text-primary" /> Monthly financial scorecard
            {isSandboxMode && (
              <span className="inline-flex items-center gap-1 text-[10px] font-sans font-medium px-2 py-0.5 rounded-full border border-primary/30 bg-primary/10 text-primary">
                <Sparkles className="size-3" /> Reviewing demo numbers
              </span>
            )}
          </DialogTitle>
          <DialogDescription>
            Cashflow, net worth, trading and allocation for one month — scored 0–100.
          </DialogDescription>
        </DialogHeader>

        <div className="overflow-y-auto px-4 sm:px-6 py-5 space-y-5">
          {/* Month switcher */}
          <div className="flex items-center justify-between gap-2">
            <Button
              variant="outline"
              size="sm"
              className="border-glass-border gap-1 shrink-0"
              onClick={() => setMonth(previousMonth(month))}
              disabled={month <= earliest}
              aria-label="Previous month"
            >
              <ChevronLeft className="size-4" /> Prev
            </Button>
            <div className="text-center min-w-0" aria-live="polite">
              <p className="font-display font-semibold text-lg tracking-tight">{sc.monthLabel}</p>
              {sc.inProgress && (
                <p className="text-[10px] text-muted-foreground">
                  In progress · as of {dayLabel(sc.reviewDate)}
                </p>
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              className="border-glass-border gap-1 shrink-0"
              onClick={() => setMonth(nextMonth(month))}
              disabled={month >= currentMonth}
              aria-label="Next month"
            >
              Next <ChevronRight className="size-4" />
            </Button>
          </div>

          {/* Score + pillars */}
          <div className="grid sm:grid-cols-[auto_1fr] gap-5 items-center rounded-2xl border border-glass-border bg-white/[0.03] p-4">
            <ScoreRing score={sc.score} grade={sc.grade} />
            <ul className="space-y-3 min-w-0">
              {sc.pillars.map((p) => (
                <PillarBar key={p.key} p={p} />
              ))}
            </ul>
          </div>

          {/* Cross-hub summaries */}
          <div className="grid sm:grid-cols-2 gap-3">
            <SummaryCard
              icon={Wallet}
              title="Cashflow"
              link="Autopilot & Radar"
              onLink={() => go("cashflow", "autopilot")}
              rows={[
                ["Income", <Sensitive key="i">{inr(sc.cashflow.income)}</Sensitive>],
                ["Expenses", <Sensitive key="e">{inr(sc.cashflow.expenses)}</Sensitive>],
                ["Net surplus", <Sensitive key="n">{signedInr(sc.cashflow.netSurplus)}</Sensitive>],
                [
                  "Savings rate",
                  sc.cashflow.savingsRatePct === null
                    ? "—"
                    : `${Math.round(sc.cashflow.savingsRatePct)}%${
                        sc.cashflow.targetSavingsRatePct !== null
                          ? ` · target ${Math.round(sc.cashflow.targetSavingsRatePct)}%`
                          : ""
                      }`,
                ],
              ]}
              note={
                sc.cashflow.anomalyCount > 0
                  ? `${sc.cashflow.anomalyCount} spending anomal${sc.cashflow.anomalyCount === 1 ? "y" : "ies"} flagged`
                  : sc.cashflow.hasData
                    ? "No spending anomalies"
                    : "No ledger entries this month"
              }
            />
            <SummaryCard
              icon={Landmark}
              title="Net worth & runway"
              link="Portfolio"
              onLink={() => go("analytics")}
              rows={[
                ["Net worth", <Sensitive key="w">{inr(sc.wealth.netWorth)}</Sensitive>],
                [
                  "vs last month",
                  sc.wealth.momChangeRs === null ? (
                    "—"
                  ) : (
                    <Sensitive key="m">
                      {signedInr(sc.wealth.momChangeRs)}
                      {sc.wealth.momChangePct !== null &&
                        ` (${sc.wealth.momChangePct > 0 ? "+" : ""}${sc.wealth.momChangePct.toFixed(1)}%)`}
                    </Sensitive>
                  ),
                ],
                ["Liquid cash", <Sensitive key="l">{inr(sc.wealth.liquidCash)}</Sensitive>],
                [
                  "Fixed-cost runway",
                  sc.wealth.runwayMonths === null
                    ? "No fixed costs"
                    : `${sc.wealth.runwayMonths} months`,
                ],
              ]}
              note={
                sc.wealth.hasSnapshots
                  ? "Latest snapshot of each holding"
                  : "No portfolio snapshots yet"
              }
            />
            <SummaryCard
              icon={TrendingUp}
              title="Swing desk"
              link="Swing Desk"
              onLink={() => go("swing")}
              rows={[
                ["Closed trades", String(sc.swing.closedTrades)],
                [
                  "Win rate",
                  sc.swing.winRatePct === null ? "—" : `${Math.round(sc.swing.winRatePct)}%`,
                ],
                ["Gross P&L", <Sensitive key="g">{signedInr(sc.swing.grossPnl)}</Sensitive>],
                ["Charges", <Sensitive key="c">{inr(sc.swing.charges)}</Sensitive>],
                ["Net P&L", <Sensitive key="p">{signedInr(sc.swing.netPnl)}</Sensitive>],
              ]}
              note={sc.swing.closedTrades === 0 ? "No trades closed this month" : "By exit date"}
            />
            <SummaryCard
              icon={PieChart}
              title="Allocation & tax"
              link="Rebalancer"
              onLink={() => go("analytics", "rebalance")}
              rows={[
                [
                  "Max drift",
                  sc.portfolio.maxDriftPct === null
                    ? "—"
                    : `${sc.portfolio.maxDriftPct.toFixed(1)}% · band ±${sc.portfolio.driftThresholdPct}%`,
                ],
                [
                  "Overweight",
                  sc.portfolio.overweight.length === 0
                    ? "None"
                    : sc.portfolio.overweight.map((o) => o.label).join(", "),
                ],
                [
                  `LTCG exemption left (FY ${sc.portfolio.fy})`,
                  <Sensitive key="x">{inr(sc.portfolio.ltcgExemptionRemaining)}</Sensitive>,
                ],
                [
                  "Next LTCG cliff",
                  sc.portfolio.nearestCliff
                    ? `${sc.portfolio.nearestCliff.ticker} in ${sc.portfolio.nearestCliff.daysUntilLtcg}d`
                    : "None within 90 days",
                ],
              ]}
              note={
                sc.portfolio.hasHoldings
                  ? "Against your saved rebalance targets"
                  : "No holdings recorded"
              }
            />
          </div>

          {/* Next-month focus */}
          <div className="rounded-2xl border border-primary/25 bg-primary/[0.06] p-4">
            <h3 className="font-display font-semibold tracking-tight flex items-center gap-2">
              <Target className="size-4 text-primary" /> Next-month focus
            </h3>
            {sc.actions.length === 0 ? (
              <p className="text-sm text-muted-foreground mt-2">
                No gaps detected for {sc.monthLabel} — keep the streak going.
              </p>
            ) : (
              <ol className="mt-3 space-y-2.5">
                {sc.actions.map((a, i) => (
                  <li key={a.id} className="flex items-start gap-3">
                    <span className="size-6 rounded-full gradient-primary text-primary-foreground grid place-items-center text-xs font-semibold shrink-0 tnum">
                      {i + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm leading-snug">
                        <Sensitive>{a.text}</Sensitive>
                      </p>
                      <button
                        type="button"
                        onClick={() => go(a.hub, a.tab)}
                        className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                      >
                        Open <ArrowRight className="size-3" />
                      </button>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>

        <div
          ref={footerRef}
          className="border-t border-glass-border px-4 sm:px-6 py-3 flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-2 sm:gap-3 shrink-0"
        >
          <p className="text-[11px] text-muted-foreground min-w-0 sm:flex-1 text-center sm:text-left">
            Estimates from your logged data — not financial advice.
          </p>
          <Button
            onClick={() => void copy()}
            className="gradient-primary text-primary-foreground border-0 gap-2 shrink-0 w-full sm:w-auto"
          >
            {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
            {copied ? "Copied!" : "Copy Markdown Summary"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ScoreRing({ score, grade }: { score: number | null; grade: Grade | null }) {
  const r = 52;
  const c = 2 * Math.PI * r;
  const tone = grade ? GRADE_TONE[grade] : null;
  return (
    <div
      className="relative size-36 mx-auto"
      role="img"
      aria-label={
        score === null
          ? "Health score: not enough data"
          : `Health score ${score} out of 100, grade ${grade}`
      }
    >
      <svg viewBox="0 0 120 120" className="size-full -rotate-90">
        <circle
          cx="60"
          cy="60"
          r={r}
          fill="none"
          strokeWidth="10"
          className="stroke-white/[0.06]"
        />
        {score !== null && (
          <circle
            cx="60"
            cy="60"
            r={r}
            fill="none"
            strokeWidth="10"
            strokeLinecap="round"
            stroke="currentColor"
            strokeDasharray={c}
            strokeDashoffset={c * (1 - score / 100)}
            className={cn("transition-[stroke-dashoffset] duration-700", tone?.text)}
          />
        )}
      </svg>
      <div className="absolute inset-0 grid place-items-center text-center">
        <div>
          <p className={cn("font-display text-4xl font-semibold tnum leading-none", tone?.text)}>
            {score ?? "—"}
          </p>
          <p className="text-[11px] text-muted-foreground mt-1">
            {grade ? `Grade ${grade}` : "Not enough data"}
          </p>
        </div>
      </div>
    </div>
  );
}

function PillarBar({ p }: { p: Pillar }) {
  const sub = p.subScore ?? 0;
  return (
    <li className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium">{p.label}</span>
        <span className="tnum text-muted-foreground shrink-0">
          {p.available ? `${p.points} / ${p.effectiveWeight}` : "Not scored"}
        </span>
      </div>
      <div
        className="mt-1 h-1.5 rounded-full bg-white/5 overflow-hidden"
        role="meter"
        aria-label={p.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(sub * 100)}
      >
        {p.available && (
          <div
            className={cn("h-full rounded-full transition-all", subTone(sub).bar)}
            style={{ width: `${sub * 100}%` }}
          />
        )}
      </div>
      <p className="text-[10px] text-muted-foreground mt-0.5 leading-snug">{p.detail}</p>
    </li>
  );
}

function SummaryCard({
  icon: Icon,
  title,
  rows,
  note,
  link,
  onLink,
}: {
  icon: LucideIcon;
  title: string;
  rows: [string, React.ReactNode][];
  note: string;
  link: string;
  onLink: () => void;
}) {
  return (
    <div className="rounded-2xl border border-glass-border bg-white/[0.03] p-3.5 min-w-0 flex flex-col">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
          <Icon className="size-3.5 text-primary" /> {title}
        </p>
        <button
          type="button"
          onClick={onLink}
          className="text-[11px] text-primary hover:underline shrink-0"
        >
          {link} →
        </button>
      </div>
      <dl className="mt-2 space-y-1 text-sm flex-1">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-baseline justify-between gap-3">
            <dt className="text-muted-foreground text-xs leading-snug">{k}</dt>
            <dd className="font-display font-semibold tnum text-right">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="text-[10px] text-muted-foreground mt-2">{note}</p>
    </div>
  );
}
