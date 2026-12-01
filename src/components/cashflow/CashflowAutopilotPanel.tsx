/**
 * /cashflow → "Autopilot & Radar" tab: Blueprint vs actual for a chosen
 * month (with a 6-month savings-rate strip), the spending anomaly radar
 * (src/lib/cashflowAnomalyEngine.ts), and the recurring autopilot list
 * (src/lib/recurringDetectorEngine.ts) as of today. Ignored streams and
 * dismissed anomalies persist per tenant via localSettings.ts — in the demo
 * sandbox they live in memory only, so demo clicks never touch real data.
 * Pure CSS visuals (no Recharts). Default export: lazy-loaded by the route.
 */

import { useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowDownRight,
  ArrowUpRight,
  Briefcase,
  CalendarClock,
  CircleCheck,
  FileSpreadsheet,
  Gauge,
  Home,
  Landmark,
  PiggyBank,
  Radar,
  Repeat,
  Sparkles,
  TriangleAlert,
  Tv,
  Wallet,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  analyzeCashflow,
  ANOMALY_KIND_LABEL,
  blueprintBaseline,
  defaultTargetMonth,
  ledgerMonths,
  SPEND_BUCKET_LABEL,
  type Anomaly,
  type AnomalySeverity,
  type CashflowDrift,
  type DriftRow,
} from "@/lib/cashflowAnomalyEngine";
import {
  detectRecurring,
  RECURRING_KIND_LABEL,
  type RecurringKind,
  type RecurringStream,
} from "@/lib/recurringDetectorEngine";
import {
  DISMISSED_ANOMALIES_KEY,
  DISMISSED_RECURRING_KEY,
  normalizeIdList,
  useLocalSetting,
} from "@/lib/localSettings";
import { useStore } from "@/lib/store";
import { inr, todayLocalISO } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Sensitive } from "@/components/Sensitive";
import { Chip, ChipRow, MetricCard } from "@/components/decision/DecisionUi";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// ─── Formatting ──────────────────────────────────────────────────────────────
const MONTH_LONG = new Intl.DateTimeFormat("en-IN", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const MONTH_SHORT = new Intl.DateTimeFormat("en-IN", { month: "short", timeZone: "UTC" });
const DAY_SHORT = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const monthLong = (m: string) => MONTH_LONG.format(new Date(`${m}-01T00:00:00Z`));
const monthShort = (m: string) => MONTH_SHORT.format(new Date(`${m}-01T00:00:00Z`));
const dayShort = (d: string) => DAY_SHORT.format(new Date(`${d}T00:00:00Z`));
const signedInr = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${inr(Math.abs(n))}`;
const pct = (n: number) => `${Math.round(n)}%`;

// ─── Dismissals (persisted, or in-memory while demoing) ─────────────────────
function useDismissals(key: string, sandbox: boolean) {
  const [saved, setSaved] = useLocalSetting(key, normalizeIdList);
  const [demo, setDemo] = useState<string[]>([]);
  const ids = sandbox ? demo : saved;
  const write = sandbox ? setDemo : setSaved;
  const set = useMemo(() => new Set(ids), [ids]);
  return {
    set,
    dismiss: (id: string) => {
      if (!set.has(id)) write([...ids, id]);
    },
    restore: (id: string) => write(ids.filter((x) => x !== id)),
  };
}

// ─── Panel ───────────────────────────────────────────────────────────────────
export default function CashflowAutopilotPanel() {
  const { transactions, blueprintSettings, customObligations, isSandboxMode } = useStore();
  const today = todayLocalISO();
  const currentMonth = today.slice(0, 7);

  const months = useMemo(
    () => ledgerMonths(transactions, currentMonth),
    [transactions, currentMonth],
  );
  const [picked, setPicked] = useState<string | null>(null);
  const month =
    picked && months.includes(picked) ? picked : defaultTargetMonth(transactions, currentMonth);

  const anomalyDismissals = useDismissals(DISMISSED_ANOMALIES_KEY, isSandboxMode);
  const streamDismissals = useDismissals(DISMISSED_RECURRING_KEY, isSandboxMode);

  const baseline = useMemo(
    () => blueprintBaseline({ blueprint: blueprintSettings, customObligations }),
    [blueprintSettings, customObligations],
  );
  const analysis = useMemo(
    () =>
      analyzeCashflow({
        transactions,
        targetMonth: month,
        baseline,
        dismissedAnomalyIds: anomalyDismissals.set,
      }),
    [transactions, month, baseline, anomalyDismissals.set],
  );
  const recurring = useMemo(
    () =>
      detectRecurring({
        transactions,
        blueprintObligations: {
          fixedRunrate: blueprintSettings.fixedRunrate,
          loanEmi: blueprintSettings.scooterEmi,
          sip: blueprintSettings.growwMfSip,
          customDues: customObligations.reduce((s, o) => s + (o.amount > 0 ? o.amount : 0), 0),
        },
        dismissedKeys: streamDismissals.set,
        asOfDate: today,
      }),
    [transactions, blueprintSettings, customObligations, streamDismissals.set, today],
  );

  return (
    <section className="space-y-4">
      <div className="glass rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-display font-semibold tracking-tight flex items-center gap-2 flex-wrap">
            <Radar className="size-4 text-primary" /> Cashflow autopilot & anomaly radar
            {isSandboxMode && (
              <span className="inline-flex items-center gap-1 text-[10px] font-sans font-medium px-2 py-0.5 rounded-full border border-primary/30 bg-primary/10 text-primary">
                <Sparkles className="size-3" /> Demo data
              </span>
            )}
          </h2>
          <p className="text-[11px] text-muted-foreground">
            Blueprint vs actual and anomalies for the month you pick · recurring streams as of today
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Label
            htmlFor="autopilot-month"
            className="text-[10px] uppercase tracking-wider text-muted-foreground"
          >
            Month
          </Label>
          <Select value={month} onValueChange={setPicked}>
            <SelectTrigger
              id="autopilot-month"
              className="h-8 w-[170px] bg-input/40 border-glass-border"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {months.map((m) => (
                <SelectItem key={m} value={m}>
                  {monthLong(m)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <BlueprintStrip drift={analysis.drift} />

      <AnomalyRadar
        monthLabel={monthLong(month)}
        anomalies={analysis.anomalies}
        dismissed={analysis.dismissed}
        onDismiss={anomalyDismissals.dismiss}
        onRestore={anomalyDismissals.restore}
      />

      <RecurringAutopilot
        result={recurring}
        today={today}
        onIgnore={streamDismissals.dismiss}
        onRestore={streamDismissals.restore}
      />
    </section>
  );
}

// ─── Blueprint vs actual ─────────────────────────────────────────────────────
function rateTone(rate: number | null, target: number | null) {
  if (rate === null) return undefined;
  if (target === null) return rate >= 0 ? ("green" as const) : ("red" as const);
  if (rate >= target) return "green" as const;
  return rate >= target - 10 ? ("amber" as const) : ("red" as const);
}

function BlueprintStrip({ drift }: { drift: CashflowDrift }) {
  const target = drift.targetSavingsRatePct;
  const hasBlueprint = target !== null;
  return (
    <div className="glass rounded-2xl p-4 space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-display font-semibold tracking-tight">Blueprint vs actual</h3>
        {!drift.hasData && (
          <p className="text-[11px] text-muted-foreground">No ledger entries for this month yet.</p>
        )}
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <MetricCard
          icon={ArrowUpRight}
          label="Actual income"
          value={<Sensitive>{inr(drift.income)}</Sensitive>}
          hint={
            hasBlueprint ? (
              <Sensitive>{signedInr(drift.incomeVarianceRs)} vs Blueprint salary</Sensitive>
            ) : (
              "Set a salary in Settings → Blueprint"
            )
          }
        />
        <MetricCard
          icon={ArrowDownRight}
          label="Actual burn"
          value={<Sensitive>{inr(drift.expenses)}</Sensitive>}
          verdict={hasBlueprint ? (drift.burnVarianceRs > 0 ? "amber" : "green") : undefined}
          hint={
            hasBlueprint ? (
              <Sensitive>{signedInr(drift.burnVarianceRs)} vs Needs + Wants plan</Sensitive>
            ) : (
              "Transfers to brokers excluded"
            )
          }
        />
        <MetricCard
          icon={Wallet}
          label="Net surplus"
          value={<Sensitive>{inr(drift.netSurplus)}</Sensitive>}
          verdict={drift.netSurplus < 0 ? "red" : undefined}
          hint={
            drift.investments > 0 ? (
              <Sensitive>{inr(drift.investments)} moved to investments</Sensitive>
            ) : (
              "Income − burn"
            )
          }
        />
        <MetricCard
          icon={Gauge}
          label="Savings rate"
          value={drift.savingsRatePct === null ? "—" : pct(drift.savingsRatePct)}
          verdict={rateTone(drift.savingsRatePct, target)}
          hint={
            target !== null
              ? `Blueprint target ${pct(target)}`
              : drift.savingsRatePct === null
                ? "No income logged this month"
                : "No Blueprint target"
          }
        />
      </div>

      {hasBlueprint && (
        <ul className="space-y-2.5" aria-label="Needs, wants and savings against the Blueprint">
          {drift.rows.map((r) => (
            <BucketBar key={r.bucket} row={r} />
          ))}
        </ul>
      )}

      <SavingsTrend trend={drift.trend} target={target} />
    </div>
  );
}

function BucketBar({ row }: { row: DriftRow }) {
  // Over budget is bad for Needs/Wants; under target is bad for Savings.
  const savings = row.bucket === "savings";
  const bad = savings ? row.underBudgetRs > 0 : row.overBudgetRs > 0;
  const fill = row.target > 0 ? Math.min(100, (Math.max(0, row.actual) / row.target) * 100) : 0;
  const gap = savings ? row.underBudgetRs : row.overBudgetRs;
  return (
    <li className="text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="font-medium">{SPEND_BUCKET_LABEL[row.bucket]}</span>
        <span className="text-muted-foreground tnum">
          <Sensitive>
            {inr(row.actual)} of {inr(row.target)}
          </Sensitive>
          {" · "}
          <span className={bad ? (savings ? "text-warning" : "text-destructive") : "text-success"}>
            <Sensitive>{inr(bad ? gap : Math.abs(row.varianceRs))}</Sensitive>{" "}
            {bad
              ? savings
                ? "short"
                : "over"
              : savings
                ? row.varianceRs > 0
                  ? "ahead"
                  : "on plan"
                : "headroom"}
          </span>
        </span>
      </div>
      <div className="mt-1 h-2 rounded-full bg-white/5 overflow-hidden">
        <div
          className={cn(
            "h-full rounded-full transition-all",
            bad ? (savings ? "bg-warning/80" : "bg-destructive/80") : "bg-success/80",
          )}
          style={{ width: `${fill}%` }}
        />
      </div>
    </li>
  );
}

function SavingsTrend({ trend, target }: { trend: CashflowDrift["trend"]; target: number | null }) {
  const clamp = (n: number) => Math.max(0, Math.min(100, n));
  const summary = trend
    .map(
      (p) =>
        `${monthShort(p.month)} ${p.savingsRatePct === null ? "no income" : pct(p.savingsRatePct)}`,
    )
    .join(", ");
  return (
    <div>
      <p className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
        Savings rate · last 6 months{target !== null && ` · target ${pct(target)}`}
      </p>
      <div role="img" aria-label={`Savings rate by month: ${summary}`} className="relative">
        <div className="grid grid-cols-6 gap-2 items-end h-24">
          {trend.map((p) => {
            const tone = rateTone(p.savingsRatePct, target);
            return (
              <div key={p.month} className="flex flex-col items-center justify-end h-full gap-1">
                <span className="text-[10px] tnum text-muted-foreground">
                  {p.savingsRatePct === null ? "—" : pct(p.savingsRatePct)}
                </span>
                <div className="relative w-full max-w-10 flex-1 rounded-md bg-white/[0.04] overflow-hidden">
                  {p.savingsRatePct !== null && (
                    <div
                      className={cn(
                        "absolute inset-x-0 bottom-0 rounded-md",
                        tone === "green"
                          ? "bg-success/70"
                          : tone === "amber"
                            ? "bg-warning/70"
                            : "bg-destructive/70",
                      )}
                      style={{ height: `${Math.max(3, clamp(p.savingsRatePct))}%` }}
                    />
                  )}
                  {target !== null && (
                    <div
                      className="absolute inset-x-0 border-t border-dashed border-foreground/40"
                      style={{ bottom: `${clamp(target)}%` }}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="grid grid-cols-6 gap-2 mt-1">
          {trend.map((p) => (
            <span key={p.month} className="text-[10px] text-center text-muted-foreground">
              {monthShort(p.month)}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── Anomaly radar ───────────────────────────────────────────────────────────
const SEVERITY_STYLE: Record<AnomalySeverity, { label: string; className: string }> = {
  high: { label: "High", className: "border-destructive/30 bg-destructive/10 text-destructive" },
  medium: { label: "Medium", className: "border-warning/30 bg-warning/10 text-warning" },
  info: { label: "Info", className: "border-primary/30 bg-primary/10 text-primary" },
};

function anomalyDetail(a: Anomaly): React.ReactNode {
  switch (a.kind) {
    case "category_creep":
      return (
        <>
          <Sensitive>
            {inr(a.baseline ?? 0)} avg → {inr(a.current ?? 0)}
          </Sensitive>
        </>
      );
    case "outlier_debit":
      return (
        <Sensitive>
          usual {inr(a.baseline ?? 0)} → {inr(a.current ?? 0)}
        </Sensitive>
      );
    case "duplicate_charge":
      return (
        <Sensitive>
          {inr(a.current ?? 0)} × {a.transactionIds.length}
        </Sensitive>
      );
    case "savings_slip":
      return `${pct(a.current ?? 0)} kept vs ${pct(a.baseline ?? 0)} planned`;
  }
}

function AnomalyRadar({
  monthLabel,
  anomalies,
  dismissed,
  onDismiss,
  onRestore,
}: {
  monthLabel: string;
  anomalies: Anomaly[];
  dismissed: Anomaly[];
  onDismiss: (id: string) => void;
  onRestore: (id: string) => void;
}) {
  const [showDismissed, setShowDismissed] = useState(false);
  return (
    <div className="glass rounded-2xl p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-display font-semibold tracking-tight flex items-center gap-2">
          <TriangleAlert className="size-4 text-warning" /> Anomaly radar
          <span className="text-[11px] font-sans font-normal text-muted-foreground">
            {monthLabel}
          </span>
        </h3>
        {dismissed.length > 0 && (
          <button
            type="button"
            onClick={() => setShowDismissed((v) => !v)}
            className="text-[11px] text-muted-foreground hover:text-foreground"
            aria-expanded={showDismissed}
          >
            {showDismissed ? "Hide dismissed" : `Show ${dismissed.length} dismissed`}
          </button>
        )}
      </div>

      {anomalies.length === 0 ? (
        <div className="rounded-xl border border-success/30 bg-success/10 px-4 py-3 flex items-center gap-3">
          <CircleCheck className="size-5 text-success shrink-0" />
          <p className="text-sm text-success">No spending anomalies detected for {monthLabel}</p>
        </div>
      ) : (
        <ul className="space-y-2">
          {anomalies.map((a) => (
            <AnomalyCard key={a.id} a={a} action="Dismiss" onAction={() => onDismiss(a.id)} />
          ))}
        </ul>
      )}

      {showDismissed && dismissed.length > 0 && (
        <ul className="space-y-2 opacity-70" aria-label="Dismissed anomalies">
          {dismissed.map((a) => (
            <AnomalyCard key={a.id} a={a} action="Restore" onAction={() => onRestore(a.id)} />
          ))}
        </ul>
      )}
    </div>
  );
}

function AnomalyCard({
  a,
  action,
  onAction,
}: {
  a: Anomaly;
  action: "Dismiss" | "Restore";
  onAction: () => void;
}) {
  const sev = SEVERITY_STYLE[a.severity];
  return (
    <li className="rounded-xl border border-glass-border bg-white/[0.03] p-3 flex items-start gap-3">
      <span
        className={cn(
          "shrink-0 text-[10px] font-medium px-2 py-0.5 rounded-full border mt-0.5",
          sev.className,
        )}
      >
        {sev.label}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium break-words">{a.title}</p>
        <p className="text-xs text-muted-foreground">{a.reason}</p>
        <p className="text-[11px] text-muted-foreground/80 mt-1 tnum">
          {ANOMALY_KIND_LABEL[a.kind]}
          {a.date && ` · ${dayShort(a.date)}`} · {anomalyDetail(a)}
        </p>
      </div>
      <div className="text-right shrink-0">
        <p className="font-display font-semibold tnum text-sm">
          <Sensitive>{inr(a.impactRs)}</Sensitive>
        </p>
        <p className="text-[10px] text-muted-foreground">impact</p>
        <button
          type="button"
          onClick={onAction}
          aria-label={`${action} ${a.title}`}
          className="mt-1 text-[11px] text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
        >
          {action}
        </button>
      </div>
    </li>
  );
}

// ─── Recurring autopilot ─────────────────────────────────────────────────────
type StreamFilter = "all" | "income" | Exclude<RecurringKind, "salary">;

const FILTERS: { value: StreamFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "income", label: "Income" },
  { value: "sip", label: "SIPs" },
  { value: "emi", label: "EMIs" },
  { value: "rent", label: "Rent" },
  { value: "subscription", label: "Subscriptions" },
  { value: "utility", label: "Utilities" },
  { value: "other", label: "Other" },
];

const matchesFilter = (s: RecurringStream, f: StreamFilter) =>
  f === "all"
    ? true
    : f === "income"
      ? s.direction === "credit"
      : s.direction === "debit" && s.kind === f;

const KIND_ICON: Record<RecurringKind, LucideIcon> = {
  salary: Briefcase,
  sip: PiggyBank,
  emi: Landmark,
  rent: Home,
  subscription: Tv,
  utility: Zap,
  other: Repeat,
};

function RecurringAutopilot({
  result,
  today,
  onIgnore,
  onRestore,
}: {
  result: ReturnType<typeof detectRecurring>;
  today: string;
  onIgnore: (key: string) => void;
  onRestore: (key: string) => void;
}) {
  const nav = useNavigate();
  const [filter, setFilter] = useState<StreamFilter>("all");
  const [showIgnored, setShowIgnored] = useState(false);
  const { streams, dismissed, ended, summary } = result;
  const counts = new Map(
    FILTERS.map((f) => [f.value, streams.filter((s) => matchesFilter(s, f.value)).length]),
  );
  const active = counts.get(filter) ? filter : "all";
  const shown = streams.filter((s) => matchesFilter(s, active));
  const subCount = streams.filter(
    (s) => s.direction === "debit" && s.kind === "subscription",
  ).length;

  return (
    <div className="glass rounded-2xl p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-display font-semibold tracking-tight flex items-center gap-2">
          <Repeat className="size-4 text-primary" /> Recurring autopilot
          <span className="text-[11px] font-sans font-normal text-muted-foreground">
            as of {dayShort(today)}
          </span>
        </h3>
        {dismissed.length > 0 && (
          <button
            type="button"
            onClick={() => setShowIgnored((v) => !v)}
            className="text-[11px] text-muted-foreground hover:text-foreground"
            aria-expanded={showIgnored}
          >
            {showIgnored ? "Hide ignored" : `Show ${dismissed.length} ignored`}
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <MetricCard
          icon={Wallet}
          label="Monthly committed"
          value={<Sensitive>{inr(summary.monthlyRecurringOutflow)}</Sensitive>}
          hint={
            summary.monthlyRecurringInflow > 0 ? (
              <Sensitive>{inr(summary.monthlyRecurringInflow)}/mo recurring income</Sensitive>
            ) : (
              "Recurring debits, per month"
            )
          }
        />
        <MetricCard
          icon={Tv}
          label="Annual subscriptions"
          value={<Sensitive>{inr(summary.annualizedSubscriptions)}</Sensitive>}
          hint={`${subCount} subscription${subCount === 1 ? "" : "s"} detected`}
        />
        <MetricCard
          icon={CalendarClock}
          label="Upcoming 14d"
          value={<Sensitive>{inr(summary.upcoming14DaysTotal)}</Sensitive>}
          hint={`${summary.upcoming14DaysCount} payment${summary.upcoming14DaysCount === 1 ? "" : "s"} due`}
        />
        <MetricCard
          icon={TriangleAlert}
          label="Overdue"
          value={String(summary.overdueCount)}
          verdict={summary.overdueCount > 0 ? "red" : "green"}
          hint={summary.overdueCount > 0 ? "Not seen this cycle" : "Everything on schedule"}
        />
      </div>

      {summary.untrackedInBlueprintDelta > 0 && (
        <div className="rounded-xl border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs text-foreground/90 flex items-start gap-2">
          <TriangleAlert className="size-4 text-warning shrink-0 mt-px" />
          <p>
            <Sensitive>
              <span className="font-semibold text-warning tnum">
                {inr(summary.untrackedInBlueprintDelta)}/month
              </span>
            </Sensitive>{" "}
            of recurring outflow isn't in your Blueprint (
            <Sensitive>{inr(summary.blueprintCommitted)}</Sensitive> committed).{" "}
            <Link to="/settings" className="text-primary hover:underline">
              Update the Blueprint →
            </Link>
          </p>
        </div>
      )}

      {streams.length > 0 && (
        <ChipRow label="Show">
          {FILTERS.filter((f) => f.value === "all" || (counts.get(f.value) ?? 0) > 0).map((f) => (
            <Chip key={f.value} active={active === f.value} onClick={() => setFilter(f.value)}>
              {f.label} {counts.get(f.value)}
            </Chip>
          ))}
        </ChipRow>
      )}

      {streams.length === 0 && dismissed.length === 0 ? (
        <div className="rounded-xl border border-glass-border bg-white/[0.03] p-6 text-center space-y-2">
          <Repeat className="size-6 text-primary mx-auto" />
          <p className="font-display font-semibold">No recurring streams yet</p>
          <p className="text-sm text-muted-foreground max-w-md mx-auto">
            Autopilot needs at least two cycles of the same charge or credit — import a couple of
            months of bank statements, or log your rent, EMI and SIPs in the ledger.
          </p>
          <Button
            size="sm"
            variant="outline"
            className="border-glass-border gap-2"
            onClick={() => nav({ to: "/cashflow", search: { tab: "ledger", action: "import" } })}
          >
            <FileSpreadsheet className="size-4" /> Import statement
          </Button>
        </div>
      ) : (
        <ul className="space-y-2">
          {shown.map((s) => (
            <StreamRow key={s.key} s={s} action="Ignore" onAction={() => onIgnore(s.key)} />
          ))}
        </ul>
      )}

      {showIgnored && dismissed.length > 0 && (
        <ul className="space-y-2 opacity-70" aria-label="Ignored streams">
          {dismissed.map((s) => (
            <StreamRow key={s.key} s={s} action="Restore" onAction={() => onRestore(s.key)} />
          ))}
        </ul>
      )}

      {ended.length > 0 && (
        <p className="text-[11px] text-muted-foreground">
          {ended.length} stream{ended.length === 1 ? "" : "s"} that stopped more than two cycles ago{" "}
          {ended.length === 1 ? "is" : "are"} hidden.
        </p>
      )}
    </div>
  );
}

function DueBadge({ s }: { s: RecurringStream }) {
  if (s.status === "overdue")
    return (
      <span className="text-[10px] font-medium px-2 py-0.5 rounded-full border border-destructive/30 bg-destructive/10 text-destructive">
        Overdue {s.daysLate}d
      </span>
    );
  if (s.status === "due_soon")
    return (
      <span className="text-[10px] font-medium px-2 py-0.5 rounded-full border border-warning/30 bg-warning/10 text-warning">
        {s.daysUntilDue > 0
          ? `Due in ${s.daysUntilDue}d`
          : s.daysUntilDue === 0
            ? "Due today"
            : `${s.daysLate}d late`}
      </span>
    );
  return (
    <span className="text-[10px] text-muted-foreground">Next {dayShort(s.nextExpectedDate)}</span>
  );
}

function StreamRow({
  s,
  action,
  onAction,
}: {
  s: RecurringStream;
  action: "Ignore" | "Restore";
  onAction: () => void;
}) {
  const Icon = KIND_ICON[s.kind];
  const credit = s.direction === "credit";
  return (
    <li className="rounded-xl border border-glass-border bg-white/[0.03] p-3 flex items-center gap-3">
      <div
        className={cn(
          "size-9 rounded-xl grid place-items-center shrink-0",
          credit ? "bg-success/15 text-success" : "bg-white/[0.06] text-primary",
        )}
      >
        <Icon className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium truncate" title={s.label}>
          {s.label}
        </p>
        <p className="text-[11px] text-muted-foreground leading-snug">
          {RECURRING_KIND_LABEL[s.kind]} · {s.cadence} · {s.occurrences}× since{" "}
          {dayShort(s.firstDate)}
        </p>
      </div>
      <div className="text-right shrink-0 space-y-1">
        <p className={cn("text-sm font-semibold tnum", credit && "text-success")}>
          <Sensitive>
            {credit ? "+" : "−"}
            {inr(s.typicalAmount)}
          </Sensitive>
        </p>
        <DueBadge s={s} />
      </div>
      <button
        type="button"
        onClick={onAction}
        aria-label={`${action} ${s.label}`}
        className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
      >
        {action}
      </button>
    </li>
  );
}
